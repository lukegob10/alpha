import type { Anthropic } from "@anthropic-ai/sdk"
import { GoogleGenAI } from "@google/genai"
import type { ApiHandler, SingleCompletionHandler } from "../../index"
import * as requestTimeout from "../utils/timeout-config"
import type { ApiStreamChunk } from "../../transform/stream"
import { convertAnthropicMessagesToGemini } from "../../transform/gemini-format"
import { AgentResponseAccumulator } from "../../../core/agent/AgentResponseAccumulator"
import { observeModelRequestStream } from "../../../core/agent/ModelRequestHooks"
import { buildCanonicalAssistantHistoryContent } from "../../../core/task-persistence/canonicalAssistantHistory"
import { GeminiHandler } from "../gemini-native"
import { VertexHandler } from "../vertex"
import i18next from "../../../i18n"
import commonTranslations from "../../../i18n/locales/en/common.json"

const { generateContent, generateContentStream } = vi.hoisted(() => ({
	generateContent: vi.fn(),
	generateContentStream: vi.fn(),
}))

vi.mock("@google/genai", async (importOriginal) => ({
	...(await importOriginal<typeof import("@google/genai")>()),
	GoogleGenAI: vi.fn(function () {
		return { models: { generateContent, generateContentStream } }
	}),
}))

const messages: Anthropic.MessageParam[] = [{ role: "user", content: "Inspect the project" }]
const routes: Array<{ name: string; create(): ApiHandler & SingleCompletionHandler }> = [
	{ name: "native", create: () => new GeminiHandler({ geminiApiKey: "fixture-key" }) },
	{
		name: "Vertex",
		create: () =>
			new VertexHandler({
				apiModelId: "gemini-3.7-flash",
				vertexProjectId: "fixture-project",
				vertexRegion: "global",
			}),
	},
]

describe("Gemini stream fidelity", () => {
	it.each(routes)(
		"blocks a late $name transport and closes a returned stream after cancellation",
		async ({ create }) => {
			const controller = new AbortController()
			const cancelled = new Error("The turn stopped")
			let recordSignal!: (signal: AbortSignal) => void
			let admitStream!: (stream: AsyncIterable<never>) => void
			let markClosed!: () => void
			const receivedSignal = new Promise<AbortSignal>((resolve) => (recordSignal = resolve))
			const admission = new Promise<AsyncIterable<never>>((resolve) => (admitStream = resolve))
			const closed = new Promise<void>((resolve) => (markClosed = resolve))
			const next = vi.fn()
			generateContentStream.mockImplementationOnce(({ config }) => {
				recordSignal(config.abortSignal)
				return admission
			})
			const result = create()
				.createMessage("System", messages, { taskId: "cancelled", signal: controller.signal })
				.next()
			const rejected = expect(result).rejects.toBe(cancelled)
			const signal = await receivedSignal
			controller.abort(cancelled)
			await rejected
			expect(() => signal.addEventListener("abort", () => {})).toThrow(cancelled)
			admitStream({
				[Symbol.asyncIterator]() {
					return {
						next,
						return: async () => {
							markClosed()
							return { done: true, value: undefined }
						},
					}
				},
			})
			await closed
			expect(next).not.toHaveBeenCalled()
		},
	)

	it.each(routes.flatMap((route) => ["stream", "completion"].map((operation) => ({ ...route, operation }))))(
		"preserves $name $operation errors and retry metadata",
		async ({ create, operation }) => {
			const failure = Object.assign(new Error("Fixture quota exhausted"), {
				response: { status: "429" },
				code: "RESOURCE_EXHAUSTED",
				retryAfterMs: 2500,
				retryable: false,
				errorDetails: [{ reason: "QUOTA_EXHAUSTED" }],
			})
			const handler = create()
			if (operation === "stream") generateContentStream.mockRejectedValueOnce(failure)
			else generateContent.mockRejectedValueOnce(failure)
			const result =
				operation === "stream"
					? (async () => {
							for await (const _chunk of handler.createMessage("System", messages)) {
								// Drain the failed request without changing its error contract.
							}
						})()
					: handler.completePrompt("Summarize the project")

			await expect(result).rejects.toMatchObject({
				status: 429,
				statusCode: 429,
				code: "RESOURCE_EXHAUSTED",
				retryAfterMs: 2500,
				retryable: false,
				retryCategory: "rate-limit",
				errorDetails: [{ reason: "QUOTA_EXHAUSTED" }],
			})
			await expect(result).rejects.toThrow("Fixture quota exhausted")
		},
	)

	it.each(routes)("preserves a non-Error $name stream failure", async ({ create }) => {
		const failure = { status: 503, message: "Provider is unavailable" }
		generateContentStream.mockRejectedValueOnce(failure)
		const result = (async () => {
			for await (const _chunk of create().createMessage("System", messages)) {
				// Non-Error SDK failures must remain available to the host's error handling.
			}
		})()

		await expect(result).rejects.toBe(failure)
	})

	it.each(routes)("retains $name startup hook provenance alongside project instructions", async ({ create }) => {
		generateContentStream.mockResolvedValue({
			async *[Symbol.asyncIterator]() {
				yield { candidates: [{ content: { parts: [{ text: "Done" }] }, finishReason: "STOP" }] }
			},
		})
		const history = [
			{
				role: "user" as const,
				input_origin: "agent",
				content: "Startup hook guidance",
				hook_prompt: {
					event: "SessionStart",
					fragments: [{ hook_run_id: "startup", text: "Startup hook guidance" }],
				},
			},
			{ role: "user" as const, content: "Human request" },
		]
		const before = structuredClone(history)
		for await (const _chunk of create().createMessage("System", history, {
			taskId: "startup-hook-wire-fixture",
			instructionFragments: [
				{ role: "developer", origin: "system", content: "System" },
				{ role: "user", origin: "agent-rules", content: "Project instructions" },
			],
		})) {
			/* Drain the captured wire request. */
		}
		const request = generateContentStream.mock.calls[0]![0]
		expect(request.contents).toEqual([
			{ role: "user", parts: [{ text: "Project instructions" }] },
			{
				role: "user",
				parts: [
					{
						text: '<developer_context source="lifecycle_hook" event="SessionStart">\nStartup hook guidance\n</developer_context>',
					},
				],
			},
			{ role: "user", parts: [{ text: "Human request" }] },
		])
		expect(history).toEqual(before)
	})

	it.each(routes)(
		"keeps $name SDK total timeouts out of a progressing inactivity-controlled stream",
		async ({ create }) => {
			vi.useFakeTimers()
			vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(100)
			const schedule = vi.spyOn(globalThis, "setTimeout")
			generateContentStream.mockResolvedValue({
				async *[Symbol.asyncIterator]() {
					for (let index = 0; index < 4; index++) {
						await new Promise<void>((resolve) => setTimeout(resolve, 60))
						yield {
							candidates: [
								{
									content: { parts: [{ text: `chunk ${index}` }] },
									...(index === 3 ? { finishReason: "STOP" } : {}),
								},
							],
						}
					}
				},
			})
			const text: string[] = []
			const consuming = (async () => {
				for await (const chunk of create().createMessage("System", messages)) {
					if (chunk.type === "text") text.push(chunk.text)
				}
			})()
			try {
				await vi.advanceTimersByTimeAsync(240)
				await consuming
				expect(text).toEqual(["chunk 0", "chunk 1", "chunk 2", "chunk 3"])
				expect(generateContentStream.mock.calls[0][0].config.httpOptions ?? {}).not.toHaveProperty("timeout")
				expect(schedule.mock.calls.filter(([, delay]) => delay === 100)).toHaveLength(2)
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				schedule.mockRestore()
				vi.useRealTimers()
			}
		},
	)

	it.each(routes)("reports a genuine $name stream stall as retryable provider inactivity", async ({ create }) => {
		vi.useFakeTimers()
		vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(100)
		generateContentStream.mockResolvedValue({
			[Symbol.asyncIterator]() {
				return { next: () => new Promise<never>(() => {}), return: async () => ({ done: true as const }) }
			},
		})
		const result = create()
			.createMessage("System", messages)
			.next()
			.catch((error: unknown) => error)
		try {
			await vi.advanceTimersByTimeAsync(100)
			expect(await result).toMatchObject({
				code: "ProviderTimeout",
				timeoutScope: "provider_idle",
				retryable: true,
			})
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it.each(routes.flatMap((route) => ["admission", "read"].map((phase) => ({ ...route, phase }))))(
		"clears the $name inactivity timer when Stop interrupts a stalled SDK $phase",
		async ({ create, phase }) => {
			vi.useFakeTimers()
			vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(600_000)
			const controller = new AbortController()
			const pending = new Promise<never>(() => {})
			const close = vi.fn(async () => ({ done: true as const, value: undefined }))
			if (phase === "admission") {
				generateContentStream.mockReturnValueOnce(pending)
			} else {
				generateContentStream.mockResolvedValueOnce({
					[Symbol.asyncIterator]: () => ({ next: () => pending, return: close }),
				})
			}
			const result = create()
				.createMessage("System", messages, { taskId: "stop-stalled-stream", signal: controller.signal })
				.next()
			try {
				await vi.advanceTimersByTimeAsync(0)
				expect(vi.getTimerCount()).toBe(1)

				const reason = new Error("Caller stopped")
				const cancelled = expect(result).rejects.toBe(reason)
				controller.abort(reason)
				await cancelled
				expect(generateContentStream.mock.calls[0][0].config.abortSignal.reason).toBe(reason)
				if (phase === "read") expect(close).toHaveBeenCalledOnce()
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				controller.abort()
				await result.catch(() => undefined)
				vi.useRealTimers()
			}
		},
	)

	it.each(routes)("preserves an explicit $name compaction deadline during stream progress", async ({ create }) => {
		vi.useFakeTimers()
		vi.spyOn(requestTimeout, "getApiRequestTimeout").mockReturnValue(100)
		generateContentStream.mockResolvedValue({
			async *[Symbol.asyncIterator]() {
				for (let index = 0; index < 4; index++) {
					await new Promise<void>((resolve) => setTimeout(resolve, 60))
					yield { candidates: [{ content: { parts: [{ text: `chunk ${index}` }] } }] }
				}
			},
		})
		const consuming = (async () => {
			for await (const _chunk of create().createMessage("System", messages, {
				taskId: "explicit-compaction-deadline",
				deadline: Date.now() + 150,
				deadlineScope: "compaction_deadline",
			})) {
				// The deadline must win even when the provider keeps progressing.
			}
		})().catch((error: unknown) => error)
		try {
			await vi.advanceTimersByTimeAsync(150)
			expect(await consuming).toMatchObject({
				code: "ProviderTimeout",
				timeoutScope: "compaction_deadline",
				retryable: false,
			})
			// Only the mock SDK's outstanding read remains scheduled.
			expect(vi.getTimerCount()).toBe(1)
			await vi.advanceTimersByTimeAsync(30)
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	beforeAll(() => {
		i18next.addResourceBundle("en", "common", commonTranslations, true, true)
	})

	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})

	it("aborts the real Gemini SDK request when the consumer closes the response early", async () => {
		const { GoogleGenAI: ActualGoogleGenAI } =
			await vi.importActual<typeof import("@google/genai")>("@google/genai")
		vi.mocked(GoogleGenAI).mockImplementationOnce(function (options) {
			return new ActualGoogleGenAI(options)
		})
		const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					const event = { candidates: [{ content: { parts: [{ text: "Partial" }] } }] }
					controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
					init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true })
				},
			})
			return new Response(body, { headers: { "content-type": "text/event-stream" } })
		})
		vi.stubGlobal("fetch", fetch)
		const stream = new GeminiHandler({ geminiApiKey: "fixture-key" }).createMessage("System", messages)
		expect((await stream.next()).value).toEqual({ type: "text", text: "Partial" })
		const signal = fetch.mock.calls[0]?.[1]?.signal
		expect(signal?.aborted).toBe(false)

		await expect(stream.return(undefined)).resolves.toEqual({ done: true, value: undefined })
		expect(signal?.aborted).toBe(true)
	})

	it.each(routes.flatMap((route) => ["completed", "failed", "cancelled"].map((ending) => ({ ...route, ending }))))(
		"retains received usage once when $name ends as $ending",
		async ({ create, ending }) => {
			const controller = new AbortController()
			generateContentStream.mockResolvedValue({
				async *[Symbol.asyncIterator]() {
					yield {
						candidates: [{ content: { parts: [{ text: "Partial" }] } }],
						usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 5, thoughtsTokenCount: 3 },
					}
					if (ending === "failed") throw new Error("Fixture disconnected")
					yield {
						candidates: [{ content: { parts: [{ text: " answer" }] }, finishReason: "STOP" }],
						usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 7, thoughtsTokenCount: 4 },
					}
				},
			})
			const chunks: ApiStreamChunk[] = []
			const consuming = async () => {
				for await (const chunk of create().createMessage("System", messages, {
					taskId: "usage-fixture",
					signal: controller.signal,
				})) {
					chunks.push(chunk)
					if (ending === "cancelled" && chunk.type === "text") controller.abort()
				}
			}

			if (ending === "completed") await consuming()
			else if (ending === "cancelled") await expect(consuming()).rejects.toMatchObject({ name: "AbortError" })
			else await expect(consuming()).rejects.toThrow("Fixture disconnected")

			expect(chunks.filter((chunk) => chunk.type === "usage")).toEqual([
				expect.objectContaining({
					usageSource: "provider",
					inputTokens: 17,
					outputTokens: ending === "completed" ? 11 : 8,
					reasoningTokens: ending === "completed" ? 4 : 3,
				}),
			])
		},
	)

	it.each(routes)("does not emit usage from $name after the consumer closes the generator", async ({ create }) => {
		const closed = vi.fn()
		generateContentStream.mockResolvedValue({
			async *[Symbol.asyncIterator]() {
				try {
					yield {
						candidates: [{ content: { parts: [{ text: "Partial" }] } }],
						usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 5 },
					}
				} finally {
					closed()
				}
			},
		})
		const stream = create().createMessage("System", messages)
		expect((await stream.next()).value).toEqual({ type: "text", text: "Partial" })

		await expect(stream.return(undefined)).resolves.toEqual({ done: true, value: undefined })
		expect(closed).toHaveBeenCalledOnce()
	})

	it.each(routes)("does not duplicate usage if $name is cancelled after usage delivery", async ({ create }) => {
		generateContentStream.mockResolvedValue({
			async *[Symbol.asyncIterator]() {
				yield {
					candidates: [{ content: { parts: [{ text: "Answer" }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 5 },
				}
			},
		})
		const controller = new AbortController()
		const chunks: ApiStreamChunk[] = []
		const consuming = async () => {
			for await (const chunk of create().createMessage("System", messages, {
				taskId: "usage-cancel",
				signal: controller.signal,
			})) {
				chunks.push(chunk)
				if (chunk.type === "usage") controller.abort()
			}
		}

		await expect(consuming()).rejects.toMatchObject({ name: "AbortError" })
		expect(chunks.filter((chunk) => chunk.type === "usage")).toHaveLength(1)
		expect(chunks.some((chunk) => chunk.type === "outcome")).toBe(false)
	})

	it.each([false, true])(
		"replays every Vertex part and signature without relocating or merging them (streaming=%s)",
		async (streaming) => {
			const parts = [
				{ thought: true, text: "Inspecting", thoughtSignature: "thought-signature" },
				{ text: "Checking" },
				{
					functionCall: { id: "call-fixture", name: "read_file", args: { path: "main.ts" } },
					thoughtSignature: "call-signature",
				},
				{ text: "", thoughtSignature: "trailing-signature" },
			]
			const result = { candidates: [{ content: { parts }, finishReason: "STOP" }] }
			generateContent.mockResolvedValue(result)
			generateContentStream.mockResolvedValue({
				async *[Symbol.asyncIterator]() {
					yield result
				},
			})
			const handler = new VertexHandler({
				apiModelId: "gemini-3.7-flash",
				vertexProjectId: "fixture-project",
				vertexRegion: "global",
				vertexStreamingEnabled: streaming,
			})
			const accumulator = new AgentResponseAccumulator()
			for await (const chunk of handler.createMessage("System", messages)) await accumulator.add(chunk)
			const response = await accumulator.finish()
			const content = buildCanonicalAssistantHistoryContent(response)

			expect(
				convertAnthropicMessagesToGemini([{ role: "assistant", content }], { modelId: handler.getModel().id }),
			).toEqual([{ role: "model", parts }])
			expect(response.toolCalls).toEqual([
				{ type: "tool_call", id: "call-fixture", name: "read_file", arguments: { path: "main.ts" } },
			])
		},
	)

	describe.each(["native", "Vertex streaming", "Vertex nonstreaming"] as const)("%s finalization", (route) => {
		async function collect(frames: readonly object[], onEvent = vi.fn()): Promise<ApiStreamChunk[]> {
			if (route === "Vertex nonstreaming") {
				generateContent.mockResolvedValueOnce(frames[0] ?? {})
			} else {
				generateContentStream.mockResolvedValueOnce({
					async *[Symbol.asyncIterator]() {
						yield* frames
					},
				})
			}
			const handler =
				route === "native"
					? new GeminiHandler({ geminiApiKey: "fixture-key" })
					: new VertexHandler({
							apiModelId: "gemini-3.7-flash",
							vertexProjectId: "fixture-project",
							vertexRegion: "global",
							vertexStreamingEnabled: route === "Vertex streaming",
						})
			const chunks: ApiStreamChunk[] = []
			const stream = observeModelRequestStream(() => handler.createMessage("System", messages), {
				signal: new AbortController().signal,
				onEvent,
				onError: vi.fn(),
			})
			for await (const chunk of stream) chunks.push(chunk)
			return chunks
		}

		it.each([
			{
				usageMetadata: {
					promptTokenCount: 17,
					candidatesTokenCount: 7,
					thoughtsTokenCount: 4,
					cachedContentTokenCount: 2,
				},
				input: 17,
				output: 11,
				provider: true,
			},
			{ usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0 }, input: 0, output: 0, provider: true },
			{ usageMetadata: { promptTokenCount: 17 }, input: 17, output: 0, provider: false },
			{
				usageMetadata: { promptTokenCount: 17, candidatesTokenCount: "7", thoughtsTokenCount: 4 },
				input: 17,
				output: 4,
				provider: false,
			},
			{
				usageMetadata: { promptTokenCount: -1, candidatesTokenCount: 7, thoughtsTokenCount: 0.5 },
				input: 0,
				output: 7,
				provider: false,
			},
			{
				usageMetadata: {
					promptTokenCount: 0,
					candidatesTokenCount: Number.MAX_SAFE_INTEGER,
					thoughtsTokenCount: 1,
				},
				input: 0,
				output: 0,
				provider: false,
			},
			{
				usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 7, cachedContentTokenCount: 18 },
				input: 17,
				output: 7,
				provider: false,
			},
		])(
			"normalizes wire usage $usageMetadata before reporting hook totals",
			async ({ usageMetadata, input, output, provider }) => {
				const onEvent = vi.fn()
				const chunks = await collect(
					[{ candidates: [{ content: { parts: [{ text: "Done" }] }, finishReason: "STOP" }], usageMetadata }],
					onEvent,
				)
				const usage = chunks.filter((chunk) => chunk.type === "usage")
				expect(usage).toEqual([
					expect.objectContaining({
						inputTokens: input,
						outputTokens: output,
						usageSource: provider ? "provider" : "unknown",
					}),
				])
				if (!provider) expect(usage[0]?.totalCost).toBeUndefined()
				expect(onEvent).toHaveBeenLastCalledWith(
					expect.objectContaining({
						hook_event_name: "PostModelRequest",
						status: "completed",
						token_usage: provider
							? {
									input_tokens: input,
									cached_input_tokens: usageMetadata.cachedContentTokenCount ?? 0,
									output_tokens: output,
									reasoning_output_tokens: usageMetadata.thoughtsTokenCount ?? 0,
									total_tokens: input + output,
								}
							: null,
					}),
				)
			},
		)

		it.runIf(route !== "Vertex nonstreaming").each([
			{ final: { promptTokenCount: 17 }, output: 8, reasoning: 3 },
			{ final: { candidatesTokenCount: 7 }, output: 10, reasoning: 3 },
			{ final: { thoughtsTokenCount: 0 }, output: 5, reasoning: 0 },
			{ final: {}, output: 8, reasoning: 3 },
		])("preserves cumulative usage across a partial STOP frame $final", async ({ final, output, reasoning }) => {
			const onEvent = vi.fn()
			const chunks = await collect(
				[
					{
						candidates: [{ content: { parts: [{ text: "Done" }] } }],
						usageMetadata: {
							promptTokenCount: 17,
							candidatesTokenCount: 5,
							thoughtsTokenCount: 3,
							cachedContentTokenCount: 2,
						},
					},
					{ candidates: [{ finishReason: "STOP" }], usageMetadata: final },
				],
				onEvent,
			)
			expect(chunks.filter((chunk) => chunk.type === "usage")).toEqual([
				expect.objectContaining({
					usageSource: "provider",
					inputTokens: 17,
					outputTokens: output,
					reasoningTokens: reasoning,
					cacheReadTokens: 2,
				}),
			])
			expect(onEvent).toHaveBeenLastCalledWith(
				expect.objectContaining({
					token_usage: {
						input_tokens: 17,
						cached_input_tokens: 2,
						output_tokens: output,
						reasoning_output_tokens: reasoning,
						total_tokens: 17 + output,
					},
				}),
			)
		})

		it.each([
			{ name: "empty reply", frames: [] },
			{ name: "usage without a candidate", frames: [{ usageMetadata: { promptTokenCount: 17 } }] },
			{
				name: "unspecified finish reason",
				frames: [{ candidates: [{ finishReason: "FINISH_REASON_UNSPECIFIED" }] }],
			},
			{
				name: "unspecified REST prompt block",
				frames: [{ promptFeedback: { blockReason: "BLOCK_REASON_UNSPECIFIED" } }],
			},
			{
				name: "unspecified SDK prompt block",
				frames: [{ promptFeedback: { blockReason: "BLOCKED_REASON_UNSPECIFIED" } }],
			},
		])("reports $name as a retryable incomplete response without assistant text", async ({ frames }) => {
			const onEvent = vi.fn()
			const chunks = await collect(frames, onEvent)
			expect(chunks.some((chunk) => chunk.type === "text")).toBe(false)
			expect(chunks.at(-1)).toMatchObject({
				type: "outcome",
				status: "incomplete",
				terminal: false,
				semanticOutputObserved: false,
				retryable: true,
			})
			if (frames.some((frame) => "usageMetadata" in frame)) {
				expect(chunks.filter((chunk) => chunk.type === "usage")).toEqual([
					expect.objectContaining({ inputTokens: 17, usageSource: "unknown" }),
				])
			} else expect(chunks.some((chunk) => chunk.type === "usage")).toBe(false)
			expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ token_usage: null }))
		})

		it.each([
			{ name: "candidate safety stop", frame: { candidates: [{ finishReason: "SAFETY" }] } },
			{ name: "prompt safety block", frame: { promptFeedback: { blockReason: "SAFETY" } } },
		])("keeps $name terminal with a visible safety notice", async ({ frame }) => {
			const chunks = await collect([frame])
			expect(chunks).toContainEqual({
				type: "text",
				text: commonTranslations.errors.gemini.thinking_complete_safety,
			})
			expect(chunks.at(-1)).toMatchObject({
				type: "outcome",
				status: "incomplete",
				terminal: true,
				semanticOutputObserved: false,
				retryable: false,
			})
		})

		it("preserves partial text and leaves recovery eligible when no finish reason arrived", async () => {
			const chunks = await collect([{ candidates: [{ content: { parts: [{ text: "Partial answer." }] } }] }])
			expect(chunks).toContainEqual({ type: "text", text: "Partial answer." })
			expect(chunks.at(-1)).toMatchObject({
				type: "outcome",
				status: "incomplete",
				terminal: false,
				semanticOutputObserved: true,
				retryable: true,
			})
		})
	})

	it("preserves unsigned function parts from an older Vertex model without inventing a signature", async () => {
		const parts = [{ functionCall: { name: "list_tools" } }]
		generateContentStream.mockResolvedValue({
			async *[Symbol.asyncIterator]() {
				yield { candidates: [{ content: { parts }, finishReason: "STOP" }] }
			},
		})
		const handler = new VertexHandler({
			apiModelId: "gemini-2.5-flash",
			vertexProjectId: "fixture-project",
			vertexRegion: "global",
		})
		const accumulator = new AgentResponseAccumulator()
		for await (const chunk of handler.createMessage("System", messages)) await accumulator.add(chunk)
		const content = buildCanonicalAssistantHistoryContent(await accumulator.finish())

		expect(
			convertAnthropicMessagesToGemini([{ role: "assistant", content }], { modelId: handler.getModel().id }),
		).toEqual([{ role: "model", parts }])
	})

	it("retains nonstreaming Vertex usage if cancellation interrupts delivery of an accepted tool", async () => {
		const part = { functionCall: { name: "list_tools" }, thoughtSignature: "fixture-signature" }
		generateContent.mockResolvedValue({
			candidates: [{ content: { parts: [part] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 5 },
		})
		const handler = new VertexHandler({
			apiModelId: "gemini-3.7-flash",
			vertexProjectId: "fixture-project",
			vertexRegion: "global",
			vertexStreamingEnabled: false,
		})
		const controller = new AbortController()
		const chunks: ApiStreamChunk[] = []
		const consuming = async () => {
			for await (const chunk of handler.createMessage("System", messages, {
				taskId: "usage-tool-cancel",
				signal: controller.signal,
			})) {
				chunks.push(chunk)
				if (chunk.type === "tool_call_end") controller.abort()
			}
		}

		await expect(consuming()).rejects.toMatchObject({ name: "AbortError" })
		expect(chunks.filter((chunk) => chunk.type === "usage")).toEqual([
			expect.objectContaining({ inputTokens: 17, outputTokens: 5 }),
		])
		expect(chunks.some((chunk) => chunk.type === "outcome")).toBe(false)
	})
})
