import * as path from "path"
import * as fs from "fs/promises"
import crypto from "crypto"

import { Anthropic } from "@anthropic-ai/sdk"
import type { NativeCompactionCheckpoint, TaskGoalUsageReceipt } from "@alpha-code/types"

import { fileExistsAtPath } from "../../utils/fs"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { getTaskDirectoryPath } from "../../utils/storage"
import type { CompletionHookPromptProvenance } from "../agent/CompletionHooks"
import type { AgentResponseItem, AgentResponseOutcome } from "../agent/AgentResponse"
import type { AssistantMessagePhase } from "@alpha-code/types"
import { atomicWriteText, withFileLock } from "./atomicWrite"
import { invalidPersistedApiMessages } from "./validatePersistedApiMessages"
import type { ProviderStateScope } from "./providerStateScope"
import {
	assertAuthoritativeTranscriptMissing,
	assertAuthoritativeTranscriptReplacementAllowed,
	assertAuthoritativeTranscriptPreimage,
	ProviderTranscriptStoreError,
	serializeProviderTranscript,
	withLegacyTranscriptMigration,
} from "./ProviderTranscriptStore"

/** Receipt for the exact canonical bytes written by the authoritative writer. */
export interface ApiMessagesCommitReceipt {
	taskId: string
	filePath: string
	digest: string
	byteLength: number
	commitId: string
}

/** Raw bytes observed by this owner, or an explicit initial absence. */
export type ApiMessagesWritePrecondition = { missing: true } | { digest: string; byteLength: number }

export type ApiMessage = Anthropic.MessageParam & {
	/** Host-authored provenance; provider role alone does not establish human intent. */
	input_origin?: "human" | "agent"
	/** Accepted human queue entries durably incorporated into this user/tool-input boundary. */
	queued_message_ids?: string[]
	/** Host receipt for agent inbox delivery; never human approval or a provider response ID. */
	agent_message_id?: string
	/** Host checkpoint: mail in a captured regular inference that produced this successful response. */
	sampled_agent_message_ids?: string[]
	/** Host-owned source of a hook continuation; retained in the canonical transcript across reload. */
	hook_prompt?: CompletionHookPromptProvenance
	/** Goal usage persisted before charging its owner; replay closes a crash between the two writes. */
	goal_usage_receipts?: TaskGoalUsageReceipt[]
	ts?: number
	isSummary?: boolean
	/** Canonical native window; original messages remain archived for rewind or route fallback. */
	native_compaction?: NativeCompactionCheckpoint
	/** Legacy response receipt (or standalone reasoning ID); never an assistant output-message ID. */
	id?: string
	/** Optional original assistant message identity for a single-message envelope. */
	messageId?: string
	/** Original assistant message classification; absent for legacy or unsupported providers. */
	phase?: AssistantMessagePhase
	/** Ordered canonical response evidence retained across persistence and context projection. */
	agentResponseItems?: AgentResponseItem[]
	agentResponseOutcome?: AgentResponseOutcome
	/** Producing provider/model for new opaque replay state; absent on legacy transcripts. */
	provider_state_scope?: ProviderStateScope
	/** Host-owned durable replay revocation after an explicit provider/profile boundary. */
	provider_state_replay_disabled?: true
	// For reasoning items stored in API history
	type?: "reasoning"
	summary?: any[]
	encrypted_content?: string
	text?: string
	// For OpenRouter reasoning_details array format (used by Gemini 3, etc.)
	reasoning_details?: any[]
	// For DeepSeek/Z.ai interleaved thinking: reasoning_content that must be preserved during tool call sequences
	// See: https://api-docs.deepseek.com/guides/thinking_mode#tool-calls
	reasoning_content?: string
	// For non-destructive condense: unique identifier for summary messages
	condenseId?: string
	// For non-destructive condense: points to the condenseId of the summary that replaces this message
	// Messages with condenseParent are filtered out when sending to API if the summary exists
	condenseParent?: string
	/** Owning summary or sliding-window marker for a carried copy; rewind removes it with its owner. */
	condenseCopyParent?: string
	// For non-destructive truncation: unique identifier for truncation marker messages
	truncationId?: string
	// For non-destructive truncation: points to the truncationId of the marker that hides this message
	// Messages with truncationParent are filtered out when sending to API if the marker exists
	truncationParent?: string
	// Identifies a message as a truncation boundary marker
	isTruncationMarker?: boolean
}

export async function readApiMessages({
	taskId,
	globalStoragePath,
	onRead,
}: {
	taskId: string
	globalStoragePath: string
	onRead?: (precondition: ApiMessagesWritePrecondition) => void
}): Promise<ApiMessage[]> {
	const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
	const filePath = path.join(taskDir, GlobalFileNames.apiConversationHistory)

	if (await fileExistsAtPath(filePath)) {
		const fileContent = await fs.readFile(filePath)
		const messages = parseHistory(fileContent, taskId, "Invalid API conversation history JSON")
		onRead?.(preconditionForBytes(fileContent))
		return messages
	}

	return withLegacyTranscriptMigration(filePath, taskId, async (existingAuthority) => {
		if (existingAuthority !== undefined) {
			onRead?.(existingAuthority.precondition)
			return existingAuthority.messages
		}

		const oldPath = path.join(taskDir, "claude_messages.json")
		let fallbackContents: string
		try {
			fallbackContents = await fs.readFile(oldPath, "utf8")
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
				onRead?.({ missing: true })
				return []
			}
			throw new ProviderTranscriptStoreError("read_failed", "Unable to read legacy transcript", taskId, { cause })
		}

		const messages = parseHistory(fallbackContents, taskId, "Invalid legacy API conversation history JSON")
		let migratedPrecondition: ApiMessagesWritePrecondition = { missing: true }
		try {
			// Commit the replacement before removing the fallback. resumeTaskFromHistory
			// reads twice, so deleting the only durable copy here loses the task.
			const receipt = await writeApiMessages({
				messages,
				taskId,
				globalStoragePath,
				onlyIfMissing: true,
			})
			migratedPrecondition = { digest: receipt.digest, byteLength: receipt.byteLength }
			await fs.unlink(oldPath)
		} catch (error) {
			// An admission conflict is not permission to serve an obsolete prefix.
			if (error instanceof ProviderTranscriptStoreError) throw error
			// Keep serving the parsed fallback and retain whichever durable copy
			// remains. A later read can safely retry the idempotent migration.
			console.warn(
				`[readApiMessages] Failed to migrate OLD API conversation history file. TaskId: ${taskId}, Old path: ${oldPath}, New path: ${filePath}, Error: ${error}`,
			)
		}

		onRead?.(migratedPrecondition)
		return messages
	})
}

function preconditionForBytes(contents: Buffer | string) {
	return {
		digest: crypto.createHash("sha256").update(contents).digest("hex"),
		byteLength: Buffer.byteLength(contents),
	}
}

function parseHistory(contents: Buffer | string, taskId: string, jsonError: string): ApiMessage[] {
	let messages: unknown
	try {
		messages = JSON.parse(contents.toString())
	} catch (error) {
		throw new ProviderTranscriptStoreError("invalid_messages", jsonError, taskId, { cause: error })
	}

	const problem = invalidPersistedApiMessages(messages)
	if (problem) {
		throw new ProviderTranscriptStoreError(
			"invalid_messages",
			`Invalid API conversation history: ${problem}`,
			taskId,
		)
	}
	return messages as ApiMessage[]
}

export async function saveApiMessages(input: {
	messages: ApiMessage[]
	taskId: string
	globalStoragePath: string
	precondition?: ApiMessagesWritePrecondition
}): Promise<ApiMessagesCommitReceipt> {
	return writeApiMessages(input)
}

async function writeApiMessages({
	messages,
	taskId,
	globalStoragePath,
	onlyIfMissing = false,
	precondition,
}: {
	messages: ApiMessage[]
	taskId: string
	globalStoragePath: string
	onlyIfMissing?: boolean
	precondition?: ApiMessagesWritePrecondition
}): Promise<ApiMessagesCommitReceipt> {
	// Serialize before awaiting: caller mutation during filesystem I/O cannot
	// change either the intended snapshot or its receipt. Canonical bytes match
	// the existing in-memory digest fence, including unknown provider metadata.
	const contents = serializeProviderTranscript(messages)
	const { digest, byteLength } = preconditionForBytes(contents)
	const commitId = crypto.randomUUID()
	const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
	const filePath = path.join(taskDir, GlobalFileNames.apiConversationHistory)
	await withFileLock(filePath, async () => {
		// Check inside the lock: a verifier may have detected a conflict while
		// this writer was already queued. All Task generations share this guard.
		assertAuthoritativeTranscriptReplacementAllowed(filePath)
		if (onlyIfMissing) await assertAuthoritativeTranscriptMissing(filePath, taskId)
		if (precondition) await assertAuthoritativeTranscriptPreimage(filePath, taskId, precondition)
		await atomicWriteText(filePath, contents, { requireAtomicReplace: true })
	})
	return Object.freeze({ taskId, filePath: path.resolve(filePath), digest, byteLength, commitId })
}
