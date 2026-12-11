import type { AgentLifecycleStatus, AgentMailboxEntry } from "@alpha-code/types"
import type Anthropic from "@anthropic-ai/sdk"
import { isDeepStrictEqual } from "util"

import { getToolCallId, getToolResultId, sanitizeToolUseId } from "../../utils/tool-id"
import type { ApiMessage } from "./apiMessages"
import { hasAgentMailSamplingEvidence } from "./agentMailSampling"

/** Completed and errored turns report to the parent; resumable interruption and cancellation do not. */
export const AGENT_RESULT_NOTIFICATION_STATUSES: readonly AgentLifecycleStatus[] = [
	"completed",
	"failed",
	"blocked",
	"timed_out",
]

export function isAgentResultNotification(entry: AgentMailboxEntry): boolean {
	return (
		entry.kind === "result" && AGENT_RESULT_NOTIFICATION_STATUSES.some((status) => entry.payload?.status === status)
	)
}

/** Stable model-facing envelope shared by automatic delivery and native wait receipts. */
export function serializeAgentNotification(entry: AgentMailboxEntry): string {
	return JSON.stringify({
		source: "managed_agent_notification",
		eventId: entry.eventId,
		sequence: entry.sequence,
		createdAt: entry.createdAt,
		senderTaskId: entry.senderTaskId,
		senderPath: entry.senderPath,
		recipientTaskId: entry.recipientTaskId,
		recipientPath: entry.recipientPath,
		kind: entry.kind,
		name: entry.name,
		payload: entry.payload,
	})
}

function waitClaimIds(block: Anthropic.ToolResultBlockParam): string[] {
	if (block.is_error) return []
	const texts =
		typeof block.content === "string"
			? [block.content]
			: (block.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : []))
	return texts.flatMap((text) => {
		try {
			const receipt = JSON.parse(text) as { source?: unknown; claimId?: unknown } | null
			return receipt?.source === "managed_agent_mailbox" && typeof receipt.claimId === "string" && receipt.claimId
				? [receipt.claimId]
				: []
		} catch {
			return []
		}
	})
}

/** Give verified wait deliveries the same durable sampling identity as automatic mail. */
export function separateWaitAgentNotifications(
	message: ApiMessage,
	entriesForReceipt: (toolCallId: string, claimId: string) => readonly AgentMailboxEntry[] | undefined,
	present: (text: string) => string,
): ApiMessage[] {
	if (message.role !== "user" || !Array.isArray(message.content)) return [message]
	const expected = new Map<string, string>()
	for (const block of message.content) {
		if (block.type !== "tool_result") continue
		const callId = getToolResultId(block)
		if (!callId) continue
		for (const claimId of waitClaimIds(block)) {
			for (const entry of entriesForReceipt(sanitizeToolUseId(callId), claimId) ?? []) {
				expected.set(present(serializeAgentNotification(entry)), entry.eventId)
			}
		}
	}
	if (!expected.size) return [message]
	const content = message.content
	const receiptContent: typeof content = []
	const records: ApiMessage[] = [{ ...message, content: receiptContent }]
	let ordinary = receiptContent
	for (const block of content) {
		const eventId = block.type === "text" ? expected.get(block.text) : undefined
		if (eventId && block.type === "text") {
			expected.delete(block.text)
			records.push({
				role: "user",
				input_origin: "agent",
				agent_message_id: eventId,
				content: [block],
				ts: message.ts,
			})
			ordinary = []
		} else if (block.type === "tool_result") {
			receiptContent.push(block)
		} else {
			if (!ordinary.length && ordinary !== receiptContent) {
				records.push({ role: "user", input_origin: message.input_origin, content: ordinary, ts: message.ts })
			}
			ordinary.push(block)
		}
	}
	return records.length > 1 ? records : [message]
}

function hasSuccessfulInference(message: ApiMessage): boolean {
	if (message.agentResponseOutcome && message.agentResponseOutcome.status !== "completed") return false
	const items = message.agentResponseItems
	if (items) return !items.some((item) => item.type === "error") && hasAgentMailSamplingEvidence(items)
	if (typeof message.content === "string") return !!message.content.trim()
	return message.content.some((block) => {
		if (block.type === "text") return !!block.text.trim()
		if (block.type === "thinking") return !!(block.thinking.trim() || block.signature?.trim())
		return !!getToolCallId(block)
	})
}

/** Cold migration only revisits wait output that could still be awaiting its first inference. */
export async function recoverLegacyWaitAgentNotifications(
	history: ApiMessage[],
	lookup: () => Promise<(claimId: string) => readonly AgentMailboxEntry[]>,
	present: (text: string) => string,
): Promise<ApiMessage[]> {
	let end = history.length
	let getClaim: Awaited<ReturnType<typeof lookup>> | undefined
	let recovered = history
	for (let index = end - 1; index >= 0; index--) {
		const message = history[index]!
		if (message.isSummary || message.isTruncationMarker) break
		if (message.role !== "assistant") continue
		const waitCalls = new Set(
			Array.isArray(message.content)
				? message.content.flatMap((block) => {
						const id = getToolCallId(block)
						return id && "name" in block && block.name === "wait_agent" ? [sanitizeToolUseId(id)] : []
					})
				: [],
		)
		if (waitCalls.size) {
			for (let resultIndex = end - 1; resultIndex > index; resultIndex--) {
				const result = history[resultIndex]!
				if (
					!Array.isArray(result.content) ||
					!result.content.some((block) => block.type === "tool_result") ||
					!result.content.some(
						(block) =>
							block.type === "text" && block.text.startsWith('{"source":"managed_agent_notification"'),
					)
				)
					continue
				const entriesForClaim = (getClaim ??= await lookup())
				const records = separateWaitAgentNotifications(
					result,
					(callId, claimId) => (waitCalls.has(callId) ? entriesForClaim(claimId) : undefined),
					present,
				)
				if (records.length > 1) {
					if (recovered === history) recovered = [...history]
					recovered.splice(resultIndex, 1, ...records)
				}
			}
		}
		if (hasSuccessfulInference(message)) break
		end = index
	}
	return recovered
}

/** Body text alone is not a receipt: legacy wait delivery also needs its successful native tool result. */
export function getPersistedAgentNotificationIds(
	history: readonly ApiMessage[],
	expectedEntries: readonly AgentMailboxEntry[] = [],
	present: (text: string) => string = (text) => text,
): Set<string> {
	const eventIds = new Set<string>()
	const waitCallIds = new Set<string>()
	const expectedById = new Map(
		expectedEntries.map((entry) => [
			entry.eventId,
			JSON.parse(present(serializeAgentNotification(entry))) as unknown,
		]),
	)
	for (const message of history) {
		if (message.role === "user" && message.input_origin === "agent" && message.agent_message_id)
			eventIds.add(message.agent_message_id)
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue
		for (const block of message.content) {
			const callId = getToolCallId(block)
			if (callId !== undefined && "name" in block && block.name === "wait_agent") {
				waitCallIds.add(sanitizeToolUseId(callId))
			}
		}
	}
	for (const message of history) {
		if (message.role !== "user" || !Array.isArray(message.content)) continue
		const hasReceipt = message.content.some((block) => {
			const resultId = getToolResultId(block)
			if (
				block.type !== "tool_result" ||
				block.is_error ||
				resultId === undefined ||
				!waitCallIds.has(sanitizeToolUseId(resultId))
			)
				return false
			return waitClaimIds(block).length > 0
		})
		if (!hasReceipt) continue
		for (const block of message.content) {
			if (block.type !== "text") continue
			try {
				const notification = JSON.parse(block.text) as Record<string, unknown>
				if (notification.source !== "managed_agent_notification" || typeof notification.eventId !== "string")
					continue
				const expected = expectedById.get(notification.eventId)
				if (!expected) continue
				// The receipt must identify the actual claimed input, not coincidental JSON prose.
				if (isDeepStrictEqual(notification, expected)) eventIds.add(notification.eventId)
			} catch {
				// Ordinary tool input is not a delivery receipt.
			}
		}
	}
	return eventIds
}
