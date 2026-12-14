import * as crypto from "crypto"
import * as vscode from "vscode"
import * as path from "path"

import {
	AlphaCodeEventName,
	deriveAutoApprovalFlags,
	hasStoredApprovalSurface,
	isApprovalMode,
	migrateApprovalMode,
	type ApprovalMode,
	scheduledTaskCreationRequestIdSchema,
	scheduledTaskExecutionSchema,
	scheduledTaskProfileSchema,
	scheduledTaskScheduleSchema,
	updateScheduledTaskPayloadSchema,
	taskReasoningPreferenceSchema,
	taskReasoningStateSchema,
	type CreateScheduledTaskPayload,
	type ScheduledTask,
	type ScheduledTaskAutoApproval,
	type ScheduledTaskExecution,
	type ScheduledTaskPermissionSet,
	type ScheduledTaskRun,
	type ScheduledTaskState,
	type TaskReasoningPreference,
	type TaskReasoningState,
	type UpdateScheduledTaskPayload,
} from "@alpha-code/types"

import type { AlphaProvider } from "../../core/webview/AlphaProvider"
import { Package } from "../../shared/package"
import { arePathsEqual, getWorkspacePath } from "../../utils/path"
import { defaultModeSlug } from "../../shared/modes"
import { t } from "../../i18n"
import { SkillsManager } from "../skills/SkillsManager"
import { buildSkillResult, resolveSkillContentForMode } from "../skills/skillInvocation"
import { ScheduledTaskStore } from "./ScheduledTaskStore"
import { checkAutoApproval } from "../../core/auto-approval"
import { getNextRunAt, isRecurringSchedule } from "./schedule"
import { runScheduledCommand, ScheduledCommandCleanupError } from "./runScheduledCommand"

const DEFAULT_TICK_MS = 60 * 1000
const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000
const MAX_COMMAND_OUTPUT_CHARS = 12_000

export class ScheduledTaskEditConflictError extends Error {}

const defaultPermissions: ScheduledTaskPermissionSet = {
	readFiles: true,
	runCommands: false,
	editFiles: false,
	stageChanges: false,
	commitChanges: false,
	pushBranches: false,
	openPullRequests: false,
	sendNotifications: false,
}

const defaultExecution: ScheduledTaskExecution = { type: "prompt" }
const defaultReasoningPreference: TaskReasoningPreference = { kind: "default" }
const normalizeExecution = (execution?: ScheduledTaskExecution): ScheduledTaskExecution =>
	scheduledTaskExecutionSchema.parse(execution ?? defaultExecution)

const normalizeReasoningPreference = (preference?: TaskReasoningPreference): TaskReasoningPreference =>
	taskReasoningPreferenceSchema.parse(preference ?? defaultReasoningPreference)

const nextRunAtAfterEnablement = (task: ScheduledTask, enabled: boolean | undefined, now: number) =>
	!task.enabled && enabled === true ? getNextRunAt(task.schedule, now - 1) : task.nextRunAt

const getOpenWorkspacePaths = (): string[] =>
	(vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === "file").map(({ uri }) => uri.fsPath)

const isOpenWorkspace = (workspace: string | undefined): workspace is string =>
	!!workspace && getOpenWorkspacePaths().some((root) => arePathsEqual(root, workspace))

const normalizeReasoningState = (state: unknown): TaskReasoningState | undefined => {
	const parsed = taskReasoningStateSchema.safeParse(state)
	return parsed.success ? parsed.data : undefined
}

const readReasoningState = async (task: unknown): Promise<TaskReasoningState | undefined> => {
	const reasoningTask = task as {
		getReasoningState?: () => TaskReasoningState | Promise<TaskReasoningState>
	}
	if (typeof reasoningTask.getReasoningState !== "function") {
		return undefined
	}
	return normalizeReasoningState(await reasoningTask.getReasoningState.call(task))
}

const normalizeAutoApproval = (
	autoApproval?: ScheduledTaskAutoApproval,
	fallback: ApprovalMode = "ask",
): ScheduledTaskAutoApproval => ({
	approvalMode:
		autoApproval && (isApprovalMode(autoApproval.approvalMode) || hasStoredApprovalSurface(autoApproval))
			? migrateApprovalMode(autoApproval)
			: fallback,
	...(autoApproval?.deniedCommands?.length ? { deniedCommands: autoApproval.deniedCommands } : {}),
})

const permissionsForExecution = (
	autoApproval: ScheduledTaskAutoApproval,
	permissions?: Partial<ScheduledTaskPermissionSet>,
): ScheduledTaskPermissionSet => {
	const flags = deriveAutoApprovalFlags(migrateApprovalMode(autoApproval))
	return {
		...defaultPermissions,
		...permissions,
		readFiles: flags.autoApprovalEnabled && flags.alwaysAllowReadOnly,
		runCommands: flags.autoApprovalEnabled && flags.alwaysAllowExecute,
		editFiles: flags.autoApprovalEnabled && flags.alwaysAllowWrite,
	}
}

const truncateOutput = (output: string): string =>
	output.length > MAX_COMMAND_OUTPUT_CHARS
		? `${output.slice(0, MAX_COMMAND_OUTPUT_CHARS)}\n[output truncated]`
		: output

type ActiveScheduledAlphaTask = {
	alphaTask: Awaited<ReturnType<AlphaProvider["createTask"]>>
	task: ScheduledTask
	run: ScheduledTaskRun
	started: boolean
	lastApprovalTs?: number
	closing?: Promise<void>
}

type ScheduledRunClaim = { task: ScheduledTask; run: ScheduledTaskRun }
type ScheduledCommand = Extract<ScheduledTaskExecution, { type: "command" }>
type QueuedRun = ScheduledRunClaim & { approvedCommand?: ScheduledCommand }

export class ScheduledTaskService implements vscode.Disposable {
	private readonly store: ScheduledTaskStore
	private readonly stateListeners = new Set<(state: ScheduledTaskState) => Promise<void>>()
	private readonly ownerId = crypto.randomUUID()
	private releaseOwnerLease: (() => Promise<void>) | undefined
	private workspaceListener: vscode.Disposable | undefined
	private stopWatching: (() => void) | undefined
	private refreshTimer: ReturnType<typeof setTimeout> | undefined
	private timer: ReturnType<typeof setTimeout> | undefined
	private disposed = false
	private initialization: Promise<void> | undefined
	private disposalPromise: Promise<void> | undefined
	private readonly commandControllers = new Set<AbortController>()
	private readonly commandCompletions = new Map<AbortController, Promise<void>>()
	private readonly activeAlphaTasks = new Map<string, ActiveScheduledAlphaTask>()
	private readonly pendingRunCompletions = new Map<
		string,
		{ task: ScheduledTask; run: ScheduledTaskRun; inFlight?: Promise<void> }
	>()
	private readonly pendingRunClaims = new Set<Promise<boolean>>()
	private readonly waitingCommandApprovals = new Map<string, ScheduledRunClaim>()
	private readonly queue: QueuedRun[] = []
	private processingCompletion: Promise<void> | undefined

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly provider: AlphaProvider,
		private readonly outputChannel: vscode.OutputChannel,
		private readonly tickMs = DEFAULT_TICK_MS,
	) {
		this.store = new ScheduledTaskStore(context.globalStorageUri.fsPath, getOpenWorkspacePaths, (message) =>
			this.outputChannel.appendLine(`[ScheduledTaskService] ${message}`),
		)
	}

	initialize(): Promise<void> {
		if (this.initialization) return this.initialization
		if (this.disposed) return Promise.reject(new Error("Scheduled task service is disposed"))
		this.initialization = this.initializeResources()
		void this.initialization.catch(() => {
			// Disposal joins startup, so it must not be awaited by startup's failure path.
			void this.dispose()
		})
		return this.initialization
	}

	private async initializeResources(): Promise<void> {
		await this.store.initialize()
		if (this.disposed) return
		this.releaseOwnerLease = await this.store.acquireOwnerLease(this.ownerId, (error) => {
			this.outputChannel.appendLine(`[ScheduledTaskService] Owner lease lost: ${error.message}`)
			void this.dispose()
		})
		if (this.disposed) return
		this.provider.on(AlphaCodeEventName.TaskCompleted, this.handleTaskCompleted)
		this.provider.on(AlphaCodeEventName.TaskAborted, this.handleTaskAborted)
		this.provider.on(AlphaCodeEventName.TaskInteractive, this.handleTaskInteractive)
		this.workspaceListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
			void this.store
				.refresh()
				.then(() => this.broadcast())
				.catch((error) => {
					this.outputChannel.appendLine(`[ScheduledTaskService] Workspace refresh failed: ${String(error)}`)
				})
		})
		await this.recoverInterruptedRuns()
		await this.detectMissedRuns()
		if (this.disposed) return
		await this.broadcast()
		if (this.disposed) return
		try {
			this.stopWatching = await this.store.watchChanges(
				() => this.scheduleRefresh(),
				(error) =>
					this.outputChannel.appendLine(`[ScheduledTaskService] Schedule watcher failed: ${error.message}`),
			)
		} catch (error) {
			this.outputChannel.appendLine(`[ScheduledTaskService] Schedule watcher unavailable: ${String(error)}`)
		}
		if (this.disposed) {
			this.stopWatching?.()
			this.stopWatching = undefined
			return
		}
		this.scheduleTick()
	}

	dispose(): Promise<void> {
		if (this.disposalPromise) return this.disposalPromise
		let resolve!: () => void
		let reject!: (error: unknown) => void
		this.disposalPromise = new Promise<void>((resolveDisposal, rejectDisposal) => {
			resolve = resolveDisposal
			reject = rejectDisposal
		})
		void this.disposalPromise.catch((error) => {
			this.outputChannel.appendLine(
				`[ScheduledTaskService] Could not stop scheduled task service: ${String(error)}`,
			)
		})
		const disposal = this.disposalPromise
		void this.disposeResources().then(resolve, (error) => {
			if (this.disposalPromise === disposal) this.disposalPromise = undefined
			reject(error)
		})
		return this.disposalPromise
	}

	private async disposeResources(): Promise<void> {
		const retrying = this.disposed
		this.disposed = true
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = undefined
		}
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer)
			this.refreshTimer = undefined
		}
		this.stopWatching?.()
		this.stopWatching = undefined
		for (const controller of this.commandControllers) controller.abort()
		const pendingCompletions = [...this.pendingRunCompletions.values()]
		const activeTasks = [...this.activeAlphaTasks.values()].filter(
			({ run }) => !this.pendingRunCompletions.has(run.id),
		)
		for (const [taskId, { run }] of this.activeAlphaTasks) {
			if (this.pendingRunCompletions.has(run.id)) this.activeAlphaTasks.delete(taskId)
		}
		if (!retrying) {
			// Ordinary failed run writes retain their existing recovery policy. Only an admitted
			// shutdown write becomes an obligation of a later explicit disposal attempt.
			for (const { run, inFlight } of pendingCompletions) {
				if (!inFlight) this.pendingRunCompletions.delete(run.id)
			}
		} else {
			for (const active of activeTasks) active.closing = undefined
		}
		const unstartedRuns = [...this.queue.splice(0), ...this.waitingCommandApprovals.values()]
		this.waitingCommandApprovals.clear()
		this.provider.off(AlphaCodeEventName.TaskCompleted, this.handleTaskCompleted)
		this.provider.off(AlphaCodeEventName.TaskAborted, this.handleTaskAborted)
		this.provider.off(AlphaCodeEventName.TaskInteractive, this.handleTaskInteractive)
		this.workspaceListener?.dispose()
		this.workspaceListener = undefined
		const taskCompletions = activeTasks.map(async (active) => {
			const { alphaTask, task, run, started } = active
			// Provider removal joins the original Task and its managed descendants without rehydrating it.
			await this.closeAlphaTask(active)
			// An in-flight admission publishes its own failure before its queue join settles.
			if (!started && this.processingCompletion) return
			await this.finishRun(
				task,
				{
					...run,
					alphaTaskId: alphaTask.taskId,
					status: "failed",
					summary: "Scheduled task was aborted.",
					finishedAt: Date.now(),
				},
				true,
			)
		})
		const results = await Promise.allSettled([
			...this.pendingRunClaims,
			...unstartedRuns.map((claim) => this.cancelUnstartedRun(claim)),
			...this.commandCompletions.values(),
			...taskCompletions,
			...pendingCompletions.flatMap(({ task, run, inFlight }) =>
				inFlight ? [inFlight] : retrying ? [this.finishRun(task, run, true)] : [],
			),
			...(this.processingCompletion ? [this.processingCompletion] : []),
		])
		// A provisional lease can reach the service after shutdown starts. Join startup
		// before releasing it. Its failure is already reported to startup's callers.
		await this.initialization?.catch(() => undefined)
		const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason)
		for (const { run } of this.pendingRunCompletions.values()) {
			failures.push(new Error(`Could not persist scheduled run ${run.id} during shutdown`))
		}
		if (failures.length) throw new AggregateError(failures, "Scheduled task cleanup failed")
		// Keep ownership through task-tree cleanup, late admission, and every admitted terminal write.
		// Failed cleanup retains the lease because the previous task may still own live effects.
		await this.releaseOwnerLease?.()
		this.releaseOwnerLease = undefined
	}

	private closeAlphaTask(active: ActiveScheduledAlphaTask): Promise<void> {
		if (active.closing) return active.closing
		const closing = this.provider.removeTaskFromStack({
			taskId: active.alphaTask.taskId,
			requireAbortSuccess: true,
		})
		active.closing = closing
		void closing.then(
			() => {
				if (this.activeAlphaTasks.get(active.alphaTask.taskId) === active) {
					this.activeAlphaTasks.delete(active.alphaTask.taskId)
				}
			},
			() => undefined,
		)
		return closing
	}

	getState(): ScheduledTaskState {
		return this.store.getState()
	}

	subscribeToState(listener: (state: ScheduledTaskState) => Promise<void>): vscode.Disposable {
		this.stateListeners.add(listener)
		return { dispose: () => this.stateListeners.delete(listener) }
	}

	private assertOpen(): void {
		if (this.disposed) throw new Error("Scheduled task service is disposed")
	}

	async createTask(payload: CreateScheduledTaskPayload): Promise<ScheduledTask> {
		await this.initialize()
		this.assertOpen()
		this.validateSetup(payload)
		const now = Date.now()
		const execution = normalizeExecution(payload.execution)
		const autoApproval = normalizeAutoApproval(payload.autoApproval, "auto")
		const schedule = scheduledTaskScheduleSchema.parse(payload.schedule)
		const task: ScheduledTask = {
			id: crypto.randomUUID(),
			creationRequestId: scheduledTaskCreationRequestIdSchema.optional().parse(payload.creationRequestId),
			name: payload.name.trim(),
			prompt: payload.prompt.trim(),
			apiConfig: scheduledTaskProfileSchema.optional().parse(payload.apiConfig),
			reasoningPreference: normalizeReasoningPreference(payload.reasoningPreference),
			execution,
			mode: payload.mode,
			autoApproval,
			workspace: payload.workspace || getWorkspacePath(),
			enabled: true,
			schedule,
			permissions: permissionsForExecution(autoApproval),
			notificationPreference: payload.notificationPreference ?? "on_failure",
			createdAt: now,
			updatedAt: now,
			nextRunAt: getNextRunAt(schedule, now - 1),
		}

		const created = await this.store.createTask(task)
		await this.broadcast()
		return created
	}

	async updateTask(
		taskId: string,
		update: UpdateScheduledTaskPayload,
		expectedSetupRevision?: number,
	): Promise<ScheduledTask> {
		await this.initialize()
		this.assertOpen()
		const payload = updateScheduledTaskPayloadSchema.parse(update)
		const updated = await this.store.updateTask(taskId, (existing) => {
			const setupRevision = existing.setupRevision ?? 0
			if (expectedSetupRevision !== undefined && expectedSetupRevision !== setupRevision) {
				throw new ScheduledTaskEditConflictError("Scheduled task setup changed since it was opened")
			}
			const now = Date.now()
			this.validateSetup({ ...existing, ...payload })
			const schedule = scheduledTaskScheduleSchema.parse(payload.schedule ?? existing.schedule)
			// Compare the persisted form, where optional fields with undefined values are omitted.
			const rescheduled =
				JSON.stringify(schedule) !== JSON.stringify(existing.schedule) ||
				!arePathsEqual(existing.workspace, payload.workspace ?? existing.workspace)
			const execution = normalizeExecution(payload.execution ?? existing.execution)
			const autoApproval = normalizeAutoApproval(payload.autoApproval ?? existing.autoApproval)
			return {
				...existing,
				...payload,
				setupRevision: setupRevision + 1,
				name: payload.name?.trim() ?? existing.name,
				prompt: payload.prompt?.trim() ?? existing.prompt,
				apiConfig: scheduledTaskProfileSchema.optional().parse(payload.apiConfig ?? existing.apiConfig),
				reasoningPreference: normalizeReasoningPreference(
					payload.reasoningPreference ?? existing.reasoningPreference,
				),
				execution,
				mode: payload.mode ?? existing.mode,
				autoApproval,
				schedule,
				permissions: permissionsForExecution(autoApproval, {
					...existing.permissions,
					...payload.permissions,
				}),
				updatedAt: now,
				nextRunAt: rescheduled
					? getNextRunAt(schedule, now - 1)
					: nextRunAtAfterEnablement(existing, payload.enabled, now),
			}
		})
		await this.broadcast()
		return updated
	}

	async deleteTask(taskId: string): Promise<void> {
		await this.initialize()
		this.assertOpen()
		await this.store.deleteTask(taskId)
		await this.broadcast()
	}

	async pauseTask(taskId: string): Promise<void> {
		await this.initialize()
		this.assertOpen()
		await this.store.updateTask(taskId, (task) => ({ ...task, enabled: false, updatedAt: Date.now() }))
		await this.broadcast()
	}

	async resumeTask(taskId: string): Promise<void> {
		await this.initialize()
		this.assertOpen()
		await this.store.updateTask(taskId, (task) => {
			if (task.enabled) return task
			const now = Date.now()
			return { ...task, enabled: true, updatedAt: now, nextRunAt: nextRunAtAfterEnablement(task, true, now) }
		})
		await this.broadcast()
	}

	async duplicateTask(taskId: string): Promise<void> {
		await this.initialize()
		this.assertOpen()
		await this.store.refresh()
		const task = this.requireTask(taskId)
		await this.createTask({
			name: `${task.name} copy`,
			prompt: task.prompt,
			apiConfig: task.apiConfig,
			reasoningPreference: task.reasoningPreference,
			execution: normalizeExecution(task.execution),
			mode: task.mode,
			autoApproval: task.autoApproval,
			schedule: task.schedule,
			workspace: task.workspace,
			notificationPreference: task.notificationPreference,
		})
	}

	async runNow(taskId: string): Promise<void> {
		await this.initialize()
		this.assertOpen()
		await this.store.refresh()
		await this.recoverInterruptedRuns()
		if (this.disposed) return
		const task = this.requireTask(taskId)
		if (!task.workspace) throw new Error("Assign this legacy schedule to the open workspace before running it")
		await this.retryPendingRunCompletions(taskId)
		await this.enqueueRun(task, Date.now(), "manual")
	}

	private scheduleTick(): void {
		if (this.disposed || this.timer) return
		this.timer = setTimeout(() => {
			this.timer = undefined
			void this.tick()
		}, this.tickMs)
	}

	private scheduleRefresh(): void {
		if (this.disposed) return
		if (this.refreshTimer) {
			this.refreshTimer.refresh()
			return
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined
			void this.refreshState().catch((error) => {
				this.outputChannel.appendLine(`[ScheduledTaskService] Schedule refresh failed: ${String(error)}`)
			})
		}, 75)
	}

	private async refreshState(): Promise<void> {
		if (!this.disposed && (await this.store.refresh())) await this.broadcast()
	}

	private async retryPendingRunCompletions(taskId?: string): Promise<void> {
		for (const pending of this.pendingRunCompletions.values()) {
			if (this.disposed) return
			if (taskId === undefined || pending.run.taskId === taskId) await this.finishRun(pending.task, pending.run)
		}
	}

	private async tick(): Promise<void> {
		try {
			if (this.disposed) return
			await this.retryPendingRunCompletions()
			await this.refreshState()
			await this.recoverInterruptedRuns()
			if (this.disposed) return
			const now = Date.now()
			for (const task of this.store.getTasks()) {
				if (this.disposed) return
				if (task.workspace && task.enabled && task.nextRunAt !== undefined && task.nextRunAt <= now) {
					try {
						await this.enqueueRun(task, task.nextRunAt, "schedule")
					} catch (error) {
						this.outputChannel.appendLine(
							`[ScheduledTaskService] Could not queue schedule ${task.id}: ${String(error)}`,
						)
					}
				}
			}
		} catch (error) {
			this.outputChannel.appendLine(
				`[ScheduledTaskService] Tick failed: ${error instanceof Error ? error.message : String(error)}`,
			)
		} finally {
			this.scheduleTick()
		}
	}

	private enqueueRun(task: ScheduledTask, scheduledFor: number, trigger: ScheduledTaskRun["trigger"]): Promise<void> {
		return this.claimRun(task.id, scheduledFor, trigger, (current, hasActiveRun) => {
			const run: ScheduledTaskRun = {
				id: crypto.randomUUID(),
				taskId: current.id,
				ownerId: this.ownerId,
				status: hasActiveRun ? "skipped" : "queued",
				trigger,
				scheduledFor,
				...(hasActiveRun
					? { finishedAt: Date.now(), summary: "Skipped: already_running", skipReason: "already_running" }
					: { queuedAt: Date.now() }),
				workspace: current.workspace,
				prompt: current.prompt,
				apiConfig: current.apiConfig,
				reasoningPreference: normalizeReasoningPreference(current.reasoningPreference),
				execution: normalizeExecution(current.execution),
				mode: current.mode,
				autoApproval: normalizeAutoApproval(current.autoApproval),
			}
			const nextRunAt =
				trigger === "manual"
					? current.nextRunAt
					: getNextRunAt(current.schedule, Math.max(scheduledFor, Date.now()))
			return {
				task: {
					...current,
					lastRunId: run.id,
					lastRunStatus: run.status,
					lastRunSummary: run.summary,
					nextRunAt,
					enabled: current.schedule.type === "once" && trigger !== "manual" ? false : current.enabled,
					updatedAt: Date.now(),
				},
				run,
			}
		})
	}

	private async claimRun(
		taskId: string,
		scheduledFor: number,
		trigger: ScheduledTaskRun["trigger"],
		build: (task: ScheduledTask, hasActiveRun: boolean) => ScheduledRunClaim,
	): Promise<void> {
		if (this.disposed) return
		const handoff = this.store
			.claimRun(taskId, scheduledFor, trigger, (task, hasActiveRun) =>
				this.disposed ? undefined : build(task, hasActiveRun),
			)
			.then(async (claimed) => {
				if (!claimed) return false
				if (claimed.run.status === "queued") {
					if (this.disposed) await this.cancelUnstartedRun(claimed)
					else {
						this.queue.push(claimed)
						void this.processQueue()
					}
				}
				return true
			})

		this.pendingRunClaims.add(handoff)
		let claimed: boolean
		try {
			claimed = await handoff
		} finally {
			this.pendingRunClaims.delete(handoff)
		}
		if (claimed && !this.disposed) await this.broadcast()
	}

	private cancelUnstartedRun({ task, run }: ScheduledRunClaim): Promise<void> {
		return this.finishRun(
			task,
			{ ...run, status: "canceled", summary: "Scheduled task was aborted.", finishedAt: Date.now() },
			true,
		)
	}

	private processQueue(): Promise<void> {
		if (this.processingCompletion) return this.processingCompletion
		if (this.disposed || this.queue.length === 0) return Promise.resolve()
		const processing = this.drainQueue()
		this.processingCompletion = processing
		void processing.catch(() => undefined)
		return processing
	}

	private async drainQueue(): Promise<void> {
		try {
			while (!this.disposed && this.queue.length > 0) {
				const claim = this.queue.shift()!
				const { task, run, approvedCommand } = claim
				try {
					if (approvedCommand) await this.startCommandRun(task, run, approvedCommand, true)
					else await this.startRun(task, run)
				} catch (error) {
					this.outputChannel.appendLine(
						`[ScheduledTaskService] Run ${run.id} failed before admission: ${error instanceof Error ? error.message : String(error)}`,
					)
					if (this.disposed) {
						if (run.execution?.type !== "command") throw error
						await this.cancelUnstartedRun(claim)
						continue
					}
					await this.finishRun(task, {
						...run,
						status: "failed",
						finishedAt: Date.now(),
						error: error instanceof Error ? error.message : String(error),
					}).catch((persistError) => {
						this.outputChannel.appendLine(
							`[ScheduledTaskService] Could not finalize run ${run.id}: ${String(persistError)}`,
						)
					})
				}
			}
		} finally {
			this.processingCompletion = undefined
		}
	}

	private async startRun(task: ScheduledTask, run: ScheduledTaskRun): Promise<void> {
		// A queued run retains its selected setup even if the schedule is edited before admission.
		task = {
			...task,
			prompt: run.prompt,
			workspace: run.workspace,
			mode: run.mode ?? defaultModeSlug,
			apiConfig: run.apiConfig,
			execution: run.execution,
			autoApproval: run.autoApproval,
			reasoningPreference: normalizeReasoningPreference(run.reasoningPreference),
		}
		const execution = normalizeExecution(task.execution)
		const autoApproval = normalizeAutoApproval(task.autoApproval)
		const startedRun: ScheduledTaskRun = {
			...run,
			status: "running",
			startedAt: Date.now(),
			execution,
			autoApproval,
			mode: task.mode,
		}
		if (!(await this.projectOpenWorkspaceRunStatus(startedRun))) return
		await this.broadcast()
		this.requireOpenRunWorkspace(startedRun)
		// Informational toasts settle on dismissal; admission must not wait for them.
		void this.notifyBeforeRun(task, startedRun).catch((error) => {
			this.outputChannel.appendLine(
				`[ScheduledTaskService] Could not notify start of run ${run.id}: ${String(error)}`,
			)
		})

		if (execution.type === "command") {
			await this.startCommandRun(task, startedRun, execution)
			return
		}

		let alphaTask: Awaited<ReturnType<AlphaProvider["createTask"]>> | undefined
		let taskStarted = false
		try {
			const selectedProfile = scheduledTaskProfileSchema.safeParse(run.apiConfig)
			if (!selectedProfile.success) {
				throw new Error(t("scheduledTasks:profileRequired"))
			}
			const profile = await this.provider.providerSettingsManager
				.getProfile({ id: selectedProfile.data.id })
				.catch(() => {
					throw new Error(t("scheduledTasks:profileUnavailable", { name: selectedProfile.data.name }))
				})
			// The captured name is a display snapshot; the stable ID remains authoritative after a rename.
			if (!profile.apiProvider) {
				throw new Error(t("scheduledTasks:profileUnavailable", { name: selectedProfile.data.name }))
			}
			const { name, id: _id, ...apiConfiguration } = profile
			this.requireOpenRunWorkspace(startedRun)
			const prompt = await this.buildPrompt(task)
			if (autoApproval.deniedCommands?.length) {
				throw new Error(
					"Review and save this legacy schedule's approval mode before running it. Its old command deny rules cannot be applied to a background task.",
				)
			}
			if (this.disposed) throw new Error("Scheduled task service stopped before admission")
			const workspacePath = this.requireOpenRunWorkspace(startedRun)
			alphaTask = await this.provider.createTask(prompt, undefined, undefined, {
				preserveExisting: true,
				background: true,
				startTask: false,
				workspacePath,
				taskMode: task.mode,
				taskApprovalMode: migrateApprovalMode(autoApproval),
				taskApiConfigName: name,
				apiConfiguration,
				reasoningPreference: normalizeReasoningPreference(run.reasoningPreference),
			})
			const activeTask = { alphaTask, task, run: startedRun, started: false }
			this.activeAlphaTasks.set(alphaTask.taskId, activeTask)
			if (this.disposed) throw new Error("Scheduled task service stopped before admission")
			this.requireOpenRunWorkspace(startedRun)
			await alphaTask.prepareReasoningForAdmission()
			if (this.disposed) throw new Error("Scheduled task service stopped before admission")
			const reasoningState = await readReasoningState(alphaTask)
			this.requireOpenRunWorkspace(startedRun)
			await this.store.upsertRun({
				...startedRun,
				alphaTaskId: alphaTask.taskId,
				resolvedApiConfig: { id: selectedProfile.data.id, name },
				reasoningState,
			})
			if (this.disposed) throw new Error("Scheduled task service stopped before launch")
			this.requireOpenRunWorkspace(startedRun)
			// Stop may have finished while the launch record was being persisted.
			// Admission still owns the terminal result until start() takes over.
			alphaTask.getTaskLifetimeCancellationSignal().throwIfAborted()
			activeTask.started = true
			alphaTask.start()
			taskStarted = true
			await this.broadcast()
		} catch (error) {
			const message =
				!taskStarted && !isOpenWorkspace(startedRun.workspace)
					? t("scheduledTasks:workspaceInvalid")
					: error instanceof Error
						? error.message
						: String(error)
			const activeTask = alphaTask && this.activeAlphaTasks.get(alphaTask.taskId)
			if (activeTask && !taskStarted) {
				const canceled = !this.disposed && activeTask.alphaTask.getTaskLifetimeCancellationSignal().aborted
				await this.closeAlphaTask(activeTask)
				if (canceled) return this.cancelUnstartedRun(activeTask)
			}
			const failedRun: ScheduledTaskRun = {
				...startedRun,
				status: "failed",
				finishedAt: Date.now(),
				error: message,
			}
			await this.finishRun(task, failedRun, this.disposed)
		}
	}

	private async startCommandRun(
		task: ScheduledTask,
		run: ScheduledTaskRun,
		execution: ScheduledCommand,
		approved = false,
	): Promise<void> {
		if (this.disposed) return this.cancelUnstartedRun({ task, run })
		if (!execution.command.trim()) throw new Error("Command execution requires a command.")
		const activeRun: ScheduledTaskRun = approved ? { ...run, status: "running" } : run
		if (approved) {
			if (!(await this.projectOpenWorkspaceRunStatus(activeRun, "waiting_for_approval"))) return
			await this.broadcast()
			if (this.disposed) return this.cancelUnstartedRun({ task, run: activeRun })
		}
		// Recheck current deny rules at admission even when a user accepted the command earlier.
		const decision = await this.checkCommandApproval(task, execution.command)
		if (this.disposed) return this.cancelUnstartedRun({ task, run: activeRun })
		if (approved || decision === "approve") {
			await this.executeCommandRun(task, activeRun, execution)
			return
		}
		const waitingRun: ScheduledTaskRun = { ...run, status: "waiting_for_approval" }
		if (!(await this.projectOpenWorkspaceRunStatus(waitingRun))) return
		await this.broadcast()
		const claim = { task, run: waitingRun }
		if (this.disposed) return this.cancelUnstartedRun(claim)
		// An open native modal must neither hold the queue nor delay shutdown.
		this.waitingCommandApprovals.set(run.id, claim)
		void this.awaitCommandApproval(claim, execution).catch((error) => {
			this.outputChannel.appendLine(`[ScheduledTaskService] Command approval ${run.id} failed: ${String(error)}`)
		})
	}

	private async checkCommandApproval(task: ScheduledTask, command: string) {
		const state = await this.provider.getState()
		const approval = await checkAutoApproval({
			state: {
				...state,
				approvalMode: migrateApprovalMode(task.autoApproval),
				deniedCommands: [...(state.deniedCommands ?? []), ...(task.autoApproval?.deniedCommands ?? [])],
			},
			ask: "command",
			text: command,
		})
		if (approval.decision === "deny") throw new Error("Command is blocked by an explicit deny rule.")
		return approval.decision
	}

	private requireOpenRunWorkspace(run: ScheduledTaskRun): string {
		const workspace = run.workspace
		if (!isOpenWorkspace(workspace)) {
			throw new Error(t("scheduledTasks:workspaceInvalid"))
		}
		return workspace
	}

	private async projectOpenWorkspaceRunStatus(run: ScheduledTaskRun, expectedStatus?: ScheduledTaskRun["status"]) {
		this.requireOpenRunWorkspace(run)
		const projected = await this.store.projectRunStatus(run, expectedStatus)
		this.requireOpenRunWorkspace(run)
		return projected
	}

	private async awaitCommandApproval(claim: ScheduledRunClaim, execution: ScheduledCommand): Promise<void> {
		const { task, run } = claim
		let response: string | undefined
		try {
			response = await vscode.window.showWarningMessage(
				`Scheduled task “${task.name}” wants to run:\n${execution.command}`,
				{ modal: true },
				"Run once",
			)
		} catch (error) {
			if (!this.disposed && this.waitingCommandApprovals.delete(run.id)) {
				await this.finishRun(task, {
					...run,
					status: "failed",
					finishedAt: Date.now(),
					error: error instanceof Error ? error.message : String(error),
				})
			}
			return
		}
		if (this.disposed || !this.waitingCommandApprovals.delete(run.id)) return
		if (response !== "Run once") {
			await this.finishRun(task, {
				...run,
				status: "canceled",
				finishedAt: Date.now(),
				summary: "Command was not approved.",
			})
			return
		}
		this.queue.push({ ...claim, approvedCommand: execution })
		await this.processQueue()
	}

	private async executeCommandRun(
		task: ScheduledTask,
		run: ScheduledTaskRun,
		execution: ScheduledCommand,
	): Promise<void> {
		const cwd = this.requireOpenRunWorkspace(run)
		const controller = new AbortController()
		this.commandControllers.add(controller)
		let complete!: () => void
		let failCleanup!: (error: ScheduledCommandCleanupError) => void
		let cleanupFailure: ScheduledCommandCleanupError | undefined
		const completion = new Promise<void>((resolve, reject) => {
			complete = resolve
			failCleanup = reject
		})
		// Tree cleanup can fail before disposal starts. Retain its observed failure for every later join.
		void completion.catch(() => undefined)
		this.commandCompletions.set(controller, completion)
		try {
			const result = await runScheduledCommand(execution.command, {
				cwd,
				signal: controller.signal,
				timeoutMs: execution.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
			})
			const output = truncateOutput([result.stdout, result.stderr].filter(Boolean).join("\n"))
			await this.finishRun(task, {
				...run,
				status: "succeeded",
				finishedAt: Date.now(),
				summary: output ? "Command completed with output." : "Command completed.",
				output,
				exitCode: 0,
			})
		} catch (error) {
			if (error instanceof ScheduledCommandCleanupError) cleanupFailure = error
			const commandError = error as Error & { stdout?: string; stderr?: string; code?: number | string }
			const output = truncateOutput([commandError.stdout, commandError.stderr].filter(Boolean).join("\n"))
			await this.finishRun(task, {
				...run,
				status: "failed",
				finishedAt: Date.now(),
				error: commandError.message,
				output,
				exitCode: typeof commandError.code === "number" ? commandError.code : undefined,
			})
		} finally {
			this.commandControllers.delete(controller)
			if (cleanupFailure) failCleanup(cleanupFailure)
			else {
				this.commandCompletions.delete(controller)
				complete()
			}
		}
	}

	private async buildPrompt(task: ScheduledTask): Promise<string> {
		const execution = normalizeExecution(task.execution)
		if (execution.type === "skill") {
			return [await this.buildSkillPrompt(task, execution), task.prompt].filter(Boolean).join("\n\n")
		}
		if (execution.type === "plugin") {
			const invocation = [
				`Plugin: ${execution.pluginName}`,
				execution.arguments ? `Arguments: ${execution.arguments}` : "",
			]
				.filter(Boolean)
				.join("\n")
			return [invocation, task.prompt].filter(Boolean).join("\n\n")
		}
		return task.prompt
	}

	private validateSetup(payload: CreateScheduledTaskPayload): void {
		const execution = normalizeExecution(payload.execution)
		if (execution.type !== "command" && !scheduledTaskProfileSchema.safeParse(payload.apiConfig).success) {
			throw new Error(t("scheduledTasks:profileRequired"))
		}
	}

	private async discoverSkills(workspace?: string): Promise<SkillsManager> {
		const cwd = workspace || this.provider.cwd
		if (!isOpenWorkspace(cwd) || !path.isAbsolute(cwd)) {
			throw new Error(t("scheduledTasks:workspaceInvalid"))
		}
		// One-shot discovery uses the existing catalog rules without adding file watchers.
		const manager = new SkillsManager(this.provider, cwd)
		await manager.discoverSkills()
		return manager
	}

	async getSkills(workspace: string | undefined, mode: string) {
		const manager = await this.discoverSkills(workspace)
		return manager.getSkillsForMode(mode)
	}

	private async buildSkillPrompt(
		task: ScheduledTask,
		execution: Extract<ScheduledTaskExecution, { type: "skill" }>,
	): Promise<string> {
		try {
			const manager = await this.discoverSkills(task.workspace)
			const content = await resolveSkillContentForMode(manager, execution.skillName, task.mode ?? defaultModeSlug)
			if (!content || (execution.skillPath && execution.skillPath !== content.path)) {
				throw new Error("Unavailable skill")
			}
			return buildSkillResult(execution.skillName, execution.arguments, content)
		} catch {
			throw new Error(t("scheduledTasks:skillUnavailable", { name: execution.skillName }))
		}
	}

	private handleTaskInteractive = async (alphaTaskId: string): Promise<void> => {
		const active = this.activeAlphaTasks.get(alphaTaskId)
		if (!active?.started || active.task.notificationPreference !== "approval_required") return
		const { alphaTask, task, run } = active
		const ask = alphaTask.interactiveAsk
		if (
			!ask ||
			(ask.ask !== "command" && ask.ask !== "tool" && ask.ask !== "use_mcp_server") ||
			active.lastApprovalTs === ask.ts
		)
			return

		const stillWaiting = () =>
			!this.disposed &&
			this.activeAlphaTasks.get(alphaTaskId) === active &&
			!this.pendingRunCompletions.has(run.id) &&
			this.provider.getLiveTask(alphaTaskId) === alphaTask &&
			!alphaTask.getTaskLifetimeCancellationSignal().aborted &&
			alphaTask.interactiveAsk?.ts === ask.ts &&
			!ask.isAnswered
		if (!stillWaiting()) return
		active.lastApprovalTs = ask.ts
		try {
			const review = t("scheduledTasks:review")
			const choice = await vscode.window.showWarningMessage(
				t("scheduledTasks:approvalRequired", { name: task.name }),
				review,
			)
			if (choice !== review || !stillWaiting()) return
			await this.focusSidebar()
			if (stillWaiting()) await this.provider.showTaskWithId(alphaTaskId)
		} catch (error) {
			this.outputChannel.appendLine(
				`[ScheduledTaskService] Could not present approval for run ${run.id}: ${String(error)}`,
			)
		}
	}

	private handleTaskCompleted = async (alphaTaskId: string): Promise<void> => {
		await this.finishRunByAlphaTask(alphaTaskId, "succeeded", "Scheduled task completed.")
	}

	private handleTaskAborted = async (alphaTaskId: string): Promise<void> => {
		await this.finishRunByAlphaTask(alphaTaskId, "failed", "Scheduled task was aborted.")
	}

	private async finishRunByAlphaTask(
		alphaTaskId: string,
		status: ScheduledTaskRun["status"],
		summary: string,
	): Promise<void> {
		const active = this.activeAlphaTasks.get(alphaTaskId)
		// Closing a provisional task can emit TaskAborted. Admission owns that result.
		if (!active?.started) return
		await this.finishRun(active.task, { ...active.run, alphaTaskId, status, summary, finishedAt: Date.now() })
	}

	private async finishRun(task: ScheduledTask, run: ScheduledTaskRun, retainForDisposal = false): Promise<void> {
		// A terminal event may be delivered only once. Preserve its first outcome
		// while duplicate events and tick retries join the same persistence attempt.
		let pending = this.pendingRunCompletions.get(run.id)
		if (!pending) {
			pending = { task, run }
			// Aborted commands can settle after disposal. Permit their best-effort
			// terminal write without retaining work that no future tick can retry.
			if (!this.disposed || retainForDisposal) this.pendingRunCompletions.set(run.id, pending)
		}
		if (!pending.inFlight) {
			const completion = pending
			pending.inFlight = this.persistRunCompletion(completion.run).finally(() => {
				completion.inFlight = undefined
			})
		}
		await pending.inFlight
	}

	private async persistRunCompletion(run: ScheduledTaskRun): Promise<void> {
		let completed: Awaited<ReturnType<ScheduledTaskStore["completeRun"]>>
		try {
			completed = await this.store.completeRun(run)
		} catch (error) {
			this.outputChannel.appendLine(
				`[ScheduledTaskService] Could not finalize run ${run.id}${this.disposed ? "" : "; will retry"}: ${String(error)}`,
			)
			return
		}
		this.pendingRunCompletions.delete(run.id)
		if (run.alphaTaskId && this.activeAlphaTasks.get(run.alphaTaskId)?.run.id === run.id) {
			this.activeAlphaTasks.delete(run.alphaTaskId)
		}
		if (!completed) return
		// Completion is durable before advisory UI work starts. An open toast
		// must not hold tick retries, queue admission, or terminal event settlement.
		void this.presentRunCompletion(completed.task, completed.run)
	}

	private async presentRunCompletion(task: ScheduledTask, run: ScheduledTaskRun): Promise<void> {
		try {
			await this.broadcast()
		} catch (error) {
			this.outputChannel.appendLine(
				`[ScheduledTaskService] Could not update the view after completing run ${run.id}: ${String(error)}`,
			)
		}
		if (this.disposed) return
		try {
			await this.notifyRunFinished(task, run)
		} catch (error) {
			this.outputChannel.appendLine(
				`[ScheduledTaskService] Could not notify completion of run ${run.id}: ${String(error)}`,
			)
		}
	}

	private async recoverInterruptedRuns(): Promise<void> {
		for (const run of this.store.getActiveRuns()) {
			if (this.disposed) return
			if (run.ownerId === this.ownerId) continue
			if (run.ownerId && (await this.store.isOwnerLive(run.ownerId))) continue
			if (this.disposed) return
			const task = this.store.getTask(run.taskId)
			if (!task) {
				continue
			}
			await this.finishRun(task, {
				...run,
				status: "failed",
				finishedAt: Date.now(),
				error: "Run was interrupted before the extension restarted.",
			})
		}
	}

	private async detectMissedRuns(): Promise<void> {
		const now = Date.now()
		for (const task of this.store.getTasks()) {
			if (this.disposed) return
			if (
				!task.workspace ||
				!task.enabled ||
				task.nextRunAt === undefined ||
				// A second window can open during the normal tick interval; that occurrence is still due.
				task.nextRunAt > now - this.tickMs
			) {
				continue
			}
			try {
				await this.recordSkipped(task, task.nextRunAt, "missed_while_inactive")
			} catch (error) {
				this.outputChannel.appendLine(
					`[ScheduledTaskService] Could not recover missed schedule ${task.id}: ${String(error)}`,
				)
			}
		}
	}

	private recordSkipped(task: ScheduledTask, scheduledFor: number, reason: string): Promise<void> {
		return this.claimRun(task.id, scheduledFor, "missed", (current) => {
			const run: ScheduledTaskRun = {
				id: crypto.randomUUID(),
				taskId: current.id,
				status: "skipped",
				trigger: "missed",
				scheduledFor,
				finishedAt: Date.now(),
				summary: `Skipped: ${reason}`,
				skipReason: reason,
				workspace: current.workspace,
				prompt: current.prompt,
				apiConfig: current.apiConfig,
				reasoningPreference: normalizeReasoningPreference(current.reasoningPreference),
				execution: normalizeExecution(current.execution),
				mode: current.mode,
				autoApproval: current.autoApproval,
			}
			return {
				task: {
					...current,
					lastRunId: run.id,
					lastRunStatus: run.status,
					lastRunSummary: run.summary,
					nextRunAt: isRecurringSchedule(current.schedule)
						? getNextRunAt(current.schedule, Date.now())
						: undefined,
					enabled: current.schedule.type === "once" ? false : current.enabled,
					updatedAt: Date.now(),
				},
				run,
			}
		})
	}

	private async notifyBeforeRun(task: ScheduledTask, run: ScheduledTaskRun): Promise<void> {
		if (this.disposed || task.notificationPreference !== "before_run") {
			return
		}
		const choice = await vscode.window.showInformationMessage(
			`Scheduled task "${task.name}" started in the background.`,
			"Review",
		)
		if (!this.disposed && choice === "Review") {
			await this.openScheduledTask(task.id, run.id)
		}
	}

	private async notifyRunFinished(task: ScheduledTask, run: ScheduledTaskRun): Promise<void> {
		const preference = task.notificationPreference
		if (preference !== "on_failure" && preference !== "on_completion") {
			return
		}
		const failed = run.status === "failed"
		const completed = run.status === "succeeded" || run.status === "skipped"
		if (!failed && (preference === "on_failure" || !completed)) return

		const verb = run.status === "succeeded" ? "completed" : run.status
		const message = `Scheduled task "${task.name}" ${verb}.`
		const choice = failed
			? await vscode.window.showWarningMessage(message, "Review")
			: await vscode.window.showInformationMessage(message, "Review")
		if (choice === "Review") {
			await this.openScheduledTask(task.id, run.id)
		}
	}

	private async focusSidebar(): Promise<void> {
		try {
			await vscode.commands.executeCommand(`${Package.name}.SidebarProvider.focus`)
		} catch {
			// The existing sidebar may still be available for task selection.
		}
	}

	private async openScheduledTask(taskId: string, runId?: string): Promise<void> {
		if (this.disposed) return
		await this.focusSidebar()
		if (this.disposed) return
		await this.provider.postMessageToWebview({
			type: "action",
			action: "switchTab",
			tab: "scheduledTasks",
			values: { scheduledTaskId: taskId, scheduledTaskRunId: runId, force: true },
		})
	}

	private requireTask(taskId: string): ScheduledTask {
		const task = this.store.getTask(taskId)
		if (!task) {
			throw new Error(`Scheduled task not found: ${taskId}`)
		}
		return task
	}

	private async broadcast(): Promise<void> {
		if (this.stateListeners.size === 0) return
		const state = this.store.getState()
		await Promise.all(
			[...this.stateListeners].map(async (listener) => {
				try {
					await listener(state)
				} catch (error) {
					this.outputChannel.appendLine(
						`[ScheduledTaskService] Could not update scheduled task view: ${String(error)}`,
					)
				}
			}),
		)
	}
}
