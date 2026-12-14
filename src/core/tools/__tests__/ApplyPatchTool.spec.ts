import fs from "fs/promises"
import os from "os"
import path from "path"
import * as vscode from "vscode"
import type { ToolApprovalRequest } from "@alpha-code/types"

import { fileExistsAtPath } from "../../../utils/fs"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"
import { removeApprovedFile } from "../conditionalFileRemoval"
import { DiffViewProvider } from "../../../integrations/editor/DiffViewProvider"
import { getNativeTools } from "../../prompts/tools/native-tools"
import { ToolRegistry } from "../ToolRegistry"
import { ToolScheduler } from "../../agent/ToolScheduler"
import { formatPatchPreview } from "../helpers/formatPatchPreview"

vi.mock("../conditionalFileRemoval", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../conditionalFileRemoval")>()
	return { ...actual, removeApprovedFile: vi.fn(actual.removeApprovedFile) }
})

vi.mock("../helpers/formatPatchPreview", async () => {
	const { createPatchPreview } = await import("../../diff/stats")
	return {
		formatPatchPreview: vi.fn(async (request, signal: AbortSignal) => {
			signal.throwIfAborted()
			return createPatchPreview({ ...request, filename: request.filename.toPosix() })
		}),
	}
})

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

vi.mock("fs/promises", () => {
	const stat = vi.fn().mockResolvedValue({ ino: 0n })
	const realpath = vi.fn(async (filePath: string) => filePath)
	const mocked = {
		readFile: vi.fn(),
		mkdir: vi.fn(),
		mkdtemp: vi.fn(),
		rename: vi.fn(),
		link: vi.fn(),
		rmdir: vi.fn(),
		writeFile: vi.fn(),
		unlink: vi.fn(),
		lstat: vi.fn(),
		stat,
		realpath,
	}
	return { ...mocked, default: mocked }
})

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn(),
	createDirectoriesForFile: vi.fn().mockResolvedValue([]),
}))
const mockedFs = vi.mocked(fs)
const mockedFileExists = vi.mocked(fileExistsAtPath)

interface PatchProviderState {
	diagnosticsEnabled: boolean
	writeDelayMs: number
	experiments?: Record<string, boolean>
}

function legacyWriteSettings(enabled: boolean | undefined, diagnosticsEnabled = true): PatchProviderState {
	return {
		diagnosticsEnabled,
		writeDelayMs: 0,
		...(enabled === undefined ? {} : { experiments: { preventFocusDisruption: enabled } }),
	}
}

function createTask(
	validateAccess: (filePath: string) => boolean = () => true,
	providerState: PatchProviderState = {
		diagnosticsEnabled: true,
		writeDelayMs: 0,
	},
) {
	return {
		cwd: "/workspace",
		getTaskCancellationSignal: vi.fn(() => new AbortController().signal),
		taskKind: "subagent",
		subagentRole: "worker",
		consecutiveMistakeCount: 0,
		didEditFile: false,
		didRejectTool: false,
		alphaIgnoreController: { validateAccess: vi.fn(validateAccess) },
		alphaProtectedController: { isWriteProtected: vi.fn(() => false) },
		providerRef: {
			deref: () => ({
				getState: vi.fn(async () => providerState),
				runWorkspaceMutation: async (_task: unknown, _label: string, run: () => Promise<void>) => run(),
			}),
		},
		diffViewProvider: {
			editType: undefined,
			originalContent: undefined,
			open: vi.fn(),
			update: vi.fn(),
			scrollToFirstDiff: vi.fn(),
			revertChanges: vi.fn(),
			saveDirectly: vi.fn(),
			saveChanges: vi.fn(),
			assertExpectedFileState: vi.fn(async (filePath: string, relPath: string, expected: any) => {
				try {
					const current = await mockedFs.readFile(filePath, "utf8")
					if (!expected.exists || current !== expected.content) {
						throw new Error(`Cannot save '${relPath}': the file changed while approval was pending`)
					}
				} catch (error) {
					if (expected.exists && (error as any)?.code === "ENOENT") {
						throw new Error(`Cannot save '${relPath}': the file was deleted while approval was pending`)
					}
					if (!expected.exists && (error as any)?.code === "ENOENT") {
						return
					}
					throw error
				}
			}),
			pushToolWriteResult: vi.fn(async () => "write complete"),
			reset: vi.fn(),
		},
		fileContextTracker: { trackFileContext: vi.fn() },
		say: vi.fn(),
		recordToolError: vi.fn(),
		recordToolUsage: vi.fn(),
		checkpointSave: vi.fn(),
		processQueuedMessages: vi.fn(),
	} as unknown as Task
}

function createCallbacks(): any {
	return {
		askApproval: vi.fn(async () => true),
		pushToolResult: vi.fn(),
		handleError: vi.fn(),
		setResultMetadata: vi.fn(),
	}
}

describe("patch preview admission", () => {
	function deferred<T>() {
		let resolve!: (value: T) => void
		const promise = new Promise<T>((settle) => {
			resolve = settle
		})
		return { promise, resolve }
	}

	it.each([1, 2])("does not request approval or write after cancelling a %i-file preview", async (fileCount) => {
		const task = createTask()
		const callbacks = createCallbacks()
		const controller = new AbortController()
		callbacks.signal = controller.signal
		mockedFileExists.mockResolvedValue(false)
		const started = deferred<AbortSignal>()
		const preview = deferred<Awaited<ReturnType<typeof formatPatchPreview>>>()
		vi.mocked(formatPatchPreview).mockImplementationOnce(async (_request, signal) => {
			started.resolve(signal)
			return preview.promise
		})
		const hunks = Array.from({ length: fileCount }, (_, index) => `*** Add File: new-${index}.txt\n+new content\n`)
		const execution = new ApplyPatchTool().execute(
			{ patch: `*** Begin Patch\n${hunks.join("")}*** End Patch` },
			task,
			callbacks,
		)
		expect(await started.promise).toBe(controller.signal)
		controller.abort()
		// A result already in flight cannot reopen approval after cancellation.
		preview.resolve({ diff: "+new content\n", diffStats: { added: 1, removed: 0 } })
		await execution
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "cancelled" })
	})

	it("formats each batch item once and includes its actual bytes in the approval", async () => {
		const task = createTask()
		const callbacks = createCallbacks()
		mockedFileExists.mockResolvedValue(true)
		mockedFs.readFile.mockResolvedValue("old\r\n")
		vi.mocked(formatPatchPreview).mockClear()
		const patch = [
			"*** Begin Patch",
			"*** Update File: first.txt",
			"@@",
			"-old",
			"+first",
			"*** Update File: second.txt",
			"@@",
			"-old",
			"+second",
			"*** End Patch",
		].join("\n")
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expect(callbacks.askApproval).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.askApproval.mock.calls[0][1]).batchDiffs).toMatchObject([
			{
				path: "first.txt",
				originalContent: "old\r\n",
				finalContent: "first\r\n",
				diffStats: { added: 1, removed: 1 },
			},
			{
				path: "second.txt",
				originalContent: "old\r\n",
				finalContent: "second\r\n",
				diffStats: { added: 1, removed: 1 },
			},
		])
		expect(formatPatchPreview).toHaveBeenCalledTimes(2)
		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledTimes(2)
	})
})

describe("ApplyPatchTool", () => {
	it("rejects a patch with no file operations before approval", async () => {
		const task = createTask()
		const callbacks = createCallbacks()
		await new ApplyPatchTool().execute({ patch: "*** Begin Patch\n*** End Patch" }, task, callbacks)
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
		expect(callbacks.pushToolResult).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("No file operations found in patch."),
		)
		expect(task.recordToolError).toHaveBeenCalledWith("apply_patch")
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
	})

	it.each(["*** Begin Patch", "*** Begin Patch ***"])(
		"rejects a bare patch command before approval (%s)",
		async (begin) => {
			const task = createTask()
			Object.assign(task, {
				userMessageContent: [],
				pushToolResultToUserContent: vi.fn(() => true),
				ask: vi.fn(),
			})
			const effect = vi.fn()
			const call = {
				type: "tool_call" as const,
				id: "bare-patch",
				name: "exec_command",
				arguments: { cmd: `${begin}\n*** Add File: new.txt\n+new\n*** End Patch` },
			}
			const outcome = await new ToolScheduler({
				task,
				registry: new ToolRegistry({ nativeTools: getNativeTools() }),
				mode: "code",
				includedTools: ["exec_command", "apply_patch"],
				onEffectStart: effect,
			}).run({ items: [call], toolCalls: [call], text: "", reasoning: "" })
			expect(outcome.results).toMatchObject([{ status: "error" }])
			expect(String(outcome.results[0].content)).toContain("apply_patch")
			expect(task.ask).not.toHaveBeenCalled()
			expect(effect).not.toHaveBeenCalled()
			expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		},
	)

	it("approves the complete multi-file patch before publishing its first effect", async () => {
		mockedFileExists.mockResolvedValue(false)
		const order: string[] = []
		const task = Object.assign(createTask(), {
			taskId: "batch-patch-approval",
			abort: false,
			userMessageContent: [],
			pushToolResultToUserContent: vi.fn(() => true),
			requestToolApproval: vi.fn(async (_request: ToolApprovalRequest, _reviewMessage?: string) => ({
				decision: "approve_once" as const,
			})),
		})
		vi.mocked(task.diffViewProvider.saveDirectly).mockImplementation(async (file) => {
			order.push(`write:${file}`)
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: "" }
		})
		const call = {
			type: "tool_call" as const,
			id: "batch-patch",
			name: "apply_patch",
			arguments: {
				patch: "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** End Patch",
			},
		}
		const outcome = await new ToolScheduler({
			task,
			registry: new ToolRegistry({ nativeTools: getNativeTools() }),
			mode: "code",
			includedTools: ["apply_patch"],
			onEvent: async (event) => {
				if (event.type === "approval_request" || event.type === "approval_result") order.push(event.type)
			},
			onEffectStart: async () => {
				order.push("effect")
			},
		}).run({ items: [call], toolCalls: [call], text: "", reasoning: "" })

		expect(outcome.results).toMatchObject([{ status: "success" }])
		expect(order).toEqual(["approval_request", "approval_result", "effect", "write:first.txt", "write:second.txt"])
		expect(task.requestToolApproval).toHaveBeenCalledOnce()
		const message = JSON.parse(vi.mocked(task.requestToolApproval).mock.calls[0]![1]!)
		expect(message.batchDiffs).toMatchObject([{ path: "first.txt" }, { path: "second.txt" }])
	})

	it("retains protected and outside-workspace approval requirements for a batch", async () => {
		mockedFileExists.mockResolvedValue(false)
		const task = Object.assign(createTask(), { taskKind: "primary" })
		vi.mocked(task.alphaProtectedController!.isWriteProtected).mockImplementation(
			(file) => file === "protected.txt",
		)
		const callbacks = createCallbacks()
		await new ApplyPatchTool().execute(
			{
				patch: "*** Begin Patch\n*** Add File: protected.txt\n+protected\n*** Add File: ../outside.txt\n+outside\n*** End Patch",
			},
			task,
			callbacks,
		)
		expect(callbacks.askApproval).toHaveBeenCalledExactlyOnceWith("tool", expect.any(String), undefined, true)
		expect(JSON.parse(callbacks.askApproval.mock.calls[0][1])).toMatchObject({
			isProtected: true,
			isOutsideWorkspace: true,
			batchDiffs: [
				{ path: expect.stringContaining("protected.txt") },
				{ path: expect.stringContaining("outside.txt") },
			],
		})
		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledTimes(2)
	})

	it("rejects newly protected batch paths without opening another approval after effects", async () => {
		mockedFileExists.mockResolvedValue(false)
		const task = createTask()
		const callbacks = createCallbacks()
		callbacks.askApproval.mockImplementation(async () => {
			vi.mocked(task.alphaProtectedController!.isWriteProtected).mockReturnValue(true)
			return true
		})
		await new ApplyPatchTool().execute(
			{
				patch: "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** End Patch",
			},
			task,
			callbacks,
		)
		expect(callbacks.askApproval).toHaveBeenCalledOnce()
		expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(callbacks.setResultMetadata).toHaveBeenCalledWith({ status: "denied" })
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Write protection changed"))
	})

	it.each([100, 3_000])("approves a tiny patch independently of unchanged file size (%s lines)", async (lines) => {
		const original = "const value = 1\n" + "// unchanged context\n".repeat(lines)
		const final = original.replace("const value = 1", "const value = 2")
		mockedFs.readFile.mockResolvedValue(original)
		mockedFileExists.mockResolvedValue(true)
		const requestToolApproval = vi.fn(async (_request: ToolApprovalRequest, _reviewMessage?: string) => ({
			decision: "approve_once" as const,
		}))
		const task = Object.assign(createTask(), {
			taskId: "large-patch-approval",
			abort: false,
			requestToolApproval,
			userMessageContent: [],
			pushToolResultToUserContent: vi.fn(() => true),
		})
		const patch =
			"*** Begin Patch\n*** Update File: example.ts\n@@\n-const value = 1\n+const value = 2\n*** End Patch"
		const call = { type: "tool_call" as const, id: "small-patch", name: "apply_patch", arguments: { patch } }
		const result = await new ToolScheduler({
			task,
			registry: new ToolRegistry({ nativeTools: getNativeTools() }),
			mode: "code",
			includedTools: ["apply_patch"],
		}).run({ items: [call], toolCalls: [call], text: "", reasoning: "" })

		expect(patch.length).toBeLessThan(100)
		expect(result.results).toMatchObject([{ status: "success" }])
		expect(requestToolApproval).toHaveBeenCalledOnce()
		const [request, reviewMessage] = requestToolApproval.mock.calls[0]!
		expect(request.description!.length).toBeLessThan(100_000)
		expect(JSON.parse(reviewMessage!)).toMatchObject({ originalContent: original, finalContent: final })
		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
			"example.ts",
			final,
			false,
			true,
			0,
			{ exists: true, content: original },
			expect.any(Function),
			expect.any(AbortSignal),
		)
	})

	it.each([false, undefined])(
		"moves unchanged content after approval (legacy background setting: %s)",
		async (legacySetting) => {
			mockedFileExists.mockResolvedValue(true)
			mockedFs.readFile.mockImplementation(async (filePath) => {
				if (String(filePath).endsWith("moved.txt")) {
					throw Object.assign(new Error("missing"), { code: "ENOENT" })
				}
				return "old\n"
			})
			const task = createTask(() => true, legacyWriteSettings(legacySetting))
			const callbacks = createCallbacks()
			await new ApplyPatchTool().execute(
				{
					patch: "*** Begin Patch\n*** Update File: source.txt\n*** Move to: moved.txt\n@@\n old\n*** End Patch",
				},
				task,
				callbacks,
			)
			expect(callbacks.askApproval).toHaveBeenCalledOnce()
			expect(JSON.parse(callbacks.askApproval.mock.calls[0][1]).content).toContain("Move destination: moved.txt")
			expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				"moved.txt",
				"old\n",
				false,
				{ delayMs: 0 },
				0,
				{ exists: false },
				expect.any(Function),
				undefined,
			)
			expect(task.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(task.diffViewProvider.open).not.toHaveBeenCalled()
			expect(task.diffViewProvider.update).not.toHaveBeenCalled()
			expect(task.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
			expect(mockedFs.unlink).toHaveBeenCalledWith(path.resolve(task.cwd, "source.txt"))
			expect(callbacks.setResultMetadata).toHaveBeenCalledWith({ status: "success" })
		},
	)

	it.each([false, undefined])(
		"keeps new files out of editor tabs (legacy background setting: %s)",
		async (legacySetting) => {
			mockedFileExists.mockResolvedValue(false)
			mockedFs.readFile.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }))
			const task = createTask(() => true, legacyWriteSettings(legacySetting, false))
			task.diffViewProvider = new DiffViewProvider(task.cwd, task)
			const openPreview = vi.spyOn(task.diffViewProvider, "open")
			const callbacks = createCallbacks()

			await new ApplyPatchTool().execute(
				{ patch: "*** Begin Patch\n*** Add File: new.txt\n+new content\n*** End Patch" },
				task,
				callbacks,
			)

			expect(callbacks.askApproval).toHaveBeenCalledOnce()
			expect(JSON.parse(callbacks.askApproval.mock.calls[0][1])).toMatchObject({
				tool: "newFileCreated",
				path: "new.txt",
				diffStats: { added: 1, removed: 0 },
			})
			expect(mockedFs.writeFile).toHaveBeenCalledWith(path.resolve(task.cwd, "new.txt"), "new content\n", {
				encoding: "utf-8",
				flag: "wx",
			})
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
			expect(openPreview).not.toHaveBeenCalled()
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
				{ path: "new.txt", status: "applied" },
			])
		},
	)

	it("reports committed bytes even if post-write tracking fails", async () => {
		mockedFileExists.mockResolvedValue(false)
		const task = createTask()
		vi.mocked(task.fileContextTracker.trackFileContext).mockRejectedValueOnce(new Error("tracking failed"))
		const callbacks = createCallbacks()
		await new ApplyPatchTool().execute(
			{
				patch: "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** End Patch",
			},
			task,
			callbacks,
		)
		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{
				path: "first.txt",
				status: "applied",
				reason: expect.stringContaining("Changes saved, but follow-up failed"),
			},
			{ path: "second.txt", status: "skipped" },
		])
		expect(callbacks.setResultMetadata).toHaveBeenCalledWith({ status: "error" })
	})

	it.each([false, undefined])(
		"preserves update bytes through the real save boundary (legacy background setting: %s)",
		async (legacySetting) => {
			const original = "\uFEFFold\r\nkeep"
			const expected = "\uFEFF$& $$ $' &amp;\r\nkeep"
			mockedFs.readFile.mockResolvedValue(original)
			const task = createTask(() => true, legacyWriteSettings(legacySetting, false))
			const provider = new DiffViewProvider(task.cwd, task)
			task.diffViewProvider = provider
			const openPreview = vi.spyOn(provider, "open")
			const savePreview = vi.spyOn(provider, "saveChanges")
			const callbacks = createCallbacks()
			await new ApplyPatchTool().execute(
				{ patch: "*** Begin Patch\n*** Update File: source.txt\n@@\n-old\n+$& $$ $' &amp;\n*** End Patch" },
				task,
				callbacks,
			)
			expect(mockedFs.writeFile).toHaveBeenCalledWith(expect.stringContaining("source.txt"), expected, "utf-8")
			expect(JSON.parse(callbacks.askApproval.mock.calls[0][1])).toMatchObject({
				tool: "appliedDiff",
				diffStats: { added: 1, removed: 1 },
			})
			expect(callbacks.setResultMetadata).toHaveBeenCalledWith({ status: "success" })
			expect(openPreview).not.toHaveBeenCalled()
			expect(savePreview).not.toHaveBeenCalled()
		},
	)

	it.each([
		{ operation: "add", patch: "*** Add File: source.txt\n+new\n" },
		{ operation: "update", patch: "*** Update File: source.txt\n@@\n-old\n+new\n" },
		{
			operation: "move",
			patch: "*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-old\n+new\n",
		},
	])(
		"blocks a patch $operation when its write target becomes protected during validation",
		async ({ operation, patch }) => {
			const task = createTask(() => true, legacyWriteSettings(undefined, false))
			task.diffViewProvider = new DiffViewProvider(task.cwd, task)
			const callbacks = createCallbacks()
			let approved = false
			const writeTarget = operation === "move" ? "moved.txt" : "source.txt"
			mockedFileExists.mockResolvedValue(operation !== "add")
			mockedFs.readFile.mockImplementation(async (filePath) => {
				const name = path.basename(String(filePath))
				if (approved && name === writeTarget) {
					vi.mocked(task.alphaProtectedController!.isWriteProtected).mockImplementation(
						(candidate) => candidate === writeTarget,
					)
				}
				if (operation !== "add" && name === "source.txt") return "old\n"
				throw Object.assign(new Error("missing"), { code: "ENOENT" })
			})
			callbacks.askApproval.mockImplementation(async () => {
				approved = true
				return true
			})

			await new ApplyPatchTool().execute({ patch: `*** Begin Patch\n${patch}*** End Patch` }, task, callbacks)

			expect(callbacks.askApproval).toHaveBeenCalledExactlyOnceWith("tool", expect.any(String), undefined, false)
			expect(mockedFs.writeFile).not.toHaveBeenCalled()
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(task.didEditFile).toBe(false)
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
			expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Write protection changed"))
		},
	)

	it.each(
		[false, undefined].flatMap((legacySetting) =>
			(["denied", "cancelled"] as const).flatMap((decision) =>
				[
					{ operation: "add", patch: "*** Add File: new.txt\n+new\n" },
					{ operation: "update", patch: "*** Update File: source.txt\n@@\n-old\n+new\n" },
					{
						operation: "move",
						patch: "*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-old\n+new\n",
					},
				].map((operation) => ({ ...operation, decision, legacySetting })),
			),
		),
	)(
		"does not write or open editors for a $decision $operation (legacy setting: $legacySetting)",
		async ({ patch, decision, legacySetting }) => {
			mockedFileExists.mockImplementation(async (filePath) => path.basename(String(filePath)) === "source.txt")
			mockedFs.readFile.mockImplementation(async (filePath) => {
				if (path.basename(String(filePath)) === "source.txt") return "old\n"
				throw Object.assign(new Error("missing"), { code: "ENOENT" })
			})
			const task = createTask(() => true, legacyWriteSettings(legacySetting))
			const controller = new AbortController()
			const callbacks = { ...createCallbacks(), signal: controller.signal }
			callbacks.askApproval.mockImplementation(async () => {
				if (decision === "cancelled") controller.abort()
				return decision !== "denied"
			})

			await new ApplyPatchTool().execute({ patch: `*** Begin Patch\n${patch}*** End Patch` }, task, callbacks)

			expect(callbacks.askApproval).toHaveBeenCalledOnce()
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: decision })
			expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(task.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(task.diffViewProvider.open).not.toHaveBeenCalled()
			expect(task.diffViewProvider.update).not.toHaveBeenCalled()
			expect(task.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
			expect(task.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(task.diffViewProvider.reset).toHaveBeenCalledOnce()
			expect(mockedFs.writeFile).not.toHaveBeenCalled()
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(task.didEditFile).toBe(false)
			expect(task.didRejectTool).toBe(decision === "denied")
			expect(task.recordToolUsage).not.toHaveBeenCalled()
		},
	)

	it.each(["denied", "cancelled"])(
		"writes no files and publishes one complete ledger when the batch is %s",
		async (decision) => {
			mockedFileExists.mockResolvedValue(false)
			const task = createTask()
			const published: unknown[] = []
			Object.assign(task, {
				abort: false,
				userMessageContent: [],
				ask: vi.fn().mockImplementationOnce(async () => {
					if (decision === "cancelled") task.abort = true
					return {
						response: "noButtonClicked",
						text: decision === "denied" ? "Keep these files unchanged" : undefined,
					}
				}),
				pushToolResultToUserContent: (result: unknown) => {
					published.push(result)
					return true
				},
			})
			const call = {
				type: "tool_call" as const,
				id: "patch-ledger",
				name: "apply_patch",
				arguments: {
					patch: "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** Add File: third.txt\n+third\n*** End Patch",
				},
			}
			const outcome = await new ToolScheduler({
				task,
				registry: new ToolRegistry({ nativeTools: getNativeTools() }),
				mode: "code",
				preserveAbortedResults: true,
				validateCall: () => {},
			}).run({ items: [call], text: "", reasoning: "", toolCalls: [call] })
			expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(task.ask).toHaveBeenCalledOnce()
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(outcome.results).toHaveLength(1)
			expect(outcome.results[0].status).toBe(decision)
			const content = String(outcome.results[0].content)
			expect(content).toContain('"path":"first.txt","status":"skipped"')
			expect(content).toContain('"path":"second.txt","status":"skipped"')
			expect(content).toContain('"path":"third.txt","status":"skipped"')
			if (decision === "denied") expect(content).toContain("Keep these files unchanged")
			expect(published).toEqual([expect.objectContaining({ tool_use_id: call.id, is_error: true })])
		},
	)

	it.each(["first.txt", "nested/../first.txt"])(
		"rejects duplicate resolved targets before effects: %s",
		async (duplicate) => {
			const task = createTask()
			const callbacks = createCallbacks()
			mockedFs.readFile.mockResolvedValue("old\n")
			await new ApplyPatchTool().execute(
				{
					patch: `*** Begin Patch\n*** Update File: first.txt\n@@\n-old\n+new\n*** Update File: ${duplicate}\n@@\n-old\n+other\n*** End Patch`,
				},
				task,
				callbacks,
			)
			expect(callbacks.askApproval).not.toHaveBeenCalled()
			expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(task.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(callbacks.handleError).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ message: expect.stringMatching(/multiple operations target/i) }),
			)
		},
	)

	it.each(["mismatch", "ignored"])("reports every path after %s preflight failure", async (failure) => {
		const task = createTask((filePath) => failure !== "ignored" || filePath !== "second.txt")
		const callbacks = createCallbacks()
		mockedFs.readFile.mockImplementation(async (filePath) =>
			String(filePath).endsWith("second.txt") ? "different\n" : "old\n",
		)
		const patch =
			"*** Begin Patch\n*** Update File: first.txt\n@@\n-old\n+new\n*** Update File: second.txt\n@@\n-old\n+new\n*** Update File: third.txt\n@@\n-old\n+new\n*** End Patch"
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{ path: "first.txt", status: "skipped" },
			{ path: "second.txt", status: failure === "ignored" ? "skipped" : "error", reason: expect.any(String) },
			{ path: "third.txt", status: "skipped" },
		])
		expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		if (failure === "ignored")
			expect(mockedFs.readFile.mock.calls.some(([filePath]) => String(filePath).endsWith("second.txt"))).toBe(
				false,
			)
	})

	it.each([true, false])(
		"reviews an external move destination for a primary task (approved: %s)",
		async (approved) => {
			const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
			mockedFs.readFile.mockImplementation(async (filePath: unknown) => {
				if (String(filePath).endsWith("moved.txt")) throw missing
				return "old\n"
			})
			const task = createTask()
			Object.assign(task, { taskKind: "primary" })
			const callbacks = createCallbacks()
			callbacks.askApproval.mockResolvedValue(approved)
			await new ApplyPatchTool().execute(
				{
					patch: "*** Begin Patch\n*** Update File: source.txt\n*** Move to: ../outside/moved.txt\n@@\n-old\n+new\n*** End Patch",
				},
				task,
				callbacks,
			)
			expect(callbacks.askApproval).toHaveBeenCalledOnce()
			expect(JSON.parse(callbacks.askApproval.mock.calls[0][1])).toMatchObject({
				isOutsideWorkspace: true,
				content: expect.stringContaining("moved.txt"),
			})
			if (approved) {
				expect(task.diffViewProvider.saveDirectly).toHaveBeenCalled()
			} else {
				expect(task.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
				expect(mockedFs.unlink).not.toHaveBeenCalled()
			}
		},
	)

	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(removeApprovedFile).mockImplementation(
			async (file, _stat, _content, assertAllowed, _reason, onRemoved) => {
				assertAllowed()
				await mockedFs.unlink(file)
				onRemoved?.()
			},
		)
		;(vscode.workspace as any).textDocuments = []
		;(vscode.workspace as any).openTextDocument = vi.fn().mockResolvedValue({ isDirty: false })
		;(vscode.window as any).showTextDocument = vi.fn().mockResolvedValue(undefined)
		;(vscode.window as any).tabGroups = { all: [], close: vi.fn() }
		;(vscode.languages as any).getDiagnostics = vi.fn().mockReturnValue([])
		mockedFileExists.mockResolvedValue(true)
		mockedFs.readFile.mockResolvedValue("old\n")
		mockedFs.mkdir.mockResolvedValue(undefined)
		mockedFs.writeFile.mockResolvedValue(undefined)
		mockedFs.unlink.mockResolvedValue()
	})

	it("skips ignored paths before reading their contents", async () => {
		const task = createTask((filePath) => filePath !== "ignored.txt")
		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Update File: allowed.txt
@@
-old
+new
*** Delete File: ignored.txt
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(mockedFs.readFile).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("allowed.txt"), "utf8")
		expect(task.say).toHaveBeenCalledWith("alphaignore_error", "ignored.txt")
		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
	})

	it("stops a multi-file patch after the first denial and emits one result", async () => {
		mockedFileExists.mockResolvedValue(false)
		const task = createTask()
		const callbacks = createCallbacks()
		callbacks.askApproval.mockResolvedValue(false)
		const patch = `*** Begin Patch
*** Add File: first.txt
+first
*** Add File: second.txt
+second
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(callbacks.askApproval).toHaveBeenCalledTimes(1)
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toEqual([
			{ path: "first.txt", status: "skipped", reason: "Changes were rejected by the user." },
			{ path: "second.txt", status: "skipped", reason: "Changes were rejected by the user." },
		])
		expect(task.didRejectTool).toBe(true)
		expect(task.recordToolUsage).not.toHaveBeenCalled()
	})

	it("passes an expected-missing baseline to an add commit despite a legacy false setting", async () => {
		mockedFileExists.mockResolvedValue(false)
		const task = createTask(() => true, legacyWriteSettings(false))
		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Add File: new.txt
+new content
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
			"new.txt",
			"new content\n",
			false,
			true,
			0,
			{ exists: false },
			expect.any(Function),
			undefined,
		)
		expect(task.diffViewProvider.open).not.toHaveBeenCalled()
	})

	it("passes the raw source baseline to an update commit despite a legacy false setting", async () => {
		const rawBaseline = "old\r\n"
		mockedFs.readFile.mockResolvedValueOnce(rawBaseline)
		const task = createTask(() => true, legacyWriteSettings(false))
		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Update File: source.txt
@@
-old
+new
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
			"source.txt",
			"new\r\n",
			false,
			true,
			0,
			{ exists: true, content: rawBaseline },
			expect.any(Function),
			undefined,
		)
		expect(task.diffViewProvider.open).not.toHaveBeenCalled()
	})

	it("aggregates successful multi-file results into one native tool result", async () => {
		mockedFileExists.mockResolvedValue(false)
		const task = createTask()
		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Add File: first.txt
+first
*** Add File: second.txt
+second
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledTimes(2)
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toEqual([
			{ path: "first.txt", status: "applied", result: "write complete" },
			{ path: "second.txt", status: "applied", result: "write complete" },
		])
		expect(task.recordToolUsage).toHaveBeenCalledWith("apply_patch")
	})

	it("treats a move to the same resolved path as an in-place update", async () => {
		const task = createTask()
		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Update File: same.txt
*** Move to: same.txt
@@
-old
+new
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(task.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
			"same.txt",
			"new\n",
			false,
			true,
			0,
			{ exists: true, content: "old\n" },
			expect.any(Function),
			undefined,
		)
		expect(mockedFs.unlink).not.toHaveBeenCalled()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{ path: "same.txt", status: "applied", result: "write complete" },
		])
	})

	it("captures the existing move destination before approval and rejects a concurrent edit", async () => {
		let destinationContent = "destination\n"
		mockedFs.readFile.mockImplementation(async (filePath: any) => {
			if (String(filePath).endsWith("moved.txt")) {
				return destinationContent
			}

			return "old\n"
		})

		const task = createTask()
		const callbacks = createCallbacks()
		callbacks.askApproval.mockImplementation(async () => {
			destinationContent = "user edit\n"
			return true
		})
		;(task.diffViewProvider.saveDirectly as any).mockImplementation(async (...args: any[]) => {
			const expected = args[5] as { exists: true; content: string }
			expect(expected).toEqual({ exists: true, content: "destination\n" })
			const current = await mockedFs.readFile("moved.txt", "utf8")
			if (current !== expected.content) {
				throw new Error("Cannot save: the destination changed while approval was pending")
			}
		})
		const patch = `*** Begin Patch
*** Update File: source.txt
*** Move to: moved.txt
@@
-old
+new
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(callbacks.handleError).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{ path: "source.txt", status: "error", reason: expect.stringMatching(/changed|unsaved changes/) },
		])
		const approvalMessage = JSON.parse((callbacks.askApproval as any).mock.calls[0][1] as string) as {
			content: string
		}
		expect(approvalMessage.content).toContain("Move destination: moved.txt")
		expect(mockedFs.unlink).not.toHaveBeenCalled()
		expect(task.didEditFile).toBe(false)
	})

	it("guards the destination through the real background save boundary with a legacy false setting", async () => {
		let destinationContent = "destination\n"
		mockedFs.readFile.mockImplementation(async (filePath: any) => {
			if (String(filePath).endsWith("moved.txt")) {
				return destinationContent
			}

			return "old\n"
		})
		const task = createTask(() => true, legacyWriteSettings(false, false))
		const provider = new DiffViewProvider(task.cwd, task)
		task.diffViewProvider = provider
		const saveDirectly = vi.spyOn(provider, "saveDirectly")
		const callbacks = createCallbacks()
		callbacks.askApproval.mockImplementation(async () => {
			destinationContent = "user edit\n"
			return true
		})
		const patch = `*** Begin Patch
*** Update File: source.txt
*** Move to: moved.txt
@@
-old
+new
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(callbacks.handleError).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{ path: "source.txt", status: "error", reason: expect.stringMatching(/changed|unsaved changes/) },
		])
		expect(mockedFs.writeFile).not.toHaveBeenCalled()
		expect(mockedFs.unlink).not.toHaveBeenCalled()
		expect(saveDirectly).toHaveBeenCalledWith(
			"moved.txt",
			"new\n",
			false,
			false,
			0,
			{ exists: true, content: "destination\n" },
			expect.any(Function),
			undefined,
		)
	})

	it.each([
		{ configuredMs: 0, expectedMs: 100 },
		{ configuredMs: 1000, expectedMs: 1000 },
	])("waits $expectedMs ms once for a three-file patch with $configuredMs ms configured", async (fixture) => {
		mockedFileExists.mockResolvedValue(false)
		mockedFs.readFile.mockRejectedValue(Object.assign(new Error("Missing fixture file"), { code: "ENOENT" }))
		const task = createTask(() => true, { diagnosticsEnabled: true, writeDelayMs: fixture.configuredMs })
		task.diffViewProvider = new DiffViewProvider(task.cwd, task)
		const callbacks = createCallbacks()
		const problem = {
			range: new vscode.Range(0, 0, 0, 1),
			message: "Final patch diagnostic",
			severity: vscode.DiagnosticSeverity.Error,
		} satisfies vscode.Diagnostic
		const diagnostics = vi
			.spyOn(vscode.languages, "getDiagnostics")
			.mockImplementation(() =>
				mockedFs.writeFile.mock.calls.length === 3
					? [[vscode.Uri.file(path.resolve(task.cwd, "third.txt")), [problem]]]
					: [],
			)
		const patch = [
			"*** Begin Patch",
			...["first", "second", "third"].flatMap((name) => [`*** Add File: ${name}.txt`, `+${name}`]),
			"*** End Patch",
		].join("\n")
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
		try {
			const startedAt = performance.now()
			const result = new ApplyPatchTool()
				.execute({ patch }, task, callbacks)
				.then(() => performance.now() - startedAt)
			await vi.advanceTimersByTimeAsync(4000)

			expect(mockedFs.writeFile).toHaveBeenCalledTimes(3)
			expect(await result).toBe(fixture.expectedMs)
			expect(diagnostics).toHaveBeenCalledTimes(2)
			expect(callbacks.setResultMetadata).toHaveBeenCalledWith({ status: "success" })
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).problems).toContain(problem.message)
		} finally {
			vi.useRealTimers()
			diagnostics.mockRestore()
		}
	})

	it("rejects a dirty destination document before move approval despite a legacy false setting", async () => {
		mockedFs.readFile.mockImplementation(async (filePath: any) => {
			if (String(filePath).endsWith("moved.txt")) {
				return "destination\n"
			}

			return "old\n"
		})
		;(vscode.workspace as any).textDocuments = [
			{
				uri: { scheme: "file", fsPath: path.resolve("/workspace/moved.txt") },
				isDirty: true,
			},
		]
		const task = createTask(() => true, legacyWriteSettings(false))
		const provider = new DiffViewProvider(task.cwd, task)
		task.diffViewProvider = provider
		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Update File: source.txt
*** Move to: moved.txt
@@
-old
+new
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.handleError).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{ path: "source.txt", status: "error", reason: expect.stringMatching(/changed|unsaved changes/) },
		])
		expect(mockedFs.writeFile).not.toHaveBeenCalled()
		expect(mockedFs.unlink).not.toHaveBeenCalled()
	})

	it("does not commit an approved background move over a dirty source", async () => {
		const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
		mockedFs.readFile.mockImplementation(async (filePath: any) => {
			if (String(filePath).endsWith("moved.txt")) {
				throw missing
			}

			return "old\n"
		})
		;(vscode.workspace as any).textDocuments = [
			{ uri: { scheme: "file", fsPath: path.resolve("/workspace/source.txt") }, isDirty: true },
		]
		const task = createTask(() => true, legacyWriteSettings(false, false))
		const provider = new DiffViewProvider(task.cwd, task)
		const openPreview = vi.spyOn(provider, "open")
		task.diffViewProvider = provider

		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Update File: source.txt
*** Move to: moved.txt
@@
-old
+new
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(callbacks.askApproval).toHaveBeenCalledOnce()
		expect(openPreview).not.toHaveBeenCalled()
		expect(callbacks.handleError).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{ path: "source.txt", status: "error", reason: expect.stringMatching(/changed|unsaved changes/) },
		])
		expect(mockedFs.writeFile).not.toHaveBeenCalled()
		expect(mockedFs.unlink).not.toHaveBeenCalled()
	})

	it("moves to a missing destination through the real direct save guard", async () => {
		const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
		mockedFs.readFile.mockImplementation(async (filePath: any) => {
			if (String(filePath).endsWith("moved.txt")) {
				throw missing
			}

			return "old\n"
		})
		const task = createTask(() => true, { diagnosticsEnabled: false, writeDelayMs: 0 })
		const provider = new DiffViewProvider(task.cwd, task)
		task.diffViewProvider = provider
		const callbacks = createCallbacks()
		const patch = `*** Begin Patch
*** Update File: source.txt
*** Move to: moved.txt
@@
-old
+new
*** End Patch`

		await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

		expect(mockedFs.writeFile).toHaveBeenCalledWith(expect.stringContaining("moved.txt"), "new\n", {
			encoding: "utf-8",
			flag: "wx",
		})
		expect(mockedFs.unlink).toHaveBeenCalledWith(expect.stringContaining("source.txt"))
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})

	it("removes the source of a move before waiting for diagnostics", async () => {
		const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
		mockedFs.readFile.mockImplementation(async (filePath) => {
			if (path.basename(String(filePath)) === "moved.txt") throw missing
			return "old\n"
		})
		const task = createTask(() => true, { diagnosticsEnabled: true, writeDelayMs: 1000 })
		task.diffViewProvider = new DiffViewProvider(task.cwd, task)
		const callbacks = createCallbacks()
		const moved = vscode.Uri.file(path.resolve(task.cwd, "moved.txt"))
		const problem = {
			range: new vscode.Range(0, 0, 0, 1),
			message: "Diagnostic after source removal",
			severity: vscode.DiagnosticSeverity.Error,
		} satisfies vscode.Diagnostic
		vi.mocked(vscode.languages.getDiagnostics).mockImplementation(() =>
			mockedFs.unlink.mock.calls.length > 0 ? [[moved, [problem]]] : [],
		)
		const patch =
			"*** Begin Patch\n*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-old\n+new\n*** End Patch"

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
		try {
			const startedAt = performance.now()
			let removedAfterMs: number | undefined
			mockedFs.unlink.mockImplementationOnce(async () => {
				removedAfterMs = performance.now() - startedAt
			})
			const result = new ApplyPatchTool()
				.execute({ patch }, task, callbacks)
				.then(() => performance.now() - startedAt)
			await vi.advanceTimersByTimeAsync(1000)

			expect(await result).toBe(1000)
			expect(removedAfterMs).toBe(0)
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "success" })
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).problems).toContain(problem.message)
		} finally {
			vi.useRealTimers()
		}
	})

	it.each(
		[false, undefined].flatMap((legacySetting) =>
			["source.txt", "moved.txt"].flatMap((heldPath) =>
				["source.txt", "moved.txt"].map((deniedPath) => ({ legacySetting, heldPath, deniedPath })),
			),
		),
	)(
		"writes no move destination when $deniedPath is ignored during held $heldPath validation (legacy setting: $legacySetting)",
		async ({ legacySetting, heldPath, deniedPath }) => {
			const files = new Map([["source.txt", "old\n"]])
			let signalEntered!: () => void
			let release!: () => void
			const entered = new Promise<void>((resolve) => (signalEntered = resolve))
			const resumed = new Promise<void>((resolve) => (release = resolve))
			let approved = false
			let held = false
			mockedFs.readFile.mockImplementation(async (filePath) => {
				const name = path.basename(String(filePath))
				if (approved && !held && name === heldPath) {
					held = true
					signalEntered()
					await resumed
				}
				const content = files.get(name)
				if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" })
				return content
			})
			mockedFs.writeFile.mockImplementation(async (filePath, content) => {
				files.set(path.basename(String(filePath)), String(content))
			})
			mockedFs.unlink.mockImplementation(async (filePath) => {
				files.delete(path.basename(String(filePath)))
			})
			const task = createTask(() => true, legacyWriteSettings(legacySetting, false))
			const provider = new DiffViewProvider(task.cwd, task)
			task.diffViewProvider = provider
			const callbacks = createCallbacks()
			callbacks.askApproval.mockImplementation(async () => {
				approved = true
				return true
			})
			const execution = new ApplyPatchTool().execute(
				{
					patch: "*** Begin Patch\n*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-old\n+new\n*** End Patch",
				},
				task,
				callbacks,
			)
			await Promise.race([
				entered,
				execution.then(() => {
					throw new Error("Move finished before reaching held validation")
				}),
			])
			expect(mockedFs.writeFile).not.toHaveBeenCalled()
			vi.mocked(task.alphaIgnoreController!.validateAccess).mockImplementation(
				(filePath) => filePath !== deniedPath,
			)
			release()
			await execution

			expect(files.get("source.txt")).toBe("old\n")
			expect(files.has("moved.txt")).toBe(false)
			expect(mockedFs.writeFile).not.toHaveBeenCalled()
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(task.didEditFile).toBe(false)
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
				{ path: "source.txt", status: "error", reason: expect.stringContaining(".alphaignore") },
			])
		},
	)

	it.each([false, undefined])(
		"reports a committed destination when source cleanup fails (legacy setting: %s)",
		async (legacySetting) => {
			mockedFs.unlink.mockRejectedValueOnce(new Error("locked"))
			const task = createTask(() => true, legacyWriteSettings(legacySetting))
			const callbacks = createCallbacks()
			const patch = `*** Begin Patch
*** Update File: source.txt
*** Move to: moved.txt
@@
-old
+new
*** End Patch`

			await new ApplyPatchTool().execute({ patch }, task, callbacks as any)

			expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
			expect(callbacks.pushToolResult.mock.calls[0][0]).toContain("failed to remove original")
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
				{ path: "source.txt", movePath: "moved.txt", status: "applied" },
			])
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
			expect(task.didEditFile).toBe(true)
			expect(task.fileContextTracker.trackFileContext).toHaveBeenCalledOnce()
			expect(task.recordToolError).toHaveBeenCalledWith("apply_patch")
			expect(task.recordToolUsage).not.toHaveBeenCalled()
			expect(task.processQueuedMessages).toHaveBeenCalledOnce()
		},
	)

	it.each([
		{ legacySetting: undefined, cancelAt: "destination save" },
		{ legacySetting: false, cancelAt: "destination save" },
		{ legacySetting: undefined, cancelAt: "source validation" },
		{ legacySetting: false, cancelAt: "source validation" },
	])(
		"preserves a committed move destination on cancellation ($cancelAt, legacy setting: $legacySetting)",
		async ({ legacySetting, cancelAt }) => {
			const files = new Map([["source.txt", "old\n"]])
			mockedFs.readFile.mockImplementation(async (filePath) => {
				const content = files.get(path.basename(String(filePath)))
				if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" })
				return content
			})
			const controller = new AbortController()
			const task = createTask(() => true, legacyWriteSettings(legacySetting))
			const saveDestination = async () => {
				files.set("moved.txt", "new\n")
				if (cancelAt === "destination save") controller.abort()
				return { newProblemsMessage: undefined, userEdits: undefined, finalContent: "new\n" }
			}
			vi.mocked(task.diffViewProvider.saveDirectly).mockImplementation(saveDestination)
			const validateSource = vi.mocked(task.diffViewProvider.assertExpectedFileState).getMockImplementation()
			if (!validateSource) throw new Error("Missing file-state validation fixture")
			vi.mocked(task.diffViewProvider.assertExpectedFileState).mockImplementation(async (...args) => {
				await validateSource(...args)
				if (cancelAt === "source validation" && args[1] === "source.txt" && files.has("moved.txt")) {
					controller.abort()
				}
			})
			const callbacks = { ...createCallbacks(), signal: controller.signal }
			const patch =
				"*** Begin Patch\n*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-old\n+new\n*** End Patch"

			await new ApplyPatchTool().execute({ patch }, task, callbacks)

			expect(files.get("moved.txt")).toBe("new\n")
			expect(files.get("source.txt")).toBe("old\n")
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(task.didEditFile).toBe(true)
			expect(task.fileContextTracker.trackFileContext).toHaveBeenCalledOnce()
			expect(task.fileContextTracker.trackFileContext).toHaveBeenCalledWith("moved.txt", "alpha_edited")
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "cancelled" })
			expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
				{
					path: "source.txt",
					movePath: "moved.txt",
					status: "applied",
					reason: expect.stringMatching(/Changes saved.*cancelled.*source was preserved/),
				},
			])
			expect(task.recordToolUsage).not.toHaveBeenCalled()
		},
	)

	it.each([
		{ legacySetting: undefined, revokeAt: "destination save", policy: "ignored" },
		{ legacySetting: false, revokeAt: "destination save", policy: "ignored" },
		{ legacySetting: undefined, revokeAt: "source validation", policy: "ignored" },
		{ legacySetting: false, revokeAt: "source validation", policy: "ignored" },
		{ legacySetting: undefined, revokeAt: "source validation", policy: "protected" },
	])(
		"preserves a newly $policy move source after $revokeAt (legacy setting: $legacySetting)",
		async ({ legacySetting, revokeAt, policy }) => {
			const files = new Map([["source.txt", "old\n"]])
			mockedFs.readFile.mockImplementation(async (filePath) => {
				const content = files.get(path.basename(String(filePath)))
				if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" })
				return content
			})
			mockedFs.unlink.mockImplementation(async (filePath) => {
				files.delete(path.basename(String(filePath)))
			})
			const task = createTask(() => true, legacyWriteSettings(legacySetting))
			const revokeSourceAccess = () => {
				if (policy === "protected") {
					vi.mocked(task.alphaProtectedController!.isWriteProtected).mockImplementation(
						(filePath) => filePath === "source.txt",
					)
				} else {
					vi.mocked(task.alphaIgnoreController!.validateAccess).mockImplementation(
						(filePath) => filePath !== "source.txt",
					)
				}
			}
			const saveDestination = async () => {
				files.set("moved.txt", "new\n")
				if (revokeAt === "destination save") revokeSourceAccess()
				return { newProblemsMessage: undefined, userEdits: undefined, finalContent: "new\n" }
			}
			vi.mocked(task.diffViewProvider.saveDirectly).mockImplementation(saveDestination)
			const validateSource = vi.mocked(task.diffViewProvider.assertExpectedFileState).getMockImplementation()
			if (!validateSource) throw new Error("Missing file-state validation fixture")
			vi.mocked(task.diffViewProvider.assertExpectedFileState).mockImplementation(async (...args) => {
				await validateSource(...args)
				if (revokeAt === "source validation" && args[1] === "source.txt" && files.has("moved.txt")) {
					revokeSourceAccess()
				}
			})
			const callbacks = createCallbacks()
			const patch =
				"*** Begin Patch\n*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-old\n+new\n*** End Patch"

			await new ApplyPatchTool().execute({ patch }, task, callbacks)

			expect(files.get("source.txt")).toBe("old\n")
			expect(files.get("moved.txt")).toBe("new\n")
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(task.didEditFile).toBe(true)
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
			expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
				{
					path: "source.txt",
					status: "applied",
					reason: expect.stringContaining(
						policy === "protected" ? "Write protection changed" : ".alphaignore",
					),
				},
			])
		},
	)

	it.each([false, undefined])(
		"reports a committed destination when the source changes (legacy setting: %s)",
		async (legacySetting) => {
			let sourceContent = "old\n"
			mockedFs.readFile.mockImplementation(async (filePath) => {
				if (String(filePath).endsWith("moved.txt")) {
					throw Object.assign(new Error("missing"), { code: "ENOENT" })
				}
				return sourceContent
			})
			const task = createTask(() => true, legacyWriteSettings(legacySetting))
			const saveDestination = async () => {
				sourceContent = "user edit after destination save\n"
				return { newProblemsMessage: undefined, userEdits: undefined, finalContent: "new\n" }
			}
			vi.mocked(task.diffViewProvider.saveDirectly).mockImplementation(saveDestination)
			const callbacks = createCallbacks()
			const patch =
				"*** Begin Patch\n*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-old\n+new\n*** End Patch"

			await new ApplyPatchTool().execute({ patch }, task, callbacks)

			expect(sourceContent).toBe("user edit after destination save\n")
			expect(mockedFs.unlink).not.toHaveBeenCalled()
			expect(task.didEditFile).toBe(true)
			expect(task.fileContextTracker.trackFileContext).toHaveBeenCalledOnce()
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
			expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
			expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
				{
					path: "source.txt",
					movePath: "moved.txt",
					status: "applied",
					reason: expect.stringMatching(/Changes saved.*source.*changed.*source was preserved/),
				},
			])
			expect(task.recordToolUsage).not.toHaveBeenCalled()
		},
	)
})

describe("ApplyPatchTool deletion protection", () => {
	let realFs: typeof fs
	let directory: string
	let target: string
	let task: Task
	let callbacks: ReturnType<typeof createCallbacks>
	const patch = "*** Begin Patch\n*** Delete File: target.txt\n*** End Patch"

	beforeAll(async () => {
		realFs = await vi.importActual<typeof fs>("fs/promises")
		const removal = await vi.importActual<typeof import("../conditionalFileRemoval")>("../conditionalFileRemoval")
		vi.mocked(removeApprovedFile).mockImplementation(removal.removeApprovedFile)
	})

	beforeEach(async () => {
		vi.clearAllMocks()
		mockedFs.readFile.mockImplementation(realFs.readFile)
		mockedFs.stat.mockImplementation(realFs.stat)
		mockedFs.realpath.mockImplementation(realFs.realpath)
		mockedFs.unlink.mockImplementation(realFs.unlink)
		mockedFs.mkdtemp.mockImplementation(realFs.mkdtemp)
		mockedFs.rename.mockImplementation(realFs.rename)
		mockedFs.link.mockImplementation(realFs.link)
		mockedFs.rmdir.mockImplementation(realFs.rmdir)
		mockedFs.lstat.mockImplementation(realFs.lstat)
		mockedFileExists.mockImplementation(async (filePath) => {
			try {
				await realFs.access(filePath)
				return true
			} catch {
				return false
			}
		})
		directory = await realFs.mkdtemp(path.join(os.tmpdir(), "alpha-delete-"))
		target = path.join(directory, "target.txt")
		await realFs.writeFile(target, "approved content\n")
		;(vscode.workspace as any).textDocuments = []
		Object.assign(vscode.languages, { getDiagnostics: vi.fn(() => []) })
		task = Object.assign(createTask(), { cwd: directory })
		task.diffViewProvider = new DiffViewProvider(directory, task)
		vi.spyOn(task.diffViewProvider, "reset").mockResolvedValue(undefined)
		callbacks = createCallbacks()
		callbacks.setResultMetadata = vi.fn()
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		;(vscode.workspace as any).textDocuments = []
		if (
			path.dirname(directory) !== path.resolve(os.tmpdir()) ||
			!path.basename(directory).startsWith("alpha-delete-")
		) {
			throw new Error("Unexpected deletion fixture path")
		}
		await realFs.rm(directory, { recursive: true, force: true })
	})

	async function waitForApproval(patchText = patch) {
		let signalEntered!: () => void
		let decide!: (approved: boolean) => void
		const entered = new Promise<void>((resolve) => (signalEntered = resolve))
		const decision = new Promise<boolean>((resolve) => (decide = resolve))
		callbacks.askApproval.mockImplementation(() => {
			signalEntered()
			return decision
		})
		const execution = new ApplyPatchTool().execute({ patch: patchText }, task, callbacks)
		await Promise.race([
			entered,
			execution.then(() => {
				throw new Error("Deletion finished before reaching approval")
			}),
		])
		return async (approved = true) => {
			decide(approved)
			await execution
		}
	}

	function expectNoDeletion() {
		expect(mockedFs.unlink).not.toHaveBeenCalled()
		expect(task.didEditFile).toBe(false)
		expect(task.recordToolUsage).not.toHaveBeenCalled()
		expect(task.processQueuedMessages).not.toHaveBeenCalled()
		expect(JSON.stringify(callbacks.pushToolResult.mock.calls)).not.toContain("Successfully deleted")
	}

	function dirtyDocument() {
		const document = {
			uri: { scheme: "file", fsPath: target },
			isDirty: true,
			getText: vi.fn(() => "unsaved user content\n"),
			save: vi.fn(),
		}
		;(vscode.workspace as any).textDocuments = [document]
		return document
	}

	it.each([
		{ collision: "later source", firstMove: "nested/../target.txt", secondMove: "" },
		{ collision: "earlier source", firstMove: "", secondMove: "nested/../first.txt" },
		{ collision: "shared destination", firstMove: "out.txt", secondMove: "nested/../out.txt" },
	])("rejects a move overlapping a $collision before changing either file", async ({ firstMove, secondMove }) => {
		const first = path.join(directory, "first.txt")
		await realFs.writeFile(first, "first\n")
		mockedFs.writeFile.mockImplementation(realFs.writeFile)
		const patch = [
			"*** Begin Patch",
			"*** Update File: first.txt",
			...(firstMove ? [`*** Move to: ${firstMove}`] : []),
			"@@",
			"-first",
			"+updated first",
			"*** Update File: target.txt",
			...(secondMove ? [`*** Move to: ${secondMove}`] : []),
			"@@",
			"-approved content",
			"+updated target",
			"*** End Patch",
		].join("\n")

		await new ApplyPatchTool().execute({ patch }, task, callbacks)

		expect((await realFs.readdir(directory)).sort()).toEqual(["first.txt", "target.txt"])
		expect(await realFs.readFile(first, "utf8")).toBe("first\n")
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.handleError).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ message: expect.stringContaining("Multiple operations target") }),
		)
	})

	it.each(["existing file", "new destination"] as const)(
		"preserves an %s addressed twice through a directory alias",
		async (targetKind) => {
			const folder = path.join(directory, "folder")
			await realFs.mkdir(folder)
			await realFs.symlink(
				folder,
				path.join(directory, "alias"),
				process.platform === "win32" ? "junction" : "dir",
			)
			const file = path.join(folder, "document.txt")
			mockedFs.writeFile.mockImplementation(realFs.writeFile)
			let operations: string
			if (targetKind === "existing file") {
				await realFs.writeFile(file, "original\n")
				operations = "*** Update File: folder/document.txt\n*** Move to: alias/document.txt\n@@\n original"
			} else {
				operations =
					"*** Update File: target.txt\n*** Move to: alias/document.txt\n@@\n approved content\n*** Add File: folder/document.txt\n+new"
			}
			await new ApplyPatchTool().execute(
				{ patch: `*** Begin Patch\n${operations}\n*** End Patch` },
				task,
				callbacks,
			)

			if (targetKind === "existing file") expect(await realFs.readFile(file, "utf8")).toBe("original\n")
			else await expect(realFs.access(file)).rejects.toMatchObject({ code: "ENOENT" })
			expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
			expect(callbacks.askApproval).not.toHaveBeenCalled()
			expect(mockedFs.unlink).not.toHaveBeenCalled()
		},
	)

	it.each([
		["parent first", "*** Add File: out\n+file\n*** Add File: out/nested/child.txt\n+child"],
		["child first", "*** Add File: out/child.txt\n+child\n*** Add File: out\n+file"],
		[
			"move destination",
			"*** Update File: target.txt\n*** Move to: out\n@@\n approved content\n*** Add File: out/child.txt\n+child",
		],
	])("rejects a file required as a directory before approval (%s)", async (_, operations) => {
		await new ApplyPatchTool().execute({ patch: `*** Begin Patch\n${operations}\n*** End Patch` }, task, callbacks)

		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.handleError).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ message: expect.stringContaining("'out' to be both a file and a directory") }),
		)
		expect(mockedFs.writeFile).not.toHaveBeenCalled()
		expect(mockedFs.rename).not.toHaveBeenCalled()
		expect(await realFs.readdir(directory)).toEqual(["target.txt"])
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
	})

	it("rejects separate hunks for hard links to the same file", async () => {
		const alias = path.join(directory, "second-name.txt")
		await realFs.link(target, alias)
		const patch =
			"*** Begin Patch\n*** Update File: second-name.txt\n@@\n-approved content\n+changed\n*** Delete File: target.txt\n*** End Patch"
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.handleError).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ message: expect.stringContaining("Multiple operations target") }),
		)
		expect(await realFs.readFile(alias, "utf8")).toBe("approved content\n")
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
	})

	it("rejects a missing destination under a dangling directory link before saving earlier changes", async () => {
		const missing = path.join(directory, "missing")
		await realFs.symlink(missing, path.join(directory, "alias"), process.platform === "win32" ? "junction" : "dir")
		const patch =
			"*** Begin Patch\n*** Update File: target.txt\n@@\n-approved content\n+changed\n*** Add File: alias/new.txt\n+new\n*** End Patch"
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
		expect(callbacks.handleError).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ message: expect.stringContaining("unresolved path") }),
		)
	})

	it("preserves committed CRLF/BOM bytes and an external edit to file two through the real save guard", async () => {
		const first = path.join(directory, "first.txt")
		const third = path.join(directory, "third.txt")
		await realFs.writeFile(first, "\uFEFFold\r\nkeep")
		await realFs.writeFile(target, "old\n")
		await realFs.writeFile(third, "old\n")
		mockedFs.writeFile.mockImplementation(realFs.writeFile)
		callbacks.askApproval.mockImplementationOnce(async () => {
			await realFs.writeFile(target, "user edit during approval\n")
			return true
		})
		await new ApplyPatchTool().execute(
			{
				patch: "*** Begin Patch\n*** Update File: first.txt\n@@\n-old\n+$& $$ $'\n*** Update File: target.txt\n@@\n-old\n+new\n*** Update File: third.txt\n@@\n-old\n+new\n*** End Patch",
			},
			task,
			callbacks,
		)
		expect(await realFs.readFile(first)).toEqual(Buffer.from("\uFEFF$& $$ $'\r\nkeep"))
		expect(await realFs.readFile(target, "utf8")).toBe("user edit during approval\n")
		expect(await realFs.readFile(third, "utf8")).toBe("old\n")
		expect(mockedFs.writeFile).toHaveBeenCalledOnce()
		expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
		expect(JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files).toMatchObject([
			{ path: "first.txt", status: "applied" },
			{
				path: "target.txt",
				status: "error",
				reason: expect.stringContaining("changed while approval was pending"),
			},
			{ path: "third.txt", status: "skipped", reason: expect.stringContaining("target.txt") },
		])
	})

	it.each(["delete", "move"] as const)(
		"preserves an editor replacement at the %s removal boundary",
		async (operation) => {
			mockedFs.writeFile.mockImplementation(realFs.writeFile)
			const save = path.join(directory, "save.tmp")
			await realFs.writeFile(save, "newer editor save\n")
			const replaceBeforeRemoval = async (source: Parameters<typeof fs.unlink>[0]) => {
				if (String(source) === target) await realFs.rename(save, target)
			}
			mockedFs.unlink.mockImplementation(async (source) => {
				await replaceBeforeRemoval(source)
				await realFs.unlink(source)
			})
			mockedFs.rename.mockImplementation(async (source, destination) => {
				await replaceBeforeRemoval(source)
				await realFs.rename(source, destination)
			})
			const operationPatch =
				operation === "delete"
					? patch
					: "*** Begin Patch\n*** Update File: target.txt\n*** Move to: moved.txt\n@@\n-approved content\n+moved\n*** End Patch"
			await new ApplyPatchTool().execute({ patch: operationPatch }, task, callbacks)
			expect(await realFs.readFile(target, "utf8")).toBe("newer editor save\n")
			if (operation === "move")
				expect(await realFs.readFile(path.join(directory, "moved.txt"), "utf8")).toBe("moved\n")
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
			expect(task.didEditFile).toBe(operation === "move")
		},
	)

	it("deletes an unchanged file only after approval and preserves the protected approval flag", async () => {
		vi.mocked(task.alphaProtectedController!.isWriteProtected).mockReturnValue(true)
		const approve = await waitForApproval()
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
		expect(mockedFs.unlink).not.toHaveBeenCalled()
		expect(callbacks.askApproval).toHaveBeenCalledWith("tool", expect.any(String), undefined, true)
		await approve()
		await expect(realFs.access(target)).rejects.toMatchObject({ code: "ENOENT" })
		expect(callbacks.pushToolResult).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("Successfully deleted target.txt"),
		)
		expect(task.didEditFile).toBe(true)
		expect(task.recordToolUsage).toHaveBeenCalledExactlyOnceWith("apply_patch")
	})

	it("leaves an editor save installed after capture at the original path", async () => {
		mockedFs.rename.mockImplementation(async (source, destination) => {
			await realFs.rename(source, destination)
			if (String(source) === target) await realFs.writeFile(target, "later save\n")
		})
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expect(await realFs.readFile(target, "utf8")).toBe("later save\n")
		expect(await realFs.readdir(directory)).toEqual(["target.txt"])
		expect(task.didEditFile).toBe(true)
	})

	it.runIf(process.platform === "win32")("preserves a replacement junction when it cannot be restored", async () => {
		const alternate = path.join(directory, "alternate")
		await realFs.mkdir(alternate)
		let captured: string | undefined
		mockedFs.rename.mockImplementation(async (source, destination) => {
			if (String(source) === target) {
				await realFs.unlink(target)
				await realFs.symlink(alternate, target, "junction")
				captured = String(destination)
			}
			await realFs.rename(source, destination)
		})
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expect(captured).toBeDefined()
		expect((await realFs.lstat(captured!)).isSymbolicLink()).toBe(true)
		expect(await realFs.realpath(captured!)).toBe(await realFs.realpath(alternate))
		expect(mockedFs.link).not.toHaveBeenCalled()
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
	})

	it.each([false, true])(
		"restores cancellation after capture without replacing a newer file (recreated: %s)",
		async (recreated) => {
			const controller = new AbortController()
			callbacks.signal = controller.signal
			let capturedPath: string | undefined
			mockedFs.rename.mockImplementation(async (source, destination) => {
				await realFs.rename(source, destination)
				if (String(source) !== target) return
				capturedPath = String(destination)
				if (recreated) await realFs.writeFile(target, "another editor save\n")
				controller.abort()
			})
			await new ApplyPatchTool().execute({ patch }, task, callbacks)
			expect(capturedPath).toBeDefined()
			expect(task.didEditFile).toBe(false)
			if (recreated) {
				expect(await realFs.readFile(target, "utf8")).toBe("another editor save\n")
				expect(await realFs.readFile(capturedPath!, "utf8")).toBe("approved content\n")
				expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
				const [result] = JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files
				expect(JSON.parse(result.reason).error).toContain(capturedPath)
			} else {
				expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
				expect(await realFs.readdir(directory)).toEqual(["target.txt"])
				expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "cancelled" })
			}
		},
	)

	it.each(["delete", "move"])(
		"retains the %s recovery path when task abort prevents notification",
		async (operation) => {
			const isMove = operation === "move"
			const movePatch = [
				"*** Begin Patch",
				"*** Update File: target.txt",
				"*** Move to: moved.txt",
				"@@",
				"-approved content",
				"+new",
				"*** Add File: later.txt",
				"+later",
				"*** End Patch",
			].join("\n")
			let capturedPath = ""
			mockedFs.writeFile.mockImplementation(realFs.writeFile)
			mockedFs.rename.mockImplementation(async (source, destination) => {
				await realFs.rename(source, destination)
				if (String(source) !== target) return
				capturedPath = String(destination)
				await realFs.writeFile(target, "another editor save\n")
				task.abort = true
			})
			vi.mocked(task.say).mockRejectedValue(new Error("[Task#say] task aborted"))

			await new ApplyPatchTool().execute({ patch: isMove ? movePatch : patch }, task, callbacks)

			expect(await realFs.readFile(target, "utf8")).toBe("another editor save\n")
			expect(await realFs.readFile(capturedPath, "utf8")).toBe("approved content\n")
			if (isMove) expect(await realFs.readFile(path.join(directory, "moved.txt"), "utf8")).toBe("new\n")
			expect(callbacks.pushToolResult).toHaveBeenCalledOnce()
			const [result, later] = JSON.parse(callbacks.pushToolResult.mock.calls[0][0]).files
			expect(result.reason).toContain(JSON.stringify(capturedPath).slice(1, -1))
			expect(result.status).toBe(isMove ? "applied" : "error")
			if (isMove) expect(later).toMatchObject({ path: "later.txt", status: "skipped" })
			expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
		},
	)

	it("preserves a file ignored while deletion approval is pending", async () => {
		const approve = await waitForApproval()
		vi.mocked(task.alphaIgnoreController!.validateAccess).mockReturnValue(false)
		await approve()

		expectNoDeletion()
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining(".alphaignore"))
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
	})

	it.each(["ignored", "protected"])(
		"preserves a file made %s during the final deletion validation",
		async (policy) => {
			const approve = await waitForApproval()
			mockedFs.lstat.mockImplementationOnce(async (...args: Parameters<typeof fs.lstat>) => {
				const stat = await realFs.lstat(...args)
				if (policy === "protected") {
					vi.mocked(task.alphaProtectedController!.isWriteProtected).mockReturnValue(true)
				} else {
					vi.mocked(task.alphaIgnoreController!.validateAccess).mockReturnValue(false)
				}
				return stat
			})
			await approve()

			expectNoDeletion()
			expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
			expect(callbacks.pushToolResult).toHaveBeenCalledWith(
				expect.stringContaining(policy === "protected" ? "Write protection changed" : ".alphaignore"),
			)
		},
	)

	it("reports a missing file without requesting approval", async () => {
		await realFs.unlink(target)
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expectNoDeletion()
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("ENOENT"))
	})

	it("preserves disk edits made while approval is pending and stops the rest of the patch", async () => {
		const later = path.join(directory, "later.txt")
		await realFs.writeFile(later, "later content\n")
		const approve = await waitForApproval(
			patch.replace("*** End Patch", "*** Delete File: later.txt\n*** End Patch"),
		)
		await realFs.writeFile(target, "user changed the file\n")
		await approve()
		expectNoDeletion()
		expect(await realFs.readFile(target, "utf8")).toBe("user changed the file\n")
		expect(await realFs.readFile(later, "utf8")).toBe("later content\n")
		expect(callbacks.askApproval).toHaveBeenCalledOnce()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("changed while approval was pending"),
		)
		expect(task.recordToolError).toHaveBeenCalledWith("apply_patch")
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
	})

	it("reports an external deletion during approval as a conflict", async () => {
		const approve = await waitForApproval()
		await realFs.unlink(target)
		await approve()
		expectNoDeletion()
		await expect(realFs.access(target)).rejects.toMatchObject({ code: "ENOENT" })
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("deleted while approval was pending"),
		)
	})

	it("preserves a later target edited while the first deletion awaits approval", async () => {
		const first = path.join(directory, "first.txt")
		await realFs.writeFile(first, "first content\n")
		const approve = await waitForApproval(
			patch.replace("*** Begin Patch", "*** Begin Patch\n*** Delete File: first.txt"),
		)
		await realFs.writeFile(target, "user edited the later target\n")
		await approve()
		await expect(realFs.access(first)).rejects.toMatchObject({ code: "ENOENT" })
		expect(await realFs.readFile(target, "utf8")).toBe("user edited the later target\n")
		expect(callbacks.askApproval).toHaveBeenCalledOnce()
		expect(callbacks.pushToolResult).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("changed while approval was pending"),
		)
		expect(JSON.stringify(callbacks.pushToolResult.mock.calls)).not.toContain("Successfully deleted target.txt")
		expect(task.recordToolUsage).not.toHaveBeenCalled()
	})

	it("publishes a multi-file deletion conflict as an error receipt through the scheduler", async () => {
		const first = path.join(directory, "first.txt")
		await realFs.writeFile(first, "first content\n")
		const published: unknown[] = []
		Object.assign(task, {
			abort: false,
			taskId: "deletion-receipt",
			userMessageContent: [],
			ask: vi.fn(async () => {
				await realFs.writeFile(target, "user edited during first approval\n")
				return { response: "yesButtonClicked" }
			}),
			pushToolResultToUserContent: (result: unknown) => {
				published.push(result)
				return true
			},
		})
		const registry = new ToolRegistry({ includeBuiltIns: false })
		registry.register({
			name: "apply_patch",
			aliases: [],
			schema: {
				type: "function",
				function: {
					name: "apply_patch",
					description: "Apply a patch",
					parameters: { type: "object", properties: { patch: { type: "string" } } },
				},
			},
			capabilities: { concurrency: "serial", sideEffects: "task", controlFlow: false, requiresApproval: true },
			execute: async ({ task: executionTask, call, callbacks: executionCallbacks }) => {
				await new ApplyPatchTool().execute(
					call.nativeArgs as { patch: string },
					executionTask,
					executionCallbacks,
				)
			},
		})
		const call = {
			type: "tool_call" as const,
			id: "delete-two-files",
			name: "apply_patch",
			arguments: { patch: patch.replace("*** Begin Patch", "*** Begin Patch\n*** Delete File: first.txt") },
		}
		const outcome = await new ToolScheduler({ task, registry, mode: "code", validateCall: () => {} }).run({
			items: [call],
			text: "",
			reasoning: "",
			toolCalls: [call],
		})
		await expect(realFs.access(first)).rejects.toMatchObject({ code: "ENOENT" })
		expect(await realFs.readFile(target, "utf8")).toBe("user edited during first approval\n")
		expect(outcome.results[0].status).toBe("error")
		expect(published).toEqual([
			expect.objectContaining({ type: "tool_result", tool_use_id: call.id, is_error: true }),
		])
	})

	it.each(["replacement content\n", "approved content\n"])(
		"preserves a replacement file during approval with contents %j",
		async (content) => {
			const replacement = path.join(directory, "replacement.txt")
			await realFs.writeFile(replacement, content)
			const approve = await waitForApproval()
			await realFs.unlink(target)
			await realFs.rename(replacement, target)
			await approve()
			expectNoDeletion()
			expect(await realFs.readFile(target, "utf8")).toBe(content)
			expect(task.recordToolError).toHaveBeenCalledWith("apply_patch")
		},
	)

	it("rejects an existing dirty editor without saving or requesting approval", async () => {
		const document = dirtyDocument()
		await new ApplyPatchTool().execute({ patch }, task, callbacks)
		expectNoDeletion()
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(document.save).not.toHaveBeenCalled()
		expect(document.getText()).toBe("unsaved user content\n")
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
	})

	it("preserves a buffer made dirty while approval is pending", async () => {
		const approve = await waitForApproval()
		const document = dirtyDocument()
		await approve()
		expectNoDeletion()
		expect(document.save).not.toHaveBeenCalled()
		expect(document.isDirty).toBe(true)
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("unsaved changes"))
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
	})

	it.each(["dirty editor", "cancellation"])("rechecks %s after the final filesystem await", async (change) => {
		const controller = new AbortController()
		callbacks.signal = controller.signal
		const approve = await waitForApproval()
		let validationFinished = false
		mockedFs.lstat.mockImplementationOnce(async (...args: Parameters<typeof fs.lstat>) => {
			const stat = await realFs.lstat(...args)
			if (change === "dirty editor") dirtyDocument()
			else controller.abort()
			validationFinished = true
			return stat
		})
		await approve()
		expect(validationFinished).toBe(true)
		expectNoDeletion()
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
	})

	it("reports an unlink failure without marking the patch successful", async () => {
		const approve = await waitForApproval()
		mockedFs.unlink.mockRejectedValueOnce(Object.assign(new Error("file is locked"), { code: "EPERM" }))
		await approve()
		expect(await realFs.readdir(directory)).toEqual(["target.txt"])
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
		expect(task.didEditFile).toBe(false)
		expect(task.recordToolUsage).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("file is locked"))
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "error" })
	})

	it("preserves edits when the user denies deletion", async () => {
		const approve = await waitForApproval()
		await realFs.writeFile(target, "user content after denial\n")
		const document = dirtyDocument()
		await approve(false)
		expectNoDeletion()
		expect(document.save).not.toHaveBeenCalled()
		expect(await realFs.readFile(target, "utf8")).toBe("user content after denial\n")
		expect(task.didRejectTool).toBe(true)
		expect(callbacks.pushToolResult).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("Delete operation was rejected by the user."),
		)
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "denied" })
	})

	it.each(["signal", "task"])("preserves the file when %s cancellation arrives during approval", async (kind) => {
		const controller = new AbortController()
		callbacks.signal = controller.signal
		const approve = await waitForApproval()
		if (kind === "signal") controller.abort()
		else task.abort = true
		await approve()
		expectNoDeletion()
		expect(await realFs.readFile(target, "utf8")).toBe("approved content\n")
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "cancelled" })
		expect(callbacks.pushToolResult).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("Delete operation was cancelled."),
		)
		expect(task.recordToolError).not.toHaveBeenCalled()
	})
})
