import type OpenAI from "openai"

import {
	normalizeAssistantMessageMetadata,
	snapshotNativeCompactionCheckpoint,
	snapshotProviderResponseItem,
	type AssistantMessageMetadata,
	type ProviderResponseItem,
} from "@alpha-code/types"

import type { ApiInstructionFragment } from "../index"
import { normalizeToolHistory, toToolArgumentsString } from "../transform/tool-history"
import { getOpenAiImageUrl } from "../transform/openai-format"
import { getLifecycleHookDeveloperContext } from "../transform/lifecycle-hook-context"
import { getNativeOpenAiModelCapabilities } from "./utils/openai-model-capabilities"
import { t } from "../../i18n"
import { OPENAI_CALL_ID_MAX_LENGTH, truncateOpenAiCallId } from "../../utils/tool-id"
import { canReplayMessageProviderState } from "../../core/task-persistence/providerStateScope"

const APPLY_PATCH_DESCRIPTION =
	"The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON."

// Match the Codex patch wire contract at e0ef5a1a0f6421601baaa679fb37eddaa4e9c8c1
// (reviewed 2026-09-25). The host parser and path policy remain authoritative.
const APPLY_PATCH_GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`

/**
 * Transport selection and freeform tool support are distinct capabilities.
 * Compatible endpoints retain JSON functions unless explicitly supported.
 */
export function supportsOpenAiResponsesFreeformApplyPatch(
	modelId: string,
	baseUrl?: string,
	useAzure?: boolean,
): boolean {
	return getNativeOpenAiModelCapabilities(modelId, baseUrl, useAzure)?.freeformApplyPatch === true
}

export function toOpenAiResponsesTools(
	tools: readonly OpenAI.Chat.ChatCompletionTool[] | undefined,
	freeformApplyPatch = true,
): OpenAI.Responses.Tool[] | undefined {
	if (!tools) return undefined

	const result: OpenAI.Responses.Tool[] = []
	for (const tool of tools) {
		if (tool.type !== "function") return undefined
		const definition = tool.function
		if (definition.name === "apply_patch" && freeformApplyPatch) {
			result.push({
				type: "custom",
				name: definition.name,
				description: APPLY_PATCH_DESCRIPTION,
				format: { type: "grammar", syntax: "lark", definition: APPLY_PATCH_GRAMMAR },
			})
			continue
		}

		result.push({
			type: "function",
			name: definition.name,
			...(definition.description !== undefined ? { description: definition.description } : {}),
			parameters: (definition.parameters ?? null) as Record<string, unknown> | null,
			strict: definition.strict ?? false,
		})
	}

	return result
}

export function toOpenAiResponsesToolChoice(
	choice: OpenAI.Chat.ChatCompletionCreateParams["tool_choice"] | undefined,
	freeformApplyPatch = true,
): OpenAI.Responses.ResponseCreateParamsNonStreaming["tool_choice"] | undefined {
	if (choice === undefined || typeof choice === "string") return choice
	if (choice.type !== "function") return undefined

	const name = choice.function.name
	return name === "apply_patch" && freeformApplyPatch ? { type: "custom", name } : { type: "function", name }
}

export function buildOpenAiResponsesInput(
	systemPrompt: string,
	instructionFragments: readonly ApiInstructionFragment[] | undefined,
	messages: readonly unknown[],
	store: boolean | undefined,
	freeformApplyPatch = true,
	options: ResponsesReplayOptions = {},
): OpenAI.Responses.ResponseInputItem[] {
	const input: OpenAI.Responses.ResponseInputItem[] = []
	const instructions = instructionFragments ?? [{ role: "system" as const, content: systemPrompt }]
	for (const fragment of instructions) {
		if (!fragment.content) continue
		input.push({ role: fragment.role, content: fragment.content })
	}

	const instructionCount = input.length
	const callNames = new Map<string, string>()
	const overlengthItems: Array<{ call_id: string }> = []
	const appendToolItem = (item: OpenAI.Responses.ResponseInputItem & { call_id: string }) => {
		input.push(item)
		if (item.call_id.length > OPENAI_CALL_ID_MAX_LENGTH) overlengthItems.push(item)
	}
	// Native compaction receives the saved transcript directly, before Task's request filtering.
	const destination = { provider: options.providerId ?? "", modelId: options.modelId ?? "" }
	for (const candidate of normalizeToolHistory(messages)) {
		if (!isRecord(candidate)) continue
		const replayOpaqueState = canReplayMessageProviderState(candidate, destination)
		const replayOptions = replayOpaqueState ? options : {}
		if (candidate.native_compaction !== undefined) {
			const checkpoint = snapshotNativeCompactionCheckpoint(candidate.native_compaction)
			if (
				!checkpoint ||
				checkpoint.provider !== replayOptions.providerId ||
				checkpoint.modelId !== replayOptions.modelId
			) {
				throw new Error("Native compaction checkpoint requires its original supported provider and model")
			}
			// Runtime-validated provider JSON is opaque here. SDK 5.12.2 predates
			// compaction items; preserve the documented output window without pruning.
			const currentInstructions = input.splice(0, instructionCount)
			input.push(
				...(checkpoint.output as unknown as OpenAI.Responses.ResponseInputItem[]),
				...currentInstructions,
			)
			continue
		}
		const hookContext = getLifecycleHookDeveloperContext(candidate)
		if (hookContext !== undefined) {
			input.push({ role: "developer", content: hookContext })
			continue
		}
		if (candidate.type === "reasoning") {
			if (!replayOpaqueState) continue
			const item = toReasoningInput(candidate, store, options.preserveReasoningIds)
			if (item) input.push(item)
			continue
		}

		if (candidate.role !== "user" && candidate.role !== "assistant") continue
		if (typeof candidate.content === "string") {
			const metadata = getAssistantEnvelopeMetadata(candidate)
			if (candidate.content || (candidate.role === "assistant" && hasAssistantMessageMetadata(metadata))) {
				input.push(
					candidate.role === "assistant"
						? toAssistantMessageInput(candidate.content, metadata, replayOptions)
						: { role: "user", content: candidate.content },
				)
			}
			continue
		}
		if (!Array.isArray(candidate.content)) continue

		if (candidate.role === "user") {
			let content: Array<OpenAI.Responses.ResponseInputText | OpenAI.Responses.ResponseInputImage> = []
			const flushUserContent = () => {
				if (content.length > 0) input.push({ role: "user", content })
				content = []
			}

			for (const block of candidate.content) {
				if (isToolResult(block)) {
					flushUserContent()
					const toolName = callNames.get(block.tool_use_id)
					const { output, imageContent } = toolResultContent(block.content)
					appendToolItem(
						toolName === "apply_patch" && freeformApplyPatch
							? { type: "custom_tool_call_output", call_id: block.tool_use_id, output }
							: { type: "function_call_output", call_id: block.tool_use_id, output },
					)
					if (imageContent.length > 0) input.push({ role: "user", content: imageContent })
					continue
				}
				if (!isRecord(block)) continue
				if (block.type === "text" && typeof block.text === "string" && block.text) {
					content.push({ type: "input_text", text: block.text })
				} else if (block.type === "image") {
					const image = toInputImage(block.source)
					if (image) content.push(image)
				}
			}
			flushUserContent()
			continue
		}

		const messageMetadata = getAssistantEnvelopeMetadata(candidate)
		if (
			candidate.content.length === 0 &&
			(candidate.type === "message" || hasAssistantMessageMetadata(messageMetadata))
		) {
			input.push(toAssistantMessageInput([], messageMetadata, replayOptions))
			continue
		}
		let pendingText:
			| {
					metadata: AssistantMessageMetadata
					content: Array<OpenAI.Responses.ResponseOutputText | OpenAI.Responses.ResponseOutputRefusal>
			  }
			| undefined
		const flushAssistantText = () => {
			if (!pendingText) return
			input.push(toAssistantMessageInput(pendingText.content, pendingText.metadata, replayOptions))
			pendingText = undefined
		}
		for (const block of candidate.content) {
			if (!isRecord(block)) continue
			const metadata = { ...messageMetadata, ...normalizeAssistantMessageMetadata(block) }
			const part = toAssistantTextPart(
				block,
				candidate.type === "message" || hasAssistantMessageMetadata(metadata),
			)
			if (part) {
				if (pendingText && belongsToSameAssistantMessage(pendingText.metadata, metadata)) {
					pendingText.content.push(part)
				} else {
					flushAssistantText()
					pendingText = { metadata, content: [part] }
				}
				continue
			}
			flushAssistantText()
			if (block.type === "reasoning") {
				if (!replayOpaqueState) continue
				const reasoningItem = toReasoningInput(block, store, options.preserveReasoningIds)
				if (reasoningItem) {
					input.push(reasoningItem)
				} else if (typeof block.text === "string" && block.text) {
					input.push({ role: "assistant", content: block.text })
				}
				continue
			}
			if (!isToolUse(block)) continue
			callNames.set(block.id, block.name)
			const source = replayProviderItem(block.providerItem, replayOptions)
			const nativeMetadata =
				source?.itemType ===
				(block.name === "apply_patch" && freeformApplyPatch ? "custom_tool_call" : "function_call")
					? {
							...(source.id !== undefined ? { id: source.id } : {}),
							...(source.status !== undefined ? { status: source.status } : {}),
							...(source.namespace !== undefined ? { namespace: source.namespace } : {}),
						}
					: {}
			if (block.name === "apply_patch" && freeformApplyPatch) {
				const patch =
					typeof block.rawArguments === "string"
						? block.rawArguments
						: typeof block.input === "string"
							? block.input
							: isRecord(block.input) && typeof block.input.patch === "string"
								? block.input.patch
								: JSON.stringify(block.input)
				// The pinned SDK omits additive status/namespace fields on custom calls.
				const nativeCall = {
					type: "custom_tool_call" as const,
					call_id: block.id,
					name: block.name,
					input: patch,
					...nativeMetadata,
				}
				appendToolItem(nativeCall)
			} else {
				appendToolItem({
					type: "function_call",
					call_id: block.id,
					name: block.name,
					arguments: toToolArgumentsString(block),
					...nativeMetadata,
				})
			}
		}
		flushAssistantText()
	}

	if (overlengthItems.length) {
		// Reserve every in-range ID first, including later calls and opaque native checkpoint items.
		// Only new wire objects are rewritten. The saved transcript retains its original IDs.
		const reserved = new Set<string>()
		for (const item of input) {
			if (
				"call_id" in item &&
				typeof item.call_id === "string" &&
				item.call_id.length <= OPENAI_CALL_ID_MAX_LENGTH
			)
				reserved.add(item.call_id)
		}
		const aliases = new Map<string, string>()
		for (const item of overlengthItems) {
			const original = item.call_id
			let alias = aliases.get(original)
			if (alias === undefined) {
				const preferred = truncateOpenAiCallId(original)
				alias = preferred
				for (let attempt = 1; reserved.has(alias); attempt++) {
					const suffix = `_${attempt}`
					alias = preferred.slice(0, OPENAI_CALL_ID_MAX_LENGTH - suffix.length) + suffix
				}
				aliases.set(original, alias)
				reserved.add(alias)
			}
			item.call_id = alias
		}
	}
	return input
}

interface ResponsesReplayOptions {
	preserveReasoningIds?: boolean
	providerId?: string
	modelId?: string
}

type OpenAiResponseItem = Extract<ProviderResponseItem, { protocol: "openai-responses" }>

function replayProviderItem(value: unknown, options: ResponsesReplayOptions): OpenAiResponseItem | undefined {
	const source = snapshotProviderResponseItem(value)
	return source?.protocol === "openai-responses" &&
		source.providerId === options.providerId &&
		source.modelId === options.modelId
		? source
		: undefined
}

function replayMessageContent(
	content: string | Array<OpenAI.Responses.ResponseOutputText | OpenAI.Responses.ResponseOutputRefusal>,
	source: OpenAiResponseItem,
): { content: Array<OpenAI.Responses.ResponseOutputText | OpenAI.Responses.ResponseOutputRefusal> } | undefined {
	if (!source.content) return undefined
	const text =
		typeof content === "string"
			? content
			: content.map((part) => (part.type === "output_text" ? part.text : part.refusal)).join("")
	// Metadata never replaces canonical text or introduces a missing provider part.
	if (source.content.reduce((length, part) => length + part.length, 0) !== text.length) return undefined
	let offset = 0
	return {
		content: source.content.map((part) => {
			const value = text.slice(offset, (offset += part.length))
			return part.type === "refusal"
				? { type: "refusal", refusal: value }
				: ({
						type: "output_text",
						text: value,
						annotations: part.annotations ?? [],
						...(part.logprobs !== undefined ? { logprobs: part.logprobs } : {}),
					} as OpenAI.Responses.ResponseOutputText)
		}),
	}
}

function getAssistantEnvelopeMetadata(candidate: Record<string, unknown>): AssistantMessageMetadata {
	// Native ApiMessage.id identifies the response envelope, not a source message.
	// Raw Responses messages declare their type; native histories use messageId.
	return normalizeAssistantMessageMetadata({
		id: candidate.type === "message" ? candidate.id : candidate.messageId,
		phase: candidate.phase,
		outputIndex: candidate.outputIndex,
		providerItem: candidate.providerItem,
	})
}

function belongsToSameAssistantMessage(left: AssistantMessageMetadata, right: AssistantMessageMetadata): boolean {
	// A phase alone classifies text; it does not identify one provider message.
	return (
		(left.id !== undefined || left.outputIndex !== undefined) &&
		left.id === right.id &&
		left.phase === right.phase &&
		left.outputIndex === right.outputIndex
	)
}

function hasAssistantMessageMetadata(metadata: AssistantMessageMetadata): boolean {
	return metadata.id !== undefined || metadata.phase !== undefined || metadata.outputIndex !== undefined
}

function toAssistantMessageInput(
	content: string | Array<OpenAI.Responses.ResponseOutputText | OpenAI.Responses.ResponseOutputRefusal>,
	metadata: AssistantMessageMetadata,
	options: ResponsesReplayOptions,
): OpenAI.Responses.ResponseInputItem {
	const source = replayProviderItem(metadata.providerItem, options)
	if (metadata.id === undefined && metadata.phase === undefined && source?.itemType !== "message") {
		return {
			role: "assistant",
			content:
				typeof content === "string"
					? content
					: content.map((part) => (part.type === "output_text" ? part.text : part.refusal)).join(""),
		}
	}
	const item = {
		type: "message" as const,
		role: "assistant" as const,
		content:
			typeof content === "string" ? [{ type: "output_text" as const, text: content, annotations: [] }] : content,
		...(metadata.id !== undefined ? { id: metadata.id } : {}),
		...(metadata.phase !== undefined ? { phase: metadata.phase } : {}),
		...(source?.itemType === "message"
			? {
					...(source.status !== undefined ? { status: source.status } : {}),
					...(replayMessageContent(content, source) ?? {}),
				}
			: {}),
	}
	// The pinned SDK predates message phase and optional replay IDs. Native
	// Responses keeps the exact Codex protocol phase, including partial_answer
	// (27065a91ccbf5ba8532844be3777fcf83b77820d, reviewed 2026-10-11).
	return item as unknown as OpenAI.Responses.ResponseInputItem
}

function toAssistantTextPart(
	block: Record<string, unknown>,
	retainEmpty: boolean,
): OpenAI.Responses.ResponseOutputText | OpenAI.Responses.ResponseOutputRefusal | undefined {
	if (
		(block.type === "text" || block.type === "output_text") &&
		typeof block.text === "string" &&
		(block.text || retainEmpty)
	) {
		return { type: "output_text", text: block.text, annotations: [] }
	}
	if (block.type === "refusal" && typeof block.refusal === "string" && (block.refusal || retainEmpty)) {
		return { type: "refusal", refusal: block.refusal }
	}
	return undefined
}

export function normalizeOpenAiCustomToolInput(name: string, input: string): string {
	return name === "apply_patch" ? JSON.stringify({ patch: input }) : input
}

export function encodeOpenAiCustomToolInputDelta(name: string, input: string): string {
	if (name !== "apply_patch") return input
	return JSON.stringify(input).slice(1, -1)
}

function toReasoningInput(
	candidate: Record<string, unknown>,
	store: boolean | undefined,
	preserveReasoningIds = false,
): OpenAI.Responses.ResponseInputItem | undefined {
	if (typeof candidate.encrypted_content !== "string") return undefined
	const item = {
		type: "reasoning" as const,
		encrypted_content: candidate.encrypted_content,
		summary: Array.isArray(candidate.summary) ? candidate.summary : [],
		...((store !== false || preserveReasoningIds) && typeof candidate.id === "string" ? { id: candidate.id } : {}),
	}
	// OpenAI accepts stateless reasoning items without an id when store is false.
	return item as unknown as OpenAI.Responses.ResponseInputItem
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isToolResult(value: unknown): value is { type: "tool_result"; tool_use_id: string; content?: unknown } {
	return isRecord(value) && value.type === "tool_result" && typeof value.tool_use_id === "string"
}

function isToolUse(value: unknown): value is {
	type: "tool_use"
	id: string
	name: string
	input: unknown
	rawArguments?: unknown
	providerItem?: unknown
} {
	return (
		isRecord(value) && value.type === "tool_use" && typeof value.id === "string" && typeof value.name === "string"
	)
}

function toolResultContent(content: unknown): {
	output: string
	imageContent: Array<OpenAI.Responses.ResponseInputText | OpenAI.Responses.ResponseInputImage>
} {
	if (typeof content === "string") return { output: content || "(empty)", imageContent: [] }
	if (!Array.isArray(content)) return { output: "(empty)", imageContent: [] }
	const text: string[] = []
	const imageContent: Array<OpenAI.Responses.ResponseInputText | OpenAI.Responses.ResponseInputImage> = []
	let imageCount = 0
	for (const part of content) {
		if (!isRecord(part)) continue
		if (part.type === "image") {
			const image = toInputImage(part.source)
			if (image) {
				const label = t("tools:mcpMedia.imageLabel", { index: ++imageCount })
				// The installed Responses SDK requires string tool output. Keep its media slot explicit.
				text.push(t("tools:mcpMedia.imageAttachedFollowing", { label }))
				imageContent.push(
					{ type: "input_text", text: t("tools:mcpMedia.followingImageLabel", { label }) },
					image,
				)
			} else {
				text.push(t("tools:mcpMedia.imageSourceUnsupported"))
			}
		} else if (typeof part.text === "string" && part.text) {
			text.push(part.text)
		}
	}
	return { output: text.join("\n") || "(empty)", imageContent }
}

function toInputImage(source: unknown): OpenAI.Responses.ResponseInputImage | undefined {
	const url = getOpenAiImageUrl(source)
	return url === undefined ? undefined : { type: "input_image", image_url: url, detail: "auto" }
}
