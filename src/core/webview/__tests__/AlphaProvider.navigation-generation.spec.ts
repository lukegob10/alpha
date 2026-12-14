import { describe, expect, it, vi } from "vitest"
import * as path from "node:path"
import * as vscode from "vscode"
import {
	TaskLifecycleState,
	type AlphaMessage,
	type ExtensionMessage,
	type HistoryItem,
	type WebviewMessage,
} from "@alpha-code/types"

import { AlphaProvider } from "../AlphaProvider"
import { TaskSessionRegistry } from "../TaskSessionRegistry"
import { Task } from "../../task/Task"
import * as taskReadPreview from "../../task-persistence/taskReadPreview"
import { openFile } from "../../../integrations/misc/open-file"
import * as workspacePath from "../../../utils/path"

vi.mock("../../../integrations/misc/open-file", () => ({ openFile: vi.fn() }))

vi.mock("../../task/Task", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../task/Task")>()),
	Task: vi.fn(),
}))

const barrier = () => {
	let resolve!: () => void
	let reject!: (error: Error) => void
	const promise = new Promise<void>((complete, fail) => {
		resolve = complete
		reject = fail
	})
	return { promise, resolve, reject }
}

const createTask = (taskId: string): Task =>
	({ taskId, taskKind: "primary", alphaMessages: [], emit: vi.fn() }) as unknown as Task

const createProvider = () => {
	const taskSessions = new TaskSessionRegistry()
	const post = vi.fn(async (_message: ExtensionMessage): Promise<void> => undefined)
	const finalize = vi.fn(async (): Promise<void> => undefined)
	const postTaskState = vi.fn(async (): Promise<void> => undefined)
	const postState = vi.fn(async (): Promise<void> => undefined)
	const publishTranscript = vi.fn()
	const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), {
		taskSessions,
		taskHistoryStoreReady: Promise.resolve(),
		taskNavigationGeneration: 0,
		currentView: { type: "newTaskDraft" },
		newTaskDraftMode: "code",
		subagentResidencyEvictions: new Map(),
		publishedTaskTranscriptRevisions: new Map(),
		getHostProviders: () => [provider],
		postMessageToWebview: post,
		finalizeActiveCompletionCandidate: finalize,
		postTaskStateToWebview: postTaskState,
		postStateToWebview: postState,
		postStateToWebviewWithoutAlphaMessages: postState,
		scheduleVisibleTranscript: publishTranscript,
		log: vi.fn(),
	})
	return { provider, taskSessions, post, finalize, postTaskState, postState, publishTranscript }
}

describe("workspace navigation receipt", () => {
	function attach(provider: AlphaProvider, queue: Promise<void>) {
		Object.assign(provider, { webviewMessageQueue: queue, webviewDisposables: [] })
		let current = true
		let receive!: (message: WebviewMessage) => Promise<void> | undefined
		Reflect.get(provider, "setWebviewMessageListener").call(
			provider,
			{
				onDidReceiveMessage: (listener: typeof receive) => {
					receive = listener
					return { dispose: vi.fn() }
				},
			},
			() => current,
		)
		return { receive, detach: () => (current = false) }
	}

	it("opens file, mention and image paths from their receipt-time task despite a task switch", async () => {
		vi.mocked(openFile).mockClear()
		const executeCommand = vi.spyOn(vscode.commands, "executeCommand")
		const { provider, taskSessions } = createProvider()
		const queue = barrier()
		const { receive } = attach(provider, queue.promise)
		const originalRoot = path.resolve("worktree-a")
		const first = Object.assign(createTask("task-a"), { cwd: originalRoot })
		const next = Object.assign(createTask("task-b"), { cwd: path.resolve("worktree-b") })
		taskSessions.register(first)
		taskSessions.register(next, { focus: false })
		const openingFile = receive({ type: "openFile", text: "shared.ts", values: { line: 4 } })
		const openingMention = receive({ type: "openMention", text: "/shared.ts" })
		taskSessions.focus(next.taskId)
		const openingImage = receive({ type: "openImage", taskId: first.taskId, text: "shared.png" })
		queue.resolve()
		try {
			await Promise.all([openingFile, openingMention, openingImage])
			expect(openFile).toHaveBeenCalledTimes(2)
			expect(openFile).toHaveBeenNthCalledWith(1, "shared.ts", { cwd: originalRoot, line: 4 })
			expect(openFile).toHaveBeenNthCalledWith(2, path.join(originalRoot, "shared.ts"), { literalPath: true })
			expect(executeCommand).toHaveBeenCalledWith(
				"vscode.open",
				vscode.Uri.file(path.join(originalRoot, "shared.png")),
			)
		} finally {
			executeCommand.mockRestore()
		}
	})

	it("keeps the draft folder active at receipt and drops messages from a detached view", async () => {
		vi.mocked(openFile).mockClear()
		const { provider } = createProvider()
		const queue = barrier()
		const originalRoot = path.resolve("draft-a")
		const getWorkspacePath = vi.spyOn(workspacePath, "getWorkspacePath").mockReturnValue(originalRoot)
		const { receive, detach } = attach(provider, queue.promise)
		const openingFile = receive({ type: "openFile", text: "shared.ts" })
		getWorkspacePath.mockReturnValue(path.resolve("draft-b"))
		queue.resolve()
		try {
			await openingFile
			expect(openFile).toHaveBeenCalledExactlyOnceWith("shared.ts", { cwd: originalRoot })
			const dropped = receive({ type: "openFile", text: "dismissed.ts" })
			detach()
			await dropped
			expect(openFile).toHaveBeenCalledOnce()
		} finally {
			getWorkspacePath.mockRestore()
		}
	})

	it("requires a workspace for relative source navigation and keeps absolute file opens available", async () => {
		vi.mocked(openFile).mockClear()
		const { provider } = createProvider()
		const { receive } = attach(provider, Promise.resolve())
		const getWorkspacePath = vi.spyOn(workspacePath, "getWorkspacePath").mockReturnValue("")
		try {
			await receive({ type: "openFile", text: "shared.ts" })
			await receive({ type: "openMention", text: "/shared.ts" })
			expect(openFile).not.toHaveBeenCalled()

			const absolutePath = path.resolve("shared.ts")
			await receive({ type: "openFile", text: absolutePath })
			expect(openFile).toHaveBeenCalledExactlyOnceWith(absolutePath, undefined)
		} finally {
			getWorkspacePath.mockRestore()
		}
	})
})

describe("blank-task navigation generations", () => {
	function setupCompletedReopen() {
		const { provider, taskSessions, post, publishTranscript } = createProvider()
		const taskId = "completed-primary"
		const historyItem = { id: taskId, status: "completed" } as HistoryItem
		const hydration = barrier()
		const restored = Object.assign(createTask(taskId), {
			historyHydrationReady: hydration.promise,
			dispose: vi.fn(),
			waitForTermination: vi.fn(async () => undefined),
		})
		const rows: AlphaMessage[] = [
			{ ts: 1, type: "say", say: "text", text: "Question" },
			{ ts: 2, type: "say", say: "completion_result", text: "Background answer" },
		]
		Object.assign(provider, {
			context: { globalStorageUri: { fsPath: "/storage" } },
			view: { webview: {} },
			webviewAcceptsTaskMessages: true,
			taskHistoryStore: { get: () => historyItem },
			contextProxy: { getValues: () => ({}) },
			getProviderSettingsSnapshot: () => ({ apiProvider: "openai" }),
			providerSettingsManager: { listConfig: async () => [] },
			agentControlStore: { retryPendingMailboxClaimSettlements: async () => undefined },
			taskStack: [],
			taskEventListeners: new WeakMap(),
			taskCreationCallback: vi.fn(),
			addTaskToStack: vi.fn(async () => undefined),
			alphaMessagesSeq: 0,
			taskStateSeq: 0,
		})
		vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
			historyItem,
			taskDirPath: "/task",
			apiConversationHistoryFilePath: "/task/api.json",
			uiMessagesFilePath: "/task/ui.json",
			apiConversationHistory: [],
		})
		vi.mocked(Task).mockImplementationOnce(function (options) {
			options.onCreated?.(restored)
			return restored
		})
		return { provider, taskSessions, post, publishTranscript, taskId, restored, rows, hydration }
	}

	it("renders the most recent background answer before a cold runtime is ready, without reading a disk preview", async () => {
		const { provider, taskSessions, post, publishTranscript, taskId, restored, rows, hydration } =
			setupCompletedReopen()
		const original = Object.assign(createTask(taskId), { alphaMessages: [...rows] })
		taskSessions.register(original)
		taskSessions.register(createTask("other"))
		taskSessions.markLifecycle(taskId, TaskLifecycleState.Completed)
		taskSessions.unregister(taskId, original, { preserveReadPreview: true })
		await taskSessions.primeRecentStoredReadPreview(taskId, async () => ({ rows, fileIdentity: "saved-v1" }))
		const stamp = vi.spyOn(taskReadPreview, "getTaskReadPreviewFileIdentity").mockResolvedValue("saved-v1")
		const read = vi.spyOn(taskReadPreview, "readTaskReadPreview")
		const shown = barrier()
		post.mockImplementation(async (message) => {
			if (message.state?.alphaMessagesPreview) shown.resolve()
		})
		const opening = provider.showTaskWithId(taskId)
		try {
			await Promise.race([shown.promise, opening])
			expect(post).toHaveBeenCalledWith({
				type: "state",
				state: expect.objectContaining({
					currentTaskId: taskId,
					alphaMessagesPreview: true,
					alphaMessages: rows,
				}),
			})
			const preview = post.mock.calls.find(([message]) => message.state?.alphaMessagesPreview)?.[0]
			expect(preview?.state).not.toHaveProperty("alphaMessagesRevision")
			expect(restored.alphaMessages).toEqual([])
			expect(read).not.toHaveBeenCalled()
			expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: "taskOpenResult" }))
			const metadata = vi.fn(async () => undefined)
			await Reflect.get(provider, "postTranscriptStateToWebview").call(
				provider,
				{
					currentTaskId: taskId,
					alphaMessages: [],
					alphaMessagesRevision: 99,
				},
				metadata,
			)
			expect(metadata).toHaveBeenLastCalledWith({ type: "state", state: { currentTaskId: taskId } })
			await Reflect.get(provider, "postTranscriptStateToWebview").call(
				provider,
				{
					currentTaskId: taskId,
					alphaMessages: rows,
					alphaMessagesRevision: 100,
				},
				metadata,
			)
			expect(metadata.mock.calls).toEqual([
				[{ type: "state", state: { currentTaskId: taskId } }],
				[{ type: "state", state: { currentTaskId: taskId } }],
			])
		} finally {
			hydration.resolve()
			read.mockRestore()
			stamp.mockRestore()
			await opening
		}
		expect(publishTranscript).toHaveBeenCalledExactlyOnceWith(taskId, 1)
	})

	it("defers the preview read until a renderer is available and republishes for its delivery epoch", async () => {
		const { provider, taskId, post, rows, hydration, publishTranscript } = setupCompletedReopen()
		Object.assign(provider, { webviewAcceptsTaskMessages: false })
		const read = vi.spyOn(taskReadPreview, "readTaskReadPreview").mockResolvedValue(rows)
		const selected = barrier()
		const visible = barrier()
		post.mockImplementation(async (message) => {
			if (message.action === "chatButtonClicked") selected.resolve()
			if (message.state?.alphaMessagesPreview) visible.resolve()
		})
		const opening = provider.showTaskWithId(taskId)
		try {
			await Promise.race([selected.promise, opening])
			expect(read).not.toHaveBeenCalled()
			Object.assign(provider, { webviewAcceptsTaskMessages: true })
			provider.clearPublishedTaskTranscriptRevisions(() => true)
			await Promise.race([visible.promise, opening])
			expect(read).toHaveBeenCalledOnce()
			expect(
				post.mock.calls.find(([message]) => message.state?.alphaMessagesPreview)?.[0].state?.alphaMessages,
			).toEqual(rows)
		} finally {
			hydration.resolve()
			await opening
			read.mockRestore()
		}
		expect(publishTranscript).toHaveBeenCalledWith(taskId, 1)
	})

	it("keeps a UI-first recovery read-only if the full UI arrives before the disk preview or provider history", async () => {
		const { provider, taskId, post, rows, hydration, restored } = setupCompletedReopen()
		const reading = barrier()
		const release = barrier()
		const read = vi.spyOn(taskReadPreview, "readTaskReadPreview").mockImplementation(async () => {
			reading.resolve()
			await release.promise
			return rows
		})
		const opening = provider.showTaskWithId(taskId)
		const publishing = Reflect.get(provider, "postTranscriptStateToWebview").bind(provider)
		try {
			await Promise.race([reading.promise, opening])
			restored.alphaMessages = rows
			const full = {
				currentTaskId: taskId,
				alphaMessages: rows,
				alphaMessagesRevision: 5,
				taskStateSeq: 2,
				alphaMessagesSeq: 2,
			}
			await publishing(full)
			const provisional = post.mock.lastCall?.[0].state
			expect(provisional).toMatchObject({
				currentTaskId: taskId,
				alphaMessagesPreview: true,
				alphaMessages: rows,
			})
			expect(provisional).not.toHaveProperty("alphaMessagesRevision")
			hydration.resolve()
			await opening
			await publishing(full)
			expect(post).toHaveBeenLastCalledWith({
				type: "state",
				state: { ...full, taskNavigationGeneration: provider.getTaskNavigationGeneration() },
			})
		} finally {
			hydration.resolve()
			release.resolve()
			await opening
			read.mockRestore()
		}
	})

	it("shows a large live chat's new background answer and skips the preview for an exact renderer cache hit", async () => {
		const { provider, taskSessions, post } = createProvider()
		const a = createTask("long-A")
		const b = createTask("other-B")
		a.alphaMessages = Array.from({ length: 40 }, (_, i) => ({
			ts: i + 1,
			type: "say",
			say: "text",
			text: String(i),
		}))
		taskSessions.register(a)
		taskSessions.register(b)
		Object.assign(provider, {
			currentView: { type: "task", taskId: b.taskId },
			view: { webview: {} },
			taskStateSeq: 0,
			alphaMessagesSeq: 0,
			taskHistoryStore: { get: () => ({ id: a.taskId, status: "completed" }) },
		})
		taskSessions.markLifecycle(a.taskId, TaskLifecycleState.Completed)
		await provider.showTaskWithId(a.taskId)
		const preview = post.mock.calls.find(([message]) => message.state?.alphaMessagesPreview)?.[0].state
		expect(preview?.alphaMessages?.at(-1)).toEqual(a.alphaMessages.at(-1))
		expect(preview?.alphaMessages?.length).toBeLessThan(a.alphaMessages.length)
		await provider.showTaskWithId(b.taskId)
		post.mockClear()
		await provider.showTaskWithId(a.taskId, taskSessions.getTranscriptRevision(a.taskId))
		expect(post.mock.calls.some(([message]) => message.state?.alphaMessagesPreview)).toBe(false)
	})

	it("reads the changed saved answer if a different window replaced the preview source", async () => {
		const { provider, taskSessions, taskId, post, rows, hydration } = setupCompletedReopen()
		const original = createTask(taskId)
		taskSessions.register(original)
		taskSessions.unregister(taskId, original, { preserveReadPreview: true })
		await taskSessions.primeRecentStoredReadPreview(taskId, async () => ({ rows, fileIdentity: "saved-v1" }))
		const updatedRows = [rows[0], { ...rows[1], text: "Saved in another window" }]
		const stamp = vi.spyOn(taskReadPreview, "getTaskReadPreviewFileIdentity").mockResolvedValue("saved-v2")
		const read = vi.spyOn(taskReadPreview, "readTaskReadPreview").mockResolvedValue(updatedRows)
		const shown = barrier()
		post.mockImplementation(async (message) => {
			if (message.state?.alphaMessagesPreview) shown.resolve()
		})
		const opening = provider.showTaskWithId(taskId)
		try {
			await Promise.race([shown.promise, opening])
			expect(
				post.mock.calls.find(([message]) => message.state?.alphaMessagesPreview)?.[0].state?.alphaMessages,
			).toEqual(updatedRows)
			expect(read).toHaveBeenCalledOnce()
		} finally {
			hydration.resolve()
			await opening
			stamp.mockRestore()
			read.mockRestore()
		}
	})

	it.each(["navigation", "hydration"] as const)("drops a disk preview overtaken by %s", async (winner) => {
		const { provider, taskSessions, taskId, post, rows, hydration } = setupCompletedReopen()
		const reading = barrier()
		const releaseRead = barrier()
		const read = vi.spyOn(taskReadPreview, "readTaskReadPreview").mockImplementation(async () => {
			reading.resolve()
			await releaseRead.promise
			return rows
		})
		const opening = provider.showTaskWithId(taskId)
		try {
			await Promise.race([reading.promise, opening])
			expect(read).toHaveBeenCalledOnce()
			if (winner === "navigation") {
				const other = createTask("other")
				taskSessions.register(other, { focus: false })
				await provider.showTaskWithId(other.taskId)
				releaseRead.resolve()
				await new Promise<void>((resolve) => setImmediate(resolve))
			}
			hydration.resolve()
			await opening
		} finally {
			hydration.resolve()
			releaseRead.resolve()
			await opening
			read.mockRestore()
		}
		expect(post.mock.calls.some(([message]) => message.state?.alphaMessagesPreview)).toBe(false)
	})

	it.each([false, true])(
		"retires a preview after history recovery fails only while still selected (switched=%s)",
		async (switched) => {
			const { provider, taskSessions, taskId, post, rows, hydration } = setupCompletedReopen()
			const read = vi.spyOn(taskReadPreview, "readTaskReadPreview").mockResolvedValue(rows)
			const shown = barrier()
			post.mockImplementation(async (message) => {
				if (message.state?.alphaMessagesPreview) shown.resolve()
			})
			const opening = provider.showTaskWithId(taskId)
			try {
				await Promise.race([shown.promise, opening])
				if (switched) {
					taskSessions.register(createTask("other"), { focus: false })
					await provider.showTaskWithId("other")
				}
				const failure = new Error("Strict transcript recovery failed")
				hydration.reject(failure)
				if (switched) await expect(opening).resolves.toBe(false)
				else await expect(opening).rejects.toBe(failure)
				expect(taskSessions.getTask(taskId)).toBeUndefined()
				expect(provider.getCurrentTask()?.taskId).toBe(switched ? "other" : undefined)
				const clears = post.mock.calls.filter(([message]) => message.state?.alphaMessagesPreview === false)
				if (switched) expect(clears).toHaveLength(0)
				else
					expect(clears).toEqual([
						[
							{
								type: "state",
								state: expect.objectContaining({ currentTaskId: taskId, alphaMessages: [] }),
							},
						],
					])
			} finally {
				hydration.resolve()
				read.mockRestore()
				await opening.catch(() => undefined)
			}
		},
	)

	it("leaves a same-ID successor in place when the old runtime's recovery rejects", async () => {
		const { provider, taskSessions, post, taskId, hydration, restored } = setupCompletedReopen()
		const selected = barrier()
		post.mockImplementation(async (message) => {
			if (message.action === "chatButtonClicked") selected.resolve()
		})
		const opening = provider.showTaskWithId(taskId)
		await Promise.race([selected.promise, opening])
		const successor = createTask(taskId)
		taskSessions.replaceTask(restored, successor)
		hydration.reject(new Error("old runtime was cancelled"))
		await expect(opening).resolves.toBe(false)
		expect(provider.getCurrentTask()).toBe(successor)
		expect(restored.dispose).not.toHaveBeenCalled()
	})

	it("reads saved-task metadata after startup recovery before opening an early history result", async () => {
		const { provider } = createProvider()
		const recovery = barrier()
		Object.assign(provider, { taskHistoryStoreReady: recovery.promise })
		let historyItem = { id: "saved", status: "active" } as HistoryItem
		const lookup = vi.spyOn(provider, "getTaskWithId").mockImplementation(async () => ({
			historyItem,
			taskDirPath: "/task",
			apiConversationHistoryFilePath: "/task/api.json",
			uiMessagesFilePath: "/task/ui.json",
			apiConversationHistory: [],
		}))
		const restore = vi.spyOn(provider, "createTaskWithHistoryItem").mockImplementation(async () => {
			await recovery.promise
			return createTask("saved")
		})
		const opening = provider.showTaskWithId("saved")
		// Join the asynchronous focus lookup before checking whether history was read.
		await Promise.resolve()
		try {
			expect(lookup).not.toHaveBeenCalled()
		} finally {
			historyItem = { ...historyItem, status: "interrupted" }
			recovery.resolve()
			await opening
		}
		expect(restore).toHaveBeenCalledWith(historyItem, expect.any(Object))
	})

	it.each(["blank", "task"] as const)(
		"does not focus a queued history restore after a newer %s navigation",
		async (destination) => {
			const { provider, taskSessions, publishTranscript } = createProvider()
			const historyReady = barrier()
			const recoveryAwaited = barrier()
			Object.defineProperty(provider, "taskHistoryStoreReady", {
				get: () => {
					recoveryAwaited.resolve()
					return historyReady.promise
				},
			})
			const historical = createTask("historical")
			const next = createTask("next")
			taskSessions.register(next, { focus: false })
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem: { id: historical.taskId } as HistoryItem,
				taskDirPath: "/task",
				apiConversationHistoryFilePath: "/task/api.json",
				uiMessagesFilePath: "/task/ui.json",
				apiConversationHistory: [],
			})
			const opening = provider.showTaskWithId(historical.taskId)
			await recoveryAwaited.promise
			// Another view hydrates the canonical runtime while this restore waits.
			taskSessions.register(historical, { focus: false })
			if (destination === "blank") await provider.startBlankTask()
			else await provider.showTaskWithId(next.taskId)
			publishTranscript.mockClear()
			historyReady.resolve()
			await opening

			expect(provider.getActiveTaskId()).toBe(destination === "blank" ? undefined : next.taskId)
			expect(publishTranscript).not.toHaveBeenCalled()
			expect(provider.postMessageToWebview).toHaveBeenCalledWith({
				type: "taskOpenResult",
				taskId: historical.taskId,
				success: false,
			})
		},
	)

	it("discards an old history lookup after the user opens a blank task", async () => {
		const { provider, taskSessions, publishTranscript } = createProvider()
		const lookupEntered = barrier()
		const historyReady = barrier()
		const oldTask = createTask("old-task")
		oldTask.alphaMessages = Array.from({ length: 200 }, (_, index) => ({
			ts: index + 1,
			type: "say" as const,
			say: "text" as const,
			text: `row-${index}-${"x".repeat(2000)}`,
		}))
		let obsoleteTranscriptBytes = 0
		publishTranscript.mockImplementation(() => {
			obsoleteTranscriptBytes += Buffer.byteLength(JSON.stringify(oldTask.alphaMessages))
		})
		const historyItem: HistoryItem = {
			id: oldTask.taskId,
			number: 1,
			ts: 1,
			task: "Historical task",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
		}
		vi.spyOn(provider, "getTaskWithId").mockImplementation(async () => {
			lookupEntered.resolve()
			await historyReady.promise
			return {
				historyItem,
				taskDirPath: "/task",
				apiConversationHistoryFilePath: "/task/api.json",
				uiMessagesFilePath: "/task/ui.json",
				apiConversationHistory: [],
			}
		})
		const restore = vi.spyOn(provider, "createTaskWithHistoryItem").mockImplementation(async () => {
			taskSessions.register(oldTask)
			Object.assign(provider, { currentView: { type: "task", taskId: oldTask.taskId } })
			return oldTask
		})

		const opening = provider.showTaskWithId(oldTask.taskId)
		await lookupEntered.promise
		await provider.startBlankTask()
		historyReady.resolve()
		await opening

		expect.soft(restore).not.toHaveBeenCalled()
		expect.soft(provider.getActiveTaskId()).toBeUndefined()
		expect.soft(obsoleteTranscriptBytes).toBe(0)
		expect.soft(publishTranscript).not.toHaveBeenCalled()
		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "taskOpenResult",
			taskId: oldTask.taskId,
			success: false,
		})
	})

	it.each(["explicit", "legacy"] as const)(
		"abandons a superseded foreground %s history restore while resolving its profile",
		async (kind) => {
			const { provider, post, taskSessions } = createProvider()
			const lookupEntered = barrier()
			const lookupReleased = barrier()
			const saved = createTask("saved")
			const next = createTask("next")
			taskSessions.register(next, { focus: false })
			const profile = { id: "saved-profile-id", name: "saved-profile", apiProvider: "openai" }
			const writeSettings = vi.fn(async () => undefined)
			const onCreated = vi.fn()
			Object.assign(provider, {
				taskStack: [],
				taskCreationCallback: onCreated,
				context: { workspaceState: { get: () => false } },
				contextProxy: { getValues: () => ({}) },
				getProviderSettingsSnapshot: () => ({ apiProvider: "openai" }),
				updateGlobalState: writeSettings,
				providerSettingsManager: {
					getModeConfigId: async () => profile.id,
					listConfig: async () => {
						if (kind === "explicit") {
							lookupEntered.resolve()
							await lookupReleased.promise
						}
						return [profile]
					},
					getProfile: async () => {
						lookupEntered.resolve()
						await lookupReleased.promise
						return profile
					},
				},
				agentControlStore: { retryPendingMailboxClaimSettlements: async () => undefined },
			})
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem: {
					id: saved.taskId,
					mode: "architect",
					...(kind === "explicit" ? { apiConfigName: profile.name } : {}),
				} as HistoryItem,
				taskDirPath: "/task",
				apiConversationHistoryFilePath: "/task/api.json",
				uiMessagesFilePath: "/task/ui.json",
				apiConversationHistory: [],
			})
			let opened: boolean | undefined
			await vi.mocked(Task).withImplementation(
				function (options) {
					options.onCreated?.(saved)
					return saved
				},
				async () => {
					const opening = provider.showTaskWithId(saved.taskId)
					try {
						expect(await Promise.race([lookupEntered.promise.then(() => "lookup"), opening])).toBe("lookup")
						await provider.showTaskWithId(next.taskId)
					} finally {
						lookupReleased.resolve()
						opened = await opening
					}
				},
			)

			expect(provider.getActiveTaskId()).toBe(next.taskId)
			expect(provider.getLiveTask(saved.taskId)).toBeUndefined()
			expect(onCreated).not.toHaveBeenCalled()
			expect(writeSettings).not.toHaveBeenCalled()
			expect(opened).toBe(false)
			expect(post).toHaveBeenCalledWith({ type: "taskOpenResult", taskId: saved.taskId, success: false })
		},
	)

	it("finishes mandatory completion finalization without replacing a newer selection", async () => {
		const { provider, taskSessions, finalize, postTaskState, post } = createProvider()
		const first = createTask("first")
		const second = createTask("second")
		taskSessions.register(second, { focus: false })
		taskSessions.register(first)
		const finalization = barrier()
		finalize.mockReturnValueOnce(finalization.promise)

		const blank = provider.startBlankTask()
		await provider.showTaskWithId(second.taskId)
		postTaskState.mockClear()
		post.mockClear()
		finalization.resolve()
		await blank

		expect(finalize).toHaveBeenCalledOnce()
		expect(provider.getActiveTaskId()).toBe(second.taskId)
		expect(postTaskState).not.toHaveBeenCalled()
		expect(post).not.toHaveBeenCalledWith({ type: "invoke", invoke: "newChat" })
	})

	it.each(["blank draft", "other task", "stopped task"] as const)(
		"rehydrates a stopped task without changing a newer %s selection",
		async (destination) => {
			const { provider, taskSessions, postTaskState, publishTranscript } = createProvider()
			const profileLookupEntered = barrier()
			const profileLookupReleased = barrier()
			const stopped = Object.assign(createTask("stopped"), {
				instanceId: "old",
				beginTaskCancellation: () => ({
					abort: Promise.resolve(),
					termination: Promise.resolve(),
					isCurrent: () => taskSessions.getTask("stopped") === stopped,
				}),
			})
			const next = createTask("next")
			const replacement = createTask(stopped.taskId)
			const profile = { id: "saved-profile-id", name: "saved-profile", apiProvider: "openai" }
			const selection = destination === "stopped task" ? next : stopped
			taskSessions.register(stopped, { focus: selection === stopped })
			taskSessions.register(next, { focus: selection === next })
			Object.assign(provider, {
				currentView: { type: "task", taskId: selection.taskId },
				taskStack: [stopped, next],
				taskEventListeners: new WeakMap(),
				taskCreationCallback: vi.fn(),
				contextProxy: { getValues: () => ({}) },
				getProviderSettingsSnapshot: () => ({ apiProvider: "openai" }),
				updateGlobalState: vi.fn(async () => undefined),
				providerSettingsManager: {
					listConfig: async () => {
						profileLookupEntered.resolve()
						await profileLookupReleased.promise
						return [profile]
					},
					getProfile: async () => profile,
				},
				agentControlStoreReady: Promise.resolve(),
				agentControlStore: {
					getAgent: () => undefined,
					retryPendingMailboxClaimSettlements: async () => undefined,
				},
			})
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem: { id: stopped.taskId, apiConfigName: profile.name } as HistoryItem,
				taskDirPath: "/task",
				apiConversationHistoryFilePath: "/task/api.json",
				uiMessagesFilePath: "/task/ui.json",
				apiConversationHistory: [],
			})
			vi.mocked(Task).mockImplementationOnce(function (options) {
				options.onCreated?.(replacement)
				return replacement
			})

			const stopping = provider.cancelTask(stopped.taskId, "webview_stop")
			const destinationTask =
				destination === "blank draft" ? undefined : destination === "other task" ? next : stopped
			try {
				await Promise.race([profileLookupEntered.promise, stopping])
				if (destinationTask) await provider.showTaskWithId(destinationTask.taskId)
				else await provider.startBlankTask()
				postTaskState.mockClear()
				publishTranscript.mockClear()
			} finally {
				profileLookupReleased.resolve()
				await stopping
			}

			expect(provider.getLiveTask(stopped.taskId)).toBe(replacement)
			expect(provider.getActiveTaskId()).toBe(destinationTask?.taskId)
			expect(postTaskState).not.toHaveBeenCalled()
			expect(publishTranscript).not.toHaveBeenCalled()
		},
	)

	it("stops a superseded blank transition after its chat action is delivered", async () => {
		const { provider, taskSessions, postTaskState, post } = createProvider()
		const next = createTask("next")
		taskSessions.register(next)
		const actionEntered = barrier()
		const actionDelivered = barrier()
		post.mockImplementationOnce(async () => {
			actionEntered.resolve()
			await actionDelivered.promise
		})

		const blank = provider.startBlankTask()
		await actionEntered.promise
		await provider.showTaskWithId(next.taskId)
		postTaskState.mockClear()
		post.mockClear()
		actionDelivered.resolve()
		await blank

		expect(provider.getActiveTaskId()).toBe(next.taskId)
		expect(postTaskState).not.toHaveBeenCalled()
		expect(post).not.toHaveBeenCalledWith({ type: "invoke", invoke: "newChat" })
	})

	it("does not clear newer task input after a delayed blank-state delivery", async () => {
		const { provider, taskSessions, postTaskState, post, postState } = createProvider()
		const next = createTask("next")
		taskSessions.register(next)
		const stateEntered = barrier()
		const stateDelivered = barrier()
		postTaskState.mockImplementationOnce(async () => {
			stateEntered.resolve()
			await stateDelivered.promise
		})

		const blank = provider.startBlankTask()
		await stateEntered.promise
		await provider.showTaskWithId(next.taskId)
		post.mockClear()
		postState.mockClear()
		stateDelivered.resolve()
		await blank

		expect(provider.getActiveTaskId()).toBe(next.taskId)
		expect(postState).not.toHaveBeenCalled()
		expect(post).not.toHaveBeenCalledWith({ type: "invoke", invoke: "newChat" })
	})
})
