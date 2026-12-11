import type { AssistantMessageMetadata } from "@alpha-code/types"

import type { TextContent, ToolUse, McpToolUse } from "../../shared/tools"

export type AssistantMessageContent =
	| (TextContent & { source?: AssistantMessageMetadata; previewMessageTs?: number })
	| { type: "reasoning"; content: string; partial: boolean; previewMessageTs?: number }
	| ToolUse
	| McpToolUse
