import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import type { AlphaMessage, ProviderSettings } from "@alpha-code/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { buildApiHandler, type ApiHandler } from "../../../api"
import { createApiStreamOutcome, type ApiStream, type ApiStreamChunk } from "../../../api/transform/stream"
import { AgentLifecycleJournal, type AgentLifecycleEventInput } from "../../agent/lifecycle/AgentLifecycleJournal"
import { readApiMessages } from "../../task-persistence/apiMessages"
import { readTaskMessages } from "../../task-persistence/taskMessages"
import { createTaskToolSurface } from "../../tools/TaskToolSurface"
import { ToolRegistry, type ToolDescriptor } from "../../tools/ToolRegistry"
import type { AlphaProvider } from "../../webview/AlphaProvider"
import { Task } from "../Task"
import { buildNativeToolsArrayWithRestrictions } from "../build-tools"

vi.mock("../../../api", async (original) => ({
	...(await original<typeof import("../../../api")>()),
	buildApiHandler: vi.fn(),
}))
vi.mock("../../ignore/AlphaIgnoreController", () => ({
	AlphaIgnoreController: class {
		async initialize() {}
		dispose() {}
	},
}))
vi.mock("../../protect/AlphaProtectedController", () => ({ AlphaProtectedController: class {} }))
vi.mock("../../context-tracking/FileContextTracker", () => ({
	FileContextTracker: class {
		dispose() {}
	},
}))
vi.mock("../../../integrations/editor/DiffViewProvider", () => ({
	DiffViewProvider: class {
		isEditing = false
		async reset() {}
		async revertChanges() {}
	},
}))
vi.mock("../../mentions/processUserContentMentions", () => ({
	processUserContentMentions: vi.fn(async ({ userContent }) => ({ content: userContent })),
}))
vi.mock("../../environment/getEnvironmentDetails", async (original) => ({
	...(await original<typeof import("../../environment/getEnvironmentDetails")>()),
	captureEnvironmentDetails: vi.fn(async () => ({ details: "", commit() {}, release() {} })),
}))
vi.mock("../../agent/CompletionHooks", async (original) => ({
	...(await original<typeof import("../../agent/CompletionHooks")>()),
	readCompletionHookConfig: vi.fn(() => ({ stop: [], subagentStop: [] })),
}))
vi.mock("../build-tools", async (original) => ({
	...(await original<typeof import("../build-tools")>()),
	buildNativeToolsArrayWithRestrictions: vi.fn(),
}))

type PreviewScript = (attempt: number, task: Task) => ApiStream
type TaskHooks = {
	getSystemPrompt: Task["getSystemPrompt"]
	deliverAgentMessages: Task["deliverAgentMessages"]
	maybeWaitForProviderRateLimit: Task["maybeWaitForProviderRateLimit"]
	maybeCompactAfterTurn: Task["maybeCompactAfterTurn"]
	appendAgentTurnEvent: Task["appendAgentTurnEvent"]
	flushAgentTurnEvents: Task["flushAgentTurnEvents"]
}

const cleanups: Array<() => Promise<void>> = []
const textRows = (messages: readonly AlphaMessage[]) =>
	messages.filter((message) => message.type === "say" && message.say === "text")

async function harness(script: PreviewScript, role: "primary" | "isolated-worker" = "primary") {
	const temporaryRoot = await fs.realpath(os.tmpdir())
	const storage = await fs.mkdtemp(path.join(temporaryRoot, "alpha-stream-preview-"))
	const cwd = path.join(storage, "workspace")
	await fs.mkdir(cwd)
	const taskId = "stream-preview"
	const journal = await AgentLifecycleJournal.open(taskId, storage)
	let task: Task | undefined
	let running: Promise<void> | undefined
	// Task weakly references its provider; the fixture owns it until termination and cleanup finish.
	let provider: AlphaProvider | undefined
	cleanups.push(async () => {
		await task?.abortTask(true).catch(() => undefined)
		await running?.catch(() => undefined)
		await task?.waitForTermination().catch(() => undefined)
		await journal.close()
		expect(path.dirname(path.resolve(storage))).toBe(path.resolve(temporaryRoot))
		expect(path.basename(storage)).toMatch(/^alpha-stream-preview-/)
		await fs.rm(storage, { recursive: true, force: true })
		provider = undefined
	})

	const effectUiSnapshots: AlphaMessage[][] = []
	const effect = vi.fn<ToolDescriptor["execute"]>(async ({ callbacks }) => {
		effectUiSnapshots.push(await readTaskMessages({ taskId, globalStoragePath: storage, requireExisting: true }))
		callbacks.pushToolResult("fixture effect completed")
	})
	const registry = new ToolRegistry({ includeBuiltIns: false })
	registry.register({
		name: "exec_command",
		aliases: [],
		schema: {
			type: "function",
			function: {
				name: "exec_command",
				description: "A synthetic serial effect",
				parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
			},
		},
		capabilities: { concurrency: "serial", sideEffects: "workspace", controlFlow: false, requiresApproval: true },
		execute: effect,
	})
	const surface = createTaskToolSurface({
		registry,
		mode: "code",
		applyProfile: false,
		approvalMode: "ask",
		autoApprovalEnabled: false,
		readGrant: { enabled: false, workspaceRoot: cwd, showIgnoredFiles: false },
		execution: { workspaceRoots: [cwd] },
	})
	const state = { mode: "code", autoApprovalEnabled: false, autoCondenseContext: false, requestDelaySeconds: 0 }
	provider = {
		context: { globalStorageUri: { fsPath: storage } },
		getState: async () => state,
		getValues: () => state,
		getSkillsManager: async () => undefined,
		getAgentLifecycleSnapshot: () => journal.getSnapshot(),
		replayAgentLifecycle: () => journal.replay(),
		publishAgentLifecycleEvent: async (input: AgentLifecycleEventInput, options?: { durable?: boolean }) => ({
			accepted: true,
			...(await journal.append(input, options)),
		}),
		postStateToWebview: vi.fn(async () => undefined),
		postStateToWebviewWithoutTaskHistory: vi.fn(async () => undefined),
		postMessageToWebview: vi.fn(async () => undefined),
		postTaskQueueToWebview: vi.fn(async () => undefined),
		updateTaskHistory: vi.fn(async () => undefined),
		prepareTaskCompletionLifecycle: vi.fn(async () => undefined),
		rollbackTaskCompletionLifecycle: vi.fn(async () => undefined),
		log: vi.fn(),
	} as unknown as AlphaProvider
	let attempts = 0
	const createMessage = vi.fn<ApiHandler["createMessage"]>(async function* () {
		if (!task) throw new Error("The preview fixture task has not been initialized")
		yield* script(++attempts, task)
	})
	const api: ApiHandler = {
		getModel: () => ({
			id: "preview-model",
			info: { contextWindow: 128_000, maxTokens: 4096, supportsPromptCache: false },
		}),
		countTokens: vi.fn(async () => 0),
		createMessage,
		streamCapabilities: { lifecycle: true, cancellation: true },
		dispose: vi.fn(),
	}
	vi.mocked(buildApiHandler).mockReturnValue(api)
	const configuration: ProviderSettings = {
		apiProvider: "openai",
		openAiModelId: "preview-model",
		openAiApiKey: "synthetic-preview-key",
	}
	task = new Task({
		provider,
		apiConfiguration: configuration,
		taskId,
		task: "Preview the response once.",
		taskMode: "code",
		taskApiConfigName: "preview-fixture",
		taskApprovalMode: "ask",
		toolApprovalReviewer: async () => ({ decision: "approve" }),
		workspacePath: cwd,
		...(role === "isolated-worker" ? { taskKind: "subagent", subagentRole: "worker" } : {}),
		startTask: false,
		enableCheckpoints: false,
		presentationModelCalls: false,
	})
	const currentTask = task
	const hooks = currentTask as unknown as TaskHooks
	vi.mocked(buildNativeToolsArrayWithRestrictions).mockImplementation(async () => ({
		tools: structuredClone([...surface.schemas]),
		allowedFunctionNames: [...surface.allowedFunctionNames],
		surface,
	}))
	vi.spyOn(hooks, "getSystemPrompt").mockResolvedValue("Follow the fixture instructions.")
	vi.spyOn(currentTask, "recordCompletionCandidate").mockImplementation(() => undefined)
	vi.spyOn(currentTask, "waitForCompletionGateDecision").mockResolvedValue({
		allowed: true,
		modelCanResolveRejection: true,
	})
	// Terminal promotion must not hide a preview that remained partial at EOF.
	vi.spyOn(currentTask, "presentCompletionResult").mockResolvedValue(undefined)
	vi.spyOn(currentTask, "finalizeTaskCompletion").mockImplementation(async () => {
		currentTask.markCompleted()
		return true
	})
	for (const method of [
		"deliverAgentMessages",
		"maybeWaitForProviderRateLimit",
		"maybeCompactAfterTurn",
		"appendAgentTurnEvent",
		"flushAgentTurnEvents",
	] as const) {
		vi.spyOn(hooks, method).mockImplementation(async () => undefined)
	}
	return {
		task: currentTask,
		effect,
		effectUiSnapshots,
		createMessage,
		run: () => {
			running = currentTask["ownBackgroundLifecycle"](
				"start",
				currentTask["initiateTaskLoop"]([{ type: "text", text: "Preview the response once." }]),
			)
			return running
		},
		uiHistory: () => readTaskMessages({ taskId, globalStoragePath: storage, requireExisting: true }),
		apiHistory: () => readApiMessages({ taskId, globalStoragePath: storage }),
	}
}

beforeEach(() => vi.clearAllMocks())
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup()
	vi.restoreAllMocks()
})

describe("Task streaming text previews", () => {
	it("keeps distinct provider messages through final promotion and transcript reload", async () => {
		const fixture = await harness(async function* (_attempt, task) {
			yield { type: "text", id: "first", outputIndex: 0, text: "First" }
			yield { type: "text", outputIndex: 0, text: " result." }
			await task["streamingPreviewQueue"]
			yield { type: "text", id: "last", outputIndex: 1, phase: "final_answer", text: "Second result." }
			await task["streamingPreviewQueue"]
			yield { type: "message_metadata", id: "first", outputIndex: 0, phase: "partial_answer" }
			yield createApiStreamOutcome({ status: "completed", semanticOutputObserved: true })
		})
		vi.mocked(fixture.task.presentCompletionResult).mockRestore()
		await fixture.run()

		for (const messages of [fixture.task.alphaMessages, await fixture.uiHistory()]) {
			const rows = messages.filter((message) => message.say === "text" || message.say === "completion_result")
			expect(rows.map(({ say, text }) => [say, text])).toEqual([
				["text", "First result."],
				["completion_result", "Second result."],
			])
			expect(rows.map((row) => row.partial)).toEqual([false, false])
			expect(rows.map((row) => row.assistantMessage)).toEqual([
				{ id: "first", outputIndex: 0, phase: "partial_answer" },
				{ id: "last", outputIndex: 1, phase: "final_answer" },
			])
		}
	})

	it("keeps the same thinking row across empty text and a metadata-only thinking part", async () => {
		const first = "I"
		const rest = " should check the result."
		const fixture = await harness(async function* (_attempt, task) {
			yield { type: "reasoning", text: first }
			await task["streamingPreviewQueue"]
			yield { type: "text", text: "" }
			yield { type: "reasoning", text: rest }
			yield {
				type: "reasoning",
				text: "",
				vscodeLmThinking: { value: "", metadata: { vscode_reasoning_done: true } },
			}
			await task["streamingPreviewQueue"]
			yield { type: "text", text: "Finished." }
			yield createApiStreamOutcome({ status: "completed", semanticOutputObserved: true })
		})
		const deliveries: AlphaMessage[] = []
		vi.mocked(fixture.task.providerRef.deref()!.postMessageToWebview).mockImplementation(async (message) => {
			if (message.alphaMessage?.say === "reasoning") deliveries.push(structuredClone(message.alphaMessage))
		})

		await fixture.run()

		expect(deliveries[0]).toMatchObject({ text: first, partial: true })
		expect(deliveries).toContainEqual(
			expect.objectContaining({ ts: deliveries[0].ts, text: first + rest, partial: true }),
		)
		expect((await fixture.uiHistory()).filter((message) => message.say === "reasoning")).toEqual([
			expect.objectContaining({ ts: deliveries[0].ts, text: first + rest, partial: false }),
		])
	})

	it("continues updating the same live reasoning row while its initial history publication is pending", async () => {
		const historyEntered = deferred()
		const releaseHistory = deferred()
		const suffixConsumed = deferred()
		const releaseStream = deferred()
		const fixture = await harness(async function* () {
			yield { type: "reasoning", text: "The" }
			await historyEntered.promise
			yield { type: "reasoning", text: " first check is still running." }
			suffixConsumed.resolve()
			await releaseStream.promise
			yield { type: "text", text: "Finished." }
			yield createApiStreamOutcome({ status: "completed", semanticOutputObserved: true })
		})
		const provider = fixture.task.providerRef.deref()!
		const deliveries: AlphaMessage[] = []
		vi.mocked(provider.postMessageToWebview).mockImplementation(async (message) => {
			if (message.alphaMessage?.say === "reasoning") deliveries.push(structuredClone(message.alphaMessage))
		})
		let historyBlocked = false
		provider.publishTaskHistoryUpdate = vi.fn(async () => {
			if (historyBlocked || !deliveries.some((message) => message.text === "The")) return
			historyBlocked = true
			historyEntered.resolve()
			await releaseHistory.promise
		})

		const run = fixture.run()
		try {
			await suffixConsumed.promise
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(deliveries).toHaveLength(2)
			expect(deliveries[0]).toMatchObject({ text: "The", partial: true })
			expect(deliveries[1]).toMatchObject({
				ts: deliveries[0].ts,
				text: "The first check is still running.",
				partial: true,
			})
		} finally {
			releaseHistory.resolve()
			releaseStream.resolve()
			await run
		}
		expect(fixture.task.isCompleted()).toBe(true)
		expect((await fixture.uiHistory()).filter((message) => message.say === "reasoning")).toEqual([
			expect.objectContaining({
				ts: deliveries[0].ts,
				text: "The first check is still running.",
				partial: false,
			}),
		])
	})

	it("keeps isolated worker paths redacted when reasoning is finalized and saved", async () => {
		const reasoning = `Checking .${path.sep}notes.txt.`
		const fixture = await harness(async function* (_attempt, task) {
			yield { type: "reasoning", text: `Checking ${path.join(task.cwd, "notes.txt")}.` }
			await task["streamingPreviewQueue"]
			expect(task.alphaMessages.find((message) => message.say === "reasoning")).toMatchObject({
				text: reasoning,
				partial: true,
			})
			yield { type: "text", text: "Finished." }
			yield createApiStreamOutcome({ status: "completed", semanticOutputObserved: true })
		}, "isolated-worker")

		await fixture.run()

		const reasoningRows = (await fixture.uiHistory()).filter((message) => message.say === "reasoning")
		expect(reasoningRows).toHaveLength(1)
		expect(reasoningRows[0]).toMatchObject({ text: reasoning, partial: false })
	})

	it.each(["settled", "in-flight"] as const)(
		"keeps one anchored text row across %s reasoning presentation",
		async (presentation) => {
			let firstTextTs: number | undefined
			let enterReasoning!: () => void
			const reasoningEntered = new Promise<void>((resolve) => {
				enterReasoning = resolve
			})
			let releaseReasoning!: () => void
			const reasoningReleased = new Promise<void>((resolve) => {
				releaseReasoning = resolve
			})
			const fixture = await harness(async function* (_attempt, task) {
				yield { type: "reasoning", text: "Checking the request." }
				yield { type: "text", text: "I" }
				await task["streamingPreviewQueue"]
				firstTextTs = textRows(task.alphaMessages).at(-1)?.ts
				expect(firstTextTs).toBeDefined()
				yield { type: "reasoning", text: "The ticket is available." }
				if (presentation === "settled") await task["streamingPreviewQueue"]
				else await reasoningEntered
				yield { type: "text", text: " checked the ticket." }
				releaseReasoning()
				await task["streamingPreviewQueue"]
				yield createApiStreamOutcome({ status: "completed", semanticOutputObserved: true })
			})
			if (presentation === "in-flight") {
				const say = fixture.task.say.bind(fixture.task)
				vi.spyOn(fixture.task, "say").mockImplementation(async (...args) => {
					const publication = say(...args)
					if (args[0] === "reasoning" && args[1]?.includes("The ticket is available.")) {
						enterReasoning()
						await reasoningReleased
					}
					return publication
				})
			}
			try {
				await fixture.run()
			} finally {
				releaseReasoning()
			}
			expect(textRows(await fixture.uiHistory()).map(({ ts, text, partial }) => ({ ts, text, partial }))).toEqual(
				[{ ts: firstTextTs, text: "I checked the ticket.", partial: false }],
			)
			expect(fixture.createMessage).toHaveBeenCalledOnce()
			expect(fixture.effect).not.toHaveBeenCalled()
		},
	)

	it.each(["complete", "incremental"] as const)(
		"keeps text around a %s tool call distinct and executes its provider ID once",
		async (format) => {
			const callId = "provider_preview_call_01"
			const args = JSON.stringify({ cmd: "fixture command" })
			const fixture = await harness(async function* (attempt, task) {
				if (attempt === 1) {
					yield { type: "text", text: "First. " }
					await task["streamingPreviewQueue"]
					yield { type: "reasoning", text: "Preparing the command." }
					const toolChunks: ApiStreamChunk[] =
						format === "complete"
							? [{ type: "tool_call", id: callId, name: "exec_command", arguments: args }]
							: [
									{ type: "tool_call_start", id: callId, name: "exec_command" },
									{ type: "tool_call_delta", id: callId, delta: args },
									{ type: "tool_call_end", id: callId },
								]
					yield* toolChunks
					yield { type: "reasoning", text: "Waiting for the command result." }
					yield { type: "text", text: "Second." }
				} else {
					yield { type: "text", text: "Final." }
				}
				await task["streamingPreviewQueue"]
				yield createApiStreamOutcome({ status: "completed", semanticOutputObserved: true })
			})

			await fixture.run()

			expect(fixture.task.isCompleted()).toBe(true)
			expect(fixture.createMessage).toHaveBeenCalledTimes(2)
			expect(fixture.effect).toHaveBeenCalledOnce()
			expect(fixture.effect.mock.calls[0]?.[0].call.id).toBe(callId)
			expect(
				textRows(fixture.effectUiSnapshots[0] ?? []).map(({ text, partial }) => ({ text, partial })),
			).toEqual([
				{ text: "First. ", partial: false },
				{ text: "Second.", partial: false },
			])
			expect(textRows(await fixture.uiHistory()).map(({ text, partial }) => ({ text, partial }))).toEqual([
				{ text: "First. ", partial: false },
				{ text: "Second.", partial: false },
				{ text: "Final.", partial: false },
			])
			const blocks = (await fixture.apiHistory()).flatMap((message) =>
				Array.isArray(message.content) ? message.content : [],
			)
			expect(blocks.filter((block) => block.type === "tool_use" && block.id === callId)).toHaveLength(1)
			expect(blocks.filter((block) => block.type === "tool_result" && block.tool_use_id === callId)).toHaveLength(
				1,
			)
		},
	)

	it("durably closes a text-only preview at EOF without completion promotion", async () => {
		const fixture = await harness(async function* (_attempt, task) {
			yield { type: "text", text: "Finished at EOF." }
			await task["streamingPreviewQueue"]
			yield createApiStreamOutcome({ status: "completed", semanticOutputObserved: true })
		})

		await fixture.run()

		expect(fixture.createMessage).toHaveBeenCalledOnce()
		expect(fixture.effect).not.toHaveBeenCalled()
		expect(textRows(await fixture.uiHistory()).map(({ text, partial }) => ({ text, partial }))).toEqual([
			{ text: "Finished at EOF.", partial: false },
		])
	})
})

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((finish) => {
		resolve = finish
	})
	return { promise, resolve }
}
