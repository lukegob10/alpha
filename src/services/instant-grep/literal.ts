import { isUtf8 } from "node:buffer"
import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import path from "node:path"

import { RipgrepError } from "./ripgrep"
import type { GrepQuery, GrepResult } from "./types"

const MAX_FILE = 2 * 1024 * 1024
const BATCH = 6

/** Verify small shortlists directly. Leave encoding, binary and regex semantics to rg. */
export async function literalFiles(query: GrepQuery, candidates: readonly string[]): Promise<GrepResult | undefined> {
	const { regex, root, signal } = query
	signal?.throwIfAborted()
	if (
		query.mode !== "files" ||
		candidates.length > 64 ||
		candidates.reduce((size, file) => size + file.length, 0) > 80_000 ||
		(!query.literal && !/^[a-zA-Z0-9_]+$/.test(regex)) ||
		!regex ||
		/[\0\r\n\uD800-\uDFFF]/u.test(regex)
	)
		return
	const needle = Buffer.from(regex)
	let remaining = 8 * 1024 * 1024
	async function matches(file: string): Promise<boolean | undefined> {
		const absolute = path.resolve(root, file)
		if (
			!file ||
			path.isAbsolute(file) ||
			(process.platform === "win32" && file.includes(":")) ||
			file.split("/").includes("..") ||
			path.relative(root, absolute).split(path.sep).join("/") !== file ||
			query.allow?.(absolute) === false ||
			path.relative(absolute, await realpath(absolute)) !== ""
		) {
			throw new RipgrepError("Invalid search path.")
		}
		if (signal?.aborted) return
		const handle = await open(
			absolute,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		)
		try {
			const before = await handle.stat()
			const size = before.size
			if (signal?.aborted || !before.isFile() || size > MAX_FILE || size > remaining) return
			remaining -= size
			const bytes = Buffer.allocUnsafe(size)
			if ((await handle.read(bytes)).bytesRead !== size || signal?.aborted) return
			const after = await handle.stat()
			if (size !== after.size || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs) return
			if (bytes.includes(0) || !isUtf8(bytes) || bytes.toString("utf8", 0, 3) === "\uFEFF") return
			return bytes.includes(needle)
		} finally {
			await handle.close()
		}
	}

	const hits: GrepResult["hits"] = []
	for (let start = 0; start < candidates.length; start += BATCH) {
		const batch = candidates.slice(start, start + BATCH)
		const results = await Promise.allSettled(batch.map(matches))
		signal?.throwIfAborted()
		const failure = results.find((result) => result.status === "rejected")
		if (failure) throw failure.reason
		for (const [index, result] of results.entries()) {
			if (result.status !== "fulfilled" || result.value === undefined) return
			if (result.value) hits.push({ path: batch[index] })
		}
	}
	hits.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
	return { hits, truncated: false }
}
