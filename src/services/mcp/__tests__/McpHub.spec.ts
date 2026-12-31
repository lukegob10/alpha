import { EventEmitter } from "node:events"
import fs from "fs/promises"
import * as fsPromises from "fs/promises"
import * as path from "path"

import type { Mock } from "vitest"
import type { ExtensionContext, Uri } from "vscode"
import * as vscode from "vscode"

import type { AlphaProvider } from "../../../core/webview/AlphaProvider"

import type { McpHub as McpHubType, McpConnection, ConnectedMcpConnection, DisconnectedMcpConnection } from "../McpHub"
import { ServerConfigSchema, McpHub } from "../McpHub"

// Mock fs/promises before importing anything that uses it
vi.mock("fs/promises", () => ({
	default: {
		access: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		readFile: vi.fn().mockResolvedValue("{}"),
		unlink: vi.fn().mockResolvedValue(undefined),
		rename: vi.fn().mockResolvedValue(undefined),
		lstat: vi.fn().mockImplementation(() =>
			Promise.resolve({
				isDirectory: () => true,
			}),
		),
		mkdir: vi.fn().mockResolvedValue(undefined),
	},
	access: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue("{}"),
	unlink: vi.fn().mockResolvedValue(undefined),
	rename: vi.fn().mockResolvedValue(undefined),
	lstat: vi.fn().mockImplementation(() =>
		Promise.resolve({
			isDirectory: () => true,
		}),
	),
	mkdir: vi.fn().mockResolvedValue(undefined),
}))

// Import safeWriteJson to use in mocks
import { safeWriteJson } from "../../../utils/safeWriteJson"

// Mock safeWriteJson
vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi.fn(async (filePath, data, options) => {
		// Instead of trying to write to the file system, just call fs.writeFile mock
		// This avoids the complex file locking and temp file operations
		const fs = await import("fs/promises")
		const prepared = options?.prepareData ? await options.prepareData() : data
		return fs.writeFile(filePath, JSON.stringify(prepared), "utf8")
	}),
}))

vi.mock("vscode", () => ({
	RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
		return { base, pattern }
	}),
	workspace: {
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidChange: vi.fn(),
			onDidCreate: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
		onDidSaveTextDocument: vi.fn(),
		onDidChangeWorkspaceFolders: vi.fn(),
		workspaceFolders: [],
	},
	window: {
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		createTextEditorDecorationType: vi.fn().mockReturnValue({
			dispose: vi.fn(),
		}),
	},
	Disposable: {
		from: vi.fn(),
	},
}))
vi.mock("fs/promises")
vi.mock("../../../core/webview/AlphaProvider")

// Mock the MCP SDK modules
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: vi.fn(),
	getDefaultEnvironment: vi.fn().mockReturnValue({ PATH: "/usr/bin" }),
}))

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: vi.fn(),
}))

// Mock chokidar
vi.mock("chokidar", () => ({
	default: {
		watch: vi.fn().mockReturnValue({
			on: vi.fn().mockReturnThis(),
			close: vi.fn(),
		}),
	},
}))

describe("McpHub", () => {
	let mcpHub: McpHubType
	let mockProvider: Partial<AlphaProvider>

	// Store original console methods
	const originalConsoleError = console.error
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")

	beforeEach(() => {
		vi.clearAllMocks()
		Object.assign(vscode.workspace, { workspaceFolders: [] })

		// Mock console.error to suppress error messages during tests
		console.error = vi.fn()

		const mockUri: Uri = {
			scheme: "file",
			authority: "",
			path: "/test/path",
			query: "",
			fragment: "",
			fsPath: "/test/path",
			with: vi.fn(),
			toJSON: vi.fn(),
		}

		mockProvider = {
			ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
			ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
			postMessageToWebview: vi.fn(),
			getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
			context: {
				subscriptions: [],
				workspaceState: {} as any,
				globalState: {} as any,
				secrets: {} as any,
				extensionUri: mockUri,
				extensionPath: "/test/path",
				storagePath: "/test/storage",
				globalStoragePath: "/test/global-storage",
				environmentVariableCollection: {} as any,
				extension: {
					id: "test-extension",
					extensionUri: mockUri,
					extensionPath: "/test/path",
					extensionKind: 1,
					isActive: true,
					packageJSON: {
						version: "1.0.0",
					},
					activate: vi.fn(),
					exports: undefined,
				} as any,
				asAbsolutePath: (path: string) => path,
				storageUri: mockUri,
				globalStorageUri: mockUri,
				logUri: mockUri,
				extensionMode: 1,
				logPath: "/test/path",
				languageModelAccessInformation: {} as any,
			} as ExtensionContext,
		}

		// Mock fs.readFile for initial settings
		vi.mocked(fs.readFile).mockResolvedValue(
			JSON.stringify({
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["allowed-tool"],
						disabledTools: ["disabled-tool"],
					},
				},
			}),
		)

		mcpHub = new McpHub(mockProvider as AlphaProvider)
	})

	afterEach(() => {
		// Restore original console methods
		console.error = originalConsoleError
		// Restore original platform
		if (originalPlatform) {
			Object.defineProperty(process, "platform", originalPlatform)
		}
	})

	describe("Discriminated union type handling", () => {
		it("should create connected connections with proper type", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"union-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub and let it initialize
			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "union-test-server")
			expect(connection).toBeDefined()

			// Type guard check - connected connections should have client and transport
			if (connection && connection.type === "connected") {
				expect(connection.client).toBeDefined()
				expect(connection.transport).toBeDefined()
				expect(connection.server.status).toBe("connected")
			} else {
				throw new Error("Connection should be of type 'connected'")
			}
		})

		it("should create disconnected connections for disabled servers", async () => {
			// Mock the config file read with a disabled server
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-union-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			// Create McpHub and let it initialize
			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-union-server")
			expect(connection).toBeDefined()

			// Type guard check - disconnected connections should have null client and transport
			if (connection && connection.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
				expect(connection.server.status).toBe("disconnected")
				expect(connection.server.disabled).toBe(true)
			} else {
				throw new Error("Connection should be of type 'disconnected'")
			}
		})

		it("should handle type narrowing correctly in callTool", async () => {
			// Mock fs.readFile to return empty config so no servers are initialized
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {},
				}),
			)

			// Create a mock McpHub instance
			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Clear any connections that might have been created
			mcpHub.connections = []

			// Directly set up a connected connection
			const connectedConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({ command: "node", args: ["test.js"] }),
					status: "connected",
					source: "global",
					errorHistory: [],
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({ result: "success" }),
				} as any,
				transport: {} as any,
			}

			// Add the connected connection
			mcpHub.connections = [connectedConnection]

			// Call tool should work with connected server
			const result = await mcpHub.callTool("test-server", "test-tool", {})
			expect(result).toEqual({ result: "success" })
			expect(connectedConnection.client.request).toHaveBeenCalled()

			// Now test with a disconnected connection
			const disconnectedConnection: DisconnectedMcpConnection = {
				type: "disconnected",
				server: {
					name: "disabled-server",
					config: JSON.stringify({ command: "node", args: ["test.js"], disabled: true }),
					status: "disconnected",
					disabled: true,
					source: "global",
					errorHistory: [],
				} as any,
				client: null,
				transport: null,
			}

			// Replace connections with disconnected one
			mcpHub.connections = [disconnectedConnection]

			// Call tool should fail with disconnected server
			await expect(mcpHub.callTool("disabled-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})
	})

	describe("File watcher cleanup", () => {
		it("handles filesystem errors from both configured server watchers", async () => {
			const { default: chokidar } = await import("chokidar")
			const sourceWatcher = Object.assign(new EventEmitter(), { close: vi.fn().mockResolvedValue(undefined) })
			const buildWatcher = Object.assign(new EventEmitter(), { close: vi.fn().mockResolvedValue(undefined) })
			vi.mocked(chokidar.watch)
				.mockReturnValueOnce(sourceWatcher as unknown as ReturnType<typeof chokidar.watch>)
				.mockReturnValueOnce(buildWatcher as unknown as ReturnType<typeof chokidar.watch>)
			const settings = ServerConfigSchema.parse({
				type: "stdio",
				command: "node",
				args: ["build/index.js"],
				watchPaths: ["src"],
			})
			const restart = vi.spyOn(mcpHub, "restartConnection")
			try {
				mcpHub["setupFileWatcher"]("watched-server", settings)
				for (const watcher of [sourceWatcher, buildWatcher]) {
					const failure = new Error("Filesystem unavailable")
					expect(() => watcher.emit("error", failure)).not.toThrow()
					expect(console.error).toHaveBeenCalledWith(expect.stringContaining("watched-server"), failure)
				}
				expect(restart).not.toHaveBeenCalled()
			} finally {
				await mcpHub.dispose()
			}
		})

		it("does not create a settings watcher when discovery finishes after disposal", async () => {
			await mcpHub.waitUntilReady()
			let resolveSettingsPath!: (value: string) => void
			vi.spyOn(mcpHub, "getMcpSettingsFilePath").mockReturnValueOnce(
				new Promise((resolve) => {
					resolveSettingsPath = resolve
				}),
			)
			vi.stubEnv("NODE_ENV", "development")
			vi.mocked(vscode.workspace.createFileSystemWatcher).mockClear()

			try {
				const watching = (mcpHub as unknown as { watchMcpSettingsFile(): Promise<void> }).watchMcpSettingsFile()
				await mcpHub.dispose()
				resolveSettingsPath("/mock/settings/path/mcp_settings.json")
				await watching

				expect(vscode.workspace.createFileSystemWatcher).not.toHaveBeenCalled()
			} finally {
				vi.unstubAllEnvs()
			}
		})

		it.each(["removed", "replaced"] as const)("reconciles a %s global MCP settings file", async (outcome) => {
			await mcpHub.waitUntilReady()
			const disabledServer = { command: "node", disabled: true }
			const close = vi.fn()
			mcpHub.connections = [
				{
					type: "connected",
					server: { name: "original", source: "global", status: "connected", config: "{}" },
					client: { close: vi.fn() } as unknown as ConnectedMcpConnection["client"],
					transport: { close } as unknown as ConnectedMcpConnection["transport"],
				},
				{
					type: "disconnected",
					server: { name: "projectOnly", source: "project", status: "disconnected", config: "{}" },
					client: null,
					transport: null,
				},
			]
			const settingsPath = await mcpHub.getMcpSettingsFilePath()
			const createWatcher = vi.mocked(vscode.workspace.createFileSystemWatcher)
			const read = vi.mocked(fsPromises.readFile)
			vi.stubEnv("NODE_ENV", "development")
			vi.useFakeTimers()
			try {
				await mcpHub["watchMcpSettingsFile"]()
				const watcher = createWatcher.mock.results.at(-1)!.value as vscode.FileSystemWatcher
				const uri = { fsPath: settingsPath } as vscode.Uri
				vi.mocked(watcher.onDidDelete).mock.calls.at(-1)?.[0](uri)
				if (outcome === "removed") {
					read.mockRejectedValue(Object.assign(new Error("File removed"), { code: "ENOENT" }))
				} else {
					read.mockResolvedValue(JSON.stringify({ mcpServers: { replacement: disabledServer } }))
					vi.mocked(watcher.onDidCreate).mock.calls.at(-1)?.[0](uri)
				}
				await vi.advanceTimersByTimeAsync(500)
				const names = mcpHub
					.getAllServers()
					.map(({ name }) => name)
					.sort()
				expect(names).toEqual(outcome === "removed" ? ["projectOnly"] : ["projectOnly", "replacement"])
				expect(close).toHaveBeenCalledOnce()
			} finally {
				read.mockResolvedValue("{}")
				await mcpHub.dispose()
				vi.useRealTimers()
				vi.unstubAllEnvs()
			}
		})

		it("observes global settings watcher setup failures during construction", async () => {
			await mcpHub.waitUntilReady()
			const error = new Error("settings directory unavailable")
			const settingsPath = vi.spyOn(McpHub.prototype, "getMcpSettingsFilePath").mockRejectedValueOnce(error)
			vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mockReturnValueOnce({ dispose: vi.fn() })
			vi.stubEnv("NODE_ENV", "development")
			let hub: McpHub | undefined

			try {
				hub = new McpHub(mockProvider as AlphaProvider)
				await hub.waitUntilReady()

				expect(console.error).toHaveBeenCalledWith("Failed to watch global MCP settings:", error)
			} finally {
				await hub?.dispose()
				settingsPath.mockRestore()
				vi.unstubAllEnvs()
			}
		})

		it("writes project MCP settings to the same Alpha path used by discovery", async () => {
			await mcpHub.waitUntilReady()
			vi.mocked(fsPromises.access).mockResolvedValue(undefined)
			vi.mocked(fsPromises.readFile).mockResolvedValue(
				JSON.stringify({ mcpServers: { "test-server": { command: "node" } } }),
			)
			Object.assign(mockProvider, { cwd: "/test/workspace" })
			Object.assign(vscode.workspace, {
				workspaceFolders: [{ uri: { scheme: "file", fsPath: "/test/workspace" } }],
			})
			mcpHub.connections = [
				{
					type: "disconnected",
					server: {
						name: "test-server",
						config: "{}",
						source: "project",
						projectPath: "/test/workspace",
						status: "disconnected",
					},
					client: null,
					transport: null,
				},
			]
			vi.mocked(safeWriteJson).mockClear()

			await mcpHub.updateServerTimeout("test-server", 120, "project")

			expect(safeWriteJson).toHaveBeenCalledWith(path.join("/test/workspace", ".alpha", "mcp.json"), undefined, {
				prettyPrint: true,
				prepareData: expect.any(Function),
			})
			const written = vi.mocked(fsPromises.writeFile).mock.calls.at(-1)?.[1]
			expect(JSON.parse(written as string).mcpServers["test-server"].timeout).toBe(120)
		})

		it("watches the canonical project MCP settings path", async () => {
			const originalNodeEnv = process.env.NODE_ENV
			process.env.NODE_ENV = "development"
			;(vscode.workspace as any).workspaceFolders = [{ uri: { scheme: "file", fsPath: "/test/workspace" } }]
			;(mockProvider as any).cwd = "/test/workspace"
			const watcher = {
				onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				onDidCreate: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				onDidDelete: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				dispose: vi.fn(),
			}
			vi.mocked(vscode.workspace.createFileSystemWatcher).mockReturnValue(watcher as any)

			try {
				await (mcpHub as any).watchProjectMcpFile()

				expect(vscode.RelativePattern).toHaveBeenCalledWith("/test/workspace", ".alpha/mcp.json")
				expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalled()
			} finally {
				process.env.NODE_ENV = originalNodeEnv
				;(vscode.workspace as any).workspaceFolders = []
			}
		})

		it("preserves global server watchers when project configuration changes", async () => {
			await mcpHub.waitUntilReady()
			const globalWatcher = { close: vi.fn() }
			;(mcpHub as any).fileWatchers.clear()
			;(mcpHub as any).fileWatchers.set("global:shared", [globalWatcher])

			await mcpHub.updateServerConnections({}, "project")

			expect(globalWatcher.close).not.toHaveBeenCalled()
			expect((mcpHub as any).fileWatchers.get("global:shared")).toEqual([globalWatcher])
		})

		it("disposes each project configuration watcher and its subscriptions when it is replaced", async () => {
			await mcpHub.waitUntilReady()
			const workspaceFolders = vscode.workspace.workspaceFolders
			const watch = mcpHub as unknown as { watchProjectMcpFile(): Promise<void> }
			const createWatcher = vi.mocked(vscode.workspace.createFileSystemWatcher)
			const combine = vi.mocked(vscode.Disposable.from)
			const watchers = Array.from({ length: 3 }, () => {
				const listeners = Array.from({ length: 3 }, () => ({ dispose: vi.fn() }))
				return {
					listeners,
					watcher: {
						onDidChange: vi.fn().mockReturnValue(listeners[0]),
						onDidCreate: vi.fn().mockReturnValue(listeners[1]),
						onDidDelete: vi.fn().mockReturnValue(listeners[2]),
						dispose: vi.fn(),
					},
				}
			})
			vi.stubEnv("NODE_ENV", "development")
			Object.assign(vscode.workspace, {
				workspaceFolders: [{ uri: { scheme: "file", fsPath: "/test/workspace" } }],
			})
			Object.assign(mockProvider, { cwd: "/test/workspace" })
			combine.mockImplementation((...subscriptions) => ({
				dispose: () => subscriptions.forEach((subscription) => subscription.dispose()),
			}))

			try {
				for (const [index, { watcher }] of watchers.entries()) {
					createWatcher.mockReturnValueOnce(watcher as unknown as vscode.FileSystemWatcher)
					await watch.watchProjectMcpFile()
					for (const retired of watchers.slice(0, index)) {
						expect(retired.watcher.dispose).toHaveBeenCalledOnce()
						for (const listener of retired.listeners) expect(listener.dispose).toHaveBeenCalledOnce()
					}
					expect(watcher.dispose).not.toHaveBeenCalled()
				}

				await mcpHub.dispose()
				for (const { watcher, listeners } of watchers) {
					expect(watcher.dispose).toHaveBeenCalledOnce()
					for (const listener of listeners) expect(listener.dispose).toHaveBeenCalledOnce()
				}
			} finally {
				await mcpHub.dispose()
				Object.assign(vscode.workspace, { workspaceFolders })
				combine.mockReset()
				vi.unstubAllEnvs()
			}
		})

		it("ignores queued and late events from a retired project watcher", async () => {
			await mcpHub.waitUntilReady()
			const workspaceFolders = vscode.workspace.workspaceFolders
			const first = path.resolve("mcp-first-workspace")
			const second = path.resolve("mcp-second-workspace")
			const firstUri = { fsPath: path.join(first, ".alpha", "mcp.json") }
			const secondUri = { fsPath: path.join(second, ".alpha", "mcp.json") }
			const firstServers = { first: { command: "node" } }
			const secondServers = { second: { command: "node" } }
			const updatedServers = { updated: { command: "node" } }
			const event = () =>
				vi
					.fn<(listener: (uri: { fsPath: string }) => void) => vscode.Disposable>()
					.mockReturnValue({ dispose: vi.fn() })
			const watcher = () => ({
				onDidChange: event(),
				onDidCreate: event(),
				onDidDelete: event(),
				dispose: vi.fn(),
			})
			const original = watcher()
			const current = watcher()
			const createWatcher = vi.mocked(vscode.workspace.createFileSystemWatcher)
			const workspaceEvent = vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders)
			const combine = vi.mocked(vscode.Disposable.from)
			const watch = mcpHub as unknown as { watchProjectMcpFile(): Promise<void> }
			const reconcile = vi.spyOn(mcpHub, "updateServerConnections").mockResolvedValue(undefined)
			vi.mocked(fsPromises.access).mockResolvedValue(undefined)
			const readSettings = vi
				.mocked(fsPromises.readFile)
				.mockImplementation(async (filePath) =>
					JSON.stringify({ mcpServers: filePath === firstUri.fsPath ? firstServers : secondServers }),
				)
			createWatcher
				.mockReturnValueOnce(original as unknown as vscode.FileSystemWatcher)
				.mockReturnValueOnce(current as unknown as vscode.FileSystemWatcher)
			workspaceEvent.mockReturnValueOnce({ dispose: vi.fn() })
			combine.mockImplementation((...subscriptions) => ({
				dispose: () => subscriptions.forEach((subscription) => subscription.dispose()),
			}))
			vi.stubEnv("NODE_ENV", "development")
			vi.useFakeTimers()
			try {
				Object.assign(vscode.workspace, { workspaceFolders: [{ uri: { scheme: "file", fsPath: first } }] })
				Object.assign(mockProvider, { cwd: first })
				await watch.watchProjectMcpFile()
				mcpHub.setupWorkspaceFoldersWatcher()
				original.onDidChange.mock.calls[0][0](firstUri)

				Object.assign(vscode.workspace, { workspaceFolders: [{ uri: { scheme: "file", fsPath: second } }] })
				Object.assign(mockProvider, { cwd: second })
				await workspaceEvent.mock.calls[0][0]({ added: [], removed: [] })
				await vi.advanceTimersByTimeAsync(500)
				expect(reconcile.mock.calls.map(([servers, source]) => [Object.keys(servers), source])).toEqual([
					[["second"], "project"],
				])

				original.onDidCreate.mock.calls[0][0](firstUri)
				original.onDidDelete.mock.calls[0][0](firstUri)
				readSettings.mockResolvedValue(JSON.stringify({ mcpServers: updatedServers }))
				current.onDidCreate.mock.calls[0][0](secondUri)
				await vi.advanceTimersByTimeAsync(500)
				current.onDidDelete.mock.calls[0][0](secondUri)
				await vi.advanceTimersByTimeAsync(0)
				expect(reconcile.mock.calls.map(([servers, source]) => [Object.keys(servers), source])).toEqual([
					[["second"], "project"],
					[["updated"], "project"],
					[[], "project"],
				])
			} finally {
				await mcpHub.dispose()
				Object.assign(vscode.workspace, { workspaceFolders })
				readSettings.mockResolvedValue("{}")
				combine.mockReset()
				vi.useRealTimers()
				vi.unstubAllEnvs()
			}
		})

		it("removes only the source-specific watcher for same-name servers", async () => {
			await mcpHub.waitUntilReady()
			const globalWatcher = { close: vi.fn() }
			const projectWatcher = { close: vi.fn() }
			;(mcpHub as any).fileWatchers.clear()
			;(mcpHub as any).fileWatchers.set("global:shared", [globalWatcher])
			;(mcpHub as any).fileWatchers.set("project:shared", [projectWatcher])

			await mcpHub.deleteConnection("shared", "project")

			expect(projectWatcher.close).toHaveBeenCalledOnce()
			expect(globalWatcher.close).not.toHaveBeenCalled()
		})

		it("joins a file watcher close before releasing the deleted connection", async () => {
			await mcpHub.waitUntilReady()
			let finishClose!: () => void
			const heldClose = new Promise<void>((resolve) => (finishClose = resolve))
			const chokidar = (await import("chokidar")).default
			const watcher = chokidar.watch("/test/project-watcher")
			const close = vi.mocked(watcher.close).mockReturnValueOnce(heldClose)
			mcpHub["fileWatchers"].set("project:shared", [watcher])
			const settled = vi.fn()
			const deletion = mcpHub.deleteConnection("shared", "project").then(settled)
			const nextDeletion = mcpHub.deleteConnection("shared", "project").then(settled)
			try {
				await Promise.resolve()
				expect(close).toHaveBeenCalledOnce()
				expect(settled).not.toHaveBeenCalled()
			} finally {
				finishClose()
				await Promise.all([deletion, nextDeletion])
			}
			expect(settled).toHaveBeenCalledTimes(2)
		})

		it("publishes project removal even when the global settings cannot be parsed for ordering", async () => {
			await mcpHub.waitUntilReady()
			const publish = vi.mocked(mockProvider.postMessageToWebview!)
			publish.mockClear()
			const global = mcpHub.connections[0]
			mcpHub.connections.push({
				type: "disconnected",
				server: { ...global.server, name: "project-only", source: "project" },
				client: null,
				transport: null,
			})
			vi.mocked(fs.readFile).mockResolvedValueOnce("{")
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			try {
				await mcpHub["handleProjectMcpDeletion"](++mcpHub["configRevisions"].project)
				expect(publish).toHaveBeenCalledWith({ type: "mcpServers", mcpServers: [global.server] })
				expect(vscode.window.showInformationMessage).toHaveBeenCalled()
			} finally {
				warn.mockRestore()
			}
		})

		it("installs exactly one live watcher for a new server", async () => {
			await mcpHub.waitUntilReady()
			const chokidar = (await import("chokidar")).default
			const watcher = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			vi.mocked(chokidar.watch).mockClear()
			vi.mocked(chokidar.watch).mockReturnValue(watcher as any)
			;(mcpHub as any).fileWatchers.clear()

			const connectToServer = vi
				.spyOn(mcpHub as any, "connectToServer")
				.mockImplementation(async (...args: unknown[]) => {
					const [name, config, source] = args as [string, Record<string, unknown>, "global" | "project"]
					await mcpHub.deleteConnection(name, source)
					;(mcpHub as any).setupFileWatcher(name, config, source)
				})

			await mcpHub.updateServerConnections(
				{
					"new-watched-server": {
						type: "stdio",
						command: "node",
						args: ["server.js"],
						watchPaths: ["/new"],
					},
				},
				"global",
			)

			expect(connectToServer).toHaveBeenCalledOnce()
			expect(chokidar.watch).toHaveBeenCalledOnce()
			expect(watcher.close).not.toHaveBeenCalled()
			expect((mcpHub as any).fileWatchers.get("global:new-watched-server")).toEqual([watcher])
		})

		it("installs a changed server's watcher after removing the old watcher", async () => {
			await mcpHub.waitUntilReady()
			const chokidar = (await import("chokidar")).default
			const oldWatcher = { close: vi.fn() }
			const replacementWatcher = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			vi.mocked(chokidar.watch).mockClear()
			vi.mocked(chokidar.watch).mockReturnValue(replacementWatcher as any)

			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock
			StdioClientTransport.mockImplementation(function () {
				return {
					start: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					stderr: { on: vi.fn() },
					onerror: null,
					onclose: null,
				}
			})

			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			const originalConfig = {
				type: "stdio",
				command: "node",
				args: ["old.js"],
				watchPaths: ["/old"],
			}
			const updatedConfig = {
				type: "stdio",
				command: "node",
				args: ["new.js"],
				watchPaths: ["/new"],
			}
			mcpHub.connections = [
				{
					type: "disconnected",
					server: {
						name: "watched-server",
						config: JSON.stringify(originalConfig),
						status: "disconnected",
						source: "global",
						errorHistory: [],
					},
					client: null,
					transport: null,
				},
			]
			;(mcpHub as any).fileWatchers.clear()
			;(mcpHub as any).fileWatchers.set("global:watched-server", [oldWatcher])

			await mcpHub.updateServerConnections({ "watched-server": updatedConfig }, "global")

			expect(oldWatcher.close).toHaveBeenCalledOnce()
			expect(replacementWatcher.close).not.toHaveBeenCalled()
			expect(chokidar.watch).toHaveBeenCalledOnce()
			expect((mcpHub as any).fileWatchers.get("global:watched-server")).toEqual([replacementWatcher])
		})

		it("should clean up file watchers when server is disabled", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default
			const mockWatcher = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			vi.mocked(chokidar.watch).mockReturnValue(mockWatcher as any)

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Create server with watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"watcher-test-server": {
							command: "node",
							args: ["test.js"],
							watchPaths: ["/path/to/watch"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify watcher was created
			expect(chokidar.watch).toHaveBeenCalledWith(["/path/to/watch"], expect.any(Object))

			// Now disable the server
			await mcpHub.toggleServerDisabled("watcher-test-server", true)

			// Verify watcher was closed
			expect(mockWatcher.close).toHaveBeenCalled()
		})

		it("should clean up all file watchers when server is deleted", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default
			const mockWatcher1 = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			const mockWatcher2 = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}

			// Return different watchers for different paths
			let watcherIndex = 0
			vi.mocked(chokidar.watch).mockImplementation(() => {
				return (watcherIndex++ === 0 ? mockWatcher1 : mockWatcher2) as any
			})

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Create server with multiple watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"multi-watcher-server": {
							command: "node",
							args: ["test.js", "build/index.js"], // This will create a watcher for build/index.js
							watchPaths: ["/path/to/watch1", "/path/to/watch2"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify watchers were created
			expect(chokidar.watch).toHaveBeenCalled()

			// Delete the connection (this should clean up all watchers)
			await mcpHub.deleteConnection("multi-watcher-server")

			// Verify all watchers were closed
			expect(mockWatcher1.close).toHaveBeenCalled()
			expect(mockWatcher2.close).toHaveBeenCalled()
		})

		it("should not create file watchers for disabled servers on initialization", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default

			// Create disabled server with watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-watcher-server": {
							command: "node",
							args: ["test.js"],
							watchPaths: ["/path/to/watch"],
							disabled: true,
						},
					},
				}),
			)

			vi.mocked(chokidar.watch).mockClear()

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify no watcher was created for disabled server
			expect(chokidar.watch).not.toHaveBeenCalled()
		})
	})

	describe("DisableReason enum usage", () => {
		it("should use MCP_DISABLED reason when MCP is globally disabled", async () => {
			// Mock provider with mcpEnabled: false
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"mcp-disabled-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "mcp-disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.status).toBe("disconnected")

			// The server should not be marked as disabled individually
			expect(connection?.server.disabled).toBeUndefined()
		})

		it("should use SERVER_DISABLED reason when server is individually disabled", async () => {
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"server-disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "server-disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.status).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)
		})

		it("should handle both disable reasons correctly", async () => {
			// First test with MCP globally disabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"both-reasons-server": {
							command: "node",
							args: ["test.js"],
							disabled: true, // Server is also individually disabled
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "both-reasons-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")

			// When MCP is globally disabled, it takes precedence
			// The server's individual disabled state should be preserved
			expect(connection?.server.disabled).toBe(true)
		})
	})

	describe("Null safety improvements", () => {
		it("should handle null client safely in disconnected connections", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"null-safety-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// The server should be created as a disconnected connection with null client/transport
			const connection = mcpHub.connections.find((conn) => conn.server.name === "null-safety-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")

			// Type guard to ensure it's a disconnected connection
			if (connection?.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
			}

			// Try to call tool on disconnected server
			await expect(mcpHub.callTool("null-safety-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: null-safety-server",
			)

			// Try to read resource on disconnected server
			await expect(mcpHub.readResource("null-safety-server", "test-uri")).rejects.toThrow(
				"No connection found for server: null-safety-server",
			)
		})

		it("should handle connection type checks safely", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"type-check-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Get the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "type-check-server")
			expect(connection).toBeDefined()

			// Safe type checking
			if (connection?.type === "connected") {
				expect(connection.client).toBeDefined()
				expect(connection.transport).toBeDefined()
			} else if (connection?.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
			}
		})

		it("should handle missing connections safely", async () => {
			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Try operations on non-existent server
			await expect(mcpHub.callTool("non-existent-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)

			await expect(mcpHub.readResource("non-existent-server", "test-uri")).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)
		})

		it("should handle connection deletion safely", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"delete-safety-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Delete the connection
			await mcpHub.deleteConnection("delete-safety-server")

			// Verify connection is removed
			const connection = mcpHub.connections.find((conn) => conn.server.name === "delete-safety-server")
			expect(connection).toBeUndefined()

			// Verify transport and client were closed
			expect(mockTransport.close).toHaveBeenCalled()
			expect(mockClient.close).toHaveBeenCalled()
		})
	})

	describe("toggleToolAlwaysAllow", () => {
		it("should add tool to always allow list when enabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: [],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection without alwaysAllow
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: { request: vi.fn().mockResolvedValue({ tools: [] }) } as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "new-tool", true)

			// Verify the config was updated correctly
			const writeCalls = vi.mocked(fs.writeFile).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].alwaysAllow)).toBe(true)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toContain("new-tool")
		})

		it("should remove tool from always allow list when disabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["existing-tool"],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					alwaysAllow: ["existing-tool"],
					source: "global",
				} as any,
				client: { request: vi.fn().mockResolvedValue({ tools: [] }) } as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "existing-tool", false)

			// Verify the config was updated correctly
			const writeCalls = vi.mocked(fs.writeFile).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].alwaysAllow)).toBe(true)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).not.toContain("existing-tool")
		})

		it("should initialize alwaysAllow if it does not exist", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					alwaysAllow: [],
					source: "global",
				} as any,
				client: { request: vi.fn().mockResolvedValue({ tools: [] }) } as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "new-tool", true)

			// Verify the config was updated with initialized alwaysAllow
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/mcp_settings.json"
			const writeCalls = vi.mocked(fs.writeFile).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toContain("new-tool")
		})

		it("should mark all tools as always allowed when wildcard is present", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["*"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "tool1", description: "Tool 1" },
							{ name: "tool2", description: "Tool 2" },
							{ name: "tool3", description: "Tool 3" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list to test wildcard matching
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// All tools should be marked as always allowed
			expect(tools.length).toBe(3)
			expect(tools[0].alwaysAllow).toBe(true)
			expect(tools[1].alwaysAllow).toBe(true)
			expect(tools[2].alwaysAllow).toBe(true)
		})

		it("should support both wildcard and specific tool names in alwaysAllow", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["*", "specific-tool"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "tool1", description: "Tool 1" },
							{ name: "specific-tool", description: "Specific Tool" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// All tools should be marked as always allowed due to wildcard
			expect(tools.length).toBe(2)
			expect(tools[0].alwaysAllow).toBe(true)
			expect(tools[1].alwaysAllow).toBe(true)
		})

		it("should preserve tool annotations while applying configured alwaysAllow entries", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["allowed-tool"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{
								name: "allowed-tool",
								description: "Allowed Tool",
								annotations: { readOnlyHint: true, destructiveHint: false },
							},
							{ name: "not-allowed-tool", description: "Not Allowed Tool" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// Only the specifically allowed tool should be marked as always allowed
			expect(tools.length).toBe(2)
			expect(tools[0].alwaysAllow).toBe(true) // allowed-tool
			expect(tools[1].alwaysAllow).toBe(false) // not-allowed-tool
			expect(tools[0].annotations).toEqual({ readOnlyHint: true, destructiveHint: false })
		})
	})

	describe("toggleToolEnabledForPrompt", () => {
		it("should add tool to disabledTools list when enabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabledTools: [],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: { request: vi.fn().mockResolvedValue({ tools: [] }) } as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "new-tool", false)

			// Verify the config was updated correctly
			const writeCalls = (fs.writeFile as Mock).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].enabledForPrompt)).toBe(false)
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toContain("new-tool")
		})

		it("should remove tool from disabledTools list when disabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabledTools: ["existing-tool"],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: { request: vi.fn().mockResolvedValue({ tools: [] }) } as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "existing-tool", true)

			// Verify the config was updated correctly
			const writeCalls = (fs.writeFile as Mock).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].enabledForPrompt)).toBe(false)
			expect(writtenConfig.mcpServers["test-server"].disabledTools).not.toContain("existing-tool")
		})

		it("should initialize disabledTools if it does not exist", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: { request: vi.fn().mockResolvedValue({ tools: [] }) } as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Call with false because of "true" is default value
			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "new-tool", false)

			// Verify the config was updated with initialized disabledTools
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/mcp_settings.json"
			const writeCalls = (fs.writeFile as Mock).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toContain("new-tool")
		})
	})

	describe("server disabled state", () => {
		it("should toggle server disabled state", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabled: false,
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					disabled: false,
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleServerDisabled("test-server", true)

			// Verify the config was updated correctly
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/mcp_settings.json"
			const writeCalls = vi.mocked(fs.writeFile).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers["test-server"].disabled).toBe(true)
		})

		it("should filter out disabled servers from getServers", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "enabled-server",
						config: "{}",
						status: "connected",
						disabled: false,
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "disconnected",
					server: {
						name: "disabled-server",
						config: "{}",
						status: "disconnected",
						disabled: true,
					},
					client: null,
					transport: null,
				} as DisconnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			expect(servers.length).toBe(1)
			expect(servers[0].name).toBe("enabled-server")
		})

		it("should deduplicate servers by name with project servers taking priority", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "shared-server",
						config: '{"source":"global"}',
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "connected",
					server: {
						name: "shared-server",
						config: '{"source":"project"}',
						status: "connected",
						disabled: false,
						source: "project",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "connected",
					server: {
						name: "unique-global-server",
						config: "{}",
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			// Should have 2 servers: deduplicated "shared-server" + "unique-global-server"
			expect(servers.length).toBe(2)

			// Find the shared-server - it should be the project version
			const sharedServer = servers.find((s) => s.name === "shared-server")
			expect(sharedServer).toBeDefined()
			expect(sharedServer!.source).toBe("project")
			expect(sharedServer!.config).toBe('{"source":"project"}')

			// The unique global server should also be present
			const uniqueServer = servers.find((s) => s.name === "unique-global-server")
			expect(uniqueServer).toBeDefined()
		})

		it("should keep global server when no project server with same name exists", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "global-only-server",
						config: "{}",
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			expect(servers.length).toBe(1)
			expect(servers[0].name).toBe("global-only-server")
			expect(servers[0].source).toBe("global")
		})

		it("should prevent calling tools on disabled servers", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// The server should be created as a disconnected connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)

			// Try to call tool on disabled server
			await expect(mcpHub.callTool("disabled-server", "some-tool", {})).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})

		it("should prevent reading resources from disabled servers", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// The server should be created as a disconnected connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)

			// Try to read resource from disabled server
			await expect(mcpHub.readResource("disabled-server", "some/uri")).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})
	})

	describe("callTool", () => {
		async function transportTimeoutConnection(): Promise<ConnectedMcpConnection> {
			const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
			const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const client = new Client({ name: "hook-fixture", version: "1.0.0" })
			client.request = vi.fn().mockResolvedValue({ content: [] })
			return {
				type: "connected",
				server: {
					name: "hook-server",
					config: JSON.stringify({ type: "stdio", command: "fixture", timeout: 1 }),
					status: "connected",
				},
				client,
				transport: new StdioClientTransport({ command: "fixture" }),
			}
		}

		it.each([
			["optional", true, true],
			["required", true, true],
			["optional", false, false],
			["forbidden", true, false],
			[undefined, true, false],
		] as const)(
			"negotiates task support %s with advertised capability %s",
			async (taskSupport, advertised, useTask) => {
				const connection = await transportTimeoutConnection()
				mcpHub.connections = [connection]
				connection.server.tools = [{ name: "scan", execution: { taskSupport } }]
				connection.client.getServerCapabilities = () =>
					advertised ? { tasks: { requests: { tools: { call: {} } } } } : {}
				const request = vi.mocked(connection.client.request)
				if (useTask) request.mockResolvedValueOnce({ task: { taskId: "job", status: "completed" } })
				expect(mcpHub.supportsToolTasks("hook-server", "scan")).toBe(useTask)
				await expect(mcpHub.callTool("hook-server", "scan", { value: 1 })).resolves.toEqual({ content: [] })
				expect(request.mock.calls.map(([message]) => message)).toEqual([
					{
						method: "tools/call",
						params: { name: "scan", arguments: { value: 1 }, ...(useTask && { task: {} }) },
					},
					...(useTask ? [{ method: "tasks/result", params: { taskId: "job" } }] : []),
				])
			},
		)

		it("refuses required task execution without the matching server capability", async () => {
			const connection = await transportTimeoutConnection()
			mcpHub.connections = [connection]
			connection.server.tools = [{ name: "scan", execution: { taskSupport: "required" } }]
			connection.client.getServerCapabilities = () => ({ tasks: { cancel: {} } })
			await expect(mcpHub.callTool("hook-server", "scan")).rejects.toThrow()
			expect(connection.client.request).not.toHaveBeenCalled()
		})

		it("permits an owned hook SDK watchdog while preserving ordinary configured deadlines", async () => {
			const connection = await transportTimeoutConnection()
			mcpHub.connections = [connection]
			await mcpHub.callTool("hook-server", "scan", {}, undefined, new AbortController().signal, {
				transportTimeoutMs: 2_147_483_647,
			})
			await mcpHub.callTool("hook-server", "scan", {})
			expect(vi.mocked(connection.client.request).mock.calls.map((call) => call[2]?.timeout)).toEqual([
				2_147_483_647, 1_000,
			])
		})

		it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
			"rejects an unsafe SDK timeout override %s before dispatch",
			async (transportTimeoutMs) => {
				const connection = await transportTimeoutConnection()
				mcpHub.connections = [connection]
				await expect(
					mcpHub.callTool("hook-server", "scan", {}, undefined, new AbortController().signal, {
						transportTimeoutMs,
					}),
				).rejects.toThrow("valid interval")
				expect(connection.client.request).not.toHaveBeenCalled()
			},
		)

		it("requires a cancellation owner for an SDK timeout override", async () => {
			const connection = await transportTimeoutConnection()
			mcpHub.connections = [connection]
			await expect(
				mcpHub.callTool("hook-server", "scan", {}, undefined, undefined, { transportTimeoutMs: 1_000 }),
			).rejects.toThrow("cancellation signal")
			expect(connection.client.request).not.toHaveBeenCalled()
		})

		it("should execute tool successfully", async () => {
			// Mock the connection with a minimal client implementation
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: {
					request: vi.fn().mockResolvedValue({ result: "success" }),
				} as any,
				transport: {
					start: vi.fn(),
					close: vi.fn(),
					stderr: { on: vi.fn() },
				} as any,
			}

			mcpHub.connections = [mockConnection]

			await mcpHub.callTool("test-server", "some-tool", {})

			// Verify the request was made with correct parameters
			expect(mockConnection.client!.request).toHaveBeenCalledWith(
				{
					method: "tools/call",
					params: {
						name: "some-tool",
						arguments: {},
					},
				},
				expect.any(Object),
				expect.objectContaining({ timeout: 60000 }), // Default 60 second timeout
			)
		})

		it("forwards an abort signal to the MCP SDK request options", async () => {
			const controller = new AbortController()
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: {
					request: vi.fn().mockResolvedValue({ content: [] }),
				} as any,
				transport: {} as any,
			}

			mcpHub.connections = [mockConnection]
			await mcpHub.callTool("test-server", "some-tool", {}, undefined, controller.signal)

			expect(mockConnection.client!.request).toHaveBeenCalledWith(
				expect.objectContaining({ method: "tools/call" }),
				expect.any(Object),
				expect.objectContaining({ timeout: 60000, signal: expect.any(AbortSignal) }),
			)
			const sdkSignal = vi.mocked(mockConnection.client.request).mock.calls[0][2]?.signal
			const reason = new Error("caller cancelled tool request")
			controller.abort(reason)
			expect(sdkSignal?.aborted).toBe(true)
			expect(sdkSignal?.reason).toBe(reason)
		})

		it("rejects before dispatch when an MCP tool signal is already aborted", async () => {
			const controller = new AbortController()
			const reason = new Error("tool cancelled before dispatch")
			controller.abort(reason)
			const request = vi.fn()
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: { request } as any,
				transport: {} as any,
			}

			mcpHub.connections = [mockConnection]
			await expect(mcpHub.callTool("test-server", "some-tool", {}, undefined, controller.signal)).rejects.toBe(
				reason,
			)
			expect(request).not.toHaveBeenCalled()
		})

		it("settles promptly when the MCP SDK ignores cancellation and absorbs late tool settlement", async () => {
			const controller = new AbortController()
			let signalFromRequest: AbortSignal | undefined
			let resolveRequest!: (value: { content: never[] }) => void
			const request = vi.fn((_request: unknown, _schema: unknown, options: { signal?: AbortSignal }) => {
				signalFromRequest = options.signal
				return new Promise<{ content: never[] }>((resolve) => {
					resolveRequest = resolve
				})
			})
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: { request } as any,
				transport: {} as any,
			}

			mcpHub.connections = [mockConnection]
			const running = mcpHub.callTool("test-server", "some-tool", {}, undefined, controller.signal)
			expect(signalFromRequest).toBeInstanceOf(AbortSignal)
			controller.abort(new Error("pending tool request cancelled"))
			expect(signalFromRequest?.aborted).toBe(true)

			await expect(running).rejects.toThrow("pending tool request cancelled")
			resolveRequest({ content: [] })
			await Promise.resolve()
		})

		it("should throw error if server not found", async () => {
			await expect(mcpHub.callTool("non-existent-server", "some-tool", {})).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)
		})

		describe("timeout configuration", () => {
			it("should validate timeout values", () => {
				// Test valid timeout values
				const validConfig = {
					type: "stdio",
					command: "test",
					timeout: 60,
				}
				expect(() => ServerConfigSchema.parse(validConfig)).not.toThrow()

				// Test invalid timeout values
				const invalidConfigs = [
					{ type: "stdio", command: "test", timeout: 0 }, // Too low
					{ type: "stdio", command: "test", timeout: 3601 }, // Too high
					{ type: "stdio", command: "test", timeout: -1 }, // Negative
				]

				invalidConfigs.forEach((config) => {
					expect(() => ServerConfigSchema.parse(config)).toThrow()
				})
			})

			it("should use default timeout of 60 seconds if not specified", async () => {
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({ type: "stdio", command: "test" }), // No timeout specified
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnection]
				await mcpHub.callTool("test-server", "test-tool")

				expect(mockConnection.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 60000 }), // 60 seconds in milliseconds
				)
			})

			it("should apply configured timeout to tool calls", async () => {
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({ type: "stdio", command: "test", timeout: 120 }), // 2 minutes
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnection]
				await mcpHub.callTool("test-server", "test-tool")

				expect(mockConnection.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 120000 }), // 120 seconds in milliseconds
				)
			})
		})

		describe("updateServerTimeout", () => {
			it("should update server timeout in settings file", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				// Mock reading initial config
				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				await mcpHub.updateServerTimeout("test-server", 120)

				// Verify the config was updated correctly
				// Find the write call with the normalized path
				const normalizedSettingsPath = "/mock/settings/path/mcp_settings.json"
				const writeCalls = vi.mocked(fs.writeFile).mock.calls

				// Find the write call with the normalized path
				const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
				const callToUse = writeCall || writeCalls[0]

				const writtenConfig = JSON.parse(callToUse[1] as string)
				expect(writtenConfig.mcpServers["test-server"].timeout).toBe(120)
			})

			it("should fallback to default timeout when config has invalid timeout", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				// Mock initial read
				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection before updating
				const mockConnectionInitial: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnectionInitial]

				await expect(mcpHub.updateServerTimeout("test-server", 3601)).rejects.toThrow()

				// Setup connection with invalid timeout
				const mockConnectionInvalid: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 3601, // Invalid timeout
						}),
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnectionInvalid]

				// Call tool - should use default timeout
				await mcpHub.callTool("test-server", "test-tool")

				// Verify default timeout was used
				expect(mockConnectionInvalid.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 60000 }), // Default 60 seconds
				)
			})

			it("should accept valid timeout values", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				// Test valid timeout values
				const validTimeouts = [1, 60, 3600]
				for (const timeout of validTimeouts) {
					await mcpHub.updateServerTimeout("test-server", timeout)
					expect(fs.writeFile).toHaveBeenCalled()
					vi.clearAllMocks() // Reset for next iteration
					;(fs.readFile as any).mockResolvedValueOnce(JSON.stringify(mockConfig))
				}
			})

			it("should notify webview after updating timeout", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				await mcpHub.updateServerTimeout("test-server", 120)

				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
					expect.objectContaining({
						type: "mcpServers",
					}),
				)
			})
		})
	})

	describe("resource listing", () => {
		it("passes a resource cursor and cancellation signal through the existing MCP client", async () => {
			const controller = new AbortController()
			const request = vi.fn().mockResolvedValue({ resources: [], nextCursor: "page-3" })
			mcpHub.connections = [
				{
					type: "connected",
					server: { name: "test-server", config: "{}", status: "connected" },
					client: { request } as any,
					transport: {} as any,
				},
			]
			expect(await mcpHub.listResources("test-server", "page-2", undefined, controller.signal)).toEqual({
				resources: [],
				nextCursor: "page-3",
			})
			expect(request).toHaveBeenCalledWith(
				{ method: "resources/list", params: { cursor: "page-2" } },
				expect.any(Object),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
			const sdkSignal = request.mock.calls[0][2].signal as AbortSignal
			controller.abort()
			expect(sdkSignal.aborted).toBe(true)
		})

		it("lists templates and refuses a disabled server", async () => {
			const request = vi.fn().mockResolvedValue({ resourceTemplates: [] })
			mcpHub.connections = [
				{
					type: "connected",
					server: { name: "test-server", config: "{}", status: "connected" },
					client: { request } as any,
					transport: {} as any,
				},
			]
			await mcpHub.listResourceTemplates("test-server")
			expect(request).toHaveBeenCalledWith(
				{ method: "resources/templates/list" },
				expect.any(Object),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
			mcpHub.connections[0].server.disabled = true
			await expect(mcpHub.listResourceTemplates("test-server")).rejects.toThrow("No enabled connection")
			expect(request).toHaveBeenCalledTimes(1)
		})
	})

	describe("readResource", () => {
		it("forwards an abort signal to resource request options", async () => {
			const controller = new AbortController()
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: {
					request: vi.fn().mockResolvedValue({ contents: [] }),
				} as any,
				transport: {} as any,
			}

			mcpHub.connections = [mockConnection]
			await mcpHub.readResource("test-server", "file:///report.txt", undefined, controller.signal)

			expect(mockConnection.client!.request).toHaveBeenCalledWith(
				expect.objectContaining({ method: "resources/read" }),
				expect.any(Object),
				{ signal: expect.any(AbortSignal) },
			)
			const sdkSignal = vi.mocked(mockConnection.client.request).mock.calls[0][2]?.signal
			const reason = new Error("caller cancelled resource request")
			controller.abort(reason)
			expect(sdkSignal?.aborted).toBe(true)
			expect(sdkSignal?.reason).toBe(reason)
		})

		it("rejects before dispatch when a resource signal is already aborted", async () => {
			const controller = new AbortController()
			const reason = new Error("resource cancelled before dispatch")
			controller.abort(reason)
			const request = vi.fn()
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: { request } as any,
				transport: {} as any,
			}

			mcpHub.connections = [mockConnection]
			await expect(
				mcpHub.readResource("test-server", "file:///report.txt", undefined, controller.signal),
			).rejects.toBe(reason)
			expect(request).not.toHaveBeenCalled()
		})

		it("settles promptly when the MCP SDK ignores cancellation and absorbs late resource settlement", async () => {
			const controller = new AbortController()
			let signalFromRequest: AbortSignal | undefined
			let resolveRequest!: (value: { contents: never[] }) => void
			const request = vi.fn((_request: unknown, _schema: unknown, options: { signal?: AbortSignal }) => {
				signalFromRequest = options.signal
				return new Promise<{ contents: never[] }>((resolve) => {
					resolveRequest = resolve
				})
			})
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: { request } as any,
				transport: {} as any,
			}

			mcpHub.connections = [mockConnection]
			const running = mcpHub.readResource("test-server", "file:///report.txt", undefined, controller.signal)
			expect(signalFromRequest).toBeInstanceOf(AbortSignal)
			controller.abort(new Error("pending resource request cancelled"))
			expect(signalFromRequest?.aborted).toBe(true)

			await expect(running).rejects.toThrow("pending resource request cancelled")
			resolveRequest({ contents: [] })
			await Promise.resolve()
		})
	})

	describe.each(["callTool", "readResource"] as const)("%s connection lifecycle", (method) => {
		type Response = Awaited<ReturnType<McpHubType[typeof method]>>
		const response: Response = method === "callTool" ? { content: [] } : { contents: [] }

		beforeEach(async () => {
			await mcpHub.waitUntilReady()
		})

		function fixture() {
			let resolveRequest!: (value: Response) => void
			let rejectRequest!: (reason: Error) => void
			let finishClose!: () => void
			let sdkSignal: AbortSignal | undefined
			const requestPromise = new Promise<Response>((resolve, reject) => {
				resolveRequest = resolve
				rejectRequest = reject
			})
			const closePromise = new Promise<void>((resolve) => {
				finishClose = resolve
			})
			const request = vi.fn((_request: unknown, _schema: unknown, options?: { signal?: AbortSignal }) => {
				sdkSignal = options?.signal
				return requestPromise
			})
			const connection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({ type: "stdio", command: "node" }),
					status: "connected",
					source: "global",
				},
				client: { request, close: vi.fn() } as unknown as ConnectedMcpConnection["client"],
				transport: { close: vi.fn(() => closePromise) } as unknown as ConnectedMcpConnection["transport"],
			}
			mcpHub.connections = [connection]
			const dispatch = (signal?: AbortSignal) =>
				method === "callTool"
					? mcpHub.callTool("test-server", "some-tool", {}, "global", signal)
					: mcpHub.readResource("test-server", "file:///report.txt", "global", signal)
			return {
				connection,
				request,
				resolveRequest,
				rejectRequest,
				finishClose,
				dispatch,
				signal: () => sdkSignal,
			}
		}

		it.each([
			{ lifecycle: "deleteConnection", settlement: "resolve" },
			{ lifecycle: "deleteConnection", settlement: "reject" },
			{ lifecycle: "dispose", settlement: "resolve" },
			{ lifecycle: "dispose", settlement: "reject" },
		] as const)(
			"rejects before $lifecycle teardown finishes and absorbs late $settlement",
			async ({ lifecycle, settlement }) => {
				const run = fixture()
				const caller = lifecycle === "dispose" ? new AbortController() : undefined
				const running = run.dispatch(caller?.signal)
				const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" })
				const teardown =
					lifecycle === "dispose" ? mcpHub.dispose() : mcpHub.deleteConnection("test-server", "global")
				try {
					expect(run.request).toHaveBeenCalledOnce()
					expect(run.signal()).toBeInstanceOf(AbortSignal)
					expect(run.signal()?.aborted).toBe(true)
					expect(caller?.signal.aborted ?? false).toBe(false)
					await rejected

					if (settlement === "resolve") run.resolveRequest(response)
					else run.rejectRequest(new Error("late SDK request failure"))
					await expect(running).rejects.toBe(run.signal()?.reason)
					expect(mcpHub.connections).toHaveLength(0)
				} finally {
					run.resolveRequest(response)
					run.finishClose()
					await teardown
					await running.catch(() => {})
					await rejected.catch(() => {})
				}
			},
		)

		it.each(["removed", "disabled", "disconnected"] as const)(
			"rejects a completed response if its captured connection was %s before publication",
			async (change) => {
				const run = fixture()
				const running = run.dispatch()
				try {
					if (change === "removed") mcpHub.connections = []
					else if (change === "disabled") run.connection.server.disabled = true
					else run.connection.server.status = "disconnected"
					run.resolveRequest(response)

					await expect(running).rejects.toMatchObject({ name: "AbortError" })
					expect(run.request).toHaveBeenCalledOnce()
				} finally {
					run.resolveRequest(response)
					run.finishClose()
					await running.catch(() => {})
				}
			},
		)
	})

	describe("MCP global enable/disable", () => {
		beforeEach(() => {
			// Clear all mocks before each test
			vi.clearAllMocks()
		})

		it("should disconnect all servers when MCP is toggled from enabled to disabled", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Start with MCP enabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: true })

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"toggle-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub and let it initialize with MCP enabled
			const mcpHub = new McpHub(mockProvider as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify server is connected
			const connectedServer = mcpHub.connections.find((conn) => conn.server.name === "toggle-test-server")
			expect(connectedServer).toBeDefined()
			expect(connectedServer!.server.status).toBe("connected")
			expect(connectedServer!.client).toBeDefined()
			expect(connectedServer!.transport).toBeDefined()

			// Now simulate toggling MCP to disabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			// Manually trigger what would happen when MCP is disabled
			// (normally this would be triggered by the webview message handler)
			const existingConnections = [...mcpHub.connections]
			for (const conn of existingConnections) {
				await mcpHub.deleteConnection(conn.server.name, conn.server.source)
			}
			await mcpHub.refreshAllConnections()

			// Verify server is now tracked but disconnected
			const disconnectedServer = mcpHub.connections.find((conn) => conn.server.name === "toggle-test-server")
			expect(disconnectedServer).toBeDefined()
			expect(disconnectedServer!.server.status).toBe("disconnected")
			expect(disconnectedServer!.client).toBeNull()
			expect(disconnectedServer!.transport).toBeNull()

			// Verify close was called on the original client and transport
			expect(mockClient.close).toHaveBeenCalled()
			expect(mockTransport.close).toHaveBeenCalled()
		})

		it("should not connect to servers when MCP is globally disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read with a different server name to avoid conflicts
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create a new McpHub instance with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as AlphaProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the disabled-test-server
			const disabledServer = mcpHub.connections.find((conn) => conn.server.name === "disabled-test-server")

			// Verify that the server is tracked but not connected
			expect(disabledServer).toBeDefined()
			expect(disabledServer!.server.status).toBe("disconnected")
			expect(disabledServer!.client).toBeNull()
			expect(disabledServer!.transport).toBeNull()
		})

		it("should connect to servers when MCP is globally enabled", async () => {
			// Clear all mocks
			vi.clearAllMocks()

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as import("vitest").Mock

			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Mock provider with mcpEnabled: true
			const enabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
				context: mockProvider.context,
			}

			// Mock the config file read with a different server name
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"enabled-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create a new McpHub instance with enabled MCP
			const mcpHub = new McpHub(enabledMockProvider as unknown as AlphaProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the enabled-test-server
			const enabledServer = mcpHub.connections.find((conn) => conn.server.name === "enabled-test-server")

			// Verify that the server is connected
			expect(enabledServer).toBeDefined()
			expect(enabledServer!.server.status).toBe("connected")
			expect(enabledServer!.client).toBeDefined()
			expect(enabledServer!.transport).toBeDefined()

			// Verify StdioClientTransport was called
			expect(StdioClientTransport).toHaveBeenCalled()
		})

		it("should handle refreshAllConnections when MCP is disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"refresh-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as AlphaProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Clear previous calls
			vi.clearAllMocks()

			// Call refreshAllConnections
			await mcpHub.refreshAllConnections()

			// Verify that servers are tracked but not connected
			const server = mcpHub.connections.find((conn) => conn.server.name === "refresh-test-server")
			expect(server).toBeDefined()
			expect(server!.server.status).toBe("disconnected")
			expect(server!.client).toBeNull()
			expect(server!.transport).toBeNull()

			// Verify postMessageToWebview was called to update the UI
			expect(disabledMockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "mcpServers",
				}),
			)
		})

		it("should skip restarting connection when MCP is disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"restart-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as AlphaProvider)
			await mcpHub.waitUntilReady()

			// Try to restart a connection
			await mcpHub.restartConnection("restart-test-server")

			// Verify that the server remains disconnected
			const server = mcpHub.connections.find((conn) => conn.server.name === "restart-test-server")
			expect(server).toBeDefined()
			expect(server!.server.status).toBe("disconnected")
			expect(server!.client).toBeNull()
			expect(server!.transport).toBeNull()
		})
	})

	describe("Windows command wrapping", () => {
		let StdioClientTransport: import("vitest").Mock
		let Client: import("vitest").Mock

		beforeEach(async () => {
			// Reset mocks
			vi.clearAllMocks()

			// Get references to the mocked constructors
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			StdioClientTransport = stdioModule.StdioClientTransport as import("vitest").Mock
			Client = clientModule.Client as import("vitest").Mock

			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})
		})

		it("should wrap commands with cmd.exe on Windows", async () => {
			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that cmd.exe wrapping is applied
				expect(config.command).toBe("cmd.exe")
				expect(config.args).toEqual([
					"/c",
					"npx",
					"-y",
					"@modelcontextprotocol/server-filesystem",
					"/test/path",
				])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called with wrapped command
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
				}),
			)
		})

		it("should not wrap commands on non-Windows platforms", async () => {
			// Mock non-Windows platform
			Object.defineProperty(process, "platform", {
				value: "darwin",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that no cmd.exe wrapping is applied
				expect(config.command).toBe("npx")
				expect(config.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/test/path"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called without wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "npx",
					args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
				}),
			)
		})

		it("should not double-wrap commands that are already cmd.exe", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that cmd.exe is not double-wrapped
				expect(config.command).toBe("cmd.exe")
				expect(config.args).toEqual(["/c", "echo", "test"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Mock the config file read with cmd.exe already as command
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-cmd-server": {
							command: "cmd.exe",
							args: ["/c", "echo", "test"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called without double-wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "echo", "test"],
				}),
			)
		})

		it("should handle npx.ps1 scenario from node version managers", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport to simulate the ENOENT error without wrapping
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			let callCount = 0
			StdioClientTransport.mockImplementation(function (config: any) {
				callCount++
				// First call would fail with ENOENT if not wrapped
				// Second call should be wrapped with cmd.exe
				if (callCount === 1) {
					// This simulates what would happen without wrapping
					expect(config.command).toBe("cmd.exe")
					expect(config.args[0]).toBe("/c")
					expect(config.args[1]).toBe("npx")
				}
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Mock the config file read - simulating fnm/nvm-windows scenario
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-fnm-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-example"],
							env: {
								// Simulate fnm environment
								FNM_DIR: "C:\\Users\\test\\.fnm",
								FNM_NODE_DIST_MIRROR: "https://nodejs.org/dist",
								FNM_ARCH: "x64",
							},
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify that the command was wrapped with cmd.exe
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "npx", "-y", "@modelcontextprotocol/server-example"],
					env: expect.objectContaining({
						FNM_DIR: "C:\\Users\\test\\.fnm",
						FNM_NODE_DIST_MIRROR: "https://nodejs.org/dist",
						FNM_ARCH: "x64",
					}),
				}),
			)
		})

		it("should handle case-insensitive cmd command check", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that CMD (uppercase) is not double-wrapped
				expect(config.command).toBe("CMD")
				expect(config.args).toEqual(["/c", "echo", "test"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as AlphaProvider)

			// Mock the config file read with CMD (uppercase) as command
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-cmd-uppercase-server": {
							command: "CMD",
							args: ["/c", "echo", "test"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called without double-wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "CMD",
					args: ["/c", "echo", "test"],
				}),
			)
		})
	})
})
