import Anthropic from "@anthropic-ai/sdk"
import type { ApiHandler } from "../../../api"
import * as condenseModule from "../../condense"

import {
	DEFAULT_MIN_REDUCTION_PERCENT,
	evaluateCompactionProgress,
	getCompactionTargetTokens,
	isAutoCondenseLimitReached,
	isPostTurnCondenseDue,
	manageContext,
	willManageContext,
} from "../index"
import {
	getEffectiveApiHistory,
	getToolFreeMetadata,
	hasToolCallResultIntegrity,
	summarizeConversation,
} from "../../condense"
import type { ApiMessage } from "../../task-persistence/apiMessages"

function createCountingHandler(): ApiHandler {
	return {
		createMessage: vi.fn().mockReturnValue(
			(async function* () {
				yield { type: "text" as const, text: "A concise summary" }
				yield { type: "usage" as const, inputTokens: 1, outputTokens: 1, totalCost: 0 }
			})(),
		),
		countTokens: vi.fn(async (content: Array<Anthropic.Messages.ContentBlockParam>) =>
			content.reduce((total, block) => total + (block.type === "text" ? block.text.length : 0), 0),
		),
		getModel: vi.fn().mockReturnValue({ id: "test-model", info: { contextWindow: 1000, maxTokens: 100 } }),
	} as unknown as ApiHandler
}

describe("bounded context recovery policy", () => {
	// Codex 78fb2490 keeps pending input out of the summary request.
	it.each([false, true])(
		"preserves the entire unsampled user batch through compaction (forced=%s)",
		async (forceCompaction) => {
			const handler = createCountingHandler()
			const instruction = `<user_message>${"x".repeat(600)}Keep 3750 ms.${"y".repeat(600)}</user_message>`
			const pending: ApiMessage[] = [
				{ role: "user", content: [{ type: "text", text: instruction }], queued_message_ids: ["opener"] },
				{
					role: "user",
					input_origin: "human",
					content: [
						{ type: "text", text: "Follow this sketch." },
						{ type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
					],
				},
				{ role: "user", input_origin: "agent", agent_message_id: "m1", content: "Evidence from the worker" },
			]
			const messages: ApiMessage[] = [
				{ role: "user", content: "Inspect." },
				{ role: "assistant", content: "Older work. ".repeat(400) },
				...pending,
			]
			const before = structuredClone(messages)
			const result = await manageContext({
				messages,
				totalTokens: 4_000,
				contextWindow: 8_000,
				maxTokens: 500,
				apiHandler: handler,
				autoCondenseContext: true,
				autoCondenseContextPercent: 60,
				systemPrompt: "System",
				taskId: "pending-input",
				forceCompaction,
			})
			expect(result.status).toBe("reduced")
			expect(messages).toEqual(before)
			const summaryInput = JSON.stringify(vi.mocked(handler.createMessage).mock.calls[0][1])
			expect(summaryInput).toContain("Older work")
			expect(summaryInput).not.toMatch(/3750 ms|Follow this sketch|Evidence from the worker/)
			const active = getEffectiveApiHistory(JSON.parse(JSON.stringify(result.messages)))
			expect(active.slice(1)).toEqual(pending)
			expect(result.prevContextTokens).toBe(await condenseModule.countContextTokens(messages, handler, "System"))
			expect(result.newContextTokens).toBe(await condenseModule.countContextTokens(active, handler, "System"))
			expect(result.newContextTokens).toBeLessThanOrEqual(result.targetContextTokens!)
		},
	)

	it("preserves the complete transaction when a queued correction accompanies a tool result", async () => {
		const handler = createCountingHandler()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Inspect." },
			{ role: "assistant", content: "Older work. ".repeat(400) },
			{ role: "user", content: "Read the code." },
			{ role: "assistant", content: [{ type: "tool_use", id: "read-2", name: "read_file", input: {} }] },
			{
				role: "user",
				input_origin: "human",
				queued_message_ids: ["correction"],
				content: [
					{ type: "tool_result", tool_use_id: "read-2", content: "Evidence." },
					{ type: "text", text: "<user_message>Use 3750 ms.</user_message>" },
				],
			},
		]
		const result = await manageContext({
			messages,
			totalTokens: 5_000,
			contextWindow: 8_000,
			maxTokens: 500,
			apiHandler: handler,
			autoCondenseContext: true,
			autoCondenseContextPercent: 60,
			systemPrompt: "System",
			taskId: "mixed-result",
		})
		expect(result.status).toBe("reduced")
		const summaryInput = JSON.stringify(vi.mocked(handler.createMessage).mock.calls[0][1])
		expect(summaryInput).not.toMatch(/3750 ms|read-2/)
		const active = getEffectiveApiHistory(JSON.parse(JSON.stringify(result.messages)))
		expect(active.slice(1)).toEqual(messages.slice(2))
		expect(hasToolCallResultIntegrity(active)).toBe(true)
	})

	it.each([
		["unchanged", 650],
		["exhausted", 900],
	] as const)("keeps a large first prompt out of compaction (%s)", async (status, length) => {
		const handler = createCountingHandler()
		const messages: ApiMessage[] = [{ role: "user", input_origin: "human", content: "x".repeat(length) }]
		const result = await manageContext({
			messages,
			totalTokens: 0,
			contextWindow: 1000,
			maxTokens: 100,
			apiHandler: handler,
			autoCondenseContext: true,
			autoCondenseContextPercent: 50,
			systemPrompt: "System",
			taskId: "first",
		})
		expect(result.status).toBe(status)
		expect(result.messages).toBe(messages)
		expect(handler.createMessage).not.toHaveBeenCalled()
	})

	it("uses explicit no-tools metadata for summarization without mutating the caller", async () => {
		const handler = createCountingHandler()
		const tools = [
			{
				type: "function" as const,
				function: { name: "read_file", description: "Read a file", parameters: { type: "object" } },
			},
		]
		const metadata = { taskId: "task-1", tools, tool_choice: "required" as const, parallelToolCalls: true }

		const sanitized = getToolFreeMetadata(metadata)
		expect(sanitized).toMatchObject({ tools: [], tool_choice: "none", parallelToolCalls: false })
		expect(sanitized?.allowedFunctionNames).toEqual([])
		expect(metadata.tools).toBe(tools)
		expect(metadata.tool_choice).toBe("required")

		await summarizeConversation({
			messages: [
				{ role: "user", content: "Start" },
				{ role: "assistant", content: "Working" },
				{ role: "user", content: "Continue" },
			],
			apiHandler: handler,
			systemPrompt: "System",
			taskId: "task-1",
			metadata,
		})

		const requestMetadata = (handler.createMessage as import("vitest").Mock).mock.calls[0][2]
		expect(requestMetadata).toMatchObject({ tools: [], tool_choice: "none", parallelToolCalls: false })
	})

	it("requires a measured decrease, reaching the target or reducing at least ten percent", () => {
		expect(
			evaluateCompactionProgress({
				beforeTokens: 1000,
				afterTokens: 901,
				targetTokens: 700,
				minReductionPercent: DEFAULT_MIN_REDUCTION_PERCENT,
			}).status,
		).toBe("no_progress")
		expect(
			evaluateCompactionProgress({
				beforeTokens: 1000,
				afterTokens: 900,
				targetTokens: 700,
				minReductionPercent: DEFAULT_MIN_REDUCTION_PERCENT,
			}).status,
		).toBe("reduced")
		expect(
			evaluateCompactionProgress({
				beforeTokens: 600,
				afterTokens: 599,
				targetTokens: 700,
			}).status,
		).toBe("reduced")
		expect(getCompactionTargetTokens({ contextWindow: 1000, reservedTokens: 200 })).toBe(200)
	})

	it("counts growth after the saved prefix while retaining the full input limit", () => {
		const options = {
			totalTokens: 600,
			lastMessageTokens: 0,
			contextWindow: 1000,
			maxTokens: 100,
			autoCondenseContext: true,
			autoCondenseContextPercent: 50,
			profileThresholds: {},
			currentProfileId: "default",
		} as const
		expect(willManageContext(options)).toBe(true)
		expect(
			willManageContext({ ...options, autoCondenseContextScope: "after-prefix", prefillContextTokens: 500 }),
		).toBe(false)
		expect(willManageContext({ ...options, autoCondenseContextScope: "after-prefix" })).toBe(false)
		expect(isAutoCondenseLimitReached(800, 500, 800, "after-prefix", 500)).toBe(true)
	})

	it("disables turn-end compaction at zero and measures its percentage against the full limit", () => {
		expect(isPostTurnCondenseDue(700, 800, 500, 0)).toBe(false)
		expect(isPostTurnCondenseDue(639, 800, 500, 80, "after-prefix", 600)).toBe(false)
		expect(isPostTurnCondenseDue(640, 800, 500, 80, "after-prefix", 600)).toBe(true)
		expect(isPostTurnCondenseDue(800, 800, 500, 100, "after-prefix", 600)).toBe(true)
	})

	it("does not summarize a prefix whose new body remains below the configured limit", async () => {
		const handler = createCountingHandler()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Start" },
			{ role: "assistant", content: "Done" },
			{ role: "user", content: "Continue" },
		]
		const result = await manageContext({
			messages,
			totalTokens: 600,
			contextWindow: 1000,
			maxTokens: 100,
			apiHandler: handler,
			autoCondenseContext: true,
			autoCondenseContextPercent: 50,
			autoCondenseContextScope: "after-prefix",
			prefillContextTokens: 500,
			systemPrompt: "System",
			taskId: "task-1",
			profileThresholds: {},
			currentProfileId: "default",
		})
		expect(result.messages).toBe(messages)
		expect(handler.createMessage).not.toHaveBeenCalled()
	})

	it("can summarize grown context when mandatory input exceeds the after-prefix growth limit", async () => {
		const handler = createCountingHandler()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Preserve the public API." },
			{ role: "assistant", content: "Implementation details. ".repeat(20) },
			{ role: "user", content: "Continue" },
		]
		const result = await manageContext({
			messages,
			totalTokens: 600,
			contextWindow: 1_000,
			maxTokens: 100,
			apiHandler: handler,
			autoCondenseContext: true,
			autoCondenseContextPercent: 5,
			autoCondenseContextScope: "after-prefix",
			prefillContextTokens: 500,
			systemPrompt: "S".repeat(80),
			taskId: "after-prefix-recovery",
		})
		expect(result.status).toBe("reduced")
		expect(result.targetContextTokens).toBe(260)
		expect(result.newContextTokens).toBeGreaterThan(80)
		expect(result.newContextTokens).toBeLessThanOrEqual(260)
		expect(handler.createMessage).toHaveBeenCalledOnce()
	})

	it.each([false, true])(
		"recounts stale over-limit usage before truncating fitting input (forced=%s)",
		async (forceCompaction) => {
			const handler = createCountingHandler()
			const messages: ApiMessage[] = [
				{ role: "user", content: "Original requirement" },
				{ role: "assistant", content: "Earlier work" },
				{ role: "user", content: "Continue" },
			]
			const before = structuredClone(messages)
			const measured = await condenseModule.countContextTokens(messages, handler, "System")
			const beforeCompact = vi.fn(async () => {})
			expect(measured).toBeLessThan(800)

			const result = await manageContext({
				messages,
				totalTokens: 100_000,
				contextWindow: 1000,
				maxTokens: 100,
				apiHandler: handler,
				autoCondenseContext: false,
				autoCondenseContextPercent: 50,
				systemPrompt: "System",
				taskId: "fitting-recount",
				beforeCompact,
				forceCompaction,
			})

			if (forceCompaction) {
				expect(beforeCompact).toHaveBeenCalledOnce()
				expect(result.status).not.toBe("unchanged")
			} else {
				expect(beforeCompact).not.toHaveBeenCalled()
				expect(result.status).toBe("unchanged")
				expect(result.newContextTokens).toBe(measured)
				expect(result.prevContextTokens).toBe(measured)
				expect(result.truncationId).toBeUndefined()
			}
			expect(result.messages).toBe(messages)
			expect(messages).toEqual(before)
			expect(handler.createMessage).not.toHaveBeenCalled()
		},
	)

	it.each(["outside", "inside"] as const)(
		"charges unread mail once when it falls %s the selected tail",
		async (where) => {
			const mail: ApiMessage = {
				role: "user",
				content: "m".repeat(200),
				input_origin: "agent",
				agent_message_id: "m",
			}
			const newest: ApiMessage = { role: "user", content: "now" }
			const messages: ApiMessage[] = [
				{ role: "user", content: "task" },
				{ role: "assistant", content: "okay" },
				where === "outside" ? mail : { role: "user", content: "old" },
				{ role: "assistant", content: "x".repeat(700) },
				where === "inside" ? mail : { role: "user", content: "old" },
				{ role: "assistant", content: "x".repeat(where === "inside" ? 120 : 300) },
				newest,
			]
			const result = await manageContext({
				messages,
				totalTokens: 2000,
				contextWindow: 1000,
				maxTokens: 100,
				apiHandler: createCountingHandler(),
				autoCondenseContext: false,
				autoCondenseContextPercent: 50,
				systemPrompt: "System",
				taskId: "mail-budget",
			})
			expect(result.status).toBe("reduced")
			const visible = getEffectiveApiHistory(result.messages)
			expect(visible.filter((message) => message.agent_message_id === "m")).toEqual([mail])
			expect(visible.filter((message) => !message.isTruncationMarker)).toEqual([
				...messages.slice(0, 2),
				mail,
				...(where === "inside" ? [messages[5]] : []),
				newest,
			])
			expect(result.newContextTokensAfterTruncation).toBeLessThanOrEqual(601)
		},
	)

	it.each([false, true])(
		"charges only the additional cost of an exact user step (oversized=%s)",
		async (oversized) => {
			const instruction = `<user_message>${"y".repeat(190)}</user_message>`
			const messages: ApiMessage[] = [
				{ role: "user", content: "task" },
				{ role: "assistant", content: "okay" },
				{ role: "user", content: "old" },
				{ role: "assistant", content: "x".repeat(700) },
				{
					role: "user",
					content: [
						{ type: "text", text: instruction },
						{ type: "text", text: "z".repeat(oversized ? 100 : 20) },
					],
				},
				{ role: "assistant", content: "a".repeat(75) },
				{ role: "user", content: "now" },
			]
			const result = await manageContext({
				messages,
				totalTokens: 2000,
				contextWindow: 1000,
				maxTokens: 100,
				apiHandler: createCountingHandler(),
				autoCondenseContext: false,
				autoCondenseContextPercent: 50,
				systemPrompt: "System",
				taskId: "user-budget",
			})
			expect(result.status).toBe("reduced")
			const visible = getEffectiveApiHistory(result.messages).filter((message) => !message.isTruncationMarker)
			expect(visible).toEqual([
				...messages.slice(0, 2),
				...(oversized
					? [
							{
								role: "user",
								content: [{ type: "text", text: instruction }],
								condenseCopyParent: result.truncationId,
							},
						]
					: messages.slice(4, 6)),
				messages[6],
			])
			expect(result.newContextTokensAfterTruncation).toBeLessThanOrEqual(result.targetContextTokens!)
		},
	)

	it("truncates projected mixed records while preserving the saved tool receipts on rewind", async () => {
		const mixed = (text: string): ApiMessage => ({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "stale", content: "orphan" },
				{ type: "text", text },
			],
		})
		const messages: ApiMessage[] = [
			{ role: "user", content: "Task" },
			{ role: "assistant", content: "ok" },
			mixed("<user_message>Keep the API.</user_message>"),
			{ role: "assistant", content: "x".repeat(1500) },
			mixed("Continue"),
		]
		const before = structuredClone(messages)
		const result = await manageContext({
			messages,
			totalTokens: 2000,
			contextWindow: 1000,
			maxTokens: 100,
			apiHandler: createCountingHandler(),
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
			systemPrompt: "System",
			taskId: "projected-history",
		})
		expect(result.status).toBe("reduced")
		const visible = getEffectiveApiHistory(result.messages)
		expect(visible.map((message) => message.content)).toEqual([
			"Task",
			"ok",
			[{ type: "text", text: "<user_message>Keep the API.</user_message>" }],
			expect.stringContaining("Sliding window truncation"),
			[{ type: "text", text: "Continue" }],
		])
		expect(hasToolCallResultIntegrity(visible)).toBe(true)
		expect(
			condenseModule.cleanupAfterTruncation(result.messages.filter((message) => !message.isTruncationMarker)),
		).toEqual(before)
		expect(messages).toEqual(before)

		const reloaded: ApiMessage[] = JSON.parse(JSON.stringify(result.messages))
		const resumed = await manageContext({
			messages: [
				...reloaded,
				{ role: "assistant", content: "x".repeat(1500) },
				{ role: "user", content: "Follow up" },
			],
			totalTokens: 2000,
			contextWindow: 1000,
			maxTokens: 100,
			apiHandler: createCountingHandler(),
			autoCondenseContext: true,
			autoCondenseContextPercent: 100,
			systemPrompt: "System",
			taskId: "projected-history",
		})
		expect(resumed.status).toBe("reduced")
		expect(resumed.messages).toContainEqual({
			...messages[4],
			condenseParent: resumed.condenseId,
		})
	})

	it.each([false, true])("keeps tool pairs together and preserves unread mail (sampled=%s)", async (sampled) => {
		const messages: ApiMessage[] = [
			{ role: "user", content: "Initial task", ts: 1 },
			{ role: "assistant", content: "Initial response", ts: 2 },
			{ role: "user", content: "Older discussion. ".repeat(100), ts: 3 },
			{ role: "assistant", content: "Looking up the file", ts: 4 },
			{ role: "user", content: "Agent report", input_origin: "agent", agent_message_id: "mail", ts: 5 },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "call-1", name: "read_file", input: { path: "a.ts" } }],
				ts: 6,
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "contents" }], ts: 7 },
			{ role: "assistant", content: "Done with the earlier request", ts: 8 },
			{ role: "user", content: "Follow-up request", ts: 9 },
			{
				role: "assistant",
				content: "Follow-up response",
				ts: 10,
				...(sampled ? { sampled_agent_message_ids: ["mail"] } : {}),
			},
			{ role: "user", content: "More details", ts: 11 },
			{ role: "assistant", content: "Acknowledged", ts: 12 },
			{ role: "user", content: "Next", ts: 13 },
		]

		const result = await manageContext({
			messages,
			totalTokens: 2_000,
			contextWindow: 1_000,
			maxTokens: 100,
			apiHandler: createCountingHandler(),
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
			systemPrompt: "System",
			taskId: "task-1",
		})

		expect(result.status).toBe("reduced")
		expect(result.truncationId).toBeDefined()
		expect(result.messages).toHaveLength(messages.length + 1)
		expect(result.messages.find((message) => message.ts === 6)?.truncationParent).toBe(result.truncationId)
		expect(result.messages.find((message) => message.ts === 7)?.truncationParent).toBe(result.truncationId)
		expect(hasToolCallResultIntegrity(result.messages)).toBe(true)
		const visible = getEffectiveApiHistory(result.messages)
		expect(hasToolCallResultIntegrity(visible)).toBe(true)
		expect(visible.slice(0, 2)).toEqual(messages.slice(0, 2))
		expect(visible.at(-1)).toEqual(messages.at(-1))
		expect(visible.some((message) => message.agent_message_id === "mail")).toBe(!sampled)
	})

	it.each(
		[false, true].flatMap((forceCompaction) =>
			(["transport", "incomplete"] as const).map((failure) => ({ forceCompaction, failure })),
		),
	)(
		"preserves user corrections after failed required compaction ($failure, forced=$forceCompaction)",
		async ({ forceCompaction, failure }) => {
			const handler = createCountingHandler()
			vi.mocked(handler.createMessage).mockImplementation(async function* () {
				yield { type: "usage", inputTokens: 1, outputTokens: 1, totalCost: 0.01 }
				if (failure === "transport") throw new Error("summary unavailable")
				yield { type: "text", text: "DISCARDED_INCOMPLETE_SUMMARY" }
				yield {
					type: "outcome",
					status: "incomplete",
					terminal: true,
					semanticOutputObserved: true,
					reason: "max_output_tokens",
				}
			})
			const messages: ApiMessage[] = [
				{ role: "user", content: "Implement the feature." },
				{ role: "assistant", content: "Initial work." },
				{ role: "user", input_origin: "human", content: "Preserve the existing public API.".repeat(40) },
				{ role: "assistant", content: "Latest work.", reasoning_content: "opaque provider state" },
				{ role: "user", content: "Continue." },
			]
			const before = structuredClone(messages)
			const beforeCompact = vi.fn(async () => {})
			const result = await manageContext({
				messages,
				totalTokens: 901,
				contextWindow: 1000,
				maxTokens: 100,
				apiHandler: handler,
				autoCondenseContext: true,
				autoCondenseContextPercent: 50,
				systemPrompt: "System",
				taskId: "required-compaction-failure",
				beforeCompact,
				forceCompaction,
			})

			expect(result.status).toBe("no_progress")
			expect(result.messages).toBe(messages)
			expect(result.messages).toEqual(before)
			expect(result.truncationId).toBeUndefined()
			expect(result.messagesRemoved).toBeUndefined()
			expect(result.summary).toBe("")
			expect(result.error).toBeDefined()
			expect(result.cost).toBe(0.01)
			expect(handler.createMessage).toHaveBeenCalledOnce()
			expect(beforeCompact).toHaveBeenCalledOnce()
		},
	)

	it.each([900, 700])(
		"preserves user corrections when summary output misses the input target (%s tokens)",
		async (newContextTokens) => {
			const handler = createCountingHandler()
			const messages: ApiMessage[] = [
				{ role: "user", content: "Implement the feature." },
				{ role: "assistant", content: "Initial work." },
				{ role: "user", input_origin: "human", content: "Preserve the existing public API.".repeat(40) },
				{ role: "assistant", content: "Latest work." },
				{ role: "user", content: "Continue." },
			]
			const before = structuredClone(messages)
			const summarizer = vi.spyOn(condenseModule, "summarizeConversation").mockResolvedValue({
				messages: [{ role: "user", isSummary: true, content: "Uninstalled summary." }],
				summary: "Uninstalled summary.",
				cost: 0.01,
				prevContextTokens: 900,
				newContextTokens,
			})
			try {
				const result = await manageContext({
					messages,
					totalTokens: 901,
					contextWindow: 1000,
					maxTokens: 100,
					apiHandler: handler,
					autoCondenseContext: true,
					autoCondenseContextPercent: 50,
					systemPrompt: "System",
					taskId: "insufficient-summary",
				})

				expect(result.status).toBe("no_progress")
				expect(result.messages).toBe(messages)
				expect(result.messages).toEqual(before)
				expect(result.truncationId).toBeUndefined()
				expect(result.messagesRemoved).toBeUndefined()
				expect(result.summary).toBe("")
				expect(result.cost).toBe(0.01)
			} finally {
				summarizer.mockRestore()
			}
		},
	)

	it("preserves history when proactive summarization fails below the input limit", async () => {
		const handler = createCountingHandler()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Keep the original instructions." },
			{ role: "assistant", content: "B".repeat(20) },
			{ role: "user", content: "C".repeat(200) },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "call-1", name: "read_file", input: { path: "a.ts" } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "D".repeat(200) }] },
			{ role: "assistant", content: "E".repeat(200), reasoning_content: "opaque provider state" },
			{ role: "user", content: "Continue under the same constraints." },
		]
		const summarizer = vi.spyOn(condenseModule, "summarizeConversation").mockResolvedValue({
			messages,
			summary: "",
			cost: 0.01,
			error: "Summary request rate limited",
			status: "no_progress",
		})
		try {
			expect(await condenseModule.countContextTokens(messages, handler, "System")).toBeLessThan(800)
			const result = await manageContext({
				messages,
				totalTokens: 600,
				contextWindow: 1000,
				maxTokens: 100,
				apiHandler: handler,
				autoCondenseContext: true,
				autoCondenseContextPercent: 50,
				systemPrompt: "System",
				taskId: "task-1",
			})

			expect(summarizer).toHaveBeenCalledOnce()
			expect(result.messages).toBe(messages)
			expect(result.status).toBe("unchanged")
			expect(result.error).toBe("Summary request rate limited")
			expect(result.cost).toBe(0.01)
			expect(result.truncationId).toBeUndefined()
			expect(hasToolCallResultIntegrity(result.messages)).toBe(true)
			expect(result.messages[5].reasoning_content).toBe("opaque provider state")
		} finally {
			summarizer.mockRestore()
		}
	})

	it("returns exhausted when truncation cannot reduce an over-limit single message", async () => {
		const handler = createCountingHandler()
		const result = await manageContext({
			messages: [{ role: "user", content: "Only message".repeat(100) }],
			totalTokens: 901,
			contextWindow: 1000,
			maxTokens: 100,
			apiHandler: handler,
			autoCondenseContext: false,
			autoCondenseContextPercent: 100,
			systemPrompt: "System",
			taskId: "task-1",
			profileThresholds: {},
			currentProfileId: "default",
		})

		expect(result.messagesRemoved).toBe(0)
		expect(result.status).toBe("exhausted")
		expect(result.messages).toHaveLength(1)
	})
	it.each([600, 100_000])(
		"continues fitting input after a failed early summary with usage %s",
		async (totalTokens) => {
			const handler = createCountingHandler()
			vi.mocked(handler.createMessage).mockImplementation(async function* () {
				yield { type: "usage", inputTokens: 1, outputTokens: 1, totalCost: 0.01 }
				throw new Error("Summary provider unavailable")
			})
			const messages: ApiMessage[] = [
				{ role: "user", content: "Preserve every requirement." },
				{ role: "assistant", content: "A".repeat(500), reasoning_content: "opaque provider state" },
				{ role: "user", content: "Continue." },
			]
			const measured = await condenseModule.countContextTokens(messages, handler, "System")
			const result = await manageContext({
				messages,
				totalTokens,
				contextWindow: 1000,
				maxTokens: 100,
				apiHandler: handler,
				autoCondenseContext: true,
				autoCondenseContextPercent: 30,
				systemPrompt: "System",
				taskId: "proactive-failure",
			})
			expect(result.status).toBe("unchanged")
			expect(result.messages).toBe(messages)
			expect(result.newContextTokens).toBe(measured)
			expect(result.prevContextTokens).toBe(measured)
			expect(result.error).toBeDefined()
			expect(result.errorDetails).toContain("Summary provider unavailable")
			expect(result.cost).toBe(0.01)
			expect(result.truncationId).toBeUndefined()
			expect(result.messages[1].reasoning_content).toBe("opaque provider state")
			expect(handler.createMessage).toHaveBeenCalledOnce()
		},
	)

	it("preserves actual over-limit input after summary failure despite a stale low estimate", async () => {
		const handler = createCountingHandler()
		vi.mocked(handler.createMessage).mockImplementation(async function* () {
			yield { type: "usage" as const, inputTokens: 0, outputTokens: 0, totalCost: 0 }
			throw new Error("Summary unavailable")
		})
		const messages: ApiMessage[] = [
			{ role: "user", content: "Keep the original requirement." },
			{ role: "assistant", content: "Older evidence ".repeat(100) },
			{ role: "user", content: "Continue." },
		]
		const result = await manageContext({
			messages,
			totalTokens: 350,
			contextWindow: 1000,
			maxTokens: 100,
			apiHandler: handler,
			autoCondenseContext: true,
			autoCondenseContextPercent: 30,
			systemPrompt: "System",
			taskId: "actual-over-limit",
		})
		expect(result.status).toBe("no_progress")
		expect(result.messages).toBe(messages)
		expect(result.messagesRemoved).toBeUndefined()
		expect(result.truncationId).toBeUndefined()
		expect(result.prevContextTokens).toBeGreaterThan(800)
		expect(result.error).toBeDefined()
		expect(handler.createMessage).toHaveBeenCalledOnce()
	})

	it("cancels a pending retained-input recount without admitting another request", async () => {
		const handler = createCountingHandler()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Original requirement" },
			{ role: "assistant", content: "Older evidence" },
			{ role: "user", content: "Continue" },
		]
		let countStarted!: () => void
		let releaseCount!: () => void
		const started = new Promise<void>((resolve) => (countStarted = resolve))
		const release = new Promise<void>((resolve) => (releaseCount = resolve))
		vi.mocked(handler.countTokens).mockImplementation(async (blocks) => {
			if (JSON.stringify(blocks).includes("Older evidence")) {
				countStarted()
				await release
			}
			return blocks.reduce((total, block) => total + (block.type === "text" ? block.text.length : 0), 0)
		})
		const summarizer = vi.spyOn(condenseModule, "summarizeConversation").mockResolvedValue({
			messages,
			summary: "",
			cost: 0.01,
			error: "Summary unavailable",
			status: "no_progress",
		})
		const control = new AbortController()
		const pending = manageContext({
			messages,
			totalTokens: 600,
			contextWindow: 1000,
			maxTokens: 100,
			apiHandler: handler,
			autoCondenseContext: true,
			autoCondenseContextPercent: 30,
			systemPrompt: "System",
			taskId: "cancel-retained-recount",
			metadata: { taskId: "cancel-retained-recount", signal: control.signal },
		})
		try {
			expect(await Promise.race([started.then(() => true), pending.then(() => false)])).toBe(true)
			const reason = new DOMException("Task cancelled during recount", "AbortError")
			const rejected = expect(pending).rejects.toBe(reason)
			control.abort(reason)
			releaseCount()
			await rejected
			expect(handler.createMessage).not.toHaveBeenCalled()
			expect(messages[1].content).toBe("Older evidence")
		} finally {
			releaseCount()
			summarizer.mockRestore()
		}
	})
})
