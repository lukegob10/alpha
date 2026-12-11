import * as path from "path"
import * as os from "os"
import * as vscode from "vscode"
import { arePathsEqual, getWorkspacePath } from "../../utils/path"
import { t } from "../../i18n"

interface OpenFileOptions {
	line?: number
	cwd?: string
	literalPath?: boolean
}

export async function openFile(filePath: string, options: OpenFileOptions = {}) {
	try {
		// Store the original path for error messages before any modifications
		const originalFilePathForError = filePath

		if (!options.literalPath) {
			try {
				filePath = decodeURIComponent(filePath)
			} catch (decodeError) {
				console.warn(`Failed to decode file path: ${decodeError}. Using original path.`)
			}
		}

		const attemptPaths: string[] = []

		if (options.cwd) {
			// Only the incoming link is URI-encoded. The captured workspace path is literal.
			attemptPaths.push(path.join(options.cwd, filePath))
		} else if (filePath.startsWith("./")) {
			const workspaceRoot = getWorkspacePath()
			const homeDir = os.homedir()
			const relativePart = filePath.slice(2)
			if (workspaceRoot) {
				attemptPaths.push(path.join(workspaceRoot, relativePart))
			}
			if (homeDir) {
				const homePath = path.join(homeDir, relativePart)
				// Add home path if it's different from what might have been added via workspaceRoot
				// (e.g. if workspaceRoot itself is the home directory)
				if (!attemptPaths.includes(homePath)) {
					attemptPaths.push(homePath)
				}
			}
			// If no workspace and no home, or if paths were identical.
			if (attemptPaths.length === 0) {
				attemptPaths.push(filePath) // Try the original relative path as a last resort
			}
		} else {
			attemptPaths.push(filePath) // Assumed absolute or directly resolvable
		}

		let fileStat: vscode.FileStat | undefined
		let successfulUri: vscode.Uri | undefined

		for (const p of attemptPaths) {
			try {
				const tempUri = vscode.Uri.file(p)
				fileStat = await vscode.workspace.fs.stat(tempUri)
				successfulUri = tempUri // Path found
				break // Exit loop once a path is successfully stated
			} catch (e) {
				// Stat failed for this path, continue to the next one
			}
		}

		let uriToProcess: vscode.Uri

		if (fileStat && successfulUri) {
			// Path was found
			if (fileStat.type === vscode.FileType.Directory) {
				await vscode.commands.executeCommand("revealInExplorer", successfulUri)
				// Attempt to expand the revealed directory in the explorer.
				// This requires the explorer to have focus and the item to be selected.
				// A slight delay might sometimes be needed for focus to shift,
				// but often it works immediately after revealInExplorer.
				try {
					await vscode.commands.executeCommand("list.expand")
				} catch (expandError) {
					// Log or handle if expansion specifically fails, though often not critical
					console.warn("Could not expand directory in explorer:", expandError)
				}
				return // Done for directories
			}
			uriToProcess = successfulUri // It's an existing file
		} else {
			throw new Error(`Path does not exist: ${originalFilePathForError}`)
		}

		// Opening a source never creates or changes it, including for stale webview requests.
		// Check if the document is already open in a tab group that's not in the active editor's column
		try {
			for (const group of vscode.window.tabGroups.all) {
				const existingTab = group.tabs.find(
					(tab) =>
						tab.input instanceof vscode.TabInputText &&
						arePathsEqual(tab.input.uri.fsPath, uriToProcess.fsPath),
				)
				if (existingTab) {
					const activeColumn = vscode.window.activeTextEditor?.viewColumn
					const tabColumn = vscode.window.tabGroups.all.find((group) =>
						group.tabs.includes(existingTab),
					)?.viewColumn
					if (activeColumn && activeColumn !== tabColumn && !existingTab.isDirty) {
						await vscode.window.tabGroups.close(existingTab)
					}
					break
				}
			}
		} catch {} // not essential, sometimes tab operations fail

		const document = await vscode.workspace.openTextDocument(uriToProcess)
		const selection =
			options.line !== undefined
				? new vscode.Selection(Math.max(options.line - 1, 0), 0, Math.max(options.line - 1, 0), 0)
				: undefined
		await vscode.window.showTextDocument(document, {
			preview: false,
			selection,
		})
	} catch (error) {
		if (error instanceof Error) {
			vscode.window.showErrorMessage(t("common:errors.could_not_open_file", { errorMessage: error.message }))
		} else {
			vscode.window.showErrorMessage(t("common:errors.could_not_open_file_generic"))
		}
	}
}
