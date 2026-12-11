import http from "node:http"
import https from "node:https"
import * as vscode from "vscode"
import { Package } from "../shared/package"

export interface ProxyConfig {
	enabled: boolean
	serverUrl: string
	/** Legacy setting. Certificate verification stays enabled. */
	tlsInsecure: boolean
	isDebugMode: boolean
}

type GlobalAgent = typeof import("global-agent")
type Undici = typeof import("undici")
type HttpTransport = Pick<typeof http, "get" | "request" | "globalAgent">
type ProxyLogger = (message: string) => void
type ProxyRoutes = {
	serverUrl: string
	restoreNative?: () => void
	stopUndici?: () => Promise<void>
}

let extensionMode: vscode.ExtensionMode | undefined
let activeProxy: vscode.Disposable | undefined

function redactProxyUrl(proxyUrl: string): string {
	try {
		const url = new URL(proxyUrl)
		url.username = ""
		url.password = ""
		return url.toString()
	} catch {
		return "(invalid URL)"
	}
}

/** Capture only the Node transport properties that global-agent replaces. */
function trackTransportPatch(transport: HttpTransport): () => () => void {
	const { get, request, globalAgent } = transport
	return () => {
		const installed = { get: transport.get, request: transport.request, globalAgent: transport.globalAgent }
		return () => {
			if (transport.get === installed.get) transport.get = get
			if (transport.request === installed.request) transport.request = request
			if (transport.globalAgent === installed.globalAgent) transport.globalAgent = globalAgent
		}
	}
}

function installNativeProxy(globalAgent: GlobalAgent, serverUrl: string): () => void {
	const trackHttp = trackTransportPatch(http)
	const trackHttps = trackTransportPatch(https)
	try {
		// A private controller leaves environment variables and an existing GLOBAL_AGENT alone.
		const controller = globalAgent.createGlobalProxyAgent()
		const restoreHttp = trackHttp()
		const restoreHttps = trackHttps()
		controller.HTTP_PROXY = serverUrl
		controller.HTTPS_PROXY = serverUrl
		controller.NO_PROXY = ""
		return () => {
			// A caller may still hold a reference to a patched request method.
			controller.HTTP_PROXY = null
			controller.HTTPS_PROXY = null
			restoreHttp()
			restoreHttps()
		}
	} catch (error) {
		trackHttp()()
		trackHttps()()
		throw error
	}
}

function installUndiciProxy(
	undici: Undici,
	serverUrl: string,
	retire: (stop: () => Promise<void>) => void,
): () => Promise<void> {
	const previousDispatcher = undici.getGlobalDispatcher()
	const previousFetch = globalThis.fetch
	const agent = new undici.ProxyAgent({ uri: serverUrl })
	const fetch: typeof globalThis.fetch = (input, init) =>
		(undici.fetch as unknown as typeof globalThis.fetch)(input, init)
	const stop = async () => {
		try {
			if (globalThis.fetch === fetch) globalThis.fetch = previousFetch
			if (undici.getGlobalDispatcher() === agent) undici.setGlobalDispatcher(previousDispatcher)
		} finally {
			await agent.destroy()
		}
	}
	try {
		undici.setGlobalDispatcher(agent)
		// Preserve the debug route on hosts that wrap the built-in fetch with their own dispatcher.
		globalThis.fetch = fetch
		return stop
	} catch (error) {
		retire(stop)
		throw error
	}
}

/** Initialize debug routing before the extension's network services start. */
export async function initializeNetworkProxy(
	context: vscode.ExtensionContext,
	channel?: vscode.OutputChannel,
): Promise<void> {
	const previousCleanup = activeProxy?.dispose()
	extensionMode = context.extensionMode
	if (!isDebugMode()) {
		await previousCleanup
		return
	}

	const log: ProxyLogger = (message) => {
		if (channel) channel.appendLine(`[NetworkProxy] ${message}`)
		else console.log(`[NetworkProxy] ${message}`)
	}

	let routes: ProxyRoutes | undefined
	let revision = 0
	let disposed = false
	let listener: vscode.Disposable | undefined
	let disposal: Promise<void> | undefined
	let globalAgentModule: Promise<GlobalAgent> | undefined
	let undiciModule: Promise<Undici> | undefined
	const retiredDispatchers = new Set<Promise<void>>()

	const retireDispatcher = (stop: () => Promise<void>) => {
		const closing = stop().catch(() => log("Failed to close the debug proxy dispatcher"))
		retiredDispatchers.add(closing)
		void closing.then(() => retiredDispatchers.delete(closing))
	}
	const restoreRoutes = () => {
		const previous = routes
		routes = undefined
		try {
			previous?.restoreNative?.()
		} catch {
			log("Failed to restore the native HTTP transport")
		} finally {
			if (previous?.stopUndici) retireDispatcher(previous.stopUndici)
		}
	}

	const configure = async (config: ProxyConfig, requestedRevision: number) => {
		if (config.tlsInsecure) {
			log(
				"debugProxy.tlsInsecure is deprecated. TLS verification remains enabled; trust the proxy CA before launching the development host.",
			)
		}
		if (!config.enabled) {
			restoreRoutes()
			return
		}

		const sameRoute = routes?.serverUrl === config.serverUrl ? routes : undefined
		if (sameRoute?.restoreNative && sameRoute.stopUndici) return
		const [globalAgent, undici] = await Promise.allSettled([
			sameRoute?.restoreNative
				? undefined
				: (globalAgentModule ??= import("global-agent").catch((error) => {
						globalAgentModule = undefined
						throw error
					})),
			sameRoute?.stopUndici
				? undefined
				: (undiciModule ??= import("undici").catch((error) => {
						undiciModule = undefined
						throw error
					})),
		])
		if (requestedRevision !== revision || disposed) return

		if (!sameRoute) restoreRoutes()
		const next = (routes ??= { serverUrl: config.serverUrl })
		if (globalAgent.status === "fulfilled" && globalAgent.value) {
			try {
				next.restoreNative = installNativeProxy(globalAgent.value, config.serverUrl)
			} catch {
				log("Failed to configure the native HTTP debug proxy")
			}
		} else if (globalAgent.status === "rejected") {
			log("Failed to load global-agent for the debug proxy")
		}
		if (undici.status === "fulfilled" && undici.value) {
			try {
				next.stopUndici = installUndiciProxy(undici.value, config.serverUrl, retireDispatcher)
			} catch {
				log("Failed to configure the debug proxy dispatcher")
			}
		} else if (undici.status === "rejected") {
			log("Failed to load Undici for the debug proxy")
		}
		if (next.restoreNative || next.stopUndici) log(`Debug proxy configured: ${redactProxyUrl(config.serverUrl)}`)
	}

	let pending = Promise.resolve()
	const refresh = () => {
		if (!disposed) pending = configure(getProxyConfig(), ++revision)
		return pending
	}
	const lifecycle = {
		dispose: () => {
			if (disposed) return disposal
			disposed = true
			if (activeProxy === lifecycle) {
				activeProxy = undefined
				extensionMode = undefined
			}
			try {
				listener?.dispose()
			} catch {
				log("Failed to remove the debug proxy configuration listener")
			}
			restoreRoutes()
			return (disposal = Promise.all(retiredDispatchers).then(() => undefined))
		},
	}
	activeProxy = lifecycle
	context.subscriptions.push(lifecycle)
	listener = vscode.workspace.onDidChangeConfiguration?.((event) => {
		if (
			event.affectsConfiguration(`${Package.name}.debugProxy.enabled`) ||
			event.affectsConfiguration(`${Package.name}.debugProxy.serverUrl`) ||
			event.affectsConfiguration(`${Package.name}.debugProxy.tlsInsecure`)
		) {
			return refresh().catch(() => log("Failed to update debug proxy configuration"))
		}
		return undefined
	})

	let setup = refresh()
	await setup
	while (!disposed && setup !== pending) {
		setup = pending
		await setup
	}
	await previousCleanup
}

/** Get the current proxy configuration based on VS Code settings and extension mode. */
export function getProxyConfig(): ProxyConfig {
	const defaultServerUrl = "http://127.0.0.1:8888"
	if (extensionMode === undefined) {
		return { enabled: false, serverUrl: defaultServerUrl, tlsInsecure: false, isDebugMode: false }
	}

	const config = vscode.workspace.getConfiguration(Package.name)
	const rawServerUrl = config.get<unknown>("debugProxy.serverUrl")
	return {
		enabled: Boolean(config.get<unknown>("debugProxy.enabled")),
		serverUrl: (typeof rawServerUrl === "string" && rawServerUrl.trim()) || defaultServerUrl,
		tlsInsecure: Boolean(config.get<unknown>("debugProxy.tlsInsecure")),
		isDebugMode: isDebugMode(),
	}
}

export function isProxyEnabled(): boolean {
	const config = getProxyConfig()
	return config.enabled && config.isDebugMode
}

export function isDebugMode(): boolean {
	return extensionMode === vscode.ExtensionMode.Development
}
