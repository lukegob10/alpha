import * as vscode from "vscode"

import { handleNewTask } from "../handleTask"

type TestUri = Pick<vscode.Uri, "scheme" | "fsPath">

const { createTask, getInstance, window, workspace } = vi.hoisted(() => {
	// The test setup loads the path utilities before this suite supplies its VS Code mock.
	vi.resetModules()
	return {
		createTask: vi.fn(),
		getInstance: vi.fn(),
		window: {
			activeTextEditor: undefined as { document: { uri: TestUri } } | undefined,
			showInputBox: vi.fn(),
		},
		workspace: {
			workspaceFolders: [] as { uri: TestUri }[],
			getWorkspaceFolder: vi.fn(),
		},
	}
})

vi.mock("vscode", () => ({
	commands: { executeCommand: vi.fn() },
	window,
	workspace,
}))

vi.mock("../../core/webview/AlphaProvider", () => ({
	AlphaProvider: { getInstance },
}))

describe("New Chat command", () => {
	beforeEach(() => {
		vi.resetAllMocks()
		window.activeTextEditor = undefined
		workspace.workspaceFolders = []
		getInstance.mockResolvedValue({ createTask })
	})

	it.each([undefined, null, {}, { prompt: undefined }, { prompt: null }, { prompt: "" }])(
		"opens the guarded extension composer for an empty invocation %j",
		async (params) => {
			await handleNewTask(params)

			expect(vscode.window.showInputBox).not.toHaveBeenCalled()
			expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(1)
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith("alpha.plusButtonClicked")
			expect(getInstance).not.toHaveBeenCalled()
			expect(createTask).not.toHaveBeenCalled()
		},
	)

	it.each(
		[42, "unexpected", [], { prompt: 0 }, { prompt: false }, { prompt: ["text"] }, { prompt: {} }].map((params) => [
			params,
		]),
	)("rejects malformed command arguments before changing the view or admitting a task %j", async (params) => {
		await expect(handleNewTask(params)).rejects.toThrow(TypeError)

		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		expect(getInstance).not.toHaveBeenCalled()
		expect(createTask).not.toHaveBeenCalled()
	})

	it("preserves an explicitly supplied task prompt", async () => {
		const prompt = "Inspect this file.\nExplain the failing assertion."

		await handleNewTask({ prompt })

		expect(vscode.window.showInputBox).not.toHaveBeenCalled()
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		expect(getInstance).toHaveBeenCalledOnce()
		expect(createTask).toHaveBeenCalledOnce()
		expect(createTask.mock.calls[0]?.[0]).toBe(prompt)
	})

	it("uses the originating editor's workspace when focus changes while the chat opens", async () => {
		const origin = { uri: { scheme: "file", fsPath: "/origin" } }
		const other = { uri: { scheme: "file", fsPath: "/other" } }
		const originFile = { scheme: "file", fsPath: "/origin/source.ts" }
		const otherFile = { scheme: "file", fsPath: "/other/source.ts" }
		workspace.workspaceFolders = [other, origin]
		workspace.getWorkspaceFolder.mockImplementation((uri) => (uri === originFile ? origin : other))
		window.activeTextEditor = { document: { uri: originFile } }
		let openSidebar!: () => void
		const sidebar = new Promise<{ createTask: typeof createTask }>((resolve) => {
			openSidebar = () => resolve({ createTask })
		})
		getInstance.mockReturnValueOnce(sidebar)

		const prompt = "Inspect the originating workspace."
		const opening = handleNewTask({ prompt })
		expect(getInstance).toHaveBeenCalledOnce()
		expect(createTask).not.toHaveBeenCalled()
		window.activeTextEditor = { document: { uri: otherFile } }
		openSidebar()
		await opening

		expect(workspace.getWorkspaceFolder).toHaveBeenCalledExactlyOnceWith(originFile)
		expect(createTask).toHaveBeenCalledExactlyOnceWith(prompt, undefined, undefined, {
			workspacePath: origin.uri.fsPath,
		})
	})

	it("leaves the task unopened when no Alpha view is available", async () => {
		getInstance.mockResolvedValueOnce(undefined)
		await handleNewTask({ prompt: "Inspect this file" })
		expect(createTask).not.toHaveBeenCalled()
	})

	it("propagates task creation errors", async () => {
		const error = new Error("Task creation failed")
		createTask.mockRejectedValueOnce(error)
		await expect(handleNewTask({ prompt: "Inspect this file" })).rejects.toBe(error)
	})

	it("propagates a failed composer command without starting a task", async () => {
		const error = new Error("Alpha view could not open")
		vi.mocked(vscode.commands.executeCommand).mockRejectedValueOnce(error)

		await expect(handleNewTask(undefined)).rejects.toBe(error)
		expect(vscode.window.showInputBox).not.toHaveBeenCalled()
		expect(createTask).not.toHaveBeenCalled()
	})
})
