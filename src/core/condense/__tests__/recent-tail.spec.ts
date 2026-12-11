import type Anthropic from "@anthropic-ai/sdk"
import { BaseProvider } from "../../../api/providers/base-provider"
import type { ApiStream } from "../../../api/transform/stream"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import { getPendingAgentMailIds } from "../../task-persistence/agentMailSampling"
import { getPersistedAgentNotificationIds } from "../../task-persistence/agentNotifications"
import { manageContext } from "../../context-management"
import {
	cleanupAfterTruncation,
	countContextTokens,
	countHistoryTokens,
	type CountableHistoryMessage,
	getEffectiveApiHistory,
	getLogicalStepStarts,
	hasToolCallResultIntegrity,
	selectRecentTail,
	summarizeConversation,
} from "../index"

class SummaryProvider extends BaseProvider {
	requests: Anthropic.MessageParam[][] = []
	async *createMessage(_system: string, messages: Anthropic.MessageParam[]): ApiStream {
		this.requests.push(messages)
		yield {
			type: "text",
			text: "Earlier investigation completed. Preserve the user's constraints and continue the task.",
		}
	}
	getModel() {
		return { id: "fixture", info: { contextWindow: 20_000, maxTokens: 2_000, supportsPromptCache: false } }
	}
	override async countTokens(content: Anthropic.Messages.ContentBlockParam[]) {
		return content.reduce((sum, block) => sum + Math.ceil(JSON.stringify(block).length / 4), 0)
	}
}

function history(): ApiMessage[] {
	return [
		{ role: "user", content: "Initial task: investigate the service.", ts: 1 },
		{ role: "assistant", content: "Older investigation. ".repeat(1000), ts: 2 },
		{ role: "user", content: "Keep the timeout at exactly 750 ms; do not change the API.", ts: 3 },
		{
			role: "assistant",
			...{ vscodeLmStatefulMarker: "opaque-vscode-state" },
			ts: 4,
			id: "response-1",
			encrypted_content: "encrypted-provider-state",
			reasoning_content: "Check exact definitions before proceeding.",
			reasoning_details: [{ type: "reasoning.encrypted", data: "signed-opaque-state", signature: "signature-1" }],
			content: [
				{ type: "thinking", thinking: "Inspect definitions", signature: "thinking-signature" },
				{ type: "tool_use", id: "read-1", name: "read_file", input: { path: "service.ts" } },
				{ type: "tool_use", id: "read-2", name: "read_file", input: { path: "service.test.ts" } },
			],
		},
		{
			role: "user",
			ts: 5,
			content: [{ type: "tool_result", tool_use_id: "read-1", content: "export const timeout = 750" }],
		},
		{
			role: "user",
			ts: 6,
			content: [
				{ type: "tool_result", tool_use_id: "read-2", content: "expect(timeout).toBe(750)", is_error: false },
			],
		},
	]
}

const options = (messages: ApiMessage[], apiHandler = new SummaryProvider()) => ({
	messages,
	apiHandler,
	taskId: "recent-tail",
	systemPrompt: "Developer policy remains authoritative.",
	maxContextTokens: 3000,
	recentTailTokenBudget: 1000,
})

describe("exact recent working set", () => {
	it("retains unread mail once across repeated compaction, reload, and mailbox ACK recovery", async () => {
		const mail: ApiMessage = {
			role: "user",
			input_origin: "agent",
			agent_message_id: "durable-mail",
			content: "<agent_message>Child's exact finding</agent_message>",
		}
		let messages: ApiMessage[] = [...history(), { role: "assistant", content: "Done" }, mail]
		for (let round = 0; round < 3; round++) {
			messages.push({ role: "assistant", content: "More investigation. ".repeat(1000) })
			const compacted = await summarizeConversation({ ...options(messages), recentTailTokenBudget: 0 })
			expect(compacted.status).toBe("reduced")
			messages = JSON.parse(JSON.stringify(compacted.messages))
			const active = getEffectiveApiHistory(messages)
			expect(active.filter((message) => message.agent_message_id === mail.agent_message_id)).toHaveLength(1)
			expect(active.find((message) => message.agent_message_id === mail.agent_message_id)).toMatchObject(mail)
			expect([...getPendingAgentMailIds(messages)]).toEqual(["durable-mail"])
			expect([...getPersistedAgentNotificationIds(messages)]).toEqual(["durable-mail"])
			expect(compacted.newContextTokens).toBeLessThanOrEqual(3000)
		}
		messages.push({
			role: "assistant",
			content: "Successful regular response. ".repeat(1000),
			sampled_agent_message_ids: ["durable-mail"],
		})
		const compacted = await summarizeConversation({ ...options(messages), recentTailTokenBudget: 0 })
		expect(compacted.status).toBe("reduced")
		expect(getEffectiveApiHistory(compacted.messages).some((message) => message.agent_message_id)).toBe(false)
		expect([...getPendingAgentMailIds(compacted.messages)]).toEqual([])
	})

	it("preserves caller correction ordering after pending agent mail", async () => {
		const messages: ApiMessage[] = [
			...history(),
			{ role: "assistant", content: "Done" },
			{
				role: "user",
				input_origin: "agent",
				agent_message_id: "mail",
				content: "<agent_message>Use A</agent_message>",
			},
			{ role: "user", input_origin: "human", content: "<user_message>Use B instead.</user_message>" },
			{ role: "user", content: "Large environment. ".repeat(1000) },
		]
		const result = await summarizeConversation({ ...options(messages), recentTailTokenBudget: 0 })
		const active = getEffectiveApiHistory(result.messages)
		expect(result.status).toBe("reduced")
		expect(active.slice(1).map((message) => message.input_origin)).toEqual(["agent", "human"])
	})

	it("leaves history intact when unread mail cannot fit the compaction budget", async () => {
		const provider = new SummaryProvider()
		const messages: ApiMessage[] = [
			...history(),
			{ role: "assistant", content: "Done" },
			{ role: "user", input_origin: "agent", agent_message_id: "large-mail", content: "Evidence. ".repeat(2000) },
		]
		const result = await summarizeConversation({
			...options(messages, provider),
			recentTailTokenBudget: 0,
			maxContextTokens: 500,
		})
		expect(result.status).toBe("no_progress")
		expect(result.messages).toBe(messages)
		expect(provider.requests).toEqual([])
	})

	it("allows a regular request when unread mail exceeds the preferred summary target but raw input fits", async () => {
		const provider = new SummaryProvider()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Original task" },
			{ role: "assistant", content: "Investigating" },
			{ role: "user", input_origin: "agent", agent_message_id: "mail", content: "Evidence. ".repeat(500) },
		]
		const result = await manageContext({
			...options(messages, provider),
			totalTokens: 19000,
			contextWindow: 20000,
			maxTokens: 2000,
			autoCondenseContext: true,
			autoCondenseContextPercent: 20,
			recentTailTokenBudget: 0,
		})
		expect(result.status).toBe("unchanged")
		expect(result.messages).toBe(messages)
		expect(provider.requests).toEqual([])
	})

	it("keeps unsampled agent mail exact when the newest step exceeds the tail budget", async () => {
		const mail: ApiMessage = {
			role: "user",
			input_origin: "agent",
			agent_message_id: "unread-mail",
			content: "<agent_message>Exact finding: migration 41 has a destructive down path.</agent_message>",
		}
		const messages: ApiMessage[] = [
			...history(),
			{ role: "assistant", content: "Investigation continues." },
			mail,
			{ role: "user", content: "Large environment context. ".repeat(1000) },
		]
		const result = await summarizeConversation({ ...options(messages), recentTailTokenBudget: 1 })
		expect(result.status).toBe("reduced")
		const active = getEffectiveApiHistory(result.messages)
		expect(active.find((message) => message.agent_message_id === mail.agent_message_id)).toMatchObject(mail)
	})

	it("keeps closed occurrences of a reused provider call ID as independent steps", () => {
		const messages: ApiMessage[] = [
			{ role: "user", content: "Original task" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "reused", name: "read_file", input: { path: "old.ts" } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "reused", content: "Old result" }] },
			{ role: "assistant", content: "Old conclusion" },
			{ role: "user", content: "Continue with the current file" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "reused", name: "read_file", input: { path: "current.ts" } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "reused", content: "Current result" }] },
		]
		expect(hasToolCallResultIntegrity(messages)).toBe(true)
		expect(getLogicalStepStarts(messages)).toEqual([0, 3, 4])
	})

	it.each(["result_before_call", "duplicate_result", "duplicate_call"])(
		"rejects malformed complete-looking transactions before compaction (%s)",
		async (malformation) => {
			const call: ApiMessage = {
				role: "assistant",
				content: [{ type: "tool_use", id: "call", name: "read_file", input: { path: "a.ts" } }],
			}
			const result: ApiMessage = {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "call", content: "contents" }],
			}
			const transaction =
				malformation === "result_before_call"
					? [result, call]
					: malformation === "duplicate_result"
						? [
								call,
								{
									...result,
									content: [
										...(result.content as Anthropic.Messages.ContentBlockParam[]),
										...(result.content as Anthropic.Messages.ContentBlockParam[]),
									],
								},
							]
						: [
								{
									...call,
									content: [
										...(call.content as Anthropic.Messages.ContentBlockParam[]),
										...(call.content as Anthropic.Messages.ContentBlockParam[]),
									],
								},
								result,
							]
			const messages: ApiMessage[] = [
				{ role: "user", content: "Initial task" },
				...transaction,
				{ role: "user", content: "Continue" },
			]
			const provider = new SummaryProvider()
			expect(hasToolCallResultIntegrity(messages)).toBe(false)
			const compacted = await summarizeConversation(options(messages, provider))
			expect(compacted.status).toBe("exhausted")
			expect(compacted.messages).toBe(messages)
			expect(compacted.diagnostic?.reason).toBe("invalid_history")
			expect(provider.requests).toEqual([])
		},
	)

	it("does not request a summary when mandatory input consumes its entire budget", async () => {
		const provider = new SummaryProvider()
		const messages = history()
		const result = await summarizeConversation({
			...options(messages, provider),
			systemPrompt: "Mandatory instructions. ".repeat(100),
			maxContextTokens: 100,
		})
		expect(result.status).toBe("exhausted")
		expect(result.diagnostic?.reason).toBe("insufficient_budget")
		expect(result.messages).toBe(messages)
		expect(provider.requests).toEqual([])
	})

	it("keeps a sole complete step intact when there is no older prefix to summarize", async () => {
		const messages = history().slice(2)
		const provider = new SummaryProvider()
		const result = await summarizeConversation(options(messages, provider))
		expect(result.status).toBe("unchanged")
		expect(result.messages).toBe(messages)
		expect(provider.requests).toEqual([])
	})

	it("counts an oversized sole step before choosing the explicit whole-step fallback", async () => {
		const messages = history().slice(2)
		const result = await summarizeConversation({ ...options(messages), recentTailTokenBudget: 1 })
		expect(result.status).toBe("reduced")
		expect(result.tailFallback).toBe("newest_step_exceeds_budget")
		expect(result.retainedTailMessages).toBe(0)
		expect(getEffectiveApiHistory(result.messages)).toHaveLength(1)
	})

	it.each([false, true])(
		"retains complete recent transactions verbatim (automatic=%s)",
		async (isAutomaticTrigger) => {
			const messages = history()
			const original = structuredClone(messages)
			const provider = new SummaryProvider()
			const result = await summarizeConversation({ ...options(messages, provider), isAutomaticTrigger })
			const active = getEffectiveApiHistory(result.messages)
			expect(result.status).toBe("reduced")
			expect(active[0]).toMatchObject({ role: "user", isSummary: true })
			expect(active.slice(1)).toEqual(original.slice(2))
			active.slice(1).forEach((message, index) => expect(message).toBe(messages[index + 2]))
			expect(result.messages.filter((message) => message.condenseParent)).toHaveLength(2)
			expect(hasToolCallResultIntegrity(active)).toBe(true)
			expect(result.retainedTailTokens).toBeLessThanOrEqual(1000)
			expect(result.newContextTokens).toBeLessThanOrEqual(3000)
			expect(JSON.stringify(provider.requests[0])).not.toContain("export const timeout")
			expect(JSON.stringify(provider.requests[0])).not.toContain("exactly 750 ms")
			expect(messages).toEqual(original)
		},
	)

	it("counts opaque top-level and content state toward the tail budget", async () => {
		const provider = new SummaryProvider()
		const messages = history()
		const normal = await countHistoryTokens(messages.slice(2), provider)
		messages[3] = { ...messages[3], encrypted_content: "opaque".repeat(1000) }
		expect(await countHistoryTokens(messages.slice(2), provider)).toBeGreaterThan(normal + 1000)
		const tail = await selectRecentTail(messages, provider, normal)
		expect(tail).toMatchObject({ startIndex: messages.length, tokens: 0, newestStepTooLarge: true })
	})

	it.each(["plain", "structured"] as const)(
		"excludes host-only evidence from %s provider history counts",
		async (representation) => {
			const provider = new SummaryProvider()
			const responseText = "The provider sees this response once. ".repeat(100)
			const messages: ApiMessage[] = [
				{ role: "user", content: "<user_message>Keep the API unchanged.</user_message>" },
				{
					role: "assistant",
					content: representation === "plain" ? responseText : [{ type: "text", text: responseText }],
					...{ vscodeLmStatefulMarker: "opaque-provider-state" },
					reasoning_details: [{ type: "reasoning.encrypted", data: "signed-reasoning" }],
				},
			]
			const decorated: ApiMessage[] = [
				{
					...messages[0],
					ts: 1,
					input_origin: "human",
					queued_message_ids: ["accepted-input"],
					agent_message_id: "delivered-inbox-message",
					condenseCopyParent: "producing-summary",
					hook_prompt: {
						event: "Stop",
						fragments: [{ hook_run_id: "hook-1", text: "Recheck the result." }],
					},
				},
				{
					...messages[1],
					ts: 2,
					agentResponseItems: [{ type: "text", text: responseText }],
					agentResponseOutcome: { status: "completed", reason: "Host lifecycle receipt" },
					goal_usage_receipts: [
						{ goalTaskId: "task", goalId: "goal", eventId: "step-1", tokens: 1000, timeMs: 300 },
					],
				},
			]
			const before = structuredClone(decorated)
			expect(await countHistoryTokens(decorated, provider)).toBe(await countHistoryTokens(messages, provider))
			expect(await countContextTokens(decorated, provider, "System policy")).toBe(
				await countContextTokens(messages, provider, "System policy"),
			)
			expect(decorated).toEqual(before)
		},
	)

	it("counts the full envelope of standalone reasoning in final provider input", async () => {
		const provider = new SummaryProvider()
		const reasoning = {
			type: "reasoning" as const,
			id: "reasoning-1",
			encrypted_content: "opaque-provider-state".repeat(100),
			summary: [{ type: "summary_text", text: "A concise reasoning summary" }],
		}
		const messages: CountableHistoryMessage[] = [reasoning]
		expect(await countHistoryTokens(messages, provider)).toBe(
			await provider.countTokens([{ type: "text", text: JSON.stringify(reasoning) }]),
		)
		expect(messages[0]).toBe(reasoning)
	})

	it("uses the same complete-step boundary for nonadjacent results and reasoning records", () => {
		const messages = history()
		messages.splice(4, 0, {
			role: "assistant",
			content: [],
			type: "reasoning",
			encrypted_content: "continuation",
			ts: 4.5,
		})
		expect(getLogicalStepStarts(messages)).toEqual([0, 2])
		expect(hasToolCallResultIntegrity(messages)).toBe(true)
	})

	it("keeps a new user turn exact after verbatim instructions carried through an earlier summary", async () => {
		const provider = new SummaryProvider()
		const carried: ApiMessage = {
			role: "user",
			content: [{ type: "text", text: `<user_message>${"Older constraint. ".repeat(1000)}</user_message>` }],
			ts: 2,
		}
		const latest: ApiMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "<user_message>Use the latest tool result.</user_message>" }],
				ts: 3,
			},
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "latest-read", name: "read_file", input: { path: "current.ts" } }],
				ts: 4,
				reasoning_details: [{ type: "reasoning.encrypted", data: "latest-provider-state" }],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "latest-read", content: "current value" }],
				ts: 5,
			},
		]
		const messages: ApiMessage[] = [
			{
				role: "user",
				content: "## Conversation Summary\nEarlier work",
				isSummary: true,
				condenseId: "first",
				ts: 1,
			},
			carried,
			...latest,
		]
		const latestTokens = await countHistoryTokens(latest, provider)
		expect(getLogicalStepStarts(messages)).toEqual([0, 1, 2])
		expect(await selectRecentTail(messages, provider, latestTokens, 1)).toMatchObject({
			startIndex: 2,
			tokens: latestTokens,
			newestStepTooLarge: false,
		})
		const result = await summarizeConversation({
			...options(messages, provider),
			maxContextTokens: 1000,
			recentTailTokenBudget: latestTokens,
		})
		expect(result.status).toBe("reduced")
		expect(getEffectiveApiHistory(result.messages).slice(-3)).toEqual(latest)
		expect(hasToolCallResultIntegrity(getEffectiveApiHistory(result.messages))).toBe(true)
	})

	it.each([false, true])(
		"keeps a result-carried correction with its response (separate results=%s)",
		async (separateResults) => {
			const messages: ApiMessage[] = [
				{ role: "user", content: "Investigate the service.", ts: 1 },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "read-a", name: "read_file", input: { path: "a.ts" } }],
					ts: 2,
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "read-a", content: "Large earlier result. ".repeat(1000) },
						{ type: "text", text: "<user_message>Do not alter API X.</user_message>" },
					],
					ts: 3,
				},
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "read-b", name: "read_file", input: { path: "b.ts" } }],
					ts: 4,
				},
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "read-b", content: "API X" }], ts: 5 },
			]
			if (separateResults) {
				messages[1].content = [
					...(messages[1].content as Anthropic.Messages.ContentBlockParam[]),
					{ type: "tool_use", id: "read-a2", name: "read_file", input: { path: "a2.ts" } },
				]
				messages.splice(3, 0, {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "read-a2", content: "Other result" }],
					ts: 3.5,
				})
			}
			const provider = new SummaryProvider()
			const recentTailTokenBudget = await countHistoryTokens(messages.slice(-2), provider)
			expect(getLogicalStepStarts(messages)).toEqual([0])
			const result = await summarizeConversation({ ...options(messages, provider), recentTailTokenBudget })
			expect(result.tailFallback).toBe("newest_step_exceeds_budget")
			expect(result.retainedTailMessages).toBe(0)
			expect(JSON.stringify(provider.requests[0])).toContain("<user_message>Do not alter API X.</user_message>")
			expect(hasToolCallResultIntegrity(getEffectiveApiHistory(result.messages))).toBe(true)
		},
	)

	it("keeps an older direct user constraint verbatim when its step is summarized", async () => {
		const messages: ApiMessage[] = [
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "old-read", name: "read_file", input: { path: "service.ts" } }],
				ts: 1,
			},
			{
				role: "user",
				...{ opaqueUserState: "opaque-user-state" },
				content: [
					{ type: "tool_result", tool_use_id: "old-read", content: "TOOL_RESULT_ONLY" },
					{ type: "text", text: "<user_message>Keep retries at exactly 3.</user_message>" },
					{ type: "text", text: "<system-reminder>GENERATED_ONLY</system-reminder>" },
				],
				ts: 2,
			},
			{ role: "assistant", content: "Older investigation. ".repeat(1000), ts: 3 },
			{
				role: "user",
				content: [{ type: "text", text: "<user_message>Inspect the current implementation.</user_message>" }],
				ts: 4,
			},
		]
		const provider = new SummaryProvider()
		const result = await summarizeConversation(options(messages, provider))
		const active = getEffectiveApiHistory(result.messages)

		expect(result.status).toBe("reduced")
		const activeContent = JSON.stringify(active)
		expect(activeContent).toContain("<user_message>Keep retries at exactly 3.</user_message>")
		expect(activeContent).toContain("<user_message>Inspect the current implementation.</user_message>")
		expect(activeContent).not.toContain("TOOL_RESULT_ONLY")
		expect(activeContent).not.toContain("GENERATED_ONLY")
		expect(activeContent).toContain("opaque-user-state")
		expect(result.newContextTokens).toBeLessThanOrEqual(result.targetContextTokens!)
		expect(result.newContextTokens).toBeLessThan(result.prevContextTokens!)
		expect(hasToolCallResultIntegrity(active)).toBe(true)
		expect(hasToolCallResultIntegrity(result.messages)).toBe(true)

		const reloaded = JSON.parse(JSON.stringify(result.messages)) as ApiMessage[]
		expect(getEffectiveApiHistory(reloaded)).toEqual(active)
		const followUp: ApiMessage[] = [
			{ role: "assistant", content: "Newer investigation. ".repeat(1000), ts: 5 },
			{
				role: "user",
				content: [{ type: "text", text: "<user_message>Continue with the latest result.</user_message>" }],
				ts: 6,
			},
		]
		const recompacted = await summarizeConversation(options([...reloaded, ...followUp], provider))
		const recompactHistory = getEffectiveApiHistory(recompacted.messages)
		expect(recompacted.status).toBe("reduced")
		expect(
			recompactHistory.filter((message) =>
				JSON.stringify(message.content).includes("Keep retries at exactly 3."),
			),
		).toHaveLength(1)
	})

	it("prioritizes recent user records, truncates to budget, and deduplicates the exact tail", async () => {
		const oldConstraint = `<user_message>KEEP_OLD. ${"older detail ".repeat(1000)}</user_message>`
		const latestConstraint = "<user_message>KEEP_LATEST_PREFIX.</user_message>"
		const tailUserMessage = "<user_message>KEEP_LATEST_TAIL.</user_message>"
		const duplicateConstraint = "<user_message>DEDUPLICATE_THIS.</user_message>"
		const messages: ApiMessage[] = [
			{ role: "user", content: [{ type: "text", text: oldConstraint }], ts: 1 },
			{ role: "assistant", content: "Acknowledged. ".repeat(20), ts: 2 },
			{ role: "user", content: [{ type: "text", text: latestConstraint }], ts: 3 },
			{ role: "assistant", content: "Intermediate investigation. ".repeat(1000), ts: 4 },
			{ role: "user", content: [{ type: "text", text: duplicateConstraint }], ts: 5 },
			{ role: "assistant", content: "More recent work. ".repeat(1000), ts: 6 },
			{ role: "user", content: [{ type: "text", text: tailUserMessage }], ts: 7 },
			{ role: "assistant", content: "Latest step. ".repeat(20), ts: 8 },
			{ role: "user", content: [{ type: "text", text: duplicateConstraint }], ts: 9 },
		]
		const provider = new SummaryProvider()
		const result = await summarizeConversation(options(messages, provider))
		const active = getEffectiveApiHistory(result.messages)
		const activeContent = JSON.stringify(active)

		expect(result.status).toBe("reduced")
		expect(activeContent).toContain(latestConstraint)
		expect(activeContent).not.toContain(oldConstraint)
		expect(activeContent).toContain("KEEP_OLD.")
		expect(activeContent).toContain("[This user message was shortened to fit the compaction budget.]")
		expect(activeContent).toContain(tailUserMessage)
		expect(activeContent).toContain(duplicateConstraint)
		expect(active.filter((message) => JSON.stringify(message.content).includes(duplicateConstraint))).toHaveLength(
			1,
		)
		expect(result.newContextTokens).toBeLessThanOrEqual(result.targetContextTokens!)
		expect(result.newContextTokens).toBeLessThan(result.prevContextTokens!)
		expect(cleanupAfterTruncation(result.messages.filter((message) => !message.isSummary))).toEqual(messages)
	})

	it("summarizes an oversized newest transaction as a whole with an explicit fallback notice", async () => {
		const messages = history()
		const result = await summarizeConversation({ ...options(messages), recentTailTokenBudget: 1 })
		expect(result.tailFallback).toBe("newest_step_exceeds_budget")
		expect(result.retainedTailMessages).toBe(0)
		expect(getEffectiveApiHistory(result.messages)).toHaveLength(1)
		expect(JSON.stringify(getEffectiveApiHistory(result.messages))).toContain("newest complete step exceeded")
		expect(
			result.messages
				.filter((message) => !message.isSummary)
				.map(({ condenseParent: _parent, ...message }) => message),
		).toEqual(messages)
	})

	it("leaves the original history intact when system, summary and tail cannot fit", async () => {
		const messages = history()
		const result = await summarizeConversation({ ...options(messages), maxContextTokens: 30 })
		expect(result.status).toBe("exhausted")
		expect(result.messages).toBe(messages)
		expect(result.condenseId).toBeUndefined()
	})

	it("does not accept an invalid provider token estimate as a reduced context", async () => {
		const messages = history()
		const provider = new SummaryProvider()
		vi.spyOn(provider, "countTokens").mockResolvedValue(Number.NaN)
		const result = await summarizeConversation(options(messages, provider))
		expect(result.status).toBe("no_progress")
		expect(result.messages).toBe(messages)
		expect(result.condenseId).toBeUndefined()
	})

	it("does not compact an incomplete call or manufacture a successful result", async () => {
		const messages = history().slice(0, -1)
		const provider = new SummaryProvider()
		const result = await summarizeConversation(options(messages, provider))
		expect(result.status).toBe("exhausted")
		expect(result.messages).toBe(messages)
		expect(provider.requests).toEqual([])
	})

	it("reloads and rewinds inserted summaries without moving or changing original records", async () => {
		const messages = history()
		const result = await summarizeConversation(options(messages))
		const reloaded: ApiMessage[] = JSON.parse(JSON.stringify(result.messages))
		expect(getEffectiveApiHistory(reloaded).slice(1)).toEqual(messages.slice(2))
		const rewound = cleanupAfterTruncation(reloaded.filter((message) => (message.ts ?? 0) < 3))
		expect(getEffectiveApiHistory(rewound)).toEqual(messages.slice(0, 2))
		const restored = cleanupAfterTruncation(reloaded.filter((message) => !message.isSummary))
		expect(restored).toEqual(messages)
	})

	it.each(["summary deletion", "timestamp rewind"])(
		"removes carried user copies with their producing summary after %s and reload",
		async (operation) => {
			const messages = history()
			messages[0] = {
				...messages[0],
				content: [{ type: "text", text: "<user_message>Investigate without changing the API.</user_message>" }],
			}
			const result = await summarizeConversation(options(messages))
			expect(result.status).toBe("reduced")
			expect(result.messages.filter((message) => message.condenseCopyParent === result.condenseId)).toHaveLength(
				1,
			)
			const reloaded: ApiMessage[] = JSON.parse(JSON.stringify(result.messages))
			const projected = reloaded.filter((message) =>
				operation === "summary deletion" ? !message.isSummary : (message.ts ?? 0) < 3,
			)
			expect(getEffectiveApiHistory(projected).some((message) => message.condenseCopyParent)).toBe(false)
			const restored = cleanupAfterTruncation(projected)
			expect(restored).toEqual(operation === "summary deletion" ? messages : messages.slice(0, 2))
			expect(cleanupAfterTruncation(restored)).toEqual(restored)
		},
	)

	it("restores the preceding summary and its user copies after repeated compaction and reload", async () => {
		const messages = history()
		messages[0] = {
			...messages[0],
			content: [{ type: "text", text: "<user_message>Keep the API unchanged.</user_message>" }],
		}
		const provider = new SummaryProvider()
		const first = await summarizeConversation(options(messages, provider))
		const followUp: ApiMessage[] = [
			{ role: "assistant", content: "Newer investigation. ".repeat(1000), ts: 7 },
			{
				role: "user",
				content: [{ type: "text", text: "<user_message>Continue with that result.</user_message>" }],
				ts: 8,
			},
		]
		const beforeSecond = [...first.messages, ...followUp]
		const second = await summarizeConversation({
			...options(beforeSecond, provider),
			recentTailTokenBudget: 0,
		})
		expect(first.status).toBe("reduced")
		expect(second.status).toBe("reduced")
		expect(second.messages.filter((message) => message.condenseCopyParent === second.condenseId)).toHaveLength(2)
		const reloaded: ApiMessage[] = JSON.parse(JSON.stringify(second.messages))
		const previous = cleanupAfterTruncation(reloaded.filter((message) => message.condenseId !== second.condenseId))
		expect(getEffectiveApiHistory(previous)).toEqual(getEffectiveApiHistory(beforeSecond))
		expect(cleanupAfterTruncation(previous)).toEqual(previous)
		const original = cleanupAfterTruncation(reloaded.filter((message) => !message.isSummary))
		expect(original).toEqual([...messages, ...followUp])
	})

	it("recompacts an oversized saved summary without requiring new messages", async () => {
		const provider = new SummaryProvider()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Original task", ts: 1, condenseParent: "previous" },
			{
				role: "user",
				content: "Earlier checkpoint. ".repeat(1000),
				ts: 2,
				isSummary: true,
				condenseId: "previous",
			},
		]
		const result = await summarizeConversation({ ...options(messages, provider), maxContextTokens: 1000 })
		expect(result.status).toBe("reduced")
		expect(result.newContextTokens).toBeLessThanOrEqual(1000)
		expect(provider.requests).toHaveLength(1)
		expect(getEffectiveApiHistory(result.messages)).toHaveLength(1)
		const again = await summarizeConversation({ ...options(result.messages, provider), maxContextTokens: 1000 })
		expect(again.status).toBe("unchanged")
		expect(again.error).toBeUndefined()
		expect(again.messages).toBe(result.messages)
		expect(provider.requests).toHaveLength(1)
	})

	it("keeps the original context when a completed summary would make it larger", async () => {
		const provider = new SummaryProvider()
		vi.spyOn(provider, "createMessage").mockImplementation(async function* () {
			yield { type: "text", text: "Unnecessarily detailed summary. ".repeat(50) }
		})
		const messages: ApiMessage[] = [
			{ role: "user", content: "Task", ts: 1 },
			{ role: "assistant", content: "Done", ts: 2 },
		]
		const result = await summarizeConversation({ ...options(messages, provider), recentTailTokenBudget: 0 })
		expect(result.status).toBe("unchanged")
		expect(result.diagnostic?.reason).toBe("no_reduction")
		expect(result.messages).toBe(messages)
		expect(result.condenseId).toBeUndefined()
	})

	it("repeated compaction summarizes only the superseded prefix and retains the newest exact step", async () => {
		const provider = new SummaryProvider()
		const first = await summarizeConversation(options(history(), provider))
		const noNewWork = await summarizeConversation(options(first.messages, provider))
		expect(noNewWork.status).toBe("unchanged")
		expect(noNewWork.error).toBeUndefined()
		expect(noNewWork.messages).toBe(first.messages)
		const next: ApiMessage[] = [
			{ role: "assistant", content: "New result. ".repeat(300), ts: Date.now() + 5 },
			{ role: "user", content: "Continue with that exact result.", ts: Date.now() + 6 },
		]
		const second = await summarizeConversation(options([...first.messages, ...next], provider))
		expect(second.status).toBe("reduced")
		expect(getEffectiveApiHistory(second.messages).slice(1)).toEqual(next)
		expect(hasToolCallResultIntegrity(getEffectiveApiHistory(second.messages))).toBe(true)
		expect(second.messages.filter((message) => message.isSummary)).toHaveLength(2)
		expect(
			Math.max(...second.messages.filter((message) => message.isSummary).map((message) => message.ts!)),
		).toBeGreaterThan(next[1].ts!)
	})
})

describe("budgeted truncation and cancellation", () => {
	it("retains unread mail outside the newest tail during token-budget truncation", async () => {
		const messages: ApiMessage[] = [
			{ role: "user", content: "Original task" },
			{ role: "assistant", content: "Acknowledged" },
			{
				role: "user",
				input_origin: "agent",
				agent_message_id: "mail",
				content: "<agent_message>Exact evidence</agent_message>",
			},
			{ role: "user", content: "Old generated context. ".repeat(2000) },
			{ role: "assistant", content: "Older investigation" },
			{ role: "user", content: "Continue" },
			{ role: "assistant", content: [{ type: "tool_use", id: "read", name: "read_file", input: {} }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "read", content: "Current result" }] },
		]
		const result = await manageContext({
			...options(messages),
			totalTokens: 19000,
			contextWindow: 3000,
			maxTokens: 1000,
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
		})
		expect(result.status).toBe("reduced")
		const active = getEffectiveApiHistory(result.messages)
		expect(active.find((message) => message.agent_message_id === "mail")).toEqual(messages[2])
		expect(hasToolCallResultIntegrity(active)).toBe(true)
		expect(result.newContextTokensAfterTruncation).toBeLessThanOrEqual(result.targetContextTokens!)
	})

	it("keeps the initial task and intervening human steering across repeated sliding windows", async () => {
		const provider = new SummaryProvider()
		const initial: ApiMessage = {
			role: "user",
			input_origin: "human",
			content: "<user_message>Fix A.</user_message>",
		}
		const steer = "<user_message>Also verify B.</user_message>"
		const newest: ApiMessage = {
			role: "user",
			input_origin: "human",
			content: "<user_message>Also check C.</user_message>",
		}
		const messages: ApiMessage[] = [
			initial,
			{ role: "assistant", content: "Working on A." },
			{ role: "user", content: "Read data" },
			{ role: "assistant", content: [{ type: "tool_use", id: "r", name: "read_file", input: {} }] },
			{
				role: "user",
				input_origin: "human",
				queued_message_ids: ["b"],
				content: [
					{ type: "tool_result", tool_use_id: "r", content: "OLD_TOOL_OUTPUT".repeat(4000) },
					{ type: "text", text: steer },
				],
			},
			{ role: "assistant", content: "Reading" },
			{ role: "user", input_origin: "agent", content: "<user_message>AGENT_DATA</user_message>" },
			{ role: "assistant", content: "Working".repeat(2000) },
			newest,
		]
		const truncate = (history: ApiMessage[]) =>
			manageContext({
				...options(history, provider),
				totalTokens: 19000,
				contextWindow: 3000,
				maxTokens: 1000,
				autoCondenseContext: false,
				autoCondenseContextPercent: 50,
			})
		const result = await truncate(messages)
		expect(result.status).toBe("reduced")
		const check = (history: ApiMessage[]) => {
			const active = getEffectiveApiHistory(JSON.parse(JSON.stringify(history)))
			expect(active[0]).toEqual(initial)
			expect(active.filter((message) => JSON.stringify(message.content).includes(steer))).toEqual([
				expect.objectContaining({
					input_origin: "human",
					queued_message_ids: ["b"],
					content: [{ type: "text", text: steer }],
				}),
			])
			expect(JSON.stringify(active)).not.toMatch(/OLD_TOOL_OUTPUT|AGENT_DATA/)
			expect(hasToolCallResultIntegrity(active)).toBe(true)
		}
		check(result.messages)
		expect(getEffectiveApiHistory(result.messages).at(-1)).toEqual(newest)
		const again = await truncate([
			...result.messages,
			{ role: "assistant", content: "More work".repeat(2000) },
			{ role: "user", content: "<user_message>Finish.</user_message>", input_origin: "human" },
		])
		expect(again.status).toBe("reduced")
		check(again.messages)
		expect(JSON.stringify(getEffectiveApiHistory(again.messages))).toContain("Also check C.")
		const rewound = cleanupAfterTruncation(
			again.messages.filter((message) => message.truncationId !== again.truncationId),
		)
		expect(getEffectiveApiHistory(rewound).slice(0, -2)).toEqual(getEffectiveApiHistory(result.messages))
		expect(again.newContextTokensAfterTruncation).toBeLessThanOrEqual(again.targetContextTokens!)
		expect(cleanupAfterTruncation(result.messages.filter((message) => !message.isTruncationMarker))).toEqual(
			messages,
		)
		expect(provider.requests).toHaveLength(0)
	})

	it("reports exhaustion when an evicted batch of human instructions cannot be carried", async () => {
		const messages: ApiMessage[] = [
			{ role: "user", content: "Fix A" },
			{ role: "assistant", content: "Working." },
			{
				role: "user",
				input_origin: "human",
				content: [
					{ type: "text", text: `<user_message>${"Also check B. ".repeat(900)}</user_message>` },
					{ type: "text", text: "<user_message>Also check C.</user_message>" },
				],
			},
			{ role: "assistant", content: "Earlier work.".repeat(5000) },
			{ role: "user", content: "<user_message>Continue.</user_message>", input_origin: "human" },
		]
		const result = await manageContext({
			...options(messages),
			totalTokens: 19000,
			contextWindow: 3000,
			maxTokens: 1000,
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
		})
		expect(result.status).toBe("exhausted")
		expect(result.messages).toBe(messages)
		expect(result.truncationId).toBeUndefined()
	})

	it("fits an exact recent transaction when the provider reused an older closed call ID", async () => {
		const provider = new SummaryProvider()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Original constraints", ts: 1 },
			{ role: "assistant", content: "Acknowledged", ts: 2 },
			{ role: "user", content: "Old context ".repeat(2000), ts: 3 },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "reused", name: "read_file", input: { path: "old.ts" } }],
				ts: 4,
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "reused", content: "Old result" }], ts: 5 },
			{ role: "assistant", content: "Old conclusion", ts: 6 },
			{ role: "user", content: "Continue with the current file", ts: 7 },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "reused", name: "read_file", input: { path: "current.ts" } }],
				ts: 8,
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "reused", content: "Current result" }],
				ts: 9,
			},
		]
		const before = structuredClone(messages)
		const result = await manageContext({
			...options(messages, provider),
			totalTokens: 9000,
			contextWindow: 3000,
			maxTokens: 1000,
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
		})
		expect(result.status).toBe("reduced")
		const active = getEffectiveApiHistory(result.messages)
		expect(active.slice(-3)).toEqual(messages.slice(-3))
		expect(hasToolCallResultIntegrity(active)).toBe(true)
		expect(result.newContextTokensAfterTruncation).toBeLessThanOrEqual(result.targetContextTokens!)
		expect(messages).toEqual(before)
		expect(cleanupAfterTruncation(result.messages.filter((message) => !message.isTruncationMarker))).toEqual(before)
	})

	it("forces a real recovery when a provider rejects input below local trigger estimates", async () => {
		const messages = history()
		const provider = new SummaryProvider()
		const result = await manageContext({
			...options(messages, provider),
			totalTokens: 10,
			contextWindow: 20000,
			maxTokens: 1000,
			autoCondenseContext: true,
			autoCondenseContextPercent: 75,
			profileThresholds: {},
			currentProfileId: "test",
			forceCompaction: true,
		})
		expect(result.status).toBe("reduced")
		expect(result.messages).not.toBe(messages)
		expect(provider.requests).toHaveLength(1)
		expect(getEffectiveApiHistory(result.messages).slice(1)).toEqual(messages.slice(2))
		expect(result.newContextTokens).toBeLessThan(
			await countContextTokens(messages, provider, options(messages).systemPrompt),
		)
	})

	it("rejects a larger summary during forced recovery even when both inputs fit the local target", async () => {
		const messages: ApiMessage[] = [
			{ role: "user", content: "old", ts: 1 },
			{ role: "assistant", content: "ok", ts: 2 },
			{ role: "user", content: "new", ts: 3 },
		]
		const provider = new SummaryProvider()
		vi.spyOn(provider, "createMessage").mockImplementation(async function* () {
			yield { type: "text", text: "A much longer summary. ".repeat(200) }
		})
		const result = await manageContext({
			...options(messages, provider),
			totalTokens: 10,
			contextWindow: 20000,
			maxTokens: 1000,
			autoCondenseContext: true,
			autoCondenseContextPercent: 75,
			profileThresholds: {},
			currentProfileId: "test",
			forceCompaction: true,
		})
		expect(provider.createMessage).toHaveBeenCalledTimes(1)
		expect(result.status).toBe("no_progress")
		expect(result.messages).toBe(messages)
		expect(result.condenseId).toBeUndefined()
		expect(result.truncationId).toBeUndefined()
		expect(result.newContextTokensAfterTruncation).toBeUndefined()
		expect(result.prevContextTokens).toBe(
			await countContextTokens(messages, provider, options(messages).systemPrompt),
		)
	})

	it.each([false, true])("rejects a growing truncation marker (forced=%s)", async (forceCompaction) => {
		const messages: ApiMessage[] = [
			{ role: "user", content: "initial", ts: 1 },
			{ role: "assistant", content: "ok", ts: 2 },
			{ role: "user", content: "old", ts: 3 },
			{ role: "assistant", content: "ok", ts: 4 },
			{ role: "user", content: "new", ts: 5 },
		]
		const provider = new SummaryProvider()
		const result = await manageContext({
			...options(messages, provider),
			totalTokens: 10,
			contextWindow: 20000,
			maxTokens: 1000,
			autoCondenseContext: false,
			autoCondenseContextPercent: 75,
			profileThresholds: {},
			currentProfileId: "test",
			forceCompaction: true,
		})
		expect(result.status).toBe("exhausted")
		expect(result.messages).toBe(messages)
		expect(result.messagesRemoved).toBe(0)
		expect(result.truncationId).toBeUndefined()
		expect(result.newContextTokensAfterTruncation).toBe(
			await countContextTokens(messages, provider, options(messages).systemPrompt),
		)
	})

	it("truncates after a prior summary without charging its hidden original history", async () => {
		const provider = new SummaryProvider()
		const first = await summarizeConversation(options(history(), provider))
		const newest = history()
			.slice(2)
			.map((message) => ({ ...message, ts: (message.ts ?? 0) + 20 }))
		// Distinct IDs ensure these are separate completed transactions after reload.
		const newTransaction: ApiMessage[] = JSON.parse(JSON.stringify(newest).replaceAll("read-", "next-read-"))
		const messages: ApiMessage[] = [
			...first.messages,
			{ role: "assistant", content: "Intermediate discussion ".repeat(1500), ts: 20 },
			...newTransaction,
		]
		const result = await manageContext({
			...options(messages, provider),
			totalTokens: 10000,
			contextWindow: 3000,
			maxTokens: 1000,
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
			profileThresholds: {},
			currentProfileId: "test",
		})
		expect(result.status).toBe("reduced")
		expect(result.newContextTokensAfterTruncation).toBeLessThanOrEqual(1500)
		const active = getEffectiveApiHistory(result.messages)
		expect(active[0].isSummary).toBe(true)
		expect(active.slice(-4)).toEqual(newTransaction)
		expect(hasToolCallResultIntegrity(active)).toBe(true)
		expect(JSON.stringify(active)).not.toContain("Older investigation")
		expect(result.messages.filter((message) => !message.isTruncationMarker)).toHaveLength(messages.length)
	})

	it("falls back to an exact bounded suffix and counts only the active projection", async () => {
		const provider = new SummaryProvider()
		const messages: ApiMessage[] = [
			{ role: "user", content: "Original constraints", ts: 1 },
			{ role: "assistant", content: "Acknowledged", ts: 2 },
			{ role: "user", content: "Old context ".repeat(2000), ts: 3 },
			{ role: "assistant", content: "Old answer ".repeat(2000), ts: 4 },
			...history()
				.slice(2)
				.map((message) => ({ ...message, ts: (message.ts ?? 0) + 2 })),
		]
		const original = structuredClone(messages)
		const result = await manageContext({
			...options(messages, provider),
			totalTokens: 9000,
			contextWindow: 3000,
			maxTokens: 1000,
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
			profileThresholds: {},
			currentProfileId: "test",
		})
		expect(result.status).toBe("reduced")
		const active = getEffectiveApiHistory(result.messages)
		expect(active.slice(-4)).toEqual(messages.slice(-4))
		expect(hasToolCallResultIntegrity(active)).toBe(true)
		expect(result.newContextTokensAfterTruncation).toBe(
			await countContextTokens(active, provider, options(messages).systemPrompt),
		)
		expect(result.newContextTokensAfterTruncation).toBeLessThanOrEqual(result.targetContextTokens!)
		expect(messages).toEqual(original)
		expect(cleanupAfterTruncation(result.messages.filter((message) => !message.isTruncationMarker))).toEqual(
			messages,
		)
	})

	it("reports exhaustion without hiding a newest transaction that cannot fit", async () => {
		const messages = history()
		const result = await manageContext({
			...options(messages),
			totalTokens: 9000,
			contextWindow: 1200,
			maxTokens: 1000,
			autoCondenseContext: false,
			autoCondenseContextPercent: 50,
			profileThresholds: {},
			currentProfileId: "test",
		})
		expect(result.status).toBe("exhausted")
		expect(result.messages).toBe(messages)
		expect(result.truncationId).toBeUndefined()
	})

	it("cancellation during the summary stream never falls through to truncation", async () => {
		const provider = new SummaryProvider()
		let signalStarted!: () => void
		let release!: () => void
		const started = new Promise<void>((resolve) => {
			signalStarted = resolve
		})
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		vi.spyOn(provider, "createMessage").mockImplementation(async function* () {
			signalStarted()
			await gate
			yield { type: "text", text: "late summary" }
		})
		const controller = new AbortController()
		const messages = history()
		const original = structuredClone(messages)
		const pending = manageContext({
			...options(messages, provider),
			totalTokens: 9000,
			contextWindow: 10000,
			maxTokens: 1000,
			autoCondenseContext: true,
			autoCondenseContextPercent: 50,
			profileThresholds: {},
			currentProfileId: "test",
			metadata: { taskId: "cancel", signal: controller.signal },
		})
		await started
		controller.abort()
		release()
		await expect(pending).rejects.toMatchObject({ name: "AbortError" })
		expect(messages).toEqual(original)
	})
})
