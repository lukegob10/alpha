import { getEventListeners } from "node:events"
import type { Mock } from "vitest"

const { mockGetApiRequestTimeoutSetting, mockCancellationSources, mockVsCodeVersion } = vi.hoisted(() => ({
	mockGetApiRequestTimeoutSetting: vi.fn(() => 600),
	mockVsCodeVersion: { value: "1.135.0" },
	mockCancellationSources: [] as Array<{
		token: {
			isCancellationRequested: boolean
			onCancellationRequested: import("vitest").Mock
		}
		cancel: import("vitest").Mock
		dispose: import("vitest").Mock
	}>,
}))

// Mocks must come first, before imports
vi.mock("vscode", () => {
	class MockLanguageModelTextPart {
		type = "text"
		constructor(public value: string) {}
	}

	class MockLanguageModelToolCallPart {
		type = "tool_call"
		constructor(
			public callId: string,
			public name: string,
			public input: any,
		) {}
	}

	class MockLanguageModelToolResultPart {
		constructor(
			public callId: string,
			public content: unknown[],
		) {}
	}

	class MockLanguageModelDataPart {
		static image(data: Uint8Array, mimeType: string) {
			return new MockLanguageModelDataPart(data, mimeType)
		}

		constructor(
			public data: Uint8Array,
			public mimeType: string,
		) {}
	}

	return {
		get version() {
			return mockVsCodeVersion.value
		},
		workspace: {
			onDidChangeConfiguration: vi.fn((_callback) => ({
				dispose: vi.fn(),
			})),
			getConfiguration: vi.fn(() => ({
				get: mockGetApiRequestTimeoutSetting,
			})),
		},
		CancellationTokenSource: vi.fn(function () {
			const token = {
				isCancellationRequested: false,
				onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
			}
			const source = {
				token,
				cancel: vi.fn(() => {
					token.isCancellationRequested = true
				}),
				dispose: vi.fn(),
			}
			mockCancellationSources.push(source)
			return source
		}),
		CancellationError: class CancellationError extends Error {
			constructor() {
				super("Operation cancelled")
				this.name = "CancellationError"
			}
		},
		LanguageModelChatMessage: {
			Assistant: vi.fn(function (content) {
				return {
					role: "assistant",
					content: Array.isArray(content) ? content : [new MockLanguageModelTextPart(content)],
				}
			}),
			User: vi.fn(function (content) {
				return {
					role: "user",
					content: Array.isArray(content) ? content : [new MockLanguageModelTextPart(content)],
				}
			}),
		},
		LanguageModelChatMessageRole: { Assistant: "assistant", User: "user" },
		LanguageModelTextPart: MockLanguageModelTextPart,
		LanguageModelThinkingPart: undefined,
		LanguageModelToolCallPart: MockLanguageModelToolCallPart,
		LanguageModelToolResultPart: MockLanguageModelToolResultPart,
		LanguageModelDataPart: MockLanguageModelDataPart,
		lm: {
			selectChatModels: vi.fn(),
			onDidChangeChatModels: vi.fn((_callback) => ({
				dispose: vi.fn(),
			})),
		},
	}
})

import * as vscode from "vscode"
import type OpenAI from "openai"
import { VsCodeLmHandler, getVsCodeLmModels } from "../vscode-lm"
import type { ApiHandlerOptions } from "../../../shared/api"
import { resolveTaskReasoning } from "../../../core/agent/TaskReasoning"
import { applySubagentSpawnOverrides } from "../../../core/agent/SubagentModelRouter"
import type { ModelRequestPhase, ProviderSettings } from "@alpha-code/types"
import type { Anthropic } from "@anthropic-ai/sdk"
import { createReadFileTool } from "../../../core/prompts/tools/native-tools/read_file"
import { ApiStreamDeadlineError, iterateApiStreamWithAbort } from "../../transform/stream"
import { ApiRequestTimeoutError } from "../utils/timeout-config"
import { countContextTokens, getEffectiveApiHistory, summarizeConversation } from "../../../core/condense"
import { getContextLimits, manageContext } from "../../../core/context-management"
import type { ApiMessage } from "../../../core/task-persistence/apiMessages"

const mockLanguageModelChat = {
	id: "test-model",
	name: "Test Model",
	vendor: "test-vendor",
	family: "test-family",
	version: "1.0",
	maxInputTokens: 4096,
	sendRequest: vi.fn(),
	countTokens: vi.fn(),
}

const mockCopilotGpt55LanguageModelChat = {
	...mockLanguageModelChat,
	id: "copilot-gpt-5.5",
	name: "GPT-5.5",
	vendor: "copilot",
	family: "gpt-5.5",
	version: "2026-06-01",
	maxInputTokens: 921_793,
}

const mockCopilotGpt53CodexLanguageModelChat = {
	...mockLanguageModelChat,
	id: "copilot-gpt-5.3-codex",
	name: "GPT-5.3-Codex",
	vendor: "copilot",
	family: "gpt-5.3-codex",
	version: "2026-06-01",
}

const mockCopilotGpt56TerraLanguageModelChat = {
	...mockLanguageModelChat,
	id: "gpt-5.6-terra",
	name: "GPT-5.6 Terra",
	vendor: "copilot",
	family: "gpt-5.6-terra",
	version: "gpt-5.6-terra",
	maxInputTokens: 921_793,
}

const mockCopilotClaudeOpus5LanguageModelChat = {
	...mockLanguageModelChat,
	id: "copilot-claude-opus-5",
	name: "Claude Opus 5",
	vendor: "copilot",
	family: "claude-opus-5",
	version: "claude-opus-5",
	maxInputTokens: 936_000,
}

const mockCopilotGrok46LanguageModelChat = {
	...mockLanguageModelChat,
	id: "copilot-grok-4.6",
	name: "Grok 4.6",
	vendor: "copilot",
	family: "grok-4.6",
	version: "grok-4.6",
	maxInputTokens: 425_001,
}

describe("VsCodeLmHandler", () => {
	let handler: VsCodeLmHandler
	const defaultOptions: ApiHandlerOptions = {
		vsCodeLmModelSelector: {
			vendor: "test-vendor",
			family: "test-family",
		},
	}

	function replaceHandler(options: ApiHandlerOptions) {
		handler.dispose()
		handler = new VsCodeLmHandler(options)
	}

	beforeEach(() => {
		vi.clearAllMocks()
		mockCancellationSources.length = 0
		mockGetApiRequestTimeoutSetting.mockReturnValue(600)
		mockVsCodeVersion.value = "1.135.0"
		handler = new VsCodeLmHandler(defaultOptions)
	})

	afterEach(() => {
		const modelChangeCallback = (vscode.lm.onDidChangeChatModels as Mock).mock.calls[0]?.[0]
		modelChangeCallback?.()
		handler.dispose()
	})

	describe("small Copilot context exhaustion", () => {
		const systemPrompt = "Keep the original request and the most recent instruction."
		const contextWindow = 200_000

		function history(tokensPerTurn: number): ApiMessage[] {
			return [
				...Array.from({ length: 8 }, (_, index): ApiMessage[] => [
					{ role: "user", content: `Instruction ${index}: retain answer=42.`, ts: index * 2 + 1 },
					{
						role: "assistant",
						content: `ARCHIVED_EVIDENCE_${index} ${"data".repeat(tokensPerTurn)}`,
						ts: index * 2 + 2,
					},
				]).flat(),
				{ role: "user", content: "Continue with answer=42.", ts: 17 },
			]
		}

		async function prepareSmallWindow() {
			handler.dispose()
			const model = {
				...mockLanguageModelChat,
				id: "copilot-claude-sonnet-4.6-context-exhaustion",
				name: "Claude Sonnet 4.6",
				vendor: "copilot",
				family: "claude-sonnet-4.6",
				maxInputTokens: 936_000,
				countTokens: vi.fn(async (value: string | vscode.LanguageModelChatMessage) =>
					Math.ceil((typeof value === "string" ? value : JSON.stringify(value)).length / 4),
				),
				sendRequest: vi.fn(
					async (
						messages: vscode.LanguageModelChatMessage[],
						_options: vscode.LanguageModelChatRequestOptions,
						_token: vscode.CancellationToken,
					) => {
						const tokens = Math.ceil(JSON.stringify(messages).length / 4)
						if (tokens > contextWindow) {
							throw new Error(
								`Request input ${tokens} exceeds the model's maximum context length of ${contextWindow} tokens`,
							)
						}
						return {
							stream: (async function* () {
								yield new vscode.LanguageModelTextPart(
									"Retain answer=42 and continue with the latest instruction.",
								)
							})(),
						}
					},
				),
			}
			;(vscode.lm.selectChatModels as Mock).mockResolvedValue([model])
			replaceHandler({
				vsCodeLmModelSelector: { vendor: model.vendor, family: model.family, id: model.id },
				vsCodeLmContextSize: contextWindow,
			})
			await handler.prepareModel()
			expect(handler.getModel().info).toMatchObject({ contextWindow, contextWindowIncludesOutput: false })
			return model
		}

		it.each([
			{
				label: "below the safety margin",
				tokensPerTurn: 21_000,
				automatic: true,
				status: undefined,
				receipt: "none",
			},
			{
				label: "at the compaction boundary",
				tokensPerTurn: 23_125,
				automatic: true,
				status: "reduced",
				receipt: "summary",
			},
			{
				label: "at the full input window",
				tokensPerTurn: 25_000,
				automatic: true,
				status: "reduced",
				receipt: "either",
			},
			{
				label: "past the window, including the summary request",
				tokensPerTurn: 27_500,
				automatic: true,
				status: "reduced",
				receipt: "retry-summary",
			},
			{
				label: "past the window with automatic summarization disabled",
				tokensPerTurn: 27_500,
				automatic: false,
				status: "reduced",
				receipt: "truncation",
			},
		])("settles $label with the 200k selection", async ({ tokensPerTurn, automatic, status, receipt }) => {
			const model = await prepareSmallWindow()
			const messages = history(tokensPerTurn)
			const original = structuredClone(messages)
			const before = await countContextTokens(messages, handler, systemPrompt)
			const result = await manageContext({
				messages,
				totalTokens: before,
				contextWindow,
				maxTokens: 0,
				apiHandler: handler,
				autoCondenseContext: automatic,
				autoCondenseContextPercent: 100,
				systemPrompt,
				taskId: "small-copilot-window",
			})
			expect(result.status).toBe(status)
			if (receipt === "summary" || receipt === "retry-summary") expect(result.condenseId).toBeDefined()
			if (receipt === "truncation") expect(result.truncationId).toBeDefined()
			if (receipt === "none" || !automatic) expect(model.sendRequest).not.toHaveBeenCalled()
			if (receipt === "retry-summary") {
				expect(model.sendRequest).toHaveBeenCalledTimes(2)
				expect(Math.ceil(JSON.stringify(model.sendRequest.mock.calls[0][0]).length / 4)).toBeGreaterThan(
					contextWindow,
				)
				expect(Math.ceil(JSON.stringify(model.sendRequest.mock.calls[1][0]).length / 4)).toBeLessThanOrEqual(
					contextWindow,
				)
			}
			const active = getEffectiveApiHistory(result.messages)
			const after = await countContextTokens(active, handler, systemPrompt)
			expect(after).toBeLessThanOrEqual(getContextLimits(contextWindow, 0).allowedTokens)
			if (status === "reduced") expect(after).toBeLessThan(before)
			expect(messages).toEqual(original)
			expect(result.messages.filter((message) => !message.isSummary && !message.isTruncationMarker)).toHaveLength(
				messages.length,
			)
			const text: string[] = []
			for await (const chunk of handler.createMessage(systemPrompt, active)) {
				if (chunk.type === "text") text.push(chunk.text)
			}
			expect(text.join("")).toContain("answer=42")
			for (const call of model.sendRequest.mock.calls) {
				expect(call[1]).toMatchObject({
					modelOptions: { contextSize: contextWindow },
					configuration: { contextSize: contextWindow },
				})
			}
			expect(mockCancellationSources.every((source) => source.dispose.mock.calls.length === 1)).toBe(true)
		})

		it("recovers a manual summary overflow without changing the original saved history", async () => {
			const model = await prepareSmallWindow()
			const messages = history(27_500)
			const original = structuredClone(messages)
			const result = await summarizeConversation({
				messages,
				apiHandler: handler,
				systemPrompt,
				taskId: "manual-overflow",
			})
			expect(model.sendRequest).toHaveBeenCalledTimes(2)
			expect(result.errorDetails).toBeUndefined()
			expect(result.status).toBe("reduced")
			expect(result.condenseId).toBeDefined()
			const retained = result.messages.filter((message) => !message.isSummary)
			expect(retained).toHaveLength(original.length)
			for (const [index, message] of retained.entries()) expect(message).toMatchObject(original[index])
			expect(messages).toEqual(original)
		})

		it("ends irreducible oversized input without inventing a summary or retrying forever", async () => {
			const model = await prepareSmallWindow()
			const messages: ApiMessage[] = [{ role: "user", content: "data".repeat(220_000), ts: 1 }]
			const result = await manageContext({
				messages,
				totalTokens: 220_000,
				contextWindow,
				maxTokens: 0,
				apiHandler: handler,
				autoCondenseContext: false,
				autoCondenseContextPercent: 100,
				systemPrompt,
				taskId: "irreducible-overflow",
			})
			expect(result.status).toBe("exhausted")
			expect(result.messages).toBe(messages)
			expect(result.condenseId).toBeUndefined()
			expect(result.truncationId).toBeUndefined()
			expect(model.sendRequest).not.toHaveBeenCalled()
		})

		it("cancels a stuck summary request and disposes the LM request without committing history", async () => {
			const model = await prepareSmallWindow()
			const controller = new AbortController()
			const messages = history(23_125)
			const original = structuredClone(messages)
			let summaryStarted!: () => void
			const started = new Promise<void>((resolve) => {
				summaryStarted = resolve
			})
			model.sendRequest.mockImplementationOnce(() => {
				summaryStarted()
				return new Promise(() => undefined)
			})
			const stopped = new Error("Stopped during small-window compaction")
			const running = manageContext({
				messages,
				totalTokens: 185_000,
				contextWindow,
				maxTokens: 0,
				apiHandler: handler,
				autoCondenseContext: true,
				autoCondenseContextPercent: 100,
				systemPrompt,
				taskId: "cancelled-summary",
				metadata: { taskId: "cancelled-summary", signal: controller.signal },
			})
			const rejection = expect(running).rejects.toBe(stopped)
			await started
			controller.abort(stopped)
			await rejection
			expect(messages).toEqual(original)
			expect(model.sendRequest).toHaveBeenCalledOnce()
			expect(mockCancellationSources.at(-1)?.cancel).toHaveBeenCalledOnce()
			expect(mockCancellationSources.at(-1)?.dispose).toHaveBeenCalledOnce()
		})
	})

	describe("constructor", () => {
		it("should initialize with provided options", () => {
			expect(handler).toBeDefined()
			expect(vscode.workspace.onDidChangeConfiguration).toHaveBeenCalled()
		})

		it("should handle configuration changes", () => {
			const callback = (vscode.workspace.onDidChangeConfiguration as Mock).mock.calls[0][0]
			callback({ affectsConfiguration: () => true })
			// Should reset client when config changes
			expect(handler["client"]).toBeNull()
		})

		it("should reset client when VS Code chat models change", () => {
			handler["client"] = mockLanguageModelChat as any
			const callback = (vscode.lm.onDidChangeChatModels as Mock).mock.calls[0][0]

			callback()

			expect(handler["client"]).toBeNull()
		})
	})

	describe("createClient", () => {
		beforeEach(() => {
			vi.mocked(vscode.lm.selectChatModels).mockReset()
		})

		it("should create client with selector", async () => {
			const mockModel = { ...mockLanguageModelChat }
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([mockModel])

			const client = await handler["createClient"]({
				vendor: "test-vendor",
				family: "test-family",
			})

			expect(client).toBeDefined()
			expect(client.id).toBe("test-model")
			expect(vscode.lm.selectChatModels).toHaveBeenCalledWith({
				vendor: "test-vendor",
				family: "test-family",
			})
		})

		it("should reject an ambiguous broad selector instead of choosing the first model", async () => {
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([
				{ ...mockLanguageModelChat, id: "test-model-standard", version: "standard" },
				{ ...mockLanguageModelChat, id: "test-model-extended", version: "extended" },
			])

			await expect(handler["createClient"]({ vendor: "test-vendor", family: "test-family" })).rejects.toThrow(
				/is ambiguous and matched 2 models/,
			)
		})

		it("should select the unique exact match even if VS Code returns broader results", async () => {
			const selectedModel = { ...mockLanguageModelChat, id: "selected-model" }
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([
				{ ...mockLanguageModelChat, id: "other-model" },
				selectedModel,
			])

			const client = await handler["createClient"]({
				vendor: "test-vendor",
				family: "test-family",
				id: "selected-model",
			})

			expect(client).toBe(selectedModel)
		})

		it.each([false, true])(
			"keeps a spawned exact Haiku model independent of Auto (autoFirst=%s)",
			async (autoFirst) => {
				const selectedModel = {
					...mockLanguageModelChat,
					vendor: "copilot",
					id: "claude-haiku-5.5",
					family: "claude-haiku-5.5",
					version: "claude-haiku-5.5",
					name: "Claude Haiku 5.5",
				}
				const auto = { ...selectedModel, id: "auto", name: "Auto" }
				vi.mocked(vscode.lm.selectChatModels).mockResolvedValue(
					autoFirst ? [auto, selectedModel] : [selectedModel, auto],
				)
				const route = applySubagentSpawnOverrides(
					{
						apiConfiguration: {
							apiProvider: "vscode-lm",
							vsCodeLmModelSelector: { vendor: "copilot", id: "gpt-6-luna" },
						},
						apiConfigName: "Parent",
						route: {
							source: "parent",
							resolution: "selected",
							profileName: "Parent",
							provider: "vscode-lm",
							modelId: "gpt-6-luna",
						},
					},
					"claude-haiku-5.5",
					"high",
				)
				await expect(handler.createClient(route.apiConfiguration.vsCodeLmModelSelector!)).resolves.toBe(
					selectedModel,
				)
				expect(route.apiConfiguration.reasoningEffort).toBe("high")
				expect(route.route.modelId).toBe("claude-haiku-5.5")
				expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
			},
		)

		it("does not bind a catalog choice to Auto when it is the only family match", async () => {
			vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([
				{
					...mockLanguageModelChat,
					vendor: "copilot",
					family: "claude-haiku-5.5",
					id: "auto",
					version: "claude-haiku-5.5",
					name: "Auto",
				},
			])
			await expect(handler.createClient({ vendor: "copilot", family: "claude-haiku-5.5" })).rejects.toMatchObject(
				{
					code: "InvalidModelSelector",
					retryable: false,
					phase: "model-selection",
				},
			)
		})

		it.each([{ id: "Claude Haiku 5.5" }, { id: "missing-model" }, { id: "" }, { family: " " }])(
			"rejects an unavailable or malformed selector %j as configuration",
			async (selection) => {
				vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([])
				await expect(handler.createClient({ vendor: "copilot", ...selection })).rejects.toMatchObject({
					code: "InvalidModelSelector",
					retryable: false,
					phase: "model-selection",
				})
			},
		)

		it("binds a catalog family to its unique Copilot route when the host uses opaque identifiers", async () => {
			const model = {
				...mockLanguageModelChat,
				vendor: "copilot",
				family: "opaque-family",
				id: "opaque-route",
				name: "GPT-6.1 Sol",
			}
			vi.mocked(vscode.lm.selectChatModels)
				.mockReset()
				.mockResolvedValueOnce([
					{ ...model, vendor: "other-provider", id: "unrelated-route" },
					{ ...model, id: "other-model", name: "Claude Opus 5.5" },
					model,
				])

			await expect(handler.createClient({ vendor: "copilot", family: "gpt-6.1-sol" })).resolves.toBe(model)
			expect(vscode.lm.selectChatModels).toHaveBeenCalledExactlyOnceWith({ vendor: "copilot" })
			expect(model.sendRequest).not.toHaveBeenCalled()
		})

		it("binds an unambiguous catalog family with a decorated host name", async () => {
			const model = {
				...mockLanguageModelChat,
				vendor: "copilot",
				family: "gpt-6.1-sol",
				id: "opaque-route",
				name: "GPT-6.1 Sol (Preview)",
			}
			vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([model])

			await expect(handler.createClient({ vendor: "copilot", family: "gpt-6.1-sol" })).resolves.toBe(model)
			expect(vscode.lm.selectChatModels).toHaveBeenCalledExactlyOnceWith({
				vendor: "copilot",
			})
		})

		it("rejects ambiguous Copilot routes for a catalog family instead of choosing a variant", async () => {
			vi.mocked(vscode.lm.selectChatModels)
				.mockReset()
				.mockResolvedValueOnce([
					{ ...mockCopilotGpt55LanguageModelChat, family: "opaque", id: "standard-route" },
					{ ...mockCopilotGpt55LanguageModelChat, family: "opaque", id: "extended-route" },
				])

			const request = handler.createClient({ vendor: "copilot", family: "gpt-5.5" })
			await expect(request).rejects.toThrow(/is ambiguous and matched 2 models/)
			await expect(request).rejects.toMatchObject({
				code: "InvalidModelSelector",
				retryable: false,
				phase: "model-selection",
			})
		})

		it("does not bind an unsupported near-name model to a catalog choice", async () => {
			const model = {
				...mockLanguageModelChat,
				vendor: "copilot",
				family: "gpt-6.1-sol-mini",
				id: "copilot-gpt-6.1-sol-mini",
				name: "GPT-6.1 Sol Experimental",
			}
			vi.mocked(vscode.lm.selectChatModels).mockResolvedValueOnce([]).mockResolvedValueOnce([model])

			await expect(handler.createClient({ vendor: "copilot", family: "gpt-6.1-sol" })).rejects.toThrow(
				"The selected VS Code language model is not available in this window",
			)
			expect(model.sendRequest).not.toHaveBeenCalled()
		})

		it.each([
			{ id: "gpt-6-luna", name: "GPT-6 Luna" },
			{ id: "gpt-6.1-sol-mini", name: "GPT-6.1 Sol Mini" },
		])("does not bind a conflicting model %j even when its family matches", async (identity) => {
			const model = {
				...mockLanguageModelChat,
				vendor: "copilot",
				family: "gpt-6.1-sol",
				...identity,
			}
			vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([model])

			await expect(handler.createClient({ vendor: "copilot", family: "gpt-6.1-sol" })).rejects.toThrow(
				"The selected VS Code language model is not available in this window",
			)
			expect(model.sendRequest).not.toHaveBeenCalled()
		})

		it.each([{ id: "retired-route" }, { version: "retired-version" }])(
			"does not replace an exact saved Copilot selection containing %j with a catalog-family match",
			async (identity) => {
				vi.mocked(vscode.lm.selectChatModels)
					.mockReset()
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([mockCopilotGpt55LanguageModelChat])

				await expect(
					handler.createClient({ vendor: "copilot", family: "gpt-5.5", ...identity }),
				).rejects.toThrow("The selected VS Code language model is not available in this window")
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(1)
			},
		)

		it("should throw a clear error when no models are available", async () => {
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([])

			await expect(handler["createClient"]({})).rejects.toThrow(
				"No VS Code language models are available in this window",
			)
		})

		it("reports an unavailable exact selection without probing other providers", async () => {
			vi.mocked(vscode.lm.selectChatModels).mockReset().mockResolvedValueOnce([])

			await expect(handler.createClient({ vendor: "copilot", id: "unavailable-route" })).rejects.toThrow(
				"The selected VS Code language model is not available in this window",
			)
			expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(1)
		})

		it("should explain the VS Code minimum when an unavailable GPT-5.6 selector is stale", async () => {
			mockVsCodeVersion.value = "1.125.0"
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([])

			await expect(
				handler["createClient"]({ vendor: "copilot", family: "gpt-5.6-sol", id: "copilot-gpt-5.6-sol" }),
			).rejects.toThrow(/require VS Code 1\.128\.0 or newer \(current: 1\.125\.0\)/)
			expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(1)
		})

		it("should keep live GPT-5.6 discovery authoritative on older VS Code builds", async () => {
			mockVsCodeVersion.value = "1.125.0"
			const liveModel = {
				...mockLanguageModelChat,
				vendor: "copilot",
				family: "gpt-5.6-sol",
				id: "copilot-gpt-5.6-sol",
			}
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([liveModel])

			await expect(
				handler["createClient"]({ vendor: "copilot", family: "gpt-5.6-sol", id: "copilot-gpt-5.6-sol" }),
			).resolves.toBe(liveModel)
		})
	})

	describe("client resolution", () => {
		it.each(["initialize", "stream", "completion"] as const)(
			"preserves unavailable-selector metadata through %s startup",
			async (entry) => {
				vi.mocked(vscode.lm.selectChatModels).mockReset().mockResolvedValue([])
				const unavailable = new VsCodeLmHandler({
					vsCodeLmModelSelector: { vendor: "copilot", id: "missing-model" },
				})
				try {
					const request =
						entry === "initialize"
							? unavailable.initializeClient()
							: entry === "completion"
								? unavailable.completePrompt("Hello")
								: unavailable.createMessage("System", []).next()
					await expect(request).rejects.toMatchObject({
						code: "InvalidModelSelector",
						retryable: false,
						phase: "model-selection",
					})
					expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
				} finally {
					unavailable.dispose()
				}
			},
		)

		it.each([new Error("Model catalog temporarily unavailable"), new vscode.CancellationError()])(
			"does not classify a rejected discovery operation as selector configuration (%s)",
			async (failure) => {
				vi.mocked(vscode.lm.selectChatModels).mockReset().mockRejectedValue(failure)
				const request = handler.initializeClient()
				await expect(request).rejects.not.toHaveProperty("code", "InvalidModelSelector")
				if (!(failure instanceof vscode.CancellationError))
					await expect(request).rejects.not.toHaveProperty("retryable", false)
				expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
			},
		)

		it("shares one in-flight model selection across cold handlers with the same selector", async () => {
			mockVsCodeVersion.value = "1.125.0"
			let resolveModels: ((models: (typeof mockLanguageModelChat)[]) => void) | undefined
			;(vscode.lm.selectChatModels as Mock).mockImplementationOnce(
				() =>
					new Promise<(typeof mockLanguageModelChat)[]>((resolve) => {
						resolveModels = resolve
					}),
			)
			mockLanguageModelChat.sendRequest.mockImplementation(async () => ({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Response")
				})(),
			}))
			const firstHandler = new VsCodeLmHandler(defaultOptions)
			const secondHandler = new VsCodeLmHandler(defaultOptions)

			try {
				const firstChunk = firstHandler.createMessage("System", [{ role: "user", content: "First" }]).next()
				const secondChunk = secondHandler.createMessage("System", [{ role: "user", content: "Second" }]).next()

				await vi.waitFor(() => expect(resolveModels).toBeTypeOf("function"))
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(1)
				expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()

				resolveModels?.([mockLanguageModelChat])
				await expect(firstChunk).resolves.toMatchObject({ value: { type: "text", text: "Response" } })
				await expect(secondChunk).resolves.toMatchObject({ value: { type: "text", text: "Response" } })
				expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(2)
			} finally {
				firstHandler.dispose()
				secondHandler.dispose()
			}
		})

		it("bounds settled selector clients and retains the most recently used entries", async () => {
			const cacheHandlers: VsCodeLmHandler[] = []
			;(vscode.lm.selectChatModels as Mock).mockImplementation(async (selector) => [
				{ ...mockLanguageModelChat, id: selector.id },
			])

			try {
				for (let index = 0; index <= 32; index++) {
					const cacheHandler = new VsCodeLmHandler({
						vsCodeLmModelSelector: { id: `cache-model-${index}` },
					})
					cacheHandlers.push(cacheHandler)
					await cacheHandler.initializeClient()
				}
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(33)

				const evictedHandler = new VsCodeLmHandler({
					vsCodeLmModelSelector: { id: "cache-model-0" },
				})
				cacheHandlers.push(evictedHandler)
				await evictedHandler.initializeClient()
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(34)

				const retainedHandler = new VsCodeLmHandler({
					vsCodeLmModelSelector: { id: "cache-model-32" },
				})
				cacheHandlers.push(retainedHandler)
				await retainedHandler.initializeClient()
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(34)
			} finally {
				for (const cacheHandler of cacheHandlers) cacheHandler.dispose()
			}
		})

		it("allows a temporary over-capacity cache when every selector selection is still pending", async () => {
			const cacheHandlers: VsCodeLmHandler[] = []
			const resolveSelections = new Map<string, (models: (typeof mockLanguageModelChat)[]) => void>()
			;(vscode.lm.selectChatModels as Mock).mockImplementation(
				(selector) =>
					new Promise<(typeof mockLanguageModelChat)[]>((resolve) => {
						resolveSelections.set(String(selector.id), resolve)
					}),
			)

			try {
				const initializations: Promise<void>[] = []
				for (let index = 0; index <= 32; index++) {
					const cacheHandler = new VsCodeLmHandler({
						vsCodeLmModelSelector: { id: `pending-model-${index}` },
					})
					cacheHandlers.push(cacheHandler)
					initializations.push(cacheHandler.initializeClient())
				}
				await vi.waitFor(() => expect(resolveSelections.size).toBe(33))

				const sharedHandler = new VsCodeLmHandler({
					vsCodeLmModelSelector: { id: "pending-model-0" },
				})
				cacheHandlers.push(sharedHandler)
				const sharedInitialization = sharedHandler.initializeClient()
				await Promise.resolve()
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(33)

				for (let index = 0; index <= 32; index++) {
					resolveSelections.get(`pending-model-${index}`)?.([
						{ ...mockLanguageModelChat, id: `pending-model-${index}` },
					])
				}
				await Promise.all([...initializations, sharedInitialization])
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(33)
			} finally {
				for (const cacheHandler of cacheHandlers) cacheHandler.dispose()
			}
		})

		it("bounds pending host selections, shares an admitted selector, and releases capacity on settlement", async () => {
			const cacheHandlers: VsCodeLmHandler[] = []
			const releaseModels = new Map<string, () => void>()
			vi.mocked(vscode.lm.selectChatModels).mockImplementation(
				({ id } = {}) =>
					new Promise((resolve) => {
						const modelId = id ?? ""
						releaseModels.set(modelId, () => resolve([{ ...mockLanguageModelChat, id: modelId }]))
					}),
			)
			const buildHandler = (index: number) => {
				const cacheHandler = new VsCodeLmHandler({ vsCodeLmModelSelector: { id: `pending-model-${index}` } })
				cacheHandlers.push(cacheHandler)
				return cacheHandler
			}

			const initializations = Array.from({ length: 64 }, (_, index) => buildHandler(index).initializeClient())
			try {
				const overflow = buildHandler(64)
				await expect(overflow.initializeClient()).rejects.toMatchObject({
					code: "ModelSelectionBusy",
					retryable: true,
				})
				const peer = buildHandler(0)
				const shared = peer.initializeClient()
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(64)

				releaseModels.get("pending-model-0")?.()
				await Promise.all([initializations[0], shared])
				expect(peer.getModel().id).toBe("pending-model-0")
				const recovered = overflow.initializeClient()
				await Promise.resolve()
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(65)
				releaseModels.get("pending-model-64")?.()
				await recovered
				expect(overflow.getModel().id).toBe("pending-model-64")
			} finally {
				for (const release of releaseModels.values()) release()
				await Promise.allSettled(initializations)
				for (const cacheHandler of cacheHandlers) cacheHandler.dispose()
			}
		})

		it("keeps one live host selection when abandoned callers cancel or time out", async () => {
			vi.useFakeTimers()
			vi.mocked(vscode.lm.selectChatModels).mockReset()
			const selector = { vsCodeLmModelSelector: { id: "shared-model" } }
			const model = { ...mockLanguageModelChat, id: "shared-model" }
			let releaseModels!: () => void
			vi.mocked(vscode.lm.selectChatModels).mockImplementation(
				() => new Promise((resolve) => (releaseModels = () => resolve([model]))),
			)
			try {
				// No handler owns the catalog between abandoned callers.
				handler.dispose()
				for (let index = 0; index < 8; index++) {
					const temporary = new VsCodeLmHandler(selector)
					const caller = new AbortController()
					const rejected = expect(temporary.prepareModel({ signal: caller.signal })).rejects.toThrow()
					await Promise.resolve()
					caller.abort()
					await rejected
					temporary.dispose()
				}

				mockGetApiRequestTimeoutSetting.mockReturnValue(1)
				const timed = new VsCodeLmHandler(selector)
				const timedOut = expect(timed.prepareModel()).rejects.toMatchObject({ code: "ProviderTimeout" })
				await vi.advanceTimersByTimeAsync(1_000)
				await timedOut
				timed.dispose()

				replaceHandler(selector)
				const prepared = handler.prepareModel()
				expect(vscode.lm.selectChatModels).toHaveBeenCalledOnce()
				releaseModels()
				await prepared
				expect(handler.getModel().id).toBe("shared-model")
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				releaseModels?.()
				vi.useRealTimers()
			}
		})

		it("recovers a different Copilot family when an abandoned vendor lookup never responds", async () => {
			vi.useFakeTimers()
			let releaseStale!: (models: vscode.LanguageModelChat[]) => void
			let releaseFresh!: (models: vscode.LanguageModelChat[]) => void
			const select = vi
				.mocked(vscode.lm.selectChatModels)
				.mockReset()
				.mockImplementationOnce(() => new Promise((resolve) => (releaseStale = resolve)))
				.mockImplementationOnce(() => new Promise((resolve) => (releaseFresh = resolve)))
			const options = { vsCodeLmModelSelector: { vendor: "copilot", family: "claude-opus-5" } }
			const peer = new VsCodeLmHandler(options)
			try {
				replaceHandler({ vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-5.5" } })
				const timedOut = expect(handler.prepareModel({ deadline: Date.now() + 100 })).rejects.toMatchObject({
					code: "ProviderTimeout",
				})
				await vi.advanceTimersByTimeAsync(100)
				await timedOut
				replaceHandler(options)
				const retry = handler.prepareModel()
				expect(select).toHaveBeenCalledOnce()
				await vi.advanceTimersByTimeAsync(5_000)
				expect(select).toHaveBeenCalledTimes(2)
				releaseStale([mockCopilotGpt55LanguageModelChat])
				await vi.advanceTimersByTimeAsync(0)
				const concurrent = peer.prepareModel()
				expect(select).toHaveBeenCalledTimes(2)
				releaseFresh([mockCopilotClaudeOpus5LanguageModelChat])
				await Promise.all([retry, concurrent])
				expect(handler.getModel().id).toBe(mockCopilotClaudeOpus5LanguageModelChat.id)
				expect(peer.getModel().id).toBe(handler.getModel().id)
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				peer.dispose()
				releaseStale?.([mockCopilotClaudeOpus5LanguageModelChat])
				releaseFresh?.([mockCopilotClaudeOpus5LanguageModelChat])
				vi.useRealTimers()
			}
		})

		it("releases idle catalog subscriptions without freeing a stalled host's concurrency slot", async () => {
			vi.useFakeTimers()
			const releases: Array<(models: vscode.LanguageModelChat[]) => void> = []
			const select = vi
				.mocked(vscode.lm.selectChatModels)
				.mockReset()
				.mockImplementation(() => new Promise((resolve) => releases.push(resolve)))
			const abandoned = Array.from({ length: 64 }, (_, index) => {
				const owner = new VsCodeLmHandler({ vsCodeLmModelSelector: { id: `abandoned-${index}` } })
				const result = expect(owner.prepareModel()).rejects.toThrow()
				owner.dispose()
				return result
			})
			try {
				handler.dispose()
				await Promise.all(abandoned)
				const observer = vi.mocked(vscode.lm.onDidChangeChatModels).mock.results.at(-1)?.value
				await vi.advanceTimersByTimeAsync(5_000)
				expect(observer?.dispose).toHaveBeenCalledOnce()
				expect(vi.getTimerCount()).toBe(0)
				replaceHandler(defaultOptions)
				await expect(handler.prepareModel()).rejects.toMatchObject({ code: "ModelSelectionBusy" })
				expect(select).toHaveBeenCalledTimes(64)
				releases[0]?.([])
				await vi.advanceTimersByTimeAsync(0)
				select.mockResolvedValueOnce([mockLanguageModelChat])
				await handler.prepareModel()
				expect(handler.getModel().id).toBe(mockLanguageModelChat.id)
			} finally {
				for (const release of releases) release([])
				await Promise.resolve()
				vi.useRealTimers()
			}
		})

		it("observes catalog changes while an abandoned host selection still owns its slot", async () => {
			const options = { vsCodeLmModelSelector: { vendor: "test-vendor" } }
			const stale = { ...mockLanguageModelChat, id: "stale-model" }
			const fresh = { ...mockLanguageModelChat, id: "fresh-model" }
			let resolveStale!: (models: vscode.LanguageModelChat[]) => void
			vi.mocked(vscode.lm.selectChatModels)
				.mockReset()
				.mockImplementationOnce(() => new Promise((resolve) => (resolveStale = resolve)))
				.mockResolvedValueOnce([fresh])

			replaceHandler(options)
			try {
				const abandoned = expect(handler.prepareModel()).rejects.toThrow()
				const modelChanges = vi.mocked(vscode.lm.onDidChangeChatModels)
				const modelsChanged = modelChanges.mock.calls.at(-1)?.[0]
				const subscription = modelChanges.mock.results.at(-1)?.value
				handler.dispose()
				await abandoned
				expect(subscription?.dispose).not.toHaveBeenCalled()

				modelsChanged?.()
				replaceHandler(options)
				await handler.prepareModel()
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(2)
				expect(handler.getModel().id).toBe(fresh.id)
			} finally {
				resolveStale?.([stale])
				await Promise.resolve()
			}
			expect(handler.getModel().id).toBe(fresh.id)
		})

		it("re-queries after the VS Code 1.122 model-change event invalidates retained clients", async () => {
			mockVsCodeVersion.value = "1.125.0"
			const createResponse = () => ({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Response")
				})(),
			})
			const firstSendRequest = vi.fn(async () => createResponse())
			const secondSendRequest = vi.fn(async () => createResponse())
			const firstModel = { ...mockLanguageModelChat, id: "first-model", sendRequest: firstSendRequest }
			const secondModel = { ...mockLanguageModelChat, id: "second-model", sendRequest: secondSendRequest }
			;(vscode.lm.selectChatModels as Mock)
				.mockReset()
				.mockResolvedValueOnce([firstModel])
				.mockResolvedValueOnce([secondModel])
			const firstHandler = new VsCodeLmHandler(defaultOptions)
			const secondHandler = new VsCodeLmHandler(defaultOptions)
			let thirdHandler: VsCodeLmHandler | undefined

			try {
				await firstHandler.createMessage("System", [{ role: "user", content: "First" }]).next()
				await secondHandler.createMessage("System", [{ role: "user", content: "Second" }]).next()

				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(1)
				expect(firstSendRequest).toHaveBeenCalledTimes(2)

				for (const [modelChangeCallback] of (vscode.lm.onDidChangeChatModels as Mock).mock.calls) {
					modelChangeCallback()
				}

				thirdHandler = new VsCodeLmHandler(defaultOptions)
				await thirdHandler.createMessage("System", [{ role: "user", content: "Third" }]).next()

				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(2)
				expect(secondSendRequest).toHaveBeenCalledOnce()
			} finally {
				firstHandler.dispose()
				secondHandler.dispose()
				thirdHandler?.dispose()
			}
		})

		it("discards an in-flight selection invalidated by the VS Code 1.122 model-change event", async () => {
			mockVsCodeVersion.value = "1.125.0"
			let resolveStaleModels: ((models: (typeof mockLanguageModelChat)[]) => void) | undefined
			const staleModel = { ...mockLanguageModelChat, id: "stale-model" }
			const freshModel = { ...mockLanguageModelChat, id: "fresh-model" }
			;(vscode.lm.selectChatModels as Mock)
				.mockReset()
				.mockImplementationOnce(
					() =>
						new Promise<(typeof mockLanguageModelChat)[]>((resolve) => {
							resolveStaleModels = resolve
						}),
				)
				.mockResolvedValueOnce([freshModel])
			const initializingHandler = new VsCodeLmHandler(defaultOptions)

			try {
				const initialization = initializingHandler.initializeClient()
				await vi.waitFor(() => expect(resolveStaleModels).toBeTypeOf("function"))

				for (const [modelChangeCallback] of (vscode.lm.onDidChangeChatModels as Mock).mock.calls) {
					modelChangeCallback()
				}
				resolveStaleModels?.([staleModel])

				await initialization

				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(2)
				expect(initializingHandler["client"]).toBe(freshModel)
			} finally {
				initializingHandler.dispose()
			}
		})

		it("evicts a failed selection so the next request can recover", async () => {
			;(vscode.lm.selectChatModels as Mock)
				.mockReset()
				.mockRejectedValueOnce(new Error("Model catalog unavailable"))
				.mockResolvedValueOnce([mockLanguageModelChat])
			mockLanguageModelChat.sendRequest.mockImplementationOnce(async () => ({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Recovered")
				})(),
			}))
			const firstHandler = new VsCodeLmHandler(defaultOptions)
			const secondHandler = new VsCodeLmHandler(defaultOptions)

			try {
				await expect(
					firstHandler.createMessage("System", [{ role: "user", content: "First" }]).next(),
				).rejects.toThrow("Model catalog unavailable")
				await expect(
					secondHandler.createMessage("System", [{ role: "user", content: "Second" }]).next(),
				).resolves.toMatchObject({ value: { type: "text", text: "Recovered" } })

				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(2)
				expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledOnce()
			} finally {
				firstHandler.dispose()
				secondHandler.dispose()
			}
		})
	})

	describe("createMessage", () => {
		beforeEach(() => {
			const mockModel = { ...mockLanguageModelChat }
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([mockModel])
			mockLanguageModelChat.countTokens.mockResolvedValue(10)

			// Override the default client with our test client
			handler["client"] = mockLanguageModelChat
		})

		it.each<ModelRequestPhase>(["model-selection", "request-admission", "first-response-chunk", "response-stream"])(
			"observes stalled %s before the consumer's abort wrapper closes",
			async (phase) => {
				mockVsCodeVersion.value = "1.125.0"
				mockGetApiRequestTimeoutSetting.mockReturnValue(0)
				const phases: ModelRequestPhase[] = []
				let markStarted!: () => void
				const started = new Promise<void>((resolve) => {
					markStarted = resolve
				})
				let rejectTransport!: (error: Error) => void
				const pendingTransport = new Promise<never>((_resolve, reject) => {
					rejectTransport = reject
				})
				const stall = () => {
					markStarted()
					return pendingTransport
				}
				const closeResponseIterator = vi.fn(async () => ({ done: true as const, value: undefined }))
				if (phase === "model-selection") {
					handler["client"] = null
					vi.mocked(vscode.lm.selectChatModels).mockReset().mockImplementationOnce(stall)
				} else if (phase === "request-admission") {
					mockLanguageModelChat.sendRequest.mockImplementationOnce(stall)
				} else {
					let reads = 0
					mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
						stream: {
							[Symbol.asyncIterator]() {
								return {
									next: () => {
										if (phase === "response-stream" && reads++ === 0) {
											return Promise.resolve({
												done: false as const,
												value: new vscode.LanguageModelTextPart("First part"),
											})
										}
										return stall()
									},
									return: closeResponseIterator,
								}
							},
						},
					})
				}
				const controller = new AbortController()
				const source = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
					taskId: `observe-${phase}`,
					signal: controller.signal,
					onRequestPhase: (observed) => phases.push(observed),
				})
				const consumer = iterateApiStreamWithAbort(source, controller.signal)
				let pending = consumer.next()
				try {
					if (phase === "response-stream") {
						await expect(pending).resolves.toMatchObject({ value: { type: "text", text: "First part" } })
						pending = consumer.next()
					}
					await started
					const expected: ModelRequestPhase[] = [
						"model-selection",
						"request-admission",
						"first-response-chunk",
						"response-stream",
					]
					expect(phases).toEqual(expected.slice(0, expected.indexOf(phase) + 1))
					controller.abort(new ApiStreamDeadlineError())
					await expect(pending).resolves.toMatchObject({ done: true })
					// Stage evidence survives even when no phase-bearing adapter error is yielded.
					expect(phases.at(-1)).toBe(phase)
				} finally {
					controller.abort(new ApiStreamDeadlineError())
					rejectTransport(new Error("Abandoned host operation settled"))
					await pending.catch(() => undefined)
					await consumer.return(undefined)
					await source.return(undefined)
				}
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
				expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(phase === "model-selection" ? 0 : 1)
				if (phase === "first-response-chunk" || phase === "response-stream") {
					expect(closeResponseIterator).toHaveBeenCalledOnce()
				}
			},
		)

		it("observes each request stage once without adding chunks or retaining a predecessor's phase", async () => {
			mockVsCodeVersion.value = "1.125.0"
			const response = () => ({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("First")
					yield new vscode.LanguageModelTextPart("Second")
					yield new vscode.LanguageModelDataPart(
						new TextEncoder().encode(JSON.stringify({ inputTokens: 3, outputTokens: 2 })),
						"usage",
					)
				})(),
			})
			for (const taskId of ["first-observed-request", "follow-up-observed-request"]) {
				mockLanguageModelChat.sendRequest.mockImplementationOnce(async () => response())
				const phases: ModelRequestPhase[] = []
				const chunks = []
				for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }], {
					taskId,
					onRequestPhase: (phase) => phases.push(phase),
				})) {
					chunks.push(chunk)
				}
				expect(phases).toEqual([
					"model-selection",
					"request-admission",
					"first-response-chunk",
					"response-stream",
				])
				expect(chunks).toEqual([
					{ type: "text", text: "First" },
					{ type: "text", text: "Second" },
					{ type: "usage", usageSource: "provider", inputTokens: 3, outputTokens: 2 },
				])
			}
			expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(2)
			for (const [, options] of mockLanguageModelChat.sendRequest.mock.calls) {
				expect(options).not.toHaveProperty("onRequestPhase")
			}
		})

		it("isolates thrown and rejected phase observations from transport, output and cleanup", async () => {
			mockVsCodeVersion.value = "1.125.0"
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
			try {
				for (const observe of [
					() => {
						throw new Error("Observer detail must not be logged")
					},
					async () => {
						throw new Error("Rejected observer detail must not be logged")
					},
				]) {
					const onRequestPhase = vi.fn(observe)
					const cancellationIndex = mockCancellationSources.length
					mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
						stream: (async function* () {
							yield new vscode.LanguageModelTextPart("Unaffected")
						})(),
					})
					const chunks = []
					for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }], {
						taskId: "failing-phase-observer",
						onRequestPhase,
					})) {
						chunks.push(chunk)
					}
					expect(onRequestPhase.mock.calls).toEqual([
						["model-selection"],
						["request-admission"],
						["first-response-chunk"],
						["response-stream"],
					])
					expect(chunks).toEqual([
						{ type: "text", text: "Unaffected" },
						expect.objectContaining({ type: "usage" }),
					])
					expect(mockCancellationSources[cancellationIndex]?.cancel).not.toHaveBeenCalled()
					expect(mockCancellationSources[cancellationIndex]?.dispose).toHaveBeenCalledOnce()
				}
				expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(2)
				expect(consoleError).not.toHaveBeenCalled()
			} finally {
				consoleError.mockRestore()
			}
		})

		it("should stream text responses", async () => {
			const systemPrompt = "You are a helpful assistant"
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user" as const,
					content: "Hello",
				},
			]

			const responseText = "Hello! How can I help you?"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart(responseText)
					return
				})(),
				text: (async function* () {
					yield responseText
					return
				})(),
			})

			const stream = handler.createMessage(systemPrompt, messages)
			const chunks = []
			for await (const chunk of stream) {
				chunks.push(chunk)
			}

			expect(chunks).toHaveLength(2) // Text chunk + usage chunk
			expect(chunks[0]).toEqual({
				type: "text",
				text: responseText,
			})
			expect(chunks[1]).toMatchObject({
				type: "usage",
				inputTokens: expect.any(Number),
				outputTokens: expect.any(Number),
			})
		})

		it("should let an active stream finish when the VS Code model list changes", async () => {
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("First")
					yield new vscode.LanguageModelTextPart("Second")
				})(),
			})

			const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }])
			await expect(stream.next()).resolves.toMatchObject({ value: { type: "text", text: "First" } })
			const activeCancellation = mockCancellationSources.at(-1)
			const modelsChanged = (vscode.lm.onDidChangeChatModels as Mock).mock.calls[0][0]

			modelsChanged()

			expect(handler["client"]).toBeNull()
			expect(activeCancellation?.cancel).not.toHaveBeenCalled()
			await expect(stream.next()).resolves.toMatchObject({ value: { type: "text", text: "Second" } })
			await expect(stream.next()).resolves.toMatchObject({ value: { type: "usage" } })
			await expect(stream.next()).resolves.toMatchObject({ done: true })
		})

		it("should send the system prompt as the first user message without pre-stream token API calls", async () => {
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System instructions", [
				{ role: "user", content: "Hello" },
			])) {
				// consume stream
			}

			const requestMessages = mockLanguageModelChat.sendRequest.mock.calls.at(-1)?.[0]
			expect(requestMessages?.[0]).toMatchObject({
				role: "user",
				content: [expect.objectContaining({ value: "System instructions" })],
			})
			expect(mockLanguageModelChat.countTokens).not.toHaveBeenCalled()
		})

		it("preserves ordered instruction fragments and the full long request on VS Code 1.125.0", async () => {
			mockVsCodeVersion.value = "1.125.0"
			const currentRequest = "Requirement 1. ".repeat(30_000) + "FINAL_REQUIREMENT_SENTINEL"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Response")
				})(),
			})

			for await (const _chunk of handler.createMessage(
				"Legacy prompt",
				[{ role: "user", content: currentRequest }],
				{
					taskId: "fragment-test",
					instructionFragments: [
						{ role: "developer", content: "Base instructions\n\n" },
						{ role: "user", content: "Project instructions\n\n" },
						{ role: "system", content: "Mode instructions" },
					],
				},
			)) {
				// consume stream
			}

			const requestMessages = mockLanguageModelChat.sendRequest.mock.calls.at(-1)?.[0] as Array<{
				role: string
				content: unknown[]
			}>
			expect(requestMessages.map(({ role }) => role)).toEqual(["user", "user"])
			expect(requestMessages[0]?.content[0]).toEqual(
				expect.objectContaining({ value: "Base instructions\n\nProject instructions\n\nMode instructions" }),
			)
			expect(requestMessages[1]?.content[0]).toEqual(expect.objectContaining({ value: currentRequest }))
		})

		it("should include serialized tool schemas in the synchronous input estimate", async () => {
			mockLanguageModelChat.sendRequest.mockImplementation(async () => ({
				stream: (async function* () {})(),
			}))

			const collectInputTokens = async (tools?: OpenAI.Chat.ChatCompletionTool[]) => {
				const chunks = []
				for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }], {
					taskId: "test-task",
					tools,
				})) {
					chunks.push(chunk)
				}

				return chunks.find((chunk) => chunk.type === "usage")?.inputTokens ?? 0
			}

			const withoutTools = await collectInputTokens()
			const withTools = await collectInputTokens([
				{
					type: "function",
					function: {
						name: "calculator",
						description: "Calculate an arithmetic expression",
						parameters: {
							type: "object",
							properties: { expression: { type: "string" } },
							required: ["expression"],
						},
					},
				},
			])

			expect(withTools).toBeGreaterThan(withoutTools)
			expect(mockLanguageModelChat.countTokens).not.toHaveBeenCalled()
		})

		it("should stream structurally compatible text parts", async () => {
			const responseText = "Structural text part"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield { value: responseText }
				})(),
			})

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
				chunks.push(chunk)
			}

			expect(chunks[0]).toEqual({
				type: "text",
				text: responseText,
			})
		})

		it("should stream plain string chunks defensively", async () => {
			const responseText = "Plain text chunk"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield responseText
				})(),
			})

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
				chunks.push(chunk)
			}

			expect(chunks[0]).toEqual({
				type: "text",
				text: responseText,
			})
		})

		it("should classify VS Code 1.125 Copilot thinking parts before generic text parts", async () => {
			mockVsCodeVersion.value = "1.125.0"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield { value: ["Working", "through the request"], id: undefined, metadata: undefined }
					yield new vscode.LanguageModelTextPart("Final answer")
				})(),
			})

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
				chunks.push(chunk)
			}

			expect(chunks.slice(0, 2)).toEqual([
				{
					type: "reasoning",
					text: "Working\nthrough the request",
					vscodeLmThinking: {
						value: ["Working", "through the request"],
						modelId: mockLanguageModelChat.id,
						modelVendor: mockLanguageModelChat.vendor,
						modelVersion: mockLanguageModelChat.version,
					},
				},
				{ type: "text", text: "Final answer" },
			])
		})

		it("should use terminal VS Code LM usage metadata without re-tokenizing the response", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
			const responseText = "Text before metadata"
			const statefulMarker = new TextEncoder().encode("gpt-5.6-sol\\resp_123")
			const usage = {
				prompt_tokens: 321,
				completion_tokens: 45,
				total_tokens: 366,
			}

			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart(responseText)
					yield { mimeType: "stateful_marker", data: statefulMarker }
					yield { mimeType: "usage", data: new TextEncoder().encode(JSON.stringify(usage)) }
				})(),
			})

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
				chunks.push(chunk)
			}

			expect(chunks[0]).toEqual({
				type: "text",
				text: responseText,
			})
			expect(chunks.at(-1)).toEqual({
				type: "usage",
				inputTokens: usage.prompt_tokens,
				outputTokens: usage.completion_tokens,
				usageSource: "provider",
			})
			expect(mockLanguageModelChat.countTokens).not.toHaveBeenCalledWith(responseText, expect.anything())
			expect(handler.getStatefulMarker()).toBe(Buffer.from(statefulMarker).toString("base64"))
			expect(warnSpy).not.toHaveBeenCalledWith("Alpha <Language Model API>: Unknown chunk type received")
			warnSpy.mockRestore()
		})

		it.each([
			{
				label: "reported cache and reasoning details",
				details: {
					prompt_tokens_details: { cached_tokens: 40, cache_creation_input_tokens: 12 },
					completion_tokens_details: { reasoning_tokens: 7 },
				},
				expected: { cacheReadTokens: 40, cacheWriteTokens: 12, reasoningTokens: 7 },
			},
			{
				label: "explicit zero details",
				details: {
					prompt_tokens_details: { cached_tokens: 0, cache_creation_input_tokens: 0 },
					completion_tokens_details: { reasoning_tokens: 0 },
				},
				expected: { cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
			},
			{
				label: "absent details",
				details: {},
				expected: {},
			},
			{
				label: "malformed optional details",
				details: {
					prompt_tokens_details: { cached_tokens: "40", cache_creation_input_tokens: null },
					completion_tokens_details: { reasoning_tokens: "7" },
				},
				expected: {},
			},
			{
				label: "unsupported response-specific aliases",
				details: {
					input_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 },
					output_tokens_details: { reasoning_tokens: 7 },
				},
				expected: {},
			},
		])("preserves host usage totals with $label", async ({ details, expected }) => {
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Verified.")
					yield {
						mimeType: "usage",
						data: new TextEncoder().encode(
							JSON.stringify({ prompt_tokens: 100, completion_tokens: 20, ...details }),
						),
					}
				})(),
			})
			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
				chunks.push(chunk)
			}
			expect(chunks.at(-1)).toEqual({
				type: "usage",
				usageSource: "provider",
				inputTokens: 100,
				outputTokens: 20,
				...expected,
			})
		})

		it("defers long-input fallback accounting until after sendRequest and skips it for host usage", async () => {
			const sentinel = "long-history-sentinel"
			const usage = { prompt_tokens: 321, completion_tokens: 45 }
			const originalEncode = TextEncoder.prototype.encode
			let requestStarted = false
			let sentinelEncodesBeforeRequest = 0
			let sentinelEncodeCount = 0
			const encodeSpy = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (
				this: TextEncoder,
				input = "",
			) {
				if (input.includes(sentinel)) {
					sentinelEncodeCount++
					if (!requestStarted) {
						sentinelEncodesBeforeRequest++
					}
				}
				return originalEncode.call(this, input)
			})
			mockLanguageModelChat.sendRequest.mockImplementationOnce(async () => {
				requestStarted = true
				return {
					stream: (async function* () {
						yield new vscode.LanguageModelTextPart("Response")
						yield { mimeType: "usage", data: new TextEncoder().encode(JSON.stringify(usage)) }
					})(),
				}
			})

			try {
				const chunks = []
				for await (const chunk of handler.createMessage(`System ${sentinel}`, [
					{ role: "user", content: sentinel.repeat(10_000) },
				])) {
					chunks.push(chunk)
				}

				expect(chunks.at(-1)).toEqual({
					type: "usage",
					inputTokens: usage.prompt_tokens,
					outputTokens: usage.completion_tokens,
					usageSource: "provider",
				})
				expect(sentinelEncodesBeforeRequest).toBe(0)
				expect(sentinelEncodeCount).toBe(0)
			} finally {
				encodeSpy.mockRestore()
			}
		})

		it("preserves marker-only replay when optional thinking reconstruction is unavailable", async () => {
			const marker = new TextEncoder().encode("synthetic-marker")
			const messages = [
				{
					role: "assistant",
					content: [{ type: "vscode_lm_thinking", value: "", id: "host" }],
					vscodeLmStatefulMarker: Buffer.from(marker).toString("base64"),
				},
			] as unknown as Anthropic.Messages.MessageParam[]
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({ stream: (async function* () {})() })
			for await (const _chunk of handler.createMessage("System", messages)) {
				/* drain */
			}
			const requestMessages = mockLanguageModelChat.sendRequest.mock.calls.at(-1)?.[0]
			const assistantMessage = requestMessages?.find((message: any) => message.role === "assistant")
			expect(assistantMessage?.content).toHaveLength(1)
			expect(assistantMessage?.content[0]).toMatchObject({ mimeType: "stateful_marker" })
			expect(Array.from(assistantMessage.content[0].data)).toEqual(Array.from(marker))
		})

		it("should replay a persisted stateful marker on its assistant tool-call message", async () => {
			const marker = new TextEncoder().encode("gpt-5.6-sol\\resp_123")
			const messages = [
				{
					role: "assistant" as const,
					content: [
						{
							type: "tool_use" as const,
							id: "call-1",
							name: "calculator",
							input: { expression: "2+2" },
						},
					],
					vscodeLmStatefulMarker: Buffer.from(marker).toString("base64"),
				},
			] as unknown as Anthropic.Messages.MessageParam[]
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {})(),
			})

			for await (const _chunk of handler.createMessage("System", messages)) {
				// consume stream
			}

			const requestMessages = mockLanguageModelChat.sendRequest.mock.calls.at(-1)?.[0]
			const assistantMessage = requestMessages?.find((message: any) => message.role === "assistant")
			const markerPart = assistantMessage?.content.at(-1)

			expect(assistantMessage?.content[0]).toMatchObject({ type: "tool_call", callId: "call-1" })
			expect(markerPart).toMatchObject({ mimeType: "stateful_marker" })
			expect(Array.from(markerPart.data)).toEqual(Array.from(marker))
		})

		it("replays inherited legacy results once per occurrence while preserving marker and part order", async () => {
			mockVsCodeVersion.value = "1.125.0"
			const marker = new TextEncoder().encode("synthetic-replay-marker")
			const patch =
				'*** Begin Patch\r\n*** Add File: file.txt\r\n+const path = "C:\\work\\file.txt"\r\n*** End Patch\n'
			const result = {
				type: "tool_result",
				tool_call_id: "reused-call",
				content: "Error: cancelled",
				is_error: true,
			}
			const messages = [
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Before the tool." },
						{ type: "tool_use", id: "reused-call", name: "apply_patch", input: patch },
					],
					vscodeLmStatefulMarker: Buffer.from(marker).toString("base64"),
				},
				{ role: "user", content: [result, { ...result, tool_use_id: "reused-call" }] },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "reused-call", name: "read_file", input: { path: "file.txt" } }],
				},
				{ role: "user", content: [{ ...result, content: null }] },
			] as unknown as Anthropic.Messages.MessageParam[]
			const before = structuredClone(messages)
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({ stream: (async function* () {})() })

			for await (const _chunk of handler.createMessage("System", messages)) {
				// Consume the finite scripted response; no host or model request is made.
			}

			expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledOnce()
			const requestMessages = mockLanguageModelChat.sendRequest.mock
				.calls[0][0] as vscode.LanguageModelChatMessage[]
			const assistantMessages = requestMessages.filter(
				(message) => message.role === vscode.LanguageModelChatMessageRole.Assistant,
			)
			expect(assistantMessages[0].content).toEqual([
				expect.objectContaining({ type: "text", value: "Before the tool." }),
				expect.objectContaining({
					type: "tool_call",
					callId: "reused-call",
					name: "apply_patch",
					input: { patch },
				}),
				expect.objectContaining({ mimeType: "stateful_marker", data: expect.any(Uint8Array) }),
			])
			expect(Array.from((assistantMessages[0].content[2] as vscode.LanguageModelDataPart).data)).toEqual(
				Array.from(marker),
			)
			expect(assistantMessages[1].content[0]).toMatchObject({
				type: "tool_call",
				callId: "reused-call",
				name: "read_file",
				input: { path: "file.txt" },
			})
			const terminalParts = requestMessages
				.flatMap((message) => message.content)
				.filter((part) => part instanceof vscode.LanguageModelToolResultPart)
			expect(terminalParts).toHaveLength(2)
			expect(terminalParts.map((part) => part.callId)).toEqual(["reused-call", "reused-call"])
			expect(terminalParts[0].content[0]).toMatchObject({ value: "Error: cancelled" })
			expect(messages).toEqual(before)
		})

		it("should clear a prior stateful marker when the next response does not emit one", async () => {
			const marker = new TextEncoder().encode("gpt-5.6-sol\\resp_123")
			mockLanguageModelChat.sendRequest
				.mockResolvedValueOnce({
					stream: (async function* () {
						yield { mimeType: "stateful_marker", data: marker }
					})(),
				})
				.mockResolvedValueOnce({
					stream: (async function* () {
						yield new vscode.LanguageModelTextPart("Fresh response")
					})(),
				})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "First" }])) {
				// consume stream
			}
			expect(handler.getStatefulMarker()).toBe(Buffer.from(marker).toString("base64"))

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Second" }])) {
				// consume stream
			}
			expect(handler.getStatefulMarker()).toBeUndefined()
		})

		it("should finish immediately with estimated output usage when metadata is unavailable", async () => {
			const responseText = "Fallback output token estimate"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart(responseText)
				})(),
			})

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
				chunks.push(chunk)
			}

			expect(chunks).toEqual([
				{ type: "text", text: responseText },
				expect.objectContaining({
					type: "usage",
					outputTokens: Math.ceil(new TextEncoder().encode(responseText).byteLength / 3),
				}),
			])
			expect(mockLanguageModelChat.countTokens).not.toHaveBeenCalledWith(responseText, expect.anything())
		})

		it("should ignore malformed usage metadata without delaying stream completion", async () => {
			const responseText = "Response with malformed usage"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart(responseText)
					yield { mimeType: "usage", data: new TextEncoder().encode("not-json") }
				})(),
			})

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
				chunks.push(chunk)
			}

			expect(chunks.at(-1)).toEqual({
				type: "usage",
				inputTokens: expect.any(Number),
				outputTokens: Math.ceil(new TextEncoder().encode(responseText).byteLength / 3),
				usageSource: "estimate",
			})
			expect(mockLanguageModelChat.countTokens).not.toHaveBeenCalledWith(responseText, expect.anything())
		})

		it("should emit tool_call chunks when tools are provided", async () => {
			const systemPrompt = "You are a helpful assistant"
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user" as const,
					content: "Calculate 2+2",
				},
			]

			const toolCallData = {
				name: "calculator",
				arguments: { operation: "add", numbers: [2, 2] },
				callId: "call-1",
			}

			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelToolCallPart(
						toolCallData.callId,
						toolCallData.name,
						toolCallData.arguments,
					)
					return
				})(),
				text: (async function* () {
					yield JSON.stringify({ type: "tool_call", ...toolCallData })
					return
				})(),
			})

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "calculator",
						description: "A simple calculator",
						parameters: {
							type: "object",
							properties: {
								operation: { type: "string" },
								numbers: { type: "array", items: { type: "number" } },
							},
						},
					},
				},
			]

			const stream = handler.createMessage(systemPrompt, messages, {
				taskId: "test-task",
				tools,
			})
			const chunks = []
			for await (const chunk of stream) {
				chunks.push(chunk)
			}

			expect(chunks).toHaveLength(3) // Tool call, completion marker, and usage chunk
			expect(chunks[0]).toEqual({
				type: "tool_call",
				id: toolCallData.callId,
				name: toolCallData.name,
				arguments: JSON.stringify(toolCallData.arguments),
			})
			expect(chunks[1]).toEqual({ type: "tool_call_end", id: toolCallData.callId })
		})

		it("should emit structurally compatible tool calls when tools are provided", async () => {
			const toolCallData = {
				name: "calculator",
				arguments: { operation: "add", numbers: [2, 2] },
				callId: "call-1",
			}

			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield {
						callId: toolCallData.callId,
						name: toolCallData.name,
						input: toolCallData.arguments,
					}
				})(),
			})

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "calculator",
						description: "A simple calculator",
						parameters: {
							type: "object",
							properties: {
								operation: { type: "string" },
							},
						},
					},
				},
			]

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Calculate 2+2" }], {
				taskId: "test-task",
				tools,
			})) {
				chunks.push(chunk)
			}

			expect(chunks[0]).toEqual({
				type: "tool_call",
				id: toolCallData.callId,
				name: toolCallData.name,
				arguments: JSON.stringify(toolCallData.arguments),
			})
		})

		it("should handle native tool calls when tools are provided", async () => {
			const systemPrompt = "You are a helpful assistant"
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user" as const,
					content: "Calculate 2+2",
				},
			]

			const toolCallData = {
				name: "calculator",
				arguments: { operation: "add", numbers: [2, 2] },
				callId: "call-1",
			}

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "calculator",
						description: "A simple calculator",
						parameters: {
							type: "object",
							properties: {
								operation: { type: "string" },
								numbers: { type: "array", items: { type: "number" } },
							},
						},
					},
				},
			]

			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelToolCallPart(
						toolCallData.callId,
						toolCallData.name,
						toolCallData.arguments,
					)
					return
				})(),
				text: (async function* () {
					yield JSON.stringify({ type: "tool_call", ...toolCallData })
					return
				})(),
			})

			const stream = handler.createMessage(systemPrompt, messages, {
				taskId: "test-task",
				tools,
			})
			const chunks = []
			for await (const chunk of stream) {
				chunks.push(chunk)
			}

			expect(chunks).toHaveLength(3) // Tool call, completion marker, and usage chunk
			expect(chunks[0]).toEqual({
				type: "tool_call",
				id: toolCallData.callId,
				name: toolCallData.name,
				arguments: JSON.stringify(toolCallData.arguments),
			})
			expect(chunks[1]).toEqual({ type: "tool_call_end", id: toolCallData.callId })
		})

		it("should pass tools to request options when tools are provided", async () => {
			const systemPrompt = "You are a helpful assistant"
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user" as const,
					content: "Calculate 2+2",
				},
			]

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "calculator",
						description: "A simple calculator",
						parameters: {
							type: "object",
							properties: {
								operation: { type: "string" },
							},
						},
					},
				},
			]

			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Result: 4")
					return
				})(),
				text: (async function* () {
					yield "Result: 4"
					return
				})(),
			})

			const stream = handler.createMessage(systemPrompt, messages, {
				taskId: "test-task",
				tools,
			})
			const chunks = []
			for await (const chunk of stream) {
				chunks.push(chunk)
			}

			// Verify sendRequest was called with tools in options
			// Note: normalizeToolSchema adds additionalProperties: false for JSON Schema 2020-12 compliance
			expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					tools: [
						{
							name: "calculator",
							description: "A simple calculator",
							inputSchema: {
								type: "object",
								properties: {
									operation: { type: "string" },
								},
								additionalProperties: false,
							},
						},
					],
				}),
				expect.anything(),
			)
		})

		it("requires a read_file path in VS Code 1.122 request options", async () => {
			mockVsCodeVersion.value = "1.125.0"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Done")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Read it" }], {
				taskId: "test-task",
				tools: [createReadFileTool()],
			})) {
				// consume stream
			}

			expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					tools: [
						expect.objectContaining({
							name: "read_file",
							inputSchema: expect.objectContaining({ required: ["path"] }),
						}),
					],
				}),
				expect.anything(),
			)
		})

		it("should route reasoning effort through both public and VS Code 1.122 Copilot options", async () => {
			mockVsCodeVersion.value = "1.125.0"
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "high",
			})
			handler["client"] = mockCopilotGpt55LanguageModelChat as any

			mockCopilotGpt55LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Reasoned response")
				})(),
			})

			const chunks = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "Think carefully" }])) {
				chunks.push(chunk)
			}

			expect(mockCopilotGpt55LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: {
						reasoningEffort: "high",
					},
					configuration: {
						reasoningEffort: "high",
					},
				}),
				expect.anything(),
			)
			expect(chunks[0]).toEqual({
				type: "text",
				text: "Reasoned response",
			})
		})

		it("should apply live reasoning options to the next VS Code LM request", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "high",
			})
			handler["client"] = mockCopilotGpt55LanguageModelChat as any
			handler.setReasoningOptions({ enableReasoningEffort: true, reasoningEffort: "low" })

			mockCopilotGpt55LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Live low response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [
				{ role: "user", content: "Use the live setting" },
			])) {
				// consume stream
			}

			expect(mockCopilotGpt55LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: {
						reasoningEffort: "low",
					},
					configuration: {
						reasoningEffort: "low",
					},
				}),
				expect.anything(),
			)
		})

		it("should pass selected extra-high reasoning effort through request options", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "xhigh",
			})
			handler["client"] = mockCopilotGpt55LanguageModelChat as any

			mockCopilotGpt55LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Extra reasoned response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think hardest" }])) {
				// consume stream
			}

			expect(mockCopilotGpt55LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: {
						reasoningEffort: "xhigh",
					},
					configuration: {
						reasoningEffort: "xhigh",
					},
				}),
				expect.anything(),
			)
		})

		it("should pass maximum reasoning and extended context through both model option routes", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "max",
				vsCodeLmContextSize: 922_000,
			})
			handler["client"] = mockCopilotGpt56TerraLanguageModelChat as any

			mockCopilotGpt56TerraLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Maximum reasoned response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think fully" }])) {
				// consume stream
			}

			expect(mockCopilotGpt56TerraLanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: {
						reasoningEffort: "max",
						contextSize: 922_000,
					},
					configuration: {
						reasoningEffort: "max",
						contextSize: 922_000,
					},
				}),
				expect.anything(),
			)
		})

		it("should pass maximum reasoning to the discovered GPT-6 Luna Copilot model", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "max",
			})
			const gpt6LunaModel = {
				...mockLanguageModelChat,
				id: "gpt-6-luna",
				name: "GPT-6 Luna",
				vendor: "copilot",
				family: "gpt-6-luna",
				version: "gpt-6-luna",
			}
			handler["client"] = gpt6LunaModel as any

			expect(handler.getModel().info.supportsReasoningEffort).toContain("max")
			gpt6LunaModel.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Maximum reasoned response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think fully" }])) {
				// consume stream
			}

			expect(gpt6LunaModel.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: { reasoningEffort: "max" },
					configuration: { reasoningEffort: "max" },
				}),
				expect.anything(),
			)
		})

		it.each(["gpt-6.1-sol", "opaque-copilot-selected-id"])(
			"passes GPT-6.1 Sol maximum reasoning for live ID %s on VS Code 1.125.0 without inventing context options",
			async (id) => {
				mockVsCodeVersion.value = "1.125.0"
				replaceHandler({
					vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-6.1-sol", id },
					enableReasoningEffort: true,
					reasoningEffort: "max",
					vsCodeLmContextSize: 922_000,
				})
				const gpt61SolModel = {
					...mockLanguageModelChat,
					id,
					name: "GPT-6.1 Sol",
					vendor: "copilot",
					family: "gpt-6.1-sol",
					version: "gpt-6.1-sol",
					maxInputTokens: 921_793,
					sendRequest: vi.fn().mockResolvedValueOnce({
						stream: (async function* () {
							yield new vscode.LanguageModelTextPart("Maximum reasoned response")
						})(),
					}),
				}
				handler["client"] = gpt61SolModel as unknown as vscode.LanguageModelChat

				for await (const _chunk of handler.createMessage("System", [
					{ role: "user", content: "Think fully" },
				])) {
					// consume stream
				}

				expect(gpt61SolModel.sendRequest).toHaveBeenCalledWith(
					expect.any(Array),
					expect.objectContaining({
						modelOptions: { reasoningEffort: "max" },
						configuration: { reasoningEffort: "max" },
					}),
					expect.anything(),
				)
				expect(handler.getModel()).toMatchObject({
					id,
					instructionModelId: "gpt-6.1-sol",
					toolIdentity: { provider: "vscode-lm", vendor: "copilot", family: "gpt-6.1-sol", id },
					info: {
						supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
						supportsImages: true,
						contextWindow: gpt61SolModel.maxInputTokens,
						contextWindowIncludesOutput: false,
					},
				})
			},
		)

		it.each([
			["claude-opus-5.5", "Claude Opus 5.5", ["low", "medium", "high", "xhigh", "max"]],
			["claude-sonnet-5.5", "Claude Sonnet 5.5", ["low", "medium", "high", "xhigh", "max"]],
			["claude-haiku-5.5", "Claude Haiku 5.5", ["low", "medium", "high", "xhigh", "max"]],
			["gpt-6-astra", "GPT-6 Astra", ["low", "medium", "high", "xhigh", "max"]],
			["gpt-6-luna", "GPT-6 Luna", ["none", "low", "medium", "high", "xhigh", "max"]],
			["gpt-6-sol", "GPT-6 Sol", ["none", "low", "medium", "high", "xhigh", "max"]],
			["gpt-6.1-sol", "GPT-6.1 Sol", ["low", "medium", "high", "xhigh", "max"]],
		] as const)(
			"routes every %s task effort through streaming and single completions",
			async (family, name, efforts) => {
				mockVsCodeVersion.value = "1.138.0"
				handler.dispose()
				const model = {
					...mockLanguageModelChat,
					id: `copilot/${family}/opaque-route`,
					vendor: "copilot",
					family,
					name,
					version: "2026-10-22",
					sendRequest: vi.fn().mockImplementation(async () => ({
						stream: (async function* () {
							yield new vscode.LanguageModelTextPart("Reasoned response")
						})(),
					})),
				}
				const profile: ProviderSettings = {
					apiProvider: "vscode-lm",
					vsCodeLmModelSelector: { vendor: model.vendor, family, id: model.id },
				}
				replaceHandler(profile)
				handler["client"] = model as unknown as vscode.LanguageModelChat

				for (const effort of efforts) {
					const resolution = resolveTaskReasoning(profile, { kind: "effort", effort }, handler.getModel())
					expect(resolution.state.effective).toEqual({ kind: "effort", effort })
					expect(resolution.state.capabilities.efforts).toEqual(efforts)
					handler.setReasoningOptions(resolution.configuration)

					for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think" }])) {
						// Consume the response before issuing the independent single completion.
					}
					await handler.completePrompt("Think")

					expect(model.sendRequest).toHaveBeenCalledTimes(2)
					for (const [, options] of model.sendRequest.mock.calls) {
						expect(options).toMatchObject({
							modelOptions: {
								reasoningEffort: effort,
								...(family.startsWith("claude-") ? { _enableThinking: true } : {}),
							},
							configuration: { reasoningEffort: effort },
						})
						expect(options.configuration).toEqual({ reasoningEffort: effort })
						if (!family.startsWith("claude-"))
							expect(options.modelOptions).not.toHaveProperty("_enableThinking")
					}
					model.sendRequest.mockClear()
				}
				expect(handler.getModel().id).toBe(model.id)
				expect(profile).not.toHaveProperty("reasoningEffort")
			},
		)

		it.each([
			["claude-opus-5.5", "medium"],
			["gpt-6.1-sol", "low"],
		] as const)("omits an unsupported None request for %s", async (family, fallbackEffort) => {
			mockVsCodeVersion.value = "1.138.0"
			handler.dispose()
			const profile: ProviderSettings = {
				apiProvider: "vscode-lm",
				vsCodeLmModelSelector: { vendor: "copilot", family },
				enableReasoningEffort: true,
				reasoningEffort: "none",
			}
			replaceHandler(profile)
			const model = {
				...mockLanguageModelChat,
				id: `copilot/${family}/opaque-route`,
				vendor: "copilot",
				family,
				sendRequest: vi.fn().mockImplementation(async () => ({
					stream: (async function* () {
						yield new vscode.LanguageModelTextPart("Host default response")
					})(),
				})),
			}
			handler["client"] = model as unknown as vscode.LanguageModelChat
			expect(handler.getModel().info.supportsReasoningEffort).not.toContain("none")
			await handler.completePrompt("Think")
			expect(model.sendRequest.mock.calls[0]?.[1]).not.toHaveProperty("modelOptions.reasoningEffort")
			expect(model.sendRequest.mock.calls[0]?.[1]).not.toHaveProperty("configuration.reasoningEffort")
			expect(model.sendRequest.mock.calls[0]?.[1]).not.toHaveProperty("modelOptions._enableThinking")

			const requested = { kind: "effort", effort: "none" } as const
			const resolution = resolveTaskReasoning(profile, requested, handler.getModel())
			expect(resolution.state.requested).toEqual(requested)
			expect(resolution.state.effective).toEqual({ kind: "effort", effort: fallbackEffort })
			handler.setReasoningOptions(resolution.configuration)
			await handler.completePrompt("Use the supported fallback")
			expect(model.sendRequest.mock.calls[1]?.[1]).toMatchObject({
				modelOptions: {
					reasoningEffort: fallbackEffort,
					...(family.startsWith("claude-") ? { _enableThinking: true } : {}),
				},
				configuration: { reasoningEffort: fallbackEffort },
			})
			expect(profile.reasoningEffort).toBe("none")
		})

		it.each([
			["1.125.0", undefined],
			["1.135.0", undefined],
			["1.136.1", true],
			["1.138.0", true],
			["1.141.0", true],
		] as const)("uses the verified Claude thinking bridge on host %s", async (version, enableThinking) => {
			mockVsCodeVersion.value = version
			replaceHandler({ ...defaultOptions, enableReasoningEffort: true, reasoningEffort: "high" })
			handler["client"] = mockCopilotClaudeOpus5LanguageModelChat as unknown as vscode.LanguageModelChat
			mockCopilotClaudeOpus5LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Claude response")
				})(),
			})

			await handler.completePrompt("Think")
			const options = mockCopilotClaudeOpus5LanguageModelChat.sendRequest.mock.calls[0]?.[1]
			expect(options?.modelOptions?._enableThinking).toBe(enableThinking)
			expect(options?.configuration).toEqual({ reasoningEffort: "high" })
		})

		it("should pass Claude's 1M-tier input budget through both model option routes", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "max",
				vsCodeLmContextSize: 936_000,
			})
			const claudeModel = {
				...mockLanguageModelChat,
				id: "claude-opus-4.8",
				name: "Claude Opus 4.8",
				vendor: "copilot",
				family: "claude-opus-4.8",
				version: "claude-opus-4.8",
				maxInputTokens: 936_000,
			}
			handler["client"] = claudeModel as any

			claudeModel.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Claude response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think fully" }])) {
				// consume stream
			}

			expect(claudeModel.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: { reasoningEffort: "max", contextSize: 936_000 },
					configuration: { reasoningEffort: "max", contextSize: 936_000 },
				}),
				expect.anything(),
			)
		})

		it("should pass Claude Opus 5 reasoning and context through both model option routes", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "max",
				vsCodeLmContextSize: 936_000,
			})
			handler["client"] = mockCopilotClaudeOpus5LanguageModelChat as any

			mockCopilotClaudeOpus5LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Claude Opus 5 response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think deeply" }])) {
				// consume stream
			}

			expect(mockCopilotClaudeOpus5LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: { reasoningEffort: "max", contextSize: 936_000 },
					configuration: { reasoningEffort: "max", contextSize: 936_000 },
				}),
				expect.anything(),
			)
		})

		it.each([
			["claude-opus-5", "high"],
			["claude-opus-5.5", "medium"],
		] as const)("enables %s's required default effort through the task resolver", async (family, effort) => {
			mockVsCodeVersion.value = "1.138.0"
			replaceHandler(defaultOptions)
			handler["client"] = {
				...mockCopilotClaudeOpus5LanguageModelChat,
				id: `copilot-${family}`,
				family,
				name: `Claude Opus ${family.slice("claude-opus-".length)}`,
				version: family,
			} as unknown as vscode.LanguageModelChat

			const profile: ProviderSettings = { ...defaultOptions, apiProvider: "vscode-lm" }
			const resolution = resolveTaskReasoning(profile, { kind: "default" }, handler.getModel())
			expect(resolution.state.effective).toEqual({ kind: "effort", effort })
			expect(resolution.state.capabilities.canDisable).toBe(false)
			handler.setReasoningOptions(resolution.configuration)

			mockCopilotClaudeOpus5LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Required reasoning response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think" }])) {
				// consume stream
			}

			expect(mockCopilotClaudeOpus5LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: { reasoningEffort: effort, _enableThinking: true },
					configuration: { reasoningEffort: effort },
				}),
				expect.anything(),
			)
		})

		it("should pass Grok 4.6 reasoning and context through both model option routes", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "xhigh",
				vsCodeLmContextSize: 425_001,
			})
			handler["client"] = mockCopilotGrok46LanguageModelChat as any

			mockCopilotGrok46LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Grok 4.6 response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Think deeply" }])) {
				// consume stream
			}

			expect(mockCopilotGrok46LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: { reasoningEffort: "xhigh", contextSize: 425_001 },
					configuration: { reasoningEffort: "xhigh", contextSize: 425_001 },
				}),
				expect.anything(),
			)
		})

		it("should pass the selected standard context through both model option routes", async () => {
			replaceHandler({
				...defaultOptions,
				vsCodeLmContextSize: 272_000,
			})
			handler["client"] = mockCopilotGpt55LanguageModelChat as any

			mockCopilotGpt55LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Standard context response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [
				{ role: "user", content: "Use standard context" },
			])) {
				// consume stream
			}

			expect(mockCopilotGpt55LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: { contextSize: 272_000 },
					configuration: { contextSize: 272_000 },
				}),
				expect.anything(),
			)
		})

		it("should pass selected high reasoning effort through request options for Copilot GPT-5.3 Codex", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "high",
			})
			handler["client"] = mockCopilotGpt53CodexLanguageModelChat as any

			mockCopilotGpt53CodexLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Codex high reasoning response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [
				{ role: "user", content: "Think carefully" },
			])) {
				// consume stream
			}

			expect(mockCopilotGpt53CodexLanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: {
						reasoningEffort: "high",
					},
					configuration: {
						reasoningEffort: "high",
					},
				}),
				expect.anything(),
			)
		})

		it("should omit stale reasoning effort model options for models without reasoning support", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "high",
			})
			const unsupportedModel = {
				...mockLanguageModelChat,
				id: "copilot-claude-opus-4.5",
				name: "Claude Opus 4.5",
				vendor: "copilot",
				family: "claude-opus-4.5",
				version: "2026-06-01",
			}
			handler["client"] = unsupportedModel as any

			unsupportedModel.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Plain response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Answer" }])) {
				// consume stream
			}

			expect(unsupportedModel.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.not.objectContaining({
					modelOptions: expect.anything(),
					configuration: expect.anything(),
				}),
				expect.anything(),
			)
			const requestOptions = unsupportedModel.sendRequest.mock.calls.at(-1)?.[1]
			expect(requestOptions).not.toHaveProperty("modelOptions")
			expect(requestOptions).not.toHaveProperty("configuration")
		})

		it("preserves an unknown live model ID and omits unverified reasoning options", async () => {
			const unknownModel = {
				...mockLanguageModelChat,
				id: "copilot-unknown-reasoning-model",
				name: "Unknown Copilot Reasoning Model",
				vendor: "copilot",
				family: "unknown-reasoning-model",
				version: "2026-09-20",
			}
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "high",
			})
			handler["client"] = unknownModel as any

			unknownModel.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Unknown model response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Answer" }])) {
				// consume stream
			}

			expect(handler.getModel().id).toBe("copilot-unknown-reasoning-model")
			const requestOptions = unknownModel.sendRequest.mock.calls.at(-1)?.[1]
			expect(requestOptions).not.toHaveProperty("modelOptions")
			expect(requestOptions).not.toHaveProperty("configuration")
		})

		it("should omit reasoning effort model options when disabled", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: false,
				reasoningEffort: "high",
			})
			handler["client"] = mockLanguageModelChat

			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Fast response")
				})(),
			})

			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Answer quickly" }])) {
				// consume stream
			}

			expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.not.objectContaining({
					modelOptions: expect.anything(),
					configuration: expect.anything(),
				}),
				expect.anything(),
			)
			const requestOptions = mockLanguageModelChat.sendRequest.mock.calls.at(-1)?.[1]
			expect(requestOptions).not.toHaveProperty("modelOptions")
			expect(requestOptions).not.toHaveProperty("configuration")
		})

		it.each(["admission", "stream"])(
			"classifies Copilot no-choices failures during %s for bounded recovery",
			async (phase) => {
				const error = new Error("Response contained no choices.")
				if (phase === "admission") mockLanguageModelChat.sendRequest.mockRejectedValueOnce(error)
				else
					mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
						stream: (async function* () {
							yield* []
							throw error
						})(),
					})
				await expect(handler.createMessage("System", []).next()).rejects.toMatchObject({
					message: error.message,
					cause: error,
					retryCategory: "empty-response",
					retryable: true,
					semanticOutputObserved: false,
				})
				expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledOnce()
				expect(mockCancellationSources.at(-1)?.dispose).toHaveBeenCalled()
			},
		)

		it.each(["NoPermissions", "Blocked", "NotFound", "Filtered"])(
			"preserves %s errors even with matching no-choices text",
			async (code) => {
				const error = Object.assign(new Error("Response contained no choices."), { code })
				mockLanguageModelChat.sendRequest.mockRejectedValueOnce(error)
				await expect(handler.createMessage("System", []).next()).rejects.toBe(error)
			},
		)

		it("does not mark an explicit non-retryable no-choices error as retryable", async () => {
			const error = Object.assign(new Error("Response contained no choices."), { retryable: false })
			mockLanguageModelChat.sendRequest.mockRejectedValueOnce(error)
			await expect(handler.createMessage("System", []).next()).rejects.toBe(error)
		})

		it("does not replay no-choices failures after partial text, reasoning, or tool output", async () => {
			for (const part of [
				new vscode.LanguageModelTextPart("Partial answer"),
				{ value: ["Partial reasoning"], id: undefined, metadata: undefined },
				new vscode.LanguageModelToolCallPart("call-1", "read_file", { path: "file.ts" }),
			]) {
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: (async function* () {
						yield part
						throw new Error("Response contained no choices.")
					})(),
				})
				const stream = handler.createMessage("System", [], {
					taskId: "partial-no-choices",
					tools: [createReadFileTool()],
				})
				const firstChunk = await stream.next()
				if (firstChunk.value?.type === "tool_call") {
					expect(await stream.next()).toMatchObject({
						done: false,
						value: { type: "tool_call_end", id: "call-1" },
					})
				}
				await expect(stream.next()).rejects.toMatchObject({ retryable: false, semanticOutputObserved: true })
			}
		})

		it("should handle errors", async () => {
			const systemPrompt = "You are a helpful assistant"
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user" as const,
					content: "Hello",
				},
			]

			mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new Error("API Error"))

			await expect(handler.createMessage(systemPrompt, messages).next()).rejects.toThrow("API Error")
		})

		it.each(["admission", "stream"])(
			"retains safe error fields for a circular %s failure without logging provider payloads",
			async (phase) => {
				const failure: Record<string, unknown> = {
					message: "Provider unavailable",
					code: "RateLimited",
					status: 429,
					retryable: false,
					phase: "untrusted-provider-phase",
					semanticOutputObserved: false,
					headers: { authorization: "private-credential" },
					request: { prompt: "private-prompt" },
					count: 1n,
				}
				failure.self = failure
				if (phase === "admission") mockLanguageModelChat.sendRequest.mockRejectedValueOnce(failure)
				else {
					mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
						stream: (async function* () {
							yield new vscode.LanguageModelTextPart("Partial answer")
							throw failure
						})(),
					})
				}
				const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
				try {
					const stream = handler.createMessage("System", [], { taskId: "safe-error" })
					if (phase === "stream") await stream.next()
					await expect(stream.next()).rejects.toMatchObject({
						message: "Alpha <Language Model API>: Response stream error: Provider unavailable",
						code: "RateLimited",
						status: 429,
						retryable: false,
						phase: phase === "stream" ? "response-stream" : "request-admission",
						semanticOutputObserved: phase === "stream",
					})
					expect(log).not.toHaveBeenCalled()
				} finally {
					log.mockRestore()
				}
			},
		)

		it("preserves retryable provider inactivity from its owning task through VS Code cancellation", async () => {
			const controller = new AbortController()
			controller.abort(new ApiRequestTimeoutError("Owned provider stream", 100))
			await expect(
				handler
					.createMessage("System", [{ role: "user", content: "Hello" }], {
						taskId: "owned-provider-inactivity",
						signal: controller.signal,
					})
					.next(),
			).rejects.toMatchObject({ code: "ProviderTimeout", timeoutScope: "provider_idle", retryable: true })
			expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
		})

		it.each(["request_deadline", "retry_deadline", "compaction_deadline"] as const)(
			"preserves the %s cause through the VS Code cancellation adapter",
			async (timeoutScope) => {
				const controller = new AbortController()
				controller.abort(new ApiStreamDeadlineError(undefined, timeoutScope))
				await expect(
					handler
						.createMessage("System", [{ role: "user", content: "Hello" }], {
							taskId: "typed-deadline",
							signal: controller.signal,
						})
						.next(),
				).rejects.toMatchObject({ code: "ProviderTimeout", timeoutScope, retryable: false })
				expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
			},
		)

		it("should cancel when VS Code LM request startup hangs past the API timeout", async () => {
			mockGetApiRequestTimeoutSetting.mockReturnValue(0.001)

			const systemPrompt = "You are a helpful assistant"
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user" as const,
					content: "Hello",
				},
			]

			mockLanguageModelChat.sendRequest.mockImplementationOnce(() => new Promise(() => undefined))

			await expect(handler.createMessage(systemPrompt, messages).next()).rejects.toThrow(
				/VS Code LM request .* timed out after 1 second/,
			)
			expect(mockCancellationSources[0]?.cancel).toHaveBeenCalled()
		})

		it("enforces a 100ms caller deadline when the configured inactivity timeout is disabled and recovers", async () => {
			vi.useFakeTimers()
			try {
				mockGetApiRequestTimeoutSetting.mockReturnValue(0)
				mockLanguageModelChat.sendRequest.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							setTimeout(
								() =>
									resolve({
										stream: (async function* () {
											yield new vscode.LanguageModelTextPart("Too late")
										})(),
									}),
								1_000,
							)
						}),
				)

				const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
					taskId: "deadline-admission",
					deadline: Date.now() + 100,
				})
				const pending = stream.next()
				const rejected = expect(pending).rejects.toMatchObject({
					name: "ApiStreamDeadlineError",
					phase: "request-admission",
					message: expect.stringContaining("request-admission"),
				})

				await vi.advanceTimersByTimeAsync(100)
				await rejected
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
				expect(handler["currentRequestCancellation"]).toBeNull()
				expect(handler["currentRequestControl"]).toBeNull()

				// The abandoned host promise may resolve later, but it cannot publish output
				// or retain ownership of the handler's next request.
				await vi.advanceTimersByTimeAsync(900)
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: (async function* () {
						yield new vscode.LanguageModelTextPart("Recovered")
					})(),
				})

				const followUp = handler.createMessage("System", [{ role: "user", content: "Follow up" }])
				await expect(followUp.next()).resolves.toMatchObject({
					value: { type: "text", text: "Recovered" },
				})
				await expect(followUp.next()).resolves.toMatchObject({ value: { type: "usage" } })
				await expect(followUp.next()).resolves.toMatchObject({ done: true })
				expect(mockCancellationSources[1]?.cancel).not.toHaveBeenCalled()
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not let periodic response chunks extend the caller deadline", async () => {
			vi.useFakeTimers()
			try {
				let readCount = 0
				const closeResponseIterator = vi.fn(() => Promise.resolve({ done: true as const, value: undefined }))
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: {
						[Symbol.asyncIterator]() {
							return {
								next: () =>
									new Promise<IteratorResult<unknown>>((resolve) => {
										readCount++
										setTimeout(
											() =>
												resolve({
													done: false,
													value: new vscode.LanguageModelTextPart(`Chunk ${readCount}`),
												}),
											40,
										)
									}),
								return: closeResponseIterator,
							}
						},
					},
				})

				const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
					taskId: "deadline-stream",
					deadline: Date.now() + 100,
				})
				const first = stream.next()
				await vi.advanceTimersByTimeAsync(40)
				await expect(first).resolves.toMatchObject({ value: { type: "text", text: "Chunk 1" } })
				const second = stream.next()
				await vi.advanceTimersByTimeAsync(40)
				await expect(second).resolves.toMatchObject({ value: { type: "text", text: "Chunk 2" } })

				const third = stream.next()
				const rejected = expect(third).rejects.toMatchObject({
					name: "ApiStreamDeadlineError",
					phase: "response-stream",
				})
				await vi.advanceTimersByTimeAsync(20)
				await rejected

				expect(readCount).toBe(3)
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(closeResponseIterator).toHaveBeenCalledOnce()
				await vi.advanceTimersByTimeAsync(20)
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		})

		it("reports a caller deadline while awaiting the first response chunk separately from admission", async () => {
			vi.useFakeTimers()
			try {
				const closeResponseIterator = vi.fn(() => Promise.resolve({ done: true as const, value: undefined }))
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: {
						[Symbol.asyncIterator]() {
							return {
								next: () =>
									new Promise<IteratorResult<unknown>>((resolve) => {
										setTimeout(
											() =>
												resolve({
													done: false,
													value: new vscode.LanguageModelTextPart("Late first chunk"),
												}),
											1_000,
										)
									}),
								return: closeResponseIterator,
							}
						},
					},
				})

				const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
					taskId: "deadline-first-response",
					deadline: Date.now() + 100,
				})
				const pending = stream.next()
				const rejected = expect(pending).rejects.toMatchObject({
					name: "ApiStreamDeadlineError",
					phase: "first-response-chunk",
				})
				await vi.advanceTimersByTimeAsync(100)
				await rejected

				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(closeResponseIterator).toHaveBeenCalledOnce()
				await vi.advanceTimersByTimeAsync(900)
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		})

		it("bounds model acquisition, ignores its late result, and reselects for a healthy follow-up", async () => {
			vi.useFakeTimers()
			try {
				handler["client"] = null
				;(vscode.lm.selectChatModels as Mock).mockReset().mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							setTimeout(() => resolve([mockLanguageModelChat]), 1_000)
						}),
				)

				const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
					taskId: "deadline-selection",
					deadline: Date.now() + 100,
				})
				const pending = stream.next()
				const rejected = expect(pending).rejects.toMatchObject({
					name: "ApiStreamDeadlineError",
					phase: "model-selection",
				})
				await vi.advanceTimersByTimeAsync(100)
				await rejected
				expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
				expect(handler["client"]).toBeNull()
				expect(vi.getTimerCount()).toBe(1)

				await vi.advanceTimersByTimeAsync(900)
				expect(handler["client"]).toBeNull()
				expect(vi.getTimerCount()).toBe(0)
				;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([mockLanguageModelChat])
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: (async function* () {
						yield new vscode.LanguageModelTextPart("Recovered after selection")
					})(),
				})
				const followUp = handler.createMessage("System", [{ role: "user", content: "Follow up" }])
				await expect(followUp.next()).resolves.toMatchObject({
					value: { type: "text", text: "Recovered after selection" },
				})
				expect(vscode.lm.selectChatModels).toHaveBeenCalledTimes(2)
			} finally {
				vi.useRealTimers()
			}
		})

		it("cancels stalled model acquisition without disrupting another caller for that selector", async () => {
			handler["client"] = null
			let releaseModels!: (models: vscode.LanguageModelChat[]) => void
			vi.mocked(vscode.lm.selectChatModels)
				.mockReset()
				.mockImplementationOnce(() => new Promise((resolve) => (releaseModels = resolve)))
			const taskCancellation = new AbortController()
			const removeAbortListener = vi.spyOn(taskCancellation.signal, "removeEventListener")
			const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
				taskId: "cancel-selection",
				signal: taskCancellation.signal,
			})
			const pending = stream.next()
			await vi.waitFor(() => expect(vscode.lm.selectChatModels).toHaveBeenCalledOnce())

			taskCancellation.abort(new Error("caller stopped"))

			await expect(pending).rejects.toThrow("Request cancelled by user")
			expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
			expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
			expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
			expect(removeAbortListener).toHaveBeenCalledWith("abort", expect.any(Function))
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Healthy follow-up")
				})(),
			})
			const followUp = handler.createMessage("System", [{ role: "user", content: "Follow up" }])
			const followUpRead = followUp.next()
			releaseModels([mockLanguageModelChat])
			await expect(followUpRead).resolves.toMatchObject({
				value: { type: "text", text: "Healthy follow-up" },
			})
			expect(vscode.lm.selectChatModels).toHaveBeenCalledOnce()
		})

		it("reuses the stream timer for 100 host reads after the first text part", async () => {
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					for (let index = 0; index < 100; index++) yield new vscode.LanguageModelTextPart(String(index))
				})(),
			})
			const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }])
			await expect(stream.next()).resolves.toMatchObject({ value: { type: "text", text: "0" } })
			const schedule = vi.spyOn(globalThis, "setTimeout")
			try {
				const text: string[] = []
				for await (const chunk of stream) {
					if (chunk?.type === "text") text.push(chunk.text)
				}
				expect(text).toEqual(Array.from({ length: 99 }, (_, index) => String(index + 1)))
				expect(schedule.mock.calls.length).toBe(0)
			} finally {
				schedule.mockRestore()
			}
		})

		it("releases the abort wait when a timed-out host stream never settles", async () => {
			vi.useFakeTimers()
			try {
				mockGetApiRequestTimeoutSetting.mockReturnValue(1)
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: {
						[Symbol.asyncIterator]() {
							return { next: () => new Promise(() => undefined) }
						},
					},
				})

				const pending = handler.createMessage("System", [{ role: "user", content: "Hello" }]).next()
				const signal = handler["currentRequestControl"]!.signal
				const rejected = expect(pending).rejects.toMatchObject({
					code: "ProviderTimeout",
					timeoutScope: "provider_idle",
					message: expect.stringMatching(/VS Code LM response stream .* timed out after 1 second/),
				})
				await vi.advanceTimersByTimeAsync(1_000)
				await rejected

				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
				expect(getEventListeners(signal, "abort")).toHaveLength(0)
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		})

		it("should abort a stalled stream read after the first chunk and release request ownership", async () => {
			let readCount = 0
			let stalledReadStarted = false
			const taskCancellation = new AbortController()
			const addAbortListener = vi.spyOn(taskCancellation.signal, "addEventListener")
			const removeAbortListener = vi.spyOn(taskCancellation.signal, "removeEventListener")
			const closeResponseIterator = vi.fn(async () => ({ done: true as const, value: undefined }))
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: {
					[Symbol.asyncIterator]() {
						return {
							next: () => {
								readCount++
								if (readCount === 1) {
									return Promise.resolve({
										done: false as const,
										value: new vscode.LanguageModelTextPart("First chunk"),
									})
								}
								stalledReadStarted = true
								return new Promise<IteratorResult<unknown>>(() => undefined)
							},
							return: closeResponseIterator,
						}
					},
				},
			})

			const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
				taskId: "task-abort",
				signal: taskCancellation.signal,
			})
			await expect(stream.next()).resolves.toMatchObject({
				value: { type: "text", text: "First chunk" },
			})
			const pendingRead = stream.next()
			await vi.waitFor(() => expect(stalledReadStarted).toBe(true))
			const requestCancellation = mockCancellationSources[0]
			expect(addAbortListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true })
			expect(mockLanguageModelChat.sendRequest.mock.calls[0]?.[2]).toBe(requestCancellation.token)

			taskCancellation.abort()

			expect(requestCancellation.cancel).toHaveBeenCalledOnce()
			expect(requestCancellation.token.isCancellationRequested).toBe(true)
			await expect(pendingRead).rejects.toThrow("Request cancelled by user")
			expect(closeResponseIterator).toHaveBeenCalledOnce()
			expect(removeAbortListener).toHaveBeenCalledWith("abort", expect.any(Function))
			expect(requestCancellation.dispose).toHaveBeenCalledOnce()
			expect(handler["currentRequestCancellation"]).toBeNull()
			expect(handler["currentRequestSignalCleanup"]).toBeNull()
		})

		it("should not start a VS Code request when the task signal is already aborted", async () => {
			const taskCancellation = new AbortController()
			taskCancellation.abort()

			const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
				taskId: "already-aborted",
				signal: taskCancellation.signal,
			})

			await expect(stream.next()).rejects.toThrow("Request cancelled by user")
			expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
			expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
			expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
		})

		it("should cancel and dispose its request when the consumer stops reading early", async () => {
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Partial response")
					yield new vscode.LanguageModelTextPart("Unread response")
				})(),
			})

			const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }])
			await expect(stream.next()).resolves.toMatchObject({
				value: { type: "text", text: "Partial response" },
			})
			const cancellation = mockCancellationSources[0]

			await stream.return(undefined)

			expect(cancellation.cancel).toHaveBeenCalledOnce()
			expect(cancellation.dispose).toHaveBeenCalledOnce()
		})

		it("should not let a cancelled predecessor tear down a newly started follow-up", async () => {
			let rejectFirstRead: ((reason?: unknown) => void) | undefined
			const firstTaskCancellation = new AbortController()
			const followUpTaskCancellation = new AbortController()
			const removeFirstAbortListener = vi.spyOn(firstTaskCancellation.signal, "removeEventListener")
			const removeFollowUpAbortListener = vi.spyOn(followUpTaskCancellation.signal, "removeEventListener")
			mockLanguageModelChat.sendRequest
				.mockResolvedValueOnce({
					stream: {
						[Symbol.asyncIterator]() {
							return {
								next: () =>
									new Promise((_resolve, reject) => {
										rejectFirstRead = reject
									}),
							}
						},
					},
				})
				.mockResolvedValueOnce({
					stream: (async function* () {
						yield new vscode.LanguageModelTextPart("Follow-up response")
					})(),
				})

			const firstStream = handler.createMessage("System", [{ role: "user", content: "First" }], {
				taskId: "first",
				signal: firstTaskCancellation.signal,
			})
			const firstRead = firstStream.next()
			await vi.waitFor(() => expect(rejectFirstRead).toBeTypeOf("function"))

			const followUpStream = handler.createMessage("System", [{ role: "user", content: "Follow-up" }], {
				taskId: "follow-up",
				signal: followUpTaskCancellation.signal,
			})
			const followUpRead = followUpStream.next()
			await vi.waitFor(() => expect(mockCancellationSources).toHaveLength(2))
			const followUpCancellation = mockCancellationSources[1]

			expect(removeFirstAbortListener).toHaveBeenCalledWith("abort", expect.any(Function))
			firstTaskCancellation.abort()
			expect(followUpCancellation.cancel).not.toHaveBeenCalled()
			rejectFirstRead?.(new vscode.CancellationError())
			await expect(firstRead).rejects.toThrow("Request cancelled by user")
			expect(followUpCancellation.cancel).not.toHaveBeenCalled()
			await expect(followUpRead).resolves.toMatchObject({
				value: { type: "text", text: "Follow-up response" },
			})
			await expect(followUpStream.next()).resolves.toMatchObject({ value: { type: "usage" } })
			await expect(followUpStream.next()).resolves.toMatchObject({ done: true })
			expect(followUpCancellation.cancel).not.toHaveBeenCalled()
			expect(removeFollowUpAbortListener).toHaveBeenCalledWith("abort", expect.any(Function))
		})
	})

	describe("getModel", () => {
		it("resolves a cold model before capture and retains it through catalog refresh until the next step", async () => {
			vi.mocked(vscode.lm.selectChatModels).mockReset()
			replaceHandler({ vsCodeLmModelSelector: { vendor: "copilot" } })
			const response = () => ({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Done")
				})(),
				text: (async function* () {
					yield "Done"
				})(),
			})
			const original = { ...mockCopilotGpt55LanguageModelChat, sendRequest: vi.fn(async () => response()) }
			const replacement = {
				...mockCopilotClaudeOpus5LanguageModelChat,
				sendRequest: vi.fn(async () => response()),
			}
			vi.mocked(vscode.lm.selectChatModels).mockResolvedValueOnce([original])
			expect(handler.getModel().info.includedTools).toBeUndefined()
			await handler.prepareModel()
			expect(original.sendRequest).not.toHaveBeenCalled()
			expect(handler.getModel()).toMatchObject({ id: original.id, info: { includedTools: ["apply_patch"] } })
			for (const [changed] of vi.mocked(vscode.lm.onDidChangeChatModels).mock.calls) changed()
			vi.mocked(vscode.lm.selectChatModels).mockResolvedValueOnce([replacement])
			for (let attempt = 0; attempt < 2; attempt++) {
				for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Work" }])) {
					/* consume */
				}
			}
			expect(original.sendRequest).toHaveBeenCalledTimes(2)
			expect(replacement.sendRequest).not.toHaveBeenCalled()
			expect(handler.getModel().id).toBe(original.id)
			await handler.prepareModel()
			expect(handler.getModel()).toMatchObject({ id: replacement.id, info: { includedTools: ["edit"] } })
			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Work" }])) {
				/* consume */
			}
			expect(replacement.sendRequest).toHaveBeenCalledOnce()
		})

		it("cancels cold model preparation without retaining a late selection or sending a request", async () => {
			vi.mocked(vscode.lm.selectChatModels).mockReset()
			let release!: (models: vscode.LanguageModelChat[]) => void
			let selected!: () => void
			const selectionStarted = new Promise<void>((resolve) => {
				selected = resolve
			})
			vi.mocked(vscode.lm.selectChatModels).mockImplementationOnce(() => {
				selected()
				return new Promise((resolve) => {
					release = resolve
				})
			})
			const controller = new AbortController()
			const preparing = handler.prepareModel({ signal: controller.signal })
			await selectionStarted
			controller.abort()
			await expect(preparing).rejects.toThrow()
			release([mockLanguageModelChat])
			await Promise.resolve()
			expect(handler.getModel().id).toBe("test-vendor/test-family")
			expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
		})

		it("does not select a model after the preparation deadline", async () => {
			vi.mocked(vscode.lm.selectChatModels).mockReset()
			await expect(handler.prepareModel({ deadline: Date.now() - 1 })).rejects.toThrow()
			expect(vscode.lm.selectChatModels).not.toHaveBeenCalled()
		})

		it("cancels catalog-family binding and ignores its late route before a healthy follow-up", async () => {
			replaceHandler({
				vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-6.1-sol" },
			})
			let bind!: (models: vscode.LanguageModelChat[]) => void
			let markBindingStarted!: () => void
			const bindingStarted = new Promise<void>((resolve) => {
				markBindingStarted = resolve
			})
			vi.mocked(vscode.lm.selectChatModels)
				.mockReset()
				.mockImplementationOnce(() => {
					markBindingStarted()
					return new Promise((resolve) => {
						bind = resolve
					})
				})
			const lateModel = {
				...mockLanguageModelChat,
				vendor: "copilot",
				family: "opaque",
				id: "late-route",
				name: "GPT-6.1 Sol",
			}
			const controller = new AbortController()
			const preparing = handler.prepareModel({ signal: controller.signal })
			await bindingStarted
			controller.abort()
			await expect(preparing).rejects.toThrow()
			bind([lateModel])
			await Promise.resolve()
			expect(handler["client"]).toBeNull()
			expect(lateModel.sendRequest).not.toHaveBeenCalled()

			const currentModel = { ...lateModel, family: "gpt-6.1-sol", id: "current-route" }
			vi.mocked(vscode.lm.selectChatModels).mockResolvedValueOnce([currentModel])
			await handler.prepareModel()
			expect(handler.getModel().id).toBe(currentModel.id)
		})

		it("applies the preparation deadline across catalog-family binding and releases its timer", async () => {
			vi.useFakeTimers()
			let releaseModels!: (models: vscode.LanguageModelChat[]) => void
			try {
				replaceHandler({
					vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-6.1-sol" },
				})
				mockGetApiRequestTimeoutSetting.mockReturnValue(0)
				vi.mocked(vscode.lm.selectChatModels)
					.mockReset()
					.mockImplementationOnce(() => new Promise((resolve) => (releaseModels = resolve)))
				const rejected = expect(handler.prepareModel({ deadline: Date.now() + 100 })).rejects.toMatchObject({
					name: "ApiStreamDeadlineError",
				})
				await vi.advanceTimersByTimeAsync(100)
				await rejected
				expect(vscode.lm.selectChatModels).toHaveBeenCalledExactlyOnceWith({ vendor: "copilot" })
				expect(handler["client"]).toBeNull()
				expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				releaseModels?.([])
				await Promise.resolve()
				vi.useRealTimers()
			}
		})

		it.each([
			["gpt-5.6-sol", "apply_patch"],
			["gpt-5.6-luna", "apply_patch"],
			["claude-opus-4.7", "edit"],
			["gemini-3.1-pro", "edit"],
		])("uses the selected Copilot %s edit tool rather than selector defaults", (family, tool) => {
			handler["client"] = { ...mockLanguageModelChat, vendor: "copilot", family, id: "opaque-selected-id" }
			const model = handler.getModel()
			expect(model.id).toBe("opaque-selected-id")
			expect(model.info.includedTools).toEqual([tool])
			expect(model.info.excludedTools).toBeUndefined()
			expect(model.toolIdentity).toEqual({
				provider: "vscode-lm",
				vendor: "copilot",
				family,
				id: "opaque-selected-id",
			})
		})

		it("should return model info when client exists", async () => {
			const mockModel = { ...mockLanguageModelChat }
			// The handler starts async initialization in the constructor.
			// Make the test deterministic by explicitly (re)initializing here.
			;(vscode.lm.selectChatModels as Mock).mockResolvedValue([mockModel])
			handler["client"] = null
			await handler.initializeClient()

			const model = handler.getModel()
			expect(model.id).toBe("test-model")
			expect(model.info).toBeDefined()
			expect(model.info.contextWindow).toBe(4096)
		})

		it("should return fallback model info when no client exists", () => {
			// Clear the client first
			handler["client"] = null
			const model = handler.getModel()
			expect(model.id).toBe("test-vendor/test-family")
			expect(model.info).toBeDefined()
		})

		it("should return basic model info when client exists", async () => {
			const mockModel = { ...mockLanguageModelChat }
			// The handler starts async initialization in the constructor.
			// Make the test deterministic by explicitly (re)initializing here.
			;(vscode.lm.selectChatModels as Mock).mockResolvedValue([mockModel])
			handler["client"] = null
			await handler.initializeClient()

			const model = handler.getModel()
			expect(model.info).toBeDefined()
			expect(model.info.contextWindow).toBe(4096)
		})

		it("should return Copilot GPT-5.5 reasoning effort support from static model metadata", async () => {
			const mockModel = {
				...mockLanguageModelChat,
				id: "copilot-gpt-5.5",
				name: "GPT-5.5",
				vendor: "copilot",
				family: "gpt-5.5",
				version: "2026-06-01",
				maxInputTokens: 128_000,
			}
			handler["client"] = mockModel as any

			const model = handler.getModel()
			expect(model.info.supportsReasoningEffort).toEqual(["none", "low", "medium", "high", "xhigh"])
			expect(model.info.contextWindow).toBe(128_000)
		})

		it("should return Copilot GPT-5.3 Codex reasoning effort support from static model metadata", async () => {
			const mockModel = {
				...mockLanguageModelChat,
				id: "copilot-gpt-5.3-codex",
				name: "GPT-5.3-Codex",
				vendor: "copilot",
				family: "gpt-5.3-codex",
				version: "2026-06-01",
				maxInputTokens: 128_000,
			}
			handler["client"] = mockModel as any

			const model = handler.getModel()
			expect(model.info.supportsReasoningEffort).toEqual(["low", "medium", "high", "xhigh"])
			expect(model.info.contextWindow).toBe(128_000)
		})

		it("should keep Claude Opus 4.7 on its standard context unless extended context is selected", async () => {
			const mockModel = {
				...mockLanguageModelChat,
				id: "copilot-claude-opus-4.7",
				name: "Claude Opus 4.7",
				vendor: "copilot",
				family: "claude-opus-4.7",
				version: "2026-06-01",
				maxInputTokens: 1_000_000,
			}
			handler["client"] = mockModel as any

			const model = handler.getModel()
			expect(model.info.supportsReasoningEffort).toEqual(["low", "medium", "high", "xhigh", "max"])
			expect(model.info.contextWindow).toBe(200_000)
			expect(model.info.contextWindowIncludesOutput).toBe(false)
		})

		it("should report the selected extended input window", () => {
			replaceHandler({
				...defaultOptions,
				vsCodeLmContextSize: 922_000,
			})
			handler["client"] = mockCopilotGpt56TerraLanguageModelChat as any

			const model = handler.getModel()
			expect(model.info.contextWindow).toBe(921_793)
			expect(model.info.supportsReasoningEffort).toEqual(["none", "low", "medium", "high", "xhigh", "max"])
		})

		it("preserves the selected context while waiting for live model discovery", () => {
			replaceHandler({
				vsCodeLmModelSelector: { vendor: "copilot", family: "claude-opus-4.7" },
				vsCodeLmContextSize: 936_000,
			})
			expect(handler.getModel().info.contextWindow).toBe(936_000)
			expect(handler.getModel().info.contextWindowIncludesOutput).toBe(false)
		})

		it("should ignore a stale extended setting when the live selector only advertises the standard tier", () => {
			replaceHandler({
				...defaultOptions,
				vsCodeLmContextSize: 922_000,
			})
			handler["client"] = {
				...mockCopilotGpt55LanguageModelChat,
				maxInputTokens: 272_000,
			} as any

			const model = handler.getModel()
			expect(model.info.contextWindow).toBe(272_000)
		})

		it("should hard-cap the reported context window to the finite live input limit", () => {
			replaceHandler({
				...defaultOptions,
				vsCodeLmContextSize: 922_000,
			})
			handler["client"] = {
				...mockCopilotGpt56TerraLanguageModelChat,
				maxInputTokens: 123_456,
			} as any

			expect(handler.getModel().info.contextWindow).toBe(123_456)
		})

		it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1])(
			"should use a finite positive static context when the live limit is invalid (%s)",
			(maxInputTokens) => {
				handler["client"] = {
					...mockCopilotGpt55LanguageModelChat,
					maxInputTokens,
				} as any

				expect(handler.getModel().info.contextWindow).toBe(272_000)
			},
		)

		it("should return fallback model info when no client exists", () => {
			// Clear the client first
			handler["client"] = null
			const model = handler.getModel()
			expect(model.info).toBeDefined()
		})
	})

	describe("countTokens", () => {
		beforeEach(() => {
			handler["client"] = mockLanguageModelChat
		})

		it("should count tokens when called outside of an active request", async () => {
			// Ensure no active request cancellation token exists
			handler["currentRequestCancellation"] = null

			mockLanguageModelChat.countTokens.mockResolvedValueOnce(42)

			const content: Anthropic.Messages.ContentBlockParam[] = [{ type: "text", text: "Hello world" }]
			const result = await handler.countTokens(content)

			expect(result).toBe(42)
			expect(mockLanguageModelChat.countTokens).toHaveBeenCalledWith(
				expect.objectContaining({
					role: "user",
					content: [expect.objectContaining({ value: "Hello world" })],
				}),
				expect.any(Object),
			)
		})

		it.each(["1.125.0", "1.138.0", "1.141.0"])(
			"counts complete assistant tool arguments during context measurement on VS Code %s",
			async (version) => {
				mockVsCodeVersion.value = version
				const history = (patch: string): ApiMessage[] => [
					{
						role: "assistant",
						content: [{ type: "tool_use", id: "large-patch", name: "apply_patch", input: { patch } }],
						ts: 1,
					},
				]
				const largePatch = "x".repeat(50_000)
				const largeHistory = history(largePatch)
				const before = structuredClone(largeHistory)
				mockLanguageModelChat.countTokens.mockImplementation(async (message) => JSON.stringify(message).length)
				try {
					const smallCount = await countContextTokens(history("x"), handler, "Instructions")
					const largeCount = await countContextTokens(largeHistory, handler, "Instructions")
					const countedInput = JSON.stringify(mockLanguageModelChat.countTokens.mock.calls)

					expect(largeCount).toBeGreaterThan(smallCount + 40_000)
					expect(countedInput).toContain("large-patch")
					expect(countedInput).toContain("apply_patch")
					expect(countedInput).toContain(largePatch)
					expect(largeHistory).toEqual(before)
				} finally {
					mockLanguageModelChat.countTokens.mockReset()
				}
			},
		)

		it.each(["no client", "failed tokenizer"])(
			"keeps complete tool arguments in the conservative token fallback with %s",
			async (failure) => {
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
				const patch = "🛠️".repeat(10_000)
				const content: Anthropic.Messages.ContentBlockParam[] = [
					{ type: "tool_use", id: "fallback-patch", name: "apply_patch", input: { patch } },
				]
				if (failure === "no client") handler["client"] = null
				else mockLanguageModelChat.countTokens.mockRejectedValueOnce(new Error("Tokenizer unavailable"))
				try {
					const count = await handler.countTokens(content)

					expect(count).toBeGreaterThan(new TextEncoder().encode(patch).byteLength)
					if (failure === "no client") expect(mockLanguageModelChat.countTokens).not.toHaveBeenCalled()
					else expect(mockLanguageModelChat.countTokens).toHaveBeenCalledOnce()
				} finally {
					warnSpy.mockRestore()
					mockLanguageModelChat.countTokens.mockReset()
				}
			},
		)

		it("should count tokens when called during an active request", async () => {
			// Simulate an active request with a cancellation token
			const mockCancellation = {
				token: { isCancellationRequested: false, onCancellationRequested: vi.fn() },
				cancel: vi.fn(),
				dispose: vi.fn(),
			}
			handler["currentRequestCancellation"] = mockCancellation as any

			mockLanguageModelChat.countTokens.mockResolvedValueOnce(50)

			const content: Anthropic.Messages.ContentBlockParam[] = [{ type: "text", text: "Test content" }]
			const result = await handler.countTokens(content)

			expect(result).toBe(50)
			expect(mockLanguageModelChat.countTokens).toHaveBeenCalledWith(
				expect.objectContaining({
					role: "user",
					content: [expect.objectContaining({ value: "Test content" })],
				}),
				expect.any(Object),
			)
		})

		it("should return a conservative nonzero fallback when no client is available", async () => {
			handler["client"] = null
			handler["currentRequestCancellation"] = null

			const content: Anthropic.Messages.ContentBlockParam[] = [{ type: "text", text: "Hello" }]
			const result = await handler.countTokens(content)

			expect(result).toBe(new TextEncoder().encode("Hello").byteLength)
		})

		it("should pass complete chat message objects to the VS Code tokenizer", async () => {
			const message = vscode.LanguageModelChatMessage.User("Count the complete message")
			mockLanguageModelChat.countTokens.mockResolvedValueOnce(17)

			const result = await handler["internalCountTokens"](message)

			expect(result).toBe(17)
			expect(mockLanguageModelChat.countTokens).toHaveBeenCalledWith(message, expect.any(Object))
		})

		it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "invalid"])(
			"should use a conservative fallback for invalid tokenizer output (%s)",
			async (tokenCount) => {
				mockLanguageModelChat.countTokens.mockResolvedValueOnce(tokenCount as number)

				const result = await handler.countTokens([{ type: "text", text: "Fallback text" }])

				expect(result).toBeGreaterThan(0)
			},
		)

		it("should use a conservative fallback when the tokenizer fails", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
			mockLanguageModelChat.countTokens.mockRejectedValueOnce(new Error("Tokenizer unavailable"))

			const result = await handler.countTokens([{ type: "text", text: "Fallback text" }])

			expect(result).toBeGreaterThan(0)
			warnSpy.mockRestore()
		})

		it("rejects promptly on caller cancellation instead of returning a fallback count", async () => {
			vi.useFakeTimers()
			try {
				const callerCancellation = new AbortController()
				const cancellationReason = new Error("context preparation cancelled")
				const removeAbortListener = vi.spyOn(callerCancellation.signal, "removeEventListener")
				mockLanguageModelChat.countTokens.mockImplementationOnce(() => new Promise(() => undefined))
				const pending = handler.countTokens([{ type: "text", text: "Do not finish this count" }], {
					signal: callerCancellation.signal,
					remoteDeadline: Date.now() + 4_000,
				})

				callerCancellation.abort(cancellationReason)

				await expect(pending).rejects.toBe(cancellationReason)
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
				expect(removeAbortListener).toHaveBeenCalledWith("abort", expect.any(Function))
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		})

		it("shares one remote tokenizer allowance across counts with the same deadline", async () => {
			vi.useFakeTimers()
			try {
				mockLanguageModelChat.countTokens.mockImplementationOnce(() => new Promise(() => undefined))
				const text = "Use a conservative estimate after this operation's remote allowance"
				const metadata = { remoteDeadline: new Date(Date.now() + 100) }
				const first = handler.countTokens([{ type: "text", text }], metadata)
				let settled = false
				void first.then(() => {
					settled = true
				})

				await vi.advanceTimersByTimeAsync(99)
				expect(settled).toBe(false)
				await vi.advanceTimersByTimeAsync(1)
				const fallback = new TextEncoder().encode(text).byteLength
				await expect(first).resolves.toBe(fallback)

				// The same absolute allowance is now expired, so subsequent counts never
				// enter the remote tokenizer or pay another per-message timeout.
				await expect(handler.countTokens([{ type: "text", text }], metadata)).resolves.toBe(fallback)
				expect(mockLanguageModelChat.countTokens).toHaveBeenCalledOnce()
				expect(mockCancellationSources).toHaveLength(1)
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		})

		it("should bound a stalled VS Code token count at five seconds and use the local fallback", async () => {
			vi.useFakeTimers()
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
			try {
				mockLanguageModelChat.countTokens.mockImplementationOnce(() => new Promise(() => undefined))
				const text = "Fallback after a stalled provider tokenizer"
				const result = handler.countTokens([{ type: "text", text }])

				await vi.advanceTimersByTimeAsync(5_000)

				await expect(result).resolves.toBe(new TextEncoder().encode(text).byteLength)
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
			} finally {
				warnSpy.mockRestore()
				vi.useRealTimers()
			}
		})

		it("should use the full context as the safety floor when an image token count stalls", async () => {
			vi.useFakeTimers()
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
			try {
				mockLanguageModelChat.countTokens.mockImplementationOnce(() => new Promise(() => undefined))
				const result = handler.countTokens([
					{ type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
				])

				await vi.advanceTimersByTimeAsync(5_000)

				await expect(result).resolves.toBe(mockLanguageModelChat.maxInputTokens)
			} finally {
				warnSpy.mockRestore()
				vi.useRealTimers()
			}
		})

		it("should pass structured image messages to the VS Code tokenizer", async () => {
			handler["currentRequestCancellation"] = null
			mockLanguageModelChat.countTokens.mockResolvedValueOnce(5)

			const content: Anthropic.Messages.ContentBlockParam[] = [
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
			]
			const result = await handler.countTokens(content)

			expect(result).toBe(5)
			expect(mockLanguageModelChat.countTokens).toHaveBeenCalledWith(
				expect.objectContaining({
					role: "user",
					content: [expect.objectContaining({ mimeType: "image/png", data: expect.any(Uint8Array) })],
				}),
				expect.any(Object),
			)
		})
	})

	describe("handler disposal", () => {
		it.each(["token count", "single completion"] as const)(
			"cancels an admitted %s when its handler is disposed",
			async (operation) => {
				handler["client"] = mockLanguageModelChat
				const caller = new AbortController()
				const metadata = { signal: caller.signal }
				let enter!: () => void
				const entered = new Promise<void>((resolve) => (enter = resolve))
				const stall = () => {
					enter()
					return new Promise<never>(() => undefined)
				}
				const close = vi.fn().mockResolvedValue({ done: true })
				if (operation === "token count") {
					mockLanguageModelChat.countTokens.mockImplementationOnce(stall)
				} else {
					mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
						stream: { [Symbol.asyncIterator]: () => ({ next: stall, return: close }) },
					})
				}
				const pending =
					operation === "token count"
						? handler.countTokens([{ type: "text", text: "Measure for compaction" }], metadata)
						: handler.completePrompt("Summarize this prompt", metadata)
				const outcome = pending.catch((error: unknown) => error)
				await entered
				try {
					handler.dispose()
					expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
					expect(await outcome).toMatchObject({ name: "AbortError" })
					expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
					if (operation === "single completion") expect(close).toHaveBeenCalledOnce()
				} finally {
					caller.abort()
					await outcome
				}
			},
		)
	})

	describe("completePrompt", () => {
		it.each(["chat", "enhancement"] as const)(
			"closes a %s response admitted after caller cancellation",
			async (kind) => {
				handler["client"] = mockLanguageModelChat
				let enter!: () => void
				let admit!: (response: { stream: AsyncIterable<unknown> }) => void
				const entered = new Promise<void>((resolve) => (enter = resolve))
				const admitted = new Promise<{ stream: AsyncIterable<unknown> }>((resolve) => (admit = resolve))
				mockLanguageModelChat.sendRequest.mockImplementationOnce(() => {
					enter()
					return admitted
				})
				const controller = new AbortController()
				const pending =
					kind === "chat"
						? handler
								.createMessage("Instructions", [], { taskId: "late", signal: controller.signal })
								.next()
						: handler.completePrompt("Original", { signal: controller.signal })
				const rejected = expect(pending).rejects.toBeInstanceOf(Error)
				await entered
				controller.abort()
				await rejected
				const close = vi.fn().mockResolvedValue({ done: true })
				admit({ stream: { [Symbol.asyncIterator]: () => ({ next: vi.fn(), return: close }) } })
				await Promise.resolve()
				await Promise.resolve()
				expect(close).toHaveBeenCalledOnce()
			},
		)

		it("does not select or contact a model for an already cancelled completion", async () => {
			const controller = new AbortController()
			const reason = new Error("Draft closed")
			controller.abort(reason)
			await expect(handler.completePrompt("Original", { signal: controller.signal })).rejects.toBe(reason)
			expect(vscode.lm.selectChatModels).not.toHaveBeenCalled()
			expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled()
		})

		it("cancels a stalled completion read and releases the host iterator and deadline timer", async () => {
			vi.useFakeTimers()
			try {
				handler["client"] = mockLanguageModelChat
				let enter!: () => void
				const entered = new Promise<void>((resolve) => (enter = resolve))
				const closeResponseIterator = vi.fn(() => new Promise<IteratorResult<unknown>>(() => undefined))
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: {
						[Symbol.asyncIterator]: () => ({
							next: () => {
								enter()
								return new Promise<IteratorResult<unknown>>(() => undefined)
							},
							return: closeResponseIterator,
						}),
					},
				})
				const controller = new AbortController()
				const reason = new Error("Enhancement cancelled")
				const pending = handler.completePrompt("Original", { signal: controller.signal })
				const rejected = expect(pending).rejects.toBe(reason)
				await entered
				controller.abort(reason)
				await rejected
				expect(closeResponseIterator).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
				expect(vi.getTimerCount()).toBe(0)
			} finally {
				vi.useRealTimers()
			}
		})

		it("releases a failed completion stream without waiting for iterator cleanup", async () => {
			handler["client"] = mockLanguageModelChat
			const closeResponseIterator = vi.fn(() => new Promise<IteratorResult<unknown>>(() => undefined))
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: {
					[Symbol.asyncIterator]: () => ({
						next: vi.fn().mockRejectedValue(new Error("Connection lost")),
						return: closeResponseIterator,
					}),
				},
			})

			await expect(handler.completePrompt("Enhance the prompt")).rejects.toThrow(
				"VSCode LM completion error: Connection lost",
			)

			expect(closeResponseIterator).toHaveBeenCalledOnce()
			expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
			expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
		})

		it("closes a timed out completion stream and allows a healthy follow-up", async () => {
			vi.useFakeTimers()
			try {
				mockGetApiRequestTimeoutSetting.mockReturnValue(1)
				handler["client"] = mockLanguageModelChat
				const closeResponseIterator = vi.fn().mockRejectedValue(new Error("Iterator cleanup failed"))
				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: {
						[Symbol.asyncIterator]: () => ({
							next: () => new Promise<IteratorResult<unknown>>(() => undefined),
							return: closeResponseIterator,
						}),
					},
				})

				const pending = handler.completePrompt("Enhance the prompt")
				const rejected = expect(pending).rejects.toThrow(
					/VS Code LM completion stream .* timed out after 1 second/,
				)
				await vi.advanceTimersByTimeAsync(1_000)
				await rejected
				expect(closeResponseIterator).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.cancel).toHaveBeenCalledOnce()
				expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()

				mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
					stream: (async function* () {
						yield new vscode.LanguageModelTextPart("Healthy enhancement")
					})(),
				})
				await expect(handler.completePrompt("Try again")).resolves.toBe("Healthy enhancement")
				expect(mockCancellationSources[1]?.cancel).not.toHaveBeenCalled()
				expect(mockCancellationSources[1]?.dispose).toHaveBeenCalledOnce()
			} finally {
				vi.useRealTimers()
			}
		})

		it("should complete single prompt", async () => {
			const mockModel = { ...mockLanguageModelChat }
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([mockModel])

			const responseText = "Completed text"
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart(responseText)
					return
				})(),
				text: (async function* () {
					yield responseText
					return
				})(),
			})

			// Override the default client with our test client to ensure it uses
			// the mock implementation rather than the default fallback
			handler["client"] = mockLanguageModelChat

			const result = await handler.completePrompt("Test prompt")
			expect(result).toBe(responseText)
			expect(mockLanguageModelChat.sendRequest).toHaveBeenCalled()
			expect(mockCancellationSources[0]?.cancel).not.toHaveBeenCalled()
			expect(mockCancellationSources[0]?.dispose).toHaveBeenCalledOnce()
		})

		it("should pass selected reasoning effort through single prompt completion request options", async () => {
			replaceHandler({
				...defaultOptions,
				enableReasoningEffort: true,
				reasoningEffort: "medium",
			})
			handler["client"] = mockCopilotGpt55LanguageModelChat as any

			mockCopilotGpt55LanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("Completed text")
				})(),
			})

			await handler.completePrompt("Test prompt")

			expect(mockCopilotGpt55LanguageModelChat.sendRequest).toHaveBeenCalledWith(
				expect.any(Array),
				expect.objectContaining({
					modelOptions: {
						reasoningEffort: "medium",
					},
					configuration: {
						reasoningEffort: "medium",
					},
				}),
				expect.anything(),
			)
		})

		it("should omit VS Code thinking parts from single-prompt answer text", async () => {
			handler["client"] = mockLanguageModelChat
			mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
				stream: (async function* () {
					yield { value: "Internal reasoning", id: "reasoning-1", metadata: {} }
					yield new vscode.LanguageModelTextPart("Answer only")
				})(),
			})

			await expect(handler.completePrompt("Test prompt")).resolves.toBe("Answer only")
		})

		it("should handle errors during completion", async () => {
			const mockModel = { ...mockLanguageModelChat }
			;(vscode.lm.selectChatModels as Mock).mockResolvedValueOnce([mockModel])

			mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new Error("Completion failed"))

			// Make sure we're using the mock client
			handler["client"] = mockLanguageModelChat

			const promise = handler.completePrompt("Test prompt")
			await expect(promise).rejects.toThrow("VSCode LM completion error: Completion failed")
		})
	})
})

describe("getVsCodeLmModels", () => {
	it("contains null and circular discovery failures without logging raw provider data", async () => {
		const circular: Record<string, unknown> = {
			code: "NotAuthorized",
			status: 403,
			headers: { authorization: "private-credential" },
			request: { prompt: "private-prompt" },
			count: 1n,
		}
		circular.self = circular
		const selectChatModels = vscode.lm.selectChatModels as Mock
		selectChatModels.mockReset().mockRejectedValueOnce(null).mockRejectedValueOnce(circular)
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
		try {
			await expect(getVsCodeLmModels()).resolves.toEqual([])
			await expect(getVsCodeLmModels()).resolves.toEqual([])
			expect(log).toHaveBeenLastCalledWith("Error fetching VS Code LM models:", {
				code: "NotAuthorized",
				status: 403,
				retryable: false,
			})
			expect(JSON.stringify(log.mock.calls)).not.toContain("private-")
		} finally {
			log.mockRestore()
		}
	})

	it("shares one pending discovery across eight concurrent settings refreshes", async () => {
		let resolveModels!: (models: (typeof mockLanguageModelChat)[]) => void
		const selection = new Promise<(typeof mockLanguageModelChat)[]>((resolve) => {
			resolveModels = resolve
		})
		const selectChatModels = vscode.lm.selectChatModels as Mock
		selectChatModels.mockReset().mockReturnValue(selection)

		const pendingRefreshes = Array.from({ length: 8 }, () => getVsCodeLmModels())
		const selectionCount = selectChatModels.mock.calls.length
		resolveModels([mockCopilotGpt55LanguageModelChat])
		const results = await Promise.all(pendingRefreshes)

		expect(selectionCount).toBe(1)
		for (const models of results) {
			expect(models).toEqual([expect.objectContaining({ id: mockCopilotGpt55LanguageModelChat.id })])
		}
	})

	it("refreshes Copilot models without resolving unrelated vendors", async () => {
		vi.useFakeTimers()
		let releaseUnrelatedModels!: (models: (typeof mockLanguageModelChat)[]) => void
		const unrelatedModels = new Promise<(typeof mockLanguageModelChat)[]>((resolve) => {
			releaseUnrelatedModels = resolve
		})
		const resolveVendor = vi.fn((vendor: string) =>
			vendor === "copilot" ? Promise.resolve([mockCopilotGpt55LanguageModelChat]) : unrelatedModels,
		)
		const selectChatModels = vi.mocked(vscode.lm.selectChatModels)
		selectChatModels.mockReset().mockImplementation(async (selector = {}) => {
			// VS Code 1.125.0 and 1.138.0 await every vendor when the selector omits one.
			const vendors = selector.vendor ? [selector.vendor] : ["copilot", "unrelated"]
			return (await Promise.all(vendors.map(resolveVendor))).flat()
		})
		let completed = false
		const refresh = getVsCodeLmModels().then((models) => {
			completed = true
			return models
		})

		try {
			await vi.advanceTimersByTimeAsync(0)
			expect(resolveVendor.mock.calls.map(([vendor]) => vendor)).toEqual(["copilot"])
			expect(completed).toBe(true)
			await expect(refresh).resolves.toEqual([
				expect.objectContaining({ id: mockCopilotGpt55LanguageModelChat.id }),
			])
		} finally {
			releaseUnrelatedModels([])
			await refresh
			vi.useRealTimers()
		}
	})

	it("refreshes pending discovery on a catalog change before the old lookup settles", async () => {
		vi.useFakeTimers()
		let releaseStale!: (models: vscode.LanguageModelChat[]) => void
		const select = vi
			.mocked(vscode.lm.selectChatModels)
			.mockReset()
			.mockImplementationOnce(() => new Promise((resolve) => (releaseStale = resolve)))
			.mockResolvedValueOnce([mockCopilotGpt56TerraLanguageModelChat])
		try {
			const before = getVsCodeLmModels()
			const changes = vi.mocked(vscode.lm.onDidChangeChatModels)
			changes.mock.calls.at(-1)![0]()
			const after = getVsCodeLmModels()
			await vi.advanceTimersByTimeAsync(0)
			expect(select).toHaveBeenCalledTimes(2)
			for (const refresh of [before, after]) {
				await expect(refresh).resolves.toEqual([
					expect.objectContaining({ id: mockCopilotGpt56TerraLanguageModelChat.id }),
				])
			}
			expect(changes.mock.results.at(-1)?.value.dispose).toHaveBeenCalledOnce()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			releaseStale([mockCopilotGpt55LanguageModelChat])
			vi.useRealTimers()
		}
	})

	it("gives a new catalog its own discovery deadline while the previous refresh times out", async () => {
		vi.useFakeTimers()
		mockGetApiRequestTimeoutSetting.mockReturnValue(1)
		const releases: Array<(models: vscode.LanguageModelChat[]) => void> = []
		const select = vi
			.mocked(vscode.lm.selectChatModels)
			.mockReset()
			.mockImplementation(() => new Promise((resolve) => releases.push(resolve)))
		try {
			const oldRefresh = getVsCodeLmModels()
			await vi.advanceTimersByTimeAsync(900)
			vi.mocked(vscode.lm.onDidChangeChatModels).mock.calls.at(-1)![0]()
			const current = getVsCodeLmModels()
			await vi.advanceTimersByTimeAsync(100)
			await expect(oldRefresh).resolves.toEqual([])
			expect(getVsCodeLmModels()).toBe(current)
			expect(select).toHaveBeenCalledTimes(2)
			releases[1]!([mockCopilotGpt56TerraLanguageModelChat])
			await expect(current).resolves.toEqual([
				expect.objectContaining({ id: mockCopilotGpt56TerraLanguageModelChat.id }),
			])
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			for (const release of releases) release([])
			mockGetApiRequestTimeoutSetting.mockReturnValue(600)
			vi.useRealTimers()
		}
	})

	it("refreshes live discovery again after the previous refresh has settled", async () => {
		const selectChatModels = vscode.lm.selectChatModels as Mock
		selectChatModels
			.mockReset()
			.mockResolvedValueOnce([mockCopilotGpt55LanguageModelChat])
			.mockResolvedValueOnce([mockCopilotGpt56TerraLanguageModelChat])

		await expect(getVsCodeLmModels()).resolves.toEqual([
			expect.objectContaining({ id: mockCopilotGpt55LanguageModelChat.id }),
		])
		await expect(getVsCodeLmModels()).resolves.toEqual([
			expect.objectContaining({ id: mockCopilotGpt56TerraLanguageModelChat.id }),
		])
		expect(selectChatModels).toHaveBeenCalledTimes(2)
	})

	it("shares discovery failures without retaining them for the next refresh", async () => {
		const selectChatModels = vscode.lm.selectChatModels as Mock
		selectChatModels.mockReset().mockRejectedValue(new Error("Copilot consent required"))

		const failedRefreshes = await Promise.all([getVsCodeLmModels(), getVsCodeLmModels()])
		expect(failedRefreshes).toEqual([[], []])
		expect(selectChatModels).toHaveBeenCalledOnce()

		selectChatModels.mockResolvedValueOnce([mockCopilotGpt55LanguageModelChat])
		await expect(getVsCodeLmModels()).resolves.toEqual([
			expect.objectContaining({ id: mockCopilotGpt55LanguageModelChat.id }),
		])
		expect(selectChatModels).toHaveBeenCalledTimes(2)
	})

	it("shares a pending host discovery across timeouts and refreshes again after settlement", async () => {
		vi.useFakeTimers()
		mockGetApiRequestTimeoutSetting.mockReturnValue(1)
		try {
			let resolveModels!: (models: (typeof mockLanguageModelChat)[]) => void
			const selection = new Promise<(typeof mockLanguageModelChat)[]>((resolve) => {
				resolveModels = resolve
			})
			const selectChatModels = vscode.lm.selectChatModels as Mock
			selectChatModels
				.mockReset()
				.mockReturnValueOnce(selection)
				.mockResolvedValueOnce([mockCopilotGpt56TerraLanguageModelChat])

			const timedOutRefresh = getVsCodeLmModels()
			await vi.advanceTimersByTimeAsync(1_000)
			await expect(timedOutRefresh).resolves.toEqual([])

			const retryRefresh = getVsCodeLmModels()
			const concurrentRefresh = getVsCodeLmModels()
			resolveModels([mockCopilotGpt55LanguageModelChat])
			const results = await Promise.all([retryRefresh, concurrentRefresh])
			expect(selectChatModels).toHaveBeenCalledOnce()
			for (const models of results) {
				expect(models).toEqual([expect.objectContaining({ id: mockCopilotGpt55LanguageModelChat.id })])
			}
			await expect(getVsCodeLmModels()).resolves.toEqual([
				expect.objectContaining({ id: mockCopilotGpt56TerraLanguageModelChat.id }),
			])
			expect(selectChatModels).toHaveBeenCalledTimes(2)
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			mockGetApiRequestTimeoutSetting.mockReturnValue(600)
			vi.useRealTimers()
		}
	})

	it("returns only Copilot API selectors discovered in the current VS Code window", async () => {
		const unknownModel = {
			...mockLanguageModelChat,
			id: "claude-3.7-sonnet",
			name: "Claude 3.7 Sonnet",
			vendor: "copilot",
		}
		const currentModel = { ...mockCopilotGpt56TerraLanguageModelChat }
		const cliModel = {
			...mockCopilotGpt56TerraLanguageModelChat,
			id: "gpt-5.6-terra",
			vendor: "copilotid",
		}
		const selectChatModels = vscode.lm.selectChatModels as Mock
		selectChatModels.mockReset()
		selectChatModels.mockResolvedValue([unknownModel, currentModel, cliModel])

		const models = await getVsCodeLmModels()

		expect(vscode.lm.selectChatModels).toHaveBeenCalledWith({ vendor: "copilot" })
		expect(models).toEqual([
			expect.objectContaining({ id: unknownModel.id, name: unknownModel.name }),
			expect.objectContaining({
				vendor: currentModel.vendor,
				family: currentModel.family,
				version: currentModel.version,
				id: currentModel.id,
				name: currentModel.name,
				maxInputTokens: currentModel.maxInputTokens,
			}),
		])
		expect(models.some((model) => model.family === "gpt-5.5")).toBe(false)
		expect(models.some((model) => model.vendor === "copilotid")).toBe(false)
		expect(models.every((model) => !("sendRequest" in model))).toBe(true)
	})

	it("returns no clickable models when VS Code model discovery fails", async () => {
		const selectChatModels = vscode.lm.selectChatModels as Mock
		selectChatModels.mockReset()
		selectChatModels.mockRejectedValue(new Error("Copilot consent required"))

		const models = await getVsCodeLmModels()

		expect(models).toEqual([])
	})

	it("preserves unique live model ids, deduplicates exact identities, and excludes Mythos", async () => {
		const selectChatModels = vscode.lm.selectChatModels as Mock
		selectChatModels.mockReset()
		selectChatModels.mockResolvedValue([
			{ ...mockCopilotGpt55LanguageModelChat, id: "gpt-5.5-standard", maxInputTokens: 272_000 },
			{ ...mockCopilotGpt55LanguageModelChat, id: "gpt-5.5-extended", maxInputTokens: 500_000 },
			{ ...mockCopilotGpt55LanguageModelChat, id: "gpt-5.5-extended", maxInputTokens: 921_793 },
			{
				...mockLanguageModelChat,
				vendor: "copilot",
				family: "claude-mythos-5",
				id: "claude-mythos-5",
				name: "Claude Mythos 5",
			},
		])

		const models = await getVsCodeLmModels()
		const gpt55Models = models.filter((model) => model.family === "gpt-5.5")

		expect(gpt55Models).toEqual([
			expect.objectContaining({ id: "gpt-5.5-standard", maxInputTokens: 272_000 }),
			expect.objectContaining({ id: "gpt-5.5-extended", maxInputTokens: 921_793 }),
		])
		expect(models.some((model) => JSON.stringify(model).includes("mythos"))).toBe(false)
	})
})
