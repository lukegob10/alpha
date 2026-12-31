import type OpenAI from "openai"
import { SEARCH_FILES_INPUT_LIMITS } from "@alpha-code/types"

const queryProperties = {
	path: {
		type: "string",
		minLength: 1,
		maxLength: SEARCH_FILES_INPUT_LIMITS.path,
		description: 'Workspace directory to search recursively. Use "." for the root.',
	},
	regex: {
		type: "string",
		minLength: 1,
		maxLength: SEARCH_FILES_INPUT_LIMITS.regex,
		description: "Rust regex or, with literal=true, exact text.",
	},
	file_pattern: {
		type: ["string", "null"],
		maxLength: SEARCH_FILES_INPUT_LIMITS.filePattern,
		description: "Optional positive glob using *, ? or **, e.g. *.ts or src/**/*.ts.",
	},
	output_mode: {
		type: ["string", "null"],
		enum: ["content", "files", "count", null],
		description: "Numbered snippets (default), matching paths, or per-file occurrence counts.",
	},
	literal: { type: ["boolean", "null"] },
}

export default {
	type: "function",
	function: {
		name: "search_files",
		description:
			"Search non-hidden workspace file contents, respecting ignore rules. Supply path and regex or a queries batch. Truncated results and counts are partial.",
		strict: false,
		parameters: {
			type: "object",
			properties: {
				...queryProperties,
				queries: {
					type: "array",
					minItems: 1,
					maxItems: SEARCH_FILES_INPUT_LIMITS.queries,
					items: {
						type: "object",
						properties: queryProperties,
						required: ["path", "regex"],
						additionalProperties: false,
					},
				},
			},
			required: [],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
