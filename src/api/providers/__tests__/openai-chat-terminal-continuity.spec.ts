import { OpenAiHandler } from "../openai"
import { AgentResponseAccumulator } from "../../../core/agent/AgentResponseAccumulator"
import type { ApiStreamChunk } from "../../transform/stream"

const { create } = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock("openai", () => {
	const constructor = vi.fn(function () {
		return { chat: { completions: { create } } }
	})
	return { default: constructor, AzureOpenAI: constructor }
})

describe.each(["gpt-4", "o3"])("%s Chat refusal output", (modelId) => {
	beforeEach(() => create.mockReset())

	const tool = { id: "read-call", type: "function", function: { name: "read_file", arguments: "{}" } }

	it.each([
		{ content: null, text: "" },
		{
			content: [
				{ type: "text", text: "Part " },
				{ type: "text", text: "two" },
			],
			text: "Part two",
		},
	])("preserves tool receipts alongside nonstreaming content $content", async ({ content, text }) => {
		create.mockResolvedValueOnce({
			choices: [{ message: { content, refusal: null, tool_calls: [tool] }, finish_reason: "tool_calls" }],
		})
		const handler = new OpenAiHandler({ openAiModelId: modelId, openAiStreamingEnabled: false })
		const chunks: ApiStreamChunk[] = []
		for await (const chunk of handler.createMessage("Instructions", [])) chunks.push(chunk)
		expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([{ type: "text", text }])
		expect(chunks.filter((chunk) => chunk.type.startsWith("tool_call"))).toEqual([
			{ type: "tool_call", id: tool.id, name: tool.function.name, arguments: tool.function.arguments },
			{ type: "tool_call_end", id: tool.id },
		])
		expect(chunks.at(-1)).toMatchObject({ type: "outcome", status: "completed", requiresContinuation: true })
	})

	it.each([
		{
			content: [
				{ type: "text", text: "Before" },
				{ type: "thinking", thinking: [] },
			],
		},
		{ content: [{ type: "text", text: "Annotated", citations: [1] }] },
		{ content: [{ type: "text", text: 123 }] },
		{ content: { unexpected: "shape" } },
		{ content: null, refusal: { text: "Refused" } },
	])("fails unsupported nonstreaming output $content $refusal before releasing tool calls", async (message) => {
		create.mockResolvedValueOnce({
			choices: [{ message: { ...message, tool_calls: [tool] }, finish_reason: "tool_calls" }],
			usage: { prompt_tokens: 17, completion_tokens: 6 },
		})
		const handler = new OpenAiHandler({ openAiModelId: modelId, openAiStreamingEnabled: false })
		const chunks: ApiStreamChunk[] = []
		const consume = async () => {
			for await (const chunk of handler.createMessage("Instructions", [])) chunks.push(chunk)
		}
		await expect(consume()).rejects.toMatchObject({
			message: expect.stringContaining("unsupported message"),
			retryable: false,
		})
		expect(chunks).toEqual([
			expect.objectContaining({ type: "usage", usageSource: "provider", inputTokens: 17, outputTokens: 6 }),
		])
	})

	it.each([false, true])("returns the refusal before completing (streaming=%s)", async (streaming) => {
		const refusal = "<think> is literal refusal text."
		create.mockResolvedValueOnce(
			streaming
				? {
						async *[Symbol.asyncIterator]() {
							yield { choices: [{ delta: { refusal: "<think>" }, finish_reason: null }] }
							yield {
								choices: [{ delta: { refusal: " is literal refusal text." }, finish_reason: "stop" }],
							}
						},
					}
				: { choices: [{ message: { content: null, refusal }, finish_reason: "stop" }] },
		)
		const handler = new OpenAiHandler({ openAiModelId: modelId, openAiStreamingEnabled: streaming })
		const chunks: ApiStreamChunk[] = []
		for await (const chunk of handler.createMessage("Instructions", [])) chunks.push(chunk)
		expect(
			chunks
				.filter((chunk) => chunk.type === "text")
				.map((chunk) => chunk.text)
				.join(""),
		).toBe(refusal)
		expect(chunks.filter((chunk) => chunk.type === "outcome")).toEqual([
			expect.objectContaining({
				status: "completed",
				terminal: true,
				requiresContinuation: false,
				semanticOutputObserved: true,
			}),
		])
		expect(chunks.filter((chunk) => chunk.type === "reasoning")).toEqual([])
		expect(create).toHaveBeenCalledOnce()
	})

	it("retains refusal deltas as semantic output when the stream ends early", async () => {
		create.mockResolvedValueOnce({
			async *[Symbol.asyncIterator]() {
				yield { choices: [{ delta: { refusal: "Partial refusal" }, finish_reason: null }] }
			},
		})
		const handler = new OpenAiHandler({ openAiModelId: modelId, openAiStreamingEnabled: true })
		const chunks: ApiStreamChunk[] = []
		for await (const chunk of handler.createMessage("Instructions", [])) chunks.push(chunk)
		expect(chunks).toContainEqual({ type: "text", text: "Partial refusal" })
		expect(chunks.filter((chunk) => chunk.type === "outcome")).toEqual([
			expect.objectContaining({ status: "incomplete", terminal: false, semanticOutputObserved: true }),
		])
	})

	it.each([false, true])("keeps content before refusal when filtered (streaming=%s)", async (streaming) => {
		const message = { content: "<thi", refusal: " refused" }
		create.mockResolvedValueOnce(
			streaming
				? {
						async *[Symbol.asyncIterator]() {
							yield { choices: [{ delta: message, finish_reason: "content_filter" }] }
						},
					}
				: { choices: [{ message, finish_reason: "content_filter" }] },
		)
		const handler = new OpenAiHandler({ openAiModelId: modelId, openAiStreamingEnabled: streaming })
		const chunks: ApiStreamChunk[] = []
		for await (const chunk of handler.createMessage("Instructions", [])) chunks.push(chunk)
		expect(
			chunks
				.filter((chunk) => chunk.type === "text")
				.map((chunk) => chunk.text)
				.join(""),
		).toBe("<thi refused")
		expect(chunks.filter((chunk) => chunk.type === "outcome")).toEqual([
			expect.objectContaining({ status: "incomplete", terminal: true, semanticOutputObserved: true }),
		])
	})
})

// Codex ac558e2a32, session/turn.rs:3396: completed sampling can end a
// turn; stream_no_completed.rs requires recovery after a missing terminal.
// Chat's supported equivalent is its explicit finish_reason (OpenAI API
// streaming-events reference, retrieved 2026-11-03), never inference from EOF.
describe.each([false, true])("Chat terminal continuity streaming=%s", (streaming) => {
	beforeEach(() => create.mockReset())

	it.each([
		{
			name: "clean empty stop",
			finish: "stop",
			call: false,
			status: "completed",
			continuation: false,
			terminal: true,
		},
		{
			name: "completed tool call",
			finish: "tool_calls",
			call: true,
			status: "completed",
			continuation: true,
			terminal: true,
		},
		{
			name: "output limit",
			finish: "length",
			call: false,
			status: "incomplete",
			continuation: undefined,
			terminal: true,
		},
		{
			name: "missing finish reason",
			finish: null,
			call: false,
			status: "incomplete",
			continuation: undefined,
			terminal: !streaming,
		},
		{
			name: "stop with unfinished tool intent",
			finish: "stop",
			call: true,
			status: "incomplete",
			continuation: undefined,
			terminal: true,
		},
	])("preserves $name", async ({ finish, call, status, continuation, terminal }) => {
		const tool = {
			id: "read-call",
			type: "function",
			function: { name: "read_file", arguments: '{"path":"a.ts"}' },
		}
		create.mockResolvedValueOnce(
			streaming
				? {
						async *[Symbol.asyncIterator]() {
							yield {
								choices: [
									{
										delta: {
											content: "",
											...(call ? { tool_calls: [{ index: 0, ...tool }] } : {}),
										},
										finish_reason: finish,
									},
								],
							}
						},
					}
				: {
						choices: [
							{
								message: { content: "", ...(call ? { tool_calls: [tool] } : {}) },
								finish_reason: finish,
							},
						],
					},
		)
		const handler = new OpenAiHandler({
			openAiApiKey: "fixture",
			openAiModelId: "gpt-4",
			openAiBaseUrl: "https://compatible.example/v1",
			openAiStreamingEnabled: streaming,
		})
		const accumulator = new AgentResponseAccumulator()
		for await (const chunk of handler.createMessage("Instructions", [])) {
			if (chunk.type === "outcome") expect(chunk).toMatchObject({ status, terminal })
			await accumulator.add(chunk)
		}
		const response = await accumulator.finish()
		expect(response.outcome).toMatchObject({ status })
		expect(response.outcome?.requiresContinuation).toBe(continuation)
		expect(response.text).toBe("")
		if (status === "completed" && call) {
			expect(response.toolCalls).toEqual([
				{ type: "tool_call", id: "read-call", name: "read_file", arguments: { path: "a.ts" } },
			])
		} else {
			expect(response.toolCalls).toEqual([])
		}
		expect(create).toHaveBeenCalledOnce()
	})
})
