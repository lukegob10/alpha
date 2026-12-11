import { EventEmitter } from "events"
import * as vscode from "vscode"
import { AlphaCodeEventName, scheduledTaskSchema, type CreateScheduledTaskPayload } from "@alpha-code/types"

import type { AlphaProvider } from "../../../core/webview/AlphaProvider"
import { ScheduledTaskService } from "../ScheduledTaskService"
import { ScheduledTaskStore } from "../ScheduledTaskStore"

function deferred<T = void>() {
	let resolve!: (value: T) => void
	let reject!: (error: Error) => void
	const promise = new Promise<T>((settle, fail) => {
		resolve = settle
		reject = fail
	})
	return { promise, resolve, reject }
}

describe("scheduled task service startup", () => {
	const payload: CreateScheduledTaskPayload = {
		name: "Review changes",
		prompt: "Review the workspace",
		apiConfig: { id: "saved-profile", name: "Background" },
		workspace: process.cwd(),
		schedule: { type: "once", startAt: Date.now() + 60_000, timezone: "UTC" },
		notificationPreference: "never",
	}

	function fixture() {
		const provider = Object.assign(new EventEmitter(), {
			postMessageToWebview: vi.fn(async () => undefined),
		})
		const service = new ScheduledTaskService(
			{ globalStorageUri: vscode.Uri.file(process.cwd()) } as vscode.ExtensionContext,
			provider as unknown as AlphaProvider,
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
		)
		const saved = scheduledTaskSchema.parse({
			...payload,
			id: "saved-schedule",
			enabled: true,
			permissions: {},
			createdAt: 1,
			updatedAt: 1,
		})
		const acquiring = deferred()
		const lease = deferred<() => Promise<void>>()
		const acquireLease = vi.spyOn(ScheduledTaskStore.prototype, "acquireOwnerLease").mockImplementation(() => {
			acquiring.resolve()
			return lease.promise
		})
		const stopWatching = vi.fn()
		const watch = vi.spyOn(ScheduledTaskStore.prototype, "watchChanges").mockResolvedValue(stopWatching)
		const claim = vi.spyOn(ScheduledTaskStore.prototype, "claimRun").mockResolvedValue(undefined)
		const create = vi.spyOn(ScheduledTaskStore.prototype, "createTask").mockResolvedValue(saved)
		vi.spyOn(ScheduledTaskStore.prototype, "initialize").mockResolvedValue(undefined)
		vi.spyOn(ScheduledTaskStore.prototype, "refresh").mockResolvedValue(false)
		vi.spyOn(ScheduledTaskStore.prototype, "getTask").mockReturnValue(saved)
		return { service, provider, saved, acquiring, lease, acquireLease, watch, claim, create }
	}

	afterEach(() => vi.restoreAllMocks())

	it("joins startup for manual run and creation until the owner lease and listeners are ready", async () => {
		const { service, provider, saved, acquiring, lease, acquireLease, claim, create } = fixture()
		const release = vi.fn(async () => undefined)
		const startup = service.initialize()
		await acquiring.promise
		const running = service.runNow(saved.id)
		const creating = service.createTask(payload)
		try {
			expect(service.initialize()).toBe(startup)
			expect(provider.listenerCount(AlphaCodeEventName.TaskCompleted)).toBe(0)
			expect(claim).not.toHaveBeenCalled()
			expect(create).not.toHaveBeenCalled()
			claim.mockImplementationOnce(async () => {
				expect(provider.listenerCount(AlphaCodeEventName.TaskCompleted)).toBe(1)
				expect(provider.listenerCount(AlphaCodeEventName.TaskAborted)).toBe(1)
				return undefined
			})
			lease.resolve(release)
			await Promise.all([startup, running, creating])
			expect(acquireLease).toHaveBeenCalledOnce()
			expect(claim).toHaveBeenCalledWith(saved.id, expect.any(Number), "manual", expect.any(Function))
			expect(create).toHaveBeenCalledOnce()
		} finally {
			lease.resolve(release)
			await service.dispose()
		}
	})

	it("reports lease failure to pending admission without claiming or creating a schedule", async () => {
		const { service, saved, acquiring, lease, watch, claim, create } = fixture()
		const startup = service.initialize()
		await acquiring.promise
		const running = service.runNow(saved.id)
		const creating = service.createTask(payload)
		const outcomes = Promise.allSettled([startup, running, creating])
		const error = new Error("Owner lease unavailable")
		lease.reject(error)
		try {
			expect(await outcomes).toEqual([
				{ status: "rejected", reason: error },
				{ status: "rejected", reason: error },
				{ status: "rejected", reason: error },
			])
			expect(watch).not.toHaveBeenCalled()
			expect(claim).not.toHaveBeenCalled()
			expect(create).not.toHaveBeenCalled()
		} finally {
			await service.dispose()
		}
	})

	it("joins a lease acquired after disposal begins and waits for its release", async () => {
		const { service, provider, saved, acquiring, lease, watch, claim } = fixture()
		const releasing = deferred()
		const releaseFinished = deferred()
		const release = vi.fn(() => {
			releasing.resolve()
			return releaseFinished.promise
		})
		const startup = service.initialize()
		await acquiring.promise
		const running = expect(service.runNow(saved.id)).rejects.toThrow("Scheduled task service is disposed")
		const disposed = vi.fn()
		const disposal = service.dispose().then(disposed)
		try {
			lease.resolve(release)
			await releasing.promise
			expect(disposed).not.toHaveBeenCalled()
			expect(provider.listenerCount(AlphaCodeEventName.TaskCompleted)).toBe(0)
			expect(watch).not.toHaveBeenCalled()
			expect(claim).not.toHaveBeenCalled()
			releaseFinished.resolve()
			await Promise.all([startup, running, disposal])
			expect(release).toHaveBeenCalledOnce()
			expect(disposed).toHaveBeenCalledOnce()
		} finally {
			lease.resolve(release)
			releaseFinished.resolve()
			await disposal
		}
	})

	it("releases its acquired lease when startup fails during recovery", async () => {
		const { service, provider, lease, claim } = fixture()
		const release = vi.fn(async () => undefined)
		const error = new Error("Recovery unavailable")
		vi.spyOn(ScheduledTaskStore.prototype, "getActiveRuns").mockImplementationOnce(() => {
			throw error
		})
		lease.resolve(release)
		await expect(service.initialize()).rejects.toBe(error)
		await service.dispose()
		expect(release).toHaveBeenCalledOnce()
		expect(provider.listenerCount(AlphaCodeEventName.TaskCompleted)).toBe(0)
		expect(claim).not.toHaveBeenCalled()
	})
})
