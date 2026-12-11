import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	type NativeCompactionCheckpoint,
	type NativeCompactionScope,
	type ProviderSettings,
	type ModelInfo,
	type ModelRequestPhase,
	vertexDefaultModelId,
	isCuratedProvider,
	getCuratedModelInfo,
	getModelId,
	getUnsupportedCuratedProviderSettings,
} from "@alpha-code/types"

import {
	ApiStream,
	type ApiStreamCapabilities,
	type ApiStreamRequestMetadata,
	type ApiStreamUsageChunk,
} from "./transform/stream"

import {
	VertexHandler,
	AnthropicVertexHandler,
	VertexOpenAiHandler,
	OpenAiHandler,
	OpenAiNativeHandler,
	OpenAiCodexHandler,
	MetaHandler,
	buildBedrockHandler,
	AnthropicHandler,
	GeminiHandler,
	XAIHandler,
	OpenRouterHandler,
	VsCodeLmHandler,
} from "./providers"
import { assertSupportedApiProvider } from "../shared/api"
import { FakeAIHandler } from "./providers/fake-ai"
import type { ModelToolIdentity } from "./providers/utils/router-tool-preferences"

export interface ApiHandlerSingleCompletionMetadata {
	/** Terminal caller cancellation; adapters must also cancel the underlying transport. */
	signal?: AbortSignal
}

export interface SingleCompletionHandler {
	completePrompt(prompt: string, metadata?: ApiHandlerSingleCompletionMetadata): Promise<string>
}

export interface ApiInstructionFragment {
	role: "developer" | "system" | "user"
	content: string
	/** Assembly provenance retained in step snapshots; provider adapters use role/content. */
	origin?: string
}

export interface ApiHandlerCreateMessageMetadata extends ApiStreamRequestMetadata {
	/** Optional diagnostic observer. Callback failures never delay or change the request. */
	onRequestPhase?: (phase: ModelRequestPhase) => void
	/**
	 * Task ID used for tracking and provider-specific features.
	 */
	taskId: string
	/** Current mode slug for provider-specific tracking. */
	mode?: string
	suppressPreviousResponseId?: boolean
	/** Role-preserving system and user context. When absent, adapters use systemPrompt unchanged. */
	instructionFragments?: readonly ApiInstructionFragment[]
	/**
	 * Controls whether the response should be stored for 30 days in OpenAI's Responses API.
	 * When true (default), responses are stored and can be referenced in future requests
	 * using the previous_response_id for efficient conversation continuity.
	 * Set to false to opt out of response storage for privacy or compliance reasons.
	 * @default true
	 */
	store?: boolean
	/**
	 * Optional array of tool definitions to pass to the model.
	 * For OpenAI-compatible providers, these are ChatCompletionTool definitions.
	 */
	tools?: OpenAI.Chat.ChatCompletionTool[]
	/**
	 * Controls which (if any) tool is called by the model.
	 * Can be "none", "auto", "required", or a specific tool choice.
	 */
	tool_choice?: OpenAI.Chat.ChatCompletionCreateParams["tool_choice"]
	/**
	 * Controls whether the model can return multiple tool calls in a single response.
	 * When true (default), parallel tool calls are enabled (OpenAI's parallel_tool_calls=true).
	 * When false, only one tool call is returned per response.
	 */
	parallelToolCalls?: boolean
	/**
	 * Optional array of tool names that the model is allowed to call.
	 * When provided, all tool definitions are passed to the model (so it can reference
	 * historical tool calls), but only the specified tools can actually be invoked.
	 * This is used when switching modes to prevent model errors from missing tool
	 * definitions while still restricting callable tools to the current mode's permissions.
	 * Only applies to providers that support function calling restrictions (e.g., Gemini).
	 */
	allowedFunctionNames?: string[]
	/**
	 * Optional provider capability override. Legacy callers/providers omit this
	 * and retain the historical throw/no-terminal behavior; canonical adapters
	 * advertise lifecycle and cancellation explicitly.
	 */
	streamCapabilities?: ApiStreamCapabilities
}

/**
 * Operation-scoped controls for provider token counting. `signal` is terminal:
 * providers must reject when the caller cancels. `remoteDeadline` bounds only
 * native/remote tokenizer waiting, so providers may use a conservative local
 * estimate after it expires without converting caller cancellation to success.
 */
export interface ApiHandlerCountTokensMetadata {
	signal?: AbortSignal
	remoteDeadline?: number | Date
}

export interface ApiNativeCompactionCapability {
	readonly scope: NativeCompactionScope
	compact(
		systemPrompt: string,
		messages: readonly Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata & { observeUsage?: (usage: ApiStreamUsageChunk) => void },
	): Promise<NativeCompactionCheckpoint>
}

export interface ApiHandler {
	/** Absent for providers or host APIs without a verified native compaction route. */
	readonly nativeCompaction?: ApiNativeCompactionCapability

	/** Release adapter listeners after all captured requests using it have finished. */
	dispose?(): void
	/** Additive capability declaration; absent means legacy stream semantics. */
	readonly streamCapabilities?: ApiStreamCapabilities
	/** Enforces allowedFunctionNames on the wire while retaining historical tool declarations. */
	readonly supportsAllowedFunctionNames?: boolean

	createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream

	getModel(): {
		id: string
		/** Verified model family used for instructions when execution IDs are opaque. */
		instructionModelId?: string
		info: ModelInfo
		/** Provider-resolved identity used for host-specific tool preferences. */
		toolIdentity?: ModelToolIdentity
	}

	/** Resolve and retain a dynamic model before a new step captures capabilities and tools. Retries reuse it. */
	prepareModel?(metadata?: ApiStreamRequestMetadata): Promise<void>
	/** Apply resolved reasoning after dynamic model selection, before dispatch. Never changes model identity. */
	setReasoningOptions?(settings: Pick<ProviderSettings, "enableReasoningEffort" | "reasoningEffort">): void

	/**
	 * Counts tokens for content blocks
	 * All providers extend BaseProvider which provides a default tiktoken implementation,
	 * but they can override this to use their native token counting endpoints
	 *
	 * @param content The content to count tokens for
	 * @returns A promise resolving to the token count
	 */
	countTokens(
		content: Array<Anthropic.Messages.ContentBlockParam>,
		metadata?: ApiHandlerCountTokensMetadata,
	): Promise<number>
}

export function buildApiHandler(configuration: ProviderSettings): ApiHandler {
	const { apiProvider, ...options } = configuration
	assertSupportedApiProvider(apiProvider)
	if (isCuratedProvider(apiProvider)) {
		const unsupportedFields = getUnsupportedCuratedProviderSettings(apiProvider, configuration)
		if (unsupportedFields.length) {
			throw new Error(`Unsupported ${apiProvider} settings: ${unsupportedFields.join(", ")}`)
		}
		const modelId = getModelId(configuration)
		if (modelId !== undefined && !getCuratedModelInfo(apiProvider, modelId.trim())) {
			throw new Error(`Unsupported ${apiProvider} model. Select a model from the supported catalog.`)
		}
	}

	// A missing provider is the only configuration that gets a default. Persisted
	// provider identifiers must never silently fall through to a different
	// adapter: doing so can send credentials or requests to an unintended service.
	switch (apiProvider ?? "vertex") {
		case "vertex": {
			const vertexModelId = (options.apiModelId?.trim() || vertexDefaultModelId).toLowerCase()
			if (vertexModelId.includes("claude")) {
				return new AnthropicVertexHandler(options)
			}
			if (vertexModelId.startsWith("gemini")) {
				return new VertexHandler(options)
			}
			return new VertexOpenAiHandler(options)
		}
		case "openai":
			return new OpenAiHandler(options)
		case "openai-native":
			return new OpenAiNativeHandler(options)
		case "openai-codex":
			return new OpenAiCodexHandler(options)
		case "meta":
			return new MetaHandler(options)
		case "bedrock":
			return buildBedrockHandler(options)
		case "anthropic":
			return new AnthropicHandler(options)
		case "gemini":
			return new GeminiHandler(options)
		case "xai":
			return new XAIHandler(options)
		case "openrouter":
			return new OpenRouterHandler(options)
		case "vscode-lm":
			return new VsCodeLmHandler(options)
		case "fake-ai":
			return new FakeAIHandler(options)
		default:
			throw new Error(`Unsupported API provider: ${String(apiProvider)}`)
	}
}
