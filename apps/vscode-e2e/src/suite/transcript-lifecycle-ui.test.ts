import * as assert from "node:assert/strict"
import * as vscode from "vscode"
import type { AlphaMessage, ExtensionMessage } from "@alpha-code/types"

import { uiFixtureBarrier } from "../ui/fixtureBarrier"
import { SELECTION_LAYOUT_ROUNDS, selectionLayoutStage } from "../ui/renderedSelectionLayout"
import { UNATTENDED_TRANSCRIPT_CASES, unattendedStage } from "../ui/renderedUnattendedLifecycle"
import { TURN_DISCLOSURE_THEMES } from "../ui/renderedTranscriptLifecycle"
import { waitFor } from "./utils"
import { isDefaultCompactionRequest } from "./test-utils"

interface TranscriptTask {
	didComplete: boolean
	alphaMessages: AlphaMessage[]
	apiConversationHistory: unknown[]
	overwriteApiConversationHistory(messages: unknown[]): Promise<boolean>
	overwriteAlphaMessages(messages: AlphaMessage[]): Promise<void>
}

interface TranscriptHost {
	getLiveTask(taskId: string): TranscriptTask | undefined
	postStateToWebview(): Promise<void>
	postMessageToWebview(message: ExtensionMessage): Promise<void>
	condenseTaskContext(taskId: string): Promise<void>
}

/** Gates let the renderer observe actual task and compaction transitions without timing sleeps. */
class TranscriptLifecycleAI {
	readonly id = "transcript-lifecycle-ui"
	mainRequests = 0
	summaryRequests = 0
	removeFromCache?: () => void
	private releaseMain?: () => void
	private mainGate?: Promise<void>
	private releaseSummary?: () => void
	private unattendedStreamGate?: Promise<void>
	private releaseUnattendedStream?: () => void
	unattendedRound: number | undefined

	holdMain(): void {
		this.mainGate = new Promise<void>((resolve) => {
			this.releaseMain = resolve
		})
	}

	continueMain(): void {
		this.releaseMain?.()
	}

	continueSummary(): void {
		this.releaseSummary?.()
	}

	holdUnattendedStream(): void {
		this.unattendedStreamGate = new Promise<void>((resolve) => {
			this.releaseUnattendedStream = resolve
		})
	}

	continueUnattendedStream(): void {
		this.releaseUnattendedStream?.()
	}

	async *createMessage(_systemPrompt: string, messages: unknown[], metadata?: { attemptId?: string }) {
		if (metadata?.attemptId === "title") {
			yield { type: "text" as const, text: "Transcript lifecycle fixture" }
			return
		}
		if (isDefaultCompactionRequest(messages)) {
			this.summaryRequests++
			await new Promise<void>((resolve) => {
				this.releaseSummary = resolve
			})
			yield { type: "text" as const, text: `Summary ${this.summaryRequests}: the fixture answer is 42.` }
			return
		}
		this.mainRequests++
		await this.mainGate
		this.mainGate = undefined
		if (this.unattendedRound !== undefined) {
			for (let chunk = 0; chunk < 120; chunk++) {
				yield { type: "text" as const, text: `Unattended streamed chunk ${chunk}. ` }
			}
			await this.unattendedStreamGate
			this.unattendedStreamGate = undefined
			yield {
				type: "text" as const,
				text: `\n\nUNATTENDED_FINAL_${this.unattendedRound}\n\n\`\`\`typescript\n${"const unattendedAnswer = 42\n".repeat(80)}\`\`\``,
			}
			return
		}
		yield {
			type: "text" as const,
			text: `The fixture answer is 42. Turn ${this.mainRequests}.\n\n${"ARCHIVE_EVIDENCE ".repeat(1_000)}`,
		}
	}

	getModel() {
		return { id: this.id, info: { contextWindow: 200_000, maxTokens: 4096, supportsPromptCache: false } }
	}

	async countTokens(content: unknown[]): Promise<number> {
		return content.reduce<number>((total, block) => total + Math.ceil(JSON.stringify(block).length / 4), 0)
	}

	async completePrompt(): Promise<string> {
		return ""
	}
}

suite("Transcript lifecycle renderer", function () {
	this.timeout(300_000)

	test("keeps a restored growing transcript mounted through compaction and hide/reveal", async () => {
		assert.equal(vscode.version, "1.141.0")
		assert.equal(process.env.ALPHA_E2E_PROVIDER_MODE, "scripted")
		assert.ok(process.env.ALPHA_UI_ACCEPTANCE_NONCE)
		const api = globalThis.api
		const original = api.getConfiguration()
		const workbench = vscode.workspace.getConfiguration("workbench")
		const originalTheme = workbench.get<string>("colorTheme")
		const host = (api as unknown as { sidebarProvider: TranscriptHost }).sidebarProvider
		const model = new TranscriptLifecycleAI()
		try {
			const taskId = await api.startNewTask({
				text: "Complete the local transcript lifecycle fixture. The fixture answer is 42.",
				configuration: {
					...original,
					apiProvider: "fake-ai",
					fakeAi: model,
					mode: "code",
					approvalMode: "auto",
					enableCheckpoints: false,
					requestDelaySeconds: 0,
					writeDelayMs: 0,
					autoCondenseContext: false,
					postTurnCondenseContextPercent: 0,
				},
			})
			await waitFor(() => host.getLiveTask(taskId)?.didComplete === true, { timeout: 30_000 })
			const task = host.getLiveTask(taskId)
			assert.ok(task)
			let row = 0
			const appendRows = async (count: number) => {
				const timestamp = Math.max(Date.now(), ...task.alphaMessages.map((message) => message.ts)) + 1
				const rows: AlphaMessage[] = Array.from({ length: count }, (_, index) => ({
					type: "say",
					say: "text",
					ts: timestamp + index,
					text: `Lifecycle fixture row ${++row}.\n\n\`\`\`typescript\nconst fixtureAnswer = 42\n\`\`\`\n\n${"Preserve the completed project evidence. ".repeat(8)}`,
					partial: false,
				}))
				await task.overwriteAlphaMessages([...task.alphaMessages, ...rows])
				await host.postStateToWebview()
			}
			await appendRows(1_200)
			await uiFixtureBarrier("transcript-selected", { version: vscode.version, taskId })
			// The selected task must exist before App hydrates and mounts ChatView, as on a developer refresh.
			await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction")
			await uiFixtureBarrier("transcript-hydrated", { version: vscode.version, taskId })
			for (const [index, cycle] of ["one", "two", "three"].entries()) {
				// UI rows do not increase model context. Retain actual older work so
				// each compaction has more to summarize than the previous summary alone.
				const archive = Array.from({ length: 6 }, (_, item) => [
					{
						role: "user",
						content: [{ type: "text", text: `Historical fixture ${cycle}-${item}: retain answer 42.` }],
					},
					{
						role: "assistant",
						content: [{ type: "text", text: `Historical answer 42. ${"ARCHIVE_EVIDENCE ".repeat(1_000)}` }],
					},
				]).flat()
				assert.equal(
					await task.overwriteApiConversationHistory([...task.apiConversationHistory, ...archive]),
					true,
				)
				model.holdMain()
				await api.sendMessage(`Continue fixture turn ${index + 2}, retaining the answer 42.`)
				await waitFor(() => model.mainRequests === index + 2, { timeout: 20_000 })
				await appendRows(320)
				await uiFixtureBarrier(`transcript-growing-${cycle}`, { version: vscode.version, taskId })
				model.continueMain()
				await waitFor(() => task.didComplete, { timeout: 30_000 })
				if (cycle === "three") {
					// Restored completed tasks expose this input boundary before manual compaction.
					await task.overwriteAlphaMessages([
						...task.alphaMessages,
						{
							type: "ask",
							ask: "resume_completed_task",
							ts: Math.max(Date.now(), ...task.alphaMessages.map((message) => message.ts)) + 1,
							text: "Continue the completed fixture when ready.",
							partial: false,
						},
					])
					await host.postStateToWebview()
				}
				await uiFixtureBarrier(`transcript-compact-${cycle}`, { version: vscode.version, taskId })
				// The third cycle starts through the UI, occupying the real global command lane during reload.
				let compacting: Promise<void> | undefined
				if (cycle !== "three") {
					await host.postMessageToWebview({ type: "condenseTaskContextStarted", text: taskId })
					compacting = host.condenseTaskContext(taskId)
					void compacting.catch(() => undefined)
				}
				await waitFor(() => model.summaryRequests === index + 1, { timeout: 20_000 })
				await uiFixtureBarrier(`transcript-busy-${cycle}`, { version: vscode.version, taskId })
				if (cycle === "three") {
					await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction")
					await uiFixtureBarrier("transcript-reloaded-busy", { version: vscode.version, taskId })
				}
				if (cycle === "two") {
					await vscode.commands.executeCommand("workbench.action.toggleSidebarVisibility")
					await appendRows(320)
					await uiFixtureBarrier("transcript-hidden", { version: vscode.version, taskId })
					await vscode.commands.executeCommand("alpha.SidebarProvider.focus")
					await uiFixtureBarrier("transcript-revealed", { version: vscode.version, taskId })
				}
				model.continueSummary()
				await compacting
				await waitFor(
					() =>
						task.alphaMessages.filter((message) => message.contextCondense?.condenseId).length ===
						index + 1,
					{ timeout: 30_000, description: "a real compaction receipt" },
				)
				await host.postStateToWebview()
				await uiFixtureBarrier(`transcript-compacted-${cycle}`, { version: vscode.version, taskId })
			}
			for (const [round, testCase] of UNATTENDED_TRANSCRIPT_CASES.entries()) {
				model.unattendedRound = round
				model.holdMain()
				model.holdUnattendedStream()
				await api.sendMessage(`Complete unattended fixture ${round}.`)
				await waitFor(() => model.mainRequests === round + 5, { timeout: 20_000 })
				if (testCase.mode === "hidden") {
					await vscode.commands.executeCommand("workbench.action.toggleSidebarVisibility")
				}
				await uiFixtureBarrier(unattendedStage("start", round), { version: vscode.version, taskId })
				for (let batch = 0; batch < 12; batch++) await appendRows(10)
				model.continueMain()
				await uiFixtureBarrier(unattendedStage("streaming", round), { version: vscode.version, taskId })
				model.continueUnattendedStream()
				await waitFor(() => task.didComplete, { timeout: 30_000 })
				await host.postStateToWebview()
				await uiFixtureBarrier(unattendedStage("complete", round), { version: vscode.version, taskId })
				if (testCase.mode === "hidden") await vscode.commands.executeCommand("alpha.SidebarProvider.focus")
				await uiFixtureBarrier(unattendedStage("returned", round), { version: vscode.version, taskId })
			}
			model.unattendedRound = undefined
			await uiFixtureBarrier("transcript-browse", { version: vscode.version, taskId })
			await appendRows(40)
			await uiFixtureBarrier("transcript-browse-appended", { version: vscode.version, taskId })
			await vscode.commands.executeCommand("alpha.plusButtonClicked", "sidebar")
			await uiFixtureBarrier("transcript-browse-away", { version: vscode.version, taskId })
			await uiFixtureBarrier("transcript-browse-reopened", { version: vscode.version, taskId })
			for (let round = 0; round < SELECTION_LAYOUT_ROUNDS; round++) {
				await uiFixtureBarrier(selectionLayoutStage("before", round), { version: vscode.version, taskId })
				if (round % 2 === 0) {
					// Following output evicts the selected oldest mounted row through the real transcript hook.
					await appendRows(4)
				} else {
					const messages = [...task.alphaMessages]
					const last = messages.at(-1)!
					const partial = round % 4 === 1
					const fence = "```"
					messages[messages.length - 1] = {
						...last,
						text: `${fence}typescript\n${`const selectionFixture = ${round}\n`.repeat(50)}${partial ? "" : fence}`,
						partial,
					}
					await task.overwriteAlphaMessages(messages)
					await host.postStateToWebview()
				}
				await uiFixtureBarrier(selectionLayoutStage("after", round), { version: vscode.version, taskId })
			}
			// Native trace completion is asynchronous; keep the owned host alive until the driver collects it.
			await uiFixtureBarrier("selection-layout-finished", { version: vscode.version, taskId })
			const turn = { runId: `rendered-${process.env.ALPHA_UI_ACCEPTANCE_NONCE}`, turnId: "folded-turn" }
			const timestamp = Math.max(Date.now(), ...task.alphaMessages.map((message) => message.ts)) + 1
			await task.overwriteAlphaMessages([
				{
					ts: timestamp,
					type: "say",
					say: "user_feedback",
					text: "TURN_OPENING_EVIDENCE",
					turn: { ...turn, inputKind: "start" },
				},
				{ ts: timestamp + 1, type: "say", say: "text", text: "TURN_COMMENTARY_EVIDENCE", turn },
				{
					ts: timestamp + 2,
					type: "ask",
					ask: "command",
					text: "echo TURN_COMMAND_EVIDENCE",
					isAnswered: true,
					turn,
				},
				{ ts: timestamp + 3, type: "say", say: "command_output", text: "TURN_COMMAND_OUTPUT_EVIDENCE", turn },
				{
					ts: timestamp + 4,
					type: "say",
					say: "user_feedback",
					text: "TURN_STEERING_EVIDENCE",
					turn: { ...turn, inputKind: "steer" },
				},
				{ ts: timestamp + 5, type: "say", say: "reasoning", text: "TURN_REASONING_EVIDENCE", turn },
				{
					ts: timestamp + 6,
					type: "say",
					say: "text",
					text: "TURN_FINAL_EVIDENCE",
					turn: { ...turn, terminalStatus: "completed" },
				},
			])
			await host.postStateToWebview()
			await uiFixtureBarrier("transcript-turn-disclosure", { version: vscode.version, taskId })
			for (const { stage, theme } of TURN_DISCLOSURE_THEMES) {
				await workbench.update("colorTheme", theme, vscode.ConfigurationTarget.Global)
				await uiFixtureBarrier(stage, { version: vscode.version, taskId })
			}
			assert.equal(model.mainRequests, 4 + UNATTENDED_TRANSCRIPT_CASES.length)
			assert.equal(model.summaryRequests, 3)
		} finally {
			model.continueMain()
			model.continueSummary()
			model.continueUnattendedStream()
			await api.clearCurrentTask().catch(() => undefined)
			await api.setConfiguration(original)
			model.removeFromCache?.()
			await workbench.update("colorTheme", originalTheme, vscode.ConfigurationTarget.Global)
		}
	})
})
