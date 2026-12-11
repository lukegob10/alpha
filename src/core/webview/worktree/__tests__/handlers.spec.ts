import { beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import * as path from "path"
import { worktreeService } from "@alpha-code/core"

import type { AlphaProvider } from "../../AlphaProvider"
import { handleGetWorktreeDefaults, handleListWorktrees, handleSwitchWorktree } from "../handlers"
import { getGlobalConfigDirectory } from "../../../../services/config-paths/index.js"

vi.mock("vscode", () => ({
	Uri: { file: vi.fn((filePath: string) => ({ fsPath: filePath })) },
	commands: { executeCommand: vi.fn() },
	workspace: { workspaceFolders: [{ name: "example" }] },
}))

vi.mock("@alpha-code/core", () => ({
	worktreeService: { checkGitRepo: vi.fn(), getGitRootPath: vi.fn(), listWorktrees: vi.fn() },
	worktreeIncludeService: {},
}))
vi.mock("../../../../services/config-paths/index.js", () => ({
	getGlobalConfigDirectory: vi.fn(() => "/home/alpha/.alpha"),
}))

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((complete) => (resolve = complete))
	return { promise, resolve }
}

function worktreeSwitchFixture(pendingMarker?: string | { path: string; requestId: string }) {
	const setPendingMarker = (value: typeof pendingMarker) => {
		pendingMarker = value
	}
	const globalState = {
		get: vi.fn(() => pendingMarker),
		update: vi.fn(async (_key: string, value: typeof pendingMarker) => setPendingMarker(value)),
	}
	const provider = { context: { globalState } } as unknown as AlphaProvider
	return { globalState, provider, setPendingMarker }
}

describe("handleGetWorktreeDefaults", () => {
	it("keeps worktrees under the canonical global configuration directory", async () => {
		const defaults = await handleGetWorktreeDefaults({} as AlphaProvider)

		expect(path.dirname(defaults.suggestedPath)).toBe(path.join(getGlobalConfigDirectory(), "worktrees"))
		const worktreeName = path.basename(defaults.suggestedPath)
		expect(worktreeName).toMatch(/^example-[a-z0-9]{5}$/)
		expect(defaults.suggestedBranch).toBe(`worktree/alpha-${worktreeName.slice("example-".length)}`)
	})
})

describe("handleListWorktrees", () => {
	it("reports a Git listing failure instead of presenting an empty repository", async () => {
		vi.mocked(worktreeService.checkGitRepo).mockResolvedValueOnce(true)
		vi.mocked(worktreeService.getGitRootPath).mockResolvedValue("/workspace")
		vi.mocked(worktreeService.listWorktrees).mockRejectedValueOnce(new Error("Git listing failed"))

		await expect(handleListWorktrees({ cwd: "/workspace" } as AlphaProvider)).resolves.toMatchObject({
			worktrees: [],
			isGitRepo: true,
			error: "Failed to list worktrees: Git listing failed",
		})
		expect(worktreeService.listWorktrees).toHaveBeenCalledWith("/workspace", { throwOnError: true })
	})
})

describe("handleSwitchWorktree", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(vscode.commands.executeCommand).mockReset().mockResolvedValue(undefined)
	})

	it.each([true, false])("persists the sidebar path before opening with newWindow=%s", async (newWindow) => {
		const { globalState, provider, setPendingMarker } = worktreeSwitchFixture()
		const saving = deferred()
		const saved = deferred()
		globalState.update.mockImplementationOnce(async (_key, value) => {
			saving.resolve()
			await saved.promise
			setPendingMarker(value)
		})
		const worktreePath = "/workspace/worktree"

		const switching = handleSwitchWorktree(provider, worktreePath, newWindow)
		await saving.promise
		expect(globalState.update).toHaveBeenCalledExactlyOnceWith("worktreeAutoOpenPath", {
			path: worktreePath,
			requestId: expect.any(String),
		})
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()

		saved.resolve()
		await expect(switching).resolves.toEqual({ success: true, message: `Opened worktree at ${worktreePath}` })
		expect(globalState.get()).toEqual(globalState.update.mock.calls[0][1])
		expect(vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
			"vscode.openFolder",
			{ fsPath: worktreePath },
			{ forceNewWindow: newWindow },
		)
	})

	it("keeps the current folder open when saving the sidebar path fails", async () => {
		const previousPath = "/workspace/previous"
		const { globalState, provider, setPendingMarker } = worktreeSwitchFixture(previousPath)
		globalState.update.mockImplementationOnce(async (_key, value) => {
			setPendingMarker(value)
			throw new Error("State unavailable")
		})

		await expect(handleSwitchWorktree(provider, "/workspace/worktree", false)).resolves.toEqual({
			success: false,
			message: "Failed to switch worktree: State unavailable",
		})
		expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		expect(globalState.get()).toBe(previousPath)
	})

	it.each([undefined, "/workspace/previous"])(
		"restores prior sidebar path %s when folder opening fails",
		async (prior) => {
			const { globalState, provider } = worktreeSwitchFixture(prior)
			vi.mocked(vscode.commands.executeCommand).mockRejectedValueOnce(new Error("Folder open rejected"))

			await expect(handleSwitchWorktree(provider, "/workspace/failed", true)).resolves.toEqual({
				success: false,
				message: "Failed to switch worktree: Folder open rejected",
			})
			expect(globalState.get()).toBe(prior)
		},
	)

	it("keeps a newer marker for the same path when a folder open is rejected", async () => {
		const { globalState, provider } = worktreeSwitchFixture()
		const newerMarker = { path: "/workspace/worktree", requestId: "newer-id" }
		vi.mocked(vscode.commands.executeCommand).mockImplementationOnce(async () => {
			await globalState.update("worktreeAutoOpenPath", newerMarker)
			throw new Error("Folder open rejected")
		})

		await expect(handleSwitchWorktree(provider, newerMarker.path, true)).resolves.toMatchObject({
			success: false,
		})
		expect(globalState.get()).toEqual(newerMarker)
	})

	it.each([false, true])(
		"settles overlapping switches to the same path when the second succeeds=%s",
		async (succeeds) => {
			const prior = "/workspace/previous"
			const targetPath = "/workspace/worktree"
			const { globalState, provider } = worktreeSwitchFixture(prior)
			const entered = deferred()
			const finish = deferred()
			vi.mocked(vscode.commands.executeCommand)
				.mockImplementationOnce(async () => {
					entered.resolve()
					await finish.promise
					throw new Error("First folder open rejected")
				})
				.mockImplementationOnce(async () => {
					if (!succeeds) throw new Error("Second folder open rejected")
				})

			const first = handleSwitchWorktree(provider, targetPath, true)
			await entered.promise
			const second = handleSwitchWorktree(provider, targetPath, true)
			finish.resolve()
			const results = await Promise.all([first, second])

			expect(results.map(({ success }) => success)).toEqual([false, succeeds])
			expect(globalState.get()).toEqual(succeeds ? { path: targetPath, requestId: expect.any(String) } : prior)
		},
	)
})
