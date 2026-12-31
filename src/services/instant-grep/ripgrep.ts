import { spawn } from "node:child_process"
import * as path from "node:path"
import { z } from "zod"

import type { GrepHit, GrepQuery, GrepResult } from "./types"

const MAX_FILES = 100_000
const MAX_BYTES = 16 * 1024 * 1024
const MAX_RECORD = 1_048_576
const MAX_HITS = 250
const MAX_LINE = 600
const EXPLICIT_NEWLINE = /(?:^|[^\\])(?:\\\\)*\\(?:n|x0[aA]|u000[aA]|U0000000[aA]|[xuU]\{0*[aA]\})/

/** Only fixed descriptions are safe to expose. Raw stderr may include file contents and absolute paths. */
export class RipgrepError extends Error {}

function relativePath(value: string): string {
	const file = (process.platform === "win32" ? value.replaceAll("\\", "/") : value).replace(/^\.\//, "")
	if (
		path.isAbsolute(file) ||
		(process.platform === "win32" && file.includes(":")) ||
		file.split("/").some((part) => !part || part === "." || part === "..")
	) {
		throw new RipgrepError("Invalid search path.")
	}
	return file
}

// Bound incomplete records as well as completed output. readline would buffer an entire minified file.
function readRecords(
	{ binary, root, signal }: GrepQuery,
	args: string[],
	delimiter: string,
	consume: (record: string) => boolean,
): Promise<boolean> {
	signal?.throwIfAborted()
	return new Promise((resolve, reject) => {
		const child = spawn(binary, ["--no-config", ...args], {
			cwd: root,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		})
		let stopped = false
		let failure: unknown
		let stderr = ""
		let pending = ""
		const stop = () => {
			stopped = true
			child.kill()
		}
		const onStreamError = (error: Error) => {
			if (stopped) return
			failure = error
			stop()
		}
		signal?.addEventListener("abort", stop, { once: true })
		const decoder = new TextDecoder("utf-8", { fatal: true })
		child.on("error", (error) => (failure = error))
		child.stdout.on("error", onStreamError)
		child.stderr.on("error", onStreamError)
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length)
		})
		child.stdout.on("data", (chunk: Buffer) => {
			if (stopped || signal?.aborted) return
			try {
				const records = (pending + decoder.decode(chunk, { stream: true })).split(delimiter)
				pending = records.pop() ?? ""
				for (const record of records) {
					if (record.length > MAX_RECORD || !consume(record)) return stop()
				}
				if (pending.length > MAX_RECORD) stop()
			} catch (error) {
				failure = error instanceof RipgrepError ? error : new RipgrepError("Invalid ripgrep output.")
				stop()
			}
		})
		child.on("close", (code) => {
			signal?.removeEventListener("abort", stop)
			if (signal?.aborted) reject(signal.reason)
			else if (failure) reject(failure)
			else if (stopped) resolve(false)
			else if (code !== 0 && code !== 1) {
				const invalid = /regex parse error|error parsing regex|regex could not be compiled/i.test(stderr)
				reject(
					new RipgrepError(
						invalid
							? "Invalid Rust regex. Check syntax or use literal=true."
							: "Ripgrep search failed. Check file access and search scope.",
					),
				)
			} else if (pending) reject(new RipgrepError("Incomplete ripgrep output."))
			else resolve(true)
		})
	})
}

export async function listFiles(query: GrepQuery): Promise<string[]> {
	const files: string[] = []
	let bytes = 0
	// --glob can override .gitignore. Keep the inventory authoritative and filter it separately.
	const complete = await readRecords(query, ["--files", "--null", "--", "."], "\0", (record) => {
		bytes += Buffer.byteLength(record) + 1
		if (files.length >= MAX_FILES || bytes > MAX_BYTES) return false
		files.push(relativePath(record))
		return true
	})
	if (!complete) throw new RipgrepError("Too many files to search. Choose a smaller directory.")
	// Sorting after traversal leaves ripgrep's directory walk parallel.
	return files.sort()
}

function* pathBatches(query: GrepQuery, files?: readonly string[]): Generator<string[]> {
	if (!files) {
		yield ["."]
		return
	}
	// Compile even invalid patterns against an empty stdin when there are no candidates.
	if (!files.length) {
		yield ["-"]
		return
	}
	// Leave room for flags, quoting and the executable under CreateProcess's 32K UTF-16 limit.
	const limit = process.platform === "win32" ? 30_000 - query.binary.length - query.regex.length * 2 : 96_000
	let batch: string[] = []
	let size = 0
	for (const candidate of files) {
		const file = "./" + relativePath(candidate)
		const cost = (process.platform === "win32" ? file.length : Buffer.byteLength(file)) + 3
		if (cost > limit) throw new RipgrepError("Search path too long.")
		if (size + cost > limit) {
			yield batch
			batch = []
			size = 0
		}
		batch.push(file)
		size += cost
	}
	yield batch
}

const event = z.discriminatedUnion("type", [
	z.object({ type: z.enum(["begin", "summary"]) }),
	z.object({ type: z.literal("end"), data: z.object({ binary_offset: z.number().nullable() }) }),
	z.object({
		type: z.enum(["match", "context"]),
		data: z.object({
			path: z.object({ text: z.string() }),
			lines: z.union([z.object({ text: z.string() }), z.object({ bytes: z.string() })]),
			line_number: z.number(),
			submatches: z.array(z.object({ start: z.number() })),
		}),
	}),
])

function snippet(text: string, offset: number) {
	if (text.length <= MAX_LINE) return text
	const start = Math.max(0, Math.min(offset - 120, text.length - MAX_LINE))
	return (start ? "…" : "") + text.slice(start, start + MAX_LINE) + (start + MAX_LINE < text.length ? "…" : "")
}

/** Explicit candidates must come from the approved inventory. */
export async function runRipgrep(query: GrepQuery, paths?: readonly string[]): Promise<GrepResult> {
	const { regex, literal, mode = "content" } = query
	const args = ["--json"]
	if (mode === "content") args.push("--context", "1")
	if (mode === "files") args.push("--max-count", "1")
	if (literal) args.push("--fixed-strings")
	if (regex.includes("\n") || (!literal && EXPLICIT_NEWLINE.test(regex))) args.push("--multiline")
	args.push("-e", regex, "--")
	const result: GrepResult = { hits: [], truncated: false }
	let size = 0
	let bytes = 0
	let start = 0
	for (const batch of pathBatches(query, paths)) {
		const complete = await readRecords(query, [...args, ...batch], "\n", (record) => {
			bytes += Buffer.byteLength(record) + 1
			if (bytes > MAX_BYTES) return false
			const row = event.parse(JSON.parse(record))
			if (row.type === "end") {
				// Explicit rg arguments can produce matches before reporting that a file is binary.
				if (row.data.binary_offset !== null) result.hits.length = start
				start = result.hits.length
				return true
			}
			if (row.type !== "match" && row.type !== "context") return true
			const { lines, line_number, submatches } = row.data
			if (mode === "count" && result.hits.length > start) {
				const hit = result.hits[start]
				hit.count = (hit.count ?? 0) + submatches.length
				return true
			}
			const hit: GrepHit = { path: relativePath(row.data.path.text) }
			if (mode !== "files") hit.count = submatches.length
			if (mode === "content") {
				const raw = "text" in lines ? Buffer.from(lines.text) : Buffer.from(lines.bytes, "base64")
				hit.line = line_number
				hit.context = row.type === "context"
				if (!hit.context) hit.column = raw.toString("utf8", 0, submatches[0]?.start ?? 0).length + 1
				hit.text = snippet(raw.toString().replace(/\r?\n$/, ""), (hit.column ?? 1) - 1)
			}
			size += hit.path.length + (hit.text?.length ?? 0)
			if (result.hits.length >= MAX_HITS || size > 80_000) return false
			result.hits.push(hit)
			return true
		})
		if (!complete) {
			result.truncated = true
			break
		}
	}
	result.hits.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
	return result
}
