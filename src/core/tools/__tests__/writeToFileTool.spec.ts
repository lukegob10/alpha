import * as path from "path"
import fs from "fs/promises"

import type { MockedFunction } from "vitest"

import { fileExistsAtPath, createDirectoriesForFile } from "../../../utils/fs"
import { getReadablePath } from "../../../utils/path"
import { ToolUse, ToolResponse } from "../../../shared/tools"
import { writeToFileTool } from "../WriteToFileTool"

vi.mock("path", async () => {
	const originalPath = await vi.importActual("path")
	return {
		...originalPath,
		resolve: vi.fn().mockImplementation((...args) => {
			// On Windows, use backslashes; on Unix, use forward slashes
			const separator = process.platform === "win32" ? "\\" : "/"
			return args.join(separator)
		}),
	}
})

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("existing content"),
		writeFile: vi.fn().mockResolvedValue(undefined),
	},
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(false),
	createDirectoriesForFile: vi.fn().mockResolvedValue([]),
}))

vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		toolError: vi.fn((msg) => `Error: ${msg}`),
		alphaIgnoreError: vi.fn((path) => `Access denied: ${path}`),
		createPrettyPatch: vi.fn(() => "mock-diff"),
	},
}))

vi.mock("../../../utils/path", () => ({
	getReadablePath: vi.fn().mockReturnValue("test/path.txt"),
}))

vi.mock("vscode", () => ({
	window: {
		showWarningMessage: vi.fn().mockResolvedValue(undefined),
	},
	env: {
		openExternal: vi.fn(),
	},
	Uri: {
		parse: vi.fn(),
	},
}))

vi.mock("../../ignore/AlphaIgnoreController", () => ({
	AlphaIgnoreController: class {
		initialize() {
			return Promise.resolve()
		}
		validateAccess() {
			return true
		}
	},
}))

describe("writeToFileTool", () => {
	// Test data
	const testFilePath = "test/file.txt"
	const absoluteFilePath = process.platform === "win32" ? "C:\\test\\file.txt" : "/test/file.txt"
	const testContent = "Line 1\nLine 2\nLine 3"
	const testContentWithMarkdown = "```javascript\nLine 1\nLine 2\n```"

	// Mocked functions with correct types
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>
	const mockedCreateDirectoriesForFile = createDirectoriesForFile as MockedFunction<typeof createDirectoriesForFile>
	const mockedGetReadablePath = getReadablePath as MockedFunction<typeof getReadablePath>
	const mockedPathResolve = path.resolve as MockedFunction<typeof path.resolve>
	const mockedFsReadFile = fs.readFile as unknown as MockedFunction<
		(path: string, encoding: string) => Promise<string>
	>

	const mockAlphaTask: any = {}
	let mockAskApproval: import("vitest").Mock
	let mockHandleError: import("vitest").Mock
	let mockPushToolResult: import("vitest").Mock
	let toolResult: ToolResponse | undefined

	beforeEach(() => {
		vi.clearAllMocks()
		writeToFileTool.resetPartialState()

		mockedPathResolve.mockReturnValue(absoluteFilePath)
		mockedFsReadFile.mockResolvedValue("existing content")
		mockedFileExistsAtPath.mockResolvedValue(false)
		mockedGetReadablePath.mockReturnValue("test/path.txt")

		mockAlphaTask.cwd = "/"
		mockAlphaTask.consecutiveMistakeCount = 0
		mockAlphaTask.didEditFile = false
		mockAlphaTask.diffStrategy = undefined
		mockAlphaTask.providerRef = {
			deref: vi.fn().mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: true,
					writeDelayMs: 1000,
				}),
			}),
		}
		mockAlphaTask.alphaIgnoreController = {
			validateAccess: vi.fn().mockReturnValue(true),
		}
		mockAlphaTask.alphaProtectedController = undefined
		mockAlphaTask.diffViewProvider = {
			editType: undefined,
			isEditing: false,
			originalContent: "",
			open: vi.fn().mockResolvedValue(undefined),
			update: vi.fn().mockResolvedValue(undefined),
			reset: vi.fn().mockResolvedValue(undefined),
			revertChanges: vi.fn().mockResolvedValue(undefined),
			saveDirectly: vi.fn().mockResolvedValue({
				newProblemsMessage: "",
				userEdits: undefined,
				finalContent: testContent,
			}),
			saveChanges: vi.fn().mockResolvedValue({
				newProblemsMessage: "",
				userEdits: null,
				finalContent: "final content",
			}),
			scrollToFirstDiff: vi.fn(),
			updateDiagnosticSettings: vi.fn(),
			pushToolWriteResult: vi.fn().mockImplementation(async function (
				this: any,
				task: any,
				cwd: string,
				isNewFile: boolean,
			) {
				// Simulate the behavior of pushToolWriteResult
				if (this.userEdits) {
					await task.say(
						"user_feedback_diff",
						JSON.stringify({
							tool: isNewFile ? "newFileCreated" : "editedExistingFile",
							path: "test/path.txt",
							diff: this.userEdits,
						}),
					)
				}
				return "Tool result message"
			}),
		}
		mockAlphaTask.api = {
			getModel: vi.fn().mockReturnValue({ id: "claude-3" }),
		}
		mockAlphaTask.fileContextTracker = {
			trackFileContext: vi.fn().mockResolvedValue(undefined),
		}
		mockAlphaTask.say = vi.fn().mockResolvedValue(undefined)
		mockAlphaTask.ask = vi.fn().mockResolvedValue(undefined)
		mockAlphaTask.processQueuedMessages = vi.fn().mockResolvedValue(undefined)
		mockAlphaTask.recordToolError = vi.fn()
		mockAlphaTask.sayAndCreateMissingParamError = vi.fn().mockResolvedValue("Missing param error")

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)

		toolResult = undefined
	})

	/**
	 * Helper function to execute the write file tool with different parameters
	 */
	async function executeWriteFileTool(
		params: Partial<ToolUse["params"]> = {},
		options: {
			fileExists?: boolean
			fileContent?: string
			isPartial?: boolean
			accessAllowed?: boolean
		} = {},
	): Promise<ToolResponse | undefined> {
		// Configure mocks based on test scenario
		const fileExists = options.fileExists ?? false
		const isPartial = options.isPartial ?? false
		const accessAllowed = options.accessAllowed ?? true

		mockedFileExistsAtPath.mockResolvedValue(fileExists)
		if (options.fileContent !== undefined) {
			mockedFsReadFile.mockResolvedValue(options.fileContent)
		}
		mockAlphaTask.alphaIgnoreController.validateAccess.mockReturnValue(accessAllowed)

		// Create a tool use object
		const toolUse: ToolUse = {
			type: "tool_use",
			name: "write_to_file",
			params: {
				path: testFilePath,
				content: testContent,
				...params,
			},
			nativeArgs: {
				path: (params.path ?? testFilePath) as any,
				content: (params.content ?? testContent) as any,
			},
			partial: isPartial,
		}

		mockPushToolResult = vi.fn((result: ToolResponse) => {
			toolResult = result
		})

		await writeToFileTool.handle(mockAlphaTask, toolUse as ToolUse<"write_to_file">, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
		})

		return toolResult
	}

	describe("access control", () => {
		it("validates and allows access when alphaIgnoreController permits", async () => {
			await executeWriteFileTool({}, { accessAllowed: true })

			expect(mockAlphaTask.alphaIgnoreController.validateAccess).toHaveBeenCalledWith(testFilePath)
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				testContent,
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
		})
	})

	describe("file existence detection", () => {
		it.skipIf(process.platform === "win32")("detects existing file and sets editType to modify", async () => {
			await executeWriteFileTool({}, { fileExists: true })

			expect(mockedFileExistsAtPath).toHaveBeenCalledWith(absoluteFilePath)
			expect(mockAlphaTask.diffViewProvider.editType).toBe("modify")
		})

		it.skipIf(process.platform === "win32")("detects new file and sets editType to create", async () => {
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockedFileExistsAtPath).toHaveBeenCalledWith(absoluteFilePath)
			expect(mockAlphaTask.diffViewProvider.editType).toBe("create")
		})

		it("uses cached editType without filesystem check", async () => {
			mockAlphaTask.diffViewProvider.editType = "modify"

			await executeWriteFileTool({})

			expect(mockedFileExistsAtPath).not.toHaveBeenCalled()
		})
	})

	describe("directory creation for new files", () => {
		it.skipIf(process.platform === "win32")(
			"does not create parent directories before approval (execute)",
			async () => {
				await executeWriteFileTool({}, { fileExists: false })

				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
			},
		)

		it.skipIf(process.platform === "win32")(
			"does not create parent directories when path has stabilized (partial)",
			async () => {
				// First call - path not yet stabilized
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()

				// Second call with same path - path is now stabilized
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
			},
		)

		it("does not create directories when file exists", async () => {
			await executeWriteFileTool({}, { fileExists: true })

			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
		})

		it("does not create directories when editType is cached as modify", async () => {
			mockAlphaTask.diffViewProvider.editType = "modify"

			await executeWriteFileTool({})

			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
		})

		it.skipIf(process.platform === "win32")(
			"does not create directories when editType is cached as create",
			async () => {
				mockAlphaTask.diffViewProvider.editType = "create"

				await executeWriteFileTool({})

				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
			},
		)
	})

	describe("content preprocessing", () => {
		it("preserves markdown code block markers in native content", async () => {
			await executeWriteFileTool({ content: testContentWithMarkdown })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				testContentWithMarkdown,
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
		})

		it("passes through empty content unchanged", async () => {
			await executeWriteFileTool({ content: "" })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"",
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
		})

		it.each(["gpt-4", "claude-3"])("preserves entities and Unicode for %s", async (modelId) => {
			mockAlphaTask.api.getModel.mockReturnValue({ id: modelId })
			const content = "<p>&lt;script&gt; &amp; — café 漢字</p>"

			await executeWriteFileTool({ content })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				content,
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
		})

		it("preserves line numbers in native content", async () => {
			const contentWithLineNumbers = "1 | line one\r\n2 | line two"

			await executeWriteFileTool({ content: contentWithLineNumbers })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				contentWithLineNumbers,
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
		})
	})

	describe("file operations", () => {
		it.each([undefined, false, true])(
			"approves the inline diff and saves in the background regardless of the legacy flag (%s)",
			async (preventFocusDisruption) => {
				const rawBaseline = "original\r\ncontent\r\n"
				const content = "approved replacement"
				mockAlphaTask.providerRef.deref().getState.mockResolvedValue({
					diagnosticsEnabled: false,
					writeDelayMs: 0,
					experiments: preventFocusDisruption === undefined ? undefined : { preventFocusDisruption },
				})
				mockAlphaTask.alphaProtectedController = { isWriteProtected: vi.fn().mockReturnValue(true) }

				await executeWriteFileTool({ content }, { fileExists: true, fileContent: rawBaseline })

				expect(mockAskApproval).toHaveBeenCalledTimes(1)
				expect(mockAskApproval).toHaveBeenCalledWith("tool", expect.any(String), undefined, true)
				expect(JSON.parse(mockAskApproval.mock.calls[0][1])).toMatchObject({
					tool: "editedExistingFile",
					content: "mock-diff",
					originalContent: rawBaseline,
					finalContent: content,
					isProtected: true,
				})
				expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
					testFilePath,
					content,
					false,
					false,
					0,
					{ exists: true, content: rawBaseline },
					undefined,
					undefined,
				)
				expect(mockAlphaTask.diffViewProvider.saveDirectly.mock.invocationCallOrder[0]).toBeGreaterThan(
					mockAskApproval.mock.invocationCallOrder[0],
				)
				expect(mockAlphaTask.ask).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			},
		)

		it("successfully creates new files with full workflow", async () => {
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockAlphaTask.consecutiveMistakeCount).toBe(0)
			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				testContent,
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
			expect(mockAlphaTask.fileContextTracker.trackFileContext).toHaveBeenCalledWith(testFilePath, "alpha_edited")
			expect(mockAlphaTask.didEditFile).toBe(true)
			expect(mockAlphaTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockAlphaTask.processQueuedMessages).toHaveBeenCalledOnce()
			expect(mockPushToolResult).toHaveBeenCalledWith("Tool result message")
		})

		it("captures the raw direct-save baseline before settings lookup", async () => {
			const rawBaseline = "existing\r\ncontent\r\n"
			const getState = mockAlphaTask.providerRef.deref().getState
			getState.mockImplementation(async () => {
				mockedFsReadFile.mockResolvedValue("changed after settings lookup")
				return { diagnosticsEnabled: true, writeDelayMs: 1000 }
			})

			await executeWriteFileTool({ content: "replacement" }, { fileExists: true, fileContent: rawBaseline })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"replacement",
				false,
				true,
				1000,
				{ exists: true, content: rawBaseline },
				undefined,
				undefined,
			)
			expect(mockedFsReadFile.mock.invocationCallOrder[0]).toBeLessThan(getState.mock.invocationCallOrder[0])
			expect(getState.mock.invocationCallOrder[0]).toBeLessThan(mockAskApproval.mock.invocationCallOrder[0])
		})

		it.each([false, true])(
			"marks outside-workspace writes in the approval payload (existing=%s)",
			async (fileExists) => {
				const actualPath = await vi.importActual<typeof import("path")>("path")
				mockedPathResolve.mockImplementation(actualPath.resolve)
				mockAlphaTask.cwd = path.join(path.parse(absoluteFilePath).root, "workspace", "project")

				await executeWriteFileTool({ path: absoluteFilePath }, { fileExists })

				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockAskApproval).toHaveBeenCalledOnce()
				expect(JSON.parse(mockAskApproval.mock.calls[0][1])).toMatchObject({
					tool: fileExists ? "editedExistingFile" : "newFileCreated",
					isOutsideWorkspace: true,
				})
			},
		)

		it("processes files with large content", async () => {
			const largeContent = "Line\n".repeat(10000)
			await executeWriteFileTool({ content: largeContent })

			// Should process normally without issues
			expect(mockAlphaTask.consecutiveMistakeCount).toBe(0)
		})

		it("passes the captured existing baseline to direct saves", async () => {
			const rawBaseline = "existing content\r\n"
			const content = "literal &lt;value&gt; — café 漢字"
			mockedFsReadFile.mockResolvedValue(rawBaseline)
			mockAlphaTask.providerRef.deref().getState.mockResolvedValue({
				diagnosticsEnabled: true,
				writeDelayMs: 1000,
				experiments: { preventFocusDisruption: true },
			})

			await executeWriteFileTool({ content }, { fileExists: true })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				content,
				false,
				true,
				1000,
				{ exists: true, content: rawBaseline },
				undefined,
				undefined,
			)
		})

		it("passes an expected-missing baseline to direct saves", async () => {
			mockAlphaTask.providerRef.deref().getState.mockResolvedValue({
				diagnosticsEnabled: true,
				writeDelayMs: 1000,
				experiments: { preventFocusDisruption: true },
			})

			await executeWriteFileTool({ content: "new file" }, { fileExists: false })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"new file",
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
		})
	})

	describe("partial block handling", () => {
		it.each([undefined, false, true])(
			"does not read settings or touch files and editors while streaming (legacy flag=%s)",
			async (preventFocusDisruption) => {
				const getState = mockAlphaTask.providerRef.deref().getState
				getState.mockResolvedValue({ experiments: { preventFocusDisruption } })

				await executeWriteFileTool({}, { isPartial: true, fileExists: true })
				await executeWriteFileTool({}, { isPartial: true, fileExists: true })
				await executeWriteFileTool({ content: "later content" }, { isPartial: true, fileExists: true })

				expect(getState).not.toHaveBeenCalled()
				expect(mockedFileExistsAtPath).not.toHaveBeenCalled()
				expect(mockedFsReadFile).not.toHaveBeenCalled()
				expect(mockAlphaTask.ask).not.toHaveBeenCalled()
				expect(mockAskApproval).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
				expect(mockAlphaTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			},
		)

		it("returns early when path is missing in partial block", async () => {
			await executeWriteFileTool({ path: undefined }, { isPartial: true })

			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("returns early when content is undefined in partial block", async () => {
			await executeWriteFileTool({ content: undefined }, { isPartial: true })

			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("waits for complete content before approval and a background save", async () => {
			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({ content: "later partial content" }, { isPartial: true })
			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()

			await executeWriteFileTool({ content: "complete content" })

			expect(mockAskApproval).toHaveBeenCalledOnce()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledTimes(1)
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"complete content",
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
			expect(mockAlphaTask.ask).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
		})

		it("retains a raw baseline already owned by an earlier partial preview", async () => {
			const rawBaseline = "existing\r\ncontent\r\n"
			mockAlphaTask.diffViewProvider.editType = "modify"
			mockAlphaTask.diffViewProvider.isEditing = true
			mockAlphaTask.diffViewProvider.originalContent = rawBaseline
			mockedFsReadFile.mockResolvedValue("external change after partial preview")

			await executeWriteFileTool({ content: "later replacement" }, { isPartial: true, fileExists: true })
			await executeWriteFileTool({ content: "complete replacement" }, { fileExists: true })

			expect(mockedFsReadFile).not.toHaveBeenCalled()
			expect(JSON.parse(mockAskApproval.mock.calls[0][1])).toMatchObject({
				originalContent: rawBaseline,
				finalContent: "complete replacement",
			})
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"complete replacement",
				false,
				true,
				1000,
				{ exists: true, content: rawBaseline },
				undefined,
				undefined,
			)
			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
		})

		it("retains an already-owned expected-missing baseline", async () => {
			mockAlphaTask.diffViewProvider.editType = "create"
			mockAlphaTask.diffViewProvider.isEditing = true
			mockAlphaTask.diffViewProvider.originalContent = ""

			await executeWriteFileTool({ content: "complete content" }, { fileExists: true })

			expect(mockedFileExistsAtPath).not.toHaveBeenCalled()
			expect(mockedFsReadFile).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"complete content",
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
			expect(JSON.parse(mockAskApproval.mock.calls[0][1])).toMatchObject({
				tool: "newFileCreated",
				originalContent: "",
				finalContent: "complete content",
			})
		})

		it("does not read an ignored path while stabilizing a partial write", async () => {
			await executeWriteFileTool({}, { isPartial: true, fileExists: true, accessAllowed: false })
			await executeWriteFileTool({}, { isPartial: true, fileExists: true, accessAllowed: false })

			expect(mockedFsReadFile).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
		})
	})

	describe("user interaction", () => {
		it("does not write or open an editor while approval is pending", async () => {
			let releaseApproval!: (approved: boolean) => void
			let markApprovalReached!: () => void
			const approvalReached = new Promise<void>((resolve) => {
				markApprovalReached = resolve
			})
			mockAskApproval.mockImplementation(() => {
				markApprovalReached()
				return new Promise<boolean>((resolve) => {
					releaseApproval = resolve
				})
			})

			const writing = executeWriteFileTool({ content: "pending proposal" })
			await approvalReached

			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(mockAlphaTask.didEditFile).toBe(false)
			expect(mockAlphaTask.fileContextTracker.trackFileContext).not.toHaveBeenCalled()
			expect(mockAlphaTask.processQueuedMessages).not.toHaveBeenCalled()

			releaseApproval(true)
			await writing

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"pending proposal",
				false,
				true,
				1000,
				{ exists: false },
				undefined,
				undefined,
			)
		})

		it("resets a cancelled approval without writing or emitting a success result", async () => {
			const cancelled = new Error("Task cancelled")
			cancelled.name = "AbortError"
			mockAskApproval.mockRejectedValue(cancelled)

			await executeWriteFileTool({})

			expect(mockHandleError).toHaveBeenCalledWith("writing file", cancelled)
			expect(mockAlphaTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
			expect(mockAlphaTask.didEditFile).toBe(false)
			expect(mockAlphaTask.fileContextTracker.trackFileContext).not.toHaveBeenCalled()
			expect(mockAlphaTask.processQueuedMessages).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalled()
		})

		it("resets without writes or foreground effects when approval is denied", async () => {
			mockAskApproval.mockResolvedValue(false)

			await executeWriteFileTool({})

			expect(mockAlphaTask.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.reset).toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.update).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
			expect(mockAlphaTask.didEditFile).toBe(false)
			expect(mockAlphaTask.processQueuedMessages).not.toHaveBeenCalled()
		})

		it("cleans up a denied direct save before handling the next path", async () => {
			mockAlphaTask.providerRef.deref().getState.mockResolvedValue({
				diagnosticsEnabled: false,
				writeDelayMs: 0,
				experiments: { preventFocusDisruption: true },
			})
			mockAskApproval.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

			await executeWriteFileTool({ path: "first.txt" }, { fileExists: false })
			await executeWriteFileTool({ path: "second.txt" }, { fileExists: false })

			expect(mockAlphaTask.diffViewProvider.reset).toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledTimes(1)
			expect(mockAlphaTask.diffViewProvider.saveDirectly.mock.invocationCallOrder[0]).toBeGreaterThan(
				mockAlphaTask.diffViewProvider.reset.mock.invocationCallOrder[0],
			)
		})

		it("reports user edits with diff feedback", async () => {
			const userEditsValue = "- old line\n+ new line"
			mockAlphaTask.diffViewProvider.saveDirectly.mockResolvedValue({
				newProblemsMessage: " with warnings",
				userEdits: userEditsValue,
				finalContent: "modified content",
			})
			// Set the userEdits property on the diffViewProvider mock to simulate user edits
			mockAlphaTask.diffViewProvider.userEdits = userEditsValue

			await executeWriteFileTool({}, { fileExists: true })

			expect(mockAlphaTask.say).toHaveBeenCalledWith(
				"user_feedback_diff",
				expect.stringContaining("editedExistingFile"),
			)
		})
	})

	describe("error handling", () => {
		it("preserves the captured baseline and does not retry a rejected stale save", async () => {
			const rawBaseline = "original\r\ncontent\r\n"
			const conflict = new Error("File changed while approval was pending")
			mockAskApproval.mockImplementation(async () => {
				mockedFsReadFile.mockResolvedValue("external change")
				return true
			})
			mockAlphaTask.diffViewProvider.saveDirectly.mockRejectedValue(conflict)

			await executeWriteFileTool({ content: "replacement" }, { fileExists: true, fileContent: rawBaseline })

			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledTimes(1)
			expect(mockAlphaTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"replacement",
				false,
				true,
				1000,
				{ exists: true, content: rawBaseline },
				undefined,
				undefined,
			)
			expect(mockHandleError).toHaveBeenCalledWith("writing file", conflict)
			expect(mockAlphaTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockAlphaTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockAlphaTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockAlphaTask.didEditFile).toBe(false)
			expect(mockAlphaTask.fileContextTracker.trackFileContext).not.toHaveBeenCalled()
			expect(mockAlphaTask.processQueuedMessages).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalled()
		})

		it("handles general file operation errors", async () => {
			mockAlphaTask.diffViewProvider.saveDirectly.mockRejectedValue(new Error("General error"))

			await executeWriteFileTool({})

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockAlphaTask.diffViewProvider.reset).toHaveBeenCalled()
		})

		it("does not access failing settings until the streamed write is complete", async () => {
			const stateError = new Error("Settings unavailable")
			mockAlphaTask.providerRef.deref().getState.mockRejectedValue(stateError)

			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockHandleError).not.toHaveBeenCalled()

			await executeWriteFileTool({})

			expect(mockHandleError).toHaveBeenCalledWith("writing file", stateError)
			expect(mockAlphaTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockAlphaTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		})
	})
})
