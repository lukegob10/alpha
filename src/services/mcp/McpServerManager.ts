import type * as vscode from "vscode"
import type { ExtensionMessage } from "@alpha-code/types"
import { McpHub } from "./McpHub"
import type { AlphaProvider } from "../../core/webview/AlphaProvider"

/**
 * Singleton manager for MCP server instances.
 * Ensures only one set of MCP servers runs across all webviews.
 */
export class McpServerManager {
	private static instance: McpHub | null = null
	private static readonly GLOBAL_STATE_KEY = "mcpHubInstanceId"
	private static providers: Set<AlphaProvider> = new Set()
	private static initializationPromise: Promise<McpHub> | null = null
	private static cleanupPromise: Promise<void> | null = null
	private static readonly hubDisposals = new WeakMap<McpHub, Promise<void>>()

	static async handleMcpEnabledChange(enabled: boolean): Promise<void> {
		// The manager owns the hub during startup, before a provider acquires it.
		if (!this.cleanupPromise) await this.instance?.handleMcpEnabledChange(enabled)
	}

	/**
	 * Get the singleton McpHub instance.
	 * Creates a new instance if one doesn't exist.
	 * Thread-safe implementation using a promise-based lock.
	 */
	static async getInstance(
		context: vscode.ExtensionContext,
		provider: AlphaProvider,
		canAcquire: () => boolean = () => true,
	): Promise<McpHub> {
		// A new client must not acquire the hub being retired by cleanup.
		while (this.cleanupPromise) await this.cleanupPromise
		if (!canAcquire()) throw new DOMException("MCP provider was released", "AbortError")
		this.providers.add(provider)

		if (this.initializationPromise) return this.initializationPromise
		if (this.instance?.disposed) {
			this.instance = null
		}
		if (this.instance) return this.instance

		// The manager owns the hub from construction. Only acquisition waits for readiness.
		const hub = new McpHub(provider, {
			getProvider: () => this.providers.values().next().value,
			notifyProviders: (message) => this.notifyProviders(message),
		})
		this.instance = hub
		const assertAcquirable = () => {
			if (this.cleanupPromise || hub.disposed) throw new DOMException("MCP hub was released", "AbortError")
		}
		this.initializationPromise = hub
			.waitUntilReady()
			.then(async () => {
				assertAcquirable()
				await context.globalState.update(this.GLOBAL_STATE_KEY, Date.now().toString())
				assertAcquirable()
				return hub
			})
			.catch(async (error: unknown) => {
				if (!this.cleanupPromise) {
					await this.disposeHub(hub)
					if (!this.cleanupPromise) this.instance = null
				}
				throw error
			})
			.finally(() => {
				this.initializationPromise = null
			})

		return this.initializationPromise
	}

	private static disposeHub(hub: McpHub): Promise<void> {
		const pending = this.hubDisposals.get(hub)
		if (pending) return pending
		const disposal = Promise.resolve()
			.then(() => hub.dispose())
			.catch((error: unknown) => {
				this.hubDisposals.delete(hub)
				throw error
			})
		this.hubDisposals.set(hub, disposal)
		return disposal
	}

	/**
	 * Remove a provider from the tracked set.
	 * This is called when a webview is disposed.
	 */
	static async unregisterProvider(provider: AlphaProvider, hub?: McpHub): Promise<void> {
		const owned = this.providers.delete(provider)
		// Provider leases include acquisitions awaiting readiness. Client count
		// alone cannot decide whether the shared hub is unused yet.
		const release = owned && hub ? hub.unregisterClient(false) : Promise.resolve()
		if (this.providers.size === 0) {
			// Reserve cleanup before yielding so a new acquisition waits for retirement.
			await Promise.all([release, this.cleanup(provider.context)])
		} else {
			await release
		}
	}

	/**
	 * Notify all registered providers of server state changes.
	 */
	static async notifyProviders(message: ExtensionMessage): Promise<void> {
		await Promise.all(
			[...this.providers].map(async (provider) => {
				try {
					await provider.postMessageToWebview(message)
				} catch (error) {
					console.error("Failed to notify provider:", error)
				}
			}),
		)
	}

	/**
	 * Clean up the singleton instance and all its resources.
	 */
	static async cleanup(context: vscode.ExtensionContext): Promise<void> {
		if (this.cleanupPromise) return this.cleanupPromise
		const hub = this.instance
		const startup = this.initializationPromise
		this.cleanupPromise = Promise.resolve().then(async () => {
			try {
				if (hub) {
					// Cancel provisional startup before joining it. A server may never answer its handshake.
					await this.disposeHub(hub)
					await startup?.catch(() => undefined)
					this.instance = null
					await context.globalState.update(this.GLOBAL_STATE_KEY, undefined)
				}
			} finally {
				this.providers.clear()
				this.cleanupPromise = null
			}
		})
		return this.cleanupPromise
	}
}
