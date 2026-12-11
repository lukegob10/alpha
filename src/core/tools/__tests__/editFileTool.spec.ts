import * as path from "path"
import fs from "fs/promises"

import type { MockedFunction } from "vitest"

import { fileExistsAtPath } from "../../../utils/fs"
import { getReadablePath } from "../../../utils/path"
import { ToolUse, ToolResponse } from "../../../shared/tools"
import { editFileTool } from "../EditFileTool"

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue(""),
	},
}))

vi.mock("path", async () => {
	const originalPath = await vi.importActual("path")
	return {
		...originalPath,
		resolve: vi.fn().mockImplementation((...args) => {
			const separator = process.platform === "win32" ? "\\" : "/"
			return args.join(separator)
		}),
		isAbsolute: vi.fn().mockReturnValue(false),
		relative: vi.fn().mockImplementation((from, to) => to),
	}
})

vi.mock("delay", () => ({
	default: vi.fn(),
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(true),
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

vi.mock("../../diff/stats", () => ({
	sanitizeUnifiedDiff: vi.fn((diff) => diff),
	computeDiffStats: vi.fn(() => ({ additions: 1, deletions: 1 })),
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

describe("editFileTool", () => {
	// Test data
	const testFilePath = "test/file.txt"
	const absoluteFilePath = process.platform === "win32" ? "C:\\test\\file.txt" : "/test/file.txt"
	const testFileContent = "Line 1\nLine 2\nLine 3\nLine 4"
	const testOldString = "Line 2"
	const testNewString = "Modified Line 2"

	// Mocked functions
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>
	const mockedFsReadFile = fs.readFile as unknown as MockedFunction<
		(path: string, encoding: string) => Promise<string>
	>
	const mockedGetReadablePath = getReadablePath as MockedFunction<typeof getReadablePath>
	const mockedPathResolve = path.resolve as MockedFunction<typeof path.resolve>
	const mockedPathIsAbsolute = path.isAbsolute as MockedFunction<typeof path.isAbsolute>

	const mockTask: any = {}
	let mockAskApproval: import("vitest").Mock
	let mockHandleError: import("vitest").Mock
	let mockPushToolResult: import("vitest").Mock
	let toolResult: ToolResponse | undefined

	beforeEach(() => {
		vi.clearAllMocks()

		mockedPathResolve.mockReturnValue(absoluteFilePath)
		mockedPathIsAbsolute.mockReturnValue(false)
		mockedFileExistsAtPath.mockResolvedValue(true)
		mockedFsReadFile.mockResolvedValue(testFileContent)
		mockedGetReadablePath.mockReturnValue("test/path.txt")

		mockTask.cwd = "/"
		mockTask.consecutiveMistakeCount = 0
		mockTask.consecutiveMistakeCountForEditFile = new Map()
		mockTask.didEditFile = false
		mockTask.didToolFailInCurrentTurn = false
		mockTask.providerRef = {
			deref: vi.fn().mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: true,
					writeDelayMs: 1000,
					experiments: {},
				}),
			}),
		}
		mockTask.alphaIgnoreController = {
			validateAccess: vi.fn().mockReturnValue(true),
		}
		mockTask.alphaProtectedController = {
			isWriteProtected: vi.fn().mockReturnValue(false),
		}
		mockTask.diffViewProvider = {
			editType: undefined,
			isEditing: false,
			originalContent: "",
			open: vi.fn().mockResolvedValue(undefined),
			update: vi.fn().mockResolvedValue(undefined),
			reset: vi.fn().mockResolvedValue(undefined),
			revertChanges: vi.fn().mockResolvedValue(undefined),
			saveChanges: vi.fn().mockResolvedValue({
				newProblemsMessage: "",
				userEdits: null,
				finalContent: "final content",
			}),
			saveDirectly: vi.fn().mockResolvedValue(undefined),
			scrollToFirstDiff: vi.fn(),
			pushToolWriteResult: vi.fn().mockResolvedValue("Tool result message"),
		}
		mockTask.fileContextTracker = {
			trackFileContext: vi.fn().mockResolvedValue(undefined),
		}
		mockTask.say = vi.fn().mockResolvedValue(undefined)
		mockTask.ask = vi.fn().mockResolvedValue(undefined)
		mockTask.recordToolError = vi.fn()
		mockTask.recordToolUsage = vi.fn()
		mockTask.processQueuedMessages = vi.fn()
		mockTask.sayAndCreateMissingParamError = vi.fn().mockResolvedValue("Missing param error")

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)

		toolResult = undefined
	})

	/**
	 * Helper function to execute the edit_file tool with different parameters
	 */
	async function executeEditFileTool(
		params: Partial<ToolUse["params"]> = {},
		options: {
			fileExists?: boolean
			fileContent?: string
			isPartial?: boolean
			accessAllowed?: boolean
		} = {},
	): Promise<ToolResponse | undefined> {
		const fileExists = options.fileExists ?? true
		const fileContent = options.fileContent ?? testFileContent
		const isPartial = options.isPartial ?? false
		const accessAllowed = options.accessAllowed ?? true

		mockedFileExistsAtPath.mockResolvedValue(fileExists)
		mockedFsReadFile.mockResolvedValue(fileContent)
		mockTask.alphaIgnoreController.validateAccess.mockReturnValue(accessAllowed)

		const nativeArgs: Record<string, unknown> = {
			file_path: testFilePath,
			old_string: testOldString,
			new_string: testNewString,
		}
		for (const [key, value] of Object.entries(params)) {
			nativeArgs[key] = value
		}
		// Keep expected_replacements numeric in native args when provided.
		if (typeof nativeArgs.expected_replacements === "string") {
			nativeArgs.expected_replacements = Number(nativeArgs.expected_replacements)
		}

		const toolUse: ToolUse = {
			type: "tool_use",
			name: "edit_file",
			params: {
				file_path: testFilePath,
				old_string: testOldString,
				new_string: testNewString,
				...params,
			},
			nativeArgs: nativeArgs as any,
			partial: isPartial,
		}

		mockPushToolResult = vi.fn((result: ToolResponse) => {
			toolResult = result
		})

		await editFileTool.handle(mockTask, toolUse as ToolUse<"edit_file">, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
		})

		return toolResult
	}

	describe("parameter validation", () => {
		it("returns error when file_path is missing", async () => {
			const result = await executeEditFileTool({ file_path: undefined })

			expect(result).toBe("Missing param error")
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("edit_file")
			expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		})

		it("treats undefined new_string as empty string (deletion)", async () => {
			await executeEditFileTool(
				{ old_string: "Line 2", new_string: undefined },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockAskApproval).toHaveBeenCalled()
		})

		it("allows empty new_string for deletion", async () => {
			await executeEditFileTool(
				{ old_string: "Line 2", new_string: "" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockAskApproval).toHaveBeenCalled()
		})

		it("returns error when old_string equals new_string", async () => {
			const result = await executeEditFileTool({
				old_string: "same",
				new_string: "same",
			})

			expect(result).toContain("No changes to apply")
			expect(result).toContain("<error_details>")
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		})

		describe("native tool mode coercion", () => {
			/**
			 * Helper to execute edit_file with native tool args (simulating native protocol)
			 */
			async function executeWithNativeArgs(
				nativeArgs: Record<string, unknown>,
				options: { fileExists?: boolean; fileContent?: string } = {},
			): Promise<ToolResponse | undefined> {
				const fileExists = options.fileExists ?? true
				const fileContent = options.fileContent ?? testFileContent

				mockedFileExistsAtPath.mockResolvedValue(fileExists)
				mockedFsReadFile.mockResolvedValue(fileContent)
				mockTask.alphaIgnoreController.validateAccess.mockReturnValue(true)

				const toolUse: ToolUse = {
					type: "tool_use",
					name: "edit_file",
					params: {},
					partial: false,
					nativeArgs: nativeArgs as any,
				}

				let capturedResult: ToolResponse | undefined
				const localPushToolResult = vi.fn((result: ToolResponse) => {
					capturedResult = result
				})

				await editFileTool.handle(mockTask, toolUse as ToolUse<"edit_file">, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: localPushToolResult,
				})

				return capturedResult
			}

			it("coerces undefined old_string to empty string in native mode (file creation)", async () => {
				await executeWithNativeArgs(
					{ file_path: testFilePath, old_string: undefined, new_string: "New content" },
					{ fileExists: false },
				)

				expect(mockTask.consecutiveMistakeCount).toBe(0)
				expect(mockTask.diffViewProvider.editType).toBe("create")
				expect(mockAskApproval).toHaveBeenCalled()
			})

			it("coerces undefined new_string to empty string in native mode (deletion)", async () => {
				await executeWithNativeArgs(
					{ file_path: testFilePath, old_string: "Line 2", new_string: undefined },
					{ fileContent: "Line 1\nLine 2\nLine 3" },
				)

				expect(mockTask.consecutiveMistakeCount).toBe(0)
				expect(mockAskApproval).toHaveBeenCalled()
			})

			it("handles both old_string and new_string as undefined in native mode", async () => {
				await executeWithNativeArgs(
					{ file_path: testFilePath, old_string: undefined, new_string: undefined },
					{ fileExists: false },
				)

				// Both undefined means: old_string = "" (create file), new_string = "" (empty file)
				expect(mockTask.consecutiveMistakeCount).toBe(0)
				expect(mockTask.diffViewProvider.editType).toBe("create")
				expect(mockAskApproval).toHaveBeenCalled()
			})

			it("handles null values as strings in native mode", async () => {
				await executeWithNativeArgs(
					{ file_path: testFilePath, old_string: null, new_string: "New content" },
					{ fileExists: false },
				)

				// null is coerced to "" via ?? operator
				expect(mockTask.consecutiveMistakeCount).toBe(0)
				expect(mockTask.diffViewProvider.editType).toBe("create")
				expect(mockAskApproval).toHaveBeenCalled()
			})
		})
	})

	describe("file access", () => {
		it("returns error when file does not exist and old_string is not empty", async () => {
			const result = await executeEditFileTool({}, { fileExists: false })

			expect(result).toContain("File does not exist")
			expect(result).toContain("<error_details>")
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		})

		it("returns error when access is denied", async () => {
			const result = await executeEditFileTool({}, { accessAllowed: false })

			expect(result).toContain("Access denied")
		})
	})

	describe("edit_file logic", () => {
		it("returns error when no match is found", async () => {
			const result = await executeEditFileTool(
				{ old_string: "NonExistent" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(result).toContain("No match found")
			expect(result).toContain("<error_details>")
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.didToolFailInCurrentTurn).toBe(true)
			expect(mockTask.recordToolError).toHaveBeenCalledWith(
				"edit_file",
				expect.stringContaining("No match found"),
			)
		})

		it("emits diff_error on the 2nd consecutive failure for the same file", async () => {
			await executeEditFileTool({ old_string: "NonExistent" }, { fileContent: "Line 1\nLine 2\nLine 3" })
			await executeEditFileTool({ old_string: "NonExistent" }, { fileContent: "Line 1\nLine 2\nLine 3" })

			expect(mockTask.say).toHaveBeenCalledWith("diff_error", expect.stringContaining("No match found"))
		})

		it("returns error when occurrence count does not match expected_replacements", async () => {
			const result = await executeEditFileTool(
				{ old_string: "Line", expected_replacements: "1" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(result).toContain("Expected 1 occurrence(s) but found 3")
			expect(result).toContain("<error_details>")
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.didToolFailInCurrentTurn).toBe(true)
			expect(mockTask.recordToolError).toHaveBeenCalledWith(
				"edit_file",
				expect.stringContaining("Occurrence count mismatch"),
			)
		})

		it("succeeds when occurrence count matches expected_replacements", async () => {
			await executeEditFileTool(
				{ old_string: "Line", new_string: "Row", expected_replacements: "4" },
				{ fileContent: "Line 1\nLine 2\nLine 3\nLine 4" },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.diffViewProvider.editType).toBe("modify")
			expect(mockAskApproval).toHaveBeenCalled()
		})

		it("successfully replaces single unique match", async () => {
			await executeEditFileTool(
				{
					old_string: "Line 2",
					new_string: "Modified Line 2",
				},
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.diffViewProvider.editType).toBe("modify")
			expect(mockAskApproval).toHaveBeenCalled()
		})

		it("preserves the raw approval baseline when a background save reports an external change", async () => {
			const rawBaseline = "Line 1\r\nLine 2\r\nLine 3"
			const staleError = new Error("File changed after approval")
			mockAskApproval.mockImplementationOnce(async () => {
				mockedFsReadFile.mockResolvedValue("external changes")
				return true
			})
			mockTask.diffViewProvider.saveDirectly.mockRejectedValueOnce(staleError)

			await executeEditFileTool({ old_string: "Line 2", new_string: "Changed" }, { fileContent: rawBaseline })

			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledExactlyOnceWith(
				testFilePath,
				"Line 1\r\nChanged\r\nLine 3",
				false,
				true,
				1000,
				{ exists: true, content: rawBaseline },
				undefined,
				undefined,
			)
			expect(mockedFsReadFile).toHaveBeenCalledOnce()
			expect(mockHandleError).toHaveBeenCalledWith("edit_file", staleError)
			expect(mockTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockTask.fileContextTracker.trackFileContext).not.toHaveBeenCalled()
			expect(mockTask.didEditFile).toBe(false)
		})

		it("defaults expected_replacements to 1", async () => {
			const result = await executeEditFileTool(
				{ old_string: "Line" },
				{ fileContent: "Line 1\nLine 2\nLine 3\nLine 4" },
			)

			expect(result).toContain("Expected 1 occurrence(s) but found 4")
			expect(result).toContain("<error_details>")
		})
	})

	describe("consecutive error display behavior", () => {
		it("does NOT show diff_error to user on first no_match failure", async () => {
			await executeEditFileTool({ old_string: "NonExistent" }, { fileContent: "Line 1\nLine 2\nLine 3" })

			expect(mockTask.consecutiveMistakeCountForEditFile.get(testFilePath)).toBe(1)
			expect(mockTask.say).not.toHaveBeenCalledWith("diff_error", expect.any(String))
			expect(mockTask.recordToolError).toHaveBeenCalledWith(
				"edit_file",
				expect.stringContaining("No match found"),
			)
		})

		it("shows diff_error to user on second consecutive no_match failure", async () => {
			// First failure
			await executeEditFileTool({ old_string: "NonExistent" }, { fileContent: "Line 1\nLine 2\nLine 3" })

			// Second failure on same file
			await executeEditFileTool({ old_string: "AlsoNonExistent" }, { fileContent: "Line 1\nLine 2\nLine 3" })

			expect(mockTask.consecutiveMistakeCountForEditFile.get(testFilePath)).toBe(2)
			expect(mockTask.say).toHaveBeenCalledWith("diff_error", expect.stringContaining("No match found"))
		})

		it("does NOT show diff_error to user on first occurrence_mismatch failure", async () => {
			await executeEditFileTool(
				{ old_string: "Line", expected_replacements: "1" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockTask.consecutiveMistakeCountForEditFile.get(testFilePath)).toBe(1)
			expect(mockTask.say).not.toHaveBeenCalledWith("diff_error", expect.any(String))
			expect(mockTask.recordToolError).toHaveBeenCalledWith(
				"edit_file",
				expect.stringContaining("Occurrence count mismatch"),
			)
		})

		it("shows diff_error to user on second consecutive occurrence_mismatch failure", async () => {
			// First failure
			await executeEditFileTool(
				{ old_string: "Line", expected_replacements: "1" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			// Second failure on same file
			await executeEditFileTool(
				{ old_string: "Line", expected_replacements: "5" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockTask.consecutiveMistakeCountForEditFile.get(testFilePath)).toBe(2)
			expect(mockTask.say).toHaveBeenCalledWith(
				"diff_error",
				expect.stringContaining("Occurrence count mismatch"),
			)
		})

		it("resets consecutive error counter on successful edit", async () => {
			// First failure
			await executeEditFileTool({ old_string: "NonExistent" }, { fileContent: "Line 1\nLine 2\nLine 3" })

			expect(mockTask.consecutiveMistakeCountForEditFile.get(testFilePath)).toBe(1)

			// Successful edit
			await executeEditFileTool(
				{ old_string: "Line 2", new_string: "Modified Line 2" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			// Counter should be deleted (reset) for the file
			expect(mockTask.consecutiveMistakeCountForEditFile.has(testFilePath)).toBe(false)
		})

		it("tracks errors independently per file", async () => {
			const otherFilePath = "other/file.txt"

			// First failure on original file
			await executeEditFileTool({ old_string: "NonExistent" }, { fileContent: "Line 1\nLine 2\nLine 3" })

			// First failure on other file
			await executeEditFileTool(
				{ file_path: otherFilePath, old_string: "NonExistent" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			// Both files should have count of 1, not 2
			expect(mockTask.consecutiveMistakeCountForEditFile.get(testFilePath)).toBe(1)
			expect(mockTask.consecutiveMistakeCountForEditFile.get(otherFilePath)).toBe(1)

			// Neither should have triggered diff_error display
			expect(mockTask.say).not.toHaveBeenCalledWith("diff_error", expect.any(String))
		})
	})

	describe("file creation", () => {
		it("creates new file when old_string is empty and file does not exist", async () => {
			await executeEditFileTool({ old_string: "", new_string: "New file content" }, { fileExists: false })

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.diffViewProvider.editType).toBe("create")
			expect(mockAskApproval).toHaveBeenCalled()
		})

		it("returns error when trying to create file that already exists", async () => {
			const result = await executeEditFileTool(
				{ old_string: "", new_string: "Content" },
				{ fileExists: true, fileContent: "Existing content" },
			)

			expect(result).toContain("File already exists")
			expect(result).toContain("<error_details>")
			expect(result).toContain("already exists")
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		})
	})

	describe("approval workflow", () => {
		it.each([undefined, false, true])(
			"keeps edits in the background after approval with saved focus preference=%s",
			async (savedPreference) => {
				mockTask.providerRef.deref.mockReturnValue({
					getState: vi.fn().mockResolvedValue({
						diagnosticsEnabled: true,
						writeDelayMs: 1000,
						...(savedPreference === undefined
							? {}
							: { experiments: { preventFocusDisruption: savedPreference } }),
					}),
				})
				mockTask.alphaProtectedController.isWriteProtected.mockReturnValue(true)
				let approve!: (approved: boolean) => void
				const approval = new Promise<boolean>((resolve) => {
					approve = resolve
				})
				let reachedApproval!: () => void
				const approvalStarted = new Promise<void>((resolve) => {
					reachedApproval = resolve
				})
				mockAskApproval.mockImplementationOnce(() => {
					reachedApproval()
					return approval
				})
				const execution = executeEditFileTool()
				await approvalStarted

				expect(mockTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
				expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
				expect(mockTask.diffViewProvider.update).not.toHaveBeenCalled()
				expect(mockTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
				expect(mockAskApproval).toHaveBeenCalledWith("tool", expect.any(String), undefined, true)
				expect(JSON.parse(mockAskApproval.mock.calls[0][1])).toMatchObject({
					originalContent: testFileContent,
					finalContent: "Line 1\nModified Line 2\nLine 3\nLine 4",
					content: "mock-diff",
					isProtected: true,
				})

				approve(true)
				await execution

				expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledExactlyOnceWith(
					testFilePath,
					"Line 1\nModified Line 2\nLine 3\nLine 4",
					false,
					true,
					1000,
					{ exists: true, content: testFileContent },
					undefined,
					undefined,
				)
				expect(mockTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
				expect(mockTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			},
		)

		it("saves changes when user approves", async () => {
			mockAskApproval.mockResolvedValue(true)

			await executeEditFileTool()

			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalled()
			expect(mockTask.didEditFile).toBe(true)
			expect(mockTask.recordToolUsage).toHaveBeenCalledWith("edit_file")
		})

		it("does not write or claim edits when user rejects", async () => {
			mockAskApproval.mockResolvedValue(false)

			const result = await executeEditFileTool()

			expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockTask.fileContextTracker.trackFileContext).not.toHaveBeenCalled()
			expect(mockTask.didEditFile).toBe(false)
			expect(result).toContain("rejected")
		})

		it("does not save when approval is cancelled", async () => {
			const cancellation = new Error("Approval cancelled")
			mockAskApproval.mockRejectedValueOnce(cancellation)

			await executeEditFileTool()

			expect(mockTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockTask.fileContextTracker.trackFileContext).not.toHaveBeenCalled()
			expect(mockTask.didEditFile).toBe(false)
			expect(mockHandleError).toHaveBeenCalledWith("edit_file", cancellation)
		})
	})

	describe("partial block handling", () => {
		it("handles partial block without errors after path stabilizes", async () => {
			// Path stabilization requires two consecutive calls with the same path
			// First call sets lastSeenPartialPath, second call sees it has stabilized
			await executeEditFileTool({}, { isPartial: true })
			await executeEditFileTool({}, { isPartial: true })

			expect(mockTask.ask).toHaveBeenCalled()
		})

		it("shows creating new file preview when old_string is empty", async () => {
			// Path stabilization requires two consecutive calls with the same path
			await executeEditFileTool({ old_string: "" }, { isPartial: true })
			await executeEditFileTool({ old_string: "" }, { isPartial: true })

			expect(mockTask.ask).toHaveBeenCalled()
		})

		it("finalizes a partial tool preview row on failure (no stuck spinner)", async () => {
			// Path stabilization requires two consecutive calls with the same path
			await executeEditFileTool({ old_string: "NonExistent" }, { isPartial: true })
			await executeEditFileTool({ old_string: "NonExistent" }, { isPartial: true })

			await executeEditFileTool(
				{ old_string: "NonExistent" },
				{ isPartial: false, fileContent: "Line 1\nLine 2\nLine 3" },
			)

			const askCalls = mockTask.ask.mock.calls
			const hasFinalToolAsk = askCalls.some((call: any[]) => call[0] === "tool" && call[2] === false)
			expect(hasFinalToolAsk).toBe(true)
		})

		it("finalizes a partial tool preview row on no-op success (no changes needed)", async () => {
			// Path stabilization requires two consecutive calls with the same path
			await executeEditFileTool(
				{ old_string: " Line 2", new_string: "Line 2" },
				{ isPartial: true, fileContent: "Line 1\nLine 2\nLine 3" },
			)
			await executeEditFileTool(
				{ old_string: " Line 2", new_string: "Line 2" },
				{ isPartial: true, fileContent: "Line 1\nLine 2\nLine 3" },
			)

			const result = await executeEditFileTool(
				{ old_string: " Line 2", new_string: "Line 2" },
				{ isPartial: false, fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(result).toContain("No changes needed")
			const askCalls = mockTask.ask.mock.calls
			const hasFinalToolAsk = askCalls.some((call: any[]) => call[0] === "tool" && call[2] === false)
			expect(hasFinalToolAsk).toBe(true)
		})
	})

	describe("error handling", () => {
		it("handles file read errors gracefully", async () => {
			mockedFsReadFile.mockRejectedValueOnce(new Error("Read failed"))

			const toolUse: ToolUse = {
				type: "tool_use",
				name: "edit_file",
				params: {
					file_path: testFilePath,
					old_string: testOldString,
					new_string: testNewString,
				},
				nativeArgs: {
					file_path: testFilePath,
					old_string: testOldString,
					new_string: testNewString,
				},
				partial: false,
			}

			let capturedResult: ToolResponse | undefined
			const localPushToolResult = vi.fn((result: ToolResponse) => {
				capturedResult = result
			})

			await editFileTool.handle(mockTask, toolUse as ToolUse<"edit_file">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: localPushToolResult,
			})

			expect(capturedResult).toContain("Failed to read file")
			expect(capturedResult).toContain("<error_details>")
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		})

		it("handles general errors and resets diff view", async () => {
			mockTask.diffViewProvider.saveDirectly.mockRejectedValueOnce(new Error("General error"))

			await executeEditFileTool()

			expect(mockHandleError).toHaveBeenCalledWith("edit_file", expect.any(Error))
			expect(mockTask.diffViewProvider.reset).toHaveBeenCalled()
		})
	})

	describe("file tracking", () => {
		it("tracks file context after successful edit", async () => {
			await executeEditFileTool()

			expect(mockTask.fileContextTracker.trackFileContext).toHaveBeenCalledWith(testFilePath, "alpha_edited")
		})
	})

	it.each(["\n", "\r\n"])("preserves BOM and %j endings while replacing literal dollar text", async (eol) => {
		await executeEditFileTool(
			{ old_string: "Line 1\nLine 2", new_string: "$& $$ $' &amp;\nchanged" },
			{ fileContent: `\uFEFFLine 1${eol}Line 2${eol}Line 3` },
		)
		expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
			testFilePath,
			`\uFEFF$& $$ $' &amp;${eol}changed${eol}Line 3`,
			false,
			true,
			1000,
			{ exists: true, content: `\uFEFFLine 1${eol}Line 2${eol}Line 3` },
			undefined,
			undefined,
		)
	})

	it("rejects mixed endings without requesting approval or saving", async () => {
		const result = await executeEditFileTool({}, { fileContent: "Line 1\r\nLine 2\nLine 3" })
		expect(result).toMatch(/mixed line endings/i)
		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
	})

	it.each([undefined, false, true])(
		"keeps new files out of editor tabs with saved focus preference=%s",
		async (savedPreference) => {
			mockTask.providerRef.deref.mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: false,
					writeDelayMs: 0,
					...(savedPreference === undefined
						? {}
						: { experiments: { preventFocusDisruption: savedPreference } }),
				}),
			})

			await executeEditFileTool({ old_string: "", new_string: "new content" }, { fileExists: false })

			expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledExactlyOnceWith(
				testFilePath,
				"new content",
				false,
				false,
				0,
				{ exists: false },
				undefined,
				undefined,
			)
		},
	)

	describe("CRLF normalization", () => {
		it("preserves CRLF line endings on output", async () => {
			const contentWithCRLF = "Line 1\r\nLine 2\r\nLine 3"

			await executeEditFileTool(
				{ old_string: "Line 2", new_string: "Modified Line 2" },
				{ fileContent: contentWithCRLF },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"Line 1\r\nModified Line 2\r\nLine 3",
				false,
				true,
				1000,
				{ exists: true, content: contentWithCRLF },
				undefined,
				undefined,
			)
		})

		it("passes the raw CRLF baseline to a direct save", async () => {
			const contentWithCRLF = "Line 1\r\nLine 2\r\nLine 3"
			mockTask.providerRef.deref.mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: false,
					writeDelayMs: 0,
					experiments: { preventFocusDisruption: true },
				}),
			})

			await executeEditFileTool(
				{ old_string: "Line 2", new_string: "Modified Line 2" },
				{ fileContent: contentWithCRLF },
			)

			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"Line 1\r\nModified Line 2\r\nLine 3",
				false,
				false,
				0,
				{ exists: true, content: contentWithCRLF },
				undefined,
				undefined,
			)
		})

		it("normalizes CRLF in old_string for matching against LF file content", async () => {
			await executeEditFileTool(
				{
					old_string: "Line 1\r\nLine 2\r\nLine 3",
					new_string: "Line 1\r\nModified Line 2\r\nLine 3",
				},
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"Line 1\nModified Line 2\nLine 3",
				false,
				true,
				1000,
				{ exists: true, content: "Line 1\nLine 2\nLine 3" },
				undefined,
				undefined,
			)
		})
	})

	describe("deterministic fallback matching", () => {
		it("recovers from whitespace/indentation mismatch (whitespace-tolerant regex)", async () => {
			await executeEditFileTool(
				{
					old_string: "start\nif (true) {\n    return 1\n}\nend",
					new_string: "start\nif (true) {\n    return 2\n}\nend",
				},
				{ fileContent: "start\nif (true) {\n\treturn 1\n}\nend" },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"start\nif (true) {\n    return 2\n}\nend",
				false,
				true,
				1000,
				{ exists: true, content: "start\nif (true) {\n\treturn 1\n}\nend" },
				undefined,
				undefined,
			)
		})

		it("keeps $ literal under regex fallback replacement", async () => {
			await executeEditFileTool(
				{
					old_string: "Line 1\n    Line 2\nLine 3",
					new_string: "Line 1\n    Cost: $100\nLine 3",
				},
				{ fileContent: "Line 1\n\tLine 2\nLine 3" },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"Line 1\n    Cost: $100\nLine 3",
				false,
				true,
				1000,
				{ exists: true, content: "Line 1\n\tLine 2\nLine 3" },
				undefined,
				undefined,
			)
		})

		it("falls back to token-based regex when whitespace-tolerant regex cannot match", async () => {
			await executeEditFileTool(
				{
					old_string: " Line 2",
					new_string: "Row 2",
				},
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockTask.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				"Line 1\nRow 2\nLine 3",
				false,
				true,
				1000,
				{ exists: true, content: "Line 1\nLine 2\nLine 3" },
				undefined,
				undefined,
			)
		})
	})

	describe("dollar sign handling", () => {
		it("handles $ in new_string correctly", async () => {
			await executeEditFileTool(
				{ old_string: "Line 2", new_string: "Cost: $100" },
				{ fileContent: "Line 1\nLine 2\nLine 3" },
			)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockAskApproval).toHaveBeenCalled()
		})
	})
})
