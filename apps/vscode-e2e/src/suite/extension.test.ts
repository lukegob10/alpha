import * as assert from "assert"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import * as vscode from "vscode"

import {
	retiredProviderNames,
	type AlphaCodeSettings,
	type AlphaMessage,
	type HistoryItem,
	type LiveTaskMetadata,
	type WebviewMessage,
} from "@alpha-code/types"

import { assertRequestedHostVersion, setDefaultSuiteTimeout } from "./test-utils"
import { waitFor } from "./utils"
import {
	assertFeatureCommandResult,
	assertFeatureToolResult,
	FeatureScriptedAI,
} from "../scenarios/featureWorkflowFixture"
import { withBoundedFixtureCleanup } from "./proportional-context-support"
import { assertOwnedTestWorkspace } from "../testProfile"

suite("Alpha Extension", function () {
	setDefaultSuiteTimeout(this)

	test("Runs on the requested VS Code version", () => {
		assertRequestedHostVersion(vscode.version, process.env.ALPHA_E2E_EXPECTED_VSCODE_VERSION)
	})

	test("Full Access completes with a saved final answer after polling a real command session", async () => {
		const api = globalThis.api
		const configuration = api.getConfiguration()
		const host = (
			api as unknown as {
				sidebarProvider: {
					getLiveTask(id: string): { didComplete: boolean } | undefined
					getTaskWithId(id: string): Promise<{ taskDirPath: string; historyItem: HistoryItem }>
				}
			}
		).sidebarProvider
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspace)
		const script = `alpha-command-poll-${randomUUID()}.cjs`
		const release = join(workspace, script + ".release")
		const marker = "Full Access command output received"
		let sessionId: number | undefined
		let sawOutput = false
		let terminalRequest: number | undefined
		const model: FeatureScriptedAI = new FeatureScriptedAI(async ({ ordinal, messages }) => {
			if (ordinal === 1) return { name: "exec_command", arguments: { cmd: `node ${script}`, yield_time_ms: 100 } }
			assert.equal(terminalRequest, undefined, "The final answer must settle without another model request")
			const callId = `${model.id}-${ordinal - 1}`
			const receipt = assertFeatureToolResult(messages, callId, { error: false })
			assert.ok(typeof receipt.content === "string")
			const output = receipt.content.split(/\r?\nOutput:\r?\n/)
			assert.equal(output.length, 2)
			const running = /^Process running with session ID (\d+)\r?$/m.exec(output[0]!)
			if (ordinal === 2) {
				assert.ok(running, "The command must yield its real session before the fixture releases its output")
				sessionId = Number(running[1])
				await writeFile(release, "", { flag: "wx" })
			} else {
				sawOutput ||= output[1]!.includes(marker)
				if (!running) {
					assertFeatureCommandResult(messages, callId, { exitCode: 0 })
					assert.ok(sawOutput, "The command session must return its output to the model before completion")
					terminalRequest = ordinal
					return undefined
				}
				assert.equal(Number(running[1]), sessionId, "Intermediate output must retain the original session")
			}
			assert.ok(ordinal < 6, "The finite command must settle within four session polls")
			return { name: "write_stdin", arguments: { session_id: sessionId, chars: "", yield_time_ms: 10_000 } }
		})
		await withBoundedFixtureCleanup(async () => {
			// Hold the child across the launch receipt even when the host is slow to dispatch its first poll.
			await writeFile(
				join(workspace, script),
				[
					"const fs = require('node:fs')",
					"const timer = setInterval(() => {",
					"  if (!fs.existsSync(__filename + '.release')) return",
					"  clearInterval(timer)",
					`  console.log(${JSON.stringify(marker)})`,
					"}, 25)",
					"setTimeout(() => process.exit(1), 60000).unref()",
				].join("\n"),
				{ flag: "wx" },
			)
			const id = await api.startNewTask({
				text: "Run the workspace command, poll its output, and report the result.",
				presentationModelCalls: false,
				configuration: {
					...configuration,
					apiProvider: "fake-ai",
					fakeAi: model,
					mode: "code",
					approvalMode: "bypass",
					terminalShellIntegrationDisabled: true,
					enableCheckpoints: false,
					requestDelaySeconds: 0,
				},
			})
			await waitFor(
				() => {
					model.assertHealthy()
					return host.getLiveTask(id)?.didComplete === true
				},
				{ timeout: 45_000, description: "automatic Full Access completion after a command poll" },
			)
			assert.equal(model.requests.length, terminalRequest)
			const { taskDirPath, historyItem } = await host.getTaskWithId(id)
			assert.equal(historyItem.approvalMode, "bypass")
			const saved: AlphaMessage[] = JSON.parse(await readFile(join(taskDirPath, "ui_messages.json"), "utf8"))
			assert.equal(
				saved.filter(
					({ say, text, partial }) =>
						(say === "text" || say === "completion_result") &&
						text === "Owned feature workflow verified." &&
						!partial,
				).length,
				1,
			)
		}, [
			() => api.clearCurrentTask(),
			() => model.dispose(),
			() => api.setConfiguration(configuration),
			() => rm(release, { force: true }),
			() => rm(join(workspace, script), { force: true }),
		])
	})

	test("search_files observes external edits and excludes .alphaignore matches in single and batch searches", async () => {
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspace)
		await assertOwnedTestWorkspace(workspace, process.env.ALPHA_E2E_PROFILE_DIR)
		const api = globalThis.api
		const configuration = api.getConfiguration()
		const host = (
			api as unknown as { sidebarProvider: { getLiveTask(id: string): { didComplete: boolean } | undefined } }
		).sidebarProvider
		const directory = await mkdtemp(join(workspace, "alpha-grep-"))
		const path = basename(directory)
		const ignore = join(workspace, ".alphaignore")
		let ownsIgnore = false
		const literal = { path, regex: "review(", literal: true }
		const model: FeatureScriptedAI = new FeatureScriptedAI(async ({ ordinal, messages }) => {
			if (ordinal === 1) return { name: "search_files", arguments: literal }
			const result = assertFeatureToolResult(messages, `${model.id}-${ordinal - 1}`, { error: false })
			assert.ok(typeof result.content === "string")
			assert.doesNotMatch(result.content, /private\.ts|hiddenValue/)
			if (ordinal === 2) {
				assert.match(result.content, /before\.ts/)
				assert.match(result.content, /originalValue/)
				assert.doesNotMatch(result.content, /after\.ts/)
				// Keep each file's byte length constant, including the previous non-match.
				await writeFile(join(directory, "before.ts"), "ignore(originalValue)\n")
				await writeFile(join(directory, "after.ts"), "review(updatedValue)\n")
				return {
					name: "search_files",
					arguments: { queries: [literal, { path, regex: "\\bcheck\\d+", output_mode: "files" }] },
				}
			}
			assert.match(result.content, /after\.ts/)
			assert.match(result.content, /updatedValue/)
			assert.doesNotMatch(result.content, /before\.ts|originalValue/)
			assert.match(result.content, /validation\.ts/)
			return undefined
		})
		await withBoundedFixtureCleanup(async () => {
			await writeFile(ignore, `${path}/private.ts\n`, { flag: "wx" })
			ownsIgnore = true
			await writeFile(join(directory, "before.ts"), "review(originalValue)\n")
			await writeFile(join(directory, "after.ts"), "ignore(updatedValue)\n")
			await writeFile(join(directory, "validation.ts"), "check42()\n")
			await writeFile(join(directory, "private.ts"), "review(hiddenValue)\ncheck42()\n")
			const id = await api.startNewTask({
				text: "Locate review calls, then check again alongside numbered validation calls.",
				presentationModelCalls: false,
				configuration: {
					...configuration,
					apiProvider: "fake-ai",
					fakeAi: model,
					mode: "code",
					approvalMode: "auto",
					autoApprovalEnabled: true,
					alwaysAllowReadOnly: true,
					enableCheckpoints: false,
					requestDelaySeconds: 0,
				},
			})
			await waitFor(
				() => {
					model.assertHealthy()
					return host.getLiveTask(id)?.didComplete === true
				},
				{ timeout: 30_000, description: "native search task" },
			)
			assert.equal(model.requests.length, 3)
		}, [
			() => api.clearCurrentTask(),
			() => model.dispose(),
			() => api.setConfiguration(configuration),
			() => ownsIgnore && rm(ignore),
			() => rm(directory, { recursive: true, force: true }),
		])
	})

	test("resolves definitions and references through a real task and VS Code language providers", async () => {
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspace)
		const file = `alpha-navigation-${randomUUID()}.navtest`
		const fixture = join(workspace, file)
		const selector = { scheme: "file", pattern: `**/${file}` }
		const source = new vscode.Position(1, 4)
		const target = new vscode.Position(0, 2)
		const definition = vscode.languages.registerDefinitionProvider(selector, {
			provideDefinition(document, position) {
				assert.ok(position.isEqual(source))
				return new vscode.Location(document.uri, target)
			},
		})
		const references = vscode.languages.registerReferenceProvider(selector, {
			provideReferences(document, position) {
				assert.ok(position.isEqual(target))
				return [new vscode.Location(document.uri, source)]
			},
		})
		const model = new FeatureScriptedAI(({ ordinal }) => {
			if (ordinal === 1)
				return { name: "navigate_code", arguments: { operation: "definition", path: file, line: 2, column: 5 } }
			if (ordinal === 2)
				return { name: "navigate_code", arguments: { operation: "references", path: file, line: 1, column: 3 } }
			return undefined
		})
		const api = globalThis.api
		const configuration = api.getConfiguration()
		const host = (
			api as unknown as { sidebarProvider: { getLiveTask(id: string): { didComplete: boolean } | undefined } }
		).sidebarProvider
		try {
			await writeFile(fixture, "  symbol\n    symbol", { flag: "wx" })
			const id = await api.startNewTask({
				text: "Find the symbol definition, then its references.",
				presentationModelCalls: false,
				configuration: {
					...configuration,
					apiProvider: "fake-ai",
					fakeAi: model,
					mode: "code",
					approvalMode: "auto",
					autoApprovalEnabled: true,
					alwaysAllowReadOnly: true,
					enableCheckpoints: false,
					requestDelaySeconds: 0,
				},
			})
			await waitFor(() => host.getLiveTask(id)?.didComplete === true, {
				timeout: 30_000,
				description: "code navigation task",
			})
			model.assertHealthy()
			assert.equal(model.requests.length, 3)
			for (const [index, position] of [target, source].entries()) {
				const receipt = assertFeatureToolResult(
					model.requests[index + 1]!.messages,
					`${model.id}-${index + 1}`,
					{ error: false },
				)
				assert.equal(typeof receipt.content, "string")
				assert.deepStrictEqual(JSON.parse(receipt.content as string), {
					locations: [{ path: file, line: position.line + 1, column: position.character + 1 }],
					truncated: false,
				})
			}
		} finally {
			definition.dispose()
			references.dispose()
			model.dispose()
			await api.clearCurrentTask()
			await api.setConfiguration(configuration)
			await rm(fixture, { force: true })
		}
	})

	test("connects search coordinates to implementations, symbols and callers without exposing ignored targets", async () => {
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspace)
		await assertOwnedTestWorkspace(workspace, process.env.ALPHA_E2E_PROFILE_DIR)
		const api = globalThis.api
		const configuration = api.getConfiguration()
		const host = (
			api as unknown as { sidebarProvider: { getLiveTask(id: string): { didComplete: boolean } | undefined } }
		).sidebarProvider
		const directory = await mkdtemp(join(workspace, "alpha-nav-"))
		const folder = basename(directory)
		const ignore = join(workspace, ".alphaignore")
		let ownsIgnore = false
		const caller = vscode.Uri.file(join(directory, "caller.navtest"))
		const target = vscode.Uri.file(join(directory, "target.navtest"))
		const hidden = vscode.Uri.file(join(directory, "private.navtest"))
		const selector = { scheme: "file", pattern: `**/${folder}/*.navtest` }
		const name = "alphaNavTarget"
		const kind = vscode.SymbolKind.Function
		const usage = `  🚀 ${name}()`
		const declaration = `fn ${name}() {}`
		const range = new vscode.Range(0, 0, 0, declaration.length)
		const selection = new vscode.Range(0, 3, 0, 3 + name.length)
		const targetPath = `${folder}/target.navtest`
		const owner = { path: targetPath, line: 1, column: selection.start.character + 1 }
		const providers: vscode.Disposable[] = []
		let implementations = 0
		function assertLocation(content: string, expected: typeof owner) {
			const result: unknown = JSON.parse(content)
			assert.ok(result && typeof result === "object" && "locations" in result && Array.isArray(result.locations))
			assert.ok("truncated" in result && result.truncated === false)
			assert.equal(result.locations.length, 1)
			const location: unknown = result.locations[0]
			assert.ok(
				location &&
					typeof location === "object" &&
					"path" in location &&
					"line" in location &&
					"column" in location,
			)
			assert.deepStrictEqual({ path: location.path, line: location.line, column: location.column }, expected)
			return location
		}
		const model: FeatureScriptedAI = new FeatureScriptedAI(({ ordinal, messages }) => {
			if (ordinal === 1) {
				return {
					name: "search_files",
					arguments: { path: folder, regex: name, literal: true, file_pattern: "caller.navtest" },
				}
			}
			const receipt = assertFeatureToolResult(messages, `${model.id}-${ordinal - 1}`, { error: ordinal === 4 })
			assert.ok(typeof receipt.content === "string")
			assert.doesNotMatch(receipt.content, /private\.navtest|hiddenValue/)
			if (ordinal === 2) {
				const match = /^([^:\n]+):(\d+):(\d+): /m.exec(receipt.content)
				assert.ok(match)
				const hit = { path: match[1], line: Number(match[2]), column: Number(match[3]) }
				assert.deepStrictEqual(hit, {
					path: `${folder}/caller.navtest`,
					line: 2,
					column: usage.indexOf(name) + 1,
				})
				return {
					name: "navigate_code",
					arguments: { operation: "implementation", ...hit, expected_text: name, preview: true },
				}
			}
			if (ordinal === 3) {
				const location = assertLocation(receipt.content, owner)
				assert.ok(
					"preview" in location &&
						typeof location.preview === "string" &&
						location.preview.includes(declaration),
				)
				return {
					name: "navigate_code",
					arguments: { operation: "implementation", ...owner, expected_text: "renamed" },
				}
			}
			if (ordinal === 4) {
				assert.equal(implementations, 1, "A stale symbol must fail before provider dispatch")
				return {
					name: "navigate_code",
					arguments: { operation: "document_symbols", path: targetPath, query: name },
				}
			}
			if (ordinal === 5 || ordinal === 6) {
				const location = assertLocation(receipt.content, owner)
				assert.ok("name" in location && location.name === name)
				return {
					name: "navigate_code",
					arguments:
						ordinal === 5
							? { operation: "workspace_symbols", path: ".", query: name }
							: { operation: "incoming_calls", ...owner, expected_text: name },
				}
			}
			const entry = assertLocation(receipt.content, { path: `${folder}/caller.navtest`, line: 1, column: 4 })
			assert.ok("name" in entry && entry.name === "entry")
			return undefined
		})
		await withBoundedFixtureCleanup(async () => {
			await writeFile(ignore, `${folder}/private.navtest\n`, { flag: "wx" })
			ownsIgnore = true
			await writeFile(caller.fsPath, `fn entry() {\n${usage}\n}\n`)
			await writeFile(target.fsPath, declaration)
			await writeFile(hidden.fsPath, `${declaration} // hiddenValue`)
			providers.push(
				vscode.languages.registerImplementationProvider(selector, {
					provideImplementation(document, position) {
						implementations++
						assert.equal(basename(document.uri.fsPath), "caller.navtest")
						assert.ok(position.isEqual(new vscode.Position(1, usage.indexOf(name))))
						return [new vscode.Location(hidden, selection), new vscode.Location(target, selection)]
					},
				}),
			)
			providers.push(
				vscode.languages.registerDocumentSymbolProvider(selector, {
					provideDocumentSymbols() {
						return [new vscode.DocumentSymbol(name, "", kind, range, selection)]
					},
				}),
			)
			providers.push(
				vscode.languages.registerWorkspaceSymbolProvider({
					provideWorkspaceSymbols(query) {
						if (query !== name) return []
						return [hidden, target].map((uri) => {
							const location = new vscode.Location(uri, selection)
							return new vscode.SymbolInformation(name, kind, "", location)
						})
					},
				}),
			)
			providers.push(
				vscode.languages.registerCallHierarchyProvider(selector, {
					prepareCallHierarchy(document, position) {
						assert.equal(basename(document.uri.fsPath), "target.navtest")
						assert.ok(position.isEqual(selection.start))
						return new vscode.CallHierarchyItem(kind, name, "", target, range, selection)
					},
					provideCallHierarchyIncomingCalls() {
						const entry = new vscode.CallHierarchyItem(
							kind,
							"entry",
							"",
							caller,
							new vscode.Range(0, 0, 2, 1),
							new vscode.Range(0, 3, 0, 8),
						)
						const start = usage.indexOf(name)
						return [
							new vscode.CallHierarchyIncomingCall(entry, [
								new vscode.Range(1, start, 1, start + name.length),
							]),
						]
					},
					provideCallHierarchyOutgoingCalls: () => [],
				}),
			)
			const id = await api.startNewTask({
				text: "Find the caller, resolve the implementation and inspect its symbols and incoming calls.",
				presentationModelCalls: false,
				configuration: {
					...configuration,
					apiProvider: "fake-ai",
					fakeAi: model,
					mode: "code",
					approvalMode: "auto",
					autoApprovalEnabled: true,
					alwaysAllowReadOnly: true,
					enableCheckpoints: false,
					requestDelaySeconds: 0,
				},
			})
			await waitFor(
				() => {
					model.assertHealthy()
					return host.getLiveTask(id)?.didComplete === true
				},
				{ timeout: 30_000, description: "connected navigation task" },
			)
			assert.equal(model.requests.length, 7)
		}, [
			() => api.clearCurrentTask(),
			() => model.dispose(),
			() => vscode.Disposable.from(...providers).dispose(),
			() => api.setConfiguration(configuration),
			() => ownsIgnore && rm(ignore),
			() => rm(directory, { recursive: true, force: true }),
		])
	})

	test("saves interleaved assistant text as one completed row", async () => {
		const api = globalThis.api
		const host = (
			api as unknown as {
				sidebarProvider: {
					getLiveTask(id: string): { didComplete: boolean; alphaMessages: AlphaMessage[] } | undefined
					getTaskWithId(id: string): Promise<{ taskDirPath: string }>
				}
			}
		).sidebarProvider
		const answer = "I checked the ticket."
		let previewTimestamp: number | undefined
		const model = {
			id: "interleaved-assistant-text",
			async *createMessage(_system: string, _messages: unknown[], metadata?: { taskId?: string }) {
				assert.ok(metadata?.taskId)
				const id = metadata.taskId
				yield { type: "reasoning" as const, text: "Checking the request." }
				yield { type: "text" as const, text: "I" }
				await waitFor(
					() => {
						previewTimestamp = host
							.getLiveTask(id)
							?.alphaMessages.find(({ say, text }) => say === "text" && text === "I")?.ts
						return previewTimestamp !== undefined
					},
					{ timeout: 10_000, description: "the first assistant text chunk" },
				)
				yield { type: "reasoning" as const, text: "The ticket is available." }
				yield { type: "text" as const, text: answer.slice(1) }
				yield { type: "usage" as const, inputTokens: 12, outputTokens: 8 }
			},
			getModel() {
				return { id: this.id, info: { contextWindow: 128_000, maxTokens: 4096, supportsPromptCache: false } }
			},
			async countTokens() {
				return 1
			},
			async completePrompt() {
				return ""
			},
		}
		const id = await api.startNewTask({
			text: "Check the disposable ticket fixture.",
			presentationModelCalls: false,
			configuration: {
				...api.getConfiguration(),
				apiProvider: "fake-ai",
				fakeAi: model,
				mode: "code",
				enableCheckpoints: false,
				postTurnCondenseContextPercent: 0,
			},
		})
		try {
			await waitFor(() => host.getLiveTask(id)?.didComplete === true, { timeout: 20_000 })
			const { taskDirPath } = await host.getTaskWithId(id)
			const saved: AlphaMessage[] = JSON.parse(await readFile(join(taskDirPath, "ui_messages.json"), "utf8"))
			// The first saved text row represents the opening user prompt.
			assert.equal(saved[0]?.text, "Check the disposable ticket fixture.")
			const textRows = saved.slice(1).filter(({ say }) => say === "text" || say === "completion_result")
			assert.deepStrictEqual(
				textRows.map(({ ts, text, partial }) => ({ ts, text, partial })),
				[{ ts: previewTimestamp, text: answer, partial: false }],
			)
			assert.ok(saved.some(({ say, text }) => say === "reasoning" && text?.includes("The ticket is available.")))
		} finally {
			await api.clearCurrentTask()
		}
	})

	test("bulk deletes saved chats in this workspace and leaves other projects alone", async () => {
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspace)
		const host = (
			globalThis.api as unknown as {
				sidebarProvider: {
					setWebviewMessageListener(webview: Pick<vscode.Webview, "onDidReceiveMessage">): void
					updateTaskHistory(item: HistoryItem, options: { broadcast: boolean }): Promise<unknown>
					getTaskWithId(
						id: string,
						options: { includeApiConversationHistory: boolean },
					): Promise<{ historyItem: HistoryItem }>
					deleteTaskWithId(id: string): Promise<void>
				}
			}
		).sidebarProvider
		let receive: ((message: WebviewMessage) => Promise<void>) | undefined
		const subscription = new vscode.Disposable(() => {
			receive = undefined
		})
		host.setWebviewMessageListener({
			onDidReceiveMessage(handler) {
				receive = handler
				return subscription
			},
		})
		assert.ok(receive)
		const prefix = `host-delete-${randomUUID()}`
		const parentId = `${prefix}-parent`
		const childId = `${prefix}-child`
		const foreignId = `${prefix}-foreign`
		const keptId = `${prefix}-kept`
		const fixture = (id: string, extra: Partial<HistoryItem> = {}): HistoryItem => ({
			id,
			workspace,
			ts: Date.now(),
			number: 1,
			task: "Disposable bulk-delete fixture",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			...extra,
		})
		const lookup = (id: string) => host.getTaskWithId(id, { includeApiConversationHistory: false })
		try {
			for (const item of [
				fixture(parentId, { childIds: [childId] }),
				fixture(childId, { parentTaskId: parentId }),
				fixture(foreignId, { workspace: `${workspace}-other` }),
				fixture(keptId),
			])
				await host.updateTaskHistory(item, { broadcast: false })

			await receive({ type: "deleteMultipleTasksWithIds", ids: [parentId, childId, parentId, foreignId] })

			await assert.rejects(lookup(parentId), /Task not found/)
			await assert.rejects(lookup(childId), /Task not found/)
			assert.equal((await lookup(foreignId)).historyItem.id, foreignId)
			assert.equal((await lookup(keptId)).historyItem.id, keptId)
		} finally {
			subscription.dispose()
			for (const id of [parentId, childId, foreignId, keptId]) await host.deleteTaskWithId(id)
		}
	})

	test("opens a conversation fork and continuations inherit the saved context", async () => {
		const api = globalThis.api
		const original = api.getConfiguration()
		const host = (
			api as unknown as {
				sidebarProvider: {
					setWebviewMessageListener(webview: {
						onDidReceiveMessage(receive: (message: WebviewMessage) => Promise<void>): vscode.Disposable
					}): void
					getCurrentTask(): { taskId: string } | undefined
					getLiveTask(taskId: string): { didComplete: boolean; alphaMessages: AlphaMessage[] } | undefined
					getLiveTaskMetadata(): Record<string, LiveTaskMetadata>
					getTaskWithId(
						taskId: string,
					): Promise<{ historyItem: HistoryItem; apiConversationHistory: unknown[] }>
					deleteTaskWithId(taskId: string): Promise<void>
				}
			}
		).sidebarProvider
		let receive: ((message: WebviewMessage) => Promise<void>) | undefined
		const subscription = new vscode.Disposable(() => {
			receive = undefined
		})
		host.setWebviewMessageListener({
			onDidReceiveMessage(listener) {
				receive = listener
				return subscription
			},
		})
		assert.ok(receive)

		const requests: Array<{ taskId?: string; history: string }> = []
		const model = {
			id: "chat-fork-fixture",
			async *createMessage(_system: string, messages: unknown[], metadata?: { taskId?: string }) {
				requests.push({ taskId: metadata?.taskId, history: JSON.stringify(messages) })
				yield {
					type: "text" as const,
					text: requests.length === 1 ? "The parser issue is understood." : "The fork continued.",
				}
				yield { type: "usage" as const, inputTokens: 100, outputTokens: 10 }
			},
			getModel() {
				return { id: this.id, info: { contextWindow: 128_000, maxTokens: 4096, supportsPromptCache: false } }
			},
			async countTokens() {
				return 100
			},
			async completePrompt() {
				return ""
			},
		}
		const taskIds: string[] = []
		try {
			const sourceId = await api.startNewTask({
				text: "Analyze the parser fixture.",
				presentationModelCalls: false,
				configuration: {
					...original,
					apiProvider: "fake-ai",
					fakeAi: model,
					mode: "code",
					enableCheckpoints: false,
					postTurnCondenseContextPercent: 0,
				},
			})
			taskIds.push(sourceId)
			await waitFor(() => host.getLiveTask(sourceId)?.didComplete === true, { timeout: 20_000 })
			const source = await host.getTaskWithId(sourceId)

			await receive({ type: "forkChat", taskId: sourceId, displayName: "Alternate parser investigation" })
			const forkId = host.getCurrentTask()?.taskId
			assert.ok(forkId)
			assert.notEqual(forkId, sourceId)
			taskIds.push(forkId)
			const fork = await host.getTaskWithId(forkId)
			assert.equal(fork.historyItem.forkedFromId, sourceId)
			assert.equal(fork.historyItem.displayName, "Alternate parser investigation")
			assert.ok(JSON.stringify(fork.apiConversationHistory).includes("The parser issue is understood."))
			const assertIdleFork = async () => {
				await waitFor(() => host.getLiveTask(forkId)?.didComplete === true, {
					description: "the fork to finish loading and become idle",
					timeout: 15_000,
				})
				const live = host.getLiveTask(forkId)
				assert.ok(live)
				assert.ok(live.alphaMessages.some((message) => message.text === "The parser issue is understood."))
				assert.ok(
					!live.alphaMessages.some(({ ask }) => ask === "resume_task" || ask === "resume_completed_task"),
				)
				assert.equal(host.getLiveTaskMetadata()[forkId]?.isTurnActive, false)
				assert.equal(host.getLiveTaskMetadata()[forkId]?.isWaitingForInput, false)
				assert.equal((await host.getTaskWithId(forkId)).historyItem.forkSessionStarted, false)
				assert.equal(requests.length, 1, "Opening a fork must wait for the user's next message")
			}
			await assertIdleFork()
			await api.clearCurrentTask()
			assert.equal(host.getLiveTask(forkId), undefined)
			await receive({ type: "showTaskWithId", text: forkId })
			assert.equal(host.getCurrentTask()?.taskId, forkId)
			await assertIdleFork()

			await receive({
				type: "resumeCompletedTask",
				taskId: forkId,
				requestId: randomUUID(),
				text: "Explore a different fix.",
			})
			await waitFor(() => host.getLiveTask(forkId)?.didComplete === true, { timeout: 20_000 })
			assert.equal(requests.length, 2)
			const continuation = requests[1]
			assert.ok(continuation)
			assert.equal(continuation.taskId, forkId)
			assert.ok(continuation.history.includes("The parser issue is understood."))
			assert.ok(continuation.history.includes("Explore a different fix."))
			assert.equal((await host.getTaskWithId(forkId)).historyItem.forkSessionStarted, true)
			assert.deepEqual((await host.getTaskWithId(sourceId)).apiConversationHistory, source.apiConversationHistory)
		} finally {
			subscription.dispose()
			for (const taskId of taskIds.reverse()) await host.deleteTaskWithId(taskId)
			await api.setConfiguration(original)
		}
	})

	test("New Chat commands leave Quick Open and open a draft through the extension UI", async () => {
		const api = globalThis.api
		const originalConfiguration = api.getConfiguration()
		const host = (
			api as unknown as {
				sidebarProvider: {
					startBlankTask(): Promise<void>
					getStateToPostToWebview(): Promise<{ currentView?: { type: string }; activeTaskId?: string }>
				}
			}
		).sidebarProvider
		const startBlankTask = host.startBlankTask
		let draftsOpened = 0
		host.startBlankTask = async () => {
			await startBlankTask.call(host)
			draftsOpened++
		}

		try {
			// The composer is intentionally unavailable before provider onboarding.
			await api.setConfiguration({ ...originalConfiguration, apiProvider: "fake-ai" })
			await vscode.commands.executeCommand("alpha.SidebarProvider.focus")
			for (const [command, args] of [
				["alpha.newTask", undefined],
				["alpha.plusButtonClicked", undefined],
				["alpha.plusButtonClicked", "sidebar"],
				["alpha.sidebarNewChat", undefined],
			] as const) {
				const expectedDrafts = draftsOpened + 1
				await vscode.commands.executeCommand("workbench.action.quickOpen")
				await vscode.commands.executeCommand(command, args)
				await waitFor(() => draftsOpened === expectedDrafts, {
					description: `${command} to open one draft through the rendered Alpha view`,
					timeout: 10_000,
				})
				const state = await host.getStateToPostToWebview()
				assert.equal(state.currentView?.type, "newTaskDraft")
				assert.equal(state.activeTaskId, undefined)
			}
			assert.equal(draftsOpened, 4)
		} finally {
			host.startBlankTask = startBlankTask
			await vscode.commands.executeCommand("workbench.action.closeQuickOpen")
			await api.setConfiguration(originalConfiguration)
		}
	})

	test("opens a vector diagram with visible native zoom controls", async () => {
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri
		assert.ok(workspace)
		const image = vscode.Uri.joinPath(workspace, `alpha-mermaid-${randomUUID()}.svg`)
		await vscode.workspace.fs.writeFile(
			image,
			Buffer.from(
				'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="200" viewBox="0 0 1200 200"><rect width="1200" height="200" fill="#ffffff"/><text x="20" y="40" fill="#202020">Source records → Workbook</text></svg>',
			),
		)
		const imageTab = () =>
			vscode.window.tabGroups.all
				.flatMap((group) => group.tabs)
				.find(
					(tab) =>
						tab.input instanceof vscode.TabInputCustom && tab.input.uri.toString() === image.toString(),
				)
		try {
			await vscode.commands.executeCommand("vscode.openWith", image, "imagePreview.previewEditor")
			await waitFor(() => imageTab() !== undefined, { timeout: 10_000 })
			const input = imageTab()?.input
			assert.ok(input instanceof vscode.TabInputCustom)
			assert.equal(input.viewType, "imagePreview.previewEditor")
			const extension = vscode.extensions.getExtension(process.env.ALPHA_E2E_EXTENSION_ID!)
			assert.ok(extension)
			const toolbar = extension.packageJSON.contributes.menus["editor/title"] as Array<{
				command: string
				when?: string
			}>
			const commands = await vscode.commands.getCommands(true)
			for (const direction of ["In", "Out"]) {
				const command = `alpha.diagramZoom${direction}`
				assert.ok(commands.includes(command))
				assert.ok(commands.includes(`imagePreview.zoom${direction}`))
				assert.equal(
					toolbar.find((item) => item.command === command)?.when,
					"activeCustomEditorId == 'imagePreview.previewEditor' && resourceExtname == '.svg'",
				)
				await vscode.commands.executeCommand(command)
			}
		} finally {
			const tab = imageTab()
			if (tab) await vscode.window.tabGroups.close(tab)
			await vscode.workspace.fs.delete(image)
		}
	})

	test("Retired settings do not reappear in configuration or host projections", async () => {
		const api = globalThis.api
		const original = api.getConfiguration()
		const host = (
			api as unknown as {
				sidebarProvider: {
					getState(): Promise<object>
					getStateToPostToWebview(): Promise<object>
				}
			}
		).sidebarProvider
		try {
			for (const retiredSettings of [
				...["default", "friendly", "pragmatic", "none"].map((personality) => ({ personality })),
				{ enhancementApiConfigId: "retired-profile" },
				{ includeTaskHistoryInEnhance: true },
			]) {
				const legacy = { ...original, ...retiredSettings }
				await api.setConfiguration(legacy)
				for (const key of Object.keys(retiredSettings)) {
					assert.ok(!(key in api.getConfiguration()))
					assert.ok(!(key in (await host.getState())))
					assert.ok(!(key in (await host.getStateToPostToWebview())))
				}
			}
		} finally {
			await api.setConfiguration(original)
		}
	})

	test("Ticket editor opens once and can be closed", async () => {
		const activeColumn = vscode.window.tabGroups.activeTabGroup.viewColumn
		const ticketTabs = () =>
			vscode.window.tabGroups.all
				.flatMap((group) => group.tabs)
				.filter(
					(tab) =>
						tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes("alpha.tickets"),
				)
		// VS Code 1.141.0 title-menu mouse actions forward this focus context.
		await vscode.commands.executeCommand("alpha.openTickets", { preserveFocus: false })
		await waitFor(() => ticketTabs().length > 0, { timeout: 10_000, description: "ticket tab to open" })
		const ticketTab = ticketTabs()[0]
		assert.ok(ticketTab)
		const ticketGroup = vscode.window.tabGroups.all.find((group) => group.tabs.includes(ticketTab))
		assert.equal(ticketGroup?.viewColumn, activeColumn, "Ticket editor should reuse the active editor group")
		await vscode.commands.executeCommand("alpha.openTickets", { preserveFocus: false })
		await vscode.commands.executeCommand("alpha.openTickets")
		const tabs = ticketTabs()
		assert.equal(tabs.length, 1)
		await vscode.window.tabGroups.close(tabs)
	})

	test("Native sidebar actions stay scoped after the incident dashboard is removed", async () => {
		const extension = vscode.extensions.getExtension(process.env.ALPHA_E2E_EXTENSION_ID!)
		assert.ok(extension)
		const menus = extension.packageJSON.contributes?.menus as
			| Record<string, Array<{ command: string; group?: string; when?: string }>>
			| undefined
		const paletteAction = menus?.commandPalette?.find((item) => item.command === "alpha.openIncidents")
		assert.equal(paletteAction, undefined)
		const toolbarCommands = new Set([
			"alpha.sidebarNewChat",
			"alpha.sidebarSettings",
			"alpha.sidebarScheduledTasks",
			"alpha.plusButtonClicked",
			"alpha.settingsButtonClicked",
			"alpha.openTickets",
			"alpha.historyButtonClicked",
			"alpha.openIncidents",
			"alpha.scheduledTasksButtonClicked",
			"alpha.popoutButtonClicked",
		])
		assert.deepEqual(menus?.["view/title"], [
			{ command: "alpha.sidebarNewChat", group: "navigation@1", when: "view == alpha.SidebarProvider" },
			{ command: "alpha.sidebarSettings", group: "navigation@2", when: "view == alpha.SidebarProvider" },
			{ command: "alpha.openTickets", group: "navigation@3", when: "view == alpha.SidebarProvider" },
			{ command: "alpha.sidebarScheduledTasks", group: "overflow@1", when: "view == alpha.SidebarProvider" },
		])
		for (const command of ["alpha.sidebarNewChat", "alpha.sidebarSettings", "alpha.sidebarScheduledTasks"]) {
			assert.deepEqual(
				menus?.commandPalette?.find((item) => item.command === command),
				{ command, when: "false" },
			)
		}
		assert.ok(
			!menus?.["editor/title"]?.some((item) => toolbarCommands.has(item.command)),
			"Editor title must not duplicate the webview fallback controls",
		)

		const commands = await vscode.commands.getCommands(true)
		assert.ok(!commands.includes("alpha.openIncidents"))
		assert.ok(commands.includes("alpha.exportDiagnostics"))
		assert.equal(vscode.workspace.getConfiguration("alpha").inspect("debug")?.defaultValue, undefined)
		await assert.rejects(async () => vscode.commands.executeCommand("alpha.openIncidents"), /not found/i)
	})

	test("legacy provider setups remain readable and reject execution without disrupting the host", async () => {
		const api = globalThis.api
		const original = api.getConfiguration()
		const stack = api.getCurrentTaskStack()
		try {
			await api.setConfiguration({ apiProvider: "openrouter" })
			assert.equal(api.getConfiguration().apiProvider, "openrouter")
			for (const provider of [...retiredProviderNames, "future-provider"]) {
				await assert.rejects(
					api.startNewTask({
						configuration: { apiProvider: provider } as AlphaCodeSettings,
						text: "This legacy configuration must not execute.",
					}),
					{ message: `Unsupported API provider: ${provider}` },
				)
				assert.deepEqual(api.getCurrentTaskStack(), stack)
			}
			await api.setConfiguration({ apiProvider: "vscode-lm" })
			assert.equal(api.getConfiguration().apiProvider, "vscode-lm")
			assert.ok(vscode.extensions.getExtension(process.env.ALPHA_E2E_EXTENSION_ID!)?.isActive)
		} finally {
			await api.setConfiguration(original)
		}
	})

	test("Commands should be registered", async () => {
		const expectedCommands = [
			"SidebarProvider.open",
			"SidebarProvider.focus",
			"SidebarProvider.resetViewLocation",
			"SidebarProvider.toggleVisibility",
			"SidebarProvider.removeView",
			"activationCompleted",
			"plusButtonClicked",
			"sidebarNewChat",
			"sidebarSettings",
			"sidebarScheduledTasks",
			"popoutButtonClicked",
			"openInNewTab",
			"settingsButtonClicked",
			"historyButtonClicked",
			"scheduledTasksButtonClicked",
			"openTickets",
			"newTask",
			"setCustomStoragePath",
			"importSettings",
			"focusInput",
			"focusPanel",
			"acceptInput",
			"sendAndSteer",
			"decreaseReasoningEffort",
			"increaseReasoningEffort",
			"previousTask",
			"nextTask",
			"nextTaskNeedingInput",
			"toggleAutoApprove",
		]

		const commands = new Set((await vscode.commands.getCommands(true)).filter((cmd) => cmd.startsWith("alpha")))

		for (const command of expectedCommands) {
			assert.ok(commands.has(`alpha.${command}`), `Command ${command} should be registered`)
		}

		const retiredCommands = [
			"sidebarMarketplace",
			"marketplaceButtonClicked",
			"openIncidents",
			"goalSeekButtonClicked",
			"explainCode",
			"fixCode",
			"improveCode",
			"addToContext",
			"terminalAddToContext",
			"terminalFixCommand",
			"terminalExplainCommand",
		]
		for (const command of retiredCommands) {
			assert.ok(!commands.has(`alpha.${command}`), `Retired command ${command} must not be registered`)
		}
		const extensionId = process.env.ALPHA_E2E_EXTENSION_ID
		assert.ok(extensionId, "The E2E runner should provide the extension ID")
		const extension = vscode.extensions.getExtension(extensionId)
		assert.ok(extension, "Alpha extension should be installed")
		const contributions = JSON.stringify(extension.packageJSON.contributes)
		for (const command of retiredCommands) {
			assert.ok(!contributions.includes(`alpha.${command}`), `Retired command ${command} must not be contributed`)
		}
	})
})
