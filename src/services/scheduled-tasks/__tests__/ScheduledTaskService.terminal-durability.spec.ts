import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"
import { EventEmitter } from "events"
import type { MockInstance } from "vitest"
import {
	AlphaCodeEventName,
	type CreateScheduledTaskPayload,
	type ExtensionMessage,
	type ScheduledTask,
	type ScheduledTaskRun,
} from "@alpha-code/types"

import type { AlphaProvider } from "../../../core/webview/AlphaProvider"
import * as jsonStorage from "../../../utils/safeWriteJson"
import { ScheduledTaskService } from "../ScheduledTaskService"
import { ScheduledTaskStore } from "../ScheduledTaskStore"
import { ScheduledCommandCleanupError } from "../runScheduledCommand"

const commandRunner = vi.hoisted(() =>
	vi.fn<(command: string, options: { signal: AbortSignal }) => Promise<{ stdout: string; stderr: string }>>(),
)

vi.mock("../runScheduledCommand", async (importOriginal) => ({
	...(await importOriginal<typeof import("../runScheduledCommand")>()),
	runScheduledCommand: commandRunner,
}))
vi.mock("../../../utils/storage", () => ({ getStorageBasePath: (base: string) => base }))
vi.mock("../../../i18n", () => ({ t: (key: string) => key }))

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void
	const promise = new Promise<T>((settle) => {
		resolve = settle
	})
	return { promise, resolve }
}

const TICK_MS = 1_000
const profile = { id: "background-profile", name: "Background", apiProvider: "openai" as const }
const terminalCases = [
	[AlphaCodeEventName.TaskCompleted, "succeeded", AlphaCodeEventName.TaskAborted],
	[AlphaCodeEventName.TaskAborted, "failed", AlphaCodeEventName.TaskCompleted],
] as const

function makeAlphaTask(taskId: string, onStart: () => void) {
	const lifetime = new AbortController()
	return {
		taskId,
		interactiveAsk: undefined as Awaited<ReturnType<AlphaProvider["createTask"]>>["interactiveAsk"],
		getTaskLifetimeCancellationSignal: () => lifetime.signal,
		prepareReasoningForAdmission: vi.fn(async () => undefined),
		start: vi.fn(onStart),
		abortTask: vi.fn(async () => lifetime.abort()),
	}
}

type AlphaTask = ReturnType<typeof makeAlphaTask>

describe("scheduled terminal result durability", () => {
	let tmpDir: string
	let workspace: string
	let service: ScheduledTaskService
	let provider: ReturnType<typeof makeProvider>
	let originalFolders: typeof vscode.workspace.workspaceFolders
	let onStart: ((task: AlphaTask) => void) | undefined
	let onLog: ((line: string) => void) | undefined
	let output: ReturnType<typeof vi.fn<(line: string) => void>>
	let tick: MockInstance<() => Promise<void>>
	const leaseReleases = new Set<Promise<void>>()

	function makeProvider() {
		let taskCount = 0
		const tasks = new Map<string, AlphaTask>()
		return Object.assign(new EventEmitter(), {
			getLiveTask: (taskId: string) => tasks.get(taskId),
			showTaskWithId: vi.fn(async (_taskId: string) => true),
			createTask: vi.fn(async () => {
				let task: AlphaTask
				task = makeAlphaTask(`background-task-${++taskCount}`, () => onStart?.(task))
				tasks.set(task.taskId, task)
				return task
			}),
			removeTaskFromStack: vi.fn(async ({ taskId }: { taskId: string }) => {
				await tasks.get(taskId)?.abortTask()
			}),
			providerSettingsManager: { getProfile: vi.fn(async () => profile) },
			postMessageToWebview: vi.fn(async (_message: ExtensionMessage) => undefined),
			getState: vi.fn(
				async (): Promise<
					Pick<
						Awaited<ReturnType<AlphaProvider["getState"]>>,
						"approvalMode" | "allowedCommands" | "deniedCommands"
					>
				> => ({ approvalMode: "bypass", allowedCommands: [], deniedCommands: [] }),
			),
		})
	}

	const payload = (overrides: Partial<CreateScheduledTaskPayload> = {}): CreateScheduledTaskPayload => ({
		name: "Durable scheduled review",
		prompt: "Review the repository",
		apiConfig: { id: profile.id, name: profile.name },
		workspace,
		mode: "architect",
		schedule: { type: "daily", startAt: Date.now() + 60_000, timezone: "UTC", intervalDays: 1 },
		notificationPreference: "never",
		...overrides,
	})

	async function launch(taskId: string) {
		const started = deferred<AlphaTask>()
		onStart = started.resolve
		await service.runNow(taskId)
		const alphaTask = await started.promise
		onStart = undefined
		const run = service.getState().runs.find((candidate) => candidate.alphaTaskId === alphaTask.taskId)!
		expect(run.status).toBe("running")
		return { alphaTask, run }
	}

	function terminal(event: AlphaCodeEventName, alphaTaskId: string) {
		const listener = provider.listeners(event)[0] as (taskId: string) => Promise<void>
		return listener(alphaTaskId)
	}

	async function advanceTick() {
		const previousCount = tick.mock.calls.length
		await vi.advanceTimersByTimeAsync(TICK_MS)
		expect(tick).toHaveBeenCalledTimes(previousCount + 1)
		await tick.mock.results[previousCount].value
	}

	function holdCommandApproval() {
		const entered = deferred()
		const approved = deferred<boolean>()
		vi.spyOn(vscode.window, "showWarningMessage").mockImplementationOnce(
			async <T extends string | vscode.MessageItem>(
				_message: string,
				...items: Array<T | vscode.MessageOptions>
			): Promise<T | undefined> => {
				entered.resolve()
				return (await approved.promise) ? items.find((item): item is T => item === "Run once") : undefined
			},
		)
		const continuation = vi.spyOn(
			service as unknown as { awaitCommandApproval(...args: unknown[]): Promise<void> },
			"awaitCommandApproval",
		)
		return { entered, approved, continuation }
	}

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		commandRunner.mockReset().mockResolvedValue({ stdout: "command completed", stderr: "" })
		leaseReleases.clear()
		onStart = undefined
		onLog = undefined
		originalFolders = vscode.workspace.workspaceFolders
		const acquireOwnerLease = ScheduledTaskStore.prototype.acquireOwnerLease
		vi.spyOn(ScheduledTaskStore.prototype, "acquireOwnerLease").mockImplementation(async function (
			this: ScheduledTaskStore,
			...args: Parameters<ScheduledTaskStore["acquireOwnerLease"]>
		) {
			const release = await acquireOwnerLease.apply(this, args)
			return () => {
				const pending = release()
				leaseReleases.add(pending)
				return pending
			}
		})
		// File watching is independent of the timer retry contract under test.
		vi.spyOn(ScheduledTaskStore.prototype, "watchChanges").mockResolvedValue(() => {})
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-schedule-terminal-"))
		workspace = path.join(tmpDir, "workspace")
		await fs.mkdir(workspace)
		Object.assign(vscode.workspace, { workspaceFolders: [{ uri: vscode.Uri.file(workspace) }] })
		provider = makeProvider()
		output = vi.fn((line: string) => onLog?.(line))
		service = new ScheduledTaskService(
			{ globalStorageUri: { fsPath: tmpDir } } as vscode.ExtensionContext,
			provider as unknown as AlphaProvider,
			{ appendLine: output } as unknown as vscode.OutputChannel,
			TICK_MS,
		)
		service.subscribeToState((state) =>
			provider.postMessageToWebview({ type: "scheduledTasksUpdated", scheduledTaskState: state }),
		)
		tick = vi.spyOn(service as unknown as { tick: () => Promise<void> }, "tick")
		await service.initialize()
	})

	afterEach(async () => {
		await service.dispose().catch(() => undefined)
		// Failed tree cleanup intentionally retains the lease for the live host.
		await (Reflect.get(service, "releaseOwnerLease") as (() => Promise<void>) | undefined)?.()
		await Promise.all([...leaseReleases, Reflect.get(Reflect.get(service, "store"), "writeLock") as Promise<void>])
		Object.assign(vscode.workspace, { workspaceFolders: originalFolders })
		vi.restoreAllMocks()
		vi.useRealTimers()
		await fs.rm(tmpDir, { recursive: true, force: true })
	})

	it("keeps one tick in flight when schedules change", async () => {
		const firstRefresh = deferred<boolean>()
		vi.spyOn(ScheduledTaskStore.prototype, "refresh").mockImplementationOnce(() => firstRefresh.promise)
		await vi.advanceTimersByTimeAsync(TICK_MS)
		expect(tick).toHaveBeenCalledOnce()
		try {
			await service.createTask(payload())
			await vi.advanceTimersByTimeAsync(TICK_MS)
			expect(tick).toHaveBeenCalledOnce()
		} finally {
			firstRefresh.resolve(false)
			await tick.mock.results[0].value
		}
		await advanceTick()
	})

	it("does not postpone an armed tick when schedules change", async () => {
		await vi.advanceTimersByTimeAsync(TICK_MS / 2)
		await service.createTask(payload())
		await vi.advanceTimersByTimeAsync(TICK_MS / 2)
		expect(tick).toHaveBeenCalledOnce()
		await tick.mock.results[0].value
	})

	it("skips full history projection on idle ticks and publishes another window's new run", async () => {
		const task = await service.createTask(payload())
		const peer = new ScheduledTaskStore(tmpDir)
		const earlierRun: ScheduledTaskRun = {
			id: "earlier-run",
			taskId: task.id,
			status: "succeeded",
			trigger: "manual",
			scheduledFor: 1,
			prompt: task.prompt,
		}
		await peer.upsertRun(earlierRun)
		await advanceTick()
		expect(service.getState().runs).toMatchObject([earlierRun])
		provider.postMessageToWebview.mockClear()

		const store = Reflect.get(service, "store") as ScheduledTaskStore
		const project = vi.spyOn(store, "getState")
		const stringify = vi.spyOn(JSON, "stringify")
		try {
			await advanceTick()
			expect(project).not.toHaveBeenCalled()
			expect(stringify.mock.calls.some(([value]) => value && Array.isArray(value.runs))).toBe(false)
			expect(provider.postMessageToWebview).not.toHaveBeenCalled()
		} finally {
			project.mockRestore()
			stringify.mockRestore()
		}

		const newRun: ScheduledTaskRun = { ...earlierRun, id: "new-run", scheduledFor: 2 }
		await peer.upsertRun(newRun)
		await advanceTick()
		expect(provider.postMessageToWebview).toHaveBeenCalledOnce()
		expect(provider.postMessageToWebview.mock.calls[0][0].scheduledTaskState?.runs).toMatchObject([
			newRun,
			earlierRun,
		])
	})

	it("runs one overdue occurrence and advances past the delayed tick without replaying the backlog", async () => {
		const intervalMs = 60_000
		const startAt = Date.now() + intervalMs
		await service.createTask(
			payload({ schedule: { type: "customInterval", startAt, intervalMs, timezone: "UTC" } }),
		)
		vi.spyOn(Date, "now").mockReturnValue(startAt + 5 * intervalMs + 123)
		const started = deferred<AlphaTask>()
		onStart = started.resolve

		await advanceTick()
		const alphaTask = await started.promise
		await terminal(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)
		await advanceTick()

		expect(service.getState().runs.map((run) => run.scheduledFor)).toEqual([startAt])
		expect(service.getState().tasks[0]?.nextRunAt).toBe(startAt + 6 * intervalMs)
		expect(provider.createTask).toHaveBeenCalledOnce()
	})

	it("keeps a due occurrence when saving other fields with the same schedule", async () => {
		const startAt = Date.now() + 60_000
		const task = await service.createTask(payload({ schedule: { type: "once", startAt, timezone: "UTC" } }))
		vi.spyOn(Date, "now").mockReturnValue(startAt + 1)
		await service.updateTask(task.id, { name: "Renamed review", schedule: { ...task.schedule } })
		expect(service.getState().tasks[0]).toMatchObject({ name: "Renamed review", nextRunAt: startAt })

		const started = deferred<AlphaTask>()
		onStart = started.resolve
		await advanceTick()
		await started.promise
		expect(service.getState().runs).toMatchObject([{ taskId: task.id, scheduledFor: startAt, trigger: "schedule" }])
	})

	it("arms the normalized occurrence when the create request omits a defaulted interval", async () => {
		const startAt = Date.now() + 60_000
		const schedule = { type: "daily", startAt, timezone: "UTC" }
		// The webview message boundary can receive a valid schema input without TypeScript's output defaults.
		const task = await service.createTask(payload({ schedule: schedule as ScheduledTask["schedule"] }))
		const reopened = new ScheduledTaskStore(tmpDir, () => [workspace])
		await reopened.initialize()
		expect(reopened.getTask(task.id)).toMatchObject({
			schedule: { ...schedule, intervalDays: 1 },
			enabled: true,
			nextRunAt: startAt,
		})
	})

	it.each(["repeated", "first"] as const)("handles an overdue occurrence on a %s resume", async (resume) => {
		const startAt = Date.now() + 60_000
		const task = await service.createTask(payload({ schedule: { type: "once", startAt, timezone: "UTC" } }))
		await service.pauseTask(task.id)
		if (resume === "repeated") await service.resumeTask(task.id)

		vi.spyOn(Date, "now").mockReturnValue(startAt + 1)
		await service.resumeTask(task.id)
		const reopened = new ScheduledTaskStore(tmpDir, () => [workspace])
		await reopened.initialize()
		const saved = reopened.getTask(task.id)
		expect(saved?.enabled).toBe(true)
		expect(saved?.nextRunAt).toBe(resume === "repeated" ? startAt : undefined)
	})

	it.each(["schedule", "manual"] as const)(
		"declines a %s claim that has not started when disposal begins",
		async (trigger) => {
			const startAt = Date.now() + 60_000
			const task = await service.createTask(payload({ schedule: { type: "once", startAt, timezone: "UTC" } }))
			vi.spyOn(Date, "now").mockReturnValue(startAt + 1)
			const entering = deferred()
			const proceed = deferred()
			const claimRun = ScheduledTaskStore.prototype.claimRun
			const claim = vi.spyOn(ScheduledTaskStore.prototype, "claimRun").mockImplementationOnce(async function (
				this: ScheduledTaskStore,
				...args
			) {
				entering.resolve()
				await proceed.promise
				return claimRun.apply(this, args)
			})
			const running = trigger === "schedule" ? advanceTick() : service.runNow(task.id)
			await entering.promise
			const disposal = service.dispose()
			proceed.resolve()
			await Promise.all([running, disposal])

			expect(service.getState().runs).toEqual([])
			expect(service.getState().tasks[0]).toMatchObject({ enabled: true, nextRunAt: startAt })
			await expect(service.runNow(task.id)).rejects.toThrow("Scheduled task service is disposed")
			expect(claim).toHaveBeenCalledOnce()
			expect(provider.createTask).not.toHaveBeenCalled()
		},
	)

	it.each([false, true])(
		"settles a committed claim before releasing ownership (workspace closed: %s)",
		async (closed) => {
			const task = await service.createTask(payload())
			const committed = deferred()
			const handoff = deferred()
			const claimRun = ScheduledTaskStore.prototype.claimRun
			vi.spyOn(ScheduledTaskStore.prototype, "claimRun").mockImplementationOnce(async function (
				this: ScheduledTaskStore,
				...args
			) {
				const claimed = await claimRun.apply(this, args)
				committed.resolve()
				await handoff.promise
				return claimed
			})
			const running = service.runNow(task.id)
			await committed.promise
			if (closed) Object.assign(vscode.workspace, { workspaceFolders: [] })
			const disposal = service.dispose()
			try {
				await Promise.resolve()
				expect(leaseReleases.size).toBe(0)
			} finally {
				handoff.resolve()
				await Promise.all([running, disposal])
			}

			const persisted = new ScheduledTaskStore(tmpDir)
			await persisted.initialize()
			expect(persisted.getState().runs).toMatchObject([{ taskId: task.id, status: "canceled" }])
			expect(leaseReleases.size).toBe(1)
			expect(provider.createTask).not.toHaveBeenCalled()
		},
	)

	it.each([false, true])("settles runs still queued during disposal (retry: %s)", async (retry) => {
		const first = await service.createTask(payload({ name: "First scheduled task" }))
		const second = await service.createTask(payload({ name: "Second scheduled task" }))
		const completeRun = ScheduledTaskStore.prototype.completeRun
		let failQueuedWrite = retry
		vi.spyOn(ScheduledTaskStore.prototype, "completeRun").mockImplementation(async function (
			this: ScheduledTaskStore,
			run,
		) {
			if (failQueuedWrite && run.taskId === second.id) {
				failQueuedWrite = false
				throw new Error("Queued cancellation could not be persisted")
			}
			return completeRun.call(this, run)
		})
		const loadingProfile = deferred()
		const profileResult = deferred<typeof profile>()
		provider.providerSettingsManager.getProfile.mockImplementationOnce(async () => {
			loadingProfile.resolve()
			return profileResult.promise
		})
		await service.runNow(first.id)
		await loadingProfile.promise
		await service.runNow(second.id)
		const disposal = service.dispose()
		profileResult.resolve(profile)
		if (retry) {
			await expect(disposal).rejects.toThrow("Scheduled task cleanup failed")
			expect(leaseReleases.size).toBe(0)
			expect(service.getState().runs.find((run) => run.taskId === second.id)?.status).toBe("queued")
			await service.dispose()
		} else {
			await disposal
		}

		const runs = service.getState().runs
		expect(runs.find((run) => run.taskId === first.id)?.status).toBe("failed")
		expect(runs.find((run) => run.taskId === second.id)?.status).toBe("canceled")
		expect(leaseReleases.size).toBe(1)
		expect(provider.createTask).not.toHaveBeenCalled()
	})

	it("continues admitting due schedules when another schedule's claim fails", async () => {
		const first = await service.createTask(payload({ name: "A unavailable schedule" }))
		const second = await service.createTask(payload({ name: "B valid schedule" }))
		const editor = new ScheduledTaskStore(tmpDir)
		await editor.initialize()
		for (const task of [first, second]) {
			await editor.updateTask(task.id, (current) => ({ ...current, nextRunAt: Date.now() - 1 }))
		}
		const claimRun = ScheduledTaskStore.prototype.claimRun
		vi.spyOn(ScheduledTaskStore.prototype, "claimRun").mockImplementation(function (
			this: ScheduledTaskStore,
			...args
		) {
			if (args[0] === first.id) return Promise.reject(new Error("Claim unavailable"))
			return claimRun.apply(this, args)
		})
		const started = deferred<AlphaTask>()
		onStart = started.resolve
		await advanceTick()
		await started.promise
		expect(service.getState().runs.find((run) => run.taskId === second.id)?.status).toBe("running")
		expect(output).toHaveBeenCalledWith(expect.stringContaining(`Could not queue schedule ${first.id}`))
	})

	it.each(terminalCases)(
		"retains the first %s result after a transient write failure, even if the next event conflicts",
		async (event, expectedStatus, conflictingEvent) => {
			const schedule = await service.createTask(payload())
			const { alphaTask, run } = await launch(schedule.id)
			const completeSpy = vi
				.spyOn(ScheduledTaskStore.prototype, "completeRun")
				.mockRejectedValueOnce(new Error("Transient terminal write failure"))

			await expect(terminal(event, alphaTask.taskId)).resolves.toBeUndefined()
			expect(service.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe("running")
			await terminal(conflictingEvent, alphaTask.taskId)
			const completed = service.getState().runs.find((candidate) => candidate.id === run.id)!

			expect(completed.status).toBe(expectedStatus)
			expect(completed.finishedAt).toBe(completeSpy.mock.calls[0][0].finishedAt)
			expect(completeSpy).toHaveBeenCalledTimes(2)
			expect(completeSpy.mock.calls[1][0]).toBe(completeSpy.mock.calls[0][0])
			expect(alphaTask.start).toHaveBeenCalledOnce()
		},
	)

	it.each(terminalCases)(
		"joins duplicate and conflicting events while the first %s write is in flight",
		async (event, expectedStatus, conflictingEvent) => {
			const schedule = await service.createTask(payload())
			const { alphaTask, run } = await launch(schedule.id)
			const writing = deferred()
			const releaseWrite = deferred()
			const completeRun = ScheduledTaskStore.prototype.completeRun
			const completeSpy = vi
				.spyOn(ScheduledTaskStore.prototype, "completeRun")
				.mockImplementationOnce(async function (this: ScheduledTaskStore, terminalRun) {
					writing.resolve()
					await releaseWrite.promise
					return completeRun.call(this, terminalRun)
				})
			const first = terminal(event, alphaTask.taskId)
			try {
				await writing.promise
				provider.emit(conflictingEvent, alphaTask.taskId)
				const duplicate = terminal(event, alphaTask.taskId)
				expect(completeSpy).toHaveBeenCalledOnce()
				releaseWrite.resolve()
				await Promise.all([first, duplicate])

				expect(service.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe(
					expectedStatus,
				)
				await terminal(conflictingEvent, alphaTask.taskId)
				expect(completeSpy).toHaveBeenCalledOnce()
			} finally {
				releaseWrite.resolve()
				await first
			}
		},
	)

	it.each(terminalCases)(
		"retries the once-delivered %s event on ticks without rerunning coding work",
		async (event, expectedStatus) => {
			const schedule = await service.createTask(payload())
			const { alphaTask, run } = await launch(schedule.id)
			const failedWriteLogged = deferred()
			onLog = (line) => {
				if (line.includes("Could not finalize run")) failedWriteLogged.resolve()
			}
			const completeSpy = vi
				.spyOn(ScheduledTaskStore.prototype, "completeRun")
				.mockRejectedValueOnce(new Error("First terminal write failure"))
				.mockRejectedValueOnce(new Error("Second terminal write failure"))

			provider.emit(event, alphaTask.taskId)
			await failedWriteLogged.promise
			await advanceTick()
			expect(completeSpy).toHaveBeenCalledTimes(2)
			expect(service.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe("running")
			await advanceTick()

			const reloaded = new ScheduledTaskStore(tmpDir)
			await reloaded.initialize()
			expect(reloaded.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe(expectedStatus)
			expect(completeSpy).toHaveBeenCalledTimes(3)
			expect(completeSpy.mock.calls.every(([terminalRun]) => terminalRun === completeSpy.mock.calls[0][0])).toBe(
				true,
			)
			expect(provider.createTask).toHaveBeenCalledOnce()
			expect(alphaTask.start).toHaveBeenCalledOnce()
		},
	)

	it("settles a pending completion before admitting the next scheduled occurrence", async () => {
		const schedule = await service.createTask(payload())
		const { alphaTask, run } = await launch(schedule.id)
		const completeSpy = vi
			.spyOn(ScheduledTaskStore.prototype, "completeRun")
			.mockRejectedValueOnce(new Error("Transient terminal write failure"))
		await terminal(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)
		const editor = new ScheduledTaskStore(tmpDir)
		await editor.initialize()
		await editor.upsertTask({ ...schedule, nextRunAt: Date.now() - 1 })
		const nextStarted = deferred<AlphaTask>()
		onStart = nextStarted.resolve

		await advanceTick()
		const nextTask = await nextStarted.promise
		expect(completeSpy).toHaveBeenCalledTimes(2)
		expect(provider.createTask).toHaveBeenCalledTimes(2)
		expect(alphaTask.start).toHaveBeenCalledOnce()
		expect(nextTask.start).toHaveBeenCalledOnce()
		expect(service.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe("succeeded")
		expect(service.getState().runs.find((candidate) => candidate.alphaTaskId === nextTask.taskId)?.status).toBe(
			"running",
		)
		expect(service.getState().runs.some((candidate) => candidate.skipReason === "already_running")).toBe(false)
	})

	it("retries a rolled-back completion before concurrent manual requests claim another run", async () => {
		const schedule = await service.createTask(payload())
		const { alphaTask, run } = await launch(schedule.id)
		const complete = vi.spyOn(ScheduledTaskStore.prototype, "completeRun")
		vi.spyOn(jsonStorage, "safeWriteJson").mockRejectedValueOnce(new Error("Transient terminal write failure"))
		await terminal(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)
		const reader = new ScheduledTaskStore(tmpDir)
		await reader.initialize()
		expect(reader.getTask(schedule.id)?.lastRunStatus).toBe("running")
		expect(reader.getState().runs).toMatchObject([{ id: run.id, status: "running" }])

		const nextStarted = deferred<AlphaTask>()
		onStart = nextStarted.resolve
		await Promise.all([service.runNow(schedule.id), service.runNow(schedule.id)])
		expect(complete).toHaveBeenCalledTimes(2)
		const nextTask = await nextStarted.promise
		await reader.refresh()
		const runs = reader.getState().runs
		expect(runs).toHaveLength(3)
		expect(runs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: run.id, status: "succeeded" }),
				expect.objectContaining({ alphaTaskId: nextTask.taskId, status: "running" }),
				expect.objectContaining({ trigger: "manual", status: "skipped", skipReason: "already_running" }),
			]),
		)
		expect(provider.createTask).toHaveBeenCalledTimes(2)
	})

	it("skips a manual request while its previous Alpha task is still running", async () => {
		const schedule = await service.createTask(payload())
		const { run } = await launch(schedule.id)
		await service.runNow(schedule.id)

		const runs = service.getState().runs
		expect(runs).toHaveLength(2)
		expect(runs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: run.id, status: "running" }),
				expect.objectContaining({ trigger: "manual", status: "skipped", skipReason: "already_running" }),
			]),
		)
		expect(provider.createTask).toHaveBeenCalledOnce()
	})

	it("contains view and notification failures from a real terminal event after committing success", async () => {
		const schedule = await service.createTask(payload({ notificationPreference: "on_completion" }))
		const { alphaTask, run } = await launch(schedule.id)
		const notificationFailed = deferred()
		onLog = (line) => {
			if (line.includes("Could not notify completion")) notificationFailed.resolve()
		}
		const completeSpy = vi.spyOn(ScheduledTaskStore.prototype, "completeRun")
		provider.postMessageToWebview.mockRejectedValueOnce(new Error("View unavailable"))
		vi.spyOn(vscode.window, "showInformationMessage").mockRejectedValueOnce(new Error("Notification unavailable"))

		provider.emit(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)
		await notificationFailed.promise
		const reloaded = new ScheduledTaskStore(tmpDir)
		await reloaded.initialize()
		expect(reloaded.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe("succeeded")
		expect(output).toHaveBeenCalledWith(expect.stringContaining("Could not update scheduled task view"))
		expect(output).toHaveBeenCalledWith(expect.stringContaining("Could not notify completion"))
		provider.emit(AlphaCodeEventName.TaskAborted, alphaTask.taskId)
		await advanceTick()
		expect(completeSpy).toHaveBeenCalledOnce()
		expect(provider.createTask).toHaveBeenCalledOnce()
		expect(alphaTask.abortTask).not.toHaveBeenCalled()
	})

	it("notifies once per scheduled agent approval and opens the waiting agent for review", async () => {
		const schedule = await service.createTask(payload({ notificationPreference: "approval_required" }))
		const { alphaTask } = await launch(schedule.id)
		const other = await launch((await service.createTask(payload())).id)
		const warning = vi.spyOn(vscode.window, "showWarningMessage")
		const focus = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
		const interactive = () => provider.emit(AlphaCodeEventName.TaskInteractive, alphaTask.taskId)
		other.alphaTask.interactiveAsk = { ts: 1, type: "ask", ask: "command" }
		provider.emit(AlphaCodeEventName.TaskInteractive, other.alphaTask.taskId)
		alphaTask.interactiveAsk = { ts: 2, type: "ask", ask: "followup" }
		interactive()
		expect(warning).not.toHaveBeenCalled()

		const review = deferred<void>()
		warning.mockImplementationOnce(
			async <T extends string | vscode.MessageItem>(
				_message: string,
				...items: Array<T | vscode.MessageOptions>
			): Promise<T | undefined> => {
				await review.promise
				return items.find((item): item is T => item === "scheduledTasks:review")
			},
		)
		alphaTask.interactiveAsk = { ts: 3, type: "ask", ask: "command" }
		interactive()
		interactive()
		expect(warning).toHaveBeenCalledExactlyOnceWith("scheduledTasks:approvalRequired", "scheduledTasks:review")
		review.resolve()
		await vi.advanceTimersByTimeAsync(0)
		expect(focus).toHaveBeenCalledOnce()
		expect(provider.showTaskWithId).toHaveBeenCalledExactlyOnceWith(alphaTask.taskId)

		alphaTask.interactiveAsk = { ts: 4, type: "ask", ask: "tool" }
		interactive()
		expect(warning).toHaveBeenCalledTimes(2)
		await service.dispose()
		expect(provider.listenerCount(AlphaCodeEventName.TaskInteractive)).toBe(0)
	})

	it("ignores a stale approval review after sidebar focus", async () => {
		const schedule = await service.createTask(payload({ notificationPreference: "approval_required" }))
		const { alphaTask } = await launch(schedule.id)
		vi.spyOn(vscode.window, "showWarningMessage").mockImplementationOnce(
			async <T extends string | vscode.MessageItem>(
				_message: string,
				...items: Array<T | vscode.MessageOptions>
			): Promise<T | undefined> => items.find((item): item is T => item === "scheduledTasks:review"),
		)
		const focus = vi.spyOn(vscode.commands, "executeCommand").mockImplementationOnce(async () => {
			alphaTask.interactiveAsk = undefined
		})
		alphaTask.interactiveAsk = { ts: 1, type: "ask", ask: "use_mcp_server" }
		provider.emit(AlphaCodeEventName.TaskInteractive, alphaTask.taskId)
		await vi.advanceTimersByTimeAsync(0)
		expect(focus).toHaveBeenCalledOnce()
		expect(provider.showTaskWithId).not.toHaveBeenCalled()
	})

	it.each(terminalCases)("keeps approval-only notifications quiet after %s", async (event, expectedStatus) => {
		const schedule = await service.createTask(payload({ notificationPreference: "approval_required" }))
		const { alphaTask, run } = await launch(schedule.id)
		const warning = vi.spyOn(vscode.window, "showWarningMessage")
		const information = vi.spyOn(vscode.window, "showInformationMessage")
		const present = vi.spyOn(
			service as unknown as {
				presentRunCompletion(task: ScheduledTask, run: ScheduledTaskRun): Promise<void>
			},
			"presentRunCompletion",
		)

		await terminal(event, alphaTask.taskId)
		await present.mock.results[0].value
		expect(service.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe(expectedStatus)
		expect(warning).not.toHaveBeenCalled()
		expect(information).not.toHaveBeenCalled()
	})

	it.each(["toast", "focus", "active"] as const)(
		"handles completion Review while %s is pending",
		async (disposeWhile) => {
			const schedule = await service.createTask(payload({ notificationPreference: "on_completion" }))
			const { alphaTask, run } = await launch(schedule.id)
			const toastOpened = deferred()
			const review = deferred<boolean>()
			const focusStarted = deferred()
			const finishFocus = deferred()
			vi.spyOn(vscode.window, "showInformationMessage").mockImplementationOnce(
				async <T extends string | vscode.MessageItem>(
					_message: string,
					...items: Array<T | vscode.MessageOptions>
				): Promise<T | undefined> => {
					toastOpened.resolve()
					return (await review.promise) ? items.find((item): item is T => item === "Review") : undefined
				},
			)
			const focus = vi.spyOn(vscode.commands, "executeCommand").mockImplementationOnce(async () => {
				focusStarted.resolve()
				await finishFocus.promise
			})
			const present = vi.spyOn(
				service as unknown as {
					presentRunCompletion(task: ScheduledTask, run: ScheduledTaskRun): Promise<void>
				},
				"presentRunCompletion",
			)
			await terminal(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)
			try {
				await toastOpened.promise
				if (disposeWhile === "toast") await service.dispose()
				review.resolve(true)
				if (disposeWhile === "focus") {
					await focusStarted.promise
					await service.dispose()
				}
				finishFocus.resolve()
				await present.mock.results[0].value
				expect(focus).toHaveBeenCalledTimes(disposeWhile === "toast" ? 0 : 1)
				const reviewActions = provider.postMessageToWebview.mock.calls
					.map(([message]) => message)
					.filter((message) => message.type === "action")
				expect(reviewActions).toHaveLength(disposeWhile === "active" ? 1 : 0)
				if (disposeWhile === "active") {
					expect(reviewActions[0]).toMatchObject({
						action: "switchTab",
						tab: "scheduledTasks",
						values: { scheduledTaskId: schedule.id, scheduledTaskRunId: run.id },
					})
				}
			} finally {
				review.resolve(false)
				finishFocus.resolve()
				await present.mock.results[0]?.value
			}
		},
	)

	it("admits the next due occurrence while a retried completion notification remains open", async () => {
		const schedule = await service.createTask(payload({ notificationPreference: "on_completion" }))
		const { alphaTask } = await launch(schedule.id)
		vi.spyOn(ScheduledTaskStore.prototype, "completeRun").mockRejectedValueOnce(new Error("Terminal write failure"))
		await terminal(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)
		const editor = new ScheduledTaskStore(tmpDir)
		await editor.initialize()
		await editor.upsertTask({ ...schedule, nextRunAt: Date.now() - 1 })
		// Completion reloads the edited task under the real transaction lock.
		// A resolved refresh then isolates the tick's promise ordering from I/O.
		vi.spyOn(ScheduledTaskStore.prototype, "refresh").mockResolvedValue(false)
		const claim = vi.spyOn(ScheduledTaskStore.prototype, "claimRun")
		const notificationEntered = deferred()
		const releaseNotification = deferred<undefined>()
		vi.spyOn(vscode.window, "showInformationMessage").mockImplementationOnce(() => {
			notificationEntered.resolve()
			return releaseNotification.promise
		})
		const nextStarted = deferred<AlphaTask>()
		onStart = nextStarted.resolve
		const runningTick = advanceTick()
		try {
			await notificationEntered.promise
			await vi.advanceTimersByTimeAsync(0)
			expect(claim).toHaveBeenCalledOnce()
		} finally {
			releaseNotification.resolve(undefined)
			await runningTick
			await nextStarted.promise
		}
	})

	it("settles cancellation while the agent launch record is being saved and allows another run", async () => {
		const schedule = await service.createTask(payload())
		const writing = deferred()
		const release = deferred()
		const upsert = ScheduledTaskStore.prototype.upsertRun
		vi.spyOn(ScheduledTaskStore.prototype, "upsertRun").mockImplementationOnce(async function (
			this: ScheduledTaskStore,
			run,
		) {
			const state = await upsert.call(this, run)
			writing.resolve()
			await release.promise
			return state
		})
		const processQueue = vi.spyOn(service as unknown as { processQueue: () => Promise<void> }, "processQueue")
		await service.runNow(schedule.id)
		await writing.promise
		const alphaTask = await provider.createTask.mock.results[0].value
		try {
			await alphaTask.abortTask()
			await terminal(AlphaCodeEventName.TaskAborted, alphaTask.taskId)
		} finally {
			release.resolve()
			await processQueue.mock.results[0].value
		}
		expect(alphaTask.start).not.toHaveBeenCalled()
		const reloaded = new ScheduledTaskStore(tmpDir)
		await reloaded.initialize()
		expect(reloaded.getRunsForTask(schedule.id)).toMatchObject([
			{ status: "canceled", alphaTaskId: alphaTask.taskId },
		])
		const next = await launch(schedule.id)
		expect(next.alphaTask.taskId).not.toBe(alphaTask.taskId)
	})

	it.each(["profile", "reasoning", "launch"] as const)(
		"fails a scheduled agent whose captured workspace closes during %s admission",
		async (stage) => {
			const otherWorkspace = path.join(tmpDir, "other-workspace")
			const otherRoot = { uri: vscode.Uri.file(otherWorkspace) }
			Object.assign(vscode.workspace, {
				workspaceFolders: [otherRoot, { uri: vscode.Uri.file(workspace) }],
			})
			const task = await service.createTask(payload())
			const entered = deferred()
			const proceed = deferred()
			const hold = async () => {
				entered.resolve()
				await proceed.promise
				return undefined
			}
			const removeTask = provider.removeTaskFromStack.getMockImplementation()!
			provider.removeTaskFromStack.mockImplementationOnce(async (options) => {
				await removeTask(options)
				await terminal(AlphaCodeEventName.TaskAborted, options.taskId)
			})
			if (stage === "profile") {
				provider.providerSettingsManager.getProfile.mockImplementationOnce(async () => {
					await hold()
					return profile
				})
			} else if (stage === "reasoning") {
				const createTask = provider.createTask.getMockImplementation()!
				provider.createTask.mockImplementationOnce(async () => {
					const alphaTask = await createTask()
					alphaTask.prepareReasoningForAdmission.mockImplementationOnce(hold)
					return alphaTask
				})
			} else {
				const upsertRun = ScheduledTaskStore.prototype.upsertRun
				vi.spyOn(ScheduledTaskStore.prototype, "upsertRun").mockImplementationOnce(async function (
					this: ScheduledTaskStore,
					run,
				) {
					const state = await upsertRun.call(this, run)
					await hold()
					return state
				})
			}
			const processQueue = vi.spyOn(service as unknown as { processQueue: () => Promise<void> }, "processQueue")
			try {
				await service.runNow(task.id)
				await entered.promise
				await service.updateTask(task.id, { workspace: otherWorkspace })
				Object.assign(vscode.workspace, { workspaceFolders: [otherRoot] })
			} finally {
				proceed.resolve()
				await processQueue.mock.results[0]?.value
			}

			const alphaTask = await provider.createTask.mock.results[0]?.value
			if (stage === "profile") {
				expect(provider.createTask).not.toHaveBeenCalled()
			} else {
				expect(alphaTask?.start).not.toHaveBeenCalled()
				expect(provider.removeTaskFromStack).toHaveBeenCalledWith(
					expect.objectContaining({ taskId: alphaTask?.taskId }),
				)
			}
			const reloaded = new ScheduledTaskStore(tmpDir)
			await reloaded.initialize()
			expect(reloaded.getRunsForTask(task.id)).toMatchObject([
				{ status: "failed", workspace, error: "scheduledTasks:workspaceInvalid" },
			])
			expect(reloaded.getTask(task.id)).toMatchObject({ workspace: otherWorkspace, lastRunStatus: "failed" })
		},
	)

	it("fails a queued agent when its workspace closes during initial status projection", async () => {
		const task = await service.createTask(payload())
		const entered = deferred()
		const proceed = deferred()
		const projectRunStatus = ScheduledTaskStore.prototype.projectRunStatus
		vi.spyOn(ScheduledTaskStore.prototype, "projectRunStatus").mockImplementationOnce(async function (
			this: ScheduledTaskStore,
			...args
		) {
			entered.resolve()
			await proceed.promise
			return projectRunStatus.apply(this, args)
		})
		const processQueue = vi.spyOn(service as unknown as { processQueue: () => Promise<void> }, "processQueue")
		try {
			await service.runNow(task.id)
			await entered.promise
			Object.assign(vscode.workspace, { workspaceFolders: [] })
		} finally {
			proceed.resolve()
			await processQueue.mock.results[0]?.value
		}

		expect(provider.providerSettingsManager.getProfile).not.toHaveBeenCalled()
		expect(provider.createTask).not.toHaveBeenCalled()
		const reloaded = new ScheduledTaskStore(tmpDir)
		await reloaded.initialize()
		expect(reloaded.getRunsForTask(task.id)).toMatchObject([
			{ status: "failed", workspace, error: "scheduledTasks:workspaceInvalid" },
		])
		expect(reloaded.getTask(task.id)?.lastRunStatus).toBe("failed")
	})

	it.each(["queued", "waiting_for_approval"] as const)(
		"settles a %s command after its captured workspace closes",
		async (status) => {
			const otherWorkspace = path.join(tmpDir, "other-workspace")
			const originalRoot = { uri: vscode.Uri.file(workspace) }
			const otherRoot = { uri: vscode.Uri.file(otherWorkspace) }
			Object.assign(vscode.workspace, { workspaceFolders: [originalRoot, otherRoot] })
			const execution = { type: "command", command: "echo scheduled" } as const
			const task = await service.createTask(
				payload({ execution, autoApproval: { approvalMode: status === "queued" ? "bypass" : "ask" } }),
			)
			const blocker = deferred<{ stdout: string; stderr: string }>()
			const blockerStarted = deferred()
			const approval = holdCommandApproval()
			const processQueue = vi.spyOn(service as unknown as { processQueue: () => Promise<void> }, "processQueue")
			try {
				if (status === "queued") {
					const first = await service.createTask(
						payload({
							workspace: otherWorkspace,
							execution: { ...execution, command: "echo blocker" },
							autoApproval: { approvalMode: "bypass" },
						}),
					)
					commandRunner.mockImplementationOnce(() => {
						blockerStarted.resolve()
						return blocker.promise
					})
					await service.runNow(first.id)
					await blockerStarted.promise
				}
				await service.runNow(task.id)
				if (status === "waiting_for_approval") await approval.entered.promise
				const run = service.getState().runs.find((candidate) => candidate.taskId === task.id)
				expect(run?.status).toBe(status)
				// Keep the queued schedule visible through its new workspace. Keep the waiting
				// schedule hidden to verify that it can still record a terminal result.
				if (status === "queued") await service.updateTask(task.id, { workspace: otherWorkspace })
				Object.assign(vscode.workspace, { workspaceFolders: [otherRoot] })
			} finally {
				blocker.resolve({ stdout: "", stderr: "" })
				approval.approved.resolve(true)
				await Promise.all(
					[...processQueue.mock.results, ...approval.continuation.mock.results].map(({ value }) => value),
				)
			}
			const reloaded = new ScheduledTaskStore(tmpDir)
			await reloaded.initialize()
			expect(reloaded.getRunsForTask(task.id)).toMatchObject([
				{ status: "failed", workspace, error: "scheduledTasks:workspaceInvalid" },
			])
			expect(commandRunner.mock.calls.map(([command]) => command)).toEqual(
				status === "queued" ? ["echo blocker"] : [],
			)
		},
	)

	it("enforces a deny rule added while command approval is pending", async () => {
		const execution = { type: "command", command: "echo scheduled" } as const
		const task = await service.createTask(payload({ execution, autoApproval: { approvalMode: "ask" } }))
		const approval = holdCommandApproval()
		try {
			await service.runNow(task.id)
			await approval.entered.promise
			provider.getState.mockResolvedValue({
				approvalMode: "bypass",
				allowedCommands: [],
				deniedCommands: ["echo"],
			})
		} finally {
			approval.approved.resolve(true)
			await approval.continuation.mock.results[0]?.value
		}
		expect(service.getState().runs).toMatchObject([
			{ status: "failed", error: "Command is blocked by an explicit deny rule." },
		])
		expect(commandRunner).not.toHaveBeenCalled()
	})

	it("persists cancellation of a pending approval before releasing the owner", async () => {
		const task = await service.createTask(
			payload({
				execution: { type: "command", command: "echo scheduled" },
				autoApproval: { approvalMode: "ask" },
			}),
		)
		const approval = holdCommandApproval()
		const writing = deferred()
		const releaseWrite = deferred()
		const completeRun = ScheduledTaskStore.prototype.completeRun
		vi.spyOn(ScheduledTaskStore.prototype, "completeRun").mockImplementationOnce(async function (
			this: ScheduledTaskStore,
			run,
		) {
			writing.resolve()
			await releaseWrite.promise
			return completeRun.call(this, run)
		})
		await service.runNow(task.id)
		await approval.entered.promise
		const disposal = service.dispose()
		try {
			const first = await Promise.race([writing.promise.then(() => "writing"), disposal.then(() => "disposed")])
			expect(first).toBe("writing")
			expect(leaseReleases.size).toBe(0)
			releaseWrite.resolve()
			await disposal
			expect(leaseReleases.size).toBe(1)
			const reloaded = new ScheduledTaskStore(tmpDir)
			await reloaded.initialize()
			expect(reloaded.getRunsForTask(task.id)).toMatchObject([{ status: "canceled" }])
		} finally {
			releaseWrite.resolve()
			approval.approved.resolve(true)
			await Promise.all([disposal, approval.continuation.mock.results[0]?.value])
		}
		expect(commandRunner).not.toHaveBeenCalled()
	})

	it.each(["ask", "bypass"] as const)("cancels a %s command while checking approval policy", async (approvalMode) => {
		const task = await service.createTask(
			payload({ execution: { type: "command", command: "echo scheduled" }, autoApproval: { approvalMode } }),
		)
		const checking = deferred()
		const policy = deferred()
		const warning = vi.spyOn(vscode.window, "showWarningMessage")
		provider.getState.mockImplementationOnce(async () => {
			checking.resolve()
			await policy.promise
			return { approvalMode: "bypass", allowedCommands: [], deniedCommands: [] }
		})
		await service.runNow(task.id)
		await checking.promise
		const disposal = service.dispose()
		policy.resolve()
		await disposal
		expect(service.getState().runs).toMatchObject([{ taskId: task.id, status: "canceled" }])
		expect(warning).not.toHaveBeenCalled()
		expect(commandRunner).not.toHaveBeenCalled()
	})

	it("joins an accepted approval's status write before completing shutdown", async () => {
		const task = await service.createTask(
			payload({
				execution: { type: "command", command: "echo scheduled" },
				autoApproval: { approvalMode: "ask" },
			}),
		)
		const approval = holdCommandApproval()
		const projecting = deferred()
		const releaseProjection = deferred()
		const projectRunStatus = ScheduledTaskStore.prototype.projectRunStatus
		vi.spyOn(ScheduledTaskStore.prototype, "projectRunStatus").mockImplementation(async function (
			this: ScheduledTaskStore,
			run,
			expectedStatus,
		) {
			if (expectedStatus === "waiting_for_approval") {
				projecting.resolve()
				await releaseProjection.promise
			}
			return projectRunStatus.call(this, run, expectedStatus)
		})
		await service.runNow(task.id)
		await approval.entered.promise
		approval.approved.resolve(true)
		await projecting.promise
		const disposal = service.dispose()
		try {
			expect(leaseReleases.size).toBe(0)
		} finally {
			releaseProjection.resolve()
			await Promise.all([disposal, approval.continuation.mock.results[0]?.value])
		}
		const reloaded = new ScheduledTaskStore(tmpDir)
		await reloaded.initialize()
		expect(reloaded.getRunsForTask(task.id)).toMatchObject([{ status: "canceled" }])
		expect(commandRunner).not.toHaveBeenCalled()
	})

	it("serializes confirmed commands while allowing both prompts to open", async () => {
		const first = await service.createTask(
			payload({ execution: { type: "command", command: "echo first" }, autoApproval: { approvalMode: "ask" } }),
		)
		const second = await service.createTask(
			payload({ execution: { type: "command", command: "echo second" }, autoApproval: { approvalMode: "ask" } }),
		)
		const firstApproval = holdCommandApproval()
		const firstStarted = deferred()
		const finishFirst = deferred()
		commandRunner.mockImplementationOnce(async () => {
			firstStarted.resolve()
			await finishFirst.promise
			return { stdout: "first", stderr: "" }
		})
		await service.runNow(first.id)
		await firstApproval.entered.promise
		const secondApproval = holdCommandApproval()
		await service.runNow(second.id)
		await secondApproval.entered.promise
		firstApproval.approved.resolve(true)
		await firstStarted.promise

		const secondAdmission = deferred()
		const queueOwner = service as unknown as { processQueue: () => Promise<void> }
		const processQueue = queueOwner.processQueue.bind(service)
		vi.spyOn(queueOwner, "processQueue").mockImplementation(() => {
			secondAdmission.resolve()
			return processQueue()
		})
		const projectRunStatus = ScheduledTaskStore.prototype.projectRunStatus
		vi.spyOn(ScheduledTaskStore.prototype, "projectRunStatus").mockImplementation(async function (
			this: ScheduledTaskStore,
			run,
			expectedStatus,
		) {
			const projected = await projectRunStatus.call(this, run, expectedStatus)
			if (run.taskId === second.id) secondAdmission.resolve()
			return projected
		})
		try {
			secondApproval.approved.resolve(true)
			await secondAdmission.promise
			expect(commandRunner.mock.calls.map(([command]) => command)).toEqual(["echo first"])
			expect(service.getState().runs.find((run) => run.taskId === second.id)?.status).toBe("waiting_for_approval")
		} finally {
			finishFirst.resolve()
			await Promise.all(firstApproval.continuation.mock.results.map(({ value }) => value))
		}
		expect(commandRunner.mock.calls.map(([command]) => command)).toEqual(["echo first", "echo second"])
		expect(service.getState().runs.map((run) => run.status)).toEqual(["succeeded", "succeeded"])
	})

	it("keeps command success when its completion notification rejects", async () => {
		const schedule = await service.createTask(
			payload({
				execution: { type: "command", command: "node --version" },
				autoApproval: { approvalMode: "bypass" },
				notificationPreference: "on_completion",
			}),
		)
		const notificationFailed = deferred()
		onLog = (line) => {
			if (line.includes("Could not notify completion")) notificationFailed.resolve()
		}
		const completeSpy = vi.spyOn(ScheduledTaskStore.prototype, "completeRun")
		vi.spyOn(vscode.window, "showInformationMessage").mockRejectedValueOnce(new Error("Notification unavailable"))

		await service.runNow(schedule.id)
		await notificationFailed.promise
		expect(service.getState().runs).toEqual([
			expect.objectContaining({ status: "succeeded", exitCode: 0, output: "command completed" }),
		])
		expect(completeSpy).toHaveBeenCalledOnce()
		expect(commandRunner).toHaveBeenCalledOnce()
		expect(provider.createTask).not.toHaveBeenCalled()
		await advanceTick()
		expect(completeSpy).toHaveBeenCalledOnce()
	})

	it("retries a command terminal write without executing the command again", async () => {
		const schedule = await service.createTask(
			payload({
				execution: { type: "command", command: "node --version" },
				autoApproval: { approvalMode: "bypass" },
			}),
		)
		const failedWriteLogged = deferred()
		onLog = (line) => {
			if (line.includes("Could not finalize run")) failedWriteLogged.resolve()
		}
		const completeSpy = vi
			.spyOn(ScheduledTaskStore.prototype, "completeRun")
			.mockRejectedValueOnce(new Error("Transient command terminal write failure"))

		await service.runNow(schedule.id)
		await failedWriteLogged.promise
		await advanceTick()

		expect(service.getState().runs).toEqual([
			expect.objectContaining({ status: "succeeded", exitCode: 0, output: "command completed" }),
		])
		expect(commandRunner).toHaveBeenCalledOnce()
		expect(completeSpy).toHaveBeenCalledTimes(2)
		expect(completeSpy.mock.calls[1][0]).toBe(completeSpy.mock.calls[0][0])
	})

	it("attempts a late command-abort write after disposal without retaining a failed retry", async () => {
		const schedule = await service.createTask(
			payload({
				execution: { type: "command", command: "node --version" },
				autoApproval: { approvalMode: "bypass" },
			}),
		)
		const executing = deferred()
		commandRunner.mockImplementationOnce(
			async (_command, { signal }) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("Command aborted during shutdown")), {
						once: true,
					})
					executing.resolve()
				}),
		)
		const processQueue = vi.spyOn(service as unknown as { processQueue: () => Promise<void> }, "processQueue")
		const completeSpy = vi
			.spyOn(ScheduledTaskStore.prototype, "completeRun")
			.mockRejectedValueOnce(new Error("Terminal write unavailable during shutdown"))

		await service.runNow(schedule.id)
		await executing.promise
		service.dispose()
		await processQueue.mock.results[0].value

		expect(completeSpy).toHaveBeenCalledOnce()
		expect(completeSpy.mock.calls[0][0]).toMatchObject({
			status: "failed",
			error: "Command aborted during shutdown",
		})
		expect((Reflect.get(service, "pendingRunCompletions") as Map<string, unknown>).size).toBe(0)
		expect((Reflect.get(service, "commandControllers") as Set<AbortController>).size).toBe(0)
		await vi.advanceTimersByTimeAsync(TICK_MS * 5)
		expect(completeSpy).toHaveBeenCalledOnce()
		expect(output).toHaveBeenCalledWith(expect.stringContaining("Could not finalize run"))
		expect(output.mock.calls.at(-1)?.[0]).not.toContain("will retry")
	})

	it("retains unverified command cleanup across initial and repeated disposal", async () => {
		const schedule = await service.createTask(
			payload({
				execution: { type: "command", command: "node --version" },
				autoApproval: { approvalMode: "bypass" },
			}),
		)
		const executing = deferred()
		const cleanupFailure = new ScheduledCommandCleanupError("Command process tree cleanup failed", {
			cause: new Error("Tree termination denied"),
		})
		commandRunner.mockImplementationOnce(
			async (_command, { signal }) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(cleanupFailure), { once: true })
					executing.resolve()
				}),
		)
		await service.runNow(schedule.id)
		await executing.promise

		await expect(service.dispose()).rejects.toMatchObject({ errors: [cleanupFailure] })
		expect(leaseReleases.size).toBe(0)
		expect(service.getState().runs[0].status).toBe("failed")
		await expect(service.dispose()).rejects.toMatchObject({ errors: [cleanupFailure] })
		expect(leaseReleases.size).toBe(0)
		expect(commandRunner).toHaveBeenCalledOnce()
	})

	it.each([
		Object.assign(new Error("Command failed (exit code 17)"), { code: 17 }),
		new Error("Command aborted during shutdown; timed out waiting for the scheduled command process to close"),
	])("settles ordinary command failure ownership during disposal: %s", async (failure) => {
		const schedule = await service.createTask(
			payload({
				execution: { type: "command", command: "node --version" },
				autoApproval: { approvalMode: "bypass" },
			}),
		)
		const executing = deferred()
		commandRunner.mockImplementationOnce(
			async (_command, { signal }) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(failure), { once: true })
					executing.resolve()
				}),
		)
		await service.runNow(schedule.id)
		await executing.promise

		await service.dispose()
		expect(leaseReleases.size).toBe(1)
		expect(service.getState().runs[0].status).toBe("failed")
		expect((Reflect.get(service, "commandCompletions") as Map<AbortController, Promise<void>>).size).toBe(0)
	})

	it("retains the owner through command cleanup and its terminal write when disposal repeats", async () => {
		const schedule = await service.createTask(
			payload({
				execution: { type: "command", command: "node --version" },
				autoApproval: { approvalMode: "bypass" },
			}),
		)
		const executing = deferred()
		const aborted = deferred()
		const cleanup = deferred()
		const writing = deferred()
		const releaseWrite = deferred()
		commandRunner.mockImplementationOnce(async (_command, { signal }) => {
			signal.addEventListener("abort", () => aborted.resolve(), { once: true })
			executing.resolve()
			await cleanup.promise
			throw new Error("Command aborted during shutdown")
		})
		const completeRun = ScheduledTaskStore.prototype.completeRun
		vi.spyOn(ScheduledTaskStore.prototype, "completeRun").mockImplementationOnce(async function (
			this: ScheduledTaskStore,
			run,
		) {
			writing.resolve()
			await releaseWrite.promise
			return completeRun.call(this, run)
		})
		const processQueue = vi.spyOn(service as unknown as { processQueue: () => Promise<void> }, "processQueue")
		await service.runNow(schedule.id)
		await executing.promise
		try {
			service.dispose()
			service.dispose()
			await aborted.promise
			expect(leaseReleases.size).toBe(0)
			expect((Reflect.get(service, "commandControllers") as Set<AbortController>).size).toBe(1)
			cleanup.resolve()
			await writing.promise
			expect(leaseReleases.size).toBe(0)
			expect(service.getState().runs[0].status).toBe("running")
			releaseWrite.resolve()
			await processQueue.mock.results[0].value
			await service.dispose()
			expect(leaseReleases.size).toBe(1)
			expect(service.getState().runs[0].status).toBe("failed")
			expect((Reflect.get(service, "commandControllers") as Set<AbortController>).size).toBe(0)
		} finally {
			cleanup.resolve()
			releaseWrite.resolve()
			await processQueue.mock.results[0].value
		}
	})

	it("retains the owner through Alpha tree cleanup and its terminal write when disposal repeats", async () => {
		const schedule = await service.createTask(payload())
		const { alphaTask } = await launch(schedule.id)
		const closing = deferred()
		const releaseClose = deferred()
		const writing = deferred()
		const releaseWrite = deferred()
		provider.removeTaskFromStack.mockImplementationOnce(async () => {
			closing.resolve()
			await releaseClose.promise
		})
		const completeRun = ScheduledTaskStore.prototype.completeRun
		vi.spyOn(ScheduledTaskStore.prototype, "completeRun").mockImplementationOnce(async function (
			this: ScheduledTaskStore,
			run,
		) {
			writing.resolve()
			await releaseWrite.promise
			return completeRun.call(this, run)
		})
		try {
			const disposal = service.dispose()
			expect(service.dispose()).toBe(disposal)
			expect(provider.removeTaskFromStack).toHaveBeenCalledExactlyOnceWith({
				taskId: alphaTask.taskId,
				requireAbortSuccess: true,
			})
			await closing.promise
			expect(leaseReleases.size).toBe(0)
			expect(service.getState().runs[0].status).toBe("running")
			releaseClose.resolve()
			await writing.promise
			expect(leaseReleases.size).toBe(0)
			releaseWrite.resolve()
			await disposal
			expect(leaseReleases.size).toBe(1)
			expect(service.getState().runs[0].status).toBe("failed")
			expect(alphaTask.abortTask).not.toHaveBeenCalled()
		} finally {
			releaseClose.resolve()
			releaseWrite.resolve()
			await service.dispose()
		}
	})

	it("retains the owner and reports failed Alpha tree cleanup without an unhandled rejection", async () => {
		const schedule = await service.createTask(payload())
		const { alphaTask } = await launch(schedule.id)
		const failure = new Error("Managed child process cleanup failed")
		provider.removeTaskFromStack.mockRejectedValueOnce(failure)

		const disposal = service.dispose()
		expect(service.dispose()).toBe(disposal)
		expect(provider.removeTaskFromStack).toHaveBeenCalledExactlyOnceWith({
			taskId: alphaTask.taskId,
			requireAbortSuccess: true,
		})
		await expect(disposal).rejects.toThrow("cleanup failed")
		expect(leaseReleases.size).toBe(0)
		expect(service.getState().runs[0].status).toBe("running")
		expect(output).toHaveBeenCalledWith(expect.stringContaining("Could not stop scheduled task service"))
	})

	it("retries failed Alpha tree cleanup only on a later explicit disposal", async () => {
		const schedule = await service.createTask(payload())
		await launch(schedule.id)
		provider.removeTaskFromStack.mockRejectedValueOnce(new Error("Transient process cleanup failure"))

		const failed = service.dispose()
		await expect(failed).rejects.toThrow("cleanup failed")
		expect(leaseReleases.size).toBe(0)
		expect(provider.removeTaskFromStack).toHaveBeenCalledOnce()
		const retried = service.dispose()
		expect(retried).not.toBe(failed)
		await retried
		expect(provider.removeTaskFromStack).toHaveBeenCalledTimes(2)
		expect(leaseReleases.size).toBe(1)
		expect(service.getState().runs[0].status).toBe("failed")
		expect(service.dispose()).toBe(retried)
	})

	it("keeps successful Alpha branches settled when retrying another branch's disposal", async () => {
		const firstSchedule = await service.createTask(payload({ name: "First scheduled task" }))
		const secondSchedule = await service.createTask(payload({ name: "Second scheduled task" }))
		const first = await launch(firstSchedule.id)
		const second = await launch(secondSchedule.id)
		provider.removeTaskFromStack
			.mockRejectedValueOnce(new Error("First branch cleanup failed"))
			.mockResolvedValueOnce(undefined)

		await expect(service.dispose()).rejects.toThrow("cleanup failed")
		expect(provider.removeTaskFromStack.mock.calls).toEqual([
			[{ taskId: first.alphaTask.taskId, requireAbortSuccess: true }],
			[{ taskId: second.alphaTask.taskId, requireAbortSuccess: true }],
		])
		await service.dispose()
		expect(provider.removeTaskFromStack.mock.calls).toEqual([
			[{ taskId: first.alphaTask.taskId, requireAbortSuccess: true }],
			[{ taskId: second.alphaTask.taskId, requireAbortSuccess: true }],
			[{ taskId: first.alphaTask.taskId, requireAbortSuccess: true }],
		])
		expect(leaseReleases.size).toBe(1)
		expect(service.getState().runs.every((run) => run.status === "failed")).toBe(true)
	})

	it("retries a failed disposal terminal write without stopping the Alpha tree again", async () => {
		const schedule = await service.createTask(payload())
		await launch(schedule.id)
		const completeSpy = vi
			.spyOn(ScheduledTaskStore.prototype, "completeRun")
			.mockRejectedValueOnce(new Error("Transient shutdown persistence failure"))

		await expect(service.dispose()).rejects.toThrow("cleanup failed")
		expect(leaseReleases.size).toBe(0)
		expect(provider.removeTaskFromStack).toHaveBeenCalledOnce()
		expect(completeSpy).toHaveBeenCalledOnce()
		await service.dispose()
		expect(provider.removeTaskFromStack).toHaveBeenCalledOnce()
		expect(completeSpy).toHaveBeenCalledTimes(2)
		expect(completeSpy.mock.calls[1][0]).toBe(completeSpy.mock.calls[0][0])
		expect(leaseReleases.size).toBe(1)
		expect(service.getState().runs[0].status).toBe("failed")
	})

	it("joins an Alpha task admitted during disposal before releasing the owner", async () => {
		const schedule = await service.createTask(payload())
		const creating = deferred()
		const releaseCreation = deferred<AlphaTask>()
		const closing = deferred()
		const releaseClose = deferred()
		const alphaTask = makeAlphaTask("admitting-during-disposal", () => {})
		provider.createTask.mockImplementationOnce(async () => {
			creating.resolve()
			return releaseCreation.promise
		})
		provider.removeTaskFromStack.mockImplementationOnce(async () => {
			closing.resolve()
			await releaseClose.promise
		})
		await service.runNow(schedule.id)
		await creating.promise
		const disposal = service.dispose()
		try {
			expect(leaseReleases.size).toBe(0)
			expect(provider.removeTaskFromStack).not.toHaveBeenCalled()
			releaseCreation.resolve(alphaTask)
			await closing.promise
			expect(leaseReleases.size).toBe(0)
			expect(alphaTask.start).not.toHaveBeenCalled()
			releaseClose.resolve()
			await disposal
			expect(provider.removeTaskFromStack).toHaveBeenCalledExactlyOnceWith({
				taskId: alphaTask.taskId,
				requireAbortSuccess: true,
			})
			expect(leaseReleases.size).toBe(1)
			expect(service.getState().runs[0].status).toBe("failed")
		} finally {
			releaseCreation.resolve(alphaTask)
			releaseClose.resolve()
			await disposal
		}
	})

	it("stops an admission waiting for its profile before creating another Alpha task", async () => {
		const schedule = await service.createTask(payload())
		const loading = deferred()
		const releaseProfile = deferred<typeof profile>()
		provider.providerSettingsManager.getProfile.mockImplementationOnce(async () => {
			loading.resolve()
			return releaseProfile.promise
		})
		await service.runNow(schedule.id)
		await loading.promise
		const disposal = service.dispose()
		try {
			expect(leaseReleases.size).toBe(0)
			releaseProfile.resolve(profile)
			await disposal
			expect(provider.createTask).not.toHaveBeenCalled()
			expect(leaseReleases.size).toBe(1)
			expect(service.getState().runs[0].status).toBe("failed")
		} finally {
			releaseProfile.resolve(profile)
			await disposal
		}
	})

	it("stops retry timers and detaches listeners when disposed with a pending terminal intent", async () => {
		const schedule = await service.createTask(payload())
		const { alphaTask } = await launch(schedule.id)
		const completeSpy = vi
			.spyOn(ScheduledTaskStore.prototype, "completeRun")
			.mockRejectedValueOnce(new Error("Transient terminal write failure"))
		await terminal(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)

		service.dispose()
		await vi.advanceTimersByTimeAsync(TICK_MS * 5)
		expect(tick).not.toHaveBeenCalled()
		expect(completeSpy).toHaveBeenCalledOnce()
		expect(alphaTask.abortTask).not.toHaveBeenCalled()
		expect(provider.listenerCount(AlphaCodeEventName.TaskCompleted)).toBe(0)
		expect(provider.listenerCount(AlphaCodeEventName.TaskAborted)).toBe(0)
	})

	it("joins an already-admitted terminal write after disposal without presenting notifications", async () => {
		const schedule = await service.createTask(payload({ notificationPreference: "on_completion" }))
		const { alphaTask, run } = await launch(schedule.id)
		const writing = deferred()
		const releaseWrite = deferred()
		const completeRun = ScheduledTaskStore.prototype.completeRun
		vi.spyOn(ScheduledTaskStore.prototype, "completeRun").mockImplementationOnce(async function (
			this: ScheduledTaskStore,
			terminalRun,
		) {
			writing.resolve()
			await releaseWrite.promise
			return completeRun.call(this, terminalRun)
		})
		const showInformation = vi.spyOn(vscode.window, "showInformationMessage")
		const completion = terminal(AlphaCodeEventName.TaskCompleted, alphaTask.taskId)
		try {
			await writing.promise
			const messageCount = provider.postMessageToWebview.mock.calls.length
			service.dispose()
			expect(leaseReleases.size).toBe(0)
			releaseWrite.resolve()
			await completion
			await service.dispose()

			expect(service.getState().runs.find((candidate) => candidate.id === run.id)?.status).toBe("succeeded")
			expect(leaseReleases.size).toBe(1)
			expect(provider.postMessageToWebview).toHaveBeenCalledTimes(messageCount + 1)
			expect(showInformation).not.toHaveBeenCalled()
			expect(alphaTask.abortTask).not.toHaveBeenCalled()
		} finally {
			releaseWrite.resolve()
			await completion
		}
	})
})
