import type { ModelInfo, ProviderSettings } from "@alpha-code/types"
import * as vscode from "vscode"

import { buildApiHandler, type ApiHandler } from "../../../api"
import { FakeAIHandler } from "../../../api/providers/fake-ai"
import * as requestTimeout from "../../../api/providers/utils/timeout-config"
import type { ApiStream, ApiStreamChunk } from "../../../api/transform/stream"
import { AgentStepContextBuilder, type AgentStepSnapshot } from "../../agent/AgentStepContextBuilder"
import { AgentRetryPolicy } from "../../agent/AgentRetryPolicy"
import type { AgentTurnOutcome } from "../../agent/AgentTurnEngine"
import { getEffectiveApiHistory, summarizeConversation } from "../../condense"
import { manageContext, willManageContext } from "../../context-management"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import { createTaskToolSurface } from "../../tools/TaskToolSurface"
import { ToolRegistry, type ToolDescriptor } from "../../tools/ToolRegistry"
import { buildNativeToolsArrayWithRestrictions } from "../build-tools"
import { Task } from "../Task"

const { submitGemini, submitAnthropic, submitPartner } = vi.hoisted(() => ({
	submitGemini: vi.fn(),
	submitAnthropic: vi.fn(),
	submitPartner: vi.fn(),
}))
vi.mock("@google/genai", async (importOriginal) => ({
	...(await importOriginal<typeof import("@google/genai")>()),
	GoogleGenAI: class {
		models = { generateContent: submitGemini }
	},
}))
vi.mock("@anthropic-ai/vertex-sdk", () => ({
	AnthropicVertex: class {
		messages = { create: submitAnthropic }
	},
}))
vi.mock("google-auth-library", () => ({
	GoogleAuth: class {
		async getAccessToken() {
			return "fixture-access-token"
		}
	},
}))
vi.mock("openai", async (importOriginal) => ({
	...(await importOriginal<typeof import("openai")>()),
	default: class {
		chat = { completions: { create: submitPartner } }
	},
}))

vi.mock("../build-tools", async (importOriginal) => ({
	...(await importOriginal<typeof import("../build-tools")>()),
	buildNativeToolsArrayWithRestrictions: vi.fn(),
}))
vi.mock("../../context-management", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../context-management")>()),
	manageContext: vi.fn(),
	willManageContext: vi.fn(() => false),
}))

function descriptor(name: string, sideEffects: ToolDescriptor["capabilities"]["sideEffects"] = "none"): ToolDescriptor {
	return {
		name,
		aliases: [],
		schema: {
			type: "function",
			function: { name, description: `${name} schema`, parameters: { type: "object", properties: {} } },
		},
		capabilities: { concurrency: "serial", sideEffects, controlFlow: false, requiresApproval: false },
		execute: vi.fn(async () => {}),
	}
}

function surface(name: string) {
	const registry = new ToolRegistry({ includeBuiltIns: false })
	registry.register(descriptor(name))
	return createTaskToolSurface({ registry, applyProfile: false })
}

function handler(id: string) {
	return {
		getModel: () => ({ id, info: { contextWindow: 128_000, maxTokens: 4096, supportsImages: true } as ModelInfo }),
		countTokens: vi.fn(async () => 10),
		streamCapabilities: { lifecycle: true, cancellation: true },
		createMessage: vi.fn<ApiHandler["createMessage"]>(async function* () {
			yield { type: "text", text: "response" }
		}),
	} satisfies ApiHandler
}

async function* failBeforeFirstChunk(error: Error): ApiStream {
	yield* []
	throw error
}

function harness() {
	const originalHandler = handler("original-model")
	const apiConfiguration: ProviderSettings = { apiProvider: "vertex", apiModelId: "original-model" }
	const live = {
		mode: "code",
		prompt: "Original system prompt",
		contextTokens: 0,
		autoApprovalEnabled: false,
		surface: surface("read_file"),
		allowedFunctionNames: undefined as string[] | undefined,
	}
	const history: ApiMessage[] = [
		{ role: "user", content: "original request" },
		{
			role: "assistant",
			content: [{ type: "tool_use", id: "old-call", name: "read_file", input: { password: "literal fixture" } }],
			reasoning_details: [
				{ type: "reasoning.encrypted", data: "opaque provider state", continuation_token: "opaque" },
			],
		},
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "old-call", content: "read result" }] },
	]
	const getSystemPrompt = vi.fn(async () => live.prompt)
	const provider = {
		getState: vi.fn(async () => ({
			mode: live.mode,
			autoCondenseContext: false,
			autoApprovalEnabled: live.autoApprovalEnabled,
		})),
	}
	const task = Object.assign(Object.create(Task.prototype), {
		taskId: "retry-wire-task",
		instanceId: "retry-wire-instance",
		taskKind: "primary",
		workspacePath: process.cwd(),
		abort: false,
		taskCancellationController: new AbortController(),
		api: originalHandler,
		apiConfiguration,
		effectiveApiConfiguration: { ...apiConfiguration },
		reasoningPreference: { kind: "default" },
		reasoningState: {
			requested: { kind: "default" },
			effective: { kind: "default" },
			capabilities: { kind: "unavailable", canDisable: false },
		},
		reasoningByHandler: new WeakMap(),
		retainedReasoningHandlers: new Set(),
		reasoningHandlerUsers: new Map(),
		providerRef: { deref: () => provider },
		apiConversationHistory: history,
		alphaMessages: [],
		agentTurnStep: 0,
		agentStepContextBuilder: new AgentStepContextBuilder<ApiHandler, unknown>(),
		agentRetryPolicy: new AgentRetryPolicy({ maxAttempts: 2, jitter: "none", baseDelayMs: 0 }),
		getTaskMode: vi.fn(async () => live.mode),
		getSystemPrompt,
		getCurrentProfileId: vi.fn(async () => "profile"),
		getTokenUsage: vi.fn(() => ({ contextTokens: live.contextTokens })),
		getTaskAllowedToolNames: () => undefined,
		shouldExposeAgentLifecycleTools: () => false,
		autoApprovalHandler: { checkAutoApprovalLimits: vi.fn(async () => ({ shouldProceed: true })) },
		ensureCanonicalLifecycleStepStarted: vi.fn(async () => {}),
		publishCanonicalLifecyclePhase: vi.fn(async () => {}),
		appendAgentTurnEvent: vi.fn(async () => {}),
		publishCanonicalLifecyclePendingToolResults: vi.fn(async () => {}),
		saveApiConversationHistory: vi.fn(async () => true),
		settleAllPersistedWaitAgentResultClaims: vi.fn(async () => {}),
	}) as Task
	vi.mocked(buildNativeToolsArrayWithRestrictions).mockImplementation(async () => ({
		tools: structuredClone([...live.surface.schemas]),
		allowedFunctionNames: live.allowedFunctionNames,
		surface: live.surface,
	}))
	vi.mocked(manageContext).mockImplementation(async ({ messages }) => ({
		messages,
		summary: "",
		cost: 0,
		prevContextTokens: 0,
	}))
	return { task, live, originalHandler, getSystemPrompt, provider }
}

function capturedStep(task: Task) {
	return Reflect.get(task, "currentAgentStep") as {
		snapshot: AgentStepSnapshot<ApiHandler, unknown>
		requestId: string
		attemptId: string
		getRequest: () => { messages: unknown[] }
	}
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise
	})
	return { promise, resolve }
}

describe("Vertex task tool visibility", () => {
	it.each([
		["claude-sonnet-5", "claude-sonnet-5"],
		["partner-model", "partner-model"],
		[" GEMINI-3.7-FLASH ", "gemini-3.7-flash"],
	] as const)("submits the Plan catalog using the selected %s transport", async (apiModelId, wireModelId) => {
		const { task, live } = harness()
		live.mode = "architect"
		const configuration = {
			apiProvider: "vertex",
			apiModelId,
			projectId: "fixture-project",
			location: "us-central1",
			vertexStreamingEnabled: false,
		} satisfies ProviderSettings
		Object.assign(task, { api: buildApiHandler(configuration), apiConfiguration: configuration })
		Reflect.set(task, "effectiveApiConfiguration", configuration)
		const [read, write] = [descriptor("read_file"), descriptor("write_to_file", "workspace")]
		vi.mocked(buildNativeToolsArrayWithRestrictions).mockImplementationOnce(async (options) => {
			const registry = new ToolRegistry({ includeBuiltIns: false })
			registry.register(read)
			registry.register(write)
			const surface = createTaskToolSurface({
				registry,
				mode: options.mode,
				includeAllToolsWithRestrictions: options.includeAllToolsWithRestrictions,
			})
			expect(surface.isCallable("write_to_file")).toBe(false)
			return {
				surface,
				tools: [...surface.schemas],
				...(surface.includeAllToolsWithRestrictions
					? { allowedFunctionNames: [...surface.allowedFunctionNames] }
					: {}),
			}
		})
		submitAnthropic.mockResolvedValue({
			content: [{ type: "text", text: "answer" }],
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: 1 },
		})
		submitPartner.mockResolvedValue({ choices: [{ message: { content: "answer" }, finish_reason: "stop" }] })
		submitGemini.mockResolvedValue({
			candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
		})

		for await (const _chunk of task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
		})) {
			// Consume the response so each adapter finishes its request.
		}

		switch (wireModelId) {
			case "claude-sonnet-5":
				expect(submitAnthropic.mock.lastCall?.[0]).toMatchObject({
					model: wireModelId,
					tools: [{ name: "read_file" }],
				})
				break
			case "partner-model":
				expect(submitPartner.mock.lastCall?.[0]).toMatchObject({
					model: wireModelId,
					tools: [{ function: { name: "read_file" } }],
				})
				break
			case "gemini-3.7-flash":
				expect(submitGemini.mock.lastCall?.[0]).toMatchObject({
					model: wireModelId,
					config: {
						tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "write_to_file" }] }],
						toolConfig: {
							functionCallingConfig: { mode: "VALIDATED", allowedFunctionNames: ["read_file"] },
						},
					},
				})
				break
		}
	})
})

describe("request stream steering", () => {
	it.each([undefined, 10_000])(
		"reuses the stream timers for 100 reads after the first chunk (budget %s)",
		async (budget) => {
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
			const schedule = vi.spyOn(globalThis, "setTimeout")
			try {
				const { task, originalHandler } = harness()
				originalHandler.createMessage.mockImplementationOnce(async function* () {
					for (let index = 0; index < 100; index++) yield { type: "text", text: String(index) }
				})
				const stream = task.attemptApiRequest(0, {
					skipProviderRateLimit: true,
					ownerHandlesRetry: true,
					retryDeadline: budget === undefined ? undefined : Date.now() + budget,
				})
				await expect(stream.next()).resolves.toMatchObject({ value: { type: "text", text: "0" } })
				schedule.mockClear()
				for (let index = 1; index < 100; index++) {
					await expect(stream.next()).resolves.toMatchObject({ value: { type: "text", text: String(index) } })
				}
				await expect(stream.next()).resolves.toMatchObject({ done: true })
				expect(schedule.mock.calls.length).toBe(0)
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				schedule.mockRestore()
				vi.useRealTimers()
			}
		},
	)

	it("does not let lifecycle admission latency extend an explicit first-response deadline", async () => {
		vi.useFakeTimers()
		vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(100)
		const { task, originalHandler } = harness()
		vi.mocked(task["ensureCanonicalLifecycleStepStarted"]).mockImplementationOnce(
			() => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 80)),
		)
		originalHandler.createMessage.mockImplementationOnce(async function* () {
			await new Promise<void>((resolve) => setTimeout(resolve, 90))
			yield { type: "text", text: "late first response" }
		})
		const stream = task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
			retryDeadline: Date.now() + 150,
		})
		let outcome: unknown
		const next = stream.next().then(
			(result) => (outcome = result),
			(error: unknown) => (outcome = error),
		)
		try {
			await vi.advanceTimersByTimeAsync(150)
			expect(outcome).toMatchObject({ code: "ProviderTimeout", timeoutScope: "retry_deadline" })
			await next
			await vi.advanceTimersByTimeAsync(20)
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			await vi.advanceTimersByTimeAsync(30)
			await next
			await stream.return(undefined)
			vi.useRealTimers()
			vi.restoreAllMocks()
		}
	})

	it("keeps a progressing provider stream alive beyond the configured inactivity window", async () => {
		vi.useFakeTimers()
		vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(100)
		const { task, originalHandler } = harness()
		originalHandler.createMessage.mockImplementationOnce(async function* () {
			for (let index = 0; index < 4; index++) {
				await new Promise<void>((resolve) => setTimeout(resolve, 60))
				yield { type: "text", text: `chunk ${index}` }
			}
		})
		const stream = task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true })
		try {
			for (let index = 0; index < 4; index++) {
				const next = stream.next().catch((error: unknown) => error)
				await vi.advanceTimersByTimeAsync(60)
				expect(await next).toMatchObject({ value: { text: `chunk ${index}` } })
			}
			await expect(stream.next()).resolves.toMatchObject({ done: true })
			expect(originalHandler.createMessage.mock.calls[0][2]).not.toHaveProperty("deadline")
			expect(
				vi
					.mocked(task["appendAgentTurnEvent"])
					.mock.calls.filter(([event]) => event.type === "model_request_failed"),
			).toEqual([])
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			await stream.return(undefined)
			vi.useRealTimers()
			vi.restoreAllMocks()
		}
	})

	it("times out a genuinely idle later read once and ignores its late result after a healthy successor", async () => {
		vi.useFakeTimers()
		vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(100)
		const { task, originalHandler } = harness()
		const lateRead = deferred<IteratorResult<ApiStreamChunk>>()
		const close = vi.fn(async () => ({ done: true as const, value: undefined }))
		const next = vi
			.fn<() => Promise<IteratorResult<ApiStreamChunk>>>()
			.mockResolvedValueOnce({ done: false, value: { type: "text", text: "first" } })
			.mockImplementationOnce(() => lateRead.promise)
		originalHandler.createMessage.mockReturnValueOnce({
			[Symbol.asyncIterator]() {
				return this
			},
			next,
			return: close,
		} as unknown as ApiStream)
		const stream = task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true })
		try {
			await stream.next()
			const idle = stream.next().catch((error: unknown) => error)
			await vi.advanceTimersByTimeAsync(100)
			expect(await idle).toMatchObject({ code: "ProviderTimeout", timeoutScope: "provider_idle" })
			const failures = vi
				.mocked(task["appendAgentTurnEvent"])
				.mock.calls.filter(([event]) => event.type === "model_request_failed")
			expect(failures).toHaveLength(1)
			expect(close).toHaveBeenCalledOnce()
			const successor = task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true })
			await expect(successor.next()).resolves.toMatchObject({ value: { text: "response" } })
			const successorSignal = originalHandler.createMessage.mock.calls[1][2]?.signal
			lateRead.resolve({ done: false, value: { type: "text", text: "stale" } })
			await vi.advanceTimersByTimeAsync(0)
			expect(successorSignal?.aborted).toBe(false)
			await expect(successor.next()).resolves.toMatchObject({ done: true })
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			await stream.return(undefined)
			vi.useRealTimers()
			vi.restoreAllMocks()
		}
	})

	it("preserves an explicit retry deadline while response chunks keep arriving", async () => {
		vi.useFakeTimers()
		vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(100)
		const { task, originalHandler } = harness()
		originalHandler.createMessage.mockImplementationOnce(async function* () {
			for (let index = 0; index < 4; index++) {
				await new Promise<void>((resolve) => setTimeout(resolve, 60))
				yield { type: "text", text: `chunk ${index}` }
			}
		})
		const stream = task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
			retryDeadline: Date.now() + 150,
		})
		try {
			for (let index = 0; index < 2; index++) {
				const next = stream.next().catch((error: unknown) => error)
				await vi.advanceTimersByTimeAsync(60)
				expect(await next).toMatchObject({ value: { text: `chunk ${index}` } })
			}
			const expired = stream.next().catch((error: unknown) => error)
			await vi.advanceTimersByTimeAsync(30)
			expect(await expired).toMatchObject({ code: "ProviderTimeout", timeoutScope: "retry_deadline" })
			const failures = vi
				.mocked(task["appendAgentTurnEvent"])
				.mock.calls.filter(([event]) => event.type === "model_request_failed")
			expect(failures).toHaveLength(1)
			expect(originalHandler.createMessage.mock.calls[0][2]?.signal?.aborted).toBe(true)
			await vi.advanceTimersByTimeAsync(30)
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			await stream.return(undefined)
			vi.useRealTimers()
			vi.restoreAllMocks()
		}
	})

	it.each(["steering", "replacement"] as const)(
		"rechecks %s after tool preparation before dispatch",
		async (kind) => {
			const { task, live, originalHandler } = harness()
			Object.assign(task, {
				isTaskLoopActive: true,
				resetMistakeRecoveryState: vi.fn(),
				resetCompletionRecoveryState: vi.fn(),
				cancelAutoApprovalTimeout: vi.fn(),
				emit: vi.fn(),
			})
			vi.mocked(buildNativeToolsArrayWithRestrictions).mockImplementationOnce(async () => {
				if (kind === "steering") await task.steerUserMessage("new direction")
				else Object.assign(task, { isCurrentApiConversationHistoryOwner: () => false })
				return { tools: [...live.surface.schemas], surface: live.surface }
			})
			const stream = task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true })
			await expect(stream.next()).rejects.toMatchObject({
				name: kind === "steering" ? "SteerRequestInterruptError" : "AbortError",
			})
			expect(originalHandler.createMessage).not.toHaveBeenCalled()
			expect(task.currentRequestAbortController).toBeUndefined()
		},
	)

	it("does not publish a ready first chunk after steering is admitted", async () => {
		vi.useFakeTimers()
		try {
			const { task, originalHandler } = harness()
			const firstRead = deferred<IteratorResult<ApiStreamChunk>>()
			const reading = deferred()
			const close = vi.fn(async () => ({ done: true as const, value: undefined }))
			originalHandler.createMessage.mockReturnValueOnce({
				[Symbol.asyncIterator]() {
					return this
				},
				next: () => {
					reading.resolve()
					return firstRead.promise
				},
				return: close,
			} as unknown as ApiStream)
			Object.assign(task, {
				isTaskLoopActive: true,
				resetMistakeRecoveryState: vi.fn(),
				resetCompletionRecoveryState: vi.fn(),
				cancelAutoApprovalTimeout: vi.fn(),
				emit: vi.fn(),
			})
			const stream = task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true })
			const pending = stream.next().catch((error: unknown) => error)
			await reading.promise
			firstRead.resolve({ done: false, value: { type: "text", text: "obsolete answer" } })
			// Fulfill the provider read before interruption, while request control is still resuming.
			await firstRead.promise
			await task.steerUserMessage("use the new direction")
			expect(await pending).toMatchObject({ name: "SteerRequestInterruptError" })
			expect(close).toHaveBeenCalledOnce()
			expect(task.abort).toBe(false)
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("bounds a stalled later read by its captured deadline without first-chunk retry metadata", async () => {
		vi.useFakeTimers()
		try {
			const { task, originalHandler } = harness()
			const lateRead = deferred<IteratorResult<ApiStreamChunk>>()
			const reading = deferred()
			const close = vi.fn(async () => ({ done: true as const, value: undefined }))
			const next = vi.fn(async (): Promise<IteratorResult<ApiStreamChunk>> => {
				if (next.mock.calls.length === 1) return { done: false, value: { type: "text", text: "first chunk" } }
				reading.resolve()
				return lateRead.promise
			})
			originalHandler.createMessage.mockReturnValueOnce({
				[Symbol.asyncIterator]() {
					return this
				},
				next,
				return: close,
			} as unknown as ApiStream)
			const stream = task.attemptApiRequest(0, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryDeadline: Date.now() + 1_000,
			})
			await stream.next()
			const signal = originalHandler.createMessage.mock.calls[0][2]?.signal
			const pending = stream.next().catch((error: unknown) => error)
			await reading.promise
			await vi.advanceTimersByTimeAsync(1_000)
			const error = await pending
			expect(error).toMatchObject({ name: "ApiStreamDeadlineError", code: "ProviderTimeout" })
			expect(error).not.toHaveProperty("firstChunkFailure")
			expect(signal?.aborted).toBe(true)
			expect(close).toHaveBeenCalledOnce()
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
			lateRead.resolve({ done: true, value: undefined })
			await vi.advanceTimersByTimeAsync(0)
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it.each(["first", "subsequent"] as const)(
		"releases a stalled %s read and its iterator on steering",
		async (phase) => {
			vi.useFakeTimers()
			try {
				const { task, originalHandler } = harness()
				const close = vi.fn(async () => ({ done: true as const, value: undefined }))
				const lateRead = deferred<IteratorResult<ApiStreamChunk>>()
				const reading = deferred()
				const next = vi.fn(async (): Promise<IteratorResult<ApiStreamChunk>> => {
					if (phase === "subsequent" && next.mock.calls.length === 1) {
						return { done: false, value: { type: "text", text: "original answer" } }
					}
					reading.resolve()
					return lateRead.promise
				})
				originalHandler.createMessage.mockReturnValueOnce({
					[Symbol.asyncIterator]() {
						return this
					},
					next,
					return: close,
				} as unknown as ApiStream)
				Object.assign(task, {
					isTaskLoopActive: true,
					resetMistakeRecoveryState: vi.fn(),
					resetCompletionRecoveryState: vi.fn(),
					cancelAutoApprovalTimeout: vi.fn(),
					emit: vi.fn(),
				})
				const stream = task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true })
				if (phase === "subsequent") await stream.next()
				let settled = false
				const pending = stream.next().then(
					() => {
						settled = true
					},
					(error: unknown) => {
						settled = true
						return error
					},
				)
				await reading.promise
				const startedAt = Date.now()
				await task.steerUserMessage("use the new direction")
				await vi.advanceTimersByTimeAsync(0)
				const settledOnInterrupt = settled
				// Release the obsolete response even before the fix, so a failing test cannot hang.
				if (!settled) await vi.advanceTimersByTimeAsync(5_000)
				lateRead.resolve({ done: true, value: undefined })
				const error = await pending
				console.info(
					JSON.stringify({
						workload: `steer-${phase}-read`,
						handoffMs: Date.now() - startedAt,
						settledOnInterrupt,
					}),
				)
				expect(settledOnInterrupt).toBe(true)
				expect(error).toMatchObject({ name: "SteerRequestInterruptError" })
				expect(close).toHaveBeenCalledOnce()
				expect(task.abort).toBe(false)
				expect(task.currentRequestAbortController).toBeUndefined()
				expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		},
	)
})

function logicalRequest(call: Parameters<ApiHandler["createMessage"]>) {
	const [prompt, messages, metadata] = call
	const {
		signal: _signal,
		deadline: _deadline,
		deadlineScope: _deadlineScope,
		requestId: _requestId,
		attemptId: _attemptId,
		streamCapabilities: _capabilities,
		...logicalMetadata
	} = metadata!
	return structuredClone({ prompt, messages, metadata: logicalMetadata })
}

describe("Task retained retry wire inputs", () => {
	beforeEach(() => vi.clearAllMocks())
	afterEach(() => vi.restoreAllMocks())

	it("captures ordered instruction roles once and retains them across a transport retry", async () => {
		const { task, originalHandler } = harness()
		const systemEnvironment =
			"\n====\n\nSYSTEM INFORMATION\n\nOperating System: Linux 6.8\nDefault Shell: /bin/bash\nHome Directory: /home/coder"
		const instructionFragments = [
			{ role: "developer" as const, content: "Base instructions", origin: "built-in-mode" },
			{ role: "developer" as const, content: systemEnvironment, origin: "system-environment" },
			{ role: "user" as const, content: "\nProject instructions", origin: "project-instructions" },
		]
		const getSystemPrompt = vi.fn(async (...args: unknown[]) => {
			const capture = args[4] as (fragments: typeof instructionFragments) => void
			capture(instructionFragments)
			return `Base instructions${systemEnvironment}\nProject instructions`
		})
		Object.assign(task, { getSystemPrompt })
		originalHandler.createMessage.mockImplementationOnce(() => failBeforeFirstChunk(new Error("retry fixture")))
		await expect(
			task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next(),
		).rejects.toThrow("retry fixture")
		const firstCall = originalHandler.createMessage.mock.calls[0]
		expect(firstCall[2]?.instructionFragments).toEqual(instructionFragments)
		const firstSnapshot = capturedStep(task).snapshot
		expect(firstSnapshot.context.instructions.instructionFragments).toEqual(instructionFragments)
		expect(
			firstSnapshot.context.instructions.instructionFragments?.filter(
				({ origin }) => origin === "system-environment",
			),
		).toEqual([{ role: "developer", content: systemEnvironment, origin: "system-environment" }])

		for await (const _chunk of task.attemptApiRequest(1, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
			retryCategory: "transport",
		})) {
			/* consume */
		}
		expect(getSystemPrompt).toHaveBeenCalledOnce()
		expect(originalHandler.createMessage.mock.calls[1][2]?.instructionFragments).toEqual(instructionFragments)
		expect(capturedStep(task).snapshot.context.instructions.instructionFragments).toEqual(instructionFragments)
		expect(capturedStep(task).snapshot.digests.instructions).toBe(firstSnapshot.digests.instructions)
		expect(logicalRequest(originalHandler.createMessage.mock.calls[1])).toEqual(logicalRequest(firstCall))
	})

	it.each(["changed", "removed"] as const)(
		"keeps captured repository guidance on retry and adopts %s guidance only on a fresh step",
		async (change) => {
			const { task, originalHandler } = harness()
			let guidance: string | undefined = "Keep the original API stable."
			const base = { role: "developer" as const, origin: "built-in-mode", content: "Inspect before editing." }
			const originalFragments = [
				base,
				{ role: "user" as const, origin: "project-instructions", content: guidance },
			]
			const getSystemPrompt = vi.fn(async (...args: unknown[]) => {
				const fragments = [
					base,
					...(guidance ? [{ role: "user" as const, origin: "project-instructions", content: guidance }] : []),
				]
				const capture = args[4] as (value: typeof fragments) => void
				capture(fragments)
				return fragments.map(({ content }) => content).join("\n")
			})
			Object.assign(task, { getSystemPrompt })
			let entered!: () => void
			let release!: () => void
			const streaming = new Promise<void>((resolve) => {
				entered = resolve
			})
			const held = new Promise<void>((resolve) => {
				release = resolve
			})
			originalHandler.createMessage.mockImplementationOnce(async function* () {
				entered()
				await held
				yield* failBeforeFirstChunk(new Error("captured guidance transport failure"))
			})
			const first = task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next()
			await streaming
			const firstSnapshot = capturedStep(task).snapshot
			const originalRequest = logicalRequest(originalHandler.createMessage.mock.calls[0])
			guidance = change === "changed" ? "Use the updated API contract." : undefined
			release()
			await expect(first).rejects.toThrow("captured guidance transport failure")

			for await (const _chunk of task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory: "transport",
			})) {
				/* consume */
			}
			expect(getSystemPrompt).toHaveBeenCalledOnce()
			expect(logicalRequest(originalHandler.createMessage.mock.calls[1])).toEqual(originalRequest)
			expect(originalHandler.createMessage.mock.calls[1][2]?.instructionFragments).toEqual(originalFragments)
			expect(capturedStep(task).snapshot.context.contextId).toBe(firstSnapshot.context.contextId)
			expect(capturedStep(task).snapshot.digests.instructions).toBe(firstSnapshot.digests.instructions)

			for await (const _chunk of task.attemptApiRequest(0, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
			})) {
				/* consume */
			}
			const next = capturedStep(task).snapshot
			const expectedFragments = [
				base,
				...(guidance ? [{ role: "user" as const, origin: "project-instructions", content: guidance }] : []),
			]
			expect(getSystemPrompt).toHaveBeenCalledTimes(2)
			expect(next.context.contextId).not.toBe(firstSnapshot.context.contextId)
			expect(next.digests.instructions).not.toBe(firstSnapshot.digests.instructions)
			expect(next.context.instructions.instructionFragments).toEqual(expectedFragments)
			expect(originalHandler.createMessage.mock.calls[2][2]?.instructionFragments).toEqual(expectedFragments)
			expect(originalHandler.createMessage.mock.calls[2][0]).toBe(
				expectedFragments.map(({ content }) => content).join("\n"),
			)
			expect(originalHandler.createMessage.mock.calls[2][0]).not.toContain("Keep the original API stable.")
			expect(firstSnapshot.context.instructions.instructionFragments).toEqual(originalFragments)
		},
	)

	it.each(["primary", "subagent"])(
		"prepares a %s model before its first tool capture and only again on a new step",
		async (taskKind) => {
			const { task, originalHandler, live, getSystemPrompt } = harness()
			Object.assign(task, { taskKind })
			const prepareModel = vi.fn(async () => {
				live.surface = surface("apply_patch")
			})
			Object.assign(originalHandler, { prepareModel })
			getSystemPrompt.mockImplementation(async () => {
				expect(prepareModel).toHaveBeenCalledOnce()
				return live.prompt
			})
			originalHandler.createMessage.mockImplementationOnce(() => failBeforeFirstChunk(new Error("retry fixture")))
			await expect(
				task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next(),
			).rejects.toThrow("retry fixture")
			const initial = originalHandler.createMessage.mock.calls[0]
			expect(initial[2]?.tools?.map((tool) => tool.type === "function" && tool.function.name)).toEqual([
				"apply_patch",
			])
			const nextHandler = handler("next-model")
			const prepareNext = vi.fn(async () => {
				live.surface = surface("edit")
			})
			Object.assign(nextHandler, { prepareModel: prepareNext })
			task.api = nextHandler
			for await (const _chunk of task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory: "transport",
			})) {
				/* consume */
			}
			expect(prepareModel).toHaveBeenCalledOnce()
			expect(prepareNext).not.toHaveBeenCalled()
			expect(logicalRequest(originalHandler.createMessage.mock.calls[1])).toEqual(logicalRequest(initial))
			for await (const _chunk of task.attemptApiRequest(0, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
			})) {
				/* consume */
			}
			expect(prepareNext).toHaveBeenCalledOnce()
			expect(
				nextHandler.createMessage.mock.calls[0][2]?.tools?.map(
					(tool) => tool.type === "function" && tool.function.name,
				),
			).toEqual(["edit"])
		},
	)

	it("does not capture tools or dispatch when model preparation is interrupted", async () => {
		const { task, originalHandler } = harness()
		const controller = new AbortController()
		const interruption = new Error("Preparation interrupted")
		Object.assign(originalHandler, {
			prepareModel: vi.fn(async () => {
				controller.abort(interruption)
			}),
		})
		await expect(
			task
				.attemptApiRequest(0, {
					skipProviderRateLimit: true,
					ownerHandlesRetry: true,
					interruptionSignal: controller.signal,
				})
				.next(),
		).rejects.toBe(interruption)
		expect(buildNativeToolsArrayWithRestrictions).not.toHaveBeenCalled()
		expect(originalHandler.createMessage).not.toHaveBeenCalled()
	})

	it("keeps the runtime FakeAI implementation out of diagnostic options without changing dispatch or retry", async () => {
		const { task } = harness()
		const scripted = handler("scripted-model")
		class ScriptedAI {
			readonly id = "retry-wire-scripted-provider"
			removeFromCache?: () => void
			createMessage(...args: Parameters<ApiHandler["createMessage"]>) {
				return scripted.createMessage(...args)
			}
			getModel() {
				return scripted.getModel()
			}
			countTokens() {
				return scripted.countTokens()
			}
			async completePrompt() {
				return ""
			}
		}
		const fakeAi = new ScriptedAI()
		task.apiConfiguration = { apiProvider: "fake-ai", fakeAi, openAiApiKey: "diagnostic credential fixture" }
		Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
		task.api = new FakeAIHandler(task.apiConfiguration)
		const runtimeHandler = task.api
		scripted.createMessage.mockImplementationOnce(() =>
			failBeforeFirstChunk(new Error("scripted first-chunk failure")),
		)
		try {
			expect(typeof fakeAi.removeFromCache).toBe("function")
			await expect(
				task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next(),
			).rejects.toThrow("scripted first-chunk failure")
			const first = capturedStep(task)
			expect(first.snapshot.runtime.getHandler()).toBe(runtimeHandler)
			expect(first.snapshot.context.provider.options).not.toHaveProperty("fakeAi")
			expect(first.snapshot.context.provider.options?.openAiApiKey).toBe("[redacted]")
			expect(task.apiConfiguration.fakeAi).toBe(fakeAi)
			const firstCall = scripted.createMessage.mock.calls[0]
			expect(firstCall[2]).toMatchObject({ taskId: task.taskId, mode: "code" })
			expect(JSON.stringify(firstCall[1])).toContain("literal fixture")
			expect(JSON.stringify(firstCall[1])).toContain("opaque provider state")
			const retry = task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory: "transport",
			})
			expect(await retry.next()).toEqual({ done: false, value: { type: "text", text: "response" } })
			expect(await retry.next()).toEqual({ done: true, value: undefined })
			expect(scripted.createMessage).toHaveBeenCalledTimes(2)
			expect(logicalRequest(scripted.createMessage.mock.calls[1])).toEqual(logicalRequest(firstCall))
			expect(capturedStep(task).snapshot.context.contextId).toBe(first.snapshot.context.contextId)
			expect(capturedStep(task).snapshot.runtime.getHandler()).toBe(runtimeHandler)
		} finally {
			fakeAi.removeFromCache?.()
		}
	})

	it.each(["transport", "rate-limit"] as const)(
		"retains the actual logical request and handler across a %s retry, with fresh attempt cancellation",
		async (retryCategory) => {
			const { task, live, originalHandler } = harness()
			// A provider-facing alias must survive a retry even when the captured
			// surface stores a different canonical policy name.
			if (retryCategory === "rate-limit") live.allowedFunctionNames = ["exec_command"]
			Object.assign(task, { skipPrevResponseIdOnce: true })
			const now = vi.spyOn(Date, "now").mockReturnValue(1000)
			const firstStepController = new AbortController()
			originalHandler.createMessage.mockImplementationOnce(() =>
				failBeforeFirstChunk(new Error("first chunk failed")),
			)
			await expect(
				task
					.attemptApiRequest(0, {
						skipProviderRateLimit: true,
						ownerHandlesRetry: true,
						interruptionSignal: firstStepController.signal,
					})
					.next(),
			).rejects.toThrow("first chunk failed")
			const firstStep = capturedStep(task)
			const firstSurface = live.surface
			const firstCall = originalHandler.createMessage.mock.calls[0]
			const expectedRequest = logicalRequest(firstCall)
			const initialMetadata = firstCall[2]!
			expect(JSON.stringify(firstStep.snapshot.context.transcript.messages)).not.toContain("literal fixture")
			expect(JSON.stringify(expectedRequest.messages)).toContain("literal fixture")

			// Neither external edits nor adapter mutation of a previous attempt may alter the capture.
			firstCall[1][0].content = "adapter-mutated request"
			task.apiConversationHistory = [{ role: "user", content: "changed live history" }]
			live.prompt = "Changed system prompt"
			live.mode = "architect"
			live.surface = surface("mcp--new--tool")
			live.allowedFunctionNames = ["mcp--new--tool"]
			task.apiConfiguration = { apiProvider: "openai", apiModelId: "replacement-model" }
			Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
			const replacementHandler = handler("replacement-model")
			Object.assign(replacementHandler.streamCapabilities, { cancellation: false })
			Object.assign(originalHandler.streamCapabilities, { lifecycle: false })
			task.api = replacementHandler
			now.mockReturnValue(2000)

			let markStarted!: () => void
			const started = new Promise<void>((resolve) => {
				markStarted = resolve
			})
			originalHandler.createMessage.mockImplementationOnce(async function* (_prompt, _messages, metadata) {
				markStarted()
				await new Promise<void>((resolve) =>
					metadata!.signal!.addEventListener("abort", () => resolve(), { once: true }),
				)
				yield* failBeforeFirstChunk(new Error("cancelled fixture stream"))
			})
			const retryController = new AbortController()
			const retry = task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory,
				interruptionSignal: retryController.signal,
			})
			const next = retry.next()
			try {
				// Observe the call without waiting forever if the obsolete implementation picks the new handler.
				await vi.waitFor(() => expect(originalHandler.createMessage).toHaveBeenCalledTimes(2))
				await started
				const retryCall = originalHandler.createMessage.mock.calls[1]
				const retryMetadata = retryCall[2]!
				expect(replacementHandler.createMessage).not.toHaveBeenCalled()
				expect(logicalRequest(retryCall)).toEqual(expectedRequest)
				expect(capturedStep(task).snapshot.context.contextId).toBe(firstStep.snapshot.context.contextId)
				expect(capturedStep(task).snapshot.context.retryAttempt).toBe(1)
				expect(capturedStep(task).snapshot.context.provider.modelId).toBe("original-model")
				expect(capturedStep(task).snapshot.context.provider.apiProvider).toBe("vertex")
				expect(Reflect.get(task, "currentTaskToolSurface")).toBe(firstSurface)
				expect(retryMetadata.streamCapabilities).toEqual({ lifecycle: false, cancellation: true })
				expect(retryMetadata.requestId).toBe(initialMetadata.requestId)
				expect(retryMetadata.attemptId).not.toBe(initialMetadata.attemptId)
				expect(initialMetadata).not.toHaveProperty("deadline")
				expect(retryMetadata).not.toHaveProperty("deadline")
				expect(retryMetadata.signal).not.toBe(initialMetadata.signal)
				firstStepController.abort()
				expect(retryMetadata.signal!.aborted).toBe(false)
				retryController.abort()
				await expect(next).rejects.toThrow("Request cancelled by user")
				expect(retryMetadata.signal!.aborted).toBe(true)
				expect(task.currentRequestAbortController).toBeUndefined()
			} finally {
				retryController.abort()
				await next.catch(() => undefined)
				await retry.return(undefined)
			}
		},
	)

	it("clamps a policy-approved retry to its remaining absolute budget and releases request ownership", async () => {
		const { task, originalHandler } = harness()
		vi.spyOn(Date, "now").mockReturnValue(2_000)

		const retry = task.attemptApiRequest(1, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
			retryCategory: "transport",
			retryDeadline: 2_500,
		})
		expect(await retry.next()).toEqual({ done: false, value: { type: "text", text: "response" } })
		expect(originalHandler.createMessage.mock.calls[0][2]?.deadline).toBe(2_500)
		expect(await retry.next()).toEqual({ done: true, value: undefined })
		expect(task.currentRequestAbortController).toBeUndefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
	})

	it("releases request ownership when a consumer closes the stream after its first chunk", async () => {
		const { task } = harness()
		const request = task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
		})

		expect(await request.next()).toMatchObject({ value: { type: "text", text: "response" } })
		expect(task.currentRequestAbortController).toBeDefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeDefined()
		await request.return(undefined)

		expect(task.currentRequestAbortController).toBeUndefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
	})

	it("does not install request ownership when the retry budget expires during preflight", async () => {
		const { task, originalHandler, getSystemPrompt } = harness()
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000)
		getSystemPrompt.mockImplementationOnce(async () => {
			now.mockReturnValue(1_501)
			return "Original system prompt"
		})

		await expect(
			task
				.attemptApiRequest(1, {
					skipProviderRateLimit: true,
					ownerHandlesRetry: true,
					retryCategory: "transport",
					retryDeadline: 1_500,
				})
				.next(),
		).rejects.toThrow("Automatic retry deadline exceeded")
		expect(originalHandler.createMessage).not.toHaveBeenCalled()
		expect(task.currentRequestAbortController).toBeUndefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()

		now.mockReturnValue(2_000)
		const followUp = task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
		})
		expect(await followUp.next()).toMatchObject({ value: { type: "text", text: "response" } })
		expect(await followUp.next()).toEqual({ done: true, value: undefined })
	})

	it.each(["state", "mode", "system-prompt", "tool-surface", "auto-approval", "context-management"] as const)(
		"does not dispatch after the %s preflight stage returns beyond the retry deadline",
		async (stage) => {
			const { task, live, originalHandler, getSystemPrompt, provider } = harness()
			let nowMs = 1_000
			vi.spyOn(Date, "now").mockImplementation(() => nowMs)
			const expireBudget = () => {
				nowMs = 1_101
			}

			switch (stage) {
				case "state":
					provider.getState.mockImplementationOnce(async () => {
						expireBudget()
						return { mode: "code", autoCondenseContext: false, autoApprovalEnabled: false }
					})
					break
				case "mode":
					vi.mocked(task.getTaskMode).mockImplementationOnce(async () => {
						expireBudget()
						return "code"
					})
					break
				case "system-prompt":
					getSystemPrompt.mockImplementationOnce(async () => {
						expireBudget()
						return "Original system prompt"
					})
					break
				case "tool-surface":
					vi.mocked(buildNativeToolsArrayWithRestrictions).mockImplementationOnce(async () => {
						expireBudget()
						return {
							tools: structuredClone([...live.surface.schemas]),
							allowedFunctionNames: live.allowedFunctionNames,
							surface: live.surface,
						}
					})
					break
				case "auto-approval":
					vi.mocked(task["autoApprovalHandler"].checkAutoApprovalLimits).mockImplementationOnce(async () => {
						expireBudget()
						return { shouldProceed: true, requiresApproval: false }
					})
					break
				case "context-management":
					live.contextTokens = 1
					vi.mocked(manageContext).mockImplementationOnce(async ({ messages }) => {
						expireBudget()
						return { messages, summary: "", cost: 0, prevContextTokens: 1 }
					})
					break
			}

			await expect(
				task
					.attemptApiRequest(1, {
						skipProviderRateLimit: true,
						ownerHandlesRetry: true,
						retryCategory: "context",
						retryDeadline: 1_100,
					})
					.next(),
			).rejects.toThrow("Automatic retry deadline exceeded")
			expect(originalHandler.createMessage).not.toHaveBeenCalled()
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
		},
	)

	it("interrupts a stalled read-only preflight without waiting for its late result", async () => {
		const { task, originalHandler, provider } = harness()
		let markStateStarted!: () => void
		let releaseState!: () => void
		const stateStarted = new Promise<void>((resolve) => {
			markStateStarted = resolve
		})
		const stateRelease = new Promise<void>((resolve) => {
			releaseState = resolve
		})
		provider.getState.mockImplementationOnce(async () => {
			markStateStarted()
			await stateRelease
			return { mode: "code", autoCondenseContext: false, autoApprovalEnabled: false }
		})
		const controller = new AbortController()
		const pending = task
			.attemptApiRequest(0, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				interruptionSignal: controller.signal,
			})
			.next()
		await stateStarted

		controller.abort(new Error("preflight cancelled"))
		await expect(pending).rejects.toThrow("preflight cancelled")
		expect(originalHandler.createMessage).not.toHaveBeenCalled()
		expect(task.currentRequestAbortController).toBeUndefined()

		releaseState()
		await Promise.resolve()
		const followUp = task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
		})
		expect(await followUp.next()).toMatchObject({ value: { type: "text", text: "response" } })
		expect(await followUp.next()).toEqual({ done: true, value: undefined })
	})

	it.each([
		"auto-approval",
		"context-start",
		"post-start-tool-surface",
		"context-finish",
		"condense-message",
	] as const)("bounds a stalled %s acknowledgement without admitting the provider", async (stage) => {
		vi.useFakeTimers()
		try {
			vi.setSystemTime(1_000)
			const { task, live, originalHandler, provider } = harness()
			let markStageStarted!: () => void
			const stageStarted = new Promise<void>((resolve) => {
				markStageStarted = resolve
			})
			const never = async () => {
				markStageStarted()
				await new Promise<void>(() => undefined)
			}

			if (stage === "auto-approval") {
				vi.mocked(task["autoApprovalHandler"].checkAutoApprovalLimits).mockImplementationOnce(async () => {
					await never()
					return { shouldProceed: true, requiresApproval: false }
				})
			} else {
				live.contextTokens = 1
				vi.mocked(willManageContext).mockReturnValueOnce(true)
				if (stage === "context-start" || stage === "post-start-tool-surface") {
					provider.getState.mockResolvedValueOnce({
						mode: "code",
						autoCondenseContext: true,
						autoApprovalEnabled: false,
					})
					Object.assign(provider, {
						postMessageToWebview: stage === "context-start" ? vi.fn(never) : vi.fn(async () => undefined),
					})
					if (stage === "post-start-tool-surface") {
						vi.mocked(buildNativeToolsArrayWithRestrictions).mockImplementationOnce(async () => {
							await never()
							return {
								tools: [],
								allowedFunctionNames: undefined,
								surface: live.surface,
							}
						})
					}
				} else if (stage === "context-finish") {
					provider.getState.mockResolvedValueOnce({
						mode: "code",
						autoCondenseContext: true,
						autoApprovalEnabled: false,
					})
					Object.assign(provider, {
						postMessageToWebview: vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(never),
					})
				} else {
					Object.assign(provider, { postMessageToWebview: vi.fn(async () => undefined) })
					vi.mocked(manageContext).mockImplementationOnce(async ({ messages }) => ({
						messages,
						summary: "bounded summary",
						cost: 0,
						prevContextTokens: 1,
					}))
					Object.assign(task, { say: vi.fn(never) })
				}
			}

			const pending = task
				.attemptApiRequest(1, {
					skipProviderRateLimit: true,
					ownerHandlesRetry: true,
					retryCategory: "context",
					retryDeadline: 1_100,
				})
				.next()
			const rejected = expect(pending).rejects.toThrow("Automatic retry deadline exceeded")
			await stageStarted
			await vi.advanceTimersByTimeAsync(100)
			await rejected

			expect(originalHandler.createMessage).not.toHaveBeenCalled()
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
			if (stage === "context-start" || stage === "post-start-tool-surface") {
				expect(Reflect.get(provider, "postMessageToWebview")).toHaveBeenLastCalledWith({
					type: "condenseTaskContextResponse",
					text: task.taskId,
				})
			}
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("cancels during lifecycle preflight without retaining request ownership and recovers", async () => {
		const { task, originalHandler } = harness()
		let markLifecycleStarted!: () => void
		let markLifecycleFinished!: () => void
		let releaseLifecycle!: () => void
		const lifecycleStarted = new Promise<void>((resolve) => {
			markLifecycleStarted = resolve
		})
		const lifecycleFinished = new Promise<void>((resolve) => {
			markLifecycleFinished = resolve
		})
		const lifecycleRelease = new Promise<void>((resolve) => {
			releaseLifecycle = resolve
		})
		const ensureLifecycle = Reflect.get(task, "ensureCanonicalLifecycleStepStarted") as {
			mockImplementationOnce(implementation: () => Promise<void>): void
		}
		ensureLifecycle.mockImplementationOnce(async () => {
			markLifecycleStarted()
			await lifecycleRelease
			markLifecycleFinished()
		})
		const publishPhase = Reflect.get(task, "publishCanonicalLifecyclePhase") as import("vitest").Mock
		const appendEvent = Reflect.get(task, "appendAgentTurnEvent") as import("vitest").Mock
		const controller = new AbortController()
		const pending = task
			.attemptApiRequest(0, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				interruptionSignal: controller.signal,
			})
			.next()
		await lifecycleStarted

		controller.abort(new Error("lifecycle preflight cancelled"))
		await expect(pending).rejects.toThrow("lifecycle preflight cancelled")
		expect(originalHandler.createMessage).not.toHaveBeenCalled()
		expect(publishPhase).not.toHaveBeenCalled()
		expect(appendEvent).not.toHaveBeenCalled()
		expect(task.currentRequestAbortController).toBeUndefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()

		// The abandoned lifecycle operation may settle later, but its guard prevents
		// it from committing any of the remaining stale preflight events.
		releaseLifecycle()
		await lifecycleFinished
		await Promise.resolve()
		expect(publishPhase).not.toHaveBeenCalled()
		expect(appendEvent).not.toHaveBeenCalled()

		const followUp = task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
		})
		expect(await followUp.next()).toMatchObject({ value: { type: "text", text: "response" } })
		expect(await followUp.next()).toEqual({ done: true, value: undefined })
	})

	it("expires a stalled lifecycle preflight at its absolute retry deadline without late commits", async () => {
		vi.useFakeTimers()
		try {
			vi.setSystemTime(1_000)
			const { task, originalHandler } = harness()
			let markLifecycleStarted!: () => void
			let releaseLifecycle!: () => void
			const lifecycleStarted = new Promise<void>((resolve) => {
				markLifecycleStarted = resolve
			})
			const lifecycleRelease = new Promise<void>((resolve) => {
				releaseLifecycle = resolve
			})
			const ensureLifecycle = Reflect.get(task, "ensureCanonicalLifecycleStepStarted") as {
				mockImplementationOnce(implementation: () => Promise<void>): void
			}
			ensureLifecycle.mockImplementationOnce(async () => {
				markLifecycleStarted()
				await lifecycleRelease
			})
			const publishPhase = Reflect.get(task, "publishCanonicalLifecyclePhase") as import("vitest").Mock
			const appendEvent = Reflect.get(task, "appendAgentTurnEvent") as import("vitest").Mock
			const pending = task
				.attemptApiRequest(1, {
					skipProviderRateLimit: true,
					ownerHandlesRetry: true,
					retryCategory: "transport",
					retryDeadline: 1_100,
				})
				.next()
			await lifecycleStarted

			const rejected = expect(pending).rejects.toThrow("Automatic retry deadline exceeded")
			await vi.advanceTimersByTimeAsync(100)
			await rejected
			expect(originalHandler.createMessage).not.toHaveBeenCalled()
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
			expect(appendEvent).toHaveBeenCalledOnce()
			expect(appendEvent).toHaveBeenCalledWith(
				{ type: "model_request_failed", purpose: "task", code: "ProviderTimeout" },
				expect.anything(),
				expect.objectContaining({ attemptId: capturedStep(task).attemptId }),
			)

			releaseLifecycle()
			await Promise.resolve()
			await Promise.resolve()
			expect(publishPhase).not.toHaveBeenCalled()
			expect(appendEvent).toHaveBeenCalledOnce()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("does not terminate a same-ID replacement from a delayed recovery event", async () => {
		const { task, provider } = harness()
		const held = deferred()
		let current = true
		const publish = vi.fn(async () => ({ accepted: true }))
		Object.assign(provider, { publishAgentLifecycleEvent: publish })
		Object.assign(task, {
			agentRunId: "shared-run",
			agentTurnId: "shared-turn",
			canonicalLifecycleQueue: held.promise,
			isCurrentApiConversationHistoryOwner: () => current,
		})
		const pending = task["enqueueCanonicalLifecycleEvent"](
			"turn_terminal",
			{ status: "interrupted", reason: "process_recovery" },
			undefined,
			undefined,
			{ required: true },
		)
		current = false
		held.resolve()
		await expect(pending).rejects.toThrow("superseded")
		expect(publish).not.toHaveBeenCalled()
	})

	it("drops a queued canonical lifecycle event after its request guard becomes stale", async () => {
		const { task, provider } = harness()
		let releaseQueue!: () => void
		const heldQueue = new Promise<void>((resolve) => {
			releaseQueue = resolve
		})
		const publishLifecycleEvent = vi.fn(async () => ({ accepted: true }))
		Object.assign(provider, { publishAgentLifecycleEvent: publishLifecycleEvent })
		Object.assign(task, {
			agentRunId: "old-run",
			agentTurnId: "old-turn",
			canonicalLifecycleQueue: heldQueue,
			canonicalLifecyclePersistenceFailure: undefined,
		})
		let current = true
		const pending = (Task.prototype as any).enqueueCanonicalLifecycleEvent.call(
			task,
			"phase_changed",
			{ phase: "working" },
			undefined,
			() => current,
		)

		current = false
		Object.assign(task, { agentRunId: "new-run", agentTurnId: "new-turn" })
		releaseQueue()
		await pending

		expect(publishLifecycleEvent).not.toHaveBeenCalled()
	})

	it("does not apply a late lifecycle rejection to the replacement turn", async () => {
		const { task, provider } = harness()
		let rejectPublish!: (error: Error) => void
		const publishLifecycleEvent = vi.fn(
			() =>
				new Promise<{ accepted: boolean; error: Error }>((_resolve, reject) => {
					rejectPublish = reject
				}),
		)
		const markLifecycleDegraded = vi.fn()
		Object.assign(provider, {
			publishAgentLifecycleEvent: publishLifecycleEvent,
			markAgentLifecycleDegraded: markLifecycleDegraded,
		})
		Object.assign(task, {
			agentRunId: "old-run",
			agentTurnId: "old-turn",
			canonicalLifecycleQueue: Promise.resolve(),
			canonicalLifecyclePersistenceFailure: undefined,
		})
		let current = true
		const pending = (Task.prototype as any).enqueueCanonicalLifecycleEvent.call(
			task,
			"phase_changed",
			{ phase: "working" },
			undefined,
			() => current,
		)
		await vi.waitFor(() => expect(publishLifecycleEvent).toHaveBeenCalledOnce())

		current = false
		Object.assign(task, { agentRunId: "new-run", agentTurnId: "new-turn" })
		rejectPublish(new Error("late rejected append"))
		await pending

		expect(Reflect.get(task, "canonicalLifecyclePersistenceFailure")).toBeUndefined()
		expect(markLifecycleDegraded).not.toHaveBeenCalled()
	})

	it("fences background usage ownership from a replacement request and transcript message", () => {
		const { task } = harness()
		const oldRequestController = new AbortController()
		const followUpController = new AbortController()
		const oldMessage = { ts: 1, type: "say", say: "api_req_started", text: "{}" } as const
		const replacementMessage = { ...oldMessage }
		Object.assign(task, {
			alphaMessages: [oldMessage],
			backgroundUsageDrainEpoch: 0,
			backgroundUsageDrainAbortController: undefined,
			abandoned: false,
		})
		const owner = (task as any).beginBackgroundUsageDrain(oldRequestController, 0, oldMessage)

		expect((task as any).isBackgroundUsageDrainCurrent(owner)).toBe(true)
		task.currentRequestAbortController = followUpController
		task.alphaMessages = [replacementMessage]
		expect((task as any).isBackgroundUsageDrainCurrent(owner)).toBe(false)
		;(task as any).invalidateBackgroundUsageDrain("replacement request")
		expect(owner.controller.signal.aborted).toBe(true)
		// A late timeout belongs to the captured old controller, never the mutable
		// current-request field now owned by the follow-up.
		owner.requestController?.abort(new Error("old usage timeout"))
		expect(oldRequestController.signal.aborted).toBe(true)
		expect(followUpController.signal.aborted).toBe(false)
		expect((task as any).isBackgroundUsageDrainCurrent(owner)).toBe(false)
	})

	it("bounds provider-lane pacing by the retry deadline before request ownership", async () => {
		vi.useFakeTimers()
		try {
			vi.setSystemTime(2_000)
			vi.spyOn(performance, "now").mockReturnValue(0)
			const { task, originalHandler } = harness()
			task.apiConfiguration = { ...task.apiConfiguration, rateLimitSeconds: 1 }
			Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
			Object.assign(task, { getProviderRateLimitLaneKey: vi.fn(async () => "deadline-lane") })
			const lanes = Reflect.get(Task, "providerRateLimitLanes") as Map<
				string,
				{ queue: Promise<void>; lastRequestTime?: number }
			>
			lanes.set("deadline-lane", { queue: Promise.resolve(), lastRequestTime: 0 })

			const pending = task
				.attemptApiRequest(1, {
					ownerHandlesRetry: true,
					retryCategory: "transport",
					retryDeadline: 2_100,
				})
				.next()
			const rejected = expect(pending).rejects.toThrow("Automatic retry deadline exceeded")
			await vi.advanceTimersByTimeAsync(100)
			await rejected

			expect(originalHandler.createMessage).not.toHaveBeenCalled()
			expect(lanes.get("deadline-lane")?.lastRequestTime).toBe(0)
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			Task.resetGlobalApiRequestTime()
			vi.useRealTimers()
		}
	})

	it("releases the provider lane when cancelled cleanup acknowledgement stalls and permits a healthy follow-up", async () => {
		let now = 0
		vi.spyOn(performance, "now").mockImplementation(() => now)
		const { task, originalHandler } = harness()
		task.apiConfiguration = { ...task.apiConfiguration, rateLimitSeconds: 1 }
		Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
		Object.assign(task, { getProviderRateLimitLaneKey: vi.fn(async () => "cleanup-lane") })
		const lanes = Reflect.get(Task, "providerRateLimitLanes") as Map<
			string,
			{ queue: Promise<void>; lastRequestTime?: number }
		>
		lanes.set("cleanup-lane", { queue: Promise.resolve(), lastRequestTime: 0 })
		let markCountdownStarted!: () => void
		let markCleanupStarted!: () => void
		const countdownStarted = new Promise<void>((resolve) => {
			markCountdownStarted = resolve
		})
		const cleanupStarted = new Promise<void>((resolve) => {
			markCleanupStarted = resolve
		})
		const cleanupNeverSettles = new Promise<void>(() => undefined)
		const say = vi.fn(async (_type: string, _text?: string, _images?: string[], partial?: boolean) => {
			if (partial === true) {
				markCountdownStarted()
				return
			}
			markCleanupStarted()
			await cleanupNeverSettles
		})
		Object.assign(task, { say })
		const controller = new AbortController()

		try {
			const pending = (task as any).maybeWaitForProviderRateLimit(
				0,
				undefined,
				controller.signal,
				Date.now() + 10_000,
			) as Promise<void>
			await countdownStarted
			controller.abort(new Error("rate-limit wait cancelled"))
			await cleanupStarted
			await expect(pending).rejects.toThrow("rate-limit wait cancelled")
			await expect(lanes.get("cleanup-lane")?.queue).resolves.toBeUndefined()
			expect(lanes.get("cleanup-lane")?.lastRequestTime).toBe(0)
			expect(originalHandler.createMessage).not.toHaveBeenCalled()

			now = 1_001
			Object.assign(task, { say: vi.fn(async () => undefined) })
			const followUp = task.attemptApiRequest(0, { ownerHandlesRetry: true })
			expect(await followUp.next()).toMatchObject({ value: { type: "text", text: "response" } })
			expect(await followUp.next()).toEqual({ done: true, value: undefined })
			expect(originalHandler.createMessage).toHaveBeenCalledOnce()
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
		} finally {
			Task.resetGlobalApiRequestTime()
		}
	})

	it.each(["context", "empty-response", undefined] as const)(
		"does not compact retained retries, but a new %s boundary sends changed inputs",
		async (retryCategory) => {
			const { task, live, originalHandler, getSystemPrompt } = harness()
			originalHandler.createMessage.mockImplementationOnce(() =>
				failBeforeFirstChunk(new Error("first chunk failed")),
			)
			await expect(
				task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next(),
			).rejects.toThrow("first chunk failed")
			const initial = capturedStep(task)
			live.contextTokens = 120_000
			live.prompt = "Recovered system prompt"
			live.mode = "architect"
			live.surface = surface("list_files")
			live.allowedFunctionNames = ["list_files"]
			task.apiConversationHistory = [{ role: "user", content: "recovered history" }]
			const retry = task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory: "transport",
			})
			await retry.next()
			await retry.next()
			expect(manageContext).not.toHaveBeenCalled()
			expect(willManageContext).not.toHaveBeenCalled()
			expect(getSystemPrompt).toHaveBeenCalledOnce()

			const replacementHandler = handler("recovery-model")
			task.api = replacementHandler
			task.apiConfiguration = { apiProvider: "vertex", apiModelId: "recovery-model" }
			Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
			const recovery = task.attemptApiRequest(2, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory,
			})
			await recovery.next()
			await recovery.next()
			const recovered = capturedStep(task)
			expect(recovered.snapshot.context.contextId).not.toBe(initial.snapshot.context.contextId)
			expect(recovered.requestId).not.toBe(initial.requestId)
			expect(() => initial.getRequest()).toThrow("released")
			expect(manageContext).toHaveBeenCalledOnce()
			expect(replacementHandler.createMessage).toHaveBeenCalledWith(
				"Recovered system prompt",
				[{ role: "user", content: "recovered history" }],
				expect.objectContaining({
					mode: "architect",
					tools: live.surface.schemas,
					allowedFunctionNames: ["list_files"],
				}),
			)
		},
	)

	it.each(["openai", "vertex", "vscode-lm"] as const)(
		"retains recent %s provider state through real compaction and a transport retry",
		async (apiProvider) => {
			const { task, live, originalHandler } = harness()
			task.apiConfiguration = { apiProvider, apiModelId: "original-model" }
			Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
			const execute = live.surface.registry.resolve("read_file")!.execute
			const toolCall = {
				type: "tool_use" as const,
				id: "recent-read",
				name: "read_file",
				input: { path: "recent.ts", password: "literal retained fixture" },
			}
			const toolResult = {
				type: "tool_result" as const,
				tool_use_id: toolCall.id,
				content: "recent exact read result",
				is_error: false,
			}
			const encryptedReasoning = {
				type: "reasoning" as const,
				id: "recent-reasoning-id",
				encrypted_content: "opaque encrypted continuation",
				summary: [{ type: "summary_text", text: "recent reasoning summary" }],
			}
			const assistant = {
				role: "assistant" as const,
				content: [toolCall],
				...(apiProvider === "vertex"
					? {
							reasoning_details: [
								{
									type: "reasoning.encrypted",
									data: "opaque Gemini state",
									continuation_token: "opaque cursor",
								},
							],
						}
					: {}),
				...(apiProvider === "vscode-lm"
					? { vscodeLmStatefulMarker: Buffer.from("opaque VS Code state").toString("base64") }
					: {}),
			}
			const result = { role: "user" as const, content: [toolResult] }
			const summaryHandler = {
				...handler("summary-model"),
				countTokens: vi.fn<ApiHandler["countTokens"]>(async (content) =>
					Math.ceil(Buffer.byteLength(JSON.stringify(content), "utf8") / 4),
				),
			}
			summaryHandler.createMessage.mockImplementation(async function* () {
				yield { type: "text", text: "Older work is complete. Continue from the recent read." }
				yield {
					type: "outcome",
					status: "completed",
					terminal: true,
					semanticOutputObserved: true,
				}
			})
			// Keep the recent transaction small; either older message alone exceeds the tail budget.
			const messages: ApiMessage[] = [
				{ role: "user", content: "superseded request ".repeat(512) },
				{ role: "assistant", content: "obsolete investigation ".repeat(512) },
				{ role: "user", content: "Use the recent read and preserve my correction." },
				...(apiProvider === "openai"
					? [{ role: "assistant" as const, content: [], ...encryptedReasoning }]
					: []),
				assistant,
				result,
			]
			const options = {
				messages,
				apiHandler: summaryHandler,
				systemPrompt: live.prompt,
				taskId: task.taskId,
				recentTailTokenBudget: 1_024,
				maxContextTokens: 2_048,
				metadata: { taskId: task.taskId, tools: [...live.surface.schemas] },
			}
			const compacted = await summarizeConversation(options)
			expect(compacted.error).toBeUndefined()
			task.apiConversationHistory = compacted.messages
			live.contextTokens = compacted.newContextTokens!
			originalHandler.createMessage.mockImplementationOnce(() =>
				failBeforeFirstChunk(new Error("post-compaction transport failure")),
			)
			await expect(
				task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next(),
			).rejects.toThrow("post-compaction transport failure")
			const firstStep = capturedStep(task)
			const firstCall = originalHandler.createMessage.mock.calls[0]
			const expectedRequest = logicalRequest(firstCall)
			const wireTail = [...(apiProvider === "openai" ? [encryptedReasoning] : []), assistant, result]
			expect(expectedRequest.messages.slice(-wireTail.length)).toEqual(wireTail)
			expect(getEffectiveApiHistory(compacted.messages)).toContainEqual(assistant)
			expect(JSON.stringify(expectedRequest.messages)).not.toContain("obsolete investigation")
			const blocks = expectedRequest.messages.flatMap((message) =>
				Array.isArray(message.content) ? message.content : [],
			)
			expect(blocks.filter((block) => block.type === "tool_use")).toEqual([toolCall])
			expect(blocks.filter((block) => block.type === "tool_result")).toEqual([toolResult])
			// The already compacted step captures only its dispatch surface.
			// A retained transport retry must not rebuild that captured surface.
			const toolBuildsBeforeRetry = vi.mocked(buildNativeToolsArrayWithRestrictions).mock.calls.length
			expect(toolBuildsBeforeRetry).toBe(1)

			firstCall[1].at(-2)!.content = "adapter-mutated recent turn"
			task.apiConversationHistory = [{ role: "user", content: "changed live history" }]
			live.contextTokens = 120_000
			live.prompt = "changed live prompt"
			live.mode = "architect"
			live.surface = surface("list_files")
			const replacementHandler = handler("replacement-model")
			task.api = replacementHandler
			task.apiConfiguration = { apiProvider: "vertex", apiModelId: "replacement-model" }
			Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
			const retry = task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory: "transport",
			})
			await expect(retry.next()).resolves.toMatchObject({ value: { type: "text", text: "response" } })
			await expect(retry.next()).resolves.toEqual({ value: undefined, done: true })
			const secondCall = originalHandler.createMessage.mock.calls[1]
			expect(logicalRequest(secondCall)).toEqual(expectedRequest)
			expect(secondCall[2]!.requestId).toBe(firstCall[2]!.requestId)
			expect(secondCall[2]!.attemptId).not.toBe(firstCall[2]!.attemptId)
			expect(secondCall[2]!.signal).not.toBe(firstCall[2]!.signal)
			expect(capturedStep(task).snapshot.context.contextId).toBe(firstStep.snapshot.context.contextId)
			expect(originalHandler.createMessage).toHaveBeenCalledTimes(2)
			expect(replacementHandler.createMessage).not.toHaveBeenCalled()
			expect(buildNativeToolsArrayWithRestrictions).toHaveBeenCalledTimes(toolBuildsBeforeRetry)
			expect(manageContext).toHaveBeenCalledOnce()
			expect(summaryHandler.createMessage).toHaveBeenCalledOnce()
			expect(summaryHandler.createMessage.mock.calls[0][2]).toMatchObject({ tools: [], tool_choice: "none" })
			expect(execute).not.toHaveBeenCalled()
		},
	)

	it("retains raw wire input and the handler in the bounded direct-caller retry path", async () => {
		const { task, live, originalHandler } = harness()
		live.autoApprovalEnabled = true
		const replacementHandler = handler("replacement-model")
		Object.assign(task, {
			backoffAndAnnounce: vi.fn(async () => {
				task.api = replacementHandler
				live.prompt = "changed while backing off"
				task.apiConversationHistory = [{ role: "user", content: "changed live history" }]
			}),
		})
		originalHandler.createMessage.mockImplementationOnce(() =>
			failBeforeFirstChunk(new Error("first chunk failed")),
		)
		const request = task.attemptApiRequest(0, { skipProviderRateLimit: true })
		await expect(request.next()).resolves.toMatchObject({ value: { type: "text", text: "response" } })
		await request.next()
		expect(originalHandler.createMessage).toHaveBeenCalledTimes(2)
		expect(replacementHandler.createMessage).not.toHaveBeenCalled()
		const [first, second] = originalHandler.createMessage.mock.calls
		expect(logicalRequest(second)).toEqual(logicalRequest(first))
		expect(second[2]!.requestId).toBe(first[2]!.requestId)
		expect(second[2]!.attemptId).not.toBe(first[2]!.attemptId)
		expect(second[2]!.signal).not.toBe(first[2]!.signal)
		expect(capturedStep(task).snapshot.context.retryAttempt).toBe(1)
	})

	it("gives a long initial failure a fresh explicit recovery allowance and then enforces it", async () => {
		const { task, live, originalHandler } = harness()
		live.autoApprovalEnabled = true
		Reflect.set(task, "agentRetryPolicy", new AgentRetryPolicy({ maxAttempts: 4, maxElapsedMs: 90_000 }))
		let elapsedMs = 0
		vi.spyOn(performance, "now").mockImplementation(() => elapsedMs)
		const backoff = vi.fn(async () => {})
		Object.assign(task, { backoffAndAnnounce: backoff })
		originalHandler.createMessage
			.mockImplementationOnce(async function* () {
				elapsedMs = 600_000
				yield* []
				throw new Error("initial long request failed")
			})
			.mockImplementationOnce(async function* () {
				elapsedMs = 690_001
				yield* []
				throw new Error("recovery allowance exhausted")
			})

		await expect(task.attemptApiRequest(0, { skipProviderRateLimit: true }).next()).rejects.toThrow(
			"recovery allowance exhausted",
		)

		expect(originalHandler.createMessage).toHaveBeenCalledTimes(2)
		expect(backoff).toHaveBeenCalledOnce()
		expect(task.currentRequestAbortController).toBeUndefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
	})

	it.each(["retry-event", "announcement", "countdown"] as const)(
		"bounds a stalled main-loop %s by its absolute retry deadline",
		async (stage) => {
			vi.useFakeTimers()
			try {
				vi.setSystemTime(3_000)
				const { task } = harness()
				const never = () => new Promise<void>(() => undefined)
				const appendEvent = vi.fn(stage === "retry-event" ? never : async () => undefined)
				const say = vi.fn(stage === "announcement" ? never : async () => undefined)
				Object.assign(task, { appendAgentTurnEvent: appendEvent, say })
				const controller = new AbortController()
				const pending = (task as any).waitForRetryDecision(
					{ shouldRetry: true, attempt: 1, nextAttempt: 2, delayMs: 1_000 },
					new Error("retryable failure"),
					controller.signal,
					3_100,
				)
				if (stage !== "countdown") {
					await vi.waitFor(() => expect(stage === "retry-event" ? appendEvent : say).toHaveBeenCalledOnce())
				}

				const rejected = expect(pending).rejects.toThrow("Automatic retry deadline exceeded")
				await vi.advanceTimersByTimeAsync(100)
				await rejected
				expect(vi.getTimerCount()).toBe(0)
				if (stage === "retry-event") expect(say).not.toHaveBeenCalled()
				if (stage === "countdown") expect(say).toHaveBeenCalledOnce()
			} finally {
				vi.useRealTimers()
			}
		},
	)

	it("bounds a direct compatibility retry wait by the tighter supplied deadline", async () => {
		vi.useFakeTimers()
		try {
			vi.setSystemTime(4_000)
			const { task, live, originalHandler } = harness()
			live.autoApprovalEnabled = true
			originalHandler.createMessage.mockImplementationOnce(() =>
				failBeforeFirstChunk(new Error("retryable first-chunk failure")),
			)
			const backoff = vi.fn(
				(_retryAttempt: number, _error: unknown, _retryDeadline?: number) => new Promise<void>(() => undefined),
			)
			Object.assign(task, { backoffAndAnnounce: backoff })

			const pending = task
				.attemptApiRequest(0, {
					skipProviderRateLimit: true,
					retryDeadline: 4_100,
				})
				.next()
			await vi.waitFor(() => expect(backoff).toHaveBeenCalledOnce())
			const rejected = expect(pending).rejects.toThrow("Automatic retry deadline exceeded")
			await vi.advanceTimersByTimeAsync(100)
			await rejected

			expect(backoff.mock.calls[0]?.[2]).toBe(4_100)
			expect(originalHandler.createMessage).toHaveBeenCalledOnce()
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("stops the direct compatibility countdown when its UI acknowledgement outlives the retry deadline", async () => {
		vi.useFakeTimers()
		try {
			vi.setSystemTime(5_000)
			const { task, live, originalHandler } = harness()
			live.autoApprovalEnabled = true
			Object.assign(task, {
				agentRetryPolicy: new AgentRetryPolicy({ maxAttempts: 2, jitter: "none", baseDelayMs: 1_000 }),
			})
			originalHandler.createMessage.mockImplementationOnce(() =>
				failBeforeFirstChunk(new Error("retryable first-chunk failure")),
			)
			const say = vi.fn(() => new Promise<void>(() => undefined))
			Object.assign(task, { say })

			const pending = task
				.attemptApiRequest(0, {
					skipProviderRateLimit: true,
					retryDeadline: 5_100,
				})
				.next()
			await vi.waitFor(() => expect(say).toHaveBeenCalledOnce())
			const rejected = expect(pending).rejects.toThrow("Automatic retry deadline exceeded")
			await vi.advanceTimersByTimeAsync(100)
			await rejected

			expect(originalHandler.createMessage).toHaveBeenCalledOnce()
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("interrupts a stalled compatibility stream, closes its iterator, and permits a healthy follow-up", async () => {
		const { task, live, originalHandler } = harness()
		live.autoApprovalEnabled = true
		const closeCompatibilityIterator = vi.fn(async () => ({ done: true as const, value: undefined }))
		const stalledCompatibilityStream = {
			[Symbol.asyncIterator]() {
				return this
			},
			next: vi.fn(() => new Promise<IteratorResult<never>>(() => undefined)),
			return: closeCompatibilityIterator,
		} as unknown as ApiStream
		originalHandler.createMessage
			.mockImplementationOnce(() => failBeforeFirstChunk(new Error("initial transport failure")))
			.mockImplementationOnce(() => stalledCompatibilityStream)
		const backoff = vi.fn(async () => undefined)
		Object.assign(task, { backoffAndAnnounce: backoff })
		const controller = new AbortController()
		const pending = task
			.attemptApiRequest(0, {
				skipProviderRateLimit: true,
				interruptionSignal: controller.signal,
			})
			.next()
		await vi.waitFor(() => expect(originalHandler.createMessage).toHaveBeenCalledTimes(2))
		const compatibilityMetadata = originalHandler.createMessage.mock.calls[1]?.[2]

		controller.abort(new Error("compatibility retry cancelled"))
		await expect(pending).rejects.toThrow("compatibility retry cancelled")
		expect(compatibilityMetadata?.signal?.aborted).toBe(true)
		expect(closeCompatibilityIterator).toHaveBeenCalledOnce()
		expect(task.currentRequestAbortController).toBeUndefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()

		originalHandler.createMessage.mockImplementationOnce(async function* () {
			yield { type: "text", text: "healthy follow-up" }
		})
		const followUp = task.attemptApiRequest(0, {
			skipProviderRateLimit: true,
			ownerHandlesRetry: true,
		})
		expect(await followUp.next()).toMatchObject({ value: { type: "text", text: "healthy follow-up" } })
		expect(await followUp.next()).toEqual({ done: true, value: undefined })
		expect(originalHandler.createMessage).toHaveBeenCalledTimes(3)
	})

	it("lets the outer retry deadline stop a stalled compatibility read when API timeout is disabled", async () => {
		vi.useFakeTimers()
		try {
			vi.setSystemTime(6_000)
			vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
				get: (key: string, defaultValue: unknown) => (key === "apiRequestTimeout" ? 0 : defaultValue),
			} as any)
			const { task, live, originalHandler } = harness()
			live.autoApprovalEnabled = true
			const closeCompatibilityIterator = vi.fn(async () => ({ done: true as const, value: undefined }))
			const stalledCompatibilityStream = {
				[Symbol.asyncIterator]() {
					return this
				},
				next: vi.fn(() => new Promise<IteratorResult<never>>(() => undefined)),
				return: closeCompatibilityIterator,
			} as unknown as ApiStream
			originalHandler.createMessage
				.mockImplementationOnce(() => failBeforeFirstChunk(new Error("initial transport failure")))
				.mockImplementationOnce(() => stalledCompatibilityStream)
			Object.assign(task, { backoffAndAnnounce: vi.fn(async () => undefined) })

			const pending = task
				.attemptApiRequest(0, {
					skipProviderRateLimit: true,
					retryDeadline: 6_100,
				})
				.next()
			const rejected = expect(pending).rejects.toMatchObject({ name: "ApiStreamDeadlineError" })
			await vi.waitFor(() => expect(originalHandler.createMessage).toHaveBeenCalledTimes(2))
			const compatibilityMetadata = originalHandler.createMessage.mock.calls[1]?.[2]

			await vi.advanceTimersByTimeAsync(100)
			await rejected
			expect(compatibilityMetadata?.deadline).toBe(6_100)
			expect(Reflect.get(task, "appendAgentTurnEvent")).toHaveBeenCalledWith(
				{ type: "model_request_failed", purpose: "task", code: "ProviderTimeout" },
				expect.anything(),
				expect.objectContaining({ attemptId: compatibilityMetadata?.attemptId }),
			)
			expect(compatibilityMetadata?.signal?.aborted).toBe(true)
			expect(closeCompatibilityIterator).toHaveBeenCalledOnce()
			expect(originalHandler.createMessage).toHaveBeenCalledTimes(2)
			expect(task.currentRequestAbortController).toBeUndefined()
			expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("returns context errors to the direct caller instead of replaying obsolete captured input", async () => {
		const { task, live, originalHandler } = harness()
		live.autoApprovalEnabled = true
		const backoff = vi.fn(async () => {})
		Object.assign(task, { backoffAndAnnounce: backoff })
		originalHandler.createMessage.mockImplementationOnce(() =>
			failBeforeFirstChunk(Object.assign(new Error("context recovery required"), { retryCategory: "context" })),
		)
		await expect(task.attemptApiRequest(0, { skipProviderRateLimit: true }).next()).rejects.toThrow(
			"context recovery required",
		)
		expect(originalHandler.createMessage).toHaveBeenCalledOnce()
		expect(backoff).not.toHaveBeenCalled()
	})

	it("settles an empty compatibility response without another retained retry", async () => {
		const { task, live, originalHandler } = harness()
		live.autoApprovalEnabled = true
		// Fail fast if the old loop retries EOF without advancing its attempt budget.
		const backoff = vi
			.fn(async (): Promise<void> => {
				throw new Error("Unexpected retry after empty response")
			})
			.mockResolvedValueOnce(undefined)
		Object.assign(task, { backoffAndAnnounce: backoff })
		originalHandler.createMessage
			.mockImplementation(async function* () {
				yield* []
			})
			.mockImplementationOnce(() => failBeforeFirstChunk(new Error("initial transport failure")))
		const request = task.attemptApiRequest(0, { skipProviderRateLimit: true })
		await expect(request.next()).rejects.toMatchObject({
			message: "Provider returned an empty response",
			retryCategory: "empty-response",
			firstChunkFailure: true,
		})
		await expect(request.next()).resolves.toEqual({ value: undefined, done: true })
		expect(originalHandler.createMessage).toHaveBeenCalledTimes(2)
		expect(backoff).toHaveBeenCalledOnce()
		expect(task.isWaitingForFirstChunk).toBe(false)
		expect(task.currentRequestAbortController).toBeUndefined()
		expect(Reflect.get(task, "currentRequestSignal")).toBeUndefined()
	})

	it.each(["context", "transport", "rate-limit"] as const)(
		"propagates the latest %s compatibility failure to the direct caller",
		async (retryCategory) => {
			const { task, live, originalHandler } = harness()
			live.autoApprovalEnabled = true
			const backoff = vi.fn(async () => {})
			Object.assign(task, { backoffAndAnnounce: backoff })
			const latestError = Object.assign(new Error("latest compatibility failure"), { retryCategory })
			originalHandler.createMessage
				.mockImplementationOnce(() => failBeforeFirstChunk(new Error("initial transport failure")))
				.mockImplementationOnce(() => failBeforeFirstChunk(latestError))
			const request = task.attemptApiRequest(0, { skipProviderRateLimit: true })
			await expect(request.next()).rejects.toBe(latestError)
			await expect(request.next()).resolves.toEqual({ value: undefined, done: true })
			expect(originalHandler.createMessage).toHaveBeenCalledTimes(2)
			expect(backoff).toHaveBeenCalledOnce()
			expect(task.isWaitingForFirstChunk).toBe(false)
			expect(task.currentRequestAbortController).toBeUndefined()
		},
	)

	it.each(["completed", "aborted", "exhausted"] as const)(
		"releases only raw retry input after %s lifecycle finalization",
		async (status) => {
			const { task, originalHandler } = harness()
			originalHandler.createMessage.mockImplementationOnce(() =>
				failBeforeFirstChunk(new Error("first chunk failed")),
			)
			await expect(
				task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next(),
			).rejects.toThrow("first chunk failed")
			const original = capturedStep(task)
			const request = task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory: "transport",
			})
			await request.next()
			await request.next()
			const retained = capturedStep(task)
			expect(original.getRequest()).toEqual(retained.getRequest())
			const publish = vi.fn(async () => {
				expect(() => retained.getRequest()).not.toThrow()
			})
			Object.assign(task, { enqueueCanonicalLifecycleEvent: publish })
			const finalize = Reflect.get(task, "finishCanonicalLifecycleTurn") as (
				outcome: AgentTurnOutcome,
			) => Promise<void>
			await finalize.call(task, { status } as AgentTurnOutcome)
			expect(publish.mock.calls).toHaveLength(2)
			expect(capturedStep(task).snapshot).toBe(retained.snapshot)
			expect(() => original.getRequest()).toThrow("released")
			expect(() => retained.getRequest()).toThrow("released")
		},
	)

	it.each(["anthropic", "gemini", "openai", "vscode-lm", "summary"] as const)(
		"persists a successful retry's %s response state from the captured handler and protocol",
		async (kind) => {
			const { task, originalHandler } = harness()
			const modelId = kind === "anthropic" ? "claude-original-model" : "original-model"
			originalHandler.getModel = handler(modelId).getModel
			task.apiConfiguration = {
				apiProvider:
					kind === "anthropic" || kind === "gemini" ? "vertex" : kind === "summary" ? "openai" : kind,
				apiModelId: modelId,
			}
			Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
			const hasSignature = kind === "anthropic" || kind === "gemini"
			const reasoning = kind === "anthropic" || kind === "summary" ? "captured reasoning" : undefined
			Object.assign(originalHandler, {
				getResponseId: () => "original-response",
				getThoughtSignature: () => (hasSignature ? "original-signature" : undefined),
				getEncryptedContent: () =>
					kind === "openai"
						? { encrypted_content: "original-encrypted", id: "original-reasoning" }
						: undefined,
				getSummary: () => (kind === "summary" ? [{ text: "original-summary" }] : undefined),
				getReasoningDetails: () =>
					kind === "gemini" ? [{ type: "reasoning.encrypted", data: "original-details" }] : undefined,
				getStatefulMarker: () => (kind === "vscode-lm" ? "original-stateful-marker" : undefined),
			})
			originalHandler.createMessage.mockImplementationOnce(() =>
				failBeforeFirstChunk(new Error("first chunk failed")),
			)
			await expect(
				task.attemptApiRequest(0, { skipProviderRateLimit: true, ownerHandlesRetry: true }).next(),
			).rejects.toThrow("first chunk failed")
			const replacementMetadata = {
				getResponseId: vi.fn(() => "replacement-response"),
				getThoughtSignature: vi.fn(() => "replacement-signature"),
				getEncryptedContent: vi.fn(() => ({ encrypted_content: "replacement-encrypted" })),
				getSummary: vi.fn(() => [{ text: "replacement-summary" }]),
				getReasoningDetails: vi.fn(() => [{ type: "reasoning.encrypted", data: "replacement-details" }]),
				getStatefulMarker: vi.fn(() => "replacement-stateful-marker"),
			}
			task.api = Object.assign(handler("replacement-model"), replacementMetadata)
			task.apiConfiguration = {
				apiProvider: kind === "anthropic" ? "openai" : "vertex",
				apiModelId: "replacement-model",
			}
			Reflect.set(task, "effectiveApiConfiguration", { ...task.apiConfiguration })
			const request = task.attemptApiRequest(1, {
				skipProviderRateLimit: true,
				ownerHandlesRetry: true,
				retryCategory: "transport",
			})
			await expect(request.next()).resolves.toMatchObject({ value: { type: "text", text: "response" } })
			await request.next()
			const persist = Reflect.get(task, "persistAssistantResponseBeforeEffects") as (
				message: ApiMessage,
				reasoning?: string,
			) => Promise<boolean>
			await expect(
				persist.call(task, { role: "assistant", content: [{ type: "text", text: "response" }] }, reasoning),
			).resolves.toBe(true)
			const persisted = task.apiConversationHistory.at(-1)
			expect(persisted).toMatchObject({ role: "assistant", id: "original-response" })
			expect(Reflect.get(task, "saveApiConversationHistory")).toHaveBeenCalledOnce()
			const text = { type: "text", text: "response" }
			if (kind === "anthropic") {
				expect(persisted!.content).toEqual([
					{ type: "thinking", thinking: "captured reasoning", signature: "original-signature" },
					text,
				])
			} else if (kind === "gemini") {
				expect(persisted!.reasoning_details).toEqual([
					{ type: "reasoning.encrypted", data: "original-details" },
				])
				expect(persisted!.content).toEqual([
					text,
					{ type: "thoughtSignature", thoughtSignature: "original-signature" },
				])
			} else if (kind === "openai") {
				expect(persisted!.content).toEqual([
					{
						type: "reasoning",
						summary: [],
						encrypted_content: "original-encrypted",
						id: "original-reasoning",
					},
					text,
				])
			} else if (kind === "vscode-lm") {
				expect(persisted).toMatchObject({ vscodeLmStatefulMarker: "original-stateful-marker", content: [text] })
			} else {
				expect(persisted!.content).toEqual([
					{ type: "reasoning", text: "captured reasoning", summary: [{ text: "original-summary" }] },
					text,
				])
			}
			for (const getter of Object.values(replacementMetadata)) expect(getter).not.toHaveBeenCalled()
			expect(() => capturedStep(task).getRequest()).not.toThrow()
		},
	)
})
