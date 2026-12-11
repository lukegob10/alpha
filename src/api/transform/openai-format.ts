import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { normalizeAssistantMessageMetadata, type AssistantMessageMetadata } from "@alpha-code/types"

import { normalizeToolHistory, toToolArgumentsString } from "./tool-history"
import { getLifecycleHookDeveloperContext } from "./lifecycle-hook-context"
import { t } from "../../i18n"

/** Saved histories can contain URL images even though the pinned Anthropic SDK types only base64 sources. */
export function getOpenAiImageUrl(source: unknown): string | undefined {
	if (!source || typeof source !== "object" || !("type" in source)) return undefined
	if (source.type === "url" && "url" in source && typeof source.url === "string") return source.url
	if (
		source.type === "base64" &&
		"media_type" in source &&
		typeof source.media_type === "string" &&
		"data" in source &&
		typeof source.data === "string"
	) {
		return `data:${source.media_type};base64,${source.data}`
	}
	return undefined
}

export function toOpenAiChatImage(
	part: Anthropic.ImageBlockParam,
): OpenAI.Chat.ChatCompletionContentPartImage | OpenAI.Chat.ChatCompletionContentPartText {
	const url = getOpenAiImageUrl(part.source)
	return url === undefined
		? { type: "text", text: t("tools:mcpMedia.imageSourceUnsupported") }
		: { type: "image_url", image_url: { url } }
}

/**
 * Options for converting Anthropic messages to OpenAI format.
 */
export interface ConvertToOpenAiMessagesOptions {
	/** Router reasoning blocks are opaque transactions and must retain their original IDs. */
	preserveReasoningDetails?: boolean
	/**
	 * Optional function to normalize tool call IDs for providers with strict ID requirements.
	 * When provided, this function will be applied to all tool_use IDs and tool_result tool_use_ids.
	 * This allows callers to declare provider-specific ID format requirements.
	 */
	normalizeToolCallId?: (id: string) => string
	/**
	 * If true, merge text content after tool_results into the last tool message
	 * instead of creating a separate user message. This is critical for providers
	 * with reasoning/thinking models (like DeepSeek-reasoner, GLM-4.7, etc.) where
	 * a user message after tool results causes the model to drop all previous
	 * reasoning_content. Default is false for backward compatibility.
	 */
	mergeToolResultText?: boolean
}

/** Chat has no phase field. Keep known source text boundaries as assistant messages. */
function assistantTextGroups(content: Anthropic.Messages.ContentBlockParam[]): string[] | undefined {
	if (
		!content.some((part) => {
			if (part.type !== "text") return false
			return Object.keys(normalizeAssistantMessageMetadata(part)).length > 0
		})
	)
		return undefined

	const groups: string[] = []
	let previous: AssistantMessageMetadata | undefined
	for (const part of content) {
		if (part.type !== "text") {
			previous = undefined
			continue
		}
		const metadata = normalizeAssistantMessageMetadata(part)
		if (
			previous &&
			(previous.id !== undefined || previous.outputIndex !== undefined || previous.phase === undefined) &&
			previous.id === metadata.id &&
			previous.phase === metadata.phase &&
			previous.outputIndex === metadata.outputIndex
		) {
			const separator = previous.id === undefined && previous.outputIndex === undefined ? "\n" : ""
			groups[groups.length - 1] += `${separator}${part.text}`
		} else {
			groups.push(part.text)
		}
		previous = metadata
	}
	return groups
}

export function convertToOpenAiMessages(
	anthropicMessages: Anthropic.Messages.MessageParam[],
	options?: ConvertToOpenAiMessagesOptions,
): OpenAI.Chat.ChatCompletionMessageParam[] {
	const openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = []

	const mapReasoningDetails = (details: unknown): any[] | undefined => {
		if (!Array.isArray(details)) {
			return undefined
		}

		if (options?.preserveReasoningDetails) return details

		return details.map((detail: any) => {
			// Strip `id` from openai-responses-v1 blocks because OpenAI's Responses API
			// requires `store: true` to persist reasoning blocks. Since we manage
			// conversation state client-side, we don't use `store: true`, and sending
			// back the `id` field causes a 404 error.
			if (detail?.format === "openai-responses-v1" && detail?.id) {
				const { id, ...rest } = detail
				return rest
			}
			return detail
		})
	}

	// Use provided normalization function or identity function
	const normalizeId = options?.normalizeToolCallId ?? ((id: string) => id)

	for (const anthropicMessage of normalizeToolHistory(anthropicMessages)) {
		const hookContext = getLifecycleHookDeveloperContext(anthropicMessage)
		if (hookContext !== undefined) {
			openAiMessages.push({ role: "developer", content: hookContext })
			continue
		}
		if (typeof anthropicMessage.content === "string") {
			// Some upstream transforms
			// will convert a single text block into a string for compactness.
			// If a message also contains historical reasoning_details,
			// we must preserve it here as well.
			const messageWithDetails = anthropicMessage as any
			const baseMessage: OpenAI.Chat.ChatCompletionMessageParam & { reasoning_details?: any[] } = {
				role: anthropicMessage.role,
				content: anthropicMessage.content,
			}

			if (anthropicMessage.role === "assistant") {
				const mapped = mapReasoningDetails(messageWithDetails.reasoning_details)
				if (mapped) {
					;(baseMessage as any).reasoning_details = mapped
				}
			}

			openAiMessages.push(baseMessage)
		} else {
			// image_url.url is base64 encoded image data
			// ensure it contains the content-type of the image: data:image/png;base64,
			/*
        { role: "user", content: "" | { type: "text", text: string } | { type: "image_url", image_url: { url: string } } },
         // content required unless tool_calls is present
        { role: "assistant", content?: "" | null, tool_calls?: [{ id: "", function: { name: "", arguments: "" }, type: "function" }] },
        { role: "tool", tool_call_id: "", content: ""}
         */
			if (anthropicMessage.role === "user") {
				const { nonToolMessages, toolMessages } = anthropicMessage.content.reduce<{
					nonToolMessages: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam)[]
					toolMessages: Anthropic.ToolResultBlockParam[]
				}>(
					(acc, part) => {
						if (part.type === "tool_result") {
							acc.toolMessages.push(part)
						} else if (part.type === "text" || part.type === "image") {
							acc.nonToolMessages.push(part)
						} // user cannot send tool_use messages
						return acc
					},
					{ nonToolMessages: [], toolMessages: [] },
				)

				// Process tool result messages FIRST since they must follow the tool use messages
				const toolResultImages: OpenAI.Chat.ChatCompletionContentPartImage[] = []
				toolMessages.forEach((toolMessage) => {
					// The Anthropic SDK allows tool results to be a string or an array of text and image blocks, enabling rich and structured content. In contrast, the OpenAI SDK only supports tool results as a single string, so we map the Anthropic tool result parts into one concatenated string to maintain compatibility.
					let content: string

					if (typeof toolMessage.content === "string") {
						content = toolMessage.content
					} else {
						content =
							toolMessage.content
								?.map((part) => {
									if (part.type === "image") {
										const image = toOpenAiChatImage(part)
										if (image.type === "text") return image.text
										toolResultImages.push(image)
										return "(see following user message for image)"
									}
									return part.text
								})
								.join("\n") ?? ""
					}
					openAiMessages.push({
						role: "tool",
						tool_call_id: normalizeId(toolMessage.tool_use_id),
						// Use "(empty)" placeholder for empty content to satisfy providers that require non-empty content
						content: content || "(empty)",
					})
				})

				// Chat tool messages have string content. Send images after all matching
				// tool results so their call IDs remain adjacent to the assistant calls.
				if (toolResultImages.length > 0) {
					openAiMessages.push({
						role: "user",
						content: toolResultImages,
					})
				}

				// Process non-tool messages
				// Filter out empty text blocks to prevent "must include at least one parts field" error
				// from providers that require non-empty content. Images always have content (base64 data).
				const filteredNonToolMessages = nonToolMessages.filter(
					(part) => part.type === "image" || (part.type === "text" && part.text),
				)

				if (filteredNonToolMessages.length > 0) {
					// Check if we should merge text into the last tool message
					// This is critical for reasoning/thinking models where a user message
					// after tool results causes the model to drop all previous reasoning_content
					const hasOnlyTextContent = filteredNonToolMessages.every((part) => part.type === "text")
					const hasToolMessages = toolMessages.length > 0
					const shouldMergeIntoToolMessage =
						options?.mergeToolResultText &&
						hasToolMessages &&
						hasOnlyTextContent &&
						toolResultImages.length === 0

					if (shouldMergeIntoToolMessage) {
						// Merge text content into the last tool message
						const lastToolMessage = openAiMessages[
							openAiMessages.length - 1
						] as OpenAI.Chat.ChatCompletionToolMessageParam
						if (lastToolMessage?.role === "tool") {
							const additionalText = filteredNonToolMessages
								.map((part) => (part as Anthropic.TextBlockParam).text)
								.join("\n")
							lastToolMessage.content = `${lastToolMessage.content}\n\n${additionalText}`
						}
					} else {
						// Standard behavior: add user message with text/image content
						openAiMessages.push({
							role: "user",
							content: filteredNonToolMessages.map((part) => {
								if (part.type === "image") return toOpenAiChatImage(part)
								return { type: "text", text: part.text }
							}),
						})
					}
				}
			} else if (anthropicMessage.role === "assistant") {
				const textGroups = assistantTextGroups(anthropicMessage.content)
				const { nonToolMessages, toolMessages } = anthropicMessage.content.reduce<{
					nonToolMessages: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam)[]
					toolMessages: Anthropic.ToolUseBlockParam[]
				}>(
					(acc, part) => {
						if (part.type === "tool_use") {
							acc.toolMessages.push(part)
						} else if (part.type === "text" || part.type === "image") {
							acc.nonToolMessages.push(part)
						} // assistant cannot send tool_result messages
						return acc
					},
					{ nonToolMessages: [], toolMessages: [] },
				)

				// Process non-tool messages
				let content: string | undefined
				if (nonToolMessages.length > 0) {
					content =
						textGroups?.at(-1) ??
						nonToolMessages
							.map((part) => {
								if (part.type === "image") {
									return "" // impossible as the assistant cannot send images
								}
								return part.text
							})
							.join("\n")
				}

				// Process tool use messages
				let tool_calls: OpenAI.Chat.ChatCompletionMessageToolCall[] = toolMessages.map((toolMessage) => ({
					id: normalizeId(toolMessage.id),
					type: "function",
					function: {
						name: toolMessage.name,
						// json string
						arguments: toToolArgumentsString(toolMessage),
					},
				}))

				// Check if the message has reasoning_details (preserved from historical provider responses)
				const messageWithDetails = anthropicMessage as any

				// Build message with reasoning_details BEFORE tool_calls to preserve
				// the order expected by providers like Alpha. Property order matters
				// when sending messages back to some APIs.
				const baseMessage: OpenAI.Chat.ChatCompletionAssistantMessageParam & {
					reasoning_details?: any[]
				} = {
					role: "assistant",
					// Use empty string instead of undefined for providers that require non-empty content
					// that require every message to have content in the "parts" field
					content: content ?? "",
				}

				// Pass through reasoning_details to preserve the original shape from the API.
				// The `id` field is stripped from openai-responses-v1 blocks (see mapReasoningDetails).
				const mapped = mapReasoningDetails(messageWithDetails.reasoning_details)
				if (mapped) {
					baseMessage.reasoning_details = mapped
				}

				// Add tool_calls after reasoning_details
				// Cannot be an empty array. API expects an array with minimum length 1, and will respond with an error if it's empty
				if (tool_calls.length > 0) {
					baseMessage.tool_calls = tool_calls
				}

				// Chat requires results adjacent to the assistant tool-call envelope.
				// Keep opaque reasoning and all calls on that last envelope, without
				// copying source phases or provider state onto the preceding text.
				for (const text of textGroups?.slice(0, -1) ?? []) {
					openAiMessages.push({ role: "assistant", content: text })
				}
				openAiMessages.push(baseMessage)
			}
		}
	}

	return openAiMessages
}
