import http from "node:http"
import https from "node:https"
import * as vscode from "vscode"
import { initializeNetworkProxy } from "../networkProxy"

type ConfigListener = (event: { affectsConfiguration: (key: string) => boolean }) => unknown
type Destroyable = { destroy: ReturnType<typeof vi.fn> }
type NativeController = { HTTP_PROXY: string | null; HTTPS_PROXY: string | null; NO_PROXY: string | null }

const proxy = vi.hoisted(() => ({
	options: [] as { uri: string }[],
	agents: [] as Destroyable[],
	controllers: [] as NativeController[],
	dispatcher: {} as Destroyable,
	dispatch: vi.fn(),
	fetch: vi.fn(),
	settings: { enabled: true, serverUrl: "https://localhost:8888", tlsInsecure: true },
	listener: undefined as ConfigListener | undefined,
}))
vi.mock("global-agent", () => ({
	createGlobalProxyAgent: () => {
		const controller = { HTTP_PROXY: null, HTTPS_PROXY: null, NO_PROXY: null }
		proxy.controllers.push(controller)
		http.get = vi.fn()
		http.request = vi.fn()
		http.globalAgent = new http.Agent()
		https.get = vi.fn()
		https.request = vi.fn()
		https.globalAgent = new https.Agent()
		return controller
	},
}))
vi.mock("undici", () => ({
	ProxyAgent: class {
		destroy = vi.fn().mockResolvedValue(undefined)
		constructor(options: { uri: string }) {
			proxy.options.push(options)
			proxy.agents.push(this)
		}
	},
	getGlobalDispatcher: () => proxy.dispatcher,
	setGlobalDispatcher: proxy.dispatch,
	fetch: proxy.fetch,
}))
vi.mock("vscode", () => ({
	ExtensionMode: { Production: 1, Development: 2 },
	workspace: {
		getConfiguration: () => ({
			get: (key: string) => proxy.settings[key.replace("debugProxy.", "") as keyof typeof proxy.settings],
		}),
		onDidChangeConfiguration: (listener: ConfigListener) => {
			proxy.listener = listener
			return {
				dispose: () => {
					if (proxy.listener === listener) proxy.listener = undefined
				},
			}
		},
	},
}))

describe("debug proxy lifecycle", () => {
	let initialDispatcher: Destroyable
	let originalFetch: typeof fetch
	let originalHttp: Pick<typeof http, "get" | "request" | "globalAgent">
	let originalHttps: Pick<typeof https, "get" | "request" | "globalAgent">
	const contexts: vscode.ExtensionContext[] = []
	const channel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel

	function makeContext(extensionMode = vscode.ExtensionMode.Development): vscode.ExtensionContext {
		const context = { extensionMode, subscriptions: [] } as unknown as vscode.ExtensionContext
		contexts.push(context)
		return context
	}

	function updateSettings(settings: Partial<typeof proxy.settings>) {
		Object.assign(proxy.settings, settings)
		return proxy.listener?.({
			affectsConfiguration: (key) => Object.keys(settings).some((part) => key.endsWith(part)),
		})
	}

	beforeEach(() => {
		vi.clearAllMocks()
		proxy.options = []
		proxy.agents = []
		proxy.controllers = []
		proxy.settings = { enabled: true, serverUrl: "https://localhost:8888", tlsInsecure: true }
		proxy.dispatcher = initialDispatcher = { destroy: vi.fn() }
		proxy.dispatch.mockImplementation((dispatcher: Destroyable) => {
			proxy.dispatcher = dispatcher
		})
		originalFetch = globalThis.fetch
		originalHttp = { get: http.get, request: http.request, globalAgent: http.globalAgent }
		originalHttps = { get: https.get, request: https.request, globalAgent: https.globalAgent }
		vi.stubEnv("GLOBAL_AGENT_HTTP_PROXY", "http://independent:1234")
		vi.stubEnv("GLOBAL_AGENT_HTTPS_PROXY", undefined)
		vi.stubEnv("GLOBAL_AGENT_NO_PROXY", "localhost")
		vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "1")
	})

	afterEach(async () => {
		await Promise.all(
			contexts.splice(0).flatMap(({ subscriptions }) => subscriptions.map((item) => item.dispose())),
		)
		vi.unstubAllEnvs()
		globalThis.fetch = originalFetch
		Object.assign(http, originalHttp)
		Object.assign(https, originalHttps)
	})

	it("passes no TLS bypass to Undici even for legacy insecure proxy settings", async () => {
		const context = makeContext()
		await initializeNetworkProxy(context, channel)
		expect(proxy.options).toEqual([{ uri: "https://localhost:8888" }])
		expect(proxy.dispatcher).toBe(proxy.agents[0])
		expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe("1")
		expect(globalThis.fetch).not.toBe(originalFetch)
		await globalThis.fetch("https://example.invalid")
		expect(proxy.fetch).toHaveBeenCalledOnce()
		await context.subscriptions[0].dispose()
		expect(globalThis.fetch).toBe(originalFetch)
		expect(proxy.dispatcher).toBe(initialDispatcher)
		expect(proxy.agents[0].destroy).toHaveBeenCalledOnce()
	})

	it("leaves production network configuration alone", async () => {
		const context = makeContext(vscode.ExtensionMode.Production)
		await initializeNetworkProxy(context, channel)
		expect(proxy.options).toEqual([])
		expect(proxy.controllers).toEqual([])
		expect(proxy.listener).toBeUndefined()
		expect(process.env.GLOBAL_AGENT_HTTP_PROXY).toBe("http://independent:1234")
		expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe("1")
		expect(globalThis.fetch).toBe(originalFetch)
	})

	it("replaces both routes on URL change and restores them on disable and reopen", async () => {
		const first = makeContext()
		await initializeNetworkProxy(first, channel)
		const firstFetch = globalThis.fetch
		expect(proxy.controllers[0]).toEqual({
			HTTP_PROXY: "https://localhost:8888",
			HTTPS_PROXY: "https://localhost:8888",
			NO_PROXY: "",
		})
		expect(http.get).not.toBe(originalHttp.get)
		expect(https.globalAgent).not.toBe(originalHttps.globalAgent)

		await updateSettings({ serverUrl: "http://next:1234" })
		expect(proxy.options).toEqual([{ uri: "https://localhost:8888" }, { uri: "http://next:1234" }])
		expect(proxy.controllers[0].HTTP_PROXY).toBeNull()
		expect(proxy.controllers[1].HTTP_PROXY).toBe("http://next:1234")
		expect(proxy.agents[0].destroy).toHaveBeenCalledOnce()
		expect(globalThis.fetch).not.toBe(firstFetch)

		await updateSettings({ enabled: false })
		expect(globalThis.fetch).toBe(originalFetch)
		expect(proxy.dispatcher).toBe(initialDispatcher)
		expect(initialDispatcher.destroy).not.toHaveBeenCalled()
		expect(proxy.agents[1].destroy).toHaveBeenCalledOnce()
		expect(http).toMatchObject(originalHttp)
		expect(https).toMatchObject(originalHttps)
		expect(process.env.GLOBAL_AGENT_HTTP_PROXY).toBe("http://independent:1234")
		expect(process.env.GLOBAL_AGENT_HTTPS_PROXY).toBeUndefined()
		expect(process.env.GLOBAL_AGENT_NO_PROXY).toBe("localhost")

		await updateSettings({ enabled: true })
		expect(proxy.dispatcher).toBe(proxy.agents[2])
		await first.subscriptions[0].dispose()
		await initializeNetworkProxy(makeContext(), channel)
		expect(proxy.dispatcher).toBe(proxy.agents[3])
		expect(proxy.agents[2].destroy).toHaveBeenCalledOnce()
	})

	it("preserves transport changes made independently during the debug session", async () => {
		const context = makeContext()
		await initializeNetworkProxy(context, channel)
		const peerDispatcher = { destroy: vi.fn() }
		const peerFetch = vi.fn()
		const peerRequest = vi.fn()
		proxy.dispatcher = peerDispatcher
		globalThis.fetch = peerFetch
		http.request = peerRequest
		process.env.GLOBAL_AGENT_HTTP_PROXY = "http://peer:5432"

		await context.subscriptions[0].dispose()
		expect(proxy.dispatcher).toBe(peerDispatcher)
		expect(peerDispatcher.destroy).not.toHaveBeenCalled()
		expect(proxy.agents[0].destroy).toHaveBeenCalledOnce()
		expect(globalThis.fetch).toBe(peerFetch)
		expect(http.request).toBe(peerRequest)
		expect(http.get).toBe(originalHttp.get)
		expect(process.env.GLOBAL_AGENT_HTTP_PROXY).toBe("http://peer:5432")
	})

	it("drops stale configuration while updating and after disposal", async () => {
		const context = makeContext()
		await initializeNetworkProxy(context, channel)
		const staleUpdate = updateSettings({ serverUrl: "http://stale:1234" })
		const latestUpdate = updateSettings({ serverUrl: "http://new:1234" })
		await Promise.all([staleUpdate, latestUpdate])
		expect(proxy.options.map(({ uri }) => uri)).toEqual(["https://localhost:8888", "http://new:1234"])

		const oldListener = proxy.listener!
		const closingUpdate = updateSettings({ serverUrl: "http://closing:1234" })
		await context.subscriptions[0].dispose()
		const reopened = initializeNetworkProxy(makeContext(), channel)
		await Promise.all([closingUpdate, reopened, oldListener({ affectsConfiguration: () => true })])
		expect(proxy.options.map(({ uri }) => uri)).toEqual([
			"https://localhost:8888",
			"http://new:1234",
			"http://closing:1234",
		])
		expect(proxy.controllers).toHaveLength(3)
		expect(proxy.dispatcher).toBe(proxy.agents[2])
	})

	it("releases a partially installed dispatcher and retries it without rebuilding the native route", async () => {
		proxy.dispatch.mockImplementationOnce((dispatcher: Destroyable) => {
			proxy.dispatcher = dispatcher
			throw new Error("dispatcher setup failed")
		})
		await initializeNetworkProxy(makeContext(), channel)
		const nativeRequest = http.request
		expect(proxy.dispatcher).toBe(initialDispatcher)
		expect(globalThis.fetch).toBe(originalFetch)
		expect(proxy.agents[0].destroy).toHaveBeenCalledOnce()

		await updateSettings({ tlsInsecure: false })
		expect(proxy.controllers).toHaveLength(1)
		expect(http.request).toBe(nativeRequest)
		expect(proxy.dispatcher).toBe(proxy.agents[1])
	})

	it("waits for an owned dispatcher still closing after reconfiguration", async () => {
		const context = makeContext()
		await initializeNetworkProxy(context, channel)
		let finishClosing!: () => void
		proxy.agents[0].destroy.mockReturnValueOnce(new Promise<void>((resolve) => (finishClosing = resolve)))
		await updateSettings({ serverUrl: "http://next:1234" })
		const closed = vi.fn()
		const stopping = context.subscriptions[0].dispose().then(closed)
		await Promise.resolve()
		expect(closed).not.toHaveBeenCalled()
		expect(proxy.dispatcher).toBe(initialDispatcher)
		finishClosing()
		await stopping
		expect(closed).toHaveBeenCalledOnce()
	})
})
