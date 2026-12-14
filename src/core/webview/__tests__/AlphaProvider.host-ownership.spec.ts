import EventEmitter from "node:events"
import path from "node:path"
import os from "node:os"
import fs from "node:fs/promises"
import * as vscode from "vscode"

import { type HistoryItem, type WebviewMessage, AlphaCodeEventName, TaskLifecycleState } from "@alpha-code/types"

import { AlphaProvider } from "../AlphaProvider"
import { TaskSessionRegistry } from "../TaskSessionRegistry"
import { AgentLifecycleProjector } from "../AgentLifecycleProjection"
import { AgentControlStore, InMemoryAgentControlPersistence } from "../../agent/AgentControlStore"
import { SubagentNicknameRegistry } from "../../agent/SubagentNicknameRegistry"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { Task } from "../../task/Task"
import { readTaskMessages } from "../../task-persistence/taskMessages"
import { TaskHistoryStore, saveTaskMessages } from "../../task-persistence"
import { AgentMessageInbox } from "../../task-persistence/AgentMessageInbox"
import { API } from "../../../extension/api"
import { openAlphaInNewTab } from "../../../activate/registerCommands"
import { McpServerManager } from "../../../services/mcp/McpServerManager"
import { GlobalFileNames } from "../../../shared/globalFileNames"

vi.mock("../../task/Task", () => ({ Task: vi.fn() }))
vi.mock("../../../activate/registerCommands", () => ({ openAlphaInNewTab: vi.fn(), setPanel: vi.fn() }))
vi.mock("../webviewHtml", () => ({ resolveWebviewHtml: vi.fn(async () => "<html></html>") }))
vi.mock("vscode", async (importOriginal) => {
	const vscode = await importOriginal<typeof import("vscode")>()
	return {
		...vscode,
		workspace: { ...vscode.workspace, onDidChangeConfiguration: () => ({ dispose: vi.fn() }) },
	}
})

const barrier = () => {
	let resolve!: () => void
	const promise = new Promise<void>((complete) => {
		resolve = complete
	})
	return { promise, resolve }
}

const instances = (AlphaProvider as unknown as { activeInstances: Set<AlphaProvider> }).activeInstances
const created: AlphaProvider[] = []

function makeTask(taskId: string) {
	return Object.assign(new EventEmitter(), {
		taskId,
		instanceId: crypto.randomUUID(),
		taskKind: "primary" as const,
		metadata: { task: taskId },
		alphaMessages: [],
		apiConfiguration: { apiProvider: "openai" },
		taskMode: "code",
		getTaskMode: vi.fn(async () => "code"),
		abortTask: vi.fn(async () => undefined),
		messageQueueService: new MessageQueueService(),
	}) as unknown as Task
}

function makeProvider(storagePath: string) {
	const store = new AgentControlStore(new InMemoryAgentControlPersistence())
	const provider = Object.assign(Object.create(AlphaProvider.prototype), {
		_disposed: false,
		renderContext: "sidebar",
		taskSessions: TaskSessionRegistry.forGlobalStorage(storagePath, 3),
		taskStack: [],
		taskNavigationGeneration: 0,
		currentView: { type: "newTaskDraft" },
		newTaskDraftMode: "code",
		context: { globalState: { get: () => true } },
		contextProxy: {
			globalStorageUri: { fsPath: storagePath },
			getValues: () => ({ currentApiConfigName: "default" }),
			getValue: (key: string) =>
				key === "currentApiConfigName" ? "default" : key === "mode" ? "code" : undefined,
		},
		providerSettingsManager: {
			listConfig: vi.fn(async () => [{ id: "default-profile", name: "default", apiProvider: "openai" }]),
			getProfile: vi.fn(async () => ({ id: "default-profile", name: "default", apiProvider: "openai" })),
			getAvailableProfile: vi.fn(async () => ({ apiProvider: "openai" })),
		},
		taskCreationQueue: Promise.resolve(),
		taskHistoryMetadataReady: Promise.resolve(),
		taskHistoryStoreReady: Promise.resolve(),
		taskHistoryStore: {
			initialize: vi.fn(async () => undefined),
			get: () => undefined,
			getAll: () => [],
			dispose: vi.fn(),
		},
		agentControlStore: store,
		agentControlStoreReady: store.initialize(),
		agentLifecycleProjector: new AgentLifecycleProjector(),
		agentLifecycleDegradedSignals: new Map(),
		agentLifecycleMessageQueue: Promise.resolve(),
		agentLifecycleJournals: new Map(),
		preparedSubagentGroups: new Map(),
		subagentNicknameRegistry: new SubagentNicknameRegistry(),
		subagentDescriptors: new Map(),
		subagentGroupControllers: new Map(),
		subagentRunFinalizations: new Map(),
		subagentResidencyEvictions: new Map(),
		reservedSubagentSlots: new Map(),
		publishedSubagentResults: new Set(),
		legacyHandoffInputBuffers: new Map(),
		publishedTaskTranscriptRevisions: new Map(),
		taskEventListeners: new WeakMap(),
		taskCreationCallback: vi.fn(),
		independentTaskWaiters: new Map(),
		alphaMessagesSeq: 0,
		taskStateSeq: 0,
		messageQueueSeq: 0,
		currentTaskTodosSeq: 0,
		webviewMessageQueue: Promise.resolve(),
		taskControlMessageQueues: new Map(),
		immediateWebviewOperations: new Set(),
		webviewDisposables: [],
		disposables: [],
		postMessageToWebview: vi.fn(async () => undefined),
		postTaskStateToWebview: vi.fn(async () => undefined),
		postStateToWebviewWithoutAlphaMessages: vi.fn(async () => undefined),
		scheduleVisibleTranscript: vi.fn(),
		updateGlobalState: vi.fn(async () => undefined),
		getProviderSettingsSnapshot: () => ({ apiProvider: "openai" }),
		flushGlobalStateWriteThrough: vi.fn(async () => undefined),
		closeAgentLifecycleJournals: vi.fn(async () => undefined),
		removeAllListeners: vi.fn(),
		log: vi.fn(),
		htmlDocumentAutoOpen: { handle: vi.fn(async () => undefined) },
	}) as AlphaProvider
	instances.add(provider)
	created.push(provider)
	return provider
}

const history: HistoryItem = {
	id: "retained",
	number: 1,
	ts: 1,
	task: "retained task",
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
}
const sessions = (provider: AlphaProvider) =>
	(provider as unknown as { taskSessions: TaskSessionRegistry }).taskSessions
const storage = () => path.join(os.tmpdir(), `alpha-host-ownership-${crypto.randomUUID()}`)

describe("agent hotkey view ownership", () => {
	beforeEach(() => vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined))

	it("keeps independently launched tasks alive when the originating editor is disposed", async () => {
		const host = storage()
		const sidebar = makeProvider(host)
		const editor = makeProvider(host)
		const savedHistory = new Map<string, HistoryItem>()
		for (const owner of [sidebar, editor])
			Object.assign(owner.taskHistoryStore, {
				get: (taskId: string) => savedHistory.get(taskId),
				getAll: () => [...savedHistory.values()],
				upsert: vi.fn(async (item: HistoryItem) => {
					savedHistory.set(item.id, item)
					return [...savedHistory.values()]
				}),
			})
		Object.assign(editor, { renderContext: "editor" })
		const parent = Object.assign(makeTask("launcher"), {
			metadata: { task: "Launch a new chat thread" },
			workspacePath: "C:/repo",
			historyWorkspacePath: "C:/repo",
			apiConversationHistory: [],
			getTaskApiConfigName: vi.fn(async () => "default"),
			getTaskApprovalMode: vi.fn(() => "ask"),
			reasoningPreference: { kind: "default" },
			isCompleted: vi.fn(() => false),
			isTurnActive: vi.fn(() => true),
		})
		await editor.addTaskToStack(parent)
		const child = Object.assign(makeTask("independent"), {
			start: vi.fn(),
			workspacePath: parent.workspacePath,
			historyWorkspacePath: parent.historyWorkspacePath,
			getTaskApiConfigName: vi.fn(async () => "default"),
			getTaskApprovalMode: vi.fn(() => "ask"),
			reasoningPreference: { kind: "default" },
			isCompleted: vi.fn(() => false),
			isTurnActive: vi.fn(() => true),
		})
		for (const owner of [sidebar, editor]) {
			vi.spyOn(owner, "createTask").mockImplementation(async (_text, _images, _parent, options) => {
				Object.assign(child, { orchestrationParentTaskId: options?.orchestrationParentTaskId })
				await owner.addTaskToStack(child, { focus: false })
				return child
			})
		}

		await editor.createIndependentTask(parent, "Continue independently", "shared")

		expect(sidebar.createTask).toHaveBeenCalledOnce()
		expect(editor.createTask).not.toHaveBeenCalled()
		expect(sidebar.getTaskOwner(child.taskId)).toBe(sidebar)
		await editor.dispose()
		expect(child.abortTask).not.toHaveBeenCalled()
		expect(sidebar.getLiveTask(child.taskId)).toBe(child)
	})

	it("routes keyboard commands to the focused sidebar despite an active editor panel", async () => {
		const sidebar = makeProvider(storage())
		const editor = makeProvider(storage())
		Object.assign(sidebar, { view: { visible: true } })
		Object.assign(editor, { view: { visible: true, active: true }, renderContext: "editor" })
		await sidebar.setWebviewFocused(true)
		expect(AlphaProvider.getVisibleInstance()).toBe(sidebar)
		expect(vscode.commands.executeCommand).toHaveBeenLastCalledWith("setContext", "alpha.focusedWebview", "sidebar")
		await editor.setWebviewFocused(true)
		await sidebar.setWebviewFocused(false)
		expect(AlphaProvider.getVisibleInstance()).toBe(editor)
		expect(vscode.commands.executeCommand).toHaveBeenLastCalledWith("setContext", "alpha.focusedWebview", "editor")
	})

	it("focuses the clicked editor in place while global requests are pending", async () => {
		const source = makeProvider(storage())
		const other = makeProvider(storage())
		const busy = barrier()
		const sourcePanel = { visible: true, active: false, reveal: vi.fn() }
		const otherPanel = { visible: true, active: true, reveal: vi.fn() }
		Object.assign(source, { view: sourcePanel, renderContext: "editor", webviewMessageQueue: busy.promise })
		Object.assign(other, { view: otherPanel, renderContext: "editor" })
		let receive!: (message: WebviewMessage) => void | Promise<void>
		const webview = {
			onDidReceiveMessage: (handler: typeof receive) => {
				receive = handler
				return { dispose: vi.fn() }
			},
		}
		Reflect.get(source, "setWebviewMessageListener").call(
			source,
			webview,
			() => Reflect.get(source, "view") === sourcePanel,
		)
		const request: WebviewMessage = { type: "focusPanelRequest" }
		const focus = receive(request)
		try {
			expect(sourcePanel.reveal).toHaveBeenCalledExactlyOnceWith(undefined, false)
			sourcePanel.visible = false
			expect(receive(request)).toBeUndefined()
			otherPanel.active = false
			Object.assign(source, { view: otherPanel })
			expect(receive(request)).toBeUndefined()
			expect(sourcePanel.reveal).toHaveBeenCalledOnce()
			expect(otherPanel.reveal).not.toHaveBeenCalled()
		} finally {
			busy.resolve()
			await focus
		}
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
	})

	it("clears disposed focus and ignores focus notifications from hidden or disposed views", async () => {
		const sidebar = makeProvider(storage())
		Object.assign(sidebar, { view: { visible: false } })
		vi.mocked(vscode.commands.executeCommand).mockClear()
		await sidebar.setWebviewFocused(true)
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		Object.assign(sidebar, { view: { visible: true } })
		await sidebar.setWebviewFocused(true)
		Object.assign(sidebar, { _disposed: true })
		;(sidebar as unknown as { clearWebviewResources(): void }).clearWebviewResources()
		expect(vscode.commands.executeCommand).toHaveBeenLastCalledWith("setContext", "alpha.focusedWebview", undefined)
		vi.mocked(vscode.commands.executeCommand).mockClear()
		await sidebar.setWebviewFocused(true)
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		expect(AlphaProvider.getVisibleInstance()).toBeUndefined()
	})

	it("prefers the active editor panel over a more recently created visible view", () => {
		const active = makeProvider(storage())
		const inactive = makeProvider(storage())
		Object.assign(active, { view: { visible: true, active: true } })
		Object.assign(inactive, { view: { visible: true, active: false } })
		expect(AlphaProvider.getVisibleInstance()).toBe(active)
		Object.assign(active, { view: { visible: false, active: true } })
		expect(AlphaProvider.getVisibleInstance()).toBe(inactive)
	})

	it("opens the next newer history task without cancelling either view's work", async () => {
		const directory = storage()
		const sidebar = makeProvider(directory)
		const panel = makeProvider(directory)
		const first = makeTask("first")
		const second = makeTask("second")
		await sidebar.addTaskToStack(first)
		await panel.addTaskToStack(second)
		Object.assign(sidebar, {
			taskHistoryStore: {
				getByWorkspace: () => [
					{ ...history, id: "second", ts: 2 },
					{ ...history, id: "first", ts: 1 },
				],
			},
		})
		await sidebar.navigateTask(1)
		expect(sidebar.getActiveTaskId()).toBe("second")
		expect(panel.getActiveTaskId()).toBe("second")
		expect(first.abortTask).not.toHaveBeenCalled()
		expect(second.abortTask).not.toHaveBeenCalled()
		expect(sidebar.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
	})

	it("walks older saved chats in order and stops at both ends instead of cycling loaded tasks", async () => {
		const provider = makeProvider(storage())
		let current = "newest"
		const rows = [
			{ ...history, id: "newest", ts: 3 },
			{ ...history, id: "middle", ts: 2 },
			{ ...history, id: "oldest", ts: 1 },
		]
		Object.assign(provider, { taskHistoryStore: { getByWorkspace: () => rows } })
		vi.spyOn(provider, "getActiveTaskId").mockImplementation(() => current)
		const open = vi.spyOn(provider, "showTaskWithId").mockImplementation(async (id) => {
			current = id
			return true
		})
		await provider.navigateTask(-1)
		await provider.navigateTask(-1)
		await provider.navigateTask(-1)
		expect(open.mock.calls.map(([id]) => id)).toEqual(["middle", "oldest"])
		await provider.navigateTask(1)
		await provider.navigateTask(1)
		await provider.navigateTask(1)
		expect(open.mock.calls.map(([id]) => id)).toEqual(["middle", "oldest", "middle", "newest"])
	})

	it("advances repeated Previous keys while an earlier live chat publication is held", async () => {
		const provider = makeProvider(storage())
		const tasks = [makeTask("newest"), makeTask("middle"), makeTask("oldest")]
		for (const task of tasks) await provider.addTaskToStack(task)
		await provider.focusTask("newest")
		Object.assign(provider, {
			taskHistoryStore: {
				getByWorkspace: () => tasks.map((task, index) => ({ ...history, id: task.taskId, ts: 3 - index })),
			},
		})
		const entered = barrier()
		const release = barrier()
		vi.mocked(provider.postTaskStateToWebview).mockImplementationOnce(async () => {
			entered.resolve()
			await release.promise
		})
		const first = provider.navigateTask(-1)
		await entered.promise
		try {
			await provider.navigateTask(-1)
			expect(provider.getActiveTaskId()).toBe("oldest")
		} finally {
			release.resolve()
			await first
		}
		expect(provider.getActiveTaskId()).toBe("oldest")
		await provider.navigateTask(-1)
		expect(provider.getActiveTaskId()).toBe("oldest")
		for (const task of tasks) expect(task.abortTask).not.toHaveBeenCalled()
	})

	it("retries the same history neighbor after a failed cold restore", async () => {
		const provider = makeProvider(storage())
		const rows = ["newest", "middle", "oldest"].map((id, index) => ({ ...history, id, ts: 3 - index }))
		Object.assign(provider, { taskHistoryStore: { getByWorkspace: () => rows } })
		vi.spyOn(provider, "getActiveTaskId").mockReturnValue("newest")
		const open = vi.spyOn(provider, "showTaskWithId").mockRejectedValue(new Error("Restore failed"))
		await expect(provider.navigateTask(-1)).rejects.toThrow("Restore failed")
		await expect(provider.navigateTask(-1)).rejects.toThrow("Restore failed")
		expect(open.mock.calls.map(([id]) => id)).toEqual(["middle", "middle"])
	})

	it("keeps input-seeking navigation independent of saved-history initialization", async () => {
		const provider = makeProvider(storage())
		const ready = barrier()
		Object.assign(provider, { taskHistoryStoreReady: ready.promise })
		vi.spyOn(sessions(provider), "getAdjacentTaskId").mockReturnValue("question")
		vi.spyOn(provider, "getActiveTaskId").mockReturnValue("question")
		const open = vi.spyOn(provider, "showTaskWithId").mockResolvedValue(true)
		try {
			await provider.navigateTask(1, true)
			expect(open).toHaveBeenCalledExactlyOnceWith("question")
		} finally {
			ready.resolve()
		}
	})

	it.each(["selection", "workspace", "disposal"])(
		"does not apply a history hotkey after %s changes while initialization is pending",
		async (change) => {
			const provider = makeProvider(storage())
			await provider.addTaskToStack(makeTask("newest"))
			const ready = barrier()
			Object.assign(provider, {
				taskHistoryStoreReady: ready.promise,
				taskHistoryStore: { getByWorkspace: () => [{ ...history, id: "older" }] },
			})
			const open = vi.spyOn(provider, "showTaskWithId")
			const navigation = provider.navigateTask(-1)
			if (change === "selection") await provider.focusTask("newest")
			else if (change === "workspace") Object.assign(provider, { currentWorkspacePath: "/other-workspace" })
			else Object.assign(provider, { _disposed: true })
			ready.resolve()
			await navigation
			expect(open).not.toHaveBeenCalled()
		},
	)

	it("restores a saved history neighbor through the existing cold-open path", async () => {
		const provider = makeProvider(storage())
		const newest = makeTask("newest")
		await provider.addTaskToStack(newest)
		const older = { ...history, id: "older", ts: 1 }
		Object.assign(provider, {
			taskHistoryStore: { getByWorkspace: () => [{ ...history, id: "newest", ts: 2 }, older] },
		})
		const load = vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
			historyItem: older,
			taskDirPath: "/saved/older",
			apiConversationHistoryFilePath: "/saved/older/api_conversation_history.json",
			uiMessagesFilePath: "/saved/older/ui_messages.json",
			apiConversationHistory: [],
		})
		const restore = vi.spyOn(provider, "createTaskWithHistoryItem").mockImplementation(async (item, options) => {
			const task = makeTask(item.id)
			sessions(provider).register(task)
			await provider.focusTask(task.taskId, options?.navigationGeneration)
			return task
		})
		await provider.navigateTask(-1)
		expect(load).toHaveBeenCalledWith("older", { includeApiConversationHistory: false })
		expect(restore).toHaveBeenCalledWith(older, expect.objectContaining({ preserveExisting: true }))
		expect(provider.getActiveTaskId()).toBe("older")
		expect(newest.abortTask).not.toHaveBeenCalled()
	})
})

describe("sidebar selection across host reload", () => {
	function workspaceState() {
		const entries = new Map<string, unknown>()
		return {
			get: (key: string) => entries.get(key),
			update: vi.fn(async (key: string, value: unknown) => entries.set(key, value)),
		}
	}

	function sidebar(state: ReturnType<typeof workspaceState>) {
		const provider = makeProvider(storage())
		Object.assign(provider.context, { workspaceState: state })
		Object.assign(provider.taskHistoryStore, { get: (id: string) => (id === history.id ? history : undefined) })
		vi.spyOn(provider, "getCurrentWorkspaceCodeIndexManager").mockReturnValue(undefined)
		return provider
	}

	function attach(provider: AlphaProvider) {
		return provider.resolveWebviewView({
			visible: true,
			webview: { onDidReceiveMessage: () => ({ dispose: vi.fn() }) },
			onDidDispose: () => ({ dispose: vi.fn() }),
			onDidChangeVisibility: () => ({ dispose: vi.fn() }),
		} as unknown as vscode.WebviewView)
	}

	it("reopens the sidebar selection using the explicit-resume restore, isolated from editor and other workspaces", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		await first.addTaskToStack(makeTask(history.id))
		const editor = sidebar(state)
		Object.assign(editor, { renderContext: "editor" })
		await editor.addTaskToStack(makeTask("editor-task"))
		await first.dispose()

		const reopened = sidebar(state)
		const restore = vi.spyOn(reopened, "restoreEditorTask").mockResolvedValue(true)
		await attach(reopened)
		expect(restore).toHaveBeenCalledExactlyOnceWith(history.id, expect.any(Function))
		const elsewhere = sidebar(workspaceState())
		const otherRestore = vi.spyOn(elsewhere, "restoreEditorTask")
		await attach(elsewhere)
		expect(otherRestore).not.toHaveBeenCalled()
	})

	it("remembers an explicit blank draft after selecting a chat", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		await first.addTaskToStack(makeTask(history.id))
		await first.startBlankTask()
		await first.dispose()
		const next = sidebar(state)
		const restore = vi.spyOn(next, "restoreEditorTask")
		await attach(next)
		expect(restore).not.toHaveBeenCalled()
	})

	it("ignores a malformed saved identity before a history lookup", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		await first.addTaskToStack(makeTask(history.id))
		await first.dispose()
		const [key] = state.update.mock.calls[0]!
		await state.update(key, { version: 1, currentView: { type: "task", taskId: "../invalid" } })
		const next = sidebar(state)
		const restore = vi.spyOn(next, "restoreEditorTask")
		await attach(next)
		expect(restore).not.toHaveBeenCalled()
		expect(next.getActiveTaskId()).toBeUndefined()
	})

	it("forgets a deleted chat and leaves its replacement draft usable", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		await first.addTaskToStack(makeTask(history.id))
		await first.dispose()
		const next = sidebar(state)
		const read = vi.fn(async () => undefined)
		Object.assign(next.taskHistoryStore, { readExistingTask: read })
		const restore = vi.spyOn(next, "createTaskWithHistoryItem")
		await attach(next)
		expect(read).toHaveBeenCalledWith(history.id, expect.any(Function))
		expect(restore).not.toHaveBeenCalled()
		await next.dispose()
		const subsequent = sidebar(state)
		const retry = vi.spyOn(subsequent, "restoreEditorTask")
		await attach(subsequent)
		expect(retry).not.toHaveBeenCalled()
	})

	it("uses the normal read-only history lookup even when the saved chat is absent from the catalog", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		await first.addTaskToStack(makeTask(history.id))
		await first.dispose()
		const next = sidebar(state)
		Object.assign(next.taskHistoryStore, {
			get: () => undefined,
			readExistingTask: async (id: string) =>
				id === history.id ? { taskDirPath: "/legacy-task", historyItem: history } : undefined,
		})
		const restore = vi.spyOn(next, "createTaskWithHistoryItem").mockResolvedValue(makeTask(history.id))
		await attach(next)
		expect(restore).toHaveBeenCalledWith(history, expect.objectContaining({ requireExplicitResume: true }))
	})

	it("coalesces switches behind a slow write and waits for the last selection on shutdown", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		const pending = barrier()
		state.update.mockImplementationOnce(async () => {
			await pending.promise
			return new Map()
		})
		await first.addTaskToStack(makeTask("first"))
		await first.addTaskToStack(makeTask("second"))
		await first.addTaskToStack(makeTask(history.id))
		expect(state.update).toHaveBeenCalledTimes(1)
		const closed = first.dispose()
		pending.resolve()
		await closed
		expect(state.update).toHaveBeenCalledTimes(2)
		const reopened = sidebar(state)
		const restore = vi.spyOn(reopened, "restoreEditorTask").mockResolvedValue(true)
		await attach(reopened)
		expect(restore).toHaveBeenCalledExactlyOnceWith(history.id, expect.any(Function))
	})

	it("honors a new selection while the sidebar is waiting for startup recovery", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		await first.addTaskToStack(makeTask(history.id))
		await first.dispose()
		const next = sidebar(state)
		const recovery = barrier()
		const waiting = barrier()
		Object.defineProperty(next, "taskHistoryStoreReady", {
			get() {
				waiting.resolve()
				return recovery.promise
			},
		})
		const restore = vi.spyOn(next, "restoreEditorTask")
		const attachment = attach(next)
		await waiting.promise
		await next.addTaskToStack(makeTask("new-selection"))
		recovery.resolve()
		await attachment
		expect(restore).not.toHaveBeenCalled()
		expect(next.getActiveTaskId()).toBe("new-selection")
	})

	it("revokes a pending saved restore when a newer task takes focus during history lookup", async () => {
		const state = workspaceState()
		const first = sidebar(state)
		await first.addTaskToStack(makeTask(history.id))
		await first.dispose()
		const next = sidebar(state)
		const waiting = barrier()
		const release = barrier()
		const lookup = vi.spyOn(next, "getTaskWithId").mockImplementation(async () => {
			waiting.resolve()
			await release.promise
			return {
				historyItem: history,
				taskDirPath: "",
				apiConversationHistoryFilePath: "",
				uiMessagesFilePath: "",
				apiConversationHistory: [],
			}
		})
		const restore = vi.spyOn(next, "createTaskWithHistoryItem")
		const attachment = attach(next)
		await waiting.promise
		await next.addTaskToStack(makeTask("new-selection"))
		release.resolve()
		await attachment
		expect(lookup).toHaveBeenCalledOnce()
		expect(restore).not.toHaveBeenCalled()
		expect(next.getActiveTaskId()).toBe("new-selection")
	})
})

describe("sidebar readiness for keyboard commands", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
	})
	afterEach(() => vi.useRealTimers())

	it("returns an already visible provider immediately", async () => {
		const sidebar = makeProvider(storage())
		Object.assign(sidebar, { view: { visible: true } })

		await expect(AlphaProvider.getInstance()).resolves.toBe(sidebar)
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("waits beyond the old delay for a cold sidebar renderer to launch", async () => {
		const sidebar = makeProvider(storage())
		const lookup = AlphaProvider.getInstance()
		const received = vi.fn()
		void lookup.then(received)

		await vi.advanceTimersByTimeAsync(200)
		expect(vscode.commands.executeCommand).toHaveBeenCalledWith(`${AlphaProvider.sideBarId}.focus`)
		expect(received).not.toHaveBeenCalled()
		Object.assign(sidebar, { view: { visible: true } })
		sidebar.isViewLaunched = true

		await expect(lookup).resolves.toBe(sidebar)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("keeps a pending sidebar lookup bound to its captured provider", async () => {
		const sidebar = makeProvider(storage())
		const lookup = AlphaProvider.getInstance()
		await vi.advanceTimersByTimeAsync(200)

		const editor = makeProvider(storage())
		Object.assign(editor, { renderContext: "editor", view: { visible: true } })
		await editor.setWebviewFocused(true)
		expect(AlphaProvider.getVisibleInstance()).toBe(editor)

		Object.assign(sidebar, { view: { visible: true } })
		sidebar.isViewLaunched = true
		await expect(lookup).resolves.toBe(sidebar)
	})

	it("waits for a launched but hidden sidebar to become visible", async () => {
		const sidebar = makeProvider(storage())
		let visibilityChanged!: () => void
		const view = {
			visible: false,
			webview: { onDidReceiveMessage: () => ({ dispose: vi.fn() }) },
			onDidDispose: () => ({ dispose: vi.fn() }),
			onDidChangeVisibility: (handler: () => void) => {
				visibilityChanged = handler
				return { dispose: vi.fn() }
			},
		}
		vi.spyOn(sidebar, "getCurrentWorkspaceCodeIndexManager").mockReturnValue(undefined)
		vi.spyOn(sidebar, "removeTaskFromStack").mockResolvedValue(undefined)
		await sidebar.resolveWebviewView(view as unknown as vscode.WebviewView)
		sidebar.isViewLaunched = true

		const lookup = AlphaProvider.getInstance()
		const received = vi.fn()
		void lookup.then(received)
		await vi.advanceTimersByTimeAsync(200)
		expect(received).not.toHaveBeenCalled()

		view.visible = true
		visibilityChanged()
		await expect(lookup).resolves.toBe(sidebar)
		expect(vi.getTimerCount()).toBe(0)
		await sidebar.dispose()
	})

	it("releases readiness waiters when the provider is disposed", async () => {
		const sidebar = makeProvider(storage())
		const lookup = AlphaProvider.getInstance()
		await vi.advanceTimersByTimeAsync(0)
		expect(vi.getTimerCount()).toBe(1)

		await sidebar.dispose()
		await expect(lookup).resolves.toBeUndefined()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("cleans up when the focused sidebar never launches", async () => {
		makeProvider(storage())
		const lookup = AlphaProvider.getInstance()

		await vi.advanceTimersByTimeAsync(5_000)
		await expect(lookup).resolves.toBeUndefined()
		expect(vi.getTimerCount()).toBe(0)
	})
})

afterEach(async () => {
	for (const provider of created.splice(0)) {
		await provider.setWebviewFocused(false)
		instances.delete(provider)
		sessions(provider).disposeView()
	}
	vi.restoreAllMocks()
})

describe("AlphaProvider host ownership", () => {
	it("routes a cross-view independent wait to the child owner before reserving completion", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-host-wait-"))
		const store = new TaskHistoryStore(directory)
		try {
			await store.initialize()
			const sidebar = makeProvider(directory)
			const panel = makeProvider(directory)
			for (const provider of [sidebar, panel]) {
				Object.assign(provider, {
					taskHistoryStore: store,
					updateTaskHistory: vi.fn((item) => store.upsert(item)),
				})
			}
			const parent = Object.assign(makeTask("parent"), { apiConversationHistory: [], isCompleted: () => false })
			let completed = false
			const child = Object.assign(makeTask("child"), {
				orchestrationParentTaskId: parent.taskId,
				isCompleted: () => completed,
				alphaMessages: [{ ts: 100, type: "say", say: "completion_result", text: "Result" }],
			})
			await sidebar.addTaskToStack(parent)
			await panel.addTaskToStack(child)
			await store.upsert({
				...history,
				id: child.taskId,
				orchestrationParentTaskId: parent.taskId,
				taskKind: "primary",
				status: "active",
			})
			const subscribed = barrier()
			const once = child.once.bind(child)
			vi.spyOn(child, "once").mockImplementation((event, listener) => {
				const result = once(event, listener)
				if (event === AlphaCodeEventName.TaskCompleted) subscribed.resolve()
				return result
			})
			const waiting = sidebar.waitForIndependentTask(parent, child.taskId, 5000)
			await subscribed.promise
			completed = true
			;(child as unknown as EventEmitter).emit(AlphaCodeEventName.TaskCompleted, child.taskId)
			await (panel as any).notifyIndependentTaskCompletion(child)
			const result = await waiting
			expect(result).toMatchObject({ lifecycle: "completed", completion_receipt_id: expect.any(String) })
			expect(store.get(child.taskId)?.orchestrationCompletionNotifications).toEqual([
				expect.objectContaining({ id: result.completion_receipt_id, deliveredVia: "wait" }),
			])
			const inboxDelivery = vi.fn(async () => undefined)
			await new AgentMessageInbox(parent.taskId, directory).deliver(inboxDelivery)
			expect(inboxDelivery).not.toHaveBeenCalled()
		} finally {
			store.dispose()
			await store.flushIndex()
			await fs.rm(directory, { recursive: true, force: true })
		}
	})

	it("serializes concurrent unloaded completion delivery across separate provider history caches", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-host-outbox-"))
		const firstStore = new TaskHistoryStore(directory)
		const secondStore = new TaskHistoryStore(directory)
		try {
			await firstStore.initialize()
			const child = Object.assign(makeTask("child"), {
				orchestrationParentTaskId: "parent",
				alphaMessages: [{ ts: 100, type: "say", say: "completion_result", text: "Result" }],
			})
			await firstStore.upsert({
				...history,
				id: child.taskId,
				orchestrationParentTaskId: "parent",
				taskKind: "primary",
				status: "completed",
			})
			await firstStore.flushIndex()
			await secondStore.initialize()
			await saveTaskMessages({
				taskId: child.taskId,
				globalStoragePath: directory,
				messages: child.alphaMessages as any,
			})
			const first = makeProvider(directory)
			const second = makeProvider(directory)
			const entered = barrier()
			const release = barrier()
			Object.assign(first, {
				taskHistoryStore: firstStore,
				updateTaskHistory: vi.fn(async (item) => {
					if (item.orchestrationCompletionNotifications?.[0]?.deliveredAt === undefined) {
						entered.resolve()
						await release.promise
					}
					return firstStore.upsert(item)
				}),
			})
			Object.assign(second, {
				taskHistoryStore: secondStore,
				updateTaskHistory: vi.fn((item) => secondStore.upsert(item)),
			})
			const delivery = (first as any).notifyIndependentTaskCompletion(child)
			await entered.promise
			const replay = (second as any).reconcileIndependentTaskCompletions()
			release.resolve()
			await Promise.all([delivery, replay])
			const inboxDelivery = vi.fn(async () => undefined)
			await new AgentMessageInbox("parent", directory).deliver(inboxDelivery)
			expect(inboxDelivery).toHaveBeenCalledOnce()
			expect((second as any).updateTaskHistory).not.toHaveBeenCalled()
			expect(secondStore.get(child.taskId)?.orchestrationCompletionNotifications).toEqual([
				expect.objectContaining({ deliveredVia: "inbox", deliveredAt: expect.any(Number) }),
			])
		} finally {
			firstStore.dispose()
			secondStore.dispose()
			await Promise.all([firstStore.flushIndex(), secondStore.flushIndex()])
			await fs.rm(directory, { recursive: true, force: true })
		}
	})

	it("shares runtime identity and keeps view focus independent", async () => {
		const host = storage()
		const sidebar = makeProvider(host)
		const panel = makeProvider(host)
		const first = makeTask("first")
		const second = makeTask("second")
		await sidebar.addTaskToStack(first)
		await panel.addTaskToStack(second)
		expect(panel.getLiveTask("first")).toBe(first)
		expect(panel.getTaskOwner("first")).toBe(sidebar)
		await panel.focusTask("first")
		await sidebar.focusTask("second")
		expect(panel.getActiveTaskId()).toBe("first")
		expect(sidebar.getActiveTaskId()).toBe("second")
		expect(sidebar.isTaskOnScreen("first")).toBe(true)
	})

	it("preserves an independent task when two closes finish out of order", async () => {
		const owner = makeProvider(storage())
		const first = makeTask("first")
		const second = makeTask("second")
		const remaining = makeTask("remaining")
		for (const task of [first, second, remaining]) await owner.addTaskToStack(task)
		const entered = barrier()
		const release = barrier()
		vi.mocked(first.abortTask).mockImplementationOnce(async () => {
			entered.resolve()
			await release.promise
		})

		const closingFirst = owner.removeTaskFromStack({ taskId: first.taskId })
		try {
			await entered.promise
			await owner.removeTaskFromStack({ taskId: second.taskId })
		} finally {
			release.resolve()
			await closingFirst
		}

		expect(owner.getLiveTaskIds()).toEqual([remaining.taskId])
		expect(owner.getCurrentTaskStack()).toEqual([remaining.taskId])
	})

	it("compacts a borrowed task and acknowledges the requesting view without changing ownership", async () => {
		const host = storage()
		const owner = makeProvider(host)
		const borrower = makeProvider(host)
		const task = Object.assign(makeTask("shared-compaction"), {
			condenseContext: vi.fn(async () => undefined),
		})
		await owner.addTaskToStack(task)
		await borrower.focusTask(task.taskId)

		await expect(borrower.condenseTaskContext(task.taskId)).resolves.toBeUndefined()

		expect(task.condenseContext).toHaveBeenCalledOnce()
		expect(borrower.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "condenseTaskContextResponse",
			text: task.taskId,
		})
		expect(owner.postMessageToWebview).not.toHaveBeenCalled()
		expect(borrower.getLiveTask(task.taskId)).toBe(task)
		expect(borrower.getTaskOwner(task.taskId)).toBe(owner)
	})

	it("rejects compaction from another host while acknowledging the failed request", async () => {
		const owner = makeProvider(storage())
		const requester = makeProvider(storage())
		const task = Object.assign(makeTask("foreign-compaction"), {
			condenseContext: vi.fn(async () => undefined),
		})
		await owner.addTaskToStack(task)

		await expect(requester.condenseTaskContext(task.taskId)).rejects.toThrow(
			`Task with id ${task.taskId} not found`,
		)

		expect(task.condenseContext).not.toHaveBeenCalled()
		expect(requester.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "condenseTaskContextResponse",
			text: task.taskId,
		})
		expect(owner.postMessageToWebview).not.toHaveBeenCalled()
		expect(owner.getLiveTask(task.taskId)).toBe(task)
		expect(owner.getTaskOwner(task.taskId)).toBe(owner)
	})

	it("disposing a borrowed view does not terminate its selected task", async () => {
		const host = storage()
		const owner = makeProvider(host)
		const borrower = makeProvider(host)
		const task = makeTask("running")
		await owner.addTaskToStack(task)
		await borrower.focusTask(task.taskId)
		await borrower.dispose()
		expect(task.abortTask).not.toHaveBeenCalled()
		expect(owner.getLiveTask(task.taskId)).toBe(task)
		expect(owner.getTaskOwner(task.taskId)).toBe(owner)
	})

	it("releases editor resources on failed task cleanup and coalesces a task cleanup retry", async () => {
		const owner = makeProvider(storage())
		const task = makeTask("cleanup")
		const panel = { dispose: vi.fn() }
		const modelSubscription = { dispose: vi.fn() }
		const workspaceTracker = { dispose: vi.fn() }
		const skillsManager = { dispose: vi.fn().mockResolvedValue(undefined) }
		const customModesManager = { dispose: vi.fn() }
		const unregisterMcp = vi.spyOn(McpServerManager, "unregisterProvider").mockResolvedValue(undefined)
		const history = Reflect.get(owner, "taskHistoryStore") as TaskHistoryStore
		Object.assign(owner, {
			renderContext: "editor",
			view: panel,
			disposables: [modelSubscription],
			_workspaceTracker: workspaceTracker,
			skillsManager,
			customModesManager,
		})
		await owner.addTaskToStack(task)
		vi.mocked(task.abortTask).mockRejectedValueOnce(new Error("termination failed"))

		await expect(owner.dispose()).rejects.toThrow("termination failed")

		expect(panel.dispose).toHaveBeenCalledOnce()
		expect(modelSubscription.dispose).toHaveBeenCalledOnce()
		expect(workspaceTracker.dispose).toHaveBeenCalledOnce()
		expect(skillsManager.dispose).toHaveBeenCalledOnce()
		expect(customModesManager.dispose).toHaveBeenCalledOnce()
		expect(unregisterMcp).toHaveBeenCalledExactlyOnceWith(owner, undefined)
		expect(history.dispose).not.toHaveBeenCalled()
		expect(instances.has(owner)).toBe(true)
		expect(owner.getLiveTask(task.taskId)).toBe(task)
		expect(owner.getTaskOwner(task.taskId)).toBe(owner)

		await Promise.all([owner.dispose(), owner.dispose()])

		expect(task.abortTask).toHaveBeenCalledTimes(2)
		expect(owner.getLiveTask(task.taskId)).toBeUndefined()
		expect(instances.has(owner)).toBe(false)
		expect(history.dispose).toHaveBeenCalledOnce()
		expect(panel.dispose).toHaveBeenCalledOnce()
		expect(modelSubscription.dispose).toHaveBeenCalledOnce()
		expect(workspaceTracker.dispose).toHaveBeenCalledOnce()
		expect(skillsManager.dispose).toHaveBeenCalledOnce()
		expect(customModesManager.dispose).toHaveBeenCalledOnce()
		expect(unregisterMcp).toHaveBeenCalledOnce()
	})

	it("reports task and provider cleanup failures while releasing independent resources", async () => {
		const owner = makeProvider(storage())
		const task = makeTask("cleanup-failures")
		const taskFailure = new Error("termination failed")
		const trackerFailure = new Error("workspace tracker cleanup failed")
		const workspaceTracker = {
			dispose: vi.fn().mockImplementationOnce(() => {
				throw trackerFailure
			}),
		}
		const skillsManager = { dispose: vi.fn().mockResolvedValue(undefined) }
		const unregisterMcp = vi.spyOn(McpServerManager, "unregisterProvider").mockResolvedValue(undefined)
		Object.assign(owner, { _workspaceTracker: workspaceTracker, skillsManager })
		await owner.addTaskToStack(task)
		vi.mocked(task.abortTask).mockRejectedValueOnce(taskFailure)

		await expect(owner.dispose()).rejects.toMatchObject({ errors: [taskFailure, trackerFailure] })
		expect(unregisterMcp).toHaveBeenCalledOnce()
		expect(skillsManager.dispose).toHaveBeenCalledOnce()

		await owner.dispose()

		expect(workspaceTracker.dispose).toHaveBeenCalledTimes(2)
		expect(skillsManager.dispose).toHaveBeenCalledOnce()
		expect(unregisterMcp).toHaveBeenCalledOnce()
		expect(owner.getLiveTask(task.taskId)).toBeUndefined()
	})

	it("joins one host startup recovery and guards a retained terminal owner", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		const task = makeTask("worker")
		await first.addTaskToStack(task)
		sessions(first).markLifecycle(task.taskId, TaskLifecycleState.Completed)
		const recovery = vi.fn(async (hasOwner: (id: string) => boolean) => {
			expect(hasOwner(task.taskId)).toBe(true)
		})
		for (const provider of [first, second])
			Object.assign(provider, {
				globalStateWriteThroughQueue: Promise.resolve(),
				legacyTaskHistoryMigrationComplete: true,
				recoverManagedWorkerArtifacts: recovery,
				reconcileInterruptedSubagentState: vi.fn(async () => undefined),
				reconcileIndependentTaskCompletions: vi.fn(async () => undefined),
			})
		await Promise.all([first, second].map((provider) => (provider as any).initializeTaskHistoryStore()))
		expect(recovery).toHaveBeenCalledOnce()
	})

	it("hydrates one runtime when two views open the same missing history concurrently", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		const entered = barrier()
		const release = barrier()
		const task = makeTask(history.id)
		const hydrate = vi.fn(async () => {
			entered.resolve()
			await release.promise
			await first.addTaskToStack(task)
			return task
		})
		Object.assign(first, { createTaskWithHistoryItemUnderOwnership: hydrate })
		const otherHydrate = vi.fn()
		Object.assign(second, { createTaskWithHistoryItemUnderOwnership: otherHydrate })
		const firstOpen = first.createTaskWithHistoryItem(history)
		await entered.promise
		const secondOpen = second.createTaskWithHistoryItem(history)
		release.resolve()
		expect(await firstOpen).toBe(task)
		expect(await secondOpen).toBe(task)
		expect(hydrate).toHaveBeenCalledOnce()
		expect(otherHydrate).not.toHaveBeenCalled()
		expect(task.abortTask).not.toHaveBeenCalled()
	})

	it.each(["history", "editor"])("borrows a same-owner task started during %s lookup", async (view) => {
		const provider = makeProvider(storage())
		const entered = barrier()
		const release = barrier()
		const task = makeTask(history.id)
		const publish = vi.fn()
		Object.assign(provider, {
			webviewAcceptsTaskMessages: true,
			scheduleVisibleTranscript: publish,
			getTaskWithId: async () => {
				entered.resolve()
				await release.promise
				return { historyItem: history }
			},
		})
		const opening =
			view === "history"
				? provider.showTaskWithId(history.id)
				: provider.restoreEditorTask(history.id, () => true)
		await entered.promise
		await provider.addTaskToStack(task, { focus: false })
		release.resolve()
		await expect(opening).resolves.toBe(true)
		expect(task.abortTask).not.toHaveBeenCalled()
		expect(provider.getCurrentTask()).toBe(task)
		expect(provider.getLiveTask(history.id)).toBe(task)
		expect(publish).toHaveBeenCalledExactlyOnceWith(task.taskId, 1)
	})

	it("releases the failed restore and reads the saved chat again on retry", async () => {
		const provider = makeProvider(storage())
		const error = new Error("history read failed")
		const entered = barrier()
		const release = barrier()
		const failed = Object.assign(makeTask(history.id), {
			historyHydrationReady: release.promise.then(() => {
				throw error
			}),
			dispose: vi.fn(),
			waitForTermination: vi.fn(async () => undefined),
		})
		const retry = makeTask(history.id)
		Object.assign(provider, { getTaskWithId: async () => ({ historyItem: history }) })
		vi.mocked(Task).mockImplementationOnce(function (options) {
			options.onCreated?.(failed)
			entered.resolve()
			return failed
		})
		const opening = provider.showTaskWithId(history.id)
		await entered.promise
		release.resolve()
		await expect(opening).rejects.toBe(error)
		expect(failed.abortTask).not.toHaveBeenCalled()
		expect(failed.dispose).toHaveBeenCalledOnce()
		expect(provider.getLiveTask(history.id)).toBeUndefined()
		expect(provider.getTaskStackSize()).toBe(0)
		vi.mocked(Task).mockImplementationOnce(function (options) {
			options.onCreated?.(retry)
			return retry
		})
		await expect(provider.showTaskWithId(history.id)).resolves.toBe(true)
		expect(provider.getCurrentTask()).toBe(retry)
	})

	it("registers a restored task before its constructor can start a history loop", async () => {
		const provider = makeProvider(storage())
		const task = makeTask(history.id)
		vi.mocked(Task).mockImplementationOnce(function (options) {
			options.onCreated?.(task)
			expect(provider.getLiveTask(history.id)).toBe(task)
			expect(provider.getTaskOwner(history.id)).toBe(provider)
			return task
		})
		expect(await provider.createTaskWithHistoryItem(history, { preserveExisting: true })).toBe(task)
	})

	it("rejects a cold restore when its provider closes during profile lookup", async () => {
		const provider = makeProvider(storage())
		const entered = barrier()
		const release = barrier()
		vi.spyOn(provider.providerSettingsManager, "listConfig").mockImplementationOnce(async () => {
			entered.resolve()
			await release.promise
			return [{ id: "default-profile", name: "default", apiProvider: "openai" }]
		})
		const task = makeTask(history.id)
		const constructed = vi.fn()
		vi.mocked(Task).mockImplementationOnce(function (options) {
			constructed()
			options.onCreated?.(task)
			return task
		})
		const restoring = Promise.allSettled([provider.createTaskWithHistoryItem(history, { preserveExisting: true })])
		await entered.promise
		try {
			await provider.dispose()
		} finally {
			release.resolve()
			await restoring
			vi.mocked(Task).mockReset()
		}

		expect(await restoring).toEqual([
			{ status: "rejected", reason: new Error("Cannot restore a task in a disposed provider") },
		])
		expect(constructed).not.toHaveBeenCalled()
		expect(provider.getLiveTask(history.id)).toBeUndefined()
		expect(provider.postTaskStateToWebview).not.toHaveBeenCalled()
	})

	it.each(["allowedMaxCost", "allowedMaxRequests"] as const)(
		"suppresses optional presentation calls before restoring a task with finite positive %s",
		async (budget) => {
			const provider = makeProvider(storage())
			vi.spyOn(provider.contextProxy, "getValues").mockReturnValue({
				currentApiConfigName: "default",
				[budget]: 1,
			})
			const task = makeTask(history.id)
			vi.mocked(Task).mockImplementationOnce(function (options) {
				expect(options.presentationModelCalls).toBe(false)
				options.onCreated?.(task)
				return task
			})

			await provider.createTaskWithHistoryItem(history, { preserveExisting: true, startTask: false })
		},
	)

	it("keeps a live task's presentation opt-out when its older history snapshot is restored", async () => {
		const provider = makeProvider(storage())
		const oldTask = makeTask(history.id)
		Object.assign(oldTask, { presentationModelCalls: false })
		await provider.addTaskToStack(oldTask)
		const restored = makeTask(history.id)
		vi.mocked(Task).mockImplementationOnce(function (options) {
			expect(options.presentationModelCalls).toBe(false)
			options.onCreated?.(restored)
			return restored
		})

		await provider.createTaskWithHistoryItem(history, { preserveExisting: true, startTask: false })
	})

	it("replaces the original runtime after an independent close moves its stack position", async () => {
		const owner = makeProvider(storage())
		const first = makeTask("first")
		const previous = makeTask(history.id)
		const remaining = makeTask("remaining")
		for (const task of [first, previous, remaining]) await owner.addTaskToStack(task)
		const entered = barrier()
		const release = barrier()
		vi.mocked(previous.abortTask).mockImplementationOnce(async () => {
			entered.resolve()
			await release.promise
		})
		const replacement = makeTask(history.id)
		vi.mocked(Task).mockImplementationOnce(function (options) {
			options.onCreated?.(replacement)
			return replacement
		})

		const restoring = owner.createTaskWithHistoryItem(history, { preserveExisting: true, startTask: false })
		try {
			await entered.promise
			await owner.removeTaskFromStack({ taskId: first.taskId })
		} finally {
			release.resolve()
			await restoring
		}

		expect(owner.getLiveTask(previous.taskId)).toBe(replacement)
		expect(owner.getLiveTask(remaining.taskId)).toBe(remaining)
		expect(owner.getCurrentTaskStack()).toEqual([replacement.taskId, remaining.taskId])
	})

	it("keeps a retained child selected when a background follow-up replaces its runtime", async () => {
		const host = storage()
		const sidebar = makeProvider(host)
		const editor = makeProvider(host)
		Object.assign(editor, { renderContext: "editor" })
		const parent = makeTask("parent")
		const childLink = { taskKind: "subagent", parentTaskId: parent.taskId } as const
		const childHistory: HistoryItem = { ...history, ...childLink, apiConfigName: "default" }
		const previous = Object.assign(makeTask(childHistory.id), childLink)
		const replacement = Object.assign(makeTask(childHistory.id), childLink)
		await editor.addTaskToStack(parent)
		await sidebar.addTaskToStack(previous, { focus: false })
		expect(sidebar.getCurrentTask()).toBeUndefined()

		const entered = barrier()
		const release = barrier()
		vi.spyOn(sidebar.providerSettingsManager, "listConfig").mockImplementationOnce(async () => {
			entered.resolve()
			await release.promise
			return [{ id: "default-profile", name: "default", apiProvider: "openai" }]
		})
		vi.mocked(Task).mockImplementationOnce(function (options) {
			options.onCreated?.(replacement)
			return replacement
		})
		const restoring = sidebar.createTaskWithHistoryItem(
			{ ...childHistory, parentTask: parent, rootTask: parent },
			{ background: true, preserveExisting: true, startTask: false },
		)
		try {
			await entered.promise
			await sidebar.focusTask(previous.taskId)
			expect(sidebar.getCurrentTask()).toBe(previous)
		} finally {
			release.resolve()
			await restoring
		}

		expect(sidebar.getCurrentTask()).toBe(replacement)
		expect(editor.getCurrentTask()).toBe(parent)
		expect(editor.getLiveTask(previous.taskId)).toBe(replacement)
		await sidebar.postTaskSessionStateToWebview({ includeManagedAgentTree: false })
		expect(sidebar.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "state",
			state: expect.objectContaining({
				currentView: { type: "task", taskId: replacement.taskId },
				currentTaskId: replacement.taskId,
				activeTaskId: replacement.taskId,
			}),
		})
	})

	it("routes explicit cancellation to the canonical owner without borrowing its focus", async () => {
		const host = storage()
		const owner = makeProvider(host)
		const borrower = makeProvider(host)
		const task = makeTask("target")
		const other = makeTask("other")
		await owner.addTaskToStack(task)
		await owner.addTaskToStack(other)
		await borrower.focusTask(task.taskId)
		const cancel = vi.spyOn(owner, "cancelTask").mockResolvedValue(undefined)
		await borrower.cancelTask(task.taskId, "webview_stop")
		expect(cancel).toHaveBeenCalledWith(task.taskId, "webview_stop", undefined)
		expect(owner.getActiveTaskId()).toBe(other.taskId)
		expect(borrower.getActiveTaskId()).toBe(task.taskId)
	})

	it("projects task updates to both views and queues only to matching selections", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		await first.addTaskToStack(makeTask("first"))
		await second.addTaskToStack(makeTask("second"))
		const message = { ts: 1, type: "say" as const, say: "text" as const, text: "progress" }
		await first.postTaskMessageToWebview("messageCreated", "first", message)
		expect(second.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ taskId: "first", type: "messageCreated" }),
		)
		vi.mocked(first.postMessageToWebview).mockClear()
		vi.mocked(second.postMessageToWebview).mockClear()
		await first.postTaskQueueToWebview("first", [])
		expect(first.postMessageToWebview).toHaveBeenCalledOnce()
		expect(second.postMessageToWebview).not.toHaveBeenCalled()
		await first.postTaskSessionStateToWebview()
		expect(second.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ state: expect.objectContaining({ activeTaskId: "second" }) }),
		)
	})

	it("dispatches a passive row to both selected views without joining a slow peer", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		const task = makeTask("shared")
		await first.addTaskToStack(task)
		await second.focusTask(task.taskId)
		const peerTransport = vi.mocked(second.postMessageToWebview)
		peerTransport.mockClear()
		const release = barrier()
		let peerSettled = false
		peerTransport.mockImplementationOnce(async () => {
			await release.promise
			peerSettled = true
		})
		const row = { ts: 1, type: "say" as const, say: "api_req_started" as const, text: "pending" }

		try {
			expect(first.postBackgroundTaskMessageToWebview(task.taskId, row)).toBeUndefined()
			expect(first.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({ type: "messageCreated", taskId: task.taskId, alphaMessage: row }),
			)
			await first.postTaskMessageToWebview("messageUpdated", task.taskId, { ...row, text: "finished" })
			expect(peerSettled).toBe(false)
			const [created, updated] = peerTransport.mock.calls.map(([message]) => message)
			expect(created).toMatchObject({ type: "messageCreated", taskId: task.taskId, alphaMessage: row })
			expect(updated).toMatchObject({ type: "messageUpdated", taskId: task.taskId })
			expect(updated.alphaMessagesSeq).toBeGreaterThan(created.alphaMessagesSeq!)
		} finally {
			release.resolve()
		}
	})

	it("keeps a live reasoning row moving while another webview is initializing", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		const task = makeTask("shared")
		await first.addTaskToStack(task)
		await second.focusTask(task.taskId)
		first.isViewLaunched = true
		const peerTransport = vi.mocked(second.postMessageToWebview)
		peerTransport.mockClear()
		const release = barrier()
		peerTransport.mockImplementationOnce(() => release.promise)
		const row = { ts: 1, type: "say" as const, say: "reasoning" as const, text: "The", partial: true }
		let sent = false
		const initial = first.postTaskMessageToWebview("messageCreated", task.taskId, row).then(() => {
			sent = true
		})

		try {
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(sent).toBe(true)
			expect(peerTransport).not.toHaveBeenCalled()
			const continuation = { ...row, text: "The first check is still running." }
			await first.postTaskMessageToWebview("messageUpdated", task.taskId, continuation)
			expect(first.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({ type: "messageUpdated", alphaMessage: continuation }),
			)
			expect(peerTransport).not.toHaveBeenCalled()

			peerTransport.mockReset().mockResolvedValue(undefined)
			second.isViewLaunched = true
			const complete = { ...continuation, partial: false }
			await first.postTaskMessageToWebview("messageUpdated", task.taskId, complete)
			expect(peerTransport).toHaveBeenCalledWith(
				expect.objectContaining({ type: "messageUpdated", alphaMessage: complete }),
			)
		} finally {
			release.resolve()
			await initial
		}
	})

	it("streams the full thinking row to a ready view while a launched peer is stalled", async () => {
		const host = storage()
		const slow = makeProvider(host)
		const ready = makeProvider(host)
		const task = makeTask("shared")
		await slow.addTaskToStack(task)
		await ready.focusTask(task.taskId)
		for (const view of [slow, ready]) {
			view.isViewLaunched = true
			vi.mocked(view.postMessageToWebview).mockClear()
		}
		const release = barrier()
		const slowTransport = vi.mocked(slow.postMessageToWebview)
		slowTransport.mockImplementationOnce(() => release.promise)
		const row = { ts: 1, type: "say" as const, say: "reasoning" as const, text: "I", partial: true }
		const sentence = "I should check the result."
		const stream = (async () => {
			await slow.postTaskMessageToWebview("messageCreated", task.taskId, row)
			for (let length = 2; length <= sentence.length; length++) {
				await slow.postTaskMessageToWebview("messageUpdated", task.taskId, {
					...row,
					text: sentence.slice(0, length),
				})
			}
		})()

		try {
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(ready.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({ type: "messageUpdated", alphaMessage: { ...row, text: sentence } }),
			)
			expect(slowTransport).toHaveBeenCalledTimes(1)
		} finally {
			release.resolve()
			await stream
		}
		await new Promise<void>((resolve) => setImmediate(resolve))
		expect(slowTransport).toHaveBeenCalledTimes(2)
		expect(slowTransport).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "messageUpdated", alphaMessage: { ...row, text: sentence } }),
		)
	})

	it("sends final thinking immediately and discards its buffered partial", async () => {
		const view = makeProvider(storage())
		const task = makeTask("final-thinking")
		await view.addTaskToStack(task)
		view.isViewLaunched = true
		const release = barrier()
		const transport = vi.mocked(view.postMessageToWebview).mockClear()
		transport.mockImplementationOnce(() => release.promise)
		const row = { ts: 1, type: "say" as const, say: "reasoning" as const, text: "I", partial: true }
		const first = view.postTaskMessageToWebview("messageCreated", task.taskId, row)
		const final = { ...row, text: "I checked the result.", partial: false }
		try {
			await view.postTaskMessageToWebview("messageUpdated", task.taskId, { ...row, text: "I checked" })
			await view.postTaskMessageToWebview("messageUpdated", task.taskId, final)
			expect(transport).toHaveBeenLastCalledWith(expect.objectContaining({ alphaMessage: final }))
		} finally {
			release.resolve()
			await first
		}
		expect(transport).toHaveBeenCalledTimes(2)
	})

	it("streams growing chat rows to the selected view and sends revision-only previews to another chat", async () => {
		const host = storage()
		const selected = makeProvider(host)
		const peer = makeProvider(host)
		const task = makeTask("stream")
		await selected.addTaskToStack(task)
		await peer.addTaskToStack(makeTask("other"))
		for (const provider of [selected, peer]) {
			provider.isViewLaunched = true
			vi.mocked(provider.postMessageToWebview).mockClear()
		}

		const row = { ts: 1, type: "say" as const, say: "text" as const, partial: true }
		const previews = Array.from({ length: 512 }, (_, index) => ({
			...row,
			text: "a".repeat(128 * (index + 1)),
		}))
		const complete = { ...previews.at(-1)!, partial: false }
		for (const [index, preview] of previews.entries()) {
			task.alphaMessages[0] = preview
			await selected.postTaskMessageToWebview(
				index === 0 ? "messageCreated" : "messageUpdated",
				task.taskId,
				preview,
			)
		}
		task.alphaMessages[0] = complete
		await selected.postTaskMessageToWebview("messageUpdated", task.taskId, complete)

		const selectedPosts = vi.mocked(selected.postMessageToWebview).mock.calls.map(([message]) => message)
		const peerPosts = vi.mocked(peer.postMessageToWebview).mock.calls.map(([message]) => message)
		expect(selectedPosts.map((post) => post.alphaMessage)).toEqual([...previews, complete])
		expect(peerPosts).toHaveLength(selectedPosts.length)
		expect(peerPosts[0]).toMatchObject({ type: "messageCreated", alphaMessage: previews[0] })
		for (const [index, post] of peerPosts.slice(1, -1).entries()) {
			expect(post).toEqual({ type: "taskMetadataUpdated", liveTask: selectedPosts[index + 1].liveTask })
		}
		expect(peerPosts.at(-1)).toMatchObject({ type: "messageUpdated", alphaMessage: complete })
		const jsonBytes = (posts: typeof selectedPosts) =>
			posts.reduce((total, post) => total + Buffer.byteLength(JSON.stringify(post)), 0)
		expect(jsonBytes(peerPosts)).toBeLessThan(jsonBytes(selectedPosts) * 0.02)

		const scheduleTranscript = vi.mocked(peer["scheduleVisibleTranscript"])
		scheduleTranscript.mockImplementation(AlphaProvider.prototype["scheduleVisibleTranscript"])
		await peer.focusTask(task.taskId)
		expect(peer.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({ currentTaskId: task.taskId, alphaMessages: [complete] }),
			}),
		)
	})

	it("coalesces revision-only previews on a stalled peer without delaying the selected stream", async () => {
		const host = storage()
		const selected = makeProvider(host)
		const peer = makeProvider(host)
		const task = makeTask("stream")
		await selected.addTaskToStack(task)
		await peer.addTaskToStack(makeTask("other"))
		for (const provider of [selected, peer]) {
			provider.isViewLaunched = true
			vi.mocked(provider.postMessageToWebview).mockClear()
		}

		const transport = vi.mocked(peer.postMessageToWebview)
		const release = barrier()
		const sentLatestMetadata = barrier()
		const row = { ts: 1, type: "say" as const, say: "reasoning" as const, partial: true, text: "one" }
		transport.mockImplementationOnce(() => release.promise)
		transport.mockImplementationOnce(async () => sentLatestMetadata.resolve())
		const first = selected.postTaskMessageToWebview("messageUpdated", task.taskId, row)

		try {
			const newest = { ...row, text: "one two three" }
			await selected.postTaskMessageToWebview("messageUpdated", task.taskId, { ...row, text: "one two" })
			await selected.postTaskMessageToWebview("messageUpdated", task.taskId, newest)
			expect(transport).toHaveBeenCalledTimes(1)
			expect(selected.postMessageToWebview).toHaveBeenLastCalledWith(
				expect.objectContaining({ type: "messageUpdated", alphaMessage: newest }),
			)
		} finally {
			release.resolve()
			await first
		}

		await sentLatestMetadata.promise
		const [firstMetadata, latestMetadata] = transport.mock.calls.map(([message]) => message)
		expect(firstMetadata.type).toBe("taskMetadataUpdated")
		expect(latestMetadata).toEqual({
			type: "taskMetadataUpdated",
			liveTask: expect.objectContaining({
				id: task.taskId,
				transcriptRevision: sessions(selected).getTranscriptRevision(task.taskId),
			}),
		})
		expect(transport).toHaveBeenCalledTimes(2)
	})

	it("keeps the selected transcript out of overlapping previews from ten background tasks", async () => {
		const view = makeProvider(storage())
		const registry = sessions(view)
		registry.setMaxLiveTasks(11)
		const parent = makeTask("selected-parent")
		parent.alphaMessages.push({ ts: 1, type: "say", say: "text", text: "Selected parent history" })
		await view.addTaskToStack(parent)
		const children = Array.from({ length: 10 }, (_, index) => makeTask(`child-${index}`))
		for (const child of children) registry.register(child, { focus: false })
		view.isViewLaunched = true

		const transport = vi.mocked(view.postMessageToWebview).mockClear()
		const release = barrier()
		transport.mockImplementationOnce(() => release.promise)
		const row = { ts: 1, type: "say" as const, say: "text" as const, text: "Working", partial: true }
		const first = view.postTaskMessageToWebview("messageUpdated", children[0].taskId, row)
		try {
			await Promise.all(
				children.slice(1).map((child) => view.postTaskMessageToWebview("messageUpdated", child.taskId, row)),
			)
			expect(transport).toHaveBeenCalledTimes(1)
		} finally {
			release.resolve()
			await first
		}

		const posts = transport.mock.calls.map(([message]) => message)
		expect(posts.some((message) => message.state?.alphaMessages !== undefined)).toBe(false)
		expect(posts.some((message) => message.alphaMessage !== undefined)).toBe(false)
		const revisions = Object.fromEntries(
			children.map(({ taskId }) => [
				taskId,
				expect.objectContaining({
					transcriptRevision: registry.getTranscriptRevision(taskId),
				}),
			]),
		)
		expect(posts).toContainEqual(
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({ liveTasksById: expect.objectContaining(revisions) }),
			}),
		)
	})

	it("refreshes the selected transcript when a slow view missed updates to different rows", async () => {
		const view = makeProvider(storage())
		const task = makeTask("interleaved-previews")
		await view.addTaskToStack(task)
		view.isViewLaunched = true
		const published = view["publishedTaskTranscriptRevisions"]
		const initialRevision = sessions(view).getTranscriptRevision(task.taskId)!
		published.set(task.taskId, initialRevision)
		const release = barrier()
		const transport = vi.mocked(view.postMessageToWebview).mockClear()
		transport.mockImplementationOnce(() => release.promise)
		const thought = { ts: 1, type: "say" as const, say: "reasoning" as const, text: "I", partial: true }
		const answer = { ...thought, ts: 2, say: "text" as const, text: "A" }
		const first = view.postTaskMessageToWebview("messageCreated", task.taskId, thought)
		try {
			task.alphaMessages.push({ ...thought, text: "I checked." }, { ...answer, text: "All done." })
			await view.postTaskMessageToWebview("messageUpdated", task.taskId, task.alphaMessages[0])
			await view.postTaskMessageToWebview("messageCreated", task.taskId, answer)
			expect(published.get(task.taskId)).toBe(initialRevision)
			await view.postTaskMessageToWebview("messageUpdated", task.taskId, task.alphaMessages[1])
			expect(transport).toHaveBeenCalledTimes(2)
		} finally {
			release.resolve()
			await first
		}
		const snapshots = transport.mock.calls.map(([message]) => message.state).filter((state) => state?.alphaMessages)
		expect(snapshots).toEqual([
			expect.objectContaining({ currentTaskId: task.taskId, alphaMessages: task.alphaMessages }),
		])
		expect(snapshots[0]?.alphaMessagesSeq).toBeGreaterThan(transport.mock.calls[1][0].alphaMessagesSeq!)
		expect(published.get(task.taskId)).toBe(sessions(view).getTranscriptRevision(task.taskId))
	})

	it("delivers a buffered foreground row after unrelated background output without resending history", async () => {
		const view = makeProvider(storage())
		const other = makeTask("background")
		const task = makeTask("foreground")
		await view.addTaskToStack(other)
		await view.addTaskToStack(task)
		view.isViewLaunched = true
		const row = { ts: 1001, type: "say" as const, say: "text" as const, partial: true, text: "A" }
		const next = { ...row, text: "A little more" }
		for (let ts = 1; ts <= 1000; ts++) {
			task.alphaMessages.push({ ts, type: "say", say: "text", text: "x".repeat(1000) })
		}
		task.alphaMessages.push(row)
		const transport = vi.mocked(view.postMessageToWebview).mockClear()
		const release = barrier()
		transport.mockImplementationOnce(() => release.promise)
		const first = view.postTaskMessageToWebview("messageCreated", task.taskId, row)
		try {
			task.alphaMessages[1000] = next
			await view.postTaskMessageToWebview("messageUpdated", task.taskId, next)
			await view.postTaskMessageToWebview("messageCreated", other.taskId, {
				ts: 4,
				type: "say",
				say: "command_output",
				text: "done",
			})
		} finally {
			release.resolve()
			await first
		}
		const afterBackground = transport.mock.calls.slice(2).map(([message]) => message)
		expect(Buffer.byteLength(JSON.stringify(afterBackground))).toBeLessThan(4096)
		expect(afterBackground).toEqual([
			expect.objectContaining({ type: "messageUpdated", taskId: task.taskId, alphaMessage: next }),
		])
	})

	it("consumes an exceptional transport rejection for a passive row", async () => {
		const provider = makeProvider(storage())
		const task = makeTask("target")
		await provider.addTaskToStack(task)
		const logged = barrier()
		vi.mocked(provider.log).mockImplementationOnce(() => logged.resolve())
		vi.mocked(provider.postMessageToWebview).mockRejectedValueOnce(new Error("private transport detail"))

		provider.postBackgroundTaskMessageToWebview(task.taskId, {
			ts: 1,
			type: "ask",
			ask: "command",
			isAnswered: true,
		})

		await logged.promise
		expect(provider.log).toHaveBeenCalledWith("Failed to publish background task message")
	})

	it.each(["messages", "todos"] as const)(
		"reserves %s broadcast sequences across views before a transport yields",
		async (surface) => {
			const host = storage()
			const first = makeProvider(host)
			const second = makeProvider(host)
			const task = makeTask("shared")
			await first.addTaskToStack(task)
			await second.focusTask(task.taskId)
			for (const provider of [first, second]) vi.mocked(provider.postMessageToWebview).mockClear()
			const entered = barrier()
			const release = barrier()
			vi.mocked(first.postMessageToWebview).mockImplementationOnce(async () => {
				entered.resolve()
				await release.promise
			})
			const broadcast = (text: string) =>
				surface === "messages"
					? first.postTaskMessageToWebview("messageUpdated", task.taskId, {
							ts: 1,
							type: "say",
							say: "text",
							text,
						})
					: first.postTaskTodosToWebview(task.taskId, [{ id: "todo", content: text, status: "pending" }])
			const older = broadcast("older")
			await entered.promise
			await broadcast("newer")
			release.resolve()
			await older
			const publications = vi.mocked(second.postMessageToWebview).mock.calls.map(([message]) => {
				if (message.type === "messageUpdated") {
					return { text: message.alphaMessage?.text, sequence: message.alphaMessagesSeq ?? 0 }
				}
				return {
					text: message.state?.currentTaskTodos?.[0].content,
					sequence: message.state?.currentTaskTodosSeq ?? 0,
				}
			})
			expect(publications).toHaveLength(2)
			expect(publications.sort((a, b) => a.sequence - b.sequence).map(({ text }) => text)).toEqual([
				"older",
				"newer",
			])
		},
	)

	it("shares prepared-task capacity across providers before preparation yields", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		await first.addTaskToStack(makeTask("first-root"))
		await second.addTaskToStack(makeTask("second-root"))
		await Promise.all([(first as any).agentControlStoreReady, (second as any).agentControlStoreReady])
		;(first as any).reserveSubagentSlots("first-group", "first-root", 1, 3, 2)
		expect(() => (second as any).reserveSubagentSlots("second-group", "second-root", 1, 3, 2)).toThrow(
			"Not enough task capacity",
		)
		;(first as any).releaseSubagentGroup("first-group")
		expect(() => (second as any).reserveSubagentSlots("second-group", "second-root", 1, 3, 2)).not.toThrow()
	})

	it("publishes consumed input with its queue receipt only to views selecting the task", async () => {
		const host = storage()
		const owner = makeProvider(host)
		const borrowed = makeProvider(host)
		const unrelated = makeProvider(host)
		const task = makeTask("input-task")
		task.alphaMessages.push({ ts: 1, type: "say", say: "user_feedback", text: "accepted input" })
		await owner.addTaskToStack(task)
		await borrowed.focusTask(task.taskId)
		await unrelated.addTaskToStack(makeTask("different-task"))
		for (const provider of [owner, borrowed, unrelated]) vi.mocked(provider.postMessageToWebview).mockClear()
		await owner.postTaskQueueToWebview(task.taskId, [], { includeTranscript: true })
		for (const provider of [owner, borrowed]) {
			expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
				type: "state",
				state: {
					currentTaskId: task.taskId,
					messageQueue: [],
					messageQueueSeq: expect.any(Number),
					alphaMessages: task.alphaMessages,
					alphaMessagesSeq: expect.any(Number),
					alphaMessagesRevision: 3,
					taskStateSeq: expect.any(Number),
					taskNavigationGeneration: provider.getTaskNavigationGeneration(),
				},
			})
		}
		expect(unrelated.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("acknowledges durable admission only after persistence and deduplicates a retry", async () => {
		const provider = makeProvider(storage())
		const task = makeTask("queue")
		const saveEntered = barrier()
		const saved = barrier()
		Object.assign(task, {
			messageQueueService: new MessageQueueService({
				load: async () => [],
				save: async () => {
					saveEntered.resolve()
					await saved.promise
				},
			}),
		})
		await provider.addTaskToStack(task)
		let acknowledged = false
		const admission = provider
			.queueMessageForTaskDurably(task.taskId, "guidance", undefined, "request-id")
			.then((accepted) => {
				acknowledged = accepted
			})
		await saveEntered.promise
		expect(acknowledged).toBe(false)
		saved.resolve()
		await admission
		expect(acknowledged).toBe(true)
		expect(await provider.queueMessageForTaskDurably(task.taskId, "guidance", undefined, "request-id")).toBe(true)
		expect(task.messageQueueService.messages).toHaveLength(1)
	})

	it("persists the child ID on its initiating legacy ask and moves only views selecting that parent", async () => {
		const host = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-legacy-link-"))
		try {
			const owner = makeProvider(host)
			const borrower = makeProvider(host)
			const parent = Object.assign(makeTask("parent"), {
				flushPendingToolResultsToHistory: vi.fn(async () => true),
				getTaskApiConfigName: vi.fn(async () => "default"),
				alphaMessages: [
					{
						ts: 1,
						type: "ask",
						ask: "tool",
						text: JSON.stringify({ tool: "newTask" }),
						childTaskId: "older-child",
					},
					{ ts: 2, type: "ask", ask: "tool", text: JSON.stringify({ tool: "newTask" }) },
				],
			}) as unknown as Task
			const other = makeTask("other")
			const child = Object.assign(makeTask("new-child"), { start: vi.fn() })
			await owner.addTaskToStack(parent)
			await owner.addTaskToStack(other)
			await borrower.focusTask(parent.taskId)
			vi.spyOn(owner, "getModeProviderProfile" as any).mockResolvedValue(undefined)
			vi.spyOn(owner, "getProviderProfile" as any).mockResolvedValue("default")
			vi.spyOn(owner, "getTaskWithId").mockResolvedValue({
				historyItem: { ...history, id: parent.taskId },
			} as any)
			vi.spyOn(owner, "updateTaskHistory").mockResolvedValue([])
			vi.spyOn(owner, "createTask").mockImplementation(async (_text, _images, _parent, options) => {
				await owner.addTaskToStack(child, { focus: !options?.background })
				return child
			})
			await borrower.delegateParentAndOpenChild({
				parentTaskId: parent.taskId,
				message: "child objective",
				initialTodos: [],
				mode: "code",
			})
			const messages = await readTaskMessages({ globalStoragePath: host, taskId: parent.taskId })
			expect(messages[0].childTaskId).toBe("older-child")
			expect(messages[1].childTaskId).toBe(child.taskId)
			expect(child.start).toHaveBeenCalledOnce()
			expect(owner.getActiveTaskId()).toBe(other.taskId)
			expect(borrower.getActiveTaskId()).toBe(child.taskId)
		} finally {
			await fs.rm(host, { recursive: true, force: true })
		}
	})
})

describe("AlphaProvider final history disposal", () => {
	it("starts cleanup for sidebar and editor providers and joins both before global shutdown", async () => {
		const sidebar = makeProvider(storage())
		const editor = makeProvider(storage())
		Object.assign(editor, { renderContext: "editor" })
		const held = barrier()
		const disposeSidebar = vi.spyOn(sidebar, "dispose").mockImplementationOnce(() => held.promise)
		const disposeEditor = vi.spyOn(editor, "dispose").mockResolvedValue(undefined)
		let settled = false
		const closing = AlphaProvider.disposeAll().then(() => {
			settled = true
		})
		try {
			expect(disposeSidebar).toHaveBeenCalledOnce()
			expect(disposeEditor).toHaveBeenCalledOnce()
			await Promise.resolve()
			expect(settled).toBe(false)
		} finally {
			held.resolve()
			await closing
		}
	})

	it("joins other provider cleanup before reporting an aggregated failure", async () => {
		const sidebar = makeProvider(storage())
		const editor = makeProvider(storage())
		const failure = new Error("Sidebar cleanup failed")
		const held = barrier()
		vi.spyOn(sidebar, "dispose").mockRejectedValue(failure)
		const disposeEditor = vi.spyOn(editor, "dispose").mockImplementationOnce(() => held.promise)
		let settled = false
		const closing = AlphaProvider.disposeAll()
		const outcome = closing.then(
			() => {
				settled = true
			},
			(error: unknown) => {
				settled = true
				return error
			},
		)
		try {
			expect(disposeEditor).toHaveBeenCalledOnce()
			await Promise.resolve()
			expect(settled).toBe(false)
		} finally {
			held.resolve()
		}
		const error = await outcome
		expect(error).toBeInstanceOf(AggregateError)
		expect((error as AggregateError).errors).toEqual([failure])
	})

	it("keeps provider disposal pending until the final history write settles", async () => {
		const owner = makeProvider(storage())
		const entered = barrier()
		const release = barrier()
		const history = Reflect.get(owner, "taskHistoryStore") as TaskHistoryStore
		vi.spyOn(history, "dispose").mockImplementation(async () => {
			entered.resolve()
			await release.promise
		})
		let closed = false
		const closing = owner.dispose().then(() => {
			closed = true
		})
		await entered.promise
		let closedBeforeRelease = false
		try {
			await new Promise<void>((resolve) => setImmediate(resolve))
			closedBeforeRelease = closed
		} finally {
			release.resolve()
			await closing
		}
		expect(closedBeforeRelease).toBe(false)
	})

	it("retains final history disposal failure for a caller and retries cleanup explicitly", async () => {
		const owner = makeProvider(storage())
		const failure = new Error("controlled final history disposal failure")
		const rejected = Promise.reject(failure)
		void rejected.catch(() => undefined)
		const history = Reflect.get(owner, "taskHistoryStore") as TaskHistoryStore
		const dispose = vi
			.spyOn(history, "dispose")
			.mockImplementationOnce(() => rejected)
			.mockResolvedValue(undefined)
		const [result] = await Promise.allSettled([owner.dispose()])
		expect(result).toEqual({ status: "rejected", reason: failure })
		await owner.dispose()
		expect(dispose).toHaveBeenCalledTimes(2)
	})
})

describe("AlphaProvider task admission", () => {
	beforeEach(() => vi.mocked(Task).mockReset())

	function prepareTask(taskId: string) {
		const task = Object.assign(makeTask(taskId), {
			start: vi.fn(),
			persistFrozenSubagentInstructions: vi.fn(async () => undefined),
		})
		vi.mocked(Task).mockImplementationOnce(function () {
			return task
		})
		return task
	}

	it.each(["live", "saved"] as const)(
		"rejects a replay of an explicit %s root ID before changing settings or approving a prior completion",
		async (location) => {
			const host = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-root-replay-"))
			const owner = makeProvider(host)
			const taskId = "original-root"
			const completion = Object.assign(makeTask("previous-root"), {
				taskAsk: { ask: "completion_result" },
				approveAsk: vi.fn(() => sessions(owner).markLifecycle("previous-root", TaskLifecycleState.Completed)),
			})
			const setValues = vi.spyOn(owner, "setValues").mockResolvedValue(undefined)
			const savedBytes = Buffer.from('[{"ts":1,"type":"say","say":"text","text":"Original input"}]')
			const savedPath = path.join(host, "tasks", taskId, GlobalFileNames.uiMessages)
			try {
				await owner.addTaskToStack(completion)
				if (location === "live") {
					const originalOwner = makeProvider(host)
					await originalOwner.addTaskToStack(makeTask(taskId))
				} else {
					await fs.mkdir(path.dirname(savedPath), { recursive: true })
					await fs.writeFile(savedPath, savedBytes)
				}
				prepareTask(taskId)

				await expect(
					owner.createTask("Replayed input", undefined, undefined, { taskId }, { mode: "code" }),
				).rejects.toThrow(`Task ${taskId} already exists`)
				expect(Task).not.toHaveBeenCalled()
				expect(setValues).not.toHaveBeenCalled()
				expect(completion.approveAsk).not.toHaveBeenCalled()
				expect(owner.getActiveTaskId()).toBe(completion.taskId)
				if (location === "saved") {
					expect(owner.getLiveTask(taskId)).toBeUndefined()
					expect(await fs.readFile(savedPath)).toEqual(savedBytes)
				} else {
					expect(sessions(owner).getLiveTaskIds()).toEqual([completion.taskId, taskId])
				}
			} finally {
				await fs.rm(host, { recursive: true, force: true })
			}
		},
	)

	it("serializes the same fresh root ID across views before either can retry configuration effects", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		const configuring = barrier()
		const configured = barrier()
		const task = prepareTask("contested-root")
		vi.spyOn(first, "setValues").mockImplementation(async () => {
			configuring.resolve()
			await configured.promise
		})
		const secondSetValues = vi.spyOn(second, "setValues").mockResolvedValue(undefined)
		const submit = (provider: AlphaProvider) =>
			provider.createTask("Same root input", undefined, undefined, { taskId: task.taskId }, { mode: "code" })
		const original = submit(first)
		try {
			await Promise.race([configuring.promise, original])
			const replay = expect(submit(second)).rejects.toThrow(`Task ${task.taskId} already exists`)
			configured.resolve()
			await Promise.all([original, replay])
			expect(task.start).toHaveBeenCalledOnce()
			expect(secondSetValues).not.toHaveBeenCalled()
			expect(second.getLiveTask(task.taskId)).toBe(task)
		} finally {
			configured.resolve()
			await original
		}
	})

	it("joins direct task admission before disposing resources and rejects after configuration resumes", async () => {
		const owner = makeProvider(storage())
		const entered = barrier()
		const configuration = barrier()
		Object.defineProperty(owner, "configurationQueue", {
			value: {
				then(resolve: () => void) {
					entered.resolve()
					return configuration.promise.then(resolve)
				},
			},
		})
		const task = prepareTask("late-task")
		const admission = owner.createTask("late admission", undefined, undefined, { taskId: task.taskId })
		const outcome = Promise.allSettled([admission])
		await entered.promise
		const history = Reflect.get(owner, "taskHistoryStore") as TaskHistoryStore
		const disposing = owner.dispose()
		await new Promise<void>((resolve) => setImmediate(resolve))
		const disposedHistoryBeforeRelease = vi.mocked(history.dispose).mock.calls.length
		configuration.resolve()
		const [result] = await outcome
		await disposing

		expect(disposedHistoryBeforeRelease).toBe(0)
		expect(result).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: expect.stringContaining("disposed provider") }),
		})
		expect(task.start).not.toHaveBeenCalled()
		expect(owner.getLiveTask(task.taskId)).toBeUndefined()
	})

	it("does not start a registered task after its presentation wait is interrupted by disposal", async () => {
		const owner = makeProvider(storage())
		const entered = barrier()
		const presentation = barrier()
		vi.mocked(owner.postTaskStateToWebview).mockImplementationOnce(async () => {
			entered.resolve()
			await presentation.promise
		})
		const task = prepareTask("registered-task")
		const admission = owner.createTask("prepared", undefined, undefined, { taskId: task.taskId })
		const outcome = Promise.allSettled([admission])
		await entered.promise
		const disposing = owner.dispose()
		presentation.resolve()
		const [result] = await outcome
		await disposing

		expect(result.status).toBe("rejected")
		expect(task.start).not.toHaveBeenCalled()
		expect(task.abortTask).toHaveBeenCalledOnce()
		expect(owner.getLiveTask(task.taskId)).toBeUndefined()
	})

	it.each([false, true])(
		"enforces shared capacity in a fresh editor with preserveExisting=%s",
		async (preserveExisting) => {
			const host = storage()
			const sidebar = makeProvider(host)
			const editor = makeProvider(host)
			sessions(sidebar).setMaxLiveTasks(1)
			await sidebar.addTaskToStack(makeTask("running-root"))
			const task = prepareTask("over-capacity")

			await expect(
				editor.createTask("new editor", undefined, undefined, { taskId: task.taskId, preserveExisting }),
			).rejects.toThrow("Maximum live task limit reached")
			expect(task.start).not.toHaveBeenCalled()
			expect(sessions(editor).getLiveTaskIds()).toEqual(["running-root"])
		},
	)

	it("enforces shared capacity when the public API opens a fresh editor", async () => {
		const host = storage()
		const sidebar = makeProvider(host)
		const editor = makeProvider(host)
		sessions(sidebar).setMaxLiveTasks(1)
		const running = makeTask("running-root")
		await sidebar.addTaskToStack(running)
		const task = prepareTask("api-over-capacity")
		vi.mocked(openAlphaInNewTab).mockResolvedValueOnce(editor)
		vi.spyOn(editor, "postStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(editor, "setValues").mockResolvedValue(undefined)
		const api = new API({ appendLine: vi.fn() } as unknown as vscode.OutputChannel, sidebar)

		await expect(
			api.startNewTask({ newTab: true, text: "new editor", configuration: { apiProvider: "openai" } }),
		).rejects.toThrow("Maximum live task limit reached")
		expect(task.start).not.toHaveBeenCalled()
		expect(running.abortTask).not.toHaveBeenCalled()
		expect(sessions(sidebar).getLiveTaskIds()).toEqual([running.taskId])
	})

	it("joins disposal requested synchronously by task construction without waiting on itself", async () => {
		const owner = makeProvider(storage())
		const task = Object.assign(makeTask("construction-disposal"), { start: vi.fn() })
		let disposing: Promise<void> | undefined
		vi.mocked(Task).mockImplementationOnce(function () {
			disposing = owner.dispose()
			return task
		})

		await expect(
			owner.createTask("dispose during construction", undefined, undefined, { taskId: task.taskId }),
		).rejects.toThrow("disposed provider")
		await disposing
		expect(task.start).not.toHaveBeenCalled()
		expect(task.abortTask).toHaveBeenCalledOnce()
		expect(owner.getLiveTask(task.taskId)).toBeUndefined()
	})

	it("routes opposite cross-view child admissions before taking either creation queue", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		sessions(first).setMaxLiveTasks(4)
		const firstParent = makeTask("first-parent")
		const secondParent = makeTask("second-parent")
		await first.addTaskToStack(firstParent)
		await second.addTaskToStack(secondParent)
		const children = new Map(
			["first-child", "second-child"].map((id) => [id, Object.assign(makeTask(id), { start: vi.fn() })]),
		)
		vi.mocked(Task).mockImplementation(function (options) {
			return children.get(options?.taskId ?? "")!
		})

		const tasks = await Promise.all([
			first.createTask("second child", undefined, secondParent, { taskId: "second-child" }),
			second.createTask("first child", undefined, firstParent, { taskId: "first-child" }),
		])
		expect(tasks.map(({ taskId }) => taskId)).toEqual(["second-child", "first-child"])
		expect(sessions(first).getOwner("first-child")).toBe(sessions(first))
		expect(sessions(second).getOwner("second-child")).toBe(sessions(second))
	})

	it("reuses a released replacement slot at the shared maximum", async () => {
		const owner = makeProvider(storage())
		sessions(owner).setMaxLiveTasks(1)
		const previous = makeTask("previous")
		await owner.addTaskToStack(previous)
		const replacement = prepareTask("replacement")

		await expect(
			owner.createTask("replacement", undefined, undefined, {
				taskId: replacement.taskId,
				preserveExisting: false,
			}),
		).resolves.toBe(replacement)
		expect(previous.abortTask).toHaveBeenCalledOnce()
		expect(replacement.start).toHaveBeenCalledOnce()
		expect(sessions(owner).getLiveTaskIds()).toEqual([replacement.taskId])
	})

	it("retains a failed construction cleanup for a later disposal retry", async () => {
		const owner = makeProvider(storage())
		sessions(owner).setMaxLiveTasks(1)
		const task = prepareTask("failed-cleanup")
		task.persistFrozenSubagentInstructions.mockRejectedValueOnce(new Error("instruction write failed"))
		vi.mocked(task.abortTask).mockRejectedValueOnce(new Error("process still running"))
		await expect(
			owner.createTask("preparing", undefined, undefined, {
				taskId: task.taskId,
				subagentInstructionPlacement: "system",
			}),
		).rejects.toThrow("process still running")
		expect(owner.getLiveTask(task.taskId)).toBe(task)
		expect(sessions(owner).getAvailableTaskCapacity()).toBe(0)

		await owner.dispose()
		expect(task.abortTask).toHaveBeenCalledTimes(2)
		expect(owner.getLiveTask(task.taskId)).toBeUndefined()
	})

	it("keeps explicit start requests behind runtime registration", async () => {
		const owner = makeProvider(storage())
		const task = prepareTask("explicit-start")
		await owner.createTask("start", undefined, undefined, { taskId: task.taskId, startTask: true })

		expect(Task).toHaveBeenLastCalledWith(expect.objectContaining({ startTask: false }))
		expect(task.start).toHaveBeenCalledOnce()
	})

	it("admits an owned prepared child at the shared maximum", async () => {
		const owner = makeProvider(storage())
		sessions(owner).setMaxLiveTasks(2)
		const parent = makeTask("parent")
		await owner.addTaskToStack(parent)
		sessions(owner).reserveTaskSlots("group", {
			rootTaskId: parent.taskId,
			count: 1,
			maxTotalTasks: 2,
			maxRootTasks: 1,
			activeRootTasks: 0,
			isRootTaskRegistered: () => false,
		})
		sessions(owner).setReservedTaskIds("group", ["reserved-child"])
		const task = prepareTask("reserved-child")
		await expect(owner.createTask("child", undefined, parent, { taskId: task.taskId })).resolves.toBe(task)
		expect(task.start).toHaveBeenCalledOnce()
		expect(sessions(owner).getAvailableTaskCapacity()).toBe(0)
	})

	it("counts in-flight construction against other views and releases a failed admission", async () => {
		const host = storage()
		const first = makeProvider(host)
		const second = makeProvider(host)
		sessions(first).setMaxLiveTasks(1)
		const entered = barrier()
		const instructions = barrier()
		const task = prepareTask("preparing")
		task.persistFrozenSubagentInstructions.mockImplementationOnce(async () => {
			entered.resolve()
			await instructions.promise
			throw new Error("instruction write failed")
		})
		const admission = first.createTask("preparing", undefined, undefined, {
			taskId: task.taskId,
			subagentInstructionPlacement: "system",
			preserveExisting: true,
		})
		const outcome = Promise.allSettled([admission])
		await entered.promise
		const availableDuringPreparation = sessions(second).getAvailableTaskCapacity()
		instructions.resolve()
		const [result] = await outcome

		expect(availableDuringPreparation).toBe(0)
		expect(result).toMatchObject({ status: "rejected", reason: new Error("instruction write failed") })
		expect(task.abortTask).toHaveBeenCalledOnce()
		expect(sessions(second).getAvailableTaskCapacity()).toBe(1)
	})
})
