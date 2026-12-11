import {
	isProviderName,
	isFauxProvider,
	type ModelInfo,
	type ProviderSettings,
	ANTHROPIC_DEFAULT_MAX_TOKENS,
	resolveModelReasoningEffort,
} from "@alpha-code/types"

/** Reject saved unsupported IDs before changing task lifecycle or provider state. */
export function assertSupportedApiProvider(provider: unknown): void {
	if (
		provider === undefined ||
		isProviderName(provider) ||
		(typeof provider === "string" && isFauxProvider(provider))
	)
		return
	throw new Error(`Unsupported API provider: ${String(provider)}`)
}

/** Extend provider settings with handler-specific toggles. */
export type ApiHandlerOptions = Omit<ProviderSettings, "apiProvider"> & {
	/**
	 * When true and using OpenAI Responses API models that support reasoning summaries,
	 * include reasoning.summary: "auto" so the API returns summaries (we already parse
	 * and surface them). Defaults to true; set to false to disable summaries.
	 */
	enableResponsesReasoningSummary?: boolean
}

// Reasoning

export const shouldUseReasoningBudget = ({
	model,
	settings,
}: {
	model: ModelInfo
	settings?: ProviderSettings
}): boolean => !!model.requiredReasoningBudget || (!!model.supportsReasoningBudget && !!settings?.enableReasoningEffort)

export const shouldUseReasoningEffort = ({
	model,
	settings,
}: {
	model: ModelInfo
	settings?: ProviderSettings
}): boolean => {
	// Required thinking cannot be disabled by an imported profile or a direct
	// adapter call that bypasses task-level preference resolution.
	if (model.requiredReasoningEffort) {
		return resolveModelReasoningEffort(model, settings?.reasoningEffort) !== undefined
	}
	// Explicit off switch
	if (settings?.enableReasoningEffort === false) return false

	const selectedEffort = settings?.reasoningEffort ?? model.reasoningEffort
	if (!selectedEffort || selectedEffort === "disable") return false

	const capability = model.supportsReasoningEffort
	if (Array.isArray(capability)) return capability.includes(selectedEffort)
	return capability === true || !!model.reasoningEffort
}

export const DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS = 16_384
export const DEFAULT_HYBRID_REASONING_MODEL_THINKING_TOKENS = 8_192
export const GEMINI_25_PRO_MIN_THINKING_TOKENS = 128

// Max Tokens

export const getModelMaxOutputTokens = ({
	modelId,
	model,
	settings,
	format,
}: {
	modelId: string
	model: ModelInfo
	settings?: ProviderSettings
	format?: "anthropic" | "openai" | "gemini"
}): number | undefined => {
	if (shouldUseReasoningBudget({ model, settings })) {
		return settings?.modelMaxTokens || DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS
	}

	const isAnthropicContext = modelId.includes("claude") || format === "anthropic"

	// For "Hybrid" reasoning models, discard the model's actual maxTokens for Anthropic contexts
	if (model.supportsReasoningBudget && isAnthropicContext) {
		return ANTHROPIC_DEFAULT_MAX_TOKENS
	}

	// For Anthropic contexts, always ensure a maxTokens value is set
	if (isAnthropicContext && (!model.maxTokens || model.maxTokens === 0)) {
		return ANTHROPIC_DEFAULT_MAX_TOKENS
	}

	// If model has explicit maxTokens, clamp it to 20% of the context window
	// Exception: GPT-5 models should use their exact configured max output tokens
	if (model.maxTokens) {
		// Check if this is a GPT-5 model (case-insensitive)
		const isGpt5Model = modelId.toLowerCase().includes("gpt-5")

		// GPT-5 models bypass the 20% cap and use their full configured max tokens
		if (isGpt5Model) {
			return model.maxTokens
		}

		// All other models are clamped to 20% of context window
		return Math.min(model.maxTokens, Math.ceil(model.contextWindow * 0.2))
	}

	// For non-Anthropic formats without explicit maxTokens, return undefined
	if (format) {
		return undefined
	}

	// Default fallback
	return ANTHROPIC_DEFAULT_MAX_TOKENS
}

/** Normalize output reservation once for context budgeting and its UI projection. */
export function getModelReservedOutputTokens(options: Parameters<typeof getModelMaxOutputTokens>[0]): number {
	if (options.model.contextWindowIncludesOutput === false) return 0
	const tokens = getModelMaxOutputTokens(options)
	return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
		? Math.ceil(tokens)
		: ANTHROPIC_DEFAULT_MAX_TOKENS
}
