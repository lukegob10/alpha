import {
	type AgentLifecycleSnapshot,
	type AlphaAsk,
	type AlphaMessage,
	type LiveTaskMetadata,
	TaskLifecycleState,
	TaskStatus,
} from "@alpha-code/types"
import path from "node:path"

import { findLast } from "../../shared/array"
import type { Task } from "../task/Task"
import { buildTaskReadPreview, type StoredTaskReadPreview } from "../task-persistence/taskReadPreview"
import { commandSessionRegistry } from "../tools/CommandSessionRegistry"
import {
	projectAgentLifecycleSnapshot,
	projectAlphaMessageStatus,
	type AlphaMessageStatusProjection,
} from "./AgentLifecycleProjection"

export const DEFAULT_MAX_LIVE_TASKS = 3
export const MIN_MAX_LIVE_TASKS = 1
export const MAX_MAX_LIVE_TASKS = 50

export const normalizeMaxLiveTasks = (value: unknown): number => {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_MAX_LIVE_TASKS
	}

	return Math.min(Math.max(Math.trunc(value), MIN_MAX_LIVE_TASKS), MAX_MAX_LIVE_TASKS)
}

type TaskSession = {
	idleTimer?: NodeJS.Timeout
	task: Task
	owner: TaskSessionRegistry
	lifecycle: TaskLifecycleState
	transcriptRevision: number
	lastActivityAt: number
	waitingReason?: string
	/** Canonical lifecycle state, when the runtime has supplied one. */
	lifecycleSnapshot?: AgentLifecycleSnapshot
	/** Derived from the owned snapshot so metadata reads do not rescan tool history. */
	hasPendingToolCalls: boolean
}

interface RecentPrimaryView {
	live?: { revision: number; rows: AlphaMessage[] }
	stored?: StoredTaskReadPreview
}

type SharedTaskSessions = {
	sessions: Map<string, TaskSession>
	recentPrimaryViews: Map<string, RecentPrimaryView>
	views: Set<TaskSessionRegistry>
	lifecycleSnapshots: Map<string, AgentLifecycleSnapshot>
	lifecycleDegradedTaskIds: Set<string>
	nextTranscriptRevision: number
	maxLiveTasks: number
	ownershipOperations: Map<string, Promise<void>>
	deletingHistory: Set<string>
	slotReservations: Map<string, TaskSlotReservation>
	startupRecovery?: Promise<void>
}

type TaskSlotReservation = {
	owner: TaskSessionRegistry
	rootTaskId: string
	count: number
	taskIds?: readonly string[]
	admission?: true
}

const createSharedTaskSessions = (maxLiveTasks: number): SharedTaskSessions => ({
	sessions: new Map(),
	recentPrimaryViews: new Map(),
	views: new Set(),
	lifecycleSnapshots: new Map(),
	lifecycleDegradedTaskIds: new Set(),
	nextTranscriptRevision: 0,
	maxLiveTasks: normalizeMaxLiveTasks(maxLiveTasks),
	ownershipOperations: new Map(),
	deletingHistory: new Set(),
	slotReservations: new Map(),
})

const terminalLifecycleStates = new Set<TaskLifecycleState>([
	TaskLifecycleState.Completed,
	TaskLifecycleState.Failed,
	TaskLifecycleState.Closed,
])

// A fresh completion_result is still an open review/follow-up boundary. Only a
// persisted resume_completed_task represents an already-terminal session.
const terminalAskTypes = new Set<AlphaAsk>(["resume_completed_task"])

const isTerminalLifecycle = (lifecycle: TaskLifecycleState) => terminalLifecycleStates.has(lifecycle)

const isTerminalAsk = (ask: AlphaAsk | undefined) => Boolean(ask && terminalAskTypes.has(ask))

const terminalInputAskTypes = new Set<AlphaAsk>(["completion_result", "resume_task", "resume_completed_task"])

const canAcceptTerminalAskInput = (ask: AlphaAsk | undefined) => Boolean(ask && terminalInputAskTypes.has(ask))

const hasPendingToolCalls = (snapshot: AgentLifecycleSnapshot | undefined): boolean => {
	if (!snapshot?.acceptedToolCallIds.length) return false
	const terminalToolCalls = new Set(snapshot.terminalToolCallIds)
	return snapshot.acceptedToolCallIds.some((id) => !terminalToolCalls.has(id))
}

export class TaskSessionRegistry {
	private static readonly hosts = new Map<string, SharedTaskSessions>()
	private readonly shared: SharedTaskSessions
	private selectedId: string | undefined
	private selectionSubscribed = true
	onIdleCompletedTask?: (task: Task, stillIdle: () => boolean) => Promise<void>

	setSelectionSubscribed(subscribed: boolean): void {
		if (this.selectionSubscribed === subscribed) return
		this.selectionSubscribed = subscribed
		if (subscribed && this.selectedId) this.rememberPrimaryView(this.selectedId)
		if (this.selectedId) this.refreshIdleTimer(this.sessions.get(this.selectedId))
	}

	private rememberPrimaryView(taskId: string): void {
		const recent = this.shared.recentPrimaryViews
		if (!this.selectionSubscribed || this.sessions.get(taskId)?.task.taskKind !== "primary") return
		const preview = recent.get(taskId)
		recent.delete(taskId)
		recent.set(taskId, { ...preview })
		if (recent.size > 2) {
			const oldest = recent.keys().next().value
			if (oldest !== undefined) recent.delete(oldest)
		}
	}

	getRecentLiveReadPreview(taskId: string): AlphaMessage[] | undefined {
		const live = this.shared.recentPrimaryViews.get(taskId)?.live
		return live && live.revision === this.getTranscriptRevision(taskId) ? live.rows : undefined
	}

	getRecentStoredReadPreview(taskId: string): StoredTaskReadPreview | undefined {
		return this.shared.recentPrimaryViews.get(taskId)?.stored
	}

	async primeRecentStoredReadPreview(
		taskId: string,
		read: () => Promise<StoredTaskReadPreview | undefined>,
	): Promise<void> {
		const slot = this.shared.recentPrimaryViews.get(taskId)
		if (!slot || this.sessions.has(taskId)) return
		const stored = await read()
		// A new selection, replacement, or deletion can retire this slot during the read.
		if (slot === this.shared.recentPrimaryViews.get(taskId) && !this.sessions.has(taskId)) slot.stored = stored
	}

	private get activeTaskId(): string | undefined {
		return this.selectedId
	}

	private set activeTaskId(id: string | undefined) {
		const previous = this.selectedId
		if (id === previous) return
		this.selectedId = id
		if (previous) this.refreshIdleTimer(this.sessions.get(previous))
		if (id) this.refreshIdleTimer(this.sessions.get(id))
	}

	/** Codex app-server d67d903b grants 60s after the last subscriber leaves. Each Alpha view pins its selection. */
	private refreshIdleTimer(session: TaskSession | undefined): void {
		if (!session) return
		clearTimeout(session.idleTimer)
		session.idleTimer = undefined
		const unload = session.owner.onIdleCompletedTask
		if (!unload || session.task.taskKind !== "primary") return
		const { task } = session
		const eligible = () =>
			this.sessions.get(task.taskId) === session &&
			!this.isHistoryDeleting(task.taskId) &&
			!session.hasPendingToolCalls &&
			(session.lifecycle === TaskLifecycleState.Completed || task.taskAsk?.ask === "resume_completed_task") &&
			![...this.shared.views].some((view) => view.selectionSubscribed && view.activeTaskId === task.taskId)
		if (!eligible()) return
		const timer = setTimeout(async () => {
			const stillIdle = () => session.idleTimer === timer && eligible()
			try {
				if (stillIdle()) await unload(task, stillIdle)
			} finally {
				// A busy background task gets a new grace period. Never rearm a replaced owner or timer.
				if (session.idleTimer === timer) this.refreshIdleTimer(session)
			}
		}, 60_000)
		timer.unref()
		session.idleTimer = timer
	}

	/** Share runtime ownership while retaining a distinct selection for each view. */
	static forGlobalStorage(globalStoragePath: string, maxLiveTasks = DEFAULT_MAX_LIVE_TASKS): TaskSessionRegistry {
		const resolvedPath = path.resolve(globalStoragePath)
		const key = process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath
		let shared = this.hosts.get(key)
		if (!shared) {
			shared = createSharedTaskSessions(maxLiveTasks)
			this.hosts.set(key, shared)
		}
		return new TaskSessionRegistry(maxLiveTasks, shared)
	}

	constructor(maxLiveTasks = DEFAULT_MAX_LIVE_TASKS, shared?: SharedTaskSessions) {
		this.shared = shared ?? createSharedTaskSessions(maxLiveTasks)
		this.shared.views.add(this)
	}

	private get sessions(): Map<string, TaskSession> {
		return this.shared.sessions
	}

	private get lifecycleSnapshots(): Map<string, AgentLifecycleSnapshot> {
		return this.shared.lifecycleSnapshots
	}

	private get lifecycleDegradedTaskIds(): Set<string> {
		return this.shared.lifecycleDegradedTaskIds
	}

	private get nextTranscriptRevision(): number {
		return this.shared.nextTranscriptRevision
	}

	private set nextTranscriptRevision(value: number) {
		this.shared.nextTranscriptRevision = value
	}

	private get maxLiveTasks(): number {
		return this.shared.maxLiveTasks
	}

	private set maxLiveTasks(value: number) {
		this.shared.maxLiveTasks = value
	}

	getOwner(taskId: string): TaskSessionRegistry | undefined {
		return this.sessions.get(taskId)?.owner
	}

	sharesHostWith(other: TaskSessionRegistry): boolean {
		return this.shared === other.shared
	}

	ownsTask(taskId: string): boolean {
		return this.getOwner(taskId) === this
	}

	getOwnedTasks(): Task[] {
		return Array.from(this.sessions.values())
			.filter((session) => session.owner === this)
			.map((session) => session.task)
	}

	getReservedTaskSlots(
		rootTaskId: string,
		isRootTaskRegistered: (taskId: string) => boolean,
		excludedReservationId?: string,
	): { total: number; root: number } {
		let total = 0
		let root = 0
		const admittedTaskIds = new Set(
			[...this.shared.slotReservations]
				.filter(([id, reservation]) => id !== excludedReservationId && reservation.admission)
				.flatMap(([, reservation]) => reservation.taskIds ?? []),
		)
		for (const [id, reservation] of this.shared.slotReservations) {
			if (id === excludedReservationId) continue
			const unregistered = reservation.taskIds?.filter(
				(taskId) => !this.sessions.has(taskId) && (reservation.admission || !admittedTaskIds.has(taskId)),
			)
			total += unregistered ? Math.min(reservation.count, unregistered.length) : reservation.count
			if (reservation.rootTaskId === rootTaskId) {
				root += unregistered
					? Math.min(reservation.count, unregistered.filter((taskId) => !isRootTaskRegistered(taskId)).length)
					: reservation.count
			}
		}
		return { total, root }
	}

	/** Hold host capacity across asynchronous construction, reusing an owned prepared child slot. */
	reserveTaskAdmission(taskId: string): () => void {
		if (this.isHistoryDeleting(taskId)) throw new Error("Task history is being deleted")
		const reservationId = `task-admission:${taskId}`
		if (this.sessions.has(taskId) || this.shared.slotReservations.has(reservationId)) {
			throw new Error(`Task ${taskId} already has a registered or admitting runtime owner`)
		}
		const prepared = [...this.shared.slotReservations.values()].find((reservation) =>
			reservation.taskIds?.includes(taskId),
		)
		if (prepared && prepared.owner !== this) {
			throw new Error(`Task ${taskId} capacity reservation requires its current owner`)
		}
		if (!prepared && !this.canCreateTask()) {
			throw new Error(
				`Maximum live task limit reached (${this.maxLiveTasks}). Close a running task before starting another.`,
			)
		}
		// Prepared reservations exclude this admitted identity while the claim is
		// held. Releasing a cancelled group therefore cannot free an in-flight slot.
		const reservation: TaskSlotReservation = {
			owner: this,
			rootTaskId: prepared?.rootTaskId ?? taskId,
			count: 1,
			taskIds: [taskId],
			admission: true,
		}
		this.shared.slotReservations.set(reservationId, reservation)
		return () => {
			if (this.shared.slotReservations.get(reservationId) === reservation) this.releaseTaskSlots(reservationId)
		}
	}

	/** Claim prepared-child capacity synchronously, before approval/context preparation can yield. */
	reserveTaskSlots(
		reservationId: string,
		options: {
			rootTaskId: string
			count: number
			maxTotalTasks: number
			maxRootTasks: number
			activeRootTasks: number
			isRootTaskRegistered: (taskId: string) => boolean
		},
	): void {
		if (this.shared.slotReservations.has(reservationId)) {
			throw new Error(`Task capacity reservation ${reservationId} already exists`)
		}
		if (!Number.isSafeInteger(options.count) || options.count < 1) {
			throw new Error("Task capacity reservation must contain a positive task count")
		}
		const reserved = this.getReservedTaskSlots(options.rootTaskId, options.isRootTaskRegistered)
		const totalLimit = Math.min(this.maxLiveTasks, options.maxTotalTasks)
		const availableTotal = Math.max(0, totalLimit - this.getLiveTaskCount() - reserved.total)
		if (options.count > availableTotal) {
			throw new Error(
				`Not enough task capacity for ${options.count} sub-agent${options.count === 1 ? "" : "s"}. ` +
					`Available slots: ${availableTotal}; effective total live-task maximum: ${totalLimit}.`,
			)
		}
		const availableRoot = Math.max(0, options.maxRootTasks - options.activeRootTasks - reserved.root)
		if (options.count > availableRoot) {
			throw new Error(
				`Not enough root-wide child capacity for ${options.count} sub-agent${options.count === 1 ? "" : "s"}. ` +
					`Available slots: ${availableRoot}; effective root child maximum: ${options.maxRootTasks}.`,
			)
		}
		this.shared.slotReservations.set(reservationId, {
			owner: this,
			rootTaskId: options.rootTaskId,
			count: options.count,
		})
	}

	setReservedTaskIds(reservationId: string, taskIds: readonly string[]): void {
		const reservation = this.shared.slotReservations.get(reservationId)
		if (!reservation || reservation.owner !== this) {
			throw new Error(`Task capacity reservation ${reservationId} requires its current owner`)
		}
		if (taskIds.length !== reservation.count || new Set(taskIds).size !== taskIds.length) {
			throw new Error("Task capacity reservation identities must match its reserved count")
		}
		reservation.taskIds = [...taskIds]
	}

	releaseTaskSlots(reservationId: string): void {
		const reservation = this.shared.slotReservations.get(reservationId)
		if (!reservation) return
		if (reservation.owner !== this) {
			throw new Error(`Task capacity reservation ${reservationId} requires its current owner`)
		}
		this.shared.slotReservations.delete(reservationId)
	}

	/** Detach presentation without releasing tasks whose cleanup may still need retrying. */
	disposeView(): void {
		this.onIdleCompletedTask = undefined
		for (const session of this.sessions.values()) {
			if (session.owner === this) {
				clearTimeout(session.idleTimer)
				session.idleTimer = undefined
			}
		}
		this.clearFocus()
		this.shared.views.delete(this)
		if (this.shared.views.size === 0) this.shared.recentPrimaryViews.clear()
	}

	/** Serialize replacement and cleanup for one stable task identity across views. */
	async runOwnershipOperation<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.shared.ownershipOperations.get(taskId) ?? Promise.resolve()
		let release!: () => void
		const pending = new Promise<void>((resolve) => {
			release = resolve
		})
		this.shared.ownershipOperations.set(taskId, pending)
		await previous
		try {
			return await operation()
		} finally {
			release()
			if (this.shared.ownershipOperations.get(taskId) === pending) {
				this.shared.ownershipOperations.delete(taskId)
			}
		}
	}

	isHistoryDeleting(taskId: string): boolean {
		return this.shared.deletingHistory.has(taskId)
	}

	isTaskAdmissionPending(taskId: string): boolean {
		return this.shared.slotReservations.has(`task-admission:${taskId}`)
	}

	/** Keep selected IDs unavailable for restore until their history and artifacts have settled. */
	async runHistoryDeletion<T>(taskIds: readonly string[], operation: () => Promise<T>): Promise<T> {
		if (taskIds.some((id) => this.isHistoryDeleting(id))) throw new Error("Task history is already being deleted")
		for (const id of taskIds) {
			this.shared.deletingHistory.add(id)
			this.shared.recentPrimaryViews.delete(id)
		}
		try {
			return await operation()
		} finally {
			for (const id of taskIds) {
				this.shared.deletingHistory.delete(id)
				const session = this.sessions.get(id)
				// The original timer may have expired while deletion held this chat.
				if (session && !session.idleTimer) this.refreshIdleTimer(session)
			}
		}
	}

	/** Recovery is host startup work; later views join it without rerunning it. */
	runStartupRecovery(recover: (hasOwner: (taskId: string) => boolean) => Promise<void>): Promise<void> {
		this.shared.startupRecovery ??= Promise.resolve().then(() => recover((taskId) => this.sessions.has(taskId)))
		return this.shared.startupRecovery
	}

	/** Keep the canonical handle registered until its effect cleanup and termination settle. */
	async releaseAfterCleanup(task: Task, cleanup: () => Promise<void>): Promise<void> {
		await this.runOwnershipOperation(task.taskId, async () => {
			if (this.getTask(task.taskId) !== task || !this.ownsTask(task.taskId)) {
				throw new Error(`Task ${task.taskId} cleanup requires its current session owner`)
			}
			await cleanup()
			this.unregister(task.taskId, task)
		})
	}

	/** Terminal runtime accounting is separate from the live execution cap. */
	getTerminalSubagentTasks(): Task[] {
		return [...this.sessions.values()]
			.filter(
				(session) =>
					session.owner === this && session.task.taskKind === "subagent" && !this.isLiveSession(session),
			)
			.sort(
				(left, right) =>
					left.lastActivityAt - right.lastActivityAt || left.task.taskId.localeCompare(right.task.taskId),
			)
			.map((session) => session.task)
	}

	/** Unload an exact idle runtime, retaining ownership and replay caches if cleanup fails. */
	async unloadAfterCleanup(
		task: Task,
		cleanup: () => Promise<void>,
		canUnload: () => boolean = () => true,
		afterUnload: () => void = () => undefined,
	): Promise<boolean> {
		return this.runOwnershipOperation(task.taskId, async () => {
			const session = this.sessions.get(task.taskId)
			if (
				!session ||
				session.task !== task ||
				session.owner !== this ||
				task.taskKind !== "subagent" ||
				this.isLiveSession(session) ||
				[...this.shared.views].some((view) => view.activeTaskId === task.taskId) ||
				!canUnload()
			)
				return false
			await cleanup()
			if (
				this.getTask(task.taskId) !== task ||
				!this.ownsTask(task.taskId) ||
				this.isLiveSession(session) ||
				[...this.shared.views].some((view) => view.activeTaskId === task.taskId) ||
				!canUnload()
			)
				return false
			this.unregister(task.taskId, task)
			this.clearLifecycleSnapshot(task.taskId)
			this.lifecycleDegradedTaskIds.delete(task.taskId)
			// Keep host cache release inside the identity queue so a cold successor
			// cannot publish between unregister and removal of the old journal.
			afterUnload()
			return true
		})
	}

	setMaxLiveTasks(maxLiveTasks: number): void {
		this.maxLiveTasks = normalizeMaxLiveTasks(maxLiveTasks)
	}

	getMaxLiveTasks(): number {
		return this.maxLiveTasks
	}

	getActiveTaskId(): string | undefined {
		return this.activeTaskId
	}

	getActiveTask(): Task | undefined {
		return this.activeTaskId ? this.sessions.get(this.activeTaskId)?.task : undefined
	}

	/** Registration order stays stable while activity and per-view selection change. */
	getAdjacentTaskId(direction: -1 | 1, needsInputOnly = false): string | undefined {
		const tasks = Array.from(this.sessions.values()).filter(
			({ task }) => task.taskKind !== "subagent" && !task.abandoned && !task.abort,
		)
		const current = tasks.findIndex(({ task }) => task.taskId === this.activeTaskId)
		const metadata = needsInputOnly ? this.getMetadata() : undefined
		for (let offset = 1; offset <= tasks.length; offset++) {
			const index =
				current === -1
					? direction === 1
						? offset - 1
						: tasks.length - offset
					: (current + direction * offset + tasks.length) % tasks.length
			const taskId = tasks[index].task.taskId
			const state = metadata?.[taskId]
			if (
				!needsInputOnly ||
				(state?.isWaitingForInput &&
					state.waitingReason !== "completion" &&
					state.waitingReason !== "completion_result")
			)
				return taskId
		}
		return undefined
	}

	getTask(taskId: string | undefined): Task | undefined {
		return taskId ? this.sessions.get(taskId)?.task : undefined
	}

	canAcceptInput(taskId: string | undefined): boolean {
		if (!taskId) {
			return false
		}

		const session = this.sessions.get(taskId)
		if (!session) {
			return false
		}

		const lifecycle = this.getEffectiveLifecycle(session)
		if (!isTerminalLifecycle(lifecycle)) {
			return true
		}

		return canAcceptTerminalAskInput(this.getCurrentTaskAsk(session.task)?.ask)
	}

	getLiveTaskIds(): string[] {
		return Array.from(this.sessions.entries())
			.filter(([, session]) => this.isLiveSession(session))
			.map(([taskId]) => taskId)
	}

	getLiveTaskCount(): number {
		return Array.from(this.sessions.values()).filter((session) => this.isLiveSession(session)).length
	}

	canCreateTask(): boolean {
		return this.getAvailableTaskCapacity() > 0
	}

	getAvailableTaskCapacity(): number {
		const reserved = this.getReservedTaskSlots("", () => false).total
		return Math.max(0, this.maxLiveTasks - this.getLiveTaskCount() - reserved)
	}

	register(task: Task, options: { focus?: boolean; lifecycleSnapshot?: AgentLifecycleSnapshot } = {}): void {
		const existing = this.sessions.get(task.taskId)
		if (existing) {
			if (existing.task !== task) {
				throw new Error(`Task ${task.taskId} already has a registered runtime owner`)
			}
			if (options.focus ?? true) this.focus(task.taskId)
			return
		}
		const transcriptRevision = ++this.nextTranscriptRevision
		const pendingSnapshot = options.lifecycleSnapshot ?? this.lifecycleSnapshots.get(task.taskId)
		const projection = this.lifecycleDegradedTaskIds.has(task.taskId)
			? projectAlphaMessageStatus({
					messages: task.alphaMessages,
					taskAsk: task.taskAsk,
					taskStatus: task.taskStatus,
				})
			: pendingSnapshot
				? projectAgentLifecycleSnapshot(pendingSnapshot, {
						taskAsk: task.taskAsk,
						messages: task.alphaMessages,
					})
				: undefined
		const lifecycleSnapshot = pendingSnapshot ? structuredClone(pendingSnapshot) : undefined
		this.sessions.set(task.taskId, {
			task,
			owner: this,
			transcriptRevision,
			lifecycle: projection?.lifecycle ?? TaskLifecycleState.Initializing,
			lastActivityAt: Date.now(),
			waitingReason: projection?.waitingReason,
			lifecycleSnapshot,
			hasPendingToolCalls: hasPendingToolCalls(lifecycleSnapshot),
		})
		if (lifecycleSnapshot) this.lifecycleSnapshots.set(task.taskId, lifecycleSnapshot)

		if (options.focus ?? true) {
			this.focus(task.taskId)
		}
	}

	focus(taskId: string | undefined): Task | undefined {
		if (!taskId) {
			this.activeTaskId = undefined
			return undefined
		}

		const session = this.sessions.get(taskId)
		if (!session) {
			return undefined
		}

		this.activeTaskId = taskId
		this.rememberPrimaryView(taskId)
		return session.task
	}

	clearFocus(): void {
		this.activeTaskId = undefined
	}

	replaceTask(previous: Task, replacement: Task, options: { focus?: boolean } = {}): void {
		if (previous.taskId !== replacement.taskId || this.getTask(previous.taskId) !== previous) {
			throw new Error("Task replacement requires the current stable task identity")
		}
		if (!this.ownsTask(previous.taskId)) {
			throw new Error(`Task ${previous.taskId} replacement requires its current session owner`)
		}
		clearTimeout(this.sessions.get(previous.taskId)?.idleTimer)
		this.sessions.delete(previous.taskId)
		this.shared.recentPrimaryViews.delete(previous.taskId)
		this.register(replacement, options)
	}

	unregister(taskId: string, expectedTask?: Task, options?: { preserveReadPreview: true }): Task | undefined {
		const session = this.sessions.get(taskId)
		if (!session) {
			return undefined
		}
		if (session.owner !== this || (expectedTask && session.task !== expectedTask)) {
			throw new Error(`Task ${taskId} removal requires its current session owner`)
		}

		clearTimeout(session.idleTimer)
		session.idleTimer = undefined
		if (options?.preserveReadPreview && this.shared.recentPrimaryViews.has(taskId)) {
			this.shared.recentPrimaryViews.set(taskId, {})
		} else {
			this.shared.recentPrimaryViews.delete(taskId)
		}
		this.sessions.delete(taskId)

		for (const view of this.shared.views) {
			if (view.activeTaskId === taskId) view.activeTaskId = view.getFallbackFocusTaskId()
		}

		return session.task
	}

	markLifecycle(taskId: string, lifecycle: TaskLifecycleState, waitingReason?: string): void {
		const session = this.sessions.get(taskId)
		if (!session) {
			return
		}

		// Canonical snapshots describe turns. Task events remain authoritative for
		// the containing task's completion, failure, and follow-up boundaries.
		session.lifecycle = lifecycle
		const recentView = this.shared.recentPrimaryViews.get(taskId)
		if (recentView) {
			const rows =
				lifecycle === TaskLifecycleState.Completed
					? buildTaskReadPreview(session.task.alphaMessages)
					: undefined
			recentView.live = rows ? { rows, revision: session.transcriptRevision } : undefined
			recentView.stored = undefined
		}
		session.lastActivityAt = Date.now()
		session.waitingReason = waitingReason
		this.refreshIdleTimer(session)
	}

	markActivity(taskId: string, observedAt = Date.now()): void {
		const session = this.sessions.get(taskId)
		if (!session) return
		session.lastActivityAt = Math.max(observedAt, session.lastActivityAt)
		this.refreshIdleTimer(session)
	}

	markTranscriptChanged(taskId: string): number | undefined {
		const session = this.sessions.get(taskId)
		if (!session) return undefined
		session.transcriptRevision = ++this.nextTranscriptRevision
		return session.transcriptRevision
	}

	getTranscriptRevision(taskId: string): number | undefined {
		return this.sessions.get(taskId)?.transcriptRevision
	}

	/** Prefer legacy transcript/task status while canonical persistence is unavailable. */
	markLifecycleDegraded(taskId: string): void {
		this.lifecycleDegradedTaskIds.add(taskId)
		const session = this.sessions.get(taskId)
		if (!session) return

		const legacy = projectAlphaMessageStatus({
			messages: session.task.alphaMessages,
			taskAsk: session.task.taskAsk,
			taskStatus: session.task.taskStatus,
		})
		session.lifecycle = legacy.lifecycle
		session.waitingReason = legacy.waitingReason
		session.lastActivityAt = Date.now()
	}

	/** Re-enable canonical projection after an authoritative replay/resync. */
	clearLifecycleDegraded(taskId: string): void {
		if (!this.lifecycleDegradedTaskIds.delete(taskId)) return
		const session = this.sessions.get(taskId)
		const snapshot = this.lifecycleSnapshots.get(taskId)
		if (!session || !snapshot) return

		this.applyLifecycleSnapshotToSession(taskId, session, snapshot)
	}

	private applyLifecycleSnapshotToSession(
		taskId: string,
		session: TaskSession,
		snapshot: AgentLifecycleSnapshot,
	): void {
		this.setSessionSnapshot(session, snapshot)
		session.lastActivityAt = snapshot.terminalAt ?? Date.now()
		if (this.lifecycleDegradedTaskIds.has(taskId)) return

		// A turn snapshot may refine an active task, but it cannot overwrite a
		// task-level terminal state or a review boundary published after the turn.
		if (snapshot.status !== "in_progress") {
			if (session.lifecycle === TaskLifecycleState.Initializing) {
				session.lifecycle = TaskLifecycleState.Running
				session.waitingReason = undefined
			}
			return
		}
		if (isTerminalLifecycle(session.lifecycle)) return

		const projection = projectAgentLifecycleSnapshot(snapshot, {
			taskAsk: session.task.taskAsk,
			messages: session.task.alphaMessages,
		})
		session.lifecycle = projection.lifecycle
		session.waitingReason = projection.waitingReason
	}

	private setSessionSnapshot(session: TaskSession, snapshot: AgentLifecycleSnapshot | undefined): void {
		session.lifecycleSnapshot = snapshot
		const pending = hasPendingToolCalls(snapshot)
		if (session.hasPendingToolCalls !== pending) {
			session.hasPendingToolCalls = pending
			this.refreshIdleTimer(session)
		}
	}

	isLifecycleDegraded(taskId: string | undefined): boolean {
		return taskId !== undefined && this.lifecycleDegradedTaskIds.has(taskId)
	}

	/** Attach a validated canonical snapshot to a task session. */
	markLifecycleSnapshot(taskId: string, snapshot: AgentLifecycleSnapshot): void {
		const trustedSnapshot = structuredClone(snapshot)
		this.lifecycleSnapshots.set(taskId, trustedSnapshot)
		const session = this.sessions.get(taskId)
		if (!session) return

		this.applyLifecycleSnapshotToSession(taskId, session, trustedSnapshot)
	}

	getLifecycleSnapshot(taskId: string | undefined): AgentLifecycleSnapshot | undefined {
		if (!taskId) return undefined
		const snapshot = this.lifecycleSnapshots.get(taskId)
		return snapshot ? structuredClone(snapshot) : undefined
	}

	getLifecycleSnapshots(): Record<string, AgentLifecycleSnapshot> {
		return Object.fromEntries(
			Array.from(this.lifecycleSnapshots.entries()).map(([taskId, snapshot]) => [
				taskId,
				structuredClone(snapshot),
			]),
		)
	}

	clearLifecycleSnapshot(taskId?: string): void {
		if (taskId === undefined) {
			this.lifecycleSnapshots.clear()
			for (const session of this.sessions.values()) {
				this.setSessionSnapshot(session, undefined)
			}
			return
		}

		this.lifecycleSnapshots.delete(taskId)
		const session = this.sessions.get(taskId)
		if (session) this.setSessionSnapshot(session, undefined)
	}

	private getCurrentTaskAsk(task: Task): AlphaMessage | undefined {
		if (typeof task.getActiveAskTimestamp !== "function") return task.taskAsk
		if (task.abort) return undefined
		const askTs = task.getActiveAskTimestamp()
		if (askTs === undefined || (task.lastMessageTs !== undefined && task.lastMessageTs !== askTs)) return undefined

		// Input ownership is installed before publication. The attention fields
		// follow a delayed timer and must not leave an already-published ask running.
		const ask = findLast(task.alphaMessages, (message) => message.ts === askTs)
		return ask?.type === "ask" && ask.partial !== true && !ask.isAnswered ? ask : undefined
	}

	private getTaskProjection(session: TaskSession, taskAsk?: AlphaMessage): AlphaMessageStatusProjection {
		const { task } = session
		const snapshot = session.lifecycleSnapshot
		if (snapshot && !this.lifecycleDegradedTaskIds.has(task.taskId)) {
			// A terminal turn can already own its task's next input boundary. Project
			// that exact live ask without converting the containing task into a failure.
			if (snapshot.status !== "in_progress" && taskAsk) return projectAlphaMessageStatus(taskAsk)
			return projectAgentLifecycleSnapshot(snapshot, { taskAsk, messages: task.alphaMessages })
		}
		return projectAlphaMessageStatus({ messages: task.alphaMessages, taskAsk, taskStatus: task.taskStatus })
	}

	private getEffectiveLifecycle(
		session: TaskSession,
		current?: { taskAsk?: AlphaMessage; projection: AlphaMessageStatusProjection },
	): TaskLifecycleState {
		if (isTerminalLifecycle(session.lifecycle)) {
			return session.lifecycle
		}
		const taskAsk = current ? current.taskAsk : this.getCurrentTaskAsk(session.task)
		if (isTerminalAsk(taskAsk?.ask)) {
			return TaskLifecycleState.Completed
		}
		if (
			taskAsk ||
			(session.lifecycleSnapshot?.status === "in_progress" &&
				!this.lifecycleDegradedTaskIds.has(session.task.taskId))
		) {
			return (current?.projection ?? this.getTaskProjection(session, taskAsk)).lifecycle
		}

		return session.lifecycle
	}

	private isLiveSession(session: TaskSession): boolean {
		return !isTerminalLifecycle(this.getEffectiveLifecycle(session))
	}

	private getFallbackFocusTaskId(): string | undefined {
		for (const [taskId, session] of this.sessions) {
			if (this.isLiveSession(session)) {
				return taskId
			}
		}

		return undefined
	}

	getMetadata(): Record<string, LiveTaskMetadata> {
		return Object.fromEntries(
			Array.from(this.sessions.values()).map((session) => [session.task.taskId, this.projectMetadata(session)]),
		)
	}

	/** Incremental chat publications need only their current runtime's metadata. */
	getMetadataForTask(taskId: string): LiveTaskMetadata | undefined {
		const session = this.sessions.get(taskId)
		return session ? this.projectMetadata(session) : undefined
	}

	private projectMetadata(session: TaskSession): LiveTaskMetadata {
		const { task } = session
		const tokenUsage = task.tokenUsage
		const taskAsk = this.getCurrentTaskAsk(task)
		const projection = this.getTaskProjection(session, taskAsk)
		const lifecycle = this.getEffectiveLifecycle(session, { taskAsk, projection })
		const isTerminal = isTerminalLifecycle(lifecycle)
		const isWaitingForInput =
			!isTerminal &&
			(lifecycle === TaskLifecycleState.Waiting || projection.isWaitingForInput || Boolean(taskAsk))
		const waitingReason = isTerminal
			? undefined
			: taskAsk
				? (projection.waitingReason ?? session.waitingReason ?? taskAsk.ask)
				: (session.waitingReason ?? projection.waitingReason)
		const status = isTerminal
			? TaskStatus.Idle
			: isWaitingForInput
				? waitingReason === "completion" || waitingReason === "completion_result"
					? TaskStatus.Idle
					: waitingReason === "resumable"
						? TaskStatus.Resumable
						: TaskStatus.Interactive
				: session.lifecycleSnapshot
					? TaskStatus.Running
					: (task.taskStatus ?? TaskStatus.None)
		const isTurnActive = typeof task.isTurnActive === "function" ? task.isTurnActive() : Boolean(task.isStreaming)
		const canInterrupt =
			typeof task.canInterruptCurrentTurn === "function"
				? task.canInterruptCurrentTurn()
				: isTurnActive && !isWaitingForInput
		const hasPendingSteer =
			typeof task.hasPendingSteerMessage === "function" ? task.hasPendingSteerMessage() : false
		const metadata: LiveTaskMetadata = {
			id: task.taskId,
			...(task.instanceId ? { instanceId: task.instanceId } : {}),
			...(task.orchestrationParentTaskId ? { orchestrationParentTaskId: task.orchestrationParentTaskId } : {}),
			...(task.orchestrationWorkspaceMode ? { orchestrationWorkspaceMode: task.orchestrationWorkspaceMode } : {}),
			...(task.orchestrationParentTaskId
				? { orchestrationObjective: task.metadata.task?.slice(0, 1200) ?? "" }
				: {}),
			transcriptRevision: session.transcriptRevision,
			model: task.api?.getModel(),
			status,
			lifecycle,
			isActive: task.taskId === this.activeTaskId,
			isStreaming: task.isStreaming,
			isTurnActive,
			canInterrupt,
			activityPhase: session.lifecycleSnapshot?.phase,
			commandWaitStartedAt:
				isTurnActive && !isWaitingForInput && !isTerminal
					? commandSessionRegistry.getWaitStartedAt(task)
					: undefined,
			turnId: session.lifecycleSnapshot?.turnId,
			hasPendingToolCalls: session.hasPendingToolCalls,
			hasPendingSteer,
			activeAskTs: taskAsk?.ts ?? null,
			isWaitingForInput,
			lastUpdatedAt: Math.max(
				session.lastActivityAt,
				session.lifecycleSnapshot?.terminalAt ?? 0,
				task.alphaMessages.at(-1)?.ts ?? 0,
			),
			waitingReason,
			queueCount: task.messageQueueService?.messages?.length ?? task.queuedMessages?.length ?? 0,
			tokensIn: tokenUsage?.totalTokensIn ?? 0,
			tokensOut: tokenUsage?.totalTokensOut ?? 0,
			totalCost: tokenUsage?.totalCost ?? 0,
		}

		return metadata
	}
}
