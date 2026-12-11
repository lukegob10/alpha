import { z } from "zod"
import { taskReasoningPreferenceSchema, type TaskReasoningState } from "./task-reasoning.js"
import type { ChatGptAuthStatus } from "./chatgpt-auth.js"
import { approvalModeSchema } from "./approval-mode.js"

const chatGptAccountIdSchema = z.string().min(1).max(256)
export const chatGptAuthActionSchema = z
	.discriminatedUnion("type", [
		z.object({ type: z.literal("chatGptAuthStatus") }),
		z.object({
			type: z.literal("chatGptSignIn"),
			accountId: chatGptAccountIdSchema.optional(),
			newAccount: z.boolean().optional(),
		}),
		z.object({ type: z.literal("chatGptCancelSignIn") }),
		z.object({
			type: z.literal("chatGptSignOut"),
			accountId: chatGptAccountIdSchema,
			requestId: z.string().min(1).max(128),
		}),
		z.object({ type: z.literal("chatGptSelectAccount"), accountId: chatGptAccountIdSchema }),
	])
	.refine((action) => action.type !== "chatGptSignIn" || !action.newAccount || action.accountId === undefined)

export const taskReasoningUpdateSchema = z.object({
	requestId: z.string().min(1).max(128),
	taskId: z.string().min(1).optional(),
	preference: taskReasoningPreferenceSchema,
})

export interface TaskReasoningProjection extends TaskReasoningState {
	taskId?: string
	pending?: boolean
	current?: TaskReasoningState
}

export interface TaskReasoningResponse {
	requestId: string
	taskId?: string
	state?: TaskReasoningProjection
	error?: "invalid" | "unavailable" | "saveFailed"
}

export const openAiModelDiscoveryRequestIdSchema = z.string().min(1).max(128)
export const openAiModelDiscoveryConnectionSchema = z.object({
	baseUrl: z.string().min(1),
	apiKey: z.string().min(1),
	openAiHeaders: z.record(z.string(), z.string()).optional(),
})
export const openAiModelDiscoveryResultSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("success"), models: z.array(z.string()) }),
	z.object({ status: z.literal("error") }),
])
export type OpenAiModelDiscoveryResult = z.infer<typeof openAiModelDiscoveryResultSchema>

import type { GlobalSettings, AlphaCodeSettings } from "./global-settings.js"
import type { ProviderSettings, ProviderSettingsEntry } from "./provider-settings.js"
import type { ProviderProfileRenameRequest, ProviderProfileRenameResult } from "./provider-profile-rename.js"
import type {
	ProviderProfileSaveId,
	ProviderProfileSaveResult,
	ProviderProfileSnapshot,
} from "./provider-profile-save.js"
import type { SettingsSaveRequest, SettingsSaveResult } from "./settings-save.js"
import { taskDisplayNameSchema, type HistoryItem } from "./history.js"
import type { TaskRenameRequest, TaskRenameResult } from "./task-rename.js"
import type { ModeConfig, PromptComponent } from "./mode.js"
import type { Experiments } from "./experiment.js"
import type { AlphaMessage, QueuedMessage } from "./message.js"
import type { CurrentTaskView, LiveTaskMetadata } from "./task.js"
import type { ManagedAgentTreeProjection } from "./managed-agent-tree.js"
import type { TodoItem, TodoApprovalEdit } from "./todo.js"
import type { TicketActivity, TicketSearchResponse, TicketTarget } from "./ticket.js"
import type { SerializedCustomToolDefinition } from "./custom-tool.js"
import type { GitCommit } from "./git.js"
import type { McpServer, McpToolAnnotations } from "./mcp.js"
import type { SkillMetadata } from "./skills.js"
import type { WorktreeIncludeStatus } from "./worktree.js"
import type { SubagentChangeSetActionCapability, SubagentChangeSetActionResult } from "./subagent.js"
import type { BrowserToolName } from "./browser.js"
import type { ToolApprovalDecision } from "./tool-approval.js"
import type { TaskApprovalModeUpdate, TaskApprovalModeUpdateResult } from "./task-approval-mode.js"
import type { ApprovalMode } from "./approval-mode.js"
import type { SearchFilesOutputMode, SearchFilesQueryResult } from "./tool-params.js"
import type { CodebaseIndexEmbedderProvider } from "./codebase-index.js"
import type {
	CreateScheduledTaskPayload,
	ScheduledTask,
	ScheduledTaskCreationResult,
	ScheduledTaskEditRequest,
	ScheduledTaskEditResult,
	ScheduledTaskRun,
	ScheduledTaskState,
	ScheduledTaskSkillsRequest,
	ScheduledTaskSkillsResponse,
	UpdateScheduledTaskPayload,
} from "./scheduled-task.js"
import {
	agentLifecycleEventSchema,
	agentLifecycleDegradedSignalSchema,
	agentLifecycleSnapshotSchema,
	agentTaskIdSchema,
	type AgentLifecycleEvent,
	type AgentLifecycleDegradedSignal,
	type AgentLifecycleSnapshot,
	type AgentTaskId,
} from "./agent-lifecycle.js"

export type AgentLifecycleEventMessage =
	| {
			type: "agentLifecycleEvent"
			taskId?: AgentTaskId
			payload: AgentLifecycleEvent
			event?: AgentLifecycleEvent
			agentLifecycleEvent?: AgentLifecycleEvent
			agentLifecycleSnapshot?: AgentLifecycleSnapshot
	  }
	| {
			type: "agentLifecycleEvent"
			taskId?: AgentTaskId
			event: AgentLifecycleEvent
			payload?: AgentLifecycleEvent
			agentLifecycleEvent?: AgentLifecycleEvent
			agentLifecycleSnapshot?: AgentLifecycleSnapshot
	  }

export type AgentLifecycleSnapshotMessage =
	| {
			type: "agentLifecycleSnapshot"
			taskId?: AgentTaskId
			payload: AgentLifecycleSnapshot
			snapshot?: AgentLifecycleSnapshot
			agentLifecycleSnapshot?: AgentLifecycleSnapshot
	  }
	| {
			type: "agentLifecycleSnapshot"
			taskId?: AgentTaskId
			snapshot: AgentLifecycleSnapshot
			payload?: AgentLifecycleSnapshot
			agentLifecycleSnapshot?: AgentLifecycleSnapshot
	  }

export type AgentLifecycleDegradedMessage =
	| {
			type: "agentLifecycleDegraded"
			taskId?: AgentTaskId
			payload: AgentLifecycleDegradedSignal
			signal?: AgentLifecycleDegradedSignal
			agentLifecycleDegraded?: AgentLifecycleDegradedSignal
	  }
	| {
			type: "agentLifecycleDegraded"
			taskId?: AgentTaskId
			signal: AgentLifecycleDegradedSignal
			payload?: AgentLifecycleDegradedSignal
			agentLifecycleDegraded?: AgentLifecycleDegradedSignal
	  }

export type ExtensionLifecycleMessage =
	| AgentLifecycleEventMessage
	| AgentLifecycleSnapshotMessage
	| AgentLifecycleDegradedMessage

function isJsonLifecycleEnvelope(value: unknown): boolean {
	let remaining = 100_000
	const ancestors = new Set<object>()
	const visit = (item: unknown, depth: number): boolean => {
		if (--remaining < 0 || depth > 64) return false
		if (item === undefined || item === null || typeof item === "string" || typeof item === "boolean") return true
		if (typeof item === "number") return Number.isFinite(item)
		if (typeof item !== "object" || ancestors.has(item)) return false
		const array = Array.isArray(item)
		const prototype: unknown = Object.getPrototypeOf(item)
		if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false
		if ("toJSON" in item) {
			const descriptor = Object.getOwnPropertyDescriptor(item, "toJSON")
			if (!descriptor || !("value" in descriptor) || typeof descriptor.value === "function") return false
		}
		ancestors.add(item)
		try {
			if (array) {
				if (item.length > remaining) return false
				for (let index = 0; index < item.length; index++) {
					const descriptor = Object.getOwnPropertyDescriptor(item, index)
					if (
						!descriptor ||
						!("value" in descriptor) ||
						descriptor.value === undefined ||
						!visit(descriptor.value, depth + 1)
					)
						return false
				}
				return true
			}
			for (const key in item) {
				if (!Object.hasOwn(item, key)) continue
				const descriptor = Object.getOwnPropertyDescriptor(item, key)
				if (!descriptor || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) return false
			}
			return true
		} finally {
			ancestors.delete(item)
		}
	}
	try {
		// Unknown tool data must remain ordinary JSON; never invoke serialization hooks or lose non-JSON values.
		return visit(value, 0)
	} catch {
		return false
	}
}

function lifecycleEnvelopeValue(value: unknown): string | undefined {
	try {
		return JSON.stringify(value)
	} catch {
		return undefined
	}
}

function validateLifecycleEnvelope(message: unknown, context: z.RefinementCtx): boolean {
	if (isJsonLifecycleEnvelope(message)) return true
	context.addIssue({
		code: z.ZodIssueCode.custom,
		path: ["payload"],
		message: "Lifecycle messages require bounded JSON-compatible data",
	})
	return false
}

/**
 * Extension-side lifecycle messages use the existing `payload` convention.
 * `event`/`snapshot` aliases are retained for hosts that adopted the contract
 * before the message envelope was standardized.
 */
export const agentLifecycleEventMessageSchema: z.ZodType<AgentLifecycleEventMessage, unknown> = z
	.object({
		type: z.literal("agentLifecycleEvent"),
		taskId: agentTaskIdSchema.optional(),
		payload: agentLifecycleEventSchema.optional(),
		event: agentLifecycleEventSchema.optional(),
		agentLifecycleEvent: agentLifecycleEventSchema.optional(),
		agentLifecycleSnapshot: agentLifecycleSnapshotSchema.optional(),
	})
	.passthrough()
	.superRefine((message, context) => {
		if (!validateLifecycleEnvelope(message, context)) return
		const candidates = [message.payload, message.event, message.agentLifecycleEvent].filter(
			(candidate): candidate is AgentLifecycleEvent => candidate !== undefined,
		)
		if (candidates.length === 0) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["payload"],
				message: "agentLifecycleEvent messages require a validated lifecycle event payload",
			})
			return
		}
		const event = candidates[0]!
		if (message.taskId !== undefined && message.taskId !== event.taskId) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["taskId"],
				message: "agentLifecycleEvent taskId must match the lifecycle event taskId",
			})
		}
		const aliases = candidates.map(lifecycleEnvelopeValue)
		if (aliases.some((candidate) => candidate === undefined || candidate !== aliases[0])) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["payload"],
				message: "Lifecycle event aliases must describe the same event",
			})
		}
		const snapshot = message.agentLifecycleSnapshot
		if (
			snapshot !== undefined &&
			(snapshot.taskId !== event.taskId ||
				snapshot.runId !== event.runId ||
				snapshot.turnId !== event.turnId ||
				snapshot.lastSequence < event.sequence ||
				!snapshot.processedEvents.some(
					(receipt) => receipt.eventId === event.eventId && receipt.sequence === event.sequence,
				))
		) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["agentLifecycleSnapshot"],
				message: "Attached lifecycle snapshot must include the event for the same task, run, and turn",
			})
		}
	}) as unknown as z.ZodType<AgentLifecycleEventMessage, unknown>

export const agentLifecycleSnapshotMessageSchema: z.ZodType<AgentLifecycleSnapshotMessage, unknown> = z
	.object({
		type: z.literal("agentLifecycleSnapshot"),
		taskId: agentTaskIdSchema.optional(),
		payload: agentLifecycleSnapshotSchema.optional(),
		snapshot: agentLifecycleSnapshotSchema.optional(),
		agentLifecycleSnapshot: agentLifecycleSnapshotSchema.optional(),
	})
	.passthrough()
	.superRefine((message, context) => {
		if (!validateLifecycleEnvelope(message, context)) return
		const candidates = [message.payload, message.snapshot, message.agentLifecycleSnapshot].filter(
			(candidate): candidate is AgentLifecycleSnapshot => candidate !== undefined,
		)
		if (candidates.length === 0) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["payload"],
				message: "agentLifecycleSnapshot messages require a validated lifecycle snapshot payload",
			})
			return
		}
		const snapshot = candidates[0]!
		if (message.taskId !== undefined && message.taskId !== snapshot.taskId) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["taskId"],
				message: "agentLifecycleSnapshot taskId must match the lifecycle snapshot taskId",
			})
		}
		const aliases = candidates.map(lifecycleEnvelopeValue)
		if (aliases.some((candidate) => candidate === undefined || candidate !== aliases[0])) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["payload"],
				message: "Lifecycle snapshot aliases must describe the same snapshot",
			})
		}
	}) as unknown as z.ZodType<AgentLifecycleSnapshotMessage, unknown>

export const agentLifecycleDegradedMessageSchema: z.ZodType<AgentLifecycleDegradedMessage, unknown> = z
	.object({
		type: z.literal("agentLifecycleDegraded"),
		taskId: agentTaskIdSchema.optional(),
		payload: agentLifecycleDegradedSignalSchema.optional(),
		signal: agentLifecycleDegradedSignalSchema.optional(),
		agentLifecycleDegraded: agentLifecycleDegradedSignalSchema.optional(),
	})
	.passthrough()
	.superRefine((message, context) => {
		if (!validateLifecycleEnvelope(message, context)) return
		const candidates = [message.payload, message.signal, message.agentLifecycleDegraded].filter(
			(candidate): candidate is AgentLifecycleDegradedSignal => candidate !== undefined,
		)
		if (candidates.length === 0) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["payload"],
				message: "agentLifecycleDegraded messages require a validated signal payload",
			})
			return
		}
		const signal = candidates[0]!
		if (message.taskId !== undefined && message.taskId !== signal.taskId) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["taskId"],
				message: "agentLifecycleDegraded taskId must match the signal taskId",
			})
		}
		const aliases = candidates.map(lifecycleEnvelopeValue)
		if (aliases.some((candidate) => candidate === undefined || candidate !== aliases[0])) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["payload"],
				message: "Lifecycle degraded aliases must describe the same signal",
			})
		}
	}) as unknown as z.ZodType<AgentLifecycleDegradedMessage, unknown>

// Explicit aliases make the schema names discoverable to extension callers.
export const extensionAgentLifecycleEventMessageSchema = agentLifecycleEventMessageSchema
export const extensionAgentLifecycleSnapshotMessageSchema = agentLifecycleSnapshotMessageSchema
export const extensionAgentLifecycleDegradedMessageSchema = agentLifecycleDegradedMessageSchema

export type ChatCommand =
	| "newTask"
	| "askResponse"
	| "queueMessage"
	| "sendAndSteer"
	| "steerQueuedMessage"
	| "steerNextQueuedMessage"
	| "editQueuedMessage"
	| "resumeCompletedTask"
	| "steerSubagent"

export type ChatCommandErrorCode =
	| "task_unavailable"
	| "message_not_found"
	| "steer_pending"
	| "image_resolution_failed"
	| "queue_full"
	| "stale_ask"
	| "stale_turn"
	| "unknown"

export interface ChatCommandResult {
	requestId: string
	taskId?: string
	command: ChatCommand
	status: "accepted" | "rejected"
	errorCode?: ChatCommandErrorCode
	/** Accepted input was retained in the queue when immediate delivery could not start. */
	deliveryState?: "queued"
}

export const apiDraftSendResponseSchema = z.discriminatedUnion("status", [
	z.object({
		type: z.literal("apiDraftSendResponse"),
		requestId: z.uuid(),
		status: z.literal("accepted"),
		taskApprovalMode: approvalModeSchema.optional(),
	}),
	z.object({
		type: z.literal("apiDraftSendResponse"),
		requestId: z.uuid(),
		status: z.enum(["busy", "replaced"]),
	}),
])

export const sendAndSteerMessageSchema = z.object({
	type: z.literal("sendAndSteer"),
	/** Active turn observed by the composer; omitted by historical clients. */
	expectedTurnId: z.string().min(1).optional(),
	taskId: z.string().min(1),
	requestId: z.string().min(1),
	text: z.string(),
	images: z.array(z.string()).optional(),
})

/** Queue-only action: the host selects one eligible message; composer text is never submitted. */
export const steerNextQueuedMessageSchema = sendAndSteerMessageSchema
	.pick({ taskId: true, requestId: true, expectedTurnId: true })
	.required({ expectedTurnId: true })
	.extend({ type: z.literal("steerNextQueuedMessage"), text: z.never().optional(), images: z.never().optional() })
	.strict()

export const webviewFocusChangedMessageSchema = z.object({
	type: z.literal("webviewFocusChanged"),
	focused: z.boolean(),
})

export const worktreeDraftDecisionSchema = z
	.object({
		type: z.literal("worktreeDraftDecision"),
		requestId: z.string().uuid(),
		accepted: z.boolean(),
	})
	.strict()

/** Local renderer diagnostics never carry error text, stacks, resource URLs, or conversation data. */
export const webviewErrorMessageSchema = z
	.object({
		type: z.literal("webviewError"),
		source: z.enum(["render", "window", "rejection", "resource"]),
		errorType: z.enum([
			"Error",
			"TypeError",
			"RangeError",
			"ReferenceError",
			"SyntaxError",
			"URIError",
			"EvalError",
			"AggregateError",
			"ChunkLoadError",
			"other",
		]),
		failure: z.enum(["stack_overflow", "invalid_string_length", "chunk_load", "resource_load", "other"]),
		visibility: z.enum(["visible", "hidden"]),
		line: z.number().int().min(0).max(1_000_000_000).optional(),
		column: z.number().int().min(0).max(1_000_000_000).optional(),
		resourceType: z.enum(["script", "style", "image"]).optional(),
	})
	.strict()

export type WebviewErrorMessage = z.infer<typeof webviewErrorMessageSchema>

export const nativeChatInputTargetSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("draft"), draftId: z.uuid() }).strict(),
	z
		.object({
			kind: z.literal("task"),
			taskId: z.string().min(1),
			instanceId: z.string().min(1),
			turnId: z.string().min(1).optional(),
			askMessageTs: z.number().int().nonnegative().optional(),
		})
		.strict(),
])

export type NativeChatInputTarget = z.infer<typeof nativeChatInputTargetSchema>

/**
 * ExtensionMessage
 * Extension -> Webview
 */
export interface ExtensionMessage {
	type:
		| "action"
		| "requestWorktreeDraft"
		| "state"
		| "agentLifecycleEvent"
		| "agentLifecycleSnapshot"
		| "agentLifecycleDegraded"
		| "chatCommandResult"
		| "taskHistoryUpdated"
		| "taskHistoryItemUpdated"
		| "taskRenameResult"
		| "selectedImages"
		| "theme"
		| "workspaceUpdated"
		| "invoke"
		| "messageCreated"
		| "messageUpdated"
		| "taskMetadataUpdated"
		| "mcpServers"
		| "commitSearchResults"
		| "listApiConfig"
		| "openAiModels"
		| "vsCodeLmModels"
		| "vsCodeLmApiAvailable"
		| "updatePrompt"
		| "systemPrompt"
		| "autoApprovalEnabled"
		| "updateCustomMode"
		| "deleteCustomMode"
		| "exportModeResult"
		| "importModeResult"
		| "checkRulesDirectoryResult"
		| "deleteCustomModeCheck"
		| "currentCheckpointUpdated"
		| "checkpointInitWarning"
		| "fileSearchResults"
		| "ticketSearchResults"
		| "toggleApiConfigPin"
		| "acceptInput"
		| "sendAndSteer"
		| "steerNextQueuedMessage"
		| "setHistoryPreviewCollapsed"
		| "commandExecutionStatus"
		| "mcpExecutionStatus"
		| "vsCodeSetting"
		| "condenseTaskContextStarted"
		| "condenseTaskContextResponse"
		| "indexingStatusUpdate"
		| "indexCleared"
		| "codebaseIndexConfig"
		| "codeIndexSettingsSaved"
		| "codeIndexSecretStatus"
		| "showDeleteMessageDialog"
		| "showEditMessageDialog"
		| "commands"
		| "insertTextIntoTextarea"
		| "dismissedUpsells"
		| "interactionRequired"
		| "customToolsResult"
		| "modes"
		| "taskWithAggregatedCosts"
		// Worktree response types
		| "worktreeList"
		| "worktreeResult"
		| "worktreeCopyProgress"
		| "branchList"
		| "worktreeDefaults"
		| "worktreeIncludeStatus"
		| "branchWorktreeIncludeResult"
		| "folderSelected"
		| "skills"
		| "settingsSaved"
		| "fileContent"
		| "scheduledTasksUpdated"
		| "scheduledTaskSkills"
		| "scheduledTaskCreationResult"
		| "scheduledTaskEditResult"
		| "taskReasoningUpdated"
		| "apiConfigurationRenamed"
		| "apiConfigurationSaved"
		| "taskApprovalModeUpdated"
		| "reasoningCapabilities"
		| "chatGptAuthStatus"
		| "chatGptAuthError"
		| "chatGptSignOutResult"
		| "subagentChangeSetActionCapability"
		| "subagentChangeSetActionResult"
		| "taskOpenResult"
	text?: string
	chatGptAuthStatus?: ChatGptAuthStatus
	taskId?: string
	nativeChatInputTarget?: NativeChatInputTarget
	/** Turn captured by the native Steer command before dispatching to the renderer. */
	expectedTurnId?: string
	subagentChangeSetActionCapability?: SubagentChangeSetActionCapability
	subagentChangeSetActionResult?: SubagentChangeSetActionResult
	/** For fileContent: { path, content, error? } */
	fileContent?: { path: string; content: string | null; error?: string }
	ticketSearch?: TicketSearchResponse
	scheduledTasks?: ScheduledTask[]
	scheduledTaskRuns?: ScheduledTaskRun[]
	scheduledTaskState?: ScheduledTaskState
	scheduledTaskCreationResult?: ScheduledTaskCreationResult
	scheduledTaskEditResult?: ScheduledTaskEditResult
	scheduledTaskSkills?: ScheduledTaskSkillsResponse
	taskReasoningResponse?: TaskReasoningResponse
	apiConfigurationRenameResult?: ProviderProfileRenameResult
	apiConfigurationSaveResult?: ProviderProfileSaveResult
	settingsSaveResult?: SettingsSaveResult
	taskApprovalModeUpdateResult?: TaskApprovalModeUpdateResult
	/** Canonical lifecycle event payload for extension -> webview rollout. */
	agentLifecycleEvent?: AgentLifecycleEvent
	/** Canonical lifecycle snapshot payload for extension -> webview rollout. */
	agentLifecycleSnapshot?: AgentLifecycleSnapshot
	/** Per-task fallback signal when canonical lifecycle persistence is unavailable. */
	agentLifecycleDegraded?: AgentLifecycleDegradedSignal
	payload?: any // eslint-disable-line @typescript-eslint/no-explicit-any
	checkpointWarning?: {
		type: "WAIT_TIMEOUT" | "INIT_TIMEOUT"
		timeout: number
	}
	action?:
		| "chatButtonClicked"
		| "newChatButtonClicked"
		| "settingsButtonClicked"
		| "historyButtonClicked"
		| "didBecomeVisible"
		| "focusInput"
		| "switchTab"
		| "toggleAutoApprove"
	invoke?:
		| "newChat"
		| "sendMessage"
		| "sendToDraft"
		| "primaryButtonClick"
		| "secondaryButtonClick"
		| "setChatBoxMessage"
	/**
	 * Partial state updates are allowed to reduce message size (e.g. omit large fields like taskHistory).
	 * The webview is responsible for merging.
	 */
	state?: Partial<ExtensionState>
	images?: string[]
	workspaceCwd?: string // Root of the relative filePaths and openedTabs in a workspaceUpdated snapshot.
	filePaths?: string[]
	openedTabs?: Array<{
		label: string
		isActive: boolean
		path?: string
	}>
	alphaMessage?: AlphaMessage
	/** Transcript sequence shared with transcript snapshots for ordered incremental delivery. */
	alphaMessagesSeq?: number
	/** Revision of the transcript before this row was created or updated. */
	previousTranscriptRevision?: number
	openAiModelDiscovery?: OpenAiModelDiscoveryResult
	vsCodeLmModels?: {
		vendor?: string
		family?: string
		version?: string
		id?: string
		name?: string
		maxInputTokens?: number
	}[]
	mcpServers?: McpServer[]
	commits?: GitCommit[]
	listApiConfig?: ProviderSettingsEntry[]
	mode?: string
	customMode?: ModeConfig
	slug?: string
	success?: boolean
	/** Generic payload for extension messages that use `values` */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	values?: Record<string, any>
	requestId?: string
	/** The host selected this index status for the active native workspace. */
	codeIndexWorkspaceSelected?: boolean
	/** Task-scoped queue/steer acceptance result. */
	chatCommandResult?: ChatCommandResult
	/** Fresh task activity metadata attached to incremental transcript messages. */
	liveTask?: LiveTaskMetadata
	promptText?: string
	results?:
		| { path: string; type: "file" | "folder"; label?: string }[]
		| { name: string; description?: string; argumentHint?: string; source: "global" | "project" | "built-in" }[]
	error?: string
	setting?: string
	value?: any // eslint-disable-line @typescript-eslint/no-explicit-any
	hasContent?: boolean
	tab?: string
	errors?: string[]
	rulesFolderPath?: string
	settings?: any // eslint-disable-line @typescript-eslint/no-explicit-any
	messageTs?: number
	hasCheckpoint?: boolean
	messageAction?: "restart"
	context?: string
	commands?: Command[]
	queuedMessages?: QueuedMessage[]
	list?: string[] // For dismissedUpsells
	tools?: SerializedCustomToolDefinition[] // For customToolsResult
	skills?: SkillMetadata[] // For skills response
	skillsError?: string
	modes?: { slug: string; name: string }[] // For modes response
	aggregatedCosts?: {
		// For taskWithAggregatedCosts response
		totalCost: number
		ownCost: number
		childrenCost: number
	}
	historyItem?: HistoryItem
	taskHistory?: HistoryItem[] // For taskHistoryUpdated: full sorted task history
	/** For taskHistoryItemUpdated: single updated/added history item */
	taskHistoryItem?: HistoryItem
	taskRenameResult?: TaskRenameResult
	// Worktree response properties
	worktrees?: Array<{
		path: string
		branch: string
		commitHash: string
		isCurrent: boolean
		isBare: boolean
		isDetached: boolean
		isLocked: boolean
		lockReason?: string
	}>
	isGitRepo?: boolean
	isMultiRoot?: boolean
	isSubfolder?: boolean
	gitRootPath?: string
	worktreeResult?: {
		success: boolean
		message: string
		worktree?: {
			path: string
			branch: string
			commitHash: string
			isCurrent: boolean
			isBare: boolean
			isDetached: boolean
			isLocked: boolean
			lockReason?: string
		}
	}
	localBranches?: string[]
	remoteBranches?: string[]
	currentBranch?: string
	suggestedBranch?: string
	suggestedPath?: string
	worktreeIncludeExists?: boolean
	worktreeIncludeStatus?: WorktreeIncludeStatus
	hasGitignore?: boolean
	gitignoreContent?: string
	// branchWorktreeIncludeResult
	branch?: string
	hasWorktreeInclude?: boolean
	// worktreeCopyProgress (size-based)
	copyProgressBytesCopied?: number
	copyProgressTotalBytes?: number
	copyProgressItemName?: string
	// folderSelected
	path?: string
}

export interface CommandRuleSettings {
	allowedCommands: string[]
	deniedCommands: string[]
	inherited: {
		source: "user" | "workspace" | "workspaceFolder"
		allowedCommands: string[]
		deniedCommands: string[]
	}[]
}

export type ExtensionState = Pick<
	GlobalSettings,
	| "currentApiConfigName"
	| "listApiConfigMeta"
	| "pinnedApiConfigs"
	| "customInstructions"
	| "dismissedUpsells"
	| "autoApprovalEnabled"
	| "approvalMode"
	| "approvalModeBypassAcknowledged"
	| "disabledBuiltinSkills"
	| "maxConcurrentTasks"
	| "maxConcurrentSubagents"
	| "subagentsEnabled"
	| "subagentDefaultModel"
	| "subagentDefaultReasoningEffort"
	| "subagentInterruptMessage"
	| "subagentAgentTypes"
	| "alwaysAllowReadOnly"
	| "alwaysAllowReadOnlyOutsideWorkspace"
	| "alwaysAllowWrite"
	| "alwaysAllowWriteOutsideWorkspace"
	| "alwaysAllowWriteProtected"
	| "alwaysAllowMcp"
	| "alwaysAllowModeSwitch"
	| "alwaysAllowSubtasks"
	| "alwaysAllowSubagents"
	| "alwaysAllowTickets"
	| "alwaysAllowFollowupQuestions"
	| "alwaysAllowExecute"
	| "followupAutoApproveTimeoutMs"
	| "allowedCommands"
	| "deniedCommands"
	| "allowedMaxRequests"
	| "allowedMaxCost"
	| "soundEnabled"
	| "soundVolume"
	| "terminalShellIntegrationTimeout"
	| "terminalShellIntegrationDisabled"
	| "terminalCommandDelay"
	| "terminalPowershellCounter"
	| "terminalZshClearEolMark"
	| "terminalZshOhMy"
	| "terminalZshP10k"
	| "terminalZdotdir"
	| "execaShellPath"
	| "diagnosticsEnabled"
	| "language"
	| "modeApiConfigs"
	| "customModePrompts"
	| "customSupportPrompts"
	| "customCondensingPrompt"
	| "memorySettings"
	| "codebaseIndexConfig"
	| "codebaseIndexModels"
	| "profileThresholds"
	| "includeDiagnosticMessages"
	| "maxDiagnosticMessages"
	| "reasoningBlockCollapsed"
	| "enterBehavior"
	| "autoSteer"
	| "includeCurrentTime"
	| "includeCurrentCost"
	| "maxGitStatusFiles"
	| "requestDelaySeconds"
	| "showWorktreesInHomeScreen"
	| "disabledTools"
> & {
	commandRuleSettings?: CommandRuleSettings
	lockApiConfigAcrossModes?: boolean
	version: string
	alphaMessages: AlphaMessage[]
	currentTaskId?: string
	currentTaskItem?: HistoryItem
	currentTaskTodos?: TodoItem[] // Initial todos for the current task
	currentView?: CurrentTaskView
	/** True when the visible managed child has a frozen approval ceiling below global "All". */
	currentTaskAutoApprovalRestricted?: boolean
	/** Current task override; null means its approval mode follows the default. */
	currentTaskApprovalMode?: TaskApprovalModeUpdateResult["approvalMode"] | null
	activeTaskId?: string
	liveTaskIds?: string[]
	liveTasksById?: Record<string, LiveTaskMetadata>
	/** Per-task canonical lifecycle state; omitted by legacy hosts. */
	agentLifecycleSnapshots?: Record<string, AgentLifecycleSnapshot>
	/** Tasks whose canonical lifecycle projection must defer to legacy state. */
	agentLifecycleDegraded?: Record<string, AgentLifecycleDegradedSignal>
	managedAgentTree?: ManagedAgentTreeProjection
	apiConfiguration: ProviderSettings
	/** Settings edit values and their content version come from one saved-profile read. */
	settingsProviderProfile?: ProviderProfileSnapshot | null
	uriScheme?: string
	shouldShowAnnouncement: boolean

	taskHistory: HistoryItem[]

	writeDelayMs: number
	maxConcurrentTasks: number

	enableCheckpoints: boolean
	checkpointTimeout: number // Timeout for checkpoint initialization in seconds (default: 15)
	maxOpenTabsContext: number // Maximum number of VSCode open tabs to include in context (0-500)
	maxWorkspaceFiles: number // Maximum number of files to include in current working directory details (0-500)
	showAlphaIgnoredFiles: boolean // Whether to show .alphaignore'd files in listings
	enableSubfolderRules: boolean // Whether to load rules from subdirectories
	maxReadFileLine?: number // Maximum line limit for read_file tool (-1 for default)
	maxImageFileSize: number // Maximum size of image files to process in MB
	maxTotalImageSize: number // Maximum total size for all images in a single read operation in MB

	experiments: Experiments // Map of experiment IDs to their enabled state

	mcpEnabled: boolean

	mode: string
	customModes: ModeConfig[]
	toolRequirements?: Record<string, boolean> // Map of tool names to their requirements (e.g. {"apply_diff": true})

	cwd?: string // Current working directory
	composerCwd?: string // Target workspace of the selected task or draft composer.

	renderContext: "sidebar" | "editor"
	settingsImportedAt?: number
	historyPreviewCollapsed?: boolean

	autoCondenseContext: boolean
	autoCondenseContextPercent: number
	autoCondenseContextScope?: GlobalSettings["autoCondenseContextScope"]
	postTurnCondenseContextPercent?: number
	profileThresholds: Record<string, number>
	hasOpenedModeSelector: boolean
	messageQueue?: QueuedMessage[]
	lastShownAnnouncementId?: string
	apiModelId?: string
	mcpServers?: McpServer[]
	scheduledTasks?: ScheduledTask[]
	scheduledTaskRuns?: ScheduledTaskRun[]
	taskReasoning?: TaskReasoningProjection

	/**
	 * Monotonically increasing sequence number for transcript snapshots and
	 * incremental message pushes.
	 */
	alphaMessagesSeq?: number
	/** Revision covered by a complete transcript snapshot, independent of live-task metadata. */
	alphaMessagesRevision?: number
	/** True for a read-only subset during hydration, false to withdraw it when restoration fails. */
	alphaMessagesPreview?: boolean
	/** Sequence for task identity and lifecycle projections. */
	taskStateSeq?: number
	/** Identifies one visit to a task across independent status and transcript publications. */
	taskNavigationGeneration?: number
	/** Sequence for the visible task's queued messages. */
	messageQueueSeq?: number
	/** Sequence for the visible task's todo projection. */
	currentTaskTodosSeq?: number
}

export interface Command {
	name: string
	source: "global" | "project" | "built-in"
	filePath?: string
	description?: string
	argumentHint?: string
}

/**
 * WebviewMessage
 * Webview -> Extension
 */

export const alphaAskResponseSchema = z.enum([
	"yesButtonClicked",
	"noButtonClicked",
	"messageResponse",
	"objectResponse",
])
export type AlphaAskResponse = z.infer<typeof alphaAskResponseSchema>

export type AudioType = "notification" | "celebration" | "progress_loop"

export type UpdateTodoListPayload = TodoApprovalEdit

export type EditQueuedMessagePayload = Pick<QueuedMessage, "id" | "text" | "images">
export interface ReorderQueuedMessagePayload {
	id: string
	toIndex: number
}

export const forkChatRequestSchema = z
	.object({
		type: z.literal("forkChat"),
		taskId: z.string().min(1).max(64),
		displayName: taskDisplayNameSchema.optional(),
	})
	.strict()

interface WebviewMessageBase {
	type:
		| "updateTodoList"
		| "deleteMultipleTasksWithIds"
		| "currentApiConfigName"
		| "saveApiConfiguration"
		| "upsertApiConfiguration"
		| "deleteApiConfiguration"
		| "loadApiConfiguration"
		| "loadApiConfigurationById"
		| "setTaskReasoningPreference"
		| "getReasoningCapabilities"
		| "renameApiConfiguration"
		| "getListApiConfiguration"
		| "customInstructions"
		| "webviewDidLaunch"
		| "requestState"
		| "webviewUiReady"
		| "webviewFocusChanged"
		| "webviewError"
		| "newTask"
		| "resumeCompletedTask"
		| "startBlankTask"
		| "askResponse"
		| "toolApprovalResponse"
		| "setTaskApprovalMode"
		| "terminalOperation"
		| "clearTask"
		| "didShowAnnouncement"
		| "selectImages"
		| "exportCurrentTask"
		| "showTaskWithId"
		| "renameTask"
		| "deleteTaskWithId"
		| "exportTaskWithId"
		| "importSettings"
		| "exportSettings"
		| "resetState"
		| "requestOpenAiModels"
		| "cancelOpenAiModelDiscovery"
		| "requestVsCodeLmModels"
		| "openImage"
		| "saveImage"
		| "openFile"
		| "openDiff"
		| "openHtmlDocument"
		| "readFileContent"
		| "openMention"
		| "closeTask"
		| "cancelTask"
		| "stopIndependentTask"
		| "cancelSubagentGroup"
		| "cancelSubagent"
		| "steerSubagent"
		| "markManagedAgentActivityRead"
		| "respondToSubagentApproval"
		| "openSubagentChangeSet"
		| "requestSubagentChangeSetActionCapability"
		| "applySubagentChangeSet"
		| "discardSubagentChangeSet"
		| "cancelAutoApproval"
		| "updateVSCodeSetting"
		| "openTerminalSettings"
		| "getVSCodeSetting"
		| "vsCodeSetting"
		| "updateCondensingPrompt"
		| "playSound"
		| "openKeyboardShortcuts"
		| "openMcpSettings"
		| "openProjectMcpSettings"
		| "restartMcpServer"
		| "refreshAllMcpServers"
		| "toggleToolAlwaysAllow"
		| "toggleToolEnabledForPrompt"
		| "toggleMcpServer"
		| "updateMcpTimeout"
		| "draggedImages"
		| "deleteMessage"
		| "deleteMessageConfirm"
		| "submitEditedMessage"
		| "editMessageConfirm"
		| "searchCommits"
		| "setApiConfigPassword"
		| "mode"
		| "updatePrompt"
		| "getSystemPrompt"
		| "copySystemPrompt"
		| "systemPrompt"
		| "autoApprovalEnabled"
		| "updateCustomMode"
		| "deleteCustomMode"
		| "setopenAiCustomModelInfo"
		| "openCustomModesSettings"
		| "checkpointDiff"
		| "checkpointRestore"
		| "deleteMcpServer"
		| "codebaseIndexEnabled"
		| "searchFiles"
		| "searchTickets"
		| "openTicket"
		| "openTickets"
		| "toggleApiConfigPin"
		| "hasOpenedModeSelector"
		| "lockApiConfigAcrossModes"
		| "condenseTaskContextRequest"
		| "requestIndexingStatus"
		| "startIndexing"
		| "stopIndexing"
		| "clearIndexData"
		| "indexingStatusUpdate"
		| "indexCleared"
		| "toggleWorkspaceIndexing"
		| "setAutoEnableDefault"
		| "focusPanelRequest"
		| "openExternal"
		| "switchTab"
		| "exportMode"
		| "exportModeResult"
		| "importMode"
		| "importModeResult"
		| "checkRulesDirectory"
		| "checkRulesDirectoryResult"
		| "saveCodeIndexSettingsAtomic"
		| "requestCodeIndexSecretStatus"
		| "requestCommands"
		| "insertTextIntoTextarea"
		| "queueMessage"
		| "sendAndSteer"
		| "removeQueuedMessage"
		| "editQueuedMessage"
		| "steerQueuedMessage"
		| "steerNextQueuedMessage"
		| "reorderQueuedMessage"
		| "dismissUpsell"
		| "getDismissedUpsells"
		| "openMarkdownPreview"
		| "updateSettings"
		| "memoryReset"
		| "memoryOpenFolder"
		| "allowedCommands"
		| "getTaskWithAggregatedCosts"
		| "deniedCommands"
		| "downloadErrorDiagnostics"
		| "refreshCustomTools"
		| "requestModes"
		| "implementPlan"
		| "switchMode"
		// Worktree messages
		| "listWorktrees"
		| "createWorktree"
		| "deleteWorktree"
		| "switchWorktree"
		| "getAvailableBranches"
		| "getWorktreeDefaults"
		| "getWorktreeIncludeStatus"
		| "checkBranchWorktreeInclude"
		| "createWorktreeInclude"
		| "checkoutBranch"
		| "browseForWorktreePath"
		// Skills messages
		| "requestSkills"
		| "createSkill"
		| "deleteSkill"
		| "moveSkill"
		| "updateSkillModes"
		| "openSkillFile"
		| "createScheduledTask"
		| "updateScheduledTask"
		| "deleteScheduledTask"
		| "pauseScheduledTask"
		| "resumeScheduledTask"
		| "runScheduledTaskNow"
		| "duplicateScheduledTask"
		| "requestScheduledTaskSkills"
	text?: string
	/** The saved entry selected before opening a provider profile deletion dialog. */
	apiConfigurationDeleteId?: ProviderProfileSaveId
	taskId?: string
	/** Scope a composer lookup to the workspace draft during a task transition. */
	workspaceScope?: true
	/** Guard Stop and direct steering against a successor turn. */
	expectedTurnId?: string
	parentTaskId?: string
	/** Digest of the current host-owned design handoff for Implement plan. */
	planDigest?: string
	groupId?: string
	ticketTarget?: TicketTarget
	subagentTaskId?: string
	approvalId?: string
	changeSetId?: string
	approved?: boolean
	scheduledTaskId?: string
	scheduledTask?: CreateScheduledTaskPayload
	scheduledTaskUpdate?: UpdateScheduledTaskPayload
	scheduledTaskEditRequest?: ScheduledTaskEditRequest
	scheduledTaskSkillsRequest?: ScheduledTaskSkillsRequest
	taskReasoningUpdate?: z.infer<typeof taskReasoningUpdateSchema>
	taskApprovalModeUpdate?: TaskApprovalModeUpdate
	/** Draft composer choice captured when the first prompt creates a task. */
	taskApprovalMode?: ApprovalMode
	reasoningProfileId?: string
	reasoningPreference?: z.infer<typeof taskReasoningPreferenceSchema>
	editedMessageContent?: string
	tab?: "settings" | "history" | "mcp" | "modes" | "chat" | "scheduledTasks" | "about" | "worktrees"
	disabled?: boolean
	context?: string
	dataUri?: string
	askResponse?: AlphaAskResponse
	/** Transcript row answered by this ordinary user message, when it came from an async question card. */
	asyncUserInputMessageTs?: number
	/** Expected legacy blocking ask; a late response cannot answer a replacement ask. */
	askMessageTs?: number
	/** Highest managed activity sequence actually displayed by the human. */
	activitySequence?: number
	approvalRequestId?: string
	toolApprovalDecision?: ToolApprovalDecision
	apiConfiguration?: ProviderSettings
	images?: string[]
	bool?: boolean
	value?: number
	stepIndex?: number
	isLaunchAction?: boolean
	forceShow?: boolean
	commands?: string[]
	audioType?: AudioType
	serverName?: string
	projectPath?: string
	toolName?: string
	alwaysAllow?: boolean
	isEnabled?: boolean
	mode?: string
	promptMode?: string
	customPrompt?: PromptComponent
	dataUrls?: string[]
	/** Generic payload for webview messages that use `values` */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	values?: Record<string, any>
	query?: string
	setting?: string
	slug?: string
	modeConfig?: ModeConfig
	timeout?: number
	payload?: WebViewMessagePayload
	source?: "global" | "project" | "builtin"
	skillName?: string // For skill operations (createSkill, deleteSkill, moveSkill, openSkillFile)
	/** Discovered SKILL.md identity for openSkillFile, updateSkillModes, and deleteSkill. */
	skillPath?: string
	/** @deprecated Use skillModeSlugs instead */
	skillMode?: string // For skill operations (current mode restriction)
	/** @deprecated Use newSkillModeSlugs instead */
	newSkillMode?: string // For moveSkill (target mode)
	skillDescription?: string // For createSkill (skill description)
	/** Mode slugs for skill operations. undefined/empty = any mode */
	skillModeSlugs?: string[] // For skill operations (mode restrictions)
	/** Target mode slugs for updateSkillModes */
	newSkillModeSlugs?: string[] // For updateSkillModes (new mode restrictions)
	requestId?: string
	/** The workspace shown by the index control that initiated the operation. */
	codeIndexWorkspacePath?: string
	ids?: string[]
	terminalOperation?: "continue" | "abort"
	terminalOperationExecutionId?: string
	messageTs?: number
	restoreCheckpoint?: boolean
	messageAction?: "restart"
	historyPreviewCollapsed?: boolean
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	settings?: any
	url?: string // For openExternal
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	config?: Record<string, any> // Add config to the payload
	hasContent?: boolean // For checkRulesDirectoryResult
	checkOnly?: boolean // For deleteCustomMode check
	upsellId?: string // For dismissUpsell
	list?: string[] // For dismissedUpsells response
	codeIndexSettings?: {
		// Global state settings
		codebaseIndexEnabled: boolean
		codebaseIndexVectorStoreProvider?: "qdrant" | "lancedb"
		codebaseIndexLocalIndexPath?: string
		codebaseIndexQdrantUrl: string
		codebaseIndexEmbedderProvider: CodebaseIndexEmbedderProvider
		codebaseIndexEmbedderModelId: string
		codebaseIndexEmbedderModelDimension?: number
		codebaseIndexVertexProjectId?: string
		codebaseIndexVertexRegion?: string
		codebaseIndexVertexKeyFile?: string
		codebaseIndexSearchMaxResults?: number
		codebaseIndexSearchMinScore?: number
		codebaseIndexEmbeddingRateLimitEnabled?: boolean
		codebaseIndexEmbeddingRateLimitSeconds?: number

		codeIndexQdrantApiKey?: string
		codebaseIndexVertexJsonCredentials?: string
		codebaseIndexGeminiApiKey?: string
		codebaseIndexOpenAiApiKey?: string
		codebaseIndexOpenAiCompatibleApiKey?: string
		codebaseIndexOpenRouterApiKey?: string
		codebaseIndexBedrockApiKey?: string
		codebaseIndexOpenAiCompatibleBaseUrl?: string
		codebaseIndexBedrockRegion?: string
		codebaseIndexBedrockProfile?: string
	}
	updatedSettings?: AlphaCodeSettings
	settingsSave?: SettingsSaveRequest
	/** Task configuration applied via `createTask()`. */
	taskConfiguration?: AlphaCodeSettings
	// Worktree properties
	worktreePath?: string
	worktreeBranch?: string
	worktreeBaseBranch?: string
	worktreeCreateNewBranch?: boolean
	worktreeForce?: boolean
	worktreeNewWindow?: boolean
	worktreeIncludeContent?: string
}

export type WebviewMessage =
	| (Omit<WebviewMessageBase, "type" | "requestId"> & z.infer<typeof apiDraftSendResponseSchema>)
	| (Omit<WebviewMessageBase, "type" | "source"> & WebviewErrorMessage)
	| (Omit<WebviewMessageBase, "type"> & z.infer<typeof chatGptAuthActionSchema>)
	| (Omit<WebviewMessageBase, "type" | "taskId"> & z.infer<typeof forkChatRequestSchema>)
	| (Omit<WebviewMessageBase, "type"> & { type: "renameTask"; taskRenameRequest: TaskRenameRequest })
	| (Omit<WebviewMessageBase, "type" | "value"> & { type: "updateVSCodeSetting"; value?: number | boolean })
	| (Omit<WebviewMessageBase, "type" | "taskId" | "approvalRequestId" | "toolApprovalDecision"> & {
			type: "toolApprovalResponse"
			taskId: string
			approvalRequestId: string
			toolApprovalDecision: ToolApprovalDecision
	  })
	| (Omit<WebviewMessageBase, "type" | "taskApprovalModeUpdate"> & {
			type: "setTaskApprovalMode"
			taskApprovalModeUpdate: TaskApprovalModeUpdate
	  })
	| (Omit<WebviewMessageBase, "type" | "values" | "apiConfiguration"> & {
			type: "renameApiConfiguration"
			apiConfigurationRename: ProviderProfileRenameRequest
	  })
	| (Omit<WebviewMessageBase, "type" | "values"> & {
			type: "renameApiConfiguration"
			/** Older webviews identify the persisted profile by name; their edit buffer is ignored. */
			values: { oldName: string; newName: string }
			apiConfigurationRename?: never
	  })
	| (Omit<WebviewMessageBase, "type" | "apiConfiguration"> & {
			type: "upsertApiConfiguration"
			requestId: string
			/** Resolve the saved name by ID inside the host's configuration queue. */
			apiConfigurationId: ProviderProfileSaveId
			/** Content version captured with the local settings edit buffer. */
			apiConfigurationExpectedVersion?: string
			apiConfiguration: ProviderSettings
	  })
	| (Omit<WebviewMessageBase, "type" | "requestId"> & {
			type: "upsertApiConfiguration"
			/** Initial setup is acknowledged, but cannot replace an existing saved identity by name. */
			apiConfigurationId?: never
			requestId: string
			/** Opt in to versioned creation receipts; older webviews use strict result readers. */
			apiConfigurationReturnVersion?: true
			text: string
			apiConfiguration: ProviderSettings
	  })
	| (Omit<WebviewMessageBase, "type" | "requestId"> & {
			type: "upsertApiConfiguration"
			/** Creation and historical webviews retain the name-based contract. */
			apiConfigurationId?: never
			apiConfigurationCreateOnly?: true
			requestId?: never
	  })
	| (Omit<WebviewMessageBase, "type"> & { type: "queueMessage"; clientSubmittedAt?: number })
	| (Omit<WebviewMessageBase, "type" | "taskId" | "requestId" | "text" | "images"> &
			z.infer<typeof sendAndSteerMessageSchema> & { clientSubmittedAt?: number })
	| (Omit<WebviewMessageBase, "type" | "taskId" | "requestId" | "text" | "images"> &
			z.infer<typeof steerNextQueuedMessageSchema>)
	| (Omit<WebviewMessageBase, "type"> & { type: "webviewUiReady"; durationMs: number })
	| (Omit<WebviewMessageBase, "type"> & z.infer<typeof webviewFocusChangedMessageSchema>)
	| (Omit<WebviewMessageBase, "type"> & z.infer<typeof worktreeDraftDecisionSchema>)
	| (Omit<WebviewMessageBase, "type"> & {
			type: Exclude<
				WebviewMessageBase["type"],
				| "updateVSCodeSetting"
				| "renameTask"
				| "webviewUiReady"
				| "webviewFocusChanged"
				| "webviewError"
				| "queueMessage"
				| "sendAndSteer"
				| "steerNextQueuedMessage"
				| "toolApprovalResponse"
				| "setTaskApprovalMode"
				| "renameApiConfiguration"
				| "upsertApiConfiguration"
			>
	  })

export const checkoutDiffPayloadSchema = z.object({
	ts: z.number().optional(),
	previousCommitHash: z.string().optional(),
	commitHash: z.string(),
	mode: z.enum(["full", "checkpoint", "from-init", "to-current"]),
})

export type CheckpointDiffPayload = z.infer<typeof checkoutDiffPayloadSchema>

export const checkoutRestorePayloadSchema = z.object({
	ts: z.number(),
	commitHash: z.string(),
	mode: z.enum(["preview", "restore"]),
})

export type CheckpointRestorePayload = z.infer<typeof checkoutRestorePayloadSchema>

export interface IndexingStatusPayload {
	state: "Standby" | "Indexing" | "Indexed" | "Error" | "Stopping"
	message: string
}

export interface IndexClearedPayload {
	success: boolean
	error?: string
}

export type WebViewMessagePayload =
	| CheckpointDiffPayload
	| CheckpointRestorePayload
	| IndexingStatusPayload
	| IndexClearedPayload
	| UpdateTodoListPayload
	| EditQueuedMessagePayload
	| ReorderQueuedMessagePayload
	| OpenDiffPayload
	| OpenDiffPatchPayload

export interface OpenDiffFile {
	path: string
	originalContent: string
	finalContent: string
}

export interface OpenDiffPayload {
	title?: string
	files: OpenDiffFile[]
}

export interface OpenDiffPatchPayload {
	title?: string
	patch: { path: string; content: string }
}

export const openDiffPayloadSchema = z.union([
	z.object({
		title: z.string().max(256).optional(),
		files: z
			.array(
				z.object({
					path: z.string().min(1).max(4_096),
					originalContent: z.string(),
					finalContent: z.string(),
				}),
			)
			.min(1)
			.max(128),
	}),
	z.object({
		title: z.string().max(256).optional(),
		patch: z.object({ path: z.string().min(1).max(4_096), content: z.string() }),
	}),
])
export interface IndexingStatus {
	systemStatus: string
	message?: string
	processedItems: number
	totalItems: number
	currentItemUnit?: string
	workspacePath?: string
	workspaceEnabled?: boolean
	autoEnableDefault?: boolean
}

export interface IndexingStatusUpdateMessage {
	type: "indexingStatusUpdate"
	codeIndexWorkspaceSelected?: boolean
	values: IndexingStatus
}

export interface LanguageModelChatSelector {
	vendor?: string
	family?: string
	version?: string
	id?: string
}

export interface AlphaSayTool {
	ticketActivity?: TicketActivity
	goalActivity?: import("./goal-tool-approval.js").GoalToolApproval
	tool:
		| "editedExistingFile"
		| "appliedDiff"
		| "newFileCreated"
		| "codebaseSearch"
		| "readFile"
		| "readCommandOutput"
		| "listFilesTopLevel"
		| "listFilesRecursive"
		| "searchFiles"
		| "switchMode"
		| "newTask"
		| "delegateTask"
		| "spawnAgent"
		| "agentLifecycle"
		| "finishTask"
		| "generateImage"
		| "imageGenerated"
		| "runSlashCommand" // Historical transcripts only; no executable tool.
		| "ticket"
		| "goal"
		| "memory"
		| "updateTodoList"
		| "skill"
		| "browserAction"
	path?: string
	// For readCommandOutput
	readStart?: number
	readEnd?: number
	totalBytes?: number
	searchPattern?: string
	matchCount?: number
	diff?: string
	content?: string
	// Original file content before first edit (for merged diff display in FileChangesPanel)
	originalContent?: string
	// Final file content captured when an edit was approved, for historical diff views
	finalContent?: string
	// Unified diff statistics computed by the extension
	diffStats?: { added: number; removed: number }
	regex?: string
	filePattern?: string
	outputMode?: SearchFilesOutputMode
	literal?: boolean
	searchStatus?: "success" | "error"
	mode?: string
	reason?: string
	isOutsideWorkspace?: boolean
	isProtected?: boolean
	additionalFileCount?: number // Number of additional files in the same read_file request
	lineNumber?: number
	startLine?: number // Starting line for read_file operations (for navigation on click)
	query?: string
	batchFiles?: Array<{
		path: string
		lineSnippet: string
		isOutsideWorkspace?: boolean
		key: string
		content?: string
	}>
	batchSearches?: SearchFilesQueryResult[]
	batchDiffs?: Array<{
		path: string
		changeCount: number
		key: string
		content: string
		// Per-file unified diff statistics computed by the extension
		diffStats?: { added: number; removed: number }
		// Preserve captured contents when consecutive edit messages are grouped for display.
		originalContent?: string
		finalContent?: string
		diffs?: Array<{
			content: string
			startLine?: number
		}>
	}>
	batchDirs?: Array<{
		path: string
		recursive: boolean
		isOutsideWorkspace?: boolean
		key: string
	}>
	question?: string
	imageData?: string // Base64 encoded image data for generated images
	// Historical command rows and skill invocation metadata
	command?: string
	args?: string
	source?: string
	description?: string
	// Properties for skill tool
	skill?: string
	// Properties for VS Code integrated-browser tools
	action?: BrowserToolName
	status?: "running" | "completed" | "error" | "cancelled"
	pageId?: string
	url?: string
	element?: string
	code?: string
	// Properties for non-interactive managed-agent lifecycle status rows
	agentAction?: "list_agents" | "wait_agent"
	lifecycleStatus?: "running" | "completed" | "error"
	agentCount?: number
	mailboxUnreadCount?: number
	eventCount?: number
	timedOut?: boolean
	alreadyDelivered?: boolean
	cancelled?: boolean
	noActiveAgents?: boolean
}

export interface AlphaAskUseMcpServer {
	serverName: string
	type: "use_mcp_tool" | "access_mcp_resource"
	/** Captured MCP server scope, when the caller knows it. Older approval payloads omit this field. */
	source?: "global" | "project"
	projectPath?: string
	toolName?: string
	annotations?: McpToolAnnotations
	arguments?: string
	uri?: string
	response?: string
}

export interface AlphaApiReqInfo {
	request?: string
	tokensIn?: number
	tokensOut?: number
	cacheWrites?: number
	cacheReads?: number
	cost?: number
	cancelReason?: AlphaApiReqCancelReason
	/** Durable incoming-chat receipt identifying a peer-requested cancellation. */
	agentStopMessageId?: string
	streamingFailedMessage?: string
	apiProtocol?: "anthropic" | "openai"
}

export type AlphaApiReqCancelReason = "streaming_failed" | "user_cancelled"
