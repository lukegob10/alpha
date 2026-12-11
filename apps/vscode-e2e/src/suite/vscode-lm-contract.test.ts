import * as assert from "assert"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { randomUUID } from "node:crypto"
import * as vscode from "vscode"

import {
	AlphaCodeEventName,
	agentLifecycleEventSchema,
	type AgentLifecycleSnapshot,
	type AlphaCodeSettings,
	type ProviderSettings,
	type TaskReasoningPreference,
	type TaskReasoningProjection,
} from "@alpha-code/types"

import { assertRequestedHostVersion, setDefaultSuiteTimeout, type ExactTestHostVersion } from "./test-utils"
import { sleep, waitFor } from "./utils"
import { readBoundedJson } from "../scenarios/extensionWorkflowHost"
import { inspectTaskLifecycle, inspectToolTransactions } from "../scenarios/transactionAssertions"
import { withBoundedFixtureCleanup } from "./proportional-context-support"

type FixtureScenario =
	| "tool-followup"
	| "tool-followup-tail"
	| "tool-followup-tail-error"
	| "thinking-tool-followup"
	| "metadata-tool-followup"
	| "retry-settings"
	| "cancellation"
	| "error-recovery"
	| "no-choices-recovery"
	| "completion"

interface FixturePart {
	kind: "thinking" | "tool_call" | "tool_result" | "text" | "data" | "unknown"
	mimeType?: string
	bytes?: number[]
	callId?: string
	name?: string
	value?: string | string[]
	id?: string
	metadata?: Record<string, unknown>
	input?: unknown
	content?: FixturePart[]
}

interface PersistedFixtureMessage {
	role: string
	content?: Array<{ type: string; id?: string }>
	agentResponseItems?: Array<{ type: string; text?: string; vscodeLmThinking?: unknown }>
	vscodeLmStatefulMarker?: string
	agentResponseOutcome?: { status: string }
}

interface FixtureRequest {
	index: number
	scenario: FixtureScenario
	cancelled: boolean
	modelId: string
	configuration?: { reasoningEffort?: string }
	messages: Array<{ role: vscode.LanguageModelChatMessageRole; parts: FixturePart[] }>
	tools: string[]
}

interface VsCodeLmFixtureControl {
	reset(
		scenario: FixtureScenario,
		options?: { holdRequestIndexes?: number[]; holdAfterToolCallRequestIndexes?: number[] },
	): void
	getRequests(): FixtureRequest[]
	getEvents(): Array<{
		type: string
		requestIndex: number
		elapsedMs: number
		cancellationRequested?: boolean
	}>
	releaseRequest(requestIndex: number): void
	releaseToolCallTail(requestIndex: number): void
	releaseAll(): void
}

interface ContractTask {
	apiConfiguration: AlphaCodeSettings
	userMessageContent: Array<{ type: string; text?: string }>
	pushToolResultToUserContent(result: { type: "tool_result"; tool_use_id: string }): boolean
	getReasoningState(): TaskReasoningProjection
	abort?: boolean
	didComplete?: boolean
	isInitialized?: boolean
	isStreaming?: boolean
	isTaskLoopActive?: boolean
	isWaitingForFirstChunk?: boolean
	taskAsk?: { ask?: string }
	alphaMessages?: Array<{ ask?: string; say?: string; text?: string; partial?: boolean }>
	approveAsk(): void
	queueUserMessageDurably(text: string, images: string[], receiptId: string): Promise<boolean>
	steerQueuedUserMessage(messageId: string, expectedTurnId: string): Promise<void>
	deliverAgentMessages(): Promise<void>
	resumeCompletedTaskFollowup(text: string, images?: string[]): Promise<void>
	waitForTermination(): Promise<void>
	flushApiConversationHistoryPersistence(): Promise<void>
	currentAgentStep?: {
		snapshot: {
			context: {
				contextId: string
				retryAttempt: number
				provider: { modelId: string }
				policy: { digest: string; execution: { command: { allowedPrefixes: readonly string[] } } }
				instructions: { systemPrompt: string }
			}
			digests: { model: string; prompt: string; policy: string; tools: string }
		}
	}
}

interface ContractHostProvider {
	updateCustomInstructions(instructions?: string): Promise<void>
	setTaskReasoningPreference(
		taskId: string | undefined,
		preference: TaskReasoningPreference,
	): Promise<TaskReasoningProjection>
	getTaskWithId(
		taskId: string,
	): Promise<{ taskDirPath: string; historyItem: { reasoningPreference?: TaskReasoningPreference } }>
	getAgentLifecycleSnapshot(taskId: string | undefined): AgentLifecycleSnapshot | undefined
	showTaskWithId(taskId: string): Promise<void>
	getLiveTask(taskId: string): ContractTask | undefined
	getStateToPostToWebview(): Promise<{ currentTaskId?: string; mode?: string }>
}

const FIXTURE_VENDOR = "alpha-e2e"
const FIXTURE_MODEL_ID = "alpha-e2e-model"
const READ_PROOF_FILE = "alpha-e2e-stream-read-proof.txt"
const READ_PROOF = "ALPHA_E2E_EARLY_READ_PROOF"
const READ_COMMAND = `rg --no-config -n ${READ_PROOF} ${READ_PROOF_FILE}`
const CANCELLATION_PROOF = "ALPHA_E2E_CANCELLATION_STREAM_STARTED"
const COMPLETION_ASKS = new Set(["completion_result", "resume_completed_task"])
const MARKER_BYTES = [0, 255, 1, 128, 65]

function jsonObject(value: unknown): Record<string, unknown> {
	assert.ok(value && typeof value === "object" && !Array.isArray(value))
	return value as Record<string, unknown>
}

async function persistedEvidence(provider: ContractHostProvider, taskId: string) {
	const { taskDirPath } = await provider.getTaskWithId(taskId)
	const history = await readBoundedJson(path.join(taskDirPath, "api_conversation_history.json"))
	const events = await readBoundedJson(path.join(taskDirPath, "agent_lifecycle_events.jsonl"), true)
	assert.deepStrictEqual(inspectToolTransactions(history).errors, [])
	assert.deepStrictEqual(inspectTaskLifecycle(events, taskId, { apiHistory: history }).errors, [])
	return { history, events, taskDirPath }
}

const getHostProvider = (): ContractHostProvider => {
	const provider = (globalThis.api as unknown as { sidebarProvider?: ContractHostProvider }).sidebarProvider
	assert.ok(provider, "The extension API did not expose its host provider to the extension-host test")
	return provider
}

const getFixture = async (): Promise<VsCodeLmFixtureControl> => {
	const fixtureExtensionId = process.env.ALPHA_E2E_VSCODE_LM_FIXTURE_ID
	assert.ok(fixtureExtensionId, "ALPHA_E2E_VSCODE_LM_FIXTURE_ID was not provided by the E2E runner")
	const extension = vscode.extensions.getExtension<VsCodeLmFixtureControl>(fixtureExtensionId)
	assert.ok(extension, `VS Code LM fixture extension ${fixtureExtensionId} was not loaded`)
	return extension.isActive ? extension.exports : extension.activate()
}

const createConfiguration = (): AlphaCodeSettings => ({
	...globalThis.api.getConfiguration(),
	apiProvider: "vscode-lm",
	vsCodeLmModelSelector: {
		vendor: FIXTURE_VENDOR,
		family: FIXTURE_VENDOR,
		id: FIXTURE_MODEL_ID,
		version: "1.0.0",
	},
	vsCodeLmContextSize: 128_000,
	mode: "code",
	autoApprovalEnabled: true,
	alwaysAllowReadOnly: true,
	alwaysAllowReadOnlyOutsideWorkspace: true,
	requestDelaySeconds: 0,
	writeDelayMs: 0,
	enableCheckpoints: false,
})

const createCommandReadConfiguration = (): AlphaCodeSettings => ({
	...createConfiguration(),
	alwaysAllowExecute: true,
	allowedCommands: [READ_COMMAND],
})

const createReadProofFile = async (lineCount = 1): Promise<() => Promise<void>> => {
	const workspace = vscode.workspace.workspaceFolders?.[0]
	assert.ok(workspace, "The VS Code LM contract test has no workspace folder")
	const filePath = path.join(workspace.uri.fsPath, READ_PROOF_FILE)
	await fs.writeFile(filePath, `${READ_PROOF}\n`.repeat(lineCount), { encoding: "utf8", flag: "wx" })
	return async () => fs.rm(filePath, { force: true })
}

const getToolResultText = (request: FixtureRequest, callId: string): string => {
	const result = request.messages
		.flatMap((message) => message.parts)
		.find((part) => part.kind === "tool_result" && part.callId === callId)
	return result?.content?.map((part) => part.value ?? "").join("\n") ?? ""
}

const getTaskDiagnostics = async (provider: ContractHostProvider, fixture: VsCodeLmFixtureControl, taskId: string) => {
	const task = provider.getLiveTask(taskId)
	const state = await provider.getStateToPostToWebview()
	return {
		taskId,
		currentTaskId: state.currentTaskId,
		mode: state.mode,
		requestCount: fixture.getRequests().length,
		requests: fixture.getRequests().map(({ index, scenario, cancelled, tools, messages }) => ({
			index,
			scenario,
			cancelled,
			tools,
			toolResults: messages.flatMap((message) =>
				message.parts
					.filter((part) => part.kind === "tool_result")
					.map((part) => ({
						callId: part.callId,
						content: part.content
							?.map((item) => item.value ?? "")
							.join("\\n")
							.slice(0, 500),
					})),
			),
		})),
		fixtureEvents: fixture.getEvents(),
		isInitialized: task?.isInitialized,
		isTaskLoopActive: task?.isTaskLoopActive,
		isWaitingForFirstChunk: task?.isWaitingForFirstChunk,
		isStreaming: task?.isStreaming,
		didComplete: task?.didComplete,
		abort: task?.abort,
		taskAsk: task?.taskAsk?.ask,
		transcriptTail: task?.alphaMessages?.slice(-6).map(({ ask, say, text, partial }) => ({
			message: ask ?? say,
			partial,
			text: text?.slice(0, 500),
		})),
	}
}

const waitForRequestCount = async (
	provider: ContractHostProvider,
	fixture: VsCodeLmFixtureControl,
	taskId: string,
	count: number,
) =>
	waitFor(() => fixture.getRequests().length >= count, {
		timeout: 30_000,
		interval: 25,
		description: `VS Code LM fixture request ${count}`,
		onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
	})

const acceptCompletionBoundary = async (
	provider: ContractHostProvider,
	fixture: VsCodeLmFixtureControl,
	taskId: string,
	completedCount: () => number,
	expectedCompletedCount: number,
) => {
	await waitFor(
		() =>
			completedCount() >= expectedCompletedCount ||
			COMPLETION_ASKS.has(provider.getLiveTask(taskId)?.taskAsk?.ask ?? ""),
		{
			timeout: 30_000,
			interval: 25,
			description: `task ${taskId} completion boundary ${expectedCompletedCount}`,
			onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
		},
	)
	if (completedCount() < expectedCompletedCount) {
		const task = provider.getLiveTask(taskId)
		assert.ok(task, `Task ${taskId} disappeared before completion could be accepted`)
		task.approveAsk()
	}
	await waitFor(() => completedCount() >= expectedCompletedCount, {
		timeout: 30_000,
		interval: 25,
		description: `task ${taskId} to publish completion ${expectedCompletedCount}`,
		onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
	})
}

const settleCancelledFixtureRequest = async (fixture: VsCodeLmFixtureControl, hostVersion: ExactTestHostVersion) => {
	assert.equal(fixture.getRequests().length, 1, "Cancellation must not trigger another model request")
	if (hostVersion === "1.141.0") {
		await waitFor(
			() =>
				fixture
					.getEvents()
					.some(({ type, requestIndex }) => type === "provider-token-cancelled" && requestIndex === 0),
			{
				timeout: 10_000,
				interval: 25,
				description: "VS Code 1.141.0 to forward cancellation after sendRequest returned",
				onTimeout: () => ({ events: fixture.getEvents() }),
			},
		)
		assert.equal(fixture.getRequests()[0]?.cancelled, true, "VS Code 1.141.0 must cancel the provider token")
	} else {
		// The 1.125 host's startup RPC does not retain late cancellation. Release only this owned fixture,
		// after the caller has verified its local cancellation boundary, to observe the provider through completion.
		assert.equal(fixture.getRequests()[0]?.cancelled, false, "VS Code 1.125.0 does not forward late cancellation")
		assert.ok(!fixture.getEvents().some(({ type }) => type === "provider-token-cancelled"))
		assert.ok(!fixture.getEvents().some(({ type }) => type === "provider-request-returned"))
		fixture.releaseRequest(0)
	}
	await waitFor(
		() =>
			fixture
				.getEvents()
				.some(({ type, requestIndex }) => type === "provider-request-returned" && requestIndex === 0),
		{
			timeout: 10_000,
			interval: 25,
			description:
				hostVersion === "1.141.0"
					? "the cancelled provider to return without manual release"
					: "the legacy provider to return after explicit fixture release",
			onTimeout: () => ({ events: fixture.getEvents() }),
		},
	)
	assert.equal(fixture.getRequests()[0]?.cancelled, hostVersion === "1.141.0")
	assert.equal(
		fixture.getEvents().some(({ type, requestIndex }) => type === "provider-wait-released" && requestIndex === 0),
		hostVersion === "1.125.0",
		"Only the legacy host contract may require explicit fixture release",
	)
	if (hostVersion === "1.125.0") {
		assert.ok(!fixture.getEvents().some(({ type }) => type === "provider-token-cancelled"))
	}
}

suite("Alpha VS Code LM exact-host contract", function () {
	setDefaultSuiteTimeout(this)

	let fixture: VsCodeLmFixtureControl
	let hostVersion: ExactTestHostVersion

	suiteSetup(async () => {
		hostVersion = assertRequestedHostVersion(vscode.version, process.env.ALPHA_E2E_EXPECTED_VSCODE_VERSION)
		fixture = await getFixture()
	})

	teardown(async () => {
		fixture.releaseAll()
		await globalThis.api.clearCurrentTask().catch(() => undefined)
	})

	test("persists independent reasoning and omits unverified LM effort without changing model or profile", async () => {
		const provider = getHostProvider()
		fixture.reset("completion", { holdRequestIndexes: [0] })
		let completedCount = 0
		const onTaskCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
		try {
			const taskId = await globalThis.api.startNewTask({
				configuration: createConfiguration(),
				text: "Complete this reasoning contract fixture.",
			})
			await waitForRequestCount(provider, fixture, taskId, 1)
			const task = provider.getLiveTask(taskId)!
			const profile = structuredClone(task.apiConfiguration)
			const requested = { kind: "effort", effort: "high" } as const
			const state = await provider.setTaskReasoningPreference(taskId, requested)
			assert.deepStrictEqual(state.requested, requested)
			assert.equal(state.capabilities.kind, "unavailable")
			assert.notDeepStrictEqual(state.effective, requested)
			assert.deepStrictEqual(task.apiConfiguration, profile)
			assert.equal(fixture.getRequests().length, 1, "Selecting reasoning must not restart the request")
			assert.equal(fixture.getRequests()[0]!.modelId, FIXTURE_MODEL_ID)
			assert.equal(fixture.getRequests()[0]!.configuration?.reasoningEffort, undefined)
			fixture.releaseAll()
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
			assert.deepStrictEqual((await provider.getTaskWithId(taskId)).historyItem.reasoningPreference, requested)
			await globalThis.api.clearCurrentTask()
			await provider.showTaskWithId(taskId)
			assert.deepStrictEqual(provider.getLiveTask(taskId)?.getReasoningState().requested, requested)
		} finally {
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
			await provider.setTaskReasoningPreference(undefined, { kind: "default" })
		}
	})

	test("matches the requested host's late cancellation contract at the direct LM boundary", async () => {
		fixture.reset("cancellation")
		const [model] = await vscode.lm.selectChatModels({
			vendor: FIXTURE_VENDOR,
			family: FIXTURE_VENDOR,
			id: FIXTURE_MODEL_ID,
			version: "1.0.0",
		})
		assert.ok(model, "The direct VS Code LM fixture model was not selectable")
		const cancellation = new vscode.CancellationTokenSource()
		let responseIterator: AsyncIterator<unknown> | undefined

		try {
			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User(`Characterize late cancellation on VS Code ${hostVersion}.`)],
				{ justification: "Alpha exact-host cancellation contract test" },
				cancellation.token,
			)
			responseIterator = response.stream[Symbol.asyncIterator]()
			const firstPart = await responseIterator.next()
			assert.equal(firstPart.done, false)
			assert.ok(firstPart.value instanceof vscode.LanguageModelTextPart)
			assert.equal(firstPart.value.value, CANCELLATION_PROOF)
			const pendingRead = responseIterator.next().catch((error) => error)
			await waitFor(() => fixture.getRequests().length === 1, {
				timeout: 10_000,
				interval: 25,
				description: "the direct VS Code LM fixture request",
				onTimeout: () => ({ events: fixture.getEvents() }),
			})

			cancellation.cancel()
			assert.equal(cancellation.token.isCancellationRequested, true)
			await settleCancelledFixtureRequest(fixture, hostVersion)
			await pendingRead
		} finally {
			fixture.releaseAll()
			await responseIterator?.return?.()
			cancellation.dispose()
		}
	})

	test("recovers no-choices without Continue while tool auto-approval is disabled", async () => {
		const provider = getHostProvider()
		fixture.reset("no-choices-recovery")
		let completedCount = 0
		const onTaskCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
		try {
			const taskId = await globalThis.api.startNewTask({
				configuration: { ...createConfiguration(), autoApprovalEnabled: false },
				text: "Recover this empty response and finish the same task.",
			})
			await waitForRequestCount(provider, fixture, taskId, 2)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
			assert.equal(fixture.getRequests().length, 2)
			assert.ok(!provider.getLiveTask(taskId)?.alphaMessages?.some(({ ask }) => ask === "api_req_failed"))
			assert.deepStrictEqual(fixture.getRequests()[1]!.messages, fixture.getRequests()[0]!.messages)
		} finally {
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
		}
	})

	test("carries tool call and result through VS Code LM, then resumes a completed task with the follow-up", async () => {
		const provider = getHostProvider()
		const cleanupReadProof = await createReadProofFile()
		fixture.reset("tool-followup", { holdRequestIndexes: [0, 1] })
		const guidance = "Check the results already available, then continue remaining work."
		let taskWithHook: ContractTask | undefined
		let originalPublish: ContractTask["pushToolResultToUserContent"] | undefined
		let completedCount = 0
		const onTaskCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onTaskCompleted)

		try {
			const taskId = await globalThis.api.startNewTask({
				configuration: createCommandReadConfiguration(),
				text: "Search this workspace for the read proof, complete, then accept a same-task follow-up.",
			})
			const initialTask = provider.getLiveTask(taskId)
			assert.ok(initialTask, "The VS Code LM task was not registered with the extension host")

			await waitForRequestCount(provider, fixture, taskId, 1)
			taskWithHook = initialTask
			const publish = initialTask.pushToolResultToUserContent
			originalPublish = publish
			initialTask.pushToolResultToUserContent = (result) => {
				if (result.tool_use_id === "alpha-e2e-command-read-1") {
					// Reproduce host progress feedback arriving before receipt publication.
					initialTask.userMessageContent.push({ type: "text", text: guidance })
				}
				return publish.call(initialTask, result)
			}
			fixture.releaseRequest(0)
			await waitForRequestCount(provider, fixture, taskId, 2)
			const [firstRequest, secondRequest] = fixture.getRequests()
			assert.ok(firstRequest, "The initial VS Code LM request was not recorded")
			assert.ok(secondRequest, "The tool-result VS Code LM request was not recorded")
			assert.ok(
				firstRequest.tools.includes("exec_command"),
				"Alpha did not offer exec_command through VS Code LM",
			)
			assert.ok(
				!firstRequest.tools.includes("attempt_completion"),
				"Alpha exposed the retired attempt_completion tool through VS Code LM",
			)

			const callMessageIndex = secondRequest.messages.findIndex((message) =>
				message.parts.some((part) => part.kind === "tool_call" && part.callId === "alpha-e2e-command-read-1"),
			)
			const resultMessageIndex = secondRequest.messages.findIndex((message) =>
				message.parts.some((part) => part.kind === "tool_result" && part.callId === "alpha-e2e-command-read-1"),
			)
			assert.ok(callMessageIndex >= 0, "The second VS Code LM request omitted the assistant exec_command call")
			assert.ok(resultMessageIndex > callMessageIndex, "The tool result did not follow its tool call")
			assert.equal(resultMessageIndex, callMessageIndex + 1, "User context separated the tool call and result")
			const continuationParts = secondRequest.messages[resultMessageIndex]!.parts
			assert.equal(continuationParts[0]?.kind, "tool_result", "Host feedback preceded the terminal receipt")
			assert.ok(
				continuationParts.some((part) => part.kind === "text" && part.value === guidance),
				"The request projection discarded the host feedback instead of retaining it after the result",
			)
			assert.equal(secondRequest.messages[callMessageIndex]!.role, vscode.LanguageModelChatMessageRole.Assistant)
			assert.equal(secondRequest.messages[resultMessageIndex]!.role, vscode.LanguageModelChatMessageRole.User)
			assert.ok(
				getToolResultText(secondRequest, "alpha-e2e-command-read-1").includes(READ_PROOF),
				`The VS Code LM tool result omitted content read from the workspace fixture: ${JSON.stringify(
					getToolResultText(secondRequest, "alpha-e2e-command-read-1"),
				)}`,
			)

			await sleep(150)
			assert.equal(fixture.getRequests().length, 2, "A held response unexpectedly triggered another API request")
			fixture.releaseRequest(1)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
			assert.ok(
				initialTask.alphaMessages?.some(
					(message) =>
						(message.say === "text" || message.say === "completion_result") &&
						!message.partial &&
						message.text === "The VS Code LM contract turn completed.",
				),
				"Ordinary assistant text was not retained as the completed VS Code LM answer",
			)

			await initialTask.resumeCompletedTaskFollowup("Evaluate the completed answer and keep this exact task ID.")
			await waitForRequestCount(provider, fixture, taskId, 3)
			assert.deepStrictEqual(globalThis.api.getCurrentTaskStack(), [taskId])
			assert.strictEqual(
				provider.getLiveTask(taskId),
				initialTask,
				"The completed follow-up replaced the live task instead of resuming it",
			)
			const followupRequest = fixture.getRequests()[2]
			assert.ok(followupRequest, "The same-task follow-up VS Code LM request was not recorded")
			assert.ok(
				followupRequest.messages.some((message) =>
					message.parts.some(
						(part) =>
							part.kind === "text" &&
							part.value?.includes("Evaluate the completed answer and keep this exact task ID."),
					),
				),
				"The same-task follow-up text never crossed the VS Code LM boundary",
			)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 2)
			assert.ok(
				initialTask.alphaMessages?.some(
					(message) =>
						(message.say === "text" || message.say === "completion_result") &&
						!message.partial &&
						message.text === "The same-task follow-up completed through VS Code LM.",
				),
				"Ordinary assistant text from the same-task follow-up was not retained",
			)
		} finally {
			if (taskWithHook && originalPublish) taskWithHook.pushToolResultToUserContent = originalPublish
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
			await cleanupReadProof()
		}
	})

	test("preserves host thinking fields before tools through persistence and task reload", async () => {
		const provider = getHostProvider()
		const cleanupReadProof = await createReadProofFile()
		fixture.reset("thinking-tool-followup", { holdRequestIndexes: [1] })
		const thinking = [
			{ value: "I", id: "fixture-thinking-1", metadata: { vscode_thinking_origin_api: "responses" } },
			{
				value: [" will read", "the fixture"],
				id: "fixture-thinking-1",
				metadata: { fixture: { signature: "synthetic-signature", ordinal: 1 } },
			},
			{
				value: "",
				id: "fixture-thinking-1",
				metadata: { signature: "synthetic-final-signature", _completeThinking: true },
			},
		]
		const callId = "alpha-e2e-command-read-1"
		const persistedThinking = thinking.map((part) => ({
			...part,
			modelId: FIXTURE_MODEL_ID,
			modelVendor: FIXTURE_VENDOR,
			modelVersion: "1.0.0",
		}))
		const expectedParts = [
			...thinking.map((part) => ({ kind: "thinking", ...part })),
			{ kind: "tool_call", callId, name: "exec_command", input: { cmd: READ_COMMAND } },
		]
		const assertThinkingReplay = (request: FixtureRequest) => {
			const assistantIndex = request.messages.findIndex((message) =>
				message.parts.some((part) => part.kind === "tool_call" && part.callId === callId),
			)
			assert.ok(assistantIndex >= 0, "The VS Code LM request omitted the persisted assistant tool call")
			assert.equal(request.messages[assistantIndex]!.role, vscode.LanguageModelChatMessageRole.Assistant)
			assert.deepStrictEqual(
				request.messages[assistantIndex]!.parts,
				expectedParts,
				"Host thinking values, IDs, metadata, and order must survive the provider round trip",
			)
			const resultIndex = request.messages.findIndex((message) =>
				message.parts.some((part) => part.kind === "tool_result" && part.callId === callId),
			)
			assert.ok(resultIndex > assistantIndex, "The tool result must follow the complete thinking/tool message")
			assert.ok(getToolResultText(request, callId).includes(READ_PROOF))
		}
		let completedCount = 0
		const onTaskCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onTaskCompleted)

		try {
			const taskId = await globalThis.api.startNewTask({
				configuration: createCommandReadConfiguration(),
				text: "Preserve the fixture thinking while reading the workspace proof, then finish.",
			})
			const initialTask = provider.getLiveTask(taskId)
			await waitForRequestCount(provider, fixture, taskId, 2)
			const assertFullThinkingRow = () =>
				assert.deepStrictEqual(
					provider
						.getLiveTask(taskId)
						?.alphaMessages?.filter((row) => row.say === "reasoning")
						.map((row) => row.text),
					["I will read\nthe fixture"],
				)
			assertFullThinkingRow()
			assertThinkingReplay(fixture.getRequests()[1]!)

			const { taskDirPath } = await provider.getTaskWithId(taskId)
			const history: PersistedFixtureMessage[] = JSON.parse(
				await fs.readFile(path.join(taskDirPath, "api_conversation_history.json"), "utf8"),
			)
			const assistant = history.find(
				(message) =>
					message.role === "assistant" &&
					message.content?.some((part) => part.type === "tool_use" && part.id === callId),
			)
			assert.ok(assistant, "The authoritative transcript omitted the thinking/tool assistant message")
			assert.deepStrictEqual(assistant.content, [
				...persistedThinking.map((part) => ({ type: "vscode_lm_thinking", ...part })),
				{ type: "tool_use", id: callId, name: "exec_command", input: { cmd: READ_COMMAND } },
			])
			const canonical = assistant.agentResponseItems?.filter(
				(item) => item.type === "reasoning" || item.type === "tool_call",
			)
			assert.deepStrictEqual(
				canonical?.map((item) => item.type),
				["reasoning", "reasoning", "reasoning", "tool_call"],
			)
			assert.deepStrictEqual(
				canonical?.filter((item) => item.type === "reasoning").map((item) => item.vscodeLmThinking),
				persistedThinking,
				"Canonical response evidence must retain all host parts even when their IDs match",
			)
			assert.deepStrictEqual(
				canonical?.filter((item) => item.type === "reasoning").map((item) => item.text),
				["I", " will read\nthe fixture", ""],
			)

			fixture.releaseRequest(1)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
			await globalThis.api.clearCurrentTask()
			await provider.showTaskWithId(taskId)
			assert.notStrictEqual(provider.getLiveTask(taskId), initialTask, "Reload must create a fresh task instance")
			await waitFor(() => provider.getLiveTask(taskId)?.isInitialized === true, { timeout: 10_000 })
			assertFullThinkingRow()
			assert.equal(fixture.getRequests().length, 2, "Reload must not start an unsolicited provider request")
			await globalThis.api.sendMessage("Continue from the saved thinking fixture and finish briefly.")
			await waitForRequestCount(provider, fixture, taskId, 3)
			assertThinkingReplay(fixture.getRequests()[2]!)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 2)
			assert.equal(fixture.getRequests().length, 3, "Thinking replay must not add task requests")
		} finally {
			fixture.releaseAll()
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
			await cleanupReadProof()
		}
	})

	test("steers after a tool result commits and starts the next call without a Continue prompt", async () => {
		const provider = getHostProvider()
		const cleanupReadProof = await createReadProofFile()
		const originalRequest = "Find the workspace proof and report it."
		const guidance = "Also include the name of the file containing the proof."
		fixture.reset("tool-followup", { holdRequestIndexes: [0, 1] })
		let completed = 0
		const onCompleted = () => completed++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onCompleted)
		try {
			const taskId = await globalThis.api.startNewTask({
				configuration: createCommandReadConfiguration(),
				text: originalRequest,
			})
			await waitForRequestCount(provider, fixture, taskId, 1)
			const task = provider.getLiveTask(taskId)!
			const turnId = provider.getAgentLifecycleSnapshot(taskId)?.turnId
			assert.ok(turnId)
			const deliver = task.deliverAgentMessages
			try {
				// Hold the next provider admission at the first await after its tool result is durable.
				task.deliverAgentMessages = async () => {
					task.deliverAgentMessages = deliver
					await deliver.call(task)
					assert.ok(await task.queueUserMessageDurably(guidance, [], "steer-after-result"))
					await task.steerQueuedUserMessage("steer-after-result", turnId)
				}
				fixture.releaseRequest(0)
				await waitFor(() => fixture.getRequests().length >= 2 || task.taskAsk?.ask === "resume_task", {
					timeout: 15_000,
					interval: 25,
					description: "the steered request or its recovery prompt",
					onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
				})
				assert.deepEqual(
					task.alphaMessages?.filter(({ say }) => say === "error").map(({ text }) => text),
					[],
				)
				assert.notEqual(task.taskAsk?.ask, "resume_task")
				assert.equal(provider.getAgentLifecycleSnapshot(taskId)?.turnId, turnId)
				const request = fixture.getRequests()[1]!
				const userTexts = request.messages
					.filter((message) => message.role === vscode.LanguageModelChatMessageRole.User)
					.flatMap((message) =>
						message.parts.filter((part) => part.kind === "text").map((part) => part.value),
					)
				const originalIndex = userTexts.findIndex((text) => text?.includes(originalRequest))
				assert.ok(originalIndex >= 0, "The steered provider request lost the original assignment")
				assert.ok(userTexts.findIndex((text) => text?.includes(guidance)) > originalIndex)
				assert.equal(JSON.stringify(request.messages).split(guidance).length - 1, 1)
				assert.ok(getToolResultText(request, "alpha-e2e-command-read-1").includes(READ_PROOF))
				fixture.releaseRequest(1)
				await acceptCompletionBoundary(provider, fixture, taskId, () => completed, 1)
				await task.waitForTermination()
				assert.equal(fixture.getRequests().length, 2)
			} finally {
				task.deliverAgentMessages = deliver
			}
		} finally {
			fixture.releaseAll()
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onCompleted)
			await cleanupReadProof()
		}
	})

	const verifyHeldReadTail = async (tail: "complete" | "fail" | "steer") => {
		const provider = getHostProvider()
		const callId = "alpha-e2e-command-read-1"
		const guidance = "Use the result already available and answer the revised question."
		// Force bounded output to spill so physical execution can be observed independently of UI publication.
		const proofLines = 400
		const cleanupReadProof = await createReadProofFile(proofLines)
		fixture.reset(tail === "fail" ? "tool-followup-tail-error" : "tool-followup-tail", {
			holdAfterToolCallRequestIndexes: [0],
		})
		let completedCount = 0
		const onTaskCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onTaskCompleted)

		try {
			const taskStartedAt = Date.now()
			const taskId = await globalThis.api.startNewTask({
				configuration: createCommandReadConfiguration(),
				text: "Search this workspace for the read proof and report what you found.",
			})
			await waitForRequestCount(provider, fixture, taskId, 1)
			await waitFor(() => fixture.getEvents().some((event) => event.type === "provider-tool-call-reported"), {
				timeout: 10_000,
				interval: 25,
				description: "the fixture to report its complete exec_command item",
				onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
			})
			const toolCallReportedAt = fixture
				.getEvents()
				.find((event) => event.requestIndex === 0 && event.type === "provider-tool-call-reported")?.elapsedMs
			assert.ok(toolCallReportedAt !== undefined, "The fixture did not timestamp its completed exec_command item")
			await waitFor(
				() => provider.getAgentLifecycleSnapshot(taskId)?.effectStartedToolCallIds.includes(callId) ?? false,
				{
					timeout: 10_000,
					interval: 25,
					description: "the isolated exec_command effect to start before provider completion",
					onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
				},
			)
			const effectObservedAtMs = Date.now() - taskStartedAt
			const { taskDirPath } = await provider.getTaskWithId(taskId)
			const outputDirectory = path.join(taskDirPath, "command-output")
			const expectedOutput = Array.from({ length: proofLines }, (_, index) => `${index + 1}:${READ_PROOF}`).join(
				"\n",
			)
			await waitFor(
				async () => {
					const files = await fs.readdir(outputDirectory).catch((error: NodeJS.ErrnoException) => {
						if (error.code === "ENOENT") return []
						throw error
					})
					const outputFile = files.find((file) => file.startsWith("cmd-") && file.endsWith(".txt"))
					if (!outputFile) return false
					const output = await fs.readFile(path.join(outputDirectory, outputFile), "utf8")
					return output.replace(/\r\n/g, "\n").trimEnd() === expectedOutput
				},
				{
					timeout: 10_000,
					interval: 25,
					description: "the isolated rg read to return the workspace proof before provider completion",
					onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
				},
			)
			assert.equal(
				provider.getLiveTask(taskId)?.alphaMessages?.some(({ say }) => say === "command_output"),
				false,
				"Read presentation must wait for the assistant response to be durably saved",
			)
			assert.ok(
				!provider.getAgentLifecycleSnapshot(taskId)?.terminalToolCallIds.includes(callId),
				"The early read must withhold its terminal receipt until the assistant response boundary",
			)

			const heldEvents = fixture.getEvents()
			assert.ok(
				!heldEvents.some(
					(event) =>
						event.requestIndex === 0 &&
						(event.type === "provider-tail-released" || event.type === "provider-request-returned"),
				),
				"The provider response tail returned before the read effect began",
			)
			console.info(
				JSON.stringify({
					metric: "held-tail audited exec_command read",
					providerToolCallReportedAtMs: toolCallReportedAt,
					effectObservedAtMs,
					observedOverlapAfterToolCallMs: Math.max(0, effectObservedAtMs - toolCallReportedAt),
					tailReleasedBeforeEffect: false,
				}),
			)
			assert.deepStrictEqual(
				provider.getAgentLifecycleSnapshot(taskId)?.effectStartedToolCallIds.filter((id) => id === callId),
				[callId],
				"The read effect should start once while the tail remains held",
			)
			assert.equal(
				fixture.getRequests().length,
				1,
				"A tool-result request must wait for the assistant response boundary",
			)

			const turnId = provider.getAgentLifecycleSnapshot(taskId)?.turnId
			if (tail === "steer") {
				const task = provider.getLiveTask(taskId)!
				assert.ok(turnId)
				assert.ok(await task.queueUserMessageDurably(guidance, [], "held-read-steer"))
				await task.steerQueuedUserMessage("held-read-steer", turnId)
			}
			fixture.releaseToolCallTail(0)
			if (tail === "fail") {
				await waitFor(
					() =>
						fixture.getRequests().length >= 2 ||
						provider.getLiveTask(taskId)?.taskAsk?.ask === "resume_task",
					{
						timeout: 30_000,
						description: "the failed tail to persist its result and reach automatic or explicit recovery",
						onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
					},
				)
				if (fixture.getRequests().length < 2)
					await globalThis.api.sendMessage("Continue using the read result already recorded for this task.")
			}
			await waitForRequestCount(provider, fixture, taskId, 2)
			const toolResultRequest = fixture.getRequests()[1]
			assert.ok(toolResultRequest, "The follow-up request containing the read result was not recorded")
			if (tail === "steer") {
				assert.equal(JSON.stringify(toolResultRequest.messages).split(guidance).length - 1, 1)
				assert.equal(provider.getAgentLifecycleSnapshot(taskId)?.turnId, turnId)
				assert.ok(
					!provider
						.getLiveTask(taskId)
						?.alphaMessages?.some(
							({ ask, say }) => ask === "resume_task" || ask === "api_req_failed" || say === "error",
						),
				)
			}
			const callMessageIndex = toolResultRequest.messages.findIndex((message) =>
				message.parts.some((part) => part.kind === "tool_call" && part.callId === callId),
			)
			const resultMessageIndex = toolResultRequest.messages.findIndex((message) =>
				message.parts.some((part) => part.kind === "tool_result" && part.callId === callId),
			)
			assert.ok(callMessageIndex >= 0, "The assistant tool call was not persisted before the result")
			assert.ok(resultMessageIndex > callMessageIndex, "The tool result did not follow its assistant tool call")
			assert.equal(
				toolResultRequest.messages[callMessageIndex]!.role,
				vscode.LanguageModelChatMessageRole.Assistant,
			)
			assert.equal(toolResultRequest.messages[resultMessageIndex]!.role, vscode.LanguageModelChatMessageRole.User)
			const resultPart = toolResultRequest.messages[resultMessageIndex]!.parts.find(
				(part) => part.kind === "tool_result" && part.callId === callId,
			)
			assert.ok(resultPart?.content?.some((part) => part.kind === "text" && Boolean(part.value)))
			const resultText = getToolResultText(toolResultRequest, callId)
			assert.ok(resultText.includes(READ_PROOF), "The next request must contain the completed read's output")
			assert.equal(
				provider
					.getLiveTask(taskId)
					?.alphaMessages?.filter(({ say, text }) => say === "command_output" && text?.includes(READ_PROOF))
					.length,
				1,
				"The read presentation must reflect the terminal result",
			)

			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
			const task = provider.getLiveTask(taskId)!
			await task.waitForTermination()
			await task.flushApiConversationHistoryPersistence()
			const { history, events } = await persistedEvidence(provider, taskId)
			assert.ok(Array.isArray(events))
			// Explicit recovery starts a new turn. Its current snapshot intentionally omits
			// the failed turn's tools; exactly-once evidence belongs to the durable task journal.
			const taskEvents = events
				.map((event: unknown) => agentLifecycleEventSchema.parse(event))
				.filter((event) => event.taskId === taskId)
			assert.equal(
				taskEvents.filter(
					(event) => event.type === "tool_effect_started" && event.payload.toolCallId === callId,
				).length,
				1,
			)
			const results = taskEvents
				.filter((event) => event.type === "tool_result_recorded")
				.map((event) => event.payload.item)
				.filter((item) => item.toolCallId === callId)
			assert.equal(results.length, 1)
			assert.equal(results[0]!.status, "success")
			if (tail === "fail") {
				assert.ok(Array.isArray(history))
				assert.equal(
					history.filter(
						(message: PersistedFixtureMessage) => message.agentResponseOutcome?.status === "failed",
					).length,
					1,
					"The interrupted response must remain failed after the healthy continuation",
				)
				assert.equal(fixture.getRequests().length, 2, "Recovery must use one bounded continuation")
				await globalThis.api.clearCurrentTask()
				await provider.showTaskWithId(taskId)
				await globalThis.api.sendMessage("Finish briefly from the durable read result after reload.")
				await waitForRequestCount(provider, fixture, taskId, 3)
				await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 2)
				assert.equal(
					fixture
						.getRequests()[2]!
						.messages.flatMap(({ parts }) => parts)
						.filter((part) => part.kind === "tool_result" && part.callId === callId).length,
					1,
				)
				await provider.getLiveTask(taskId)!.waitForTermination()
				await persistedEvidence(provider, taskId)
			}
		} finally {
			fixture.releaseToolCallTail(0)
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
			await cleanupReadProof()
		}
	}
	test("starts one audited read before the held LM tail completes", () => verifyHeldReadTail("complete"))
	test("persists one completed read when the held LM tail fails and reloads a healthy continuation", () =>
		verifyHeldReadTail("fail"))
	test("continues the same turn with queued steering and a tool receipt while the LM tail is held", () =>
		verifyHeldReadTail("steer"))

	test("settles Alpha cancellation on the requested host and starts a healthy recovery task", async () => {
		const provider = getHostProvider()
		fixture.reset("cancellation")

		try {
			const cancelledTaskId = await globalThis.api.startNewTask({
				configuration: createConfiguration(),
				text: "Hold this VS Code LM response until cancellation.",
			})
			await waitForRequestCount(provider, fixture, cancelledTaskId, 1)
			// Observing a streamed part proves Stop occurs after the host's sendRequest startup RPC completed.
			await waitFor(
				() =>
					provider
						.getLiveTask(cancelledTaskId)
						?.alphaMessages?.some(
							({ say, text }) => say === "text" && text?.includes(CANCELLATION_PROOF),
						) === true,
				{
					timeout: 10_000,
					interval: 25,
					description: "Alpha to consume the fixture's first streamed part before cancellation",
					onTimeout: () => getTaskDiagnostics(provider, fixture, cancelledTaskId),
				},
			)
			let cancelSettled = false
			const cancelPromise = globalThis.api.cancelCurrentTask().finally(() => {
				cancelSettled = true
			})
			await waitFor(() => cancelSettled, {
				timeout: 10_000,
				interval: 25,
				description: "cancelCurrentTask to settle",
				onTimeout: () => getTaskDiagnostics(provider, fixture, cancelledTaskId),
			})
			await cancelPromise
			await waitFor(() => provider.getLiveTask(cancelledTaskId)?.taskAsk?.ask === "resume_task", {
				timeout: 10_000,
				interval: 25,
				description: "the cancelled task to expose its resumable boundary",
				onTimeout: () => getTaskDiagnostics(provider, fixture, cancelledTaskId),
			})
			await settleCancelledFixtureRequest(fixture, hostVersion)
			await globalThis.api.clearCurrentTask().catch(() => undefined)

			fixture.reset("completion")
			let recoveryCompleted = 0
			const onRecoveryCompleted = () => recoveryCompleted++
			globalThis.api.on(AlphaCodeEventName.TaskCompleted, onRecoveryCompleted)
			try {
				const recoveryTaskId = await globalThis.api.startNewTask({
					configuration: createConfiguration(),
					text: "Complete after the cancelled VS Code LM request.",
				})
				await waitForRequestCount(provider, fixture, recoveryTaskId, 1)
				await acceptCompletionBoundary(provider, fixture, recoveryTaskId, () => recoveryCompleted, 1)
				assert.notEqual(recoveryTaskId, cancelledTaskId)
			} finally {
				globalThis.api.off(AlphaCodeEventName.TaskCompleted, onRecoveryCompleted)
			}
		} finally {
			fixture.releaseAll()
		}
	})

	test("retains captured request and policy across a live profile edit during retry", async () => {
		const provider = getHostProvider()
		const originalConfiguration = globalThis.api.getConfiguration()
		const profileName = `alpha-retry-${randomUUID()}`
		let createdProfileId: string | undefined
		fixture.reset("retry-settings", { holdRequestIndexes: [0, 1, 2] })
		let completedCount = 0
		const onCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onCompleted)
		await withBoundedFixtureCleanup(async () => {
			await provider.updateCustomInstructions("Use the first fixture instruction generation.")
			const taskId = await globalThis.api.startNewTask({
				configuration: createCommandReadConfiguration(),
				text: "Complete the frozen retry fixture.",
			})
			await waitForRequestCount(provider, fixture, taskId, 1)
			const task = provider.getLiveTask(taskId)!
			const first = task.currentAgentStep!.snapshot
			const originalWire = fixture.getRequests()[0]!
			const nextConfiguration: ProviderSettings = {
				apiProvider: "vscode-lm",
				vsCodeLmContextSize: 128_000,
				vsCodeLmModelSelector: {
					vendor: FIXTURE_VENDOR,
					family: FIXTURE_VENDOR,
					id: "alpha-e2e-next-model",
					version: "1.0.0",
				},
			}
			// Provider profile APIs accept provider fields only. A spread of global settings
			// would also restore stale profile metadata during activation.
			createdProfileId = await globalThis.api.createProfile(profileName, nextConfiguration, false)
			assert.equal(globalThis.api.getProfileEntry(profileName)?.id, createdProfileId)
			assert.equal(await globalThis.api.setActiveProfile(profileName), profileName)
			await provider.updateCustomInstructions("Use the second fixture instruction generation.")
			await globalThis.api.setConfiguration({
				...globalThis.api.getConfiguration(),
				allowedCommands: ["node --version"],
				autoApprovalEnabled: false,
			})
			assert.equal(task.apiConfiguration.vsCodeLmModelSelector?.id, "alpha-e2e-next-model")
			fixture.releaseRequest(0)
			await waitForRequestCount(provider, fixture, taskId, 2)
			const retriedWire = fixture.getRequests()[1]!
			assert.deepStrictEqual(retriedWire.messages, originalWire.messages)
			assert.deepStrictEqual(retriedWire.tools, originalWire.tools)
			assert.deepStrictEqual(retriedWire.configuration, originalWire.configuration)
			assert.equal(retriedWire.modelId, FIXTURE_MODEL_ID)
			const retried = task.currentAgentStep!.snapshot
			assert.equal(retried.context.contextId, first.context.contextId)
			assert.equal(retried.context.retryAttempt, 1)
			assert.deepStrictEqual(retried.digests, first.digests)
			assert.deepStrictEqual(retried.context.policy, first.context.policy)
			fixture.releaseRequest(1)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
			await globalThis.api.sendMessage("Complete a fresh step using the edited profile and instructions.")
			await waitForRequestCount(provider, fixture, taskId, 3)
			assert.equal(fixture.getRequests()[2]!.modelId, "alpha-e2e-next-model")
			const next = task.currentAgentStep!.snapshot
			assert.notEqual(next.context.contextId, first.context.contextId)
			assert.notEqual(next.digests.model, first.digests.model)
			assert.notEqual(next.digests.prompt, first.digests.prompt)
			assert.ok(next.context.instructions.systemPrompt.includes("second fixture instruction generation"))
			assert.deepStrictEqual(next.context.policy.execution.command.allowedPrefixes, ["node --version"])
			fixture.releaseRequest(2)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 2)
			await task.waitForTermination()
			await task.flushApiConversationHistoryPersistence()
			await persistedEvidence(provider, taskId)
			assert.equal(completedCount, 2)
			assert.equal(fixture.getRequests().length, 3)
		}, [
			() => fixture.releaseAll(),
			() => globalThis.api.off(AlphaCodeEventName.TaskCompleted, onCompleted),
			() => globalThis.api.clearCurrentTask(),
			async () => {
				if (!createdProfileId) return
				const entry = globalThis.api.getProfileEntry(profileName)
				if (!entry) return
				assert.equal(entry.id, createdProfileId, "Fixture cleanup cannot delete a replacement profile")
				await globalThis.api.deleteProfile(profileName)
			},
			() => globalThis.api.setConfiguration(originalConfiguration),
			() => provider.updateCustomInstructions(originalConfiguration.customInstructions),
		])
	})

	test("carries known host usage and opaque bytes through tool continuation and task reload", async () => {
		const provider = getHostProvider()
		const cleanup = await createReadProofFile()
		fixture.reset("metadata-tool-followup", { holdRequestIndexes: [1] })
		let completedCount = 0
		const onCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onCompleted)
		const assertReplay = (request: FixtureRequest) => {
			const calls = request.messages
				.flatMap(({ parts }) => parts)
				.filter((part) => part.kind === "tool_call" && part.callId === "alpha/e2e:read-1")
			assert.equal(calls.length, 1)
			const assistant = request.messages.find(({ parts }) => parts.includes(calls[0]!))!
			assert.deepStrictEqual(
				assistant.parts.map((part) => part.kind),
				["tool_call", "data"],
			)
			assert.deepStrictEqual(assistant.parts[1], {
				kind: "data",
				mimeType: "stateful_marker",
				bytes: MARKER_BYTES,
			})
			assert.ok(getToolResultText(request, "alpha/e2e:read-1").includes(READ_PROOF))
		}
		try {
			const taskId = await globalThis.api.startNewTask({
				configuration: createCommandReadConfiguration(),
				text: "Read the proof and retain fixture metadata.",
			})
			await waitForRequestCount(provider, fixture, taskId, 2)
			assertReplay(fixture.getRequests()[1]!)
			const { taskDirPath } = await provider.getTaskWithId(taskId)
			const history = await readBoundedJson(path.join(taskDirPath, "api_conversation_history.json"))
			assert.ok(Array.isArray(history))
			assert.equal(
				history.filter(
					(message: PersistedFixtureMessage) =>
						message.vscodeLmStatefulMarker === Buffer.from(MARKER_BYTES).toString("base64"),
				).length,
				1,
			)
			fixture.releaseRequest(1)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
			await provider.getLiveTask(taskId)!.waitForTermination()
			const usageRecords = await readBoundedJson(path.join(taskDirPath, "agent_turn_events.jsonl"), true)
			assert.ok(Array.isArray(usageRecords))
			const providerUsage = usageRecords
				.map((record: unknown) => jsonObject(jsonObject(record).event))
				.filter((event) => event.type === "request_usage" && event.usageSource === "provider")
			assert.equal(providerUsage.length, 1)
			assert.equal(providerUsage[0]!.inputTokens, 321)
			assert.equal(providerUsage[0]!.outputTokens, 45)
			const requestProjection = provider
				.getLiveTask(taskId)!
				.alphaMessages!.filter(({ say }) => say === "api_req_started")
				.map(({ text }) => jsonObject(JSON.parse(text ?? "{}")))
				.filter((request) => request.tokensIn === 321)
			assert.equal(requestProjection.length, 1, "Known host usage must reach the request UI once")
			assert.equal(requestProjection[0]!.tokensOut, 45)
			assert.ok(
				!JSON.stringify(usageRecords).includes(Buffer.from(MARKER_BYTES).toString("base64")),
				"Ordinary request receipts must not expose opaque provider bytes",
			)
			await globalThis.api.clearCurrentTask()
			await provider.showTaskWithId(taskId)
			await globalThis.api.sendMessage("Complete briefly using the retained tool result and host metadata.")
			await waitForRequestCount(provider, fixture, taskId, 3)
			assertReplay(fixture.getRequests()[2]!)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 2)
			await provider.getLiveTask(taskId)!.waitForTermination()
			await persistedEvidence(provider, taskId)
			assert.equal(fixture.getRequests().length, 3)
		} finally {
			fixture.releaseAll()
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onCompleted)
			await cleanup()
		}
	})

	test("preserves image bytes and call pairing across the direct LM boundary and reconstructed follow-up", async () => {
		fixture.reset("completion")
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
			"base64",
		)
		const cancellation = new vscode.CancellationTokenSource()
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				const [model] = await vscode.lm.selectChatModels({ vendor: FIXTURE_VENDOR, id: FIXTURE_MODEL_ID })
				assert.ok(model)
				const response = await model.sendRequest(
					[
						vscode.LanguageModelChatMessage.User("Inspect the supplied fixture PNG."),
						vscode.LanguageModelChatMessage.Assistant([
							new vscode.LanguageModelToolCallPart("fixture-image-1", "view_image", {
								path: "fixture.png",
							}),
						]),
						vscode.LanguageModelChatMessage.User([
							new vscode.LanguageModelToolResultPart("fixture-image-1", [
								vscode.LanguageModelDataPart.image(new Uint8Array(png), "image/png"),
							]),
						]),
					],
					{},
					cancellation.token,
				)
				for await (const _part of response.stream) {
					/* drain the owned fixture response */
				}
				const request = fixture.getRequests()[attempt]!
				const assistant = request.messages[1]!.parts[0]!
				const result = request.messages[2]!.parts[0]!
				assert.equal(assistant.kind, "tool_call")
				assert.equal(assistant.callId, "fixture-image-1")
				assert.equal(result.kind, "tool_result")
				assert.equal(result.callId, assistant.callId)
				assert.deepStrictEqual(result.content, [
					{ kind: "data", mimeType: "image/png", bytes: Array.from(png) },
				])
				assert.ok(
					!request.messages.some(({ parts }) => parts.some((part) => part.kind === "data")),
					"The image must remain inside its paired tool result",
				)
			}
			assert.deepStrictEqual(fixture.getRequests()[1]!.messages, fixture.getRequests()[0]!.messages)
		} finally {
			cancellation.dispose()
		}
	})

	test("recovers from a VS Code LM provider error without losing the task", async () => {
		const provider = getHostProvider()
		fixture.reset("error-recovery")
		let completedCount = 0
		const onTaskCompleted = () => completedCount++
		globalThis.api.on(AlphaCodeEventName.TaskCompleted, onTaskCompleted)

		try {
			const taskId = await globalThis.api.startNewTask({
				configuration: createConfiguration(),
				text: "Retry this deterministic VS Code LM provider failure.",
			})
			const initialTask = provider.getLiveTask(taskId)
			await waitForRequestCount(provider, fixture, taskId, 1)
			await waitFor(
				() =>
					provider.getLiveTask(taskId)?.alphaMessages?.some(({ say }) => say === "api_req_retry_delayed") ===
					true,
				{
					timeout: 30_000,
					interval: 25,
					description: "the automatic provider-error retry boundary",
					onTimeout: () => getTaskDiagnostics(provider, fixture, taskId),
				},
			)
			await waitForRequestCount(provider, fixture, taskId, 2)
			assert.strictEqual(provider.getLiveTask(taskId), initialTask)
			await acceptCompletionBoundary(provider, fixture, taskId, () => completedCount, 1)
		} finally {
			globalThis.api.off(AlphaCodeEventName.TaskCompleted, onTaskCompleted)
		}
	})
})
