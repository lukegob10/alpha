import * as fs from "fs/promises"
import * as path from "path"

import * as vscode from "vscode"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js"
import { createMcpOAuthFetch } from "./McpOAuth"
import ReconnectingEventSource from "reconnecting-eventsource"
import {
	CallToolResultSchema,
	ElicitRequestSchema,
	ListResourcesResultSchema,
	ListResourceTemplatesResultSchema,
	ListToolsResultSchema,
	ReadResourceResultSchema,
	ResourceListChangedNotificationSchema,
	ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import chokidar, { FSWatcher } from "chokidar"
import deepEqual from "fast-deep-equal"
import { z } from "zod"

import type {
	ExtensionMessage,
	McpResource,
	McpResourceResponse,
	McpResourceTemplate,
	McpServer,
	McpTool,
	McpToolCallResponse,
} from "@alpha-code/types"

import { t } from "../../i18n"

import { AlphaProvider } from "../../core/webview/AlphaProvider"

import { GlobalFileNames } from "../../shared/globalFileNames"

import { fileExistsAtPath } from "../../utils/fs"
import { arePathsEqual, getWorkspacePath } from "../../utils/path"
import { injectVariables } from "../../utils/config"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { getProjectMcpConfigPath } from "../config-paths"
import { collectPaginatedCatalog, MAX_MCP_CATALOG_ITEMS, validateMcpPaginationCursor } from "./pagination"
import { McpElicitationRouter, type McpElicitationOwner } from "./elicitation"
import { requestWithAbort } from "./requestWithAbort"
import { assertToolResult, callToolTask, type McpTaskProgress } from "./toolTask"

// Discriminated union for connection states
export type ConnectedMcpConnection = {
	type: "connected"
	server: McpServer
	client: Client
	transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport
}

export type DisconnectedMcpConnection = {
	type: "disconnected"
	server: McpServer
	client: null
	transport: null
}

export type McpConnection = ConnectedMcpConnection | DisconnectedMcpConnection

function mayListResources(connection: ConnectedMcpConnection): boolean {
	const capabilities = connection.client.getServerCapabilities?.()
	return !capabilities || !!capabilities.resources
}

// Enum for disable reasons
export enum DisableReason {
	MCP_DISABLED = "mcpDisabled",
	SERVER_DISABLED = "serverDisabled",
}

// Base configuration schema for common settings
const BaseConfigSchema = z.object({
	disabled: z.boolean().optional(),
	timeout: z.number().min(1).max(3600).optional().default(60),
	alwaysAllow: z.array(z.string()).default([]),
	watchPaths: z.array(z.string()).optional(), // paths to watch for changes and restart server
	disabledTools: z.array(z.string()).default([]),
})

// Custom error messages for better user feedback
const typeErrorMessage = "Server type must be 'stdio', 'sse', or 'streamable-http'"
const stdioFieldsErrorMessage =
	"For 'stdio' type servers, you must provide a 'command' field and can optionally include 'args' and 'env'"
const sseFieldsErrorMessage =
	"For 'sse' type servers, you must provide a 'url' field and can optionally include 'headers'"
const streamableHttpFieldsErrorMessage =
	"For 'streamable-http' type servers, you must provide a 'url' field and can optionally include 'headers'"
const mixedFieldsErrorMessage =
	"Cannot mix 'stdio' and ('sse' or 'streamable-http') fields. For 'stdio' use 'command', 'args', and 'env'. For 'sse'/'streamable-http' use 'url' and 'headers'"
const missingFieldsErrorMessage =
	"Server configuration must include either 'command' (for stdio) or 'url' (for sse/streamable-http) and a corresponding 'type' if 'url' is used."

// Helper function to create a refined schema with better error messages
const createServerTypeSchema = () => {
	return z.union([
		// Stdio config (has command field)
		BaseConfigSchema.extend({
			type: z.enum(["stdio"]).optional(),
			command: z.string().min(1, "Command cannot be empty"),
			args: z.array(z.string()).optional(),
			cwd: z.string().optional(),
			env: z.record(z.string(), z.string()).optional(),
			// Ensure no SSE fields are present
			url: z.undefined().optional(),
			headers: z.undefined().optional(),
		})
			.transform((data) => ({
				...data,
				type: "stdio" as const,
			}))
			.refine((data) => data.type === undefined || data.type === "stdio", { message: typeErrorMessage }),
		// SSE config (has url field)
		BaseConfigSchema.extend({
			type: z.enum(["sse"]).optional(),
			url: z.string().url("URL must be a valid URL format"),
			headers: z.record(z.string(), z.string()).optional(),
			// Ensure no stdio fields are present
			command: z.undefined().optional(),
			args: z.undefined().optional(),
			env: z.undefined().optional(),
		})
			.transform((data) => ({
				...data,
				type: "sse" as const,
			}))
			.refine((data) => data.type === undefined || data.type === "sse", { message: typeErrorMessage }),
		// StreamableHTTP config (has url field)
		BaseConfigSchema.extend({
			type: z.enum(["streamable-http"]).optional(),
			url: z.string().url("URL must be a valid URL format"),
			headers: z.record(z.string(), z.string()).optional(),
			// Ensure no stdio fields are present
			command: z.undefined().optional(),
			args: z.undefined().optional(),
			env: z.undefined().optional(),
		})
			.transform((data) => ({
				...data,
				type: "streamable-http" as const,
			}))
			.refine((data) => data.type === undefined || data.type === "streamable-http", {
				message: typeErrorMessage,
			}),
	])
}

// Server configuration schema with automatic type inference and validation
export const ServerConfigSchema = createServerTypeSchema()

// Settings schema
const McpSettingsSchema = z.object({
	mcpServers: z.record(z.string(), ServerConfigSchema),
})

// Preserve unrelated settings and validate only the server changed by a locked mutation.
const McpSettingsFileSchema = McpSettingsSchema.extend({ mcpServers: z.record(z.string(), z.unknown()) }).passthrough()

export interface McpHubOptions {
	getProvider?: () => AlphaProvider | undefined
	notifyProviders?: (message: ExtensionMessage) => Promise<void>
}

function toolExecution(client: Client, tool?: McpTool): "direct" | "task" | "unsupported" {
	const support = tool?.execution?.taskSupport
	if (support !== "required" && support !== "optional") return "direct"
	if (client.getServerCapabilities?.()?.tasks?.requests?.tools?.call) return "task"
	return support === "required" ? "unsupported" : "direct"
}

export class McpHub {
	private providerRef: WeakRef<AlphaProvider>
	private disposables: vscode.Disposable[] = []
	private settingsWatcher?: vscode.Disposable
	private fileWatchers: Map<string, FSWatcher[]> = new Map()
	private readonly fileWatcherClosures = new Map<string, Promise<void>>()
	private projectMcpWatcher?: vscode.Disposable
	private isDisposed: boolean = false
	connections: McpConnection[] = []
	private refCount: number = 0 // Reference counter for active clients
	private configChangeDebounceTimers: Map<string, NodeJS.Timeout> = new Map()
	private pendingConfigChanges = new Map<
		string,
		{ filePath: string; source: "global" | "project"; isCurrent?: () => boolean }
	>()
	private isProgrammaticUpdate: boolean = false
	private flagResetTimer?: NodeJS.Timeout
	private pendingConfigUpdates = 0
	private initializationPromise: Promise<void>
	private connectionRefresh?: Promise<void>
	private readonly connectionWork = new Set<Promise<void>>()
	private connectionControllers = new Map<ConnectedMcpConnection, AbortController>()
	private catalogRefreshControllers = new Map<
		ConnectedMcpConnection,
		{ controller: AbortController; full: boolean }
	>()
	private connectionAttempts = new Map<string, AbortController>()
	private readonly connectionClosures = new Map<McpConnection, Promise<void>>()
	private readonly configRevisions = { global: 0, project: 0 }
	private mcpEnablement?: { enabled: boolean; teardown?: Promise<void>; application?: Promise<void> }
	private readonly elicitationRouters = new WeakMap<Client, McpElicitationRouter>()
	private latestCatalogRefresh = new WeakMap<ConnectedMcpConnection, Promise<void>>()
	private catalogErrors = new WeakMap<ConnectedMcpConnection, string>()
	private catalogChanges = new Map<
		ConnectedMcpConnection,
		{ requested: boolean; ready: Promise<void>; publication: Promise<void> }
	>()
	private catalogPublication?: Promise<void>
	private catalogPublicationRequested = false
	private catalogRevisions = new WeakMap<ConnectedMcpConnection, number>()
	private declaredServerConfigs = new WeakMap<McpConnection, z.infer<typeof ServerConfigSchema>>()

	constructor(
		provider: AlphaProvider,
		private readonly options: McpHubOptions = {},
	) {
		this.providerRef = new WeakRef(provider)
		this.watchMcpSettingsFile().catch((error) => {
			console.error("Failed to watch global MCP settings:", error)
		})
		this.watchProjectMcpFile().catch(console.error)
		this.setupWorkspaceFoldersWatcher()
		this.initializationPromise = Promise.all([
			this.initializeGlobalMcpServers(),
			this.initializeProjectMcpServers(),
		]).then(() => {})
	}

	public get disposed(): boolean {
		return this.isDisposed
	}

	private getProvider(): AlphaProvider | undefined {
		return this.options.getProvider ? this.options.getProvider() : this.providerRef.deref()
	}

	/**
	 * Waits until all MCP servers have finished their initial connection attempts.
	 */
	async waitUntilReady(): Promise<void> {
		await this.initializationPromise
	}

	/** A revision is executable only after discovery has settled successfully for this exact connection. */
	getServerCatalogRevision(server: McpServer): number | undefined {
		const connection = this.connections.find((entry) => entry.server === server)
		if (
			this.isDisposed ||
			this.isMcpDisabled() ||
			connection?.type !== "connected" ||
			server.disabled ||
			server.status !== "connected" ||
			this.catalogChanges.has(connection) ||
			this.catalogRefreshControllers.has(connection) ||
			this.catalogErrors.has(connection)
		)
			return undefined
		return this.catalogRevisions.get(connection) ?? 0
	}

	/** Join existing discovery without letting one task's cancellation abort a refresh shared by other views. */
	async awaitCatalogReady(signal?: AbortSignal): Promise<void> {
		await requestWithAbort(async () => {
			while (true) {
				if (this.isDisposed) throw new DOMException("MCP hub is disposed", "AbortError")
				signal?.throwIfAborted()
				if (this.isMcpDisabled()) return
				const connections = this.connections.filter(
					(connection): connection is ConnectedMcpConnection =>
						connection.type === "connected" &&
						!connection.server.disabled &&
						connection.server.status === "connected",
				)
				const revisions = connections.map((connection) => this.catalogRevisions.get(connection) ?? 0)
				await Promise.all(
					connections.map(async (connection) => {
						try {
							await this.catalogChanges.get(connection)?.ready
							const refresh = this.latestCatalogRefresh.get(connection)
							if (refresh) await this.waitForCurrentCatalog(connection, refresh)
						} catch (error) {
							// Reported discovery failures revoke this server's bindings while unrelated tools remain available.
							if (
								this.connections.includes(connection) &&
								connection.server.status === "connected" &&
								!this.catalogErrors.has(connection)
							)
								throw error
						}
					}),
				)
				signal?.throwIfAborted()
				const current = this.connections.filter(
					(connection) =>
						connection.type === "connected" &&
						!connection.server.disabled &&
						connection.server.status === "connected",
				)
				if (
					current.length === connections.length &&
					connections.every(
						(connection, index) =>
							current.includes(connection) &&
							(this.getServerCatalogRevision(connection.server) === revisions[index] ||
								(this.catalogErrors.has(connection) &&
									!this.catalogChanges.has(connection) &&
									!this.catalogRefreshControllers.has(connection) &&
									(this.catalogRevisions.get(connection) ?? 0) === revisions[index])),
					)
				)
					return
			}
		}, signal)
	}
	/**
	 * Registers a client (e.g., AlphaProvider) using this hub.
	 * Increments the reference count.
	 */
	public registerClient(): void {
		this.refCount++
	}

	/**
	 * Unregisters a client. Decrements the reference count.
	 * By default, disposes the hub when its last client disconnects. The shared
	 * manager also accounts for pending acquisitions before deciding to dispose.
	 */
	public async unregisterClient(disposeWhenUnused = true): Promise<void> {
		this.refCount--

		if (disposeWhenUnused && this.refCount <= 0) {
			await this.dispose()
		}
	}

	/**
	 * Validates and normalizes server configuration
	 * @param config The server configuration to validate
	 * @param serverName Optional server name for error messages
	 * @returns The validated configuration
	 * @throws Error if the configuration is invalid
	 */
	private validateServerConfig(config: any, serverName?: string): z.infer<typeof ServerConfigSchema> {
		// Detect configuration issues before validation
		const hasStdioFields = config.command !== undefined
		const hasUrlFields = config.url !== undefined // Covers sse and streamable-http

		// Check for mixed fields (stdio vs url-based)
		if (hasStdioFields && hasUrlFields) {
			throw new Error(mixedFieldsErrorMessage)
		}

		// Infer type for stdio if not provided
		if (!config.type && hasStdioFields) {
			config.type = "stdio"
		}

		// For url-based configs, type must be provided by the user
		if (hasUrlFields && !config.type) {
			throw new Error("Configuration with 'url' must explicitly specify 'type' as 'sse' or 'streamable-http'.")
		}

		// Validate type if provided
		if (config.type && !["stdio", "sse", "streamable-http"].includes(config.type)) {
			throw new Error(typeErrorMessage)
		}

		// Check for type/field mismatch
		if (config.type === "stdio" && !hasStdioFields) {
			throw new Error(stdioFieldsErrorMessage)
		}
		if (config.type === "sse" && !hasUrlFields) {
			throw new Error(sseFieldsErrorMessage)
		}
		if (config.type === "streamable-http" && !hasUrlFields) {
			throw new Error(streamableHttpFieldsErrorMessage)
		}

		// If neither command nor url is present (type alone is not enough)
		if (!hasStdioFields && !hasUrlFields) {
			throw new Error(missingFieldsErrorMessage)
		}

		// Validate the config against the schema
		try {
			return ServerConfigSchema.parse(config)
		} catch (validationError) {
			if (validationError instanceof z.ZodError) {
				// Extract and format validation errors
				const errorMessages = validationError.issues
					.map((err) => `${err.path.join(".")}: ${err.message}`)
					.join("; ")
				throw new Error(
					serverName
						? `Invalid configuration for server "${serverName}": ${errorMessages}`
						: `Invalid server configuration: ${errorMessages}`,
				)
			}
			throw validationError
		}
	}

	/**
	 * Formats and displays error messages to the user
	 * @param message The error message prefix
	 * @param error The error object
	 */
	private showErrorMessage(message: string, error: unknown): void {
		console.error(`${message}:`, error)
	}

	public setupWorkspaceFoldersWatcher(): void {
		// Skip if test environment is detected
		if (process.env.NODE_ENV === "test") {
			return
		}

		this.disposables.push(
			vscode.workspace.onDidChangeWorkspaceFolders(async () => {
				await this.watchProjectMcpFile().catch(console.error)
				await this.updateProjectMcpServers()
			}),
		)
	}

	/**
	 * Debounced wrapper for handling config file changes
	 */
	private debounceConfigChange(filePath: string, source: "global" | "project", isCurrent?: () => boolean): void {
		if (this.isDisposed || isCurrent?.() === false) {
			return
		}

		const key = `${source}-${filePath}`
		this.pendingConfigChanges.set(key, { filePath, source, isCurrent })

		const existingTimer = this.configChangeDebounceTimers.get(key)
		// A watcher cannot distinguish our write from an external edit or a different
		// source's revocation. Retain its latest event until the write window closes.
		if (this.isProgrammaticUpdate) {
			if (existingTimer) {
				clearTimeout(existingTimer)
				this.configChangeDebounceTimers.delete(key)
			}
			return
		}
		if (existingTimer) {
			existingTimer.refresh()
			return
		}

		const timer = setTimeout(() => {
			this.configChangeDebounceTimers.delete(key)
			if (this.isDisposed || this.isProgrammaticUpdate) return
			this.pendingConfigChanges.delete(key)
			void this.handleConfigFileChange(filePath, source, isCurrent).catch((error) =>
				this.showErrorMessage(t("mcp:errors.failed_update_project"), error),
			)
		}, 500) // 500ms debounce

		this.configChangeDebounceTimers.set(key, timer)
	}

	private async handleConfigFileChange(
		filePath: string,
		source: "global" | "project",
		isCurrent?: () => boolean,
	): Promise<void> {
		if (this.isDisposed || isCurrent?.() === false) return
		const projectWorkspace = source === "project" ? this.getProjectWorkspacePath() : undefined
		if (source === "project" && !projectWorkspace) return
		const revision = ++this.configRevisions[source]
		const isFresh = () =>
			revision === this.configRevisions[source] &&
			!this.isDisposed &&
			isCurrent?.() !== false &&
			(!projectWorkspace || arePathsEqual(projectWorkspace, this.getProjectWorkspacePath()))
		try {
			const content = await fs.readFile(filePath, "utf-8").catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error
				return undefined
			})
			if (!isFresh()) return
			if (content === undefined) {
				if (source === "project") await this.handleProjectMcpDeletion(revision)
				else await this.updateServerConnections({}, source, revision)
				return
			}
			let config: any

			try {
				config = JSON.parse(content)
			} catch (parseError) {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				console.error(errorMessage, parseError)
				vscode.window.showErrorMessage(errorMessage)
				return
			}

			const result = McpSettingsSchema.safeParse(config)

			if (!result.success) {
				const errorMessages = result.error.issues
					.map((err) => `${err.path.join(".")}: ${err.message}`)
					.join("\n")
				vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }))
				return
			}

			await this.updateServerConnections(result.data.mcpServers || {}, source, revision, projectWorkspace)
		} catch (error) {
			if (isFresh()) this.showErrorMessage(t("mcp:errors.failed_update_project"), error)
		}
	}

	private async watchProjectMcpFile(): Promise<void> {
		// Skip if test environment is detected or VSCode APIs are not available
		if (this.isDisposed || process.env.NODE_ENV === "test" || !vscode.workspace.createFileSystemWatcher) {
			return
		}

		const previous = this.projectMcpWatcher
		this.projectMcpWatcher = undefined
		this.configRevisions.project++
		for (const [key, change] of this.pendingConfigChanges) {
			if (change.source === "project") {
				clearTimeout(this.configChangeDebounceTimers.get(key))
				this.configChangeDebounceTimers.delete(key)
				this.pendingConfigChanges.delete(key)
			}
		}
		previous?.dispose()

		const workspaceFolder = this.getProjectWorkspacePath()
		if (!workspaceFolder) return
		const projectMcpPattern = new vscode.RelativePattern(workspaceFolder, ".alpha/mcp.json")

		// Create a file system watcher for the project MCP file pattern
		const watcher = vscode.workspace.createFileSystemWatcher(projectMcpPattern)

		const isCurrent = () =>
			!this.isDisposed &&
			this.projectMcpWatcher === registration &&
			arePathsEqual(workspaceFolder, this.getProjectWorkspacePath())
		const onChange = (uri: vscode.Uri) => this.debounceConfigChange(uri.fsPath, "project", isCurrent)
		const changeDisposable = watcher.onDidChange(onChange)
		const createDisposable = watcher.onDidCreate(onChange)

		// Watch for file deletion
		const deleteDisposable = watcher.onDidDelete(() => {
			if (!isCurrent()) return
			void this.handleProjectMcpDeletion(++this.configRevisions.project).catch((error) =>
				this.showErrorMessage(t("mcp:errors.failed_update_project"), error),
			)
		})

		const registration = vscode.Disposable.from(changeDisposable, createDisposable, deleteDisposable, watcher)
		this.projectMcpWatcher = registration
	}

	private async updateProjectMcpServers(): Promise<void> {
		const revision = ++this.configRevisions.project
		const projectWorkspace = this.getProjectWorkspacePath()
		const isCurrent = () =>
			revision === this.configRevisions.project &&
			!this.isDisposed &&
			arePathsEqual(projectWorkspace, this.getProjectWorkspacePath())
		try {
			const projectMcpPath = await this.getProjectMcpPath(projectWorkspace)
			if (!isCurrent()) return
			if (!projectMcpPath) {
				await this.cleanupProjectMcpServers(revision)
				return
			}

			const content = await fs.readFile(projectMcpPath, "utf-8")
			if (!isCurrent()) return
			let config: any

			try {
				config = JSON.parse(content)
			} catch (parseError) {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				console.error(errorMessage, parseError)
				vscode.window.showErrorMessage(errorMessage)
				return
			}

			// Validate configuration structure
			const result = McpSettingsSchema.safeParse(config)
			if (result.success) {
				await this.updateServerConnections(result.data.mcpServers || {}, "project", revision, projectWorkspace)
			} else {
				// Format validation errors for better user feedback
				const errorMessages = result.error.issues
					.map((err) => `${err.path.join(".")}: ${err.message}`)
					.join("\n")
				console.error("Invalid project MCP settings format:", errorMessages)
				vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }))
			}
		} catch (error) {
			this.showErrorMessage(t("mcp:errors.failed_update_project"), error)
		}
	}

	private async cleanupProjectMcpServers(revision?: number): Promise<void> {
		await this.updateServerConnections({}, "project", revision)
	}

	private async handleProjectMcpDeletion(revision: number): Promise<void> {
		await this.cleanupProjectMcpServers(revision)
		if (this.isDisposed || revision !== this.configRevisions.project) return
		void Promise.resolve(vscode.window.showInformationMessage(t("mcp:info.project_config_deleted"))).catch(
			(error) => console.error("[McpHub] Could not show project MCP deletion notice", error),
		)
	}

	getServers(options: { forResourceListing?: boolean } = {}): McpServer[] {
		if (this.isMcpDisabled()) return []
		// Only return enabled servers, deduplicating by name with project servers taking priority
		const enabledConnections = this.connections.filter((conn) => !conn.server.disabled)

		// Deduplicate by server name: project servers take priority over global servers
		const serversByName = new Map<string, McpConnection>()
		for (const conn of enabledConnections) {
			const existing = serversByName.get(conn.server.name)
			if (!existing || (conn.server.source === "project" && existing.server.source !== "project")) {
				serversByName.set(conn.server.name, conn)
			}
		}

		// Select the effective connection first so a tools-only project server still shadows its global namesake.
		const servers: McpServer[] = []
		for (const conn of serversByName.values()) {
			if (!options.forResourceListing || (conn.type === "connected" && mayListResources(conn))) {
				servers.push(conn.server)
			}
		}
		return servers
	}

	getAllServers(): McpServer[] {
		// Return all servers regardless of state
		return this.connections.map((conn) => conn.server)
	}

	async getMcpServersPath(): Promise<string> {
		const provider = this.getProvider()
		if (!provider) {
			throw new Error("Provider not available")
		}
		const mcpServersPath = await provider.ensureMcpServersDirectoryExists()
		return mcpServersPath
	}

	async getMcpSettingsFilePath(): Promise<string> {
		const provider = this.getProvider()
		if (!provider) {
			throw new Error("Provider not available")
		}
		const mcpSettingsFilePath = path.join(
			await provider.ensureSettingsDirectoryExists(),
			GlobalFileNames.mcpSettings,
		)
		const fileExists = await fileExistsAtPath(mcpSettingsFilePath)
		if (!fileExists) {
			try {
				await fs.writeFile(mcpSettingsFilePath, '{\n  "mcpServers": {}\n}\n', { flag: "wx" })
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
			}
		}
		return mcpSettingsFilePath
	}

	private async watchMcpSettingsFile(): Promise<void> {
		// Skip if test environment is detected or VSCode APIs are not available
		if (this.isDisposed || process.env.NODE_ENV === "test" || !vscode.workspace.createFileSystemWatcher) {
			return
		}

		const settingsPath = await this.getMcpSettingsFilePath()
		// The path lookup may finish after the final provider has released the hub.
		if (this.isDisposed) return
		this.settingsWatcher?.dispose()
		this.settingsWatcher = undefined
		const settingsPattern = new vscode.RelativePattern(path.dirname(settingsPath), path.basename(settingsPath))

		// Create a file system watcher for the global MCP settings file
		const watcher = vscode.workspace.createFileSystemWatcher(settingsPattern)

		// An editor may replace the file with a delete/create pair. Reconcile its final contents once.
		const onChange = (uri: vscode.Uri) => {
			if (arePathsEqual(uri.fsPath, settingsPath)) this.debounceConfigChange(settingsPath, "global")
		}
		this.settingsWatcher = vscode.Disposable.from(
			watcher.onDidChange(onChange),
			watcher.onDidCreate(onChange),
			watcher.onDidDelete(onChange),
			watcher,
		)
	}

	private async initializeMcpServers(source: "global" | "project"): Promise<boolean> {
		const revision = ++this.configRevisions[source]
		try {
			const projectWorkspace = source === "project" ? this.getProjectWorkspacePath() : undefined
			const configPath =
				source === "global"
					? await this.getMcpSettingsFilePath()
					: await this.getProjectMcpPath(projectWorkspace)

			if (!configPath) {
				return true
			}

			const content = await fs.readFile(configPath, "utf-8")
			if (
				revision !== this.configRevisions[source] ||
				this.isDisposed ||
				(projectWorkspace && !arePathsEqual(projectWorkspace, this.getProjectWorkspacePath()))
			)
				return true
			const config = JSON.parse(content)
			const result = McpSettingsSchema.safeParse(config)

			if (result.success) {
				// Pass all servers including disabled ones - they'll be handled in updateServerConnections
				await this.updateServerConnections(result.data.mcpServers || {}, source, revision, projectWorkspace)
				return true
			} else {
				const errorMessages = result.error.issues
					.map((err) => `${err.path.join(".")}: ${err.message}`)
					.join("\n")
				console.error(`Invalid ${source} MCP settings format:`, errorMessages)
				vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }))

				if (source === "global") {
					// Still try to connect with the raw config, but show warnings
					try {
						await this.updateServerConnections(config.mcpServers || {}, source, revision)
						return true
					} catch (error) {
						this.showErrorMessage(`Failed to initialize ${source} MCP servers with raw config`, error)
					}
				}
			}
		} catch (error) {
			if (error instanceof SyntaxError) {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				console.error(errorMessage, error)
				vscode.window.showErrorMessage(errorMessage)
			} else {
				this.showErrorMessage(`Failed to initialize ${source} MCP servers`, error)
			}
		}
		return false
	}

	private initializeGlobalMcpServers(): Promise<boolean> {
		return this.initializeMcpServers("global")
	}

	private getProjectWorkspacePath(): string | undefined {
		return this.getOpenWorkspacePath(this.getProvider()?.cwd ?? getWorkspacePath())
	}

	private getOpenWorkspacePath(workspacePath: string | undefined): string | undefined {
		if (!workspacePath) return undefined
		return vscode.workspace.workspaceFolders?.find(
			({ uri }) => uri.scheme === "file" && arePathsEqual(uri.fsPath, workspacePath),
		)?.uri.fsPath
	}

	private async getProjectMcpPath(workspacePath: string | undefined): Promise<string | null> {
		if (!workspacePath) return null
		const projectMcpPath = await getProjectMcpConfigPath(workspacePath)

		try {
			await fs.access(projectMcpPath)
			return projectMcpPath
		} catch {
			return null
		}
	}

	private async getConnectionConfigPath({ server }: McpConnection): Promise<string> {
		if (server.source !== "project") return this.getMcpSettingsFilePath()
		const configPath = await this.getProjectMcpPath(this.getOpenWorkspacePath(server.projectPath))
		if (!configPath) throw new Error("Project MCP configuration file not found")
		return configPath
	}

	private getConnectionFromSameConfig({ server }: McpConnection): McpConnection | undefined {
		const current = this.findConnection(server.name, server.source ?? "global")
		return current && arePathsEqual(current.server.projectPath, server.projectPath) ? current : undefined
	}

	// Initialize project-level MCP servers
	private initializeProjectMcpServers(): Promise<boolean> {
		return this.initializeMcpServers("project")
	}

	/**
	 * Creates a placeholder connection for disabled servers or when MCP is globally disabled
	 * @param name The server name
	 * @param config The server configuration
	 * @param source The source of the server (global or project)
	 * @param reason The reason for creating a placeholder (mcpDisabled or serverDisabled)
	 * @returns A placeholder DisconnectedMcpConnection object
	 */
	private createPlaceholderConnection(
		name: string,
		config: z.infer<typeof ServerConfigSchema>,
		source: "global" | "project",
		reason: DisableReason,
		projectWorkspace?: string,
	): DisconnectedMcpConnection {
		const connection: DisconnectedMcpConnection = {
			type: "disconnected",
			server: {
				name,
				config: JSON.stringify(config),
				status: "disconnected",
				disabled: reason === DisableReason.SERVER_DISABLED ? true : config.disabled,
				source,
				projectPath: projectWorkspace,
				errorHistory: [],
			},
			client: null,
			transport: null,
		}
		this.declaredServerConfigs.set(connection, config)
		return connection
	}

	/**
	 * Checks if MCP is globally enabled
	 * @returns Promise<boolean> indicating if MCP is enabled
	 */
	private isMcpDisabled(): boolean {
		// ContextProxy updates its cached value before the settings write and teardown finish.
		return this.mcpEnablement?.enabled === false || this.getProvider()?.getValue?.("mcpEnabled") === false
	}

	private async isMcpEnabled(): Promise<boolean> {
		if (this.isMcpDisabled()) return false
		if (this.mcpEnablement?.enabled) return true
		const provider = this.getProvider()
		if (!provider) {
			return true // Default to enabled if provider is not available
		}
		const state = await provider.getState()
		return !this.isMcpDisabled() && (state.mcpEnabled ?? true)
	}

	private beginConnectionAttempt(name: string, source: "global" | "project"): AbortController {
		if (this.isDisposed) throw new DOMException("MCP hub is disposed", "AbortError")
		const key = `${source}:${name}`
		this.connectionAttempts.get(key)?.abort()
		const controller = new AbortController()
		this.connectionAttempts.set(key, controller)
		return controller
	}

	private async connectToServer(
		name: string,
		config: z.infer<typeof ServerConfigSchema>,
		source: "global" | "project" = "global",
		attempt?: AbortController,
		validateStartup?: (signal: AbortSignal) => Promise<void>,
		projectWorkspace?: string,
	): Promise<void> {
		if (this.isDisposed) throw new DOMException("MCP hub is disposed", "AbortError")
		const key = `${source}:${name}`
		const controller = attempt ?? this.beginConnectionAttempt(name, source)
		try {
			controller.signal.throwIfAborted()
			if (this.connectionAttempts.get(key) !== controller)
				throw new DOMException("MCP connection attempt was superseded", "AbortError")
			if (source === "project" && !this.getOpenWorkspacePath(projectWorkspace))
				throw new DOMException("MCP project workspace is unavailable", "AbortError")
			await Promise.all([
				this.removeFileWatchersForServer(name, source),
				this.disconnectConnections(
					(connection) =>
						connection.server.name === name && (connection.server.source ?? "global") === source,
				),
			])
			controller.signal.throwIfAborted()
			await this.connectServerAttempt(
				name,
				config,
				source,
				controller.signal,
				attempt !== undefined,
				validateStartup,
				projectWorkspace,
			)
		} finally {
			if (this.connectionAttempts.get(key) === controller) this.connectionAttempts.delete(key)
		}
	}

	private async connectServerAttempt(
		name: string,
		config: z.infer<typeof ServerConfigSchema>,
		source: "global" | "project",
		signal: AbortSignal,
		publishConnecting: boolean,
		validateStartup?: (signal: AbortSignal) => Promise<void>,
		projectWorkspace?: string,
	): Promise<void> {
		// Check if MCP is globally enabled
		const mcpEnabled = await requestWithAbort(() => this.isMcpEnabled(), signal)
		signal.throwIfAborted()
		if (this.isDisposed) throw new DOMException("MCP hub is disposed", "AbortError")
		if (!mcpEnabled) {
			// Still create a connection object to track the server, but don't actually connect
			const connection = this.createPlaceholderConnection(
				name,
				config,
				source,
				DisableReason.MCP_DISABLED,
				projectWorkspace,
			)
			this.connections.push(connection)
			return
		}

		// Skip connecting to disabled servers
		if (config.disabled) {
			// Still create a connection object to track the server, but don't actually connect
			const connection = this.createPlaceholderConnection(
				name,
				config,
				source,
				DisableReason.SERVER_DISABLED,
				projectWorkspace,
			)
			this.connections.push(connection)
			return
		}

		// Set up file watchers for enabled servers
		this.setupFileWatcher(name, config, source)

		let connectingConnection: ConnectedMcpConnection | undefined
		let provisionalClient: Client | undefined
		let provisionalTransport: ConnectedMcpConnection["transport"] | undefined
		const lifecycleController = new AbortController()
		const connectionSignal = AbortSignal.any([signal, lifecycleController.signal])
		const startupController = new AbortController()
		const startupSignal = AbortSignal.any([connectionSignal, startupController.signal])
		// Client.connect's SDK request timer starts after transport.start. Apply the same
		// startup budget to transport setup and initialization, separately from tool calls.
		const startupTimer = setTimeout(() => {
			startupController.abort(new Error(`MCP startup timed out after ${DEFAULT_REQUEST_TIMEOUT_MSEC}ms`))
		}, DEFAULT_REQUEST_TIMEOUT_MSEC)
		try {
			const client = new Client(
				{
					name: "Alpha",
					version: this.getProvider()?.context.extension?.packageJSON?.version ?? "1.0.0",
				},
				{
					capabilities: { elicitation: { form: {} }, tasks: {} },
				},
			)
			provisionalClient = client
			const elicitationRouter = new McpElicitationRouter()
			this.elicitationRouters.set(client, elicitationRouter)
			client.setRequestHandler?.(ElicitRequestSchema, (request, extra) =>
				elicitationRouter.handle(request, extra.signal),
			)

			let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport

			// Inject variables to the config (environment, magic variables,...)
			const workspacePath =
				projectWorkspace ??
				vscode.workspace.workspaceFolders?.find(({ uri }) => uri.scheme === "file")?.uri.fsPath
			const configInjected = (await requestWithAbort(
				() =>
					injectVariables(config, {
						env: process.env,
						workspaceFolder: workspacePath ?? "",
					}),
				startupSignal,
			)) as typeof config
			if (validateStartup) await validateStartup(startupSignal)
			startupSignal.throwIfAborted()
			if (this.isMcpDisabled()) throw new DOMException("MCP is disabled", "AbortError")

			if (configInjected.type === "stdio") {
				// On Windows, wrap commands with cmd.exe to handle non-exe executables like npx.ps1
				// This is necessary for node version managers (fnm, nvm-windows, volta) that implement
				// commands as PowerShell scripts rather than executables.
				// Note: This adds a small overhead as commands go through an additional shell layer.
				const isWindows = process.platform === "win32"

				// Check if command is already cmd.exe to avoid double-wrapping
				const isAlreadyWrapped =
					configInjected.command.toLowerCase() === "cmd.exe" || configInjected.command.toLowerCase() === "cmd"

				const command = isWindows && !isAlreadyWrapped ? "cmd.exe" : configInjected.command
				const args =
					isWindows && !isAlreadyWrapped
						? ["/c", configInjected.command, ...(configInjected.args || [])]
						: configInjected.args

				transport = new StdioClientTransport({
					command,
					args,
					cwd: configInjected.cwd ?? workspacePath ?? process.cwd(),
					env: {
						...getDefaultEnvironment(),
						...(configInjected.env || {}),
					},
					stderr: "pipe",
				})
				provisionalTransport = transport

				// transport.stderr is only available after the process has been started. However we can't start it separately from the .connect() call because it also starts the transport. And we can't place this after the connect call since we need to capture the stderr stream before the connection is established, in order to capture errors during the connection process.
				// As a workaround, we start the transport ourselves, and then monkey-patch the start method to no-op so that .connect() doesn't try to start it again.
				const startingTransport = transport
				const started = startingTransport.start()
				void started
					.then(
						() => (startupSignal.aborted ? startingTransport.close() : undefined),
						() => undefined,
					)
					.catch((error) => console.error(`Failed to close cancelled MCP transport for ${name}:`, error))
				await requestWithAbort(() => started, startupSignal)
				startupSignal.throwIfAborted()
				const stderrStream = transport.stderr
				if (stderrStream) {
					stderrStream.on("data", (data: Buffer) => {
						const output = data.toString()
						// Check if output contains INFO level log
						const isInfoLog = /INFO/i.test(output)

						if (isInfoLog) {
							// Log normal informational messages
							console.log(`Server "${name}" info:`, output)
						} else {
							// Treat as error log
							console.error(`Server "${name}" stderr:`, output)
							const connection = this.findConnection(name, source)
							if (connection?.type === "connected" && connection.client === client && !this.isDisposed) {
								this.appendErrorMessage(connection, output)
								if (connection.server.status === "disconnected") {
									void this.notifyWebviewOfServerChanges().catch((error) =>
										console.error("[McpHub] Could not publish MCP server status", error),
									)
								}
							}
						}
					})
				} else {
					console.error(`No stderr stream for ${name}`)
				}
			} else if (configInjected.type === "streamable-http") {
				// Streamable HTTP connection
				const serverUrl = new URL(configInjected.url)
				const secrets = this.getProvider()?.context.secrets
				const configuredAuthorization = new Headers(configInjected.headers).has("authorization")
				const oauthEligible =
					serverUrl.protocol === "https:" ||
					(serverUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(serverUrl.hostname))
				transport = new StreamableHTTPClientTransport(new URL(configInjected.url), {
					...(secrets && !configuredAuthorization && oauthEligible
						? {
								fetch: createMcpOAuthFetch(
									serverUrl,
									`${source}:${projectWorkspace ?? ""}:${name}`,
									secrets,
									connectionSignal,
								),
							}
						: {}),
					requestInit: {
						headers: configInjected.headers,
					},
				})
				provisionalTransport = transport
			} else if (configInjected.type === "sse") {
				// SSE connection
				const sseOptions = {
					requestInit: {
						headers: configInjected.headers,
					},
				}
				// Configure ReconnectingEventSource options
				const reconnectingEventSourceOptions = {
					max_retry_time: 5000, // Maximum retry time in milliseconds
					withCredentials: configInjected.headers?.["Authorization"] ? true : false, // Enable credentials if Authorization header exists
					fetch: (url: string | URL, init: RequestInit) => {
						const headers = new Headers(init?.headers)
						for (const [name, value] of Object.entries(configInjected.headers ?? {})) {
							headers.set(name, value)
						}
						return fetch(url, {
							...init,
							headers,
						})
					},
				}
				global.EventSource = ReconnectingEventSource
				transport = new SSEClientTransport(new URL(configInjected.url), {
					...sseOptions,
					eventSourceInit: reconnectingEventSourceOptions,
				})
				provisionalTransport = transport
			} else {
				// Should not happen if validateServerConfig is correct
				throw new Error(`Unsupported MCP server type: ${(configInjected as any).type}`)
			}

			// Only override transport.start for stdio transports that have already been started
			if (configInjected.type === "stdio") {
				transport.start = async () => {}
			}

			// Create a connected connection
			startupSignal.throwIfAborted()
			if (this.isMcpDisabled()) throw new DOMException("MCP is disabled", "AbortError")
			if (this.isDisposed) throw new DOMException("MCP hub is disposed", "AbortError")
			const connection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name,
					config: JSON.stringify(configInjected),
					status: "connecting",
					disabled: configInjected.disabled,
					source,
					projectPath: projectWorkspace,
					errorHistory: [],
				},
				client,
				transport,
			}
			this.connections.push(connection)
			this.declaredServerConfigs.set(connection, config)
			connectingConnection = connection
			this.connectionControllers.set(connection, lifecycleController)
			const isCurrent = () => !this.isDisposed && this.connections.includes(connection)
			const publishTransportStatus = () => {
				void this.notifyWebviewOfServerChanges().catch((error) => {
					console.error(`Failed to publish MCP server status for ${name}:`, error)
				})
			}
			// MCP SDK 1.32 chains existing transport callbacks in Protocol.connect. Transport
			// onerror can report recoverable I/O or parsing failures. Only onclose revokes the connection.
			transport.onerror = (error) => {
				if (isCurrent()) {
					this.appendErrorMessage(connection, error.message, "warn")
					publishTransportStatus()
				}
			}
			client.onclose = () => {
				if (isCurrent() && connection.server.status !== "disconnected") {
					connection.server.status = "disconnected"
					this.cancelConnectionRequests(connection)
					publishTransportStatus()
				}
			}
			client.onerror = (error) => {
				// Protocol diagnostics include late responses to cancelled requests and are nonfatal.
				if (isCurrent()) {
					console.error(`MCP protocol error for ${name}:`, error)
				}
			}
			client.setNotificationHandler?.(ToolListChangedNotificationSchema, () =>
				this.queueCatalogRefresh(connection),
			)
			client.setNotificationHandler?.(ResourceListChangedNotificationSchema, () =>
				this.queueCatalogRefresh(connection),
			)
			if (publishConnecting) publishTransportStatus()

			// Connect (this will automatically start the transport)
			await requestWithAbort(() => client.connect(transport, { signal: startupSignal }), startupSignal)
			clearTimeout(startupTimer)
			this.assertConnectionCurrent(connection, connectionSignal)
			await this.waitForCurrentCatalog(connection, this.refreshServerCatalog(connection))
			this.assertConnectionCurrent(connection, connectionSignal)
			connection.server.instructions = client.getInstructions()
			connection.server.error = ""
			connection.server.status = "connected"
		} catch (error) {
			// Update status with error
			const connection = connectingConnection
			if (connection && this.connections.includes(connection) && !this.isDisposed) {
				const alreadyDisconnected = connection.server.status === "disconnected"
				connection.server.status = "disconnected"
				const message = error instanceof Error ? error.message : String(error)
				if ((!alreadyDisconnected || !connection.server.error) && connection.server.error !== message) {
					this.appendErrorMessage(connection, message)
				}
				this.cancelConnectionRequests(connection)
			}
			if (this.connectionAttempts.get(`${source}:${name}`)?.signal === signal) {
				await this.removeFileWatchersForServer(name, source)
			}
			await Promise.allSettled([provisionalClient?.close(), provisionalTransport?.close()])
			throw error
		} finally {
			clearTimeout(startupTimer)
		}
	}

	private appendErrorMessage(connection: McpConnection, error: string, level: "error" | "warn" | "info" = "error") {
		const MAX_ERROR_LENGTH = 1000
		const truncatedError =
			error.length > MAX_ERROR_LENGTH
				? `${error.substring(0, MAX_ERROR_LENGTH)}...(error message truncated)`
				: error

		// Add to error history
		if (!connection.server.errorHistory) {
			connection.server.errorHistory = []
		}

		connection.server.errorHistory.push({
			message: truncatedError,
			timestamp: Date.now(),
			level,
		})

		// Keep only the last 100 errors
		if (connection.server.errorHistory.length > 100) {
			connection.server.errorHistory = connection.server.errorHistory.slice(-100)
		}

		// Update current error display
		connection.server.error = truncatedError
	}

	/**
	 * Helper method to find a connection by server name and source
	 * @param serverName The name of the server to find
	 * @param source Optional source to filter by (global or project)
	 * @returns The matching connection or undefined if not found
	 */
	private findConnection(serverName: string, source?: "global" | "project"): McpConnection | undefined {
		// If source is specified, only find servers with that source
		if (source !== undefined) {
			return this.connections.find((conn) => conn.server.name === serverName && conn.server.source === source)
		}

		// If no source is specified, first look for project servers, then global servers
		// This ensures that when servers have the same name, project servers are prioritized
		const projectConn = this.connections.find(
			(conn) => conn.server.name === serverName && conn.server.source === "project",
		)
		if (projectConn) return projectConn

		// If no project server is found, look for global servers
		return this.connections.find(
			(conn) => conn.server.name === serverName && (conn.server.source === "global" || !conn.server.source),
		)
	}

	private findManagementConnection(
		serverName: string,
		source: "global" | "project" | undefined,
		expectedProjectPath: string | undefined,
	): McpConnection | undefined {
		const connection = this.findConnection(serverName, source)
		if (
			expectedProjectPath !== undefined &&
			(connection?.server.source !== "project" ||
				!arePathsEqual(connection.server.projectPath, expectedProjectPath) ||
				!arePathsEqual(this.getProjectWorkspacePath(), expectedProjectPath))
		) {
			return undefined
		}
		return connection
	}

	private assertConnectionCurrent(connection: ConnectedMcpConnection, signal?: AbortSignal): void {
		signal?.throwIfAborted()
		if (
			this.isDisposed ||
			this.isMcpDisabled() ||
			!this.connections.includes(connection) ||
			connection.server.disabled ||
			connection.server.status === "disconnected"
		) {
			throw new DOMException("MCP connection is no longer available", "AbortError")
		}
	}

	private getConnectionSignal(connection: ConnectedMcpConnection, signal?: AbortSignal): AbortSignal {
		this.assertConnectionCurrent(connection, signal)
		let controller = this.connectionControllers.get(connection)
		if (!controller) {
			controller = new AbortController()
			this.connectionControllers.set(connection, controller)
		}
		return signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
	}

	private cancelConnectionRequests(connection: ConnectedMcpConnection): void {
		this.connectionControllers.get(connection)?.abort()
		this.connectionControllers.delete(connection)
		this.catalogRefreshControllers.get(connection)?.controller.abort()
		this.catalogRefreshControllers.delete(connection)
		this.catalogChanges.delete(connection)
	}

	private async waitForCurrentCatalog(connection: ConnectedMcpConnection, refresh: Promise<void>): Promise<void> {
		while (true) {
			let failure: unknown
			let failed = false
			try {
				await refresh
			} catch (error) {
				failure = error
				failed = true
			}
			this.assertConnectionCurrent(connection, this.connectionControllers.get(connection)?.signal)
			const queued = this.catalogChanges.get(connection)
			if (queued) await queued.ready
			this.assertConnectionCurrent(connection, this.connectionControllers.get(connection)?.signal)
			const latest = this.latestCatalogRefresh.get(connection)
			if (!latest || latest === refresh) {
				if (failed) throw failure
				return
			}
			refresh = latest
		}
	}

	/** Coalesce notifications into one owned refresh and at most one requested follow-up. */
	private queueCatalogRefresh(connection: ConnectedMcpConnection): Promise<void> {
		if (this.isDisposed || !this.connections.includes(connection) || connection.server.status === "disconnected") {
			return Promise.resolve()
		}
		// Codex CLI 970111f6 (2026-10-26): invalidate bindings before a later response can resume inference.
		this.catalogRevisions.set(connection, (this.catalogRevisions.get(connection) ?? 0) + 1)
		this.catalogRefreshControllers.get(connection)?.controller.abort()
		const queued = this.catalogChanges.get(connection)
		if (queued) {
			queued.requested = true
			return queued.publication
		}
		const entry = { requested: true, ready: Promise.resolve(), publication: Promise.resolve() }
		this.catalogChanges.set(connection, entry)
		entry.ready = (async () => {
			// A microtask boundary coalesces a burst without retaining timers after disposal.
			await Promise.resolve()
			try {
				while (entry.requested && this.catalogChanges.get(connection) === entry) {
					entry.requested = false
					try {
						await this.refreshServerCatalog(connection)
					} catch (error) {
						if (this.catalogChanges.get(connection) !== entry || entry.requested) continue
						console.error(`Failed to refresh MCP catalog for ${connection.server.name}:`, error)
					}
				}
			} finally {
				if (this.catalogChanges.get(connection) === entry) this.catalogChanges.delete(connection)
			}
		})()
		// The inference fence ends at catalog settlement. Publishing to a view may wait on settings I/O.
		entry.publication = entry.ready.then(async () => {
			if (!this.isDisposed && this.connections.includes(connection)) await this.queueCatalogPublication()
		})
		return entry.publication
	}

	private queueCatalogPublication(): Promise<void> {
		this.catalogPublicationRequested = true
		this.catalogPublication ??= Promise.resolve().then(async () => {
			try {
				// Keep one active send and coalesce changes while the view is receiving it.
				while (this.catalogPublicationRequested && !this.isDisposed) {
					this.catalogPublicationRequested = false
					try {
						await this.notifyWebviewOfServerChanges()
					} catch (error) {
						console.error("Failed to publish MCP catalog to webviews:", error)
					}
				}
			} finally {
				this.catalogPublication = undefined
			}
		})
		return this.catalogPublication
	}

	/** Publish a catalog only after every required page and identity check succeeds. */
	private refreshServerCatalog(connection: ConnectedMcpConnection, toolsOnly = false): Promise<void> {
		const lifecycleSignal = this.getConnectionSignal(connection)
		const previous = this.catalogRefreshControllers.get(connection)
		// Grant changes cannot supersede a required full discovery with a tools-only catalog.
		toolsOnly =
			toolsOnly &&
			connection.server.status !== "connecting" &&
			!previous?.full &&
			!this.catalogChanges.has(connection) &&
			!this.catalogErrors.has(connection)
		previous?.controller.abort()
		const controller = new AbortController()
		this.catalogRefreshControllers.set(connection, { controller, full: !toolsOnly })
		const signal = AbortSignal.any([lifecycleSignal, controller.signal])
		const refresh = (async () => {
			try {
				const tools = await this.fetchToolsList(
					connection.server.name,
					connection.server.source,
					signal,
					connection,
				)
				const resources = toolsOnly ? undefined : await this.fetchResourcesList(connection, signal)
				const resourceTemplates = toolsOnly
					? undefined
					: await this.fetchResourceTemplatesList(connection, signal)
				this.assertConnectionCurrent(connection, signal)
				connection.server.tools = tools
				if (!toolsOnly) {
					connection.server.resources = resources
					connection.server.resourceTemplates = resourceTemplates
				}
				if (connection.server.error === this.catalogErrors.get(connection)) connection.server.error = ""
				this.catalogErrors.delete(connection)
			} catch (error) {
				if (!signal.aborted && !this.isDisposed && this.connections.includes(connection)) {
					this.appendErrorMessage(connection, error instanceof Error ? error.message : String(error))
					if (connection.server.error !== undefined)
						this.catalogErrors.set(connection, connection.server.error)
				}
				throw error
			} finally {
				if (this.catalogRefreshControllers.get(connection)?.controller === controller) {
					this.catalogRefreshControllers.delete(connection)
				}
			}
		})()
		this.latestCatalogRefresh.set(connection, refresh)
		return refresh
	}

	private async fetchToolsList(
		serverName: string,
		source?: "global" | "project",
		signal?: AbortSignal,
		connection = this.findConnection(serverName, source),
	): Promise<McpTool[]> {
		if (!connection || connection.type !== "connected")
			throw new Error(`No connection found for server: ${serverName}`)
		return this.fetchConnectionTools(connection, this.getConnectionSignal(connection, signal))
	}

	private async fetchConnectionTools(connection: ConnectedMcpConnection, signal: AbortSignal): Promise<McpTool[]> {
		this.assertConnectionCurrent(connection, signal)
		const capabilities = connection.client.getServerCapabilities?.()
		if (capabilities && !capabilities.tools) return []
		let hasTools = false
		let grants: Pick<z.infer<typeof BaseConfigSchema>, "alwaysAllow" | "disabledTools"> = {
			alwaysAllow: [],
			disabledTools: [],
		}
		const listedTools = await collectPaginatedCatalog(
			"tools/list",
			async (params, pageSignal) => {
				this.assertConnectionCurrent(connection, pageSignal)
				const response = await connection.client.request(
					params ? { method: "tools/list", params } : { method: "tools/list" },
					ListToolsResultSchema,
					{ signal: pageSignal },
				)
				hasTools ||= response.tools.length > 0
				if (response.nextCursor === undefined && hasTools) {
					// Keep local policy projection inside the same overall catalog deadline.
					grants = await this.readToolGrants(connection, pageSignal)
				}
				return { items: response.tools, nextCursor: response.nextCursor }
			},
			{ signal },
		)
		this.assertConnectionCurrent(connection, signal)
		const hasWildcard = grants.alwaysAllow.includes("*")
		return listedTools.map((tool) => ({
			...tool,
			alwaysAllow: hasWildcard || grants.alwaysAllow.includes(tool.name),
			enabledForPrompt:
				!grants.disabledTools.includes(tool.name) && toolExecution(connection.client, tool) !== "unsupported",
		}))
	}

	private async readToolGrants(
		connection: ConnectedMcpConnection,
		signal: AbortSignal,
	): Promise<Pick<z.infer<typeof BaseConfigSchema>, "alwaysAllow" | "disabledTools">> {
		const serverName = connection.server.name
		try {
			const configPath = await this.getConnectionConfigPath(connection)
			signal.throwIfAborted()
			const content = await requestWithAbort(() => fs.readFile(configPath, "utf-8"), signal)
			const serverConfigData = JSON.parse(content)
			const serverConfig = serverConfigData.mcpServers?.[serverName]
			if (!serverConfig) throw new Error("MCP server configuration is unavailable")
			this.assertConnectionCurrent(connection, signal)
			return BaseConfigSchema.parse(serverConfig)
		} catch (error) {
			signal.throwIfAborted()
			throw new Error(`Failed to read tool configuration for ${serverName}`, { cause: error })
		}
	}

	private async fetchResourcesList(connection: ConnectedMcpConnection, signal: AbortSignal): Promise<McpResource[]> {
		this.assertConnectionCurrent(connection, signal)
		if (!mayListResources(connection)) return []
		return collectPaginatedCatalog(
			"resources/list",
			async (params, pageSignal) => {
				this.assertConnectionCurrent(connection, pageSignal)
				const response = await connection.client.request(
					params ? { method: "resources/list", params } : { method: "resources/list" },
					ListResourcesResultSchema,
					{ signal: pageSignal },
				)
				return { items: response.resources, nextCursor: response.nextCursor }
			},
			{ signal },
		)
	}

	private async fetchResourceTemplatesList(
		connection: ConnectedMcpConnection,
		signal: AbortSignal,
	): Promise<McpResourceTemplate[]> {
		this.assertConnectionCurrent(connection, signal)
		if (!mayListResources(connection)) return []
		return collectPaginatedCatalog(
			"resources/templates/list",
			async (params, pageSignal) => {
				this.assertConnectionCurrent(connection, pageSignal)
				const response = await connection.client.request(
					params ? { method: "resources/templates/list", params } : { method: "resources/templates/list" },
					ListResourceTemplatesResultSchema,
					{ signal: pageSignal },
				)
				return { items: response.resourceTemplates, nextCursor: response.nextCursor }
			},
			{ signal },
		)
	}

	async deleteConnection(name: string, source?: "global" | "project"): Promise<void> {
		for (const candidateSource of source ? [source] : ["global", "project"]) {
			this.cancelConnectionAttempt(`${candidateSource}:${name}`)
		}
		await Promise.all([
			this.removeFileWatchersForServer(name, source),
			this.disconnectConnections(
				(connection) =>
					connection.server.name === name &&
					(source === undefined || (connection.server.source ?? "global") === source),
			),
		])
	}

	private cancelConnectionAttempt(key: string): void {
		const attempt = this.connectionAttempts.get(key)
		this.connectionAttempts.delete(key)
		attempt?.abort()
	}

	private async disconnectConnections(matches: (connection: McpConnection) => boolean): Promise<void> {
		// Detach before awaiting transport teardown so late callbacks cannot target a replacement.
		const closing = [...this.connectionClosures]
			.filter(([connection]) => matches(connection))
			.map(([, settled]) => settled)
		const connections = this.connections.filter(matches)
		const removed = new Set(connections)
		this.connections = this.connections.filter((connection) => !removed.has(connection))
		for (const connection of connections) {
			const { name, source = "global" } = connection.server
			const settled = Promise.resolve()
				.then(async () => {
					await this.removeFileWatchersForServer(name, source)
					if (connection.type !== "connected") return
					try {
						await connection.transport.close()
						await connection.client.close()
					} catch (error) {
						console.error(`Failed to close transport for ${name}:`, error)
					}
				})
				.finally(() => this.connectionClosures.delete(connection))
			this.connectionClosures.set(connection, settled)
			closing.push(settled)
		}
		for (const connection of connections) {
			if (connection.type === "connected") this.cancelConnectionRequests(connection)
		}
		await Promise.all(closing)
	}

	private beginConnectionWork(): () => void {
		let settle!: () => void
		const work = new Promise<void>((resolve) => {
			settle = resolve
		})
		this.connectionWork.add(work)
		return () => {
			this.connectionWork.delete(work)
			settle()
		}
	}

	async updateServerConnections(
		newServers: Record<string, any>,
		source: "global" | "project" = "global",
		revision = ++this.configRevisions[source],
		projectWorkspace = source === "project" ? this.getProjectWorkspacePath() : undefined,
	): Promise<void> {
		const isCurrent = () =>
			!this.isDisposed &&
			revision === this.configRevisions[source] &&
			(!projectWorkspace || arePathsEqual(projectWorkspace, this.getProjectWorkspacePath()))
		if (!isCurrent()) return
		const newNames = new Set(Object.keys(newServers))
		const prefix = `${source}:`
		const finishWork = this.beginConnectionWork()
		try {
			const replacements = new Map<string, z.infer<typeof ServerConfigSchema>>()
			for (const [name, config] of Object.entries(newServers)) {
				const currentConnection = this.findConnection(name, source)
				let validatedConfig: z.infer<typeof ServerConfigSchema>
				try {
					validatedConfig = this.validateServerConfig(config, name)
				} catch (error) {
					this.showErrorMessage(`Invalid configuration for MCP server "${name}"`, error)
					continue
				}
				if (
					currentConnection &&
					arePathsEqual(currentConnection.server.projectPath, projectWorkspace) &&
					deepEqual(
						this.declaredServerConfigs.get(currentConnection) ??
							JSON.parse(currentConnection.server.config),
						validatedConfig,
					)
				) {
					continue
				}
				replacements.set(name, validatedConfig)
			}

			// Revoke the whole configuration delta before any teardown or handshake can block.
			// Pending startup owns resources before a connection appears in the catalog.
			const retiring = (name: string) => !newNames.has(name) || replacements.has(name)
			const closingWatchers: Promise<void>[] = []
			for (const key of this.connectionAttempts.keys()) {
				if (key.startsWith(prefix) && retiring(key.slice(prefix.length))) {
					this.cancelConnectionAttempt(key)
					closingWatchers.push(this.removeFileWatchersForServer(key.slice(prefix.length), source))
				}
			}
			await Promise.all([
				...closingWatchers,
				this.disconnectConnections(
					({ server }) => (server.source ?? "global") === source && retiring(server.name),
				),
			])

			for (const [name, validatedConfig] of replacements) {
				if (!isCurrent()) return
				try {
					await this.connectToServer(name, validatedConfig, source, undefined, undefined, projectWorkspace)
				} catch (error) {
					if (isCurrent()) this.showErrorMessage(`Failed to connect to MCP server ${name}`, error)
				}
			}
			if (isCurrent()) await this.notifyWebviewOfServerChanges()
		} finally {
			finishWork()
		}
	}

	private setupFileWatcher(
		name: string,
		config: z.infer<typeof ServerConfigSchema>,
		source: "global" | "project" = "global",
	) {
		if (config.type !== "stdio") return
		const watcherKey = `${source}:${name}`
		const entrypoint = config.args?.find((arg) => arg.includes("build/index.js"))
		const watchers = this.fileWatchers.get(watcherKey) ?? []
		for (const paths of [config.watchPaths, entrypoint]) {
			if (!paths?.length) continue
			const watcher = chokidar.watch(paths, {})
			watcher.on("error", (error) => console.error(`Failed to watch files for MCP server ${name}:`, error))
			watcher.on("change", (changedPath) => {
				void this.restartConnection(name, source).catch((error) => {
					console.error(`Failed to restart server ${name} after change in ${changedPath}:`, error)
				})
			})
			watchers.push(watcher)
			this.fileWatchers.set(watcherKey, watchers)
		}
	}

	private async removeAllFileWatchers(): Promise<void> {
		const keys = new Set([...this.fileWatchers.keys(), ...this.fileWatcherClosures.keys()])
		await Promise.all([...keys].map((key) => this.removeFileWatchersByKey(key)))
	}

	private async removeFileWatchersForServer(serverName: string, source?: "global" | "project"): Promise<void> {
		const keys = source ? [`${source}:${serverName}`] : [`global:${serverName}`, `project:${serverName}`]
		await Promise.all(keys.map((key) => this.removeFileWatchersByKey(key)))
	}

	private removeFileWatchersByKey(key: string): Promise<void> {
		const closing = this.fileWatcherClosures.get(key)
		const watchers = this.fileWatchers.get(key)
		if (!watchers) return closing ?? Promise.resolve()
		this.fileWatchers.delete(key)
		const settlement = Promise.all([closing, this.closeFileWatchers(watchers)]).then(() => {
			if (this.fileWatcherClosures.get(key) === settlement) this.fileWatcherClosures.delete(key)
		})
		this.fileWatcherClosures.set(key, settlement)
		return settlement
	}

	private async closeFileWatchers(watchers: FSWatcher[]): Promise<void> {
		const results = await Promise.allSettled(watchers.map(async (watcher) => watcher.close()))
		for (const result of results) {
			if (result.status === "rejected") console.error("[McpHub] Failed to close MCP file watcher", result.reason)
		}
	}

	async restartConnection(
		serverName: string,
		source?: "global" | "project",
		expectedProjectPath?: string,
	): Promise<void> {
		const connection = this.findManagementConnection(serverName, source, expectedProjectPath)
		if (!connection) return
		const serverSource = connection.server.source ?? "global"
		const key = `${serverSource}:${serverName}`
		const controller = this.beginConnectionAttempt(serverName, serverSource)
		const signal = controller.signal
		const finishWork = this.beginConnectionWork()
		const assertCurrent = () => {
			signal.throwIfAborted()
			if (
				this.isDisposed ||
				this.findManagementConnection(serverName, serverSource, expectedProjectPath) !== connection ||
				connection.server.disabled
			)
				throw new DOMException("MCP restart is no longer current", "AbortError")
		}
		try {
			if (!(await requestWithAbort(() => this.isMcpEnabled(), signal))) return
			assertCurrent()
			const config = await requestWithAbort(() => this.readServerConfigFromFile(connection), signal)
			assertCurrent()
			vscode.window.showInformationMessage(t("mcp:info.server_restarting", { serverName }))
			// Retain this attempt's ownership through teardown and startup, rather than admitting a stale restart anew.
			await this.connectToServer(
				serverName,
				config,
				serverSource,
				controller,
				undefined,
				connection.server.projectPath,
			)
			if (this.findConnection(serverName, serverSource)?.server.status === "connected")
				vscode.window.showInformationMessage(t("mcp:info.server_connected", { serverName }))
		} catch (error) {
			if (!signal.aborted) this.showErrorMessage(`Failed to restart ${serverName} MCP server connection`, error)
		} finally {
			if (this.connectionAttempts.get(key) === controller) this.connectionAttempts.delete(key)
			finishWork()
		}
		if (!this.isDisposed) await this.notifyWebviewOfServerChanges()
	}

	public async refreshAllConnections(): Promise<void> {
		if (this.connectionRefresh) return this.connectionRefresh
		if (this.isDisposed) return
		const currentWork = [...this.connectionWork]
		this.connectionRefresh = Promise.resolve().then(async () => {
			try {
				await Promise.all([this.initializationPromise, ...currentWork])
				if (this.isDisposed) return
				// Do not prolong a manual refresh indefinitely when more connection work arrives.
				if (this.connectionWork.size > 0) {
					void vscode.window.showInformationMessage(t("mcp:info.already_refreshing"))
					return
				}
				for (const { server } of [...this.connections]) {
					await this.deleteConnection(server.name, server.source)
				}
				await this.initializeGlobalMcpServers()
				await this.initializeProjectMcpServers()
				await this.notifyWebviewOfServerChanges()
			} catch (error) {
				this.showErrorMessage("Failed to refresh MCP servers", error)
			} finally {
				this.connectionRefresh = undefined
			}
		})
		return this.connectionRefresh
	}

	private async notifyWebviewOfServerChanges(): Promise<void> {
		// Ordering is optional. An invalid settings file cannot suppress the current connection state.
		let globalServerOrder: string[] = []
		try {
			const settingsPath = await this.getMcpSettingsFilePath()
			const content = await fs.readFile(settingsPath, "utf-8")
			globalServerOrder = Object.keys(JSON.parse(content).mcpServers || {})
		} catch {
			console.warn("[McpHub] Global MCP server ordering unavailable")
		}

		// Get project server order if available
		const projectMcpPath = await this.getProjectMcpPath(this.getProjectWorkspacePath())
		let projectServerOrder: string[] = []
		if (projectMcpPath) {
			try {
				const projectContent = await fs.readFile(projectMcpPath, "utf-8")
				const projectConfig = JSON.parse(projectContent)
				projectServerOrder = Object.keys(projectConfig.mcpServers || {})
			} catch (error) {
				// Silently continue with empty project server order
			}
		}

		if (this.isDisposed) return
		// Sort connections: first project servers in their defined order, then global servers in their defined order
		// This ensures that when servers have the same name, project servers are prioritized
		const sortedConnections = [...this.connections].sort((a, b) => {
			const aIsGlobal = a.server.source === "global" || !a.server.source
			const bIsGlobal = b.server.source === "global" || !b.server.source

			// If both are global or both are project, sort by their respective order
			if (aIsGlobal && bIsGlobal) {
				const indexA = globalServerOrder.indexOf(a.server.name)
				const indexB = globalServerOrder.indexOf(b.server.name)
				return indexA - indexB
			} else if (!aIsGlobal && !bIsGlobal) {
				const indexA = projectServerOrder.indexOf(a.server.name)
				const indexB = projectServerOrder.indexOf(b.server.name)
				return indexA - indexB
			}

			// Project servers come before global servers (reversed from original)
			return aIsGlobal ? 1 : -1
		})

		const message = {
			type: "mcpServers" as const,
			mcpServers: sortedConnections.map((connection) => connection.server),
		}
		if (this.options.notifyProviders) {
			await this.options.notifyProviders(message)
			return
		}
		const targetProvider = this.getProvider()

		if (targetProvider) {
			try {
				await targetProvider.postMessageToWebview(message)
			} catch (error) {
				console.error("[McpHub] Error calling targetProvider.postMessageToWebview:", error)
			}
		} else {
			console.error(
				"[McpHub] No target provider available (neither from getInstance nor providerRef) - cannot send mcpServers message to webview",
			)
		}
	}

	public async toggleServerDisabled(
		serverName: string,
		disabled: boolean,
		source?: "global" | "project",
		expectedProjectPath?: string,
	): Promise<void> {
		const connection = this.findManagementConnection(serverName, source, expectedProjectPath)
		if (!connection) {
			throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`)
		}
		const serverSource = connection.server.source ?? "global"
		const key = `${serverSource}:${serverName}`
		const controller = this.beginConnectionAttempt(serverName, serverSource)
		const { signal } = controller
		try {
			const committed = await this.updateServerConfig(connection, { disabled }, signal)
			signal.throwIfAborted()
			if (disabled) {
				connection.server.disabled = true
				if (connection.type === "connected") {
					const config = ServerConfigSchema.parse(committed)
					await this.connectToServer(
						serverName,
						config,
						serverSource,
						controller,
						undefined,
						connection.server.projectPath,
					)
				}
			} else if (connection.server.disabled || connection.server.status === "disconnected") {
				const readConfig = (signal: AbortSignal) =>
					requestWithAbort(() => this.readServerConfigFromFile(connection), signal)
				const config = await readConfig(signal)
				// Reconciliation can supersede this attempt during any wait. A saved edit
				// may also precede its debounced watcher, so recheck before transport startup.
				await this.connectToServer(
					serverName,
					config,
					serverSource,
					controller,
					async (startupSignal) => {
						if (!deepEqual(await readConfig(startupSignal), config)) {
							controller.abort(new DOMException("MCP configuration changed before startup", "AbortError"))
						}
					},
					connection.server.projectPath,
				)
			} else if (connection.type === "connected" && connection.server.status === "connected") {
				await this.refreshServerCatalog(connection)
			}

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			if (!signal.aborted) this.showErrorMessage(`Failed to update server ${serverName} state`, error)
			throw error
		} finally {
			if (this.connectionAttempts.get(key) === controller) this.connectionAttempts.delete(key)
		}
	}

	/**
	 * Helper method to read a server's configuration from the appropriate settings file
	 * @param connection The server and the configuration it was loaded from
	 * @returns The validated server configuration
	 */
	private async readServerConfigFromFile(connection: McpConnection): Promise<z.infer<typeof ServerConfigSchema>> {
		const serverName = connection.server.name
		const configPath = await this.getConnectionConfigPath(connection)

		// Ensure the settings file exists and is accessible
		try {
			await fs.access(configPath)
		} catch (error) {
			console.error("Settings file not accessible:", error)
			throw new Error("Settings file not accessible")
		}

		// Read and parse the config file
		const content = await fs.readFile(configPath, "utf-8")
		const config = JSON.parse(content)

		// Validate the config structure
		if (!config || typeof config !== "object") {
			throw new Error("Invalid config structure")
		}

		if (!config.mcpServers || typeof config.mcpServers !== "object") {
			throw new Error("No mcpServers section in config")
		}

		if (!config.mcpServers[serverName]) {
			throw new Error(`Server ${serverName} not found in config`)
		}

		// Validate and return the server config
		return ServerConfigSchema.parse(config.mcpServers[serverName])
	}

	/**
	 * Helper method to update a server's configuration in the appropriate settings file
	 * @param connection The server and the configuration it was loaded from
	 * @param configUpdate The configuration updates to apply
	 */
	private async updateServerConfig(
		connection: McpConnection,
		configUpdate: Record<string, unknown> | ((current: Record<string, unknown>) => Record<string, unknown>),
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> {
		const serverName = connection.server.name
		const configPath = await this.getConnectionConfigPath(connection)

		let committedConfig: Record<string, unknown> | undefined
		await this.updateMcpSettings(configPath, (settings) => {
			signal?.throwIfAborted()
			const current = settings.mcpServers[serverName]
			if (!current || typeof current !== "object" || Array.isArray(current))
				throw new Error(`Server ${serverName} not found in config`)
			const updated =
				typeof configUpdate === "function"
					? configUpdate(current as Record<string, unknown>)
					: { ...current, ...configUpdate }
			BaseConfigSchema.parse(updated)
			settings.mcpServers[serverName] = updated
			committedConfig = updated
		})
		signal?.throwIfAborted()
		if (!committedConfig) throw new Error(`Server ${serverName} configuration was not updated`)
		const currentConnection = this.getConnectionFromSameConfig(connection)
		const declared = currentConnection && this.declaredServerConfigs.get(currentConnection)
		if (currentConnection && declared) {
			// Project only our intentional change. An external edit merged by the write
			// lease must still differ during watcher reconciliation, even if it is in our saved bytes.
			const projected =
				typeof configUpdate === "function" ? configUpdate(declared) : { ...declared, ...configUpdate }
			this.declaredServerConfigs.set(currentConnection, ServerConfigSchema.parse(projected))
		}
		return committedConfig
	}

	private async updateMcpSettings(
		configPath: string,
		update: (settings: z.infer<typeof McpSettingsFileSchema>) => void,
	): Promise<void> {
		this.pendingConfigUpdates++
		if (this.flagResetTimer) {
			clearTimeout(this.flagResetTimer)
			this.flagResetTimer = undefined
		}
		this.isProgrammaticUpdate = true
		try {
			await safeWriteJson(configPath, undefined, {
				prettyPrint: true,
				prepareData: async () => {
					if (this.isDisposed) throw new DOMException("MCP hub is disposed", "AbortError")
					// Read and merge under the destination's existing write lease so another view cannot restore revoked grants.
					const settings = McpSettingsFileSchema.parse(JSON.parse(await fs.readFile(configPath, "utf-8")))
					if (this.isDisposed) throw new DOMException("MCP hub is disposed", "AbortError")
					update(settings)
					return settings
				},
			})
		} finally {
			this.pendingConfigUpdates--
			if (this.isDisposed) this.isProgrammaticUpdate = false
			else if (this.pendingConfigUpdates === 0) {
				this.flagResetTimer = setTimeout(() => {
					this.isProgrammaticUpdate = false
					this.flagResetTimer = undefined
					for (const { filePath, source, isCurrent } of this.pendingConfigChanges.values()) {
						this.debounceConfigChange(filePath, source, isCurrent)
					}
				}, 600)
			}
		}
	}

	public async updateServerTimeout(
		serverName: string,
		timeout: number,
		source?: "global" | "project",
		expectedProjectPath?: string,
	): Promise<void> {
		try {
			timeout = BaseConfigSchema.shape.timeout.parse(timeout)
			// Find the connection to determine if it's a global or project server
			const connection = this.findManagementConnection(serverName, source, expectedProjectPath)
			if (!connection) {
				throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`)
			}

			// Update the server config in the appropriate file
			const committed = await this.updateServerConfig(connection, { timeout })
			const current = this.getConnectionFromSameConfig(connection)
			if (current) {
				const liveConfig = current.server.config ? JSON.parse(current.server.config) : committed
				current.server.config = JSON.stringify({ ...liveConfig, timeout })
				current.server.timeout = timeout
			}

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			this.showErrorMessage(`Failed to update server ${serverName} timeout settings`, error)
			throw error
		}
	}

	public async deleteServer(
		serverName: string,
		source?: "global" | "project",
		expectedProjectPath?: string,
	): Promise<void> {
		try {
			// Find the connection to determine if it's a global or project server
			const connection = this.findManagementConnection(serverName, source, expectedProjectPath)
			if (!connection) {
				throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`)
			}

			const serverSource = connection.server.source || "global"
			const configPath = await this.getConnectionConfigPath(connection)

			let removed = false
			await this.updateMcpSettings(configPath, (settings) => {
				removed = Object.hasOwn(settings.mcpServers, serverName)
				delete settings.mcpServers[serverName]
			})
			// Only retire this source; an earlier whole-file snapshot could replace another view's update.
			if (this.getConnectionFromSameConfig(connection)) await this.deleteConnection(serverName, serverSource)
			await this.notifyWebviewOfServerChanges()
			if (removed) {
				vscode.window.showInformationMessage(t("mcp:info.server_deleted", { serverName }))
			} else {
				vscode.window.showWarningMessage(t("mcp:info.server_not_found", { serverName }))
			}
		} catch (error) {
			this.showErrorMessage(`Failed to delete MCP server ${serverName}`, error)
			throw error
		}
	}

	async listResources(serverName: string, cursor?: string, source?: "global" | "project", signal?: AbortSignal) {
		validateMcpPaginationCursor("resources/list", cursor)
		const connection = this.findConnection(serverName, source)
		if (!connection || connection.type !== "connected" || connection.server.disabled) {
			throw new Error(`No enabled connection found for server: ${serverName}`)
		}
		const requestSignal = this.getConnectionSignal(connection, signal)
		const request =
			cursor !== undefined
				? { method: "resources/list" as const, params: { cursor } }
				: { method: "resources/list" as const }
		const response = await requestWithAbort(
			() => connection.client.request(request, ListResourcesResultSchema, { signal: requestSignal }),
			requestSignal,
		)
		this.assertConnectionCurrent(connection, requestSignal)
		validateMcpPaginationCursor("resources/list", response.nextCursor)
		if (response.resources.length > MAX_MCP_CATALOG_ITEMS)
			throw new Error("resources/list exceeded the catalog item limit")
		return response
	}

	async listResourceTemplates(
		serverName: string,
		cursor?: string,
		source?: "global" | "project",
		signal?: AbortSignal,
	) {
		validateMcpPaginationCursor("resources/templates/list", cursor)
		const connection = this.findConnection(serverName, source)
		if (!connection || connection.type !== "connected" || connection.server.disabled) {
			throw new Error(`No enabled connection found for server: ${serverName}`)
		}
		const requestSignal = this.getConnectionSignal(connection, signal)
		const request =
			cursor !== undefined
				? { method: "resources/templates/list" as const, params: { cursor } }
				: { method: "resources/templates/list" as const }
		const response = await requestWithAbort(
			() => connection.client.request(request, ListResourceTemplatesResultSchema, { signal: requestSignal }),
			requestSignal,
		)
		this.assertConnectionCurrent(connection, requestSignal)
		validateMcpPaginationCursor("resources/templates/list", response.nextCursor)
		if (response.resourceTemplates.length > MAX_MCP_CATALOG_ITEMS)
			throw new Error("resources/templates/list exceeded the catalog item limit")
		return response
	}

	async readResource(
		serverName: string,
		uri: string,
		source?: "global" | "project",
		signal?: AbortSignal,
	): Promise<McpResourceResponse> {
		const connection = this.findConnection(serverName, source)
		if (!connection || connection.type !== "connected") {
			throw new Error(`No connection found for server: ${serverName}${source ? ` with source ${source}` : ""}`)
		}
		if (connection.server.disabled) {
			throw new Error(`Server "${serverName}" is disabled`)
		}
		const requestSignal = this.getConnectionSignal(connection, signal)
		const request = {
			method: "resources/read" as const,
			params: {
				uri,
			},
		}
		const response = await requestWithAbort(
			() => connection.client.request(request, ReadResourceResultSchema, { signal: requestSignal }),
			requestSignal,
		)
		this.assertConnectionCurrent(connection, requestSignal)
		return response
	}

	async withElicitation<T>(
		serverName: string,
		source: "global" | "project" | undefined,
		owner: McpElicitationOwner,
		dispatch: () => Promise<T>,
	): Promise<T> {
		const connection = this.findConnection(serverName, source)
		if (!connection || connection.type !== "connected") throw new Error("MCP connection unavailable")
		const signal = this.getConnectionSignal(connection, owner.signal)
		const router = this.elicitationRouters.get(connection.client)
		if (!router) return dispatch()
		return router.run({ ...owner, signal }, dispatch)
	}

	supportsToolTasks(serverName: string, toolName: string, source?: "global" | "project"): boolean {
		const connection = this.findConnection(serverName, source)
		if (connection?.type !== "connected" || connection.server.disabled) return false
		const tool = connection.server.tools?.find((candidate) => candidate.name === toolName)
		return toolExecution(connection.client, tool) === "task"
	}

	async callTool(
		serverName: string,
		toolName: string,
		toolArguments?: Record<string, unknown>,
		source?: "global" | "project",
		signal?: AbortSignal,
		options?: { transportTimeoutMs?: number; onProgress?: McpTaskProgress },
	): Promise<McpToolCallResponse> {
		const connection = this.findConnection(serverName, source)
		if (!connection || connection.type !== "connected") {
			throw new Error(
				`No connection found for server: ${serverName}${source ? ` with source ${source}` : ""}. Please make sure to use MCP servers available under 'Connected MCP Servers'.`,
			)
		}
		if (connection.server.disabled) {
			throw new Error(`Server "${serverName}" is disabled and cannot be used`)
		}

		let timeout: number
		try {
			const parsedConfig = ServerConfigSchema.parse(JSON.parse(connection.server.config))
			timeout = (parsedConfig.timeout ?? 60) * 1000
		} catch (error) {
			console.error("Failed to parse server config for timeout:", error)
			// Default to 60 seconds if parsing fails
			timeout = 60 * 1000
		}
		if (options?.transportTimeoutMs !== undefined) {
			// Lifecycle hooks own a bounded active-time deadline which pauses for
			// elicitation. Their SDK watchdog must not charge human response time.
			const override = options.transportTimeoutMs
			if (!signal || !Number.isInteger(override) || override < 1 || override > 2_147_483_647) {
				throw new Error("An MCP transport timeout override requires a cancellation signal and a valid interval")
			}
			timeout = override
		}
		const requestSignal = this.getConnectionSignal(connection, signal)

		const params = { name: toolName, arguments: toolArguments }
		const tool = connection.server.tools?.find((candidate) => candidate.name === toolName)
		const mode = toolExecution(connection.client, tool)
		if (mode === "unsupported") throw new Error(t("mcp:errors.taskUnsupported"))
		const response =
			mode === "task"
				? await callToolTask(connection.client, params, {
						timeout,
						signal: requestSignal,
						connectionSignal: this.getConnectionSignal(connection),
						onProgress: options?.onProgress,
						bindInput: this.elicitationRouters.get(connection.client)?.captureTaskBinding(),
					})
				: await requestWithAbort(
						() =>
							connection.client.request({ method: "tools/call", params }, CallToolResultSchema, {
								timeout,
								signal: requestSignal,
							}),
						requestSignal,
					)
		this.assertConnectionCurrent(connection, requestSignal)
		if (mode === "direct") assertToolResult(response)
		return response
	}

	/**
	 * Helper method to update a specific tool list (alwaysAllow or disabledTools)
	 * in the appropriate settings file.
	 * @param serverName The name of the server to update
	 * @param source Whether to update the global or project config
	 * @param toolName The name of the tool to add or remove
	 * @param listName The name of the list to modify ("alwaysAllow" or "disabledTools")
	 * @param addTool Whether to add (true) or remove (false) the tool from the list
	 */
	private async updateServerToolList(
		serverName: string,
		source: "global" | "project",
		toolName: string,
		listName: "alwaysAllow" | "disabledTools",
		addTool: boolean,
		expectedProjectPath?: string,
	): Promise<void> {
		const connection = this.findManagementConnection(serverName, source, expectedProjectPath)

		if (!connection) {
			throw new Error(`Server ${serverName} with source ${source} not found`)
		}

		const committed = await this.updateServerConfig(connection, (current) => {
			const targetList = BaseConfigSchema.parse(current)[listName]
			return {
				...current,
				[listName]: addTool
					? [...new Set([...targetList, toolName])]
					: targetList.filter((name) => name !== toolName),
			}
		})
		const grants = BaseConfigSchema.parse(committed)
		const current = this.getConnectionFromSameConfig(connection)

		if (current?.type === "connected" && current.server.status !== "disconnected" && !current.server.disabled) {
			this.assertConnectionCurrent(current)
			// Apply persisted host policy immediately, even if subsequent remote discovery fails.
			const hasWildcard = grants.alwaysAllow.includes("*")
			current.server.tools = current.server.tools?.map((tool) => ({
				...tool,
				alwaysAllow: hasWildcard || grants.alwaysAllow.includes(tool.name),
				enabledForPrompt:
					!grants.disabledTools.includes(tool.name) && toolExecution(current.client, tool) !== "unsupported",
			}))
			await this.waitForCurrentCatalog(current, this.refreshServerCatalog(current, true))
			await this.notifyWebviewOfServerChanges()
		}
	}

	async toggleToolAlwaysAllow(
		serverName: string,
		source: "global" | "project",
		toolName: string,
		shouldAllow: boolean,
		expectedProjectPath?: string,
	): Promise<void> {
		try {
			await this.updateServerToolList(
				serverName,
				source,
				toolName,
				"alwaysAllow",
				shouldAllow,
				expectedProjectPath,
			)
		} catch (error) {
			this.showErrorMessage(
				`Failed to toggle always allow for tool "${toolName}" on server "${serverName}" with source "${source}"`,
				error,
			)
			throw error
		}
	}

	async toggleToolEnabledForPrompt(
		serverName: string,
		source: "global" | "project",
		toolName: string,
		isEnabled: boolean,
		expectedProjectPath?: string,
	): Promise<void> {
		try {
			// When isEnabled is true, we want to remove the tool from the disabledTools list.
			// When isEnabled is false, we want to add the tool to the disabledTools list.
			const addToolToDisabledList = !isEnabled
			await this.updateServerToolList(
				serverName,
				source,
				toolName,
				"disabledTools",
				addToolToDisabledList,
				expectedProjectPath,
			)
		} catch (error) {
			this.showErrorMessage(`Failed to update settings for tool ${toolName}`, error)
			throw error // Re-throw to ensure the error is properly handled
		}
	}

	/**
	 * Handles enabling/disabling MCP globally
	 * @param enabled Whether MCP should be enabled or disabled
	 * @returns Promise<void>
	 */
	handleMcpEnabledChange(enabled: boolean): Promise<void> {
		if (this.isDisposed) return Promise.resolve()
		const previous = this.mcpEnablement
		const transition: NonNullable<typeof this.mcpEnablement> =
			previous?.enabled === enabled ? previous : { enabled }
		if (transition.application) return transition.application
		this.mcpEnablement = transition
		const finishWork = this.beginConnectionWork()
		if (!transition.teardown) {
			this.configRevisions.global++
			this.configRevisions.project++
			// Revoke dispatch, unpublished startup, and in-flight requests before the first close can block.
			for (const key of this.connectionAttempts.keys()) this.cancelConnectionAttempt(key)
			transition.teardown = Promise.allSettled([
				previous?.teardown?.catch(() => undefined),
				this.removeAllFileWatchers(),
				this.disconnectConnections(() => true),
			]).then((outcomes) => {
				const failure = outcomes.find((outcome) => outcome.status === "rejected")
				if (failure) {
					transition.teardown = undefined
					throw failure.reason
				}
			})
		}
		transition.application = transition.teardown
			.then(async () => {
				if (this.isDisposed || this.mcpEnablement !== transition) return
				const initialized = await Promise.all([
					this.initializeGlobalMcpServers(),
					this.initializeProjectMcpServers(),
				])
				// Retry configuration reads without tearing down connections that already applied this setting.
				if (initialized.includes(false)) transition.application = undefined
			})
			.catch((error) => {
				transition.application = undefined
				if (this.isDisposed || this.mcpEnablement !== transition) return
				console.error("Failed to refresh MCP connections after settings change:", error)
				void vscode.window.showErrorMessage(
					t(enabled ? "mcp:errors.refresh_after_enable" : "mcp:errors.refresh_after_disable"),
				)
			})
			.finally(finishWork)
		return transition.application
	}

	async dispose(): Promise<void> {
		// Prevent multiple disposals
		if (this.isDisposed) {
			return
		}

		this.isDisposed = true
		for (const key of this.connectionAttempts.keys()) this.cancelConnectionAttempt(key)
		for (const connection of this.connectionControllers.keys()) {
			this.cancelConnectionRequests(connection)
		}

		// Clear all debounce timers
		for (const timer of this.configChangeDebounceTimers.values()) {
			clearTimeout(timer)
		}

		this.configChangeDebounceTimers.clear()
		this.pendingConfigChanges.clear()

		// Clear flag reset timer and reset programmatic update flag
		if (this.flagResetTimer) {
			clearTimeout(this.flagResetTimer)
			this.flagResetTimer = undefined
		}

		this.isProgrammaticUpdate = false
		await Promise.all([
			this.mcpEnablement?.teardown,
			this.removeAllFileWatchers(),
			this.disconnectConnections(() => true),
		])

		if (this.settingsWatcher) {
			this.settingsWatcher.dispose()
			this.settingsWatcher = undefined
		}

		if (this.projectMcpWatcher) {
			this.projectMcpWatcher.dispose()
			this.projectMcpWatcher = undefined
		}

		this.disposables.forEach((d) => d.dispose())
	}
}
