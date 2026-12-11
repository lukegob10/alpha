// npx vitest core/config/__tests__/ContextProxy.spec.ts

import * as vscode from "vscode"

import { GLOBAL_STATE_KEYS, SECRET_STATE_KEYS, type AlphaCodeSettings } from "@alpha-code/types"

import { ContextProxy } from "../ContextProxy"

const secretStorageKeys = [...SECRET_STATE_KEYS, "openAiHeaders"]

vi.mock("vscode", () => ({
	Uri: {
		file: vi.fn((path) => ({ path })),
	},
	ExtensionMode: {
		Development: 1,
		Production: 2,
		Test: 3,
	},
}))

describe("ContextProxy", () => {
	let proxy: ContextProxy
	let mockContext: any
	let mockGlobalState: any
	let mockSecrets: any

	beforeEach(async () => {
		// Reset mocks
		vi.clearAllMocks()

		// Mock globalState
		mockGlobalState = {
			get: vi.fn(),
			update: vi.fn().mockResolvedValue(undefined),
		}

		// Mock secrets
		mockSecrets = {
			get: vi
				.fn()
				.mockImplementation(async (key: string) => (key === "openAiApiKey" ? "test-secret" : undefined)),
			store: vi.fn().mockResolvedValue(undefined),
			delete: vi.fn().mockResolvedValue(undefined),
		}

		// Mock the extension context
		mockContext = {
			globalState: mockGlobalState,
			secrets: mockSecrets,
			extensionUri: { path: "/test/extension" },
			extensionPath: "/test/extension",
			globalStorageUri: { path: "/test/storage" },
			logUri: { path: "/test/logs" },
			extension: { packageJSON: { version: "1.0.0" } },
			extensionMode: vscode.ExtensionMode.Development,
		}

		// Create proxy instance
		proxy = new ContextProxy(mockContext)
		await proxy.initialize()
	})

	describe("settings export", () => {
		it("fails when a saved preference cannot be read and recovers when storage becomes readable", async () => {
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "soundVolume") throw new Error("storage unavailable")
			})

			await expect(proxy.export()).rejects.toThrow()
			mockGlobalState.get.mockImplementation((key: string) => (key === "soundVolume" ? 0.4 : undefined))
			await expect(proxy.export()).resolves.toMatchObject({ soundVolume: 0.4 })
		})

		it("rejects invalid saved preferences before preparing a backup", async () => {
			mockGlobalState.get.mockImplementation((key: string) => (key === "soundVolume" ? "invalid" : undefined))

			await expect(proxy.export()).rejects.toThrow()
		})
	})

	describe("retired settings", () => {
		it("ignores stored and imported speech settings while preserving notification sounds", async () => {
			const stored = new Map<string, unknown>([
				["ttsEnabled", true],
				["ttsSpeed", 1.5],
				["soundEnabled", true],
				["soundVolume", 0.4],
			])
			mockGlobalState.get.mockImplementation((key: string) => stored.get(key))
			mockGlobalState.update.mockImplementation(async (key: string, value: unknown) => stored.set(key, value))
			const reloaded = new ContextProxy(mockContext)
			await reloaded.initialize()
			expect(reloaded.getValues()).not.toHaveProperty("ttsEnabled")
			expect(reloaded.getValues()).not.toHaveProperty("ttsSpeed")
			expect(await reloaded.export()).toMatchObject({ soundEnabled: true, soundVolume: 0.4 })
			expect(await reloaded.export()).not.toHaveProperty("ttsEnabled")
			expect(await reloaded.export()).not.toHaveProperty("ttsSpeed")

			mockGlobalState.update.mockClear()
			const imported = { ttsEnabled: true, ttsSpeed: 2, soundEnabled: false, soundVolume: 0.6 }
			await reloaded.setValues(imported)
			expect(mockGlobalState.update).not.toHaveBeenCalledWith("ttsEnabled", expect.anything())
			expect(mockGlobalState.update).not.toHaveBeenCalledWith("ttsSpeed", expect.anything())
			expect(reloaded.getValues()).not.toHaveProperty("ttsEnabled")
			expect(reloaded.getValues()).not.toHaveProperty("ttsSpeed")
			expect(await reloaded.export()).toMatchObject({ soundEnabled: false, soundVolume: 0.6 })
		})

		it("ignores legacy stored and imported values without losing custom instructions", async () => {
			const stored = new Map<string, unknown>([
				["personality", "none"],
				["customInstructions", "My instructions"],
			])
			mockGlobalState.get.mockImplementation((key: string) => stored.get(key))
			mockGlobalState.update.mockImplementation(async (key: string, value: unknown) => stored.set(key, value))
			const reloaded = new ContextProxy(mockContext)
			await reloaded.initialize()
			expect(reloaded.getValues()).not.toHaveProperty("personality")
			expect(await reloaded.export()).toMatchObject({ customInstructions: "My instructions" })
			expect(await reloaded.export()).not.toHaveProperty("personality")

			mockGlobalState.update.mockClear()
			const imported = { personality: "friendly", customInstructions: "Imported instructions" }
			await reloaded.setValues(imported)
			expect(mockGlobalState.update).not.toHaveBeenCalledWith("personality", expect.anything())
			expect(reloaded.getValues()).not.toHaveProperty("personality")
			expect(await reloaded.export()).toMatchObject({ customInstructions: "Imported instructions" })
		})
	})

	describe("English-only language settings", () => {
		it("normalizes saved and imported locales while preserving unrelated preferences", async () => {
			mockGlobalState.get.mockImplementation((key: string) =>
				key === "language" ? "fr" : key === "soundEnabled" ? true : undefined,
			)
			const reloaded = new ContextProxy(mockContext)
			await reloaded.initialize()
			expect(reloaded.getValue("language")).toBe("en")
			expect(await reloaded.export()).toMatchObject({ language: "en", soundEnabled: true })
			const legacy = JSON.parse('{"language":"ja","soundEnabled":false}')
			await reloaded.setValues(legacy)
			expect(mockGlobalState.update).toHaveBeenCalledWith("language", "en")
			expect(reloaded.getValues()).toMatchObject({ language: "en", soundEnabled: false })
		})
	})

	describe("automatic steering persistence", () => {
		it("keeps missing values unset and round-trips explicit choices through storage and export", async () => {
			const stored = new Map<string, unknown>()
			mockGlobalState.get.mockImplementation((key: string) => stored.get(key))
			mockGlobalState.update.mockImplementation(async (key: string, value: unknown) => {
				if (value === undefined) stored.delete(key)
				else stored.set(key, value)
			})
			expect(proxy.getValue("autoSteer")).toBeUndefined()

			for (const autoSteer of [true, false]) {
				await proxy.setValues({ autoSteer })
				const reloaded = new ContextProxy(mockContext)
				await reloaded.initialize()
				expect(reloaded.getValue("autoSteer")).toBe(autoSteer)
				expect(await reloaded.export()).toMatchObject({ autoSteer })
			}

			await proxy.resetAllState()
			expect(stored.has("autoSteer")).toBe(false)
			expect(proxy.getValue("autoSteer")).toBeUndefined()
		})
	})

	describe("ticket auto-approval persistence", () => {
		it("keeps missing settings disabled and round-trips explicit choices through storage and export", async () => {
			const stored = new Map<string, unknown>()
			mockGlobalState.get.mockImplementation((key: string) => stored.get(key))
			mockGlobalState.update.mockImplementation(async (key: string, value: unknown) => {
				if (value === undefined) stored.delete(key)
				else stored.set(key, value)
			})
			expect(proxy.getValue("alwaysAllowTickets")).toBeUndefined()

			for (const alwaysAllowTickets of [true, false]) {
				await proxy.setValues({ alwaysAllowTickets })
				const reloaded = new ContextProxy(mockContext)
				await reloaded.initialize()
				expect(reloaded.getValue("alwaysAllowTickets")).toBe(alwaysAllowTickets)
				expect(await reloaded.export()).toMatchObject({ alwaysAllowTickets })
			}

			await proxy.setValue("alwaysAllowTickets", true)
			await proxy.resetAllState()
			expect(stored.has("alwaysAllowTickets")).toBe(false)
			expect(proxy.getValue("alwaysAllowTickets")).toBeUndefined()
		})
	})

	describe("retired agent settings", () => {
		it("removes customized legacy settings once without changing task history or current settings", async () => {
			const history = [{ id: "old-task", subagentContextManifest: { limits: { timeoutMs: 10_000 } } }]
			const stored = new Map<string, unknown>([
				["subagentMaxInputTokens", 32_000],
				["subagentRoleTimeoutsMs", { worker: 10_000 }],
				["subagentDefaultApiConfigId", "old-profile"],
				["taskHistory", history],
				["subagentDefaultModel", "new-model"],
			])
			mockGlobalState.get.mockImplementation((key: string) => stored.get(key))
			mockGlobalState.update.mockImplementation(async (key: string, value: unknown) => {
				if (value === undefined) stored.delete(key)
				else stored.set(key, value)
			})
			const migrated = new ContextProxy(mockContext)
			await migrated.initialize()
			expect(migrated.getValue("subagentMaxInputTokens")).toBeUndefined()
			expect(stored.has("subagentRoleTimeoutsMs")).toBe(false)
			expect(stored.has("subagentDefaultApiConfigId")).toBe(false)
			expect(stored.get("taskHistory")).toBe(history)
			expect(stored.get("subagentDefaultModel")).toBe("new-model")
			const writes = mockGlobalState.update.mock.calls.length
			await new ContextProxy(mockContext).initialize()
			expect(mockGlobalState.update).toHaveBeenCalledTimes(writes)
			await migrated.setValues({ subagentMaxInputTokens: 1, subagentRoleTimeoutsMs: { worker: 10_000 } })
			expect(stored.has("subagentMaxInputTokens")).toBe(false)
			expect(await migrated.export()).not.toHaveProperty("subagentRoleTimeoutsMs")
		})
	})

	describe("read-only pass-through properties", () => {
		it("should return extension properties from the original context", () => {
			expect(proxy.extensionUri).toBe(mockContext.extensionUri)
			expect(proxy.extensionPath).toBe(mockContext.extensionPath)
			expect(proxy.globalStorageUri).toBe(mockContext.globalStorageUri)
			expect(proxy.logUri).toBe(mockContext.logUri)
			expect(proxy.extension).toBe(mockContext.extension)
			expect(proxy.extensionMode).toBe(mockContext.extensionMode)
		})
	})

	describe("constructor", () => {
		it("should initialize state cache with all global state keys", () => {
			// +3 for condensing-prompt and legacy Vertex credential migration checks.
			expect(mockGlobalState.get).toHaveBeenCalledTimes(GLOBAL_STATE_KEYS.length + 3)
			for (const key of GLOBAL_STATE_KEYS) {
				expect(mockGlobalState.get).toHaveBeenCalledWith(key)
			}
			// Also check for migration calls
			expect(mockGlobalState.get).toHaveBeenCalledWith("customCondensingPrompt")
			expect(mockGlobalState.get).toHaveBeenCalledWith("customSupportPrompts")
		})

		it("should initialize secret cache with all secret keys", () => {
			expect(mockSecrets.get).toHaveBeenCalledTimes(secretStorageKeys.length)
			for (const key of secretStorageKeys) {
				expect(mockSecrets.get).toHaveBeenCalledWith(key)
			}
		})
	})

	describe("getGlobalState", () => {
		it("should return value from cache when it exists", async () => {
			// Manually set a value in the cache
			await proxy.updateGlobalState("apiProvider", "deepseek")

			// Should return the cached value
			const result = proxy.getGlobalState("apiProvider")
			expect(result).toBe("deepseek")

			// Original context should be called once during updateGlobalState (+3 for migration checks)
			expect(mockGlobalState.get).toHaveBeenCalledTimes(GLOBAL_STATE_KEYS.length + 3) // From initialization + migration checks
		})

		it("should handle default values correctly", async () => {
			// No value in cache
			const result = proxy.getGlobalState("apiProvider", "deepseek")
			expect(result).toBe("deepseek")
		})

		it("should bypass cache for pass-through state keys", async () => {
			// Setup mock return value
			mockGlobalState.get.mockReturnValue("pass-through-value")

			// Use a pass-through key (taskHistory)
			const result = proxy.getGlobalState("taskHistory")

			// Should get value directly from original context
			expect(result).toBe("pass-through-value")
			expect(mockGlobalState.get).toHaveBeenCalledWith("taskHistory")
		})

		it("should respect default values for pass-through state keys", async () => {
			// Setup mock to return undefined
			mockGlobalState.get.mockReturnValue(undefined)

			// Use a pass-through key with default value
			const historyItems = [
				{
					id: "1",
					number: 1,
					ts: 1,
					task: "test",
					tokensIn: 1,
					tokensOut: 1,
					totalCost: 1,
				},
			]

			const result = proxy.getGlobalState("taskHistory", historyItems)

			// Should return default value when original context returns undefined
			expect(result).toBe(historyItems)
		})
	})

	describe("updateGlobalState", () => {
		it("publishes new-task reasoning only after persistence and retains the accepted value on rejection", async () => {
			const accepted = { kind: "effort", effort: "low" } as const
			await proxy.updateGlobalState("newTaskReasoningPreference", accepted)
			let rejectWrite!: (error: Error) => void
			mockGlobalState.update.mockImplementationOnce(
				() =>
					new Promise((_resolve, reject) => {
						rejectWrite = reject
					}),
			)
			const write = proxy.updateGlobalState("newTaskReasoningPreference", { kind: "effort", effort: "high" })
			expect(proxy.getGlobalState("newTaskReasoningPreference")).toEqual(accepted)
			rejectWrite(new Error("disk unavailable"))
			await expect(write).rejects.toThrow("disk unavailable")
			expect(proxy.getGlobalState("newTaskReasoningPreference")).toEqual(accepted)
		})
		it("should update state directly in original context", async () => {
			await proxy.updateGlobalState("apiProvider", "deepseek")

			// Should have called original context
			expect(mockGlobalState.update).toHaveBeenCalledWith("apiProvider", "deepseek")

			// Should have stored the value in cache
			const storedValue = await proxy.getGlobalState("apiProvider")
			expect(storedValue).toBe("deepseek")
		})

		it("should bypass cache for pass-through state keys", async () => {
			const historyItems = [
				{
					id: "1",
					number: 1,
					ts: 1,
					task: "test",
					tokensIn: 1,
					tokensOut: 1,
					totalCost: 1,
				},
			]

			await proxy.updateGlobalState("taskHistory", historyItems)

			// Should update original context
			expect(mockGlobalState.update).toHaveBeenCalledWith("taskHistory", historyItems)

			// Setup mock for subsequent get
			mockGlobalState.get.mockReturnValue(historyItems)

			// Should get fresh value from original context
			const storedValue = proxy.getGlobalState("taskHistory")
			expect(storedValue).toBe(historyItems)
			expect(mockGlobalState.get).toHaveBeenCalledWith("taskHistory")
		})
	})

	describe("getSecret", () => {
		it("should return value from cache when it exists", async () => {
			// Manually set a value in the cache
			await proxy.storeSecret("openAiApiKey", "cached-secret")

			// Should return the cached value
			const result = proxy.getSecret("openAiApiKey")
			expect(result).toBe("cached-secret")
		})
	})

	describe("storeSecret", () => {
		it.each(["new-secret", undefined])(
			"does not install a precommit refresh result while writing %s",
			async (value) => {
				let finishWrite!: () => void
				const pendingWrite = new Promise<void>((resolve) => (finishWrite = resolve))
				mockSecrets.store.mockReturnValueOnce(pendingWrite)
				mockSecrets.delete.mockReturnValueOnce(pendingWrite)
				mockSecrets.get.mockClear()

				const saving = proxy.storeSecret("openAiApiKey", value)
				try {
					await proxy.refreshSecrets()
					expect(mockSecrets.get).toHaveBeenCalledWith("openAiApiKey")
					expect(proxy.getSecret("openAiApiKey")).toBe(value)
				} finally {
					finishWrite()
					await saving
				}
			},
		)

		it("orders writes per key and restores the last committed value when a later write fails", async () => {
			let finishFirst!: () => void
			const firstWrite = new Promise<void>((resolve) => (finishFirst = resolve))
			const failure = new Error("SecretStorage unavailable")
			mockSecrets.store.mockImplementation((key: string, value: string) => {
				if (key === "openAiApiKey" && value === "first") return firstWrite
				if (key === "openAiApiKey" && value === "second") return Promise.reject(failure)
				return Promise.resolve()
			})

			const savingFirst = proxy.storeSecret("openAiApiKey", "first")
			const savingSecond = proxy.storeSecret("openAiApiKey", "second")
			const rejection = expect(savingSecond).rejects.toBe(failure)
			try {
				await proxy.storeSecret("geminiApiKey", "independent")
				expect(mockSecrets.store).not.toHaveBeenCalledWith("openAiApiKey", "second")
				expect(proxy.getSecret("openAiApiKey")).toBe("second")
				expect(proxy.getSecret("geminiApiKey")).toBe("independent")
			} finally {
				finishFirst()
				await savingFirst
				await rejection
			}
			expect(proxy.getSecret("openAiApiKey")).toBe("first")
		})

		it.each(["new-secret", undefined])("keeps a newer secret edit to %s during refresh", async (value) => {
			let finishRead!: (value: string) => void
			const pendingRead = new Promise<string>((resolve) => (finishRead = resolve))
			let finishWrite!: () => void
			const pendingWrite = new Promise<void>((resolve) => (finishWrite = resolve))
			mockSecrets.get.mockImplementation((key: string) =>
				key === "openAiApiKey" ? pendingRead : Promise.resolve(undefined),
			)
			mockSecrets.store.mockReturnValueOnce(pendingWrite)
			mockSecrets.delete.mockReturnValueOnce(pendingWrite)
			const refreshing = proxy.refreshSecrets()
			const saving = proxy.storeSecret("openAiApiKey", value)
			try {
				finishRead("test-secret")
				await refreshing
				expect(proxy.getSecret("openAiApiKey")).toBe(value)
			} finally {
				finishWrite()
				await saving
			}
		})

		it("should store secret directly in original context", async () => {
			await proxy.storeSecret("openAiApiKey", "new-secret")

			// Should have called original context
			expect(mockSecrets.store).toHaveBeenCalledWith("openAiApiKey", "new-secret")

			// Should have stored the value in cache
			const storedValue = await proxy.getSecret("openAiApiKey")
			expect(storedValue).toBe("new-secret")
		})

		it("should handle undefined value for secret deletion", async () => {
			await proxy.storeSecret("openAiApiKey", undefined)

			// Should have called delete on original context
			expect(mockSecrets.delete).toHaveBeenCalledWith("openAiApiKey")

			// Should have stored undefined in cache
			const storedValue = await proxy.getSecret("openAiApiKey")
			expect(storedValue).toBeUndefined()
		})
	})

	describe("setValue", () => {
		it("should route secret keys to storeSecret", async () => {
			// Spy on storeSecret
			const storeSecretSpy = vi.spyOn(proxy, "storeSecret")

			// Test with a known secret key
			await proxy.setValue("openAiApiKey", "test-api-key")

			// Should have called storeSecret
			expect(storeSecretSpy).toHaveBeenCalledWith("openAiApiKey", "test-api-key")

			// Should have stored the value in secret cache
			const storedValue = proxy.getSecret("openAiApiKey")
			expect(storedValue).toBe("test-api-key")
		})

		it("should route global state keys to updateGlobalState", async () => {
			// Spy on updateGlobalState
			const updateGlobalStateSpy = vi.spyOn(proxy, "updateGlobalState")

			// Test with a known global state key
			await proxy.setValue("apiModelId", "gpt-4")

			// Should have called updateGlobalState
			expect(updateGlobalStateSpy).toHaveBeenCalledWith("apiModelId", "gpt-4")

			// Should have stored the value in state cache
			const storedValue = proxy.getGlobalState("apiModelId")
			expect(storedValue).toBe("gpt-4")
		})

		it("ignores removed and unknown settings keys", async () => {
			const updateGlobalStateSpy = vi.spyOn(proxy, "updateGlobalState")
			const storeSecretSpy = vi.spyOn(proxy, "storeSecret")

			await proxy.setValue("githubToken" as keyof AlphaCodeSettings, "stale-token")
			await proxy.setValues({ unknownSetting: "unexpected" } as unknown as AlphaCodeSettings)

			expect(updateGlobalStateSpy).not.toHaveBeenCalled()
			expect(storeSecretSpy).not.toHaveBeenCalled()
		})
	})

	describe("setValues", () => {
		it("should process multiple values correctly", async () => {
			// Spy on setValue
			const setValueSpy = vi.spyOn(proxy, "setValue")

			// Test with multiple values
			await proxy.setValues({
				apiModelId: "gpt-4",
				apiProvider: "openai",
				mode: "test-mode",
			})

			// Should have called setValue for each key
			expect(setValueSpy).toHaveBeenCalledTimes(3)
			expect(setValueSpy).toHaveBeenCalledWith("apiModelId", "gpt-4")
			expect(setValueSpy).toHaveBeenCalledWith("apiProvider", "openai")
			expect(setValueSpy).toHaveBeenCalledWith("mode", "test-mode")

			// Should have stored all values in state cache
			expect(proxy.getGlobalState("apiModelId")).toBe("gpt-4")
			expect(proxy.getGlobalState("apiProvider")).toBe("openai")
			expect(proxy.getGlobalState("mode")).toBe("test-mode")
		})

		it("should handle both secret and global state keys", async () => {
			// Spy on storeSecret and updateGlobalState
			const storeSecretSpy = vi.spyOn(proxy, "storeSecret")
			const updateGlobalStateSpy = vi.spyOn(proxy, "updateGlobalState")

			// Test with mixed keys
			await proxy.setValues({
				apiModelId: "gpt-4", // global state
				openAiApiKey: "test-api-key", // secret
			})

			// Should have called appropriate methods
			expect(storeSecretSpy).toHaveBeenCalledWith("openAiApiKey", "test-api-key")
			expect(updateGlobalStateSpy).toHaveBeenCalledWith("apiModelId", "gpt-4")

			// Should have stored values in appropriate caches
			expect(proxy.getSecret("openAiApiKey")).toBe("test-api-key")
			expect(proxy.getGlobalState("apiModelId")).toBe("gpt-4")
		})
	})

	describe("setProviderSettings", () => {
		it("waits for all provider-setting writes before rejecting a failed setValues batch", async () => {
			let release!: () => void
			let enter!: () => void
			const held = new Promise<void>((resolve) => (release = resolve))
			const started = new Promise<void>((resolve) => (enter = resolve))
			const failure = new Error("storage rejection")
			mockGlobalState.update.mockRejectedValueOnce(failure)
			mockSecrets.store.mockImplementationOnce(async () => {
				enter()
				await held
			})
			let settled = false
			const update = proxy.setProviderSettings({ apiModelId: "updated-model", openAiApiKey: "updated-key" }).then(
				() => {
					settled = true
					return undefined
				},
				(error: unknown) => {
					settled = true
					return error
				},
			)
			await started
			let settledWhileHeld: boolean
			try {
				await new Promise<void>((resolve) => setImmediate(resolve))
				settledWhileHeld = settled
			} finally {
				release()
			}
			expect(await update).toBe(failure)
			expect(settledWhileHeld).toBe(false)
			expect(mockGlobalState.update).toHaveBeenCalledWith("apiModelId", "updated-model")
			expect(mockSecrets.store).toHaveBeenCalledWith("openAiApiKey", "updated-key")
		})

		it("should clear old API configuration values and set new ones", async () => {
			// Set up initial API configuration values
			await proxy.updateGlobalState("apiModelId", "old-model")
			await proxy.updateGlobalState("openAiBaseUrl", "https://old-url.com")
			await proxy.updateGlobalState("modelTemperature", 0.7)

			// Spy on setValues
			const setValuesSpy = vi.spyOn(proxy, "setValues")

			// Call setProviderSettings with new configuration
			await proxy.setProviderSettings({
				apiModelId: "new-model",
				apiProvider: "anthropic",
				// Note: openAiBaseUrl is not included in the new config
			})

			// Verify setValues was called with the correct parameters
			// It should include undefined for openAiBaseUrl (to clear it)
			// and the new values for apiModelId and apiProvider
			expect(setValuesSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					apiModelId: "new-model",
					apiProvider: "anthropic",
					openAiBaseUrl: undefined,
					modelTemperature: undefined,
				}),
			)

			// Verify the state cache has been updated correctly
			expect(proxy.getGlobalState("apiModelId")).toBe("new-model")
			expect(proxy.getGlobalState("apiProvider")).toBe("anthropic")
			expect(proxy.getGlobalState("openAiBaseUrl")).toBeUndefined()
			expect(proxy.getGlobalState("modelTemperature")).toBeUndefined()
		})

		it("should handle empty API configuration", async () => {
			// Set up initial API configuration values
			await proxy.updateGlobalState("apiModelId", "old-model")
			await proxy.updateGlobalState("openAiBaseUrl", "https://old-url.com")
			await proxy.updateGlobalState("modelTemperature", 0)
			await proxy.updateGlobalState("openAiUseAzure", false)

			// Spy on setValues
			const setValuesSpy = vi.spyOn(proxy, "setValues")

			// Call setProviderSettings with empty configuration
			await proxy.setProviderSettings({})

			// Verify setValues was called with undefined for all existing API config keys
			expect(setValuesSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					apiModelId: undefined,
					openAiBaseUrl: undefined,
					modelTemperature: undefined,
					openAiUseAzure: undefined,
				}),
			)

			// Verify the state cache has been cleared
			expect(proxy.getGlobalState("apiModelId")).toBeUndefined()
			expect(proxy.getGlobalState("openAiBaseUrl")).toBeUndefined()
			expect(proxy.getGlobalState("modelTemperature")).toBeUndefined()
			expect(proxy.getGlobalState("openAiUseAzure")).toBeUndefined()
		})
	})

	describe("resetAllState", () => {
		it("should clear all in-memory caches", async () => {
			// Setup initial state in caches
			await proxy.setValues({
				apiModelId: "gpt-4", // global state
				openAiApiKey: "test-api-key", // secret
			})

			// Verify initial state
			expect(proxy.getGlobalState("apiModelId")).toBe("gpt-4")
			expect(proxy.getSecret("openAiApiKey")).toBe("test-api-key")

			// Reset all state
			await proxy.resetAllState()

			// Caches should be reinitialized with values from the context
			// Since our mock globalState.get returns undefined by default,
			// the cache should now contain undefined values
			expect(proxy.getGlobalState("apiModelId")).toBeUndefined()
		})

		it("should update all global state keys to undefined", async () => {
			// Setup initial state
			await proxy.updateGlobalState("apiModelId", "gpt-4")
			await proxy.updateGlobalState("apiProvider", "openai")

			// Reset all state
			await proxy.resetAllState()

			// Should have called update with undefined for each key
			for (const key of GLOBAL_STATE_KEYS) {
				expect(mockGlobalState.update).toHaveBeenCalledWith(key, undefined)
			}

			// Total calls include initial setup, and reset.
			const expectedUpdateCalls = 3 + GLOBAL_STATE_KEYS.length
			expect(mockGlobalState.update).toHaveBeenCalledTimes(expectedUpdateCalls)
		})

		it("should delete all secrets", async () => {
			// Setup initial secrets
			await proxy.storeSecret("openAiApiKey", "test-openai-key")

			// Reset all state
			await proxy.resetAllState()

			// Should have called delete for each key
			for (const key of secretStorageKeys) {
				expect(mockSecrets.delete).toHaveBeenCalledWith(key)
			}
			// Total calls should equal the number of secret keys
			expect(mockSecrets.delete).toHaveBeenCalledTimes(secretStorageKeys.length)
		})

		it("should reinitialize caches after reset", async () => {
			// Spy on initialization methods
			const initializeSpy = vi.spyOn(proxy, "initialize")

			// Reset all state
			await proxy.resetAllState()

			// Should reinitialize caches
			expect(initializeSpy).toHaveBeenCalledTimes(1)
		})
	})

	describe("invalid apiProvider migration", () => {
		it("should preserve invalid apiProvider in storage during initialization", async () => {
			// Reset and create a new proxy with invalid provider in state
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "apiProvider") {
					return "invalid-removed-provider" // Invalid/removed provider
				}
				return undefined
			})

			const proxyWithInvalidProvider = new ContextProxy(mockContext)
			await proxyWithInvalidProvider.initialize()

			// Unsupported providers remain identifiable for an explicit runtime error.
			expect(mockGlobalState.update).not.toHaveBeenCalledWith("apiProvider", undefined)
		})

		it("should not clear retired apiProvider from storage during initialization", async () => {
			// Reset and create a new proxy with retired provider in state
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "apiProvider") {
					return "groq" // Retired provider
				}
				return undefined
			})

			const proxyWithRetiredProvider = new ContextProxy(mockContext)
			await proxyWithRetiredProvider.initialize()

			// Should NOT have called update for apiProvider (retired should be preserved)
			const updateCalls = mockGlobalState.update.mock.calls
			const apiProviderUpdateCalls = updateCalls.filter((call: unknown[]) => call[0] === "apiProvider")
			expect(apiProviderUpdateCalls).toHaveLength(0)
		})

		it("should not modify valid apiProvider during initialization", async () => {
			// Reset and create a new proxy with valid provider in state
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "apiProvider") {
					return "anthropic" // Valid provider
				}
				return undefined
			})

			const proxyWithValidProvider = new ContextProxy(mockContext)
			await proxyWithValidProvider.initialize()

			// Should NOT have called update for apiProvider (it's valid)
			const updateCalls = mockGlobalState.update.mock.calls
			const apiProviderUpdateCalls = updateCalls.filter((call: unknown[]) => call[0] === "apiProvider")
			expect(apiProviderUpdateCalls.length).toBe(0)
		})
	})

	describe("getProviderSettings", () => {
		it("should sanitize invalid apiProvider before parsing", async () => {
			// Reset and create a new proxy with an unknown provider in state
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "apiProvider") {
					return "invalid-removed-provider"
				}
				if (key === "apiModelId") {
					return "some-model"
				}
				return undefined
			})

			const proxyWithInvalidProvider = new ContextProxy(mockContext)
			await proxyWithInvalidProvider.initialize()

			const settings = proxyWithInvalidProvider.getProviderSettings()

			// Invalid providers remain visible so the provider layer can report an explicit error.
			expect(settings.apiProvider).toBe("invalid-removed-provider")
			// Other settings should still be present
			expect(settings.apiModelId).toBe("some-model")
		})

		it("should preserve retired apiProvider and provider fields", async () => {
			await proxy.setValues({
				apiProvider: "groq",
				apiModelId: "llama3-70b",
				openAiBaseUrl: "https://api.retired-provider.example/v1",
				openAiApiKey: "retired-provider-key",
			} as unknown as Parameters<ContextProxy["setValues"]>[0])

			const settings = proxy.getProviderSettings()

			expect(settings.apiProvider).toBe("groq")
			expect(settings.apiModelId).toBe("llama3-70b")
			expect(settings.openAiBaseUrl).toBe("https://api.retired-provider.example/v1")
			expect(settings.openAiApiKey).toBe("retired-provider-key")
		})

		it("should pass through valid apiProvider", async () => {
			// Set a valid provider in state
			await proxy.updateGlobalState("apiProvider", "anthropic")
			await proxy.updateGlobalState("apiModelId", "claude-3-opus-20240229")

			const settings = proxy.getProviderSettings()

			// Valid provider should be returned
			expect(settings.apiProvider).toBe("anthropic")
			expect(settings.apiModelId).toBe("claude-3-opus-20240229")
		})

		it("should handle undefined apiProvider gracefully", async () => {
			// Ensure no provider is set
			await proxy.updateGlobalState("apiProvider", undefined)

			const settings = proxy.getProviderSettings()

			// Should not throw and should return undefined
			expect(settings.apiProvider).toBeUndefined()
		})
	})

	describe("old default condensing prompt migration", () => {
		// The old v1 default condensing prompt from before PR #10873
		const OLD_V1_DEFAULT_CONDENSE_PROMPT = `Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.
This summary should be thorough in capturing technical details, code patterns, and architectural decisions that would be essential for continuing with the conversation and supporting any continuing tasks.

Your summary should be structured as follows:
Context: The context to continue the conversation with. If applicable based on the current task, this should include:
		1. Previous Conversation: High level details about what was discussed throughout the entire conversation with the user. This should be written to allow someone to be able to follow the general overarching conversation flow.
		2. Current Work: Describe in detail what was being worked on prior to this request to summarize the conversation. Pay special attention to the more recent messages in the conversation.
		3. Key Technical Concepts: List all important technical concepts, technologies, coding conventions, and frameworks discussed, which might be relevant for continuing with this work.
		4. Relevant Files and Code: If applicable, enumerate specific files and code sections examined, modified, or created for the task continuation. Pay special attention to the most recent messages and changes.
		5. Problem Solving: Document problems solved thus far and any ongoing troubleshooting efforts.
		6. Pending Tasks and Next Steps: Outline all pending tasks that you have explicitly been asked to work on, as well as list the next steps you will take for all outstanding work, if applicable. Include code snippets where they add clarity. For any next steps, include direct quotes from the most recent conversation showing exactly what task you were working on and where you left off. This should be verbatim to ensure there's no information loss in context between tasks.

Example summary structure:
1. Previous Conversation:
		[Detailed description]
2. Current Work:
		[Detailed description]
3. Key Technical Concepts:
		- [Concept 1]
		- [Concept 2]
		- [...]
4. Relevant Files and Code:
		- [File Name 1]
	- [Summary of why this file is important]
	- [Summary of the changes made to this file, if any]
	- [Important Code Snippet]
		- [File Name 2]
	- [Important Code Snippet]
		- [...]
5. Problem Solving:
		[Detailed description]
6. Pending Tasks and Next Steps:
		- [Task 1 details & next steps]
		- [Task 2 details & next steps]
		- [...]

Output only the summary of the conversation so far, without any additional commentary or explanation.`

		it("should clear old v1 default condensing prompt from customSupportPrompts during initialization", async () => {
			// Reset and create a new proxy with old v1 default prompt in customSupportPrompts
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "customSupportPrompts") {
					return { CONDENSE: OLD_V1_DEFAULT_CONDENSE_PROMPT }
				}
				return undefined
			})

			const proxyWithOldDefault = new ContextProxy(mockContext)
			await proxyWithOldDefault.initialize()

			// Should have cleared the old default by updating customSupportPrompts to undefined
			// (since CONDENSE was the only key)
			expect(mockGlobalState.update).toHaveBeenCalledWith("customSupportPrompts", undefined)
		})

		it("should preserve other custom prompts when clearing old v1 default", async () => {
			// Reset and create a new proxy with old v1 default plus other custom prompts
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "customSupportPrompts") {
					return {
						CONDENSE: OLD_V1_DEFAULT_CONDENSE_PROMPT,
						EXPLAIN: "Custom explain prompt",
					}
				}
				return undefined
			})

			const proxyWithOldDefault = new ContextProxy(mockContext)
			await proxyWithOldDefault.initialize()

			// Should have updated customSupportPrompts to keep EXPLAIN but remove CONDENSE
			expect(mockGlobalState.update).toHaveBeenCalledWith("customSupportPrompts", {
				EXPLAIN: "Custom explain prompt",
			})
		})

		it("should not clear truly customized condensing prompts", async () => {
			// Reset and create a new proxy with a truly customized condensing prompt
			vi.clearAllMocks()
			const customPrompt = "My custom condensing instructions"
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "customSupportPrompts") {
					return { CONDENSE: customPrompt }
				}
				return undefined
			})

			const proxyWithCustomPrompt = new ContextProxy(mockContext)
			await proxyWithCustomPrompt.initialize()

			// Should NOT have called update for customSupportPrompts (custom prompt should be preserved)
			const updateCalls = mockGlobalState.update.mock.calls
			const customSupportPromptsUpdateCalls = updateCalls.filter(
				(call: any[]) => call[0] === "customSupportPrompts",
			)
			expect(customSupportPromptsUpdateCalls.length).toBe(0)
		})

		it("should not fail when customSupportPrompts is undefined", async () => {
			// Reset and create a new proxy with no customSupportPrompts
			vi.clearAllMocks()
			mockGlobalState.get.mockReturnValue(undefined)

			const proxyWithNoPrompts = new ContextProxy(mockContext)
			await proxyWithNoPrompts.initialize()

			// Should not have called update for customSupportPrompts
			const updateCalls = mockGlobalState.update.mock.calls
			const customSupportPromptsUpdateCalls = updateCalls.filter(
				(call: any[]) => call[0] === "customSupportPrompts",
			)
			expect(customSupportPromptsUpdateCalls.length).toBe(0)
		})
	})
})
