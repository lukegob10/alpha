import { describe, it, expect, vi, beforeEach } from "vitest"
import * as vscode from "vscode"

import { API } from "../api"
import { AlphaProvider } from "../../core/webview/AlphaProvider"
import { TaskCommandName } from "@alpha-code/types"
import { openAlphaInNewTab } from "../../activate/registerCommands"
import type { Task } from "../../core/task/Task"

const ipcMock = vi.hoisted(() => ({
	handler: undefined as undefined | ((clientId: string, command: any) => void),
	listen: vi.fn(),
	send: vi.fn(),
	broadcast: vi.fn(),
	dispose: vi.fn(),
}))

vi.mock("vscode")
vi.mock("../../activate/registerCommands", () => ({ openAlphaInNewTab: vi.fn() }))
vi.mock("../../core/webview/AlphaProvider")
vi.mock("@alpha-code/ipc", () => ({
	IpcServer: vi.fn().mockImplementation(function () {
		return {
			listen: ipcMock.listen,
			send: ipcMock.send,
			broadcast: ipcMock.broadcast,
			dispose: ipcMock.dispose,
			on: vi.fn((_eventName, handler) => {
				ipcMock.handler = handler
			}),
		}
	}),
}))

describe("API - SendMessage Command", () => {
	let api: API
	let mockOutputChannel: vscode.OutputChannel
	let mockProvider: AlphaProvider
	let mockPostMessageToWebview: import("vitest").Mock

	beforeEach(() => {
		ipcMock.listen.mockReset()
		ipcMock.handler = undefined
		// Setup mocks
		mockOutputChannel = {
			appendLine: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockPostMessageToWebview = vi.fn().mockResolvedValue(undefined)

		mockProvider = {
			context: { subscriptions: [] } as unknown as vscode.ExtensionContext,
			postMessageToWebview: mockPostMessageToWebview,
			sendMessageToDraft: vi.fn().mockResolvedValue(undefined),
			on: vi.fn(),
			getCurrentTaskStack: vi.fn().mockReturnValue([]),
			getCurrentTask: vi.fn().mockReturnValue(undefined),
			getScheduledTaskService: vi.fn(),
			viewLaunched: true,
			waitForWebviewLaunch: vi.fn(async () => true),
		} as unknown as AlphaProvider

		api = new API(mockOutputChannel, mockProvider)
	})

	it.each([false, true])("preserves existing API chats when starting another task with newTab=%s", async (newTab) => {
		const remove = vi.fn(async () => undefined)
		const create = vi.fn(async () => ({ taskId: "new-task" }) as Task)
		Object.assign(mockProvider, {
			removeTaskFromStack: remove,
			createTask: create,
			postStateToWebview: vi.fn(async () => undefined),
		})
		vi.mocked(openAlphaInNewTab).mockResolvedValue(mockProvider)
		vi.mocked(vscode.commands.executeCommand).mockClear()

		expect(await api.startNewTask({ configuration: { apiProvider: "openai" }, text: "New work", newTab })).toBe(
			"new-task",
		)
		expect(remove).not.toHaveBeenCalled()
		expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.files.revert")
		expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.closeAllEditors")
		expect(create).toHaveBeenCalledWith(
			"New work",
			undefined,
			undefined,
			expect.objectContaining({ preserveExisting: true }),
			expect.anything(),
		)
	})

	it("opens an API chat through canonical navigation without reconstructing its runtime", async () => {
		const show = vi.fn(async (taskId: string) => {
			vi.mocked(mockProvider.getCurrentTask).mockReturnValue({ taskId } as Task)
			return true
		})
		const read = vi.fn(async () => ({ historyItem: { id: "running-task" } }))
		const replace = vi.fn(async () => ({}) as Task)
		Object.assign(mockProvider, { showTaskWithId: show, getTaskWithId: read, createTaskWithHistoryItem: replace })

		await api.resumeTask("running-task")

		expect(mockProvider.waitForWebviewLaunch).toHaveBeenCalledWith(5_000)
		expect(show).toHaveBeenCalledWith("running-task")
		expect(read).not.toHaveBeenCalled()
		expect(replace).not.toHaveBeenCalled()
	})

	it("reports its own superseded open when a newer API resume selected the same task", async () => {
		Object.assign(mockProvider, { showTaskWithId: vi.fn().mockResolvedValue(false) })
		vi.mocked(mockProvider.getCurrentTask).mockReturnValue({ taskId: "running-task" } as Task)

		await expect(api.resumeTask("running-task")).rejects.toThrow("The requested task is no longer selected")
	})

	it("does not let a delayed sidebar focus redirect cancellation after a newer resume", async () => {
		let releaseFocus!: () => void
		vi.mocked(vscode.commands.executeCommand).mockImplementationOnce(
			() => new Promise<void>((resolve) => (releaseFocus = resolve)),
		)
		const show = vi.fn(async (taskId: string) => {
			vi.mocked(mockProvider.getCurrentTask).mockReturnValue({ taskId } as Task)
			return true
		})
		const cancel = vi.fn()
		Object.assign(mockProvider, { showTaskWithId: show, cancelTask: cancel })
		const earlier = api.resumeTask("older")
		await api.resumeTask("newer")
		releaseFocus()
		await expect(earlier).rejects.toThrow("The requested task is no longer selected")
		await api.cancelCurrentTask()
		expect(show).toHaveBeenCalledExactlyOnceWith("newer")
		expect(cancel).toHaveBeenCalledExactlyOnceWith("newer")
	})

	it("routes current-task API operations to an opened editor and leaves the sidebar alone after close", async () => {
		const sidebarTask = { taskId: "sidebar-task", submitUserMessage: vi.fn() } as unknown as Task
		const editorTask = {
			taskId: "editor-task",
			submitUserMessage: vi.fn().mockResolvedValue(undefined),
			messageQueueService: { removeMessageDurably: vi.fn().mockResolvedValue(undefined) },
		}
		const sidebarCancel = vi.fn()
		const sidebarRemove = vi.fn()
		const inputTarget = { kind: "task", taskId: editorTask.taskId, instanceId: "editor-runtime", askMessageTs: 5 }
		vi.mocked(mockProvider.getCurrentTask).mockReturnValue(sidebarTask)
		Object.assign(mockProvider, { cancelTask: sidebarCancel, removeTaskFromStack: sidebarRemove })
		const editor = {
			on: vi.fn(),
			createTask: vi.fn().mockResolvedValue(editorTask),
			getCurrentTask: vi.fn().mockReturnValue(editorTask),
			captureNativeChatInputTarget: vi.fn().mockReturnValue(inputTarget),
			getCurrentTaskStack: vi.fn().mockReturnValue([editorTask.taskId]),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
			cancelTask: vi.fn().mockResolvedValue(undefined),
			removeTaskFromStack: vi.fn().mockResolvedValue(undefined),
			viewLaunched: true,
			isDisposed: false,
		}
		vi.mocked(openAlphaInNewTab).mockResolvedValueOnce(editor as unknown as AlphaProvider)

		await expect(api.startNewTask({ configuration: { apiProvider: "vertex" }, newTab: true })).resolves.toBe(
			editorTask.taskId,
		)
		expect(api.getCurrentTaskStack()).toEqual([editorTask.taskId])
		await api.sendMessage("Finish editor work")
		await api.deleteQueuedMessage("queued")
		await api.pressPrimaryButton()
		await api.pressSecondaryButton()
		await api.cancelCurrentTask()
		await api.clearCurrentTask()
		expect(editorTask.submitUserMessage).toHaveBeenCalledExactlyOnceWith("Finish editor work", undefined)
		expect(editorTask.messageQueueService.removeMessageDurably).toHaveBeenCalledExactlyOnceWith("queued")
		for (const invoke of ["primaryButtonClick", "secondaryButtonClick"]) {
			expect(editor.postMessageToWebview).toHaveBeenCalledWith({
				type: "invoke",
				invoke,
				nativeChatInputTarget: inputTarget,
			})
		}
		expect(editor.cancelTask).toHaveBeenCalledExactlyOnceWith(editorTask.taskId)
		expect(editor.removeTaskFromStack).toHaveBeenCalledExactlyOnceWith({
			taskId: editorTask.taskId,
			expectedTask: editorTask,
		})

		editor.isDisposed = true
		expect(api.isReady()).toBe(false)
		expect(api.getCurrentTaskStack()).toEqual([])
		await expect(api.sendMessage("Do not deliver")).rejects.toThrow("without a current task")
		await api.cancelCurrentTask()
		await api.clearCurrentTask()
		expect(sidebarTask.submitUserMessage).not.toHaveBeenCalled()
		expect(sidebarCancel).not.toHaveBeenCalled()
		expect(sidebarRemove).not.toHaveBeenCalled()
		expect(mockPostMessageToWebview).not.toHaveBeenCalled()
	})

	it("leaves background stack entries alone when clearing a blank draft", async () => {
		const remove = vi.fn()
		Object.assign(mockProvider, { removeTaskFromStack: remove })
		vi.mocked(mockProvider.getCurrentTaskStack).mockReturnValue(["background"])

		await api.clearCurrentTask()

		expect(remove).not.toHaveBeenCalled()
		expect(api.getCurrentTaskStack()).toEqual(["background"])
	})

	it("awaits admission of a message in the selected draft", async () => {
		const failure = new Error("The chat draft is already submitting a message")
		vi.mocked(mockProvider.sendMessageToDraft).mockRejectedValueOnce(failure)

		await expect(api.sendMessage("Keep this draft prompt")).rejects.toBe(failure)
		expect(mockProvider.sendMessageToDraft).toHaveBeenCalledExactlyOnceWith("Keep this draft prompt", undefined)
		expect(mockPostMessageToWebview).not.toHaveBeenCalled()
	})

	it("admits host guidance in the addressed runtime while the webview is open", async () => {
		const submitUserMessage = vi.fn().mockResolvedValue(undefined)
		vi.mocked(mockProvider.getCurrentTask).mockReturnValue({
			taskId: "existing-task",
			submitUserMessage,
		} as unknown as ReturnType<AlphaProvider["getCurrentTask"]>)

		await api.sendMessage("Continue the opened task")

		expect(submitUserMessage).toHaveBeenCalledWith("Continue the opened task", undefined)
		expect(mockPostMessageToWebview).not.toHaveBeenCalled()
	})

	it("exposes runtime admission failures to the caller", async () => {
		vi.mocked(mockProvider.getCurrentTask).mockReturnValue({
			submitUserMessage: vi.fn().mockRejectedValue(new Error("queue is full")),
		} as unknown as ReturnType<AlphaProvider["getCurrentTask"]>)
		await expect(api.sendMessage("keep this")).rejects.toThrow("queue is full")
		expect(mockPostMessageToWebview).not.toHaveBeenCalled()
	})

	it("rejects a headless send with no recipient", async () => {
		Object.assign(mockProvider, { viewLaunched: false })
		await expect(api.sendMessage("missing recipient")).rejects.toThrow("without a current task")
		expect(mockPostMessageToWebview).not.toHaveBeenCalled()
	})

	it.each(["Compare these images", undefined])("preserves draft attachments with caption %s", async (text) => {
		const images = ["data:image/png;base64,image1data", "data:image/png;base64,image2data"]

		await api.sendMessage(text, images)

		expect(mockProvider.sendMessageToDraft).toHaveBeenCalledExactlyOnceWith(text, images)
		expect(mockPostMessageToWebview).not.toHaveBeenCalled()
	})

	it("registers the IPC server for context disposal before listening", () => {
		const subscriptions = mockProvider.context.subscriptions
		ipcMock.listen.mockImplementationOnce(() => {
			expect(subscriptions).toHaveLength(1)
		})

		const ipcApi = new API(mockOutputChannel, mockProvider, "test-socket", true)
		const ipc = (ipcApi as unknown as { ipc: object }).ipc

		expect(subscriptions).toEqual([ipc])
		expect(ipcMock.listen).toHaveBeenCalledOnce()
	})

	it("contains rejected IPC commands instead of leaking an unhandled rejection", async () => {
		const ipcApi = new API(mockOutputChannel, mockProvider, "test-socket", true)
		const startNewTask = vi.spyOn(ipcApi, "startNewTask").mockRejectedValue(new Error("task start failed"))
		const ipcLog = vi.fn()
		;(ipcApi as any).log = ipcLog

		expect(ipcMock.handler).toBeTypeOf("function")
		ipcMock.handler!("client-1", {
			commandName: TaskCommandName.StartNewTask,
			data: { text: "start", configuration: {} },
		})

		await vi.waitFor(() => {
			expect(startNewTask).toHaveBeenCalledOnce()
			expect(ipcLog).toHaveBeenCalledWith(`[API] ${TaskCommandName.StartNewTask} failed`)
		})
	})
})
