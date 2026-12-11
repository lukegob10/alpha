import fs from "fs/promises"
import os from "os"
import path from "path"

import * as vscode from "vscode"

import { ContextProxy } from "../ContextProxy"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { exportSettings } from "../importExport"

vi.mock("vscode", () => ({
	workspace: {},
	Uri: { file: (fsPath: string) => ({ fsPath }) },
	window: { showSaveDialog: vi.fn(), showErrorMessage: vi.fn(), showInformationMessage: vi.fn() },
}))
vi.mock("../../../api", () => ({ buildApiHandler: vi.fn() }))

describe("settings export durability", () => {
	let directory: string
	let destination: string
	const existingBackup = '{"providerProfiles":{"apiConfigs":{}},"globalSettings":{"soundEnabled":false}}\n'

	beforeEach(async () => {
		vi.clearAllMocks()
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-settings-export-"))
		destination = path.join(directory, "alpha-code-settings.json")
		await fs.writeFile(destination, existingBackup)
		vi.mocked(vscode.window.showSaveDialog).mockResolvedValue(vscode.Uri.file(destination))
	})

	afterEach(async () => {
		await fs.rm(directory, { recursive: true, force: true })
	})

	async function fixture() {
		const globals = new Map<string, unknown>([["soundEnabled", true]])
		const secrets = new Map<string, string>()
		const globalRead = vi.fn((key: string) => globals.get(key))
		const secretRead = vi.fn(async (key: string) => secrets.get(key))
		const context = {
			globalState: {
				get: globalRead,
				update: vi.fn(async (key: string, value: unknown) => globals.set(key, value)),
			},
			secrets: {
				get: secretRead,
				store: vi.fn(async (key: string, value: string) => secrets.set(key, value)),
			},
		} as unknown as vscode.ExtensionContext
		const contextProxy = new ContextProxy(context)
		const providerSettingsManager = new ProviderSettingsManager(context)
		await Promise.all([contextProxy.initialize(), providerSettingsManager.initialize()])
		return { providerSettingsManager, contextProxy, globals, globalRead, secretRead }
	}

	it.each(["invalid setting", "global storage failure", "profile storage failure"])(
		"preserves the selected backup and reports failure on %s",
		async (failure) => {
			const options = await fixture()
			if (failure === "invalid setting") options.globals.set("soundEnabled", "invalid")
			if (failure === "global storage failure") {
				options.globalRead.mockImplementation((key) => {
					if (key === "soundEnabled") throw new Error("secret-diagnostic-marker")
					return options.globals.get(key)
				})
			}
			if (failure === "profile storage failure") {
				options.secretRead.mockRejectedValueOnce(new Error("secret-diagnostic-marker"))
			}

			await exportSettings(options)

			expect(await fs.readFile(destination, "utf8")).toBe(existingBackup)
			expect(options.globals.has("lastSettingsExportPath")).toBe(false)
			expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
			expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
				expect.not.stringContaining("secret-diagnostic-marker"),
			)
		},
	)

	it("replaces the selected backup with both settings sections and confirms success", async () => {
		const options = await fixture()

		await exportSettings(options)

		expect(JSON.parse(await fs.readFile(destination, "utf8"))).toMatchObject({
			providerProfiles: { apiConfigs: { default: { id: expect.any(String) } } },
			globalSettings: { soundEnabled: true },
		})
		expect(await fs.readdir(directory)).toEqual(["alpha-code-settings.json"])
		expect(options.globals.get("lastSettingsExportPath")).toBe(destination)
		expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce()
		expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
	})
})
