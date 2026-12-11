import { DiffViewProvider, DIFF_VIEW_URI_SCHEME, DIFF_VIEW_LABEL_CHANGES } from "../DiffViewProvider"
import * as vscode from "vscode"
import * as path from "path"
import delay from "delay"
import * as fs from "fs/promises"
import { createDirectoriesForFile } from "../../../utils/fs"

vi.mock("../../../i18n", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../i18n")>()
	const { default: enTools } = await import("../../../i18n/locales/en/tools.json")
	return {
		...actual,
		t: (key: string, options?: Record<string, unknown>) => {
			const [namespace, translationPath] = key.split(":")
			let value: unknown = namespace === "tools" ? enTools : undefined
			for (const segment of translationPath?.split(".") ?? []) {
				value =
					typeof value === "object" && value !== null
						? (value as Record<string, unknown>)[segment]
						: undefined
			}
			if (typeof value !== "string") return key
			return value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? `{{${name}}}`))
		},
	}
})

// Mock delay
vi.mock("delay", () => ({
	default: vi.fn().mockResolvedValue(undefined),
}))

// Mock fs/promises
vi.mock("fs/promises", () => ({
	readFile: vi.fn().mockResolvedValue("file content"),
	writeFile: vi.fn().mockResolvedValue(undefined),
	mkdtemp: vi.fn().mockResolvedValue("/mock/preview"),
	unlink: vi.fn().mockResolvedValue(undefined),
	rmdir: vi.fn().mockResolvedValue(undefined),
}))

// Mock utils
vi.mock("../../../utils/fs", () => ({
	createDirectoriesForFile: vi.fn().mockResolvedValue([]),
}))

// Mock path
vi.mock("path", () => ({
	join: vi.fn((...parts) => parts.join("/")),
	resolve: vi.fn((cwd, relPath) => `${cwd}/${relPath}`),
	basename: vi.fn((path) => path.split("/").pop()),
}))

// Mock vscode
vi.mock("vscode", () => ({
	workspace: {
		applyEdit: vi.fn(),
		onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		openTextDocument: vi.fn().mockResolvedValue({
			isDirty: false,
			save: vi.fn().mockResolvedValue(undefined),
		}),
		textDocuments: [],
		fs: {
			stat: vi.fn(),
		},
	},
	window: {
		createTextEditorDecorationType: vi.fn(),
		showTextDocument: vi.fn(),
		onDidChangeVisibleTextEditors: vi.fn(() => ({ dispose: vi.fn() })),
		tabGroups: {
			all: [],
			close: vi.fn(),
		},
		visibleTextEditors: [],
	},
	commands: {
		executeCommand: vi.fn(),
	},
	languages: {
		getDiagnostics: vi.fn(() => []),
	},
	DiagnosticSeverity: {
		Error: 0,
		Warning: 1,
		Information: 2,
		Hint: 3,
	},
	WorkspaceEdit: vi.fn().mockImplementation(function () {
		return {
			replace: vi.fn(),
			delete: vi.fn(),
		}
	}),
	ViewColumn: {
		Active: 1,
		Beside: 2,
		One: 1,
		Two: 2,
		Three: 3,
		Four: 4,
		Five: 5,
		Six: 6,
		Seven: 7,
		Eight: 8,
		Nine: 9,
	},
	Range: vi.fn(),
	Position: vi.fn(),
	Selection: vi.fn(),
	TextEditorRevealType: {
		InCenter: 2,
	},
	TabInputTextDiff: class TabInputTextDiff {},
	TabInputText: class TabInputText {},
	Uri: {
		file: vi.fn((path) => ({ fsPath: path, scheme: "file", toString: () => path })),
		parse: vi.fn((uri) => ({ with: vi.fn(() => ({})) })),
	},
}))

// Mock DecorationController
vi.mock("../DecorationController", () => ({
	DecorationController: vi.fn().mockImplementation(function () {
		return {
			setActiveLine: vi.fn(),
			updateOverlayAfterLine: vi.fn(),
			addLines: vi.fn(),
			clear: vi.fn(),
		}
	}),
}))

describe("DiffViewProvider", () => {
	let diffViewProvider: DiffViewProvider
	const mockCwd = "/mock/cwd"
	let mockWorkspaceEdit: { replace: any; delete: any }
	let mockTask: any

	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(fs.readFile).mockReset().mockResolvedValue("file content")
		vi.mocked(fs.writeFile).mockReset().mockResolvedValue(undefined)
		;(vscode.workspace as any).textDocuments = []
		Object.defineProperty(vscode.window.tabGroups, "all", { value: [], writable: true, configurable: true })
		;(vscode.window as any).visibleTextEditors = []
		mockWorkspaceEdit = {
			replace: vi.fn(),
			delete: vi.fn(),
		}
		vi.mocked(vscode.WorkspaceEdit).mockImplementation(function () {
			return mockWorkspaceEdit as any
		})

		// Create a mock Task instance
		mockTask = {
			getTaskCancellationSignal: vi.fn(() => new AbortController().signal),
			alphaIgnoreController: { validateAccess: vi.fn().mockReturnValue(true) },
			providerRef: {
				deref: vi.fn().mockReturnValue({
					getState: vi.fn().mockResolvedValue({
						includeDiagnosticMessages: true,
						maxDiagnosticMessages: 50,
					}),
				}),
			},
		}

		diffViewProvider = new DiffViewProvider(mockCwd, mockTask)
		// Mock the necessary properties and methods
		;(diffViewProvider as any).relPath = "test.txt"
		;(diffViewProvider as any).activeDiffEditor = {
			document: {
				uri: { fsPath: `${mockCwd}/test.txt` },
				getText: vi.fn().mockReturnValue(""),
				lineCount: 10,
				version: 1,
			},
			selection: {
				active: { line: 0, character: 0 },
				anchor: { line: 0, character: 0 },
			},
			edit: vi.fn().mockResolvedValue(true),
			revealRange: vi.fn(),
		}
		;(diffViewProvider as any).activeLineController = { setActiveLine: vi.fn(), clear: vi.fn() }
		;(diffViewProvider as any).fadedOverlayController = {
			updateOverlayAfterLine: vi.fn(),
			addLines: vi.fn(),
			clear: vi.fn(),
		}
		const document = (diffViewProvider as any).activeDiffEditor.document
		;(diffViewProvider as any).previewContent = ""
		;(diffViewProvider as any).previewVersion = 1
		;(diffViewProvider as any).activeDiffEditor.edit.mockImplementation(async (callback: any) => {
			callback({
				replace: (range: any, text: string) => {
					mockWorkspaceEdit.replace(document.uri, range, text)
					document.getText.mockReturnValue(text)
					document.version++
				},
			})
			return true
		})
	})

	it.each([false, true])("preserves edit feedback with the appropriate notice for partial=%s", async (partial) => {
		mockTask.say = vi.fn()
		diffViewProvider.userEdits = "user adjustment"
		diffViewProvider.newProblemsMessage = "diagnostic feedback"
		const result = JSON.parse(await diffViewProvider.pushToolWriteResult(mockTask, mockCwd, false, { partial }))
		expect(result).toMatchObject({
			path: "test.txt",
			operation: "modified",
			user_edits: "user adjustment",
			problems: "diagnostic feedback",
		})
		expect(mockTask.say).toHaveBeenCalledOnce()
		if (partial) {
			expect(result.notice).toContain("Read the current file")
			expect(result.notice).not.toContain("The save is complete")
		} else {
			expect(result.notice).toContain("The save is complete at the reported path with the changes already shown.")
			expect(result.notice).not.toContain("Proceed with the task")
		}
	})

	describe("update method", () => {
		it("preserves the supplied replacement without adding a final newline", async () => {
			;(diffViewProvider as any).originalContent = "Original content\r\n"
			await diffViewProvider.update("New content", true)

			expect(mockWorkspaceEdit.replace).toHaveBeenCalledWith(expect.anything(), expect.anything(), "New content")
		})

		it("preserves an explicitly supplied final newline", async () => {
			;(diffViewProvider as any).originalContent = "Original content\r\n"
			await diffViewProvider.update("New content\r\n", true)

			expect(mockWorkspaceEdit.replace).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				"New content\r\n",
			)
		})

		it("should not add newline when original content does not end with one", async () => {
			;(diffViewProvider as any).originalContent = "Original content"
			await diffViewProvider.update("New content", true)

			expect(mockWorkspaceEdit.replace).toHaveBeenCalledWith(expect.anything(), expect.anything(), "New content")
		})

		it("fails when the final exact-content edit is rejected", async () => {
			;(diffViewProvider as any).originalContent = "Original content"
			;(diffViewProvider as any).activeDiffEditor.document.lineCount = 1
			;(diffViewProvider as any).activeDiffEditor.edit.mockResolvedValueOnce(false)

			await expect(diffViewProvider.update("New content", true)).rejects.toThrow("Failed to apply the content")
		})
	})

	describe("open method", () => {
		it("should pre-open file as text document before executing diff command", async () => {
			// Setup
			const mockEditor = {
				document: {
					uri: { fsPath: `/mock/preview/test.md`, scheme: "file" },
					getText: vi.fn().mockReturnValue("file content"),
					lineCount: 0,
				},
				selection: {
					active: { line: 0, character: 0 },
					anchor: { line: 0, character: 0 },
				},
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			}

			// Track the order of calls
			const callOrder: string[] = []

			// Mock showTextDocument to track when it's called
			vi.mocked(vscode.window.showTextDocument).mockImplementation(async (uri, options) => {
				callOrder.push("showTextDocument")
				expect(options).toEqual({ preview: false, viewColumn: vscode.ViewColumn.Active, preserveFocus: true })
				return mockEditor as any
			})

			// Mock executeCommand to track when it's called
			vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
				callOrder.push("executeCommand")
				expect(command).toBe("vscode.diff")
				return undefined
			})

			// Mock workspace.onDidOpenTextDocument to trigger immediately
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				// Trigger the callback immediately with the document
				setTimeout(() => {
					callback({ uri: { fsPath: `/mock/preview/test.md`, scheme: "file" } } as any)
				}, 0)
				return { dispose: vi.fn() }
			})

			// Mock window.visibleTextEditors to return our editor
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor as any]

			// Set up for file
			;(diffViewProvider as any).editType = "modify"

			// Execute open
			await diffViewProvider.open("test.md")

			// Verify that showTextDocument was called before executeCommand
			expect(callOrder).toEqual(["showTextDocument", "executeCommand"])

			// Verify that showTextDocument was called with preview: false and preserveFocus: true
			expect(vscode.window.showTextDocument).toHaveBeenCalledWith(
				expect.objectContaining({ fsPath: `/mock/preview/test.md` }),
				{ preview: false, viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
			)

			// Verify that the diff command was executed
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
				"vscode.diff",
				expect.any(Object),
				expect.any(Object),
				`test.md: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				{ preserveFocus: true },
			)
		})

		it("should handle showTextDocument failure", async () => {
			// Mock showTextDocument to fail
			vi.mocked(vscode.window.showTextDocument).mockRejectedValue(new Error("Cannot open file"))

			// Mock workspace.onDidOpenTextDocument
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockReturnValue({ dispose: vi.fn() })

			// Mock window.onDidChangeVisibleTextEditors
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })

			// Set up for file
			;(diffViewProvider as any).editType = "modify"

			// Try to open and expect rejection
			await expect(diffViewProvider.open("test.md")).rejects.toThrow(
				"Failed to open diff editor for test.md: Cannot open file",
			)
		})
	})

	describe("closeAllDiffViews method", () => {
		it("closes only this session's clean preview tabs", async () => {
			// Mock tab groups with various types of tabs
			const mockTabs = [
				// Normal diff view
				{
					input: {
						constructor: { name: "TabInputTextDiff" },
						original: { scheme: DIFF_VIEW_URI_SCHEME },
						modified: { fsPath: "/test/file1.ts", scheme: "file" },
					},
					label: `file1.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
					isDirty: false,
				},
				// Diff view identified by label (for pre-opened files)
				{
					input: {
						constructor: { name: "TabInputTextDiff" },
						original: { scheme: "file" }, // Different scheme due to pre-opening
						modified: { fsPath: "/test/file2.md" },
					},
					label: `file2.md: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
					isDirty: false,
				},
				// Regular file tab (should not be closed)
				{
					input: {
						constructor: { name: "TabInputText" },
						uri: { fsPath: "/test/file3.js" },
					},
					label: "file3.js",
					isDirty: false,
				},
				// Dirty diff view (should not be closed)
				{
					input: {
						constructor: { name: "TabInputTextDiff" },
						original: { scheme: DIFF_VIEW_URI_SCHEME },
						modified: { fsPath: "/test/file4.ts" },
					},
					label: `file4.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
					isDirty: true,
				},
			]

			// Make tabs appear as TabInputTextDiff instances
			mockTabs.forEach((tab) => {
				if (tab.input.constructor.name === "TabInputTextDiff") {
					Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
				}
			})

			// Mock the tabGroups getter
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: () => [
					{
						tabs: mockTabs as any,
					},
				],
				configurable: true,
			})

			const closedTabs: any[] = []
			vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
				closedTabs.push(tab)
				return Promise.resolve(true)
			})
			;(diffViewProvider as any).previewPath = "/test/file1.ts"
			;(diffViewProvider as any).previewDirectory = "/test"

			// Execute closeAllDiffViews
			await (diffViewProvider as any).closeAllDiffViews()

			// Verify that only the appropriate tabs were closed
			expect(closedTabs).toHaveLength(1)
			expect(closedTabs[0].label).toBe(`file1.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`)

			// Verify that the regular file and dirty diff were not closed
			expect(closedTabs.find((t) => t.label === "file3.js")).toBeUndefined()
			expect(
				closedTabs.find((t) => t.label === `file4.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)` && t.isDirty),
			).toBeUndefined()
		})
	})

	describe("saveDirectly method", () => {
		beforeEach(async () => {
			// Mock vscode functions
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue({} as any)
			vi.mocked(vscode.languages.getDiagnostics).mockReturnValue([])
			;(vscode.workspace as any).textDocuments = []
			const fs = await import("fs/promises")
			vi.mocked(fs.readFile).mockResolvedValue("file content" as any)
			vi.mocked(fs.writeFile).mockResolvedValue(undefined)
		})

		it.each(["abort", "abandoned"])("rejects a direct save after task %s", async (reason) => {
			mockTask[reason] = true

			await expect(
				diffViewProvider.saveDirectly("test.ts", "replacement", false, false, 0, {
					exists: true,
					content: "file content",
				}),
			).rejects.toThrow(/cancelled/i)
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it.each(["reset", "abort"])(
			"rejects a direct save when %s occurs during baseline validation",
			async (reason) => {
				vi.mocked(fs.readFile).mockImplementationOnce(async () => {
					if (reason === "reset") await diffViewProvider.reset()
					else mockTask.abort = true
					return "file content"
				})

				await expect(
					diffViewProvider.saveDirectly("test.ts", "replacement", false, false, 0, {
						exists: true,
						content: "file content",
					}),
				).rejects.toThrow(/cancelled/i)
				expect(fs.writeFile).not.toHaveBeenCalled()
				expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
			},
		)

		it("keeps the document closed when background diagnostics are disabled", async () => {
			await diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, {
				exists: true,
				content: "file content",
			})

			expect(fs.writeFile).toHaveBeenCalledOnce()
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
			expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled()
		})

		it("rejects ignored saves before creating directories or reading the target", async () => {
			mockTask.alphaIgnoreController.validateAccess.mockReturnValue(false)

			await expect(
				diffViewProvider.saveDirectly("test.ts", "replacement", false, false, 0, {
					exists: true,
					content: "file content",
				}),
			).rejects.toThrow(".alphaignore")

			expect(createDirectoriesForFile).not.toHaveBeenCalled()
			expect(fs.readFile).not.toHaveBeenCalled()
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it.each([false, true])("rejects access revoked during baseline validation (exists=%s)", async (exists) => {
			vi.mocked(fs.readFile).mockImplementationOnce(async () => {
				mockTask.alphaIgnoreController.validateAccess.mockReturnValue(false)
				if (!exists) throw Object.assign(new Error("missing"), { code: "ENOENT" })
				return "file content"
			})

			await expect(
				diffViewProvider.saveDirectly(
					"test.ts",
					"replacement",
					false,
					false,
					0,
					exists ? { exists: true, content: "file content" } : { exists: false },
				),
			).rejects.toThrow(".alphaignore")

			expect(fs.writeFile).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it("retains the cancellation signal captured before a background save begins", async () => {
			const controller = new AbortController()
			mockTask.getTaskCancellationSignal.mockReturnValue(controller.signal)
			vi.mocked(fs.readFile).mockImplementationOnce(async () => {
				controller.abort()
				// A later model step must not revive the interrupted save.
				mockTask.getTaskCancellationSignal.mockReturnValue(new AbortController().signal)
				return "file content"
			})

			await expect(
				diffViewProvider.saveDirectly("test.ts", "replacement", false, false, 0, {
					exists: true,
					content: "file content",
				}),
			).rejects.toMatchObject({ name: "AbortError" })
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("honors captured tool cancellation independently of the task request during write preparation", async () => {
			const controller = new AbortController()
			const cancellation = new Error("tool invocation cancelled")
			const taskSignal = new AbortController().signal
			mockTask.getTaskCancellationSignal.mockReturnValue(taskSignal)
			vi.mocked(fs.readFile).mockImplementationOnce(async () => {
				controller.abort(cancellation)
				return "file content"
			})

			await expect(
				diffViewProvider.saveDirectly(
					"test.ts",
					"replacement",
					false,
					false,
					0,
					{ exists: true, content: "file content" },
					undefined,
					controller.signal,
				),
			).rejects.toBe(cancellation)
			expect(taskSignal.aborted).toBe(false)
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("reports committed bytes when cancellation arrives during an already-dispatched write", async () => {
			const controller = new AbortController()
			vi.mocked(fs.writeFile).mockImplementationOnce(async () => {
				controller.abort()
			})

			await expect(
				diffViewProvider.saveDirectly(
					"test.ts",
					"replacement",
					false,
					false,
					0,
					{ exists: true, content: "file content" },
					undefined,
					controller.signal,
				),
			).resolves.toMatchObject({ finalContent: "replacement" })
			expect(fs.writeFile).toHaveBeenCalledOnce()
		})

		it("reports committed bytes when the background document refresh fails", async () => {
			vi.mocked(vscode.workspace.openTextDocument).mockRejectedValueOnce(new Error("refresh failed"))
			const result = await diffViewProvider.saveDirectly("test.ts", "new content", false, true, 0, {
				exists: true,
				content: "file content",
			})

			expect(fs.writeFile).toHaveBeenCalledOnce()
			expect(result.finalContent).toBe("new content")
			expect(result.newProblemsMessage).toContain("written, but the editor could not be refreshed")
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it("should write content directly to file without opening diff view", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			const result = await diffViewProvider.saveDirectly("test.ts", "new content", true, true, 2000, {
				exists: true,
				content: "file content",
			})

			// Verify file was written
			const fs = await import("fs/promises")
			expect(fs.writeFile).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", "utf-8")

			// Verify file was opened without focus
			expect(vscode.window.showTextDocument).toHaveBeenCalledWith(
				expect.objectContaining({ fsPath: `${mockCwd}/test.ts` }),
				{ preview: false, preserveFocus: true },
			)

			// Verify diagnostics were checked after delay
			expect(mockDelay).toHaveBeenCalledWith(2000, { signal: expect.any(AbortSignal) })
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()

			// Verify result
			expect(result.newProblemsMessage).toBe("")
			expect(result.userEdits).toBeUndefined()
			expect(result.finalContent).toBe("new content")
		})

		it("should not open file when openWithoutFocus is false", async () => {
			await diffViewProvider.saveDirectly("test.ts", "new content", false, true, 1000, {
				exists: true,
				content: "file content",
			})

			// Verify file was written
			const fs = await import("fs/promises")
			expect(fs.writeFile).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", "utf-8")

			// Verify file was NOT opened
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it.each([
			{ configuredMs: 0, expectedMs: 100 },
			{ configuredMs: 1000, expectedMs: 1000 },
		])("waits $expectedMs ms for background diagnostics with $configuredMs ms configured", async (fixture) => {
			const actualDelay = await vi.importActual<typeof import("delay")>("delay")
			vi.mocked(delay).mockImplementationOnce(actualDelay.default)
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
			try {
				const startedAt = performance.now()
				const save = diffViewProvider
					.saveDirectly("test.ts", "new content", false, true, fixture.configuredMs, {
						exists: true,
						content: "file content",
					})
					.then(() => performance.now() - startedAt)
				await vi.advanceTimersByTimeAsync(fixture.expectedMs + 100)

				expect(await save).toBe(fixture.expectedMs)
				expect(vscode.workspace.openTextDocument).toHaveBeenCalledOnce()
				expect(vscode.languages.getDiagnostics).toHaveBeenCalledTimes(2)
			} finally {
				vi.useRealTimers()
			}
		})

		it("should skip diagnostics when diagnosticsEnabled is false", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()
			vi.mocked(vscode.languages.getDiagnostics).mockClear()

			await diffViewProvider.saveDirectly("test.ts", "new content", true, false, 1000, {
				exists: true,
				content: "file content",
			})

			// Verify file was written
			const fs = await import("fs/promises")
			expect(fs.writeFile).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", "utf-8")

			expect(mockDelay).not.toHaveBeenCalled()
			expect(vscode.languages.getDiagnostics).not.toHaveBeenCalled()
		})

		it("should handle negative delay values", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			await diffViewProvider.saveDirectly("test.ts", "new content", true, true, -500, {
				exists: true,
				content: "file content",
			})

			expect(mockDelay).toHaveBeenCalledWith(0, { signal: expect.any(AbortSignal) })
		})

		it("should store results for formatFileWriteResponse", async () => {
			await diffViewProvider.saveDirectly("test.ts", "new content", true, true, 1000, {
				exists: true,
				content: "file content",
			})

			// Verify internal state was updated
			expect((diffViewProvider as any).newProblemsMessage).toBe("")
			expect((diffViewProvider as any).userEdits).toBeUndefined()
			expect((diffViewProvider as any).relPath).toBe("test.ts")
			expect((diffViewProvider as any).newContent).toBe("new content")
		})

		it("should preserve an unchanged expected baseline", async () => {
			const fs = await import("fs/promises")
			vi.mocked(fs.readFile).mockResolvedValueOnce("original content" as any)

			await diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, {
				exists: true,
				content: "original content",
			})

			expect(fs.writeFile).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", "utf-8")
		})

		it("rejects an existing file changed while approval is pending", async () => {
			const fs = await import("fs/promises")
			vi.mocked(fs.readFile).mockResolvedValueOnce("user edit" as any)

			await expect(
				diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, {
					exists: true,
					content: "original content",
				}),
			).rejects.toThrow("file changed while approval was pending")

			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("distinguishes a literal replacement character from changed invalid UTF-8 bytes", async () => {
			const fs = await import("fs/promises")
			const original = "a\uFFFDb"
			const changed = Buffer.from([0x61, 0xff, 0x62])
			vi.mocked(fs.readFile).mockImplementationOnce(async (_file, options) =>
				typeof options === "string" ? changed.toString("utf8") : changed,
			)
			await expect(
				diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, {
					exists: true,
					content: original,
				}),
			).rejects.toThrow("file changed while approval was pending")
			expect(fs.writeFile).not.toHaveBeenCalled()
			vi.mocked(fs.readFile).mockResolvedValueOnce(Buffer.from(original))
			await expect(
				diffViewProvider.assertExpectedFileState(`${mockCwd}/test.ts`, "test.ts", {
					exists: true,
					content: original,
				}),
			).resolves.toBeUndefined()
		})

		it("rejects an expected existing file that disappeared", async () => {
			const fs = await import("fs/promises")
			const error = Object.assign(new Error("missing"), { code: "ENOENT" })
			vi.mocked(fs.readFile).mockRejectedValueOnce(error)

			await expect(
				diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, {
					exists: true,
					content: "original content",
				}),
			).rejects.toThrow("file was deleted while approval was pending")

			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("rejects a dirty open document before a direct save", async () => {
			const fs = await import("fs/promises")
			;(vscode.workspace as any).textDocuments = [
				{
					uri: { scheme: "file", fsPath: `${mockCwd}/test.ts` },
					isDirty: true,
				},
			]

			await expect(
				diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, {
					exists: true,
					content: "original content",
				}),
			).rejects.toThrow("unsaved changes in an open editor")

			expect(fs.readFile).not.toHaveBeenCalled()
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("rejects an editor revision saved while the disk baseline is being read", async () => {
			const document = {
				uri: { scheme: "file", fsPath: `${mockCwd}/test.ts` },
				isDirty: false,
				version: 1,
			}
			;(vscode.workspace as any).textDocuments = [document]
			vi.mocked(fs.readFile).mockImplementationOnce(async () => {
				// The read began before the user edited and saved; it returns the old bytes.
				document.version++
				return "file content"
			})
			await expect(
				diffViewProvider.saveDirectly("test.ts", "replacement", false, false, 0, {
					exists: true,
					content: "file content",
				}),
			).rejects.toThrow("editor changed")
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("rejects a dirty source even if a stale editor reference claims ownership", async () => {
			const fs = await import("fs/promises")
			const managedDocument = {
				uri: { scheme: "file", fsPath: `${mockCwd}/test.ts` },
				isDirty: true,
				getText: vi.fn().mockReturnValue("new content"),
			}
			;(vscode.workspace as any).textDocuments = [managedDocument]
			;(diffViewProvider as any).isEditing = true
			;(diffViewProvider as any).activeDiffEditor = { document: managedDocument }
			vi.mocked(fs.readFile).mockResolvedValueOnce("file content" as any)

			await expect(
				diffViewProvider.assertExpectedFileState(`${mockCwd}/test.ts`, "test.ts", {
					exists: true,
					content: "file content",
				}),
			).rejects.toThrow("unsaved changes")

			expect(fs.readFile).not.toHaveBeenCalled()
		})

		it("uses exclusive create when an expected-missing file is still absent", async () => {
			const fs = await import("fs/promises")
			const error = Object.assign(new Error("missing"), { code: "ENOENT" })
			vi.mocked(fs.readFile).mockRejectedValueOnce(error)

			await diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, { exists: false })

			expect(fs.writeFile).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", {
				encoding: "utf-8",
				flag: "wx",
			})
		})

		it("rejects an expected-missing file that reappeared", async () => {
			const fs = await import("fs/promises")
			vi.mocked(fs.readFile).mockResolvedValueOnce("reappeared" as any)

			await expect(
				diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, { exists: false }),
			).rejects.toThrow("file was created while approval was pending")

			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("rejects when an expected-missing file appears during the create race", async () => {
			const fs = await import("fs/promises")
			const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
			const appeared = Object.assign(new Error("already exists"), { code: "EEXIST" })
			vi.mocked(fs.readFile).mockRejectedValueOnce(missing)
			vi.mocked(fs.writeFile).mockRejectedValueOnce(appeared)

			await expect(
				diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0, { exists: false }),
			).rejects.toThrow("file was created while approval was pending")

			expect((diffViewProvider as any).newContent).toBeUndefined()
		})
	})

	describe("saveChanges method with diagnostic settings", () => {
		beforeEach(() => {
			// Setup common mocks for saveChanges tests
			;(diffViewProvider as any).relPath = "test.ts"
			;(diffViewProvider as any).newContent = "new content"
			;(diffViewProvider as any).activeDiffEditor = {
				document: {
					getText: vi.fn().mockReturnValue("new content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
			}
			;(diffViewProvider as any).preDiagnostics = []
			;(diffViewProvider as any).expectedFileState = { exists: true, content: "file content" }
			;(diffViewProvider as any).isEditing = true

			// Mock vscode functions
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue({} as any)
			vi.mocked(vscode.languages.getDiagnostics).mockReturnValue([])
		})

		function configureMutableDocument(initialContent: string) {
			let documentText = initialContent
			const document: any = {
				uri: { fsPath: "/mock/preview/test.ts" },
				version: 1,
				getText: vi.fn(() => documentText),
				lineCount: initialContent.split(/\r\n|\n/).length,
				isDirty: false,
				save: vi.fn().mockImplementation(async () => {
					document.isDirty = false
				}),
			}

			const edit = vi.fn(async (callback: any) => {
				callback({
					replace: (_range: unknown, text: string) => {
						documentText = text
						document.lineCount = text.split(/\r\n|\n/).length
						document.version++
						document.isDirty = true
					},
				})
				return true
			})
			;(diffViewProvider as any).activeDiffEditor = { document, edit }
			;(diffViewProvider as any).previewContent = initialContent
			;(diffViewProvider as any).previewVersion = document.version
			;(diffViewProvider as any).closeAllDiffViews = vi.fn().mockResolvedValue(undefined)
			return document
		}

		it("should apply diagnostic delay when diagnosticsEnabled is true", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			;(diffViewProvider as any).closeAllDiffViews = vi.fn().mockResolvedValue(undefined)

			const result = await diffViewProvider.saveChanges(true, 3000)

			// Verify delay was called with correct duration
			expect(mockDelay).toHaveBeenCalledWith(3000, { signal: expect.any(AbortSignal) })
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()
			expect(result.newProblemsMessage).toBe("")
		})

		it("should skip diagnostics when diagnosticsEnabled is false", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			;(diffViewProvider as any).closeAllDiffViews = vi.fn().mockResolvedValue(undefined)

			const result = await diffViewProvider.saveChanges(false, 2000)

			// Verify delay was NOT called and diagnostics were NOT checked
			expect(mockDelay).not.toHaveBeenCalled()
			expect(vscode.languages.getDiagnostics).not.toHaveBeenCalled()
			expect(result.newProblemsMessage).toBe("")
		})

		it("should use default values when no parameters provided", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			;(diffViewProvider as any).closeAllDiffViews = vi.fn().mockResolvedValue(undefined)

			const result = await diffViewProvider.saveChanges()

			expect(mockDelay).toHaveBeenCalledWith(1000, { signal: expect.any(AbortSignal) })
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()
			expect(result.newProblemsMessage).toBe("")
		})

		it("should handle custom delay values", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			;(diffViewProvider as any).closeAllDiffViews = vi.fn().mockResolvedValue(undefined)

			const result = await diffViewProvider.saveChanges(true, 5000)

			// Verify custom delay was used
			expect(mockDelay).toHaveBeenCalledWith(5000, { signal: expect.any(AbortSignal) })
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()
		})

		it("saves an empty replacement produced by update", async () => {
			;(diffViewProvider as any).originalContent = "Original content\r\n"
			const document = configureMutableDocument("Original content\r\n")

			await diffViewProvider.update("", true)
			const result = await diffViewProvider.saveChanges(false, 0)

			expect(document.getText()).toBe("")
			expect(document.save).not.toHaveBeenCalled()
			expect((diffViewProvider as any).closeAllDiffViews).toHaveBeenCalledTimes(1)
			expect(result.finalContent).toBe("")
		})

		it("fails when the target write fails", async () => {
			const save = vi.fn().mockResolvedValue(false)
			const document = {
				uri: { fsPath: "/mock/preview/test.ts" },
				version: 1,
				getText: vi.fn().mockReturnValue("new content"),
				isDirty: true,
				save,
			}
			;(diffViewProvider as any).activeDiffEditor = { document }
			;(diffViewProvider as any).closeAllDiffViews = vi.fn().mockResolvedValue(undefined)

			vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error("Target write failed"))
			await expect(diffViewProvider.saveChanges(false, 0)).rejects.toThrow("Target write failed")
			expect(save).not.toHaveBeenCalled()
			expect((diffViewProvider as any).closeAllDiffViews).not.toHaveBeenCalled()
		})

		it("preserves a replacement without a final newline produced by update", async () => {
			;(diffViewProvider as any).originalContent = "Original content\r\n"
			const document = configureMutableDocument("Original content\r\n")

			await diffViewProvider.update("replacement", true)
			const result = await diffViewProvider.saveChanges(false, 0)

			expect(document.getText()).toBe("replacement")
			expect(result.finalContent).toBe("replacement")
		})
	})
})
