import type * as vscode from "vscode"
import type { ProviderSettings } from "@alpha-code/types"

import type { ApiHandler } from "../../api"
import type { ApiStreamRequestMetadata } from "../../api/transform/stream"
import type { AlphaProvider } from "../../core/webview/AlphaProvider"
import { API } from "../api"

const buildApiHandler = vi.hoisted(() => vi.fn())

vi.mock("vscode")
vi.mock("../../api", () => ({ buildApiHandler }))
vi.mock("../../activate/registerCommands", () => ({ openAlphaInNewTab: vi.fn() }))
vi.mock("../../core/webview/AlphaProvider", () => ({ AlphaProvider: vi.fn() }))

function deferred<T = void>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((complete) => (resolve = complete))
	return { promise, resolve }
}

const configuration: ProviderSettings = {
	apiProvider: "openai",
	openAiModelId: "fixture-model",
	openAiApiKey: "fixture-credential",
}

function fixture() {
	const getProviderSettingsSnapshot = vi.fn(() => configuration)
	const provider = { context: {}, getProviderSettingsSnapshot, on: vi.fn() }
	const api = new API(
		{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
		provider as unknown as AlphaProvider,
	)
	const dispose = vi.fn()
	return { api, getProviderSettingsSnapshot, dispose }
}

describe("public model probe ownership", () => {
	beforeEach(() => buildApiHandler.mockReset())

	it("settles stopped selection without dispatching after its late result", async () => {
		const { api, dispose } = fixture()
		const selecting = deferred<AbortSignal | undefined>()
		const selection = deferred()
		const prepareModel = vi.fn((metadata?: ApiStreamRequestMetadata) => {
			selecting.resolve(metadata?.signal)
			return selection.promise
		})
		const createMessage = vi.fn<ApiHandler["createMessage"]>()
		buildApiHandler.mockReturnValue({
			streamCapabilities: { cancellation: true },
			prepareModel,
			createMessage,
			dispose,
		})

		const probe = api.probeModel()
		try {
			const signal = await selecting.promise
			expect(buildApiHandler).toHaveBeenCalledExactlyOnceWith(configuration)
			await api.stopModelProbes()
			expect(dispose).toHaveBeenCalledOnce()
			expect(signal?.aborted).toBe(true)
			await expect(probe).resolves.toMatchObject({
				status: "failed",
				requests: 0,
				requestPhase: "model-selection",
				failureCode: "cancelled_or_deadline",
			})
		} finally {
			selection.resolve()
			await api.stopModelProbes()
		}
		expect(createMessage).not.toHaveBeenCalled()
	})

	it.each(["the caller", "extension shutdown"])("cancels dispatched work from %s", async (cancelledBy) => {
		const { api, dispose } = fixture()
		const caller = new AbortController()
		const dispatched = deferred<AbortSignal | undefined>()
		const release = deferred()
		const closed = deferred()
		const createMessage = vi.fn<ApiHandler["createMessage"]>(async function* (_prompt, _messages, metadata) {
			dispatched.resolve(metadata?.signal)
			try {
				await release.promise
				yield { type: "text", text: "late output" }
			} finally {
				closed.resolve()
			}
		})
		buildApiHandler.mockReturnValue({
			streamCapabilities: { cancellation: true },
			getModel: () => ({ id: "fixture-model" }),
			createMessage,
			dispose,
		})

		const probe = api.probeModel(caller.signal)
		try {
			const transportSignal = await dispatched.promise
			if (cancelledBy === "the caller") caller.abort()
			else await api.stopModelProbes()
			expect(transportSignal?.aborted).toBe(true)
			expect(caller.signal.aborted).toBe(cancelledBy === "the caller")
			await expect(probe).resolves.toMatchObject({
				status: "failed",
				requests: 1,
				firstTextMs: null,
				failureCode: "cancelled_or_deadline",
			})
			expect(dispose).toHaveBeenCalledOnce()
		} finally {
			release.resolve()
			await closed.promise
			await api.stopModelProbes()
		}
	})

	it("skips configuration and adapter construction for cancelled admissions", async () => {
		const { api, getProviderSettingsSnapshot } = fixture()
		const caller = new AbortController()
		caller.abort()
		const requests = [api.probeModel(caller.signal), api.probeModel()]
		await api.stopModelProbes()
		requests.push(api.probeModel())
		for (const request of requests) {
			await expect(request).resolves.toMatchObject({
				status: "failed",
				requests: 0,
				failureCode: "cancelled_or_deadline",
			})
		}
		expect(getProviderSettingsSnapshot).not.toHaveBeenCalled()
		expect(buildApiHandler).not.toHaveBeenCalled()
	})
})
