import * as fs from "fs/promises"
import * as fsSync from "fs"
import * as path from "path"
import { isDeepStrictEqual } from "node:util"
import * as lockfile from "proper-lockfile"

import {
	scheduledTaskSchema,
	scheduledTaskRunSchema,
	taskReasoningPreferenceSchema,
	taskReasoningStateSchema,
	type ScheduledTask,
	type ScheduledTaskRun,
	type ScheduledTaskState,
} from "@alpha-code/types"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { atomicWriteText, withFileLock } from "../../core/task-persistence/atomicWrite"
import { t } from "../../i18n"
import { arePathsEqual } from "../../utils/path"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { getStorageBasePath } from "../../utils/storage"

const OWNER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ACTIVE_RUN_STATUSES = new Set<ScheduledTaskRun["status"]>([
	"pending",
	"queued",
	"running",
	"waiting_for_approval",
])
const storedTaskSchema = scheduledTaskSchema.omit({ reasoningPreference: true }).passthrough()
const storedRunSchema = scheduledTaskRunSchema.omit({ reasoningPreference: true, reasoningState: true }).passthrough()
const newestRunFirst = (a: ScheduledTaskRun, b: ScheduledTaskRun) => b.scheduledFor - a.scheduledFor

function sameRecords<T>(before: ReadonlyMap<string, T>, after: ReadonlyMap<string, T>): boolean {
	if (before === after) return true
	if (before.size !== after.size) return false
	// Equal-name tasks and equal-time runs keep their stored order in the projection.
	const current = after.values()
	for (const record of before.values()) {
		if (!isDeepStrictEqual(record, current.next().value)) return false
	}
	return true
}

function readStringField(record: unknown, key: string): string | undefined {
	if (!record || typeof record !== "object") return undefined
	const value: unknown = Reflect.get(record, key)
	return typeof value === "string" ? value : undefined
}

function decodeStoredRecords<T extends { id: string }>(records: unknown[], parse: (record: unknown) => T) {
	const seenIds = new Set<string>()
	const duplicateIds = new Set<string>()
	for (const record of records) {
		const id = readStringField(record, "id")
		if (id === undefined) continue
		if (seenIds.has(id)) duplicateIds.add(id)
		seenIds.add(id)
	}

	const loaded = new Map<string, T>()
	const rejected: unknown[] = []
	const duplicates: unknown[] = []
	for (const record of records) {
		const id = readStringField(record, "id")
		// Retain every copy exactly as loaded, even if one copy fails schema validation.
		if (id !== undefined && duplicateIds.has(id)) {
			rejected.push(record)
			duplicates.push(record)
			continue
		}
		try {
			const item = parse(record)
			loaded.set(item.id, item)
		} catch {
			rejected.push(record)
		}
	}
	return { loaded, rejected, duplicates, duplicateIds }
}

export class ScheduledTaskStore {
	private tasks = new Map<string, ScheduledTask>()
	private runs = new Map<string, ScheduledTaskRun>()
	private rejectedTasks: unknown[] = []
	private rejectedRuns: unknown[] = []
	private duplicateTaskIds = new Set<string>()
	private duplicateCreationRequestIds = new Set<string>()
	private duplicateRunIds = new Set<string>()
	private taskIdsWithDuplicateRuns = new Set<string>()
	private writeLock: Promise<void> = Promise.resolve()
	private storageDir: Promise<string> | undefined

	constructor(
		private readonly globalStoragePath: string,
		private readonly openWorkspacePaths?: () => string[],
		private readonly onWarning?: (message: string) => void,
	) {}

	async initialize(): Promise<void> {
		const dir = await this.getDir()
		await fs.mkdir(dir, { recursive: true })
		await withFileLock(path.join(dir, "scheduled_tasks.transaction"), async () => {
			await this.loadTasks()
			await this.loadRuns()
		})
	}

	getState(): ScheduledTaskState {
		return this.projectState(this.tasks, this.runs, this.openWorkspacePaths?.())
	}

	getTasks(): ScheduledTask[] {
		return this.projectTasks(this.tasks, this.openWorkspacePaths?.())
	}

	getActiveRuns(): ScheduledTaskRun[] {
		const runs: ScheduledTaskRun[] = []
		const roots = this.openWorkspacePaths?.()
		for (const run of this.runs.values()) {
			if (!ACTIVE_RUN_STATUSES.has(run.status)) continue
			const task = this.tasks.get(run.taskId)
			if (task && this.isVisible(task, roots)) runs.push(run)
		}
		return runs.sort(newestRunFirst)
	}

	private projectTasks(
		tasks: ReadonlyMap<string, ScheduledTask>,
		roots: readonly string[] | undefined,
	): ScheduledTask[] {
		return Array.from(tasks.values())
			.filter((task) => this.isVisible(task, roots))
			.sort((a, b) => a.name.localeCompare(b.name))
	}

	private projectState(
		taskRecords: ReadonlyMap<string, ScheduledTask>,
		runRecords: ReadonlyMap<string, ScheduledTaskRun>,
		roots: readonly string[] | undefined,
	): ScheduledTaskState {
		const tasks = this.projectTasks(taskRecords, roots)
		const visibleIds = new Set(tasks.map((task) => task.id))
		return {
			tasks,
			runs: Array.from(runRecords.values())
				.filter((run) => visibleIds.has(run.taskId))
				.sort(newestRunFirst),
		}
	}

	getTask(id: string): ScheduledTask | undefined {
		const task = this.tasks.get(id)
		return task && this.isVisible(task) ? task : undefined
	}

	async refresh(): Promise<boolean> {
		const tasks = this.tasks
		const runs = this.runs
		const roots = this.openWorkspacePaths?.()
		// Load under the transaction lock and compare immutable map snapshots after
		// releasing it, so projection work cannot hold up another window's writes.
		const current = await this.withLock(async () => ({ tasks: this.tasks, runs: this.runs }))
		const currentRoots = this.openWorkspacePaths?.()
		if (
			isDeepStrictEqual(roots, currentRoots) &&
			sameRecords(tasks, current.tasks) &&
			sameRecords(runs, current.runs)
		) {
			return false
		}
		// Only changed sources need comparison as visible, sorted state. A change in
		// another workspace does not notify this window.
		return (
			JSON.stringify(this.projectState(tasks, runs, roots)) !==
			JSON.stringify(this.projectState(current.tasks, current.runs, currentRoots))
		)
	}

	async acquireOwnerLease(ownerId: string, onCompromised: (error: Error) => void): Promise<() => Promise<void>> {
		if (!OWNER_ID_PATTERN.test(ownerId)) throw new Error("Invalid scheduled task owner ID")
		const leasePath = path.join(await this.getDir(), "owners", ownerId)
		await fs.mkdir(path.dirname(leasePath), { recursive: true })
		return lockfile.lock(leasePath, {
			stale: 31_000,
			update: 10_000,
			realpath: false,
			retries: 0,
			onCompromised,
		})
	}

	async isOwnerLive(ownerId: string): Promise<boolean> {
		if (!OWNER_ID_PATTERN.test(ownerId)) return false
		return lockfile.check(path.join(await this.getDir(), "owners", ownerId), {
			stale: 31_000,
			realpath: false,
		})
	}

	async watchChanges(onChange: () => void, onError: (error: Error) => void): Promise<() => void> {
		const watcher = fsSync.watch(await this.getDir(), { persistent: false }, (_event, filename) => {
			const name = filename?.toString()
			if (!name || name === GlobalFileNames.scheduledTasks || name === GlobalFileNames.scheduledTaskRuns) {
				onChange()
			}
		})
		watcher.on("error", (error) => {
			onError(error)
			watcher.close()
		})
		return () => watcher.close()
	}

	getRunsForTask(taskId: string): ScheduledTaskRun[] {
		return this.getState().runs.filter((run) => run.taskId === taskId)
	}

	async createTask(task: ScheduledTask): Promise<ScheduledTask> {
		return this.withLock(async () => {
			const normalizedTask = this.normalizeTask(task)
			this.assertWritableTask(normalizedTask)
			if (normalizedTask.creationRequestId) {
				if (this.duplicateCreationRequestIds.has(normalizedTask.creationRequestId))
					throw new Error(t("scheduledTasks:duplicateTaskRecords"))
				const existing = Array.from(this.tasks.values()).find(
					(candidate) => candidate.creationRequestId === normalizedTask.creationRequestId,
				)
				if (existing) {
					this.assertWritableTask(existing)
					return existing
				}
			}
			if (this.tasks.has(normalizedTask.id)) throw new Error("Scheduled task ID already exists")
			await this.writeTask(normalizedTask)
			return normalizedTask
		})
	}

	private async writeTask(task: ScheduledTask): Promise<void> {
		if (this.duplicateTaskIds.has(task.id)) throw new Error(t("scheduledTasks:duplicateTaskRecords"))
		const candidate = new Map(this.tasks)
		candidate.set(task.id, task)
		try {
			await this.writeTasks(candidate)
		} catch (error) {
			await this.writeTasks(this.tasks).catch(() => undefined)
			throw error
		}
		this.tasks = candidate
	}

	async upsertTask(task: ScheduledTask): Promise<ScheduledTaskState> {
		return this.withLock(async () => {
			const normalizedTask = this.normalizeTask(task)
			this.assertWritableTask(normalizedTask)
			await this.writeTask(normalizedTask)
			return this.getState()
		})
	}

	async deleteTask(taskId: string): Promise<ScheduledTaskState> {
		return this.withLock(async () => {
			if (!this.getTask(taskId)) throw new Error(`Scheduled task not found in this workspace: ${taskId}`)
			if (this.taskIdsWithDuplicateRuns.has(taskId)) throw new Error(t("scheduledTasks:duplicateRunRecords"))
			const candidateTasks = new Map(this.tasks)
			const candidateRuns = new Map(this.runs)
			candidateTasks.delete(taskId)
			for (const run of candidateRuns.values()) {
				if (run.taskId === taskId) {
					candidateRuns.delete(run.id)
				}
			}
			const results = await Promise.allSettled([this.writeTasks(candidateTasks), this.writeRuns(candidateRuns)])
			const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
			if (failure) {
				await Promise.allSettled([this.writeTasks(this.tasks), this.writeRuns(this.runs)])
				throw failure.reason
			}
			this.tasks = candidateTasks
			this.runs = candidateRuns
			return this.getState()
		})
	}

	async upsertRun(run: ScheduledTaskRun): Promise<ScheduledTaskState> {
		return this.withLock(async () => {
			if (this.duplicateRunIds.has(run.id)) throw new Error(t("scheduledTasks:duplicateRunRecords"))
			const current = this.runs.get(run.id)
			if (!this.getTask(run.taskId) && !(current && this.getTaskForRun(current))) {
				throw new Error(`Scheduled task not found in this workspace: ${run.taskId}`)
			}
			if (current?.ownerId && current.ownerId !== run.ownerId)
				throw new Error("Scheduled run is owned by another window")
			if (current && ["succeeded", "failed", "skipped", "canceled"].includes(current.status)) {
				throw new Error("Scheduled run is already complete")
			}
			const normalizedRun = this.normalizeRun(run)
			const candidate = new Map(this.runs)
			candidate.set(normalizedRun.id, normalizedRun)
			try {
				await this.writeRuns(candidate)
			} catch (error) {
				await this.writeRuns(this.runs).catch(() => undefined)
				throw error
			}
			this.runs = candidate
			return this.getState()
		})
	}

	async updateTask(taskId: string, update: (current: ScheduledTask) => ScheduledTask): Promise<ScheduledTask> {
		return this.withLock(async () => {
			const current = this.getTask(taskId)
			if (!current) throw new Error(`Scheduled task not found in this workspace: ${taskId}`)
			const next = this.normalizeTask(update(current))
			if (next.id !== taskId) throw new Error("Scheduled task ID cannot change")
			this.assertWritableTask(next)
			const candidate = new Map(this.tasks)
			candidate.set(taskId, next)
			try {
				await this.writeTasks(candidate)
			} catch (error) {
				await this.writeTasks(this.tasks).catch(() => undefined)
				throw error
			}
			this.tasks = candidate
			return next
		})
	}

	async claimRun(
		taskId: string,
		scheduledFor: number,
		trigger: ScheduledTaskRun["trigger"],
		build: (
			task: ScheduledTask,
			hasActiveRun: boolean,
		) => { task: ScheduledTask; run: ScheduledTaskRun } | undefined,
	): Promise<{ task: ScheduledTask; run: ScheduledTaskRun } | undefined> {
		return this.withLock(async () => {
			const current = this.getTask(taskId)
			if (!current?.workspace) return undefined
			if (this.taskIdsWithDuplicateRuns.has(taskId)) {
				if (trigger === "manual") throw new Error(t("scheduledTasks:duplicateRunRecords"))
				return undefined
			}
			if (trigger !== "manual") {
				if (!current.enabled || current.nextRunAt !== scheduledFor) return undefined
			}
			const active = Array.from(this.runs.values()).some(
				(run) => run.taskId === taskId && ACTIVE_RUN_STATUSES.has(run.status),
			)
			const claimed = build(current, active)
			if (!claimed) return undefined
			if (claimed.task.id !== taskId || claimed.run.taskId !== taskId) {
				throw new Error("Scheduled run claim must update its owning task")
			}
			if (this.duplicateRunIds.has(claimed.run.id)) throw new Error(t("scheduledTasks:duplicateRunRecords"))
			this.assertWritableTask(claimed.task)
			await this.commitTaskAndRun(this.normalizeTask(claimed.task), this.normalizeRun(claimed.run), true)
			return claimed
		})
	}

	async completeRun(run: ScheduledTaskRun): Promise<{ task: ScheduledTask; run: ScheduledTaskRun } | undefined> {
		if (!["succeeded", "failed", "skipped", "canceled"].includes(run.status)) {
			throw new Error("Scheduled run completion requires a terminal status")
		}
		return this.withLock(async () => {
			const currentRun = this.runs.get(run.id)
			let task = currentRun && this.getTaskForRun(currentRun)
			const failedAdmission =
				(currentRun?.status === "queued" ||
					(currentRun?.status === "waiting_for_approval" && currentRun.execution?.type === "command")) &&
				(run.status === "failed" || run.status === "canceled")
			if (
				!task &&
				currentRun?.ownerId &&
				currentRun.ownerId === run.ownerId &&
				(currentRun.status === "running" || failedAdmission)
			) {
				task = this.tasks.get(currentRun.taskId)
			}
			if (!currentRun || !task || !ACTIVE_RUN_STATUSES.has(currentRun.status)) {
				return undefined
			}
			if (currentRun.ownerId && currentRun.ownerId !== run.ownerId) return undefined
			const finishedRun = this.normalizeRun({
				...currentRun,
				status: run.status,
				finishedAt: run.finishedAt,
				summary: run.summary,
				error: run.error,
				output: run.output,
				exitCode: run.exitCode,
			})
			// The newest claim owns the task projection, including a claim that records a skip.
			const updatedTask =
				task.lastRunId && task.lastRunId !== run.id
					? task
					: {
							...task,
							lastRunId: run.id,
							lastRunStatus: run.status,
							lastRunSummary: run.summary ?? run.error,
							updatedAt: Date.now(),
						}
			await this.commitTaskAndRun(updatedTask, finishedRun)
			return { task: updatedTask, run: finishedRun }
		})
	}

	async projectRunStatus(run: ScheduledTaskRun, expectedStatus?: ScheduledTaskRun["status"]): Promise<boolean> {
		return this.withLock(async () => {
			const currentRun = this.runs.get(run.id)
			const task = currentRun && this.getTaskForRun(currentRun)
			if (
				!currentRun ||
				!task ||
				(expectedStatus !== undefined && currentRun.status !== expectedStatus) ||
				!ACTIVE_RUN_STATUSES.has(currentRun.status)
			) {
				return false
			}
			if (currentRun.ownerId && currentRun.ownerId !== run.ownerId) return false
			const nextRun = this.normalizeRun({ ...currentRun, ...run })
			const nextTask =
				task.lastRunId && task.lastRunId !== run.id
					? task
					: { ...task, lastRunId: run.id, lastRunStatus: run.status, updatedAt: Date.now() }
			await this.commitTaskAndRun(nextTask, nextRun)
			return true
		})
	}

	private async loadTasks(strict = false): Promise<void> {
		try {
			const tasks = await this.readCollection(await this.getTasksPath(), "tasks")
			const { loaded, rejected, duplicates, duplicateIds } = decodeStoredRecords(tasks, (record) =>
				this.normalizeTask(record),
			)
			if (
				rejected.length &&
				(rejected.length !== this.rejectedTasks.length || duplicateIds.size !== this.duplicateTaskIds.size)
			) {
				this.onWarning?.(t("scheduledTasks:duplicateOrInvalidTaskRecords", { count: rejected.length }))
			}
			this.tasks = loaded
			this.rejectedTasks = rejected
			this.duplicateTaskIds = duplicateIds
			this.duplicateCreationRequestIds = new Set(
				duplicates
					.map((record) => readStringField(record, "creationRequestId"))
					.filter((id) => id !== undefined),
			)
		} catch (error) {
			if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			this.tasks = new Map()
			this.rejectedTasks = []
			this.duplicateTaskIds.clear()
			this.duplicateCreationRequestIds.clear()
		}
	}

	private async loadRuns(strict = false): Promise<void> {
		try {
			const runs = await this.readCollection(await this.getRunsPath(), "runs")
			const { loaded, rejected, duplicates, duplicateIds } = decodeStoredRecords(runs, (record) =>
				this.normalizeRun(record),
			)
			if (
				rejected.length &&
				(rejected.length !== this.rejectedRuns.length || duplicateIds.size !== this.duplicateRunIds.size)
			) {
				this.onWarning?.(t("scheduledTasks:duplicateOrInvalidRunRecords", { count: rejected.length }))
			}
			this.runs = loaded
			this.rejectedRuns = rejected
			this.duplicateRunIds = duplicateIds
			this.taskIdsWithDuplicateRuns = new Set(
				duplicates.map((record) => readStringField(record, "taskId")).filter((id) => id !== undefined),
			)
		} catch (error) {
			if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			this.runs = new Map()
			this.rejectedRuns = []
			this.duplicateRunIds.clear()
			this.taskIdsWithDuplicateRuns.clear()
		}
	}

	private async readCollection(file: string, key: "tasks" | "runs"): Promise<unknown[]> {
		const parse = (raw: string): unknown[] => {
			const parsed: unknown = JSON.parse(raw)
			const records = Array.isArray(parsed)
				? parsed
				: parsed && typeof parsed === "object"
					? Reflect.get(parsed, key)
					: undefined
			if (!Array.isArray(records)) throw new Error(`Invalid scheduled ${key} collection`)
			return records
		}
		try {
			return parse(await fs.readFile(file, "utf8"))
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			// Older writers moved the authoritative file aside before replacing it.
			// Recovery holds the project transaction lock and leaves every backup intact.
			const prefix = `.${path.basename(file)}.bak_`
			const backups = (await fs.readdir(path.dirname(file)))
				.filter((name) => name.startsWith(prefix) && /^\d+_[a-z0-9]+\.tmp$/.test(name.slice(prefix.length)))
				.sort(
					(a, b) =>
						Number(b.slice(prefix.length).split("_")[0]) - Number(a.slice(prefix.length).split("_")[0]),
				)
			for (const backup of backups) {
				let raw: string
				let records: unknown[]
				try {
					raw = await fs.readFile(path.join(path.dirname(file), backup), "utf8")
					records = parse(raw)
				} catch {
					continue
				}
				await atomicWriteText(file, raw, { requireAtomicReplace: true })
				this.onWarning?.(`Recovered scheduled ${key} from a retained storage backup`)
				return records
			}
			if (backups.length) throw new Error(`Scheduled ${key} backups require manual recovery`)
			throw error
		}
	}

	private async writeTasks(tasks: ReadonlyMap<string, ScheduledTask> = this.tasks): Promise<void> {
		await safeWriteJson(
			await this.getTasksPath(),
			[...Array.from(tasks.values()).sort((a, b) => a.name.localeCompare(b.name)), ...this.rejectedTasks],
			{ atomicReplace: true },
		)
	}

	private async commitTaskAndRun(task: ScheduledTask, run: ScheduledTaskRun, runFirst = false): Promise<void> {
		const candidateTasks = new Map(this.tasks)
		const candidateRuns = new Map(this.runs)
		candidateTasks.set(task.id, task)
		candidateRuns.set(run.id, run)
		try {
			if (runFirst) {
				// Persist the claim before advancing the schedule; a crash cannot leave a consumed occurrence with no run.
				await this.writeRuns(candidateRuns)
				await this.writeTasks(candidateTasks)
			} else {
				const results = await Promise.allSettled([
					this.writeTasks(candidateTasks),
					this.writeRuns(candidateRuns),
				])
				const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
				if (failure) throw failure.reason
			}
		} catch (error) {
			await Promise.allSettled([this.writeTasks(this.tasks), this.writeRuns(this.runs)])
			throw error
		}
		this.tasks = candidateTasks
		this.runs = candidateRuns
	}

	private async writeRuns(runs: ReadonlyMap<string, ScheduledTaskRun> = this.runs): Promise<void> {
		await safeWriteJson(
			await this.getRunsPath(),
			[...Array.from(runs.values()).sort(newestRunFirst), ...this.rejectedRuns],
			{ atomicReplace: true },
		)
	}

	private normalizeTask(value: unknown): ScheduledTask {
		const task = storedTaskSchema.parse(value)
		const parsed = taskReasoningPreferenceSchema.safeParse(task.reasoningPreference ?? { kind: "default" })
		if (parsed.success) {
			return { ...task, reasoningPreference: parsed.data }
		}
		return { ...task, reasoningPreference: { kind: "default" } }
	}

	private normalizeRun(value: unknown): ScheduledTaskRun {
		const run = storedRunSchema.parse(value)
		const preferenceResult = taskReasoningPreferenceSchema.safeParse(run.reasoningPreference ?? { kind: "default" })
		const stateResult =
			run.reasoningState === undefined ? undefined : taskReasoningStateSchema.safeParse(run.reasoningState)
		const reasoningPreference = preferenceResult.success ? preferenceResult.data : { kind: "default" as const }
		const reasoningState = stateResult?.success ? stateResult.data : undefined
		return {
			...run,
			reasoningPreference,
			...(reasoningState ? { reasoningState } : { reasoningState: undefined }),
		}
	}

	private withLock<T>(fn: () => Promise<T>): Promise<T> {
		const transact = async () =>
			withFileLock(path.join(await this.getDir(), "scheduled_tasks.transaction"), async () => {
				await this.loadTasks(true)
				await this.loadRuns(true)
				return fn()
			})
		const result = this.writeLock.then(transact, transact)
		this.writeLock = result.then(
			() => {},
			() => {},
		)
		return result
	}

	private isVisible(
		task: ScheduledTask,
		roots: readonly string[] | undefined = this.openWorkspacePaths?.(),
	): boolean {
		// Old schedules without a workspace remain visible so they can be assigned on save.
		return !roots || !task.workspace || roots.some((root) => arePathsEqual(root, task.workspace))
	}

	private getTaskForRun(run: ScheduledTaskRun): ScheduledTask | undefined {
		const task = this.tasks.get(run.taskId)
		if (!task) return undefined
		if (this.isVisible(task)) return task
		// A run keeps its captured workspace if the schedule moves while queued or running.
		return run.workspace && this.openWorkspacePaths?.().some((root) => arePathsEqual(root, run.workspace))
			? task
			: undefined
	}

	private assertWritableTask(task: ScheduledTask): void {
		if (!this.openWorkspacePaths) return
		const existing = this.tasks.get(task.id)
		if (existing && !this.isVisible(existing)) {
			throw new Error(`Scheduled task not found in this workspace: ${task.id}`)
		}
		if (!task.workspace || !this.openWorkspacePaths().some((root) => arePathsEqual(root, task.workspace))) {
			throw new Error("Scheduled task workspace must be an open workspace root")
		}
	}

	private async getDir(): Promise<string> {
		this.storageDir ??= Promise.resolve(getStorageBasePath(this.globalStoragePath)).then((basePath) =>
			path.join(basePath, "scheduled-tasks"),
		)
		return this.storageDir
	}

	private async getTasksPath(): Promise<string> {
		return path.join(await this.getDir(), GlobalFileNames.scheduledTasks)
	}

	private async getRunsPath(): Promise<string> {
		return path.join(await this.getDir(), GlobalFileNames.scheduledTaskRuns)
	}
}
