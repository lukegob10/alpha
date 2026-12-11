import { Anthropic } from "@anthropic-ai/sdk"
import { createHash } from "node:crypto"
import * as vscode from "vscode"
import { snapshotProviderResponseItem, snapshotVscodeLmThinking, type VscodeLmThinking } from "@alpha-code/types"

import { normalizeToolHistory, toFunctionToolInput } from "./tool-history"
import { getLifecycleHookContextFallback } from "./lifecycle-hook-context"
import { OPENAI_CALL_ID_MAX_LENGTH } from "../../utils/tool-id"

/**
 * Safely converts a value into a plain object.
 */
function asObjectSafe(value: any): object {
	// Handle null/undefined
	if (!value) {
		return {}
	}

	try {
		// Handle strings that might be JSON
		if (typeof value === "string") {
			return JSON.parse(value)
		}

		// Handle pre-existing objects
		if (typeof value === "object") {
			return { ...value }
		}

		return {}
	} catch (error) {
		console.warn("Alpha <Language Model API>: Failed to parse object:", error)
		return {}
	}
}

export const VSCODE_LM_STATEFUL_MARKER_MIME_TYPE = "stateful_marker"

type VsCodeLmModelIdentity = Pick<vscode.LanguageModelChat, "id" | "vendor" | "version">

/** Other wire protocols and the journal use restricted identifiers. Preserve the original on its owning call. */
export function getVsCodeLmCanonicalCallId(callId: string): string {
	if (callId.length <= OPENAI_CALL_ID_MAX_LENGTH && !/[^a-zA-Z0-9_-]/.test(callId) && !callId.startsWith("vslm_"))
		return callId
	return "vslm_" + createHash("sha256").update(callId, "utf16le").digest("base64url")
}

type LanguageModelTextPartLike = vscode.LanguageModelTextPart | { value: string }
type LanguageModelToolCallPartLike = vscode.LanguageModelToolCallPart | { callId: string; name: string; input: object }
type LanguageModelToolResultPartLike = vscode.LanguageModelToolResultPart | { callId: string; content: unknown[] }
type LanguageModelDataPartLike = vscode.LanguageModelDataPart | { mimeType: string; data: Uint8Array }

function hasVsCodeLmThinkingType(value: unknown): boolean {
	return typeof value === "object" && value !== null && "type" in value && value.type === "vscode_lm_thinking"
}

function toVsCodeLmThinkingPart(value: unknown, model?: VsCodeLmModelIdentity): VscodeLmThinking | undefined {
	if (!hasVsCodeLmThinkingType(value)) return undefined
	const thinking = snapshotVscodeLmThinking(value)
	if (
		!thinking ||
		(model &&
			((thinking.modelId !== undefined && thinking.modelId !== model.id) ||
				(thinking.modelVendor !== undefined && thinking.modelVendor !== model.vendor) ||
				(thinking.modelVersion !== undefined && thinking.modelVersion !== model.version)))
	) {
		return undefined
	}
	const constructor = (
		vscode as typeof vscode & {
			LanguageModelThinkingPart?: new (
				value: string | string[],
				id?: string,
				metadata?: VscodeLmThinking["metadata"],
			) => VscodeLmThinking
		}
	).LanguageModelThinkingPart
	// The exact host exposes this constructor at runtime, while stable typings
	// still omit it. Unsupported hosts cannot reconstruct private provider state.
	return typeof constructor === "function"
		? new constructor(thinking.value, thinking.id, thinking.metadata)
		: undefined
}

export function isLanguageModelTextPartLike(value: unknown): value is LanguageModelTextPartLike {
	return (
		value instanceof vscode.LanguageModelTextPart ||
		(typeof value === "object" &&
			value !== null &&
			"value" in value &&
			typeof (value as { value?: unknown }).value === "string")
	)
}

export function isLanguageModelToolCallPartLike(value: unknown): value is LanguageModelToolCallPartLike {
	return (
		value instanceof vscode.LanguageModelToolCallPart ||
		(typeof value === "object" &&
			value !== null &&
			"callId" in value &&
			"name" in value &&
			"input" in value &&
			typeof (value as { callId?: unknown }).callId === "string" &&
			typeof (value as { name?: unknown }).name === "string" &&
			typeof (value as { input?: unknown }).input === "object" &&
			(value as { input?: unknown }).input !== null)
	)
}

export function isLanguageModelToolResultPartLike(value: unknown): value is LanguageModelToolResultPartLike {
	return (
		value instanceof vscode.LanguageModelToolResultPart ||
		(typeof value === "object" &&
			value !== null &&
			"callId" in value &&
			"content" in value &&
			typeof (value as { callId?: unknown }).callId === "string" &&
			Array.isArray((value as { content?: unknown }).content))
	)
}

export function isLanguageModelDataPartLike(value: unknown): value is LanguageModelDataPartLike {
	return (
		value instanceof vscode.LanguageModelDataPart ||
		(typeof value === "object" &&
			value !== null &&
			"mimeType" in value &&
			"data" in value &&
			typeof (value as { mimeType?: unknown }).mimeType === "string" &&
			(value as { data?: unknown }).data instanceof Uint8Array)
	)
}

function convertAnthropicImagePart(
	part: Anthropic.ImageBlockParam,
): vscode.LanguageModelDataPart | vscode.LanguageModelTextPart {
	const source = part.source as { type?: string; media_type?: string; data?: string }

	if (source.type === "base64" && source.media_type && source.data) {
		return vscode.LanguageModelDataPart.image(Buffer.from(source.data, "base64"), source.media_type)
	}

	return new vscode.LanguageModelTextPart(
		`[Image (${source.type || "Unknown source-type"}): ${source.media_type || "unknown media-type"} not supported by VSCode LM API]`,
	)
}

function decodeVsCodeLmStatefulMarker(value: unknown): Uint8Array | undefined {
	if (typeof value !== "string" || value.length === 0) {
		return undefined
	}

	try {
		const decoded = Buffer.from(value, "base64")
		const normalizedInput = value.replace(/=+$/, "")
		const normalizedDecoded = decoded.toString("base64").replace(/=+$/, "")
		return decoded.length > 0 && normalizedInput === normalizedDecoded ? decoded : undefined
	} catch {
		return undefined
	}
}

export function convertToVsCodeLmMessages(
	anthropicMessages: Anthropic.Messages.MessageParam[],
	model?: VsCodeLmModelIdentity,
): vscode.LanguageModelChatMessage[] {
	const vsCodeLmMessages: vscode.LanguageModelChatMessage[] = []
	const hostCallIds = new Map<string, string>()

	for (const anthropicMessage of normalizeToolHistory(anthropicMessages)) {
		const hookContext = getLifecycleHookContextFallback(anthropicMessage)
		if (hookContext !== undefined) {
			vsCodeLmMessages.push(vscode.LanguageModelChatMessage.User(hookContext))
			continue
		}
		const marker =
			model && anthropicMessage.role === "assistant"
				? decodeVsCodeLmStatefulMarker(
						(anthropicMessage as { vscodeLmStatefulMarker?: unknown }).vscodeLmStatefulMarker,
					)
				: undefined
		if (typeof anthropicMessage.content === "string") {
			const message =
				anthropicMessage.role === "assistant"
					? vscode.LanguageModelChatMessage.Assistant(anthropicMessage.content)
					: vscode.LanguageModelChatMessage.User(anthropicMessage.content)
			if (marker) {
				message.content = [
					...message.content,
					new vscode.LanguageModelDataPart(marker, VSCODE_LM_STATEFUL_MARKER_MIME_TYPE),
				]
			}
			vsCodeLmMessages.push(message)
			continue
		}

		// Handle complex message structures
		switch (anthropicMessage.role) {
			case "user": {
				const contentParts: Array<
					vscode.LanguageModelTextPart | vscode.LanguageModelToolResultPart | vscode.LanguageModelDataPart
				> = []
				for (const part of anthropicMessage.content) {
					if (part.type === "tool_result") {
						const toolContentParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelDataPart> =
							typeof part.content === "string"
								? [new vscode.LanguageModelTextPart(part.content)]
								: (part.content?.map((content) =>
										content.type === "image"
											? convertAnthropicImagePart(content)
											: new vscode.LanguageModelTextPart(content.text),
									) ?? [new vscode.LanguageModelTextPart("")])
						contentParts.push(
							new vscode.LanguageModelToolResultPart(
								hostCallIds.get(part.tool_use_id) ?? part.tool_use_id,
								toolContentParts,
							),
						)
						hostCallIds.delete(part.tool_use_id)
					} else if (part.type === "image") {
						contentParts.push(convertAnthropicImagePart(part))
					} else if (part.type === "text") {
						contentParts.push(new vscode.LanguageModelTextPart(part.text))
					}
				}

				// Add single user message with all content parts
				vsCodeLmMessages.push(vscode.LanguageModelChatMessage.User(contentParts))
				break
			}

			case "assistant": {
				const contentParts: Array<
					| vscode.LanguageModelTextPart
					| vscode.LanguageModelToolCallPart
					| vscode.LanguageModelDataPart
					| VscodeLmThinking
				> = []
				for (const part of anthropicMessage.content) {
					const thinking = toVsCodeLmThinkingPart(part, model)
					if (thinking) {
						contentParts.push(thinking)
					} else if (part.type === "tool_use") {
						const source =
							"providerItem" in part ? snapshotProviderResponseItem(part.providerItem) : undefined
						let callId = part.id
						if (
							source?.protocol === "vscode-lm" &&
							model?.id === source.modelId &&
							model.vendor === source.providerId &&
							model.version === source.modelVersion
						) {
							if (getVsCodeLmCanonicalCallId(source.callId) !== part.id) {
								throw new Error("VS Code LM call identity does not match the canonical tool history.")
							}
							callId = source.callId
							hostCallIds.set(part.id, callId)
						}
						contentParts.push(
							new vscode.LanguageModelToolCallPart(
								callId,
								part.name,
								asObjectSafe(toFunctionToolInput(part.name, part.input)),
							),
						)
					} else if (part.type === "image") {
						contentParts.push(convertAnthropicImagePart(part))
					} else if (part.type === "text") {
						contentParts.push(new vscode.LanguageModelTextPart(part.text))
					}
				}

				// Marker-only messages still carry continuation state when thinking is unavailable.
				if (marker) {
					contentParts.push(new vscode.LanguageModelDataPart(marker, VSCODE_LM_STATEFUL_MARKER_MIME_TYPE))
				}

				// Unsupported host thinking must not fabricate an empty assistant turn.
				if (
					contentParts.length === 0 &&
					anthropicMessage.content.length > 0 &&
					anthropicMessage.content.every(hasVsCodeLmThinkingType)
				) {
					break
				}

				// Add the assistant message to the list of messages
				vsCodeLmMessages.push(
					vscode.LanguageModelChatMessage.Assistant(
						contentParts as Exclude<
							Parameters<typeof vscode.LanguageModelChatMessage.Assistant>[0],
							string
						>,
					),
				)
				break
			}
		}
	}

	return vsCodeLmMessages
}

/**
 * Extracts the text content from a VS Code Language Model chat message.
 * @param message A VS Code Language Model chat message.
 * @returns The extracted text content.
 */
export function extractTextCountFromMessage(message: vscode.LanguageModelChatMessage): string {
	let text = ""
	if (Array.isArray(message.content)) {
		for (const item of message.content) {
			if (isLanguageModelTextPartLike(item)) {
				text += item.value
			}
			if (isLanguageModelToolResultPartLike(item)) {
				text += item.callId
				for (const part of item.content) {
					if (isLanguageModelTextPartLike(part)) {
						text += part.value
					}
					if (isLanguageModelDataPartLike(part)) {
						text += part.mimeType
					}
				}
			}
			if (isLanguageModelToolCallPartLike(item)) {
				text += item.name
				text += item.callId
				if (item.input && Object.keys(item.input).length > 0) {
					try {
						text += JSON.stringify(item.input)
					} catch (error) {
						console.error("Alpha <Language Model API>: Failed to stringify tool call input:", error)
					}
				}
			}
			if (isLanguageModelDataPartLike(item)) {
				text += item.mimeType
			}
		}
	} else if (typeof message.content === "string") {
		text += message.content
	}
	return text
}
