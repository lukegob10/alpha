import { afterEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import type { WebviewMessage } from "@alpha-code/types"

import { AlphaProvider } from "../AlphaProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"

const taskId = "checkpoint-task"
const payload = { ts: 42, commitHash: "checkpoint-hash", mode: "restore" } as const

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((settle) => {
		resolve = settle
	})
	return { promise, resolve }
}

function fixture(isInitialized = true) {
	const task = {
		taskId,
		isInitialized,
		historyHydrationReady: undefined as Promise<void> | undefined,
		abort: false,
		enableCheckpoints: true,
		checkpointService: { isInitialized: true },
		checkpointRestore: vi.fn(async () => true),
	}
	const historyItem = { id: taskId }
	const replacement = { ...task }
	const host = {
		cancelTask: vi.fn(async () => {
			task.abort = true
			return () => true
		}),
		getLiveTask: vi.fn(() => task),
		getCurrentTask: vi.fn(() => task),
		getTaskOwner: vi.fn(() => undefined),
		canAcceptTaskInput: vi.fn(() => true),
		getTaskWithId: vi.fn(async () => ({ historyItem })),
		getTaskNavigationGeneration: vi.fn(() => 0),
		createTaskWithHistoryItem: vi.fn(async () => {
			host.getLiveTask.mockReturnValue(replacement)
			return replacement
		}),
		runWorkspaceMutation: vi.fn(async (_task, _label, run: () => Promise<unknown>) => run()),
		log: vi.fn(),
	}
	return { task, historyItem, host, provider: host as unknown as AlphaProvider }
}

describe("direct webview checkpoint restore", () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it("does not cancel or restore a successor installed during the original cancellation", async () => {
		const { task, host, provider } = fixture()
		const cancellationStarted = deferred()
		const releaseCancellation = deferred()
		host.cancelTask.mockImplementationOnce(async () => {
			cancellationStarted.resolve()
			await releaseCancellation.promise
			return () => true
		})
		const restore = webviewMessageHandler(provider, { type: "checkpointRestore", taskId, payload })
		await cancellationStarted.promise
		const successor = { ...task, checkpointRestore: vi.fn(async () => true) }
		host.getLiveTask.mockReturnValue(successor)
		releaseCancellation.resolve()
		await restore

		expect(task.checkpointRestore).not.toHaveBeenCalled()
		expect(successor.checkpointRestore).not.toHaveBeenCalled()
		expect(host.runWorkspaceMutation).not.toHaveBeenCalled()
		expect(host.createTaskWithHistoryItem).not.toHaveBeenCalled()
	})

	it("waits for valid history hydration regardless of elapsed time", async () => {
		vi.useFakeTimers()
		const showError = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
		const { task, host, provider } = fixture(false)
		const hydration = deferred()
		task.historyHydrationReady = hydration.promise
		const restore = webviewMessageHandler(provider, { type: "checkpointRestore", taskId, payload })
		await vi.advanceTimersByTimeAsync(4_000)
		expect(host.cancelTask).not.toHaveBeenCalled()
		expect(host.runWorkspaceMutation).not.toHaveBeenCalled()
		task.isInitialized = true
		hydration.resolve()
		await restore

		expect(task.checkpointRestore).toHaveBeenCalledOnce()
		expect(host.createTaskWithHistoryItem).toHaveBeenCalledOnce()
		expect(showError).not.toHaveBeenCalled()
	})

	it("leaves the task running when history hydration fails", async () => {
		const showError = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
		const { task, host, provider } = fixture(false)
		task.historyHydrationReady = Promise.reject(new Error("History hydration failed"))
		await webviewMessageHandler(provider, { type: "checkpointRestore", taskId, payload })
		expect(showError).toHaveBeenCalledOnce()
		expect(host.cancelTask).not.toHaveBeenCalled()
		expect(host.runWorkspaceMutation).not.toHaveBeenCalled()
		expect(task.checkpointRestore).not.toHaveBeenCalled()
	})

	it("does not restore a replaced runtime after its initialization settles", async () => {
		const { task, host, provider } = fixture(false)
		const hydration = deferred()
		task.historyHydrationReady = hydration.promise
		const restore = webviewMessageHandler(provider, { type: "checkpointRestore", taskId, payload })
		const successor = { ...task, checkpointRestore: vi.fn() }
		host.getLiveTask.mockReturnValue(successor)
		task.isInitialized = true
		hydration.resolve()
		await restore
		expect(host.cancelTask).not.toHaveBeenCalled()
		expect(host.runWorkspaceMutation).not.toHaveBeenCalled()
		expect(task.checkpointRestore).not.toHaveBeenCalled()
		expect(successor.checkpointRestore).not.toHaveBeenCalled()
	})

	it("rechecks runtime ownership after the workspace mutation gate opens", async () => {
		const { task, host, provider } = fixture()
		const admitted = deferred()
		const releaseGate = deferred()
		host.runWorkspaceMutation.mockImplementationOnce(async (_task, _label, run) => {
			admitted.resolve()
			await releaseGate.promise
			return run()
		})
		const restore = webviewMessageHandler(provider, { type: "checkpointRestore", taskId, payload })
		await admitted.promise
		const successor = { ...task, checkpointRestore: vi.fn() }
		host.getLiveTask.mockReturnValue(successor)
		releaseGate.resolve()
		await restore
		expect(task.checkpointRestore).not.toHaveBeenCalled()
		expect(successor.checkpointRestore).not.toHaveBeenCalled()
		expect(host.createTaskWithHistoryItem).not.toHaveBeenCalled()
	})

	it.each(["preview", "restore"] as const)("reopens the stopped task after a successful %s", async (mode) => {
		const { task, historyItem, host, provider } = fixture()
		await webviewMessageHandler(provider, { type: "checkpointRestore", taskId, payload: { ...payload, mode } })
		expect(task.abort).toBe(true)
		expect(host.cancelTask).toHaveBeenCalledExactlyOnceWith(taskId, "checkpoint_restore", undefined, task)
		expect(task.checkpointRestore).toHaveBeenCalledExactlyOnceWith({
			...payload,
			mode,
			isRestoreCurrent: expect.any(Function),
		})
		expect(host.getTaskWithId).toHaveBeenCalledExactlyOnceWith(taskId, { includeApiConversationHistory: false })
		expect(host.createTaskWithHistoryItem).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(historyItem),
			expect.objectContaining({ preserveExisting: true, requireExplicitResume: true, background: false }),
		)
	})

	it("reopens the stopped task for a retry if the restore fails while it still owns the task", async () => {
		const showError = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
		const { task, host, provider } = fixture()
		task.checkpointRestore.mockRejectedValueOnce(new Error("Failed restore"))
		await webviewMessageHandler(provider, { type: "checkpointRestore", taskId, payload })

		expect(task.abort).toBe(true)
		expect(host.createTaskWithHistoryItem).toHaveBeenCalledOnce()
		expect(showError).toHaveBeenCalledOnce()
	})

	it("does not retarget a request queued behind a newer task instance", async () => {
		const { task, host } = fixture()
		const earlierOperation = deferred()
		const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), host, {
			webviewDisposables: [],
			webviewMessageQueue: earlierOperation.promise,
		})
		let receive!: (message: WebviewMessage) => Promise<void>
		Reflect.get(provider, "setWebviewMessageListener").call(provider, {
			onDidReceiveMessage(callback: typeof receive) {
				receive = callback
				return { dispose: vi.fn() }
			},
		})
		const queued = receive({ type: "checkpointRestore", taskId, payload })
		const successor = { ...task, checkpointRestore: vi.fn() }
		host.getLiveTask.mockReturnValue(successor)
		earlierOperation.resolve()
		await queued

		expect(host.cancelTask).not.toHaveBeenCalled()
		expect(successor.checkpointRestore).not.toHaveBeenCalled()
	})
})
