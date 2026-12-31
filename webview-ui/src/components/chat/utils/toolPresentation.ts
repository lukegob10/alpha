import { todoItemSchema } from "@alpha-code/types"
import { z } from "zod"

import { createMessagePayloadSelector } from "./messagePayload"

const optionalText = z.string().optional()
const optionalCount = z.number().optional()
const optionalFlag = z.boolean().optional()
const searchOptions = {
	filePattern: optionalText,
	literal: optionalFlag,
	outputMode: z.enum(["content", "files", "count"]).optional(),
	searchStatus: z.enum(["success", "error"]).optional(),
}
const fileSchema = z.object({ path: z.string(), key: optionalText })
const diffPreviewSchema = z.object({
	path: optionalText,
	diff: optionalText,
	originalContent: optionalText,
	finalContent: optionalText,
})
const diffStatsSchema = z.object({ added: z.number(), removed: z.number() }).optional()
const transcriptTodoSchema = todoItemSchema.extend({ id: optionalText, status: optionalText })
export type TranscriptTodo = z.infer<typeof transcriptTodoSchema>

// Historical rows can omit fields that the current tool producers supply.
// Validate what the renderer consumes while retaining metadata used by legacy batching.
const toolPresentationSchema = diffPreviewSchema
	.extend({
		tool: z.string(),
		content: optionalText,
		reason: optionalText,
		mode: optionalText,
		query: optionalText,
		regex: optionalText,
		...searchOptions,
		command: optionalText,
		args: optionalText,
		description: optionalText,
		source: optionalText,
		skill: optionalText,
		action: optionalText,
		url: optionalText,
		element: optionalText,
		pageId: optionalText,
		status: optionalText,
		lifecycleStatus: optionalText,
		agentAction: optionalText,
		searchPattern: optionalText,
		isOutsideWorkspace: optionalFlag,
		isProtected: optionalFlag,
		noActiveAgents: optionalFlag,
		cancelled: optionalFlag,
		timedOut: optionalFlag,
		alreadyDelivered: optionalFlag,
		lineNumber: optionalCount,
		startLine: optionalCount,
		additionalFileCount: optionalCount,
		readStart: optionalCount,
		readEnd: optionalCount,
		totalBytes: optionalCount,
		matchCount: optionalCount,
		agentCount: optionalCount,
		mailboxUnreadCount: optionalCount,
		eventCount: optionalCount,
		diffStats: diffStatsSchema,
		batchDirs: z.array(fileSchema.loose()).optional(),
		batchFiles: z.array(fileSchema.extend({ lineSnippet: optionalText, content: optionalText }).loose()).optional(),
		batchDiffs: z
			.array(
				diffPreviewSchema
					.extend({ path: z.string(), content: optionalText, diffStats: diffStatsSchema })
					.loose(),
			)
			.optional(),
		batchSearches: z
			.array(z.object({ path: z.string(), regex: z.string(), ...searchOptions, content: z.string() }))
			.optional(),
		todos: z.array(transcriptTodoSchema).optional(),
	})
	.loose()

export const getToolPresentation = createMessagePayloadSelector((payload) => {
	const parsed = toolPresentationSchema.safeParse(payload)
	return parsed.success ? parsed.data : undefined
})

export const getFeedbackDiffPresentation = createMessagePayloadSelector((payload) => {
	const parsed = diffPreviewSchema.safeParse(payload)
	return parsed.success ? parsed.data : undefined
})
