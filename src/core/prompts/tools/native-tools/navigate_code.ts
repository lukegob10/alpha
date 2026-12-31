import type OpenAI from "openai"
import { NAVIGATION_INPUT_LIMITS, NAVIGATION_POSITION_OPERATIONS } from "@alpha-code/types"

export default {
	type: "function",
	function: {
		name: "navigate_code",
		description:
			"Find workspace_symbols with path '.' and query, or document_symbols with a file and optional query. For other operations use path, line and column from search_files or a symbol location. Set preview=true for bounded source excerpts.",
		parameters: {
			type: "object",
			properties: {
				operation: {
					type: "string",
					enum: [...NAVIGATION_POSITION_OPERATIONS, "workspace_symbols", "document_symbols"],
				},
				path: { type: "string", minLength: 1, maxLength: NAVIGATION_INPUT_LIMITS.path },
				query: { type: ["string", "null"], minLength: 1, maxLength: NAVIGATION_INPUT_LIMITS.query },
				line: { type: ["integer", "null"], minimum: 1, description: "One-based line." },
				column: { type: ["integer", "null"], minimum: 1, description: "One-based UTF-16 column." },
				expected_text: {
					type: ["string", "null"],
					minLength: 1,
					maxLength: NAVIGATION_INPUT_LIMITS.expectedText,
					description: "Reject stale positions unless this exact text starts there.",
				},
				preview: { type: ["boolean", "null"] },
			},
			required: ["operation", "path"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
