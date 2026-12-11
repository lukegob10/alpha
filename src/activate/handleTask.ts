import * as vscode from "vscode"

import { Package } from "../shared/package"
import { AlphaProvider } from "../core/webview/AlphaProvider"
import { getWorkspacePath } from "../utils/path"

export const handleNewTask = async (params?: unknown) => {
	if (params !== undefined && params !== null && (typeof params !== "object" || Array.isArray(params))) {
		throw new TypeError("New Chat expects an options object")
	}
	const prompt = params && "prompt" in params ? params.prompt : undefined
	if (prompt !== undefined && prompt !== null && typeof prompt !== "string") {
		throw new TypeError("New Chat expects a string prompt")
	}

	if (!prompt) {
		await vscode.commands.executeCommand(`${Package.name}.plusButtonClicked`)
		return
	}

	// Revealing the chat can move focus away from the editor that supplied the workspace.
	const workspacePath = getWorkspacePath() || undefined
	const provider = await AlphaProvider.getInstance()
	await provider?.createTask(prompt, undefined, undefined, { workspacePath })
}
