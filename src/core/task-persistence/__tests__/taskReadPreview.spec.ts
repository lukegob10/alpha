import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import type { AlphaMessage } from "@alpha-code/types"
import {
	buildTaskReadPreview,
	getTaskReadPreviewFileIdentity,
	readStoredTaskReadPreview,
	readTaskReadPreview,
} from "../taskReadPreview"

const header: AlphaMessage = { type: "say", say: "text", ts: 1, text: "Check the workspace" }
const final: AlphaMessage = {
	type: "say",
	say: "completion_result",
	ts: 10,
	text: 'A diagram with {braces}, a "quote", a backslash \\ and Unicode 🍎\n| A | B |',
}
const taskId = "saved-chat"
let globalStoragePath: string
let transcript: string

beforeEach(async () => {
	globalStoragePath = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-read-preview-"))
	const dir = path.join(globalStoragePath, "tasks", taskId)
	await fs.mkdir(dir, { recursive: true })
	transcript = path.join(dir, "ui_messages.json")
})
afterEach(() => fs.rm(globalStoragePath, { recursive: true, force: true }))

it.each([undefined, 2])("reads the same bounded rows from memory and large legacy JSON (indent %s)", async (indent) => {
	const rows: AlphaMessage[] = [
		header,
		{ type: "ask", ask: "tool", ts: 2, text: '🍎{}[]\\"'.repeat(100_000) },
		{ type: "say", say: "text", ts: 3, text: "Earlier", images: ["large attachment"] },
		{ ...final, images: ["private image bytes"] },
		{ type: "ask", ask: "resume_completed_task", ts: 11 },
	]
	await fs.writeFile(transcript, JSON.stringify(rows, null, indent))
	const expected = [header, { type: "say", say: "text", ts: 3, text: "Earlier" }, final]
	expect(buildTaskReadPreview(rows)).toEqual(expected)
	expect(await readTaskReadPreview({ globalStoragePath, taskId })).toEqual(expected)
})

it("reads at most 272 KiB from a multi-megabyte history, including nested legacy metadata", async () => {
	const rows = [
		header,
		{ ts: 2, type: "say", say: "text", text: "p".repeat(4 * 1024 * 1024) },
		{ ...final, legacy: [{ nested: { text: ']}{\\"' } }] },
	]
	await fs.writeFile(transcript, JSON.stringify(rows))
	const handle = await fs.open(transcript, "r")
	const read = vi.spyOn(Object.getPrototypeOf(handle), "read")
	await handle.close()
	try {
		expect(await readTaskReadPreview({ globalStoragePath, taskId })).toEqual([header, final])
		const requestedBytes = read.mock.calls.reduce((total, args) => total + Number(args[2]), 0)
		expect(requestedBytes).toBeGreaterThan(0)
		expect(requestedBytes).toBeLessThanOrEqual(272 * 1024)
	} finally {
		read.mockRestore()
	}
})

it("keeps the last complete text within the byte and row budget without cutting a reply in half", () => {
	const rows = Array.from({ length: 40 }, (_, index) => ({ ...header, ts: index + 2 }))
	expect(buildTaskReadPreview([header, ...rows])).toEqual([header, ...rows.slice(-24)])
	expect(buildTaskReadPreview([header, { ...final, text: "🍎".repeat(45_000) }])).toBeUndefined()
	expect(buildTaskReadPreview([header, { ...header, ts: 2, text: "x".repeat(128 * 1024) }, final])).toEqual([
		header,
		final,
	])
})

it("doesn't project approvals, partial answers or private metadata on an otherwise displayable message", async () => {
	const rows: AlphaMessage[] = [
		header,
		{ type: "ask", ts: 2, ask: "tool", text: "approval" },
		{ ...final, ts: 3, partial: true },
		{ ...final, commandExecutionOutput: "private", reasoning: "private" },
	]
	await fs.writeFile(transcript, JSON.stringify(rows))
	expect(await readTaskReadPreview({ globalStoragePath, taskId })).toEqual([header, final])
})

it("falls back to full hydration when the last message exceeds the read window", async () => {
	await fs.writeFile(transcript, JSON.stringify([header, final, { ...final, ts: 12, text: "x".repeat(400_000) }]))
	expect(await readTaskReadPreview({ globalStoragePath, taskId })).toBeUndefined()
})

it("invalidates a previously read answer when another writer replaces the same-size transcript", async () => {
	const location = { globalStoragePath, taskId }
	await fs.writeFile(transcript, JSON.stringify([header, final]))
	const before = await readStoredTaskReadPreview(location)
	expect(before?.fileIdentity).toEqual(await getTaskReadPreviewFileIdentity(location))
	const changed = { ...final, text: final.text!.replace("diagram", "drawing") }
	await fs.writeFile(transcript + ".replacement", JSON.stringify([header, changed]))
	await fs.rename(transcript + ".replacement", transcript)
	const after = await readStoredTaskReadPreview(location)
	expect(after?.rows).toEqual([header, changed])
	expect(after?.fileIdentity).not.toEqual(before?.fileIdentity)
	expect(after?.fileIdentity).toEqual(await getTaskReadPreviewFileIdentity(location))
})

it("leaves malformed, missing and out-of-scope histories untouched", async () => {
	await fs.writeFile(transcript, "[{")
	expect(await readTaskReadPreview({ globalStoragePath, taskId })).toBeUndefined()
	expect(await fs.readFile(transcript, "utf8")).toBe("[{")
	for (const id of ["missing", "../saved-chat"]) {
		expect(await readTaskReadPreview({ globalStoragePath, taskId: id })).toBeUndefined()
	}
	expect(await fs.readdir(path.dirname(path.dirname(transcript)))).toEqual([taskId])
})
