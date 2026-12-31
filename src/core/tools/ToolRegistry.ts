import { executeTicketTool } from "./TicketTools"
import { executeMemoryTool } from "./MemoryTool"
import { memoryTools, MEMORY_READ_TOOL_NAMES } from "../prompts/tools/native-tools/memories"
import { ticketTools } from "../prompts/tools/native-tools/tickets"
import { goalTools } from "../prompts/tools/native-tools/goals"
import { executeGoalTool } from "./GoalTools"
import type OpenAI from "openai"
import { randomUUID } from "crypto"
import { t } from "../../i18n"

import { customToolRegistry, formatNative } from "@alpha-code/core"
import {
	browserToolNames,
	discoverToolsParamsSchema,
	getAdditionalContextParamsSchema,
	navigateCodeParamsSchema,
	searchFilesParamsSchema,
	toolSearchParamsSchema,
	toolNames as validToolNames,
	type CustomToolDefinition,
} from "@alpha-code/types"

import type { NativeToolArgs, ToolResponse, ToolUse } from "../../shared/tools"
import type { ToolPolicySnapshot } from "../agent/ToolPolicy"
import {
	captureVerificationContent,
	extractMutationPaths,
	requiresWorkspaceMutationReceipt,
} from "../agent/VerificationScope"
import path from "path"
import { isPathWithinRoot } from "./pathSafety"
import { isCommandArtifactRead, TOOL_ALIASES } from "../../shared/tools"
import { normalizeMcpToolName, parseMcpToolName } from "../../utils/mcp-name"
import { getNativeTools } from "../prompts/tools/native-tools"
import type { AdditionalContextSnapshot } from "../environment/EnvironmentContext"
import { executeGetAdditionalContext } from "./GetAdditionalContextTool"
import { toolSearch } from "../prompts/tools/native-tools/discover_tools"
import { formatResponse } from "../prompts/responses"
import {
	MANAGE_COMMAND_MAX_TIMEOUT_MS,
	normalizeExecCommandYieldTimeMs,
	WRITE_STDIN_MIN_POLL_MS,
} from "./commandTimeouts"
import type { Task } from "../task/Task"

import { accessMcpResourceTool } from "./accessMcpResourceTool"
import { listMcpResourcesTool, listMcpResourceTemplatesTool, readMcpResourceTool } from "./McpResourceTools"
import { readDiagnosticEvidenceTool } from "./ReadDiagnosticEvidenceTool"
import { applyDiffTool } from "./ApplyDiffTool"
import { applyPatchTool } from "./ApplyPatchTool"
import { askFollowupQuestionTool } from "./AskFollowupQuestionTool"
import { requestUserInputTool } from "./RequestUserInputTool"
import { requestUserInputAsyncTool } from "./RequestUserInputAsyncTool"
import { attemptCompletionTool, type AttemptCompletionCallbacks } from "./AttemptCompletionTool"
import { BaseTool, formatCommandToolResult, type PostToolUseInvocation, type ToolCallbacks } from "./BaseTool"
import { createToolFailure } from "./ToolFailure"
import { cancelAgentTool } from "./CancelAgentTool"
import { closeAgentTool } from "./CloseAgentTool"
import {
	createTaskTool,
	listTasksTool,
	waitTaskTool,
	sendTaskMessageTool,
	steerTaskTool,
	stopTaskTool,
} from "./CrossTaskOrchestrationTools"
import {
	listThreadsTool,
	listArchivedThreadsTool,
	readThreadTool,
	waitThreadsTool,
	createThreadTool,
	forkThreadTool,
	sendMessageToThreadTool,
	setThreadTitleTool,
	setThreadArchivedTool,
} from "./ThreadOrchestrationTools"
import { delegateTaskTool } from "./DelegateTaskTool"
import { editFileTool } from "./EditFileTool"
import { editTool } from "./EditTool"
import { navigateCodeTool } from "./NavigateCodeTool"
import { executeCommandTool, type ExecuteCommandParams } from "./ExecuteCommandTool"
import { getParallelCommandReadPreflight, isParallelCommandReadReady } from "./ParallelCommandRead"
import { followupTaskTool } from "./FollowupTaskTool"
import { interruptAgentTool } from "./InterruptAgentTool"
import { listAgentsTool } from "./ListAgentsTool"
import { listProviderProfilesTool } from "./ListProviderProfilesTool"
import { newTaskTool } from "./NewTaskTool"
import { manageCommandTool } from "./ManageCommandTool"
import { updatePlanArgumentError, writeStdinArgumentError, WRITE_STDIN_ARGUMENT_ERROR } from "./nativeToolArguments"
import { commandSessionRegistry } from "./CommandSessionRegistry"
import { viewImageTool } from "./ViewImageTool"
import { searchFilesTool } from "./SearchFilesTool"
import { searchReplaceTool } from "./SearchReplaceTool"
import { sendMessageTool } from "./SendMessageTool"
import { reportProgressTool } from "./ReportProgressTool"
import { skillTool } from "./SkillTool"
import { spawnAgentTool } from "./SpawnAgentTool"
import { updateTodoListTool } from "./UpdateTodoListTool"
import { useMcpToolTool } from "./UseMcpToolTool"
import { waitAgentTool } from "./WaitAgentTool"
import { writeToFileTool } from "./WriteToFileTool"
import { captureTaskSessionApprovalAuthority } from "../auto-approval/taskSessionApprovalGrants"
import {
	clickElementTool,
	dragElementTool,
	handleDialogTool,
	hoverElementTool,
	listBrowserPagesTool,
	navigatePageTool,
	openBrowserPageTool,
	readPageTool,
	runPlaywrightCodeTool,
	screenshotPageTool,
	typeInPageTool,
} from "./VSCodeBrowserTool"

export type ToolConcurrency = "parallel" | "serial" | "barrier"
export type ToolSideEffects = "none" | "workspace" | "task" | "external"

export interface ToolCapabilities {
	concurrency: ToolConcurrency
	sideEffects: ToolSideEffects
	controlFlow: boolean
	requiresApproval: boolean
	/** Audited command preparation may narrow a serial command to an approved independent read. */
	parallelCommandRead?: boolean
	/** Captured MCP read-only hint; scheduling still requires serial approval preflight. */
	parallelMcpRead?: boolean
}

export interface ToolExecutionContext {
	task: Task
	call: ToolUse
	/** Captured scheduler mode; custom tools must not consult mutable task settings. */
	readonly mode?: string
	signal?: AbortSignal
	callbacks: ToolCallbacks
}

export interface TaskReadGrant {
	readonly enabled: boolean
	readonly workspaceRoot: string
	readonly showIgnoredFiles: boolean
}

/** Only the read runs concurrently. Presentation and Task state updates are joined and ordered. */
export interface PreparedToolRead {
	readonly scope: string
	run(signal?: AbortSignal): Promise<() => Promise<ToolResponse>>
}

export interface PreparedCommandRead {
	readonly scope: string
	/** Preserve the already collected approval when a host binary lacks required read isolation. */
	readonly serialFallback?: boolean
	/** No approvals or shared Task/UI writes while this isolated process runs. */
	run?: (
		callbacks: Pick<ToolCallbacks, "signal" | "pushToolResult" | "setResultMetadata">,
	) => Promise<(assertOwnership?: () => void) => Promise<void>>
	/** Discard closes presentation synchronously, then joins only this command's owned cleanup. */
	dispose?: () => Promise<void>
	/** Rejected runs still join intrinsic cleanup and retain only ordered failure evidence. */
	settleRejectedRun?: () => {
		cleanup: Promise<void>
		finalize: (assertOwnership?: () => void) => Promise<void>
	}
	/** Transfers a finalized live command to ordinary Task ownership without an async gap. */
	commit?: () => void
}

export type CommandReadApproval = (callbacks: ToolCallbacks) => Promise<PreparedCommandRead | undefined>
export type CommandReadPreflight = (signal?: AbortSignal) => Promise<CommandReadApproval | undefined>

export interface ToolDescriptor {
	name: string
	/** Opaque captured executor authority; session grants cannot transfer to a replacement executor. */
	sessionApprovalAuthority?: string
	/** Handler metadata owns execution status when result text is opaque external data. */
	statusSource?: "handler" | "structured_output"
	/** Alternate model-facing names. All entries resolve to `name`. */
	aliases: readonly string[]
	schema: OpenAI.Chat.ChatCompletionTool
	/** Validate provider arguments before hooks, approval and effects, including saved aliases. */
	argumentError?: (args: Record<string, unknown>, requestedName: string) => string | undefined
	capabilities: ToolCapabilities
	/** Deferred tools remain executable in the captured registry and are exposed through tool search. */
	exposure?: "eager" | "deferred"
	/** Maximum text characters returned to the next model turn. */
	maxOutputChars?: number
	/** Explicit independent resource scope for approval-free kernel executors. Unknown scope is serial. */
	getConcurrencyScope?: (call: ToolUse, cwd: string) => string | undefined
	/** Audited alternative to the legacy approval/UI path, authorized by a captured step grant. */
	prepareParallelRead?: (
		task: Task,
		call: ToolUse,
		grant: TaskReadGrant,
		policy: ToolPolicySnapshot,
		signal?: AbortSignal,
	) => Promise<PreparedToolRead | undefined>
	/** Plan identity checks that can run before approval. Unsupported invocations have no plan. */
	getCommandReadPreflight?: (
		context: Pick<ToolExecutionContext, "task" | "call">,
		policy: ToolPolicySnapshot,
	) => CommandReadPreflight | undefined
	/** Serial approval, followed by an isolated read and an ordered finalizer. */
	prepareParallelCommand?: (
		context: ToolExecutionContext,
		policy: ToolPolicySnapshot,
	) => Promise<PreparedCommandRead | undefined>
	/** Effect-free readiness check; unavailable isolation must wait for provider EOF and ordinary execution. */
	isParallelCommandReadReady?: (
		task: Task,
		args: Readonly<Record<string, unknown>>,
		policy: ToolPolicySnapshot,
	) => Promise<boolean>
	execute(context: ToolExecutionContext): Promise<void>
}

export interface ToolRegistryOptions {
	/** Set false for isolated registry/scheduler tests that register fixtures. */
	includeBuiltIns?: boolean
	nativeTools?: readonly OpenAI.Chat.ChatCompletionTool[]
	mcpTools?: readonly OpenAI.Chat.ChatCompletionTool[]
	/** Original targets owned by the same captured schemas, including sanitized-name collisions. */
	mcpToolTargets?: ReadonlyMap<
		string,
		{
			serverName: string
			toolName: string
			source?: "global" | "project"
			parallelRead?: boolean
			sessionApprovalAuthority?: string
		}
	>
	includeCustomTools?: boolean
	/** Captured custom definitions and schemas from one catalog boundary. */
	customTools?: readonly { definition: CustomToolDefinition; schema: OpenAI.Chat.ChatCompletionTool }[]
	discovery?: {
		execute: (params: { query: string; limit: number }, signal?: AbortSignal) => string
		maxOutputChars: number
	}
	/** Fail closed if the original target, source, connection or schema changes before dispatch. */
	isMcpToolCurrent?: (name: string, serverName?: string, toolName?: string, source?: "global" | "project") => boolean
	supportsImages?: boolean
	additionalContext?: AdditionalContextSnapshot
	mcpDirectCallMixedOutput?: boolean
}

const BARRIER_TOOLS = new Set([
	"new_task",
	"delegate_task",
	"create_task",
	"wait_task",
	"send_task_message",
	"steer_task",
	"stop_task",
	"wait_threads",
	"create_thread",
	"fork_thread",
	"send_message_to_thread",
	"set_thread_title",
	"set_thread_archived",
	"wait_agent",
	"attempt_completion",
	"ask_followup_question",
	"request_user_input",
	"request_user_input_async",
])

// Read-like metadata alone never grants parallel execution. The scheduler also
// requires an explicit independent scope and an approval-free execution path.
const PARALLEL_READ_TOOLS = new Set(["list_agents"])

const WORKSPACE_TOOLS = new Set([
	"write_to_file",
	"apply_diff",
	"edit",
	"search_replace",
	"edit_file",
	"apply_patch",
	"exec_command",
])

const CHECKPOINT_TOOLS = new Set(["write_to_file", "apply_diff", "edit", "search_replace", "edit_file", "apply_patch"])

const TASK_TOOLS = new Set([
	"create_goal",
	"update_goal",
	"update_plan",
	"new_task",
	"delegate_task",
	"create_task",
	"send_task_message",
	"steer_task",
	"stop_task",
	"create_thread",
	"fork_thread",
	"send_message_to_thread",
	"set_thread_title",
	"set_thread_archived",
	"spawn_agent",
	"wait_agent",
	"send_message",
	"report_progress",
	"followup_task",
	"interrupt_agent",
	"cancel_agent",
	"close_agent",
	"attempt_completion",
	"ask_followup_question",
	"request_user_input",
	"request_user_input_async",
])

const BROWSER_TOOLS = new Set<string>(browserToolNames)

/**
 * Keep the terminal process lifecycle in ExecuteCommandTool while presenting
 * the Codex-compatible exec_command contract to the registry and scheduler.
 */
class ExecCommandToolAdapter extends BaseTool<"exec_command"> {
	readonly name = "exec_command" as const

	constructor(private readonly legacyTool: typeof executeCommandTool) {
		super()
	}

	async execute(params: NativeToolArgs["exec_command"], task: Task, callbacks: ToolCallbacks): Promise<void> {
		const invocation = normalizeExecCommandInvocation(params as unknown as Record<string, unknown>, callbacks)
		if (!callbacks.capturePostToolUse) return this.legacyTool.execute(invocation.params, task, invocation.callbacks)
		const origin: PostToolUseInvocation | undefined = callbacks.toolCallId
			? { callId: callbacks.toolCallId, name: this.name, arguments: structuredClone(params) }
			: undefined
		let sessionId: number | undefined
		let completedOrigin: PostToolUseInvocation | undefined
		await this.legacyTool.execute(invocation.params, task, {
			...invocation.callbacks,
			setResultMetadata: (metadata) => {
				if (origin && typeof metadata.commandResult?.session_id === "number") {
					sessionId = metadata.commandResult.session_id
					commandSessionRegistry.bindPostToolUse(task, sessionId, origin)
				}
				if (
					origin &&
					metadata.status === "success" &&
					metadata.executionStatus !== "running" &&
					typeof metadata.exitCode === "number"
				) {
					completedOrigin ??=
						sessionId === undefined ? origin : commandSessionRegistry.takePostToolUse(task, sessionId)
				}
				invocation.callbacks.setResultMetadata?.({ ...metadata, postToolUse: completedOrigin ?? null })
			},
		})
	}

	override async handlePartial(task: Task, block: ToolUse<"exec_command">): Promise<void> {
		const raw = block.params as Record<string, string | undefined>
		const command = raw.cmd ?? raw.command
		const workdir = raw.workdir ?? raw.cwd
		const nativeArgs = block.nativeArgs as Record<string, unknown> | undefined
		const timeout =
			typeof nativeArgs?.yield_time_ms === "number" ? nativeArgs.yield_time_ms / 1_000 : nativeArgs?.timeout
		const verification = nativeArgs?.verification as NativeToolArgs["execute_command"]["verification"] | undefined
		const legacyBlock: ToolUse<"execute_command"> = {
			...block,
			name: "execute_command",
			params: { ...block.params, ...(command ? { command } : {}) },
			nativeArgs: command
				? {
						command,
						...(workdir ? { cwd: workdir } : {}),
						...(typeof nativeArgs?.cmd === "string" ? { tty: nativeArgs.tty === true } : {}),
						...(typeof timeout === "number" ? { timeout } : {}),
						...(verification ? { verification } : {}),
					}
				: undefined,
		}
		await this.legacyTool.handlePartial(task, legacyBlock)
	}
}

/** One translation and output budget for ordinary and prepared native commands. */
function normalizeExecCommandInvocation(
	raw: Readonly<Record<string, unknown>>,
	callbacks: ToolCallbacks,
): { params: ExecuteCommandParams; callbacks: ToolCallbacks } {
	const usesExecCommandArgs = typeof raw.cmd === "string"
	const command = typeof raw.cmd === "string" ? raw.cmd : typeof raw.command === "string" ? raw.command : ""
	const workdir = typeof raw.workdir === "string" ? raw.workdir : typeof raw.cwd === "string" ? raw.cwd : undefined
	const requestedShell = raw.shell
	const requestedLogin = raw.login
	if (requestedShell != null && typeof requestedShell !== "string") throw new Error("shell must be a string")
	if (requestedLogin != null && typeof requestedLogin !== "boolean") throw new Error("login must be a boolean")
	const normalizedYield = normalizeExecCommandYieldTimeMs(raw.yield_time_ms)
	const legacyTimeout = typeof raw.timeout === "number" ? raw.timeout : undefined
	const maxOutputTokens =
		typeof raw.max_output_tokens === "number" && Number.isInteger(raw.max_output_tokens)
			? Math.min(100_000, Math.max(0, raw.max_output_tokens))
			: usesExecCommandArgs
				? 10_000
				: undefined
	const nativeParams: NativeToolArgs["execute_command"] = {
		command,
		...(requestedShell != null ? { shell: requestedShell } : {}),
		...(requestedLogin != null ? { login: requestedLogin } : {}),
		...(workdir ? { cwd: workdir } : {}),
		...(usesExecCommandArgs ? { tty: raw.tty === true } : {}),
		...(usesExecCommandArgs
			? { timeout: normalizedYield / 1_000 }
			: legacyTimeout !== undefined
				? { timeout: legacyTimeout }
				: {}),
		...(raw.verification && typeof raw.verification === "object"
			? { verification: raw.verification as NativeToolArgs["execute_command"]["verification"] }
			: {}),
	}
	return { params: nativeParams, callbacks: withMaxOutputTokens(callbacks, maxOutputTokens, usesExecCommandArgs) }
}

function getExecCommandReadPreflight(
	{ task, call }: Pick<ToolExecutionContext, "task" | "call">,
	policy: ToolPolicySnapshot,
): CommandReadPreflight | undefined {
	const args = { ...call.nativeArgs }
	return getParallelCommandReadPreflight(task, args, policy, (callbacks) =>
		normalizeExecCommandInvocation(args, callbacks),
	)
}

const execCommandToolAdapter = new ExecCommandToolAdapter(executeCommandTool)

function normalizeWriteStdinOutputTokens(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) ? Math.min(100_000, Math.max(0, value)) : 10_000
}

class WriteStdinToolAdapter extends BaseTool<"write_stdin"> {
	readonly name = "write_stdin" as const

	async execute(params: NativeToolArgs["write_stdin"], task: Task, callbacks: ToolCallbacks): Promise<void> {
		const denial = task.getTaskToolDenialReason?.("write_stdin", params)
		if (denial) {
			callbacks.setResultMetadata?.({ status: "denied" })
			callbacks.pushToolResult(denial)
			return
		}
		if (isCommandArtifactRead(params)) {
			await manageCommandTool.execute(
				{
					action: "read",
					artifact_id: params.artifact_id,
					...(params.search != null ? { search: params.search } : {}),
					...(params.offset != null ? { offset: params.offset } : {}),
					...(params.limit != null ? { limit: params.limit } : {}),
				},
				task,
				callbacks,
			)
			return
		}
		if (
			typeof params.session_id !== "number" ||
			params.artifact_id != null ||
			params.search != null ||
			params.offset != null ||
			params.limit != null
		) {
			callbacks.setResultMetadata?.({ status: "error" })
			await callbacks.handleError("controlling command", new Error(WRITE_STDIN_ARGUMENT_ERROR))
			return
		}
		const session = commandSessionRegistry.resolve(task, params.session_id)
		if (!session) {
			const expired = commandSessionRegistry.getExpiredReceipt(task, params.session_id)
			if (expired) {
				const commandResult = {
					wall_time_seconds: 0,
					output: expired.artifactId
						? "Command session expired after completion. Read the retained artifact for command output."
						: "Command session expired after completion. Its in-memory output is no longer retained.",
					...(expired.artifactId ? { artifact_id: expired.artifactId } : {}),
					...(expired.exitCode !== undefined ? { exit_code: expired.exitCode } : {}),
				}
				callbacks.setResultMetadata?.({ status: "error", commandResult })
				const bounded = withMaxOutputTokens(
					callbacks,
					normalizeWriteStdinOutputTokens(params.max_output_tokens),
					true,
				)
				bounded.pushCommandResult!(commandResult)
				return
			}
			callbacks.setResultMetadata?.({ status: "error" })
			await callbacks.handleError(
				"controlling command",
				new Error("Command session is unavailable for this task"),
			)
			return
		}
		const chars = params.chars ?? ""
		const requestedYieldTimeMs = params.yield_time_ms
		const maxOutputTokens = normalizeWriteStdinOutputTokens(params.max_output_tokens)
		const yieldTimeMs =
			chars.length > 0
				? Math.max(250, Math.min(30_000, requestedYieldTimeMs ?? 250))
				: requestedYieldTimeMs == null
					? undefined
					: Math.max(WRITE_STDIN_MIN_POLL_MS, Math.min(MANAGE_COMMAND_MAX_TIMEOUT_MS, requestedYieldTimeMs))
		if (chars.length > 0) commandSessionRegistry.resetQuietPoll(task, params.session_id)
		const boundedCallbacks = withMaxOutputTokens(callbacks, maxOutputTokens, true)
		let deliveredFinalReceipt = false
		let completedOrigin: PostToolUseInvocation | undefined
		await manageCommandTool.execute(
			{
				execution_id: session.executionId,
				action: chars.length > 0 ? "input" : "wait",
				...(chars.length > 0 ? { input: chars } : {}),
				timeout_ms: yieldTimeMs,
			},
			task,
			{
				...boundedCallbacks,
				setResultMetadata: (metadata) => {
					if (!callbacks.capturePostToolUse) {
						boundedCallbacks.setResultMetadata?.(metadata)
						return
					}
					if (
						metadata.status === "success" &&
						metadata.executionStatus !== "running" &&
						typeof metadata.exitCode === "number"
					) {
						completedOrigin ??= commandSessionRegistry.takePostToolUse(task, params.session_id)
					}
					boundedCallbacks.setResultMetadata?.({ ...metadata, postToolUse: completedOrigin ?? null })
				},
				pushCommandResult: (result, additionalContent) => {
					boundedCallbacks.pushCommandResult!(result, additionalContent)
					// Codex 68015075 retires a process from the same status snapshot used in the receipt.
					deliveredFinalReceipt = result.session_id === undefined
				},
			},
			() => {
				const isCurrent =
					chars === "\x03"
						? commandSessionRegistry.isRunning(task, params.session_id, session.process)
						: commandSessionRegistry.isCurrent(task, params.session_id, session.process)
				if (chars.length > 0 && !isCurrent)
					throw new Error("Command session changed while approval was pending")
			},
			params.session_id,
			session.process,
		)
		if (
			deliveredFinalReceipt &&
			session.process.isSettled &&
			session.process.isOutputFinalized !== false &&
			!commandSessionRegistry.isRunning(task, params.session_id, session.process) &&
			!session.process.hasUnretrievedOutput()
		) {
			commandSessionRegistry.release(task, params.session_id)
		}
	}
}

const writeStdinTool = new WriteStdinToolAdapter()

function withMaxOutputTokens(
	callbacks: ToolCallbacks,
	maxOutputTokens: number | undefined,
	includeCommandResult = false,
): ToolCallbacks {
	if (maxOutputTokens === undefined && !includeCommandResult) return callbacks
	const maxOutputChars = maxOutputTokens === undefined ? undefined : Math.max(0, Math.floor(maxOutputTokens * 4))
	const maxCharacters = maxOutputChars ?? Number.MAX_SAFE_INTEGER
	const truncate = (value: string, limit = maxCharacters): string => {
		if (value.length <= limit) return value
		const marker = "\n[output truncated]"
		if (limit <= marker.length) return value.slice(0, limit)
		return `${value.slice(0, limit - marker.length)}${marker}`
	}
	const boundContent = (content: ToolResponse, budget = maxCharacters): ToolResponse => {
		if (typeof content === "string") return truncate(content, budget)
		let remaining = budget
		const bounded: Exclude<ToolResponse, string>[number][] = []
		for (const block of content) {
			if (block.type !== "text") {
				bounded.push(block)
				continue
			}
			if (remaining <= 0) continue
			const text = truncate(block.text, remaining)
			remaining = Math.max(0, remaining - text.length)
			bounded.push({ ...block, text })
		}
		return bounded
	}
	return {
		...callbacks,
		...(!includeCommandResult && maxOutputChars !== undefined
			? {
					getRemainingOutputChars: () =>
						Math.min(maxOutputChars, callbacks.getRemainingOutputChars?.() ?? maxOutputChars),
				}
			: {}),
		...(includeCommandResult
			? {
					commandResultMaxOutputTokens: maxOutputTokens ?? 10_000,
					commandResultFormat: "codex" as const,
					pushCommandResult: (result, additionalContent) => {
						const outputLimit = Math.min(
							maxCharacters,
							callbacks.getRemainingOutputChars?.() ?? maxCharacters,
						)
						const formatted = formatCommandToolResult(result, outputLimit, callbacks.toolCallId)
						const extra = additionalContent
							? boundContent(
									additionalContent,
									Math.max(0, maxCharacters - Math.min(result.output.length, outputLimit)),
								)
							: undefined
						callbacks.pushToolResult(
							extra && typeof extra !== "string"
								? [{ type: "text", text: formatted }, ...extra]
								: formatted,
						)
					},
				}
			: {}),
		pushToolResult: (content: ToolResponse) => callbacks.pushToolResult(boundContent(content)),
	}
}

/**
 * Canonicalize a model-facing name before it enters any policy or dispatch
 * lookup. Keep this helper here rather than duplicating alias handling in the
 * scheduler, prompt builder, and validators.
 *
 * MCP providers sometimes return `mcp__server__tool` while the provider
 * schema uses `mcp--server--tool`. Both spellings are the same executable
 * descriptor and are normalized before ordinary aliases are applied.
 */
export function canonicalizeToolName(name: string): string {
	let current = name
	const seen = new Set<string>()

	while (!seen.has(current)) {
		seen.add(current)
		const normalized =
			current.startsWith("mcp__") || current.startsWith("mcp--") ? normalizeMcpToolName(current) : current
		const canonical = TOOL_ALIASES[normalized] ?? normalized
		if (canonical === current) return canonical
		current = canonical
	}

	// A malformed alias cycle should not make policy lookup recurse forever.
	return current
}

function canonicalizeSchema(schema: OpenAI.Chat.ChatCompletionTool): OpenAI.Chat.ChatCompletionTool {
	if (schema.type !== "function") return schema
	const canonical = canonicalizeToolName(schema.function.name)
	if (
		canonical === schema.function.name ||
		schema.function.name === "exec_command" ||
		schema.function.name === "update_plan"
	)
		return schema
	return {
		...schema,
		function: {
			...schema.function,
			name: canonical,
		},
	}
}

function freezeValue<T>(value: T, seen = new WeakSet<object>()): T {
	if (!value || typeof value !== "object" || seen.has(value as object)) return value
	seen.add(value as object)
	for (const child of Object.values(value as Record<string, unknown>)) {
		freezeValue(child, seen)
	}
	return Object.freeze(value)
}

function cloneAndFreeze<T>(value: T): T {
	return freezeValue(structuredClone(value))
}

const TOOL_NAMES = [
	"manage_command",
	"write_stdin",
	"access_mcp_resource",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
	"read_diagnostic_evidence",
	"list_provider_profiles",
	"apply_diff",
	"apply_patch",
	"ask_followup_question",
	"request_user_input",
	"request_user_input_async",
	"attempt_completion",
	"delegate_task",
	"create_task",
	"list_tasks",
	"wait_task",
	"send_task_message",
	"steer_task",
	"stop_task",
	"list_threads",
	"list_archived_threads",
	"read_thread",
	"wait_threads",
	"create_thread",
	"fork_thread",
	"send_message_to_thread",
	"set_thread_title",
	"set_thread_archived",
	"spawn_agent",
	"list_agents",
	"wait_agent",
	"send_message",
	"report_progress",
	"followup_task",
	"interrupt_agent",
	"cancel_agent",
	"close_agent",
	"edit",
	"edit_file",
	"exec_command",
	"shell",
	"execute_command",
	...browserToolNames,
	"new_task",
	"read_command_output",
	"view_image",
	"navigate_code",
	"search_files",
	"search_replace",
	"skill",
	"update_plan",
	"write_to_file",
] as const

type BuiltInToolName = (typeof TOOL_NAMES)[number]

function getSchemaMap(tools: readonly OpenAI.Chat.ChatCompletionTool[]): Map<string, OpenAI.Chat.ChatCompletionTool> {
	const result = new Map<string, OpenAI.Chat.ChatCompletionTool>()
	for (const tool of tools) {
		if (tool.type === "function") {
			const canonical = canonicalizeToolName(tool.function.name)
			const normalized = canonicalizeSchema(tool)
			// Prefer canonical schemas unless a provider-facing alias has its own wire contract.
			if (!result.has(canonical) || tool.function.name === canonical) {
				result.set(canonical, normalized)
			}
		}
	}
	return result
}

export interface ToolCapabilityOptions {
	/**
	 * Parallel execution is deliberately opt-in. The registry defaults to a
	 * serial/barrier surface until a tool has an audited dependency contract.
	 */
	parallelExecutionEnabled?: boolean
}

/**
 * Return conservative scheduler metadata for a tool. Approval metadata describes
 * the legacy handler; audited read admission is a separate captured contract.
 */
export function getToolCapabilities(name: string, options: ToolCapabilityOptions = {}): ToolCapabilities {
	name = canonicalizeToolName(name)
	const concurrency: ToolConcurrency = BARRIER_TOOLS.has(name)
		? "barrier"
		: PARALLEL_READ_TOOLS.has(name) && options.parallelExecutionEnabled !== false
			? "parallel"
			: "serial"

	const sideEffects: ToolSideEffects =
		WORKSPACE_TOOLS.has(name) || name === "manage_command" || name === "write_stdin"
			? "workspace"
			: TASK_TOOLS.has(name)
				? "task"
				: name === "create_ticket" ||
					  name === "update_ticket" ||
					  name === "delete_ticket" ||
					  name === "delete_tickets" ||
					  name === "memories_add_ad_hoc_note" ||
					  name === "use_mcp_tool" ||
					  name.startsWith("mcp") ||
					  name === "custom_tool" ||
					  BROWSER_TOOLS.has(name)
					? "external"
					: "none"

	return {
		concurrency,
		sideEffects,
		...(name === "exec_command" && options.parallelExecutionEnabled !== false ? { parallelCommandRead: true } : {}),
		controlFlow: BARRIER_TOOLS.has(name) || name === "skill",
		// Individual tool handlers own the exact approval prompt. This flag is
		// metadata for scheduling and future policy decisions, not a second prompt.
		requiresApproval:
			!MEMORY_READ_TOOL_NAMES.has(name) &&
			name !== "get_goal" &&
			name !== "read_diagnostic_evidence" &&
			name !== "get_additional_context" &&
			name !== "list_provider_profiles" &&
			name !== "report_progress" &&
			name !== "send_message" &&
			name !== "interrupt_agent" &&
			name !== "cancel_agent" &&
			name !== "close_agent" &&
			name !== "list_tickets" &&
			name !== "read_ticket" &&
			name !== "list_tasks" &&
			name !== "wait_task" &&
			name !== "list_threads" &&
			name !== "list_archived_threads" &&
			name !== "read_thread" &&
			name !== "wait_threads",
	}
}

function getToolDescription(call: ToolUse): string {
	const params = call.nativeArgs ?? call.params ?? {}
	const value = (key: string) => (params as Record<string, unknown>)[key]

	switch (call.name) {
		case "shell":
		case "exec_command":
		case "execute_command":
			return `[${call.name} for '${value("command") ?? ""}']`
		case "read_file":
		case "view_image":
		case "navigate_code":
			return `[${call.name} for '${value("path") ?? ""}']`
		case "write_to_file":
		case "edit":
		case "search_and_replace":
		case "search_replace":
		case "edit_file":
			return `[${call.name} for '${value("path") ?? value("file_path") ?? ""}']`
		case "list_files":
			return `[${call.name} for '${value("path") ?? ""}']`
		case "search_files": {
			const queries = value("queries")
			return Array.isArray(queries)
				? `[${call.name} for ${queries.length} queries]`
				: `[${call.name} for '${value("regex") ?? ""}']`
		}
		case "use_mcp_tool":
			return `[${call.name} for '${value("server_name") ?? ""}']`
		case "access_mcp_resource":
			return `[${call.name} for '${value("server_name") ?? ""}']`
		case "ask_followup_question":
			return `[${call.name} for '${value("question") ?? ""}']`
		case "request_user_input": {
			const questions = value("questions")
			const firstQuestion = Array.isArray(questions) ? questions[0] : undefined
			const prompt =
				firstQuestion && typeof firstQuestion === "object"
					? ((firstQuestion as Record<string, unknown>).question ?? "")
					: ""
			return `[${call.name} for '${prompt}']`
		}
		case "request_user_input_async": {
			const questions = value("questions")
			const firstQuestion = Array.isArray(questions) ? questions[0] : undefined
			const prompt =
				firstQuestion && typeof firstQuestion === "object"
					? ((firstQuestion as Record<string, unknown>).title ?? "")
					: ""
			return `[${call.name} for '${prompt}']`
		}
		case "new_task":
			return `[${call.name} in '${value("mode") ?? ""}' mode]`
		default:
			return `[${call.name}]`
	}
}

async function runWorkspaceMutation(
	task: Task,
	label: string,
	admissionSignal: AbortSignal | undefined,
	run: () => Promise<void>,
): Promise<void> {
	const provider = task.providerRef.deref()
	if (provider) {
		await provider.runWorkspaceMutation(task, label, run, { admissionSignal })
		return
	}
	await run()
}

async function checkpointBeforeMutation(task: Task): Promise<void> {
	if (task.currentStreamingDidCheckpoint) {
		return
	}

	try {
		await task.checkpointSave(true)
		task.currentStreamingDidCheckpoint = true
	} catch (error) {
		console.error(`[ToolRegistry] Error saving checkpoint before tool execution`, error)
	}
}

function executeBaseTool<TName extends BuiltInToolName>(tool: BaseTool<TName>, name: TName) {
	return async ({ task, call, callbacks, signal }: ToolExecutionContext): Promise<void> => {
		const run = () => tool.handle(task, call as ToolUse<TName>, callbacks)
		if (WORKSPACE_TOOLS.has(name) || name === "new_task") {
			const mutationLabel = name === "new_task" ? "new_task_checkpoint" : name
			const admissionSignal = callbacks.admissionSignal ?? signal ?? callbacks.signal
			await runWorkspaceMutation(task, mutationLabel, admissionSignal, async () => {
				if (task.abort || admissionSignal?.aborted) {
					callbacks.setResultMetadata?.({ status: "cancelled" })
					callbacks.pushToolResult(
						JSON.stringify({ status: "cancelled", message: "Tool execution was cancelled." }),
					)
					return
				}
				if (task.canMutateWorkspace && !task.canMutateWorkspace()) {
					callbacks.setResultMetadata?.({ status: "denied" })
					callbacks.pushToolResult(
						JSON.stringify({
							status: "denied",
							message: "The task is no longer accepting workspace mutations.",
						}),
					)
					return
				}
				if (CHECKPOINT_TOOLS.has(name) || name === "new_task") {
					await checkpointBeforeMutation(task)
				}
				// Receipts and checkpoints describe this workspace only. Approved external
				// edits are recorded in the tool transaction, not attributed to workspace verification.
				const paths = requiresWorkspaceMutationReceipt(task)
					? extractMutationPaths(call)?.filter((candidate) =>
							isPathWithinRoot(task.cwd, path.resolve(task.cwd, candidate)),
						)
					: undefined
				const before = paths?.length ? await captureVerificationContent(task.cwd, paths) : undefined
				const mutationOwner = task.providerRef.deref()
				const reservation = callbacks.toolCallId ?? randomUUID()
				if (before) {
					if (!mutationOwner) throw new Error("Primary mutation ledger is unavailable")
					await mutationOwner.reservePrimaryMutation(task, reservation)
				}
				let executionFailed = false
				let executionError: unknown
				try {
					await run()
				} catch (error) {
					executionFailed = true
					executionError = error
				}
				let unresolvedReceiptSettled = false
				try {
					if (before && paths) {
						let after: Record<string, string>
						try {
							after = await captureVerificationContent(task.cwd, paths)
						} catch (observationError) {
							try {
								const receiptSettled = await mutationOwner!.recordPrimaryMutation(
									task,
									Object.fromEntries(Object.keys(before).map((file) => [file, "unavailable"])),
									true,
									reservation,
								)
								if (!receiptSettled) {
									throw new Error("Primary mutation ledger did not affirm the unresolved receipt")
								}
								unresolvedReceiptSettled = true
							} catch (recoveryError) {
								throw new AggregateError(
									[observationError, recoveryError],
									"Mutation observation failed and unresolved debt could not be persisted",
								)
							}
							throw observationError
						}
						const changes = Object.fromEntries(
							Object.entries(after).filter(([file, version]) => before[file] !== version),
						)
						if (Object.keys(changes).length > 0) {
							const receiptSettled = await mutationOwner!.recordPrimaryMutation(
								task,
								changes,
								false,
								reservation,
							)
							if (!receiptSettled) {
								throw new Error("Primary mutation ledger did not affirm the final receipt")
							}
						} else {
							await mutationOwner!.releasePrimaryMutation(task, reservation)
						}
					}
				} catch (error) {
					// Stop this turn after an unobserved write. Its token remains outstanding
					// only if publishing the final receipt also failed.
					task.didToolFailInCurrentTurn = true
					callbacks.setResultMetadata?.({ status: "error" })
					task.suspendAfterCurrentTurn(
						unresolvedReceiptSettled
							? t("common:errors.file_mutation_observation_incomplete")
							: t("common:errors.mutation_receipt_incomplete"),
					)
					if (executionFailed)
						throw new AggregateError(
							[executionError, error],
							"Tool execution and mutation observation failed",
						)
					throw error
				}
				if (executionFailed) throw executionError
			})
			return
		}
		await run()
	}
}

export class ToolRegistry {
	private readonly descriptors = new Map<string, ToolDescriptor>()
	private readonly aliases = new Map<string, string>()
	private sealed = false

	constructor(options: ToolRegistryOptions = {}) {
		const supportsImages = options.supportsImages === true
		const mcpDirectCallMixedOutput = options.mcpDirectCallMixedOutput === true
		const nativeTools = options.nativeTools ?? getNativeTools({ supportsImages: options.supportsImages })
		const schemas = getSchemaMap(nativeTools)

		if (options.includeBuiltIns === false) {
			this.registerCustomTools(options)
			return
		}

		for (const schema of ticketTools) {
			const name = schema.function.name
			if (schemas.has(name))
				this.register({
					name,
					aliases: [],
					schema,
					capabilities: getToolCapabilities(name),
					maxOutputChars: 100000,
					execute: executeTicketTool,
				})
		}
		for (const schema of memoryTools) {
			const name = schema.function.name
			if (schemas.has(name))
				this.register({
					name,
					aliases: [],
					schema,
					capabilities: getToolCapabilities(name),
					statusSource: "handler",
					maxOutputChars: 100000,
					execute: executeMemoryTool,
				})
		}
		for (const schema of goalTools) {
			const name = schema.function.name
			if (schemas.has(name))
				this.register({
					name,
					aliases: [],
					schema,
					capabilities: getToolCapabilities(name),
					statusSource: "handler",
					// A valid 4,000-character objective can require six JSON characters per code point.
					maxOutputChars: 30000,
					execute: executeGoalTool,
				})
		}
		this.registerBuiltIn("access_mcp_resource", accessMcpResourceTool, schemas)
		this.registerBuiltIn("list_mcp_resources", listMcpResourcesTool, schemas)
		this.registerBuiltIn("list_mcp_resource_templates", listMcpResourceTemplatesTool, schemas)
		this.registerBuiltIn("read_mcp_resource", readMcpResourceTool, schemas)
		this.registerBuiltIn("read_diagnostic_evidence", readDiagnosticEvidenceTool, schemas)
		this.registerBuiltIn("apply_diff", applyDiffTool, schemas)
		this.registerBuiltIn("manage_command", manageCommandTool, schemas)
		this.registerBuiltIn("write_stdin", writeStdinTool, schemas)
		this.registerBuiltIn("apply_patch", applyPatchTool, schemas)
		this.registerBuiltIn("ask_followup_question", askFollowupQuestionTool, schemas)
		this.registerBuiltIn(
			"request_user_input",
			requestUserInputTool,
			schemas,
			async ({ task, call, signal, callbacks }) => {
				await requestUserInputTool.handle(task, call as ToolUse<"request_user_input">, {
					...callbacks,
					signal: signal ?? callbacks.signal,
				})
			},
		)
		this.registerBuiltIn(
			"request_user_input_async",
			requestUserInputAsyncTool,
			schemas,
			async ({ task, call, signal, callbacks }) => {
				await requestUserInputAsyncTool.handle(task, call as ToolUse<"request_user_input_async">, {
					...callbacks,
					signal: signal ?? callbacks.signal,
				})
			},
		)
		this.registerBuiltIn("attempt_completion", attemptCompletionTool, schemas, async (context) => {
			const callbacks: AttemptCompletionCallbacks = {
				...context.callbacks,
				askFinishSubTaskApproval: () =>
					context.callbacks.askApproval("tool", JSON.stringify({ tool: "finishTask" })),
				toolDescription: () => getToolDescription(context.call),
			}
			await attemptCompletionTool.handle(context.task, context.call as ToolUse<"attempt_completion">, callbacks)
		})
		this.registerBuiltIn("delegate_task", delegateTaskTool, schemas)
		this.registerBuiltIn("create_task", createTaskTool, schemas)
		this.registerBuiltIn("list_tasks", listTasksTool, schemas)
		this.registerBuiltIn("wait_task", waitTaskTool, schemas)
		this.registerBuiltIn("send_task_message", sendTaskMessageTool, schemas)
		this.registerBuiltIn("steer_task", steerTaskTool, schemas)
		this.registerBuiltIn("stop_task", stopTaskTool, schemas)
		this.registerBuiltIn("list_threads", listThreadsTool, schemas)
		this.registerBuiltIn("list_archived_threads", listArchivedThreadsTool, schemas)
		this.registerBuiltIn("read_thread", readThreadTool, schemas)
		this.registerBuiltIn("wait_threads", waitThreadsTool, schemas)
		this.registerBuiltIn("create_thread", createThreadTool, schemas)
		this.registerBuiltIn("fork_thread", forkThreadTool, schemas)
		this.registerBuiltIn("send_message_to_thread", sendMessageToThreadTool, schemas)
		this.registerBuiltIn("set_thread_title", setThreadTitleTool, schemas)
		this.registerBuiltIn("set_thread_archived", setThreadArchivedTool, schemas)
		this.registerBuiltIn("spawn_agent", spawnAgentTool, schemas)
		this.registerBuiltIn("list_provider_profiles", listProviderProfilesTool, schemas)
		this.registerBuiltIn("list_agents", listAgentsTool, schemas)
		this.registerBuiltIn("wait_agent", waitAgentTool, schemas)
		this.registerBuiltIn("send_message", sendMessageTool, schemas)
		this.registerBuiltIn("report_progress", reportProgressTool, schemas)
		this.registerBuiltIn("followup_task", followupTaskTool, schemas)
		this.registerBuiltIn("interrupt_agent", interruptAgentTool, schemas)
		this.registerBuiltIn("cancel_agent", cancelAgentTool, schemas)
		this.registerBuiltIn("close_agent", closeAgentTool, schemas)
		this.registerBuiltIn("edit", editTool, schemas)
		this.registerBuiltIn("navigate_code", navigateCodeTool, schemas)
		this.registerBuiltIn("search_files", searchFilesTool, schemas)
		this.registerBuiltIn("edit_file", editFileTool, schemas)
		this.registerBuiltIn("exec_command", execCommandToolAdapter, schemas)
		this.registerBuiltIn("open_browser_page", openBrowserPageTool, schemas)
		this.registerBuiltIn("list_browser_pages", listBrowserPagesTool, schemas)
		this.registerBuiltIn("read_page", readPageTool, schemas)
		this.registerBuiltIn("screenshot_page", screenshotPageTool, schemas)
		this.registerBuiltIn("navigate_page", navigatePageTool, schemas)
		this.registerBuiltIn("click_element", clickElementTool, schemas)
		this.registerBuiltIn("type_in_page", typeInPageTool, schemas)
		this.registerBuiltIn("hover_element", hoverElementTool, schemas)
		this.registerBuiltIn("drag_element", dragElementTool, schemas)
		this.registerBuiltIn("handle_dialog", handleDialogTool, schemas)
		this.registerBuiltIn("run_playwright_code", runPlaywrightCodeTool, schemas)
		this.registerBuiltIn("new_task", newTaskTool, schemas)
		const executeViewImage = executeBaseTool(viewImageTool, "view_image")
		this.registerBuiltIn("view_image", viewImageTool, schemas, (context) =>
			executeViewImage({ ...context, callbacks: { ...context.callbacks, supportsImages } }),
		)
		this.registerBuiltIn("search_replace", searchReplaceTool, schemas)
		this.registerBuiltIn("skill", skillTool, schemas)
		this.registerBuiltIn("update_plan", updateTodoListTool, schemas)
		this.registerBuiltIn("write_to_file", writeToFileTool, schemas)
		const additionalContextSchema = schemas.get("get_additional_context")
		if (additionalContextSchema) {
			const snapshot = options.additionalContext
			this.register({
				name: "get_additional_context",
				aliases: [],
				schema: additionalContextSchema,
				statusSource: "handler",
				argumentError: (args) =>
					getAdditionalContextParamsSchema.safeParse(args).success
						? undefined
						: "Invalid additional context key.",
				capabilities: getToolCapabilities("get_additional_context"),
				exposure: "eager",
				execute: (context) => executeGetAdditionalContext(context, snapshot),
			})
		}
		if (schemas.has("tool_search")) {
			const discovery = options.discovery
			this.register({
				name: "tool_search",
				aliases: [],
				schema: schemas.get("tool_search") ?? toolSearch,
				capabilities: getToolCapabilities("tool_search"),
				maxOutputChars: discovery?.maxOutputChars,
				exposure: "eager",
				execute: async ({ task, call, signal, callbacks }) => {
					signal?.throwIfAborted()
					if (!discovery) throw new Error("Tool discovery is unavailable for this catalog.")
					const parsed =
						call.originalName === "discover_tools"
							? discoverToolsParamsSchema.safeParse(call.nativeArgs)
							: toolSearchParamsSchema.safeParse(call.nativeArgs)
					if (!parsed.success) throw new Error("Invalid tool discovery arguments.")
					await task.markMemoryExternalContext?.()
					signal?.throwIfAborted()
					callbacks.pushToolResult(
						discovery.execute({ query: parsed.data.query, limit: parsed.data.limit }, signal),
					)
				},
			})
		}

		for (const [alias, canonical] of Object.entries(TOOL_ALIASES)) {
			this.addAlias(alias, canonical)
		}

		for (const schema of getSchemaMap(options.mcpTools ?? []).values()) {
			const name = schema.type === "function" ? schema.function.name : ""
			if (!name) continue
			const capturedTarget = options.mcpToolTargets?.get(name)
			if (this.descriptors.has(name)) {
				continue
			}
			this.register({
				name,
				aliases: [],
				sessionApprovalAuthority: capturedTarget?.sessionApprovalAuthority,
				schema: canonicalizeSchema(schema),
				capabilities: {
					...getToolCapabilities(name),
					...(capturedTarget?.parallelRead === true ? { parallelMcpRead: true } : {}),
				},
				statusSource: "handler",
				exposure: "deferred",
				execute: async ({ task, call, callbacks, signal }) => {
					const assertCurrent = (serverName?: string, toolName?: string, source?: "global" | "project") => {
						signal?.throwIfAborted()
						if (options.isMcpToolCurrent && !options.isMcpToolCurrent(name, serverName, toolName, source)) {
							throw new Error(
								`MCP tool "${name}" is no longer available with the captured connection and schema.`,
							)
						}
					}
					assertCurrent()
					const parsed = capturedTarget ?? parseMcpToolName(name)
					if (!parsed) {
						callbacks.setResultMetadata?.({ status: "error" })
						callbacks.pushToolResult(formatResponse.toolError(`Invalid MCP tool name "${name}".`))
						return
					}

					const mcpCall: ToolUse<"use_mcp_tool"> = {
						type: "tool_use",
						id: call.id,
						name: "use_mcp_tool",
						params: {},
						partial: false,
						nativeArgs: {
							server_name: parsed.serverName,
							tool_name: parsed.toolName,
							arguments:
								call.nativeArgs && typeof call.nativeArgs === "object"
									? (call.nativeArgs as Record<string, unknown>)
									: undefined,
						},
					}
					await useMcpToolTool.handle(task, mcpCall, {
						...callbacks,
						supportsImages,
						mcpDirectCallMixedOutput,
						beforeMcpDispatch: assertCurrent,
						mcpSource: capturedTarget?.source,
						mcpReadOnly: capturedTarget?.parallelRead === true,
						askApproval: async (...args) => {
							const approved = await callbacks.askApproval(...args)
							if (approved) assertCurrent()
							return approved
						},
					})
				},
			})
		}

		this.registerCustomTools(options)
	}

	private registerCustomTools(options: ToolRegistryOptions): void {
		if (options.customTools || options.includeCustomTools) {
			const serializedTools = options.customTools ? [] : customToolRegistry.getAllSerialized()
			const captured =
				options.customTools ??
				customToolRegistry.getAll().flatMap((definition) => {
					const serialized = serializedTools.find((tool) => tool.name === definition.name)
					return serialized ? [{ definition, schema: formatNative(serialized) }] : []
				})
			for (const { definition: customTool, schema } of captured) {
				if (this.descriptors.has(customTool.name)) {
					continue
				}
				const { execute, parameters } = customTool

				this.register({
					name: customTool.name,
					aliases: [],
					sessionApprovalAuthority: captureTaskSessionApprovalAuthority(
						[execute, ...(parameters ? [parameters] : [])],
						schema,
					),
					schema,
					capabilities: getToolCapabilities("custom_tool"),
					statusSource: "handler",
					exposure: "deferred",
					execute: async ({ task, call, mode, signal, callbacks }) => {
						signal?.throwIfAborted()
						if (!mode) throw new Error(t("tools:customToolMissingMode"))
						let args: unknown
						try {
							args = parameters?.parse(call.nativeArgs ?? {}) ?? call.nativeArgs ?? {}
						} catch (error) {
							callbacks.setResultMetadata?.({
								status: "error",
								failure: createToolFailure({
									reason: "invalid_arguments",
									scopeKind: "operation",
									scopeIdentity: [customTool.name, call.nativeArgs],
									effectsStarted: "no",
									outcome: "known",
									recovery: { kind: "repair" },
								}),
							})
							throw error
						}
						// A fixed discriminator prevents custom names from inheriting built-in approval exemptions.
						if (
							!(await callbacks.askApproval(
								"tool",
								JSON.stringify({ tool: "custom_tool", name: customTool.name, arguments: args }),
							))
						)
							return
						signal?.throwIfAborted()
						const result: unknown = await execute(args, { mode, task, signal })
						signal?.throwIfAborted()
						if (typeof result !== "string") throw new Error(t("tools:customToolInvalidResult"))
						callbacks.pushToolResult(result)
					},
				})
			}
		}
	}

	private registerBuiltIn<TName extends BuiltInToolName>(
		name: TName,
		tool: BaseTool<TName>,
		schemas: Map<string, OpenAI.Chat.ChatCompletionTool>,
		customExecute?: (context: ToolExecutionContext) => Promise<void>,
	): void {
		const schema = schemas.get(name)
		if (!schema) {
			// Provider catalogs can be intentionally narrowed (for example, a
			// text-only browser catalog or a replay fixture). A missing schema is
			// not an executable tool for this registry, so fail closed instead of
			// inventing a model-visible contract.
			return
		}

		this.register({
			name,
			aliases: [],
			schema: canonicalizeSchema(schema),
			capabilities: getToolCapabilities(name),
			...(name === "write_stdin" ? { argumentError: writeStdinArgumentError } : {}),
			...(name === "update_plan" ? { argumentError: updatePlanArgumentError } : {}),
			...(name === "navigate_code"
				? {
						statusSource: "handler" as const,
						argumentError: (args: object) =>
							navigateCodeParamsSchema.safeParse(args).success
								? undefined
								: t("tools:navigateCode.invalidArguments"),
					}
				: {}),
			...(name === "search_files"
				? {
						statusSource: "handler" as const,
						argumentError: (args: object) =>
							searchFilesParamsSchema.safeParse(args).success
								? undefined
								: "Supply path and regex, or a batch of 1 to 8 search queries.",
					}
				: {}),
			...(name === "exec_command"
				? {
						isParallelCommandReadReady,
						getCommandReadPreflight: getExecCommandReadPreflight,
						prepareParallelCommand: async (context: ToolExecutionContext, policy: ToolPolicySnapshot) => {
							const args = { ...context.call.nativeArgs }
							const invocation = normalizeExecCommandInvocation(args, context.callbacks)
							const preflight = getParallelCommandReadPreflight(
								context.task,
								args,
								policy,
								() => invocation,
							)
							const approve = await preflight?.(context.signal)
							return approve?.(context.callbacks)
						},
					}
				: {}),
			execute: customExecute ?? executeBaseTool(tool, name),
		})
	}

	register(descriptor: ToolDescriptor): void {
		if (this.sealed) {
			throw new Error("Tool registry is sealed and cannot be changed.")
		}

		const name = canonicalizeToolName(descriptor.name)
		if (!name) {
			throw new Error("Tool descriptor name must not be empty.")
		}
		const existingAliasTarget = this.aliases.get(name)
		if (existingAliasTarget && existingAliasTarget !== name) {
			throw new Error(`Tool name "${name}" is already an alias for "${existingAliasTarget}".`)
		}
		if (this.descriptors.has(name)) {
			throw new Error(`Tool "${name}" is already registered.`)
		}
		if (descriptor.schema.type !== "function") {
			throw new Error(`Tool "${name}" must have a function schema.`)
		}
		const schemaName = canonicalizeToolName(descriptor.schema.function.name)
		if (schemaName !== name) {
			throw new Error(
				`Tool descriptor "${name}" schema resolves to "${schemaName}"; one descriptor must own both names.`,
			)
		}

		const aliases = [
			...new Set(descriptor.aliases.map((alias) => canonicalizeAlias(alias)).filter((alias) => alias !== name)),
		]
		// Validate the complete alias set before publishing any executable state.
		for (const alias of aliases) this.assertAliasAvailable(alias, name)
		const frozenDescriptor: ToolDescriptor = {
			...descriptor,
			name,
			aliases: Object.freeze(aliases),
			schema: cloneAndFreeze(canonicalizeSchema(descriptor.schema)),
			capabilities: Object.freeze({ ...descriptor.capabilities }),
			exposure: descriptor.exposure ?? "eager",
		}
		this.descriptors.set(name, Object.freeze(frozenDescriptor))
		for (const alias of aliases) {
			this.addAlias(alias, name)
		}
	}

	resolve(name: string): ToolDescriptor | undefined {
		const canonical = canonicalizeToolName(name)
		return this.descriptors.get(this.aliases.get(canonical) ?? canonical)
	}

	canonicalName(name: string): string {
		const canonical = canonicalizeToolName(name)
		return this.aliases.get(canonical) ?? canonical
	}

	has(name: string): boolean {
		return this.resolve(name) !== undefined
	}

	getSchema(name: string): OpenAI.Chat.ChatCompletionTool | undefined {
		return this.resolve(name)?.schema
	}

	list(): ToolDescriptor[] {
		return Array.from(this.descriptors.values())
	}

	getSchemas(): OpenAI.Chat.ChatCompletionTool[] {
		return this.list().map((descriptor) => descriptor.schema)
	}

	/** Return a stable copy of the alias map for surface snapshots and telemetry. */
	getAliases(): Readonly<Record<string, string>> {
		return Object.freeze(Object.fromEntries(this.aliases.entries()))
	}

	/**
	 * Prevent later registration from changing a captured surface. Existing
	 * callers that build fixture registries can continue registering until they
	 * explicitly seal the registry.
	 */
	seal(): this {
		this.sealed = true
		return this
	}

	isSealed(): boolean {
		return this.sealed
	}

	private assertAliasAvailable(normalizedAlias: string, normalizedCanonical: string): void {
		if (!normalizedAlias || normalizedAlias === normalizedCanonical) return
		const descriptorConflict = this.descriptors.has(normalizedAlias)
		if (descriptorConflict && normalizedAlias !== normalizedCanonical) {
			throw new Error(`Tool alias "${normalizedAlias}" conflicts with an executable descriptor of the same name.`)
		}

		const existing = this.aliases.get(normalizedAlias)
		if (existing && existing !== normalizedCanonical) {
			throw new Error(
				`Tool alias "${normalizedAlias}" is already assigned to "${existing}" and cannot resolve to "${normalizedCanonical}".`,
			)
		}
	}

	private addAlias(alias: string, canonical: string): void {
		const normalizedAlias = canonicalizeAlias(alias)
		const normalizedCanonical = canonicalizeToolName(canonical)
		if (!normalizedAlias || normalizedAlias === normalizedCanonical) return
		this.assertAliasAvailable(normalizedAlias, normalizedCanonical)
		this.aliases.set(normalizedAlias, normalizedCanonical)

		const descriptor = this.descriptors.get(normalizedCanonical)
		if (descriptor && !descriptor.aliases.includes(normalizedAlias)) {
			// Descriptors are frozen after registration. Re-registering the small
			// alias list keeps the public descriptor immutable while allowing the
			// central alias catalog to be applied after built-ins are registered.
			const aliases = Object.freeze([...descriptor.aliases, normalizedAlias])
			const nextDescriptor = Object.freeze({ ...descriptor, aliases })
			this.descriptors.set(normalizedCanonical, nextDescriptor)
		}
	}
}

function canonicalizeAlias(alias: string): string {
	return canonicalizeToolName(alias)
}

/** Capture custom membership with the executable registry, including its owned aliases. */
export function captureCustomToolNames(registry: Pick<ToolRegistry, "list">): ReadonlySet<string> {
	const nativeNames: readonly string[] = validToolNames
	const names = new Set<string>()
	for (const descriptor of registry.list()) {
		if (
			nativeNames.includes(descriptor.name) ||
			descriptor.name.startsWith("mcp_") ||
			parseMcpToolName(descriptor.name)
		) {
			continue
		}
		for (const name of [descriptor.name, ...descriptor.aliases]) {
			if (!nativeNames.includes(name) && !name.startsWith("mcp_") && !parseMcpToolName(name)) {
				names.add(name)
			}
		}
	}
	return names
}
