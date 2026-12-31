import { toolNames } from "@alpha-code/types"

const knownTools = new Set<string>(toolNames)
const eventTypes = new Set([
	"model_request_started",
	"model_request_failed",
	"request_usage",
	"retry",
	"assistant_committed",
	"tool_result",
	"verification_result",
	"tool_batch_finished",
	"approval_result",
	"compaction_completed",
	"task_completed",
	"task_incomplete",
	"task_failed",
	"turn_completed",
	"turn_incomplete",
	"turn_failed",
	"cancelled",
])
const closedFields = {
	status: ["completed", "failed", "aborted", "error", "success", "denied", "cancelled", "incomplete"],
	decision: ["approved", "denied", "cancelled"],
	commandCategory: ["test", "build", "lint", "typecheck"],
	usageSource: ["provider", "estimate", "unknown"],
	purpose: ["task", "reasoning-summary"],
	executionStatus: ["running", "success", "error", "cancelled", "denied"],
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function callDetails(item: Record<string, unknown>) {
	const args = record(item.arguments)
	if (args && item.name === "search_files") {
		if (Array.isArray(args.queries) && args.queries.length >= 1 && args.queries.length <= 8) {
			return { searchQueryCount: args.queries.length }
		}
		if (args.queries == null && typeof args.regex === "string") return { searchQueryCount: 1 }
	}
	if (
		args &&
		item.name === "navigate_code" &&
		typeof args.operation === "string" &&
		[
			"definition",
			"references",
			"workspace_symbols",
			"document_symbols",
			"implementation",
			"incoming_calls",
		].includes(args.operation)
	) {
		return { operation: args.operation }
	}
	return {}
}

function commandOutcome(value: unknown) {
	// Only the native receipt header is authoritative. A process can print a forged exit code after Output.
	if (typeof value !== "string") return {}
	const header =
		/^(?:Chunk ID: [^\r\n]+\r?\n)?Wall time: \d+\.\d{4} seconds\r?\n(?:Process exited with code (-?\d+)|Process running with session ID [1-9]\d*)\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n/.exec(
			value,
		)
	if (!header) return {}
	if (!header[1]) return { executionStatus: "running" }
	const exitCode = Number(header[1])
	return Number.isSafeInteger(exitCode) ? { exitCode, executionStatus: exitCode === 0 ? "success" : "error" } : {}
}

/** Keep the persisted sequence. Join calls in memory only, without exporting IDs, prompts, commands, or file contents. */
export function projectEngineeringTrace(rows: unknown[]) {
	const calls = new Map<string, { name: string; details: ReturnType<typeof callDetails> }>()
	return rows.map((raw) => {
		const row = record(raw)
		const event = record(row?.event)
		if (
			!row ||
			!event ||
			typeof row.sequence !== "number" ||
			!Number.isSafeInteger(row.sequence) ||
			typeof row.timestamp !== "number" ||
			!Number.isSafeInteger(row.timestamp) ||
			typeof event.type !== "string"
		) {
			throw new Error("Invalid engineering event envelope")
		}
		const type = eventTypes.has(event.type) ? event.type : "other"
		const payload: Record<string, unknown> = {}
		for (const [key, values] of Object.entries(closedFields)) {
			const value = event[key]
			if (typeof value === "string" && values.includes(value)) payload[key] = value
		}
		for (const key of [
			"attempt",
			"requestIndex",
			"inputTokens",
			"outputTokens",
			"cacheReadTokens",
			"cacheWriteTokens",
			"reasoningTokens",
			"exitCode",
			"durationMs",
			"batchSize",
			"parallelToolCount",
			"toolCallCount",
		]) {
			if (Number.isSafeInteger(event[key])) payload[key] = event[key]
		}
		for (const key of ["retry", "truncated", "lateCollection", "timedOut"]) {
			if (typeof event[key] === "boolean") payload[key] = event[key]
		}
		if (type === "assistant_committed") {
			const items = record(event.response)?.items
			if (Array.isArray(items)) {
				for (const candidate of items) {
					const item = record(candidate)
					if (item?.type === "tool_call" && typeof item.id === "string" && typeof item.name === "string") {
						calls.set(item.id, { name: item.name, details: callDetails(item) })
					}
				}
			}
		}
		if (type === "tool_result" || type === "verification_result") {
			const name = event.name ?? event.toolName
			payload.name = typeof name === "string" && knownTools.has(name) ? name : "other"
			if (typeof event.callId === "string") {
				const call = calls.get(event.callId)
				if (call && call.name === name) Object.assign(payload, call.details)
				calls.delete(event.callId)
			}
			if (name === "exec_command" || name === "write_stdin") Object.assign(payload, commandOutcome(event.output))
		}
		return {
			sequence: row.sequence,
			timestamp: new Date(row.timestamp).toISOString(),
			type: "agent.turn." + type,
			payload,
		}
	})
}
