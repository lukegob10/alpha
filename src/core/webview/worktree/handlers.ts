/**
 * Worktree Handlers
 *
 * VSCode-specific handlers that bridge webview messages to the core worktree services.
 * These handlers handle VSCode-specific logic like opening folders and managing state.
 */

import * as vscode from "vscode"
import * as path from "path"

import type {
	WorktreeResult,
	BranchInfo,
	WorktreeIncludeStatus,
	WorktreeListResponse,
	WorktreeDefaultsResponse,
} from "@alpha-code/types"
import { worktreeService, worktreeIncludeService, type CopyProgressCallback } from "@alpha-code/core"

import type { AlphaProvider } from "../AlphaProvider"
import { getGlobalConfigDirectory } from "../../../services/config-paths/index.js"
import { isCurrentWorktreeAutoOpenMarker, worktreeAutoOpenKey } from "./autoOpenMarker"

const pendingWorktreeSwitches = new WeakMap<vscode.Memento, Promise<WorktreeResult>>()

/**
 * Generate a random alphanumeric suffix for branch/folder names.
 */
function generateRandomSuffix(length = 5): string {
	const chars = "abcdefghijklmnopqrstuvwxyz0123456789"
	let result = ""

	for (let i = 0; i < length; i++) {
		result += chars.charAt(Math.floor(Math.random() * chars.length))
	}

	return result
}

async function isWorkspaceSubfolder(cwd: string): Promise<boolean> {
	const gitRoot = await worktreeService.getGitRootPath(cwd)

	if (!gitRoot) {
		return false
	}

	// Normalize paths for comparison.
	const normalizedCwd = path.normalize(cwd)
	const normalizedGitRoot = path.normalize(gitRoot)

	// If cwd is deeper than git root, it's a subfolder.
	return normalizedCwd !== normalizedGitRoot && normalizedCwd.startsWith(normalizedGitRoot)
}

export async function handleListWorktrees(provider: AlphaProvider): Promise<WorktreeListResponse> {
	const workspaceFolders = vscode.workspace.workspaceFolders
	const isMultiRoot = workspaceFolders ? workspaceFolders.length > 1 : false

	if (!workspaceFolders || workspaceFolders.length === 0) {
		return {
			worktrees: [],
			isGitRepo: false,
			isMultiRoot: false,
			isSubfolder: false,
			gitRootPath: "",
			error: "No workspace folder open",
		}
	}

	// Multi-root workspaces not supported for worktrees.
	if (isMultiRoot) {
		return {
			worktrees: [],
			isGitRepo: false,
			isMultiRoot: true,
			isSubfolder: false,
			gitRootPath: "",
			error: "Worktrees are not supported in multi-root workspaces",
		}
	}

	const cwd = provider.cwd
	const isGitRepo = await worktreeService.checkGitRepo(cwd)

	if (!isGitRepo) {
		return {
			worktrees: [],
			isGitRepo: false,
			isMultiRoot: false,
			isSubfolder: false,
			gitRootPath: "",
			error: "Not a git repository",
		}
	}

	const isSubfolder = await isWorkspaceSubfolder(cwd)
	const gitRootPath = (await worktreeService.getGitRootPath(cwd)) || ""

	if (isSubfolder) {
		return {
			worktrees: [],
			isGitRepo: true,
			isMultiRoot: false,
			isSubfolder: true,
			gitRootPath,
			error: "Worktrees are not supported when workspace is a subfolder of a git repository",
		}
	}

	try {
		const worktrees = await worktreeService.listWorktrees(cwd, { throwOnError: true })

		return {
			worktrees,
			isGitRepo: true,
			isMultiRoot: false,
			isSubfolder: false,
			gitRootPath,
		}
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)

		return {
			worktrees: [],
			isGitRepo: true,
			isMultiRoot: false,
			isSubfolder: false,
			gitRootPath,
			error: `Failed to list worktrees: ${errorMessage}`,
		}
	}
}

export async function handleCreateWorktree(
	provider: AlphaProvider,
	options: {
		path: string
		branch?: string
		baseBranch?: string
		createNewBranch?: boolean
	},
	onCopyProgress?: CopyProgressCallback,
): Promise<WorktreeResult> {
	const cwd = provider.cwd

	const isGitRepo = await worktreeService.checkGitRepo(cwd)

	if (!isGitRepo) {
		return {
			success: false,
			message: "Not a git repository",
		}
	}

	const result = await worktreeService.createWorktree(cwd, options)

	// If successful and .worktreeinclude exists, copy the files.
	if (result.success && result.worktree) {
		try {
			const copiedItems = await worktreeIncludeService.copyWorktreeIncludeFiles(
				cwd,
				result.worktree.path,
				onCopyProgress,
			)
			if (copiedItems.length > 0) {
				result.message += ` (copied ${copiedItems.length} item(s) from .worktreeinclude)`
			}
		} catch (error) {
			// Log but don't fail the worktree creation.
			provider.log(`Warning: Failed to copy .worktreeinclude files: ${error}`)
		}
	}

	return result
}

export async function handleDeleteWorktree(
	provider: AlphaProvider,
	worktreePath: string,
	force = false,
): Promise<WorktreeResult> {
	const cwd = provider.cwd
	return worktreeService.deleteWorktree(cwd, worktreePath, force)
}

export async function handleSwitchWorktree(
	provider: AlphaProvider,
	worktreePath: string,
	newWindow: boolean,
): Promise<WorktreeResult> {
	const { globalState } = provider.context
	const previousSwitch = pendingWorktreeSwitches.get(globalState)
	const start = () => switchWorktree(globalState, worktreePath, newWindow)
	// The saved path is shared within this host, including requests for the same folder.
	const switching = Promise.resolve(previousSwitch).then(start, start)
	pendingWorktreeSwitches.set(globalState, switching)
	try {
		return await switching
	} finally {
		if (pendingWorktreeSwitches.get(globalState) === switching) pendingWorktreeSwitches.delete(globalState)
	}
}

async function switchWorktree(
	globalState: vscode.Memento,
	worktreePath: string,
	newWindow: boolean,
): Promise<WorktreeResult> {
	const previousMarker = globalState.get<unknown>(worktreeAutoOpenKey)
	const marker = { path: worktreePath, requestId: crypto.randomUUID() }
	try {
		const worktreeUri = vscode.Uri.file(worktreePath)

		// Persist the request before opening a folder can reload the current window.
		await globalState.update(worktreeAutoOpenKey, marker)
		await vscode.commands.executeCommand("vscode.openFolder", worktreeUri, { forceNewWindow: newWindow })

		return {
			success: true,
			message: `Opened worktree at ${worktreePath}`,
		}
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		if (isCurrentWorktreeAutoOpenMarker(globalState, marker)) {
			try {
				await globalState.update(worktreeAutoOpenKey, previousMarker)
			} catch (restoreError) {
				const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
				return {
					success: false,
					message: `Failed to switch worktree: ${errorMessage}. Failed to restore the pending sidebar path: ${restoreMessage}`,
				}
			}
		}
		return {
			success: false,
			message: `Failed to switch worktree: ${errorMessage}`,
		}
	}
}

export async function handleGetAvailableBranches(provider: AlphaProvider): Promise<BranchInfo> {
	const cwd = provider.cwd
	// Include branches already in worktrees since we use this for base branch selection
	return worktreeService.getAvailableBranches(cwd, true)
}

export async function handleGetWorktreeDefaults(provider: AlphaProvider): Promise<WorktreeDefaultsResponse> {
	const suffix = generateRandomSuffix()
	const workspaceFolders = vscode.workspace.workspaceFolders
	const projectName = workspaceFolders?.[0]?.name || "project"

	const suggestedPath = path.join(getGlobalConfigDirectory(), "worktrees", `${projectName}-${suffix}`)

	return {
		suggestedBranch: `worktree/alpha-${suffix}`,
		suggestedPath,
	}
}

export async function handleGetWorktreeIncludeStatus(provider: AlphaProvider): Promise<WorktreeIncludeStatus> {
	const cwd = provider.cwd
	return worktreeIncludeService.getStatus(cwd)
}

export async function handleCheckBranchWorktreeInclude(provider: AlphaProvider, branch: string): Promise<boolean> {
	const cwd = provider.cwd
	return worktreeIncludeService.branchHasWorktreeInclude(cwd, branch)
}

export async function handleCreateWorktreeInclude(provider: AlphaProvider, content: string): Promise<WorktreeResult> {
	const cwd = provider.cwd

	try {
		await worktreeIncludeService.createWorktreeInclude(cwd, content)

		// Open the file in the editor for easy editing
		try {
			const filePath = path.join(cwd, ".worktreeinclude")
			const document = await vscode.workspace.openTextDocument(filePath)
			await vscode.window.showTextDocument(document)
		} catch {
			// Opening the file in editor is a convenience feature - don't fail the operation
		}

		return {
			success: true,
			message: ".worktreeinclude file created",
		}
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		return {
			success: false,
			message: `Failed to create .worktreeinclude: ${errorMessage}`,
		}
	}
}

export async function handleCheckoutBranch(provider: AlphaProvider, branch: string): Promise<WorktreeResult> {
	const cwd = provider.cwd
	return worktreeService.checkoutBranch(cwd, branch)
}
