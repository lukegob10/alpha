import * as vscode from "vscode"
import { Package } from "../shared/package"
import { AlphaProvider } from "../core/webview/AlphaProvider"

export async function focusPanel(panel: vscode.WebviewPanel | vscode.WebviewView | undefined): Promise<void> {
	if (!panel) {
		await vscode.commands.executeCommand(`workbench.view.extension.${Package.name}-ActivityBar`)
	} else if ("reveal" in panel) {
		if (!panel.active) panel.reveal(vscode.ViewColumn.Active, false)
	} else {
		await vscode.commands.executeCommand(`${AlphaProvider.sideBarId}.focus`)
	}
}
