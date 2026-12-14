import * as vscode from "vscode"
import type { AlphaCodeSettings } from "@alpha-code/types"

import { API } from "../api"
import { AlphaProvider } from "../../core/webview/AlphaProvider"
import { openAlphaInNewTab } from "../../activate/registerCommands"
import { getWorkspacePath } from "../../utils/path"

vi.mock("vscode")
vi.mock("../../activate/registerCommands", () => ({ openAlphaInNewTab: vi.fn() }))
vi.mock("../../utils/path", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../utils/path")>()),
	getWorkspacePath: vi.fn((fallback = "") => fallback),
}))

function createProvider(taskId: string) {
	const provider = {
		context: { subscriptions: [], secrets: {} } as unknown as vscode.ExtensionContext,
		contextProxy: {
			getValue: vi.fn((key: string) => (key === "currentApiConfigName" ? "selected" : undefined)),
			getValues: vi.fn().mockReturnValue({}),
			getProviderSettings: vi.fn<() => AlphaCodeSettings>().mockReturnValue({ apiProvider: "vertex" }),
		},
		providerSettingsManager: {
			getAvailableProfile: vi.fn<(name: string) => Promise<AlphaCodeSettings | undefined>>(),
			assertProfileAvailable: vi.fn().mockResolvedValue(undefined),
		},
		on: vi.fn(),
		getState: vi.fn().mockResolvedValue({ apiConfiguration: { apiProvider: "vertex" } }),
		getCurrentTask: vi.fn(),
		removeTaskFromStack: vi.fn().mockResolvedValue(undefined),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		createTask: vi.fn().mockResolvedValue({ taskId }),
		dispose: vi.fn().mockResolvedValue(undefined),
	}
	Object.setPrototypeOf(provider, AlphaProvider.prototype)
	return provider
}

describe("API task creation", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(openAlphaInNewTab).mockReset()
	})

	it.each([false, true])("uses current settings without rewriting them when newTab is %s", async (newTab) => {
		const provider = createProvider("saved-settings-task")
		const savedConfiguration: AlphaCodeSettings = { apiProvider: "openai", openAiModelId: "saved-model" }
		provider.providerSettingsManager.getAvailableProfile.mockResolvedValueOnce(savedConfiguration)
		vi.mocked(openAlphaInNewTab).mockResolvedValue(provider as unknown as AlphaProvider)
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider as unknown as AlphaProvider)

		await expect(api.startNewTask({ text: "Use my current settings", newTab })).resolves.toBe("saved-settings-task")

		const [text, images, parent, options, configuration] = provider.createTask.mock.calls[0]
		expect(text).toBe("Use my current settings")
		expect(images).toBeUndefined()
		expect(parent).toBeUndefined()
		expect(provider.getState).not.toHaveBeenCalled()
		expect(provider.providerSettingsManager.getAvailableProfile).toHaveBeenCalledExactlyOnceWith("selected")
		expect(options.taskApiConfigName).toBe("selected")
		expect(options.apiConfiguration).toEqual(savedConfiguration)
		expect(options).not.toHaveProperty("presentationModelCalls")
		expect(configuration).toBeUndefined()
	})

	it.each([false, true])("forwards presentation suppression as a task option when newTab is %s", async (newTab) => {
		const provider = createProvider("governed-task")
		vi.mocked(openAlphaInNewTab).mockResolvedValue(provider as unknown as AlphaProvider)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			provider as unknown as AlphaProvider,
		)

		await expect(
			api.startNewTask({ text: "Use only execution model calls", newTab, presentationModelCalls: false }),
		).resolves.toBe("governed-task")

		const [, , , options, configuration] = provider.createTask.mock.calls[0]
		expect(options.presentationModelCalls).toBe(false)
		expect(options.apiConfiguration).not.toHaveProperty("presentationModelCalls")
		expect(configuration).toBeUndefined()
	})

	it.each([true, null, "false", 0])(
		"rejects unsupported presentation opt-out %j before changing task state",
		async (value) => {
			const provider = createProvider("unused-task")
			const api = new API(
				{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
				provider as unknown as AlphaProvider,
			)
			const request = {
				text: "Keep the current task intact",
				newTab: true,
				presentationModelCalls: value,
			} as unknown as Parameters<API["startNewTask"]>[0]

			await expect(api.startNewTask(request)).rejects.toThrow("presentationModelCalls only supports false")

			expect(provider.getState).not.toHaveBeenCalled()
			expect(provider.removeTaskFromStack).not.toHaveBeenCalled()
			expect(provider.createTask).not.toHaveBeenCalled()
			expect(openAlphaInNewTab).not.toHaveBeenCalled()
			expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		},
	)

	it("opens a task in a new tab without reverting or closing existing editors", async () => {
		const sidebar = createProvider("sidebar-task")
		const tab = createProvider("editor-task")
		const scheduledTaskService = { getState: vi.fn() }
		Object.assign(sidebar, { getScheduledTaskService: () => scheduledTaskService })
		vi.mocked(openAlphaInNewTab).mockResolvedValue(tab as unknown as AlphaProvider)
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, sidebar as unknown as AlphaProvider)
		const configuration: AlphaCodeSettings = { apiProvider: "vertex" }

		await expect(api.startNewTask({ configuration, text: "Start in an editor", newTab: true })).resolves.toBe(
			"editor-task",
		)

		expect(openAlphaInNewTab).toHaveBeenCalledWith({
			context: sidebar.context,
			outputChannel,
			scheduledTaskService,
			observeEditor: expect.any(Function),
		})
		expect(tab.createTask).toHaveBeenCalledOnce()
		expect(sidebar.createTask).not.toHaveBeenCalled()
		const commands = vi.mocked(vscode.commands.executeCommand).mock.calls.map(([command]) => command)
		expect(commands).not.toContain("workbench.action.files.revert")
		expect(commands).not.toContain("workbench.action.closeAllEditors")
	})

	it("preserves explicitly supplied executable provider callbacks", async () => {
		const provider = createProvider("explicit-settings-task")
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			provider as unknown as AlphaProvider,
		)
		const configuration: AlphaCodeSettings = {
			apiProvider: "fake-ai",
			fakeAi: { id: "runtime-provider", createMessage: vi.fn() },
		}

		await api.startNewTask({ configuration, text: "Use this runtime provider" })

		const [, , , options, passedConfiguration] = provider.createTask.mock.calls[0]
		expect(options.apiConfiguration).toBe(configuration)
		expect(passedConfiguration).toBe(configuration)
		expect(provider.getState).not.toHaveBeenCalled()
	})

	it("rejects unsupported configuration before changing task or editor state", async () => {
		const provider = createProvider("unused-task")
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			provider as unknown as AlphaProvider,
		)
		const configuration = { apiProvider: "retired-provider" } as unknown as AlphaCodeSettings

		await expect(api.startNewTask({ configuration, newTab: true })).rejects.toThrow("Unsupported API provider")

		expect(provider.removeTaskFromStack).not.toHaveBeenCalled()
		expect(provider.createTask).not.toHaveBeenCalled()
		expect(openAlphaInNewTab).not.toHaveBeenCalled()
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
	})

	it("rejects unsupported saved settings before closing the existing task or opening an editor", async () => {
		const provider = createProvider("unused-task")
		provider.contextProxy.getProviderSettings.mockReturnValueOnce({
			apiProvider: "retired-provider",
		} as unknown as AlphaCodeSettings)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			provider as unknown as AlphaProvider,
		)

		await expect(api.startNewTask({ text: "Keep the existing task", newTab: true })).rejects.toThrow(
			"Unsupported API provider",
		)

		expect(provider.removeTaskFromStack).not.toHaveBeenCalled()
		expect(provider.createTask).not.toHaveBeenCalled()
		expect(openAlphaInNewTab).not.toHaveBeenCalled()
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
	})

	it.each([
		[{ mode: "architect" }, "selected", { apiProvider: "openai", openAiModelId: "selected-model" }],
		[{ currentApiConfigName: "other" }, "other", { apiProvider: "gemini", apiModelId: "other-model" }],
	] as const)("resolves partial settings %j using the committed profile", async (configuration, name, saved) => {
		const sidebar = createProvider("unused")
		const editor = createProvider("editor-task")
		sidebar.providerSettingsManager.getAvailableProfile.mockResolvedValueOnce(saved)
		vi.mocked(openAlphaInNewTab).mockResolvedValueOnce(editor as unknown as AlphaProvider)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			sidebar as unknown as AlphaProvider,
		)

		await expect(api.startNewTask({ configuration, newTab: true })).resolves.toBe("editor-task")

		expect(sidebar.providerSettingsManager.getAvailableProfile).toHaveBeenCalledExactlyOnceWith(name)
		expect(sidebar.providerSettingsManager.getAvailableProfile.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(openAlphaInNewTab).mock.invocationCallOrder[0],
		)
		expect(editor.createTask).toHaveBeenCalledExactlyOnceWith(
			undefined,
			undefined,
			undefined,
			expect.objectContaining({ taskApiConfigName: name, apiConfiguration: saved }),
			configuration,
		)
	})

	it.each([true, false])("reattaches only the matching selected FakeAI runtime (matching=%s)", async (matching) => {
		const provider = createProvider("fake-task")
		const current = { id: "in-memory", createMessage: vi.fn() }
		const committed = { id: matching ? current.id : "other-runtime" }
		provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: "fake-ai", fakeAi: current })
		provider.providerSettingsManager.getAvailableProfile.mockResolvedValue({
			apiProvider: "fake-ai",
			fakeAi: committed,
		})
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			provider as unknown as AlphaProvider,
		)

		await api.startNewTask({ configuration: { mode: "code" } })

		expect(provider.createTask.mock.calls[0][3].apiConfiguration.fakeAi).toBe(matching ? current : committed)
	})

	it("keeps a newer API editor target when an older sidebar resume finishes later", async () => {
		const sidebar = createProvider("sidebar-task")
		const editor = createProvider("editor-task")
		const sidebarSubmit = vi.fn().mockResolvedValue(undefined)
		const editorSubmit = vi.fn().mockResolvedValue(undefined)
		let signalOpen!: () => void
		const opening = new Promise<void>((resolve) => (signalOpen = resolve))
		let finishOpen!: (opened: boolean) => void
		const opened = new Promise<boolean>((resolve) => (finishOpen = resolve))
		Object.assign(sidebar, {
			getCurrentTask: () => ({ taskId: "sidebar-task", submitUserMessage: sidebarSubmit }),
			waitForWebviewLaunch: vi.fn().mockResolvedValue(true),
			showTaskWithId: vi.fn(() => {
				signalOpen()
				return opened
			}),
		})
		Object.assign(editor, {
			getCurrentTask: () => ({ taskId: "editor-task", submitUserMessage: editorSubmit }),
		})
		vi.mocked(openAlphaInNewTab).mockResolvedValueOnce(editor as unknown as AlphaProvider)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			sidebar as unknown as AlphaProvider,
		)

		const resuming = api.resumeTask("sidebar-task")
		await opening
		try {
			await api.startNewTask({ configuration: { apiProvider: "openai" }, newTab: true })
		} finally {
			finishOpen(true)
			await resuming
		}
		await api.sendMessage("Continue the editor chat")

		expect(editorSubmit).toHaveBeenCalledExactlyOnceWith("Continue the editor chat", undefined)
		expect(sidebarSubmit).not.toHaveBeenCalled()
	})

	it("admits a delayed start in the background after a newer sidebar resume", async () => {
		const sidebar = createProvider("older")
		const cancelTask = vi.fn()
		const newer = { taskId: "newer" }
		Object.assign(sidebar, {
			cancelTask,
			waitForWebviewLaunch: vi.fn().mockResolvedValue(true),
			showTaskWithId: vi.fn(async () => {
				sidebar.getCurrentTask.mockReturnValue(newer)
				return true
			}),
		})
		let finishLookup!: (value: AlphaCodeSettings) => void
		sidebar.providerSettingsManager.getAvailableProfile.mockReturnValueOnce(
			new Promise<AlphaCodeSettings>((resolve) => (finishLookup = resolve)),
		)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			sidebar as unknown as AlphaProvider,
		)
		const starting = api.startNewTask({ text: "Older" })
		await api.resumeTask(newer.taskId)
		finishLookup({ apiProvider: "vertex" })
		await expect(starting).resolves.toBe("older")
		expect(sidebar.createTask.mock.calls[0][3].background).toBe(true)
		expect(sidebar.postMessageToWebview).not.toHaveBeenCalled()
		expect(vscode.commands.executeCommand).toHaveBeenCalledOnce()
		await api.cancelCurrentTask()
		expect(cancelTask).toHaveBeenCalledExactlyOnceWith(newer.taskId)
	})

	it("does not open a panel or focus a view when the saved profile is unavailable", async () => {
		const provider = createProvider("unused")
		const unavailable = new Error("Saved profile unavailable")
		provider.providerSettingsManager.getAvailableProfile.mockRejectedValueOnce(unavailable)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			provider as unknown as AlphaProvider,
		)

		await expect(api.startNewTask({ configuration: { currentApiConfigName: "other" }, newTab: true })).rejects.toBe(
			unavailable,
		)
		expect(openAlphaInNewTab).not.toHaveBeenCalled()
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		expect(provider.createTask).not.toHaveBeenCalled()
	})

	it("captures the originating workspace before profile lookup changes editor focus", async () => {
		let workspacePath = "originating-workspace"
		vi.mocked(getWorkspacePath).mockImplementation(() => workspacePath)
		const provider = createProvider("workspace-task")
		provider.providerSettingsManager.getAvailableProfile.mockImplementationOnce(async () => {
			workspacePath = "other-workspace"
			return { apiProvider: "vertex" }
		})
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			provider as unknown as AlphaProvider,
		)

		await api.startNewTask({ text: "Check files" })

		expect(provider.createTask.mock.calls[0][3].workspacePath).toBe("originating-workspace")
	})

	it.each([{ text: 42 }, { images: "image" }, { images: [undefined] }])(
		"rejects malformed input %j before opening an editor",
		async (input) => {
			const provider = createProvider("unused")
			const api = new API(
				{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
				provider as unknown as AlphaProvider,
			)

			await expect(
				api.startNewTask({ ...input, newTab: true } as unknown as Parameters<API["startNewTask"]>[0]),
			).rejects.toThrow(TypeError)
			expect(openAlphaInNewTab).not.toHaveBeenCalled()
			expect(provider.providerSettingsManager.getAvailableProfile).not.toHaveBeenCalled()
		},
	)

	it("disposes an editor after task admission fails without posting a draft reset", async () => {
		const sidebar = createProvider("sidebar-task")
		const editor = createProvider("unused")
		const failure = new Error("Task capacity exhausted")
		editor.createTask.mockRejectedValueOnce(failure)
		vi.mocked(openAlphaInNewTab).mockResolvedValueOnce(editor as unknown as AlphaProvider)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			sidebar as unknown as AlphaProvider,
		)

		await expect(api.startNewTask({ configuration: { apiProvider: "vertex" }, newTab: true })).rejects.toBe(failure)

		expect(editor.dispose).toHaveBeenCalledOnce()
		expect(editor.postMessageToWebview).not.toHaveBeenCalled()
		expect(sidebar.dispose).not.toHaveBeenCalled()
	})
})
