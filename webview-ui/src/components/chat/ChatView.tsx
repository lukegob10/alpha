import React, {
	forwardRef,
	memo,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react"
import { useDeepCompareEffect, useEvent } from "react-use"
import useSound from "use-sound"
import { LRUCache } from "lru-cache"

import { getCostBreakdownIfNeeded } from "@src/utils/costFormatting"

import type {
	AlphaAsk,
	AlphaMessage,
	RequestUserInputAnswerMap,
	ToolApprovalDecision,
	ToolApprovalPrompt,
	ExtensionMessage,
	NativeChatInputTarget,
	AudioType,
	QueuedMessage,
	ApprovalMode,
} from "@alpha-code/types"
import {
	getTaskDisplayName,
	isIndependentChat,
	isRetiredProvider,
	taskDisplayNameSchema,
	TaskLifecycleState,
} from "@alpha-code/types"

import { findLast } from "@alpha/array"
import { planModeSlug } from "@alpha/modes"
import { parsePlanModeCommand } from "@alpha/plan-mode"
import { SuggestionItem } from "@alpha-code/types"
import { combineApiRequests } from "@alpha/combineApiRequests"
import { combineCommandSequences } from "@alpha/combineCommandSequences"
import { getApiMetrics } from "@alpha/getApiMetrics"
import { getLatestTodo } from "@alpha/todo"

import { vscode } from "@src/utils/vscode"
import { cn } from "@src/lib/utils"
import { normalizeUserFacingSuggestionMode } from "@src/utils/modePresentation"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { projectLegacyLiveTaskMetadata } from "@src/context/agentLifecycleState"
import { useSelectedModel } from "@src/components/ui/hooks/useSelectedModel"
import AlphaHero from "@src/components/welcome/AlphaHero"
import { StandardTooltip, Button } from "@src/components/ui"

import HistoryPreview from "../history/HistoryPreview"
import ChatHistorySwitcher from "../history/ChatHistorySwitcher"
import ChatToolbar from "./ChatToolbar"
import { chatToolbarActions } from "./chatToolbarActions"
import { parseForkChatCommand } from "./forkChatCommand"
import { SubagentDock } from "./SubagentDock"
import { CrossTaskPanel } from "./CrossTaskPanel"
import Announcement from "./Announcement"
import ChatRow, { type ChatRowDisclosureFacet, type ChatRowDisclosureState, type ChatRowEnvironment } from "./ChatRow"
import WarningRow from "./WarningRow"
import { InProgressRow } from "./context-management/InProgressRow"
import { ChatTextArea } from "./ChatTextArea"
import TaskHeader, { type TaskHeaderProps } from "./TaskHeader"
import { CheckpointWarning } from "./CheckpointWarning"
import { QueuedMessages } from "./QueuedMessages"
import { WorktreeSelector } from "./WorktreeSelector"
import FileChangesPanel from "./FileChangesPanel"
import { ActivityTraceToggle, CommandWaitLabel } from "./ActivityTraceToggle"
import { getActionActivity, getCompletedTurnActivity, type ActionActivity } from "./actionActivity"
import { fileChangeTurnsFromMessages, type FileChangeTurn } from "./utils/fileChangesFromMessages"
import { getToolPresentation } from "./utils/toolPresentation"
import { useProgressiveTranscript } from "./hooks/useProgressiveTranscript"
import { useTaskComposer, type ComposerSubmission } from "./hooks/useTaskComposer"
import {
	CHAT_BOTTOM_EPSILON_PX,
	CHAT_USER_RELEASE_DISTANCE_PX,
	useChatScrollController,
	type ChatScrollReleaseReason,
} from "@src/hooks/useChatScrollController"

export interface ChatViewProps {
	historyFocusRequest?: number
	isHidden: boolean
	showAnnouncement: boolean
	hideAnnouncement: () => void
}

export interface ChatViewRef {
	acceptInput: (target: NativeChatInputTarget) => void
	pressButton: (button: "primaryButtonClick" | "secondaryButtonClick", target: NativeChatInputTarget) => void
	sendAndSteer: (taskId?: string) => void
	steerNextQueuedMessage: (taskId: string, expectedTurnId: string) => void
	startNewChat: () => void
}

export const MAX_IMAGES_PER_MESSAGE = 20 // This is the Anthropic limit.

const messageResponseAskTypes = new Set<AlphaAsk>([
	"followup",
	"completion_result",
	"resume_task",
	"resume_completed_task",
	"mistake_limit_reached",
	"api_req_failed",
])
const completedTaskResponseAskTypes = new Set<AlphaAsk>(["completion_result", "resume_completed_task"])
const approvalAskTypes = new Set<AlphaAsk>(["tool", "command", "use_mcp_server"])
const MODEL_RESPONSE_DELAY_MS = 30_000
const MAX_PENDING_HOST_SENDS = 16
const EMPTY_CHAT_MESSAGES: AlphaMessage[] = []
const MAX_DISCLOSURE_TASKS = 16
const MAX_DISCLOSURES_PER_KIND = 2_048

type PendingHostSend = { taskId: string; text: string; images: string[] }

interface TranscriptDisclosureState {
	rows: Record<number, boolean>
	facets: Record<number, ChatRowDisclosureState>
	traces: Record<string, boolean>
}

const emptyTranscriptDisclosure: TranscriptDisclosureState = { rows: {}, facets: {}, traces: {} }
const traceDisclosureKey = (trace: Pick<ActionActivity, "id" | "kind">) =>
	`${trace.kind === "worked" ? "turn" : "action"}:${trace.id}`
const boundedDisclosureEntries = <T,>(entries: Record<string, T>): Record<string, T> =>
	Object.fromEntries(Object.entries(entries).slice(-MAX_DISCLOSURES_PER_KIND))
const activityRowId = (taskKey: string | undefined, messageTs: number, parent = false) =>
	`${parent ? "turn" : "action"}-row-${encodeURIComponent(taskKey ?? "draft")}-${messageTs}`

const isCompletedTaskResponseAsk = (ask: AlphaAsk | undefined) => Boolean(ask && completedTaskResponseAskTypes.has(ask))

const getCurrentInputBoundary = (messages: AlphaMessage[]) =>
	messages.findLast(
		(message) =>
			message.type === "ask" ||
			(message.type === "say" && (message.say === "api_req_started" || message.say === "user_feedback")),
	)

/**
 * Recognizes an explicit user request to run context condensation without
 * treating ordinary requests that merely mention context as commands.
 */
export const isContextCondensationRequest = (text: string): boolean =>
	/^(?:(?:please|can you|could you|would you)\s+)?(?:compact|condense)\s+(?:(?:the|this)\s+)?(?:context|conversation|chat|thread)\s*[.!?]*$/i.test(
		text.trim(),
	)

function useStableConversationPromptMessages(messages: AlphaMessage[]): AlphaMessage[] {
	const cached = useRef<AlphaMessage[]>([])
	return useMemo(() => {
		const prompts = messages.filter(
			(message) => message.type === "say" && message.say === "user_feedback" && message.text?.trim(),
		)
		// The composer consumes prompt text only. Assistant streaming must not reset
		// its navigation, and typing must not rebuild a key from the entire history.
		if (
			prompts.length === cached.current.length &&
			prompts.every(
				(message, index) =>
					message === cached.current[index] ||
					(message.ts === cached.current[index].ts && message.text === cached.current[index].text),
			)
		) {
			return cached.current
		}
		cached.current = prompts
		return prompts
	}, [messages])
}

interface ChatTranscriptRowsProps {
	promptActionsDisabled: boolean
	isHidden: boolean
	transcriptTaskKey: string | undefined
	transcriptStartIndex: number
	hasOlderTranscript: boolean
	task: AlphaMessage
	expandedRows: Record<number, boolean>
	isTurnActive: boolean
	commandWaitStartedAt?: number
	chatRowEnvironment: ChatRowEnvironment
	toggleRowExpansion: (ts: number) => void
	renderedGroupedMessages: AlphaMessage[]
	actionActivity: Map<number, ActionActivity>
	completedTurnActivity: Map<number, ActionActivity>
	expandedTraces: Record<string, boolean>
	fileChangeTurnsByEndIndex: Map<number, FileChangeTurn>
	itemContent: (index: number, message: AlphaMessage) => React.ReactNode
	loadOlderTranscript: () => void
	loadAllTranscript: () => void
	releaseFollow: (reason: ChatScrollReleaseReason) => void
	preserveReadingAnchor: (update: () => void) => void
	setTraceExpanded: (id: number | string, expanded: boolean, kind: ActionActivity["kind"]) => void
	handleFileChangesExpandedChange: () => void
	loadOlderLabel: string
	loadAllLabel: string
}

const ChatTranscriptRows = memo(function ChatTranscriptRows({
	promptActionsDisabled,
	isHidden,
	transcriptTaskKey,
	transcriptStartIndex,
	hasOlderTranscript,
	task,
	expandedRows,
	isTurnActive,
	commandWaitStartedAt,
	chatRowEnvironment,
	toggleRowExpansion,
	renderedGroupedMessages,
	actionActivity,
	completedTurnActivity,
	expandedTraces,
	fileChangeTurnsByEndIndex,
	itemContent,
	loadOlderTranscript,
	loadAllTranscript,
	releaseFollow,
	preserveReadingAnchor,
	setTraceExpanded,
	handleFileChangesExpandedChange,
	loadOlderLabel,
	loadAllLabel,
}: ChatTranscriptRowsProps) {
	if (isHidden) {
		return null
	}
	const lastRenderedMessageIndex = transcriptStartIndex + renderedGroupedMessages.length - 1
	const activeCommandWait = isTurnActive ? commandWaitStartedAt : undefined
	const commandWaitTrace =
		activeCommandWait !== undefined && !completedTurnActivity.has(lastRenderedMessageIndex)
			? actionActivity.get(lastRenderedMessageIndex)
			: undefined
	const firstTraceIndices = new Map<string, number>()
	const traceControls = new Map<string, string[]>()
	for (let localIndex = 0; localIndex < renderedGroupedMessages.length; localIndex++) {
		const index = transcriptStartIndex + localIndex
		for (const trace of [completedTurnActivity.get(index), actionActivity.get(index)]) {
			if (!trace) continue
			const key = traceDisclosureKey(trace)
			if (!firstTraceIndices.has(key)) firstTraceIndices.set(key, index)
			const controls = traceControls.get(key) ?? []
			controls.push(
				activityRowId(transcriptTaskKey, renderedGroupedMessages[localIndex].ts, trace.kind === "worked"),
			)
			traceControls.set(key, controls)
		}
	}

	return (
		<>
			{/* Keep the prompt outside assistant activity groups and prepend it with the oldest rows. */}
			{transcriptStartIndex === 0 && (
				<div data-chat-prompt-ts={task.ts}>
					<ChatRow
						message={task}
						isTaskPrompt
						environment={chatRowEnvironment}
						isExpanded={expandedRows[task.ts] || false}
						isLast={false}
						isStreaming={false}
						messageActionsDisabled={isTurnActive || promptActionsDisabled}
						onToggleExpand={toggleRowExpansion}
					/>
				</div>
			)}
			{hasOlderTranscript && (
				<div className="flex flex-wrap justify-center gap-2 px-[15px] py-2">
					<Button
						variant="secondary"
						size="sm"
						data-testid="chat-load-older"
						onClick={() => {
							releaseFollow("load-older")
							preserveReadingAnchor(loadOlderTranscript)
						}}>
						{loadOlderLabel}
					</Button>
					<Button
						variant="secondary"
						size="sm"
						data-testid="chat-load-all"
						onClick={() => {
							releaseFollow("load-older")
							preserveReadingAnchor(loadAllTranscript)
						}}>
						{loadAllLabel}
					</Button>
				</div>
			)}
			{renderedGroupedMessages.flatMap((message, localIndex) => {
				const index = transcriptStartIndex + localIndex
				const parentTrace = completedTurnActivity.get(index)
				const parentExpanded = parentTrace ? Boolean(expandedTraces[traceDisclosureKey(parentTrace)]) : true
				const trace = actionActivity.get(index)
				const traceExpanded = trace ? Boolean(expandedTraces[traceDisclosureKey(trace)]) : false
				const fileChangeTurn = fileChangeTurnsByEndIndex.get(index)
				const renderTraceToggle = (activity: ActionActivity, expanded: boolean) => (
					<ActivityTraceToggle
						traceId={traceDisclosureKey(activity)}
						kind={activity.kind}
						count={activity.count}
						durationMs={activity.durationMs}
						active={isTurnActive && !parentTrace && activity.endIndex === lastRenderedMessageIndex}
						commandWaitStartedAt={activity === commandWaitTrace ? activeCommandWait : undefined}
						expanded={expanded}
						controls={traceControls.get(traceDisclosureKey(activity))?.join(" ") ?? ""}
						onToggle={() => {
							releaseFollow("row-expansion")
							setTraceExpanded(activity.id, !expanded, activity.kind)
						}}
					/>
				)
				const row = (
					<div key={`${transcriptTaskKey}:${message.ts}`} data-chat-message-ts={message.ts}>
						{parentTrace &&
							index === firstTraceIndices.get(traceDisclosureKey(parentTrace)) &&
							renderTraceToggle(parentTrace, parentExpanded)}
						<div id={activityRowId(transcriptTaskKey, message.ts, true)} hidden={!parentExpanded}>
							{parentExpanded &&
								trace &&
								index === firstTraceIndices.get(traceDisclosureKey(trace)) &&
								renderTraceToggle(trace, traceExpanded)}
							{/* Completed work unmounts; live actions retain stream listeners behind their disclosure. */}
							<div
								id={activityRowId(transcriptTaskKey, message.ts)}
								hidden={Boolean(trace) && !traceExpanded}
								data-chat-message-index={index}
								data-testid={`chat-message-${index}`}>
								{parentExpanded &&
									(!trace || traceExpanded || (isTurnActive && !parentTrace)) &&
									itemContent(index, message)}
							</div>
						</div>
					</div>
				)
				// Keep turn panels as keyed siblings: the turn's last message moves as output arrives.
				return fileChangeTurn
					? [
							row,
							<FileChangesPanel
								key={`file-changes:${transcriptTaskKey}:${fileChangeTurn.key}`}
								alphaMessages={fileChangeTurn.messages}
								taskId={fileChangeTurn.key}
								onExpandedChange={handleFileChangesExpandedChange}
							/>,
						]
					: [row]
			})}
			{activeCommandWait !== undefined && !commandWaitTrace && (
				<div role="status" className="mx-[15px] my-1 py-1.5 text-sm text-vscode-descriptionForeground">
					<CommandWaitLabel startedAt={activeCommandWait} />
				</div>
			)}
		</>
	)
})

const ChatViewComponent: React.ForwardRefRenderFunction<ChatViewRef, ChatViewProps> = (
	{ isHidden, showAnnouncement, hideAnnouncement, historyFocusRequest = 0 },
	ref,
) => {
	const [dismissedHistoryRequest, setDismissedHistoryRequest] = useState(0)
	const [isHistoryExpanded, setIsHistoryExpanded] = useState(false)
	const showChatsPanel = isHistoryExpanded || historyFocusRequest > dismissedHistoryRequest

	const [audioBaseUri] = useState(() => {
		return (window as unknown as { AUDIO_BASE_URI?: string }).AUDIO_BASE_URI || ""
	})

	const { t } = useAppTranslation()
	const modeShortcutText = "Shift + Tab"

	const extensionState = useExtensionState()
	const {
		alphaMessages: messages,
		currentTaskId,
		currentView,
		currentTaskItem,
		currentTaskTodos,
		taskHistory,
		apiConfiguration,
		mode,
		soundEnabled,
		soundVolume,
		autoSteer = false,
		messageQueue = [],
		liveTasksById,
		agentLifecycleSnapshots,
		agentLifecycleDegraded,
		managedAgentTree,
		showWorktreesInHomeScreen,
		mcpServers,
		alwaysAllowMcp,
		currentCheckpoint,
		reasoningBlockCollapsed,
		setMode,
		getCachedTranscriptRevision,
	} = extensionState
	// Show a WarningRow when the user sends a message with a retired provider.
	const [showRetiredProviderWarning, setShowRetiredProviderWarning] = useState(false)

	// When the provider changes, clear the retired-provider warning.
	const providerName = apiConfiguration?.apiProvider
	useEffect(() => {
		setShowRetiredProviderWarning(false)
	}, [providerName])

	const [isBlankTaskView, setIsBlankTaskView] = useState(false)
	const [draftApprovalMode, setDraftApprovalMode] = useState<ApprovalMode | undefined>()
	const blankTaskSourceIdRef = useRef<string | undefined>(undefined)
	const supersededDraftIdRef = useRef<string | undefined>(undefined)
	const hasSeenProviderDraftRef = useRef(false)
	const lastFocusedTaskIdRef = useRef<string | undefined>(currentTaskId)
	const isProviderDraftView = currentView?.type === "newTaskDraft" && !currentTaskId && messages.length === 0
	const isDraftView = isBlankTaskView || isProviderDraftView
	const draftTaskApprovalMode = isDraftView ? draftApprovalMode : undefined
	const previousDraftViewRef = useRef(isDraftView)
	useEffect(() => {
		if (previousDraftViewRef.current === isDraftView) return
		previousDraftViewRef.current = isDraftView
		setDraftApprovalMode(undefined)
	}, [isDraftView])
	const readingMessages = isDraftView ? EMPTY_CHAT_MESSAGES : messages
	// A cached final answer can paint before the host has reconstructed its input boundary.
	const isReadPreview = !isDraftView && extensionState.alphaMessagesPreview === true
	const activeMessages = isReadPreview ? EMPTY_CHAT_MESSAGES : readingMessages
	const conversationPromptMessages = useStableConversationPromptMessages(activeMessages)
	const projectedMessageQueue = useMemo(() => (isDraftView ? [] : messageQueue), [isDraftView, messageQueue])
	const visibleCurrentTaskId = isDraftView ? undefined : currentTaskId
	const [requestedChatId, setRequestedChatId] = useState<string>()
	const switchingChats = requestedChatId !== undefined && requestedChatId !== visibleCurrentTaskId
	const isTaskTranscriptPending = switchingChats || (Boolean(visibleCurrentTaskId) && activeMessages.length === 0)
	useEffect(() => {
		if (requestedChatId && requestedChatId === visibleCurrentTaskId) setRequestedChatId(undefined)
	}, [requestedChatId, visibleCurrentTaskId])
	const visibleLiveTask = visibleCurrentTaskId ? liveTasksById?.[visibleCurrentTaskId] : undefined
	const hasHostLifecycleMetadata = visibleLiveTask?.hasPendingToolCalls !== undefined
	const visibleTurnId = hasHostLifecycleMetadata
		? visibleLiveTask?.turnId
		: visibleCurrentTaskId
			? agentLifecycleSnapshots?.[visibleCurrentTaskId]?.turnId
			: undefined
	const visibleTaskPayload = useMemo(
		() => (visibleCurrentTaskId ? { taskId: visibleCurrentTaskId } : {}),
		[visibleCurrentTaskId],
	)
	const latestHistoryOpenRequest = useRef<{ taskId: string; requestId: string }>()
	const openTaskWithCache = useCallback(
		(taskId: string, requestId?: string) => {
			// Explicitly reopening the loaded chat supersedes the local home overlay,
			// even when its draft snapshot has not arrived from the host yet.
			if (taskId === currentTaskId) {
				setIsBlankTaskView(false)
				isBlankTaskPendingRef.current = false
			}
			const cachedTranscriptRevision = getCachedTranscriptRevision(taskId)
			setRequestedChatId(taskId)
			latestHistoryOpenRequest.current = requestId === undefined ? undefined : { taskId, requestId }
			vscode.postMessage({
				type: "showTaskWithId",
				text: taskId,
				...(requestId === undefined ? {} : { requestId }),
				...(cachedTranscriptRevision === undefined ? {} : { values: { cachedTranscriptRevision } }),
			})
		},
		[currentTaskId, getCachedTranscriptRevision],
	)
	const isVisibleTaskLifecycleDegraded = Boolean(
		visibleCurrentTaskId && agentLifecycleDegraded?.[visibleCurrentTaskId]?.degraded,
	)
	const legacyVisibleLiveTask =
		visibleCurrentTaskId && isVisibleTaskLifecycleDegraded && !hasHostLifecycleMetadata
			? projectLegacyLiveTaskMetadata(extensionState, visibleCurrentTaskId, visibleLiveTask)
			: undefined
	const effectiveVisibleLiveTask = legacyVisibleLiveTask ?? visibleLiveTask
	const isVisibleTaskCompleted = effectiveVisibleLiveTask?.lifecycle === TaskLifecycleState.Completed
	const visibleCurrentTaskItem = isDraftView ? undefined : currentTaskItem
	const isManagedSubagent = visibleCurrentTaskItem?.taskKind === "subagent"
	const canForkChat = Boolean(
		visibleCurrentTaskId &&
			visibleCurrentTaskItem?.id === visibleCurrentTaskId &&
			isIndependentChat(visibleCurrentTaskItem) &&
			!isTaskTranscriptPending,
	)
	const canShowCrossTaskPanel = Boolean(
		visibleCurrentTaskId &&
			!visibleCurrentTaskItem?.parentTaskId &&
			!visibleCurrentTaskItem?.orchestrationParentTaskId &&
			!visibleLiveTask?.orchestrationParentTaskId &&
			!isManagedSubagent,
	)
	const managedAgentGroups = useMemo(
		() => activeMessages.flatMap((message) => (message.subagentGroup ? [message.subagentGroup] : [])),
		[activeMessages],
	)
	const managedAgentTreeProjection =
		managedAgentTree !== undefined &&
		managedAgentTree.rootTaskId === visibleCurrentTaskId &&
		managedAgentTree.nodes.length > 1
			? managedAgentTree
			: undefined
	const showManagedAgentTree =
		!isManagedSubagent &&
		Boolean(visibleCurrentTaskId) &&
		(Boolean(managedAgentTreeProjection) || managedAgentGroups.length > 0)
	const visibleCurrentTaskTodos = useMemo(
		() => (isDraftView ? [] : currentTaskTodos),
		[isDraftView, currentTaskTodos],
	)
	const messagesRef = useRef(activeMessages)
	const isBlankTaskPendingRef = useRef(false)
	const pendingHostSendsRef = useRef<PendingHostSend[]>([])
	const getAlphaMessages = useCallback(() => messagesRef.current, [])

	// Interaction routing must observe the transcript that committed with the
	// visible row, before passive ask-control effects can update their state.
	useLayoutEffect(() => {
		messagesRef.current = activeMessages
	}, [activeMessages])

	useEffect(() => {
		if (currentTaskId) {
			lastFocusedTaskIdRef.current = currentTaskId
		}
	}, [currentTaskId])

	useEffect(() => {
		if (currentView?.type === "newTaskDraft") {
			hasSeenProviderDraftRef.current = true
		}

		if (!isBlankTaskView) {
			return
		}

		const providerSelectedTask =
			currentView?.type === "task" &&
			currentTaskId &&
			(hasSeenProviderDraftRef.current || currentTaskId !== blankTaskSourceIdRef.current)
		const legacySelectedDifferentTask =
			!currentView && currentTaskId && currentTaskId !== blankTaskSourceIdRef.current

		if (providerSelectedTask || legacySelectedDifferentTask) {
			setIsBlankTaskView(false)
			isBlankTaskPendingRef.current = false
		}
	}, [currentTaskId, currentView, isBlankTaskView, messages.length])

	const latestTodos = useMemo(() => {
		// First check if we have initial todos from the state (for new subtasks)
		if (visibleCurrentTaskTodos && visibleCurrentTaskTodos.length > 0) {
			// Check if there are any todo updates in messages
			const messageBasedTodos = getLatestTodo(activeMessages)
			// If there are message-based todos, they take precedence (user has updated them)
			if (messageBasedTodos && messageBasedTodos.length > 0) {
				return messageBasedTodos
			}
			// Otherwise use the initial todos from state
			return visibleCurrentTaskTodos
		}
		// Fall back to extracting from messages
		return getLatestTodo(activeMessages)
	}, [activeMessages, visibleCurrentTaskTodos])

	const {
		inputValue,
		setInputValue,
		selectedImages,
		setSelectedImages,
		editingQueuedMessage,
		setEditingQueuedMessage,
		pendingQueueRequest,
		setPendingQueueRequest,
		pendingSteerRequest,
		setPendingSteerRequest,
		pendingEditRequest,
		setPendingEditRequest,
		pendingResumeRequest,
		setPendingResumeRequest,
		pendingAskRequests,
		setPendingAskRequests,
		chatCommandError,
		setChatCommandError,
		getTaskDraft,
		updateTaskDraft,
	} = useTaskComposer(visibleCurrentTaskId)
	const restoreHistoryDraft = useCallback(
		(taskId: string | undefined, recalledPrompt: string, originalDraft: string) => {
			updateTaskDraft(taskId, (draft) =>
				draft.inputValue === recalledPrompt ? { ...draft, inputValue: originalDraft } : draft,
			)
		},
		[updateTaskDraft],
	)
	const newTaskSubmission = getTaskDraft(undefined).pendingNewTaskRequest
	const visibleNewTaskSubmission =
		newTaskSubmission && (!visibleCurrentTaskId || visibleCurrentTaskId === newTaskSubmission.taskId)
			? newTaskSubmission
			: undefined
	// This is a presentation receipt until the host publishes the task's durable
	// first message. It never supplies lifecycle or execution authority.
	const task = useMemo<AlphaMessage | undefined>(() => {
		if (readingMessages[0]) return readingMessages[0]
		if (visibleNewTaskSubmission) {
			return {
				ts: visibleNewTaskSubmission.clientSubmittedAt ?? 0,
				type: "say",
				say: "text",
				text: visibleNewTaskSubmission.text,
				images: visibleNewTaskSubmission.images,
			}
		}
		return visibleCurrentTaskId
			? {
					ts: visibleCurrentTaskItem?.ts ?? 0,
					type: "say",
					say: "text",
					text: visibleCurrentTaskItem?.task ?? "",
				}
			: undefined
	}, [
		readingMessages,
		visibleNewTaskSubmission,
		visibleCurrentTaskId,
		visibleCurrentTaskItem?.ts,
		visibleCurrentTaskItem?.task,
	])
	useLayoutEffect(() => {
		if (!newTaskSubmission || visibleCurrentTaskId !== newTaskSubmission.taskId || activeMessages.length === 0)
			return
		if (activeMessages[0]?.say === "error") return
		updateTaskDraft(undefined, (draft) =>
			draft.pendingNewTaskRequest?.requestId === newTaskSubmission.requestId
				? { ...draft, pendingNewTaskRequest: null }
				: draft,
		)
	}, [newTaskSubmission, visibleCurrentTaskId, activeMessages, updateTaskDraft])
	const isPreparingFirstRequest =
		Boolean(visibleNewTaskSubmission) ||
		Boolean(
			visibleCurrentTaskId &&
				// An empty selection or read preview has no evidence of a new request.
				activeMessages.length === 1 &&
				!effectiveVisibleLiveTask?.isStreaming &&
				(effectiveVisibleLiveTask?.lifecycle === TaskLifecycleState.Initializing ||
					effectiveVisibleLiveTask?.lifecycle === TaskLifecycleState.Running) &&
				!activeMessages.some(
					(message) => message.type === "ask" || message.say === "api_req_started" || message.say === "error",
				),
		)
	const [answeredAsyncUserInputTs, setAnsweredAsyncUserInputTs] = useState<Set<string>>(() => new Set())
	const pendingAsyncUserInputTs = useMemo(
		() =>
			new Set(
				[pendingQueueRequest, pendingResumeRequest, ...pendingAskRequests].flatMap((submission) =>
					submission?.asyncUserInputMessageTs === undefined ? [] : [submission.asyncUserInputMessageTs],
				),
			),
		[pendingQueueRequest, pendingResumeRequest, pendingAskRequests],
	)
	const transcriptQueuedMessageIds = useMemo(
		() => new Set(activeMessages.flatMap((message) => message.queuedMessageIds ?? [])),
		[activeMessages],
	)
	// A completed-chat submission is already the next user message. Its durable
	// queue receipt protects delivery but should not move it into the queue UI.
	const visibleMessageQueue = useMemo(
		() =>
			projectedMessageQueue.filter(
				(message) =>
					message.id !== pendingResumeRequest?.requestId &&
					!(message.deliveryState === "delivering" && transcriptQueuedMessageIds.has(message.id)),
			),
		[projectedMessageQueue, pendingResumeRequest?.requestId, transcriptQueuedMessageIds],
	)
	const pendingResumeMessage = useMemo<AlphaMessage | undefined>(
		() =>
			pendingResumeRequest && !transcriptQueuedMessageIds.has(pendingResumeRequest.requestId)
				? {
						type: "say",
						say: "user_feedback",
						ts: pendingResumeRequest.clientSubmittedAt ?? 0,
						text: pendingResumeRequest.text,
						images: pendingResumeRequest.images,
						queuedMessageIds: [pendingResumeRequest.requestId],
					}
				: undefined,
		[pendingResumeRequest, transcriptQueuedMessageIds],
	)
	const modifiedMessages = useMemo(() => {
		const combined = combineApiRequests(combineCommandSequences(activeMessages.slice(1)))
		return pendingResumeMessage ? [...combined, pendingResumeMessage] : combined
	}, [activeMessages, pendingResumeMessage])
	// Has to be after api_req_finished are all reduced into api_req_started messages.
	const apiMetrics = useMemo(() => getApiMetrics(modifiedMessages), [modifiedMessages])
	// Host admission is asynchronous. Show the exact submitted input until the
	// task-owned queue projection arrives, without granting local queue authority.
	const pendingQueuePreview =
		pendingQueueRequest &&
		!transcriptQueuedMessageIds.has(pendingQueueRequest.requestId) &&
		!visibleMessageQueue.some((message) => message.id === pendingQueueRequest.requestId)
			? {
					id: pendingQueueRequest.requestId,
					timestamp: pendingQueueRequest.clientSubmittedAt ?? 0,
					text: pendingQueueRequest.text,
					images: pendingQueueRequest.images,
				}
			: undefined
	const displayedMessageQueue = pendingQueuePreview
		? [...visibleMessageQueue, pendingQueuePreview]
		: visibleMessageQueue
	const inputValueRef = useRef(inputValue)
	const textAreaRef = useRef<HTMLTextAreaElement>(null)
	const [composerFocusRequest, setComposerFocusRequest] = useState(0)
	const requestComposerFocus = useCallback(() => setComposerFocusRequest((current) => current + 1), [])
	useLayoutEffect(() => {
		if (composerFocusRequest) textAreaRef.current?.focus()
	}, [composerFocusRequest])
	const expandChatsPanel = useCallback(() => setIsHistoryExpanded(true), [])
	const closeChatsPanel = useCallback(() => {
		setIsHistoryExpanded(false)
		setDismissedHistoryRequest(historyFocusRequest)
		textAreaRef.current?.focus()
	}, [historyFocusRequest])
	const [sendingDisabled, setSendingDisabled] = useState(false)
	const selectedImagesRef = useRef(selectedImages)
	const pendingQueueRequestRef = useRef(pendingQueueRequest)
	const pendingSteerRequestRef = useRef(pendingSteerRequest)
	const pendingEditRequestRef = useRef(pendingEditRequest)
	const pendingResumeRequestRef = useRef(pendingResumeRequest)
	const pendingAskRequestsRef = useRef(pendingAskRequests)
	useEffect(() => {
		if (!pendingResumeRequest || !transcriptQueuedMessageIds.has(pendingResumeRequest.requestId)) return
		if (pendingResumeRequestRef.current?.requestId === pendingResumeRequest.requestId) {
			pendingResumeRequestRef.current = null
		}
		setPendingResumeRequest((current) => (current?.requestId === pendingResumeRequest.requestId ? null : current))
	}, [pendingResumeRequest, transcriptQueuedMessageIds, setPendingResumeRequest])
	useLayoutEffect(() => {
		inputValueRef.current = inputValue
		selectedImagesRef.current = selectedImages
		pendingQueueRequestRef.current = pendingQueueRequest
		pendingSteerRequestRef.current = pendingSteerRequest
		pendingEditRequestRef.current = pendingEditRequest
		pendingResumeRequestRef.current = pendingResumeRequest
		pendingAskRequestsRef.current = pendingAskRequests
	}, [
		inputValue,
		selectedImages,
		pendingQueueRequest,
		pendingSteerRequest,
		pendingEditRequest,
		pendingResumeRequest,
		pendingAskRequests,
	])
	const [notificationTaskIds, setNotificationTaskIds] = useState<string[]>([])
	useEffect(() => {
		setNotificationTaskIds((current) => current.filter((taskId) => taskId !== visibleCurrentTaskId))
	}, [visibleCurrentTaskId])

	// We need to hold on to the ask because useEffect > lastMessage will always
	// let us know when an ask comes in and handle it, but by the time
	// handleMessage is called, the last message might not be the ask anymore
	// (it could be a say that followed).
	const [alphaAsk, setAlphaAsk] = useState<AlphaAsk | undefined>(undefined)
	const [enableButtons, setEnableButtons] = useState<boolean>(false)
	const [primaryButtonText, setPrimaryButtonText] = useState<string | undefined>(undefined)
	const [secondaryButtonText, setSecondaryButtonText] = useState<string | undefined>(undefined)
	const [tertiaryButtonText, setTertiaryButtonText] = useState<string | undefined>(undefined)
	const [toolApprovalRequest, setToolApprovalRequest] = useState<ToolApprovalPrompt | undefined>(undefined)
	const approvalTaskIdRef = useRef(visibleCurrentTaskId)
	const isCompletedTaskResumePending = Boolean(
		visibleCurrentTaskId && pendingResumeRequest?.taskId === visibleCurrentTaskId,
	)
	const latestVisibleMessage = activeMessages.at(-1)
	const completedTaskResponseAsk = isCompletedTaskResponseAsk(alphaAsk)
		? alphaAsk
		: latestVisibleMessage?.type === "ask" &&
			  !latestVisibleMessage.isAnswered &&
			  isCompletedTaskResponseAsk(latestVisibleMessage.ask)
			? latestVisibleMessage.ask
			: undefined
	const hasCompletedTranscriptBoundary = isVisibleTaskCompleted || completedTaskResponseAsk !== undefined
	const hasOpenCompletedTaskResponseBoundary =
		completedTaskResponseAsk === "resume_completed_task" ||
		(completedTaskResponseAsk === "completion_result" && !isVisibleTaskCompleted)
	// A completion ask is a user-facing review boundary, even if the task
	// metadata still reports the underlying model turn as active. Keep the
	// provider selector usable at that boundary so a stale turn flag cannot
	// leave the completed-task composer partially disabled.
	const isCompletedTaskResponseBoundary = completedTaskResponseAsk !== undefined
	const isVisibleTaskFailedOrClosed =
		effectiveVisibleLiveTask?.lifecycle === TaskLifecycleState.Failed ||
		effectiveVisibleLiveTask?.lifecycle === TaskLifecycleState.Closed
	const shouldClearTerminalControls =
		isVisibleTaskFailedOrClosed || (isVisibleTaskCompleted && !hasOpenCompletedTaskResponseBoundary)
	useEffect(() => {
		// If fallback metadata recovers a task from stale terminal state, clear the
		// disabled controls; the transcript effect below restores any ask/streaming
		// controls that still apply.
		if (isVisibleTaskLifecycleDegraded && !shouldClearTerminalControls) {
			setSendingDisabled(false)
			setAlphaAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonText(undefined)
			setSecondaryButtonText(undefined)
			return
		}
		if (!shouldClearTerminalControls) return
		setSendingDisabled(true)
		setAlphaAsk(undefined)
		setEnableButtons(false)
		setPrimaryButtonText(undefined)
		setSecondaryButtonText(undefined)
	}, [isVisibleTaskLifecycleDegraded, shouldClearTerminalControls, visibleCurrentTaskId])
	const [_didClickCancel, setDidClickCancel] = useState(false)
	const transcriptScrollerRef = useRef<HTMLDivElement | null>(null)
	const transcriptIdentity = visibleCurrentTaskId ?? (task ? String(task.ts) : undefined)
	const [disclosureCache, setDisclosureCache] = useState<Record<string, TranscriptDisclosureState>>({})
	const disclosure = (transcriptIdentity && disclosureCache[transcriptIdentity]) || emptyTranscriptDisclosure
	const expandedRows = disclosure.rows
	const updateDisclosure = useCallback(
		(update: (current: TranscriptDisclosureState) => TranscriptDisclosureState) => {
			if (!transcriptIdentity) return
			setDisclosureCache((cache) => {
				const current = cache[transcriptIdentity] ?? emptyTranscriptDisclosure
				const next = update(current)
				if (current === next) return cache
				const retained = Object.entries(cache)
					.filter(([key]) => key !== transcriptIdentity)
					.slice(-(MAX_DISCLOSURE_TASKS - 1))
				return Object.fromEntries([
					...retained,
					[
						transcriptIdentity,
						{
							rows: boundedDisclosureEntries(next.rows),
							facets: boundedDisclosureEntries(next.facets),
							traces: boundedDisclosureEntries(next.traces),
						},
					],
				])
			})
		},
		[transcriptIdentity],
	)
	const [checkpointWarningState, setCheckpointWarningState] = useState<
		| {
				taskId: string
				warning: { type: "WAIT_TIMEOUT" | "INIT_TIMEOUT"; timeout: number }
		  }
		| undefined
	>(undefined)
	const [isCondensing, setIsCondensing] = useState<boolean>(false)
	const everVisibleMessagesTsRef = useRef<LRUCache<number, boolean>>(
		new LRUCache({
			max: 100,
			ttl: 1000 * 60 * 5,
		}),
	)
	const [currentFollowUpTs, setCurrentFollowUpTs] = useState<number | null>(null)
	const submittedFollowUpRef = useRef<{ taskId: string | undefined; ts: number }>()
	useLayoutEffect(() => {
		if (!visibleCurrentTaskId) return
		const submittedTs = getTaskDraft(visibleCurrentTaskId).submittedRecoveryAskTs
		if (submittedTs === undefined) return
		const boundary = activeMessages.findLast(
			(message) =>
				message.type === "ask" ||
				(message.type === "say" && (message.say === "api_req_started" || message.say === "user_feedback")),
		)
		if (boundary?.ts !== submittedTs || boundary.isAnswered) {
			updateTaskDraft(visibleCurrentTaskId, (draft) => ({ ...draft, submittedRecoveryAskTs: undefined }))
		}
	}, [activeMessages, visibleCurrentTaskId, getTaskDraft, updateTaskDraft])
	const [aggregatedCostsMap, setAggregatedCostsMap] = useState<
		Map<
			string,
			{
				totalCost: number
				ownCost: number
				childrenCost: number
			}
		>
	>(new Map())

	const alphaAskRef = useRef(alphaAsk)
	useEffect(() => {
		alphaAskRef.current = alphaAsk
	}, [alphaAsk])

	// Keep inputValueRef in sync with inputValue state
	useEffect(() => {
		inputValueRef.current = inputValue
	}, [inputValue])

	useEffect(() => {
		selectedImagesRef.current = selectedImages
	}, [selectedImages])

	// Compute whether auto-approval is paused (user is typing in a followup)
	const isFollowUpAutoApprovalPaused = useMemo(() => {
		return !!(inputValue && inputValue.trim().length > 0 && alphaAsk === "followup")
	}, [inputValue, alphaAsk])

	// Cancel auto-approval timeout when user starts typing
	useEffect(() => {
		// Only send cancel if there's actual input (user is typing)
		// and we have a pending follow-up question
		if (isFollowUpAutoApprovalPaused) {
			vscode.postMessage({ type: "cancelAutoApproval", ...visibleTaskPayload })
		}
	}, [isFollowUpAutoApprovalPaused, visibleTaskPayload])

	const isProfileDisabled = false

	// UI layout depends on the last 2 messages (since it relies on the content
	// of these messages, we are deep comparing) i.e. the button state after
	// hitting button sets enableButtons to false,  and this effect otherwise
	// would have to true again even if messages didn't change.
	const activeAskTs =
		!visibleLiveTask && extensionState.taskStateSeq !== undefined && liveTasksById
			? null
			: visibleLiveTask?.activeAskTs
	const [lastMessage, secondLastMessage] = useMemo(() => {
		// Background output can follow a pending approval or recovery request without settling it.
		if (typeof activeAskTs === "number") {
			const boundary = getCurrentInputBoundary(activeMessages)
			if (
				boundary?.ts === activeAskTs &&
				boundary.type === "ask" &&
				boundary.ask &&
				(approvalAskTypes.has(boundary.ask) ||
					boundary.ask === "api_req_failed" ||
					boundary.ask === "mistake_limit_reached") &&
				(!boundary.toolApprovalRequest || boundary.toolApprovalRequest.taskId === visibleCurrentTaskId) &&
				!boundary.partial &&
				!boundary.isAnswered
			) {
				return [boundary]
			}
		}
		const controls: AlphaMessage[] = []
		for (let index = activeMessages.length - 1; index >= 0 && controls.length < 2; index--) {
			const message = activeMessages[index]
			// Incoming chat bubbles must not replace a pending human approval or question.
			if (message.type !== "say" || message.say !== "agent_message") controls.push(message)
		}
		return controls
	}, [activeMessages, activeAskTs, visibleCurrentTaskId])
	const isLastFollowUpAnswered = lastMessage?.ask === "followup" && lastMessage.isAnswered === true

	const volume = typeof soundVolume === "number" ? soundVolume : 0.5
	const [playNotification] = useSound(`${audioBaseUri}/notification.wav`, { volume, soundEnabled, interrupt: true })
	const [playCelebration] = useSound(`${audioBaseUri}/celebration.wav`, { volume, soundEnabled, interrupt: true })
	const [playProgressLoop] = useSound(`${audioBaseUri}/progress_loop.wav`, { volume, soundEnabled, interrupt: true })

	const lastPlayedRef = useRef<Record<string, number>>({})

	const playSound = useCallback(
		(audioType: AudioType) => {
			if (!soundEnabled) {
				return
			}

			const now = Date.now()
			const lastPlayed = lastPlayedRef.current[audioType] ?? 0
			if (now - lastPlayed < 100) {
				return
			} // debounce: skip if played within 100ms
			lastPlayedRef.current[audioType] = now

			switch (audioType) {
				case "notification":
					playNotification()
					break
				case "celebration":
					playCelebration()
					break
				case "progress_loop":
					playProgressLoop()
					break
				default:
					console.warn(`Unknown audio type: ${audioType}`)
			}
		},
		[soundEnabled, playNotification, playCelebration, playProgressLoop],
	)

	useDeepCompareEffect(() => {
		if (
			approvalTaskIdRef.current !== visibleCurrentTaskId ||
			(lastMessage?.type !== "ask" &&
				activeAskTs !== undefined &&
				alphaAskRef.current &&
				approvalAskTypes.has(alphaAskRef.current))
		) {
			approvalTaskIdRef.current = visibleCurrentTaskId
			setToolApprovalRequest(undefined)
			setTertiaryButtonText(undefined)
			setAlphaAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonText(undefined)
			setSecondaryButtonText(undefined)
			setSendingDisabled(false)
		}
		// if last message is an ask, show user ask UI
		// if user finished a task, then start a new task with a new conversation history since in this moment that the extension is waiting for user response, the user could close the extension and the conversation history would be lost.
		// basically as long as a task is active, the conversation history will be persisted
		if (lastMessage) {
			if (lastMessage.type !== "ask") {
				setToolApprovalRequest(undefined)
				setTertiaryButtonText(undefined)
			}
			switch (lastMessage.type) {
				case "ask":
					if (
						lastMessage.isAnswered ||
						(lastMessage.toolApprovalRequest &&
							lastMessage.toolApprovalRequest.taskId !== visibleCurrentTaskId) ||
						(!lastMessage.partial &&
							lastMessage.ask &&
							approvalAskTypes.has(lastMessage.ask) &&
							activeAskTs !== undefined &&
							lastMessage.ts !== activeAskTs)
					) {
						setToolApprovalRequest(undefined)
						setTertiaryButtonText(undefined)
						setAlphaAsk(undefined)
						setEnableButtons(false)
						setSendingDisabled(false)
						setPrimaryButtonText(undefined)
						setSecondaryButtonText(undefined)
						break
					}
					setToolApprovalRequest(lastMessage.toolApprovalRequest)
					setTertiaryButtonText(undefined)
					const isPartial = lastMessage.partial === true
					switch (lastMessage.ask) {
						case "api_req_failed":
							playSound("progress_loop")
							setSendingDisabled(true)
							setAlphaAsk("api_req_failed")
							setEnableButtons(true)
							setPrimaryButtonText(t("chat:retry.title"))
							setSecondaryButtonText(t("chat:startNewTask.title"))
							break
						case "mistake_limit_reached":
							playSound("progress_loop")
							setSendingDisabled(false)
							setAlphaAsk("mistake_limit_reached")
							setEnableButtons(true)
							setPrimaryButtonText(t("chat:proceedAnyways.title"))
							setSecondaryButtonText(t("chat:startNewTask.title"))
							break
						case "followup":
							if (lastMessage.isAnswered || isVisibleTaskCompleted) {
								setSendingDisabled(false)
								setAlphaAsk(undefined)
								setEnableButtons(false)
								setPrimaryButtonText(undefined)
								setSecondaryButtonText(undefined)
								break
							}
							setSendingDisabled(isPartial)
							setAlphaAsk("followup")
							// setting enable buttons to `false` would trigger a focus grab when
							// the text area is enabled which is undesirable.
							// We have no buttons for this tool, so no problem having them "enabled"
							// to workaround this issue.  See #1358.
							setEnableButtons(true)
							setPrimaryButtonText(undefined)
							setSecondaryButtonText(undefined)
							break
						case "tool":
							setSendingDisabled(isPartial)
							setAlphaAsk("tool")
							setEnableButtons(!isPartial)
							if (isPartial) {
								setPrimaryButtonText(undefined)
								setSecondaryButtonText(undefined)
								break
							}
							if (lastMessage.toolApprovalRequest) {
								setPrimaryButtonText(t("chat:approveOnce.title"))
								setSecondaryButtonText(t("chat:reject.title"))
								setTertiaryButtonText(t("chat:approvalAbort.title"))
								break
							}
							const tool = getToolPresentation(lastMessage)
							if (!tool) {
								setPrimaryButtonText(undefined)
								setSecondaryButtonText(t("chat:reject.title"))
								break
							}
							switch (tool.tool) {
								case "editedExistingFile":
								case "appliedDiff":
								case "newFileCreated":
									if (tool.batchDiffs) {
										setPrimaryButtonText(t("chat:edit-batch.approve.title"))
										setSecondaryButtonText(t("chat:edit-batch.deny.title"))
									} else {
										setPrimaryButtonText(t("chat:save.title"))
										setSecondaryButtonText(t("chat:reject.title"))
									}
									break
								case "generateImage":
									setPrimaryButtonText(t("chat:save.title"))
									setSecondaryButtonText(t("chat:reject.title"))
									break
								case "finishTask":
									setPrimaryButtonText(t("chat:completeSubtaskAndReturn"))
									setSecondaryButtonText(undefined)
									break
								case "spawnAgent":
								case "delegateTask":
									setPrimaryButtonText(undefined)
									setSecondaryButtonText(undefined)
									break
								case "readFile":
									if (tool.batchFiles) {
										setPrimaryButtonText(t("chat:read-batch.approve.title"))
										setSecondaryButtonText(t("chat:read-batch.deny.title"))
									} else {
										setPrimaryButtonText(t("chat:approve.title"))
										setSecondaryButtonText(t("chat:reject.title"))
									}
									break
								case "listFilesTopLevel":
								case "listFilesRecursive":
									if (tool.batchDirs) {
										setPrimaryButtonText(t("chat:list-batch.approve.title"))
										setSecondaryButtonText(t("chat:list-batch.deny.title"))
									} else {
										setPrimaryButtonText(t("chat:approve.title"))
										setSecondaryButtonText(t("chat:reject.title"))
									}
									break
								default:
									setPrimaryButtonText(t("chat:approve.title"))
									setSecondaryButtonText(t("chat:reject.title"))
									break
							}
							break
						case "command":
							setSendingDisabled(isPartial)
							setAlphaAsk("command")
							setEnableButtons(!isPartial)
							if (isPartial) {
								setPrimaryButtonText(undefined)
								setSecondaryButtonText(undefined)
								break
							}
							if (lastMessage.toolApprovalRequest) {
								setPrimaryButtonText(t("chat:approveOnce.title"))
								setSecondaryButtonText(t("chat:reject.title"))
								setTertiaryButtonText(t("chat:approvalAbort.title"))
								break
							}
							setPrimaryButtonText(t("chat:runCommand.title"))
							setSecondaryButtonText(t("chat:reject.title"))
							break
						case "command_output":
							setSendingDisabled(false)
							setAlphaAsk("command_output")
							setEnableButtons(true)
							setPrimaryButtonText(undefined)
							setSecondaryButtonText(t("chat:killCommand.title"))
							break
						case "use_mcp_server":
							setSendingDisabled(isPartial)
							setAlphaAsk("use_mcp_server")
							setEnableButtons(!isPartial)
							if (isPartial) {
								setPrimaryButtonText(undefined)
								setSecondaryButtonText(undefined)
								break
							}
							if (lastMessage.toolApprovalRequest) {
								setPrimaryButtonText(t("chat:approveOnce.title"))
								setSecondaryButtonText(t("chat:reject.title"))
								setTertiaryButtonText(t("chat:approvalAbort.title"))
								break
							}
							setPrimaryButtonText(t("chat:approve.title"))
							setSecondaryButtonText(t("chat:reject.title"))
							break
						case "completion_result":
							// The button starts a separate task. Composer submission remains a follow-up
							// in this task so the current thread and its context are preserved.
							// Only play celebration sound if there are no queued messages.
							if (!isPartial && visibleMessageQueue.length === 0) {
								playSound("celebration")
							}
							setSendingDisabled(isPartial)
							setAlphaAsk("completion_result")
							setEnableButtons(!isPartial)
							setPrimaryButtonText(t("chat:startNewTask.title"))
							setSecondaryButtonText(undefined)
							break
						case "resume_task":
							setSendingDisabled(false)
							setAlphaAsk("resume_task")
							setEnableButtons(true)
							// For completed subtasks, show the new-chat action instead of "Resume"
							// A subtask is considered completed if:
							// - It has a parentTaskId AND
							// - Its messages contain a completion_result (either ask or say)
							const isCompletedSubtask =
								visibleCurrentTaskItem?.parentTaskId &&
								activeMessages.some(
									(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
								)
							if (isCompletedSubtask) {
								setPrimaryButtonText(t("chat:startNewTask.title"))
								setSecondaryButtonText(undefined)
							} else {
								setPrimaryButtonText(t("chat:resumeTask.title"))
								setSecondaryButtonText(t("chat:terminate.title"))
							}
							setDidClickCancel(false) // special case where we reset the cancel button state
							break
						case "resume_completed_task":
							setSendingDisabled(false)
							setAlphaAsk("resume_completed_task")
							setEnableButtons(true)
							setPrimaryButtonText(t("chat:startNewTask.title"))
							setSecondaryButtonText(undefined)
							setDidClickCancel(false)
							break
					}
					break
				case "say":
					// Don't want to reset since there could be a "say" after
					// an "ask" while ask is waiting for response.
					switch (lastMessage.say) {
						case "api_req_retry_delayed":
						case "api_req_rate_limit_wait":
							setSendingDisabled(true)
							break
						case "api_req_started":
							// Clear button state when a new API request starts
							// This fixes buttons persisting when the task continues
							setSendingDisabled(true)
							// Note: Do NOT clear selectedImages here. This handler fires
							// every time the backend starts an API call, which would wipe
							// images the user has pasted while the chat is in progress.
							// Images are already cleared in the appropriate user-action
							// handlers (handleSendMessage, handlePrimaryButtonClick, etc.).
							setAlphaAsk(undefined)
							setEnableButtons(false)
							setPrimaryButtonText(undefined)
							setSecondaryButtonText(undefined)
							break
						case "api_req_finished":
						case "error":
						case "text":
						case "command_output":
						case "mcp_server_request_started":
						case "mcp_server_response":
						case "completion_result":
							break
					}
					break
			}
		}
	}, [lastMessage, secondLastMessage, activeAskTs, isVisibleTaskCompleted, visibleCurrentTaskId])

	// Update button text when messages change (e.g., completion_result is added) for subtasks in resume_task state
	useEffect(() => {
		if (alphaAsk === "resume_task" && visibleCurrentTaskItem?.parentTaskId) {
			const hasCompletionResult = activeMessages.some(
				(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
			)
			if (hasCompletionResult) {
				setPrimaryButtonText(t("chat:startNewTask.title"))
				setSecondaryButtonText(undefined)
			}
		}
	}, [alphaAsk, visibleCurrentTaskItem?.parentTaskId, activeMessages, t])

	useEffect(() => {
		if (activeMessages.length === 0) {
			setSendingDisabled(false)
			setAlphaAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonText(undefined)
			setSecondaryButtonText(undefined)
		}
	}, [activeMessages.length])

	// Reset UI states when task changes. The scroll controller has its own
	// task-keyed layout effect.
	useEffect(() => {
		everVisibleMessagesTsRef.current.clear()
		setCurrentFollowUpTs(null)
		setIsCondensing(false)
	}, [task?.ts])

	const taskTs = task?.ts

	// Request aggregated costs when task changes and has childIds
	useEffect(() => {
		if (taskTs && visibleCurrentTaskItem?.childIds && visibleCurrentTaskItem.childIds.length > 0) {
			vscode.postMessage({
				type: "getTaskWithAggregatedCosts",
				text: visibleCurrentTaskItem.id,
			})
		}
	}, [taskTs, visibleCurrentTaskItem?.id, visibleCurrentTaskItem?.childIds])

	useEffect(() => {
		const cache = everVisibleMessagesTsRef.current
		return () => {
			cache.clear()
		}
	}, [])

	const legacyIsStreaming = useMemo(() => {
		// Checking alphaAsk isn't enough since messages effect may be called
		// again for a tool for example, set alphaAsk to its value, and if the
		// next message is not an ask then it doesn't reset. This is likely due
		// to how much more often we're updating messages as compared to before,
		// and should be resolved with optimizations as it's likely a rendering
		// bug. But as a final guard for now, the cancel button will show if the
		// last message is not an ask.
		const isLastAsk = !!modifiedMessages.at(-1)?.ask

		const isToolCurrentlyAsking =
			isLastAsk && alphaAsk !== undefined && enableButtons && primaryButtonText !== undefined

		if (isToolCurrentlyAsking) {
			return false
		}

		const isLastMessagePartial = modifiedMessages.at(-1)?.partial === true

		if (isLastMessagePartial) {
			return true
		} else {
			const lastApiReqStarted = findLast(
				modifiedMessages,
				(message: AlphaMessage) => message.say === "api_req_started",
			)

			if (
				lastApiReqStarted &&
				lastApiReqStarted.text !== null &&
				lastApiReqStarted.text !== undefined &&
				lastApiReqStarted.say === "api_req_started"
			) {
				let cost: unknown
				try {
					cost = (JSON.parse(lastApiReqStarted.text) as { cost?: unknown }).cost
				} catch {
					// Corrupt or pre-migration transcript data must not crash the composer.
					return false
				}

				if (cost === undefined) {
					return true // API request has not finished yet.
				}
			}
		}

		return false
	}, [modifiedMessages, alphaAsk, enableButtons, primaryButtonText])
	const isTurnActive =
		effectiveVisibleLiveTask?.isTurnActive ?? effectiveVisibleLiveTask?.isStreaming ?? legacyIsStreaming
	const isToolCurrentlyAsking =
		Boolean(modifiedMessages.at(-1)?.ask) &&
		alphaAsk !== undefined &&
		enableButtons &&
		primaryButtonText !== undefined
	const isStreaming = isTurnActive && !effectiveVisibleLiveTask?.isWaitingForInput && !isToolCurrentlyAsking
	const visibleLifecycleSnapshot = visibleCurrentTaskId ? agentLifecycleSnapshots?.[visibleCurrentTaskId] : undefined
	const hasPendingToolCalls = useMemo(() => {
		if (hasHostLifecycleMetadata) return visibleLiveTask.hasPendingToolCalls
		if (!visibleLifecycleSnapshot) return false
		const completed = new Set(visibleLifecycleSnapshot.terminalToolCallIds)
		return visibleLifecycleSnapshot.acceptedToolCallIds.some((id) => !completed.has(id))
	}, [hasHostLifecycleMetadata, visibleLiveTask, visibleLifecycleSnapshot])
	// Silence is expected while tools (including wait_agent), compaction, or other runtime phases run.
	// Missing/degraded phase data cannot establish that the model is the source of a delay.
	const modelResponseDeadline =
		!isHidden &&
		isStreaming &&
		effectiveVisibleLiveTask?.commandWaitStartedAt === undefined &&
		!isVisibleTaskLifecycleDegraded &&
		effectiveVisibleLiveTask?.activityPhase === "working" &&
		!hasPendingToolCalls &&
		effectiveVisibleLiveTask.lastUpdatedAt
			? effectiveVisibleLiveTask.lastUpdatedAt + MODEL_RESPONSE_DELAY_MS
			: undefined
	const [reportedModelDeadline, setReportedModelDeadline] = useState<number>()
	const isModelResponseDelayed =
		modelResponseDeadline !== undefined && modelResponseDeadline === reportedModelDeadline
	const responseDelayCheck = useRef<{
		deadline?: number
		pending?: { wakeAt: number; timer: ReturnType<typeof setTimeout> }
	}>({})

	useEffect(() => {
		const check = responseDelayCheck.current
		check.deadline = modelResponseDeadline
		if (
			check.pending &&
			(modelResponseDeadline === undefined ||
				isModelResponseDelayed ||
				modelResponseDeadline < check.pending.wakeAt)
		) {
			clearTimeout(check.pending.timer)
			check.pending = undefined
		}
		if (modelResponseDeadline === undefined || isModelResponseDelayed || check.pending) return

		// Keep the pending wakeup when streaming moves the deadline later.
		const checkDeadline = () => {
			check.pending = undefined
			const deadline = check.deadline
			if (deadline === undefined) return
			const now = Date.now()
			if (now >= deadline) {
				setReportedModelDeadline(deadline)
				return
			}
			const delay = Math.min(deadline - now, MODEL_RESPONSE_DELAY_MS)
			check.pending = { wakeAt: now + delay, timer: setTimeout(checkDeadline, delay) }
		}
		checkDeadline()
	}, [modelResponseDeadline, isModelResponseDelayed])

	useEffect(() => {
		const check = responseDelayCheck.current
		return () => {
			clearTimeout(check.pending?.timer)
			check.pending = undefined
		}
	}, [])

	const markFollowUpAsAnswered = useCallback(() => {
		const lastFollowUpMessage = messagesRef.current.findLast((msg: AlphaMessage) => msg.ask === "followup")
		if (lastFollowUpMessage) {
			setCurrentFollowUpTs(lastFollowUpMessage.ts)
		}
	}, [])

	const handleChatReset = useCallback(() => {
		// Only reset message-specific state, preserving mode.
		setInputValue("")
		setSendingDisabled(true)
		setSelectedImages([])
		setAlphaAsk(undefined)
		setEnableButtons(false)
		// Do not reset mode here as it should persist.
		// setPrimaryButtonText(undefined)
		// setSecondaryButtonText(undefined)
	}, [setInputValue, setSelectedImages])

	const enterBlankTaskView = useCallback(() => {
		setRequestedChatId(undefined)
		latestHistoryOpenRequest.current = undefined
		setShowRetiredProviderWarning(false)
		blankTaskSourceIdRef.current = currentTaskId ?? lastFocusedTaskIdRef.current
		hasSeenProviderDraftRef.current = currentView?.type === "newTaskDraft"
		isBlankTaskPendingRef.current = true
		messagesRef.current = []
		setIsBlankTaskView(true)
		// Keep the chat's draft while navigating to the separate new-chat composer.
		setAlphaAsk(undefined)
		setEnableButtons(false)
		setSendingDisabled(false)
		setPrimaryButtonText(undefined)
		setSecondaryButtonText(undefined)

		requestComposerFocus()
	}, [currentTaskId, currentView?.type, requestComposerFocus])

	const postNewTaskSubmission = useCallback(
		(text: string, images: string[]) => {
			if (getTaskDraft(undefined).pendingNewTaskRequest) return false
			const submission = {
				requestId: crypto.randomUUID(),
				taskId: crypto.randomUUID(),
				text,
				images: [...images],
				clientSubmittedAt: Date.now(),
			}
			updateTaskDraft(undefined, (draft) => ({
				...draft,
				pendingNewTaskRequest: submission,
				chatCommandError: undefined,
			}))
			isBlankTaskPendingRef.current = false
			vscode.postMessage({
				type: "newTask",
				text,
				images,
				taskId: submission.taskId,
				requestId: submission.requestId,
				...(draftTaskApprovalMode ? { taskApprovalMode: draftTaskApprovalMode } : {}),
			})
			return true
		},
		[draftTaskApprovalMode, getTaskDraft, updateTaskDraft],
	)
	const startNewTask = useCallback(
		(text?: string, images: string[] = []) => {
			const trimmedInput = text?.trim() ?? ""
			if (currentView?.type === "newTaskDraft") supersededDraftIdRef.current = currentView.draftId
			enterBlankTaskView()

			if (trimmedInput || images.length > 0) {
				return postNewTaskSubmission(trimmedInput, images)
			}

			vscode.postMessage({ type: "startBlankTask" })
			return true
		},
		[currentView, enterBlankTaskView, postNewTaskSubmission],
	)
	const startBlankTask = useCallback(() => startNewTask(), [startNewTask])
	const restoreNewTaskSubmission = useCallback(
		(submission: ComposerSubmission) => {
			updateTaskDraft(undefined, (draft) =>
				draft.pendingNewTaskRequest?.requestId === submission.requestId
					? {
							...draft,
							pendingNewTaskRequest: null,
							inputValue: draft.inputValue ? `${draft.inputValue} ${submission.text}` : submission.text,
							selectedImages: [...draft.selectedImages, ...submission.images],
							chatCommandError: t("chat:taskStartup.failed"),
						}
					: draft,
			)
			if (visibleCurrentTaskId === submission.taskId) enterBlankTaskView()
			if (!visibleCurrentTaskId || visibleCurrentTaskId === submission.taskId) setSendingDisabled(false)
		},
		[updateTaskDraft, visibleCurrentTaskId, enterBlankTaskView, t],
	)
	useEffect(() => {
		if (
			newTaskSubmission &&
			newTaskSubmission.taskId === visibleCurrentTaskId &&
			(effectiveVisibleLiveTask?.lifecycle === TaskLifecycleState.Failed ||
				effectiveVisibleLiveTask?.lifecycle === TaskLifecycleState.Closed)
		)
			restoreNewTaskSubmission(newTaskSubmission)
	}, [newTaskSubmission, visibleCurrentTaskId, effectiveVisibleLiveTask?.lifecycle, restoreNewTaskSubmission])
	const getCurrentAskMessageTs = useCallback(
		() =>
			alphaAskRef.current
				? messagesRef.current.findLast(
						(message) =>
							message.type === "ask" &&
							message.ask === alphaAskRef.current &&
							!message.partial &&
							!message.isAnswered,
					)?.ts
				: undefined,
		[],
	)

	const handleCondenseContext = useCallback(
		(taskId: string) => {
			if (isCondensing || sendingDisabled) {
				return
			}
			setIsCondensing(true)
			setSendingDisabled(true)
			vscode.postMessage({ type: "condenseTaskContextRequest", text: taskId })
		},
		[isCondensing, sendingDisabled],
	)

	const forkCurrentChat = useCallback(
		(displayName?: string) => {
			if (!visibleCurrentTaskId || !canForkChat) return
			vscode.postMessage({
				type: "forkChat",
				taskId: visibleCurrentTaskId,
				...(displayName === undefined ? {} : { displayName }),
			})
		},
		[visibleCurrentTaskId, canForkChat],
	)

	const postQueuedMessage = useCallback(
		(text: string, images: string[], asyncUserInputMessageTs?: number, steer = false) => {
			// Queue messages are task-scoped on the extension side. Preserve the draft
			// during transient view/task state instead of posting a request it will reject.
			if (!visibleCurrentTaskId || pendingQueueRequestRef.current) {
				return false
			}

			const requestId = crypto.randomUUID()
			const request = {
				requestId,
				taskId: visibleCurrentTaskId,
				text,
				images: [...images],
				clientSubmittedAt: Date.now(),
				...(steer ? { command: "sendAndSteer" as const } : {}),
				...(asyncUserInputMessageTs === undefined ? {} : { asyncUserInputMessageTs }),
			}
			pendingQueueRequestRef.current = request
			setPendingQueueRequest(request)
			setChatCommandError(undefined)
			vscode.postMessage({
				type: steer ? "sendAndSteer" : "queueMessage",
				...(steer && visibleTurnId ? { expectedTurnId: visibleTurnId } : {}),
				text,
				images,
				taskId: visibleCurrentTaskId,
				requestId,
				clientSubmittedAt: request.clientSubmittedAt,
				...(asyncUserInputMessageTs === undefined ? {} : { asyncUserInputMessageTs }),
			})
			return true
		},
		[visibleCurrentTaskId, visibleTurnId, setChatCommandError, setPendingQueueRequest],
	)

	/**
	 * Handles sending messages to the extension
	 * @param text - The message text to send
	 * @param images - Array of image data URLs to send with the message
	 */
	const handleSendMessage = useCallback(
		(
			text: string,
			images: string[],
			asyncUserInputMessageTs?: number,
			steer = false,
			isNativeUserInput = false,
		): boolean => {
			text = text.trim()
			const planCommand = parsePlanModeCommand(text)

			if (!text && images.length === 0) {
				return false
			}
			// Restoration publishes task identity before its transcript. Preserve the
			// draft until that chat's input boundary is available for routing.
			if (isTaskTranscriptPending) {
				return false
			}
			if (pendingResumeRequestRef.current || pendingEditRequestRef.current) {
				return false
			}
			const pendingNewTask = getTaskDraft(undefined).pendingNewTaskRequest
			if (pendingNewTask && (!visibleCurrentTaskId || visibleCurrentTaskId === pendingNewTask.taskId))
				return false

			if (editingQueuedMessage) {
				if (editingQueuedMessage.taskId !== visibleCurrentTaskId) return false
				const requestId = crypto.randomUUID()
				const request = {
					requestId,
					taskId: editingQueuedMessage.taskId,
					messageId: editingQueuedMessage.id,
					text,
					images: [...images],
				}
				pendingEditRequestRef.current = request
				setPendingEditRequest(request)
				setChatCommandError(undefined)
				vscode.postMessage({
					type: "editQueuedMessage",
					requestId,
					payload: {
						id: editingQueuedMessage.id,
						text,
						images,
					},
					taskId: editingQueuedMessage.taskId,
				})
				return true
			}

			// Intercept when the active provider is retired; show a WarningRow instead of sending.
			if (apiConfiguration?.apiProvider && isRetiredProvider(apiConfiguration.apiProvider)) {
				setShowRetiredProviderWarning(true)
				return false
			}

			if (planCommand) {
				const isPlanCommandUnavailable =
					isTurnActive ||
					visibleMessageQueue.length > 0 ||
					isLastFollowUpAnswered ||
					alphaAskRef.current === "command_output" ||
					(alphaAskRef.current !== undefined && approvalAskTypes.has(alphaAskRef.current))

				// Match the CLI contract: mode commands do not become queued user
				// messages while the current turn or an approval boundary is active.
				if (isPlanCommandUnavailable) return false

				if (!planCommand.prompt && images.length === 0) {
					if (mode !== planModeSlug) {
						setMode(planModeSlug)
						vscode.postMessage({ type: "mode", text: planModeSlug })
					}
					setInputValue("")
					setSelectedImages([])
					return true
				}

				// Keep `/plan` attached to the user message. The extension host parses
				// and admits the mode transition before persisting or sending the turn,
				// so a rejected Plan transition can never leak this prompt into Code.
			}

			if (isVisibleTaskCompleted && !hasOpenCompletedTaskResponseBoundary && visibleCurrentTaskId) {
				const requestId = crypto.randomUUID()
				const request = {
					requestId,
					taskId: visibleCurrentTaskId,
					text,
					images: [...images],
					clientSubmittedAt: Math.max(Date.now(), (messagesRef.current.at(-1)?.ts ?? 0) + 1),
					...(asyncUserInputMessageTs === undefined ? {} : { asyncUserInputMessageTs }),
				}
				pendingResumeRequestRef.current = request
				setPendingResumeRequest(request)
				vscode.postMessage({
					type: "resumeCompletedTask",
					requestId,
					taskId: visibleCurrentTaskId,
					text,
					images,
					...(asyncUserInputMessageTs === undefined ? {} : { asyncUserInputMessageTs }),
				})
				handleChatReset()
				setPrimaryButtonText(undefined)
				setSecondaryButtonText(undefined)
				return true
			}

			if (isVisibleTaskFailedOrClosed) {
				return startNewTask(text, images)
			}

			const currentInputBoundary = getCurrentInputBoundary(messagesRef.current)
			const isFollowUpLocallyAnswered =
				currentInputBoundary?.ask === "followup" &&
				submittedFollowUpRef.current?.taskId === visibleCurrentTaskId &&
				submittedFollowUpRef.current?.ts === currentInputBoundary.ts
			const isRecoveryLocallyAnswered =
				(currentInputBoundary?.ask === "mistake_limit_reached" ||
					currentInputBoundary?.ask === "api_req_failed") &&
				visibleCurrentTaskId !== undefined &&
				getTaskDraft(visibleCurrentTaskId).submittedRecoveryAskTs === currentInputBoundary.ts
			if (isLastFollowUpAnswered || isFollowUpLocallyAnswered || isRecoveryLocallyAnswered) {
				return postQueuedMessage(text, images, asyncUserInputMessageTs, steer && isStreaming)
			}

			const isCurrentFollowUpResponse =
				currentInputBoundary?.ask === "followup" &&
				currentInputBoundary.partial !== true &&
				currentInputBoundary.isAnswered !== true
			const isCurrentRecoveryResponse =
				(currentInputBoundary?.ask === "mistake_limit_reached" ||
					currentInputBoundary?.ask === "api_req_failed") &&
				currentInputBoundary.partial !== true &&
				currentInputBoundary.isAnswered !== true
			const isCurrentMessageResponse = isCurrentFollowUpResponse || isCurrentRecoveryResponse
			const hasPendingCurrentAskResponse = pendingAskRequestsRef.current.some(
				(request) => request.askMessageTs === currentInputBoundary?.ts,
			)

			// Questions and recovery prompts keep their turn active while awaiting a
			// reply, and unlike completion/resume asks they do not drain queued input.
			// Answer their complete current boundary once; later input stays queued.
			const shouldQueueMessage =
				hasPendingCurrentAskResponse ||
				(!isCurrentMessageResponse &&
					(isTurnActive ||
						visibleMessageQueue.length > 0 ||
						alphaAskRef.current === "command_output" ||
						(alphaAskRef.current !== undefined && approvalAskTypes.has(alphaAskRef.current))))

			if (shouldQueueMessage) {
				return postQueuedMessage(text, images, asyncUserInputMessageTs, steer && isStreaming)
			}

			// Composer operations apply only at an eligible idle boundary. Active
			// turns and queued edits retain ordinary input routing regardless of text.
			if (visibleCurrentTaskId && images.length === 0 && isContextCondensationRequest(text)) {
				if (isCondensing || sendingDisabled) return false
				handleCondenseContext(visibleCurrentTaskId)
				setInputValue("")
				setSelectedImages([])
				return true
			}

			if (isBlankTaskPendingRef.current || messagesRef.current.length === 0) {
				if (!postNewTaskSubmission(text, images)) return false
			} else if (
				isCurrentMessageResponse ||
				!alphaAskRef.current ||
				messageResponseAskTypes.has(alphaAskRef.current)
			) {
				if (visibleCurrentTaskId && pendingAskRequestsRef.current.length >= MAX_PENDING_HOST_SENDS) {
					setChatCommandError(t("chat:queuedMessages.deliveryPending"))
					return false
				}
				if (isCurrentFollowUpResponse) {
					// Claim synchronously: another invoke/click can precede the render or
					// host acknowledgement that marks this question answered.
					submittedFollowUpRef.current = { taskId: visibleCurrentTaskId, ts: currentInputBoundary.ts }
					markFollowUpAsAnswered()
				}
				if (isCurrentRecoveryResponse && visibleCurrentTaskId) {
					// An accepted receipt can precede the next transcript projection.
					// Keep this claim by task until that boundary moves or is rejected.
					updateTaskDraft(visibleCurrentTaskId, (draft) => ({
						...draft,
						submittedRecoveryAskTs: currentInputBoundary.ts,
					}))
				}
				const askMessageTs =
					asyncUserInputMessageTs === undefined
						? isCurrentMessageResponse
							? currentInputBoundary.ts
							: getCurrentAskMessageTs()
						: undefined
				const requestId = crypto.randomUUID()
				if (visibleCurrentTaskId) {
					const request = {
						requestId,
						taskId: visibleCurrentTaskId,
						text,
						images: [...images],
						askMessageTs,
						...(isNativeUserInput ? { isNativeUserInput: true as const } : {}),
						...(asyncUserInputMessageTs === undefined ? {} : { asyncUserInputMessageTs }),
					}
					pendingAskRequestsRef.current = [...pendingAskRequestsRef.current, request]
					setPendingAskRequests(pendingAskRequestsRef.current)
					setChatCommandError(undefined)
				}

				vscode.postMessage({
					type: "askResponse",
					requestId,
					askMessageTs,
					askResponse: "messageResponse",
					text,
					images,
					...visibleTaskPayload,
					...(asyncUserInputMessageTs === undefined ? {} : { asyncUserInputMessageTs }),
				})
			} else {
				return false
			}

			handleChatReset()
			return true
		},
		[
			handleChatReset,
			getCurrentAskMessageTs,
			setChatCommandError,
			setInputValue,
			setSelectedImages,
			setPendingEditRequest,
			setPendingResumeRequest,
			setPendingAskRequests,
			t,
			markFollowUpAsAnswered,
			isTurnActive,
			isStreaming,
			visibleMessageQueue.length,
			apiConfiguration?.apiProvider,
			visibleTaskPayload,
			editingQueuedMessage,
			isVisibleTaskFailedOrClosed,
			isVisibleTaskCompleted,
			isTaskTranscriptPending,
			hasOpenCompletedTaskResponseBoundary,
			isLastFollowUpAnswered,
			postQueuedMessage,
			startNewTask,
			postNewTaskSubmission,
			handleCondenseContext,
			isCondensing,
			sendingDisabled,
			visibleCurrentTaskId,
			mode,
			setMode,
			getTaskDraft,
			updateTaskDraft,
		], // messagesRef and alphaAskRef are stable
	)
	const handleHostSendMessage = useCallback(
		(text: string, images: string[]) => {
			const owner = visibleCurrentTaskId
			const draft = getTaskDraft(owner)
			if (
				draft.editingQueuedMessage ||
				draft.pendingEditRequest ||
				draft.pendingResumeRequest ||
				draft.pendingQueueRequest
			)
				return false
			const accepted = handleSendMessage(text, images)
			if (accepted)
				updateTaskDraft(owner, (current) => ({
					...current,
					inputValue: draft.inputValue,
					selectedImages: draft.selectedImages,
				}))
			return accepted
		},
		[visibleCurrentTaskId, getTaskDraft, updateTaskDraft, handleSendMessage],
	)
	const committedSendMessageRef = useRef(handleHostSendMessage)
	useLayoutEffect(() => {
		committedSendMessageRef.current = handleHostSendMessage
	}, [handleHostSendMessage])

	useEffect(() => {
		if (!visibleCurrentTaskId || isTaskTranscriptPending) return

		const pending = pendingHostSendsRef.current
		const ready = pending.filter((invoke) => invoke.taskId === visibleCurrentTaskId)
		if (ready.length === 0) return

		const retained = pending.filter((invoke) => invoke.taskId !== visibleCurrentTaskId)
		for (const invoke of ready) {
			if (!committedSendMessageRef.current(invoke.text, invoke.images)) retained.push(invoke)
		}
		pendingHostSendsRef.current = retained
	}, [
		activeMessages.length,
		isTaskTranscriptPending,
		visibleCurrentTaskId,
		pendingQueueRequest,
		pendingResumeRequest,
		pendingAskRequests,
		pendingEditRequest,
		editingQueuedMessage,
	])

	const handleSetChatBoxMessage = useCallback(
		(text: string, images: string[], taskId?: string) => {
			// Unscoped legacy insertions are only safe in the blank new-chat draft.
			if (!taskId && visibleCurrentTaskId) return
			updateTaskDraft(taskId, (draft) => ({
				...draft,
				inputValue: draft.inputValue ? `${draft.inputValue} ${text}` : text,
				selectedImages: [...draft.selectedImages, ...images],
			}))
		},
		[updateTaskDraft, visibleCurrentTaskId],
	)

	// Handle stop button click from textarea
	const handleStopTask = useCallback(() => {
		if (isTaskTranscriptPending) return
		vscode.postMessage({
			type: "cancelTask",
			...visibleTaskPayload,
			...(visibleTurnId ? { expectedTurnId: visibleTurnId } : {}),
		})
		setDidClickCancel(true)
	}, [isTaskTranscriptPending, visibleTaskPayload, visibleTurnId, setDidClickCancel])

	const handleComposerFork = useCallback(() => {
		if (editingQueuedMessage) return false
		const command = parseForkChatCommand(inputValue)
		if (!command) return false

		if (!canForkChat) {
			setChatCommandError(t("chat:forkChat.unavailable"))
		} else if (selectedImages.length) {
			setChatCommandError(t("chat:forkChat.removeAttachments"))
		} else if (command.displayName !== undefined && !taskDisplayNameSchema.safeParse(command.displayName).success) {
			setChatCommandError(t("chat:forkChat.invalidName"))
		} else {
			forkCurrentChat(command.displayName)
			setChatCommandError(undefined)
			setInputValue("")
		}
		return true
	}, [
		editingQueuedMessage,
		inputValue,
		canForkChat,
		setChatCommandError,
		t,
		selectedImages.length,
		forkCurrentChat,
		setInputValue,
	])

	const pendingImageReads = useRef(new Set<string | undefined>())
	const handleImageReadsPendingChange = useCallback((taskId: string | undefined, pending: boolean) => {
		if (pending) pendingImageReads.current.add(taskId)
		else pendingImageReads.current.delete(taskId)
	}, [])

	const handleComposerSend = useCallback(() => {
		if (isTaskTranscriptPending || pendingImageReads.current.has(visibleCurrentTaskId)) return
		if (!handleComposerFork() && !isProfileDisabled && !isCondensing)
			handleSendMessage(inputValue, selectedImages, undefined, autoSteer && !isManagedSubagent)
	}, [
		visibleCurrentTaskId,
		handleComposerFork,
		isTaskTranscriptPending,
		isProfileDisabled,
		isCondensing,
		handleSendMessage,
		inputValue,
		selectedImages,
		autoSteer,
		isManagedSubagent,
	])

	// Handle enqueue button click from textarea
	const handleEnqueueCurrentMessage = useCallback(() => {
		if (isTaskTranscriptPending || pendingImageReads.current.has(visibleCurrentTaskId) || handleComposerFork())
			return
		const text = inputValue.trim()
		if (text || selectedImages.length > 0) postQueuedMessage(text, selectedImages)
	}, [
		isTaskTranscriptPending,
		visibleCurrentTaskId,
		handleComposerFork,
		inputValue,
		postQueuedMessage,
		selectedImages,
	])

	const startQueuedMessageEdit = useCallback(
		(message: QueuedMessage) => {
			if (
				!visibleCurrentTaskId ||
				pendingQueueRequestRef.current ||
				pendingEditRequestRef.current ||
				pendingImageReads.current.has(visibleCurrentTaskId)
			)
				return
			setEditingQueuedMessage({
				taskId: visibleCurrentTaskId,
				id: message.id,
				priorText: editingQueuedMessage?.priorText ?? inputValueRef.current,
				priorImages: editingQueuedMessage?.priorImages ?? selectedImagesRef.current,
			})
			setInputValue(message.text)
			setSelectedImages(message.images ?? [])
			requestComposerFocus()
		},
		[
			editingQueuedMessage,
			visibleCurrentTaskId,
			setEditingQueuedMessage,
			setInputValue,
			setSelectedImages,
			requestComposerFocus,
		],
	)

	const cancelQueuedMessageEdit = useCallback(() => {
		if (pendingEditRequestRef.current) return
		if (!editingQueuedMessage) {
			return
		}

		setInputValue(editingQueuedMessage.priorText)
		setSelectedImages(editingQueuedMessage.priorImages)
		setEditingQueuedMessage(null)
		requestComposerFocus()
	}, [editingQueuedMessage, setEditingQueuedMessage, setInputValue, setSelectedImages, requestComposerFocus])

	// This logic depends on the useEffect[messages] above to set alphaAsk,
	// after which buttons are shown and we then send an askResponse to the
	// extension.
	const sendToolApprovalDecision = useCallback(
		(
			decision:
				| "approve_once"
				| "approve_session"
				| "approve_with_amendment"
				| "approve_persistently"
				| "deny"
				| "abort",
			feedback?: string,
		) => {
			if (
				!toolApprovalRequest ||
				!visibleCurrentTaskId ||
				toolApprovalRequest.taskId !== visibleCurrentTaskId ||
				!toolApprovalRequest.availableDecisions.includes(decision)
			) {
				return false
			}
			let toolApprovalDecision: ToolApprovalDecision
			if (decision === "approve_with_amendment") {
				if (!toolApprovalRequest.proposedAmendment) return false
				toolApprovalDecision = { decision, amendment: toolApprovalRequest.proposedAmendment }
			} else if (decision === "approve_persistently") {
				if (!toolApprovalRequest.proposedPersistentAmendment) return false
				toolApprovalDecision = { decision, amendment: toolApprovalRequest.proposedPersistentAmendment }
			} else if (decision === "deny") {
				toolApprovalDecision = { decision, ...(feedback?.trim() ? { feedback: feedback.trim() } : {}) }
			} else {
				toolApprovalDecision = { decision }
			}
			vscode.postMessage({
				type: "toolApprovalResponse",
				taskId: visibleCurrentTaskId,
				approvalRequestId: toolApprovalRequest.requestId,
				toolApprovalDecision,
			})
			setSendingDisabled(true)
			setAlphaAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonText(undefined)
			setSecondaryButtonText(undefined)
			setTertiaryButtonText(undefined)
			setToolApprovalRequest(undefined)
			return true
		},
		[toolApprovalRequest, visibleCurrentTaskId],
	)

	const handlePrimaryButtonClick = useCallback(
		(text?: string, images?: string[]) => {
			if (isVisibleTaskFailedOrClosed || pendingResumeRequestRef.current) {
				return
			}
			const trimmedInput = text?.trim()
			if (isCompletedTaskResponseAsk(alphaAsk)) {
				startNewTask(trimmedInput, images)
				return
			}

			switch (alphaAsk) {
				case "api_req_failed":
				case "mistake_limit_reached":
					// Only send text/images if they exist
					if (trimmedInput || (images && images.length > 0)) {
						vscode.postMessage({
							type: "askResponse",
							askMessageTs: getCurrentAskMessageTs(),
							askResponse: "yesButtonClicked",
							text: trimmedInput,
							images: images,
							...visibleTaskPayload,
						})
						// Clear input state after sending
						setInputValue("")
						setSelectedImages([])
					} else {
						vscode.postMessage({
							type: "askResponse",
							askMessageTs: getCurrentAskMessageTs(),
							askResponse: "yesButtonClicked",
							...visibleTaskPayload,
						})
					}
					break
				case "command":
				case "tool":
				case "use_mcp_server":
					if (toolApprovalRequest) {
						sendToolApprovalDecision("approve_once")
						break
					}
					vscode.postMessage({
						type: "askResponse",
						askMessageTs: getCurrentAskMessageTs(),
						askResponse: "yesButtonClicked",
						...visibleTaskPayload,
					})
					break
				case "resume_task":
					// For completed subtasks (tasks with a parentTaskId and a completion_result),
					// start a new task instead of resuming since the subtask is done
					const isCompletedSubtaskForClick =
						visibleCurrentTaskItem?.parentTaskId &&
						messagesRef.current.some(
							(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
						)
					if (isCompletedSubtaskForClick) {
						startNewTask(trimmedInput, images)
						return
					} else {
						// Only send text/images if they exist
						if (trimmedInput || (images && images.length > 0)) {
							vscode.postMessage({
								type: "askResponse",
								askMessageTs: getCurrentAskMessageTs(),
								askResponse: "yesButtonClicked",
								text: trimmedInput,
								images: images,
								...visibleTaskPayload,
							})
							// Clear input state after sending
							setInputValue("")
							setSelectedImages([])
						} else {
							vscode.postMessage({
								type: "askResponse",
								askMessageTs: getCurrentAskMessageTs(),
								askResponse: "yesButtonClicked",
								...visibleTaskPayload,
							})
						}
					}
					break
				case "command_output":
					vscode.postMessage({
						type: "terminalOperation",
						terminalOperation: "continue",
						...visibleTaskPayload,
					})
					break
			}

			setSendingDisabled(true)
			setAlphaAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonText(undefined)
			setSecondaryButtonText(undefined)
		},
		[
			alphaAsk,
			getCurrentAskMessageTs,
			setInputValue,
			setSelectedImages,
			visibleTaskPayload,
			startNewTask,
			visibleCurrentTaskItem?.parentTaskId,
			isVisibleTaskFailedOrClosed,
			toolApprovalRequest,
			sendToolApprovalDecision,
		],
	)

	const handleSecondaryButtonClick = useCallback(() => {
		if (isVisibleTaskFailedOrClosed) return
		if (isStreaming && !toolApprovalRequest && alphaAsk !== "command_output") {
			vscode.postMessage({
				type: "cancelTask",
				...visibleTaskPayload,
				...(visibleTurnId ? { expectedTurnId: visibleTurnId } : {}),
			})
			setDidClickCancel(true)
			return
		}

		switch (alphaAsk) {
			case "api_req_failed":
			case "mistake_limit_reached":
			case "resume_task":
				startNewTask()
				return
			case "command":
			case "tool":
			case "use_mcp_server":
				if (toolApprovalRequest) {
					const feedback = inputValue.trim()
					if (sendToolApprovalDecision("deny", feedback) && feedback) {
						setInputValue("")
					}
					break
				}
				// Responds to the API with a "This operation failed" and lets it try again.
				vscode.postMessage({
					type: "askResponse",
					askMessageTs: getCurrentAskMessageTs(),
					askResponse: "noButtonClicked",
					...visibleTaskPayload,
				})
				break
			case "command_output": {
				const askMessageTs = getCurrentAskMessageTs()
				if (askMessageTs === undefined) return
				vscode.postMessage({
					type: "terminalOperation",
					terminalOperation: "abort",
					askMessageTs,
					...visibleTaskPayload,
				})
				break
			}
		}
		setSendingDisabled(true)
		setAlphaAsk(undefined)
		setEnableButtons(false)
	}, [
		alphaAsk,
		getCurrentAskMessageTs,
		setInputValue,
		visibleTaskPayload,
		visibleTurnId,
		startNewTask,
		isStreaming,
		setDidClickCancel,
		isVisibleTaskFailedOrClosed,
		toolApprovalRequest,
		inputValue,
		sendToolApprovalDecision,
	])

	const { info: model } = useSelectedModel(apiConfiguration)
	const visibleCurrentTaskItemId = visibleCurrentTaskItem?.id
	const visibleCurrentTaskItemStatus = visibleCurrentTaskItem?.status
	const visibleCurrentTaskItemDesignHandoff = visibleCurrentTaskItem?.designHandoff
	const visibleCurrentTaskItemKind = visibleCurrentTaskItem?.taskKind
	const visibleCurrentTaskItemChildIds = visibleCurrentTaskItem?.childIds
	const visibleCurrentTaskItemCompletedByChildId = visibleCurrentTaskItem?.completedByChildId
	const chatRowTaskItem = useMemo(() => {
		if (!visibleCurrentTaskItemId) {
			return undefined
		}
		return {
			id: visibleCurrentTaskItemId,
			status: visibleCurrentTaskItemStatus,
			designHandoff: visibleCurrentTaskItemDesignHandoff,
			taskKind: visibleCurrentTaskItemKind,
			childIds: visibleCurrentTaskItemChildIds,
			completedByChildId: visibleCurrentTaskItemCompletedByChildId,
		}
	}, [
		visibleCurrentTaskItemId,
		visibleCurrentTaskItemStatus,
		visibleCurrentTaskItemDesignHandoff,
		visibleCurrentTaskItemKind,
		visibleCurrentTaskItemCompletedByChildId,
		visibleCurrentTaskItemChildIds,
	])
	const chatRowEnvironment = useMemo<ChatRowEnvironment>(
		() => ({
			mcpServers,
			alwaysAllowMcp,
			currentCheckpoint,
			mode,
			currentTaskItem: chatRowTaskItem,
			currentTaskId: visibleCurrentTaskId,
			reasoningBlockCollapsed,
			modelSupportsImages: model?.supportsImages,
			getAlphaMessages,
			onShowTask: openTaskWithCache,
		}),
		[
			mcpServers,
			alwaysAllowMcp,
			currentCheckpoint,
			mode,
			chatRowTaskItem,
			visibleCurrentTaskId,
			reasoningBlockCollapsed,
			model?.supportsImages,
			getAlphaMessages,
			openTaskWithCache,
		],
	)

	const shouldDisableImages =
		!model?.supportsImages || selectedImages.length >= MAX_IMAGES_PER_MESSAGE || pendingEditRequest !== null

	const focusUnclaimedComposer = useCallback(() => {
		if (isHidden || sendingDisabled || enableButtons || showChatsPanel || !document.hasFocus()) return
		const focused = document.activeElement
		if (!focused || focused === document.body || focused === document.documentElement) textAreaRef.current?.focus()
	}, [isHidden, sendingDisabled, enableButtons, showChatsPanel])

	const handleMessage = useCallback(
		(e: MessageEvent) => {
			const message: ExtensionMessage = e.data

			switch (message.type) {
				case "action":
					switch (message.action!) {
						case "didBecomeVisible":
							focusUnclaimedComposer()
							break
						case "focusInput":
							textAreaRef.current?.focus()
							break
					}
					break
				case "invoke":
					switch (message.invoke!) {
						case "newChat":
							enterBlankTaskView()
							break
						case "sendToDraft": {
							if (!message.requestId) break
							const request = { type: "apiDraftSendResponse", requestId: message.requestId } as const
							const target = message.nativeChatInputTarget
							if (
								target?.kind !== "draft" ||
								switchingChats ||
								!isProviderDraftView ||
								currentView?.type !== "newTaskDraft" ||
								target.draftId !== currentView.draftId ||
								target.draftId === supersededDraftIdRef.current
							) {
								vscode.postMessage({ ...request, status: "replaced" })
							} else if (getTaskDraft(undefined).pendingNewTaskRequest) {
								vscode.postMessage({ ...request, status: "busy" })
							} else {
								vscode.postMessage({
									...request,
									status: "accepted",
									taskApprovalMode: draftTaskApprovalMode,
								})
							}
							break
						}
						case "sendMessage":
							const hostOwner = message.taskId ?? visibleCurrentTaskId
							const hostDraft = getTaskDraft(hostOwner)
							// The window listener refreshes passively; route an immediate host
							// invoke through the callback from the latest committed task view.
							if (
								hostOwner &&
								(hostOwner !== visibleCurrentTaskId ||
									isTaskTranscriptPending ||
									hostDraft.editingQueuedMessage ||
									hostDraft.pendingEditRequest ||
									hostDraft.pendingResumeRequest ||
									hostDraft.pendingQueueRequest)
							) {
								const pending = pendingHostSendsRef.current
								if (pending.length < MAX_PENDING_HOST_SENDS) {
									pending.push({
										taskId: hostOwner,
										text: message.text ?? "",
										images: message.images ?? [],
									})
								} else {
									setChatCommandError(
										t("chat:hostMessages.deliveryBackpressure", { taskId: hostOwner }),
									)
									console.warn(
										"Dropping host sendMessage while the requested task transcript is unavailable",
									)
								}
								break
							}
							committedSendMessageRef.current(message.text ?? "", message.images ?? [])
							break
						case "setChatBoxMessage":
							handleSetChatBoxMessage(message.text ?? "", message.images ?? [], message.taskId)
							break
					}
					break
				case "condenseTaskContextStarted":
					// Concurrent tasks share this message channel; only update the visible task.
					if (message.text === visibleCurrentTaskId) {
						setIsCondensing(true)
						// Note: sendingDisabled is only set for manual condensation via handleCondenseContext
						// Automatic condensation doesn't disable sending since the task is already running
					}
					break
				case "condenseTaskContextResponse":
					if (message.text === visibleCurrentTaskId) {
						if (isCondensing && sendingDisabled) {
							setSendingDisabled(false)
						}
						setIsCondensing(false)
					}
					break
				case "chatCommandResult": {
					const result = message.chatCommandResult
					if (result?.command === "newTask") {
						const submission = getTaskDraft(undefined).pendingNewTaskRequest
						if (submission?.requestId !== result.requestId || submission.taskId !== result.taskId) break
						if (result.status === "rejected") {
							restoreNewTaskSubmission(submission)
						}
						break
					}
					if (!result?.taskId) break
					const owner = result.taskId
					const draft = getTaskDraft(owner)
					const queueRequest = draft.pendingQueueRequest
					const askRequest = draft.pendingAskRequests.find(
						(request) => request.requestId === result.requestId,
					)
					const asyncSubmission =
						result.command === "askResponse"
							? askRequest
							: result.command === "queueMessage" || result.command === "sendAndSteer"
								? queueRequest
								: result.command === "resumeCompletedTask"
									? draft.pendingResumeRequest
									: undefined
					if (
						result.status === "accepted" &&
						asyncSubmission?.requestId === result.requestId &&
						asyncSubmission.asyncUserInputMessageTs !== undefined
					) {
						const key = `${owner}:${asyncSubmission.asyncUserInputMessageTs}`
						setAnsweredAsyncUserInputTs((current) => new Set(current).add(key))
					}
					if (result.command === "askResponse" && askRequest) {
						const submission = askRequest
						if (owner === visibleCurrentTaskId) {
							pendingAskRequestsRef.current = pendingAskRequestsRef.current.filter(
								(request) => request.requestId !== result.requestId,
							)
							if (result.status === "rejected") {
								if (
									submittedFollowUpRef.current?.taskId === owner &&
									submittedFollowUpRef.current.ts === submission.askMessageTs
								) {
									submittedFollowUpRef.current = undefined
									setCurrentFollowUpTs(null)
								}
								setSendingDisabled(false)
							}
						}
						updateTaskDraft(owner, (current) => ({
							...current,
							...(result.status === "rejected" &&
							current.submittedRecoveryAskTs === submission.askMessageTs
								? { submittedRecoveryAskTs: undefined }
								: {}),
							pendingAskRequests: current.pendingAskRequests.filter(
								(request) => request.requestId !== result.requestId,
							),
							...(result.status === "rejected" &&
							!submission.isNativeUserInput &&
							submission.asyncUserInputMessageTs === undefined
								? {
										inputValue: current.inputValue
											? `${current.inputValue} ${submission.text}`
											: submission.text,
										selectedImages: [...current.selectedImages, ...submission.images],
									}
								: {}),
							chatCommandError:
								result.status === "accepted" ? undefined : t("chat:queuedMessages.answerFailed"),
						}))
					}

					if (
						(result.command === "queueMessage" || result.command === "sendAndSteer") &&
						queueRequest?.requestId === result.requestId &&
						result.command === (queueRequest.command ?? "queueMessage")
					) {
						if (owner === visibleCurrentTaskId) pendingQueueRequestRef.current = null
						updateTaskDraft(owner, (current) => {
							const unchangedText = current.inputValue.trim() === queueRequest.text
							const unchangedImages =
								current.selectedImages.length === queueRequest.images.length &&
								current.selectedImages.every((image, index) => image === queueRequest.images[index])
							const unchanged = unchangedText && unchangedImages
							return {
								...current,
								pendingQueueRequest: null,
								...(result.status === "accepted" &&
								unchanged &&
								queueRequest.asyncUserInputMessageTs === undefined
									? { inputValue: "", selectedImages: [] }
									: {}),
								...(result.status === "rejected" && queueRequest.asyncUserInputMessageTs === undefined
									? {
											inputValue: unchangedText
												? current.inputValue
												: [current.inputValue, queueRequest.text].filter(Boolean).join("\n\n"),
											selectedImages: unchangedImages
												? current.selectedImages
												: [...current.selectedImages, ...queueRequest.images],
										}
									: {}),
								chatCommandError:
									result.status === "accepted"
										? result.command === "sendAndSteer" && result.deliveryState === "queued"
											? t("chat:queuedMessages.steerRetained")
											: undefined
										: t(
												result.command === "sendAndSteer"
													? "chat:queuedMessages.steerFailed"
													: "chat:queuedMessages.queueFailed",
											),
							}
						})
					}

					if (
						(result.command === "steerQueuedMessage" || result.command === "steerNextQueuedMessage") &&
						draft.pendingSteerRequest?.requestId === result.requestId
					) {
						if (owner === visibleCurrentTaskId) pendingSteerRequestRef.current = null
						updateTaskDraft(owner, (current) => ({
							...current,
							pendingSteerRequest: null,
							chatCommandError:
								result.status === "accepted" ? undefined : t("chat:queuedMessages.steerFailed"),
						}))
					}
					if (
						result.command === "editQueuedMessage" &&
						draft.pendingEditRequest?.requestId === result.requestId
					) {
						const submission = draft.pendingEditRequest
						if (owner === visibleCurrentTaskId) pendingEditRequestRef.current = null
						updateTaskDraft(owner, (current) => {
							const edit = current.editingQueuedMessage
							const restoreDraft =
								result.status === "accepted" &&
								edit?.id === submission.messageId &&
								current.inputValue.trim() === submission.text &&
								current.selectedImages.length === submission.images.length &&
								current.selectedImages.every((image, index) => image === submission.images[index])
							return {
								...current,
								pendingEditRequest: null,
								...(restoreDraft
									? {
											inputValue: edit.priorText,
											selectedImages: edit.priorImages,
											editingQueuedMessage: null,
										}
									: {}),
								chatCommandError:
									result.status === "accepted" ? undefined : t("chat:queuedMessages.editFailed"),
							}
						})
					}
					if (
						result.command === "resumeCompletedTask" &&
						draft.pendingResumeRequest?.requestId === result.requestId &&
						(result.status === "rejected" ||
							result.deliveryState === "queued" ||
							messagesRef.current.some((message) => message.queuedMessageIds?.includes(result.requestId)))
					) {
						const submission = draft.pendingResumeRequest
						if (owner === visibleCurrentTaskId) pendingResumeRequestRef.current = null
						updateTaskDraft(owner, (current) => ({
							...current,
							pendingResumeRequest: null,
							...(result.status === "rejected" && submission.asyncUserInputMessageTs === undefined
								? {
										inputValue: current.inputValue
											? `${current.inputValue} ${submission.text}`
											: submission.text,
										selectedImages: [...current.selectedImages, ...submission.images],
									}
								: {}),
							chatCommandError:
								result.status === "rejected"
									? t("chat:queuedMessages.resumeFailed")
									: result.deliveryState === "queued"
										? t("chat:queuedMessages.resumeQueued")
										: undefined,
						}))
					}
					break
				}
				case "taskOpenResult":
					if (message.requestId !== undefined) {
						const pending = latestHistoryOpenRequest.current
						if (pending?.requestId !== message.requestId || pending.taskId !== message.taskId) break
						latestHistoryOpenRequest.current = undefined
					}
					if (message.success === false) {
						setRequestedChatId((requested) => (requested === message.taskId ? undefined : requested))
					}
					if (message.success === true && typeof message.taskId === "string") {
						setIsHistoryExpanded(false)
						setDismissedHistoryRequest(historyFocusRequest)
					}
					if (
						message.requestId === undefined &&
						message.success === false &&
						typeof message.taskId === "string"
					) {
						pendingHostSendsRef.current = pendingHostSendsRef.current.filter(
							(invoke) => invoke.taskId !== message.taskId,
						)
					}
					break
				case "checkpointInitWarning":
					// Concurrent and recently viewed tasks share this message channel.
					// Never project one task's checkpoint state onto another task.
					if (typeof message.taskId === "string" && message.taskId === visibleCurrentTaskId) {
						setCheckpointWarningState(
							message.checkpointWarning
								? { taskId: message.taskId, warning: message.checkpointWarning }
								: undefined,
						)
					}
					break
				case "interactionRequired":
					if (!message.taskId) break
					playSound("notification")
					setNotificationTaskIds((current) =>
						[...current.filter((taskId) => taskId !== message.taskId), message.taskId!].slice(-50),
					)
					break
				case "taskWithAggregatedCosts":
					if (message.text && message.aggregatedCosts) {
						setAggregatedCostsMap((prev) => {
							const newMap = new Map(prev)
							newMap.set(message.text!, message.aggregatedCosts!)
							return newMap
						})
					}
					break
			}
			// textAreaRef.current is not explicitly required here since React
			// guarantees that ref will be stable across re-renders, and we're
			// not using its value but its reference.
		},
		[
			isCondensing,
			getTaskDraft,
			updateTaskDraft,
			setChatCommandError,
			isTaskTranscriptPending,
			switchingChats,
			historyFocusRequest,
			sendingDisabled,
			focusUnclaimedComposer,
			enterBlankTaskView,
			handleSetChatBoxMessage,
			restoreNewTaskSubmission,
			setCheckpointWarningState,
			playSound,
			visibleCurrentTaskId,
			currentView,
			isProviderDraftView,
			draftTaskApprovalMode,
			t,
		],
	)

	const committedMessageHandlerRef = useRef(handleMessage)
	useLayoutEffect(() => {
		committedMessageHandlerRef.current = handleMessage
	}, [handleMessage])
	const dispatchCommittedMessage = useCallback((event: MessageEvent) => committedMessageHandlerRef.current(event), [])
	useEvent("message", dispatchCommittedMessage)

	const visibleMessages = useMemo(() => {
		if (isReadPreview) return readingMessages.slice(1)
		// Pre-compute checkpoint hashes that have associated user messages for O(1) lookup
		const userMessageCheckpointHashes = new Set<string>()
		modifiedMessages.forEach((msg) => {
			if (
				msg.say === "user_feedback" &&
				msg.checkpoint &&
				msg.checkpoint["type"] === "user_message" &&
				msg.checkpoint["hash"]
			) {
				userMessageCheckpointHashes.add(msg.checkpoint["hash"] as string)
			}
		})

		// Filter presentation-only rows. Checkpoint jump uses grouped indices plus
		// revealIndex; collapsed finished activity is unmounted, not hidden-mounted.
		const newVisibleMessages = modifiedMessages.filter((message) => {
			// Filter out checkpoint_saved messages that should be suppressed
			if (message.say === "checkpoint_saved") {
				// Check if this checkpoint has the suppressMessage flag set
				if (
					message.checkpoint &&
					typeof message.checkpoint === "object" &&
					"suppressMessage" in message.checkpoint &&
					message.checkpoint.suppressMessage
				) {
					return false
				}
				// Also filter out checkpoint messages associated with user messages (legacy behavior)
				if (message.text && userMessageCheckpointHashes.has(message.text)) {
					return false
				}
			}

			if (everVisibleMessagesTsRef.current.has(message.ts)) {
				const alwaysHiddenOnceProcessedAsk: AlphaAsk[] = [
					"api_req_failed",
					"resume_task",
					"resume_completed_task",
				]
				const alwaysHiddenOnceProcessedSay = [
					"api_req_finished",
					"api_req_retried",
					"api_req_deleted",
					"mcp_server_request_started",
				]
				if (message.ask && alwaysHiddenOnceProcessedAsk.includes(message.ask)) return false
				if (message.say && alwaysHiddenOnceProcessedSay.includes(message.say)) return false
				if (message.say === "text" && (message.text ?? "") === "" && (message.images?.length ?? 0) === 0) {
					return false
				}
				return true
			}

			switch (message.ask) {
				case "completion_result":
					if (message.text === "") return false
					break
				case "api_req_failed":
				case "resume_task":
				case "resume_completed_task":
					return false
			}
			switch (message.say) {
				case "api_req_finished":
				case "api_req_retried":
				case "api_req_deleted":
					return false
				case "api_req_retry_delayed":
				case "api_req_rate_limit_wait":
					const last1 = modifiedMessages.at(-1)
					const last2 = modifiedMessages.at(-2)
					if (last1?.ask === "resume_task" && last2 === message) {
						return true
					} else if (message !== last1) {
						return false
					}
					break
				case "text":
					if ((message.text ?? "") === "" && (message.images?.length ?? 0) === 0) return false
					break
				case "mcp_server_request_started":
					return false
			}
			return true
		})

		const viewportStart = Math.max(0, newVisibleMessages.length - 100)
		newVisibleMessages
			.slice(viewportStart)
			.forEach((msg: AlphaMessage) => everVisibleMessagesTsRef.current.set(msg.ts, true))

		return newVisibleMessages
	}, [modifiedMessages, isReadPreview, readingMessages])

	useEffect(focusUnclaimedComposer, [focusUnclaimedComposer])

	const groupedMessages = useMemo(() => {
		const filtered: AlphaMessage[] = visibleMessages
		const isCompletedToolAsk = (message: AlphaMessage) =>
			message.type === "ask" &&
			message.ask === "tool" &&
			message.turn === undefined &&
			message.partial !== true &&
			message.isAnswered === true

		// Set of tool names that represent file-editing operations
		const editFileTools = new Set([
			"editedExistingFile",
			"appliedDiff",
			"newFileCreated",
			"insertContent",
			"searchAndReplace",
		])

		type BatchKind = "read" | "list" | "edit"
		const getBatchKind = (message: AlphaMessage): BatchKind | undefined => {
			if (!isCompletedToolAsk(message)) return undefined
			const tool = getToolPresentation(message)
			if (tool?.tool === "readFile" && !tool.batchFiles) return "read"
			if ((tool?.tool === "listFilesTopLevel" || tool?.tool === "listFilesRecursive") && !tool.batchDirs) {
				return "list"
			}
			if (tool && editFileTools.has(tool.tool) && !tool.batchDiffs) return "edit"
			return undefined
		}

		// Synthesize a batch of consecutive read_file asks into a single message
		const synthesizeReadFileBatch = (batch: AlphaMessage[]): AlphaMessage => {
			const batchFiles = batch.map((batchMsg) => {
				const tool = getToolPresentation(batchMsg)
				return {
					path: tool?.path || "",
					lineSnippet: tool?.reason || "",
					isOutsideWorkspace: tool?.isOutsideWorkspace || false,
					key: `${tool?.path}${tool?.reason ? ` (${tool.reason})` : ""}`,
					content: tool?.content || "",
				}
			})

			const firstTool = getToolPresentation(batch[0])
			if (!firstTool) return batch[0]
			return {
				...batch[0],
				text: JSON.stringify({ ...firstTool, batchFiles }),
			}
		}

		// Synthesize a batch of consecutive list_files asks into a single message
		const synthesizeListFilesBatch = (batch: AlphaMessage[]): AlphaMessage => {
			const batchDirs = batch.map((batchMsg) => {
				const tool = getToolPresentation(batchMsg)
				return {
					path: tool?.path || "",
					recursive: tool?.tool === "listFilesRecursive",
					isOutsideWorkspace: tool?.isOutsideWorkspace || false,
					key: tool?.path || "",
				}
			})

			const firstTool = getToolPresentation(batch[0])
			if (!firstTool) return batch[0]
			return {
				...batch[0],
				text: JSON.stringify({ ...firstTool, batchDirs }),
			}
		}

		// Synthesize a batch of consecutive file-edit asks into a single message
		const synthesizeEditFileBatch = (batch: AlphaMessage[]): AlphaMessage => {
			const batchDiffs = batch.map((batchMsg) => {
				const tool = getToolPresentation(batchMsg)
				return {
					path: tool?.path || "",
					changeCount: 1,
					key: tool?.path || "",
					content: tool?.content ?? tool?.diff ?? "",
					diffStats: tool?.diffStats,
					originalContent: tool?.originalContent,
					finalContent: tool?.finalContent,
				}
			})

			const firstTool = getToolPresentation(batch[0])
			if (!firstTool) return batch[0]
			return {
				...batch[0],
				text: JSON.stringify({ ...firstTool, batchDiffs }),
			}
		}

		const synthesizeBatch = {
			read: synthesizeReadFileBatch,
			list: synthesizeListFilesBatch,
			edit: synthesizeEditFileBatch,
		}
		const result: AlphaMessage[] = []
		let batchKind: BatchKind | undefined
		let batch: AlphaMessage[] = []
		const flushBatch = () => {
			if (batch.length === 0 || batchKind === undefined) return
			result.push(batch.length === 1 ? batch[0] : synthesizeBatch[batchKind](batch))
			batch = []
		}
		// Each row is classified once; a different tool kind or an unbatchable
		// message ends the run without joining groups across that boundary.
		for (const message of filtered) {
			const kind = getBatchKind(message)
			if (kind !== batchKind) {
				flushBatch()
				batchKind = kind
			}
			if (kind) batch.push(message)
			else result.push(message)
		}
		flushBatch()
		return result
	}, [visibleMessages])
	const fileChangeTurns = useMemo(
		() =>
			fileChangeTurnsFromMessages(
				groupedMessages,
				visibleCurrentTaskId ?? (task ? String(task.ts) : "task"),
				task,
			),
		[groupedMessages, task, visibleCurrentTaskId],
	)
	const fileChangeTurnsByEndIndex = useMemo(
		() => new Map(fileChangeTurns.map((turn) => [turn.endIndex, turn] as const)),
		[fileChangeTurns],
	)
	const transcriptRootMessageTs = readingMessages.at(0)?.ts
	const transcriptTaskKey = transcriptIdentity
	// A switch request disables input immediately. Keep the current reading window until its replacement arrives.
	const isPartialTranscript = isReadPreview || (Boolean(visibleCurrentTaskId) && readingMessages.length === 0)
	const transcriptWindowKey = transcriptIdentity
		? `${transcriptIdentity}:${transcriptRootMessageTs ?? "pending"}:${isPartialTranscript ? "preview" : "full"}`
		: undefined
	const pendingApprovalTs =
		lastMessage?.type === "ask" &&
		lastMessage.isAnswered !== true &&
		lastMessage.ask !== undefined &&
		approvalAskTypes.has(lastMessage.ask) &&
		enableButtons
			? lastMessage.ts
			: undefined
	const failedApiRequestTs = useMemo(() => {
		if (lastMessage?.ask !== "api_req_failed") return undefined
		for (let index = activeMessages.length - 1; index >= 0; index--) {
			if (activeMessages[index].say === "api_req_started") return activeMessages[index].ts
		}
		return undefined
	}, [activeMessages, lastMessage])
	const actionActivity = useMemo(
		() => getActionActivity(groupedMessages, pendingApprovalTs, failedApiRequestTs),
		[groupedMessages, pendingApprovalTs, failedApiRequestTs],
	)
	const completedTurnActivity = useMemo(
		() => getCompletedTurnActivity(groupedMessages, task, hasCompletedTranscriptBoundary),
		[groupedMessages, task, hasCompletedTranscriptBoundary],
	)
	// Completed work starts folded; opening live details does not open their completed-turn parent.
	const expandedTraces = disclosure.traces
	const focusedActivityRef = useRef<{ taskKey?: string; messageTs: number; element: HTMLElement }>()
	const setTraceExpanded = useCallback(
		(id: number | string, expanded: boolean, kind: ActionActivity["kind"]) => {
			updateDisclosure((current) => ({
				...current,
				traces: { ...current.traces, [traceDisclosureKey({ id, kind })]: expanded },
			}))
		},
		[updateDisclosure],
	)
	const checkpointIndices = useMemo(() => {
		const indices: number[] = []
		for (let i = 0; i < groupedMessages.length; i++) {
			if (groupedMessages[i]?.say === "checkpoint_saved") {
				indices.push(i)
			}
		}
		return indices
	}, [groupedMessages])

	const hasLatestCheckpoint = checkpointIndices.length > 0
	const checkpointSequence = useMemo(
		() => JSON.stringify(checkpointIndices.map((index) => groupedMessages[index].ts)),
		[checkpointIndices, groupedMessages],
	)
	const checkpointJumpCursorRef = useRef<number | null>(null)
	const pendingCheckpointIndexRef = useRef<number | null>(null)

	useEffect(() => {
		// Stream updates replace the projection array without changing checkpoint navigation.
		checkpointJumpCursorRef.current = null
	}, [transcriptTaskKey, task?.ts, checkpointSequence])

	const resolveReadingRow = useCallback(
		(messageTs: number, previousIndex?: number) => {
			if (messageTs === task?.ts) return { index: 0, messageTs }
			const index =
				previousIndex !== undefined && groupedMessages[previousIndex]?.ts === messageTs
					? previousIndex
					: groupedMessages.findIndex((message) => message.ts === messageTs)
			if (index < 0) return undefined
			const turn = !isPartialTranscript && completedTurnActivity.get(index)
			// A saved position inside folded work should reopen with that turn's visible answer.
			if (turn && !expandedTraces[traceDisclosureKey(turn)]) {
				return { index: turn.resultIndex, messageTs: groupedMessages[turn.resultIndex].ts }
			}
			return { index, messageTs }
		},
		[task?.ts, groupedMessages, isPartialTranscript, completedTurnActivity, expandedTraces],
	)

	// Native DOM geometry keeps the scrollbar range exact while chat rows stream,
	// expand, or load asynchronous content. This controller is the sole owner of
	// automatic bottom pinning.
	const {
		scrollMode,
		readingIndex,
		showScrollToBottom,
		handleScrollToBottomClick,
		releaseFollow,
		preserveReadingAnchor,
		setScrollerRef,
		setContentRef,
		handleScrollerScroll,
		handleScrollerWheel,
		handleScrollerPointerDown,
		handleScrollerPointerUp,
		handleContentLoad,
	} = useChatScrollController({
		taskKey: transcriptTaskKey,
		readingTaskId: visibleCurrentTaskId,
		resolveReadingRow,
		preview: isPartialTranscript,
		taskTs: task?.ts,
		itemCount: groupedMessages.length,
	})
	const {
		items: renderedGroupedMessages,
		startIndex: transcriptStartIndex,
		hasOlder: hasOlderTranscript,
		hasNewer: hasNewerTranscript,
		loadOlder: loadOlderTranscript,
		loadNewer: loadNewerTranscript,
		loadAll: loadAllTranscript,
		revealIndex: revealTranscriptIndex,
	} = useProgressiveTranscript(groupedMessages, transcriptWindowKey, false, scrollMode === "FOLLOWING", readingIndex)
	const olderPageRequested = useRef(false)
	const touchStart = useRef<React.Touch>()
	useLayoutEffect(() => {
		olderPageRequested.current = false
	}, [transcriptWindowKey, transcriptStartIndex])
	const nestedScrollerCanScroll = (event: React.UIEvent<HTMLElement>, older: boolean) => {
		for (
			let child = event.target instanceof Element ? event.target : null;
			child && child !== event.currentTarget;
			child = child.parentElement
		) {
			const remaining = older ? child.scrollTop : child.scrollHeight - child.clientHeight - child.scrollTop
			if (
				remaining > CHAT_BOTTOM_EPSILON_PX &&
				(older || ["auto", "scroll", "overlay"].includes(getComputedStyle(child).overflowY))
			)
				return true
		}
		return false
	}
	const readTranscriptPage = (event: React.UIEvent<HTMLElement>, direction: "older" | "newer") => {
		const older = direction === "older"
		if (
			event.defaultPrevented ||
			isHidden ||
			isPartialTranscript ||
			(older ? !hasOlderTranscript : !hasNewerTranscript)
		)
			return
		const scroller = event.currentTarget
		const remaining = older
			? scroller.scrollTop
			: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
		if (remaining > CHAT_BOTTOM_EPSILON_PX || nestedScrollerCanScroll(event, older)) return
		if (older) {
			if (olderPageRequested.current) return
			olderPageRequested.current = true
			releaseFollow("load-older")
			preserveReadingAnchor(loadOlderTranscript)
		} else {
			// Appending below the viewport leaves the current reading row in place.
			releaseFollow("user-scroll")
			loadNewerTranscript()
		}
	}

	const bindTranscriptScroller = useCallback(
		(element: HTMLDivElement | null) => {
			transcriptScrollerRef.current = element
			setScrollerRef(element)
		},
		[setScrollerRef],
	)
	useLayoutEffect(() => {
		const focused = document.activeElement
		const activity = focusedActivityRef.current
		if (isHidden || (activity && activity.taskKey !== transcriptTaskKey)) {
			focusedActivityRef.current = undefined
			return
		}
		if (!activity) return
		const previousHidden = !activity.element.isConnected || activity.element.closest("[hidden]") !== null
		if (!previousHidden || (focused !== document.body && focused !== activity.element)) return
		const index = groupedMessages.findIndex((message) => message.ts === activity.messageTs)
		const parent = completedTurnActivity.get(index)
		const child = actionActivity.get(index)
		const trace = parent && !expandedTraces[traceDisclosureKey(parent)] ? parent : (child ?? parent)
		if (!trace) return
		const key = traceDisclosureKey(trace)
		Array.from(transcriptScrollerRef.current?.querySelectorAll<HTMLButtonElement>("[data-activity-trace-id]") ?? [])
			.find((button) => button.dataset.activityTraceId === key)
			?.focus({ preventScroll: true })
	}, [isHidden, groupedMessages, completedTurnActivity, actionActivity, expandedTraces, transcriptTaskKey])

	// The floating controls are siblings of the transcript scroller, so wheel input
	// over a button would otherwise stop at the overflow-hidden viewport wrapper.
	const handleScrollControlsWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
		event.preventDefault()
		transcriptScrollerRef.current?.scrollBy({ top: event.deltaY, behavior: "auto" })
	}, [])

	const handleSetExpandedRow = useCallback(
		(ts: number, expand?: boolean) => {
			updateDisclosure((current) => ({
				...current,
				rows: { ...current.rows, [ts]: expand === undefined ? !current.rows[ts] : expand },
			}))
		},
		[updateDisclosure],
	)

	const toggleRowExpansion = useCallback(
		(ts: number) => {
			// Release following before either size change, including collapsing a long user message.
			releaseFollow("row-expansion")
			handleSetExpandedRow(ts)
		},
		[handleSetExpandedRow, releaseFollow],
	)
	const handleDisclosureChange = useCallback(
		(messageTs: number, facet: ChatRowDisclosureFacet, expanded: boolean) => {
			releaseFollow("row-expansion")
			updateDisclosure((current) => ({
				...current,
				facets: {
					...current.facets,
					[messageTs]: { ...current.facets[messageTs], [facet]: expanded },
				},
			}))
		},
		[releaseFollow, updateDisclosure],
	)

	// Checkpoint warnings are ephemeral state for the visible task.
	useEffect(() => {
		setCheckpointWarningState(undefined)
	}, [visibleCurrentTaskId])

	// Clear the visible task's warning when its chat is hidden or removed.
	useEffect(() => {
		if (isHidden || !task) {
			setCheckpointWarningState(undefined)
		}
	}, [isHidden, task])
	const checkpointWarning =
		checkpointWarningState && checkpointWarningState.taskId === visibleCurrentTaskId
			? checkpointWarningState.warning
			: undefined

	const placeholderText = isReadPreview
		? t("chat:loadingChatDraft")
		: task
			? t("chat:typeMessage")
			: t("chat:typeTask")

	const switchToMode = useCallback(
		(modeSlug: string): void => {
			// Update local state and notify extension to sync mode change.
			setMode(modeSlug)

			// Send the mode switch message.
			vscode.postMessage({ type: "mode", text: modeSlug })
		},
		[setMode],
	)

	const handleSuggestionClickInRow = useCallback(
		(suggestion: SuggestionItem, event?: React.MouseEvent) => {
			// Suggestions may contain legacy mode hints. Keep the visible workflow
			// within Plan/Code and ignore unknown custom-mode hints.
			const suggestedMode = normalizeUserFacingSuggestionMode(suggestion.mode)
			// Only a user click may change execution mode; auto-approved replies stay in the current mode.
			if (suggestedMode && event && !event.shiftKey) {
				switchToMode(suggestedMode)
			}

			if (event?.shiftKey) {
				// Always append to existing text, don't overwrite
				setInputValue((currentValue: string) => {
					return currentValue !== "" ? `${currentValue} \n${suggestion.answer}` : suggestion.answer
				})
			} else {
				// A suggested answer is separate from the draft in the composer.
				const preservedInput = inputValueRef.current
				const preservedImages = selectedImagesRef.current
				if (handleSendMessage(suggestion.answer, [])) {
					setInputValue(preservedInput)
					setSelectedImages(preservedImages)
				}
			}
		},
		[handleSendMessage, setInputValue, setSelectedImages, switchToMode],
	)

	const handleRequestUserInputSubmit = useCallback(
		(answers: RequestUserInputAnswerMap, askMessageTs: number) => {
			if (!visibleCurrentTaskId || editingQueuedMessage || isVisibleTaskFailedOrClosed) return false
			const boundary = messagesRef.current.findLast(
				(message) =>
					message.type === "ask" ||
					(message.type === "say" && (message.say === "api_req_started" || message.say === "user_feedback")),
			)
			// An answer packet belongs to this ask, even when composer or task state offers another send route.
			if (
				boundary?.type !== "ask" ||
				boundary.ask !== "followup" ||
				boundary.ts !== askMessageTs ||
				boundary.partial === true ||
				boundary.isAnswered === true ||
				(submittedFollowUpRef.current?.taskId === visibleCurrentTaskId &&
					submittedFollowUpRef.current.ts === askMessageTs)
			) {
				return false
			}
			const preservedInput = inputValueRef.current
			const preservedImages = [...selectedImagesRef.current]
			const accepted = handleSendMessage(JSON.stringify({ answers }), [], undefined, false, true)
			if (accepted) {
				setInputValue(preservedInput)
				setSelectedImages(preservedImages)
			}
			return accepted
		},
		[
			handleSendMessage,
			visibleCurrentTaskId,
			editingQueuedMessage,
			isVisibleTaskFailedOrClosed,
			setInputValue,
			setSelectedImages,
		],
	)

	const handleAsyncUserInputSubmit = useCallback(
		(messageTs: number, response: string) => {
			if (
				!visibleCurrentTaskId ||
				pendingResumeRequestRef.current ||
				editingQueuedMessage ||
				isVisibleTaskFailedOrClosed ||
				isBlankTaskPendingRef.current ||
				messagesRef.current.length === 0
			) {
				return false
			}
			if (apiConfiguration?.apiProvider && isRetiredProvider(apiConfiguration.apiProvider)) {
				setShowRetiredProviderWarning(true)
				return false
			}
			const key = `${visibleCurrentTaskId}:${messageTs}`
			const question = messagesRef.current.find(
				(message) => message.ts === messageTs && message.type === "say" && message.say === "async_user_input",
			)
			const draft = getTaskDraft(visibleCurrentTaskId)
			const pending = [draft.pendingQueueRequest, draft.pendingResumeRequest, ...draft.pendingAskRequests].some(
				(submission) => submission?.asyncUserInputMessageTs === messageTs,
			)
			if (!question || question.isAnswered || answeredAsyncUserInputTs.has(key) || pending) {
				return false
			}

			const boundary = messagesRef.current.findLast(
				(message) =>
					message.type === "ask" ||
					(message.type === "say" && (message.say === "api_req_started" || message.say === "user_feedback")),
			)
			if (
				boundary?.type === "ask" &&
				boundary.isAnswered !== true &&
				(boundary.ask === "followup" ||
					boundary.ask === "api_req_failed" ||
					boundary.ask === "mistake_limit_reached")
			) {
				// An earlier nonblocking question cannot answer a different live input boundary.
				return postQueuedMessage(response, [], messageTs)
			}

			// Question replies have their own draft; ordinary input routing must preserve the composer.
			const preservedInput = inputValueRef.current
			const preservedImages = [...selectedImagesRef.current]
			if (!handleSendMessage(response, [], messageTs)) return false
			setInputValue(preservedInput)
			setSelectedImages(preservedImages)
			return true
		},
		[
			handleSendMessage,
			postQueuedMessage,
			visibleCurrentTaskId,
			editingQueuedMessage,
			isVisibleTaskFailedOrClosed,
			apiConfiguration?.apiProvider,
			answeredAsyncUserInputTs,
			getTaskDraft,
			setInputValue,
			setSelectedImages,
		],
	)

	const handleRequestUserInputCancel = useCallback(
		(askMessageTs: number) => {
			if (!visibleCurrentTaskId || isVisibleTaskFailedOrClosed) return
			const boundary = messagesRef.current.findLast(
				(message) =>
					message.type === "ask" ||
					(message.type === "say" && (message.say === "api_req_started" || message.say === "user_feedback")),
			)
			if (
				boundary?.type !== "ask" ||
				boundary.ask !== "followup" ||
				boundary.ts !== askMessageTs ||
				boundary.partial === true ||
				boundary.isAnswered === true ||
				(submittedFollowUpRef.current?.taskId === visibleCurrentTaskId &&
					submittedFollowUpRef.current.ts === askMessageTs)
			) {
				return
			}
			const preservedInput = inputValueRef.current
			const preservedImages = [...selectedImagesRef.current]
			submittedFollowUpRef.current = { taskId: visibleCurrentTaskId, ts: askMessageTs }
			markFollowUpAsAnswered()
			vscode.postMessage({
				type: "askResponse",
				askMessageTs,
				askResponse: "noButtonClicked",
				...visibleTaskPayload,
			})
			handleChatReset()
			setInputValue(preservedInput)
			setSelectedImages(preservedImages)
		},
		[
			handleChatReset,
			markFollowUpAsAnswered,
			visibleCurrentTaskId,
			visibleTaskPayload,
			isVisibleTaskFailedOrClosed,
			setInputValue,
			setSelectedImages,
		],
	)

	const handleBatchFileResponse = useCallback(
		(response: { [key: string]: boolean }) => {
			// Handle batch file response, e.g., for file uploads
			vscode.postMessage({
				type: "askResponse",
				askMessageTs: getCurrentAskMessageTs(),
				askResponse: "objectResponse",
				text: JSON.stringify(response),
				...visibleTaskPayload,
			})
		},
		[visibleTaskPayload, getCurrentAskMessageTs],
	)
	// Cancel backend auto-approval timeout when FollowUpSuggest's countdown effect cleans up.
	// This is called when auto-approve is toggled off, a suggestion is clicked, or the component unmounts.
	const handleFollowUpUnmount = useCallback(() => {
		vscode.postMessage({ type: "cancelAutoApproval", ...visibleTaskPayload })
	}, [visibleTaskPayload])

	const handleScrollToBottomAndResetCheckpointCursor = useCallback(() => {
		checkpointJumpCursorRef.current = null
		handleScrollToBottomClick()
	}, [handleScrollToBottomClick])

	const handleTaskHeaderExpandedChange = useCallback(() => {
		releaseFollow("task-header-toggle")
	}, [releaseFollow])
	const handleFileChangesExpandedChange = useCallback(() => {
		releaseFollow("row-expansion")
	}, [releaseFollow])

	const handleScrollToLatestCheckpoint = useCallback(() => {
		if (checkpointIndices.length === 0) {
			return
		}

		const previousCursor = checkpointJumpCursorRef.current
		const nextCursor = previousCursor === null ? checkpointIndices.length - 1 : Math.max(0, previousCursor - 1)
		const nextCheckpointIndex = checkpointIndices[nextCursor]
		checkpointJumpCursorRef.current = nextCursor

		releaseFollow("checkpoint-navigation")
		const collapsedTraces = [
			completedTurnActivity.get(nextCheckpointIndex),
			actionActivity.get(nextCheckpointIndex),
		].filter((trace): trace is ActionActivity => Boolean(trace && !expandedTraces[traceDisclosureKey(trace)]))
		if (collapsedTraces.length > 0) {
			pendingCheckpointIndexRef.current = nextCheckpointIndex
			for (const trace of collapsedTraces) setTraceExpanded(trace.id, true, trace.kind)
			revealTranscriptIndex(nextCheckpointIndex)
			return
		}
		const checkpoint = transcriptScrollerRef.current?.querySelector<HTMLElement>(
			`[data-chat-message-index="${nextCheckpointIndex}"]`,
		)
		if (checkpoint) {
			checkpoint.scrollIntoView({ block: "center", behavior: "smooth" })
			return
		}

		pendingCheckpointIndexRef.current = nextCheckpointIndex
		revealTranscriptIndex(nextCheckpointIndex)
	}, [
		checkpointIndices,
		releaseFollow,
		revealTranscriptIndex,
		completedTurnActivity,
		actionActivity,
		expandedTraces,
		setTraceExpanded,
	])

	useEffect(() => {
		const pendingCheckpointIndex = pendingCheckpointIndexRef.current
		if (pendingCheckpointIndex === null || pendingCheckpointIndex < transcriptStartIndex) {
			return
		}

		const checkpoint = transcriptScrollerRef.current?.querySelector<HTMLElement>(
			`[data-chat-message-index="${pendingCheckpointIndex}"]`,
		)
		if (checkpoint) {
			pendingCheckpointIndexRef.current = null
			checkpoint.scrollIntoView({ block: "center", behavior: "smooth" })
		}
	}, [renderedGroupedMessages.length, transcriptStartIndex, expandedTraces])

	const itemContent = useCallback(
		(index: number, messageOrGroup: AlphaMessage) => {
			const isLast = index === groupedMessages.length - 1

			// regular message
			return (
				<ChatRow
					key={messageOrGroup.ts}
					message={messageOrGroup}
					environment={chatRowEnvironment}
					isExpanded={expandedRows[messageOrGroup.ts] || false}
					disclosureState={disclosure.facets[messageOrGroup.ts]}
					onDisclosureChange={handleDisclosureChange}
					onToggleExpand={toggleRowExpansion} // This was already stabilized
					lastModifiedMessage={isLast ? modifiedMessages.at(-1) : undefined}
					isLast={isLast}
					isStreaming={isLast && isStreaming}
					messageActionsDisabled={isReadPreview || isTurnActive || isCompletedTaskResumePending}
					hideSubagentGroups={showManagedAgentTree}
					onSuggestionClick={handleSuggestionClickInRow} // This was already stabilized
					onRequestUserInputSubmit={handleRequestUserInputSubmit}
					onRequestUserInputCancel={handleRequestUserInputCancel}
					onAsyncUserInputSubmit={handleAsyncUserInputSubmit}
					isAsyncUserInputPending={pendingAsyncUserInputTs.has(messageOrGroup.ts)}
					isAsyncUserInputAnswered={
						messageOrGroup.type === "say" &&
						messageOrGroup.say === "async_user_input" &&
						(messageOrGroup.isAnswered === true ||
							answeredAsyncUserInputTs.has(`${visibleCurrentTaskId}:${messageOrGroup.ts}`))
					}
					onBatchFileResponse={handleBatchFileResponse}
					onFollowUpUnmount={handleFollowUpUnmount}
					isFollowUpAnswered={
						messageOrGroup.isAnswered === true ||
						messageOrGroup.ts === currentFollowUpTs ||
						isVisibleTaskCompleted
					}
					isFollowUpAutoApprovalPaused={isFollowUpAutoApprovalPaused}
					hasCheckpoint={hasLatestCheckpoint}
					onJumpToPreviousCheckpoint={handleScrollToLatestCheckpoint}
				/>
			)
		},
		[
			chatRowEnvironment,
			expandedRows,
			disclosure.facets,
			handleDisclosureChange,
			toggleRowExpansion,
			modifiedMessages,
			groupedMessages.length,
			isStreaming,
			isTurnActive,
			isCompletedTaskResumePending,
			isReadPreview,
			showManagedAgentTree,
			handleSuggestionClickInRow,
			handleRequestUserInputSubmit,
			handleRequestUserInputCancel,
			handleAsyncUserInputSubmit,
			answeredAsyncUserInputTs,
			pendingAsyncUserInputTs,
			visibleCurrentTaskId,
			handleBatchFileResponse,
			handleFollowUpUnmount,
			currentFollowUpTs,
			isVisibleTaskCompleted,
			isFollowUpAutoApprovalPaused,
			handleScrollToLatestCheckpoint,
			hasLatestCheckpoint,
		],
	)

	const isStandaloneNewTaskAction =
		primaryButtonText === t("chat:startNewTask.title") &&
		!secondaryButtonText &&
		!tertiaryButtonText &&
		!toolApprovalRequest

	const matchesNativeChatInputTarget = (target: NativeChatInputTarget): boolean => {
		if (isHidden || isTaskTranscriptPending) return false
		if (target.kind === "draft") {
			return (
				currentView?.type === "newTaskDraft" &&
				isProviderDraftView &&
				target.draftId === currentView.draftId &&
				target.draftId !== supersededDraftIdRef.current
			)
		}
		if (
			target.taskId !== visibleCurrentTaskId ||
			target.instanceId !== visibleLiveTask?.instanceId ||
			target.turnId !== visibleTurnId
		)
			return false
		const boundary = getCurrentInputBoundary(messagesRef.current)
		const askMessageTs =
			boundary?.type === "ask" && !boundary.partial && !boundary.isAnswered ? boundary.ts : undefined
		return target.askMessageTs === askMessageTs
	}

	useImperativeHandle(ref, () => ({
		startNewChat: () => startNewTask(),
		steerNextQueuedMessage: (taskId, expectedTurnId) => {
			if (
				isTaskTranscriptPending ||
				taskId !== visibleCurrentTaskId ||
				(visibleTurnId !== undefined && expectedTurnId !== visibleTurnId) ||
				isHidden ||
				isManagedSubagent ||
				isProfileDisabled ||
				isCondensing ||
				editingQueuedMessage ||
				pendingQueueRequestRef.current ||
				pendingSteerRequestRef.current ||
				pendingResumeRequestRef.current ||
				pendingEditRequestRef.current
			)
				return
			const request = { requestId: crypto.randomUUID(), taskId }
			pendingSteerRequestRef.current = request
			setPendingSteerRequest(request)
			setChatCommandError(undefined)
			vscode.postMessage({
				type: "steerNextQueuedMessage",
				...request,
				expectedTurnId,
			})
		},
		sendAndSteer: (taskId) => {
			if (
				isTaskTranscriptPending ||
				taskId !== visibleCurrentTaskId ||
				pendingImageReads.current.has(visibleCurrentTaskId) ||
				isHidden ||
				isManagedSubagent ||
				isProfileDisabled ||
				isCondensing ||
				editingQueuedMessage ||
				pendingQueueRequestRef.current ||
				pendingSteerRequestRef.current ||
				pendingResumeRequestRef.current ||
				pendingEditRequestRef.current
			)
				return
			if (!handleComposerFork()) handleSendMessage(inputValue, selectedImages, undefined, true)
		},
		acceptInput: (target) => {
			if (!matchesNativeChatInputTarget(target) || pendingImageReads.current.has(visibleCurrentTaskId)) return
			const hasInput = inputValue.trim() || selectedImages.length > 0

			if (hasInput) {
				// The host Enter shortcut and textarea submit share input routing.
				// Approval buttons remain explicit actions when no draft is present.
				handleComposerSend()
				return
			}

			if (
				target.kind === "task" &&
				target.askMessageTs !== undefined &&
				target.askMessageTs === getCurrentAskMessageTs() &&
				enableButtons &&
				primaryButtonText &&
				!isStandaloneNewTaskAction
			) {
				handlePrimaryButtonClick(inputValue, selectedImages)
			}
		},
		pressButton: (button, target) => {
			if (target.kind !== "task" || !matchesNativeChatInputTarget(target)) return
			const hasCurrentAsk = target.askMessageTs !== undefined && target.askMessageTs === getCurrentAskMessageTs()
			if (button === "primaryButtonClick") {
				if (hasCurrentAsk && enableButtons && primaryButtonText) handlePrimaryButtonClick()
			} else if (
				(hasCurrentAsk && enableButtons && secondaryButtonText) ||
				(isStreaming && alphaAsk !== "command_output")
			) {
				handleSecondaryButtonClick()
			}
		},
	}))

	const areActionButtonsVisible = primaryButtonText || secondaryButtonText || tertiaryButtonText
	const shouldShowActionButtons =
		areActionButtonsVisible &&
		!isTaskTranscriptPending &&
		!isStandaloneNewTaskAction &&
		!isManagedSubagent &&
		!isCompletedTaskResumePending
	const taskHeaderProps: TaskHeaderProps = {
		isVisible: !isHidden,
		apiConfiguration,
		currentTaskItem: visibleCurrentTaskItem,
		taskModel: visibleCurrentTaskItem ? liveTasksById?.[visibleCurrentTaskItem.id]?.model : undefined,
		tokensIn: task ? apiMetrics.totalTokensIn : 0,
		tokensOut: task ? apiMetrics.totalTokensOut : 0,
		cacheWrites: task ? apiMetrics.totalCacheWrites : undefined,
		cacheReads: task ? apiMetrics.totalCacheReads : undefined,
		totalCost: task ? apiMetrics.totalCost : 0,
		aggregatedCost:
			visibleCurrentTaskItem?.id && aggregatedCostsMap.has(visibleCurrentTaskItem.id)
				? aggregatedCostsMap.get(visibleCurrentTaskItem.id)!.totalCost
				: undefined,
		hasSubtasks: Boolean(
			visibleCurrentTaskItem?.id &&
				aggregatedCostsMap.has(visibleCurrentTaskItem.id) &&
				aggregatedCostsMap.get(visibleCurrentTaskItem.id)!.childrenCost > 0,
		),
		parentTaskId: visibleCurrentTaskItem?.parentTaskId,
		launcherTaskId: visibleCurrentTaskItem?.orchestrationParentTaskId ?? visibleLiveTask?.orchestrationParentTaskId,
		onShowTask: openTaskWithCache,
		isManagedSubagent,
		costBreakdown:
			visibleCurrentTaskItem?.id && aggregatedCostsMap.has(visibleCurrentTaskItem.id)
				? getCostBreakdownIfNeeded(aggregatedCostsMap.get(visibleCurrentTaskItem.id)!, {
						own: t("common:costs.own"),
						subtasks: t("common:costs.subtasks"),
					})
				: undefined,
		contextTokens: task ? apiMetrics.contextTokens : 0,
		buttonsDisabled: sendingDisabled || isTaskTranscriptPending || isManagedSubagent || !task,
		handleCondenseContext,
		todos: latestTodos,
		onExpandedChange: handleTaskHeaderExpandedChange,
	}
	const parentChatId = taskHeaderProps.parentTaskId ?? taskHeaderProps.launcherTaskId
	const chatTitle =
		visibleCurrentTaskItem && visibleCurrentTaskItem.id === visibleCurrentTaskId
			? getTaskDisplayName(visibleCurrentTaskItem)
			: undefined

	return (
		<div
			data-testid="chat-view"
			onFocusCapture={(event) => {
				const row = event.target.closest<HTMLElement>("[data-chat-message-ts]")
				focusedActivityRef.current = row
					? {
							taskKey: transcriptTaskKey,
							messageTs: Number(row.dataset.chatMessageTs),
							element: event.target,
						}
					: undefined
			}}
			className={isHidden ? "hidden" : "app-shell fixed inset-0 flex flex-col overflow-hidden"}>
			{!isHidden && (
				<ChatToolbar
					key={visibleCurrentTaskId ?? "new-chat"}
					{...chatToolbarActions}
					renderContext={extensionState.renderContext}
					onNewChat={startBlankTask}
					onForkChat={canForkChat ? () => forkCurrentChat() : undefined}
					navigation={
						task ? (
							<ChatHistorySwitcher
								isVisible={!isHidden}
								currentTaskId={visibleCurrentTaskId}
								currentTaskName={chatTitle}
								onBackToHome={startBlankTask}
								onOpenTask={openTaskWithCache}
								onViewAll={expandChatsPanel}
							/>
						) : undefined
					}
				/>
			)}
			{showAnnouncement && !isHidden && <Announcement hideAnnouncement={hideAnnouncement} />}
			{task ? (
				<>
					{parentChatId && <TaskHeader {...taskHeaderProps} presentation="identity" />}

					{checkpointWarning && (
						<div className="px-3">
							<CheckpointWarning warning={checkpointWarning} />
						</div>
					)}
				</>
			) : (
				<div className="new-task-home relative flex min-h-0 flex-1 flex-col overflow-y-auto">
					<div className="chat-column flex min-h-0 flex-1 flex-col">
						{(taskHistory.length > 0 || showChatsPanel) && (
							<HistoryPreview
								expanded={showChatsPanel}
								onExpand={expandChatsPanel}
								focusRequest={historyFocusRequest}
								onClose={closeChatsPanel}
								onOpenTask={openTaskWithCache}
							/>
						)}
						{/* Keep the decorative watermark from forcing a scrollbar when history fills the panel. */}
						<div
							data-testid="alpha-home-brand"
							className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
							<AlphaHero variant="watermark" />
						</div>
					</div>
				</div>
			)}

			{task && showChatsPanel && (
				<div className="max-h-[40vh] shrink-0 overflow-y-auto px-3 pb-2">
					<HistoryPreview
						expanded
						focusRequest={historyFocusRequest}
						onClose={closeChatsPanel}
						onOpenTask={openTaskWithCache}
					/>
				</div>
			)}

			{!task && showWorktreesInHomeScreen && <WorktreeSelector />}

			{task && (
				<div data-testid="chat-transcript-viewport" className="relative mb-2 min-h-0 flex-1 overflow-hidden">
					<div
						ref={bindTranscriptScroller}
						key={transcriptTaskKey}
						data-testid="chat-transcript-scroller"
						data-chat-transcript-scroller="true"
						data-chat-has-newer={hasNewerTranscript || undefined}
						tabIndex={0}
						className="scrollable h-full min-h-0 w-full overflow-y-auto overscroll-contain"
						style={{
							overflowAnchor: scrollMode === "BROWSING" ? "auto" : "none",
							scrollbarGutter: "stable both-edges",
						}}
						onScroll={(event) =>
							handleScrollerScroll(
								event,
								isHidden || isPartialTranscript ? undefined : loadNewerTranscript,
							)
						}
						onWheel={(event) => {
							if (
								event.defaultPrevented ||
								event.ctrlKey ||
								Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
								nestedScrollerCanScroll(event, event.deltaY < 0)
							)
								return
							handleScrollerWheel(event)
							readTranscriptPage(event, event.deltaY < 0 ? "older" : "newer")
						}}
						onKeyDown={(event) => {
							if (
								event.target !== event.currentTarget ||
								event.defaultPrevented ||
								event.altKey ||
								event.ctrlKey ||
								event.metaKey
							)
								return
							if (event.key === "End" && !event.shiftKey && hasNewerTranscript) {
								event.preventDefault()
								handleScrollToBottomAndResetCheckpointCursor()
							} else if (
								event.key === "ArrowUp" ||
								event.key === "PageUp" ||
								(event.key === " " && event.shiftKey)
							) {
								releaseFollow("user-scroll")
								readTranscriptPage(event, "older")
							} else if (event.key === "Home") {
								releaseFollow("user-scroll")
							} else if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === " ") {
								readTranscriptPage(event, "newer")
							}
						}}
						onTouchStart={(event) => {
							touchStart.current =
								hasNewerTranscript && event.touches.length === 1 ? event.touches[0] : undefined
						}}
						onTouchCancel={() => {
							touchStart.current = undefined
						}}
						onTouchEnd={(event) => {
							const start = touchStart.current
							touchStart.current = undefined
							const end = event.changedTouches[0]
							if (!start || !end || start.identifier !== end.identifier) return
							const dy = start.clientY - end.clientY
							// A folded page can fit the viewport and produce no native scroll event.
							if (dy > Math.max(CHAT_USER_RELEASE_DISTANCE_PX, Math.abs(start.clientX - end.clientX))) {
								readTranscriptPage(event, "newer")
							}
						}}
						onPointerDown={handleScrollerPointerDown}
						onPointerUp={handleScrollerPointerUp}
						onPointerCancel={handleScrollerPointerUp}
						onLoadCapture={handleContentLoad}>
						<div
							ref={setContentRef}
							className="chat-column chat-transcript py-3"
							data-testid="chat-transcript-content"
							data-count={groupedMessages.length}
							data-rendered-count={renderedGroupedMessages.length}>
							<ChatTranscriptRows
								isHidden={isHidden}
								transcriptTaskKey={transcriptTaskKey}
								transcriptStartIndex={transcriptStartIndex}
								hasOlderTranscript={hasOlderTranscript}
								task={task}
								expandedRows={expandedRows}
								isTurnActive={isTurnActive}
								promptActionsDisabled={isReadPreview}
								commandWaitStartedAt={
									hasNewerTranscript ? undefined : effectiveVisibleLiveTask?.commandWaitStartedAt
								}
								chatRowEnvironment={chatRowEnvironment}
								toggleRowExpansion={toggleRowExpansion}
								renderedGroupedMessages={renderedGroupedMessages}
								actionActivity={actionActivity}
								completedTurnActivity={completedTurnActivity}
								expandedTraces={expandedTraces}
								fileChangeTurnsByEndIndex={fileChangeTurnsByEndIndex}
								itemContent={itemContent}
								loadOlderTranscript={loadOlderTranscript}
								loadAllTranscript={loadAllTranscript}
								releaseFollow={releaseFollow}
								preserveReadingAnchor={preserveReadingAnchor}
								setTraceExpanded={setTraceExpanded}
								handleFileChangesExpandedChange={handleFileChangesExpandedChange}
								loadOlderLabel={t("chat:transcript.loadOlder")}
								loadAllLabel={t("chat:transcript.loadAll")}
							/>
							{!isHidden && !isReadPreview && isCondensing && !hasNewerTranscript && (
								<div role="status" data-testid="chat-condensing" className="px-[15px] py-1.5">
									<InProgressRow eventType="condense_context" />
								</div>
							)}
						</div>
					</div>
					{showScrollToBottom && (
						<div
							data-testid="chat-scroll-controls"
							className="pointer-events-none absolute inset-x-0 bottom-2 z-10 flex h-9 items-center justify-center gap-2 px-[15px]"
							onWheel={handleScrollControlsWheel}>
							<StandardTooltip content={t("chat:scrollToBottom")}>
								<Button
									variant="secondary"
									size="icon"
									className="pointer-events-auto rounded-full"
									onClick={handleScrollToBottomAndResetCheckpointCursor}
									aria-label={t("chat:scrollToBottom")}>
									<span className="codicon codicon-chevron-down"></span>
								</Button>
							</StandardTooltip>
							{hasLatestCheckpoint && (
								<StandardTooltip content={t("chat:scrollToLatestCheckpoint")}>
									<Button
										variant="secondary"
										size="icon"
										className="pointer-events-auto rounded-full"
										onClick={handleScrollToLatestCheckpoint}
										aria-label={t("chat:scrollToLatestCheckpoint")}>
										<span className="codicon codicon-history"></span>
									</Button>
								</StandardTooltip>
							)}
						</div>
					)}
				</div>
			)}

			<div
				data-testid="chat-bottom-dock"
				aria-busy={isTaskTranscriptPending || undefined}
				className={cn("chat-column relative z-20 flex shrink-0 flex-col", task ? "pb-3" : "new-task-dock")}>
				{canShowCrossTaskPanel && visibleCurrentTaskId && (
					<CrossTaskPanel
						parentTaskId={visibleCurrentTaskId}
						taskHistory={taskHistory}
						liveTasksById={liveTasksById}
						onOpen={openTaskWithCache}
					/>
				)}
				{showManagedAgentTree && visibleCurrentTaskId && (
					<div className="px-3">
						<SubagentDock
							key={visibleCurrentTaskId}
							parentTaskId={visibleCurrentTaskId}
							groups={managedAgentGroups}
							projection={managedAgentTreeProjection}
							liveTasksById={liveTasksById}
							onShowTask={openTaskWithCache}
							isVisible={!isHidden}
						/>
					</div>
				)}
				{task && (
					<>
						{isCompletedTaskResumePending && !isManagedSubagent && (
							<div
								data-testid="completed-task-resume-pending"
								role="status"
								aria-live="polite"
								className="mb-1 flex h-9 shrink-0 items-center justify-center gap-2 px-[15px] text-vscode-descriptionForeground">
								<span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
								<span>{t("chat:resumeTask.title")}…</span>
							</div>
						)}
						{shouldShowActionButtons && (
							<>
								{toolApprovalRequest?.cwd && (
									<div
										role="note"
										className="mx-[15px] mb-1 rounded-md border border-vscode-panel-border px-3 py-2 text-xs text-vscode-descriptionForeground">
										<span>{t("chat:approveCommand.cwdLabel")}</span>
										<code className="mt-1 block max-h-16 overflow-auto whitespace-pre-wrap break-all font-mono text-vscode-foreground">
											{toolApprovalRequest.cwd}
										</code>
									</div>
								)}
								{toolApprovalRequest?.proposedAmendment && (
									<div
										role="note"
										className="mx-[15px] mb-1 rounded-md border border-vscode-panel-border px-3 py-2 text-xs text-vscode-descriptionForeground">
										<span>{t("chat:approveCommand.review")}</span>
										<code className="mt-1 block max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-vscode-foreground">
											{toolApprovalRequest.proposedAmendment.command}
										</code>
									</div>
								)}
								{toolApprovalRequest?.proposedPersistentAmendment && (
									<div
										role="note"
										className="mx-[15px] mb-1 rounded-md border border-vscode-panel-border px-3 py-2 text-xs text-vscode-descriptionForeground">
										<span>{t("chat:approvePersistentCommand.review")}</span>
										<code className="mt-1 block max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-vscode-foreground">
											{toolApprovalRequest.proposedPersistentAmendment.prefix}
										</code>
									</div>
								)}
								<div
									className={`mb-1 flex h-9 shrink-0 items-center px-[15px] ${enableButtons ? "opacity-100" : "opacity-50"}`}>
									{primaryButtonText && (
										<StandardTooltip
											content={
												primaryButtonText === t("chat:retry.title")
													? t("chat:retry.tooltip")
													: primaryButtonText === t("chat:save.title")
														? t("chat:save.tooltip")
														: primaryButtonText === t("chat:approve.title")
															? t("chat:approve.tooltip")
															: primaryButtonText === t("chat:runCommand.title")
																? t("chat:runCommand.tooltip")
																: primaryButtonText === t("chat:startNewTask.title")
																	? t("chat:startNewTask.tooltip")
																	: primaryButtonText === t("chat:resumeTask.title")
																		? t("chat:resumeTask.tooltip")
																		: primaryButtonText ===
																			  t("chat:proceedAnyways.title")
																			? t("chat:proceedAnyways.tooltip")
																			: primaryButtonText ===
																				  t("chat:proceedWhileRunning.title")
																				? t("chat:proceedWhileRunning.tooltip")
																				: undefined
											}>
											<Button
												variant="primary"
												disabled={!enableButtons}
												className={secondaryButtonText ? "flex-1 mr-[6px]" : "flex-[2] mr-0"}
												onClick={() => handlePrimaryButtonClick(inputValue, selectedImages)}>
												{primaryButtonText}
											</Button>
										</StandardTooltip>
									)}
									{secondaryButtonText && (
										<StandardTooltip
											content={
												secondaryButtonText === t("chat:startNewTask.title")
													? t("chat:startNewTask.tooltip")
													: secondaryButtonText === t("chat:reject.title")
														? t("chat:reject.tooltip")
														: secondaryButtonText === t("chat:terminate.title")
															? t("chat:terminate.tooltip")
															: secondaryButtonText === t("chat:killCommand.title")
																? t("chat:killCommand.tooltip")
																: undefined
											}>
											<Button
												variant="secondary"
												disabled={!enableButtons}
												className={tertiaryButtonText ? "flex-1 mx-[3px]" : "flex-1 ml-[6px]"}
												onClick={() => handleSecondaryButtonClick()}>
												{secondaryButtonText}
											</Button>
										</StandardTooltip>
									)}
									{tertiaryButtonText && (
										<Button
											variant="secondary"
											disabled={!enableButtons}
											className="flex-1 ml-[3px]"
											aria-label={tertiaryButtonText}
											onClick={() => {
												if (toolApprovalRequest) sendToolApprovalDecision("abort")
											}}>
											{tertiaryButtonText}
										</Button>
									)}
								</div>
								{toolApprovalRequest &&
									(toolApprovalRequest.availableDecisions.includes("approve_session") ||
										toolApprovalRequest.availableDecisions.includes("approve_with_amendment") ||
										toolApprovalRequest.availableDecisions.includes("approve_persistently")) && (
										<div
											className={`mb-2 grid shrink-0 grid-cols-3 gap-1 px-[15px] ${enableButtons ? "opacity-100" : "opacity-50"}`}>
											{toolApprovalRequest.availableDecisions.includes("approve_session") && (
												<StandardTooltip content={t("chat:approveSession.tooltip")}>
													<Button
														variant="secondary"
														disabled={!enableButtons}
														aria-label={t("chat:approveSession.title")}
														onClick={() => sendToolApprovalDecision("approve_session")}>
														{t("chat:approveSession.title")}
													</Button>
												</StandardTooltip>
											)}
											{toolApprovalRequest.availableDecisions.includes(
												"approve_persistently",
											) && (
												<StandardTooltip content={t("chat:approvePersistentCommand.tooltip")}>
													<Button
														variant="secondary"
														disabled={!enableButtons}
														aria-label={t("chat:approvePersistentCommand.title")}
														onClick={() =>
															sendToolApprovalDecision("approve_persistently")
														}>
														{t("chat:approvePersistentCommand.title")}
													</Button>
												</StandardTooltip>
											)}
											{toolApprovalRequest.availableDecisions.includes(
												"approve_with_amendment",
											) && (
												<StandardTooltip content={t("chat:approveCommand.tooltip")}>
													<Button
														variant="secondary"
														disabled={!enableButtons}
														aria-label={t("chat:approveCommand.title")}
														onClick={() =>
															sendToolApprovalDecision("approve_with_amendment")
														}>
														{t("chat:approveCommand.title")}
													</Button>
												</StandardTooltip>
											)}
										</div>
									)}
							</>
						)}
					</>
				)}

				{!isManagedSubagent && (
					<QueuedMessages
						queue={displayedMessageQueue}
						pendingMessageId={
							pendingQueuePreview?.id ??
							pendingResumeRequest?.requestId ??
							projectedMessageQueue.find(
								(message) =>
									message.deliveryState === "delivering" &&
									transcriptQueuedMessageIds.has(message.id),
							)?.id
						}
						editingDisabled={Boolean(pendingQueueRequest || pendingEditRequest)}
						editingMessageId={editingQueuedMessage?.id}
						steeringMessageId={pendingSteerRequest?.messageId}
						steeringPending={Boolean(pendingSteerRequest)}
						onRemove={(index) => {
							if (visibleMessageQueue[index]) {
								vscode.postMessage({
									type: "removeQueuedMessage",
									text: visibleMessageQueue[index].id,
									...visibleTaskPayload,
								})
							}
						}}
						onSteer={(index) => {
							if (visibleMessageQueue[index] && visibleCurrentTaskId && !pendingSteerRequestRef.current) {
								const requestId = crypto.randomUUID()
								const request = {
									requestId,
									taskId: visibleCurrentTaskId,
									messageId: visibleMessageQueue[index].id,
								}
								pendingSteerRequestRef.current = request
								setPendingSteerRequest(request)
								setChatCommandError(undefined)
								vscode.postMessage({
									type: "steerQueuedMessage",
									text: visibleMessageQueue[index].id,
									taskId: visibleCurrentTaskId,
									requestId,
									...(visibleTurnId ? { expectedTurnId: visibleTurnId } : {}),
								})
							}
						}}
						onEdit={(index) => {
							if (visibleMessageQueue[index]) {
								startQueuedMessageEdit(visibleMessageQueue[index])
							}
						}}
						onReorder={(fromIndex, toIndex) => {
							if (visibleMessageQueue[fromIndex]) {
								vscode.postMessage({
									type: "reorderQueuedMessage",
									payload: {
										id: visibleMessageQueue[fromIndex].id,
										toIndex,
									},
									...visibleTaskPayload,
								})
							}
						}}
					/>
				)}
				{notificationTaskIds
					.filter((taskId) => taskId !== visibleCurrentTaskId)
					.map((taskId) => (
						<div
							key={taskId}
							role="status"
							className="mx-[15px] mb-2 flex items-center gap-2 text-xs text-vscode-descriptionForeground">
							<span className="min-w-0 flex-1 truncate">
								{t("chat:taskAttention.waiting", {
									name: getTaskDisplayName(
										taskHistory.find((item) => item.id === taskId) ?? { task: taskId },
									),
								})}
							</span>
							<Button
								variant="secondary"
								size="sm"
								aria-label={t("chat:taskAttention.openNamed", {
									name: getTaskDisplayName(
										taskHistory.find((item) => item.id === taskId) ?? { task: taskId },
									),
								})}
								onClick={() => {
									openTaskWithCache(taskId)
									setNotificationTaskIds((current) => current.filter((id) => id !== taskId))
								}}>
								{t("chat:taskAttention.open")}
							</Button>
						</div>
					))}
				{chatCommandError && (
					<div
						role="alert"
						className="mx-[15px] mb-2 rounded-md border border-vscode-inputValidation-errorBorder bg-vscode-inputValidation-errorBackground px-3 py-2 text-sm text-vscode-inputValidation-errorForeground">
						{chatCommandError}
					</div>
				)}
				{isPreparingFirstRequest && (
					<div role="status" className="mx-[15px] mb-2 text-sm text-vscode-descriptionForeground">
						{t("chat:taskStartup.starting")}
					</div>
				)}
				{isModelResponseDelayed && (
					<div
						role="status"
						className="mx-[15px] mb-2 rounded-md border border-vscode-panel-border px-3 py-2 text-sm text-vscode-descriptionForeground">
						{t("chat:modelResponseDelayed")}
					</div>
				)}
				{showRetiredProviderWarning && (
					<div className="px-[15px] py-1">
						<WarningRow
							title={t("chat:retiredProvider.title")}
							message={t("chat:retiredProvider.message")}
							actionText={t("chat:retiredProvider.openSettings")}
							onAction={() => vscode.postMessage({ type: "switchTab", tab: "settings" })}
						/>
					</div>
				)}
				{!isManagedSubagent && (
					<ChatTextArea
						ref={textAreaRef}
						isVisible={!isHidden}
						contextControl={<TaskHeader {...taskHeaderProps} presentation="composer" />}
						appearance={task ? "default" : "newTask"}
						inputValue={inputValue}
						setInputValue={setInputValue}
						sendingDisabled={
							isProfileDisabled ||
							isTaskTranscriptPending ||
							Boolean(visibleNewTaskSubmission) ||
							isCompletedTaskResumePending ||
							isCondensing ||
							Boolean(pendingQueueRequest || pendingEditRequest)
						}
						selectApiConfigDisabled={
							isTurnActive && !isCompletedTaskResponseBoundary && alphaAsk !== "api_req_failed"
						}
						placeholderText={placeholderText}
						selectedImages={selectedImages}
						setSelectedImages={setSelectedImages}
						onImageReadsPendingChange={handleImageReadsPendingChange}
						onSend={handleComposerSend}
						canForkChat={canForkChat}
						shouldDisableImages={shouldDisableImages}
						mode={mode}
						setMode={setMode}
						modeShortcutText={modeShortcutText}
						isEditMode={Boolean(editingQueuedMessage)}
						onCancel={cancelQueuedMessageEdit}
						isStreaming={!isTaskTranscriptPending && isStreaming}
						onStop={handleStopTask}
						onEnqueueMessage={handleEnqueueCurrentMessage}
						enqueueDisabled={Boolean(pendingQueueRequest) || isTaskTranscriptPending}
						conversationAlphaMessages={conversationPromptMessages}
						conversationTaskId={visibleCurrentTaskId}
						onRestoreHistoryDraft={restoreHistoryDraft}
						isInTask={Boolean(task)}
						isTaskDraft={isDraftView}
						draftApprovalMode={draftApprovalMode}
						onDraftApprovalModeChange={setDraftApprovalMode}
					/>
				)}
				{isManagedSubagent && (
					<div className="px-3">
						<TaskHeader {...taskHeaderProps} presentation="composer" />
					</div>
				)}
			</div>
		</div>
	)
}

const ChatView = forwardRef(ChatViewComponent)

export default ChatView
