import { z } from "zod"

/**
 * Maximum number of MCP tools that can be enabled before showing a warning.
 * LLMs tend to perform poorly when given too many tools to choose from.
 */
export const MAX_MCP_TOOLS_THRESHOLD = 60

export const mcpServerManagementTargetSchema = z.discriminatedUnion("source", [
	z.object({ serverName: z.string().min(1), source: z.literal("global") }),
	z.object({
		serverName: z.string().min(1),
		source: z.literal("project"),
		projectPath: z.string().min(1),
	}),
])

/**
 * McpServerUse
 */

export interface McpServerUse {
	type: string
	serverName: string
	/** Captured MCP server scope, when the caller knows it. Older approval payloads omit this field. */
	source?: "global" | "project"
	toolName?: string
	uri?: string
	annotations?: McpToolAnnotations
}

/**
 * Optional MCP tool annotations supplied by the server. Preserve them as
 * untrusted approval context; they never grant permission to call a tool.
 */
export interface McpToolAnnotations {
	title?: string
	audience?: Array<"user" | "assistant">
	priority?: number
	lastModified?: string
	readOnlyHint?: boolean
	destructiveHint?: boolean
	idempotentHint?: boolean
	openWorldHint?: boolean
	[key: string]: unknown
}

/**
 * McpExecutionStatus
 */

export const mcpExecutionStatusSchema = z.discriminatedUnion("status", [
	z.object({
		executionId: z.string(),
		taskId: z.string().optional(),
		toolCallId: z.string().optional(),
		status: z.literal("started"),
		serverName: z.string(),
		toolName: z.string(),
		/** Latest task progress replaces the previous hint and is never appended to result output. */
		progress: z.string().max(512).optional(),
	}),
	z.object({
		executionId: z.string(),
		taskId: z.string().optional(),
		toolCallId: z.string().optional(),
		status: z.literal("output"),
		response: z.string(),
	}),
	z.object({
		executionId: z.string(),
		taskId: z.string().optional(),
		toolCallId: z.string().optional(),
		status: z.literal("completed"),
		response: z.string().optional(),
	}),
	z.object({
		executionId: z.string(),
		taskId: z.string().optional(),
		toolCallId: z.string().optional(),
		status: z.literal("error"),
		error: z.string().optional(),
	}),
	z.object({
		executionId: z.string(),
		taskId: z.string().optional(),
		toolCallId: z.string().optional(),
		status: z.literal("cancelled"),
	}),
])

export type McpExecutionStatus = z.infer<typeof mcpExecutionStatusSchema>

/**
 * McpServer
 */

export type McpServer = {
	name: string
	config: string
	status: "connected" | "connecting" | "disconnected"
	error?: string
	errorHistory?: McpErrorEntry[]
	tools?: McpTool[]
	resources?: McpResource[]
	resourceTemplates?: McpResourceTemplate[]
	disabled?: boolean
	timeout?: number
	source?: "global" | "project"
	projectPath?: string
	instructions?: string
}

export type McpTool = {
	name: string
	execution?: { taskSupport?: "required" | "optional" | "forbidden" }
	description?: string
	inputSchema?: object
	outputSchema?: object
	annotations?: McpToolAnnotations
	alwaysAllow?: boolean
	enabledForPrompt?: boolean
}

export type McpResource = {
	uri: string
	name: string
	mimeType?: string
	description?: string
}

export type McpResourceTemplate = {
	uriTemplate: string
	name: string
	description?: string
	mimeType?: string
}

export type McpResourceResponse = {
	_meta?: Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
	contents: Array<{
		uri: string
		mimeType?: string
		text?: string
		blob?: string
	}>
}

export type McpToolCallResponse = {
	_meta?: Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
	structuredContent?: Record<string, unknown>
	content: Array<
		| {
				type: "text"
				text: string
		  }
		| {
				type: "image"
				data: string
				mimeType: string
		  }
		| {
				type: "audio"
				data: string
				mimeType: string
		  }
		| {
				type: "resource_link"
				uri: string
				name: string
				title?: string
				description?: string
				mimeType?: string
				size?: number
		  }
		| {
				type: "resource"
				resource: {
					uri: string
					mimeType?: string
					text?: string
					blob?: string
				}
		  }
	>
	isError?: boolean
}

export type McpErrorEntry = {
	message: string
	timestamp: number
	level: "error" | "warn" | "info"
}

/**
 * Result of counting enabled MCP tools across servers.
 */
export interface EnabledMcpToolsCount {
	/** Number of enabled and connected MCP servers */
	enabledServerCount: number
	/** Total number of enabled tools across all enabled servers */
	enabledToolCount: number
}

/**
 * Count the number of enabled MCP tools across all enabled and connected servers.
 * This is a pure function that can be used in both backend and frontend contexts.
 *
 * @param servers - Array of MCP server objects
 * @returns Object with enabledToolCount and enabledServerCount
 *
 * @example
 * const { enabledToolCount, enabledServerCount } = countEnabledMcpTools(mcpServers)
 * if (enabledToolCount > MAX_MCP_TOOLS_THRESHOLD) {
 *   // Show warning
 * }
 */
export function countEnabledMcpTools(servers: McpServer[]): EnabledMcpToolsCount {
	let serverCount = 0
	let toolCount = 0

	for (const server of servers) {
		// Skip disabled servers
		if (server.disabled) continue

		// Skip servers that are not connected
		if (server.status !== "connected") continue

		serverCount++

		// Count enabled tools on this server
		if (server.tools) {
			for (const tool of server.tools) {
				// Tool is enabled if enabledForPrompt is undefined (default) or true
				if (tool.enabledForPrompt !== false) {
					toolCount++
				}
			}
		}
	}

	return { enabledToolCount: toolCount, enabledServerCount: serverCount }
}
