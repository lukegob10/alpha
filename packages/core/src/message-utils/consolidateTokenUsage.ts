import {
	compactionUsageReceiptSchema,
	MAX_COMPACTION_USAGE_RECEIPTS,
	type TokenUsage,
	type ToolUsage,
	type ToolName,
	type AlphaMessage,
} from "@alpha-code/types"

export type ParsedApiReqStartedTextType = {
	tokensIn: number
	tokensOut: number
	cacheWrites: number
	cacheReads: number
	cost?: number // Only present if consolidateApiRequests has been called
	apiProtocol?: "anthropic" | "openai"
}

const completedUsage = new WeakMap<AlphaMessage, { text: string; value: Partial<ParsedApiReqStartedTextType> }>()

function isUsageRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function tokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function validCost(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function normalizeUsage(value: unknown): Partial<ParsedApiReqStartedTextType> {
	const usage = isUsageRecord(value) ? value : {}
	return {
		tokensIn: tokenCount(usage.tokensIn),
		tokensOut: tokenCount(usage.tokensOut),
		cacheWrites: tokenCount(usage.cacheWrites),
		cacheReads: tokenCount(usage.cacheReads),
		cost: validCost(usage.cost),
	}
}

function parseApiRequestUsage(message: AlphaMessage): Partial<ParsedApiReqStartedTextType> {
	const text = message.text ?? ""
	const cached = message.partial === true ? undefined : completedUsage.get(message)
	if (cached && cached.text === text) return cached.value
	const value = normalizeUsage(JSON.parse(text))
	// Retain only numeric usage fields from the parsed payload, excluding provider request bodies.
	if (message.partial !== true) {
		completedUsage.set(message, { text, value })
	} else {
		completedUsage.delete(message)
	}
	return value
}

function addTokens(total: number, count: number): number {
	const sum = total + count
	return Number.isSafeInteger(sum) ? sum : total
}

function addCost(total: number, cost: unknown): number {
	// Approval checks consume this total. Keep known spend even if saved metadata is incomplete.
	return Math.min(Number.MAX_VALUE, total + (validCost(cost) ?? 0))
}

function addUsage(result: TokenUsage, usage: Partial<ParsedApiReqStartedTextType>): void {
	result.totalTokensIn = addTokens(result.totalTokensIn, usage.tokensIn ?? 0)
	result.totalTokensOut = addTokens(result.totalTokensOut, usage.tokensOut ?? 0)
	if (usage.cacheWrites !== undefined)
		result.totalCacheWrites = addTokens(result.totalCacheWrites ?? 0, usage.cacheWrites)
	if (usage.cacheReads !== undefined)
		result.totalCacheReads = addTokens(result.totalCacheReads ?? 0, usage.cacheReads)
	result.totalCost = addCost(result.totalCost, usage.cost)
}

/**
 * Consolidates token usage metrics from an array of AlphaMessage objects.
 *
 * This function processes 'condense_context' messages and 'api_req_started' messages that have been
 * consolidated with their corresponding 'api_req_finished' messages by the consolidateApiRequests function.
 * It extracts and sums up the tokensIn, tokensOut, cacheWrites, cacheReads, and cost from these messages.
 *
 * @param messages - An array of AlphaMessage objects to process.
 * @returns A TokenUsage object containing totalTokensIn, totalTokensOut, totalCacheWrites, totalCacheReads, totalCost, and contextTokens.
 *
 * @example
 * const messages = [
 *   { type: "say", say: "api_req_started", text: '{"request":"GET /api/data","tokensIn":10,"tokensOut":20,"cost":0.005}', ts: 1000 }
 * ];
 * const { totalTokensIn, totalTokensOut, totalCost } = consolidateTokenUsage(messages);
 * // Result: { totalTokensIn: 10, totalTokensOut: 20, totalCost: 0.005 }
 */
export function consolidateTokenUsage(messages: AlphaMessage[]): TokenUsage {
	const result: TokenUsage = {
		totalTokensIn: 0,
		totalTokensOut: 0,
		totalCacheWrites: undefined,
		totalCacheReads: undefined,
		totalCost: 0,
		contextTokens: 0,
	}

	const compactionAttempts = new Set<string>()
	// Calculate running totals.
	messages.forEach((message) => {
		const receipts = message.compactionUsageReceipts
		if (Array.isArray(receipts) && receipts.length <= MAX_COMPACTION_USAGE_RECEIPTS) {
			for (const receipt of receipts) {
				const parsed = compactionUsageReceiptSchema.safeParse(receipt)
				if (!parsed.success || compactionAttempts.has(parsed.data.attemptId)) continue
				const usage = parsed.data
				// Task totals include cache input. Reasoning is already part of output;
				// monetary evidence belongs to existing success/error cost anchors.
				const input = usage.inputIncludesCache
					? usage.inputTokens
					: usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
				const totals = {
					input: result.totalTokensIn + input,
					output: result.totalTokensOut + usage.outputTokens,
					cacheReads: (result.totalCacheReads ?? 0) + (usage.cacheReadTokens ?? 0),
					cacheWrites: (result.totalCacheWrites ?? 0) + (usage.cacheWriteTokens ?? 0),
				}
				if (![input, ...Object.values(totals)].every((value) => Number.isSafeInteger(value) && value >= 0)) {
					continue
				}
				// Receipts are finalized even while their presentation anchor is partial.
				// The attempt identity survives repeated anchors and cold transcript replay.
				compactionAttempts.add(usage.attemptId)
				result.totalTokensIn = totals.input
				result.totalTokensOut = totals.output
				if (usage.cacheReadTokens !== undefined) result.totalCacheReads = totals.cacheReads
				if (usage.cacheWriteTokens !== undefined) result.totalCacheWrites = totals.cacheWrites
			}
		}
		if (
			message.type === "say" &&
			message.partial !== true &&
			(message.say === "condense_context_error" || message.say === "sliding_window_truncation")
		) {
			result.totalCost = addCost(result.totalCost, message.contextCondenseErrorCost)
		}
		if (message.type === "say" && message.say === "reasoning" && message.reasoningSummaryUsage) {
			addUsage(result, normalizeUsage(message.reasoningSummaryUsage))
		}
		if (message.type === "say" && message.say === "api_req_started" && message.text) {
			try {
				addUsage(result, parseApiRequestUsage(message))
			} catch (error) {
				console.error("Error parsing JSON:", error)
			}
		} else if (message.type === "say" && message.say === "condense_context") {
			result.totalCost = addCost(result.totalCost, message.contextCondense?.cost)
		}
	})

	// Calculate context tokens from the last API usage or successful context reduction.
	result.contextTokens = 0

	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		if (!message) continue

		if (message.type === "say" && message.say === "api_req_started" && message.text) {
			try {
				const { tokensIn, tokensOut } = parseApiRequestUsage(message)

				// Since tokensIn now stores TOTAL input tokens (including cache tokens),
				// we no longer need to add cacheWrites and cacheReads separately.
				// This applies to both Anthropic and OpenAI protocols.
				result.contextTokens = tokenCount((tokensIn ?? 0) + (tokensOut ?? 0)) ?? 0
			} catch {
				// Ignore JSON parse errors
				continue
			}
		} else if (message.type === "say" && message.say === "condense_context") {
			result.contextTokens = tokenCount(message.contextCondense?.newContextTokens) ?? 0
		} else if (message.type === "say" && message.say === "sliding_window_truncation" && message.partial !== true) {
			const tokens = tokenCount(message.contextTruncation?.newContextTokens)
			if (tokens !== undefined) {
				result.contextTokens = tokens
				// A completed reduction, including zero, supersedes older provider usage on reload.
				break
			}
		}
		if (result.contextTokens) {
			break
		}
	}

	return result
}

/**
 * Check if token usage has changed by comparing relevant properties.
 * @param current - Current token usage data
 * @param snapshot - Previous snapshot to compare against
 * @returns true if any relevant property has changed or snapshot is undefined
 */
export function hasTokenUsageChanged(current: TokenUsage, snapshot?: TokenUsage): boolean {
	if (!snapshot) {
		return true
	}

	const keysToCompare: (keyof TokenUsage)[] = [
		"totalTokensIn",
		"totalTokensOut",
		"totalCacheWrites",
		"totalCacheReads",
		"totalCost",
		"contextTokens",
	]

	return keysToCompare.some((key) => current[key] !== snapshot[key])
}

/**
 * Check if tool usage has changed by comparing attempts and failures.
 * @param current - Current tool usage data
 * @param snapshot - Previous snapshot to compare against (undefined treated as empty)
 * @returns true if any tool's attempts/failures have changed between current and snapshot
 */
export function hasToolUsageChanged(current: ToolUsage, snapshot?: ToolUsage): boolean {
	// Treat undefined snapshot as empty object for consistent comparison
	const effectiveSnapshot = snapshot ?? {}

	const currentKeys = Object.keys(current) as ToolName[]
	const snapshotKeys = Object.keys(effectiveSnapshot) as ToolName[]

	// Check if number of tools changed
	if (currentKeys.length !== snapshotKeys.length) {
		return true
	}

	// Check if any tool's stats changed
	return currentKeys.some((key) => {
		const currentTool = current[key]
		const snapshotTool = effectiveSnapshot[key]

		if (!snapshotTool || !currentTool) {
			return true
		}

		return currentTool.attempts !== snapshotTool.attempts || currentTool.failures !== snapshotTool.failures
	})
}
