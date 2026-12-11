import type * as vscode from "vscode"
import type { AlphaCodeSettings, ProviderSettings } from "@alpha-code/types"

import { ContextProxy } from "../../core/config/ContextProxy"
import { ProviderSettingsManager } from "../../core/config/ProviderSettingsManager"
import type { Task } from "../../core/task/Task"
import { AlphaProvider } from "../../core/webview/AlphaProvider"
import { handleSettingsUpdate } from "../../core/webview/settingsSaveHandler"
import { Terminal } from "../../integrations/terminal/Terminal"
import { API } from "../api"

vi.mock("vscode")
vi.mock("../../activate/registerCommands", () => ({ openAlphaInNewTab: vi.fn() }))

const original: ProviderSettings = {
	apiProvider: "openai",
	openAiBaseUrl: "https://example.test/v1",
	openAiModelId: "original",
	openAiApiKey: "fixture-credential",
}

const alternate: ProviderSettings = {
	apiProvider: "openai",
	openAiBaseUrl: "https://other.example.test/v1",
	openAiModelId: "alternate",
}

function barrier() {
	let resolve!: () => void
	const promise = new Promise<void>((complete) => {
		resolve = complete
	})
	return { promise, resolve }
}

async function fixture(selectedName = "default") {
	const values = new Map<string, unknown>()
	const secrets = new Map<string, string>()
	const writeState = vi.fn(async (key: string, value: unknown) => void values.set(key, value))
	const writeSecret = vi.fn(async (key: string, value: string) => void secrets.set(key, value))
	const context = {
		globalState: { get: (key: string) => values.get(key), update: writeState },
		secrets: {
			get: async (key: string) => secrets.get(key),
			store: writeSecret,
			delete: async (key: string) => void secrets.delete(key),
		},
	} as unknown as vscode.ExtensionContext
	const manager = new ProviderSettingsManager(context)
	await manager.initialize()
	const id = await manager.saveConfig("default", original)
	if (selectedName !== "default") await manager.saveConfig(selectedName, original)
	const contextProxy = new ContextProxy(context)
	await contextProxy.setValues({ ...original, currentApiConfigName: selectedName })
	const publish = vi.fn(async () => undefined)
	const getCurrentTask = vi.fn<AlphaProvider["getCurrentTask"]>()
	const getLiveTask = vi.fn<AlphaProvider["getLiveTask"]>()
	const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), {
		context,
		contextProxy,
		providerSettingsManager: manager,
		taskHistoryStore: { get: vi.fn() },
		getLegacyTaskHistoryItem: vi.fn(),
		getCurrentTask,
		getLiveTask,
		postStateToWebview: publish,
		log: vi.fn(),
	})
	const api = new API({ appendLine: vi.fn() } as unknown as vscode.OutputChannel, provider)
	return {
		api,
		id,
		manager,
		contextProxy,
		getCurrentTask,
		getLiveTask,
		provider,
		publish,
		values,
		writeSecret,
		writeState,
	}
}

function profileTask(taskId: string, taskApiConfigName: string) {
	return {
		taskId,
		taskApiConfigName,
		apiConfiguration: original,
		updateApiConfiguration: vi.fn<(configuration: ProviderSettings) => void>(),
		setTaskApiConfigName: vi.fn<(name: string | undefined) => void>(),
	}
}

describe("API configuration settings", () => {
	it("persists a global-only patch without replacing a saved profile", async () => {
		const { api, id, manager, writeSecret } = await fixture()
		writeSecret.mockClear()

		await api.setConfiguration({ approvalMode: "ask" })

		expect(api.getConfiguration().approvalMode).toBe("ask")
		expect(writeSecret).not.toHaveBeenCalled()
		expect(await manager.getProfile({ name: "default" })).toMatchObject({ ...original, id })
	})

	it("patches the selected profile while preserving omitted endpoint and credential fields", async () => {
		const { api, id, manager } = await fixture("selected")
		const { id: selectedId } = await manager.getProfile({ name: "selected" })

		await api.setConfiguration({ openAiModelId: "updated" })

		expect(await manager.getProfile({ name: "selected" })).toMatchObject({
			...original,
			id: selectedId,
			openAiModelId: "updated",
		})
		expect(await manager.getProfile({ name: "default" })).toMatchObject({ ...original, id })
		expect(api.getConfiguration().openAiModelId).toBe("updated")
	})

	it("selects a saved profile and projects its provider configuration together", async () => {
		const { api, manager, contextProxy, publish } = await fixture()
		const alternateId = await manager.saveConfig("Alternate", alternate)
		await contextProxy.setValue("codebaseIndexOpenAiApiKey", "embedding-credential")

		await api.setConfiguration({ currentApiConfigName: "Alternate" })

		expect(api.getActiveProfile()).toBe("Alternate")
		expect(api.getConfiguration()).toMatchObject(alternate)
		expect(contextProxy.getProviderSettings().openAiApiKey).toBeUndefined()
		expect(contextProxy.getValue("codebaseIndexOpenAiApiKey")).toBe("embedding-credential")
		expect(await manager.export()).toMatchObject({
			currentApiConfigName: "Alternate",
			apiConfigs: { Alternate: { ...alternate, id: alternateId } },
		})
		expect(publish).toHaveBeenCalledOnce()
	})

	it("selects and patches an existing profile using only that profile's saved settings", async () => {
		const { api, manager, contextProxy } = await fixture()
		await manager.saveConfig("Alternate", alternate)

		await api.setConfiguration({
			currentApiConfigName: "Alternate",
			openAiApiKey: "alternate-credential",
		})

		const patched = { ...alternate, openAiApiKey: "alternate-credential" }
		expect(api.getActiveProfile()).toBe("Alternate")
		expect(contextProxy.getProviderSettings()).toMatchObject(patched)
		expect(await manager.export()).toMatchObject({
			currentApiConfigName: "Alternate",
			apiConfigs: { default: original, Alternate: patched },
		})
	})

	it("provisions an explicitly configured named profile for existing API clients", async () => {
		const { api, manager, contextProxy } = await fixture()

		await api.setConfiguration({ currentApiConfigName: "New", ...alternate })

		expect(api.getActiveProfile()).toBe("New")
		expect(contextProxy.getProviderSettings()).toMatchObject(alternate)
		expect(contextProxy.getProviderSettings().openAiApiKey).toBeUndefined()
		expect(await manager.export()).toMatchObject({
			currentApiConfigName: "New",
			apiConfigs: { default: original, New: alternate },
		})
	})

	it("applies a committed credential rotation to the live task bound to the selected profile", async () => {
		const { api, getCurrentTask, getLiveTask } = await fixture()
		const active = profileTask("active", "default")
		getCurrentTask.mockReturnValue(active as unknown as Task)
		getLiveTask.mockImplementation((id) => (id === active.taskId ? (active as unknown as Task) : undefined))

		await api.setConfiguration({ openAiApiKey: "rotated-credential", openAiModelId: "rotated-model" })

		expect(active.updateApiConfiguration).toHaveBeenCalledExactlyOnceWith({
			...original,
			openAiApiKey: "rotated-credential",
			openAiModelId: "rotated-model",
		})
		expect(active.setTaskApiConfigName).not.toHaveBeenCalled()
	})

	it("switches the captured live task to an explicitly selected saved profile", async () => {
		const { api, manager, getCurrentTask, getLiveTask } = await fixture()
		await manager.saveConfig("Alternate", alternate)
		const active = profileTask("active", "default")
		getCurrentTask.mockReturnValue(active as unknown as Task)
		getLiveTask.mockReturnValue(active as unknown as Task)

		await api.setConfiguration({ currentApiConfigName: "Alternate" })

		expect(active.updateApiConfiguration).toHaveBeenCalledExactlyOnceWith(alternate)
		expect(active.setTaskApiConfigName).toHaveBeenCalledExactlyOnceWith("Alternate")
	})

	it("does not apply a delayed named selection to a replacement runtime", async () => {
		const { api, manager, getCurrentTask, getLiveTask, writeSecret } = await fixture()
		await manager.saveConfig("Alternate", alternate)
		const active = profileTask("active", "default")
		const replacement = profileTask(active.taskId, "default")
		getCurrentTask.mockReturnValue(active as unknown as Task)
		getLiveTask.mockReturnValue(active as unknown as Task)
		const entered = barrier()
		const release = barrier()
		const persist = writeSecret.getMockImplementation()
		writeSecret.mockImplementationOnce(async (key, value) => {
			entered.resolve()
			await release.promise
			await persist?.(key, value)
		})

		const selecting = api.setConfiguration({ currentApiConfigName: "Alternate" })
		await entered.promise
		getCurrentTask.mockReturnValue(replacement as unknown as Task)
		getLiveTask.mockReturnValue(replacement as unknown as Task)
		release.resolve()
		await selecting

		expect(api.getActiveProfile()).toBe("Alternate")
		expect(active.updateApiConfiguration).not.toHaveBeenCalled()
		expect(replacement.updateApiConfiguration).not.toHaveBeenCalled()
		expect(replacement.setTaskApiConfigName).not.toHaveBeenCalled()
	})

	it.each([
		{ currentApiConfigName: "" },
		{ currentApiConfigName: "Missing" },
		{ currentApiConfigName: "Missing", openAiApiKey: "unapplied-credential" },
	])("keeps the current profile usable when the requested selection is invalid", async (selection) => {
		const { api, manager, contextProxy, publish, writeSecret, writeState } = await fixture()
		writeSecret.mockClear()
		writeState.mockClear()

		await expect(api.setConfiguration({ ...selection, approvalMode: "ask" })).rejects.toThrow()

		expect(api.getActiveProfile()).toBe("default")
		expect(contextProxy.getProviderSettings()).toMatchObject(original)
		expect(api.getConfiguration().approvalMode).toBeUndefined()
		expect(writeSecret).not.toHaveBeenCalled()
		expect(writeState).not.toHaveBeenCalled()
		expect(publish).not.toHaveBeenCalled()
		expect(await manager.export()).toMatchObject({
			currentApiConfigName: "default",
			apiConfigs: { default: original },
		})
	})

	it("rejects malformed input before changing persisted state or projecting a new value", async () => {
		const { api, manager, publish, writeSecret, writeState } = await fixture()
		writeSecret.mockClear()
		writeState.mockClear()

		await expect(
			api.setConfiguration({ approvalMode: "ask", openAiModelId: 42 } as unknown as AlphaCodeSettings),
		).rejects.toThrow()

		expect(writeState).not.toHaveBeenCalled()
		expect(writeSecret).not.toHaveBeenCalled()
		expect(publish).not.toHaveBeenCalled()
		expect(await manager.getProfile({ name: "default" })).toMatchObject(original)
	})

	it("keeps runtime settings and the saved profile when the profile write fails", async () => {
		const { api, manager, publish, writeSecret } = await fixture()
		writeSecret.mockRejectedValueOnce(new Error("profile storage unavailable"))

		await expect(api.setConfiguration({ openAiModelId: "unsaved", approvalMode: "ask" })).rejects.toThrow()

		expect(api.getConfiguration()).toMatchObject({ openAiModelId: original.openAiModelId, approvalMode: undefined })
		expect(await manager.getProfile({ name: "default" })).toMatchObject(original)
		expect(publish).not.toHaveBeenCalled()
	})

	it("honors a committed API configuration when webview state publication fails", async () => {
		const { api, manager, publish } = await fixture()
		publish.mockRejectedValueOnce(new Error("webview publication failed"))

		await expect(api.setConfiguration({ openAiModelId: "committed", approvalMode: "ask" })).resolves.toBeUndefined()

		expect(api.getConfiguration()).toMatchObject({ openAiModelId: "committed", approvalMode: "ask" })
		expect(await manager.getProfile({ name: "default" })).toMatchObject({ ...original, openAiModelId: "committed" })
	})

	it("commits API requests in call order even when the older global preference write is delayed", async () => {
		const { api, manager, writeState } = await fixture()
		const entered = barrier()
		const release = barrier()
		const persist = writeState.getMockImplementation()
		writeState.mockImplementation(async (key, value) => {
			if (key === "customInstructions") {
				entered.resolve()
				await release.promise
			}
			await persist?.(key, value)
		})

		const older = api.setConfiguration({
			apiProvider: "openai",
			openAiModelId: "older",
			customInstructions: "slow",
		})
		await entered.promise
		const newer = api.setConfiguration({ apiProvider: "openai", openAiModelId: "newer" })
		await new Promise<void>((resolve) => setImmediate(resolve))
		release.resolve()
		await Promise.all([older, newer])

		expect((await manager.getProfile({ name: "default" })).openAiModelId).toBe("newer")
		expect(api.getConfiguration().openAiModelId).toBe("newer")
	})

	it("preserves executable FakeAI callbacks in the host", async () => {
		const { api } = await fixture()
		const fakeAi = { id: "fake-model", createMessage: vi.fn() }

		await api.setConfiguration({ apiProvider: "fake-ai", fakeAi })
		await api.setConfiguration({ modelTemperature: 0.2 })

		expect(api.getConfiguration().fakeAi).toBe(fakeAi)
	})

	it("keeps custom HTTP headers out of public configuration while retaining them for the provider", async () => {
		const { api, contextProxy } = await fixture()
		const openAiHeaders = { Authorization: "fixture-bearer", "X-Gateway-Token": "fixture-gateway-token" }

		await contextProxy.setValue("openAiHeaders", openAiHeaders)

		const publicConfiguration = api.getConfiguration()
		expect(publicConfiguration).not.toHaveProperty("openAiHeaders")
		expect(publicConfiguration).not.toHaveProperty("openAiApiKey")
		expect(publicConfiguration).toMatchObject({
			apiProvider: original.apiProvider,
			openAiBaseUrl: original.openAiBaseUrl,
			openAiModelId: original.openAiModelId,
		})
		expect(contextProxy.getProviderSettings().openAiHeaders).toEqual(openAiHeaders)
	})
})

describe("API runtime settings", () => {
	it("enables MCP after a webview disable and applies an API disable through the same hub", async () => {
		const { api, provider, values } = await fixture()
		const transition = vi.fn(async (enabled: boolean) => {
			expect(values.get("mcpEnabled")).toBe(enabled)
		})
		Object.assign(provider, { mcpHub: { handleMcpEnabledChange: transition } })

		await handleSettingsUpdate(provider, { type: "updateSettings", updatedSettings: { mcpEnabled: false } })
		await api.setConfiguration({ mcpEnabled: true })
		await api.setConfiguration({ mcpEnabled: false })

		expect(transition.mock.calls).toEqual([[false], [true], [false]])
	})

	it("uses the committed terminal settings and preserves them when a later write fails", async () => {
		const { api, provider, writeState } = await fixture()
		const previousTimeout = Terminal.getShellIntegrationTimeout()
		const previousShell = Terminal.getExecaShellPath()
		try {
			await handleSettingsUpdate(provider, {
				type: "updateSettings",
				updatedSettings: { terminalShellIntegrationTimeout: 1_250 },
			})
			expect(Terminal.getShellIntegrationTimeout()).toBe(1_250)

			await api.setConfiguration({ terminalShellIntegrationTimeout: 2_500, execaShellPath: "fixture-shell" })
			expect(Terminal.getShellIntegrationTimeout()).toBe(2_500)
			expect(Terminal.getExecaShellPath()).toBe("fixture-shell")

			writeState.mockRejectedValueOnce(new Error("storage unavailable"))
			await expect(api.setConfiguration({ terminalShellIntegrationTimeout: 8_000 })).rejects.toThrow(
				"storage unavailable",
			)
			expect(api.getConfiguration().terminalShellIntegrationTimeout).toBe(2_500)
			expect(Terminal.getShellIntegrationTimeout()).toBe(2_500)
		} finally {
			Terminal.setShellIntegrationTimeout(previousTimeout)
			Terminal.setExecaShellPath(previousShell)
		}
	})
})
