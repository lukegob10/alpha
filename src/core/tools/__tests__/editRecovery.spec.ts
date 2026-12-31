import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import * as vscode from "vscode"

import { createToolPolicySnapshot } from "../../agent/ToolPolicy"
import { ToolScheduler } from "../../agent/ToolScheduler"
import { getNativeTools } from "../../prompts/tools/native-tools"
import type { Task } from "../../task/Task"
import { ToolRegistry } from "../ToolRegistry"
import { recoverySourceReader } from "../helpers/recoverySource"

const baseline = "function computeInvoiceTotal(subtotal) {\n  return subtotal - 2\n}\n"
const stale = "function computeInvoiceTotal(subtotal) {\n  return subtotal - 1\n}"
const file = "billing.ts"

describe("failed edit recovery", () => {
	let cwd: string
	const approve = vi.fn()
	const save = vi.fn()
	const validateAccess = vi.fn(() => true)
	const isWriteProtected = vi.fn(() => false)
	const waitForPolicy = vi.fn(async () => {})

	beforeEach(async () => {
		vi.clearAllMocks()
		validateAccess.mockReturnValue(true)
		isWriteProtected.mockReturnValue(false)
		Object.assign(vscode.workspace, { textDocuments: [] })
		cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "alpha-edit-recovery-")))
		if (process.platform === "win32") cwd = cwd[0].toLowerCase() + cwd.slice(1)
		await fs.writeFile(path.join(cwd, file), baseline)
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		Object.assign(vscode.workspace, { textDocuments: [] })
		await fs.rm(cwd, { recursive: true, force: true })
	})

	async function failEdit(
		name: "edit" | "apply_patch",
		options: { grant?: boolean; search?: boolean; target?: string; old?: string } = {},
	) {
		const target = options.target ?? file
		const old = options.old ?? stale
		const args =
			name === "edit"
				? { file_path: target, old_string: old, new_string: "new" }
				: {
						patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-${old.split("\n").join("\n-")}\n+new\n*** End Patch`,
					}
		const task = {
			taskKind: "primary",
			taskId: "recovery",
			cwd,
			alphaIgnoreController: { validateAccess, waitForPolicy },
			alphaProtectedController: { isWriteProtected },
			userMessageContent: [],
			providerRef: {
				deref: () => ({
					runWorkspaceMutation: (_task: unknown, _label: string, run: () => Promise<void>) => run(),
					reservePrimaryMutation: vi.fn(),
					releasePrimaryMutation: vi.fn(),
					recordPrimaryMutation: vi.fn(async () => true),
				}),
			},
			recordToolUsage: vi.fn(),
			checkpointSave: vi.fn(),
			recordToolError: vi.fn(),
			getTaskCancellationSignal: () => undefined,
			diffViewProvider: { saveDirectly: save, reset: vi.fn() },
			ask: approve,
			say: vi.fn(),
			pushToolResultToUserContent: () => true,
		} as unknown as Task
		const policy = createToolPolicySnapshot({
			visibleTools: [name, "search_files"],
			disabledTools: options.search === false ? ["search_files"] : [],
			autoApprovalEnabled: true,
			approvalMode: "auto",
			execution: { workspaceRoots: [cwd] },
		})
		const outcome = await new ToolScheduler({
			includedTools: ["apply_patch", "edit"],
			task,
			policy,
			registry: new ToolRegistry({ nativeTools: getNativeTools({ includeExactEdit: true }) }),
			mode: "code",
			readGrant: { enabled: options.grant ?? true, workspaceRoot: cwd, showIgnoredFiles: false },
		}).run([{ type: "tool_call", id: "attempt", name, arguments: args }])
		expect(outcome.results).toHaveLength(1)
		expect(outcome.results[0].status, String(outcome.results[0].content)).toBe("error")
		expect(approve).not.toHaveBeenCalled()
		expect(save).not.toHaveBeenCalled()
		expect(await fs.readFile(path.join(cwd, file), "utf8")).toBe(baseline)
		return outcome.results[0]
	}

	it.each(["apply_patch", "edit"] as const)(
		"reports %s failure with saved context and no side effects",
		async (name) => {
			const result = await failEdit(name)
			expect(result).toMatchObject({
				status: "error",
				failure: { effectsStarted: "no", outcome: "known", recovery: { kind: "repair" } },
			})
			expect(result.content).toContain("Nearby saved source")
			expect(result.content).toContain("2:   return subtotal - 2")
			if (name === "apply_patch") expect(JSON.parse(String(result.content)).files[0].status).toBe("error")
		},
	)

	it("requires both an automatic read grant and the active search capability", async () => {
		for (const options of [{ grant: false }, { search: false }]) {
			const result = await failEdit("edit", options)
			expect(result.status).toBe("error")
			expect(result.content).not.toContain("subtotal - 2")
		}
	})

	it("withholds source for protected and revoked paths", async () => {
		isWriteProtected.mockReturnValue(true)
		expect((await failEdit("apply_patch")).content).not.toContain("subtotal - 2")
		isWriteProtected.mockReturnValue(false)
		waitForPolicy.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
			validateAccess.mockReturnValue(false)
		})
		expect((await failEdit("edit")).content).not.toContain("subtotal - 2")
		validateAccess.mockReturnValue(true)
	})

	it("finds a unique changed identifier but does not guess from unrelated code", async () => {
		expect((await failEdit("edit", { old: "function computeInvoiceTotal(oldAmount) {" })).content).toContain(
			"subtotal - 2",
		)
		expect((await failEdit("edit", { old: "function computeOldValue() {" })).content).not.toContain("subtotal - 2")
	})

	function commandReader(signal?: AbortSignal) {
		const task = {
			taskKind: "primary",
			cwd,
			alphaIgnoreController: { validateAccess, waitForPolicy },
			alphaProtectedController: { isWriteProtected },
		} as unknown as Task
		const policy = createToolPolicySnapshot({
			visibleTools: ["exec_command", "search_files"],
			autoApprovalEnabled: true,
			execution: { workspaceRoots: [cwd] },
		})
		const reader = recoverySourceReader(
			"exec_command",
			task,
			policy,
			{ enabled: true, workspaceRoot: cwd, showIgnoredFiles: false },
			signal,
		)
		if (!reader) throw new Error("Expected a scoped reader")
		return reader
	}

	it("bounds command evidence and ignores invalid, hidden, aliased and oversized targets", async () => {
		const read = commandReader()
		expect(await read(path.join(cwd, file), 2)).toContain("2:   return subtotal - 2")
		expect(await read(file, 0)).toBeUndefined()
		expect(await read(file, 4)).toBeUndefined()
		expect(await read("../outside.ts", 1)).toBeUndefined()
		await fs.writeFile(path.join(cwd, ".credentials"), baseline)
		expect(await read(".credentials", 1)).toBeUndefined()
		await fs.writeFile(path.join(cwd, "large.ts"), "x".repeat(262145))
		expect(await read("large.ts", 1)).toBeUndefined()
		await fs.writeFile(path.join(cwd, "long.ts"), ("x".repeat(800) + "\n").repeat(10))
		const hint = await read("long.ts", 5)
		expect(hint?.length).toBeLessThan(1000)
		expect(hint?.split("\n")).toHaveLength(6)
		await fs.link(path.join(cwd, file), path.join(cwd, "alias.ts"))
		expect(await read("alias.ts", 2)).toBeUndefined()
	})

	it("rejects directory links and changes to the file before evidence publication", async () => {
		await fs.mkdir(path.join(cwd, "folder"))
		await fs.writeFile(path.join(cwd, "folder", file), baseline)
		await fs.symlink(
			path.join(cwd, "folder"),
			path.join(cwd, "alias"),
			process.platform === "win32" ? "junction" : "dir",
		)
		const read = commandReader()
		expect(await read(`alias/${file}`, 2)).toBeUndefined()
		waitForPolicy.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
			await fs.writeFile(path.join(cwd, file), "edited by someone else")
		})
		expect(await read(file, 2)).toBeUndefined()
	})

	it("withholds source on cancellation during a read", async () => {
		const controller = new AbortController()
		waitForPolicy.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => controller.abort())
		expect(await commandReader(controller.signal)(file, 2)).toBeUndefined()
	})

	it("withholds source for unsaved files", async () => {
		Object.assign(vscode.workspace, {
			textDocuments: [{ uri: vscode.Uri.file(path.join(cwd, file)), isDirty: true } as vscode.TextDocument],
		})
		expect((await failEdit("apply_patch")).content).not.toContain("subtotal - 2")
	})
})
