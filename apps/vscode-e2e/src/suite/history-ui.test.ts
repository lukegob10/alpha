import * as assert from "node:assert/strict"
import * as vscode from "vscode"
import type { HistoryItem } from "@alpha-code/types"
import type { AlphaMessage } from "@alpha-code/types"
import { uiFixtureBarrier } from "../ui/fixtureBarrier"
import { waitFor } from "./utils"

interface HistoryFixtureHost {
	updateTaskHistory(item: HistoryItem, options: { broadcast: boolean }): Promise<unknown>
	postStateToWebview(): Promise<void>
}

interface NavigationFixtureTask {
	abort: boolean
	didComplete: boolean
	taskAsk?: AlphaMessage
	alphaMessages: AlphaMessage[]
	waitForTermination(): Promise<void>
	overwriteAlphaMessages(messages: AlphaMessage[]): Promise<void>
}

interface NavigationFixtureHost extends HistoryFixtureHost {
	closeTask(taskId: string): Promise<void>
	getLiveTask(taskId: string): NavigationFixtureTask | undefined
	getCurrentTask(): { taskId: string } | undefined
	getTaskWithId(taskId: string): Promise<{ historyItem: HistoryItem }>
}

class HistoryNavigationAI {
	readonly id = "history-ui-navigation"
	removeFromCache?: () => void

	async *createMessage(_system: string, messages: unknown[]) {
		const isForkFollowup = JSON.stringify(messages).includes("Explore the copied context.")
		yield {
			type: "text" as const,
			text: isForkFollowup ? "The fork answered the new message." : "The rendered navigation fixture is ready.",
		}
	}

	getModel() {
		return { id: this.id, info: { contextWindow: 128_000, maxTokens: 8192, supportsPromptCache: false } }
	}

	async countTokens() {
		return 1
	}

	async completePrompt() {
		return ""
	}
}

const SYNTHETIC_TRANSCRIPT_MESSAGES = 1_200
const TRANSCRIPT_SENTINEL = "history-ui-navigation-transcript-sentinel"
const TICKET_PREVIEW_TEXT =
	"Ticket mention layout fixture: " + "Review @ticket:BAS-65 and confirm the expected behavior. ".repeat(4)

suite("Inline Chats rendered history", function () {
	this.timeout(240_000)
	test("retains the composer and searchable history across host themes", async function () {
		if (!process.env.ALPHA_UI_ACCEPTANCE_NONCE) this.skip()
		assert.equal(vscode.version, process.env.ALPHA_UI_EXPECTED_VSCODE_VERSION ?? "1.141.0")
		const api = globalThis.api
		const originalConfiguration = api.getConfiguration()
		const provider = (api as unknown as { sidebarProvider: NavigationFixtureHost }).sidebarProvider
		await globalThis.api.setConfiguration({
			apiProvider: "openai",
			openAiApiKey: "local-fixture",
			openAiModelId: "fixture",
		})
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspace)
		await provider.updateTaskHistory(
			{
				id: "history-foreign-project",
				task: "Foreign project history must stay hidden",
				ts: Date.now(),
				number: 100,
				tokensIn: 10,
				tokensOut: 5,
				totalCost: 0,
				workspace: `${workspace}-other`,
			},
			{ broadcast: false },
		)
		const titles = [
			"hello world and test launch 2 subagents but just close them",
			"hello world",
			"Investigate and fix scroll bar issue",
			"Review workspace cancellation handling",
			"Can you clean out the docs folder and keep the useful guides?",
		]
		for (let index = 0; index < 40; index++) {
			await provider.updateTaskHistory(
				{
					id: `history-visual-${index}`,
					task: `${titles[index % titles.length]}${index > 4 ? ` (${index})` : ""}`,
					ts: Date.now() - (index + 1) * 86_400_000,
					number: index + 1,
					tokensIn: 10,
					tokensOut: 5,
					totalCost: 0,
					workspace,
				},
				{ broadcast: false },
			)
			if (index === 2) {
				await vscode.commands.executeCommand("alpha.SidebarProvider.focus")
				await provider.postStateToWebview()
				await uiFixtureBarrier("chats-small", { version: vscode.version })
			}
		}
		await vscode.commands.executeCommand("alpha.SidebarProvider.focus")
		await provider.postStateToWebview()
		for (const [stage, theme] of [
			["chats-dark", "Default Dark Modern"],
			["chats-light", "Default Light Modern"],
			["chats-contrast", "Default High Contrast"],
		] as const) {
			await vscode.workspace
				.getConfiguration("workbench")
				.update("colorTheme", theme, vscode.ConfigurationTarget.Global)
			await uiFixtureBarrier(stage, { version: vscode.version })
		}
		await vscode.workspace
			.getConfiguration("workbench")
			.update("colorTheme", "Default Dark Modern", vscode.ConfigurationTarget.Global)

		const navigationAI = new HistoryNavigationAI()
		try {
			const configuration = {
				...originalConfiguration,
				apiProvider: "fake-ai" as const,
				fakeAi: navigationAI,
				mode: "code" as const,
				approvalMode: "auto" as const,
				allowedCommands: [],
				deniedCommands: [],
				terminalShellIntegrationDisabled: true,
				enableCheckpoints: false,
				requestDelaySeconds: 0,
				writeDelayMs: 0,
			}
			await api.setConfiguration(configuration)
			const taskId = await api.startNewTask({
				text: "Create a completed task for the renderer navigation fixture.",
				configuration,
			})
			await waitFor(() => provider.getLiveTask(taskId)?.didComplete === true, {
				description: "the navigation fixture to finalize completion",
				timeout: 30_000,
			})
			const task = provider.getLiveTask(taskId)
			assert.ok(task)
			assert.equal(task.abort, false)

			const syntheticMessages: AlphaMessage[] = Array.from(
				{ length: SYNTHETIC_TRANSCRIPT_MESSAGES },
				(_, index) => ({
					type: "say",
					say: "text",
					ts: Date.now() + index + 1,
					text:
						index === SYNTHETIC_TRANSCRIPT_MESSAGES - 1
							? TRANSCRIPT_SENTINEL
							: `Transcript renderer fixture row ${String(index).padStart(4, "0")}. This persisted row exercises task reopening with a long transcript.`,
					partial: true,
				}),
			)
			await task.overwriteAlphaMessages([...task.alphaMessages, ...syntheticMessages])
			await provider.postStateToWebview()
			await uiFixtureBarrier("navigation-ready", {
				version: vscode.version,
				taskId,
				expectedVisibleMessages: SYNTHETIC_TRANSCRIPT_MESSAGES,
				persistedTranscriptMessages: task.alphaMessages.length,
				sentinel: TRANSCRIPT_SENTINEL,
			})

			await vscode.commands.executeCommand("alpha.plusButtonClicked")
			await uiFixtureBarrier("navigation-new-chat", { version: vscode.version, taskId })
			await waitFor(() => task.didComplete, {
				description: "the long transcript task is finalized before a cold reopen",
				timeout: 10_000,
			})
			await task.waitForTermination()
			await provider.closeTask(taskId)
			assert.equal(provider.getLiveTask(taskId), undefined, "Cold reopen must begin without an in-memory Task")
			await uiFixtureBarrier("navigation-reopen-ready", { version: vscode.version, taskId })

			// Exercise the production lazy bundle after navigation measurements have finished.
			const reopenedTask = provider.getLiveTask(taskId)
			assert.ok(reopenedTask)
			await reopenedTask.overwriteAlphaMessages([
				...reopenedTask.alphaMessages,
				{
					type: "say",
					say: "text",
					ts: Math.max(Date.now(), reopenedTask.alphaMessages.at(-1)?.ts ?? 0) + 1,
					text: [
						"```mermaid",
						'%%{init: {"flowchart": {"diagramPadding": 1000}}}%%',
						"graph TD",
						"    ready[Alpha lazy diagram ready] --> verified[Verified]",
						"```",
					].join("\n"),
					partial: false,
				},
			])
			await provider.postStateToWebview()
			await uiFixtureBarrier("diagram-ready", { version: vscode.version, taskId })
			const diagramTab = vscode.window.tabGroups.activeTabGroup.activeTab
			assert.ok(diagramTab?.input instanceof vscode.TabInputCustom)
			assert.equal(diagramTab.input.viewType, "imagePreview.previewEditor")
			const diagramUri = diagramTab.input.uri
			assert.match(
				Buffer.from(await vscode.workspace.fs.readFile(diagramUri)).toString(),
				/Alpha lazy diagram ready/,
			)
			await vscode.window.tabGroups.close(diagramTab)
			await vscode.workspace.fs.delete(diagramUri)

			await reopenedTask.overwriteAlphaMessages([
				...reopenedTask.alphaMessages,
				{
					type: "say",
					say: "user_feedback",
					ts: Math.max(Date.now(), reopenedTask.alphaMessages.at(-1)?.ts ?? 0) + 1,
					text: TICKET_PREVIEW_TEXT,
				},
			])
			await provider.postStateToWebview()
			await uiFixtureBarrier("ticket-mention-ready", {
				version: vscode.version,
				taskId,
				text: TICKET_PREVIEW_TEXT,
			})

			await uiFixtureBarrier("chat-fork", { version: vscode.version, taskId })
			const slashFork = provider.getCurrentTask()
			assert.ok(slashFork)
			const { historyItem: slashHistory } = await provider.getTaskWithId(slashFork.taskId)
			assert.equal(slashHistory.displayName, "Compare parser fixes")
			assert.equal(slashHistory.forkSessionStarted, true)
			assert.ok(slashHistory.forkedFromId)
			const { historyItem: buttonHistory } = await provider.getTaskWithId(slashHistory.forkedFromId)
			assert.equal(buttonHistory.forkedFromId, taskId)
		} finally {
			await api.clearCurrentTask().catch(() => undefined)
			navigationAI.removeFromCache?.()
			await api.setConfiguration(originalConfiguration)
		}
	})
})
