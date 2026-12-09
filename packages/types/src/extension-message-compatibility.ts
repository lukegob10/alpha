import type { AlphaMessage } from "./message.js"
import type { ExtensionMessage, ExtensionState } from "./vscode-extension-host.js"

interface LegacyTranscriptFields {
	clineMessage?: AlphaMessage
	clineMessages?: AlphaMessage[]
	clineMessagesSeq?: number
}

type CompatibleExtensionMessage = ExtensionMessage &
	LegacyTranscriptFields & { state?: Partial<ExtensionState> & LegacyTranscriptFields }

function isTranscriptMessage(value: unknown): value is AlphaMessage {
	if (!value || typeof value !== "object") return false
	const message = value as Record<string, unknown>
	// Check the stable envelope while preserving fields from older/newer hosts.
	return (
		typeof message.ts === "number" &&
		Number.isFinite(message.ts) &&
		(message.type === "ask" || message.type === "say") &&
		(message.text === undefined || typeof message.text === "string") &&
		(message.partial === undefined || typeof message.partial === "boolean")
	)
}

function isTranscript(value: unknown): value is AlphaMessage[] {
	if (!Array.isArray(value)) return false
	for (const message of value) {
		if (!isTranscriptMessage(message)) return false
	}
	return true
}

function isOptionalSequence(value: number | undefined): boolean {
	return value === undefined || (Number.isSafeInteger(value) && value >= 0)
}

function isReadPreviewRow(row: AlphaMessage): boolean {
	if (typeof row.text !== "string" || !row.text) return false
	if (row.type === "ask") {
		return (
			row.ask === "completion_result" &&
			row.isAnswered === true &&
			Object.keys(row).every((key) => ["ts", "type", "ask", "text", "isAnswered"].includes(key))
		)
	}
	return (
		(row.say === "text" || row.say === "user_feedback" || row.say === "completion_result") &&
		Object.keys(row).every((key) => ["ts", "type", "say", "text"].includes(key))
	)
}

function isValidPreview(
	state: Partial<ExtensionState>,
	messages: AlphaMessage[] | undefined,
	sequence: number | undefined,
): boolean {
	if (state.alphaMessagesPreview === undefined) return true
	if (
		!messages ||
		state.alphaMessagesRevision !== undefined ||
		typeof state.currentTaskId !== "string" ||
		!state.currentTaskId ||
		state.currentView?.type !== "task" ||
		state.currentView.taskId !== state.currentTaskId ||
		sequence === undefined ||
		state.taskStateSeq === undefined ||
		!isOptionalSequence(state.taskStateSeq)
	)
		return false
	if (state.alphaMessagesPreview === false) return messages.length === 0
	return state.alphaMessagesPreview === true && messages.length > 0 && messages.every(isReadPreviewRow)
}

/** A host using older transcript field names can outlive rebuilt webview assets. */
export function normalizeExtensionMessageTranscript(message: CompatibleExtensionMessage): ExtensionMessage | undefined {
	const incoming = message
	if (message.type === "taskMetadataUpdated") {
		const task = message.liveTask
		return task &&
			typeof task.id === "string" &&
			task.id.length > 0 &&
			typeof task.transcriptRevision === "number" &&
			Number.isSafeInteger(task.transcriptRevision) &&
			task.transcriptRevision >= 0 &&
			Number.isFinite(task.lastUpdatedAt)
			? message
			: undefined
	}
	if (message.type === "messageCreated" || message.type === "messageUpdated") {
		const alphaMessage = Object.hasOwn(incoming, "alphaMessage") ? incoming.alphaMessage : incoming.clineMessage
		const alphaMessagesSeq = Object.hasOwn(incoming, "alphaMessagesSeq")
			? incoming.alphaMessagesSeq
			: incoming.clineMessagesSeq
		if (!isTranscriptMessage(alphaMessage)) return undefined
		if (!isOptionalSequence(alphaMessagesSeq) || !isOptionalSequence(incoming.previousTranscriptRevision)) {
			return undefined
		}
		if (alphaMessage === message.alphaMessage && alphaMessagesSeq === message.alphaMessagesSeq) return message
		const { clineMessage: _legacyMessage, clineMessagesSeq: _legacySequence, ...rest } = incoming
		return { ...rest, alphaMessage, alphaMessagesSeq }
	}

	if (message.type !== "state" || !message.state || typeof message.state !== "object") return message
	const state = message.state
	const hasTranscript = Object.hasOwn(state, "alphaMessages") || Object.hasOwn(state, "clineMessages")
	const alphaMessages = Object.hasOwn(state, "alphaMessages") ? state.alphaMessages : state.clineMessages
	const alphaMessagesSeq = Object.hasOwn(state, "alphaMessagesSeq") ? state.alphaMessagesSeq : state.clineMessagesSeq
	const validTranscript = !hasTranscript || isTranscript(alphaMessages)
	// Reject the whole publication so task identity cannot outrun its transcript.
	if (
		!validTranscript ||
		!isOptionalSequence(alphaMessagesSeq) ||
		!isOptionalSequence(state.alphaMessagesRevision) ||
		(state.alphaMessagesRevision !== undefined && !hasTranscript) ||
		!isValidPreview(state, alphaMessages, alphaMessagesSeq)
	) {
		return undefined
	}
	if (
		(!hasTranscript || alphaMessages === state.alphaMessages) &&
		!Object.hasOwn(state, "clineMessages") &&
		!Object.hasOwn(state, "clineMessagesSeq")
	) {
		return message
	}

	const { clineMessages: _legacyMessages, clineMessagesSeq: _legacySequence, ...normalized } = state
	if (hasTranscript) normalized.alphaMessages = alphaMessages
	if (alphaMessagesSeq !== undefined) normalized.alphaMessagesSeq = alphaMessagesSeq
	return { ...message, state: normalized }
}
