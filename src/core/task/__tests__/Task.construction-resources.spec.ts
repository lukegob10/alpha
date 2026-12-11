import * as os from "node:os"
import { describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"

import type { AlphaProvider } from "../../webview/AlphaProvider"
import { Task } from "../Task"

vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof vscode>()),
	RelativePattern: class {
		constructor(
			readonly base: string,
			readonly pattern: string,
		) {}
	},
}))

describe("Task construction resource ownership", () => {
	it("does not acquire an ignore watcher for a rejected provider configuration", () => {
		const createWatcher = vscode.workspace.createFileSystemWatcher
		const disposeWatcher = vi.fn()
		const watcher = vi.spyOn(vscode.workspace, "createFileSystemWatcher").mockImplementation((...args) => ({
			...createWatcher(...args),
			dispose: disposeWatcher,
		}))
		const options = {
			provider: { context: { globalStorageUri: { fsPath: os.tmpdir() } } } as AlphaProvider,
			workspacePath: os.tmpdir(),
			taskMode: "code",
			taskApiConfigName: "default",
			startTask: false,
		} as const
		try {
			expect(
				() =>
					new Task({
						...options,
						apiConfiguration: { apiProvider: "anthropic", apiModelId: "unknown-model" },
					}),
			).toThrow("Unsupported anthropic model")
			expect(watcher).not.toHaveBeenCalled()

			const task = new Task({ ...options, apiConfiguration: { apiProvider: "openai", openAiApiKey: "test-key" } })
			try {
				expect(watcher).toHaveBeenCalledOnce()
			} finally {
				task.dispose({ preserveCommandOutputArtifacts: true })
			}
			expect(disposeWatcher).toHaveBeenCalledOnce()
		} finally {
			watcher.mockRestore()
		}
	})
})
