import * as vscode from "vscode"
import { ContextProxy } from "../../core/config/ContextProxy"
import type { CodeIndexSearchResponse, VectorStoreSearchResult } from "./interfaces"
import { IndexingState } from "./interfaces/manager"
import { CodeIndexConfigManager, type CodeIndexConfigurationLoadOptions } from "./config-manager"
import { CodeIndexStateManager } from "./state-manager"
import { CodeIndexServiceFactory } from "./service-factory"
import { CodeIndexSearchService, isCodeIndexSearchReady } from "./search-service"
import { CodeIndexOrchestrator } from "./orchestrator"
import { CacheManager } from "./cache-manager"
import { AlphaIgnoreController } from "../../core/ignore/AlphaIgnoreController"
import fs from "fs/promises"
import ignore from "ignore"
import path from "path"
import { t } from "../../i18n"
import { arePathsEqual, getNativeWorkspaceFolder } from "../../utils/path"
import { withIndexingCancellation } from "./shared/file-indexing"

const WORKSPACE_BOOTSTRAP_CONCURRENCY = 2

export class CodeIndexManager {
	// --- Singleton Implementation ---
	private static instances = new Map<string, CodeIndexManager>() // Map workspace path to instance
	private static workspaceRetirements = new Map<string, Promise<void>>()
	private static stoppedContexts = new WeakSet<vscode.ExtensionContext>()

	// Specialized class instances
	private _configManager: CodeIndexConfigManager | undefined
	private readonly _stateManager: CodeIndexStateManager
	private _serviceFactory: CodeIndexServiceFactory | undefined
	private _orchestrator: CodeIndexOrchestrator | undefined
	private _searchService: CodeIndexSearchService | undefined
	private _cacheManager: CacheManager | undefined

	private _serviceLifecycleTail: Promise<void> = Promise.resolve()
	private readonly settingsOperations = new Set<Promise<unknown>>()
	private readonly lifetime = new AbortController()
	private disposal?: Promise<void>
	private _disposed = false
	private _pendingServiceDisposal?: () => void

	public static getInstance(context: vscode.ExtensionContext, workspacePath?: string): CodeIndexManager | undefined {
		if (CodeIndexManager.stoppedContexts.has(context)) return undefined
		const folder = workspacePath
			? vscode.workspace.workspaceFolders?.find(
					({ uri }) => uri.scheme === "file" && arePathsEqual(uri.fsPath, workspacePath),
				)
			: getNativeWorkspaceFolder()
		if (!folder) return undefined
		workspacePath = folder.uri.fsPath

		const existing = CodeIndexManager.instances.get(workspacePath)
		if (!existing || existing._disposed) {
			const predecessor = CodeIndexManager.workspaceRetirements.get(workspacePath)
			const manager = new CodeIndexManager(workspacePath, folder.uri, context, predecessor)
			CodeIndexManager.instances.set(workspacePath, manager)
			return manager
		}
		return existing
	}

	public static getAllInstances(): CodeIndexManager[] {
		return Array.from(CodeIndexManager.instances.values()).filter((instance) => !instance._disposed)
	}

	public static disposeAll(): void {
		for (const instance of CodeIndexManager.instances.values()) {
			void instance.dispose()
		}
		CodeIndexManager.instances.clear()
	}

	/** Owns native roots and asynchronous teardown for one extension activation. */
	public static startWorkspaceLifecycle(
		context: vscode.ExtensionContext,
		contextProxy: ContextProxy,
		log: (message: string) => void,
	) {
		CodeIndexManager.stoppedContexts.delete(context)
		const initialized = new Set<CodeIndexManager>()
		const waiting = new Set<CodeIndexManager>()
		const retirements = new Set<Promise<void>>()
		let active = 0
		let shutdown: Promise<void> | undefined
		const pump = () => {
			for (const manager of waiting) {
				if (shutdown || active >= WORKSPACE_BOOTSTRAP_CONCURRENCY) break
				waiting.delete(manager)
				active++
				void manager
					.initialize(contextProxy, { refreshSecrets: false })
					.then(() => manager._orchestrator?.whenIdle())
					.catch((error: unknown) => {
						if (!manager._disposed) {
							log(
								`[CodeIndexManager] Workspace initialization failed for ${manager.workspacePath}: ${String(error)}`,
							)
						}
					})
					.finally(() => {
						active--
						pump()
					})
			}
		}
		const retire = (manager: CodeIndexManager) => {
			const { workspacePath } = manager
			initialized.delete(manager)
			waiting.delete(manager)
			CodeIndexManager.instances.delete(workspacePath)
			const disposal = manager.dispose()
			CodeIndexManager.workspaceRetirements.set(workspacePath, disposal)
			retirements.add(disposal)
			const forget = () => {
				retirements.delete(disposal)
				if (CodeIndexManager.workspaceRetirements.get(workspacePath) === disposal) {
					CodeIndexManager.workspaceRetirements.delete(workspacePath)
				}
			}
			void disposal.then(forget, (error: unknown) => {
				forget()
				log(`[CodeIndexManager] Workspace index did not stop: ${String(error)}`)
			})
		}
		const reconcile = () => {
			if (shutdown) return
			const folders = vscode.workspace.workspaceFolders ?? []
			const paths = new Set(folders.filter(({ uri }) => uri.scheme === "file").map(({ uri }) => uri.fsPath))
			for (const manager of CodeIndexManager.instances.values()) {
				if (manager.context === context && !paths.has(manager.workspacePath)) retire(manager)
			}
			for (const workspacePath of paths) {
				const manager = CodeIndexManager.getInstance(context, workspacePath)
				if (!manager || initialized.has(manager)) continue
				initialized.add(manager)
				waiting.add(manager)
			}
			pump()
		}
		// VS Code restarts the extension host when the first root changes. Folder events cover the other roots.
		const subscription = vscode.workspace.onDidChangeWorkspaceFolders(reconcile)
		reconcile()
		return {
			dispose: () => {
				if (shutdown) return shutdown
				CodeIndexManager.stoppedContexts.add(context)
				subscription.dispose()
				for (const manager of CodeIndexManager.instances.values()) {
					if (manager.context === context) retire(manager)
				}
				shutdown = Promise.all(retirements).then(() => undefined)
				return shutdown
			},
		}
	}

	private readonly workspacePath: string
	private readonly _folderUri: vscode.Uri
	private readonly context: vscode.ExtensionContext

	// Private constructor for singleton pattern
	private constructor(
		workspacePath: string,
		folderUri: vscode.Uri,
		context: vscode.ExtensionContext,
		private readonly predecessor?: Promise<void>,
	) {
		this.workspacePath = workspacePath
		this._folderUri = folderUri
		this.context = context
		this._stateManager = new CodeIndexStateManager()
	}

	// --- Public API ---

	/**
	 * Returns the workspaceState key for per-folder indexing enablement,
	 * keyed by the real workspace folder URI so local/remote schemes cannot collide.
	 */
	private _workspaceEnabledKey(): string {
		return "codeIndexWorkspaceEnabled:" + this._folderUri.toString(true)
	}

	public get isWorkspaceEnabled(): boolean {
		const explicit = this.context.workspaceState.get<boolean | undefined>(this._workspaceEnabledKey(), undefined)
		if (explicit !== undefined) return explicit
		return this.autoEnableDefault
	}

	public async setWorkspaceEnabled(enabled: boolean): Promise<void> {
		await this.context.workspaceState.update(this._workspaceEnabledKey(), enabled)
	}

	public get autoEnableDefault(): boolean {
		return this.context.globalState.get("codeIndexAutoEnableDefault", true)
	}

	public async setAutoEnableDefault(enabled: boolean): Promise<void> {
		await this.context.globalState.update("codeIndexAutoEnableDefault", enabled)
	}

	public get onProgressUpdate() {
		return this._stateManager.onProgressUpdate
	}

	private assertInitialized() {
		if (
			this._disposed ||
			!this._configManager ||
			!this._orchestrator ||
			!this._searchService ||
			!this._cacheManager
		) {
			throw new Error("CodeIndexManager not initialized. Call initialize() first.")
		}
	}

	public get state(): IndexingState {
		if (!this.isFeatureEnabled) {
			return "Standby"
		}
		this.assertInitialized()
		return this._orchestrator!.state
	}

	public get isFeatureEnabled(): boolean {
		return this._configManager?.isFeatureEnabled ?? false
	}

	public get isFeatureConfigured(): boolean {
		return this._configManager?.isFeatureConfigured ?? false
	}

	public get isInitialized(): boolean {
		try {
			this.assertInitialized()
			return true
		} catch (error) {
			return false
		}
	}

	public get isSearchAvailable(): boolean {
		return (
			this.isFeatureEnabled &&
			this.isWorkspaceEnabled &&
			this.isFeatureConfigured &&
			this.isInitialized &&
			isCodeIndexSearchReady(this._stateManager.state)
		)
	}

	/**
	 * Initializes the manager with configuration and dependent services.
	 * Must be called before using any other methods.
	 * @returns Object indicating if a restart is needed
	 */
	public initialize(
		contextProxy: ContextProxy,
		options?: CodeIndexConfigurationLoadOptions,
	): Promise<{ requiresRestart: boolean }> {
		return this.trackSettingsOperation(this.initializeConfiguration(contextProxy, options))
	}

	private async initializeConfiguration(
		contextProxy: ContextProxy,
		options?: CodeIndexConfigurationLoadOptions,
	): Promise<{ requiresRestart: boolean }> {
		if (this.predecessor) await this.predecessor
		if (this._disposed) return { requiresRestart: false }
		// 1. ConfigManager Initialization and Configuration Loading
		if (!this._configManager) {
			this._configManager = new CodeIndexConfigManager(contextProxy)
		}
		// Load configuration once to get current state and restart requirements
		const configManager = this._configManager
		const { requiresRestart, serviceRevision } = await configManager.loadConfiguration(options)
		if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return { requiresRestart }

		// 2. Check if feature is enabled
		if (!this.isFeatureEnabled) {
			await this.stopDisabledIndexing(configManager, serviceRevision)
			return { requiresRestart }
		}

		// Legacy embedding providers remain readable for settings import/export,
		// but they must never fall through to Vertex or reuse their old vectors.
		// Keep the feature disabled until the user explicitly selects Vertex.
		if (!this.isFeatureConfigured) {
			await this.enqueueServiceLifecycle(async () => {
				if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return
				const currentOrchestrator = this._orchestrator
				this._searchService?.cancelPending()
				this._orchestrator = undefined
				this._searchService = undefined
				this._serviceFactory = undefined

				if (currentOrchestrator) {
					await this.retireOrchestrator(currentOrchestrator)
				}
			})
			if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return { requiresRestart }
			this._stateManager.setSystemState(
				"Error",
				configManager.configurationError ?? t("embeddings:serviceFactory.codeIndexingNotConfigured"),
			)
			return { requiresRestart }
		}

		// 3. Check if workspace is available
		const workspacePath = this.workspacePath
		if (!workspacePath) {
			this._stateManager.setSystemState("Standby", "No workspace folder open")
			return { requiresRestart }
		}

		// 4. Check workspace-level enablement (before creating expensive services)
		if (!this.isWorkspaceEnabled) {
			this._stateManager.setSystemState("Standby", "Indexing not enabled for this workspace")
			return { requiresRestart }
		}

		// 5. CacheManager Initialization
		if (!this._cacheManager) {
			this._cacheManager = new CacheManager(this.context, this.workspacePath)
			await this._cacheManager.initialize()
			if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return { requiresRestart }
		}

		// 6. Determine if Core Services Need Recreation
		// A factory can survive failed validation without an orchestrator or search service.
		// Rebuild after validation or indexing failures even when the saved settings have not changed.
		const needsServiceRecreation = !this.isInitialized || requiresRestart || this._stateManager.state === "Error"

		if (needsServiceRecreation) {
			await this._recreateServices()
			if (
				!this.isCurrentServiceConfiguration(configManager, serviceRevision) ||
				!this.isFeatureEnabled ||
				!this.isFeatureConfigured ||
				!this.isWorkspaceEnabled
			)
				return { requiresRestart }
		}

		// 7. Handle Indexing Start/Restart
		const shouldStartOrRestartIndexing =
			requiresRestart ||
			(needsServiceRecreation && (!this._orchestrator || this._orchestrator.state !== "Indexing"))

		if (shouldStartOrRestartIndexing) {
			this._orchestrator?.startIndexing()
		}

		return { requiresRestart }
	}

	/**
	 * Initiates the indexing process (initial scan and starts watcher).
	 * Automatically recovers from error state if needed before starting.
	 *
	 * @important This method should NEVER be awaited as it starts a long-running background process.
	 * The indexing will continue asynchronously and progress will be reported through events.
	 */
	public async startIndexing(): Promise<void> {
		if (this._disposed || !this.isFeatureEnabled || !this.isWorkspaceEnabled) {
			return
		}

		// Check if we're in error state and recover if needed
		const currentStatus = this.getCurrentStatus()
		if (currentStatus.systemStatus === "Error") {
			await this.recoverFromError()

			// After recovery, we need to reinitialize since recoverFromError clears all services
			// This will be handled by the caller (webviewMessageHandler) checking isInitialized
			return
		}

		this.assertInitialized()
		await this._orchestrator!.startIndexing()
	}

	/**
	 * Stops any in-progress indexing operation and the file watcher.
	 */
	public stopIndexing(): void {
		this._searchService?.cancelPending()
		if (this._orchestrator) {
			this._orchestrator.stopIndexing()
		}
	}

	/**
	 * Stops the file watcher and potentially cleans up resources.
	 */
	public stopWatcher(): void {
		if (!this.isFeatureEnabled) {
			return
		}
		if (this._orchestrator) {
			this._orchestrator.stopWatcher()
		}
	}

	/**
	 * Recovers from error state by clearing the error and resetting internal state.
	 * This allows the manager to be re-initialized after a recoverable error.
	 *
	 * This method clears all service instances (configManager, serviceFactory, orchestrator, searchService)
	 * to force a complete re-initialization on the next operation. This ensures a clean slate
	 * after recovering from errors such as network failures or configuration issues.
	 *
	 * @remarks
	 * - Safe to call even when not in error state (idempotent)
	 * - Does not restart indexing automatically - call initialize() after recovery
	 * - Service instances will be recreated on next initialize() call
	 * - Prevents race conditions from multiple concurrent recovery attempts
	 */
	public recoverFromError(): Promise<void> {
		return this.enqueueServiceLifecycle(() => this.recoverFromErrorExclusive())
	}

	private async recoverFromErrorExclusive(): Promise<void> {
		try {
			if (this._orchestrator) {
				try {
					await this.retireOrchestrator(this._orchestrator)
				} catch (error) {
					console.error("Failed to retire code index services during recovery:", error)
				}
			}
			// Clear error state
			if (!this._disposed) this._stateManager.setSystemState("Standby", "")
		} catch (error) {
			// Log error but continue with recovery - clearing service instances is more important
			console.error("Failed to clear error state during recovery:", error)
		} finally {
			// Force re-initialization by clearing service instances
			// This ensures a clean slate even if state update failed
			this._configManager = undefined
			this._serviceFactory = undefined
			this._orchestrator = undefined
			this._searchService = undefined
		}
	}

	/**
	 * Cleans up the manager instance.
	 */
	public dispose(): Promise<void> {
		if (this.disposal) return this.disposal
		let resolve!: () => void
		let reject!: (error: unknown) => void
		this.disposal = new Promise<void>((complete, fail) => {
			resolve = complete
			reject = fail
		})
		void this.disposeResources().then(resolve, reject)
		return this.disposal
	}

	private async disposeResources(): Promise<void> {
		this._disposed = true
		this.lifetime.abort()
		const orchestrator = this._orchestrator
		this.stopIndexing()
		orchestrator?.dispose()
		this._orchestrator = undefined
		this._searchService = undefined
		this._pendingServiceDisposal?.()
		this._stateManager.dispose()
		await Promise.allSettled([
			this.predecessor,
			this._serviceLifecycleTail,
			...this.settingsOperations,
			orchestrator?.whenIdle(),
		])
	}

	/**
	 * Clears the admitted backend and its hashes before lifecycle changes can replace it.
	 */
	public async clearIndexData(): Promise<void> {
		const config = this._configManager
		const orchestrator = this._orchestrator
		const isEnabled = () => this.isFeatureEnabled && this.isFeatureConfigured && this.isWorkspaceEnabled
		if (!config || !orchestrator || this._disposed || !isEnabled()) {
			throw new Error(t("embeddings:orchestrator.clearUnavailable"))
		}
		const revision = config.serviceRevision
		const ownsClear = () =>
			this._orchestrator === orchestrator && this.isCurrentServiceConfiguration(config, revision) && isEnabled()
		const completed = await this.enqueueServiceLifecycle(async () => {
			if (!ownsClear()) throw new Error(t("embeddings:orchestrator.clearTargetChanged"))
			this._searchService?.cancelPending()
			await orchestrator.clearIndexData(ownsClear)
			return true
		})
		if (!completed) throw new Error(t("embeddings:orchestrator.clearTargetChanged"))
	}

	// --- Private Helpers ---

	public getCurrentStatus() {
		const status = this._stateManager.getCurrentStatus()
		return {
			...status,
			workspacePath: this.workspacePath,
			workspaceEnabled: this.isWorkspaceEnabled,
			autoEnableDefault: this.autoEnableDefault,
		}
	}

	public async searchIndex(
		query: string,
		directoryPrefix?: string,
		signal?: AbortSignal,
	): Promise<VectorStoreSearchResult[]> {
		if (!this.isFeatureEnabled) {
			return []
		}
		this.assertInitialized()
		return (await this.searchIndexWithDiagnostics(query, directoryPrefix, signal)).results
	}

	public async searchIndexWithDiagnostics(
		query: string,
		directoryPrefix?: string,
		signal?: AbortSignal,
	): Promise<CodeIndexSearchResponse> {
		signal?.throwIfAborted()
		if (!this.isSearchAvailable) {
			if (!this.isFeatureEnabled) throw new Error(t("embeddings:searchDisabled"))
			if (!this.isWorkspaceEnabled) throw new Error(t("embeddings:searchWorkspaceDisabled"))
			if (!this.isFeatureConfigured) throw new Error(t("embeddings:searchNotConfigured"))
			this.assertInitialized()
			throw new Error(t("embeddings:searchNotReady", { state: this._stateManager.state }))
		}
		return this._searchService!.searchIndexWithDiagnostics(query, directoryPrefix, signal)
	}

	/**
	 * Private helper method to recreate services with current configuration.
	 * Used by both initialize() and handleSettingsChange().
	 */
	private _recreateServices(): Promise<void> {
		const configManager = this._configManager
		if (!configManager) return Promise.resolve()
		const serviceRevision = configManager.serviceRevision
		return this.enqueueServiceLifecycle(() => this.recreateServicesExclusive(configManager, serviceRevision))
	}

	private isCurrentServiceConfiguration(configManager: CodeIndexConfigManager, serviceRevision: number): boolean {
		return (
			!this._disposed &&
			this._configManager === configManager &&
			configManager.serviceRevision === serviceRevision
		)
	}

	private trackSettingsOperation<T>(operation: Promise<T>): Promise<T> {
		this.settingsOperations.add(operation)
		const forget = () => this.settingsOperations.delete(operation)
		void operation.then(forget, forget)
		return operation
	}

	private enqueueServiceLifecycle<T>(operation: () => Promise<T>): Promise<T | undefined> {
		const run = () => (this._disposed ? undefined : operation())
		const result = this._serviceLifecycleTail.then(run, run)
		this._serviceLifecycleTail = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	private async retireOrchestrator(orchestrator: CodeIndexOrchestrator): Promise<void> {
		this._searchService?.cancelPending()
		orchestrator.stopIndexing()
		await orchestrator.whenIdle()
		orchestrator.dispose()
	}

	private async stopDisabledIndexing(configManager: CodeIndexConfigManager, serviceRevision: number): Promise<void> {
		this.stopIndexing()
		const publishStandby = () => {
			if (this.isCurrentServiceConfiguration(configManager, serviceRevision) && !this.isFeatureEnabled) {
				this._stateManager.setSystemState("Standby", "Code indexing is disabled")
			}
		}
		if (!this._orchestrator) {
			// Pending validation observes the disabled revision before publishing a replacement.
			publishStandby()
			return
		}
		await this.enqueueServiceLifecycle(async () => {
			if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return
			await this._orchestrator?.whenIdle()
			publishStandby()
		})
	}

	private async recreateServicesExclusive(
		configManager: CodeIndexConfigManager,
		serviceRevision: number,
	): Promise<void> {
		const isCurrent = () =>
			this.isCurrentServiceConfiguration(configManager, serviceRevision) &&
			configManager.isFeatureEnabled &&
			configManager.isFeatureConfigured
		if (!isCurrent()) return
		if (this._orchestrator) {
			await this.retireOrchestrator(this._orchestrator)
			if (this._disposed) return
		}
		// Clear existing services to ensure clean state
		this._orchestrator = undefined
		this._searchService = undefined
		if (!isCurrent()) return

		// (Re)Initialize service factory
		this._serviceFactory = new CodeIndexServiceFactory(configManager, this.workspacePath, this._cacheManager!)

		const ignoreInstance = ignore()
		const workspacePath = this.workspacePath

		if (!workspacePath) {
			this._stateManager.setSystemState("Standby", "")
			return
		}

		// Create .gitignore instance
		const ignorePath = path.join(workspacePath, ".gitignore")
		try {
			const content = await fs.readFile(ignorePath, "utf8")
			ignoreInstance.add(content)
			ignoreInstance.add(".gitignore")
		} catch (error) {
			// Should never happen: reading file failed even though it exists
			console.error("Unexpected error loading .gitignore:", error)
		}
		if (!isCurrent()) return

		// Create AlphaIgnoreController instance
		const alphaIgnoreController = new AlphaIgnoreController(workspacePath)
		let disposeResources = () => alphaIgnoreController.dispose()
		let resourcesDisposed = false
		const disposePending = () => {
			if (resourcesDisposed) return
			resourcesDisposed = true
			disposeResources()
		}
		// Own resources before readiness; disposal cannot wait for network validation to finish.
		this._pendingServiceDisposal = disposePending
		let published = false
		try {
			await alphaIgnoreController.initialize()
			if (!isCurrent()) return

			const { embedder, vectorStore, parser, scanner, fileWatcher } = this._serviceFactory.createServices(
				this.context,
				this._cacheManager!,
				ignoreInstance,
				alphaIgnoreController,
			)
			// The factory's watcher takes ownership of the shared ignore controller.
			disposeResources = () => fileWatcher.dispose()
			const signal = this.lifetime.signal
			const validationResult = await withIndexingCancellation(
				this._serviceFactory.validateEmbedder(embedder, signal),
				signal,
			)
			if (!isCurrent()) return
			if (!validationResult.valid) {
				const errorMessage = validationResult.error || "Embedder configuration validation failed"
				this._stateManager.setSystemState("Error", errorMessage)
				throw new Error(errorMessage)
			}

			const orchestrator = new CodeIndexOrchestrator(
				configManager,
				this._stateManager,
				this.workspacePath,
				this._cacheManager!,
				vectorStore,
				scanner,
				fileWatcher,
			)
			disposeResources = () => orchestrator.dispose()
			const searchService = new CodeIndexSearchService(configManager, this._stateManager, embedder, vectorStore, {
				workspacePath,
				parser,
				pendingFiles: (limit) => fileWatcher.getPendingFilePaths?.(limit) ?? [],
				validateAccess: (filePath) =>
					!ignoreInstance.ignores(filePath) && alphaIgnoreController.validateAccess(filePath),
			})
			this._orchestrator = orchestrator
			this._searchService = searchService
			published = true
			this._stateManager.setSystemState("Standby", "")
		} catch (error) {
			if (!this._disposed) throw error
		} finally {
			this._pendingServiceDisposal = undefined
			if (!published) disposePending()
		}
	}

	/**
	 * Handle code index settings changes.
	 * This method should be called when code index settings are updated
	 * to ensure the CodeIndexConfigManager picks up the new configuration.
	 * If the configuration changes require a restart, the service will be restarted.
	 */
	public handleSettingsChange(
		contextProxy?: ContextProxy,
		options?: CodeIndexConfigurationLoadOptions,
	): Promise<void> {
		return this.trackSettingsOperation(this.applySettingsChange(contextProxy, options))
	}

	private async applySettingsChange(
		contextProxy?: ContextProxy,
		options?: CodeIndexConfigurationLoadOptions,
	): Promise<void> {
		if (this._disposed) return
		const configManager = this._configManager
		if (!configManager) {
			if (contextProxy) await this.initializeConfiguration(contextProxy, options)
			return
		}
		const { requiresRestart, serviceRevision } = await configManager.loadConfiguration(options)
		if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return

		if (!this.isFeatureEnabled) {
			await this.stopDisabledIndexing(configManager, serviceRevision)
			return
		}

		if (!this.isFeatureConfigured) {
			await this.enqueueServiceLifecycle(async () => {
				if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return
				const currentOrchestrator = this._orchestrator
				this._searchService?.cancelPending()
				this._orchestrator = undefined
				this._searchService = undefined
				this._serviceFactory = undefined

				if (currentOrchestrator) {
					await this.retireOrchestrator(currentOrchestrator)
				}
			})
			if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return
			this._stateManager.setSystemState(
				"Error",
				configManager.configurationError ?? t("embeddings:serviceFactory.codeIndexingNotConfigured"),
			)
			return
		}

		if (requiresRestart || (this.isWorkspaceEnabled && !this.isInitialized)) {
			try {
				if (!this._cacheManager) {
					this._cacheManager = new CacheManager(this.context, this.workspacePath)
					await this._cacheManager.initialize()
					if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return
				}

				await this._recreateServices()
				if (!this.isCurrentServiceConfiguration(configManager, serviceRevision)) return
				if (this.isFeatureEnabled && this.isFeatureConfigured && this.isWorkspaceEnabled) {
					void this._orchestrator?.startIndexing()
				}
			} catch (error) {
				console.error("Failed to recreate services:", error)
				throw error
			}
		}
	}
}
