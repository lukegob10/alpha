import { describe, expect, it } from "vitest"
import type { AgentLifecycleEvent, AgentTurnTerminalStatus, AlphaMessage } from "@alpha-code/types"

import { createAgentResponse } from "../../agent/AgentResponse"
import type { ApiMessage } from "../apiMessages"
import { buildCanonicalAssistantHistoryContent } from "../canonicalAssistantHistory"
import { buildThreadReadResult, forkTaskHistory } from "../ThreadHistory"
import { invalidPersistedApiMessages } from "../validatePersistedApiMessages"

function completedHistory(): ApiMessage[] {
	return [
		{
			role: "user",
			input_origin: "human",
			content: "Inspect the repository",
			ts: 10,
			queued_message_ids: ["human-1"],
		},
		{
			role: "assistant",
			content: [{ type: "tool_use", id: "read-1", name: "read_file", input: { path: "a.ts" } }],
			ts: 20,
		},
		{
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "read-1", content: "large-output-".repeat(400) }],
			ts: 30,
		},
		{
			role: "assistant",
			content: "The repository is ready.",
			phase: "final_answer",
			ts: 40,
			encrypted_content: "opaque-provider-state",
		},
	]
}

function read(apiMessages = completedHistory(), options = {}, lifecycleEvents?: readonly AgentLifecycleEvent[]) {
	return buildThreadReadResult({
		taskId: "peer-1",
		title: "Peer thread",
		objective: "Inspect the repository",
		workspacePath: "/repo",
		updatedAt: 100,
		status: { type: "idle" },
		apiMessages,
		lifecycleEvents,
		options,
	})
}

function phasedHistory(): ApiMessage[] {
	const response = createAgentResponse([
		{ type: "text", id: "progress", phase: "commentary", text: "Still checking. " },
		{ type: "text", id: "answer", phase: "final_answer", text: "The checks " },
		{ type: "text", id: "answer", phase: "final_answer", text: "passed." },
		{ type: "text", id: "empty", phase: "commentary", text: "" },
	])
	return [
		{ role: "user", content: "Verify the change.", ts: 1 },
		{
			role: "assistant",
			content: buildCanonicalAssistantHistoryContent(response),
			agentResponseItems: response.items,
			ts: 2,
		},
		{ role: "user", content: "Start more work.", ts: 3 },
	]
}

it("does not copy another task's mail sampling authority into a fork", () => {
	const original = completedHistory()
	original[3].sampled_agent_message_ids = ["source-task-mail"]
	const fork = forkTaskHistory(original, [], { active: false })
	expect(fork.apiMessages.every((message) => message.sampled_agent_message_ids === undefined)).toBe(true)
	expect(original[3].sampled_agent_message_ids).toEqual(["source-task-mail"])
})

function lifecycleTurn(
	turnId: string,
	startedAt: number,
	terminal?: { status: AgentTurnTerminalStatus; at: number },
): AgentLifecycleEvent[] {
	const identity = { version: 1 as const, taskId: "peer-1", runId: `run:${turnId}`, turnId }
	return [
		{
			...identity,
			eventId: `${turnId}:start`,
			sequence: 1,
			occurredAt: startedAt,
			type: "turn_started",
			payload: {},
		},
		...(terminal
			? [
					{
						...identity,
						eventId: `${turnId}:terminal`,
						sequence: 2,
						occurredAt: terminal.at,
						type: "turn_terminal" as const,
						payload: { status: terminal.status },
					},
				]
			: []),
	]
}

describe("thread history projection", () => {
	it("searches literal evidence past the preview, with tool output explicitly enabled", () => {
		const messages = completedHistory()
		const text = "😀".repeat(3500) + "E[42] in router.ts" + "x".repeat(2000)
		messages[2].content = [{ type: "tool_result", tool_use_id: "read-1", content: text, is_error: true }]
		expect(read(messages, { query: "E[42]" }).turns).toEqual([])
		expect(read(messages, { query: "e[42]", includeOutputs: true }).turns).toEqual([])
		const evidence = read(messages, { query: "E[42]", includeOutputs: true, maxOutputCharsPerItem: 64 })
		const item = evidence.turns[0].items[0]
		expect(evidence.page.excerpts).toBe(true)
		expect(item).toMatchObject({
			type: "toolResult",
			id: "read-1",
			status: "error",
			text: expect.stringContaining("E[42] in router.ts"),
		})
		if (item.type !== "toolResult" || !item.text) throw new Error("missing tool result")
		expect(Array.from(item.text).length).toBeLessThanOrEqual(64)
		expect(Buffer.from(item.text).toString("utf8")).toBe(item.text)
	})

	it("continues through sparse pages and a single long turn without skipping matches", () => {
		const query = "diagnostic"
		const messages: ApiMessage[] = [
			{ role: "user", content: "Run tests" },
			{
				role: "assistant",
				content: Array.from({ length: 12 }, (_, index) => ({ type: "text" as const, text: query + index })),
			},
			...Array.from({ length: 512 }, () => ({ role: "assistant" as const, content: "progress" })),
		]
		const sparse = read(messages, { query })
		expect(sparse.turns).toEqual([])
		expect(sparse.page.hasMore).toBe(true)
		const first = read(messages, { query, cursor: sparse.page.nextCursor })
		expect(first.turns[0].items).toHaveLength(10)
		const last = read(messages, { query, cursor: first.page.nextCursor })
		expect(last.turns[0].items).toHaveLength(2)
		expect(new Set([...first.turns[0].items, ...last.turns[0].items].map((item) => item.id)).size).toBe(12)
		expect(last.page.nextCursor).toBeNull()
	})

	it("recovers a compacted constraint once and keeps hidden context out of search", () => {
		const messages: ApiMessage[] = [
			{
				role: "user",
				input_origin: "human",
				content: [
					{ type: "text", text: "<user_message>Initial request</user_message>" },
					{ type: "text", text: "<user_message>" + "x".repeat(5_000) + "Keep 3750 ms</user_message>" },
					{ type: "text", text: "<environment_details>private</environment_details>" },
				],
				condenseParent: "old",
			},
			{ role: "assistant", type: "reasoning", content: "private" },
			{ role: "user", input_origin: "agent", content: "private" },
			{ role: "assistant", content: "Result", encrypted_content: "private" },
			{ role: "user", content: "private", isSummary: true, condenseId: "old" },
			{ role: "user", content: "Keep 3750 ms", condenseCopyParent: "old" },
		]
		const result = read(messages, { query: "3750" })
		expect(result.thread.preview).toBe("")
		expect(read(messages, { query: "Initial request" }).turns).toHaveLength(1)
		expect(result.turns.flatMap((turn) => turn.items)).toHaveLength(1)
		expect(JSON.stringify(result.turns)).toContain("Keep 3750 ms")
		expect(read(messages, { query: "private", includeOutputs: true }).turns).toEqual([])
	})

	it("binds search cursors to the query and remains stable after compaction and newer turns", () => {
		const messages: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", content: "New repository", ts: 50 },
			{ role: "assistant", content: "Ready", ts: 60 },
		]
		const query = "repository"
		const first = read(messages, { query, turnLimit: 1 })
		expect(first.turns).toHaveLength(1)
		expect(JSON.stringify(first.turns)).toContain("New repository")
		const cursor = first.page.nextCursor
		expect(cursor).toBeTruthy()
		const earlier = read(messages, { query, cursor })
		expect(earlier.turns[0].items).toHaveLength(2)
		expect(earlier.page.hasMore).toBe(false)
		expect(
			read(
				[
					...messages.map((message) => ({ ...message, condenseParent: "old" })),
					{ role: "user", isSummary: true, condenseId: "old", content: "repository" },
					{ role: "user", content: "Third repository", ts: 70 },
				],
				{ query, cursor },
			).turns,
		).toEqual(earlier.turns)
		expect(() => read(messages, { query: "different", cursor })).toThrow(/cursor/)
		expect(() => read(messages, { query, cursor, includeOutputs: true })).toThrow(/cursor/)
		expect(() => read(messages, { query, cursor: read(messages).page.nextCursor })).toThrow(/cursor/)
	})

	it("keeps the next turn separate after a final answer and an empty commentary marker", () => {
		const result = read(phasedHistory(), { turnLimit: 10 })
		expect(result.turns).toHaveLength(2)
		expect(result.turns[1].items.slice(1)).toEqual([
			{ type: "agentMessage", id: "progress", phase: "commentary", text: "Still checking. " },
			{ type: "agentMessage", id: "answer", phase: "final_answer", text: "The checks passed." },
		])
	})

	it("keeps a visible partial answer in the current turn despite an empty final marker", () => {
		const history = phasedHistory()
		const response = createAgentResponse([
			{ type: "text", id: "partial", phase: "partial_answer", text: "Still checking." },
			{ type: "text", id: "empty", phase: "final_answer", text: "" },
		])
		history[1].content = buildCanonicalAssistantHistoryContent(response)
		history[1].agentResponseItems = response.items
		expect(read(history, { turnLimit: 10 }).turns).toHaveLength(1)
	})

	it.each(["local", "native", "sliding window"] as const)(
		"keeps original turns, tool results and pagination cursors through %s compaction",
		(kind) => {
			const firstTurn = completedHistory()
			const secondTurn: ApiMessage[] = [
				{ role: "user", content: "Check another file", ts: 50 },
				{ role: "assistant", content: "The next file is ready.", phase: "final_answer", ts: 60 },
			]
			const original = [...firstTurn, ...secondTurn]
			const archived = firstTurn.map((message) =>
				kind === "sliding window"
					? { ...message, truncationParent: "boundary" }
					: { ...message, condenseParent: "boundary" },
			)
			const marker: ApiMessage =
				kind === "sliding window"
					? {
							role: "user",
							content: "Earlier steps hidden",
							isTruncationMarker: true,
							truncationId: "boundary",
						}
					: {
							role: kind === "native" ? "assistant" : "user",
							content: [],
							isSummary: true,
							condenseId: "boundary",
						}
			const copies = kind === "native" ? [] : [{ ...firstTurn[0], condenseCopyParent: "boundary" }]
			const compacted = [...archived, marker, ...copies, ...secondTurn]
			const newest = read(original)
			const previous = { cursor: newest.page.nextCursor, includeOutputs: true }

			expect(read(compacted)).toEqual(newest)
			expect(read(compacted, previous)).toEqual(read(original, previous))
		},
	)

	it("exposes conversation and tool status while keeping outputs opt-in and provider state private", () => {
		const result = read()
		expect(result.turns).toHaveLength(1)
		expect(result.turns[0].items).toContainEqual({
			type: "toolCall",
			id: "read-1",
			name: "read_file",
			status: "completed",
		})
		expect(result.turns[0].items).toContainEqual({ type: "toolResult", id: "read-1", status: "completed" })
		expect(JSON.stringify(result)).toContain("The repository is ready.")
		expect(JSON.stringify(result)).not.toContain("opaque-provider-state")
		expect(JSON.stringify(result)).not.toContain("large-output-")
		const withOutput = read(completedHistory(), { includeOutputs: true, maxOutputCharsPerItem: 12 })
		expect(withOutput.turns[0].items).toContainEqual({
			type: "toolResult",
			id: "read-1",
			status: "completed",
			text: "large-output",
		})
	})

	it("pages newest turns with a stable cursor and rejects cursors from another thread", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "human", content: "Check another file", ts: 50 },
			{ role: "assistant", content: "The next file is ready.", ts: 60 },
		]
		const newest = read(history)
		expect(newest.page.hasMore).toBe(true)
		expect(JSON.stringify(newest.turns)).toContain("The next file is ready.")
		const older = read(history, { cursor: newest.page.nextCursor })
		expect(older.page.hasMore).toBe(false)
		expect(JSON.stringify(older.turns)).toContain("The repository is ready.")
		expect(() => read(history, { cursor: "other-thread:cursor" })).toThrow("Unknown thread history cursor")
	})

	it.each([
		["cancelled", "interrupted"],
		["failed", "failed"],
	] as const)(
		"preserves an earlier %s response through a completed request and cold pagination",
		(outcome, status) => {
			const history: ApiMessage[] = [
				{ role: "user", input_origin: "human", content: "First request", ts: 1 },
				{
					role: "assistant",
					phase: "commentary",
					content: "Working on first request",
					agentResponseOutcome: { status: outcome },
					ts: 2,
				},
				{ role: "user", input_origin: "human", content: "Second request", ts: 3 },
				{ role: "assistant", phase: "final_answer", content: "Second request done", ts: 4 },
			]
			const all = read(history, { turnLimit: 10 })
			expect(all.turns.map((turn) => turn.status)).toEqual(["completed", status])
			expect(JSON.stringify(all.turns[0])).not.toContain("First request")
			const newest = read(history)
			expect(newest.page.hasMore).toBe(true)
			const older = read(structuredClone(history), { cursor: newest.page.nextCursor })
			expect(older.turns).toEqual([all.turns[1]])
			expect(older.page.hasMore).toBe(false)
		},
	)

	it("keeps human steering and retryable responses within the unfinished turn", () => {
		const history: ApiMessage[] = [
			{ role: "user", input_origin: "human", content: "First request", ts: 1 },
			{
				role: "assistant",
				phase: "commentary",
				content: "Retrying the first request",
				agentResponseOutcome: { status: "failed", retryable: true },
				ts: 2,
			},
			{ role: "user", input_origin: "human", content: "Also check the second file", ts: 3 },
			{ role: "assistant", phase: "final_answer", content: "Both files are ready", ts: 4 },
		]
		const result = read(history, { turnLimit: 10 })
		expect(result.turns).toHaveLength(1)
		expect(result.turns[0].status).toBe("completed")
		expect(JSON.stringify(result.turns[0])).toContain("Also check the second file")
	})

	it.each(["interrupted", "failed"] as const)(
		"projects an earlier journal %s status and identity through cold pagination",
		(status) => {
			const history: ApiMessage[] = [
				{ role: "user", input_origin: "human", content: "First request", ts: 11 },
				{ role: "assistant", phase: "final_answer", content: "Candidate rejected by the host", ts: 12 },
				{ role: "user", input_origin: "human", content: "Second request", ts: 21 },
				{ role: "assistant", phase: "final_answer", content: "Second request done", ts: 22 },
			]
			const events = [
				...lifecycleTurn("first", 10, { status, at: 13 }),
				...lifecycleTurn("second", 20, { status: "completed", at: 23 }),
			]
			const all = read(history, { turnLimit: 10 }, events)
			expect(all.turns.map((turn) => turn.status)).toEqual(["completed", status])
			const newest = read(history, {}, events)
			const older = read(structuredClone(history), { cursor: newest.page.nextCursor }, structuredClone(events))
			expect(older.turns).toEqual([all.turns[1]])
			expect(older.page).toMatchObject({ hasMore: false, nextCursor: null })
			const changedPrefix = [
				{ role: "user" as const, content: "Compacted context", isSummary: true, ts: 1 },
				...history,
			]
			expect(read(changedPrefix, { turnLimit: 10 }, events).turns.map((turn) => turn.id)).toEqual(
				all.turns.map((turn) => turn.id),
			)
		},
	)

	it("keeps apparent final answers, failed model attempts and human steering in their canonical active turn", () => {
		const history: ApiMessage[] = [
			{ role: "user", input_origin: "human", content: "First request", ts: 11 },
			{ role: "assistant", phase: "final_answer", content: "Candidate answer", ts: 12 },
			{ role: "user", input_origin: "human", content: "Also check the second file", ts: 13 },
			{ role: "assistant", content: "Failed attempt", agentResponseOutcome: { status: "failed" }, ts: 14 },
			{ role: "user", input_origin: "human", content: "Continue checking", ts: 15 },
		]
		const result = read(history, { turnLimit: 10 }, lifecycleTurn("active", 10))
		expect(result.turns).toHaveLength(1)
		expect(result.turns[0].status).toBe("inProgress")
		expect(result.turns[0].items.filter((item) => item.type === "userMessage")).toHaveLength(3)
	})

	it("attaches an input staged before the canonical start while retaining the completed legacy prefix", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "human", content: "New request", ts: 50 },
			{ role: "assistant", phase: "commentary", content: "New investigation", ts: 60 },
		]
		const events = lifecycleTurn("new", 55, { status: "interrupted", at: 70 })
		const result = read(history, { turnLimit: 10 }, events)
		expect(result.turns.map((turn) => turn.status)).toEqual(["interrupted", "completed"])
		expect(result.turns[1]).toEqual(read().turns[0])
		expect(JSON.stringify(result.turns[0])).toContain("New request")
	})

	it("projects the canonical active status before the first response to a staged input", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "human", content: "New request", ts: 50 },
		]
		const result = read(history, { turnLimit: 10 }, lifecycleTurn("new", 55))
		expect(result.turns.map((turn) => turn.status)).toEqual(["inProgress", "completed"])
		expect(JSON.stringify(result.turns[0])).toContain("New request")
	})

	it("preserves host terminal status when the latest legacy answer has a final phase", () => {
		const result = buildThreadReadResult({
			taskId: "peer-1",
			objective: "Inspect the repository",
			workspacePath: "/repo",
			updatedAt: 100,
			status: { type: "idle" },
			lastTurnStatus: "failed",
			apiMessages: completedHistory(),
		})
		expect(result.turns[0].status).toBe("failed")
	})

	it("retains legacy fallback when equal journal timestamps cannot identify unstamped envelopes", () => {
		const history: ApiMessage[] = [
			{ role: "user", content: "First request", ts: 10 },
			{ role: "assistant", content: "Cancelled", agentResponseOutcome: { status: "cancelled" }, ts: 10 },
			{ role: "user", content: "Second request", ts: 10 },
			{ role: "assistant", content: "Done", phase: "final_answer", ts: 10 },
		]
		const result = read(history, { turnLimit: 10 }, [
			...lifecycleTurn("first", 10, { status: "interrupted", at: 10 }),
			...lifecycleTurn("second", 10, { status: "completed", at: 10 }),
		])
		expect(result.turns.map((turn) => turn.status)).toEqual(["completed", "interrupted"])
		expect(new Set(result.turns.map((turn) => turn.id)).size).toBe(2)
	})

	it("correlates timestamp-less response envelopes by durable message identity", () => {
		const events = lifecycleTurn("identified", 10, { status: "interrupted", at: 30 })
		events.splice(1, 0, {
			...events[0],
			eventId: "identified:text",
			sequence: 2,
			occurredAt: 20,
			type: "item_added",
			payload: {
				item: { type: "assistant_text", itemId: "text-1", messageId: "provider-message-1", text: "Working" },
			},
		})
		events[2].sequence = 3
		const result = read(
			[
				{ role: "user", input_origin: "human", content: "First request" },
				{ role: "assistant", content: "Working", messageId: "provider-message-1" },
			],
			{},
			events,
		)
		expect(result.turns).toHaveLength(1)
		expect(result.turns[0].status).toBe("interrupted")
	})

	it("correlates timestamp-less tool transactions without exposing private journal items", () => {
		const events = lifecycleTurn("identified-tool", 10, { status: "failed", at: 30 })
		events.splice(1, 0, {
			...events[0],
			eventId: "identified-tool:call",
			sequence: 2,
			occurredAt: 20,
			type: "tool_call_accepted",
			payload: {
				item: {
					type: "tool_call",
					itemId: "call-1",
					toolCallId: "read-1",
					name: "read_file",
					arguments: { private: "journal-only arguments" },
					status: "accepted",
				},
			},
		})
		events[2].sequence = 3
		const result = read(
			[
				{ role: "user", content: "Inspect the repository" },
				{ role: "assistant", content: [{ type: "tool_use", id: "read-1", name: "read_file", input: {} }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: "secret output" }] },
			],
			{},
			events,
		)
		expect(result.turns).toHaveLength(1)
		expect(result.turns[0].status).toBe("failed")
		expect(result.turns[0].items).toContainEqual({ type: "toolResult", id: "read-1", status: "completed" })
		expect(JSON.stringify(result)).not.toContain("journal-only arguments")
		expect(JSON.stringify(result)).not.toContain("secret output")
	})

	it("does not attach inherited fork messages to a newer turn that reuses a tool call ID", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "human", content: "New request", ts: 51 },
			{ role: "assistant", content: [{ type: "tool_use", id: "read-1", name: "read_file", input: {} }], ts: 52 },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: "New result" }], ts: 53 },
		]
		const events = lifecycleTurn("new", 50, { status: "interrupted", at: 60 })
		events.splice(1, 0, {
			...events[0],
			eventId: "new:call",
			sequence: 2,
			occurredAt: 52,
			type: "tool_call_accepted",
			payload: {
				item: {
					type: "tool_call",
					itemId: "call-1",
					toolCallId: "read-1",
					name: "read_file",
					status: "accepted",
				},
			},
		})
		events[2].sequence = 3
		const result = read(history, { turnLimit: 10 }, events)
		expect(result.turns.map((turn) => turn.status)).toEqual(["interrupted", "completed"])
		expect(result.turns[1]).toEqual(read().turns[0])
	})

	it("keeps terminal outcomes after trailing hidden reasoning and excludes unrelated journal identities", () => {
		const history: ApiMessage[] = [
			{ role: "user", input_origin: "human", content: "First request", ts: 1 },
			{ role: "assistant", content: "Working", agentResponseOutcome: { status: "cancelled" }, ts: 2 },
			{ role: "assistant", content: "", type: "reasoning", encrypted_content: "private", ts: 3 },
			{ role: "user", input_origin: "human", content: "Second request", ts: 4 },
			{ role: "assistant", content: "Done", phase: "final_answer", ts: 5 },
		]
		const unrelated = lifecycleTurn("other", 0, { status: "failed", at: 10 }).map((event) => ({
			...event,
			taskId: "other-thread",
		}))
		const result = read(history, { turnLimit: 10 }, unrelated)
		expect(result.turns.map((turn) => turn.status)).toEqual(["completed", "interrupted"])
		expect(JSON.stringify(result)).not.toContain("private")
	})

	it("keeps agent inbox deliveries in their owning turn and excludes hidden reasoning", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "agent", agent_message_id: "inbox-1", content: "Progress report", ts: 45 },
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "private analysis", signature: "signature" }],
				ts: 46,
			},
		]
		const result = read(history)
		expect(result.turns).toHaveLength(1)
		expect(JSON.stringify(result)).toContain("Progress report")
		expect(JSON.stringify(result)).not.toContain("private analysis")
		expect(JSON.stringify(result)).not.toContain("signature")
	})

	it.each(["string", "blocks"])("preserves a legacy %s answer's phase, ID, and text before budgeting", (format) => {
		const answer = "Useful answer detail. ".repeat(220)
		const content: ApiMessage["content"] = format === "string" ? answer : [{ type: "text", text: answer }]
		const result = read([
			{ role: "user", content: "Explain this", ts: 1 },
			{ role: "assistant", content, phase: "partial_answer", ts: 2 },
		])
		const [turn] = result.turns
		expect(turn.items).toContainEqual({
			type: "agentMessage",
			id: `${turn.id}:1`,
			text: answer,
			phase: "partial_answer",
		})
	})

	it("projects saved assistant messages and tool calls in their original order with source phases and IDs", () => {
		const response = createAgentResponse([
			{ type: "text", text: "Checking ", id: "commentary-1", phase: "commentary", outputIndex: 0 },
			{ type: "text", text: "the repository.", id: "commentary-1", phase: "commentary", outputIndex: 0 },
			{ type: "tool_call", id: "read-1", name: "read_file", arguments: { path: "a.ts" } },
			{
				type: "text",
				text: "Here is what I know so far.",
				id: "answer-1",
				phase: "partial_answer",
				outputIndex: 2,
			},
		])
		const history: ApiMessage[] = [
			{ role: "user", content: "Inspect the repository", ts: 1 },
			{
				role: "assistant",
				content: buildCanonicalAssistantHistoryContent(response),
				agentResponseItems: response.items,
				ts: 2,
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: "Output" }], ts: 3 },
		]
		expect(read(history).turns[0].items.slice(1)).toEqual([
			{ type: "agentMessage", id: "commentary-1", text: "Checking the repository.", phase: "commentary" },
			{ type: "toolCall", id: "read-1", name: "read_file", status: "completed" },
			{ type: "agentMessage", id: "answer-1", text: "Here is what I know so far.", phase: "partial_answer" },
			{ type: "toolResult", id: "read-1", status: "completed" },
		])
	})
})

describe("independent thread forks", () => {
	it.each(["canonical", "content only"])("matches only the committed answer in a %s active fork", (format) => {
		const history = phasedHistory()
		if (format === "content only") delete history[1].agentResponseItems
		const ui: AlphaMessage[] = [
			{
				type: "say",
				say: "completion_result",
				text: "The checks passed.",
				ts: 2,
				turn: { runId: "run", turnId: "first", terminalStatus: "completed" },
			},
			{ type: "say", say: "user_feedback", text: "Start more work.", ts: 3 },
		]
		const fork = forkTaskHistory(history, ui, { active: true })
		expect(fork.apiMessages).toEqual(history.slice(0, 2))
		expect(fork.uiMessages).toEqual(ui.slice(0, 1))
	})

	it("requires host completion receipts even when an unfinished turn repeats an earlier final answer", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "human", content: "Continue working", ts: 50 },
			{ role: "assistant", content: "The repository is ready.", phase: "final_answer", ts: 60 },
			{ role: "user", input_origin: "agent", content: "Completion gate requires more work", ts: 70 },
		]
		const ui: AlphaMessage[] = [{ type: "say", say: "completion_result", text: "The repository is ready.", ts: 40 }]
		const snapshot = forkTaskHistory(history, ui, { active: true })
		expect(snapshot.apiMessages).toHaveLength(4)
		expect(JSON.stringify(snapshot)).not.toContain("Continue working")
	})

	it("matches completed Plan presentations without dropping their original provider text", () => {
		const history: ApiMessage[] = [
			{ role: "user", content: "Plan the work", ts: 1 },
			{ role: "assistant", content: "<proposed_plan>\nPlan detail\n</proposed_plan>", ts: 2 },
			{ role: "user", content: "Continue", ts: 3 },
		]
		const ui: AlphaMessage[] = [
			{ type: "say", say: "completion_result", text: "<proposed_plan>Plan detail</proposed_plan>", ts: 2 },
		]
		const snapshot = forkTaskHistory(history, ui, { active: true })
		expect(snapshot.apiMessages).toHaveLength(2)
		expect(snapshot.apiMessages[1].content).toBe(history[1].content)
	})

	it("excludes all unfinished steps even when steering and synthetic continuations add user messages", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "human", content: "Start the next investigation", ts: 50 },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "active-read", name: "read_file", input: {} }],
				ts: 60,
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "active-read", content: "Read evidence" }],
				ts: 70,
			},
			{ role: "user", input_origin: "agent", content: "Continue the active investigation", ts: 80 },
			{ role: "user", input_origin: "human", content: "Also check the second file", ts: 90 },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "fork-active", name: "fork_thread", input: {} }],
				ts: 100,
			},
		]
		const snapshot = forkTaskHistory(
			history,
			[{ type: "say", say: "completion_result", text: "The repository is ready.", ts: 40 }],
			{ active: true },
		)
		expect(snapshot.apiMessages).toHaveLength(4)
		expect(JSON.stringify(snapshot)).not.toContain("active-read")
		expect(JSON.stringify(snapshot)).not.toContain("active investigation")
	})
	it("copies completed history with provider metadata, excluding the entire live turn and source receipts", () => {
		const original: ApiMessage[] = [
			...completedHistory(),
			{ role: "user", input_origin: "human", content: "Fork this conversation", ts: 50 },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "fork-1", name: "fork_thread", input: {} }],
				ts: 60,
			},
		]
		const ui: AlphaMessage[] = [
			{ type: "say", say: "completion_result", text: "The repository is ready.", ts: 39 },
			{ type: "say", say: "user_feedback", text: "Fork this conversation", ts: 49 },
		]
		const snapshot = forkTaskHistory(original, ui, { active: true })
		expect(snapshot.apiMessages).toHaveLength(4)
		expect(snapshot.apiMessages.at(-1)).toMatchObject({ encrypted_content: "opaque-provider-state" })
		expect(snapshot.apiMessages[0]).not.toHaveProperty("queued_message_ids")
		expect(snapshot.uiMessages).toEqual([ui[0]])
		expect(original[0].queued_message_ids).toEqual(["human-1"])
		expect(original).toHaveLength(6)
	})

	it("never persists an unresolved tool call in an inactive or interrupted source", () => {
		const history: ApiMessage[] = [
			...completedHistory(),
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "unfinished", name: "write_file", input: {} }],
				ts: 50,
			},
		]
		const snapshot = forkTaskHistory(history, [], { active: false })
		expect(snapshot.apiMessages).toHaveLength(4)
		expect(JSON.stringify(snapshot)).not.toContain("unfinished")
	})

	it("does not invent inherited history for a first turn that is still running", () => {
		const snapshot = forkTaskHistory([{ role: "user", content: "First turn", ts: 1 }], [], { active: true })
		expect(snapshot).toEqual({ apiMessages: [], uiMessages: [] })
	})

	it("keeps the completed reply and tool receipt when the next turn is running", () => {
		const call = { type: "tool_use", id: "finish", name: "attempt_completion", input: { result: "Done" } } as const
		const history: ApiMessage[] = [
			{ role: "user", content: "Test the parser", ts: 10 },
			{ role: "assistant", content: [call], ts: 20 },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "Accepted" }], ts: 30 },
			{ role: "user", content: "Follow up in the original", ts: 40 },
			{ role: "assistant", content: "Still working", ts: 50 },
		]
		const completedTurn = { runId: "run", turnId: "completed" }
		const ui: AlphaMessage[] = [
			{ type: "say", say: "text", text: "Test the parser", ts: 10 },
			{ type: "say", say: "checkpoint_saved", text: "source-checkpoint", ts: 20 },
			{
				type: "say",
				say: "completion_result",
				text: "Done",
				ts: 31,
				turn: { ...completedTurn, terminalStatus: "completed" },
			},
			{ type: "say", say: "user_feedback", text: "Follow up in the original", ts: 40 },
			{
				type: "say",
				say: "completion_result",
				text: "Still working",
				ts: 51,
				turn: { runId: "run", turnId: "active" },
			},
		]
		const fork = forkTaskHistory(history, ui, { active: true })
		expect(fork.apiMessages).toEqual(history.slice(0, 3))
		expect(fork.uiMessages).toEqual([ui[0], ui[2]])
	})
})

const persistedToolFormats = [
	{
		name: "legacy call",
		call: { type: "tool_call", tool_call_id: "read-1", name: "read_file", arguments: {} },
		result: { type: "tool_result", tool_use_id: "read-1", content: "Read evidence" },
	},
	{
		name: "legacy result",
		call: { type: "tool_use", id: "read-1", name: "read_file", input: {} },
		result: { type: "tool_result", tool_call_id: "read-1", content: "Read evidence" },
	},
	{
		name: "empty canonical aliases",
		call: { type: "tool_call", id: "", tool_call_id: "read-1", name: "read_file", arguments: {} },
		result: { type: "tool_result", tool_use_id: "", tool_call_id: "read-1", content: "Read evidence" },
	},
	{
		name: "matching aliases",
		call: { type: "tool_call", id: "read-1", tool_call_id: "read-1", name: "read_file", arguments: {} },
		result: { type: "tool_result", tool_use_id: "read-1", tool_call_id: "read-1", content: "Read evidence" },
	},
] as const

/** Historical blocks are accepted by the persisted protocol but absent from the current provider SDK types. */
function persistedHistory(value: unknown): ApiMessage[] {
	expect(invalidPersistedApiMessages(value)).toBeUndefined()
	return value as ApiMessage[]
}

describe("persisted thread tool aliases", () => {
	it.each(persistedToolFormats)("projects $name without changing the source history", ({ call, result }) => {
		const history = persistedHistory([
			{ role: "user", content: "Inspect the repository" },
			{ role: "assistant", content: [call] },
			{ role: "user", content: [result] },
		])
		const before = JSON.stringify(history)
		expect(read(history, { includeOutputs: true }).turns[0].items).toEqual([
			expect.objectContaining({ type: "userMessage" }),
			{ type: "toolCall", id: "read-1", name: "read_file", status: "completed" },
			{ type: "toolResult", id: "read-1", status: "completed", text: "Read evidence" },
		])
		expect(JSON.stringify(history)).toBe(before)
	})

	it.each(persistedToolFormats)("retains a completed $name pair when forking", ({ call, result }) => {
		const history = persistedHistory([
			{ role: "user", content: "Inspect the repository" },
			{ role: "assistant", content: [call] },
			{ role: "user", content: [result] },
			{ role: "assistant", content: "Repository inspected.", phase: "final_answer" },
		])
		const before = JSON.stringify(history)
		const fork = forkTaskHistory(history, [], { active: false })
		expect(JSON.stringify(fork.apiMessages)).toBe(before)
		expect(JSON.stringify(history)).toBe(before)
		expect(fork.apiMessages[1]).not.toBe(history[1])
	})

	it.each(persistedToolFormats)("excludes an unresolved $name call from inactive forks", ({ call }) => {
		const history = persistedHistory([
			{ role: "user", content: "Inspect the repository" },
			{ role: "assistant", content: [call] },
		])
		const before = JSON.stringify(history)
		expect(forkTaskHistory(history, [], { active: false }).apiMessages).toEqual([history[0]])
		expect(JSON.stringify(history)).toBe(before)
	})

	it("keeps tool-bearing legacy assistant text and subsequent steering within the unfinished turn", () => {
		const history = persistedHistory([
			{ role: "user", content: "Inspect the repository" },
			{
				role: "assistant",
				content: [{ type: "text", text: "Checking the repository." }, persistedToolFormats[0].call],
				phase: "final_answer",
			},
			{ role: "user", content: "Also check the second file" },
		])
		expect(read(history, { turnLimit: 10 }).turns).toHaveLength(1)
	})

	it.each(["call", "result"] as const)("correlates a timestamp-less legacy %s with its lifecycle turn", (kind) => {
		const events: AgentLifecycleEvent[] = [
			...lifecycleTurn("first", 10, { status: "interrupted", at: 19 }),
			{
				version: 1,
				taskId: "peer-1",
				runId: "run:first",
				turnId: "first",
				eventId: "first:call",
				sequence: 3,
				occurredAt: 11,
				type: "tool_call_accepted",
				payload: {
					item: {
						type: "tool_call",
						itemId: "call:read-1",
						toolCallId: "read-1",
						name: "read_file",
						arguments: {},
						status: "accepted",
					},
				},
			},
			...lifecycleTurn("second", 20, { status: "completed", at: 29 }),
		]
		const history = persistedHistory([
			{
				role: kind === "call" ? "assistant" : "user",
				content: [kind === "call" ? persistedToolFormats[0].call : persistedToolFormats[1].result],
			},
			{ role: "user", content: "Second request", ts: 21 },
			{ role: "assistant", content: "Second request done", ts: 22 },
		])
		const all = read(history, { turnLimit: 10 }, events)
		expect(all.turns.map((turn) => turn.status)).toEqual(["completed", "interrupted"])
		const first = read([{ role: "user", content: "First request", ts: 12 }], {}, events).turns[0]
		expect(all.turns[1].id).toBe(first.id)
	})
})
