import type {
	AssistantMessageMetadata,
	GeminiResponse,
	ProviderResponseItem,
	VscodeLmThinking,
} from "@alpha-code/types"

/**
 * Provider-neutral source information attached to a response.
 *
 * This deliberately mirrors the small common shape emitted by the providers
 * without importing any provider SDK or API-stream type.
 */
export interface GroundingSource {
	title: string
	url: string
	snippet?: string
}

/** Token and cost counters reported by a provider for one model response. */
export interface AgentResponseUsage {
	inputTokens: number
	outputTokens: number
	cacheWriteTokens?: number
	cacheReadTokens?: number
	reasoningTokens?: number
	totalCost?: number
}

/** A provider-neutral error emitted while normalizing one model response. */
export interface AgentResponseError {
	type: "error"
	message: string
	code?: string
	retryable?: boolean
	callId?: string
	toolName?: string
}

/**
 * Lifecycle state for a sampled response. The optional field on
 * `AgentResponse` keeps old response literals source-compatible while making
 * non-success terminal states explicit when a provider reports one.
 */
export type AgentResponseStatus = "completed" | "incomplete" | "failed" | "cancelled"

export interface AgentResponseOutcome {
	status: AgentResponseStatus
	/** The provider completed this response, but requires a follow-up model step for the same turn. */
	requiresContinuation?: boolean
	reason?: string
	retryable?: boolean
}

/**
 * Canonical model output consumed by the agent turn engine.
 *
 * Provider-specific response formats are normalized at the stream boundary.
 * These items are intentionally separate from UI messages and API history.
 */
export type AgentResponseItem =
	| ({ type: "text"; text: string } & AssistantMessageMetadata)
	| {
			type: "reasoning"
			text: string
			geminiResponse?: GeminiResponse
			vscodeLmThinking?: VscodeLmThinking
			signature?: string
			encryptedContent?: string
			redactedData?: string
			/** Preserves provider block boundaries when reasoning deltas are projected to history. */
			outputIndex?: number
			id?: string
			summary?: unknown[]
	  }
	| {
			type: "tool_call"
			id: string
			name: string
			arguments: unknown
			/** A completed, identified call whose payload must produce an error receipt without execution. */
			argumentParseError?: string
			/** Bounded original malformed payload retained as evidence, never an object-only provider input. */
			rawArguments?: string
			providerItem?: ProviderResponseItem
	  }
	| ({ type: "usage" } & AgentResponseUsage)
	| { type: "grounding"; sources: GroundingSource[] }
	| AgentResponseError

export type AgentToolCall = Extract<AgentResponseItem, { type: "tool_call" }>

export interface AgentResponse {
	/** The ordered canonical response items are the source of truth. */
	items: AgentResponseItem[]
	/** Convenience projections retained for the existing Task host boundary. */
	text: string
	reasoning: string
	toolCalls: AgentToolCall[]
	/** Present when the provider/host reports response lifecycle or turn-continuation state. */
	outcome?: AgentResponseOutcome
}

export function canMergeAssistantText(previous: AssistantMessageMetadata, current: AssistantMessageMetadata): boolean {
	return (
		// A matching phase describes meaning, not message identity. Only legacy
		// fragments with no metadata may merge without a known source boundary.
		(previous.id !== undefined || previous.outputIndex !== undefined || previous.phase === undefined) &&
		previous.id === current.id &&
		previous.phase === current.phase &&
		previous.outputIndex === current.outputIndex
	)
}

/** Codex 33aab1f2 passes the last visible assistant message to Stop and turn completion. */
export function getLastAssistantMessageText(response: AgentResponse): string {
	const text = response.items.filter((item) => item.type === "text")
	if (!text.some((item) => item.id !== undefined || item.outputIndex !== undefined || item.phase !== undefined))
		return response.text

	for (let end = text.length; end > 0; ) {
		let start = end - 1
		while (start > 0 && canMergeAssistantText(text[start - 1], text[start])) start--
		const message = text
			.slice(start, end)
			.map((item) => item.text)
			.join("")
		if (message.trim()) return message
		end = start
	}
	return ""
}

/**
 * Build the compatibility projections from an ordered item list.
 *
 * Keeping this operation in one place prevents callers from accidentally
 * deriving text/tool calls from a provider-specific response object. The
 * returned arrays are new snapshots, while item payloads remain untouched so
 * signatures and provider metadata are not lost.
 */
export function createAgentResponse(
	items: readonly AgentResponseItem[],
	outcome?: AgentResponseOutcome,
): AgentResponse {
	const snapshot = [...items]

	return {
		items: snapshot,
		text: snapshot
			.filter((item): item is Extract<AgentResponseItem, { type: "text" }> => item.type === "text")
			.map((item) => item.text)
			.join(""),
		reasoning: snapshot
			.filter((item): item is Extract<AgentResponseItem, { type: "reasoning" }> => item.type === "reasoning")
			.map((item) => item.text)
			.join(""),
		toolCalls: snapshot.filter((item): item is AgentToolCall => item.type === "tool_call"),
		...(outcome ? { outcome } : {}),
	}
}
