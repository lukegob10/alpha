import { Anthropic } from "@anthropic-ai/sdk"
import { serializeError } from "serialize-error"
import path from "path"
import { createHash, randomUUID } from "crypto"
import stringify from "safe-stable-stringify"
import { t } from "../../i18n"
import { isBundledSkillResource } from "../../services/skills/bundledSkillResources"
import {
	createTaskSessionApprovalKey,
	grantTaskSessionApproval,
	hasTaskSessionApproval,
} from "../auto-approval/taskSessionApprovalGrants"
import { createPersistentCommandPrefixAmendment } from "../auto-approval/commandApprovalAmendment"
import { assessCommandPaths } from "../auto-approval/commandPathScope"

import { SEARCH_FILES_INPUT_LIMITS, toolApprovalDecisionSchema, toolApprovalRequestSchema } from "@alpha-code/types"
import type { AlphaAsk, AlphaSay, ModeConfig, ToolProgressStatus } from "@alpha-code/types"
import type { ToolApprovalDecision, ToolApprovalRequest } from "@alpha-code/types"

import type { ToolResponse, ToolUse } from "../../shared/tools"
import type { ToolApprovalResponse, ToolCallbacks, ToolResultMetadata } from "../tools/BaseTool"
import {
	MAX_TOOL_PROGRESS_OBSERVATIONS,
	TOOL_OUTPUT_TRUNCATION_SUFFIX,
	ToolReadDeniedError,
	truncateToolOutputText,
} from "../tools/BaseTool"
import {
	createToolFailure,
	formatToolFailureGuidance,
	normalizeToolFailure,
	type ToolFailureMetadata,
} from "../tools/ToolFailure"
import { getImageOutputPaths } from "../tools/imageOutputPaths"
import { recoverySourceReader } from "../tools/helpers/recoverySource"
import { extractApplyPatchCommand, rebaseApplyPatchPaths } from "../tools/apply-patch/invocation"
import { resolvePathWithExistingAncestor } from "../tools/pathSafety"
import {
	getTaskDisplayPath,
	normalizeTaskToolArguments,
	redactTaskPrivatePaths,
	resolveTaskWorkspacePath,
	type TaskPathContext,
} from "../tools/taskPathPresentation"
import { extractMutationPaths } from "./VerificationScope"
import { classifyVerificationCommand } from "./CommandVerification"
import { formatResponse } from "../prompts/responses"
import { getModeBySlug } from "../../shared/modes"
import { sanitizeToolUseId } from "../../utils/tool-id"
import { AskIgnoredError } from "../task/AskIgnoredError"
import { WorkspaceMutationCancelledError } from "../task/WorkspaceMutationGate"
import { AlphaProtectedController } from "../protect/AlphaProtectedController"
import type { Task } from "../task/Task"
import { validateToolUse } from "../tools/validateToolUse"
import type { TaskToolSurface } from "../tools/TaskToolSurface"
import type { AgentResponse, AgentToolCall } from "./AgentResponse"
import type { AgentTurnEvent } from "./AgentTurnEvents"
import type {
	CommandReadApproval,
	PreparedCommandRead,
	PreparedToolRead,
	TaskReadGrant,
	ToolDescriptor,
	ToolRegistry,
} from "../tools/ToolRegistry"
import { canonicalizeToolName, captureCustomToolNames } from "../tools/ToolRegistry"
import {
	getToolOutputLimit,
	isCommandDeniedByPolicy,
	isPathAllowed,
	isToolAllowed,
	resolveCommandTimeoutMs,
	type ToolPolicySnapshot,
} from "./ToolPolicy"

export interface ToolSchedulerOptions {
	/**
	 * Legacy Task facade. New callers can provide `executionHost` instead and
	 * keep scheduler orchestration independent from the concrete Task class.
	 */
	task?: Task
	executionHost?: ToolExecutionHost
	registry: ToolRegistry
	mode: string
	customModes?: ModeConfig[]
	experiments?: Record<string, boolean>
	disabledTools?: string[]
	includedTools?: string[]
	policy?: ToolPolicySnapshot
	/** The captured incident surface authorizes its single host-scoped read independently of mode groups. */
	diagnosticSurface?: TaskToolSurface
	readGrant?: TaskReadGrant
	/** Trusted extension adapter location; admits only the packaged authoring reference allowlist for read_file. */
	bundledSkillExtensionPath?: string
	signal?: AbortSignal
	/** Closes new admissions and approvals on steer, independent of effect cancellation. */
	admissionSignal?: AbortSignal
	/** Optional test/host override for mode and disabled-tool validation. */
	validateCall?: (call: AgentToolCall, toolCall: ToolUse<any>) => void
	/** Revalidate the persisted assistant boundary immediately before an effect. */
	beforeEffect?: (call: AgentToolCall) => void | Promise<void>
	/** User-installed hooks may narrow a call or rewrite input before the ordinary approval path. */
	preToolUse?: (
		call: Readonly<AgentToolCall>,
		signal: AbortSignal,
	) => Promise<{ denied?: string; updatedInput?: Record<string, unknown> }>
	/** Runs after completed tool output, including nonzero command exits; execution outcomes stay intact. */
	postToolUse?: (
		call: Readonly<AgentToolCall>,
		result: Readonly<ToolSchedulerResult>,
		signal: AbortSignal,
	) => Promise<{ blocked?: string; feedback?: string }>
	/** Native approval remains authoritative; installed hooks can deny, never create a grant. */
	permissionRequest?: (call: Readonly<AgentToolCall>, signal: AbortSignal) => Promise<{ denied?: string }>
	/** Durably record that a potentially effectful call is about to start, after approval settles. */
	onEffectStart?: (call: AgentToolCall) => void | Promise<void>
	/** Persist deterministic results for all calls when cancellation wins. */
	preserveAbortedResults?: boolean
	/** Hold results until the host commits the assistant transcript boundary. */
	deferResultCommit?: boolean
	/** Pre-EOF dispatch may execute a command only through its isolated read executor. */
	requirePreparedCommandRead?: boolean
	onEvent?: (event: AgentTurnEvent) => void | Promise<void>
	/** Safe by default. Parallel work is opt-in at the scheduler boundary. */
	executionMode?: ToolExecutionMode
	/** Maximum concurrent tool calls or command preflights, capped at 16. */
	maxConcurrency?: number
}

/** Scheduler-level execution policy. */
export type ToolExecutionMode = "serial" | "selective-parallel"

type ToolExecutionContent = Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.ToolResultBlockParam>

type ToolExecutionApproval = (
	type: AlphaAsk,
	partialMessage?: string,
	progressStatus?: ToolProgressStatus,
	forceApproval?: boolean,
	requiresExplicitApproval?: boolean,
) => Promise<ToolApprovalResponse>

type ToolExecutionSay = (type: AlphaSay, text?: string, images?: string[]) => Promise<unknown>

type ToolExecutionHostAsk = (
	type: AlphaAsk,
	partialMessage?: string,
	partial?: boolean,
	progressStatus?: ToolProgressStatus,
	isProtected?: boolean,
	requiresExplicitApproval?: boolean,
	toolApprovalRequest?: ToolApprovalRequest,
	onCommandApproval?: (commandExecutionId: string) => void,
	signal?: AbortSignal,
) => Promise<ToolApprovalResponse>

/** Full review text stays separate from bounded metadata and is never truncated. */
type ToolExecutionHostApproval = (
	request: ToolApprovalRequest,
	reviewMessage?: string,
	onCommandApproval?: (commandExecutionId: string) => void,
	signal?: AbortSignal,
) => Promise<ToolApprovalDecision | undefined>

function describeToolApproval(toolName: string, askType: AlphaAsk, message: string | undefined): string | undefined {
	// Command amendments require the exact reviewed command. Never summarize it.
	if (message === undefined || askType === "command" || message.length <= 4_096) return message
	return t("tools:approvalDetails", { toolName, length: message.length })
}

/**
 * The small state and callback surface the scheduler needs from its host.
 *
 * `taskFacade` is intentionally optional: existing registry executors still
 * receive the legacy Task facade, while isolated hosts can use descriptors
 * that only need the provider-neutral scheduler context.
 */
export interface ToolExecutionHost {
	taskId: string
	taskKind?: "primary" | "subagent"
	cwd?: string
	abort?: boolean
	didToolFailInCurrentTurn?: boolean
	userMessageContent: ToolExecutionContent
	userMessageContentReady?: boolean
	ask?: ToolExecutionHostAsk
	/** Alias kept explicit for host implementations that prefer an approval name. */
	askApproval?: ToolExecutionApproval
	/** Typed approval path for hosts that support once/session decisions and reviewed amendments. */
	requestToolApproval?: ToolExecutionHostApproval
	/** Persist a user-approved command prefix to the host's existing command allowlist settings. */
	persistCommandApprovalPrefix?: (prefix: string) => Promise<boolean>
	say: ToolExecutionSay
	recordToolUsage: (name: string) => void
	pushToolResultToUserContent: (result: Anthropic.ToolResultBlockParam) => boolean
	/** Query existing persisted/staged receipts without mutating the result transaction. */
	hasToolResultForCall?: (callId: string) => boolean
	/** Pure host ownership guard; a superseded scheduler cannot publish into its replacement's lifecycle. */
	ownsLifecyclePublication?: () => boolean
	/** Pure gate; checked before read preparation and immediately before execution. */
	shouldStopRepeatedToolCall?: (name: string, args: unknown) => boolean
	/** Trusted cause for a blocked retry; independent tools keep their normal authority. */
	getToolRetryBlock?: (name: string, args: unknown) => ToolFailureMetadata | undefined
	/** Observe terminal effects in model order before admitting the next effect. */
	recordToolCallForStopping?: (
		name: string,
		args: unknown,
		status: ToolSchedulerResult["status"],
		commandCategory?: "test" | "build" | "lint" | "typecheck",
		result?: ToolSchedulerResult,
		assertOwnership?: () => void,
	) => void | Promise<void>
	/** Rich facade for existing ToolRegistry handlers. */
	taskFacade?: Task
}

export interface ToolSchedulerOutcome {
	status: "completed" | "aborted" | "failed"
	results: ToolSchedulerResult[]
	batchSize: number
	parallelBatchCount: number
	parallelToolCount: number
	durationMs: number
	approvalRequestCount: number
	approvalDeniedCount: number
	approvalCancelledCount: number
	supersededAskCount: number
	completedToolResultCount: number
	outputTruncatedCount: number
	/** Present when host integrity or command cleanup prevents a completed batch. */
	failure?: ToolSchedulerFailure
}

export interface ToolSchedulerFailure {
	kind: "effect_fence" | "command_cleanup"
	callId: string
	message: string
}

export interface ToolSchedulerResult {
	callId: string
	name: string
	status: "success" | "error" | "denied" | "cancelled"
	content: ToolResponse
	/** Actual process outcome, when the tool reports one separately from handler completion. */
	executionStatus?: ToolResultMetadata["executionStatus"]
	exitCode?: number
	commandResult?: ToolResultMetadata["commandResult"]
	postToolUse?: ToolResultMetadata["postToolUse"]
	truncated?: boolean
	timedOut?: boolean
	/** Trusted progress-only observation; never verification evidence. */
	trustedExploration?: ToolResultMetadata["trustedExploration"]
	trustedProgress?: ToolResultMetadata["trustedProgress"]
	waitOutcome?: ToolResultMetadata["waitOutcome"]
	opaqueResultFingerprint?: string
	failure?: ToolFailureMetadata
	/** Set only when the scheduler refuses a scoped retry before dispatch. */
	retryBlocked?: true
	durationMs: number
}

class ToolEffectFenceError extends Error {
	readonly call: AgentToolCall

	constructor(call: AgentToolCall, cause: unknown) {
		const message = cause instanceof Error ? cause.message : String(cause)
		super(message, { cause })
		this.name = "ToolEffectFenceError"
		this.call = call
	}
}

/** Keeps cleanup failure separate from the accepted call's terminal receipt. */
class CommandReadCleanupError extends Error {
	constructor(
		readonly call: AgentToolCall,
		readonly reason: unknown,
	) {
		super("Prepared command cleanup remains unconfirmed", { cause: reason })
		this.name = "CommandReadCleanupError"
	}
}

type ToolResultStatus = NonNullable<ToolResultMetadata["status"]>

const STRUCTURED_TOOL_RESULT_STATUSES = new Set<ToolResultStatus>(["success", "error", "denied", "cancelled"])

function getStructuredToolResultStatus(content: ToolResponse): ToolResultStatus | undefined {
	const textParts =
		typeof content === "string"
			? [content]
			: content.filter((item): item is Anthropic.TextBlockParam => item.type === "text").map((item) => item.text)

	for (const text of textParts) {
		if (text.length > 16_000) {
			continue
		}

		try {
			const parsed: unknown = JSON.parse(text)
			if (parsed && typeof parsed === "object" && "status" in parsed) {
				const status = (parsed as { status?: unknown }).status
				if (typeof status === "string" && STRUCTURED_TOOL_RESULT_STATUSES.has(status as ToolResultStatus)) {
					return status as ToolResultStatus
				}
			}
		} catch {
			// Most tool output is plain text. Only structured status payloads are normalized.
		}
	}

	return undefined
}

class AsyncMutex {
	private tail: Promise<void> = Promise.resolve()

	async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
		if (signal?.aborted) return undefined
		let release!: () => void
		const previous = this.tail
		this.tail = new Promise<void>((resolve) => {
			release = resolve
		})

		if (signal) {
			let onAbort: (() => void) | undefined
			try {
				await Promise.race([
					previous,
					new Promise<void>((resolve) => {
						onAbort = resolve
						signal.addEventListener("abort", onAbort, { once: true })
						if (signal.aborted) onAbort()
					}),
				])
			} finally {
				if (onAbort) signal.removeEventListener("abort", onAbort)
			}
			if (signal.aborted) {
				// A cancelled waiter must not open the lane ahead of its predecessor.
				void previous.then(release)
				return undefined
			}
		} else await previous
		try {
			return await operation()
		} finally {
			release()
		}
	}
}

// Streamed reads use separate schedulers/adapters for one task. Codex 71a4c070
// correlates each approval with its call; Alpha serializes its single task prompt.
const taskApprovalMutexes = new WeakMap<object, AsyncMutex>()

class ToolResultCollector {
	private result: ToolResponse | undefined
	private approvalResult: ToolResponse | undefined
	private feedback?: { text: string; images?: string[] }
	private status: ToolSchedulerResult["status"] = "success"
	private structuredStatus?: ToolResultStatus
	private metadata: ToolResultMetadata = {}
	private truncated = false

	constructor(
		private readonly maxOutputChars: number,
		private readonly statusSource: "handler" | "structured_output",
	) {}

	setApprovalFeedback(feedback: { text: string; images?: string[] }): void {
		this.feedback = feedback
	}

	setStatus(status: ToolSchedulerResult["status"]): void {
		this.status = status
	}

	setMetadata(metadata: ToolResultMetadata): void {
		const { failure, ...rest } = metadata
		const normalizedFailure = normalizeToolFailure(failure)
		this.metadata = {
			...this.metadata,
			...rest,
			...(rest.trustedProgress
				? {
						trustedProgress: Array.isArray(rest.trustedProgress)
							? rest.trustedProgress.slice(0, MAX_TOOL_PROGRESS_OBSERVATIONS).map((item) => ({ ...item }))
							: { ...rest.trustedProgress },
					}
				: {}),
			...(normalizedFailure ? { failure: normalizedFailure } : {}),
		}
	}

	getMetadata(): ToolResultMetadata {
		return this.metadata
	}

	getRemainingOutputChars(): number {
		const feedback = this.feedback ? formatResponse.toolApprovedWithFeedback(this.feedback.text).length + 2 : 0
		const approval = this.approvalResult === undefined ? 0 : getToolResultParts(this.approvalResult).text.length + 2
		return Math.max(0, this.maxOutputChars - feedback - approval)
	}

	// Approval may end one file in a batch after earlier files were committed.
	// Keep its feedback without consuming the tool's final outcome slot.
	pushApprovalResult(content: ToolResponse): void {
		const limited = limitToolResponse(content, this.maxOutputChars)
		this.approvalResult = limited.content
		this.truncated ||= limited.truncated
	}

	push(content: ToolResponse): void {
		if (this.result !== undefined) {
			return
		}

		const structuredStatus =
			this.statusSource === "structured_output" ? getStructuredToolResultStatus(content) : undefined
		this.structuredStatus = structuredStatus

		if (this.feedback) {
			const feedbackText = formatResponse.toolApprovedWithFeedback(this.feedback.text)
			const feedbackImages = this.feedback.images ? formatResponse.imageBlocks(this.feedback.images) : []
			if (typeof content === "string" && feedbackImages.length === 0) {
				content = `${feedbackText}\n\n${content || "(tool did not return anything)"}`
			} else {
				content = [
					{ type: "text", text: feedbackText },
					...feedbackImages,
					...(typeof content === "string"
						? [{ type: "text" as const, text: content || "(tool did not return anything)" }]
						: content),
				]
			}
		}

		if (this.approvalResult !== undefined) {
			content =
				typeof content === "string" && typeof this.approvalResult === "string"
					? `${this.approvalResult}\n\n${content}`
					: [this.approvalResult, content].flatMap((response) =>
							typeof response === "string" ? [{ type: "text" as const, text: response }] : response,
						)
		}

		const limited = limitToolResponse(content, this.maxOutputChars)
		content = limited.content
		this.truncated ||= limited.truncated

		this.result = content
	}

	getStatus(): ToolSchedulerResult["status"] {
		// Runtime cancellation/denial and handler metadata outrank status-looking
		// result text. Only legacy native results without metadata use the text.
		if (this.status !== "success") return this.status
		return this.metadata.status ?? this.structuredStatus ?? "success"
	}

	getContent(): ToolResponse {
		return this.result ?? this.approvalResult ?? "(tool did not return anything)"
	}

	hasResult(): boolean {
		return this.result !== undefined || this.approvalResult !== undefined
	}

	isTruncated(): boolean {
		return this.truncated || this.metadata.truncated === true
	}
}

function limitToolResponse(
	content: ToolResponse,
	maxOutputChars: number,
): { content: ToolResponse; truncated: boolean } {
	maxOutputChars = Math.max(0, Math.floor(maxOutputChars))
	const compactSuffix = "[truncated]"
	const suffix =
		maxOutputChars >= TOOL_OUTPUT_TRUNCATION_SUFFIX.length
			? TOOL_OUTPUT_TRUNCATION_SUFFIX
			: maxOutputChars >= compactSuffix.length
				? compactSuffix
				: truncateToolOutputText("…", maxOutputChars)
	const available = Math.max(0, maxOutputChars - suffix.length)
	if (typeof content === "string" || !content.some((item) => item.type === "image")) {
		const parts = getToolResultParts(content)
		if (parts.text.length <= maxOutputChars) return { content, truncated: false }
		const text = `${truncateToolOutputText(parts.text, available)}${suffix}`
		return { content: typeof content === "string" ? text : [{ type: "text", text }], truncated: true }
	}

	const textLength = content
		.filter((item): item is Anthropic.TextBlockParam => item.type === "text")
		.map((item) => item.text)
		.join("\n").length
	if (textLength <= maxOutputChars) {
		return { content, truncated: false }
	}

	let remaining = available
	let omittedText = false
	let previousText: Anthropic.TextBlockParam | undefined
	const limited: Exclude<ToolResponse, string> = []
	for (const item of content) {
		if (item.type === "image") {
			limited.push(item)
		} else if (!omittedText) {
			if (previousText && remaining < 1) {
				previousText.text += suffix
				omittedText = true
				continue
			}
			if (previousText) remaining -= 1
			if (item.text.length <= remaining) {
				previousText = { ...item }
				limited.push(previousText)
				remaining -= item.text.length
			} else {
				previousText = { ...item, text: `${truncateToolOutputText(item.text, remaining)}${suffix}` }
				limited.push(previousText)
				omittedText = true
			}
		}
	}
	return {
		content: limited,
		truncated: true,
	}
}

function getVerificationCategory(call: AgentToolCall): "test" | "build" | "lint" | "typecheck" | undefined {
	if (canonicalizeToolName(call.name) !== "exec_command") {
		return undefined
	}

	const args: Record<string, unknown> =
		typeof call.arguments === "object" && call.arguments !== null ? (call.arguments as Record<string, unknown>) : {}
	const command = typeof args.cmd === "string" ? args.cmd : typeof args.command === "string" ? args.command : ""
	return classifyVerificationCommand(command)
}

type ToolPreparation = { kind: "command"; preflight?: Promise<CommandReadApproval | undefined> } | { kind: "mcp" }

interface PreparedCall {
	index: number
	call: AgentToolCall
	toolCall?: ToolUse<any>
	descriptor?: ToolDescriptor
	validationError?: string
	failure?: ToolFailureMetadata
	preparationDenied?: boolean
	readPrepared?: boolean
	read?: PreparedToolRead
	commandRead?: PreparedCommandRead
	/** Approval was settled serially for a captured MCP read-only annotation. */
	mcpApprovalPrepared?: boolean
	mcpReadPrepared?: boolean
	commandCollector?: ToolResultCollector
	commandRunStarted?: boolean
	commandApproval?: { command: string; response: ToolApprovalResponse }
	preparationResult?: ToolSchedulerResult
	preparationDurationMs?: number
	finalizeCommand?: (assertOwnership?: () => void) => Promise<void>
	usageRecorded?: boolean
	scope?: string
	finalizeRead?: () => Promise<ToolResponse>
	/** The handler returned a terminal result before cancellation, with no read finalizer pending. */
	terminalResultReady?: boolean
	pathIdentities?: ReadonlyArray<{ absolute: string; canonical: string }>
	requiresExplicitApproval?: boolean
	commandPathApproval?: { outsidePaths: string[]; unresolved: boolean }
	protectedCommandWrite?: boolean
}

function scopeContains(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate)
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function scopesOverlap(left: string, right: string): boolean {
	return scopeContains(left, right) || scopeContains(right, left)
}

function trustedExplorationForResult(
	metadata: ToolResultMetadata,
	status: ToolSchedulerResult["status"],
	toolName: string,
	workspaceRoot?: string,
): ToolResultMetadata["trustedExploration"] | undefined {
	const observation = metadata.trustedExploration
	const executionStatus = metadata.executionStatus ?? metadata.status
	if (
		canonicalizeToolName(toolName) !== "exec_command" ||
		status !== "success" ||
		executionStatus !== "success" ||
		metadata.exitCode !== 0 ||
		!observation ||
		!path.isAbsolute(observation.scope) ||
		observation.scope.length > 4_096 ||
		path.normalize(observation.scope) !== observation.scope ||
		(workspaceRoot !== undefined &&
			(!path.isAbsolute(workspaceRoot) || !scopeContains(path.normalize(workspaceRoot), observation.scope))) ||
		!/^[a-f0-9]{64}$/.test(observation.semanticFingerprint)
	) {
		return undefined
	}
	return {
		scope: observation.scope,
		semanticFingerprint: observation.semanticFingerprint,
	}
}

function trustedProgressForResult(
	metadata: ToolResultMetadata,
	status: ToolSchedulerResult["status"],
): ToolResultMetadata["trustedProgress"] | undefined {
	const observation = metadata.trustedProgress
	if (Array.isArray(observation)) {
		if (observation.length === 0 || observation.length > MAX_TOOL_PROGRESS_OBSERVATIONS) return undefined
		const admitted = observation.flatMap(
			(item) => trustedProgressForResult({ ...metadata, trustedProgress: item }, status) ?? [],
		)
		return admitted.length === observation.length ? admitted : undefined
	}
	if (
		status !== "success" ||
		(metadata.executionStatus ?? metadata.status) !== "success" ||
		!observation ||
		(observation.kind !== "read" && observation.kind !== "mutation") ||
		typeof observation.scope !== "string" ||
		!observation.scope.length ||
		observation.scope.length > 4_096 ||
		!/^[a-f0-9]{64}$/.test(observation.stateFingerprint) ||
		(observation.previousStateFingerprint !== undefined &&
			!/^[a-f0-9]{64}$/.test(observation.previousStateFingerprint))
	)
		return undefined
	return {
		kind: observation.kind,
		scope: observation.scope,
		stateFingerprint: observation.stateFingerprint,
		...(observation.previousStateFingerprint !== undefined
			? { previousStateFingerprint: observation.previousStateFingerprint }
			: {}),
	}
}

function formatFailureResult(message: string, status: Exclude<ToolResultStatus, "success">): string {
	// Scheduler-generated receipts use the same status/message envelope as tool
	// denial and discovery cancellation. toolError is reserved for actual failures.
	return status === "error" ? formatResponse.toolError(message) : JSON.stringify({ status, message })
}

function resultForError(
	call: AgentToolCall,
	message: string,
	status: "error" | "denied" = "error",
	failure?: ToolFailureMetadata,
): ToolSchedulerResult {
	return {
		callId: call.id,
		name: call.name,
		status,
		content: formatFailureResult(message, status),
		failure:
			failure ??
			createToolFailure({
				reason: status === "denied" ? "policy_denied" : "pre_launch_rejected",
				scopeKind: "operation",
				scopeIdentity: [call.name, call.arguments],
				effectsStarted: "no",
				outcome: "known",
				recovery: { kind: status === "denied" ? "user-action" : "repair" },
			}),
		durationMs: 0,
	}
}

/** Shared preflight for the host's persistence boundary and the scheduler's effect boundary. */
export function getToolBatchIsolationError(registry: ToolRegistry, toolNames: readonly string[]): string | undefined {
	if (toolNames.length <= 1) return undefined

	const barrier = toolNames.find((name) => {
		const descriptor = registry.resolve(name)
		// A completed wait returns to this task, so the scheduler can fence it in
		// model order. Terminal and user-suspending tools still require a lone call.
		return descriptor?.capabilities.concurrency === "barrier" && descriptor.name !== "wait_agent"
	})
	if (!barrier) return undefined

	return (
		`${barrier} must be called by itself in a message turn. ` +
		"No tools from this turn were executed. Retry with the control-flow tool alone."
	)
}

function getSchedulerToolIdentity(registry: ToolRegistry, name: string): string {
	const canonicalName = registry.canonicalName(name)
	return canonicalName === "exec_command" ? canonicalName : name
}

function getToolResultParts(
	content: ToolResponse,
	emptyFallback = "(tool did not return anything)",
): {
	text: string
	images: Anthropic.ImageBlockParam[]
} {
	if (typeof content === "string") {
		return { text: content || emptyFallback, images: [] }
	}

	const text = content
		.filter((item): item is Anthropic.TextBlockParam => item.type === "text")
		.map((item) => item.text)
		.join("\n")
	const images = content.filter((item): item is Anthropic.ImageBlockParam => item.type === "image")

	return {
		text: text || emptyFallback,
		images,
	}
}

function getToolResultContent(content: ToolResponse, truncated = false): ToolResponse {
	return typeof content === "string" || !content.some((item) => item.type === "image")
		? getToolResultParts(content, truncated ? "" : undefined).text
		: content
}

function normalizeAgentToolCall(value: unknown): AgentToolCall {
	const record = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
	return {
		type: "tool_call",
		id: typeof record?.id === "string" ? record.id : "",
		name: typeof record?.name === "string" ? record.name : "",
		arguments: record?.arguments,
		...(typeof record?.rawArguments === "string" ? { rawArguments: record.rawArguments } : {}),
		...(typeof record?.argumentParseError === "string" ? { argumentParseError: record.argumentParseError } : {}),
	}
}

function getPathArguments(toolName: string, argumentsValue: Record<string, unknown>): unknown[] {
	// These are store-relative resource identifiers. The captured memory capability
	// and MemoryStore validate their host-owned namespace; workspace paths grant no access.
	if (["memories_list", "memories_read", "memories_search", "memories_add_ad_hoc_note"].includes(toolName)) return []
	const candidates = ["path", "file_path", "cwd", "directory"].map((key) => argumentsValue[key])
	if (toolName === "generate_image") {
		candidates.push(argumentsValue.image)
		if (typeof argumentsValue.path === "string") candidates.push(...getImageOutputPaths(argumentsValue.path))
	}

	if (toolName === "read_file" && Array.isArray(argumentsValue.files)) {
		candidates.push(
			...argumentsValue.files.map((entry) => (entry && typeof entry === "object" ? entry.path : undefined)),
		)
	}
	if (toolName === "search_files" && Array.isArray(argumentsValue.queries)) {
		if (argumentsValue.queries.length > SEARCH_FILES_INPUT_LIMITS.queries) {
			throw new Error(`search_files accepts at most ${SEARCH_FILES_INPUT_LIMITS.queries} queries.`)
		}
		candidates.push(
			...argumentsValue.queries.map((entry) => (entry && typeof entry === "object" ? entry.path : undefined)),
		)
	}
	if (toolName === "apply_patch") {
		candidates.push(
			...(extractMutationPaths({
				type: "tool_use",
				name: "apply_patch",
				params: {},
				partial: false,
				nativeArgs: argumentsValue as ToolUse<"apply_patch">["nativeArgs"],
			}) ?? []),
		)
	}

	return candidates
}

// Only tools with native path validation and approval flows may leave a primary root.
const OUTSIDE_WORKSPACE_TOOLS = new Set([
	"read_file",
	"list_files",
	"write_to_file",
	"apply_diff",
	"apply_patch",
	"edit",
	"edit_file",
	"search_replace",
	"generate_image",
	"exec_command",
])

function assertPathIdentities(prepared: PreparedCall): void {
	for (const { absolute, canonical } of prepared.pathIdentities ?? []) {
		let currentCanonical: string
		try {
			currentCanonical = resolvePathWithExistingAncestor(absolute)
		} catch {
			throw new ToolReadDeniedError(
				`Path target could not be safely resolved: ${absolute}. Check the path and retry.`,
			)
		}
		if (path.relative(canonical, currentCanonical) !== "") {
			throw new ToolReadDeniedError(
				`Path target changed during execution or approval: ${absolute}. Retry with the current path.`,
			)
		}
	}
}

const VERIFICATION_OUTPUT_LIMIT = 8_000
const SENSITIVE_OUTPUT_PATTERN =
	/(\b(?:api[_-]?key|secret|password|credential|authorization|private[_-]?key|bearer|token)\s*[:=]\s*)(["']?)([^\s"',}\n]+)(\2)/gi

function getVerificationOutput(content: ToolResponse): string {
	const text = getToolResultParts(content).text
	const redacted = text.replace(SENSITIVE_OUTPUT_PATTERN, "$1$2[redacted]$4")
	const suffix = "\n[truncated]"
	return redacted.length > VERIFICATION_OUTPUT_LIMIT
		? `${redacted.slice(0, VERIFICATION_OUTPUT_LIMIT - suffix.length)}${suffix}`
		: redacted
}

export class ToolScheduler {
	private readonly approvalMutex: AsyncMutex
	private readonly admissionMutex = new AsyncMutex()
	private readonly capturedCustomToolNames: ReadonlySet<string>
	private effectFenceFailure?: ToolEffectFenceError
	private batchController = new AbortController()
	private approvalAbortRequested = false
	private executionSignal: AbortSignal = this.batchController.signal
	private admissionSignal: AbortSignal = this.executionSignal
	private approvalRequestCount = 0
	private approvalDeniedCount = 0
	private approvalCancelledCount = 0
	private supersededAskCount = 0
	private parallelToolCount = 0
	private outputTruncatedCount = 0
	private readonly observedToolCallIds = new Set<string>()
	private readonly repetitionSkippedResults = new WeakSet<ToolSchedulerResult>()
	private readonly effectiveHookCalls = new Map<string, AgentToolCall>()
	private readonly preHookCompleted = new Set<string>()
	private readonly postHookOutputReplaced = new Set<string>()
	private readonly postHookCompleted = new Set<string>()
	private readonly effectStartedCallIds = new Set<string>()
	private deferredResultCommit?: { calls: AgentToolCall[]; results: ToolSchedulerResult[] }
	private readonly deferredReadFinalizers = new Map<
		string,
		{
			item: PreparedCall
			result: ToolSchedulerResult
			cleanupFailure?: CommandReadCleanupError
		}
	>()
	private readonly commandReadOwners = new Map<PreparedCall, PreparedCommandRead>()
	private deferredCommitPromise?: Promise<void>
	private readonly deferredCommittedResultIds = new Set<string>()
	private readonly deferredResultEventIds = new Set<string>()
	private readonly deferredVerificationEventIds = new Set<string>()
	private deferredBatchFinishedEvent?: Extract<AgentTurnEvent, { type: "tool_batch_finished" }>

	constructor(private readonly options: ToolSchedulerOptions) {
		const approvalOwner = options.executionHost?.taskFacade ?? options.task ?? options.executionHost
		this.approvalMutex = (approvalOwner && taskApprovalMutexes.get(approvalOwner)) || new AsyncMutex()
		if (approvalOwner) taskApprovalMutexes.set(approvalOwner, this.approvalMutex)
		this.capturedCustomToolNames = captureCustomToolNames(options.registry)
	}

	private runApproval<T>(operation: () => Promise<T>): Promise<T | undefined> {
		return this.approvalMutex.run(operation, this.admissionSignal)
	}

	private get executionHost(): ToolExecutionHost {
		const host = this.options.executionHost ?? (this.options.task as unknown as ToolExecutionHost | undefined)
		if (!host) {
			throw new Error("ToolScheduler requires an executionHost or legacy task facade.")
		}
		return host
	}

	private get toolTask(): Task {
		return (
			this.options.executionHost?.taskFacade ??
			this.options.task ??
			(this.options.executionHost as unknown as Task)
		)
	}

	private get executionMode(): ToolExecutionMode {
		// Hook commands have user-defined effects with no audited independent scope.
		if (this.options.preToolUse || this.options.postToolUse || this.options.permissionRequest) return "serial"
		return this.options.executionMode ?? "serial"
	}

	private effectiveCall(call: AgentToolCall): AgentToolCall {
		return this.effectiveHookCalls.get(call.id) ?? call
	}

	private verificationCategory(call: AgentToolCall): ReturnType<typeof getVerificationCategory> {
		return this.postHookOutputReplaced.has(call.id) ? undefined : getVerificationCategory(this.effectiveCall(call))
	}

	private async applyPreToolHook(item: PreparedCall): Promise<PreparedCall> {
		if (
			!this.options.preToolUse ||
			(item.toolCall?.name === "write_stdin" && typeof item.toolCall.nativeArgs?.session_id === "number") ||
			this.preHookCompleted.has(item.call.id) ||
			item.preparationResult ||
			item.validationError ||
			!item.descriptor ||
			!item.toolCall
		) {
			return item
		}
		// Codex 8011b92b admits calls before PreToolUse. Alpha also applies its
		// scoped retry gate before a user-installed hook can run a command.
		const skipHook = () => {
			if (
				this.admissionClosed() ||
				this.executionHost.shouldStopRepeatedToolCall?.(
					getSchedulerToolIdentity(this.options.registry, item.call.name),
					item.toolCall?.nativeArgs ?? item.call.arguments,
				) === true
			) {
				return true
			}
			const retryBlock = this.retryBlockResult(item.call)
			if (!retryBlock) return false
			item.preparationResult = retryBlock
			return true
		}
		if (skipHook()) return item
		await this.checkEffectFence(item.call)
		if (skipHook()) return item
		this.preHookCompleted.add(item.call.id)
		let outcome: Awaited<ReturnType<NonNullable<ToolSchedulerOptions["preToolUse"]>>>
		try {
			outcome = await this.options.preToolUse(
				{ ...item.call, name: item.toolCall.name, arguments: structuredClone(item.toolCall.nativeArgs ?? {}) },
				this.admissionSignal,
			)
		} catch (error) {
			if (this.admissionClosed()) return item
			item.validationError = t("common:lifecycleHooks.preToolAdapterFailed", { error: this.errorMessage(error) })
			item.failure = createToolFailure({
				reason: "pre_launch_rejected",
				scopeKind: "operation",
				scopeIdentity: [item.call.name, item.call.arguments],
				effectsStarted: "no",
				outcome: "known",
				recovery: { kind: "repair" },
			})
			return item
		}
		if (this.admissionClosed()) return item
		if (outcome.denied !== undefined) {
			item.validationError = outcome.denied
			item.preparationDenied = true
			item.failure = createToolFailure({
				reason: "policy_denied",
				scopeKind: "operation",
				scopeIdentity: [item.call.name, item.call.arguments],
				effectsStarted: "no",
				outcome: "known",
				recovery: { kind: "user-action" },
			})
			return item
		}
		if (outcome.updatedInput === undefined) return item
		const effective = { ...item.call, arguments: structuredClone(outcome.updatedInput) }
		const updated = await this.prepareCall(effective, item.index)
		// Keep the accepted provider call intact for the transcript/effect fence.
		// Execution, approvals, stopping, and verification use the fully revalidated input.
		this.effectiveHookCalls.set(item.call.id, effective)
		updated.call = item.call
		return updated
	}

	private async applyPostToolHook(item: PreparedCall, result: ToolSchedulerResult): Promise<ToolSchedulerResult> {
		if (
			!this.options.postToolUse ||
			this.postHookCompleted.has(item.call.id) ||
			this.isCancelled() ||
			result.postToolUse === null ||
			result.status !== "success" ||
			(result.executionStatus !== undefined &&
				result.executionStatus !== "success" &&
				!(result.executionStatus === "error" && typeof result.exitCode === "number"))
		)
			return result
		this.postHookCompleted.add(item.call.id)
		let outcome: Awaited<ReturnType<NonNullable<ToolSchedulerOptions["postToolUse"]>>>
		let adapterFailed = false
		try {
			outcome = await this.options.postToolUse(
				result.postToolUse
					? {
							type: "tool_call",
							id: result.postToolUse.callId,
							name: result.postToolUse.name,
							arguments: structuredClone(result.postToolUse.arguments),
						}
					: {
							...item.call,
							name: item.toolCall?.name ?? item.call.name,
							arguments: structuredClone(item.toolCall?.nativeArgs ?? {}),
						},
				{ ...result, content: structuredClone(result.content) },
				this.executionSignal,
			)
		} catch (error) {
			if (this.isCancelled()) return result
			adapterFailed = true
			outcome = { blocked: t("common:lifecycleHooks.postToolAdapterFailed", { error: this.errorMessage(error) }) }
		}
		// The tool's terminal result was already observed before this optional callback began.
		if (this.isCancelled()) return result
		if (outcome.blocked === undefined && outcome.feedback === undefined) return result
		this.postHookOutputReplaced.add(item.call.id)
		const message =
			outcome.blocked !== undefined
				? `${outcome.blocked}\n\n${t("common:lifecycleHooks.completedBeforeBlock")}`
				: outcome.feedback!
		const output = limitToolResponse(
			message,
			Math.min(
				item.descriptor?.maxOutputChars ?? Number.MAX_SAFE_INTEGER,
				getToolOutputLimit(this.options.policy, item.toolCall?.name ?? item.call.name),
			),
		)
		if (output.truncated) this.outputTruncatedCount++
		const {
			trustedExploration: _exploration,
			trustedProgress: _progress,
			opaqueResultFingerprint: _fingerprint,
			...receipt
		} = result
		return {
			...receipt,
			status: outcome.blocked !== undefined ? "error" : result.status,
			executionStatus: result.executionStatus ?? "success",
			content: output.content,
			truncated: output.truncated,
			...(outcome.blocked !== undefined
				? {
						failure: createToolFailure({
							reason: adapterFailed ? "execution_failed" : "policy_denied",
							scopeKind: "operation",
							scopeIdentity: [item.call.name, this.effectiveCall(item.call).arguments],
							effectsStarted: this.effectStartedCallIds.has(sanitizeToolUseId(item.call.id))
								? "yes"
								: "no",
							outcome: "known",
							recovery: { kind: adapterFailed ? "verify-outcome" : "user-action" },
						}),
					}
				: {}),
		}
	}

	private resolveScopedPath(candidate: string): string {
		const task = this.toolTask as TaskPathContext | undefined
		if (task && typeof task.cwd === "string" && task.cwd.length > 0) {
			return resolveTaskWorkspacePath(task, candidate)
		}
		return path.resolve(this.executionHost.cwd ?? "", candidate)
	}

	private getApprovalWorkingDirectory(nativeArgs: unknown): string | undefined {
		const task = this.toolTask as TaskPathContext
		const taskRoot = this.executionHost.cwd || task.cwd
		if (!taskRoot) return undefined

		const args = nativeArgs && typeof nativeArgs === "object" ? (nativeArgs as Record<string, unknown>) : {}
		const requestedCwd = typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : "."
		const effectiveCwd = path.resolve(taskRoot, requestedCwd)
		const displayCwd = redactTaskPrivatePaths(task, getTaskDisplayPath(task, effectiveCwd))
		return displayCwd.length > 0 && displayCwd.length <= 4_096 ? displayCwd : undefined
	}

	private resolvePolicyPath(toolName: string, candidate: string): string {
		if (toolName === "exec_command") {
			return path.isAbsolute(candidate)
				? path.resolve(candidate)
				: path.resolve(this.executionHost.cwd ?? "", candidate)
		}
		return this.resolveScopedPath(candidate)
	}

	private get maxConcurrency(): number {
		const requested = this.options.maxConcurrency
		if (requested === undefined || !Number.isFinite(requested)) {
			return 4
		}
		return Math.min(16, Math.max(1, Math.floor(requested)))
	}

	private isSelectableParallel(item: PreparedCall | undefined): boolean {
		const capabilities = item?.descriptor?.capabilities
		const captured = item?.descriptor && this.options.policy?.capabilities[item.descriptor.name]
		if (item?.mcpReadPrepared) {
			return this.canPrepareParallelMcpRead(item)
		}
		if (item?.commandRead) {
			return (
				!item.commandRead.serialFallback &&
				!!item.commandRead.run &&
				this.canPrepareParallelCommand(item) &&
				!!item.scope
			)
		}
		return (
			this.executionMode === "selective-parallel" &&
			capabilities?.concurrency === "parallel" &&
			capabilities.sideEffects === "none" &&
			!capabilities.controlFlow &&
			!!item?.scope &&
			(!captured ||
				(captured.concurrency === "parallel" &&
					captured.sideEffects === "none" &&
					!captured.controlFlow &&
					(!captured.requiresApproval || !!item.read))) &&
			(!capabilities.requiresApproval || !!item.read)
		)
	}

	private canPrepareParallelCommand(item: PreparedCall): boolean {
		const descriptor = item.descriptor
		return (
			this.executionMode === "selective-parallel" &&
			descriptor?.capabilities.parallelCommandRead === true &&
			!descriptor.capabilities.controlFlow &&
			this.options.policy?.capabilities[descriptor.name]?.parallelCommandRead === true &&
			!this.options.policy.capabilities[descriptor.name].controlFlow &&
			!!descriptor.prepareParallelCommand
		)
	}

	private canPrepareParallelMcpRead(item: PreparedCall): boolean {
		const descriptor = item.descriptor
		const captured = descriptor && this.options.policy?.capabilities[descriptor.name]
		return (
			this.executionMode === "selective-parallel" &&
			descriptor?.capabilities.parallelMcpRead === true &&
			descriptor.capabilities.concurrency === "serial" &&
			descriptor.capabilities.sideEffects === "external" &&
			descriptor.capabilities.requiresApproval &&
			!descriptor.capabilities.controlFlow &&
			captured?.parallelMcpRead === true &&
			captured.concurrency === "serial" &&
			captured.sideEffects === "external" &&
			captured.requiresApproval &&
			!captured.controlFlow
		)
	}

	private hasAuditedParallelReadCapability(item: PreparedCall): boolean {
		const descriptor = item.descriptor
		if (!descriptor) return false
		const capabilities = descriptor.capabilities
		if (
			!capabilities ||
			capabilities.concurrency !== "parallel" ||
			capabilities.sideEffects !== "none" ||
			capabilities.controlFlow
		)
			return false

		const captured = this.options.policy?.capabilities[descriptor.name]
		return (
			!captured ||
			(captured.concurrency === "parallel" && captured.sideEffects === "none" && !captured.controlFlow)
		)
	}

	private async checkEffectFence(call: AgentToolCall): Promise<void> {
		if (this.effectFenceFailure) throw this.effectFenceFailure
		try {
			await this.options.beforeEffect?.(call)
		} catch (error) {
			this.effectFenceFailure ??= new ToolEffectFenceError(call, error)
			this.batchController.abort(this.effectFenceFailure)
			throw this.effectFenceFailure
		}
	}

	private async observeToolResult(
		result: ToolSchedulerResult,
		call: AgentToolCall,
		assertOwnership?: () => void,
	): Promise<void> {
		assertOwnership?.()
		call = this.effectiveCall(call)
		// A repetition skip closes a call without another attempt. Feeding that
		// receipt back as new evidence can reopen the stop that produced it.
		if (!this.executionHost.recordToolCallForStopping || this.repetitionSkippedResults.has(result)) return
		const callId = sanitizeToolUseId(result.callId)
		try {
			if (
				this.observedToolCallIds.has(callId) ||
				this.executionHost.hasToolResultForCall?.(callId) ||
				this.executionHost.userMessageContent.some(
					(item) => item.type === "tool_result" && sanitizeToolUseId(item.tool_use_id) === callId,
				)
			)
				return
			this.observedToolCallIds.add(callId)
			const canonicalName = this.options.registry.canonicalName(result.name)
			const legacyReadArguments =
				call.name === "read_command_output" &&
				call.arguments !== null &&
				typeof call.arguments === "object" &&
				!Array.isArray(call.arguments)
			const argumentsForStopping = legacyReadArguments
				? { ...(call.arguments as Record<string, unknown>), action: "read" }
				: call.arguments
			if (assertOwnership) {
				await this.executionHost.recordToolCallForStopping(
					canonicalName,
					argumentsForStopping,
					result.status,
					this.verificationCategory(call),
					result,
					assertOwnership,
				)
			} else {
				await this.executionHost.recordToolCallForStopping(
					canonicalName,
					argumentsForStopping,
					result.status,
					this.verificationCategory(call),
					result,
				)
			}
			assertOwnership?.()
		} catch (error) {
			// A failed evidence observation must preserve the already completed effect
			// and close remaining receipts through the existing failed-batch boundary.
			this.effectFenceFailure ??= new ToolEffectFenceError(call, error)
			this.batchController.abort(this.effectFenceFailure)
			throw this.effectFenceFailure
		}
	}

	private startCommandReadPreflights(
		calls: readonly PreparedCall[],
		start: number,
		limit: number,
		pending: Map<PreparedCall, Promise<CommandReadApproval | undefined>>,
	): void {
		const policy = this.options.policy
		if (!policy || this.options.deferResultCommit || this.options.requirePreparedCommandRead) return
		const end = Math.min(calls.length, start + Math.min(limit, this.maxConcurrency))
		if (end - start < 2) return
		const signal = this.admissionSignal
		for (let index = start; index < end; index++) {
			const item = calls[index]
			if (
				this.admissionClosed() ||
				item.readPrepared ||
				item.validationError ||
				!item.toolCall ||
				!this.canPrepareParallelCommand(item)
			)
				break
			const plan = item.descriptor?.getCommandReadPreflight?.(
				{ task: this.toolTask, call: item.toolCall },
				policy,
			)
			if (!plan) break
			const preflight = Promise.resolve().then(() => plan(signal))
			// A later preflight may reject before its ordered approval turn.
			void preflight.catch(() => undefined)
			pending.set(item, preflight)
		}
	}

	private async prepareRead(item: PreparedCall, preflight?: Promise<CommandReadApproval | undefined>): Promise<void> {
		if (this.admissionClosed() || item.readPrepared || item.validationError || !item.toolCall || !item.descriptor)
			return
		item.readPrepared = true
		if (this.options.requirePreparedCommandRead && canonicalizeToolName(item.call.name) === "exec_command") {
			if (!this.canPrepareParallelCommand(item)) {
				item.validationError = "The command no longer qualifies for isolated read execution."
				item.preparationDenied = true
				return
			}
			const result = await this.executeCall(item, { kind: "command" })
			item.preparationDurationMs = result.durationMs
			if (result.status !== "success") {
				item.preparationResult = result
				return
			}
			if (!item.commandRead?.run || item.commandRead.serialFallback) {
				item.validationError = "The command did not remain an isolated read after approval."
				item.preparationDenied = true
				return
			}
			item.scope = item.commandRead.scope
			if (!item.scope || !path.isAbsolute(item.scope)) {
				item.validationError = "The isolated command read did not provide a valid workspace scope."
				item.preparationDenied = true
			}
			return
		}
		if (this.canPrepareParallelCommand(item)) {
			const result = await this.executeCall(item, { kind: "command", preflight })
			item.preparationDurationMs = result.durationMs
			if (result.status !== "success") item.preparationResult = result
			if (item.commandRead) item.scope = item.commandRead.scope
			if (!item.scope || !path.isAbsolute(item.scope)) item.scope = undefined
			return
		}
		if (this.canPrepareParallelMcpRead(item)) {
			const result = await this.executeCall(item, { kind: "mcp" })
			item.preparationDurationMs = result.durationMs
			if (result.status !== "success") {
				item.preparationResult = result
				return
			}
			if (!item.mcpApprovalPrepared) {
				item.validationError = "The MCP read-only call did not settle its approval before execution."
				item.preparationDenied = true
				return
			}
			item.mcpReadPrepared = true
			return
		}
		const { readGrant, policy } = this.options
		if (
			readGrant?.enabled &&
			policy &&
			item.descriptor.prepareParallelRead &&
			this.hasAuditedParallelReadCapability(item)
		) {
			// Canonical path preflight itself performs filesystem reads. Keep it
			// behind the same per-call durability boundary as the eventual handler.
			await this.checkEffectFence(item.call)
			if (this.admissionClosed()) return
			try {
				item.read = await item.descriptor.prepareParallelRead(
					this.toolTask,
					item.toolCall,
					readGrant,
					policy,
					this.admissionSignal,
				)
			} catch (error) {
				if (!this.admissionClosed())
					item.validationError = `Unable to prepare ${item.call.name}: ${this.errorMessage(error)}`
				item.preparationDenied = error instanceof ToolReadDeniedError
				return
			}
		}
		try {
			item.scope =
				item.read?.scope ?? item.descriptor.getConcurrencyScope?.(item.toolCall, this.executionHost.cwd ?? "")
		} catch (error) {
			item.validationError = `Unable to resolve ${item.call.name} scope: ${this.errorMessage(error)}`
		}
		if (!item.scope || !path.isAbsolute(item.scope)) item.scope = undefined
	}

	private async finalizeRead(
		item: PreparedCall,
		result: ToolSchedulerResult,
		commitDeferred = false,
		assertOwnership?: () => void,
	): Promise<ToolSchedulerResult> {
		assertOwnership?.()
		const finalized = await this.finalizeReadResult(item, result, commitDeferred, assertOwnership)
		assertOwnership?.()
		if (this.deferredReadFinalizers.has(result.callId) && !commitDeferred) return finalized
		const observed = await this.applyPostToolHook(item, finalized)
		assertOwnership?.()
		return observed
	}

	private async finalizeReadResult(
		item: PreparedCall,
		result: ToolSchedulerResult,
		commitDeferred = false,
		assertOwnership?: () => void,
	): Promise<ToolSchedulerResult> {
		assertOwnership?.()
		const rejectedOwner = !item.finalizeCommand ? this.commandReadOwners.get(item) : undefined
		if (rejectedOwner) {
			// A rejected run never returns its presentation finalizer. Its real
			// process/archive owner must still join before any receipt or next window.
			// A command held at its launch gate has only an approval collector. Replaying
			// that empty collector would replace its pre-dispatch cancellation with success.
			const rejected = item.commandRunStarted ? rejectedOwner.settleRejectedRun?.() : undefined
			if (rejected) item.finalizeCommand = rejected.finalize
			const [cleanup] = await Promise.allSettled([rejected?.cleanup ?? this.disposeCommandReads([item])])
			assertOwnership?.()
			if (cleanup.status === "rejected") {
				if (!this.options.deferResultCommit) await this.flushRejectedCommandProjection(item, assertOwnership)
				throw new CommandReadCleanupError(item.call, cleanup.reason)
			}
			if (!rejected) return result
		}
		if (this.options.deferResultCommit && !commitDeferred && (item.finalizeCommand || item.finalizeRead)) {
			// Finalizers publish command evidence and UI state as well as output.
			// Keep them behind the same durable assistant boundary as the result.
			this.deferredReadFinalizers.set(result.callId, { item, result })
			return result
		}
		const finalizeCommand = item.finalizeCommand
		item.finalizeCommand = undefined
		if (finalizeCommand) {
			const dispose = async () => {
				try {
					await this.disposeCommandReads([item])
				} catch (reason) {
					throw new CommandReadCleanupError(item.call, reason)
				}
			}
			try {
				if (this.isCancelled()) {
					await dispose()
					return this.cancelledResultFor(item.call)
				}
				await finalizeCommand(assertOwnership)
				assertOwnership?.()
				if (this.isCancelled()) {
					await dispose()
					return this.cancelledResultFor(item.call)
				}
				const owner = this.commandReadOwners.get(item)
				owner?.commit?.()
				if (this.commandReadOwners.get(item) === owner) this.commandReadOwners.delete(item)
				if (item.commandCollector) result = this.buildToolResult(item, item.commandCollector, result.durationMs)
			} catch (error) {
				if (error instanceof CommandReadCleanupError) {
					assertOwnership?.()
					throw error
				}
				const cleanup = await Promise.allSettled([dispose()])
				assertOwnership?.()
				if (cleanup[0].status === "rejected") throw cleanup[0].reason
				if (this.isCancelled()) return this.cancelledResultFor(item.call)
				if (!this.isCancelled()) {
					this.executionHost.didToolFailInCurrentTurn = true
					return this.commandCleanupResult(item.call, result, error)
				}
			}
		}
		const finalize = item.finalizeRead
		item.finalizeRead = undefined
		if (item.read && result.status === "error") this.executionHost.didToolFailInCurrentTurn = true
		// Cancellation can arrive while a sibling is draining. Keep completed
		// results and committed effects; only unfinished read output is discarded.
		if (!finalize && (item.terminalResultReady || item.descriptor?.capabilities.sideEffects !== "none"))
			return result
		if (!finalize || this.isCancelled()) return this.isCancelled() ? this.cancelledResultFor(item.call) : result
		const startedAt = performance.now()
		try {
			const output = limitToolResponse(
				await finalize(),
				Math.min(
					item.descriptor?.maxOutputChars ?? Number.MAX_SAFE_INTEGER,
					getToolOutputLimit(this.options.policy, item.call.name),
				),
			)
			assertOwnership?.()
			if (output.truncated) this.outputTruncatedCount++
			return {
				...result,
				content: output.content,
				truncated: output.truncated,
				durationMs: result.durationMs + Math.max(0, performance.now() - startedAt),
			}
		} catch (error) {
			assertOwnership?.()
			if (this.isCancelled()) return this.cancelledResultFor(item.call)
			if (!(error instanceof ToolReadDeniedError)) this.executionHost.didToolFailInCurrentTurn = true
			const status = error instanceof ToolReadDeniedError ? "denied" : "error"
			return {
				...result,
				status,
				content: formatFailureResult(this.errorMessage(error), status),
			}
		}
	}

	async run(response: AgentResponse | AgentToolCall[]): Promise<ToolSchedulerOutcome> {
		if (
			this.options.deferResultCommit &&
			(this.options.preToolUse || this.options.postToolUse || this.options.permissionRequest)
		) {
			throw new Error("Lifecycle tool hooks require the committed assistant boundary.")
		}
		if (this.deferredResultCommit || this.deferredCommitPromise) {
			throw new Error("ToolScheduler cannot start another batch while deferred results are pending.")
		}
		let runFailed = false
		const failedCommandCleanups = new Set<PreparedCall>()
		const commandPreflights = new Map<PreparedCall, Promise<CommandReadApproval | undefined>>()
		const drainCommandPreflights = async (): Promise<void> => {
			await Promise.allSettled(commandPreflights.values())
			commandPreflights.clear()
		}
		const disposeRemainingCommandReads = async (): Promise<void> => {
			// Retained finalizers own speculative output until commit/discard. All
			// other prepared commands, including calls cancelled before run, are joined.
			try {
				await this.disposeCommandReads(
					[...this.commandReadOwners.keys()].filter(
						(item) => !this.deferredReadFinalizers.has(item.call.id) && !failedCommandCleanups.has(item),
					),
				)
			} catch (error) {
				if (!runFailed) throw error
				console.error("[ToolScheduler] Prepared command cleanup also failed", error)
			}
		}
		// Observe terminal publication failures before joining prepared owners in finally.
		try {
			this.approvalRequestCount = 0
			this.approvalDeniedCount = 0
			this.approvalCancelledCount = 0
			this.supersededAskCount = 0
			this.parallelToolCount = 0
			this.outputTruncatedCount = 0
			this.observedToolCallIds.clear()
			this.effectiveHookCalls.clear()
			this.preHookCompleted.clear()
			this.postHookOutputReplaced.clear()
			this.postHookCompleted.clear()
			this.effectStartedCallIds.clear()
			this.effectFenceFailure = undefined
			this.approvalAbortRequested = false
			this.batchController = new AbortController()
			this.executionSignal = this.options.signal
				? AbortSignal.any([this.options.signal, this.batchController.signal])
				: this.batchController.signal
			this.admissionSignal = this.options.admissionSignal
				? AbortSignal.any([this.executionSignal, this.options.admissionSignal])
				: this.executionSignal
			const startedAt = performance.now()
			const calls = (
				Array.isArray(response)
					? response
					: response && typeof response === "object" && Array.isArray(response.items)
						? response.items.filter((item) => item?.type === "tool_call")
						: []
			).map(normalizeAgentToolCall)
			const prepared: PreparedCall[] = []
			for (const [index, call] of calls.entries()) prepared.push(await this.prepareCall(call, index))
			if (this.options.deferResultCommit) {
				for (const item of prepared) {
					const descriptor = item.descriptor
					const descriptorCapabilities = descriptor?.capabilities
					const policyCapabilities = descriptor
						? this.options.policy?.capabilities[descriptor.name]
						: undefined
					const auditedCommandReadAdmission =
						this.options.requirePreparedCommandRead === true &&
						item.call.name === "exec_command" &&
						descriptor?.name === "exec_command" &&
						descriptorCapabilities?.parallelCommandRead === true &&
						!descriptorCapabilities.controlFlow &&
						policyCapabilities?.parallelCommandRead === true &&
						!policyCapabilities.controlFlow
					const approvalFreeReadAdmission =
						item.read !== undefined ||
						auditedCommandReadAdmission ||
						(this.options.readGrant?.enabled === true && descriptor?.prepareParallelRead !== undefined)
					const noEffectEarlyResult =
						this.options.requirePreparedCommandRead === true &&
						(item.validationError !== undefined || item.preparationResult !== undefined)
					if (
						!descriptorCapabilities ||
						(!noEffectEarlyResult &&
							((!auditedCommandReadAdmission && descriptorCapabilities.concurrency !== "parallel") ||
								(!auditedCommandReadAdmission && descriptorCapabilities.sideEffects !== "none") ||
								descriptorCapabilities.controlFlow ||
								(descriptorCapabilities.requiresApproval && !approvalFreeReadAdmission) ||
								(policyCapabilities !== undefined &&
									((!auditedCommandReadAdmission && policyCapabilities.concurrency !== "parallel") ||
										(!auditedCommandReadAdmission && policyCapabilities.sideEffects !== "none") ||
										policyCapabilities.controlFlow ||
										(policyCapabilities.requiresApproval && !approvalFreeReadAdmission)))))
					) {
						throw new Error(
							`Deferred tool results require an audited, approval-free read call. ` +
								`Call ${item.call.id} failed admission (early command candidate=${auditedCommandReadAdmission}, ` +
								`no-effect early result=${noEffectEarlyResult}, descriptor=${descriptor?.name ?? "missing"}, ` +
								`captured command-read capability=${policyCapabilities?.parallelCommandRead === true}).`,
						)
					}
				}
			}
			const results = new Array<ToolSchedulerResult | undefined>(prepared.length)

			if (prepared.length === 0) {
				return this.metrics("completed", [], calls.length, 0, startedAt)
			}

			await this.options.onEvent?.({ type: "tool_batch_started", batchSize: calls.length })

			if (this.isCancelled()) {
				this.fillCancelledResults(results, calls)
				return await this.abortOutcome(results, calls, calls.length, 0, startedAt)
			}

			let cursor = 0
			let parallelBatchCount = 0
			const maxQueuedReads = this.maxConcurrency * 4
			const prepareWindowRead = async (index: number, remaining: number): Promise<void> => {
				const item = prepared[index]
				if (!item.readPrepared && commandPreflights.size === 0) {
					this.startCommandReadPreflights(prepared, index, remaining, commandPreflights)
				}
				const preflight = commandPreflights.get(item)
				await this.prepareRead(item, preflight)
				// A denial can settle during lookahead, before an earlier call runs.
				// Preserve it if that call aborts the batch. Publication stays in provider order.
				if (item.preparationResult) results[index] = item.preparationResult
				if (preflight) {
					// Cancellation or a scoped retry stop can skip the approval path.
					await preflight.catch(() => undefined)
					commandPreflights.delete(item)
				}
			}
			while (cursor < prepared.length) {
				if (this.admissionClosed()) {
					this.fillCancelledResults(results, calls, cursor)
					return await this.abortOutcome(results, calls, calls.length, parallelBatchCount, startedAt)
				}
				// Preflight and retry-block receipts also carry stopping evidence. Observe
				// them before admitting the next call; executed results are deduplicated.
				if (!this.options.deferResultCommit && cursor > 0 && results[cursor - 1]) {
					try {
						await this.observeToolResult(results[cursor - 1]!, calls[cursor - 1])
					} catch (error) {
						if (!(error instanceof ToolEffectFenceError)) throw error
						return await this.failedOutcome(
							results,
							calls,
							error,
							calls.length,
							parallelBatchCount,
							startedAt,
						)
					}
				}

				let item = prepared[cursor]
				try {
					item = prepared[cursor] = await this.applyPreToolHook(item)
				} catch (error) {
					if (!(error instanceof ToolEffectFenceError)) throw error
					return await this.failedOutcome(results, calls, error, calls.length, parallelBatchCount, startedAt)
				}
				if (item.preparationResult) {
					results[item.index] = item.preparationResult
					cursor++
					continue
				}
				const retryBlock = this.retryBlockResult(item.call)
				if (retryBlock) {
					results[item.index] = retryBlock
					cursor += 1
					continue
				}
				if (item.validationError || !item.descriptor || !item.toolCall) {
					results[item.index] = resultForError(
						item.call,
						item.validationError ?? "Tool call could not be prepared.",
						item.preparationDenied ? "denied" : "error",
						item.failure,
					)
					cursor += 1
					continue
				}
				if (
					this.executionHost.shouldStopRepeatedToolCall?.(
						getSchedulerToolIdentity(this.options.registry, item.call.name),
						item.toolCall?.nativeArgs ?? item.call.arguments,
					)
				) {
					const result = resultForError(
						item.call,
						`Stopping repeated ${item.call.name} call; use existing evidence or change the approach.`,
					)
					this.repetitionSkippedResults.add(result)
					results[item.index] = result
					cursor += 1
					continue
				}
				try {
					await prepareWindowRead(cursor, maxQueuedReads)
				} catch (error) {
					if (!(error instanceof ToolEffectFenceError)) throw error
					return await this.failedOutcome(results, calls, error, calls.length, parallelBatchCount, startedAt)
				}
				const parallel = this.isSelectableParallel(item)
				if (commandPreflights.size && (item.preparationResult || item.validationError || !parallel)) {
					await drainCommandPreflights()
				}
				if (item.preparationResult) continue
				if (item.validationError) {
					results[item.index] = resultForError(
						item.call,
						item.validationError,
						item.preparationDenied ? "denied" : "error",
						item.failure,
					)
					cursor++
					continue
				}
				if (parallel) {
					const parallelItems: PreparedCall[] = []
					// Overlap identity checks for consecutive audited candidates.
					// Settle approvals in order before launching the bounded read window.
					while (cursor < prepared.length && parallelItems.length < maxQueuedReads) {
						const candidate = prepared[cursor]
						try {
							// A mixed window can end at a scope conflict, which would discard lookahead.
							const remaining = maxQueuedReads - parallelItems.length
							const lookahead = parallelItems.every((read) => read.commandRead) ? remaining : 1
							await prepareWindowRead(cursor, lookahead)
						} catch (error) {
							if (!(error instanceof ToolEffectFenceError)) throw error
							return await this.failedOutcome(
								results,
								calls,
								error,
								calls.length,
								parallelBatchCount,
								startedAt,
							)
						}
						if (
							candidate.validationError ||
							candidate.preparationResult ||
							!candidate.descriptor ||
							!candidate.toolCall ||
							!this.isSelectableParallel(candidate) ||
							parallelItems.some((active) => {
								const independentPreparedReads =
									(active.commandRead && candidate.commandRead) ||
									(active.mcpReadPrepared && candidate.mcpReadPrepared)
								return (
									!independentPreparedReads &&
									!!active.scope &&
									!!candidate.scope &&
									scopesOverlap(active.scope, candidate.scope)
								)
							})
						) {
							break
						}
						parallelItems.push(candidate)
						cursor += 1
					}
					// A failed check can expose a serial command. Join and forget later
					// snapshots before any execution can change their workspace.
					if (commandPreflights.size) await drainCommandPreflights()
					parallelBatchCount += 1
					this.parallelToolCount += parallelItems.length

					let cleanupFailure: CommandReadCleanupError | undefined
					const finalizeParallelRead = async (
						readItem: PreparedCall,
						result: ToolSchedulerResult,
					): Promise<ToolSchedulerResult> => {
						try {
							const finalized = await this.finalizeRead(readItem, result)
							results[readItem.index] = finalized
							if (!this.options.deferResultCommit && !this.isCancelled()) {
								await this.observeToolResult(finalized, readItem.call)
							}
							return finalized
						} catch (error) {
							if (!(error instanceof CommandReadCleanupError)) throw error
							failedCommandCleanups.add(readItem)
							cleanupFailure ??= error
							const failedResult = this.commandCleanupResult(readItem.call, result, error.reason)
							results[readItem.index] = failedResult
							if (this.options.deferResultCommit) {
								this.deferredReadFinalizers.set(result.callId, {
									item: readItem,
									result: failedResult,
									cleanupFailure: error,
								})
							}
							return failedResult
						}
					}
					const settled = await this.executeParallelBatch(
						parallelItems,
						finalizeParallelRead,
						() => cleanupFailure !== undefined,
					)
					settled.results.forEach((result, offset) => {
						if (result && !results[parallelItems[offset].index]) {
							results[parallelItems[offset].index] = result
						}
					})
					if (cleanupFailure) {
						runFailed = true
						return await this.failedOutcome(
							results,
							calls,
							cleanupFailure,
							calls.length,
							parallelBatchCount,
							startedAt,
						)
					}
					if (settled.failure) {
						return await this.failedOutcome(
							results,
							calls,
							settled.failure,
							calls.length,
							parallelBatchCount,
							startedAt,
						)
					}
					if (this.isCancelled()) {
						this.fillCancelledResults(results, calls, cursor)
						return await this.abortOutcome(results, calls, calls.length, parallelBatchCount, startedAt)
					}
					continue
				}

				// Serial calls, including lifecycle barriers, are exclusive ordered fences:
				// the preceding parallel window has settled above, and this await prevents
				// any later call from starting until the current call has returned.
				try {
					const result = await this.executeCall(item)
					item.terminalResultReady = !item.finalizeRead && result.status !== "cancelled"
					results[item.index] = result
					results[item.index] = await this.finalizeRead(item, result)
					if (!this.options.deferResultCommit && !this.isCancelled()) {
						await this.observeToolResult(results[item.index]!, item.call)
					}
				} catch (error) {
					if (error instanceof CommandReadCleanupError) {
						failedCommandCleanups.add(item)
						const failedResult = this.commandCleanupResult(
							item.call,
							results[item.index] ?? resultForError(item.call, error.message),
							error.reason,
						)
						results[item.index] = failedResult
						if (this.options.deferResultCommit) {
							this.deferredReadFinalizers.set(item.call.id, {
								item,
								result: failedResult,
								cleanupFailure: error,
							})
						}
						runFailed = true
						return await this.failedOutcome(
							results,
							calls,
							error,
							calls.length,
							parallelBatchCount,
							startedAt,
						)
					}
					if (!(error instanceof ToolEffectFenceError)) throw error
					return await this.failedOutcome(results, calls, error, calls.length, parallelBatchCount, startedAt)
				}
				cursor += 1
				if (this.isCancelled()) {
					this.fillCancelledResults(results, calls, cursor)
					return await this.abortOutcome(results, calls, calls.length, parallelBatchCount, startedAt)
				}
			}

			if (this.isCancelled()) {
				this.fillCancelledResults(results, calls)
				return await this.abortOutcome(results, calls, calls.length, parallelBatchCount, startedAt)
			}

			return await this.commitResults(results, calls, calls.length, parallelBatchCount, startedAt)
		} catch (error) {
			runFailed = true
			throw error
		} finally {
			if (commandPreflights.size) await drainCommandPreflights()
			await disposeRemainingCommandReads()
		}
	}

	private async executeParallelBatch(
		items: PreparedCall[],
		finalize: (item: PreparedCall, result: ToolSchedulerResult) => Promise<ToolSchedulerResult>,
		shouldStopAdmission: () => boolean,
	): Promise<{
		results: Array<ToolSchedulerResult | undefined>
		failure?: ToolEffectFenceError
	}> {
		const results = new Array<ToolSchedulerResult | undefined>(items.length)
		let nextIndex = 0
		let nextFinalizedIndex = 0
		let failure: ToolEffectFenceError | undefined
		let unexpectedFailure: { reason: unknown } | undefined
		const active = new Map<number, Promise<void>>()
		const start = (index: number): void => {
			const execution = (async () => {
				const item = items[index]
				try {
					const result = await this.executeCall(item)
					item.terminalResultReady = !item.finalizeRead && result.status !== "cancelled"
					results[index] = result
				} catch (error) {
					if (error instanceof ToolEffectFenceError) failure ??= error
					else unexpectedFailure ??= { reason: error }
				}
			})().finally(() => active.delete(index))
			active.set(index, execution)
		}

		// Codex admits parallel calls independently (upstream 3aaa23a4, tools/parallel.rs).
		// Keep Alpha's bounded workers, preapproved queue, and ordered effect evidence.
		while (nextIndex < items.length || active.size > 0) {
			while (
				nextIndex < items.length &&
				active.size < this.maxConcurrency &&
				!failure &&
				!unexpectedFailure &&
				!shouldStopAdmission() &&
				!this.isCancelled()
			) {
				start(nextIndex++)
			}
			if (active.size === 0) break
			await Promise.race(active.values())
			// Observe every ready ordered result before admitting replacement work.
			// Siblings may finish out of order; finalization and evidence cannot.
			while (nextFinalizedIndex < nextIndex) {
				const index = nextFinalizedIndex
				const result = results[index]
				if (!result && active.has(index)) break
				nextFinalizedIndex++
				if (!result) continue
				try {
					results[index] = await finalize(items[index], result)
				} catch (error) {
					if (error instanceof ToolEffectFenceError) failure ??= error
					else unexpectedFailure ??= { reason: error }
				}
			}
		}
		if (unexpectedFailure) throw unexpectedFailure.reason
		return { results, ...(failure ? { failure } : {}) }
	}

	private cancelledResultFor(call: AgentToolCall, stage?: "before_dispatch"): ToolSchedulerResult {
		const effectMayHaveStarted =
			stage !== "before_dispatch" && this.effectStartedCallIds.has(sanitizeToolUseId(call.id))
		return {
			callId: call.id,
			name: call.name,
			status: "cancelled",
			content: formatFailureResult(
				effectMayHaveStarted
					? "Tool execution was cancelled after it may have started. Its outcome is unknown; verify the current state before retrying."
					: "Tool execution was cancelled before it started.",
				"cancelled",
			),
			executionStatus: "cancelled",
			durationMs: 0,
		}
	}

	private fillCancelledResults(
		results: Array<ToolSchedulerResult | undefined>,
		calls: AgentToolCall[],
		fromIndex = 0,
	): void {
		for (let index = Math.max(0, fromIndex); index < calls.length; index += 1) {
			if (!results[index]) {
				results[index] = this.cancelledResultFor(calls[index])
			}
		}
	}

	private async abortOutcome(
		results: Array<ToolSchedulerResult | undefined>,
		calls: AgentToolCall[],
		batchSize: number,
		parallelBatchCount: number,
		startedAt: number,
	): Promise<ToolSchedulerOutcome> {
		const completeResults = calls.map((call, index) => results[index] ?? this.cancelledResultFor(call))
		// Cancellation can win while a call is running or between calls. Hosts
		// that own durable transcripts opt into preserving every result (including
		// deterministic cancelled receipts) through the same boundary used by
		// normal completion. `push...` is idempotent, so results already committed
		// before cancellation are not duplicated.
		if (this.options.deferResultCommit) {
			this.retainDeferredResults(calls, completeResults)
		} else if (this.options.preserveAbortedResults) {
			for (const [index, result] of completeResults.entries()) {
				if (!this.pushToolResultReceipt(result)) continue
				await this.emitToolResultEvent(result)
				const commandCategory = this.verificationCategory(calls[index])
				const verificationStatus =
					result.executionStatus ?? (result.status === "success" ? undefined : result.status)
				if (commandCategory && verificationStatus && verificationStatus !== "running") {
					await this.options.onEvent?.({
						type: "verification_result",
						commandCategory,
						toolName: result.name,
						status: verificationStatus,
						durationMs: result.durationMs,
						exitCode: result.exitCode,
						output: getVerificationOutput(result.content),
					})
				}
			}
			this.executionHost.userMessageContentReady = true
		}
		const outcome = this.metrics("aborted", completeResults, batchSize, parallelBatchCount, startedAt)
		await this.emitBatchFinished(outcome)
		return outcome
	}

	private async failedOutcome(
		results: Array<ToolSchedulerResult | undefined>,
		calls: AgentToolCall[],
		failure: ToolEffectFenceError | CommandReadCleanupError,
		batchSize: number,
		parallelBatchCount: number,
		startedAt: number,
	): Promise<ToolSchedulerOutcome> {
		const failedIndex = calls.indexOf(failure.call)
		const cancelled = this.isCancelled()
		const cleanupFailed = failure instanceof CommandReadCleanupError
		const completeResults = calls.map((call, index) => {
			const existing = results[index]
			if (existing) return existing
			if (cancelled) return this.cancelledResultFor(call)
			return resultForError(
				call,
				cleanupFailed
					? index === failedIndex
						? "Prepared command cleanup remains unconfirmed; original ownership was retained."
						: "Tool call was not executed because prepared command cleanup remains unconfirmed."
					: index === failedIndex
						? `Tool effect was blocked by the transcript persistence fence: ${failure.message}`
						: `Tool call was not executed because the transcript persistence fence failed before it could start: ${failure.message}`,
			)
		})

		// Unlike an exception, this path retains the scheduler's truthful local
		// results. A pre-EOF read lane holds them until its assistant boundary commits.
		if (this.options.deferResultCommit) {
			this.retainDeferredResults(calls, completeResults)
		} else {
			for (const result of completeResults) {
				if (this.pushToolResultReceipt(result)) await this.emitToolResultEvent(result)
			}
		}
		if (!this.options.deferResultCommit) this.executionHost.userMessageContentReady = true

		const outcome: ToolSchedulerOutcome = {
			...this.metrics("failed", completeResults, batchSize, parallelBatchCount, startedAt),
			failure: {
				kind: cleanupFailed ? "command_cleanup" : "effect_fence",
				callId: failure.call.id,
				message: failure.message,
			},
		}
		await this.emitBatchFinished(outcome)
		return outcome
	}

	private commandCleanupResult(
		call: AgentToolCall,
		result: ToolSchedulerResult,
		reason: unknown,
	): ToolSchedulerResult {
		if (result.status !== "success") return result
		if (this.isCancelled()) return this.cancelledResultFor(call)
		this.executionHost.didToolFailInCurrentTurn = true
		return { ...result, status: "error", content: formatFailureResult(this.errorMessage(reason), "error") }
	}

	private async flushRejectedCommandProjection(item: PreparedCall, assertOwnership?: () => void): Promise<void> {
		// Cleanup already failed. Observe secondary projection failure without
		// replacing that first reason; ownership guard failures still propagate.
		const finalize = item.finalizeCommand
		item.finalizeCommand = undefined
		if (!finalize) return
		let guardFailure: { reason: unknown } | undefined
		const guard = () => {
			try {
				assertOwnership?.()
			} catch (reason) {
				guardFailure ??= { reason }
				throw reason
			}
		}
		const [projection] = await Promise.allSettled([Promise.resolve().then(() => finalize(guard))])
		if (guardFailure) throw guardFailure.reason
		guard()
		if (projection.status === "rejected" && !this.isCancelled()) {
			console.error("[ToolScheduler] Rejected command evidence projection also failed", projection.reason)
		}
	}

	private async raceAdmissionCancellation<T>(operation: () => Promise<T>): Promise<T | undefined> {
		const signal = this.admissionSignal
		if (this.isCancelled() || signal.aborted) {
			return undefined
		}

		let interval: ReturnType<typeof setInterval> | undefined
		let abortListener: (() => void) | undefined
		const cancellation = new Promise<undefined>((resolve) => {
			abortListener = () => resolve(undefined)
			signal.addEventListener("abort", abortListener, { once: true })
			// Task supplies its cancellation signal. Custom hosts can also
			// expose a legacy abort flag or an ownership check through a getter.
			if (!this.options.signal || this.options.executionHost) {
				interval = setInterval(() => {
					if (this.isCancelled()) resolve(undefined)
				}, 25)
			}
		})

		try {
			return await Promise.race([Promise.resolve().then(operation), cancellation])
		} finally {
			if (interval) {
				clearInterval(interval)
			}
			if (abortListener) {
				signal.removeEventListener("abort", abortListener)
			}
		}
	}

	private admitsDiagnosticReader(descriptor: ToolDescriptor): boolean {
		const { diagnosticSurface, registry, policy, disabledTools } = this.options
		const task = this.toolTask
		return (
			diagnosticSurface?.diagnosticSession === true &&
			diagnosticSurface.policy === policy &&
			diagnosticSurface.resolve(descriptor.name) === descriptor &&
			task.taskKind === "primary" &&
			task.diagnosticSession === true &&
			!!task.diagnosticSourceTaskId &&
			task.diagnosticSourceTaskId === diagnosticSurface.diagnosticSourceTaskId &&
			!disabledTools?.some((name) => registry.canonicalName(name) === descriptor.name)
		)
	}

	private async prepareCall(call: AgentToolCall, index: number): Promise<PreparedCall> {
		const prepared: PreparedCall = { index, call }
		const reject = (
			reason: ToolFailureMetadata["reason"],
			scopeKind: ToolFailureMetadata["affectedScope"]["kind"] = "operation",
		) => {
			prepared.preparationDenied = reason === "policy_denied"
			prepared.failure = createToolFailure({
				reason,
				scopeKind,
				scopeIdentity:
					scopeKind === "operation"
						? [call.name, call.arguments]
						: [call.name, this.executionHost.cwd, this.options.policy],
				effectsStarted: "no",
				outcome: "known",
				recovery: { kind: reason === "policy_denied" ? "user-action" : "repair" },
			})
		}

		if (typeof call.id !== "string" || typeof call.name !== "string" || !call.id || !call.name) {
			prepared.validationError = "Tool call is missing a valid ID or name."
			reject("invalid_arguments")
			return prepared
		}

		let descriptor = this.options.registry.resolve(call.name)
		if (!descriptor) {
			prepared.validationError = `Unknown tool "${call.name}". This tool is not registered.`
			reject("capability_unavailable", "capability")
			return prepared
		}

		let canonicalName = this.options.registry.canonicalName(call.name)
		const diagnosticReader = canonicalName === "read_diagnostic_evidence"
		if (
			!isToolAllowed(this.options.policy, canonicalName) ||
			(diagnosticReader && !this.admitsDiagnosticReader(descriptor))
		) {
			prepared.validationError = `Tool "${call.name}" is not allowed by the current step policy.`
			reject("policy_denied", "capability")
			prepared.descriptor = descriptor
			return prepared
		}

		if (call.argumentParseError !== undefined) {
			prepared.validationError =
				call.argumentParseError +
				(typeof call.rawArguments === "string"
					? `\nOriginal arguments (untrusted, at most 8192 characters):\n${call.rawArguments.slice(0, 8192)}`
					: "")
			reject("invalid_arguments")
			prepared.descriptor = descriptor
			return prepared
		}
		const rawArgumentsValue = call.arguments === undefined ? {} : call.arguments
		if (
			rawArgumentsValue === null ||
			typeof rawArgumentsValue !== "object" ||
			Array.isArray(rawArgumentsValue) ||
			(diagnosticReader && Object.keys(rawArgumentsValue).length !== 0)
		) {
			prepared.validationError = `Invalid arguments for tool "${call.name}".`
			reject("invalid_arguments")
			prepared.descriptor = descriptor
			return prepared
		}
		const rawArguments = rawArgumentsValue as Record<string, unknown>
		const mergedArguments =
			canonicalName === "manage_command" && call.name === "read_command_output"
				? { ...rawArguments, action: "read" }
				: rawArguments
		let argumentsValue: Record<string, unknown>
		try {
			argumentsValue = normalizeTaskToolArguments(
				this.toolTask as TaskPathContext,
				canonicalName,
				mergedArguments,
			)
		} catch (error) {
			prepared.validationError = this.errorMessage(error)
			reject("invalid_arguments")
			prepared.descriptor = descriptor
			return prepared
		}
		const requestedArgumentsValue = argumentsValue
		const requestedCanonicalName = canonicalName
		if (canonicalName === "exec_command" && typeof argumentsValue.command === "string") {
			const command = argumentsValue.command
			if (isCommandDeniedByPolicy(this.options.policy, command)) {
				prepared.validationError = "This command is denied by the current execution policy."
				prepared.preparationDenied = true
				reject("policy_denied", "capability")
				prepared.descriptor = descriptor
				return prepared
			}

			const invocation = extractApplyPatchCommand(command)
			if (invocation) {
				if (invocation.kind === "error") {
					prepared.validationError = invocation.message
					reject("invalid_arguments")
					prepared.descriptor = descriptor
					return prepared
				}
				const patchDescriptor = this.options.registry.resolve("apply_patch")
				if (!patchDescriptor) {
					prepared.validationError = "The apply_patch tool is not registered."
					reject("capability_unavailable", "capability")
					prepared.descriptor = descriptor
					return prepared
				}
				if (!isToolAllowed(this.options.policy, "apply_patch")) {
					prepared.validationError = 'Tool "apply_patch" is not allowed by the current step policy.'
					reject("policy_denied", "capability")
					prepared.descriptor = descriptor
					return prepared
				}
				try {
					const taskRoot = this.executionHost.cwd ?? (this.toolTask as TaskPathContext).cwd
					const commandCwd = path.resolve(
						taskRoot,
						typeof argumentsValue.cwd === "string" ? argumentsValue.cwd : ".",
						invocation.workdir ?? ".",
					)
					argumentsValue = normalizeTaskToolArguments(this.toolTask as TaskPathContext, "apply_patch", {
						patch: rebaseApplyPatchPaths(invocation.patch, taskRoot, commandCwd),
					})
				} catch (error) {
					prepared.validationError = this.errorMessage(error)
					reject("invalid_arguments")
					prepared.descriptor = descriptor
					return prepared
				}
				canonicalName = "apply_patch"
				descriptor = patchDescriptor
			}
		}
		if (canonicalName === "apply_patch") {
			const denial = this.options.task?.getTaskToolDenialReason?.("apply_patch", argumentsValue)
			if (denial) {
				prepared.validationError = denial
				prepared.preparationDenied = true
				reject("policy_denied", "workspace")
				prepared.descriptor = descriptor
				return prepared
			}
		}

		let pathArguments: string[]
		try {
			pathArguments = getPathArguments(canonicalName, argumentsValue).filter(
				(value): value is string => typeof value === "string" && value.length > 0,
			)
		} catch (error) {
			prepared.validationError = this.errorMessage(error)
			reject("invalid_arguments")
			prepared.descriptor = descriptor
			return prepared
		}
		const outsideAccess =
			this.options.policy?.execution.outsideWorkspace === "approval" && OUTSIDE_WORKSPACE_TOOLS.has(canonicalName)
		if (canonicalName === "exec_command") {
			const args = argumentsValue
			if (typeof args.command === "string") {
				const taskRoot = this.executionHost.cwd ?? ""
				const roots = this.options.policy?.execution.workspaceRoots
				const commandCwd = path.resolve(taskRoot, typeof args.cwd === "string" ? args.cwd : ".")
				const scope = assessCommandPaths(args.command, commandCwd, roots?.length ? roots : [taskRoot])
				pathArguments.push(...scope.writePaths)
				const protectedFiles = this.toolTask.alphaProtectedController ?? new AlphaProtectedController(taskRoot)
				prepared.protectedCommandWrite = scope.writePaths.some((candidate) =>
					protectedFiles.isWriteProtected(candidate),
				)
				const outsidePaths = !isPathAllowed(this.options.policy, commandCwd, taskRoot)
					? [...new Set([commandCwd, ...scope.outsidePaths])]
					: scope.outsidePaths
				if (outsidePaths.length || scope.unresolvedWrite) {
					prepared.commandPathApproval = {
						outsidePaths,
						unresolved: scope.unresolvedWrite,
					}
					if (this.options.policy && !outsideAccess) {
						prepared.validationError = "Command paths exceed the task scope or could not be resolved."
						reject("policy_denied", "workspace")
						prepared.descriptor = descriptor
						return prepared
					}
				}
			}
		}
		prepared.requiresExplicitApproval =
			!!prepared.commandPathApproval ||
			(prepared.protectedCommandWrite &&
				this.options.policy?.approval.reviewPolicy?.protectedWriteAllowed !== true) ||
			(canonicalName !== "exec_command" &&
				outsideAccess &&
				descriptor.capabilities.sideEffects !== "none" &&
				pathArguments.some(
					(candidate) =>
						!isPathAllowed(
							this.options.policy,
							this.resolvePolicyPath(canonicalName, candidate),
							this.executionHost.cwd,
						),
				))
		try {
			prepared.pathIdentities = pathArguments.map((candidate) => {
				const absolute = this.resolvePolicyPath(canonicalName, candidate)
				return { absolute, canonical: resolvePathWithExistingAncestor(absolute) }
			})
		} catch (error) {
			prepared.validationError = `Unable to safely resolve tool paths: ${this.errorMessage(error)}`
			reject("policy_denied", "workspace")
			prepared.descriptor = descriptor
			return prepared
		}
		for (const candidate of pathArguments) {
			if (
				!outsideAccess &&
				!isPathAllowed(
					this.options.policy,
					this.resolvePolicyPath(canonicalName, candidate),
					this.executionHost.cwd ?? "",
				) &&
				!(
					canonicalName === "read_file" &&
					(await isBundledSkillResource(this.options.bundledSkillExtensionPath, candidate))
				)
			) {
				prepared.validationError = `Path argument "${candidate}" is outside the allowed workspace roots.`
				reject("policy_denied", "workspace")
				prepared.descriptor = descriptor
				return prepared
			}
		}

		const toolCall: ToolUse<any> = {
			type: "tool_use",
			id: call.id,
			name: canonicalName as never,
			originalName: canonicalName !== call.name ? call.name : undefined,
			params: {},
			partial: false,
			nativeArgs: argumentsValue,
		}
		const interceptedPatch = requestedCanonicalName === "exec_command" && canonicalName === "apply_patch"

		try {
			if (!getModeBySlug(this.options.mode, this.options.customModes)) {
				throw new Error(`Unknown task mode "${this.options.mode}".`)
			}

			const disabledRequirements = (this.options.disabledTools ?? []).reduce(
				(acc, name) => {
					acc[name] = false
					acc[this.options.registry.canonicalName(name)] = false
					return acc
				},
				{} as Record<string, boolean>,
			)

			if (this.options.validateCall) {
				if (interceptedPatch) {
					this.options.validateCall(call, {
						...toolCall,
						name: requestedCanonicalName,
						nativeArgs: requestedArgumentsValue,
					})
				}
				this.options.validateCall(
					interceptedPatch ? { ...call, name: canonicalName, arguments: argumentsValue } : call,
					toolCall,
				)
			} else if (!diagnosticReader) {
				if (interceptedPatch) {
					validateToolUse(
						call.name as never,
						this.options.mode,
						this.options.customModes,
						disabledRequirements,
						requestedArgumentsValue,
						this.options.experiments,
						this.options.includedTools,
						this.capturedCustomToolNames,
					)
				}
				validateToolUse(
					(canonicalName === "apply_patch" ? canonicalName : call.name) as never,
					this.options.mode,
					this.options.customModes,
					disabledRequirements,
					(toolCall.nativeArgs ?? {}) as Record<string, unknown>,
					this.options.experiments,
					this.options.includedTools,
					this.capturedCustomToolNames,
				)
			}
		} catch (error) {
			prepared.validationError = this.errorMessage(error)
			reject("policy_denied", "capability")
		}

		// Mode policy takes precedence, including Plan's artifact-only write_stdin contract.
		if (!prepared.validationError && descriptor.argumentError) {
			const error = descriptor.argumentError(rawArguments, call.name)
			if (error) {
				prepared.validationError = error
				reject("invalid_arguments")
			}
		}
		prepared.descriptor = descriptor
		prepared.toolCall = toolCall
		return prepared
	}

	private async executeCall(prepared: PreparedCall, preparation?: ToolPreparation): Promise<ToolSchedulerResult> {
		const startedAt = performance.now()
		const prepareCommand = preparation?.kind === "command"
		const prepareMcpRead = preparation?.kind === "mcp"
		if (this.admissionClosed()) {
			return this.cancelledResultFor(prepared.call)
		}
		const retryBlock = this.retryBlockResult(prepared.call)
		if (retryBlock) return retryBlock

		const collector =
			prepared.commandCollector ??
			new ToolResultCollector(
				Math.min(
					prepared.descriptor?.maxOutputChars ?? Number.MAX_SAFE_INTEGER,
					getToolOutputLimit(this.options.policy, prepared.descriptor?.name ?? prepared.call.name),
				),
				prepared.descriptor?.statusSource ?? "structured_output",
			)
		const interceptedPatch =
			prepared.toolCall?.name === "apply_patch" &&
			this.options.registry.canonicalName(prepared.call.name) === "exec_command"
		const approvalToolName = interceptedPatch
			? "apply_patch"
			: this.options.registry.canonicalName(prepared.call.name)
		const approvalArguments =
			interceptedPatch || this.effectiveHookCalls.has(prepared.call.id)
				? prepared.toolCall?.nativeArgs
				: prepared.call.arguments
		const startsAuditedCommandRead =
			!prepareCommand && prepared.commandRead?.serialFallback !== true && prepared.commandRead?.run !== undefined
		const requiresEffectStart =
			startsAuditedCommandRead ||
			(!prepareCommand &&
				!prepareMcpRead &&
				prepared.descriptor?.capabilities.sideEffects !== undefined &&
				prepared.descriptor.capabilities.sideEffects !== "none" &&
				(!prepared.commandRead || prepared.commandRead.serialFallback))
		const callId = sanitizeToolUseId(prepared.call.id)
		const startEffect = async (): Promise<boolean> => {
			if (this.effectStartedCallIds.has(callId)) return !this.isCancelled()
			if (this.admissionClosed()) return false
			if (!requiresEffectStart) return true
			try {
				await this.options.onEffectStart?.(prepared.call)
				this.effectStartedCallIds.add(callId)
				return !this.admissionClosed()
			} catch (error) {
				const failure =
					error instanceof ToolEffectFenceError ? error : new ToolEffectFenceError(prepared.call, error)
				this.effectFenceFailure ??= failure
				this.batchController.abort(failure)
				throw failure
			}
		}
		let executionAdmitted = false
		const recordExecutionFailure = (status: "error" | "denied" | "cancelled", afterEffectStart = false) => {
			if (collector.getMetadata().failure) return
			const effectsUnknown =
				afterEffectStart ||
				(executionAdmitted &&
					!prepareCommand &&
					!prepareMcpRead &&
					(!prepared.commandRead || prepared.commandRead.serialFallback) &&
					prepared.descriptor?.capabilities.sideEffects !== "none" &&
					status !== "denied")
			collector.setMetadata({
				failure: createToolFailure({
					reason: effectsUnknown
						? "outcome_unknown"
						: status === "cancelled"
							? "cancelled"
							: status === "denied"
								? "policy_denied"
								: "execution_failed",
					scopeKind: "operation",
					scopeIdentity: [this.options.registry.canonicalName(prepared.call.name), prepared.call.arguments],
					effectsStarted: effectsUnknown ? "unknown" : "no",
					outcome: effectsUnknown ? "unknown" : "known",
					recovery: { kind: effectsUnknown ? "verify-outcome" : "repair" },
				}),
			})
		}
		const approvalFeedback = (text: string, images?: string[]) => collector.setApprovalFeedback({ text, images })
		const approvalFailure = (decision: "denied" | "cancelled") =>
			collector.setMetadata({
				failure: createToolFailure({
					reason: decision === "denied" ? "approval_denied" : "cancelled",
					scopeKind: "operation",
					scopeIdentity: [prepared.call.name, prepared.call.arguments],
					effectsStarted: "no",
					outcome: "known",
					recovery: { kind: "user-action" },
				}),
			})
		let pendingApprovalRequestId: string | undefined
		const publishApprovalResult = async (event: Extract<AgentTurnEvent, { type: "approval_result" }>) => {
			// A failed presenter must not cause an already published decision to be
			// replaced by another terminal outcome in the execution error path.
			if (pendingApprovalRequestId === event.requestId) pendingApprovalRequestId = undefined
			if (this.isCancelled() && this.executionHost.ownsLifecyclePublication?.() === false) return
			try {
				await this.options.onEvent?.(event)
			} catch (error) {
				if (
					this.isCancelled() &&
					this.executionHost.ownsLifecyclePublication?.() === false &&
					error instanceof Error &&
					error.name === "AbortError"
				)
					return
				const failure = new ToolEffectFenceError(prepared.call, error)
				this.effectFenceFailure ??= failure
				this.batchController.abort(failure)
				throw failure
			}
		}
		const recordApprovalCancellation = async (
			requestId: string,
			reason: string,
			options: { timedOut?: boolean; abortBatch?: boolean } = {},
		) => {
			collector.setStatus("cancelled")
			if (options.timedOut) collector.setMetadata({ timedOut: true })
			approvalFailure("cancelled")
			collector.pushApprovalResult(formatFailureResult(reason, "cancelled"))
			this.approvalCancelledCount += 1
			if (options.abortBatch) {
				this.approvalAbortRequested = true
				this.batchController.abort(new Error(reason))
			}
			await publishApprovalResult({ type: "approval_result", requestId, decision: "cancelled", reason })
		}
		const requestApproval = async (
			args: Parameters<ToolCallbacks["askApproval"]>,
			responseMode: "boolean" | "structured",
			captureCommandPresentation = false,
		): Promise<ToolApprovalResponse | undefined> => {
			const decision = await this.runApproval<ToolApprovalResponse | undefined>(async () => {
				try {
					// A call stopped before this serialized lane opens has no approval
					// request to resolve. Its cancelled tool receipt closes the call.
					if (this.admissionClosed()) return undefined
					const [type] = args
					let commandExecutionId: string | undefined
					const onCommandApproval =
						captureCommandPresentation && type === "command"
							? (id: string) => {
									commandExecutionId ??= id
								}
							: undefined
					if (prepared.mcpReadPrepared && type === "use_mcp_server" && responseMode === "boolean") {
						if (this.admissionClosed()) return undefined
						return (await startEffect()) ? { response: "yesButtonClicked" } : undefined
					}
					if (this.isSelectableParallel(prepared)) {
						throw new ToolReadDeniedError(
							"An approval request cannot run in an approval-free parallel lane.",
						)
					}
					const [
						,
						partialMessage,
						originalProgressStatus,
						requestedForceApproval,
						callRequiresExplicit,
						callApprovalAuthority,
					] = args
					const forceApproval =
						requestedForceApproval === true ||
						(type === "command" && prepared.protectedCommandWrite === true)
					const progressStatus =
						type === "command" && prepared.commandPathApproval
							? { ...originalProgressStatus, commandPathApproval: prepared.commandPathApproval }
							: originalProgressStatus
					assertPathIdentities(prepared)
					if (
						!prepareCommand &&
						prepared.commandRead?.serialFallback &&
						type === "command" &&
						prepared.commandApproval &&
						prepared.commandApproval.command === partialMessage
					) {
						return prepared.commandApproval.response
					}
					const explicitApproval: [boolean] | [] =
						prepared.requiresExplicitApproval || callRequiresExplicit === true ? [true] : []
					const requiresExplicitApproval = explicitApproval.length > 0
					// Provider call IDs can repeat across turns; a typed approval needs a fresh
					// correlation ID while task and call identity remain explicit fields.
					const requestId = randomUUID()
					this.approvalRequestCount += 1
					const typedApprovalHost =
						responseMode === "boolean"
							? this.executionHost.requestToolApproval?.bind(this.executionHost)
							: undefined
					const approvalSessionKey =
						typedApprovalHost && !requiresExplicitApproval && forceApproval !== true
							? createTaskSessionApprovalKey({
									taskId: this.executionHost.taskId,
									toolName: approvalToolName,
									askType: type,
									description: partialMessage,
									argumentsValue: approvalArguments,
									cwd: this.executionHost.cwd,
									policyDigest: this.options.policy?.digest,
									authorityValue:
										type === "command"
											? prepared.commandPathApproval
											: (callApprovalAuthority ?? prepared.descriptor?.sessionApprovalAuthority),
								})
							: undefined
					const proposedAmendment: ToolApprovalRequest["proposedAmendment"] =
						typedApprovalHost &&
						approvalSessionKey &&
						!requiresExplicitApproval &&
						forceApproval !== true &&
						type === "command" &&
						!prepared.commandPathApproval &&
						partialMessage &&
						partialMessage.length <= 4096
							? { kind: "exact_command", command: partialMessage }
							: undefined
					const proposedPersistentAmendment =
						typedApprovalHost &&
						this.executionHost.taskKind === "primary" &&
						type === "command" &&
						typeof this.executionHost.persistCommandApprovalPrefix === "function" &&
						!requiresExplicitApproval &&
						forceApproval !== true &&
						!prepared.commandPathApproval &&
						this.executionHost.cwd !== undefined &&
						redactTaskPrivatePaths(this.toolTask as TaskPathContext, partialMessage ?? "") ===
							partialMessage
							? createPersistentCommandPrefixAmendment(partialMessage)
							: undefined
					const availableDecisions: ToolApprovalRequest["availableDecisions"] = [
						"approve_once",
						...(approvalSessionKey && !proposedAmendment ? ["approve_session" as const] : []),
						...(proposedAmendment ? ["approve_with_amendment" as const] : []),
						...(proposedPersistentAmendment ? ["approve_persistently" as const] : []),
						"deny",
						"abort",
					]
					const approvalWorkingDirectory =
						type === "command" ? this.getApprovalWorkingDirectory(prepared.toolCall?.nativeArgs) : undefined
					const description = describeToolApproval(approvalToolName, type, partialMessage)
					const approvalRequest = typedApprovalHost
						? toolApprovalRequestSchema.parse({
								requestId,
								taskId: this.executionHost.taskId,
								callId: prepared.call.id,
								toolName: approvalToolName,
								askType: type,
								...(description === undefined ? {} : { description }),
								...(approvalWorkingDirectory === undefined ? {} : { cwd: approvalWorkingDirectory }),
								forceApproval: forceApproval === true,
								requiresExplicitApproval,
								...(prepared.commandPathApproval
									? { commandPathApproval: prepared.commandPathApproval }
									: {}),
								availableDecisions,
								...(proposedAmendment ? { proposedAmendment } : {}),
								...(proposedPersistentAmendment ? { proposedPersistentAmendment } : {}),
							})
						: undefined

					pendingApprovalRequestId = requestId
					await this.options.onEvent?.({
						type: "approval_request",
						requestId,
						callId: prepared.call.id,
						toolName: interceptedPatch ? approvalToolName : prepared.call.name,
					})
					let approval: ToolApprovalResponse | undefined
					let typedDecision: ToolApprovalDecision | undefined
					let approvalEventReason: string | undefined
					try {
						if (this.options.permissionRequest) {
							const hook = await this.options.permissionRequest(
								{
									...prepared.call,
									name: approvalToolName,
									arguments: structuredClone(prepared.toolCall?.nativeArgs ?? {}),
								},
								this.admissionSignal,
							)
							if (this.admissionClosed()) {
								await recordApprovalCancellation(
									requestId,
									"Approval was cancelled while a permission hook was running.",
								)
								return undefined
							}
							if (hook.denied !== undefined) {
								collector.setStatus("denied")
								collector.pushApprovalResult(formatFailureResult(hook.denied, "denied"))
								approvalFailure("denied")
								this.approvalDeniedCount++
								await publishApprovalResult({
									type: "approval_result",
									requestId,
									decision: "denied",
									reason: hook.denied,
								})
								return undefined
							}
						}
						// Codex 970111f6 runs permission hooks before consulting user approval
						// caches. A prior session grant cannot override a current hook denial.
						if (typedApprovalHost && approvalSessionKey && hasTaskSessionApproval(approvalSessionKey)) {
							assertPathIdentities(prepared)
							await publishApprovalResult({
								type: "approval_result",
								requestId,
								decision: "approved",
								reason: "Approved by an exact task-session grant.",
							})
							return (await startEffect()) ? { response: "yesButtonClicked" } : undefined
						}
						if (typedApprovalHost && approvalRequest) {
							const response = await this.raceAdmissionCancellation(() =>
								typedApprovalHost(
									approvalRequest,
									partialMessage,
									onCommandApproval,
									this.admissionSignal,
								),
							)
							if (response !== undefined) {
								const parsed = toolApprovalDecisionSchema.safeParse(response)
								if (!parsed.success) throw new Error("Tool approval host returned an invalid decision.")
								typedDecision = parsed.data
							}
						} else {
							approval = await this.raceAdmissionCancellation(async () => {
								if (this.executionHost.askApproval) {
									return this.executionHost.askApproval(
										type,
										partialMessage,
										progressStatus,
										forceApproval || false,
										...explicitApproval,
									)
								}
								if (this.executionHost.ask) {
									return this.executionHost.ask(
										type,
										partialMessage,
										false,
										progressStatus,
										forceApproval || false,
										explicitApproval[0],
										undefined,
										onCommandApproval,
										this.admissionSignal,
									)
								}
								throw new Error("Tool execution host does not provide an approval callback.")
							})
						}
						assertPathIdentities(prepared)
					} catch (error) {
						if (error instanceof AskIgnoredError) {
							this.supersededAskCount += 1
							this.approvalCancelledCount += 1
							const status = this.admissionClosed() ? "cancelled" : "error"
							collector.setStatus(status)
							collector.pushApprovalResult(
								formatFailureResult(`Approval request was superseded: ${error.message}`, status),
							)
							await publishApprovalResult({
								type: "approval_result",
								requestId,
								decision: "cancelled",
								reason: error.message,
							})
							return undefined
						}
						throw error
					}

					// A host can settle the prompt in the same turn that task cancellation
					// arrives. Cancellation wins over a late denial (and approval), so a
					// stopped tool never reports the user's choice as the terminal outcome.
					if (this.admissionClosed()) {
						await recordApprovalCancellation(
							requestId,
							"Approval was cancelled while waiting for a decision.",
						)
						return undefined
					}

					if (typedDecision) {
						if (
							typedDecision.decision === "approve_session" &&
							!approvalRequest?.availableDecisions.includes("approve_session")
						) {
							throw new Error("Tool approval host selected an unavailable session grant.")
						}
						if (
							typedDecision.decision === "approve_with_amendment" &&
							(!approvalRequest?.availableDecisions.includes("approve_with_amendment") ||
								approvalRequest.askType !== "command" ||
								typedDecision.amendment.kind !== "exact_command" ||
								typedDecision.amendment.command !== approvalRequest.proposedAmendment?.command)
						) {
							throw new Error(
								"Tool approval host selected an unavailable or mismatched policy amendment.",
							)
						}
						if (
							typedDecision.decision === "approve_persistently" &&
							(!approvalRequest?.availableDecisions.includes("approve_persistently") ||
								approvalRequest.askType !== "command" ||
								typedDecision.amendment.kind !== "command_prefix" ||
								typedDecision.amendment.prefix !==
									approvalRequest.proposedPersistentAmendment?.prefix ||
								!this.executionHost.persistCommandApprovalPrefix ||
								this.executionHost.taskKind !== "primary")
						) {
							throw new Error(
								"Tool approval host selected an unavailable or mismatched persistent command rule.",
							)
						}

						if (typedDecision.decision === "deny") {
							const feedback = typedDecision.feedback
							if (feedback) {
								await this.executionHost.say("user_feedback", feedback)
								collector.pushApprovalResult(
									formatResponse.toolResult(formatResponse.toolDeniedWithFeedback(feedback)),
								)
							} else {
								collector.pushApprovalResult(formatResponse.toolDenied())
							}
							collector.setStatus("denied")
							approvalFailure("denied")
							this.approvalDeniedCount += 1
							await publishApprovalResult({
								type: "approval_result",
								requestId,
								decision: "denied",
								reason: feedback,
							})
							return undefined
						}

						if (typedDecision.decision === "abort") {
							await recordApprovalCancellation(requestId, "Approval was aborted by the user.", {
								abortBatch: true,
							})
							return undefined
						}

						if (typedDecision.decision === "timeout") {
							await recordApprovalCancellation(requestId, "Approval request timed out.", {
								timedOut: true,
							})
							return undefined
						}

						if (
							typedDecision.decision === "approve_with_amendment" &&
							(!approvalSessionKey || !approvalRequest?.proposedAmendment)
						) {
							throw new Error("Tool approval host selected an unavailable exact-command session grant.")
						}
						if (
							typedDecision.decision === "approve_persistently" &&
							(!approvalRequest?.proposedPersistentAmendment ||
								!this.executionHost.persistCommandApprovalPrefix)
						) {
							throw new Error("Tool approval host selected an unavailable persistent command rule.")
						}
						if (typedDecision.decision === "approve_persistently") {
							if (this.admissionClosed()) {
								await recordApprovalCancellation(
									requestId,
									"Approval was cancelled before its persistent command rule was saved.",
								)
								return undefined
							}
							const saved = await this.executionHost.persistCommandApprovalPrefix!(
								typedDecision.amendment.prefix,
							)
							if (!saved) throw new Error("Persistent command approval rule could not be saved.")
						}
						if (
							(typedDecision.decision === "approve_session" ||
								typedDecision.decision === "approve_with_amendment") &&
							approvalSessionKey
						) {
							if (this.admissionClosed()) {
								await recordApprovalCancellation(
									requestId,
									"Approval was cancelled before its session grant was saved.",
								)
								return undefined
							}
							if (
								!grantTaskSessionApproval(
									approvalSessionKey,
									this.executionHost.taskId,
									this.admissionSignal!,
								)
							) {
								if (this.admissionClosed()) {
									await recordApprovalCancellation(
										requestId,
										"Approval was cancelled before its session grant was saved.",
									)
									return undefined
								}
								throw new Error("Tool approval session grant could not be recorded.")
							}
						}
						approval = { response: "yesButtonClicked" }
						approvalEventReason =
							typedDecision.decision === "approve_session"
								? "Approved for this exact request in the task session."
								: typedDecision.decision === "approve_with_amendment"
									? "Approved for this exact command and request in the task session."
									: typedDecision.decision === "approve_persistently"
										? "Approved and saved the command prefix to the persistent allowlist."
										: undefined
					}

					if (onCommandApproval && commandExecutionId !== undefined && approval) {
						approval = { ...approval, commandExecutionId }
					}

					if (!approval) {
						this.approvalCancelledCount += 1
						collector.setStatus("cancelled")
						collector.pushApprovalResult(formatFailureResult("Tool execution was cancelled.", "cancelled"))
						await publishApprovalResult({
							type: "approval_result",
							requestId,
							decision: "cancelled",
							reason: "Task aborted while waiting for approval",
						})
						return undefined
					}

					const { response, text, images } = approval
					if (responseMode === "structured") {
						let decision: "approved" | "denied" | "cancelled"
						if (response === "yesButtonClicked") {
							decision = "approved"
						} else if (response === "objectResponse") {
							try {
								const parsed: unknown = JSON.parse(text || "{}")
								const values =
									parsed && typeof parsed === "object" && !Array.isArray(parsed)
										? Object.values(parsed as Record<string, unknown>)
										: []
								decision =
									values.length > 0 && values.every((value) => value === true) ? "approved" : "denied"
							} catch {
								decision = "denied"
							}
						} else {
							decision = response === "noButtonClicked" || text ? "denied" : "cancelled"
						}

						if (decision !== "approved") {
							collector.setStatus(decision)
							approvalFailure(decision)
							if (decision === "denied") this.approvalDeniedCount += 1
							else this.approvalCancelledCount += 1
						}
						await publishApprovalResult({
							type: "approval_result",
							requestId,
							decision,
							...(response !== "objectResponse" && text ? { reason: text } : {}),
						})
						if (decision === "cancelled") {
							collector.pushApprovalResult(
								formatFailureResult("Tool execution was cancelled.", "cancelled"),
							)
							return undefined
						}
						if (decision === "approved" && !(await startEffect())) return undefined
						return approval
					}

					if (response !== "yesButtonClicked") {
						const decision =
							response === "noButtonClicked" || text || images?.length ? "denied" : "cancelled"
						if (text || images?.length) {
							await this.executionHost.say("user_feedback", text ?? "", images)
							collector.pushApprovalResult(
								formatResponse.toolResult(formatResponse.toolDeniedWithFeedback(text ?? ""), images),
							)
						} else if (decision === "denied") {
							collector.pushApprovalResult(formatResponse.toolDenied())
						} else {
							collector.pushApprovalResult(
								formatFailureResult("Tool execution was cancelled.", "cancelled"),
							)
						}
						collector.setStatus(decision)
						approvalFailure(decision)
						if (decision === "denied") this.approvalDeniedCount += 1
						else this.approvalCancelledCount += 1
						await publishApprovalResult({
							type: "approval_result",
							requestId,
							decision,
							reason: text,
						})
						return undefined
					}

					if (text || images?.length) {
						await this.executionHost.say("user_feedback", text ?? "", images)
						approvalFeedback(text ?? "", images)
					}
					await publishApprovalResult({
						type: "approval_result",
						requestId,
						decision: "approved",
						...(approvalEventReason ? { reason: approvalEventReason } : {}),
					})
					if (prepareCommand && type === "command" && partialMessage) {
						prepared.commandApproval = { command: partialMessage, response: approval }
					}
					if (!(await startEffect())) return undefined
					if (this.effectFenceFailure) throw this.effectFenceFailure
					return approval
				} catch (error) {
					if (pendingApprovalRequestId) {
						if (!collector.getMetadata().failure && !this.effectStartedCallIds.has(callId)) {
							collector.setMetadata({
								failure: createToolFailure({
									reason: this.admissionClosed() ? "cancelled" : "pre_launch_rejected",
									scopeKind: "operation",
									scopeIdentity: [prepared.call.name, prepared.call.arguments],
									effectsStarted: "no",
									outcome: "known",
									recovery: { kind: "repair" },
								}),
							})
						}
						this.approvalCancelledCount++
						try {
							await publishApprovalResult({
								type: "approval_result",
								requestId: pendingApprovalRequestId,
								decision: "cancelled",
								reason: "Approval request failed before a decision was accepted.",
							})
						} catch (publicationError) {
							const failure = new ToolEffectFenceError(
								prepared.call,
								new AggregateError(
									[error, publicationError],
									"Approval failure could not be recorded in the task lifecycle.",
								),
							)
							this.effectFenceFailure ??= failure
							this.batchController.abort(failure)
							throw failure
						}
					}
					throw error
				}
			})
			if (!decision && this.admissionClosed() && !collector.hasResult()) {
				// The prompt may still have been queued behind another tool's approval.
				collector.setStatus("cancelled")
				approvalFailure("cancelled")
				collector.pushApprovalResult(formatFailureResult("Tool execution was cancelled.", "cancelled"))
			}
			return decision
		}

		// Prepared commands retain their callbacks through execution and output publication.
		// Their preflight and approval use admissionSignal separately.
		const toolSignal = prepared.toolCall?.name === "wait_threads" ? this.admissionSignal : this.executionSignal

		const callbacks: ToolCallbacks = {
			stepMode: this.options.mode,
			readRecoverySource: recoverySourceReader(
				approvalToolName,
				this.toolTask,
				this.options.policy,
				this.options.readGrant,
				toolSignal,
			),
			askApproval: async (...args: Parameters<ToolCallbacks["askApproval"]>) => {
				const approval = await requestApproval(args, "boolean")
				const approved = approval?.response === "yesButtonClicked"
				if (prepareMcpRead && args[0] === "use_mcp_server" && approved) {
					prepared.mcpApprovalPrepared = true
				}
				// Settle through the canonical approval path, then stop this legacy
				// handler before dispatch. The approved call is replayed only after the
				// complete serial preflight for its parallel batch.
				return prepareMcpRead ? false : approved
			},
			askCommandApproval: async (...args: Parameters<ToolCallbacks["askApproval"]>) => {
				const approval = await requestApproval(args, "boolean", true)
				const approved = approval?.response === "yesButtonClicked"
				return {
					approved,
					...(approved && approval?.commandExecutionId
						? { commandExecutionId: approval.commandExecutionId }
						: {}),
				}
			},
			askApprovalResponse: async (...args: Parameters<NonNullable<ToolCallbacks["askApprovalResponse"]>>) =>
				requestApproval(args, "structured"),
			handleError: async (action: string, error: Error) => {
				if (error instanceof ToolEffectFenceError) throw error
				if (error instanceof AskIgnoredError) {
					this.supersededAskCount += 1
					const status = this.isCancelled() ? "cancelled" : "error"
					collector.setStatus(status)
					collector.push(formatFailureResult(`Tool approval was superseded: ${error.message}`, status))
					return
				}
				const cancelled = this.isCancelled()
				if (!cancelled) {
					this.executionHost.didToolFailInCurrentTurn = true
				}
				collector.setStatus(cancelled ? "cancelled" : "error")
				recordExecutionFailure(cancelled ? "cancelled" : "error")
				const errorString = `Error ${action}: ${JSON.stringify(serializeError(error))}`
				if (cancelled) {
					collector.push(formatFailureResult("Tool execution was cancelled.", "cancelled"))
				} else {
					collector.push(formatResponse.toolError(errorString))
					try {
						await this.executionHost.say("error", `Error ${action}:\n${error.message}`)
					} catch {
						console.warn(`[ToolScheduler] Could not publish the error for ${prepared.call.name}.`)
					}
				}
			},
			pushToolResult: (content: ToolResponse) => collector.push(content),
			getRemainingOutputChars: () => collector.getRemainingOutputChars(),
			setResultMetadata: (metadata: ToolResultMetadata) => collector.setMetadata(metadata),
			startEffect: async () => {
				if (this.isCancelled()) return false
				await this.checkEffectFence(prepared.call)
				if (this.isCancelled()) return false
				return startEffect()
			},
			toolCallId: prepared.call.id,
			capturePostToolUse: this.options.postToolUse !== undefined,
			signal: toolSignal,
			admissionSignal: this.admissionSignal,
			resolveCommandTimeoutMs: (requestedTimeoutMs, command) =>
				resolveCommandTimeoutMs(this.options.policy, requestedTimeoutMs ?? 0, command),
		}

		try {
			if (
				this.executionHost.shouldStopRepeatedToolCall?.(
					getSchedulerToolIdentity(this.options.registry, prepared.call.name),
					prepared.toolCall?.nativeArgs ?? prepared.toolCall?.params,
				)
			) {
				collector.setStatus("error")
				collector.push(
					formatResponse.toolError(
						`Stopping repeated ${prepared.call.name} call; use existing evidence or change the approach.`,
					),
				)
				const result: ToolSchedulerResult = {
					callId: prepared.call.id,
					name: prepared.call.name,
					status: "error",
					content: collector.getContent(),
					durationMs: Math.max(0, performance.now() - startedAt),
				}
				this.repetitionSkippedResults.add(result)
				return result
			}
			let execution: Promise<void> | undefined
			await this.admissionMutex.run(async () => {
				if (this.admissionClosed()) return
				// Command preparation settles approval without launching a process.
				// Publish running progress only when admitting the command to execute.
				if (!prepareCommand) {
					// Advisory progress must release admission when cancellation wins.
					await this.raceAdmissionCancellation(async () => {
						await this.options.onEvent?.({
							type: "progress",
							callId: prepared.call.id,
							text: `Running ${prepared.call.name}`,
						})
					})
				}
				if (this.admissionClosed()) return
				await this.checkEffectFence(prepared.call)
				// A sibling can fail its effect-start fence while this admission waits.
				if (this.effectFenceFailure) throw this.effectFenceFailure
				if (this.admissionClosed()) return
				assertPathIdentities(prepared)
				if (
					requiresEffectStart &&
					(prepared.descriptor!.capabilities.requiresApproval !== true || startsAuditedCommandRead) &&
					!(await startEffect())
				)
					return
				if (!prepared.usageRecorded) {
					this.executionHost.recordToolUsage(
						getSchedulerToolIdentity(this.options.registry, prepared.call.name),
					)
					prepared.usageRecorded = true
				}
				executionAdmitted = true
				if (startsAuditedCommandRead) prepared.commandRunStarted = true
				execution = prepareCommand
					? (preparation.preflight
							? preparation.preflight.then((approve) => {
									if (this.admissionClosed()) return undefined
									return approve?.(callbacks)
								})
							: prepared.descriptor!.prepareParallelCommand!(
									{
										task: this.toolTask,
										call: prepared.toolCall!,
										mode: this.options.mode,
										signal: this.admissionSignal,
										callbacks,
									},
									this.options.policy!,
								)
						).then((read) => {
							prepared.commandRead = read
							if (read) {
								prepared.commandCollector = collector
								if (read.dispose) this.commandReadOwners.set(prepared, read)
							}
						})
					: prepared.commandRead?.run && !prepared.commandRead.serialFallback
						? prepared.commandRead.run(callbacks).then((finalize) => {
								prepared.finalizeCommand = finalize
							})
						: prepared.read
							? prepared.read.run(this.executionSignal).then((finalize) => {
									prepared.finalizeRead = finalize
								})
							: prepared.descriptor!.execute({
									task: this.toolTask,
									call: prepared.toolCall!,
									mode: this.options.mode,
									signal: toolSignal,
									callbacks,
								})
				// Observe an immediate rejection while the admission mutex releases.
				void execution.catch(() => {})
			})
			await execution
			if (!executionAdmitted && this.admissionClosed())
				return this.cancelledResultFor(prepared.call, "before_dispatch")
			if (this.effectFenceFailure?.call.id === prepared.call.id) throw this.effectFenceFailure
		} catch (error) {
			// Like Codex 15ceac7a tools/parallel.rs, cancellation at an execution gate
			// is pre-dispatch even if approval already recorded a durable effect intent.
			if (error instanceof WorkspaceMutationCancelledError && this.admissionSignal.aborted)
				return this.cancelledResultFor(prepared.call, "before_dispatch")
			const fence = this.effectFenceFailure
			// Node abortable APIs reject with an AbortError whose cause is the supplied signal reason.
			const interruptedBySiblingFence =
				fence !== undefined &&
				fence === this.executionSignal.reason &&
				fence.call.id !== prepared.call.id &&
				executionAdmitted &&
				this.effectStartedCallIds.has(callId) &&
				(error === fence || (error instanceof Error && error.name === "AbortError" && error.cause === fence))
			if (error instanceof ToolEffectFenceError && !interruptedBySiblingFence) throw error
			const cancelled = this.isCancelled() || interruptedBySiblingFence
			const status = cancelled ? "cancelled" : error instanceof ToolReadDeniedError ? "denied" : "error"
			collector.setStatus(status)
			if (interruptedBySiblingFence) collector.setMetadata({ executionStatus: "cancelled" })
			recordExecutionFailure(status, interruptedBySiblingFence)
			if (prepared.read && error instanceof Error && "timedOut" in error && error.timedOut === true) {
				collector.setMetadata({ status: "error", timedOut: true })
			}
			collector.push(
				formatFailureResult(
					cancelled
						? "Tool execution was cancelled."
						: `Error executing ${prepared.call.name}: ${this.errorMessage(error)}`,
					status,
				),
			)
		}

		// A handler may finish normally after its abort signal was observed. Keep
		// the externally visible outcome deterministic: once cancellation wins,
		// the call is cancelled even if a late handler callback reported success.
		if (this.isCancelled()) {
			collector.setMetadata({ status: "cancelled" })
			if (!collector.hasResult()) {
				collector.push(formatFailureResult("Tool execution was cancelled.", "cancelled"))
			}
		}

		if (
			!prepareCommand &&
			!prepareMcpRead &&
			!prepared.finalizeCommand &&
			!prepared.finalizeRead &&
			!collector.hasResult()
		) {
			collector.push("(tool did not return anything)")
		}
		if (collector.isTruncated()) {
			this.outputTruncatedCount += 1
		}

		return this.buildToolResult(
			prepared,
			collector,
			Math.max(0, performance.now() - startedAt) + (prepareCommand ? 0 : (prepared.preparationDurationMs ?? 0)),
		)
	}

	private buildToolResult(
		prepared: PreparedCall,
		collector: ToolResultCollector,
		durationMs: number,
	): ToolSchedulerResult {
		const callId = sanitizeToolUseId(prepared.call.id)
		const status = collector.getStatus()
		const metadata = collector.getMetadata()
		const executionStatus = metadata.executionStatus ?? metadata.status
		const trustedExploration = trustedExplorationForResult(
			metadata,
			status,
			prepared.call.name,
			this.executionHost.cwd,
		)
		const admittedProgress = trustedProgressForResult(metadata, status)
		const trustedProgress = collector.isTruncated() ? undefined : admittedProgress
		let opaqueResultFingerprint =
			status === "success" &&
			(metadata.executionStatus ?? metadata.status) === "success" &&
			typeof metadata.opaqueResultFingerprint === "string" &&
			/^[a-f0-9]{64}$/.test(metadata.opaqueResultFingerprint)
				? metadata.opaqueResultFingerprint
				: undefined
		if (collector.isTruncated() && (admittedProgress || opaqueResultFingerprint)) {
			// A host observation may cover content the output policy removed. Retain only
			// uncertainty about the delivered exchange, never progress from unseen state.
			opaqueResultFingerprint = createHash("sha256")
				.update(stringify([prepared.call.name, prepared.call.arguments, collector.getContent()]) ?? "")
				.digest("hex")
		}
		const waitOutcome =
			prepared.call.name === "wait_agent" &&
			status === "success" &&
			executionStatus === "success" &&
			(metadata.waitOutcome === "active" || metadata.waitOutcome === "idle")
				? metadata.waitOutcome
				: undefined
		const rawContent = collector.getContent()
		const effectMayHaveStarted = this.effectStartedCallIds.has(callId)
		// Keep structured errors parseable. Their failure metadata supplies separate recovery guidance.
		const warnAboutUnknownEffect =
			effectMayHaveStarted &&
			(status === "cancelled" || metadata.failure?.outcome === "unknown") &&
			(status !== "error" || metadata.outputFormat !== "json")
		const content = warnAboutUnknownEffect
			? ((): ToolResponse => {
					const original = getToolResultContent(rawContent)
					const warning =
						"The tool effect may have started, but its outcome is unknown. Verify the current state before retrying."
					return typeof original === "string"
						? `${original}\n\n${warning}`
						: [...original, { type: "text", text: warning }]
				})()
			: rawContent
		return {
			callId: prepared.call.id,
			name: prepared.call.name,
			status,
			content,
			executionStatus,
			exitCode: metadata.exitCode,
			...(metadata.commandResult ? { commandResult: metadata.commandResult } : {}),
			...(metadata.postToolUse !== undefined ? { postToolUse: structuredClone(metadata.postToolUse) } : {}),
			truncated: collector.isTruncated(),
			timedOut: metadata.timedOut,
			...(trustedExploration ? { trustedExploration } : {}),
			...(trustedProgress ? { trustedProgress } : {}),
			...(waitOutcome ? { waitOutcome } : {}),
			...(opaqueResultFingerprint ? { opaqueResultFingerprint } : {}),
			...(status !== "success" && metadata.failure ? { failure: metadata.failure } : {}),
			durationMs: durationMs,
		}
	}

	private async commitResults(
		results: Array<ToolSchedulerResult | undefined>,
		calls: AgentToolCall[],
		batchSize: number,
		parallelBatchCount: number,
		startedAt: number,
	): Promise<ToolSchedulerOutcome> {
		if (this.options.deferResultCommit) {
			const completeResults = calls.map(
				(call, index) => results[index] ?? resultForError(call, "Tool execution did not produce a result."),
			)
			this.retainDeferredResults(calls, completeResults)
			const outcome = this.metrics("completed", completeResults, batchSize, parallelBatchCount, startedAt)
			await this.emitBatchFinished(outcome)
			return outcome
		}
		if (this.isCancelled()) {
			this.fillCancelledResults(results, calls)
			return this.abortOutcome(results, calls, batchSize, parallelBatchCount, startedAt)
		}

		const committed: ToolSchedulerResult[] = []
		for (let index = 0; index < results.length; index += 1) {
			if (this.isCancelled()) {
				this.fillCancelledResults(results, calls, index)
				return this.abortOutcome(results, calls, batchSize, parallelBatchCount, startedAt)
			}

			const result = results[index] ?? resultForError(calls[index], "Tool execution did not produce a result.")
			try {
				// Effects were observed before the next admission. This fallback
				// handles only previously unobserved preflight/error receipts.
				await this.observeToolResult(result, calls[index])
			} catch (error) {
				if (!(error instanceof ToolEffectFenceError)) throw error
				return this.failedOutcome(results, calls, error, batchSize, parallelBatchCount, startedAt)
			}
			this.pushToolResultReceipt(result)
			committed.push(result)
			await this.emitToolResultEvent(result)
			const commandCategory = this.verificationCategory(calls[index])
			const verificationStatus =
				result.executionStatus ?? (result.status === "success" ? undefined : result.status)
			if (commandCategory && verificationStatus && verificationStatus !== "running") {
				await this.options.onEvent?.({
					type: "verification_result",
					commandCategory,
					toolName: result.name,
					status: verificationStatus,
					durationMs: result.durationMs,
					exitCode: result.exitCode,
					output: getVerificationOutput(result.content),
				})
			}
		}

		if (this.isCancelled()) {
			this.fillCancelledResults(results, calls)
			return this.abortOutcome(results, calls, batchSize, parallelBatchCount, startedAt)
		}

		this.executionHost.userMessageContentReady = true
		const outcome = this.metrics("completed", committed, batchSize, parallelBatchCount, startedAt)
		await this.emitBatchFinished(outcome)
		return outcome
	}

	/** Commit held results after the host has made the assistant response durable. */
	async commitDeferredResults(
		options: { deferBatchFinished?: boolean; assertOwnership?: () => void } = {},
	): Promise<void> {
		options.assertOwnership?.()
		if (!this.options.deferResultCommit) {
			throw new Error("ToolScheduler has no deferred result boundary to commit.")
		}
		if (this.deferredCommitPromise) return this.deferredCommitPromise
		const deferred = this.deferredResultCommit
		if (!deferred) return
		const commit = async () => {
			options.assertOwnership?.()
			let observationError: unknown
			let cleanupFailure: { reason: unknown } | undefined
			for (const [index, result] of deferred.results.entries()) {
				options.assertOwnership?.()
				const callId = sanitizeToolUseId(result.callId)
				if (this.deferredCommittedResultIds.has(callId)) continue
				const pending = this.deferredReadFinalizers.get(result.callId)
				if (pending) {
					// A publication retry must not repeat a finalizer that already ran.
					this.deferredReadFinalizers.delete(result.callId)
					let finalized: ToolSchedulerResult
					try {
						// Cleanup already ran at the intrinsic boundary, even when run
						// rejected without a finalizer. Keep its first failure for commit.
						if (pending.cleanupFailure) {
							await this.flushRejectedCommandProjection(pending.item, options.assertOwnership)
							throw pending.cleanupFailure
						}
						if (this.isCancelled()) {
							try {
								await this.disposeCommandReads([pending.item])
							} catch (reason) {
								throw new CommandReadCleanupError(pending.item.call, reason)
							}
							finalized = this.cancelledResultFor(pending.item.call)
						} else finalized = await this.finalizeRead(pending.item, result, true, options.assertOwnership)
					} catch (error) {
						if (!(error instanceof CommandReadCleanupError)) throw error
						options.assertOwnership?.()
						cleanupFailure ??= { reason: error.reason }
						finalized = this.commandCleanupResult(pending.item.call, result, error.reason)
					}
					pending.item.finalizeCommand = undefined
					pending.item.finalizeRead = undefined
					// Task retains the run outcome; keep it consistent with committed receipts.
					Object.assign(pending.result, finalized)
					Object.assign(result, finalized)
				}
				options.assertOwnership?.()
				try {
					await this.observeToolResult(result, deferred.calls[index], options.assertOwnership)
				} catch (error) {
					observationError ??= error
				}
				options.assertOwnership?.()
				this.pushToolResultReceipt(result)
				if (!this.deferredResultEventIds.has(callId)) {
					await this.emitToolResultEvent(result)
					options.assertOwnership?.()
					this.deferredResultEventIds.add(callId)
				}
				const commandCategory = this.verificationCategory(deferred.calls[index])
				const verificationStatus =
					result.executionStatus ?? (result.status === "success" ? undefined : result.status)
				if (
					commandCategory &&
					verificationStatus &&
					verificationStatus !== "running" &&
					!this.deferredVerificationEventIds.has(callId)
				) {
					await this.options.onEvent?.({
						type: "verification_result",
						commandCategory,
						toolName: result.name,
						status: verificationStatus,
						durationMs: result.durationMs,
						exitCode: result.exitCode,
						output: getVerificationOutput(result.content),
					})
					options.assertOwnership?.()
					this.deferredVerificationEventIds.add(callId)
				}
				this.deferredCommittedResultIds.add(callId)
			}
			options.assertOwnership?.()
			this.executionHost.userMessageContentReady = true
			if (cleanupFailure) {
				// Every accepted call has its truthful receipt. The host still owns
				// the failed/aborted batch transition and the retained cleanup pins.
				this.deferredResultCommit = undefined
				throw cleanupFailure.reason
			}
			if (!options.deferBatchFinished) {
				await this.finishDeferredBatch({ assertOwnership: options.assertOwnership })
			}
			options.assertOwnership?.()
			this.deferredResultCommit = undefined
			if (observationError) throw observationError
		}
		this.deferredCommitPromise = Promise.resolve().then(commit)
		try {
			await this.deferredCommitPromise
		} catch (error) {
			this.deferredCommitPromise = undefined
			throw error
		}
	}

	/** Publish the deferred batch terminal event after every held result is committed. */
	async finishDeferredBatch(overrides?: {
		status?: ToolSchedulerOutcome["status"]
		batchSize?: number
		assertOwnership?: () => void
	}): Promise<void> {
		overrides?.assertOwnership?.()
		const event = this.deferredBatchFinishedEvent
		if (!event) return
		await this.options.onEvent?.({
			...event,
			...(overrides?.status ? { status: overrides.status } : {}),
			...(overrides?.batchSize !== undefined ? { batchSize: overrides.batchSize } : {}),
		})
		overrides?.assertOwnership?.()
		this.deferredBatchFinishedEvent = undefined
	}

	/** Drop held output when the host rejects or abandons the speculative read batch. */
	async discardDeferredResults(): Promise<void> {
		if (this.deferredCommitPromise) throw new Error("Committed deferred tool results cannot be discarded.")
		// dispose synchronously closes each publication gate before its first await.
		const cleanup = this.disposeCommandReads([...this.commandReadOwners.keys()])
		this.deferredReadFinalizers.clear()
		this.deferredResultCommit = undefined
		this.deferredBatchFinishedEvent = undefined
		await cleanup
	}

	private async disposeCommandReads(items: readonly PreparedCall[]): Promise<void> {
		const snapshot = items.map((item) => ({ item, owner: this.commandReadOwners.get(item) }))
		const outcomes = await Promise.allSettled(
			snapshot.map(({ owner }) => {
				try {
					return owner?.dispose?.() ?? Promise.resolve()
				} catch (error) {
					return Promise.reject(error)
				}
			}),
		)
		for (const [index, outcome] of outcomes.entries()) {
			if (
				outcome.status === "fulfilled" &&
				this.commandReadOwners.get(snapshot[index].item) === snapshot[index].owner
			) {
				this.commandReadOwners.delete(snapshot[index].item)
			}
		}
		const failure = outcomes.find((outcome) => outcome.status === "rejected")
		if (failure?.status === "rejected") throw failure.reason
	}

	private retainDeferredResults(calls: AgentToolCall[], results: ToolSchedulerResult[]): void {
		if (!this.options.deferResultCommit) return
		this.deferredResultCommit = {
			calls: [...calls],
			results: results.map((result) => {
				const retained = { ...result }
				if (this.repetitionSkippedResults.has(result)) this.repetitionSkippedResults.add(retained)
				return retained
			}),
		}
	}

	private pushToolResultReceipt(result: ToolSchedulerResult): boolean {
		return this.executionHost.pushToolResultToUserContent({
			type: "tool_result",
			tool_use_id: sanitizeToolUseId(result.callId),
			content: getToolResultContent(result.content, result.truncated),
			is_error: result.status === "error" || result.status === "denied" || result.status === "cancelled",
		})
	}

	private emitToolResultEvent(result: ToolSchedulerResult): void | Promise<void> {
		return this.options.onEvent?.({
			type: "tool_result",
			callId: result.callId,
			name: result.name,
			status: result.status,
			output: result.content,
			truncated: result.truncated,
			timedOut: result.timedOut,
		})
	}

	private async emitBatchFinished(outcome: ToolSchedulerOutcome): Promise<void> {
		const event: AgentTurnEvent = {
			type: "tool_batch_finished",
			status: outcome.status,
			batchSize: outcome.batchSize,
			parallelBatchCount: outcome.parallelBatchCount,
			parallelToolCount: outcome.parallelToolCount,
			durationMs: outcome.durationMs,
			truncatedResultCount: outcome.outputTruncatedCount,
		}
		if (this.options.deferResultCommit) {
			this.deferredBatchFinishedEvent = event
			return
		}
		await this.options.onEvent?.(event)
	}

	private metrics(
		status: ToolSchedulerOutcome["status"],
		results: ToolSchedulerResult[],
		batchSize: number,
		parallelBatchCount: number,
		startedAt: number,
	): ToolSchedulerOutcome {
		return {
			status,
			results,
			batchSize,
			parallelBatchCount,
			parallelToolCount: this.parallelToolCount,
			durationMs: Math.max(0, performance.now() - startedAt),
			approvalRequestCount: this.approvalRequestCount,
			approvalDeniedCount: this.approvalDeniedCount,
			approvalCancelledCount: this.approvalCancelledCount,
			supersededAskCount: this.supersededAskCount,
			completedToolResultCount: results.length,
			outputTruncatedCount: this.outputTruncatedCount,
		}
	}

	private admissionClosed(): boolean {
		return this.isCancelled() || this.options.admissionSignal?.aborted === true
	}

	private isCancelled(): boolean {
		return this.executionHost.abort === true || this.options.signal?.aborted === true || this.approvalAbortRequested
	}

	private retryBlockResult(call: AgentToolCall): ToolSchedulerResult | undefined {
		call = this.effectiveCall(call)
		const failure = normalizeToolFailure(
			this.executionHost.getToolRetryBlock?.(this.options.registry.canonicalName(call.name), call.arguments),
		)
		const denied =
			failure?.outcome === "known" && (failure.reason === "policy_denied" || failure.reason === "approval_denied")
		return failure
			? {
					...resultForError(call, formatToolFailureGuidance(failure), denied ? "denied" : "error", failure),
					retryBlocked: true,
				}
			: undefined
	}

	private errorMessage(error: unknown): string {
		return error instanceof Error ? error.message : String(error)
	}
}
