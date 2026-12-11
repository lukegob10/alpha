import * as assert from "node:assert/strict"
import { createHash } from "node:crypto"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { writeJsonAtomically } from "./preflightEvidence"
import { waitFor } from "./utils"

suite("Rendered UI probe", function () {
	this.timeout(90000)
	test("holds the actual Alpha webview for owned renderer input", async function () {
		if (!process.env.ALPHA_UI_PROBE_NONCE) this.skip()
		assert.equal(vscode.version, "1.141.0")
		const directory = process.env.ALPHA_E2E_ARTIFACTS_DIR!
		const nonce = process.env.ALPHA_UI_PROBE_NONCE!
		assert.ok(directory && nonce)
		const installed = process.env.ALPHA_E2E_INSTALLED_EXTENSION_DIR
		let installedIdentity: { extensionVersion: string; bundleSha256: string } | undefined
		if (installed) {
			const extensions = vscode.extensions.all.filter(
				(extension) => extension.id.toLowerCase() === "alphainc.alpha",
			)
			assert.equal(extensions.length, 1)
			const extension = extensions[0]!
			assert.ok(extension.isActive)
			assert.equal(extension.exports, globalThis.api)
			assert.equal(extension.packageJSON.version, process.env.ALPHA_E2E_INSTALLED_EXTENSION_VERSION)
			const bundle = await fs.readFile(path.join(extension.extensionPath, "dist/extension.js"))
			const bundleSha256 = createHash("sha256").update(bundle).digest("hex")
			assert.equal(bundleSha256, process.env.ALPHA_UI_INSTALLED_BUNDLE_SHA256)
			assert.equal(await fs.realpath(os.homedir()), await fs.realpath(process.env.ALPHA_E2E_USER_HOME!))
			installedIdentity = { extensionVersion: extension.packageJSON.version, bundleSha256 }
		}
		await vscode.commands.executeCommand("alpha.SidebarProvider.focus")
		await waitFor(() => globalThis.api.isReady(), { timeout: 20000 })
		await writeJsonAtomically(
			path.join(directory, "ui-ready.json"),
			{ nonce, version: vscode.version, ...installedIdentity },
			{ rename: fs.link },
		)
		let ticketsOpened = false
		await waitFor(
			async () => {
				if (await receivedProbeSignal(directory, "ui-finish.json", nonce)) return true
				if (
					installed &&
					!ticketsOpened &&
					(await receivedProbeSignal(directory, "ui-open-tickets.json", nonce))
				) {
					await vscode.commands.executeCommand("alpha.openTickets")
					ticketsOpened = true
				}
				return false
			},
			{ timeout: 60000 },
		)
	})
})

async function receivedProbeSignal(directory: string, name: string, nonce: string): Promise<boolean> {
	try {
		return JSON.parse(await fs.readFile(path.join(directory, name), "utf8")).nonce === nonce
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
		throw error
	}
}
