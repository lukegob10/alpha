import { safeWriteJson } from "../../utils/safeWriteJson"
import * as path from "path"
import * as fs from "fs/promises"

import { subagentGroupStateSchema, type AlphaMessage } from "@alpha-code/types"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { getTaskDirectoryPath, resolveExistingTaskDirectoryPathReadOnly } from "../../utils/storage"

export type ReadTaskMessagesOptions = {
	taskId: string
	globalStoragePath: string
	/** Reopening existing tasks must not interpret unreadable history as a new empty task. */
	requireExisting?: boolean
	/** Snapshot reads leave the source directory untouched. */
	readOnly?: boolean
}

export class TaskMessagesReadError extends Error {
	constructor(readonly kind: "not_found" | "invalid" | "io_error") {
		super(`Unable to load saved task messages (${kind})`)
		this.name = "TaskMessagesReadError"
	}
}

function hasTaskMessageEnvelope(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false
	const message = value as Record<string, unknown>
	// Check stable fields without stripping unknown metadata or rejecting legacy ask/say variants.
	return (
		Number.isFinite(message.ts) &&
		(message.type === "ask" || message.type === "say") &&
		(message.text === undefined || typeof message.text === "string") &&
		(message.partial === undefined || typeof message.partial === "boolean") &&
		(message.subagentGroup === undefined || subagentGroupStateSchema.safeParse(message.subagentGroup).success)
	)
}

export function hasTaskMessageEnvelopes(value: unknown): value is AlphaMessage[] {
	return Array.isArray(value) && value.every(hasTaskMessageEnvelope)
}

export async function readTaskMessages({
	taskId,
	globalStoragePath,
	requireExisting = false,
	readOnly = false,
}: ReadTaskMessagesOptions): Promise<AlphaMessage[]> {
	const taskDir = await (readOnly ? resolveExistingTaskDirectoryPathReadOnly : getTaskDirectoryPath)(
		globalStoragePath,
		taskId,
	)
	const filePath = path.join(taskDir, GlobalFileNames.uiMessages)
	let contents: string
	try {
		if (readOnly && !(await fs.lstat(filePath)).isFile()) throw new TaskMessagesReadError("invalid")
		contents = await fs.readFile(filePath, "utf8")
	} catch (error) {
		if (error instanceof TaskMessagesReadError) throw error
		const kind = (error as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "io_error"
		if (requireExisting) throw new TaskMessagesReadError(kind)
		return []
	}
	try {
		const parsedData: unknown = JSON.parse(contents)
		if ((!requireExisting && Array.isArray(parsedData)) || hasTaskMessageEnvelopes(parsedData)) return parsedData
	} catch {
		// Preserve the historical tolerant reader for non-resume consumers. The
		// strict reopen path reports failure without exposing or replacing bytes.
	}
	if (requireExisting) throw new TaskMessagesReadError("invalid")
	return []
}

export type SaveTaskMessagesOptions = {
	messages: AlphaMessage[]
	taskId: string
	globalStoragePath: string
}

export async function saveTaskMessages({ messages, taskId, globalStoragePath }: SaveTaskMessagesOptions) {
	const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
	const filePath = path.join(taskDir, GlobalFileNames.uiMessages)
	// Reopen and background readers do not hold the writer's lease. Keep the
	// previous snapshot at its canonical path until the replacement commits.
	await safeWriteJson(filePath, messages, { atomicReplace: true, serializationBufferSize: 65_536 })
}
