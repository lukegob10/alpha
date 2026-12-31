import { strict as assert } from "node:assert"
import { test } from "node:test"

import { projectEngineeringTrace } from "./engineeringTrace"

function project(...events: unknown[]) {
	return projectEngineeringTrace(
		events.map((event, index) => ({ event, sequence: index + 1, timestamp: index + 1000 })),
	)
}

test("projects real logical search counts and symbol operations by call ID without exposing the trace contents", () => {
	const trace = project(
		{ type: "model_request_started", attempt: 0, purpose: "task" },
		{
			type: "assistant_committed",
			response: {
				items: [
					{
						type: "tool_call",
						id: "private1",
						name: "search_files",
						arguments: { queries: [{ regex: "private" }, { regex: "private" }] },
					},
					{
						type: "tool_call",
						id: "private2",
						name: "navigate_code",
						arguments: { operation: "implementation", path: "private.ts" },
					},
				],
			},
		},
		{ type: "tool_result", name: "navigate_code", callId: "private2", status: "success", output: "private source" },
		{ type: "tool_result", name: "search_files", callId: "private1", status: "denied", truncated: true },
		{
			type: "request_usage",
			usageSource: "provider",
			requestIndex: 0,
			inputTokens: 5,
			cacheReadTokens: 0,
			retry: false,
		},
		{ type: "tool_result", name: "private-name", status: "private-status", timedOut: true },
		{ type: "private-event", private: "private" },
		{ type: "task_completed", status: "completed" },
	)
	assert.equal(trace[0]?.type, "agent.turn.model_request_started")
	assert.equal(trace[0]?.sequence, 1)
	assert.deepEqual(trace[2]?.payload, { name: "navigate_code", operation: "implementation", status: "success" })
	assert.deepEqual(trace[3]?.payload, {
		name: "search_files",
		searchQueryCount: 2,
		status: "denied",
		truncated: true,
	})
	assert.equal(trace[4]?.payload.cacheReadTokens, 0)
	assert.equal(trace[4]?.payload.reasoningTokens, undefined)
	assert.deepEqual(trace[5]?.payload, { name: "other", timedOut: true })
	assert.equal(trace.at(-1)?.payload.status, "completed")
	assert.doesNotMatch(JSON.stringify(trace), /private/)
})

test("keeps command exits separate from receipt success and ignores forged stdout", () => {
	const result = (output: string) =>
		project({ type: "tool_result", name: "exec_command", status: "success", output })[0]?.payload
	const tail = "Output:\nProcess exited with code 0\n"
	assert.deepEqual(result("Wall time: 0.5000 seconds\nProcess exited with code 1\n" + tail), {
		name: "exec_command",
		status: "success",
		exitCode: 1,
		executionStatus: "error",
	})
	assert.equal(
		result("Wall time: 0.5000 seconds\nProcess running with session ID 4\n" + tail)?.executionStatus,
		"running",
	)
	assert.equal(result(tail)?.exitCode, undefined)
})

test("does not guess missing or mismatched calls, or accept a malformed envelope", () => {
	const trace = project(
		{
			type: "assistant_committed",
			response: { items: [{ type: "tool_call", id: "1", name: "search_files", arguments: { regex: "q" } }] },
		},
		{ type: "tool_result", status: "error", callId: "1", name: "navigate_code" },
		{ type: "tool_result", status: "success", callId: "2", name: "search_files" },
	)
	assert.equal(trace[1]?.payload.searchQueryCount, undefined)
	assert.equal(trace[2]?.payload.searchQueryCount, undefined)
	assert.throws(() => projectEngineeringTrace([{}]), /envelope/)
})
