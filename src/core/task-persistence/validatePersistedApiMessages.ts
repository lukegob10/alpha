import {
	nativeCompactionCheckpointSchema,
	snapshotGeminiResponse,
	snapshotVscodeLmThinking,
	taskGoalUsageReceiptsSchema,
} from "@alpha-code/types"

import { getToolCallId, getToolResultId, ToolHistoryError } from "../../utils/tool-id"
import { isLifecycleHookTarget } from "../agent/LifecycleHookTargets"
import type { CompletionHookPromptProvenance } from "../agent/CompletionHooks"
import { providerStateScopeSchema } from "./providerStateScope"
import { MAX_SAMPLED_AGENT_MAIL_IDS } from "./agentMailSampling"

/**
 * Validate the stable provider-history protocol without discarding open-ended
 * provider metadata. Incomplete tool transactions remain valid here: recovery
 * owns pairing after the transcript has been loaded.
 */
export function invalidPersistedApiMessages(value: unknown): string | undefined {
	if (!Array.isArray(value)) return "history must be an array"
	for (const [messageIndex, candidate] of value.entries()) {
		const location = `message ${messageIndex}`
		if (!isRecord(candidate)) return `${location} must be an object`
		if (
			candidate.provider_state_replay_disabled !== undefined &&
			(candidate.provider_state_replay_disabled !== true ||
				(candidate.role !== undefined && candidate.role !== "assistant") ||
				(candidate.role === undefined && candidate.type !== "reasoning"))
		) {
			return `${location} has invalid provider state replay policy`
		}
		if (
			candidate.provider_state_scope !== undefined &&
			((candidate.role !== undefined && candidate.role !== "assistant") ||
				!providerStateScopeSchema.safeParse(candidate.provider_state_scope).success)
		) {
			return `${location} has invalid provider state scope`
		}
		if (
			candidate.input_origin !== undefined &&
			candidate.input_origin !== "human" &&
			candidate.input_origin !== "agent"
		) {
			return `${location} has invalid input provenance`
		}
		if (
			candidate.queued_message_ids !== undefined &&
			(!Array.isArray(candidate.queued_message_ids) ||
				candidate.queued_message_ids.length > 100 ||
				candidate.queued_message_ids.some((id) => !hasNonemptyId(id) || id.length > 256))
		) {
			return `${location} has invalid queued input receipts`
		}
		if ("hook_prompt" in candidate && !isHookPromptProvenance(candidate.hook_prompt)) {
			return `${location} has invalid hook prompt provenance`
		}
		if (
			candidate.sampled_agent_message_ids !== undefined &&
			(candidate.role !== "assistant" ||
				!Array.isArray(candidate.sampled_agent_message_ids) ||
				candidate.sampled_agent_message_ids.length > MAX_SAMPLED_AGENT_MAIL_IDS ||
				candidate.sampled_agent_message_ids.some((id) => !hasNonemptyId(id) || id.length > 256))
		) {
			return `${location} has invalid agent mail sampling receipts`
		}
		if (
			candidate.goal_usage_receipts !== undefined &&
			(candidate.role !== "assistant" ||
				!taskGoalUsageReceiptsSchema.safeParse(candidate.goal_usage_receipts).success)
		) {
			return `${location} has invalid goal usage receipts`
		}
		if (
			candidate.condenseCopyParent !== undefined &&
			(candidate.role !== "user" || !hasNonemptyId(candidate.condenseCopyParent))
		) {
			return `${location} has invalid carried user copy provenance`
		}
		if (candidate.reasoning_details !== undefined && !Array.isArray(candidate.reasoning_details)) {
			return `${location} has invalid reasoning details`
		}
		if (candidate.reasoning_content !== undefined && typeof candidate.reasoning_content !== "string") {
			return `${location} has invalid reasoning content`
		}
		if (candidate.agentResponseItems !== undefined && !hasReplayableResponseItems(candidate.agentResponseItems)) {
			return `${location} has invalid agent response items`
		}
		if (candidate.native_compaction !== undefined) {
			const checkpoint = nativeCompactionCheckpointSchema.safeParse(candidate.native_compaction)
			if (
				!checkpoint.success ||
				candidate.role !== "assistant" ||
				candidate.isSummary !== true ||
				!hasNonemptyId(candidate.condenseId) ||
				!isRecord(candidate.provider_state_scope) ||
				candidate.provider_state_scope.provider !== checkpoint.data.provider ||
				candidate.provider_state_scope.modelId !== checkpoint.data.modelId
			) {
				return `${location} has invalid native compaction state`
			}
		}
		if (candidate.type === "reasoning") {
			const problem = invalidReasoningRecord(candidate, true)
			if (problem) return `${location} ${problem}`
			if (candidate.role === undefined) continue
		}
		if (candidate.role !== "user" && candidate.role !== "assistant") return `${location} has an invalid role`
		if (typeof candidate.content === "string") continue
		if (!Array.isArray(candidate.content)) return `${location} has invalid content`
		for (const [blockIndex, block] of candidate.content.entries()) {
			const blockLocation = `${location} block ${blockIndex}`
			if (!isTypedContentBlock(block)) return `${blockLocation} must be a typed object`
			try {
				getToolCallId(block)
				getToolResultId(block)
			} catch (error) {
				if (error instanceof ToolHistoryError) return `${blockLocation} has conflicting tool IDs`
				throw error
			}
			switch (block.type) {
				case "vscode_lm_thinking":
					if (candidate.role !== "assistant" || !snapshotVscodeLmThinking(block)) {
						return `${blockLocation} has invalid VS Code thinking`
					}
					break
				case "text":
				case "image": {
					const problem = invalidTextOrImageBlock(block)
					if (problem) return `${blockLocation} ${problem}`
					break
				}
				case "reasoning": {
					const problem = invalidReasoningRecord(block, false)
					if (problem) return `${blockLocation} ${problem}`
					break
				}
				case "thinking":
					if (typeof block.thinking !== "string") return `${blockLocation} has invalid thinking text`
					if (!hasNonemptyId(block.signature)) return `${blockLocation} has an invalid thinking signature`
					break
				case "redacted_thinking":
					if (typeof block.data !== "string") return `${blockLocation} has invalid redacted thinking`
					break
				case "thoughtSignature":
					if (!hasNonemptyId(block.thoughtSignature))
						return `${blockLocation} has an invalid thought signature`
					break
				case "gemini_response":
					if (candidate.role !== "assistant" || !snapshotGeminiResponse(block.geminiResponse)) {
						return `${blockLocation} has invalid Gemini response state`
					}
					break
				case "tool_use":
					if (typeof block.id !== "string" || block.id.length === 0)
						return `${blockLocation} has an invalid tool ID`
					if (typeof block.name !== "string" || block.name.length === 0) {
						return `${blockLocation} has an invalid tool name`
					}
					// Freeform provider tools may persist a string instead of JSON arguments.
					if (!("input" in block)) return `${blockLocation} has missing tool input`
					break
				case "tool_result":
					if (!hasNonemptyId(block.tool_use_id) && !hasNonemptyId(block.tool_call_id)) {
						return `${blockLocation} has an invalid tool result ID`
					}
					if (
						block.content !== undefined &&
						block.content !== null &&
						typeof block.content !== "string" &&
						!Array.isArray(block.content)
					) {
						return `${blockLocation} has invalid tool result content`
					}
					if (Array.isArray(block.content)) {
						for (const [partIndex, part] of block.content.entries()) {
							const problem = isTypedContentBlock(part)
								? invalidTextOrImageBlock(part)
								: "must be a typed object"
							if (problem) return `${blockLocation} tool result part ${partIndex} ${problem}`
						}
					}
					break
				case "tool_call":
					if (!hasNonemptyId(block.id) && !hasNonemptyId(block.tool_call_id)) {
						return `${blockLocation} has an invalid tool call ID`
					}
					break
			}
		}
	}
	return undefined
}

function isTypedContentBlock(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && hasNonemptyId(value.type)
}

/** Thread history and mail recovery read these strings directly. Preserve unfamiliar item variants. */
function hasReplayableResponseItems(value: unknown): boolean {
	if (!Array.isArray(value)) return false
	for (const item of value) {
		if (!isTypedContentBlock(item)) return false
		if ((item.type === "text" || item.type === "reasoning") && typeof item.text !== "string") return false
		if (item.type === "tool_call" && (typeof item.id !== "string" || typeof item.name !== "string")) return false
		if (item.type === "reasoning") {
			for (const field of ["signature", "encryptedContent", "redactedData"]) {
				if (item[field] !== undefined && typeof item[field] !== "string") return false
			}
		}
	}
	return true
}

function invalidTextOrImageBlock(block: Record<string, unknown>): string | undefined {
	if (block.type === "text" && typeof block.text !== "string") return "has invalid text"
	if (block.type !== "image") return undefined
	const source = block.source
	if (
		!isRecord(source) ||
		!hasNonemptyId(source.type) ||
		(source.type === "base64" && (typeof source.data !== "string" || !hasNonemptyId(source.media_type))) ||
		(source.type === "url" && !hasNonemptyId(source.url))
	) {
		return "has invalid image source"
	}
	return undefined
}

/** Known continuity fields must be replayable; provider-specific extra fields remain opaque. */
function invalidReasoningRecord(value: Record<string, unknown>, requireEncrypted: boolean): string | undefined {
	if ((requireEncrypted || value.encrypted_content !== undefined) && !hasNonemptyId(value.encrypted_content)) {
		return "must contain encrypted reasoning"
	}
	if (value.text !== undefined && typeof value.text !== "string") return "has invalid reasoning text"
	if (!requireEncrypted && value.text === undefined && value.encrypted_content === undefined) {
		return "must contain reasoning text or encrypted reasoning"
	}
	if (value.id !== undefined && typeof value.id !== "string") return "has an invalid reasoning ID"
	if (value.summary !== undefined && !Array.isArray(value.summary)) return "has an invalid reasoning summary"
	if (value.signature !== undefined && typeof value.signature !== "string")
		return "has an invalid reasoning signature"
	return undefined
}

export function isHookPromptProvenance(value: unknown): value is CompletionHookPromptProvenance {
	if (!isRecord(value) || !isLifecycleHookTarget(value.event)) return false
	if (!Array.isArray(value.fragments) || value.fragments.length === 0) return false
	return value.fragments.every(
		(fragment) =>
			isRecord(fragment) &&
			hasNonemptyId(fragment.hook_run_id) &&
			typeof fragment.text === "string" &&
			fragment.text.trim().length > 0,
	)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasNonemptyId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0
}
