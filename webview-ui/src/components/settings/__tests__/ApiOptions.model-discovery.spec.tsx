import React from "react"
import { act, cleanup, render, screen } from "@testing-library/react"
import type { OpenAiModelDiscoveryResult, ProviderSettings } from "@alpha-code/types"

const { openAiCompatible } = vi.hoisted(() => ({
	openAiCompatible: vi.fn((_props: { models: Record<string, unknown> | null }) => null),
}))
vi.mock("@src/components/settings/providers", () => ({
	OpenAICompatible: openAiCompatible,
	Vertex: () => null,
	VSCodeLM: () => null,
}))
vi.mock("../ModelPicker", () => ({ ModelPicker: () => null }))
vi.mock("../ThinkingBudget", () => ({ ThinkingBudget: () => null }))
vi.mock("../ApiErrorMessage", () => ({ ApiErrorMessage: () => null }))
vi.mock("../SettingsHelp", () => ({ SettingsHelp: () => null }))
vi.mock("../Verbosity", () => ({ Verbosity: () => null }))
vi.mock("../TemperatureControl", () => ({ TemperatureControl: () => null }))
vi.mock("../RateLimitSecondsControl", () => ({ RateLimitSecondsControl: () => null }))
vi.mock("@src/components/ui", () => ({ SearchableSelect: () => null }))
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("@src/utils/validate", () => ({
	validateApiConfigurationExcludingModelErrors: () => undefined,
	getModelValidationError: () => undefined,
}))
vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@vscode/webview-ui-toolkit/react", () => ({ VSCodeLink: () => null }))

import ApiOptions from "../ApiOptions"
import { vscode } from "@src/utils/vscode"

describe("ApiOptions model discovery", () => {
	const setApiConfigurationField = vi.fn()
	const setErrorMessage = vi.fn()
	const options = (apiConfiguration: ProviderSettings) => (
		<ApiOptions
			uriScheme={undefined}
			apiConfiguration={apiConfiguration}
			setApiConfigurationField={setApiConfigurationField}
			setErrorMessage={setErrorMessage}
			errorMessage={undefined}
			fromWelcomeView
		/>
	)
	const receive = (requestId: string | undefined, openAiModelDiscovery: OpenAiModelDiscoveryResult) =>
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", { data: { type: "openAiModels", requestId, openAiModelDiscovery } }),
			)
		})
	const discoveryFailure = () => screen.queryByText("settings:providers.openAiModelDiscoveryFailed")

	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(vscode.postMessage).mockReset()
		vi.useFakeTimers()
		vi.setSystemTime(0)
	})

	afterEach(() => {
		cleanup()
		vi.useRealTimers()
	})

	it("uses the bundled Copilot catalog without discovery on mount or configuration edits", async () => {
		const view = render(options({ apiProvider: "vscode-lm" }))
		expect(vscode.postMessage).not.toHaveBeenCalled()
		view.rerender(
			options({
				apiProvider: "vscode-lm",
				vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-6.1-sol" },
				openAiBaseUrl: "https://unused.example.com/v1",
			}),
		)
		await act(() => vi.advanceTimersByTimeAsync(250))
		expect(vscode.postMessage).not.toHaveBeenCalled()
	})

	it("debounces OpenAI connection edits for 250 ms and sends the latest values", async () => {
		const configuration: ProviderSettings = {
			apiProvider: "openai",
			openAiBaseUrl: "https://first.example.com/v1",
			openAiApiKey: "saved-key",
		}
		const view = render(options(configuration))
		await act(() => vi.advanceTimersByTimeAsync(200))
		view.rerender(
			options({
				...configuration,
				openAiBaseUrl: "https://latest.example.com/v1",
				openAiHeaders: { "x-custom-header": "latest-value" },
			}),
		)
		await act(() => vi.advanceTimersByTimeAsync(249))
		expect(vscode.postMessage).not.toHaveBeenCalled()
		await act(() => vi.advanceTimersByTimeAsync(1))
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "requestOpenAiModels",
			requestId: expect.any(String),
			values: {
				baseUrl: "https://latest.example.com/v1",
				apiKey: "saved-key",
				customHeaders: {},
				openAiHeaders: { "x-custom-header": "latest-value" },
			},
		})
	})

	it("ignores superseded catalog successes and errors across connection edits", async () => {
		const first: ProviderSettings = {
			apiProvider: "openai",
			openAiBaseUrl: "https://first.example.com/v1",
			openAiApiKey: "saved-key",
		}
		const second = { ...first, openAiBaseUrl: "https://second.example.com/v1" }
		const view = render(options(first))
		const models = () => openAiCompatible.mock.lastCall?.[0].models
		await act(() => vi.advanceTimersByTimeAsync(250))
		const old = vi.mocked(vscode.postMessage).mock.lastCall?.[0].requestId
		view.rerender(options(second))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "cancelOpenAiModelDiscovery", requestId: old })
		receive(old, { status: "success", models: ["old-model"] })
		expect(models()).toBeNull()

		await act(() => vi.advanceTimersByTimeAsync(250))
		const current = vi.mocked(vscode.postMessage).mock.lastCall?.[0].requestId
		expect(current).toEqual(expect.any(String))
		expect(current).not.toBe(old)
		receive(current, { status: "success", models: ["current-model"] })
		receive(old, { status: "error" })
		expect(Object.keys(models() ?? {})).toEqual(["current-model"])
		expect(discoveryFailure()).not.toBeInTheDocument()

		view.rerender(options({ ...second, openAiApiKey: "" }))
		receive(current, { status: "success", models: ["current-model"] })
		expect(models()).toBeNull()
		await act(() => vi.advanceTimersByTimeAsync(250))
		expect(vscode.postMessage).toHaveBeenCalledTimes(3)
	})

	it("shows the current discovery failure and treats a fetched empty catalog as a success", async () => {
		const configuration: ProviderSettings = {
			apiProvider: "openai",
			openAiBaseUrl: "https://first.example.com/v1",
			openAiApiKey: "saved-key",
		}
		const view = render(options(configuration))
		await act(() => vi.advanceTimersByTimeAsync(250))
		const first = vi.mocked(vscode.postMessage).mock.lastCall?.[0].requestId
		receive(first, { status: "error" })
		expect(discoveryFailure()).toBeInTheDocument()
		expect(openAiCompatible.mock.lastCall?.[0].models).toBeNull()

		view.rerender(options({ ...configuration, openAiBaseUrl: "https://second.example.com/v1" }))
		expect(discoveryFailure()).not.toBeInTheDocument()
		await act(() => vi.advanceTimersByTimeAsync(250))
		const second = vi.mocked(vscode.postMessage).mock.lastCall?.[0].requestId
		receive(second, { status: "success", models: [] })
		expect(discoveryFailure()).not.toBeInTheDocument()
		expect(openAiCompatible.mock.lastCall?.[0].models).toEqual({})
	})

	it("cancels pending OpenAI discovery when switching to the bundled Copilot catalog", async () => {
		const view = render(
			options({
				apiProvider: "openai",
				openAiBaseUrl: "https://first.example.com/v1",
				openAiApiKey: "saved-key",
			}),
		)
		await act(() => vi.advanceTimersByTimeAsync(100))
		view.rerender(options({ apiProvider: "vscode-lm" }))
		expect(vscode.postMessage).not.toHaveBeenCalled()
		await act(() => vi.advanceTimersByTimeAsync(250))
		expect(vscode.postMessage).not.toHaveBeenCalled()
	})

	it("starts compatible endpoint discovery when switching from Copilot to OpenAI", async () => {
		const view = render(options({ apiProvider: "vscode-lm" }))
		await act(() => vi.advanceTimersByTimeAsync(250))
		expect(vscode.postMessage).not.toHaveBeenCalled()
		view.rerender(
			options({
				apiProvider: "openai",
				openAiBaseUrl: "https://custom.example.com/v1",
				openAiApiKey: "saved-key",
			}),
		)
		await act(() => vi.advanceTimersByTimeAsync(249))
		expect(vscode.postMessage).not.toHaveBeenCalled()
		await act(() => vi.advanceTimersByTimeAsync(1))
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "requestOpenAiModels",
			requestId: expect.any(String),
			values: {
				baseUrl: "https://custom.example.com/v1",
				apiKey: "saved-key",
				customHeaders: {},
				openAiHeaders: {},
			},
		})
	})

	it("cancels pending OpenAI discovery when the settings editor unmounts", async () => {
		const view = render(
			options({
				apiProvider: "openai",
				openAiBaseUrl: "https://first.example.com/v1",
				openAiApiKey: "saved-key",
			}),
		)
		await act(() => vi.advanceTimersByTimeAsync(100))
		view.unmount()
		await act(() => vi.advanceTimersByTimeAsync(250))
		expect(vscode.postMessage).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("cancels an admitted lookup by request ID when the settings editor unmounts", async () => {
		const view = render(
			options({
				apiProvider: "openai",
				openAiBaseUrl: "https://first.example.com/v1",
				openAiApiKey: "saved-key",
			}),
		)
		await act(() => vi.advanceTimersByTimeAsync(250))
		const requestId = vi.mocked(vscode.postMessage).mock.lastCall?.[0].requestId
		expect(requestId).toEqual(expect.any(String))
		view.unmount()
		expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "cancelOpenAiModelDiscovery", requestId })
	})
})
