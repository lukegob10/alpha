import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import * as vscode from "vscode"

import type { NavigateCodeParams } from "@alpha-code/types"
import { t } from "../../../i18n"
import type { Task } from "../../task/Task"
import { navigateCodeTool } from "../NavigateCodeTool"

vi.mock("vscode", async (load) => ({
	...(await load<typeof vscode>()),
	Position: class {
		constructor(
			readonly line: number,
			readonly character: number,
		) {}
		isEqual(other: vscode.Position) {
			return this.line === other.line && this.character === other.character
		}
	},
	Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
	workspace: { openTextDocument: vi.fn() },
	commands: { executeCommand: vi.fn() },
}))

const openDocument = vi.mocked(vscode.workspace.openTextDocument)
const provider = vi.mocked(vscode.commands.executeCommand)
const approval = vi.fn(async () => true)
const result = vi.fn()
const metadata = vi.fn()
let temp: string
let cwd: string
let task: Task
let documentState: { version: number; isClosed: boolean }
const args: NavigateCodeParams = { operation: "definition", path: "input.ts", line: 2, column: 5 }
const callbacks = { askApproval: approval, pushToolResult: result, setResultMetadata: metadata, handleError: vi.fn() }

function location(file: string, line = 0, character = 0) {
	return { uri: vscode.Uri.file(file), range: { start: new vscode.Position(line, character) } }
}

beforeEach(async () => {
	vi.resetAllMocks()
	approval.mockResolvedValue(true)
	temp = await realpath(await mkdtemp(path.join(tmpdir(), "alpha-navigate-")))
	cwd = path.join(temp, "workspace")
	await mkdir(cwd)
	await Promise.all(["input.ts", "target.ts", "ignored.ts"].map((file) => writeFile(path.join(cwd, file), "symbol")))
	await writeFile(path.join(temp, "outside.ts"), "outside")
	task = {
		cwd,
		alphaIgnoreController: {
			waitForPolicy: async () => {},
			validateAccess: (file: string) => path.basename(file) !== "ignored.ts",
		},
	} as Task
	documentState = { version: 1, isClosed: false }
	openDocument.mockResolvedValue(
		Object.assign(documentState, {
			uri: vscode.Uri.file(path.join(cwd, "input.ts")),
			validatePosition: (position: vscode.Position) => (position.line < 4 ? position : new vscode.Position(3, 0)),
		}) as vscode.TextDocument,
	)
})
afterEach(async () => rm(temp, { recursive: true, force: true }))

it("rejects an unknown operation from a native call before approval or provider dispatch", async () => {
	await navigateCodeTool.handle(
		task,
		{
			type: "tool_use",
			id: "invalid-navigation",
			name: "navigate_code",
			params: {},
			partial: false,
			nativeArgs: JSON.parse('{"operation":"referenes","path":"input.ts","line":2,"column":5}'),
		},
		callbacks,
	)

	expect(approval).not.toHaveBeenCalled()
	expect(openDocument).not.toHaveBeenCalled()
	expect(provider).not.toHaveBeenCalled()
	expect(metadata).toHaveBeenCalledWith({
		status: "error",
		failure: expect.objectContaining({ reason: "invalid_arguments", effectsStarted: "no" }),
	})
	expect(result).toHaveBeenCalledTimes(1)
})

it("projects locations and links into distinct one-based workspace positions in provider order", async () => {
	const target = location(path.join(cwd, "target.ts"), 5, 9)
	const selection = { start: new vscode.Position(6, 2) }
	provider.mockResolvedValue([
		{ targetUri: target.uri, targetRange: target.range, targetSelectionRange: selection },
		target,
		target,
		{ targetUri: target.uri, targetRange: target.range },
		location(path.join(temp, "outside.ts")),
		location(path.join(cwd, "ignored.ts")),
		{ ...target, uri: { scheme: "https" } },
	])
	await navigateCodeTool.execute(args, task, callbacks)
	expect(provider).toHaveBeenCalledWith(
		"vscode.executeDefinitionProvider",
		expect.anything(),
		new vscode.Position(1, 4),
	)
	expect(JSON.parse(result.mock.calls[0][0])).toEqual({
		locations: [
			{ path: "target.ts", line: 7, column: 3 },
			{ path: "target.ts", line: 6, column: 10 },
		],
		truncated: false,
	})
})

it("indicates when the reference provider gives no response", async () => {
	provider.mockResolvedValue(undefined)
	await navigateCodeTool.execute({ ...args, operation: "references" }, task, callbacks)
	expect(provider).toHaveBeenCalledWith("vscode.executeReferenceProvider", expect.anything(), expect.anything())
	expect(JSON.parse(result.mock.calls[0][0])).toEqual({ locations: [], truncated: false, status: "unavailable" })
})

it("filters junction escapes and accepts workspace roots opened through a junction", async () => {
	const alias = path.join(temp, "alias")
	await symlink(cwd, alias, "junction")
	await symlink(temp, path.join(cwd, "parent"), "junction")
	Object.assign(task, { cwd: alias })
	provider.mockResolvedValue([
		location(path.join(cwd, "parent", "outside.ts")),
		location(path.join(cwd, "target.ts")),
		location(path.join(alias, "target.ts")),
	])
	await navigateCodeTool.execute(args, task, callbacks)
	expect(JSON.parse(result.mock.calls[0][0]).locations).toEqual([{ path: "target.ts", line: 1, column: 1 }])
})

it.each(["../outside.ts", "ignored.ts"])("denies a restricted input %s before invoking the host", async (file) => {
	await navigateCodeTool.execute({ ...args, path: file }, task, callbacks)
	expect(metadata).toHaveBeenCalledWith({ status: "denied" })
	expect(approval).not.toHaveBeenCalled()
	expect(openDocument).not.toHaveBeenCalled()
})

it("respects read approval and rejects positions past the end of the document", async () => {
	approval.mockResolvedValueOnce(false)
	await navigateCodeTool.execute(args, task, callbacks)
	expect(metadata).toHaveBeenCalledWith({ status: "denied" })
	expect(openDocument).not.toHaveBeenCalled()
	await navigateCodeTool.execute({ ...args, line: 7 }, task, callbacks)
	expect(metadata).toHaveBeenCalledWith({ status: "error" })
	expect(provider).not.toHaveBeenCalled()
})

it("suppresses results when the source becomes ignored during lookup", async () => {
	provider.mockImplementationOnce(async () => {
		vi.spyOn(task.alphaIgnoreController!, "validateAccess").mockReturnValue(false)
		return [location(path.join(cwd, "target.ts"))]
	})
	await navigateCodeTool.execute(args, task, callbacks)
	expect(metadata).toHaveBeenCalledWith({ status: "denied" })
	expect(result.mock.calls[0][0]).not.toContain("target.ts")
})

it.each(["edited", "closed"] as const)("does not publish locations from a source %s during lookup", async (change) => {
	let resolveLookup!: (locations: ReturnType<typeof location>[]) => void
	let markLookupStarted!: () => void
	const lookupStarted = new Promise<void>((resolve) => (markLookupStarted = resolve))
	provider.mockImplementationOnce(
		() =>
			new Promise<ReturnType<typeof location>[]>((resolve) => {
				resolveLookup = resolve
				markLookupStarted()
			}),
	)

	const running = navigateCodeTool.execute(args, task, callbacks)
	await lookupStarted
	if (change === "edited") documentState.version++
	else documentState.isClosed = true
	resolveLookup([location(path.join(cwd, "target.ts"))])
	await running

	expect(metadata).toHaveBeenCalledWith({ status: "error" })
	expect(result).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(t("tools:navigateCode.stale")))
})

it("cancels pending host work without emitting its late result", async () => {
	const controller = new AbortController()
	let release!: () => void
	provider.mockImplementationOnce(() => {
		controller.abort(new Error("navigation cancelled"))
		return new Promise<void>((resolve) => {
			release = resolve
		})
	})
	await expect(navigateCodeTool.execute(args, task, { ...callbacks, signal: controller.signal })).rejects.toThrow(
		"navigation cancelled",
	)
	release()
	expect(result).not.toHaveBeenCalled()
})

it("bounds processed candidates, returned locations and output characters", async () => {
	const matches = Array.from({ length: 300 }, (_, line) => location(path.join(cwd, "target.ts"), line))
	provider
		.mockResolvedValueOnce(matches)
		.mockResolvedValueOnce(matches)
		.mockResolvedValueOnce(Array(300).fill(matches[0]))
	await navigateCodeTool.execute(args, task, callbacks)
	await navigateCodeTool.execute(args, task, { ...callbacks, getRemainingOutputChars: () => 120 })
	await navigateCodeTool.execute(args, task, callbacks)
	const [full, budgeted, duplicates] = result.mock.calls.map(([value]) => JSON.parse(value))
	expect(full.locations).toHaveLength(50)
	expect(full.truncated && budgeted.truncated && duplicates.truncated).toBe(true)
	expect(result.mock.calls[1][0].length).toBeLessThanOrEqual(120)
	expect(duplicates.locations).toHaveLength(1)
})

it("distinguishes a completed empty provider lookup from errors without leaking provider messages", async () => {
	provider.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("secret diagnostic"))
	await navigateCodeTool.execute(args, task, callbacks)
	expect(JSON.parse(result.mock.calls[0][0])).toEqual({ locations: [], truncated: false, status: "empty" })
	expect(metadata).toHaveBeenLastCalledWith(expect.objectContaining({ status: "success" }))
	await navigateCodeTool.execute(args, task, callbacks)
	expect(metadata).toHaveBeenLastCalledWith({ status: "error" })
	expect(result.mock.calls[1][0]).not.toContain("secret")
})

it("requires a current UTF-16 text anchor before dispatching a dirty position, including implementations", async () => {
	Object.assign(documentState, { isDirty: true, lineAt: () => ({ text: "  🚀symbol()" }) })
	provider.mockResolvedValueOnce([location(path.join(cwd, "target.ts"))])
	await navigateCodeTool.execute(args, task, callbacks)
	expect(metadata).toHaveBeenLastCalledWith({ status: "error" })
	expect(result.mock.calls[0][0]).toContain(t("tools:navigateCode.dirty"))
	await navigateCodeTool.execute({ ...args, expected_text: "old" }, task, callbacks)
	expect(metadata).toHaveBeenLastCalledWith({ status: "error" })
	expect(result.mock.calls[1][0]).toContain(t("tools:navigateCode.stale"))
	expect(provider).not.toHaveBeenCalled()
	await navigateCodeTool.execute({ ...args, operation: "implementation", expected_text: "symbol" }, task, callbacks)
	expect(provider).toHaveBeenCalledExactlyOnceWith(
		"vscode.executeImplementationProvider",
		expect.anything(),
		new vscode.Position(1, 4),
	)
	expect(JSON.parse(result.mock.calls[2][0]).locations).toEqual([{ path: "target.ts", line: 1, column: 1 }])
})

it("returns only scoped workspace symbols and never opens a protected file", async () => {
	const rows = [
		{ name: "private", location: location(path.join(temp, "outside.ts")) },
		{ name: "ignored", location: location(path.join(cwd, "ignored.ts")) },
		{ name: "Owner", location: location(path.join(cwd, "input.ts"), 0, 1) },
	]
	provider.mockResolvedValueOnce(rows)
	await navigateCodeTool.execute({ operation: "workspace_symbols", path: ".", query: "Owner" }, task, callbacks)
	expect(provider).toHaveBeenCalledExactlyOnceWith("vscode.executeWorkspaceSymbolProvider", "Owner")
	expect(openDocument).not.toHaveBeenCalled()
	expect(JSON.parse(result.mock.calls[0][0])).toEqual({
		locations: [{ path: "input.ts", line: 1, column: 2, name: "Owner" }],
		truncated: false,
	})
})

it("filters nested hybrid symbols and previews the enclosing declaration without repeating the provider", async () => {
	const parent = {
		name: "Container",
		selectionRange: { start: new vscode.Position(0, 6) },
		range: { contains: () => true },
		children: [
			{
				name: "run",
				selectionRange: { start: new vscode.Position(1, 2) },
				range: { contains: () => true },
				location: location(path.join(cwd, "input.ts"), 1, 0),
				children: [],
			},
		],
	}
	Object.assign(documentState, {
		isDirty: true,
		lineAt: (index: number) => ({ text: ["class Container {", "  run() {}"][index] }),
	})
	provider.mockResolvedValueOnce([parent])
	await navigateCodeTool.execute(
		{ operation: "document_symbols", path: "input.ts", query: "RUN", preview: true },
		task,
		callbacks,
	)
	expect(provider).toHaveBeenCalledExactlyOnceWith("vscode.executeDocumentSymbolProvider", expect.anything())
	expect(JSON.parse(result.mock.calls[0][0])).toEqual({
		locations: [
			{
				path: "input.ts",
				line: 2,
				column: 3,
				name: "run",
				preview: "run() {}",
				enclosing: "Container",
				signature: "class Container {",
				dirty: true,
			},
		],
		truncated: false,
	})
})

it("bounds hierarchy fan-out and keeps distinct accessible caller declarations", async () => {
	const item = (name: string, file: string) => ({
		name,
		uri: vscode.Uri.file(file),
		selectionRange: { start: new vscode.Position(1, 4) },
	})
	const root = item("root", path.join(cwd, "input.ts"))
	const ignored = item("secret", path.join(cwd, "ignored.ts"))
	const caller = item("caller", path.join(cwd, "target.ts"))
	provider
		.mockResolvedValueOnce([ignored, root, root, root, root])
		.mockResolvedValue([{ from: ignored }, { from: caller }])
	await navigateCodeTool.execute({ ...args, operation: "incoming_calls" }, task, callbacks)
	expect(provider).toHaveBeenCalledTimes(4)
	expect(provider).toHaveBeenNthCalledWith(
		1,
		"vscode.prepareCallHierarchy",
		expect.anything(),
		new vscode.Position(1, 4),
	)
	expect(provider).toHaveBeenNthCalledWith(2, "vscode.provideIncomingCalls", root)
	expect(JSON.parse(result.mock.calls[0][0])).toEqual({
		locations: [{ path: "target.ts", line: 2, column: 5, name: "caller" }],
		truncated: true,
	})
})

it("rechecks every preview document and target before publishing source data", async () => {
	const uri = vscode.Uri.file(path.join(cwd, "target.ts"))
	const target = {
		uri,
		version: 1,
		isClosed: false,
		validatePosition: (p: vscode.Position) => p,
		lineAt: () => ({ text: "secret source" }) as vscode.TextLine,
	}
	openDocument
		.mockImplementationOnce(async () => documentState as vscode.TextDocument)
		.mockResolvedValueOnce(target as unknown as vscode.TextDocument)
	provider.mockResolvedValueOnce([location(uri.fsPath)]).mockImplementationOnce(async () => {
		target.version++
		return []
	})
	await navigateCodeTool.execute({ ...args, preview: true }, task, callbacks)
	expect(metadata).toHaveBeenLastCalledWith({ status: "error" })
	expect(result.mock.calls[0][0]).not.toContain("secret source")
})

it("rejects policy changes during approval before starting workspace provider work", async () => {
	approval.mockImplementationOnce(async () => {
		Object.assign(task.alphaIgnoreController!, { alphaIgnoreContent: "private" })
		return true
	})
	await navigateCodeTool.execute({ operation: "workspace_symbols", path: ".", query: "test" }, task, callbacks)
	expect(metadata).toHaveBeenLastCalledWith({ status: "denied" })
	expect(provider).not.toHaveBeenCalled()
})

it("cleans up the shared provider deadline and suppresses a late resolution", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	try {
		let markStarted!: () => void
		const started = new Promise<void>((resolve) => (markStarted = resolve))
		let release!: (results: unknown[]) => void
		const pending = new Promise<unknown[]>((resolve) => (release = resolve))
		provider.mockImplementationOnce(() => {
			markStarted()
			return pending
		})
		const running = navigateCodeTool.execute(args, task, callbacks)
		await started
		await vi.advanceTimersByTimeAsync(30_000)
		await running
		release([location(path.join(cwd, "target.ts"))])
		await pending
		expect(metadata).toHaveBeenCalledExactlyOnceWith({ status: "error", timedOut: true })
		expect(result).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(t("tools:navigateCode.timeout")))
		expect(vi.getTimerCount()).toBe(0)
	} finally {
		vi.useRealTimers()
	}
})

it("groups preview hits by file without leaking ignored content or reading a target twice", async () => {
	const target = path.join(cwd, "target.ts")
	const source = path.join(cwd, "input.ts")
	const names = [target, source, target, path.join(cwd, "ignored.ts")]
	const matches = names.map((name, i) => location(name, i))
	provider.mockResolvedValueOnce(matches).mockResolvedValue([])
	openDocument.mockImplementation(async (uri) => {
		return {
			uri,
			version: 1,
			isClosed: false,
			validatePosition: (p: vscode.Position) => p,
			lineAt: () => ({ text: "x".repeat(1200) }),
		} as unknown as vscode.TextDocument
	})
	await navigateCodeTool.execute({ ...args, operation: "references", preview: true }, task, callbacks)
	expect(openDocument).toHaveBeenCalledTimes(2)
	expect(provider).toHaveBeenCalledTimes(3)
	const { locations } = JSON.parse(result.mock.calls[0][0])
	expect(locations.map(({ line }: { line: number }) => line)).toEqual([1, 3, 2])
	expect(locations[0].preview.length).toBeLessThanOrEqual(242)
	expect(result.mock.calls[0][0]).not.toContain("ignored.ts")
})
