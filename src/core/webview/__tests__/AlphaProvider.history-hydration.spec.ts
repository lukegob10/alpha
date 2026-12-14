import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import type { AlphaMessage, ExtensionMessage, HistoryItem } from "@alpha-code/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Task } from "../../task/Task"
import * as apiMessages from "../../task-persistence/apiMessages"
import { readTaskMessages, saveTaskMessages } from "../../task-persistence/taskMessages"
import { AlphaProvider } from "../AlphaProvider"
import { TaskSessionRegistry } from "../TaskSessionRegistry"

vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	RelativePattern: class {},
}))

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: unknown) => void
	const promise = new Promise<T>((complete, fail) => {
		resolve = complete
		reject = fail
	})
	return { promise, resolve, reject }
}

describe("foreground task history hydration", () => {
	let storage: string

	beforeEach(async () => {
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-history-hydration-"))
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(storage, { recursive: true, force: true })
	})

	it("previews saved UI history but rejects a foreground open when provider history fails", async () => {
		const historyItem = {
			id: "saved-task",
			ts: 1,
			number: 1,
			task: "Historical prompt",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
		} satisfies HistoryItem
		const messages: AlphaMessage[] = [{ ts: 1, type: "say", say: "text", text: historyItem.task }]
		await saveTaskMessages({ messages, taskId: historyItem.id, globalStoragePath: storage })

		const providerRead = deferred<apiMessages.ApiMessage[]>()
		const preview = deferred<void>()
		const failure = new Error("Provider history could not be read")
		const ask = vi.spyOn(Task.prototype, "ask")
		vi.spyOn(apiMessages, "readApiMessages").mockReturnValue(providerRead.promise)
		vi.spyOn(console, "error").mockImplementation(() => undefined)
		const post = vi.fn(async (_message: ExtensionMessage) => undefined)
		const scheduleVisibleTranscript = vi.fn()
		const taskSessions = new TaskSessionRegistry()
		let task!: Task
		const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), {
			context: { globalStorageUri: { fsPath: storage } },
			taskNavigationGeneration: 0,
			currentView: { type: "newTaskDraft" },
			taskHistoryStoreReady: Promise.resolve(),
			taskSessions,
			taskStack: [],
			taskEventListeners: new WeakMap(),
			publishedTaskTranscriptRevisions: new Map(),
			focusTask: vi.fn(async () => false),
			getTaskWithId: vi.fn(async () => ({ historyItem })),
			postMessageToWebview: post,
			postTaskStateToWebview: vi.fn(async () => preview.resolve()),
			isTaskOnScreen: () => true,
			scheduleVisibleTranscript,
			createTaskWithHistoryItem: async () => {
				task = new Task({
					provider,
					historyItem,
					workspacePath: storage,
					apiConfiguration: { apiProvider: "openai", openAiApiKey: "test-key" },
					onCreated: (instance) => {
						taskSessions.register(instance)
						Object.assign(provider, { currentView: { type: "task", taskId: instance.taskId } })
					},
				})
				return task
			},
		})

		const opening = provider.showTaskWithId(historyItem.id)
		const failed = expect(opening).rejects.toBe(failure)
		void failed.catch(() => undefined)
		try {
			await preview.promise
			expect(task.alphaMessages).toEqual(messages)
			expect(task.isInitialized).toBe(false)
			expect(post).not.toHaveBeenCalledWith({ type: "taskOpenResult", taskId: task.taskId, success: true })
			providerRead.reject(failure)
			await failed
			expect(provider.getLiveTask(historyItem.id)).toBeUndefined()
			expect(await readTaskMessages({ taskId: historyItem.id, globalStoragePath: storage })).toEqual(messages)
			expect(post).toHaveBeenCalledWith({ type: "taskOpenResult", taskId: task.taskId, success: false })
			expect(scheduleVisibleTranscript).not.toHaveBeenCalled()
			expect(ask).not.toHaveBeenCalled()
		} finally {
			providerRead.resolve([])
			await opening.catch(() => undefined)
			await task?.messageQueueService.ready
			if (provider.getLiveTask(historyItem.id)) task.dispose({ preserveCommandOutputArtifacts: true })
		}
	})
})
