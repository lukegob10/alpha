import type { BigIntStats } from "node:fs"
import * as fs from "node:fs/promises"
import * as path from "node:path"

import type { AlphaMessage } from "@alpha-code/types"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { resolveExistingTaskDirectoryPathReadOnly } from "../../utils/storage"
import type { ReadTaskMessagesOptions } from "./taskMessages"

const MAX_TAIL_ROWS = 24
const MAX_TEXT_BYTES = 128 * 1024
const HEAD_READ_BYTES = 16 * 1024
const TAIL_READ_BYTES = 256 * 1024

/** Only copy readable text. Tools, approvals, attachments and provider data belong to the hydrated transcript. */
function readOnlyRow(value: unknown): AlphaMessage | undefined {
	if (!value || typeof value !== "object") return undefined
	const { ts, text, type, say, ask, partial, agentMessage } = value as Record<string, unknown>
	if (typeof ts !== "number" || !Number.isFinite(ts) || typeof text !== "string" || !text || partial || agentMessage)
		return undefined
	if (type === "say" && (say === "text" || say === "user_feedback" || say === "completion_result")) {
		return { ts, type, say, text }
	}
	if (type === "ask" && ask === "completion_result") {
		return { ts, type, ask, text, isAnswered: true }
	}
	return undefined
}

function projectRows(header: unknown, tail: readonly unknown[]): AlphaMessage[] | undefined {
	const first = readOnlyRow(header)
	if (!first || !first.text || first.text.length > HEAD_READ_BYTES) return undefined
	let remaining = MAX_TEXT_BYTES - Buffer.byteLength(first.text)
	const rows: AlphaMessage[] = []
	for (let i = tail.length - 1; i >= 0; i--) {
		const row = readOnlyRow(tail[i])
		if (!row?.text || row.ts === first.ts) continue
		if (row.text.length > remaining) break
		const bytes = Buffer.byteLength(row.text)
		if (bytes > remaining) break
		remaining -= bytes
		rows.push(row)
	}
	return rows.length ? [first, ...rows.reverse()] : undefined
}

export function buildTaskReadPreview(messages: readonly AlphaMessage[]): AlphaMessage[] | undefined {
	return projectRows(messages[0], messages.slice(-MAX_TAIL_ROWS))
}

// Saved UI histories are JSON arrays. Walk inward from an actual array boundary, respecting
// quoted braces and escaped quotes. A row crossing the byte budget is left to normal hydration.
function objectBoundary(json: string, start: number, direction: 1 | -1): number {
	let depth = 0
	let quoted = false
	for (let i = start; i >= 0 && i < json.length; i += direction) {
		const ch = json[i]
		if (ch === '"') {
			let before = i - 1
			while (before >= 0 && json[before] === "\\") before--
			if ((i - before) % 2 === 1) quoted = !quoted
		} else if (!quoted) {
			if (ch === "{") depth += direction
			if (ch === "}") depth -= direction
			if (depth === 0) return i
		}
	}
	return -1
}

async function readChunk(file: fs.FileHandle, offset: number, length: number): Promise<string> {
	const buffer = Buffer.alloc(length)
	let filled = 0
	while (filled < length) {
		const { bytesRead } = await file.read(buffer, filled, length - filled, offset + filled)
		if (!bytesRead) break
		filled += bytesRead
	}
	return buffer.toString("utf8", 0, filled)
}

type PreviewLocation = Pick<ReadTaskMessagesOptions, "taskId" | "globalStoragePath">

async function previewSource({ globalStoragePath, taskId }: PreviewLocation) {
	const directory = await resolveExistingTaskDirectoryPathReadOnly(globalStoragePath, taskId)
	const filename = path.join(directory, GlobalFileNames.uiMessages)
	const stat = await fs.lstat(filename, { bigint: true })
	return stat.isFile() ? { filename, stat } : undefined
}

function fileIdentity(filename: string, stat: BigIntStats): string {
	return [filename, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("\0")
}

/** No transcript bytes are read when checking a retained preview after an idle unload. */
export async function getTaskReadPreviewFileIdentity(location: PreviewLocation): Promise<string | undefined> {
	try {
		const source = await previewSource(location)
		return source && fileIdentity(source.filename, source.stat)
	} catch {
		return undefined
	}
}

async function readPreviewRows(file: fs.FileHandle, size: number): Promise<AlphaMessage[] | undefined> {
	if (size <= HEAD_READ_BYTES) {
		const messages: unknown = JSON.parse(await readChunk(file, 0, size))
		return Array.isArray(messages) ? projectRows(messages[0], messages.slice(-MAX_TAIL_ROWS)) : undefined
	}
	const head = (await readChunk(file, 0, HEAD_READ_BYTES)).trimStart()
	if (!head.startsWith("[")) return undefined
	const first = head.slice(1).trimStart()
	if (!first.startsWith("{")) return undefined
	const end = objectBoundary(first, 0, 1)
	if (end === -1) return undefined
	const header: unknown = JSON.parse(first.slice(0, end + 1))
	const length = Math.min(size, TAIL_READ_BYTES)
	const suffix = (await readChunk(file, size - length, length)).trimEnd()
	if (!suffix.endsWith("]")) return undefined
	let cursor = suffix.length - 2
	const tail: unknown[] = []
	while (tail.length < MAX_TAIL_ROWS) {
		while (cursor >= 0 && /\s/.test(suffix[cursor])) cursor--
		if (suffix[cursor] !== "}") break
		const start = objectBoundary(suffix, cursor, -1)
		if (start === -1) break
		tail.push(JSON.parse(suffix.slice(start, cursor + 1)))
		cursor = start - 1
		while (cursor >= 0 && /\s/.test(suffix[cursor])) cursor--
		if (suffix[cursor] !== ",") break
		cursor--
	}
	return projectRows(header, tail.reverse())
}

export interface StoredTaskReadPreview {
	rows: AlphaMessage[]
	fileIdentity: string
}

/** Read the same snapshot's opening row and recent text with bounded I/O, including for legacy chats. */
export async function readStoredTaskReadPreview(location: PreviewLocation): Promise<StoredTaskReadPreview | undefined> {
	let file: fs.FileHandle | undefined
	try {
		const source = await previewSource(location)
		if (!source) return undefined
		file = await fs.open(source.filename, "r")
		const opened = await file.stat({ bigint: true })
		const identity = fileIdentity(source.filename, source.stat)
		if (!opened.isFile() || fileIdentity(source.filename, opened) !== identity) return undefined
		const rows = await readPreviewRows(file, Number(opened.size))
		if (!rows || fileIdentity(source.filename, await file.stat({ bigint: true })) !== identity) return undefined
		return { rows, fileIdentity: identity }
	} catch {
		// Optional presentation only. The strict transcript reader reports restore failures.
		return undefined
	} finally {
		await file?.close()
	}
}

export async function readTaskReadPreview(location: PreviewLocation): Promise<AlphaMessage[] | undefined> {
	return (await readStoredTaskReadPreview(location))?.rows
}
