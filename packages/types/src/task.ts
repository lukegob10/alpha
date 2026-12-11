import { z } from "zod"

import { AlphaCodeEventName, type AlphaCodeEvents } from "./events.js"
import type { AlphaCodeSettings } from "./global-settings.js"
import type { AlphaMessage, QueuedMessage, TokenUsage } from "./message.js"
import type { ProviderSettings } from "./provider-settings.js"
import type { SubagentModelRouteState } from "./subagent.js"
import type { SubagentContextManifest } from "./subagent-context.js"
import type { SubagentDelegationPolicy } from "./subagent-orchestration.js"
import type { ToolUsage, ToolName } from "./tool.js"
import type { TodoItem } from "./todo.js"
import type { AgentLifecyclePhase } from "./agent-lifecycle.js"
import type { ModelInfo } from "./model.js"
import type { ApprovalMode } from "./approval-mode.js"

/**
 * TaskProviderLike
 */

export interface TaskProviderLike {
	// Tasks
	getCurrentTask(): TaskLike | undefined
	getRecentTasks(): string[]
	createTask(
		text?: string,
		images?: string[],
		parentTask?: TaskLike,
		options?: CreateTaskOptions,
		configuration?: AlphaCodeSettings,
	): Promise<TaskLike>
	cancelTask(): Promise<void>
	clearTask(): Promise<void>
	resumeTask(taskId: string): void

	// Modes
	getModes(): Promise<{ slug: string; name: string }[]>
	getMode(): Promise<string>
	setMode(mode: string): Promise<void>

	// Provider Profiles
	getProviderProfiles(): Promise<{ name: string; provider?: string }[]>
	getProviderProfile(): Promise<string>
	setProviderProfile(providerProfile: string): Promise<void>

	// Workspace
	readonly cwd: string

	// Event Emitter
	on<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this

	off<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this

	// @TODO: Find a better way to do this.
	postStateToWebview(): Promise<void>
	/** Apply eligible scoped Worker change sets when the parent is waiting at a turn boundary. */
	autoApplyPendingSubagentChangeSets?(parentTaskId: string): Promise<void>
}

export type TaskProviderEvents = {
	[AlphaCodeEventName.TaskCreated]: [task: TaskLike]
	[AlphaCodeEventName.TaskStarted]: [taskId: string]
	[AlphaCodeEventName.TaskCompleted]: AlphaCodeEvents[AlphaCodeEventName.TaskCompleted]
	[AlphaCodeEventName.TaskAborted]: [taskId: string]
	[AlphaCodeEventName.TaskFocused]: [taskId: string]
	[AlphaCodeEventName.TaskUnfocused]: [taskId: string]
	[AlphaCodeEventName.TaskActive]: [taskId: string]
	[AlphaCodeEventName.TaskInteractive]: [taskId: string]
	[AlphaCodeEventName.TaskResumable]: [taskId: string]
	[AlphaCodeEventName.TaskIdle]: [taskId: string]

	[AlphaCodeEventName.TaskPaused]: [taskId: string]
	[AlphaCodeEventName.TaskUnpaused]: [taskId: string]
	[AlphaCodeEventName.TaskSpawned]: [taskId: string]
	[AlphaCodeEventName.TaskDelegated]: [parentTaskId: string, childTaskId: string]
	[AlphaCodeEventName.TaskDelegationCompleted]: [parentTaskId: string, childTaskId: string, summary: string]
	[AlphaCodeEventName.TaskDelegationResumed]: [parentTaskId: string, childTaskId: string]

	[AlphaCodeEventName.TaskUserMessage]: [taskId: string]

	[AlphaCodeEventName.TaskTokenUsageUpdated]: [taskId: string, tokenUsage: TokenUsage, toolUsage: ToolUsage]

	[AlphaCodeEventName.ModeChanged]: [mode: string]
	[AlphaCodeEventName.ProviderProfileChanged]: [config: { name: string; provider?: string }]
}

/**
 * TaskLike
 */

export interface CreateTaskOptions {
	/** Host-only opt-out of optional automatic title and reasoning-synopsis model calls. */
	presentationModelCalls?: false
	/** Restrict this primary task to the host-owned read-only diagnostic tool surface. */
	diagnosticSession?: boolean
	/** Bounded host-generated incident identity used to deduplicate diagnostic tasks across reloads. */
	diagnosticIncidentId?: string
	/** Bounded source task identity whose redacted evidence a diagnostic session may inspect. */
	diagnosticSourceTaskId?: string
	/** Independent task preference; callers such as schedules supply their own snapshot. */
	reasoningPreference?: import("./task-reasoning.js").TaskReasoningPreference
	/** Approval mode captured for this task at creation; later setting changes apply to new tasks only. */
	taskApprovalMode?: ApprovalMode
	taskId?: string
	/** Create the task without making it the active foreground task. */
	background?: boolean
	/** Workspace root to use for the task execution context. */
	workspacePath?: string
	/** Mode slug to use for this task without changing the foreground UI mode. */
	taskMode?: string
	/** Provider profile name to use for this task without changing the foreground UI profile. */
	taskApiConfigName?: string
	/** Resolved provider settings for this task lane. Internal callers use this to avoid global profile reads. */
	apiConfiguration?: ProviderSettings
	enableCheckpoints?: boolean
	consecutiveMistakeLimit?: number
	experiments?: Record<string, boolean>
	initialTodos?: TodoItem[]
	/** Initial status for the task's history item (e.g., "active" for child tasks) */
	initialStatus?:
		| "active"
		| "delegated"
		| "completed"
		| "blocked"
		| "failed"
		| "cancelled"
		| "timed_out"
		| "interrupted"
	/** Whether to start the task loop immediately (default: true).
	 *  When false, the caller must invoke `task.start()` manually. */
	startTask?: boolean
	/** Keep other live top-level tasks running (default: true). False explicitly replaces the selected task. */
	preserveExisting?: boolean
	/** Parent conversation for an independent primary task; separate from managed-agent parentTaskId. */
	orchestrationParentTaskId?: string
	/** New peer threads are observed explicitly; legacy independent tasks retain automatic final reports. */
	orchestrationNotifyCompletion?: boolean
	/** Whether this independent task shares the parent's workspace or gets a dedicated Git worktree. */
	orchestrationWorkspaceMode?: "shared" | "worktree"
	/** Workspace path below the Git root for restoring an isolated task worktree. Empty means Git root. */
	orchestrationWorkspaceRelativePath?: string
	orchestrationWorkspaceBaselineCommit?: string
	/** Internal task kind. Sub-agents are parent-managed task lanes. */
	taskKind?: "primary" | "subagent"
	/** Frozen task-level policy. Descendants may narrow it but cannot widen it without a trusted user-authored override. */
	subagentDelegationPolicy?: SubagentDelegationPolicy
	/** Trusted user-authored opt-in; never populated from model tool arguments. */
	subagentDelegationExplicitlyEnabled?: boolean
	subagentGroupId?: string
	subagentNickname?: string
	subagentRole?: import("./subagent.js").SubagentRole
	subagentModelRoute?: SubagentModelRouteState
	/** Credential-free audit metadata for the context inherited by this managed child. */
	subagentContextManifest?: SubagentContextManifest
	/** New managed children place the frozen inherited instruction body in the system/developer prompt. */
	subagentInstructionPlacement?: "system"
	subagentWriteScope?: string[]
	subagentChangeSet?: import("./subagent.js").SubagentChangeSetState
	/** Scoped authority prepared and approved by the parent delegation. */
	subagentAuthority?: import("./subagent.js").SubagentAuthorityGrant
	/** Original logical workspace used for task-history grouping. */
	historyWorkspacePath?: string
	/** Private execution root used only to redact managed-worktree paths from model-visible output. */
	subagentPrivateWorkspaceRoot?: string
	/** @deprecated Historical task options remain readable; agent research has no separate deadline. */
	subagentResearchDeadlineAt?: number
}

export interface CreateTaskParams {
	objective: string
	workspace_mode: "shared" | "worktree"
}

export type ListTasksParams = Record<string, never>

export interface WaitTaskParams {
	task_id: string
	timeout_ms?: number
}

export interface SendTaskMessageParams {
	task_id: string
	message: string
}

export interface SteerTaskParams {
	task_id: string
	message: string
}

export interface StopTaskParams {
	task_id: string
	reason?: string
}
export enum TaskStatus {
	Running = "running",
	Interactive = "interactive",
	Resumable = "resumable",
	Idle = "idle",
	None = "none",
}

export enum TaskLifecycleState {
	Initializing = "initializing",
	Running = "running",
	Waiting = "waiting",
	Completed = "completed",
	Failed = "failed",
	Closing = "closing",
	Closed = "closed",
}

export type CurrentTaskView =
	| {
			type: "newTaskDraft"
			/** Volatile identity of the draft in the attached webview. */
			draftId?: string
	  }
	| {
			type: "task"
			taskId: string
	  }

export interface LiveTaskMetadata {
	id: string
	/** Runtime identity changes when saved history is reopened under the same task ID. */
	instanceId?: string
	orchestrationParentTaskId?: string
	orchestrationNotifyCompletion?: boolean
	orchestrationWorkspaceMode?: "shared" | "worktree"
	orchestrationWorkspaceBaselineCommit?: string
	orchestrationObjective?: string
	/** Changes whenever the task transcript changes; used to validate a cached webview transcript. */
	transcriptRevision?: number
	/** Resolved provider capabilities for this task; absent on older hosts. */
	model?: { id: string; info: ModelInfo }
	status: TaskStatus
	lifecycle: TaskLifecycleState
	isActive: boolean
	isStreaming: boolean
	/** True while any model-step phase (including preflight/compaction) is still running. */
	isTurnActive?: boolean
	/** True when Stop/steer can interrupt the current turn immediately. */
	canInterrupt?: boolean
	/** Canonical phase used for task-scoped progress and stall diagnostics. */
	activityPhase?: AgentLifecyclePhase
	/** Start of the current command session wait, in epoch milliseconds. */
	commandWaitStartedAt?: number
	/** Current canonical turn identity used to fence task controls. */
	turnId?: string
	/** Whether accepted calls lack terminal results. Presence makes host metadata authoritative for UI lifecycle. */
	hasPendingToolCalls?: boolean
	/** A durable steering message has been accepted and is awaiting consumption. */
	hasPendingSteer?: boolean
	/** Timestamp of the live, unanswered ask. Null means the host owns no ask, absent on older hosts. */
	activeAskTs?: number | null
	isWaitingForInput: boolean
	lastUpdatedAt: number
	waitingReason?: string
	queueCount: number
	tokensIn: number
	tokensOut: number
	totalCost: number
}

export const taskMetadataSchema = z.object({
	task: z.string().optional(),
	images: z.array(z.string()).optional(),
})

export type TaskMetadata = z.infer<typeof taskMetadataSchema>

export interface TaskLike {
	readonly taskId: string
	readonly diagnosticSession?: boolean
	readonly diagnosticIncidentId?: string
	readonly diagnosticSourceTaskId?: string
	readonly orchestrationParentTaskId?: string
	readonly orchestrationNotifyCompletion?: boolean
	readonly rootTaskId?: string
	readonly parentTaskId?: string
	readonly taskKind?: "primary" | "subagent"
	readonly subagentDelegationPolicy?: SubagentDelegationPolicy
	readonly subagentDelegationExplicitlyEnabled?: boolean
	readonly childTaskId?: string
	readonly metadata: TaskMetadata
	readonly taskStatus: TaskStatus
	readonly taskAsk: AlphaMessage | undefined
	readonly queuedMessages: QueuedMessage[]
	readonly tokenUsage: TokenUsage | undefined

	on<K extends keyof TaskEvents>(event: K, listener: (...args: TaskEvents[K]) => void | Promise<void>): this
	off<K extends keyof TaskEvents>(event: K, listener: (...args: TaskEvents[K]) => void | Promise<void>): this

	approveAsk(options?: { text?: string; images?: string[] }): void
	denyAsk(options?: { text?: string; images?: string[] }): void
	/** Set this task's approval choice and recheck pending prompts; StepContext snapshots stay immutable. */
	setTaskApprovalMode?(mode: ApprovalMode): boolean
	/** Return this task's effective approval mode, including its captured creation default. */
	getTaskApprovalMode?(): ApprovalMode
	submitUserMessage(text: string, images?: string[], mode?: string, providerProfile?: string): Promise<void>
	abortTask(): void
}

export type TaskEvents = {
	// Task Lifecycle
	[AlphaCodeEventName.TaskStarted]: []
	[AlphaCodeEventName.TaskCompleted]: [taskId: string, tokenUsage: TokenUsage, toolUsage: ToolUsage]
	[AlphaCodeEventName.TaskAborted]: []
	[AlphaCodeEventName.TaskFocused]: []
	[AlphaCodeEventName.TaskUnfocused]: []
	[AlphaCodeEventName.TaskActive]: [taskId: string]
	[AlphaCodeEventName.TaskInteractive]: [taskId: string]
	[AlphaCodeEventName.TaskResumable]: [taskId: string]
	[AlphaCodeEventName.TaskIdle]: [taskId: string]

	// Subtask Lifecycle
	[AlphaCodeEventName.TaskPaused]: [taskId: string]
	[AlphaCodeEventName.TaskUnpaused]: [taskId: string]
	[AlphaCodeEventName.TaskSpawned]: [taskId: string]

	// Task Execution
	[AlphaCodeEventName.Message]: [{ action: "created" | "updated"; message: AlphaMessage }]
	[AlphaCodeEventName.TaskModeSwitched]: [taskId: string, mode: string]
	[AlphaCodeEventName.TaskAskResponded]: []
	[AlphaCodeEventName.TaskUserMessage]: [taskId: string]
	[AlphaCodeEventName.QueuedMessagesUpdated]: [taskId: string, messages: QueuedMessage[]]

	// Task Analytics
	[AlphaCodeEventName.TaskToolFailed]: [taskId: string, tool: ToolName, error: string]
	[AlphaCodeEventName.TaskTokenUsageUpdated]: [taskId: string, tokenUsage: TokenUsage, toolUsage: ToolUsage]
}
