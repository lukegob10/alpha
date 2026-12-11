import { ApiMessage } from "../../core/task-persistence/apiMessages"

import { ApiHandler } from "../index"

/* Removes image blocks from messages if they are not supported by the Api Handler */
export function maybeRemoveImageBlocks(messages: ApiMessage[], apiHandler: ApiHandler): ApiMessage[] {
	// Check model capability ONCE instead of for every message
	const supportsImages = apiHandler.getModel().info.supportsImages

	return messages.map((message) => {
		// Handle array content (could contain image blocks).
		let { content } = message
		if (Array.isArray(content)) {
			if (!supportsImages) {
				// Replacing media with fallback text cannot establish a matching text-only hook.
				if (message.hook_prompt && content.some((part) => part.type === "image")) {
					const { hook_prompt: _provenance, ...remaining } = message
					message = remaining
				}
				// Convert image blocks to text descriptions.
				content = content.map((block) => {
					if (block.type === "image") {
						// Convert image blocks to text descriptions.
						// Note: We can't access the actual image content/url due to API limitations,
						// but we can indicate that an image was present in the conversation.
						return {
							type: "text",
							text: "[Referenced image in conversation]",
						}
					}
					if (
						block.type === "tool_result" &&
						Array.isArray(block.content) &&
						block.content.some((part) => part.type === "image")
					) {
						return {
							...block,
							content: block.content.map((part) =>
								part.type === "image"
									? { type: "text" as const, text: "[Referenced image in conversation]" }
									: part,
							),
						}
					}
					return block
				})
			}
		}
		return { ...message, content }
	})
}
