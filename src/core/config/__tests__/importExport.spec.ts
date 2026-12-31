// npx vitest src/core/config/__tests__/importExport.spec.ts

import fs from "fs/promises"
import * as path from "path"

import * as vscode from "vscode"

import type { ProviderName } from "@alpha-code/types"

import {
	importSettings,
	importSettingsFromPath,
	importSettingsFromFile,
	importSettingsWithFeedback,
	exportSettings,
} from "../importExport"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { ContextProxy } from "../ContextProxy"
import { CustomModesManager } from "../CustomModesManager"
import { safeWriteJson } from "../../../utils/safeWriteJson"

import type { Mock } from "vitest"

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn(),
		}),
	},
	window: {
		showOpenDialog: vi.fn(),
		showSaveDialog: vi.fn(),
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
	},
	Uri: {
		file: vi.fn((filePath) => ({ fsPath: filePath })),
	},
}))

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn(),
		mkdir: vi.fn(),
		writeFile: vi.fn(),
		access: vi.fn(),
		constants: {
			F_OK: 0,
			R_OK: 4,
		},
	},
	readFile: vi.fn(),
	mkdir: vi.fn(),
	writeFile: vi.fn(),
	access: vi.fn(),
	constants: {
		F_OK: 0,
		R_OK: 4,
	},
}))

vi.mock("os", () => ({
	default: {
		homedir: vi.fn(() => "/mock/home"),
	},
	homedir: vi.fn(() => "/mock/home"),
}))

vi.mock("../../../utils/safeWriteJson")

// Mock buildApiHandler to avoid issues with provider instantiation in tests
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockImplementation((config) => {
		// Return different model info based on the provider and model
		const getModelInfo = () => {
			if (config.apiProvider === "anthropic" && config.apiModelId === "claude-3-5-sonnet-20241022") {
				return {
					id: "claude-3-5-sonnet-20241022",
					info: {
						supportsReasoningBudget: true,
						requiredReasoningBudget: true,
					},
				}
			}
			// Default fallback
			return {
				id: config.apiModelId || "claude-sonnet-4-5",
				info: {
					supportsReasoningBudget: false,
					requiredReasoningBudget: false,
				},
			}
		}

		return {
			getModel: vi.fn().mockReturnValue(getModelInfo()),
		}
	}),
}))

describe("importExport", () => {
	let mockProviderSettingsManager: ReturnType<typeof vi.mocked<ProviderSettingsManager>>
	let mockContextProxy: ReturnType<typeof vi.mocked<ContextProxy>>
	let mockExtensionContext: ReturnType<typeof vi.mocked<vscode.ExtensionContext>>
	let mockCustomModesManager: ReturnType<typeof vi.mocked<CustomModesManager>>

	beforeEach(() => {
		vi.clearAllMocks()

		mockProviderSettingsManager = {
			export: vi.fn(),
			import: vi.fn(),
			listConfig: vi.fn(),
		} as unknown as ReturnType<typeof vi.mocked<ProviderSettingsManager>>

		mockContextProxy = {
			setValues: vi.fn(),
			setValue: vi.fn(),
			export: vi.fn().mockImplementation(() => Promise.resolve({})),
			setProviderSettings: vi.fn(),
			getValue: vi.fn(),
		} as unknown as ReturnType<typeof vi.mocked<ContextProxy>>

		mockCustomModesManager = { updateCustomMode: vi.fn() } as unknown as ReturnType<
			typeof vi.mocked<CustomModesManager>
		>

		const map = new Map<string, string>()

		mockExtensionContext = {
			secrets: {
				get: vi.fn().mockImplementation((key: string) => map.get(key)),
				store: vi.fn().mockImplementation((key: string, value: string) => map.set(key, value)),
				delete: vi.fn().mockImplementation((key: string) => map.delete(key)),
			},
		} as unknown as ReturnType<typeof vi.mocked<vscode.ExtensionContext>>
	})

	describe("importSettings", () => {
		it("imports recognized settings without forwarding unknown global or active profile fields", async () => {
			const profile = { id: "current", apiProvider: "openai", openAiModelId: "example" }
			;(fs.readFile as Mock).mockResolvedValueOnce(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "current",
						apiConfigs: { current: { ...profile, unrecognizedApiKey: "unused" } },
					},
					globalSettings: {
						customInstructions: "Keep public APIs stable",
						unrecognizedFeature: { enabled: true },
					},
				}),
			)

			const result = await importSettingsFromPath("/mock/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(mockContextProxy.setValues).toHaveBeenCalledExactlyOnceWith({
				customInstructions: "Keep public APIs stable",
			})
			expect(mockContextProxy.setProviderSettings).toHaveBeenCalledExactlyOnceWith(profile)
			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith(
				expect.objectContaining({ apiConfigs: { current: profile } }),
			)
		})

		it("preserves legacy global rate limits for imported profiles without overriding explicit limits", async () => {
			const globals = new Map<string, unknown>()
			const extensionContext = {
				...mockExtensionContext,
				globalState: {
					get: (key: string) => globals.get(key),
					update: async (key: string, value: unknown) => void globals.set(key, value),
				},
			} as unknown as vscode.ExtensionContext
			const manager = new ProviderSettingsManager(extensionContext)
			const contextProxy = new ContextProxy(extensionContext)
			await contextProxy.initialize()
			await manager.saveConfig("local", { apiProvider: "vscode-lm" })
			;(fs.readFile as Mock).mockResolvedValueOnce(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "inherited",
						apiConfigs: {
							inherited: { id: "inherited-id", apiProvider: "openai" },
							explicit: { id: "explicit-id", apiProvider: "openai", rateLimitSeconds: 43 },
							disabled: { id: "disabled-id", apiProvider: "openai", rateLimitSeconds: 0 },
						},
						migrations: { rateLimitSecondsMigrated: false },
					},
					globalSettings: { rateLimitSeconds: 42 },
				}),
			)

			const result = await importSettingsFromPath("/mock/settings.json", {
				providerSettingsManager: manager,
				contextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toMatchObject({ success: true })
			expect(contextProxy.getProviderSettings().rateLimitSeconds).toBe(42)
			const expectRates = async (profiles: ProviderSettingsManager) => {
				await expect(profiles.getProfile({ name: "inherited" })).resolves.toMatchObject({
					rateLimitSeconds: 42,
				})
				await expect(profiles.getProfile({ name: "explicit" })).resolves.toMatchObject({ rateLimitSeconds: 43 })
				await expect(profiles.getProfile({ name: "disabled" })).resolves.toMatchObject({ rateLimitSeconds: 0 })
				expect((await profiles.getProfile({ name: "local" })).rateLimitSeconds).toBeUndefined()
			}
			await expectRates(manager)
			await expectRates(new ProviderSettingsManager(extensionContext))
		})

		it.each(["save", "rename", "delete", "activate", "mode"] as const)(
			"preserves a concurrent profile %s while reading an unrelated settings import",
			async (mutation) => {
				await mockExtensionContext.secrets.store(
					"alpha_config_api_config",
					JSON.stringify({
						currentApiConfigName: "kept",
						apiConfigs: {
							kept: { id: "kept-id", apiProvider: "openai", openAiModelId: "before" },
							other: { id: "other-id", apiProvider: "vscode-lm" },
						},
						modeApiConfigs: { code: "kept-id" },
						migrations: {
							rateLimitSecondsMigrated: true,
							openAiHeadersMigrated: true,
							consecutiveMistakeLimitMigrated: true,
							todoListEnabledMigrated: true,
							claudeCodeLegacySettingsMigrated: true,
						},
					}),
				)
				const manager = new ProviderSettingsManager(mockExtensionContext)
				await manager.initialize()
				let enterRead!: () => void
				let releaseRead!: () => void
				const readEntered = new Promise<void>((resolve) => {
					enterRead = resolve
				})
				const readHeld = new Promise<void>((resolve) => {
					releaseRead = resolve
				})
				;(fs.readFile as Mock).mockImplementationOnce(async () => {
					enterRead()
					await readHeld
					return JSON.stringify({
						providerProfiles: {
							currentApiConfigName: "added",
							apiConfigs:
								mutation === "activate" || mutation === "mode"
									? {}
									: { added: { id: "added-id", apiProvider: "vscode-lm" } },
						},
					})
				})
				const importing = importSettingsFromPath("/mock/settings.json", {
					providerSettingsManager: manager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})
				try {
					await readEntered
					switch (mutation) {
						case "save":
							await manager.saveConfig(
								{ id: "kept-id" },
								{ apiProvider: "openai", openAiModelId: "after" },
							)
							break
						case "rename":
							await manager.renameProfile({ id: "kept-id" }, "renamed")
							break
						case "delete":
							await manager.deleteConfig("other")
							break
						case "activate":
							await manager.activateProfile({ id: "other-id" })
							break
						case "mode":
							await manager.setModeConfig("code", "other-id")
							break
					}
				} finally {
					releaseRead()
				}
				const result = await importing
				expect(result.success).toBe(true)
				const saved = JSON.parse((await mockExtensionContext.secrets.get("alpha_config_api_config"))!)
				switch (mutation) {
					case "save":
						expect(saved.apiConfigs.kept.openAiModelId).toBe("after")
						break
					case "rename":
						expect(saved.apiConfigs).not.toHaveProperty("kept")
						expect(saved.apiConfigs.renamed.id).toBe("kept-id")
						break
					case "delete":
						expect(saved.apiConfigs).not.toHaveProperty("other")
						break
					case "activate":
						expect(saved.currentApiConfigName).toBe("other")
						expect(mockContextProxy.setValue).toHaveBeenCalledWith("currentApiConfigName", "other")
						break
					case "mode":
						expect(saved.modeApiConfigs.code).toBe("other-id")
						break
				}
			},
		)

		it.each([false, true])(
			"ignores retired enhancement settings and remaps delegated profile references after retained import repair (still invalid: %s)",
			async (stillInvalid) => {
				const migrations = {
					rateLimitSecondsMigrated: true,
					openAiHeadersMigrated: true,
					consecutiveMistakeLimitMigrated: true,
					todoListEnabledMigrated: true,
					claudeCodeLegacySettingsMigrated: true,
				}
				await mockExtensionContext.secrets.store(
					"alpha_config_api_config",
					JSON.stringify({
						currentApiConfigName: "kept",
						apiConfigs: {},
						modeApiConfigs: { code: "stable-id" },
						migrations,
						retainedApiConfigs: {
							kept: { id: "stable-id", value: { id: "stable-id", rateLimitSeconds: "old-invalid" } },
						},
					}),
				)
				const manager = new ProviderSettingsManager(mockExtensionContext)
				await manager.initialize()
				;(fs.readFile as Mock).mockResolvedValue(
					JSON.stringify({
						providerProfiles: {
							currentApiConfigName: "kept",
							apiConfigs: {
								kept: {
									id: "import-id",
									apiProvider: "vscode-lm",
									...(stillInvalid ? { rateLimitSeconds: "new-invalid" } : {}),
								},
							},
						},
						globalSettings: {
							enhancementApiConfigId: "import-id",
							subagentDefaultApiConfigId: "import-id",
							subagentApiConfigByRole: { explore: "import-id", review: "import-id", worker: "import-id" },
						},
					}),
				)
				const result = await importSettingsFromPath("/mock/settings.json", {
					providerSettingsManager: manager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})
				expect(result.success).toBe(true)
				expect(mockContextProxy.setValues).toHaveBeenCalledWith({
					subagentDefaultApiConfigId: "stable-id",
					subagentApiConfigByRole: { explore: "stable-id", review: "stable-id", worker: "stable-id" },
				})
				expect(await manager.getModeConfigId("code")).toBe("stable-id")
				if (stillInvalid) {
					expect(mockContextProxy.setProviderSettings).not.toHaveBeenCalled()
					await expect(manager.assertProfileAvailable({ id: "stable-id" })).rejects.toMatchObject({
						code: "invalid",
					})
				} else
					await expect(manager.getProfile({ id: "stable-id" })).resolves.toMatchObject({
						apiProvider: "vscode-lm",
					})
			},
		)

		it("remaps a renamed default profile and its imported routes without changing local routes", async () => {
			const source = new ProviderSettingsManager(mockExtensionContext)
			const originalId = await source.saveConfig("default", { apiProvider: "vscode-lm" })
			await source.renameProfile({ name: "default" }, "Work")
			const exported = await source.export()
			const file = JSON.stringify({
				providerProfiles: { ...exported, modeApiConfigs: { code: originalId } },
				globalSettings: {
					subagentDefaultApiConfigId: originalId,
					subagentApiConfigByRole: { review: originalId },
				},
			})
			await mockExtensionContext.secrets.delete("alpha_config_api_config")
			const manager = new ProviderSettingsManager(mockExtensionContext)
			await manager.initialize()
			let importedId: string | undefined
			for (let attempt = 0; attempt < 2; attempt++) {
				;(fs.readFile as Mock).mockResolvedValueOnce(file)
				const result = await importSettingsFromPath("/mock/settings.json", {
					providerSettingsManager: manager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})
				expect(result.success).toBe(true)
				const work = await manager.getProfileSnapshot({ name: "Work" })
				expect(work.id).not.toBe(originalId)
				importedId ??= work.id
				expect(work.id).toBe(importedId)
				expect(await manager.getModeConfigId("code")).toBe(work.id)
				expect(await manager.getModeConfigId("architect")).toBe(originalId)
				expect(mockContextProxy.setValues).toHaveBeenLastCalledWith({
					subagentDefaultApiConfigId: work.id,
					subagentApiConfigByRole: { review: work.id },
				})
				await manager.saveConfig({ id: work.id }, { apiProvider: "vscode-lm" })
				await expect(manager.getProfile({ id: originalId })).resolves.toMatchObject({ name: "default" })
			}
		})

		it("rejects ambiguous imported delegated references before committing profiles or global settings", async () => {
			const migrations = {
				rateLimitSecondsMigrated: true,
				openAiHeadersMigrated: true,
				consecutiveMistakeLimitMigrated: true,
				todoListEnabledMigrated: true,
				claudeCodeLegacySettingsMigrated: true,
			}
			await mockExtensionContext.secrets.store(
				"alpha_config_api_config",
				JSON.stringify({
					currentApiConfigName: "first",
					apiConfigs: {},
					modeApiConfigs: {},
					migrations,
					retainedApiConfigs: {
						first: { id: "first-id", value: null },
						second: { id: "second-id", value: null },
					},
				}),
			)
			const manager = new ProviderSettingsManager(mockExtensionContext)
			await manager.initialize()
			const before = await mockExtensionContext.secrets.get("alpha_config_api_config")
			;(fs.readFile as Mock).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "first",
						apiConfigs: {
							first: { id: "duplicate-id", apiProvider: "vscode-lm" },
							second: { id: "duplicate-id", apiProvider: "openai" },
						},
					},
					globalSettings: {
						subagentDefaultApiConfigId: "duplicate-id",
						customModes: [{ slug: "custom", name: "Custom", roleDefinition: "mode", groups: ["read"] }],
					},
				}),
			)
			const result = await importSettingsFromPath("/mock/settings.json", {
				providerSettingsManager: manager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result.success).toBe(false)
			expect(result.error).toContain("Ambiguous imported profile identity")
			expect(await mockExtensionContext.secrets.get("alpha_config_api_config")).toBe(before)
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
			expect(mockCustomModesManager.updateCustomMode).not.toHaveBeenCalled()
		})

		it("should return success: false when user cancels file selection", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue(undefined)

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toEqual({ success: false, error: "User cancelled file selection" })

			expect(vscode.window.showOpenDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				canSelectMany: false,
				defaultUri: expect.anything(), // Defaults to Downloads or last export path
			})

			expect(fs.readFile).not.toHaveBeenCalled()
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it.each([false, true])("imports ticket approval %s from settings", async (alwaysAllowTickets) => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "test",
					apiConfigs: {
						test: { apiProvider: "openai" as ProviderName, openAiApiKey: "test-key", id: "test-id" },
					},
				},
				globalSettings: {
					mode: "code",
					autoApprovalEnabled: true,
					alwaysAllowTickets,
				},
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)

			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test", id: "test-id", apiProvider: "openai" as ProviderName },
				{ name: "default", id: "default-id", apiProvider: "anthropic" as ProviderName },
			])

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.export).not.toHaveBeenCalled()

			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "test",
				apiConfigs: {
					test: { apiProvider: "openai" as ProviderName, openAiApiKey: "test-key", id: "test-id" },
				},
			})

			expect(mockContextProxy.setValues).toHaveBeenCalledWith({
				mode: "code",
				autoApprovalEnabled: true,
				alwaysAllowTickets,
			})
			expect(mockContextProxy.setValue).toHaveBeenCalledWith("currentApiConfigName", "test")

			expect(mockContextProxy.setValue).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test", id: "test-id", apiProvider: "openai" as ProviderName },
				{ name: "default", id: "default-id", apiProvider: "anthropic" as ProviderName },
			])
		})

		it("waits for provider state persistence before reporting success", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			;(fs.readFile as Mock).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "test",
						apiConfigs: { test: { apiProvider: "openai", id: "test-id" } },
					},
				}),
			)
			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: "anthropic", id: "default-id" } },
			})
			mockProviderSettingsManager.listConfig.mockResolvedValue([])

			let finishProviderPersistence: (() => void) | undefined
			mockContextProxy.setProviderSettings.mockReturnValue(
				new Promise<void>((resolve) => {
					finishProviderPersistence = resolve
				}),
			)
			let settled = false
			const importing = importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			}).finally(() => {
				settled = true
			})

			await vi.waitFor(() => expect(mockContextProxy.setProviderSettings).toHaveBeenCalledOnce())
			expect(settled).toBe(false)

			finishProviderPersistence?.()
			await expect(importing).resolves.toMatchObject({ success: true })
		})

		it("should return success: false when file content is invalid", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			// Invalid content (missing required fields).
			const mockInvalidContent = JSON.stringify({
				providerProfiles: { apiConfigs: {} },
				globalSettings: {},
			})

			;(fs.readFile as Mock).mockResolvedValue(mockInvalidContent)

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			// Zod 4 includes the expected type in missing-field diagnostics.
			expect(result).toEqual({
				success: false,
				error: "[providerProfiles.currentApiConfigName]: Invalid input: expected string, received undefined",
			})
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it("should import settings successfully when globalSettings key is missing", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "test",
					apiConfigs: {
						test: { apiProvider: "openai" as ProviderName, openAiApiKey: "test-key", id: "test-id" },
					},
				},
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)

			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test", id: "test-id", apiProvider: "openai" as ProviderName },
				{ name: "default", id: "default-id", apiProvider: "anthropic" as ProviderName },
			])

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.export).not.toHaveBeenCalled()
			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "test",
				apiConfigs: {
					test: { apiProvider: "openai" as ProviderName, openAiApiKey: "test-key", id: "test-id" },
				},
			})

			// Should call setValues with an empty object since globalSettings is missing.
			expect(mockContextProxy.setValues).toHaveBeenCalledWith({})
			expect(mockContextProxy.setValue).toHaveBeenCalledWith("currentApiConfigName", "test")
			expect(mockContextProxy.setValue).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test", id: "test-id", apiProvider: "openai" as ProviderName },
				{ name: "default", id: "default-id", apiProvider: "anthropic" as ProviderName },
			])
		})

		it("should return success: false when file content is not valid JSON", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			const mockInvalidJson = "private-test-value-is-not-json"
			;(fs.readFile as Mock).mockResolvedValue(mockInvalidJson)

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(false)
			expect(result.error).toBe("Settings file is not valid JSON. Existing settings were not changed.")
			expect(result.error).not.toContain("private-test-value")
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it("should return success: false when reading file fails", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			;(fs.readFile as Mock).mockRejectedValue(new Error("File read error"))

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toEqual({ success: false, error: "File read error" })
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it("should not clobber existing api configs", async () => {
			const providerSettingsManager = new ProviderSettingsManager(mockExtensionContext)
			await providerSettingsManager.saveConfig("openai", { apiProvider: "openai", id: "openai" })

			const configs = await providerSettingsManager.listConfig()
			expect(configs[0].name).toBe("default")
			expect(configs[1].name).toBe("openai")
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				globalSettings: { mode: "code" },
				providerProfiles: {
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic" as const, id: "anthropic" } },
				},
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			if (result.success && "providerProfiles" in result) {
				expect(result.providerProfiles?.apiConfigs["openai"]).toBeDefined()
				expect(result.providerProfiles?.apiConfigs["default"]).toBeDefined()
				expect(result.providerProfiles?.apiConfigs["default"].apiProvider).toBe("anthropic")
			}
		})

		it("should call updateCustomMode for each custom mode in config", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const customModes = [
				{ slug: "mode1", name: "Mode One", roleDefinition: "Custom role one", groups: [] },
				{ slug: "mode2", name: "Mode Two", roleDefinition: "Custom role two", groups: [] },
			]

			const mockFileContent = JSON.stringify({
				providerProfiles: { currentApiConfigName: "test", apiConfigs: {} },
				globalSettings: { mode: "code", customModes },
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "test",
				apiConfigs: {},
			})

			mockProviderSettingsManager.listConfig.mockResolvedValue([])

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(mockCustomModesManager.updateCustomMode).toHaveBeenCalledTimes(customModes.length)

			customModes.forEach((mode) => {
				expect(mockCustomModesManager.updateCustomMode).toHaveBeenCalledWith(mode.slug, mode)
			})
		})

		it("should import settings from provided file path without showing dialog", async () => {
			const filePath = "/mock/path/settings.json"
			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "test",
					apiConfigs: {
						test: { apiProvider: "openai" as ProviderName, openAiApiKey: "test-key", id: "test-id" },
					},
				},
				globalSettings: { mode: "code", autoApprovalEnabled: true },
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
			;(fs.access as Mock).mockResolvedValue(undefined) // File exists and is readable

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test", id: "test-id", apiProvider: "openai" as ProviderName },
				{ name: "default", id: "default-id", apiProvider: "anthropic" as ProviderName },
			])
			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettingsFromFile(
				{
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				},
				vscode.Uri.file(filePath),
			)

			expect(vscode.window.showOpenDialog).not.toHaveBeenCalled()
			expect(fs.readFile).toHaveBeenCalledWith(filePath, "utf-8")
			expect(result.success).toBe(true)
			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "test",
				apiConfigs: {
					test: { apiProvider: "openai" as ProviderName, openAiApiKey: "test-key", id: "test-id" },
				},
			})
			expect(mockContextProxy.setValues).toHaveBeenCalledWith({ mode: "code", autoApprovalEnabled: true })
		})

		it("should return error when provided file path does not exist", async () => {
			const filePath = "/nonexistent/path/settings.json"
			const accessError = new Error("ENOENT: no such file or directory")

			;(fs.access as Mock).mockRejectedValue(accessError)

			// Create a mock provider for the test
			const mockProvider = {
				settingsImportedAt: 0,
				postStateToWebview: vi.fn().mockResolvedValue(undefined),
				postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
			}

			// Mock the showErrorMessage to capture the error
			const showErrorMessageSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)

			await importSettingsWithFeedback(
				{
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
					provider: mockProvider,
				},
				filePath,
			)

			expect(vscode.window.showOpenDialog).not.toHaveBeenCalled()
			expect(fs.access).toHaveBeenCalledWith(filePath, fs.constants.F_OK | fs.constants.R_OK)
			expect(fs.readFile).not.toHaveBeenCalled()
			expect(showErrorMessageSpy).toHaveBeenCalledWith(expect.stringContaining("errors.settings_import_failed"))

			showErrorMessageSpy.mockRestore()
		})

		it("should handle import when reasoning budget fields are missing from config", async () => {
			// This test verifies that import works correctly when reasoning budget fields are not present

			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "openai-provider",
					apiConfigs: {
						"openai-provider": {
							apiProvider: "openai" as ProviderName,
							apiModelId: "gpt-4",
							id: "openai-id",
							openAiApiKey: "test-key",
							// No modelMaxTokens or modelMaxThinkingTokens fields
						},
					},
				},
				globalSettings: { mode: "code", autoApprovalEnabled: true },
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "openai-provider", id: "openai-id", apiProvider: "openai" as ProviderName },
				{ name: "default", id: "default-id", apiProvider: "anthropic" as ProviderName },
			])

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.export).not.toHaveBeenCalled()

			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "openai-provider",
				apiConfigs: {
					"openai-provider": {
						apiProvider: "openai" as ProviderName,
						apiModelId: "gpt-4",
						openAiApiKey: "test-key",
						id: "openai-id",
					},
				},
			})

			expect(mockContextProxy.setValues).toHaveBeenCalledWith({ mode: "code", autoApprovalEnabled: true })
			expect(mockContextProxy.setValue).toHaveBeenCalledWith("currentApiConfigName", "openai-provider")
		})

		describe("lenient import with invalid providers", () => {
			it("preserves retired providers and legacy fields without a warning", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
				;(fs.readFile as Mock).mockResolvedValue(
					JSON.stringify({
						providerProfiles: {
							currentApiConfigName: "retired-profile",
							apiConfigs: {
								"retired-profile": {
									apiProvider: "groq",
									id: "retired-id",
									groqApiKey: "legacy-groq-key",
								},
							},
						},
					}),
				)
				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic", id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result).toMatchObject({ success: true, warnings: undefined })
				expect(mockProviderSettingsManager.import).toHaveBeenCalledWith(
					expect.objectContaining({
						currentApiConfigName: "retired-profile",
						apiConfigs: expect.objectContaining({
							"retired-profile": expect.objectContaining({
								apiProvider: "groq",
								groqApiKey: "legacy-groq-key",
							}),
						}),
					}),
				)
			})

			it("should preserve profiles with invalid apiProvider and return warnings", async () => {
				// Test importing a profile with a removed/invalid provider like "claude-code"
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: "openai" as ProviderName,
								openAiApiKey: "test-key",
								id: "valid-id",
							},
							"invalid-profile": {
								apiProvider: "claude-code", // Invalid/removed provider
								openAiApiKey: "some-key",
								id: "invalid-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: "openai" as ProviderName },
					{ name: "default", id: "default-id", apiProvider: "anthropic" as ProviderName },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed
				expect(result.success).toBe(true)

				// Should have warnings about the sanitized profile
				expect(result).toHaveProperty("warnings")
				expect((result as { warnings?: string[] }).warnings).toBeDefined()
				expect((result as { warnings?: string[] }).warnings!.length).toBeGreaterThan(0)
				expect((result as { warnings?: string[] }).warnings![0]).toContain("invalid-profile")
				expect((result as { warnings?: string[] }).warnings![0]).toContain("claude-code")

				// The valid profile should be imported
				expect(mockProviderSettingsManager.import).toHaveBeenCalled()
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.apiConfigs["valid-profile"]).toBeDefined()
				expect(importedProfiles.apiConfigs["valid-profile"].apiProvider).toBe("openai")

				// The invalid profile remains identifiable for explicit unsupported-provider handling.
				expect(importedProfiles.apiConfigs["invalid-profile"]).toBeDefined()
				expect(importedProfiles.apiConfigs["invalid-profile"].apiProvider).toBe("claude-code")
			})

			it("retains invalid imported profiles outside executable settings and returns warnings", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: "openai" as ProviderName,
								openAiApiKey: "test-key",
								id: "valid-id",
							},
							"type-invalid": {
								// Invalid type - modelTemperature should be a number, not a string
								modelTemperature: "not-a-number",
								id: "type-invalid-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: "openai" as ProviderName },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed (valid profile was imported)
				expect(result.success).toBe(true)

				// Should have warnings about the skipped profile
				expect((result as { warnings?: string[] }).warnings).toBeDefined()
				expect((result as { warnings?: string[] }).warnings!.some((w) => w.includes("type-invalid"))).toBe(true)
				expect((result as { warnings?: string[] }).warnings!.some((w) => w.includes("retained"))).toBe(true)

				// The valid profile should be imported
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.apiConfigs["valid-profile"]).toBeDefined()

				// The type-invalid profile should NOT be imported
				expect(importedProfiles.apiConfigs["type-invalid"]).toBeUndefined()
				expect(importedProfiles.retainedApiConfigs?.["type-invalid"]).toEqual({
					id: "type-invalid-id",
					value: { modelTemperature: "not-a-number", id: "type-invalid-id" },
				})
			})

			it("rejects an import whose selected profile is absent instead of substituting another profile", async () => {
				const manager = new ProviderSettingsManager(mockExtensionContext)
				await manager.initialize()
				const before = await mockExtensionContext.secrets.get("alpha_config_api_config")
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "invalid-profile",
						apiConfigs: {
							"invalid-profile-1": {
								// Invalid type - rateLimitSeconds should be number
								rateLimitSeconds: "not-a-number",
								id: "invalid-1",
							},
							"invalid-profile-2": {
								// Invalid type - modelTemperature should be number
								modelTemperature: { invalid: "object" },
								id: "invalid-2",
							},
						},
					},
					globalSettings: {
						mode: "code",
						customModes: [{ slug: "custom", name: "Custom", roleDefinition: "mode", groups: ["read"] }],
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				const result = await importSettings({
					providerSettingsManager: manager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Invalid profiles remain recoverable, but an absent selection must never be substituted.
				expect(result.success).toBe(false)
				expect(result.error).toContain('Selected profile "invalid-profile" was not found')
				expect(result.error).toContain("No provider was substituted")

				expect(await mockExtensionContext.secrets.get("alpha_config_api_config")).toBe(before)
				expect(mockCustomModesManager.updateCustomMode).not.toHaveBeenCalled()
			})

			it("should show warning notification when importing with warnings via importSettingsWithFeedback", async () => {
				const filePath = "/mock/path/settings.json"
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: "openai" as ProviderName,
								openAiApiKey: "test-key",
								id: "valid-id",
							},
							"problematic-profile": {
								apiProvider: "removed-provider", // Invalid provider
								openAiApiKey: "some-key",
								id: "problematic-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				;(fs.access as Mock).mockResolvedValue(undefined)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: "openai" as ProviderName },
				])

				const mockProvider = {
					settingsImportedAt: 0,
					postStateToWebview: vi.fn().mockResolvedValue(undefined),
				}

				const showWarningMessageSpy = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined)
				const showInfoMessageSpy = vi
					.spyOn(vscode.window, "showInformationMessage")
					.mockResolvedValue(undefined)
				const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

				await importSettingsWithFeedback(
					{
						providerSettingsManager: mockProviderSettingsManager,
						contextProxy: mockContextProxy,
						customModesManager: mockCustomModesManager,
						provider: mockProvider,
					},
					filePath,
				)

				// Should show warning message with short summary (not full details)
				expect(showWarningMessageSpy).toHaveBeenCalledWith(
					expect.stringContaining("1 profile had issues during import."),
				)
				expect(showWarningMessageSpy).toHaveBeenCalledWith(
					expect.stringContaining("See Developer Tools console for details."),
				)
				// Should log full details to console
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					"Settings import completed with warnings:",
					expect.arrayContaining([expect.stringContaining("problematic-profile")]),
				)
				expect(showInfoMessageSpy).not.toHaveBeenCalled()

				// Provider state should still be updated
				expect(mockProvider.settingsImportedAt).toBeGreaterThan(0)
				expect(mockProvider.postStateToWebview).toHaveBeenCalled()

				showWarningMessageSpy.mockRestore()
				showInfoMessageSpy.mockRestore()
				consoleWarnSpy.mockRestore()
			})

			it("should handle multiple profiles with mixed valid and invalid providers", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "anthropic-profile",
						apiConfigs: {
							"anthropic-profile": {
								apiProvider: "anthropic" as ProviderName,
								anthropicApiKey: "key-1",
								id: "anthropic-id",
							},
							"openai-profile": {
								apiProvider: "openai" as ProviderName,
								openAiApiKey: "key-2",
								id: "openai-id",
							},
							"old-claude-profile": {
								apiProvider: "claude-code", // Removed provider
								openAiApiKey: "key-3",
								id: "claude-id",
							},
							"another-invalid": {
								apiProvider: "some-old-provider", // Another removed provider
								openAiApiKey: "key-4",
								id: "another-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "anthropic-profile", id: "anthropic-id", apiProvider: "anthropic" as ProviderName },
					{ name: "openai-profile", id: "openai-id", apiProvider: "openai" as ProviderName },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed
				expect(result.success).toBe(true)

				// Should have multiple warnings
				const warnings = (result as { warnings?: string[] }).warnings!
				expect(warnings.length).toBe(2) // Two profiles had invalid providers
				expect(warnings.some((w) => w.includes("old-claude-profile"))).toBe(true)
				expect(warnings.some((w) => w.includes("another-invalid"))).toBe(true)

				// Valid profiles should be imported correctly
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.apiConfigs["anthropic-profile"].apiProvider).toBe("anthropic")
				expect(importedProfiles.apiConfigs["openai-profile"].apiProvider).toBe("openai")

				// Invalid provider profiles remain identifiable for explicit unsupported-provider handling.
				expect(importedProfiles.apiConfigs["old-claude-profile"].apiProvider).toBe("claude-code")
				expect(importedProfiles.apiConfigs["another-invalid"].apiProvider).toBe("some-old-provider")
			})

			it("retains an invalid selected import without substituting another provider", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				// Import file where currentApiConfigName points to an invalid profile that gets skipped
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "invalid-current-profile", // This profile is completely invalid
						apiConfigs: {
							"invalid-current-profile": {
								// Invalid type - rateLimitSeconds should be number
								rateLimitSeconds: "not-a-number",
								id: "invalid-current-id",
							},
							"valid-fallback-profile": {
								apiProvider: "openai" as ProviderName,
								openAiApiKey: "test-key",
								id: "fallback-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-fallback-profile", id: "fallback-id", apiProvider: "openai" as ProviderName },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed
				expect(result.success).toBe(true)

				// Should have warnings about the skipped profile AND the fallback
				const warnings = (result as { warnings?: string[] }).warnings!
				expect(warnings).toBeDefined()
				expect(warnings.some((w) => w.includes("invalid-current-profile") && w.includes("retained"))).toBe(true)
				expect(warnings.some((w) => w.includes("defaulting"))).toBe(false)

				// The currentApiConfigName should be set to the valid fallback profile, not the invalid one
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.currentApiConfigName).toBe("invalid-current-profile")

				// contextProxy should also be set with the fallback profile name
				expect(mockContextProxy.setValue).toHaveBeenCalledWith(
					"currentApiConfigName",
					"invalid-current-profile",
				)
				expect(mockContextProxy.setProviderSettings).not.toHaveBeenCalled()
				expect(importedProfiles.retainedApiConfigs?.["invalid-current-profile"].id).toBe("invalid-current-id")

				// The invalid profile should NOT be imported
				expect(importedProfiles.apiConfigs["invalid-current-profile"]).toBeUndefined()
				// The valid fallback profile should be imported
				expect(importedProfiles.apiConfigs["valid-fallback-profile"]).toBeDefined()
			})

			it("retains an all-invalid selected import and reports that it requires repair", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				// All profiles in the import are invalid, but we have existing profiles
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "invalid-profile",
						apiConfigs: {
							"invalid-profile": {
								rateLimitSeconds: "not-a-number",
								id: "invalid-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "existing-profile",
					apiConfigs: {
						"existing-profile": { apiProvider: "anthropic" as ProviderName, id: "existing-id" },
					},
				})

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should fail because no valid profiles could be imported
				expect(result.success).toBe(true)
				expect(
					mockProviderSettingsManager.import.mock.calls[0][0].retainedApiConfigs?.["invalid-profile"].id,
				).toBe("invalid-id")
				expect(mockContextProxy.setValue).toHaveBeenCalledWith("currentApiConfigName", "invalid-profile")
				expect(mockContextProxy.setProviderSettings).not.toHaveBeenCalled()
				expect(
					(result as { warnings?: string[] }).warnings?.some((warning) => warning.includes("retained")),
				).toBe(true)
			})

			it("should show plural summary for multiple profile warnings via importSettingsWithFeedback", async () => {
				const filePath = "/mock/path/settings.json"
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: "openai" as ProviderName,
								openAiApiKey: "test-key",
								id: "valid-id",
							},
							"problematic-profile-1": {
								apiProvider: "removed-provider-1",
								openAiApiKey: "key-1",
								id: "problematic-id-1",
							},
							"problematic-profile-2": {
								apiProvider: "removed-provider-2",
								openAiApiKey: "key-2",
								id: "problematic-id-2",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				;(fs.access as Mock).mockResolvedValue(undefined)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: "anthropic" as ProviderName, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: "openai" as ProviderName },
				])

				const mockProvider = {
					settingsImportedAt: 0,
					postStateToWebview: vi.fn().mockResolvedValue(undefined),
				}

				const showWarningMessageSpy = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined)
				const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

				await importSettingsWithFeedback(
					{
						providerSettingsManager: mockProviderSettingsManager,
						contextProxy: mockContextProxy,
						customModesManager: mockCustomModesManager,
						provider: mockProvider,
					},
					filePath,
				)

				// Should show warning message with plural summary for multiple warnings
				expect(showWarningMessageSpy).toHaveBeenCalledWith(
					expect.stringContaining("2 profiles had issues during import."),
				)
				// Should log full details to console
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					"Settings import completed with warnings:",
					expect.arrayContaining([
						expect.stringContaining("problematic-profile-1"),
						expect.stringContaining("problematic-profile-2"),
					]),
				)

				showWarningMessageSpy.mockRestore()
				consoleWarnSpy.mockRestore()
			})
		})
	})

	describe("exportSettings", () => {
		it("should not export settings when user cancels file selection", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue(undefined)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				defaultUri: expect.anything(),
			})

			expect(mockProviderSettingsManager.export).not.toHaveBeenCalled()
			expect(mockContextProxy.export).not.toHaveBeenCalled()
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("should export settings to the selected file location", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/alpha-code-settings.json",
			})

			const mockProviderProfiles = {
				currentApiConfigName: "test",
				apiConfigs: { test: { apiProvider: "openai" as ProviderName, id: "test-id" } },
				migrations: { rateLimitSecondsMigrated: false },
			}

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
			const mockGlobalSettings = { mode: "code", autoApprovalEnabled: true }
			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				defaultUri: expect.anything(),
			})

			expect(mockProviderSettingsManager.export).toHaveBeenCalled()
			expect(mockContextProxy.export).toHaveBeenCalled()

			expect(safeWriteJson).toHaveBeenCalledWith(
				"/mock/path/alpha-code-settings.json",
				{ providerProfiles: mockProviderProfiles, globalSettings: mockGlobalSettings },
				{ atomicReplace: true },
			)
			expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce()
		})

		it("should include globalSettings when allowedMaxRequests is null", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/alpha-code-settings.json",
			})

			const mockProviderProfiles = {
				currentApiConfigName: "test",
				apiConfigs: { test: { apiProvider: "openai" as ProviderName, id: "test-id" } },
				migrations: { rateLimitSecondsMigrated: false },
			}

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)

			const mockGlobalSettings = {
				mode: "code",
				autoApprovalEnabled: true,
				allowedMaxRequests: null,
			}

			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(safeWriteJson).toHaveBeenCalledWith(
				"/mock/path/alpha-code-settings.json",
				{ providerProfiles: mockProviderProfiles, globalSettings: mockGlobalSettings },
				{ atomicReplace: true },
			)
		})

		it("reports a write failure without advancing the remembered destination", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/alpha-code-settings.json",
			})

			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "test",
				apiConfigs: { test: { apiProvider: "openai" as ProviderName, id: "test-id" } },
				migrations: { rateLimitSecondsMigrated: false },
			})

			mockContextProxy.export.mockResolvedValue({ mode: "code" })
			// Simulate an error during the safeWriteJson operation
			;(safeWriteJson as Mock).mockRejectedValueOnce(new Error("Safe write error"))

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalled()
			expect(mockProviderSettingsManager.export).toHaveBeenCalled()
			expect(mockContextProxy.export).toHaveBeenCalled()
			expect(safeWriteJson).toHaveBeenCalledOnce()
			expect(mockContextProxy.setValue).not.toHaveBeenCalled()
			expect(vscode.window.showErrorMessage).toHaveBeenCalledOnce()
			expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		})

		it("should use the correct default save location", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue(undefined)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				defaultUri: expect.anything(),
			})

			expect(vscode.Uri.file).toHaveBeenCalledWith(
				path.join("/mock/home", "Downloads", "alpha-code-settings.json"),
			)
		})
	})
})
