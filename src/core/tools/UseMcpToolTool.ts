import type {
	AlphaAskUseMcpServer,
	McpExecutionStatus,
	McpToolAnnotations,
	McpToolCallResponse,
} from "@alpha-code/types"
import { createHash } from "crypto"
import { isDeepStrictEqual } from "node:util"
import stringify from "safe-stable-stringify"

import { Task } from "../task/Task"
import { formatResponse, type ToolResultContentItem } from "../prompts/responses"
import { t } from "../../i18n"
import type { ToolUse } from "../../shared/tools"
import { toolNamesMatch } from "../../utils/mcp-name"
import { McpTaskCancelledError } from "../../services/mcp/toolTask"
import { redactAgentCredentialText } from "../agent/redactCredentials"

import { BaseTool, ToolCallbacks, truncateToolOutputText } from "./BaseTool"
import { createToolFailure, type ToolFailureMetadata } from "./ToolFailure"

interface UseMcpToolParams {
	server_name: string
	tool_name: string
	arguments?: Record<string, unknown>
}

function isEncryptedText(block: McpToolCallResponse["content"][number]) {
	if (block.type !== "text" || !("_meta" in block)) return false
	const meta = block._meta
	return (
		!!meta &&
		typeof meta === "object" &&
		"codex/encryptedContent" in meta &&
		meta["codex/encryptedContent"] === true
	)
}

// Compare validated decimal spellings without rounding, including exponent notation.
function decimalIdentity(token: string) {
	const [mantissa, exponent = "0"] = token.toLowerCase().split("e")
	const [whole, fraction = ""] = mantissa.replace(/^-/, "").split(".")
	const digits = (whole + fraction).replace(/^0+/, "")
	const sign = token.startsWith("-") ? "-" : ""
	if (!digits) return sign + "0"
	let end = digits.length
	while (digits[end - 1] === "0") end--
	return sign + digits.slice(0, end) + "e" + (Number(exponent) - fraction.length + digits.length - end)
}

/** Codex cdb45df7 only drops equivalent bare JSON fallbacks on success. */
function isJsonFallback(
	block: McpToolCallResponse["content"][number],
	structured: Record<string, unknown>,
	json: string,
) {
	if (block.type !== "text" || Object.keys(block).length !== 2) return false
	if (block.text === json) return true
	// Keep ambiguous and oversized copies. JSON.parse alone loses duplicate keys and rounds long decimals.
	if (block.text.length > 65_536 || !block.text.trimStart().startsWith("{")) return false
	try {
		const parsed: unknown = JSON.parse(block.text)
		if (!isDeepStrictEqual(parsed, structured)) return false
		// A duplicate key always loses at least one quoted token on parse. Skip quoted
		// values when checking that each number survived the SDK's numeric precision.
		const strings = /"(?:\\.|[^"\\])*"/g
		const raw = block.text.split(strings)
		if (raw.length !== JSON.stringify(parsed).split(strings).length) return false
		for (const [token] of raw.join(" ").matchAll(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
			if (decimalIdentity(token) !== decimalIdentity(String(Number(token)))) return false
		}
		return true
	} catch {
		return false
	}
}

type ValidationResult =
	| { isValid: false }
	| {
			isValid: true
			serverName: string
			toolName: string
			parsedArguments?: Record<string, unknown>
			annotations?: McpToolAnnotations
	  }

export class UseMcpToolTool extends BaseTool<"use_mcp_tool"> {
	readonly name = "use_mcp_tool" as const

	async execute(params: UseMcpToolParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { askApproval, handleError, signal } = callbacks
		signal?.throwIfAborted()

		try {
			// Validate parameters
			const validation = await this.validateParams(task, params, callbacks)
			if (!validation.isValid) {
				return
			}

			const { serverName, toolName, parsedArguments } = validation

			// Validate that the tool exists on the server
			const toolValidation = await this.validateToolExists(
				task,
				serverName,
				toolName,
				callbacks,
				callbacks.mcpSource,
			)
			if (!toolValidation.isValid) {
				return
			}

			// Use the resolved tool name (original name from the server) for MCP calls
			// This handles cases where models mangle hyphens to underscores
			const resolvedToolName = toolValidation.resolvedToolName ?? toolName
			const supportsImages = callbacks.supportsImages === true

			// Reset mistake count on successful validation
			task.consecutiveMistakeCount = 0

			// Get user approval
			const completeMessage = JSON.stringify({
				type: "use_mcp_tool",
				serverName,
				source: callbacks.mcpSource,
				projectPath: toolValidation.projectPath,
				toolName: resolvedToolName,
				annotations: toolValidation.annotations,
				arguments: params.arguments ? JSON.stringify(params.arguments) : undefined,
			} satisfies AlphaAskUseMcpServer)

			const didApprove = await askApproval("use_mcp_server", completeMessage)
			// Preflight may approve several identical calls before any dispatch. Resolve
			// the original row by call identity rather than the task's latest message.
			let approvalMessage: Task["alphaMessages"][number] | undefined
			for (let index = (task.alphaMessages?.length ?? 0) - 1; index >= 0; index--) {
				const message = task.alphaMessages[index]
				if (
					message.ask === "use_mcp_server" &&
					(callbacks.toolCallId
						? message.toolCallId === callbacks.toolCallId
						: message.text === completeMessage)
				) {
					approvalMessage = message
					break
				}
			}
			const executionId =
				approvalMessage?.ts.toString() ??
				(callbacks.toolCallId
					? `unattributed:${callbacks.toolCallId}`
					: (task.lastMessageTs?.toString() ?? Date.now().toString()))

			if (!didApprove) {
				return
			}
			signal?.throwIfAborted()

			// Execute the tool and process results
			await this.executeToolAndProcessResult(
				task,
				serverName,
				resolvedToolName,
				parsedArguments,
				executionId,
				callbacks,
				supportsImages,
			)
		} catch (error) {
			// Keep cancellation as a rejection so ToolScheduler can emit its one
			// canonical cancelled receipt. Other failures use the legacy adapter
			// error path for direct callers.
			if (signal?.aborted) {
				throw error
			}
			this.markFailure(task, callbacks)
			await handleError("executing MCP tool", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"use_mcp_tool">): Promise<void> {
		const params = block.params
		const partialMessage = JSON.stringify({
			type: "use_mcp_tool",
			serverName: params.server_name ?? "",
			toolName: params.tool_name ?? "",
			arguments: params.arguments,
		} satisfies AlphaAskUseMcpServer)

		await task.ask("use_mcp_server", partialMessage, true).catch(() => {})
	}

	private async validateParams(
		task: Task,
		params: UseMcpToolParams,
		callbacks: ToolCallbacks,
	): Promise<ValidationResult> {
		if (!params.server_name) {
			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			this.markFailure(task, callbacks)
			callbacks.pushToolResult(await task.sayAndCreateMissingParamError("use_mcp_tool", "server_name"))
			return { isValid: false }
		}

		if (!params.tool_name) {
			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			this.markFailure(task, callbacks)
			callbacks.pushToolResult(await task.sayAndCreateMissingParamError("use_mcp_tool", "tool_name"))
			return { isValid: false }
		}

		// Native-only: arguments are already a structured object.
		let parsedArguments: Record<string, unknown> | undefined
		if (params.arguments !== undefined) {
			if (typeof params.arguments !== "object" || params.arguments === null || Array.isArray(params.arguments)) {
				task.consecutiveMistakeCount++
				task.recordToolError("use_mcp_tool")
				await task.say("error", t("mcp:errors.invalidJsonArgument", { toolName: params.tool_name }))
				this.markFailure(task, callbacks)
				callbacks.pushToolResult(
					formatResponse.toolError(
						formatResponse.invalidMcpToolArgumentError(params.server_name, params.tool_name),
					),
				)
				return { isValid: false }
			}
			parsedArguments = params.arguments
		}

		return {
			isValid: true,
			serverName: params.server_name,
			toolName: params.tool_name,
			parsedArguments,
		}
	}

	private async validateToolExists(
		task: Task,
		serverName: string,
		toolName: string,
		callbacks: ToolCallbacks,
		source?: "global" | "project",
	): Promise<{
		isValid: boolean
		availableTools?: string[]
		resolvedToolName?: string
		annotations?: McpToolAnnotations
		projectPath?: string
	}> {
		// Get the MCP hub to access server information. Validation cannot be
		// authoritative when the hub is absent, so fail before approval/dispatch.
		const provider = task.providerRef.deref()
		const mcpHub = provider?.getMcpHub()

		if (!mcpHub) {
			const message = t("mcp:errors.serverNotFound", {
				serverName,
				availableServers: "No servers available",
			})
			await task.say("error", message)
			this.markFailure(task, callbacks)
			callbacks.pushToolResult(formatResponse.unknownMcpServerError(serverName, []))
			return { isValid: false, availableTools: [] }
		}

		// Get all servers to find the specific one
		const servers = mcpHub.getAllServers()
		const server = servers.find((s) => s.name === serverName && (source === undefined || s.source === source))

		if (!server) {
			// Fail fast when server is unknown
			const availableServersArray = servers.map((s) => s.name)
			const availableServers =
				availableServersArray.length > 0 ? availableServersArray.join(", ") : "No servers available"

			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			await task.say("error", t("mcp:errors.serverNotFound", { serverName, availableServers }))
			this.markFailure(task, callbacks)

			callbacks.pushToolResult(formatResponse.unknownMcpServerError(serverName, availableServersArray))
			return { isValid: false, availableTools: [] }
		}

		// Check if the server has tools defined
		if (!server.tools || server.tools.length === 0) {
			// No tools available on this server
			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			await task.say(
				"error",
				t("mcp:errors.toolNotFound", {
					toolName,
					serverName,
					availableTools: "No tools available",
				}),
			)
			this.markFailure(task, callbacks)

			callbacks.pushToolResult(formatResponse.unknownMcpToolError(serverName, toolName, []))
			return { isValid: false, availableTools: [] }
		}

		// Check if the requested tool exists (using fuzzy matching to handle model mangling of hyphens)
		const tool =
			server.tools.find((t) => t.name === toolName) ?? server.tools.find((t) => toolNamesMatch(t.name, toolName))

		if (!tool) {
			// Tool not found - provide list of available tools
			const availableToolNames = server.tools.map((tool) => tool.name)

			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			await task.say(
				"error",
				t("mcp:errors.toolNotFound", {
					toolName,
					serverName,
					availableTools: availableToolNames.join(", "),
				}),
			)
			this.markFailure(task, callbacks)

			callbacks.pushToolResult(formatResponse.unknownMcpToolError(serverName, toolName, availableToolNames))
			return { isValid: false, availableTools: availableToolNames }
		}

		// Check if the tool is disabled (enabledForPrompt is false)
		if (tool.enabledForPrompt === false) {
			// Tool is disabled - only show enabled tools
			const enabledTools = server.tools.filter((t) => t.enabledForPrompt !== false)
			const enabledToolNames = enabledTools.map((t) => t.name)

			task.consecutiveMistakeCount++
			task.recordToolError("use_mcp_tool")
			await task.say(
				"error",
				t("mcp:errors.toolDisabled", {
					toolName,
					serverName,
					availableTools:
						enabledToolNames.length > 0 ? enabledToolNames.join(", ") : "No enabled tools available",
				}),
			)
			this.markFailure(task, callbacks)

			callbacks.pushToolResult(formatResponse.unknownMcpToolError(serverName, toolName, enabledToolNames))
			return { isValid: false, availableTools: enabledToolNames }
		}

		// Tool exists and is enabled - return the original tool name for use with the server.
		return {
			isValid: true,
			availableTools: server.tools.map((t) => t.name),
			resolvedToolName: tool.name,
			annotations: tool.annotations,
			projectPath: server.projectPath,
		}
	}

	private markFailure(task: Task, callbacks: ToolCallbacks, failure?: ToolFailureMetadata): void {
		task.didToolFailInCurrentTurn = true
		callbacks.setResultMetadata?.({ status: "error", ...(failure ? { failure } : {}) })
	}

	private async sendExecutionStatus(task: Task, status: McpExecutionStatus, toolCallId?: string): Promise<void> {
		try {
			const scopedStatus = { ...status, taskId: task.taskId, toolCallId }
			await task.recordMcpExecutionStatus?.(scopedStatus)
			await task.providerRef.deref()?.postMessageToWebview({
				type: "mcpExecutionStatus",
				text: JSON.stringify(scopedStatus),
			})
		} catch {
			// Presentation delivery is best-effort and must not replace the canonical tool result.
		}
	}

	private processToolContent(
		toolResult: McpToolCallResponse,
		supportsImages = true,
	): { text: string; images: string[]; content: ToolResultContentItem[] } {
		const images: string[] = []
		const content: ToolResultContentItem[] = []
		const appendText = (text: string) => content.push({ type: "text", text })
		const appendImage = (dataUrl: string) => {
			if (supportsImages) {
				images.push(dataUrl)
				content.push({ type: "image", dataUrl })
			} else {
				appendText(t("tools:mcpMedia.imageUnsupported"))
			}
		}

		for (const item of toolResult.content ?? []) {
			if (item.type === "text") {
				appendText(isEncryptedText(item) ? t("tools:mcpMedia.contentUnsupported") : item.text)
			} else if (item.type === "resource_link") {
				// Preserve link metadata without following its URI or widening tool authority.
				appendText(JSON.stringify(item, null, 2))
			} else if (item.type === "resource") {
				const resource = item.resource
				if (!resource || typeof resource !== "object") {
					appendText(t("tools:mcpMedia.resourceUnsupported"))
					continue
				}

				const resourceRecord = resource as Record<string, unknown>
				const mimeType = typeof resourceRecord.mimeType === "string" ? resourceRecord.mimeType : undefined
				const blob = resourceRecord.blob
				if (mimeType?.toLowerCase().startsWith("image/") && typeof blob === "string" && blob.length > 0) {
					appendImage(blob.startsWith("data:") ? blob : `data:${mimeType};base64,${blob}`)
				} else if (typeof resourceRecord.text === "string") {
					// Keep URI, MIME type, and server metadata beside the resource text.
					const metadata = { ...resourceRecord }
					delete metadata.blob
					appendText(JSON.stringify(metadata, null, 2))
				} else if (blob !== undefined) {
					// Binary payloads cannot be carried by Alpha's shared text/image tool contract.
					appendText(
						JSON.stringify(
							{
								status: "unsupported_binary_resource",
								uri:
									typeof resourceRecord.uri === "string"
										? resourceRecord.uri.slice(0, 256)
										: undefined,
								mimeType: mimeType?.slice(0, 128) ?? "application/octet-stream",
								base64Characters: typeof blob === "string" ? blob.length : undefined,
								message: "Unsupported binary MCP resource omitted from tool text output.",
							},
							null,
							2,
						),
					)
				} else {
					appendText(JSON.stringify(resourceRecord, null, 2))
				}
			} else if (item.type === "image") {
				if (typeof item.mimeType === "string" && typeof item.data === "string" && item.data.length > 0) {
					appendImage(item.data.startsWith("data:") ? item.data : `data:${item.mimeType};base64,${item.data}`)
				} else {
					appendText(t("tools:mcpMedia.imageInvalid"))
				}
			} else if (item.type === "audio") {
				// The shared provider-neutral tool result has no audio input representation.
				appendText(t("tools:mcpMedia.audioUnsupported"))
			} else {
				appendText(t("tools:mcpMedia.contentUnsupported"))
			}
		}
		if (toolResult.structuredContent != null) {
			appendText(`Structured content:\n${JSON.stringify(toolResult.structuredContent, null, 2)}`)
		}

		const text = content
			.filter((item): item is Extract<ToolResultContentItem, { type: "text" }> => item.type === "text")
			.map((item) => item.text)
			.filter(Boolean)
			.join("\n\n")
		return { text, images, content }
	}

	private async executeToolAndProcessResult(
		task: Task,
		serverName: string,
		toolName: string,
		parsedArguments: Record<string, unknown> | undefined,
		executionId: string,
		callbacks: ToolCallbacks,
		supportsImages: boolean,
	): Promise<void> {
		const { beforeMcpDispatch, mcpReadOnly, mcpSource: source, pushToolResult, signal } = callbacks
		signal?.throwIfAborted()
		await task.say("mcp_server_request_started")
		signal?.throwIfAborted()

		// Send started status
		const sendStatus = (status: McpExecutionStatus) => this.sendExecutionStatus(task, status, callbacks.toolCallId)
		await sendStatus({
			executionId,
			status: "started",
			serverName,
			toolName,
		})
		let terminalStatusSent = false
		const finishExecution = async (status: McpExecutionStatus) => {
			if (terminalStatusSent) return
			terminalStatusSent = true
			await sendStatus(signal?.aborted ? { executionId, status: "cancelled" } : status)
		}
		// Error and cancellation receipts do not establish that a remote mutation rolled back.
		const unknownOutcome = () =>
			createToolFailure({
				reason: "outcome_unknown",
				scopeKind: "operation",
				scopeIdentity: [serverName, source, toolName, parsedArguments],
				effectsStarted: "unknown",
				outcome: "unknown",
				recovery: { kind: "verify-outcome" },
			})
		let taskDispatched = false
		let previousProgress: string | undefined
		const onProgress = async (message: string) => {
			if (signal?.aborted || terminalStatusSent) return
			const progress = truncateToolOutputText(redactAgentCredentialText(message).trim(), 512)
			if (!progress || progress === previousProgress) return
			previousProgress = progress
			await sendStatus({ executionId, status: "started", serverName, toolName, progress })
		}

		try {
			await task.markMemoryExternalContext?.()
			// McpHub selects its connection and starts client.request synchronously. Keep this guard
			// immediately before dispatch, with no await between the guard and call.
			signal?.throwIfAborted()
			beforeMcpDispatch?.(serverName, toolName, source)
			signal?.throwIfAborted()
			const mcpHub = task.providerRef.deref()?.getMcpHub()
			if (!mcpHub) {
				throw new Error("No MCP hub is available")
			}
			const dispatch = () => {
				if (mcpHub.supportsToolTasks?.(serverName, toolName, source)) {
					taskDispatched = true
					return mcpHub.callTool(serverName, toolName, parsedArguments, source, signal, { onProgress })
				}
				return source === undefined
					? signal === undefined
						? mcpHub.callTool(serverName, toolName, parsedArguments)
						: mcpHub.callTool(serverName, toolName, parsedArguments, undefined, signal)
					: signal === undefined
						? mcpHub.callTool(serverName, toolName, parsedArguments, source)
						: mcpHub.callTool(serverName, toolName, parsedArguments, source, signal)
			}
			const response =
				task.taskKind === "primary" && mcpHub.withElicitation
					? await mcpHub.withElicitation(
							serverName,
							source,
							{
								signal: signal ?? task.getTaskLifetimeCancellationSignal(),
								ask: async (message, schema, questionSignal) => {
									const answer = await task.ask(
										"followup",
										JSON.stringify({
											question: t("tools:mcpElicitation.question", {
												serverName,
												message,
												schema: JSON.stringify(schema),
											}),
											suggest: [],
										}),
										false,
										undefined,
										undefined,
										undefined,
										undefined,
										undefined,
										questionSignal,
									)
									return answer.response === "messageResponse" ? answer.text : undefined
								},
							},
							dispatch,
						)
					: await dispatch()
			signal?.throwIfAborted()

			if (!response) {
				throw new Error("No response from MCP server")
			}
			// Codex prioritizes opaque blocks over structured JSON. Alpha cannot forward encrypted
			// blocks, so keep only their omission markers and the other ordered content.
			const toolResult =
				response.structuredContent != null && response.content?.some(isEncryptedText)
					? { ...response, structuredContent: undefined }
					: response

			let toolResultPretty = "(No response)"
			let images: string[] = []

			const effectUncertain = toolResult.isError && mcpReadOnly === false
			if (toolResult.isError) {
				this.markFailure(task, callbacks, effectUncertain ? unknownOutcome() : undefined)
			}
			const {
				text: outputText,
				images: extractedImages,
				content,
			} = this.processToolContent(toolResult, supportsImages)
			images = extractedImages

			if (outputText || images.length > 0) {
				signal?.throwIfAborted()
				await sendStatus({
					executionId,
					status: "output",
					response: outputText || (images.length > 0 ? `[${images.length} image(s)]` : ""),
				})

				toolResultPretty =
					(toolResult.isError ? "Error:\n" : "") +
					(outputText || (images.length > 0 ? `[${images.length} image(s) received]` : ""))
			}

			signal?.throwIfAborted()
			await task.say("mcp_server_response", toolResultPretty, images)
			signal?.throwIfAborted()
			const structured = toolResult.structuredContent
			if (structured != null) {
				const json = JSON.stringify(structured)
				// One projection per source block. The final display-only JSON summary is excluded here.
				const additional = callbacks.mcpDirectCallMixedOutput
					? content.filter((_, index) => {
							const block = toolResult.content?.[index]
							return block && (toolResult.isError || !isJsonFallback(block, structured, json))
						})
					: []
				if (effectUncertain && !additional.length) callbacks.setResultMetadata?.({ outputFormat: "json" })
				pushToolResult(
					additional.length
						? formatResponse.toolResult(json, images, [{ type: "text", text: json }, ...additional])
						: formatResponse.toolResult(json),
				)
			} else {
				pushToolResult(
					images.length > 0
						? formatResponse.toolResult(
								toolResultPretty,
								images,
								toolResult.isError ? [{ type: "text", text: "Error:\n" }, ...content] : content,
							)
						: formatResponse.toolResult(toolResultPretty, images),
				)
			}
			if (!toolResult.isError)
				callbacks.setResultMetadata?.({
					status: "success",
					// This observes the exchange, not the server's claims about effects or completion.
					opaqueResultFingerprint: createHash("sha256")
						.update(stringify([serverName, source, toolName, parsedArguments, content]) ?? "")
						.digest("hex"),
				})
			await finishExecution(
				toolResult.isError
					? { executionId, status: "error", error: "Error executing MCP tool" }
					: { executionId, status: "completed", response: toolResultPretty },
			)
		} catch (error) {
			if (taskDispatched && !signal?.aborted) {
				if (mcpReadOnly === false) callbacks.setResultMetadata?.({ failure: unknownOutcome() })
				if (error instanceof McpTaskCancelledError) {
					callbacks.setResultMetadata?.({ status: "cancelled" })
					pushToolResult(t("mcp:errors.taskCancelled"))
					await finishExecution({ executionId, status: "cancelled" })
					return
				}
			}
			await finishExecution({
				executionId,
				status: "error",
				error: error instanceof Error ? error.message : String(error),
			})
			throw error
		}
	}
}

export const useMcpToolTool = new UseMcpToolTool()
