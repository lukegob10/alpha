import { constants, lstat, type BigIntStats } from "node:fs"
import { open, realpath } from "node:fs/promises"
import path from "node:path"

import { literalFiles } from "./literal"
import { listFiles, RipgrepError, runRipgrep } from "./ripgrep"
import { buildSignature, compileFilter } from "./signature"
import type { GrepQuery, SearchResult } from "./types"

// A bounded extension-local cache. No workspace scan during activation, stored
// source text, persistent database, or reliance on delivery of watcher events.
const MAX_ENTRIES = 8192
const MAX_FILE_BYTES = 256 * 1024
const MAX_BUILD_BYTES = 64 * 1024 * 1024

interface Entry {
	version: string
	bits?: Uint32Array
}

function version(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function matchesPattern(pattern?: string): (file: string) => boolean {
	if (!pattern) return () => true
	const glob = pattern.replace(/^\.\//, "")
	if (!glob || glob.startsWith("!") || /[{}[\]()\\]/.test(glob) || glob.split("*").length > 17) {
		throw new RipgrepError("Use a simple positive file pattern with *, ** or ?")
	}
	return glob.includes("/")
		? (file) => path.posix.matchesGlob(file, glob)
		: (file) => path.posix.matchesGlob(path.posix.basename(file), glob)
}

async function forEachBounded<T>(items: T[], limit: number, process: (item: T) => Promise<void>) {
	let cursor = 0
	const results = await Promise.allSettled(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			try {
				while (cursor < items.length) await process(items[cursor++])
			} catch (error) {
				cursor = items.length
				throw error
			}
		}),
	)
	for (const result of results) if (result.status === "rejected") throw result.reason
}

async function inspect(file: string): Promise<BigIntStats | undefined> {
	return new Promise((resolve, reject) => {
		lstat(file, { bigint: true }, (error, stat) => {
			if (error && error.code !== "ENOENT") reject(error)
			else resolve(stat)
		})
	})
}

async function fingerprint(file: string, expected: string, signal: AbortSignal): Promise<Entry | undefined> {
	// Avoid following a replacement link, and only publish a complete, stable read.
	if (path.relative(file, await realpath(file)) !== "") return
	signal.throwIfAborted()
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
	try {
		const stat = await handle.stat({ bigint: true })
		if (!stat.isFile() || version(stat) !== expected) return
		const content = Buffer.allocUnsafe(Number(stat.size))
		const { bytesRead } = await handle.read(content)
		if (bytesRead !== content.length || version(await handle.stat({ bigint: true })) !== expected) return
		signal.throwIfAborted()
		return { version: expected, bits: buildSignature(content) }
	} finally {
		await handle.close()
	}
}

export class InstantGrep {
	private readonly entries = new Map<string, Entry>()
	private readonly inventories = new WeakMap<object, { root: string; files: string[] }>()
	private pending?: Promise<void>
	private lifetime = new AbortController()

	clear(): void {
		this.lifetime.abort()
		this.lifetime = new AbortController()
		this.entries.clear()
	}

	async warm(): Promise<void> {
		await this.pending
	}

	private populate(files: Map<string, string>, query: GrepQuery): void {
		if (this.pending || !files.size) return
		const signal = query.signal ? AbortSignal.any([query.signal, this.lifetime.signal]) : this.lifetime.signal
		this.pending = forEachBounded([...files], 4, async ([file, expected]) => {
			let entry: Entry | undefined
			try {
				if (signal.aborted || query.canPopulate?.() === false || (query.allow && !query.allow(file))) return
				entry = await fingerprint(file, expected, signal)
			} catch {
				// A missed cache fill must never exclude a file from an exact search.
				return
			}
			if (!entry || signal.aborted) return
			if (this.entries.size >= MAX_ENTRIES) {
				const oldest = this.entries.keys().next()
				if (!oldest.done) this.entries.delete(oldest.value)
			}
			this.entries.set(file, entry)
		}).finally(() => {
			this.pending = undefined
		})
	}

	async search(query: GrepQuery): Promise<SearchResult> {
		const { signal, root, allow } = query
		signal?.throwIfAborted()
		const matches = matchesPattern(query.glob)
		const filter = compileFilter(query.regex, query.literal === true)
		if (!filter && !allow && !query.glob) return runRipgrep(query)
		// Independent patterns in one approved call can share one directory
		// snapshot. Always re-check policy and file versions per pattern.
		const unrestricted = !allow && !query.glob
		const previous = query.batch && this.inventories.get(query.batch)
		const [listing, scan] = await Promise.allSettled([
			previous?.root === root ? previous.files : listFiles(query),
			unrestricted && !this.entries.size ? runRipgrep(query) : undefined,
		])
		if (listing.status === "rejected") throw listing.reason
		if (scan.status === "rejected") throw scan.reason
		const inventory = listing.value
		const cold = scan.value
		if (query.batch) this.inventories.set(query.batch, { root, files: inventory })
		let files = 0
		const candidates: string[] = []
		const missing = new Map<string, string>()
		let budget = MAX_BUILD_BYTES
		await forEachBounded(inventory, 16, async (file) => {
			signal?.throwIfAborted()
			if (!matches(file)) return
			const absolute = path.join(root, file)
			if (allow && !allow(absolute)) return
			files++
			const stat = await inspect(absolute)
			if (!stat?.isFile()) return
			const stamp = version(stat)
			const entry = this.entries.get(absolute)
			if (entry?.version === stamp) {
				if (entry.bits && filter && !filter(entry.bits)) return
			} else if (
				filter &&
				!this.pending &&
				stat.size <= MAX_FILE_BYTES &&
				stat.size <= budget &&
				missing.size < MAX_ENTRIES
			) {
				budget -= Number(stat.size)
				missing.set(absolute, stamp)
			}
			candidates.push(file)
		})
		signal?.throwIfAborted()
		// On a cold, unrestricted search let rg walk the directory itself
		// instead of splitting a large argv into many separate processes.
		const direct = unrestricted && (candidates.length === inventory.length || candidates.length > 512)
		const result =
			cold ??
			(direct
				? await runRipgrep(query)
				: ((await literalFiles(query, candidates)) ?? (await runRipgrep(query, candidates.sort()))))
		signal?.throwIfAborted()
		this.populate(missing, query)
		return { ...result, files, candidates: cold || direct ? inventory.length : candidates.length }
	}
}

const engine = new InstantGrep()

export function searchFiles(query: GrepQuery): Promise<SearchResult> {
	return engine.search(query)
}

export function clearSearchCache(): void {
	engine.clear()
}
