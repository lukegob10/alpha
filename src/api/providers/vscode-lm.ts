import { Anthropic } from "@anthropic-ai/sdk"
import * as vscode from "vscode"
import OpenAI from "openai"

import {
	type ModelInfo,
	type ModelRequestPhase,
	type ProviderResponseItem,
	type ProviderSettings,
	openAiModelInfoSaneDefaults,
	getVscodeLlmExactModelId,
	getVscodeLlmModelInfo,
	getVscodeLlmExtendedContextSize,
	getVscodeLlmContextWindow,
	mergeVscodeLlmModels,
	snapshotProviderResponseItem,
	snapshotVscodeLmThinking,
} from "@alpha-code/types"

import type { ApiHandlerOptions } from "../../shared/api"
import { SELECTOR_SEPARATOR, stringifyVsCodeLmModelSelector } from "../../shared/vsCodeSelectorUtils"
import { normalizeToolSchema } from "../../utils/json-schema"

import {
	ApiStream,
	ApiStreamDeadlineError,
	type ApiDeadlineScope,
	createLinkedAbortController,
	createApiStreamError,
	getApiStreamErrorMessage,
	normalizeApiStreamErrorMetadata,
	raceApiStreamAbort,
	type LinkedAbortController,
	type ApiStreamRequestMetadata,
} from "../transform/stream"
import {
	convertToVsCodeLmMessages,
	extractTextCountFromMessage,
	getVsCodeLmCanonicalCallId,
	isLanguageModelTextPartLike,
	isLanguageModelToolCallPartLike,
	VSCODE_LM_STATEFUL_MARKER_MIME_TYPE,
} from "../transform/vscode-lm-format"
import { awaitSingleCompletion, throwIfSingleCompletionAborted } from "../transform/single-completion"

import { BaseProvider } from "./base-provider"
import {
	ApiRequestIdleTimeout,
	ApiRequestTimeoutError,
	getApiRequestTimeout,
	withApiRequestTimeout,
} from "./utils/timeout-config"
import { applyCopilotToolPreferences, type ModelToolIdentity } from "./utils/router-tool-preferences"
import type {
	SingleCompletionHandler,
	ApiHandlerCountTokensMetadata,
	ApiHandlerCreateMessageMetadata,
	ApiInstructionFragment,
	ApiHandlerSingleCompletionMetadata,
} from "../index"

/**
 * Converts OpenAI-format tools to VSCode Language Model tools.
 * Normalizes the JSON Schema to draft 2020-12 compliant format required by
 * GitHub Copilot's backend, converting type: ["T", "null"] to anyOf format.
 * @param tools Array of OpenAI ChatCompletionTool definitions
 * @returns Array of VSCode LanguageModelChatTool definitions
 */
function convertToVsCodeLmTools(tools: OpenAI.Chat.ChatCompletionTool[]): vscode.LanguageModelChatTool[] {
	return tools
		.filter((tool) => tool.type === "function")
		.map((tool) => ({
			name: tool.function.name,
			description: tool.function.description || "",
			inputSchema: tool.function.parameters
				? normalizeToolSchema(tool.function.parameters as Record<string, unknown>)
				: undefined,
		}))
}

type VsCodeLmToolCallIntent = { callId: unknown; name: unknown; input: unknown }

function isVsCodeLmToolCallIntent(chunk: unknown): chunk is VsCodeLmToolCallIntent {
	return (
		isLanguageModelToolCallPartLike(chunk) ||
		(typeof chunk === "object" && chunk !== null && "callId" in chunk && "name" in chunk && "input" in chunk)
	)
}

function serializeVsCodeLmToolCall(
	chunk: VsCodeLmToolCallIntent,
	client: vscode.LanguageModelChat,
):
	| { ok: true; id: string; name: string; arguments: string; providerItem?: ProviderResponseItem }
	| { ok: false; message: string } {
	if (typeof chunk.callId !== "string" || !chunk.callId.trim()) {
		return { ok: false, message: "VS Code LM returned a tool call without a stable call ID." }
	}
	if (typeof chunk.name !== "string" || !chunk.name.trim()) {
		return { ok: false, message: "VS Code LM returned a tool call without a tool name." }
	}
	if (!chunk.input || typeof chunk.input !== "object" || Array.isArray(chunk.input)) {
		return { ok: false, message: "VS Code LM returned a tool call with invalid arguments." }
	}
	try {
		const argumentsString = JSON.stringify(chunk.input)
		if (typeof argumentsString !== "string") {
			return { ok: false, message: "VS Code LM returned a tool call with invalid serialized arguments." }
		}
		const serializedInput: unknown = JSON.parse(argumentsString)
		if (!serializedInput || typeof serializedInput !== "object" || Array.isArray(serializedInput)) {
			return { ok: false, message: "VS Code LM returned a tool call with invalid serialized arguments." }
		}
		const id = getVsCodeLmCanonicalCallId(chunk.callId)
		if (id === chunk.callId) return { ok: true, id, name: chunk.name, arguments: argumentsString }
		const providerItem = snapshotProviderResponseItem({
			protocol: "vscode-lm",
			providerId: client.vendor,
			modelId: client.id,
			modelVersion: client.version,
			callId: chunk.callId,
		})
		if (!providerItem)
			return {
				ok: false,
				message: "VS Code LM returned a tool call whose host ID exceeds the replay metadata limit.",
			}
		return { ok: true, id, name: chunk.name, arguments: argumentsString, providerItem }
	} catch {
		return { ok: false, message: "VS Code LM returned a tool call whose arguments could not be serialized." }
	}
}

type VsCodeLmModelConfiguration = {
	reasoningEffort?: Exclude<ProviderSettings["reasoningEffort"], undefined | "disable">
	contextSize?: number
}

type VsCodeLmCompatibleRequestOptions = vscode.LanguageModelChatRequestOptions & {
	/**
	 * VS Code 1.122 forwards this runtime property to Copilot as
	 * `ProvideLanguageModelChatResponseOptions.modelConfiguration`.
	 * Keep `modelOptions` too: it is the stable public request surface.
	 */
	configuration?: VsCodeLmModelConfiguration
	includeEncryptedThinking?: boolean
}

const VSCODE_GPT_56_MIN_VERSION = "1.128.0"
const VSCODE_COPILOT_THINKING_MIN_VERSION = "1.136.1"
const VSCODE_LM_TOKEN_COUNT_TIMEOUT_MS = 5_000
const VSCODE_LM_CLIENT_CACHE_MAX_ENTRIES = 32
const VSCODE_LM_MAX_PENDING_SELECTIONS = 64
const VSCODE_LM_ABANDONED_SELECTION_GRACE_MS = 5_000

type VsCodeLmSelectionResult = { models: vscode.LanguageModelChat[] } | { error: unknown }
type VsCodeLmSelectionWaiter = (result: VsCodeLmSelectionResult) => void
type VsCodeLmSelection = {
	waiters: Set<VsCodeLmSelectionWaiter>
	reuseUntil?: number
	expiry?: ReturnType<typeof setTimeout>
}
const staleSelection = Symbol("stale VS Code LM selection")

const vsCodeLmClientCache = new Map<string, vscode.LanguageModelChat>()
const pendingVsCodeLmSelections = new Map<string, VsCodeLmSelection>()
let outstandingVsCodeLmSelections = 0
const vsCodeLmClientOwners = new Set<() => void>()
let vsCodeLmCatalogObservers: vscode.Disposable[] | undefined
let vsCodeLmClientCacheGeneration = 0

function getVsCodeLmClientCacheKey(selector: vscode.LanguageModelChatSelector): string {
	return JSON.stringify([
		selector.vendor ?? null,
		selector.family ?? null,
		selector.version ?? null,
		selector.id ?? null,
	])
}

function invalidateVsCodeLmClientCache(): void {
	vsCodeLmClientCacheGeneration++
	vsCodeLmClientCache.clear()
	pendingVsCodeLmModels = undefined
	for (const reset of vsCodeLmClientOwners) reset()
	for (const [key, selection] of pendingVsCodeLmSelections) {
		finishVsCodeLmSelection(key, selection, { error: staleSelection })
	}
}

function observeVsCodeLmCatalog(): void {
	if (vsCodeLmCatalogObservers) return
	const observers = [
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("lm")) invalidateVsCodeLmClientCache()
		}),
	]
	try {
		if (vscode.lm?.onDidChangeChatModels) {
			observers.push(vscode.lm.onDidChangeChatModels(invalidateVsCodeLmClientCache))
		}
		vsCodeLmCatalogObservers = observers
	} catch (error) {
		for (const observer of observers) observer.dispose()
		throw error
	}
}

function armVsCodeLmSelectionExpiry(key: string, selection: VsCodeLmSelection): void {
	if (selection.reuseUntil === undefined || selection.expiry) return
	selection.expiry = setTimeout(
		() => {
			finishVsCodeLmSelection(key, selection, { error: staleSelection })
		},
		Math.max(0, selection.reuseUntil - Date.now()),
	)
	selection.expiry.unref()
}

function releaseIdleVsCodeLmCatalog(): void {
	if (vsCodeLmClientOwners.size) return
	if (pendingVsCodeLmSelections.size) {
		// With no handlers left, abandoned lookups are the only reason to
		// retain catalog subscriptions. Release them even if the host stalls.
		for (const [key, selection] of pendingVsCodeLmSelections) armVsCodeLmSelectionExpiry(key, selection)
		return
	}
	for (const observer of vsCodeLmCatalogObservers ?? []) observer.dispose()
	vsCodeLmCatalogObservers = undefined
}

function retainVsCodeLmClientOwner(reset: () => void): vscode.Disposable {
	observeVsCodeLmCatalog()
	vsCodeLmClientOwners.add(reset)
	return {
		dispose: () => {
			vsCodeLmClientOwners.delete(reset)
			if (!vsCodeLmClientOwners.size) vsCodeLmClientCache.clear()
			releaseIdleVsCodeLmCatalog()
		},
	}
}

function rememberVsCodeLmClient(key: string, client: vscode.LanguageModelChat): void {
	vsCodeLmClientCache.delete(key)
	vsCodeLmClientCache.set(key, client)
	const oldestKey = vsCodeLmClientCache.keys().next().value
	if (oldestKey !== undefined && vsCodeLmClientCache.size > VSCODE_LM_CLIENT_CACHE_MAX_ENTRIES) {
		vsCodeLmClientCache.delete(oldestKey)
	}
}

function finishVsCodeLmSelection(key: string, selection: VsCodeLmSelection, result: VsCodeLmSelectionResult): void {
	if (pendingVsCodeLmSelections.get(key) !== selection) return
	pendingVsCodeLmSelections.delete(key)
	if (selection.expiry) clearTimeout(selection.expiry)
	for (const waiter of selection.waiters) waiter(result)
	selection.waiters.clear()
	releaseIdleVsCodeLmCatalog()
}

function subscribeToVsCodeLmSelection(
	selector: vscode.LanguageModelChatSelector,
	signal: AbortSignal,
): Promise<vscode.LanguageModelChat[]> {
	signal.throwIfAborted()
	const key = `${vsCodeLmClientCacheGeneration}:${getVsCodeLmClientCacheKey(selector)}`
	let existing = pendingVsCodeLmSelections.get(key)
	if (existing?.reuseUntil !== undefined && existing.reuseUntil <= Date.now()) {
		finishVsCodeLmSelection(key, existing, { error: staleSelection })
		existing = undefined
	}
	const pending: VsCodeLmSelection = existing ?? { waiters: new Set() }
	if (!existing) {
		if (outstandingVsCodeLmSelections >= VSCODE_LM_MAX_PENDING_SELECTIONS) {
			throw Object.assign(new Error("Too many pending VS Code LM model selections. Try again shortly."), {
				code: "ModelSelectionBusy",
				phase: "model-selection",
				retryable: true,
				retryCategory: "transport",
			})
		}
		observeVsCodeLmCatalog()
		pendingVsCodeLmSelections.set(key, pending)
	}
	const result = new Promise<vscode.LanguageModelChat[]>((resolve, reject) => {
		const receive = (result: VsCodeLmSelectionResult) => {
			signal.removeEventListener("abort", abort)
			if ("error" in result) reject(result.error)
			else resolve(result.models)
		}
		const abort = () => {
			pending.waiters.delete(receive)
			// Share a slow host call with immediate retries. Rejoining must not extend
			// the grace period indefinitely or strand every Copilot family behind it.
			if (!pending.waiters.size) {
				pending.reuseUntil ??= Date.now() + VSCODE_LM_ABANDONED_SELECTION_GRACE_MS
				releaseIdleVsCodeLmCatalog()
			}
			reject(signal.reason)
		}
		pending.waiters.add(receive)
		signal.addEventListener("abort", abort, { once: true })
		// A live handler needs no idle timer until a caller actually rejoins.
		armVsCodeLmSelectionExpiry(key, pending)
	})
	if (!existing) {
		// VS Code has no selection cancellation token. An expired or invalidated
		// lookup still consumes a host slot until its own promise settles.
		outstandingVsCodeLmSelections++
		const finish = (result: VsCodeLmSelectionResult) => {
			outstandingVsCodeLmSelections--
			finishVsCodeLmSelection(key, pending, result)
		}
		try {
			void Promise.resolve(vscode.lm.selectChatModels(selector)).then(
				(models) => finish({ models }),
				(error) => finish({ error }),
			)
		} catch (error) {
			finish({ error })
		}
	}
	return result
}

async function withVsCodeLmSelectionTimeout<T>(
	operation: (signal: AbortSignal, generation: number) => Promise<T>,
	name: string,
	signal?: AbortSignal,
): Promise<T> {
	const control = createLinkedAbortController({ signal })
	const timeout = new ApiRequestIdleTimeout(name, getApiRequestTimeout(), (error) => control.controller.abort(error))
	const selectCurrent = async () => {
		while (true) {
			control.signal.throwIfAborted()
			const generation = vsCodeLmClientCacheGeneration
			try {
				const value = await operation(control.signal, generation)
				control.signal.throwIfAborted()
				if (generation === vsCodeLmClientCacheGeneration) return value
			} catch (error) {
				control.signal.throwIfAborted()
				if (error !== staleSelection && generation === vsCodeLmClientCacheGeneration) throw error
			}
		}
	}
	try {
		return await timeout.wait(selectCurrent())
	} finally {
		timeout.dispose()
		control.dispose()
	}
}

function isVersionBefore(version: string, minimum: string): boolean {
	const parse = (value: string) =>
		value
			.match(/^\d+(?:\.\d+){0,2}/)?.[0]
			.split(".")
			.map(Number)
	const currentParts = parse(version)
	const minimumParts = parse(minimum)
	if (!currentParts || !minimumParts) {
		return false
	}

	for (let index = 0; index < 3; index++) {
		const current = currentParts[index] ?? 0
		const required = minimumParts[index] ?? 0
		if (current !== required) {
			return current < required
		}
	}

	return false
}

function isGpt56Selector(selector: vscode.LanguageModelChatSelector): boolean {
	return Object.values(selector).some(
		(value) => typeof value === "string" && value.toLowerCase().replace(/[_\s]/g, "-").includes("gpt-5.6"),
	)
}

function getVsCodeLmTokenCountTimeout(): number {
	// VS Code 1.122's bundled Copilot provider tokenizes locally in a lazy BPE
	// worker. A multi-second wait is therefore an abnormal bookkeeping stall and
	// must not inherit the much longer generation/stream timeout between turns.
	const configuredTimeout = getApiRequestTimeout()
	return configuredTimeout === undefined
		? VSCODE_LM_TOKEN_COUNT_TIMEOUT_MS
		: Math.min(configuredTimeout, VSCODE_LM_TOKEN_COUNT_TIMEOUT_MS)
}

function getAbsoluteDeadline(value: number | Date | undefined): number | undefined {
	const deadline = value instanceof Date ? value.getTime() : value
	return typeof deadline === "number" && Number.isFinite(deadline) ? deadline : undefined
}

function getAbortSignalReason(signal: AbortSignal): unknown {
	if (signal.reason !== undefined) {
		return signal.reason
	}

	const error = new Error("The operation was aborted")
	error.name = "AbortError"
	return error
}

type VsCodeLmRequestPhase = ModelRequestPhase

function invalidVsCodeLmSelector(
	message = "The selected VS Code language model is not available in this window. Sign in to GitHub Copilot and enable the selected model with 'Chat: Manage Language Models', or choose another model in Alpha settings.",
): Error {
	return Object.assign(new Error(message), {
		code: "InvalidModelSelector",
		retryable: false,
		phase: "model-selection",
	})
}

function wrapVsCodeLmClientError(message: string, cause: unknown): Error {
	const error = new Error(message, { cause })
	// Unknown discovery errors stay eligible for transport recovery. Only retain
	// explicit retry authority; the general normalizer defaults unknowns to false.
	if (cause && typeof cause === "object" && "retryable" in cause && typeof cause.retryable === "boolean") {
		Object.assign(error, normalizeApiStreamErrorMetadata(cause))
	}
	return error
}

function normalizeVsCodeLmStreamError(
	error: Error,
	phase: VsCodeLmRequestPhase,
	semanticOutputObserved: boolean,
): Error {
	const metadata = error as Error & { code?: unknown; retryable?: unknown }
	// Copilot reports missing completions as a plain Error through vscode.lm.
	// Keep this exact: auth, filtering, cancellation, and other provider failures
	// must not gain retry authority from a broadly matching error message.
	if (
		phase === "model-selection" ||
		error.message !== "Response contained no choices." ||
		metadata.retryable === false ||
		(metadata.code !== undefined && metadata.code !== "Unknown")
	) {
		return error
	}
	return Object.assign(new Error(error.message, { cause: error }), {
		retryCategory: "empty-response" as const,
		retryable: !semanticOutputObserved,
		semanticOutputObserved,
		phase,
	})
}

class VsCodeLmRequestDeadlineError extends ApiStreamDeadlineError {
	readonly phase: VsCodeLmRequestPhase

	constructor(phase: VsCodeLmRequestPhase, timeoutScope: ApiDeadlineScope) {
		super(`VS Code LM caller deadline exceeded during ${phase}.`, timeoutScope)
		this.phase = phase
	}
}

function getVsCodeLmRequestAbortError(signal: AbortSignal, phase: VsCodeLmRequestPhase): Error {
	if (signal.reason instanceof ApiRequestTimeoutError) return signal.reason
	return signal.reason instanceof ApiStreamDeadlineError
		? new VsCodeLmRequestDeadlineError(phase, signal.reason.timeoutScope)
		: new vscode.CancellationError()
}

function throwIfVsCodeLmRequestAborted(signal: AbortSignal, phase: VsCodeLmRequestPhase): void {
	if (!signal.aborted) {
		return
	}

	throw getVsCodeLmRequestAbortError(signal, phase)
}

function getVsCodeLmReasoningEffortOption(
	model: vscode.LanguageModelChat | vscode.LanguageModelChatSelector,
	enableReasoningEffort: boolean | undefined,
	reasoningEffort: ProviderSettings["reasoningEffort"],
): { reasoningEffort: Exclude<ProviderSettings["reasoningEffort"], undefined | "disable"> } | undefined {
	if (!enableReasoningEffort || !reasoningEffort || reasoningEffort === "disable") {
		return undefined
	}

	const supportsReasoningEffort = getVscodeLlmModelInfo(model)?.supportsReasoningEffort
	if (Array.isArray(supportsReasoningEffort) && !supportsReasoningEffort.includes(reasoningEffort)) {
		return undefined
	}

	if (!supportsReasoningEffort) {
		return undefined
	}

	return {
		reasoningEffort,
	}
}

function getVsCodeLmContextSizeOption(
	model: vscode.LanguageModelChat,
	contextSize: ProviderSettings["vsCodeLmContextSize"],
): Pick<VsCodeLmModelConfiguration, "contextSize"> | undefined {
	const modelInfo = getVscodeLlmModelInfo(model)
	const extendedContextSize = getVscodeLlmExtendedContextSize(model)
	if (!modelInfo?.supportsContextWindowConfiguration || !extendedContextSize || !contextSize) {
		return undefined
	}

	if (contextSize === modelInfo.contextWindow) {
		return { contextSize }
	}

	if (contextSize === extendedContextSize) {
		return { contextSize: extendedContextSize }
	}

	return undefined
}

function getVsCodeLmModelConfiguration(
	model: vscode.LanguageModelChat,
	options: ApiHandlerOptions,
): VsCodeLmModelConfiguration | undefined {
	const configuration = {
		...getVsCodeLmReasoningEffortOption(model, options.enableReasoningEffort, options.reasoningEffort),
		...getVsCodeLmContextSizeOption(model, options.vsCodeLmContextSize),
	}

	return Object.keys(configuration).length > 0 ? configuration : undefined
}

function applyVsCodeLmModelConfiguration(
	requestOptions: vscode.LanguageModelChatRequestOptions,
	configuration: VsCodeLmModelConfiguration | undefined,
	model: vscode.LanguageModelChat,
): void {
	if (!configuration) {
		return
	}

	requestOptions.modelOptions = {
		...(requestOptions.modelOptions ?? {}),
		...configuration,
	}
	if (
		configuration.reasoningEffort &&
		getVscodeLlmModelInfo(model)?.family.startsWith("claude-") &&
		!isVersionBefore(vscode.version, VSCODE_COPILOT_THINKING_MIN_VERSION)
	) {
		// Copilot's external LM bridge gates Claude effort on this model option.
		// Verified in bundled Copilot 0.64.1 / 0.66.0; older hosts retain their existing path.
		requestOptions.modelOptions._enableThinking = true
	}

	const compatibleRequestOptions = requestOptions as VsCodeLmCompatibleRequestOptions
	compatibleRequestOptions.configuration = {
		...(compatibleRequestOptions.configuration ?? {}),
		...configuration,
	}
}

function getVsCodeLmMetadataMimeType(chunk: unknown): string | undefined {
	if (!chunk || typeof chunk !== "object") {
		return undefined
	}

	const mimeType = (chunk as { mimeType?: unknown }).mimeType
	return typeof mimeType === "string" ? mimeType : undefined
}

type VsCodeLmThinkingPartLike = {
	value: string | string[]
	id?: unknown
	metadata?: unknown
}

/**
 * Thinking parts are still typed as `unknown` on the stable 1.125 response
 * stream, but the bundled Copilot provider emits this exact runtime shape.
 * Check it before the broader `{ value: string }` text-part guard.
 */
function isVsCodeLmThinkingPartLike(chunk: unknown): chunk is VsCodeLmThinkingPartLike {
	if (
		typeof chunk !== "object" ||
		chunk === null ||
		!("value" in chunk) ||
		!("id" in chunk) ||
		!("metadata" in chunk)
	) {
		return false
	}

	const { value } = chunk as { value?: unknown }
	// Preserve the display projection even when opaque state fails snapshot validation.
	return typeof value === "string" || (Array.isArray(value) && value.every((part) => typeof part === "string"))
}

function getVsCodeLmThinkingText(chunk: VsCodeLmThinkingPartLike): string {
	return typeof chunk.value === "string" ? chunk.value : chunk.value.join("\n")
}

function bridgeAbortSignalToVsCodeCancellation(
	signal: AbortSignal | undefined,
	cancellation: vscode.CancellationTokenSource,
): () => void {
	let disposed = false
	let listenerAttached = false
	const cancelRequest = () => {
		if (!cancellation.token.isCancellationRequested) {
			cancellation.cancel()
		}
	}

	if (signal) {
		if (signal.aborted) {
			cancelRequest()
		} else {
			signal.addEventListener("abort", cancelRequest, { once: true })
			listenerAttached = true
		}
	}

	return () => {
		if (disposed) {
			return
		}
		disposed = true
		if (signal && listenerAttached) {
			signal.removeEventListener("abort", cancelRequest)
		}
	}
}

function closeVsCodeLmResponseIterator(iterator: AsyncIterator<unknown> | undefined): void {
	if (!iterator?.return) {
		return
	}

	try {
		// VS Code 1.122 does not keep request-token RPC cancellation alive after
		// sendRequest resolves. Never await iterator cleanup: a stalled host stream
		// must not delay Task cancellation or follow-up recovery.
		void Promise.resolve(iterator.return()).catch(() => undefined)
	} catch {
		// Cleanup must not mask the request cancellation/error already in flight.
	}
}

type VsCodeLmUsage = {
	inputTokens: number
	outputTokens: number
	cacheReadTokens?: number
	cacheWriteTokens?: number
	reasoningTokens?: number
}

function getFiniteUsageValue(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : undefined
}

function getVsCodeLmUsageDetail(details: unknown, key: string): number | undefined {
	return details && typeof details === "object" && !Array.isArray(details)
		? getFiniteUsageValue((details as Record<string, unknown>)[key])
		: undefined
}

function getVsCodeLmUsage(chunk: unknown): VsCodeLmUsage | undefined {
	if (getVsCodeLmMetadataMimeType(chunk) !== "usage") {
		return undefined
	}

	const data = (chunk as { data?: unknown }).data
	if (!(data instanceof Uint8Array)) {
		return undefined
	}

	try {
		const parsed = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>
		const inputTokens = getFiniteUsageValue(
			parsed.prompt_tokens ?? parsed.input_tokens ?? parsed.promptTokens ?? parsed.inputTokens,
		)
		const outputTokens = getFiniteUsageValue(
			parsed.completion_tokens ?? parsed.output_tokens ?? parsed.completionTokens ?? parsed.outputTokens,
		)

		if (inputTokens === undefined || outputTokens === undefined) return undefined
		// VS Code 1.138.0 / bundled Copilot 0.66.0 forwards normalized chat-completions
		// usage through its external LM bridge (verified 2026-10-29). Details are optional.
		const cacheReadTokens = getVsCodeLmUsageDetail(parsed.prompt_tokens_details, "cached_tokens")
		const cacheWriteTokens = getVsCodeLmUsageDetail(parsed.prompt_tokens_details, "cache_creation_input_tokens")
		const reasoningTokens = getVsCodeLmUsageDetail(parsed.completion_tokens_details, "reasoning_tokens")
		return {
			inputTokens,
			outputTokens,
			...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
			...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
			...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		}
	} catch {
		return undefined
	}
}

function estimateTokens(text: string): number {
	if (text.length === 0) {
		return 0
	}

	// UTF-8 bytes account for non-ASCII text more reliably than UTF-16 length.
	// Three bytes per token intentionally errs above the usual English/code ratio.
	return Math.max(1, Math.ceil(new TextEncoder().encode(text).byteLength / 3))
}

/**
 * Token-budget fallback used when the host tokenizer is unavailable. A byte
 * ceiling is deliberately stricter than the usage estimate above: modern
 * tokenizers cannot require more tokens than the UTF-8 byte representation,
 * so this cannot make compaction accept text that the exact counter rejected.
 */
function estimateConservativeTokens(text: string): number {
	if (text.length === 0) return 0
	return Math.max(1, new TextEncoder().encode(text).byteLength)
}

function hasAnthropicImageContent(content: Anthropic.Messages.ContentBlockParam[]): boolean {
	return content.some((block) => {
		if (block.type === "image") {
			return true
		}
		if (block.type !== "tool_result" || !Array.isArray(block.content)) {
			return false
		}
		return block.content.some((part) => part.type === "image")
	})
}

function isLanguageModelChatMessageLike(value: unknown): value is vscode.LanguageModelChatMessage {
	return (
		typeof value === "object" &&
		value !== null &&
		"role" in value &&
		"content" in value &&
		Array.isArray((value as { content?: unknown }).content)
	)
}

function estimateVsCodeLmInputTokens(
	messages: vscode.LanguageModelChatMessage[],
	tools: vscode.LanguageModelChatTool[],
): number {
	const serializedMessages = messages
		.map((message) => `${String(message.role)}:${message.name ?? ""}:${extractTextCountFromMessage(message)}`)
		.join("\n")
	const serializedTools = tools.length > 0 ? JSON.stringify(tools) : ""

	return estimateTokens([serializedMessages, serializedTools].filter(Boolean).join("\n"))
}

function isVsCodeLmStatefulMarkerChunk(chunk: unknown): boolean {
	return getVsCodeLmMetadataMimeType(chunk) === VSCODE_LM_STATEFUL_MARKER_MIME_TYPE
}

function encodeVsCodeLmStatefulMarker(chunk: unknown): string | undefined {
	if (getVsCodeLmMetadataMimeType(chunk) !== VSCODE_LM_STATEFUL_MARKER_MIME_TYPE) {
		return undefined
	}

	const data = (chunk as { data?: unknown }).data
	return data instanceof Uint8Array && data.length > 0 ? Buffer.from(data).toString("base64") : undefined
}

function toVsCodeLmInstructionMessages(
	fragments: readonly ApiInstructionFragment[],
): vscode.LanguageModelChatMessage[] {
	// VS Code 1.125.0 exposes User and Assistant constructors only. Keep the
	// fragment order and project every instruction role through one User fallback.
	const content = fragments.map(({ content }) => content).join("")
	return content ? [vscode.LanguageModelChatMessage.User(content)] : []
}

function buildVsCodeLmModelInfo(
	client: vscode.LanguageModelChat,
	configuredContextSize?: ProviderSettings["vsCodeLmContextSize"],
): ModelInfo {
	const staticInfo = getVscodeLlmModelInfo(client)
	const contextWindow = getVscodeLlmContextWindow(client, configuredContextSize)

	return applyCopilotToolPreferences(client, {
		...openAiModelInfoSaneDefaults,
		...staticInfo,
		maxTokens: staticInfo?.maxTokens ?? -1,
		contextWindow,
		contextWindowIncludesOutput: false,
		supportsImages: staticInfo?.supportsImages ?? false,
		supportsPromptCache: staticInfo?.supportsPromptCache ?? true,
		inputPrice: staticInfo?.inputPrice ?? 0,
		outputPrice: staticInfo?.outputPrice ?? 0,
		description: [client.name, client.vendor, client.family, client.version, client.id].filter(Boolean).join(" - "),
	})
}

/**
 * Handles interaction with VS Code's Language Model API for chat-based operations.
 * This handler extends BaseProvider to provide VS Code LM specific functionality.
 *
 * @extends {BaseProvider}
 *
 * @remarks
 * The handler manages a VS Code language model chat client and provides methods to:
 * - Create and manage chat client instances
 * - Stream messages using VS Code's Language Model API
 * - Retrieve model information
 *
 * @example
 * ```typescript
 * const options = {
 *   vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-4" }
 * };
 * const handler = new VsCodeLmHandler(options);
 *
 * // Stream a conversation
 * const systemPrompt = "You are a helpful assistant";
 * const messages = [{ role: "user", content: "Hello!" }];
 * for await (const chunk of handler.createMessage(systemPrompt, messages)) {
 *   console.log(chunk);
 * }
 * ```
 */
export class VsCodeLmHandler extends BaseProvider implements SingleCompletionHandler {
	readonly streamCapabilities = { cancellation: true } as const
	protected options: ApiHandlerOptions
	private client: vscode.LanguageModelChat | null
	/** A model-catalog refresh applies at the next new step, not between capture and dispatch/retry. */
	private preparedClient: vscode.LanguageModelChat | undefined
	private readonly lifetime = new AbortController()
	private disposables: vscode.Disposable[]
	private currentRequestCancellation: vscode.CancellationTokenSource | null
	private currentRequestControl: LinkedAbortController | null
	private currentRequestSignalCleanup: (() => void) | null
	private currentResponseStatefulMarker: string | undefined

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options
		this.client = null
		this.disposables = []
		this.currentRequestCancellation = null
		this.currentRequestControl = null
		this.currentRequestSignalCleanup = null
		this.currentResponseStatefulMarker = undefined

		try {
			this.disposables.push(retainVsCodeLmClientOwner(() => (this.client = null)))
		} catch (error) {
			// Ensure cleanup if constructor fails
			this.dispose()

			throw new Error(
				`Alpha <Language Model API>: Failed to initialize handler: ${error instanceof Error ? error.message : "Unknown error"}`,
			)
		}
	}
	/**
	 * Initializes the VS Code Language Model client.
	 * This method is called during the constructor to set up the client.
	 * This useful when the client is not created yet and call getModel() before the client is created.
	 * @returns Promise<void>
	 * @throws Error when client initialization fails
	 */
	async initializeClient(): Promise<void> {
		try {
			// Check if the client is already initialized
			if (this.client) {
				return
			}
			// Create a new client instance
			await this.getClient()
		} catch (error) {
			// Handle errors during client initialization
			const errorMessage = error instanceof Error ? error.message : "Unknown error"
			console.error("Alpha <Language Model API>: Client initialization failed:", errorMessage)
			throw wrapVsCodeLmClientError(
				`Alpha <Language Model API>: Failed to initialize client: ${errorMessage}`,
				error,
			)
		}
	}

	async prepareModel(metadata?: ApiStreamRequestMetadata): Promise<void> {
		const deadline = getAbsoluteDeadline(metadata?.deadline)
		if (deadline !== undefined && deadline <= Date.now()) throw new ApiStreamDeadlineError()
		const control = createLinkedAbortController(metadata)
		try {
			const client = await this.getClient(control.signal)
			throwIfVsCodeLmRequestAborted(control.signal, "model-selection")
			this.lifetime.signal.throwIfAborted()
			this.preparedClient = client
		} finally {
			control.dispose()
		}
	}

	setReasoningOptions(settings: Pick<ProviderSettings, "enableReasoningEffort" | "reasoningEffort">): void {
		this.options = {
			...this.options,
			enableReasoningEffort: settings.enableReasoningEffort,
			reasoningEffort: settings.reasoningEffort,
		}
	}
	/**
	 * Creates a language model chat client based on the provided selector.
	 *
	 * @param selector - Selector criteria to filter language model chat instances
	 * @returns Promise resolving to a unique matching language model chat instance
	 * @throws Error when no matching models are found with the given selector
	 *
	 * @example
	 * const selector = { vendor: "copilot", family: "gpt-4o" };
	 * const chatClient = await createClient(selector);
	 */
	async createClient(selector: vscode.LanguageModelChatSelector): Promise<vscode.LanguageModelChat> {
		return withVsCodeLmSelectionTimeout(
			(signal) => this.selectClient(selector, signal),
			"VS Code LM model selection",
			this.lifetime.signal,
		)
	}

	private async selectClient(
		selector: vscode.LanguageModelChatSelector,
		signal: AbortSignal,
	): Promise<vscode.LanguageModelChat> {
		try {
			if (
				!selector ||
				typeof selector !== "object" ||
				Array.isArray(selector) ||
				Object.values(selector).some(
					(value) => value !== undefined && (typeof value !== "string" || value.trim().length === 0),
				)
			) {
				throw invalidVsCodeLmSelector()
			}
			if (!vscode.lm?.selectChatModels) {
				throw invalidVsCodeLmSelector("VS Code Language Model API is not available in this VS Code build.")
			}

			// Prefer an exact host ID before catalog-family compatibility. Copilot's
			// Auto route can report the same family/version as an explicitly chosen model.
			// Saved IDs and versions remain exact bindings without catalog fallback.
			const catalogModelId =
				selector.vendor === "copilot" && selector.family && !selector.id && !selector.version
					? getVscodeLlmExactModelId(selector)
					: undefined
			const models = await subscribeToVsCodeLmSelection(catalogModelId ? { vendor: "copilot" } : selector, signal)

			const selectorEntries = Object.entries(selector).filter(
				(entry): entry is [keyof vscode.LanguageModelChatSelector, string] =>
					typeof entry[1] === "string" && entry[1].length > 0,
			)
			let matches = (models ?? []).filter((model) =>
				catalogModelId
					? model.vendor === "copilot" &&
						model.id !== "auto" &&
						getVscodeLlmExactModelId(model) === catalogModelId
					: selectorEntries.every(([key, value]) => model[key] === value),
			)
			if (catalogModelId) {
				const exactMatches = matches.filter((model) => model.id === catalogModelId)
				if (exactMatches.length > 0) matches = exactMatches
			}

			if (matches.length === 1) {
				return matches[0]
			}

			if (matches.length > 1) {
				const action = catalogModelId
					? "Enable only one matching model with 'Chat: Manage Language Models', or choose another model in Alpha settings."
					: "Choose a model with a unique id."
				throw invalidVsCodeLmSelector(
					`The VS Code language model selector '${stringifyVsCodeLmModelSelector(selector) || "<all models>"}' is ambiguous and matched ${matches.length} models. ${action}`,
				)
			}

			if (isGpt56Selector(selector) && isVersionBefore(vscode.version, VSCODE_GPT_56_MIN_VERSION)) {
				throw invalidVsCodeLmSelector(
					`GPT-5.6 models through the VS Code Language Model API require VS Code ${VSCODE_GPT_56_MIN_VERSION} or newer (current: ${vscode.version}). Update VS Code, then enable the model with 'Chat: Manage Language Models'.`,
				)
			}

			if (selectorEntries.length === 0) {
				throw invalidVsCodeLmSelector(
					"No VS Code language models are available in this window. Sign in to GitHub Copilot in this window and enable a model with 'Chat: Manage Language Models'.",
				)
			}

			throw invalidVsCodeLmSelector()
		} catch (error) {
			if (error === staleSelection) throw error
			const errorMessage = error instanceof Error ? error.message : "Unknown error"
			throw wrapVsCodeLmClientError(`Alpha <Language Model API>: Failed to select model: ${errorMessage}`, error)
		}
	}

	/**
	 * Creates and streams a message using the VS Code Language Model API.
	 *
	 * @param systemPrompt - The system prompt to initialize the conversation context
	 * @param messages - An array of message parameters following the Anthropic message format
	 * @param metadata - Optional metadata for the message
	 *
	 * @yields {ApiStream} An async generator that yields either text chunks or tool calls from the model response
	 *
	 * @throws {Error} When vsCodeLmModelSelector option is not provided
	 * @throws {Error} When the response stream encounters an error
	 *
	 * @remarks
	 * This method handles the initialization of the VS Code LM client if not already created,
	 * converts the messages to VS Code LM format, and streams the response chunks.
	 * Tool calls handling is currently a work in progress.
	 */
	dispose(): void {
		this.lifetime.abort()
		for (const disposable of this.disposables) {
			disposable.dispose()
		}
		this.disposables = []

		this.ensureCleanState()
		this.preparedClient = undefined
	}

	/**
	 * Implements the ApiHandler countTokens interface method
	 * Provides token counting for Anthropic content blocks
	 *
	 * @param content The content blocks to count tokens for
	 * @returns A promise resolving to the token count
	 */
	override async countTokens(
		content: Array<Anthropic.Messages.ContentBlockParam>,
		metadata?: ApiHandlerCountTokensMetadata,
	): Promise<number> {
		this.lifetime.signal.throwIfAborted()
		if (metadata?.signal?.aborted) {
			throw getAbortSignalReason(metadata.signal)
		}

		// This content-only interface also receives assistant tool calls during
		// compaction. The User projection omits tool_use blocks, so count their
		// complete JSON instead; generation still replays native ordered parts.
		const countableContent = content.map((block) =>
			block.type === "tool_use" ? { type: "text" as const, text: JSON.stringify(block) } : block,
		)
		const [message] = convertToVsCodeLmMessages([{ role: "user", content: countableContent }])
		// A text fallback can be estimated locally. Media token cost depends on its
		// dimensions, so a failed provider count uses the full selected context as
		// a safety floor rather than silently undercounting and overrunning it.
		const fallbackFloor = hasAnthropicImageContent(content) ? this.getModel().info.contextWindow : 0
		return message ? this.internalCountTokens(message, fallbackFloor, metadata) : 0
	}

	/**
	 * Private implementation of token counting used internally by VsCodeLmHandler
	 */
	private async internalCountTokens(
		text: string | vscode.LanguageModelChatMessage,
		fallbackFloor = 0,
		metadata?: ApiHandlerCountTokensMetadata,
	): Promise<number> {
		const estimatedTokens =
			typeof text === "string"
				? estimateConservativeTokens(text)
				: isLanguageModelChatMessageLike(text)
					? estimateConservativeTokens(extractTextCountFromMessage(text))
					: 1
		const normalizedFallbackFloor =
			Number.isFinite(fallbackFloor) && fallbackFloor > 0 ? Math.ceil(fallbackFloor) : 0
		const fallbackTokens = Math.max(estimatedTokens, normalizedFallbackFloor)
		const useFallback = () => {
			if (metadata?.signal?.aborted) {
				throw getAbortSignalReason(metadata.signal)
			}
			return fallbackTokens
		}

		if (metadata?.signal?.aborted) {
			throw getAbortSignalReason(metadata.signal)
		}

		// Check for required dependencies
		const client = this.preparedClient ?? this.client
		if (!client) {
			console.warn("Alpha <Language Model API>: No client available for token counting")
			return useFallback()
		}

		// Validate input
		if (!text || fallbackTokens === 0) {
			return 0
		}

		if (typeof text !== "string" && !isLanguageModelChatMessageLike(text)) {
			console.warn("Alpha <Language Model API>: Invalid input type for token counting")
			return useFallback()
		}

		const remoteDeadline = getAbsoluteDeadline(metadata?.remoteDeadline)
		if (remoteDeadline !== undefined && remoteDeadline <= Date.now()) {
			return useFallback()
		}

		// Token counting can involve the same provider backend as generation. Keep it cancellable,
		// but isolate count-token cancellation from the main request token.
		const tempCancellation = new vscode.CancellationTokenSource()
		const timeoutDeadline = Date.now() + getVsCodeLmTokenCountTimeout()
		const requestControl = createLinkedAbortController({
			signal: metadata?.signal,
			deadline: remoteDeadline === undefined ? timeoutDeadline : Math.min(timeoutDeadline, remoteDeadline),
		})
		const countSignal = this.withLifetime(requestControl.signal)
		const disposeSignalBridge = bridgeAbortSignalToVsCodeCancellation(countSignal, tempCancellation)
		let linkedCancellation: vscode.Disposable | undefined

		if (this.currentRequestCancellation) {
			linkedCancellation = this.currentRequestCancellation.token.onCancellationRequested(() => {
				tempCancellation.cancel()
				if (!requestControl.signal.aborted) {
					requestControl.controller.abort(new vscode.CancellationError())
				}
			})
		}

		try {
			if (metadata?.signal?.aborted) {
				throw getAbortSignalReason(metadata.signal)
			}
			if (remoteDeadline !== undefined && remoteDeadline <= Date.now()) {
				return useFallback()
			}

			const tokenCount = await raceApiStreamAbort(client.countTokens(text, tempCancellation.token), countSignal)

			this.lifetime.signal.throwIfAborted()
			if (metadata?.signal?.aborted) {
				throw getAbortSignalReason(metadata.signal)
			}
			if (tokenCount === undefined) {
				return useFallback()
			}

			// Validate the result
			if (typeof tokenCount !== "number" || !Number.isFinite(tokenCount)) {
				console.warn("Alpha <Language Model API>: Non-numeric token count received:", tokenCount)
				return useFallback()
			}

			if (tokenCount <= 0) {
				console.warn("Alpha <Language Model API>: Non-positive token count received:", tokenCount)
				return useFallback()
			}

			return Math.ceil(tokenCount)
		} catch (error) {
			this.lifetime.signal.throwIfAborted()
			if (metadata?.signal?.aborted) {
				throw getAbortSignalReason(metadata.signal)
			}

			// Handle specific error types
			if (error instanceof vscode.CancellationError) {
				return useFallback()
			}

			const errorMessage = error instanceof Error ? error.message : "Unknown error"
			console.warn("Alpha <Language Model API>: Token counting failed:", errorMessage)

			return useFallback()
		} finally {
			linkedCancellation?.dispose()
			disposeSignalBridge()
			requestControl.dispose()
			tempCancellation.dispose()
		}
	}

	private ensureCleanState(): void {
		const cancellation = this.currentRequestCancellation
		const requestControl = this.currentRequestControl
		const signalCleanup = this.currentRequestSignalCleanup
		this.currentRequestCancellation = null
		this.currentRequestControl = null
		this.currentRequestSignalCleanup = null
		signalCleanup?.()
		if (requestControl) {
			if (!requestControl.signal.aborted) {
				requestControl.controller.abort(new vscode.CancellationError())
			}
			requestControl.dispose()
		}

		if (cancellation) {
			cancellation.cancel()
			cancellation.dispose()
		}
	}

	private finishRequest(
		cancellation: vscode.CancellationTokenSource,
		requestControl: LinkedAbortController,
		disposeSignalBridge: () => void,
		streamCompleted: boolean,
	): void {
		// A host may ignore cancellation after admission. Settle our abort waits
		// before disposing the bridge, even if the VS Code token is already cancelled.
		if (!streamCompleted && !requestControl.signal.aborted) {
			requestControl.controller.abort(new vscode.CancellationError())
		}
		disposeSignalBridge()
		requestControl.dispose()

		// A superseding request may already have cancelled and disposed this source.
		// Its predecessor must never clear or cancel the new request's source.
		if (this.currentRequestCancellation !== cancellation) {
			return
		}

		this.currentRequestCancellation = null
		this.currentRequestControl = null
		this.currentRequestSignalCleanup = null
		cancellation.dispose()
	}

	private withLifetime(signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
	}

	private async getClient(signal?: AbortSignal): Promise<vscode.LanguageModelChat> {
		this.lifetime.signal.throwIfAborted()
		if (signal) {
			throwIfVsCodeLmRequestAborted(signal, "model-selection")
		}
		if (this.client) return this.client

		try {
			const selector = this.options.vsCodeLmModelSelector || {}
			const key = getVsCodeLmClientCacheKey(selector)
			return await withVsCodeLmSelectionTimeout(
				async (selectionSignal, generation) => {
					const client = vsCodeLmClientCache.get(key) ?? (await this.selectClient(selector, selectionSignal))
					selectionSignal.throwIfAborted()
					if (generation === vsCodeLmClientCacheGeneration && this.disposables.length) {
						rememberVsCodeLmClient(key, client)
						this.client = client
					}
					return client
				},
				"VS Code LM model selection",
				this.withLifetime(signal),
			)
		} catch (error) {
			if (signal?.aborted) {
				throw getVsCodeLmRequestAbortError(signal, "model-selection")
			}
			const message = error instanceof Error ? error.message : "Unknown error"
			console.error("Alpha <Language Model API>: Client creation failed:", message)
			throw wrapVsCodeLmClientError(`Alpha <Language Model API>: Failed to create client: ${message}`, error)
		}
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		// Ensure clean state before starting a new request
		this.ensureCleanState()
		this.currentResponseStatefulMarker = undefined

		// Own cancellation locally. A previous generator can finish after this one
		// starts, so its cleanup must not dereference and cancel this request.
		const requestControl = createLinkedAbortController(metadata)
		const callerDeadline = getAbsoluteDeadline(metadata?.deadline)
		if (callerDeadline !== undefined && callerDeadline <= Date.now() && !requestControl.signal.aborted) {
			requestControl.controller.abort(new ApiStreamDeadlineError())
		}
		const requestCancellation = new vscode.CancellationTokenSource()
		this.currentRequestCancellation = requestCancellation
		this.currentRequestControl = requestControl
		const disposeSignalBridge = bridgeAbortSignalToVsCodeCancellation(requestControl.signal, requestCancellation)
		this.currentRequestSignalCleanup = disposeSignalBridge
		let streamCompleted = false
		let toolValidationFailed = false
		let semanticOutputObserved = false
		let responseStatefulMarker: string | undefined
		let responseIterator: AsyncIterator<unknown> | undefined
		let streamIdleTimeout: ApiRequestIdleTimeout | undefined
		let requestFinished = false
		let requestPhase: VsCodeLmRequestPhase = "model-selection"
		const onRequestPhase = metadata?.onRequestPhase
		const notifyRequestPhase = () => {
			if (!onRequestPhase) return
			try {
				void Promise.resolve(onRequestPhase(requestPhase)).catch(() => undefined)
			} catch {
				// Diagnostic callbacks do not own request outcome, cancellation or cleanup.
			}
		}

		// Keep response parts for providers that do not report terminal usage metadata.
		// Joining once avoids quadratic concatenation during long streamed responses.
		const accumulatedText: string[] = []
		let reportedUsage: VsCodeLmUsage | undefined

		try {
			notifyRequestPhase()
			throwIfVsCodeLmRequestAborted(requestControl.signal, requestPhase)

			const client: vscode.LanguageModelChat =
				this.preparedClient ?? (await this.getClient(requestControl.signal))
			throwIfVsCodeLmRequestAborted(requestControl.signal, requestPhase)

			// Convert Anthropic messages to VS Code LM messages
			const vsCodeLmMessages: vscode.LanguageModelChatMessage[] = [
				...(metadata?.instructionFragments !== undefined
					? toVsCodeLmInstructionMessages(metadata.instructionFragments)
					: [vscode.LanguageModelChatMessage.User(systemPrompt)]),
				...convertToVsCodeLmMessages(messages, client),
			]
			const tools = convertToVsCodeLmTools(metadata?.tools ?? [])
			// Create the response stream with required options
			const requestOptions: VsCodeLmCompatibleRequestOptions = {
				justification: `Alpha would like to use '${client.name}' from '${client.vendor}', Click 'Allow' to proceed.`,
			}
			if (typeof Reflect.get(vscode, "LanguageModelThinkingPart") === "function") {
				// Copilot omits opaque replay state unless requested, independently of effort settings.
				// VS Code 1.125/1.138 forward this optional field without proposal enablement.
				// Verified 2026-10-25: microsoft/vscode@4f383697191fef7129052d5396d5709d5799934a.
				requestOptions.includeEncryptedThinking = true
			}

			applyVsCodeLmModelConfiguration(requestOptions, getVsCodeLmModelConfiguration(client, this.options), client)

			if (tools.length > 0) {
				requestOptions.tools = tools
			}

			requestPhase = "request-admission"
			notifyRequestPhase()
			throwIfVsCodeLmRequestAborted(requestControl.signal, requestPhase)
			const responseAdmission = Promise.resolve(
				client.sendRequest(vsCodeLmMessages, requestOptions, requestCancellation.token),
			).then((response) => {
				if (response) {
					const iterator = response.stream[Symbol.asyncIterator]()
					if (requestFinished) closeVsCodeLmResponseIterator(iterator)
					else responseIterator = iterator
				}
				return response
			})
			const timeoutMs = getApiRequestTimeout()
			const response = await withApiRequestTimeout(
				raceApiStreamAbort(responseAdmission, requestControl.signal),
				`VS Code LM request for ${client.name}`,
				timeoutMs,
				() => requestCancellation.cancel(),
			)
			throwIfVsCodeLmRequestAborted(requestControl.signal, requestPhase)
			if (!response) {
				throw new vscode.CancellationError()
			}

			// Consume the stream and handle both text and tool call chunks
			responseIterator ??= response.stream[Symbol.asyncIterator]()
			streamIdleTimeout = new ApiRequestIdleTimeout(
				`VS Code LM response stream for ${client.name}`,
				timeoutMs,
				() => requestCancellation.cancel(),
			)
			requestPhase = "first-response-chunk"
			notifyRequestPhase()

			while (true) {
				throwIfVsCodeLmRequestAborted(requestControl.signal, requestPhase)
				const nextChunk = await streamIdleTimeout.wait(
					raceApiStreamAbort(responseIterator.next(), requestControl.signal),
				)
				throwIfVsCodeLmRequestAborted(requestControl.signal, requestPhase)
				if (!nextChunk) {
					throw new vscode.CancellationError()
				}

				if (nextChunk.done) {
					streamCompleted = true
					break
				}

				const chunk = nextChunk.value
				const isToolIntent = isVsCodeLmToolCallIntent(chunk)
				if (requestPhase !== "response-stream") {
					requestPhase = "response-stream"
					notifyRequestPhase()
				}
				// Once recognized tool intent is lost, retain only continuation/usage
				// metadata. Later semantic output must not authorize further effects.
				if (
					toolValidationFailed &&
					(isToolIntent ||
						typeof chunk === "string" ||
						isVsCodeLmThinkingPartLike(chunk) ||
						isLanguageModelTextPartLike(chunk) ||
						(getVsCodeLmMetadataMimeType(chunk) !== "usage" && !isVsCodeLmStatefulMarkerChunk(chunk)))
				) {
					continue
				}
				if (typeof chunk === "string") {
					semanticOutputObserved ||= chunk.length > 0
					accumulatedText.push(chunk)
					if (chunk.length > 0) reportedUsage = undefined
					yield {
						type: "text",
						text: chunk,
					}
				} else if (!isToolIntent && isVsCodeLmThinkingPartLike(chunk)) {
					const thinkingText = getVsCodeLmThinkingText(chunk)
					const vscodeLmThinking = snapshotVscodeLmThinking({
						value: chunk.value,
						id: chunk.id,
						metadata: chunk.metadata,
						modelId: client.id,
						modelVendor: client.vendor,
						modelVersion: client.version,
					})
					if (thinkingText.length === 0 && !vscodeLmThinking) {
						continue
					}

					if (thinkingText.length > 0) {
						accumulatedText.push(thinkingText)
						semanticOutputObserved = true
						reportedUsage = undefined
					}
					yield {
						type: "reasoning",
						text: thinkingText,
						...(vscodeLmThinking ? { vscodeLmThinking } : {}),
					}
				} else if (!isToolIntent && isLanguageModelTextPartLike(chunk)) {
					// Validate text part value
					if (typeof chunk.value !== "string") {
						console.warn("Alpha <Language Model API>: Invalid text part value received")
						continue
					}

					accumulatedText.push(chunk.value)
					semanticOutputObserved ||= chunk.value.length > 0
					if (chunk.value.length > 0) reportedUsage = undefined
					yield {
						type: "text",
						text: chunk.value,
					}
				} else if (isToolIntent) {
					semanticOutputObserved = true
					const call = serializeVsCodeLmToolCall(chunk, client)
					if (!call.ok || tools.length === 0) {
						toolValidationFailed = true
						yield createApiStreamError({
							code: "InvalidToolCall",
							message: call.ok
								? "VS Code LM returned a tool call when no tools were offered."
								: call.message,
							retryable: false,
							semanticOutputObserved,
							phase: requestPhase,
							requestId: metadata?.requestId,
							attemptId: metadata?.attemptId,
							metadata: {
								...(typeof chunk.callId === "string" ? { callId: chunk.callId.slice(0, 256) } : {}),
								...(typeof chunk.name === "string" ? { toolName: chunk.name.slice(0, 256) } : {}),
							},
						})
						continue
					}
					accumulatedText.push(call.arguments)
					reportedUsage = undefined
					yield {
						type: "tool_call",
						id: call.id,
						name: call.name,
						arguments: call.arguments,
						...(call.providerItem ? { providerItem: call.providerItem } : {}),
					}
					yield { type: "tool_call_end", id: call.id }
				} else if (getVsCodeLmMetadataMimeType(chunk) === "usage") {
					const usage = getVsCodeLmUsage(chunk)
					if (usage) {
						reportedUsage = usage
					}
				} else if (isVsCodeLmStatefulMarkerChunk(chunk)) {
					const marker = encodeVsCodeLmStatefulMarker(chunk)
					if (marker) {
						responseStatefulMarker = marker
					}
				} else {
					console.warn("Alpha <Language Model API>: Unknown chunk type received")
				}
			}

			throwIfVsCodeLmRequestAborted(requestControl.signal, requestPhase)
			if (this.currentRequestCancellation === requestCancellation) {
				this.currentResponseStatefulMarker = responseStatefulMarker
			}

			// VS Code 1.125.0's Copilot provider reports authoritative usage in a terminal
			// LanguageModelDataPart. Avoid re-tokenizing the completed response here: countTokens
			// can call the provider backend and otherwise delays the visible completion boundary.
			yield {
				type: "usage",
				usageSource: reportedUsage ? "provider" : "estimate",
				...(reportedUsage ?? {
					inputTokens: estimateVsCodeLmInputTokens(vsCodeLmMessages, tools),
					outputTokens: estimateTokens(accumulatedText.join("")),
				}),
			}
		} catch (error: unknown) {
			if (requestControl.signal.aborted) {
				const abortError = getVsCodeLmRequestAbortError(requestControl.signal, requestPhase)
				if (abortError instanceof vscode.CancellationError) {
					throw new Error("Alpha <Language Model API>: Request cancelled by user")
				}
				throw abortError
			}

			if (error instanceof vscode.CancellationError) {
				throw new Error("Alpha <Language Model API>: Request cancelled by user")
			}

			// Codex 8011b92b retains billed usage on incomplete responses. The VS Code
			// host can deliver usage before a separate stream error.
			if (!streamCompleted && reportedUsage) {
				yield { type: "usage", usageSource: "provider", ...reportedUsage }
			}

			if (error instanceof Error) {
				throw normalizeVsCodeLmStreamError(error, requestPhase, semanticOutputObserved)
			}
			throw Object.assign(
				new Error(`Alpha <Language Model API>: Response stream error: ${getApiStreamErrorMessage(error)}`),
				normalizeApiStreamErrorMetadata(error, metadata),
				{ phase: requestPhase, semanticOutputObserved },
			)
		} finally {
			requestFinished = true
			streamIdleTimeout?.dispose()
			// Keep observed state on the matching response even if cancellation or a
			// host error interrupts draining. A predecessor cannot overwrite its successor.
			if (this.currentRequestCancellation === requestCancellation) {
				this.currentResponseStatefulMarker = responseStatefulMarker
			}
			if (!streamCompleted) {
				closeVsCodeLmResponseIterator(responseIterator)
			}
			this.finishRequest(requestCancellation, requestControl, disposeSignalBridge, streamCompleted)
		}
	}

	/**
	 * Returns the opaque continuation marker emitted for the latest response.
	 * Task persistence stores it on the matching assistant message so VS Code can
	 * reconnect subsequent tool outputs to the server-side function calls.
	 */
	getStatefulMarker(): string | undefined {
		return this.currentResponseStatefulMarker
	}

	// Return model information based on the current client state
	override getModel(): {
		id: string
		instructionModelId?: string
		info: ModelInfo
		toolIdentity?: ModelToolIdentity
	} {
		const client = this.preparedClient ?? this.client
		if (client) {
			// Validate client properties
			const requiredProps = {
				id: client.id,
				vendor: client.vendor,
				family: client.family,
				version: client.version,
				maxInputTokens: client.maxInputTokens,
			}

			// Log any missing properties for debugging
			for (const [prop, value] of Object.entries(requiredProps)) {
				if (!value && value !== 0) {
					console.warn(`Alpha <Language Model API>: Client missing ${prop} property`)
				}
			}

			// Construct model ID using available information
			const modelParts = [client.vendor, client.family, client.version].filter(Boolean)

			const modelId = client.id || modelParts.join(SELECTOR_SEPARATOR)

			const modelInfo = buildVsCodeLmModelInfo(client, this.options.vsCodeLmContextSize)

			return {
				id: modelId,
				instructionModelId: client.family || "vscode-lm",
				info: modelInfo,
				toolIdentity: { provider: "vscode-lm", vendor: client.vendor, family: client.family, id: client.id },
			}
		}

		// Fallback when no client is available
		const fallbackId = this.options.vsCodeLmModelSelector
			? stringifyVsCodeLmModelSelector(this.options.vsCodeLmModelSelector)
			: "vscode-lm"

		const info = applyCopilotToolPreferences(
			{ id: fallbackId },
			{
				...openAiModelInfoSaneDefaults,
				...getVscodeLlmModelInfo(this.options.vsCodeLmModelSelector ?? {}),
				contextWindow: getVscodeLlmContextWindow(
					this.options.vsCodeLmModelSelector ?? {},
					this.options.vsCodeLmContextSize,
				),
				contextWindowIncludesOutput: false,
				description: `VSCode Language Model (Fallback): ${fallbackId}`,
			},
		)

		return {
			id: fallbackId,
			info,
			toolIdentity: { provider: "vscode-lm", id: fallbackId },
		}
	}

	async completePrompt(prompt: string, caller?: ApiHandlerSingleCompletionMetadata): Promise<string> {
		const metadata = { ...caller, signal: this.withLifetime(caller?.signal) }
		let cancellation: vscode.CancellationTokenSource | undefined
		let responseIterator: AsyncIterator<unknown> | undefined
		let streamIdleTimeout: ApiRequestIdleTimeout | undefined
		let streamCompleted = false
		let disposeSignalBridge: (() => void) | undefined
		let requestFinished = false

		try {
			throwIfSingleCompletionAborted(metadata)
			const client = await awaitSingleCompletion(this.getClient(metadata?.signal), metadata)
			const requestCancellation = new vscode.CancellationTokenSource()
			cancellation = requestCancellation
			disposeSignalBridge = bridgeAbortSignalToVsCodeCancellation(metadata?.signal, requestCancellation)
			throwIfSingleCompletionAborted(metadata)
			const requestOptions: vscode.LanguageModelChatRequestOptions = {}
			applyVsCodeLmModelConfiguration(requestOptions, getVsCodeLmModelConfiguration(client, this.options), client)
			const responseAdmission = Promise.resolve(
				client.sendRequest(
					[vscode.LanguageModelChatMessage.User(prompt)],
					requestOptions,
					requestCancellation.token,
				),
			).then((response) => {
				if (response) {
					const iterator = response.stream[Symbol.asyncIterator]()
					if (requestFinished) closeVsCodeLmResponseIterator(iterator)
					else responseIterator = iterator
				}
				return response
			})
			const timeoutMs = getApiRequestTimeout()
			const response = await withApiRequestTimeout(
				awaitSingleCompletion(responseAdmission, metadata),
				`VS Code LM completion request for ${client.name}`,
				timeoutMs,
				() => requestCancellation.cancel(),
			)
			let result = ""
			responseIterator ??= response.stream[Symbol.asyncIterator]()
			streamIdleTimeout = new ApiRequestIdleTimeout(
				`VS Code LM completion stream for ${client.name}`,
				timeoutMs,
				() => requestCancellation.cancel(),
			)

			while (true) {
				throwIfSingleCompletionAborted(metadata)
				const nextChunk = await streamIdleTimeout.wait(awaitSingleCompletion(responseIterator.next(), metadata))

				if (nextChunk.done) {
					streamCompleted = true
					break
				}

				const chunk = nextChunk.value
				if (typeof chunk === "string") {
					result += chunk
				} else if (isVsCodeLmThinkingPartLike(chunk)) {
					// Single-completion callers request answer text only.
					continue
				} else if (isLanguageModelTextPartLike(chunk)) {
					result += chunk.value
				}
			}
			return result
		} catch (error) {
			throwIfSingleCompletionAborted(metadata)
			if (error instanceof Error) {
				throw wrapVsCodeLmClientError(`VSCode LM completion error: ${error.message}`, error)
			}
			throw error
		} finally {
			requestFinished = true
			streamIdleTimeout?.dispose()
			disposeSignalBridge?.()
			if (!streamCompleted) {
				if (cancellation && !cancellation.token.isCancellationRequested) {
					cancellation.cancel()
				}
				closeVsCodeLmResponseIterator(responseIterator)
			}
			cancellation?.dispose()
		}
	}
}

let pendingVsCodeLmModels: ReturnType<typeof discoverVsCodeLmModels> | undefined

export function getVsCodeLmModels() {
	// Settings can refresh from several panels while host discovery is pending.
	// A new catalog gets its own deadline. An older refresh can finish later.
	if (pendingVsCodeLmModels) return pendingVsCodeLmModels
	const refresh = discoverVsCodeLmModels().finally(() => {
		if (pendingVsCodeLmModels === refresh) pendingVsCodeLmModels = undefined
	})
	pendingVsCodeLmModels = refresh
	return refresh
}

async function discoverVsCodeLmModels() {
	try {
		// An unscoped selector waits for every VS Code vendor, including unrelated providers.
		const models =
			(await withVsCodeLmSelectionTimeout(
				(signal) => subscribeToVsCodeLmSelection({ vendor: "copilot" }, signal),
				"VS Code LM model list refresh",
			)) || []
		// Live selectors are the authority for account-specific routing. Static
		// catalog entries describe capabilities, but must never become clickable
		// when the current VS Code window did not return them.
		// This selector represents the Copilot API; hide unrelated VS Code vendors such as copilotid.
		return mergeVscodeLlmModels(
			models
				.filter(({ vendor }) => vendor.toLowerCase() === "copilot")
				.map(({ vendor, family, version, id, name, maxInputTokens }) => ({
					vendor,
					family,
					version,
					id,
					name,
					maxInputTokens,
				})),
		)
	} catch (error) {
		console.error("Error fetching VS Code LM models:", normalizeApiStreamErrorMetadata(error))
		return []
	}
}
