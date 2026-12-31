import * as path from "path"
import * as vscode from "vscode"

import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import {
	ListResourcesResultSchema,
	ListResourceTemplatesResultSchema,
	ListToolsResultSchema,
	ResourceListChangedNotificationSchema,
	ToolListChangedNotificationSchema,
	type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js"

import type { Task } from "../../../core/task/Task"
import { listMcpResourcesTool, listMcpResourceTemplatesTool } from "../../../core/tools/McpResourceTools"
import type { AlphaProvider } from "../../../core/webview/AlphaProvider"
import { GlobalFileNames } from "../../../shared/globalFileNames"
import { fileExistsAtPath } from "../../../utils/fs"
import { McpHub, ServerConfigSchema, type ConnectedMcpConnection } from "../McpHub"
import { McpServerManager } from "../McpServerManager"
import { MAX_MCP_PAGINATION_CURSOR_BYTES } from "../pagination"

type CatalogMethod = "tools/list" | "resources/list" | "resources/templates/list"
type CatalogRequest = { method: CatalogMethod; params?: { cursor: string } }
type CatalogResult = {
	content?: []
	tools?: { name: string; inputSchema: { type: "object" } }[]
	resources?: { name: string; uri: string }[]
	resourceTemplates?: { name: string; uriTemplate: string }[]
	nextCursor?: string
}
type RequestOptions = { signal?: AbortSignal; timeout?: number }
type TestConfig = {
	type: "stdio"
	command: string
	args: string[]
	disabled?: boolean
	alwaysAllow?: string[]
	disabledTools?: string[]
	timeout?: number
}
type MockClient = ReturnType<typeof createClient>
type MockTransport = {
	start: import("vitest").Mock
	close: import("vitest").Mock
	stderr: { on: import("vitest").Mock }
	onerror?: (error: Error) => void | Promise<void>
	onclose?: () => void | Promise<void>
}

const mocks = vi.hoisted(() => ({
	files: new Map<string, string>(),
	clients: [] as MockClient[],
	transports: [] as MockTransport[],
	transportStarts: [] as import("vitest").Mock[],
	readFile: vi.fn(),
	writeFile: vi.fn(),
	injectVariables: vi.fn(),
	getState: vi.fn(),
	writeQueues: new Map<string, Promise<void>>(),
	writeQueued: vi.fn(),
	beforeWrite: undefined as ((filePath: string, data: unknown) => Promise<void>) | undefined,
}))

vi.mock("fs/promises", () => ({
	readFile: mocks.readFile,
	writeFile: mocks.writeFile,
	access: vi.fn().mockResolvedValue(undefined),
	mkdir: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("../../../core/webview/AlphaProvider", () => ({ AlphaProvider: class {} }))
vi.mock("../../../utils/fs", () => ({ fileExistsAtPath: vi.fn().mockResolvedValue(true) }))
vi.mock("../../../utils/config", () => ({ injectVariables: mocks.injectVariables }))
vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi.fn(
		async (filePath: string, data: unknown, options?: { prepareData?: () => unknown | Promise<unknown> }) => {
			const key = path.resolve(filePath)
			mocks.writeQueued(key)
			const previous = mocks.writeQueues.get(key) ?? Promise.resolve()
			const writing = previous
				.catch(() => undefined)
				.then(async () => {
					const prepared = options?.prepareData ? await options.prepareData() : data
					await mocks.beforeWrite?.(key, prepared)
					mocks.files.set(key, JSON.stringify(prepared))
				})
			mocks.writeQueues.set(key, writing)
			try {
				await writing
			} finally {
				if (mocks.writeQueues.get(key) === writing) mocks.writeQueues.delete(key)
			}
		},
	),
}))
vi.mock("../../../i18n", () => ({ t: (key: string) => key }))
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: vi.fn().mockImplementation(function () {
		const client = mocks.clients.shift()
		if (!client) throw new Error("No MCP client fixture queued")
		return client
	}),
}))
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: vi.fn().mockImplementation(function () {
		const transport: MockTransport = {
			start: mocks.transportStarts.shift() ?? vi.fn().mockResolvedValue(undefined),
			close: vi.fn().mockResolvedValue(undefined),
			stderr: { on: vi.fn() },
		}
		mocks.transports.push(transport)
		return transport
	}),
	getDefaultEnvironment: vi.fn().mockReturnValue({}),
}))
vi.mock("vscode", () => ({
	workspace: {
		workspaceFolders: [],
		onDidChangeWorkspaceFolders: vi.fn().mockReturnValue({ dispose: vi.fn() }),
	},
	window: {
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
	},
}))

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void
	let reject!: (reason?: unknown) => void
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise
		reject = rejectPromise
	})
	return { promise, resolve, reject }
}

function catalogPage(method: CatalogMethod, name: string, nextCursor?: string): CatalogResult {
	const cursor = nextCursor === undefined ? {} : { nextCursor }
	switch (method) {
		case "tools/list":
			return { tools: [{ name, inputSchema: { type: "object" } }], ...cursor }
		case "resources/list":
			return { resources: [{ name, uri: `fixture://${name}` }], ...cursor }
		case "resources/templates/list":
			return { resourceTemplates: [{ name, uriTemplate: `fixture://${name}/{id}` }], ...cursor }
	}
}

function createClient(label = "old") {
	const client = {
		onclose: undefined as (() => void | Promise<void>) | undefined,
		onerror: undefined as ((error: Error) => void | Promise<void>) | undefined,
		connect: vi.fn<(transport: unknown, options?: RequestOptions) => Promise<void>>().mockResolvedValue(undefined),
		close: vi.fn().mockResolvedValue(undefined),
		getInstructions: vi.fn().mockReturnValue("fixture instructions"),
		getServerCapabilities: vi
			.fn<() => ServerCapabilities | undefined>()
			.mockReturnValue({ tools: {}, resources: {} }),
		setNotificationHandler: vi.fn<(schema: unknown, handler: () => void | Promise<void>) => void>(),
		request: vi.fn<(request: CatalogRequest, schema?: unknown, options?: RequestOptions) => Promise<CatalogResult>>(
			async ({ method }) => catalogPage(method, label),
		),
	}
	client.connect.mockImplementation(async (transport) => {
		// Protocol.connect chains preexisting transport callbacks before its client callbacks.
		const ownedTransport = transport as MockTransport
		const onClose = ownedTransport.onclose
		const onError = ownedTransport.onerror
		ownedTransport.onclose = () => {
			onClose?.()
			return client.onclose?.()
		}
		ownedTransport.onerror = (error) => {
			onError?.(error)
			return client.onerror?.(error)
		}
	})
	return client
}

const config: TestConfig = { type: "stdio", command: "node", args: ["fixture.js"] }
const workspacePath = path.resolve("mcp-pagination-workspace")
const siblingWorkspacePath = path.resolve("mcp-pagination-sibling")
const settingsPath = path.resolve("mcp-pagination-settings", GlobalFileNames.mcpSettings)
const projectSettingsPath = path.join(workspacePath, ".alpha", "mcp.json")
const siblingSettingsPath = path.join(siblingWorkspacePath, ".alpha", "mcp.json")
const methods: CatalogMethod[] = ["tools/list", "resources/list", "resources/templates/list"]

function writeSettings(source: "global" | "project", serverConfig: TestConfig) {
	mocks.files.set(
		source === "global" ? settingsPath : projectSettingsPath,
		JSON.stringify({
			mcpServers: { shared: serverConfig },
		}),
	)
}

function connectionFor(hub: McpHub, source: "global" | "project" = "global"): ConnectedMcpConnection {
	const connection = hub.connections.find((entry) => entry.server.name === "shared" && entry.server.source === source)
	if (!connection || connection.type !== "connected") throw new Error(`No ${source} fixture connection`)
	return connection
}

function notificationHandler(client: MockClient, schema: unknown) {
	const registration = client.setNotificationHandler.mock.calls.find(([registered]) => registered === schema)
	if (!registration) throw new Error("Expected catalog change notification handler")
	return registration[1]
}

describe("McpHub complete paginated catalogs", () => {
	let hub: McpHub
	let provider: AlphaProvider
	let publications: unknown[]

	beforeEach(async () => {
		vi.clearAllMocks()
		Object.assign(vscode.workspace, {
			workspaceFolders: [siblingWorkspacePath, workspacePath].map((fsPath) => ({
				uri: { scheme: "file", fsPath },
			})),
		})
		mocks.clients.length = 0
		mocks.transports.length = 0
		mocks.transportStarts.length = 0
		mocks.files.clear()
		mocks.writeQueues.clear()
		mocks.beforeWrite = undefined
		mocks.writeQueued.mockReset()
		mocks.injectVariables.mockReset().mockImplementation(async (config: unknown) => config)
		mocks.getState.mockReset().mockResolvedValue({ mcpEnabled: true })
		mocks.files.set(settingsPath, JSON.stringify({ mcpServers: {} }))
		mocks.files.set(projectSettingsPath, JSON.stringify({ mcpServers: {} }))
		mocks.readFile.mockImplementation(async (filePath: string) => {
			const content = mocks.files.get(path.resolve(filePath))
			if (content === undefined) throw new Error(`Unexpected configuration path: ${filePath}`)
			return content
		})
		publications = []
		provider = {
			cwd: workspacePath,
			ensureSettingsDirectoryExists: vi.fn().mockResolvedValue(path.dirname(settingsPath)),
			ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue(path.dirname(settingsPath)),
			getState: mocks.getState,
			postMessageToWebview: vi.fn(async (message: unknown) => {
				publications.push(structuredClone(message))
			}),
			context: {
				extension: { packageJSON: { version: "1.0.0" } },
				globalState: { update: vi.fn().mockResolvedValue(undefined) },
			},
		} as unknown as AlphaProvider
		hub = new McpHub(provider)
		await hub.waitUntilReady()
		publications.length = 0
	})

	afterEach(async () => {
		await McpServerManager.cleanup(provider.context)
		await hub.dispose()
		vi.useRealTimers()
	})

	async function connect(client = createClient(), source: "global" | "project" = "global", options = config) {
		writeSettings(source, options)
		mocks.clients.push(client)
		await hub.updateServerConnections({ shared: options }, source)
		return connectionFor(hub, source)
	}

	describe("SSE connections", () => {
		beforeEach(() => {
			vi.stubGlobal("EventSource", globalThis.EventSource)
		})
		afterEach(() => {
			vi.unstubAllGlobals()
		})

		it.each([undefined, "text/event-stream, application/json;q=0.5"])(
			"preserves SDK and configured headers for Accept %s",
			async (accept) => {
				const headers: Record<string, string> = { "X-Fixture": "configured" }
				if (accept) headers.Accept = accept
				const remote = { type: "sse", url: "https://fixture.invalid/events", headers }
				const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
					const headers = new Headers(init?.headers)
					if (headers.get("accept") !== (accept ?? "text/event-stream"))
						return new Response(null, { status: 406 })
					if (headers.get("x-fixture") !== "configured") return new Response(null, { status: 400 })
					const stream = new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("event: endpoint\ndata: /messages\n\n"))
						},
					})
					return new Response(stream, { headers: { "Content-Type": "text/event-stream" } })
				})
				try {
					const client = createClient()
					client.connect.mockImplementation(async (transport) => {
						if (!(transport instanceof SSEClientTransport))
							throw new Error("Expected an SSE client transport")
						await transport.start()
					})
					mocks.clients.push(client)
					mocks.files.set(settingsPath, JSON.stringify({ mcpServers: { shared: remote } }))
					await hub.updateServerConnections({ shared: remote })
					expect(fetch).toHaveBeenCalledOnce()
					expect(connectionFor(hub).server.status).toBe("connected")
				} finally {
					fetch.mockRestore()
				}
			},
		)

		it("restarts a saved URL-only server using the same SSE transport inferred at startup", async () => {
			const saved = JSON.stringify({ mcpServers: { shared: { url: "https://fixture.invalid/events" } } })
			mocks.files.set(settingsPath, saved)
			const original = createClient()
			const replacement = createClient()
			mocks.clients.push(original, replacement)
			await hub["initializeGlobalMcpServers"]()
			expect(connectionFor(hub).transport).toBeInstanceOf(SSEClientTransport)
			await hub.restartConnection("shared", "global")
			expect(connectionFor(hub).client).toBe(replacement)
			expect(connectionFor(hub).transport).toBeInstanceOf(SSEClientTransport)
			expect(mocks.files.get(settingsPath)).toBe(saved)
			await hub.toggleServerDisabled("shared", true, "global")
			expect(hub.getAllServers()[0].disabled).toBe(true)
			const enabled = createClient()
			mocks.clients.push(enabled)
			await hub.toggleServerDisabled("shared", false, "global")
			expect(connectionFor(hub).client).toBe(enabled)
		})
	})

	it("launches and replaces project servers using the workspace that supplied identical settings", async () => {
		const projectConfig = { ...config, args: ["${workspaceFolder}/fixture.js"] }
		writeSettings("project", projectConfig)
		mocks.files.set(siblingSettingsPath, mocks.files.get(projectSettingsPath)!)
		mocks.clients.push(createClient())
		await hub["initializeProjectMcpServers"]()
		const original = connectionFor(hub, "project")
		expect(original.server.projectPath).toBe(workspacePath)
		expect(StdioClientTransport).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: workspacePath }))
		expect(mocks.injectVariables).toHaveBeenLastCalledWith(
			expect.objectContaining({ args: projectConfig.args }),
			expect.objectContaining({ workspaceFolder: workspacePath }),
		)

		Object.assign(provider, { cwd: siblingWorkspacePath })
		const replacement = createClient("sibling")
		mocks.clients.push(replacement)
		await hub["initializeProjectMcpServers"]()
		expect(connectionFor(hub, "project").client).toBe(replacement)
		expect(connectionFor(hub, "project").server.projectPath).toBe(siblingWorkspacePath)
		expect(StdioClientTransport).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: siblingWorkspacePath }))
	})

	it("skips project configuration reads when its workspace is unavailable", async () => {
		Object.assign(vscode.workspace, { workspaceFolders: undefined })
		mocks.readFile.mockClear()
		await hub["initializeProjectMcpServers"]()
		expect(mocks.readFile).not.toHaveBeenCalled()
	})

	it("deletes only the captured project configuration after a same-name replacement", async () => {
		const original = await connect(createClient(), "project")
		const siblingConfig = JSON.stringify({ mcpServers: { shared: config } })
		mocks.files.set(siblingSettingsPath, siblingConfig)
		const writeStarted = deferred<void>()
		const finishWrite = deferred<void>()
		mocks.beforeWrite = async () => {
			writeStarted.resolve()
			await finishWrite.promise
		}
		const deleting = hub.deleteServer("shared", "project")
		await writeStarted.promise
		try {
			Object.assign(provider, { cwd: siblingWorkspacePath })
			mocks.clients.push(createClient("sibling"))
			await hub["initializeProjectMcpServers"]()
			expect(connectionFor(hub, "project")).not.toBe(original)
		} finally {
			finishWrite.resolve()
		}
		await deleting
		expect(JSON.parse(mocks.files.get(projectSettingsPath)!).mcpServers).toEqual({})
		expect(mocks.files.get(siblingSettingsPath)).toBe(siblingConfig)
		expect(connectionFor(hub, "project").server.projectPath).toBe(siblingWorkspacePath)
	})

	it("joins a concurrent refresh and completes once its connections are ready", async () => {
		const existing = await connect()
		const closing = deferred<void>()
		const released = deferred<void>()
		vi.mocked(existing.transport.close).mockImplementationOnce(async () => {
			closing.resolve()
			await released.promise
		})
		const replacement = createClient("refreshed")
		mocks.clients.push(replacement)
		vi.useFakeTimers()
		const first = hub.refreshAllConnections()
		const second = hub.refreshAllConnections()
		let settled = false
		const refreshed = Promise.all([first, second]).then(() => {
			settled = true
		})
		try {
			await closing.promise
			await vi.advanceTimersByTimeAsync(0)
			expect(replacement.connect).not.toHaveBeenCalled()
			expect(settled).toBe(false)
			released.resolve()
			await vi.advanceTimersByTimeAsync(0)
			expect(settled).toBe(true)
			expect(replacement.connect).toHaveBeenCalledOnce()
			expect(connectionFor(hub).client).toBe(replacement)
		} finally {
			released.resolve()
			await vi.runAllTimersAsync()
			await refreshed
		}
	})

	it("keeps a full refresh pending while a project server is connecting", async () => {
		const global = await connect()
		const connecting = deferred<void>()
		const releaseConnection = deferred<void>()
		const project = createClient("project")
		project.connect.mockImplementationOnce(async () => {
			connecting.resolve()
			await releaseConnection.promise
		})
		const refreshedGlobal = createClient("refreshed-global")
		const refreshedProject = createClient("refreshed-project")
		mocks.clients.push(project, refreshedGlobal, refreshedProject)
		writeSettings("project", config)
		const reconciling = hub.updateServerConnections({ shared: config }, "project")
		await connecting.promise
		const refresh = hub.refreshAllConnections()
		const concurrent = hub.refreshAllConnections()
		try {
			expect(global.transport.close).not.toHaveBeenCalled()
		} finally {
			releaseConnection.resolve()
			await Promise.all([reconciling, refresh, concurrent])
		}
		expect(global.transport.close).toHaveBeenCalledOnce()
		expect(refreshedGlobal.connect).toHaveBeenCalledOnce()
		expect(refreshedProject.connect).toHaveBeenCalledOnce()
		expect(connectionFor(hub).client).toBe(refreshedGlobal)
		expect(connectionFor(hub, "project").client).toBe(refreshedProject)
	})

	it("reports a busy refresh if new connection work is still active after the initial wait", async () => {
		const projectStarted = deferred<void>()
		const globalStarted = deferred<void>()
		const releaseProject = deferred<void>()
		const releaseGlobal = deferred<void>()
		const project = createClient("project")
		const global = createClient("global")
		project.connect.mockImplementationOnce(() => {
			projectStarted.resolve()
			return releaseProject.promise
		})
		global.connect.mockImplementationOnce(() => {
			globalStarted.resolve()
			return releaseGlobal.promise
		})
		mocks.clients.push(project, global)
		vi.useFakeTimers()
		const projectUpdate = hub.updateServerConnections({ shared: config }, "project")
		await projectStarted.promise
		const refresh = hub.refreshAllConnections()
		const globalUpdate = hub.updateServerConnections({ shared: config }, "global")
		try {
			await globalStarted.promise
			releaseProject.resolve()
			await vi.advanceTimersByTimeAsync(0)
			expect(vscode.window.showInformationMessage).toHaveBeenCalledExactlyOnceWith("mcp:info.already_refreshing")
			expect(connectionFor(hub, "project").client).toBe(project)
		} finally {
			releaseProject.resolve()
			releaseGlobal.resolve()
			await Promise.all([projectUpdate, globalUpdate, refresh])
		}
	})

	it.each(["disable", "revoke grant"])(
		"applies a later server's %s before waiting for an earlier handshake",
		async (change) => {
			const original = createClient("write")
			const { server } = await connect(original, "global", { ...config, alwaysAllow: ["write"] })
			expect(server.tools?.[0].alwaysAllow).toBe(true)
			original.request.mockClear()
			const connecting = deferred<void>()
			const release = deferred<void>()
			const slow = createClient()
			slow.connect.mockImplementationOnce(() => {
				connecting.resolve()
				return release.promise
			})
			mocks.clients.push(slow, createClient("write"))
			const mcpServers = { slow: config, shared: { ...config, disabled: change === "disable" } }
			mocks.files.set(settingsPath, JSON.stringify({ mcpServers }))
			const updating = hub.updateServerConnections(mcpServers)
			try {
				await connecting.promise
				await hub.awaitCatalogReady()
				expect(hub.getServerCatalogRevision(server)).toBeUndefined()
				expect(hub.getServers()).not.toContain(server)
				await expect(hub.callTool("shared", "write", {}, "global")).rejects.toThrow()
				expect(original.request).not.toHaveBeenCalled()
			} finally {
				release.resolve()
				await updating
			}
			const current = hub.getServers().find((candidate) => candidate.name === "shared")
			if (change === "disable") expect(current).toBeUndefined()
			else expect(current?.tools?.[0].alwaysAllow).toBe(false)
		},
	)

	it("joins a detached server's close before a newer same-source replacement starts", async () => {
		const existing = await connect()
		const closing = deferred<void>()
		const released = deferred<void>()
		vi.mocked(existing.transport.close).mockImplementationOnce(async () => {
			closing.resolve()
			await released.promise
		})
		vi.useFakeTimers()
		const superseded = hub.updateServerConnections({ shared: { ...config, args: ["first-replacement.js"] } })
		await closing.promise
		const replacement = createClient("replacement")
		mocks.clients.push(replacement)
		const replacementConfig = { ...config, args: ["next-replacement.js"] }
		writeSettings("global", replacementConfig)
		const replacing = hub.updateServerConnections({ shared: replacementConfig })
		try {
			await vi.advanceTimersByTimeAsync(0)
			expect(mocks.transports).toHaveLength(1)
			expect(hub.getServers()).toEqual([])
		} finally {
			released.resolve()
			await Promise.all([superseded, replacing])
		}
		expect(replacement.connect).toHaveBeenCalledOnce()
		expect(connectionFor(hub).client).toBe(replacement)
	})

	it("joins an already-detached transport close during disposal", async () => {
		const existing = await connect()
		const closing = deferred<void>()
		const released = deferred<void>()
		vi.mocked(existing.transport.close).mockImplementationOnce(async () => {
			closing.resolve()
			await released.promise
		})
		vi.useFakeTimers()
		const deleting = hub.deleteConnection("shared", "global")
		await closing.promise
		const disposed = vi.fn()
		const disposing = hub.dispose().then(disposed)
		try {
			await vi.advanceTimersByTimeAsync(0)
			expect(disposed).not.toHaveBeenCalled()
		} finally {
			released.resolve()
			await Promise.all([deleting, disposing])
		}
		expect(disposed).toHaveBeenCalledOnce()
		expect(existing.transport.close).toHaveBeenCalledOnce()
	})

	it("starts a valid restart without advancing the clock", async () => {
		await connect()
		const replacement = createClient("restarted")
		mocks.clients.push(replacement)
		vi.useFakeTimers()
		const restarting = hub.restartConnection("shared", "global")
		try {
			await vi.advanceTimersByTimeAsync(0)
			expect(replacement.connect).toHaveBeenCalledOnce()
		} finally {
			await vi.runAllTimersAsync()
			await restarting
		}
		expect(connectionFor(hub).client).toBe(replacement)
	})

	it("keeps a healthy server usable when restart configuration cannot be read", async () => {
		const existing = await connect()
		mocks.files.set(settingsPath, JSON.stringify({ mcpServers: {} }))
		vi.useFakeTimers()
		const restarting = hub.restartConnection("shared", "global")
		await vi.runAllTimersAsync()
		await restarting

		expect(connectionFor(hub)).toBe(existing)
		expect(existing.server.status).toBe("connected")
		expect(hub.getServerCatalogRevision(existing.server)).toBeDefined()
		expect(existing.transport.close).not.toHaveBeenCalled()
	})

	it.each(["global", "project"] as const)(
		"keeps a newer %s disable when an older enable finishes its configuration read",
		async (source) => {
			const disabledConfig = { ...config, disabled: true }
			writeSettings(source, disabledConfig)
			await hub.updateServerConnections({ shared: disabledConfig }, source)
			const reading = deferred<void>()
			const release = deferred<void>()
			const readFile = mocks.readFile.getMockImplementation()!
			mocks.readFile.mockImplementationOnce(readFile).mockImplementationOnce(async (filePath: string) => {
				const snapshot = await readFile(filePath)
				reading.resolve()
				await release.promise
				return snapshot
			})
			mocks.clients.push(createClient("superseded"))
			const enabling = Promise.allSettled([hub.toggleServerDisabled("shared", false, source)])
			await reading.promise
			try {
				writeSettings(source, disabledConfig)
				await hub.updateServerConnections({ shared: disabledConfig }, source)
				const replacement = hub.connections.find(({ server }) => server.source === source)
				expect(replacement?.server.disabled).toBe(true)

				release.resolve()
				const result = await enabling

				expect(hub.connections.find(({ server }) => server.source === source)).toBe(replacement)
				expect(hub.getServers()).toEqual([])
				expect(mocks.transports).toHaveLength(0)
				expect(result).toEqual([
					{ status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) },
				])
			} finally {
				release.resolve()
				await enabling
			}
		},
	)

	it("checks a newer saved disable before starting the transport even when its watcher has not run", async () => {
		const disabledConfig = { ...config, disabled: true }
		writeSettings("global", disabledConfig)
		await hub.updateServerConnections({ shared: disabledConfig })
		const preparing = deferred<void>()
		const release = deferred<void>()
		mocks.injectVariables.mockImplementationOnce(async (config: unknown) => {
			preparing.resolve()
			await release.promise
			return config
		})
		const obsoleteClient = createClient("superseded")
		mocks.clients.push(obsoleteClient)
		const enabling = Promise.allSettled([hub.toggleServerDisabled("shared", false, "global")])
		await preparing.promise
		writeSettings("global", disabledConfig)
		release.resolve()
		const result = await enabling

		expect(obsoleteClient.connect).not.toHaveBeenCalled()
		expect(mocks.transports).toHaveLength(0)
		expect(hub.getServers()).toEqual([])
		expect(result).toEqual([{ status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) }])
	})

	it("keeps a newer saved enable during an older disable's transport teardown", async () => {
		const existing = await connect()
		const closing = deferred<void>()
		const release = deferred<void>()
		vi.mocked(existing.transport.close).mockImplementationOnce(async () => {
			closing.resolve()
			await release.promise
		})
		const replacement = createClient("newer")
		mocks.clients.push(replacement)
		vi.useFakeTimers()
		const disabling = Promise.allSettled([hub.toggleServerDisabled("shared", true, "global")])
		await closing.promise
		const newerConfig = { ...config, args: ["newer.js"] }
		writeSettings("global", newerConfig)
		const reconciling = hub.updateServerConnections({ shared: newerConfig })
		try {
			await vi.advanceTimersByTimeAsync(0)
			expect(mocks.transports).toHaveLength(1)
		} finally {
			release.resolve()
			await Promise.all([disabling, reconciling])
		}

		expect(connectionFor(hub).client).toBe(replacement)
		expect(replacement.connect).toHaveBeenCalledOnce()
		expect(mocks.transports).toHaveLength(2)
		expect(await disabling).toEqual([
			{ status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) },
		])
	})

	it("preserves global settings created after the initial existence check", async () => {
		const winningSettings = JSON.stringify({ mcpServers: { shared: config } })
		vi.mocked(fileExistsAtPath).mockImplementationOnce(async () => {
			mocks.files.set(settingsPath, winningSettings)
			return false
		})
		mocks.writeFile.mockImplementationOnce(async (filePath, content, options) => {
			const key = path.resolve(filePath)
			if (mocks.files.has(key) && options?.flag === "wx") {
				throw Object.assign(new Error("File exists"), { code: "EEXIST" })
			}
			mocks.files.set(key, content)
		})
		await expect(hub.getMcpSettingsFilePath()).resolves.toBe(settingsPath)
		expect(mocks.files.get(settingsPath)).toBe(winningSettings)
	})

	it("preserves a revoked grant when another settings write was queued before its commit", async () => {
		const client = createClient("allowed")
		await connect(client, "global", { ...config, alwaysAllow: ["allowed"] })
		const writing = deferred<void>()
		const release = deferred<void>()
		const queued = deferred<void>()
		mocks.beforeWrite = async () => {
			writing.resolve()
			await release.promise
		}
		mocks.writeQueued.mockImplementation(() => {
			if (mocks.writeQueued.mock.calls.length === 2) queued.resolve()
		})
		const revoking = hub.toggleToolAlwaysAllow("shared", "global", "allowed", false)
		const revoked = revoking.catch((error: unknown) => error)
		await writing.promise
		const disabling = hub.toggleToolEnabledForPrompt("shared", "global", "other", false)
		const disabled = disabling.catch((error: unknown) => error)
		await queued.promise
		release.resolve()
		expect(await Promise.all([revoked, disabled])).toEqual([undefined, undefined])

		const saved = JSON.parse(mocks.files.get(settingsPath)!)
		expect(saved.mcpServers.shared.alwaysAllow).toEqual([])
		expect(saved.mcpServers.shared.disabledTools).toEqual(["other"])
		expect(connectionFor(hub).server.tools?.[0].alwaysAllow).toBe(false)
	})

	it.each(["writing", "cooldown"])(
		"reconciles coalesced external project grant revocations during a global settings %s",
		async (phase) => {
			const globalClient = createClient("allowed")
			await connect(globalClient, "global", { ...config, alwaysAllow: ["allowed"], timeout: 60 })
			const projectClient = createClient("allowed")
			await connect(projectClient, "project", { ...config, alwaysAllow: ["allowed"] })
			const writing = deferred<void>()
			const release = deferred<void>()
			mocks.beforeWrite = async () => {
				writing.resolve()
				await release.promise
			}
			vi.useFakeTimers()
			const updating = hub.updateServerTimeout("shared", 120, "global")
			await writing.promise
			if (phase === "cooldown") {
				release.resolve()
				await updating
			}
			writeSettings("project", { ...config, alwaysAllow: [] })
			mocks.clients.push(createClient("allowed"))
			for (let index = 0; index < 3; index++) hub["debounceConfigChange"](projectSettingsPath, "project")
			await vi.advanceTimersByTimeAsync(500)
			expect(projectClient.close).not.toHaveBeenCalled()
			if (phase === "writing") {
				release.resolve()
				await updating
			}
			await vi.runAllTimersAsync()

			expect(connectionFor(hub, "project").server.tools?.[0].alwaysAllow).toBe(false)
			expect(projectClient.close).toHaveBeenCalledOnce()
			expect(globalClient.close).not.toHaveBeenCalled()
			expect(mocks.clients).toHaveLength(0)
		},
	)

	it("reconciles an external revocation merged into a queued programmatic write", async () => {
		const client = createClient("allowed")
		await connect(client, "global", { ...config, alwaysAllow: ["allowed"], timeout: 60 })
		const precedingWrite = deferred<void>()
		const queued = deferred<void>()
		mocks.writeQueues.set(settingsPath, precedingWrite.promise)
		mocks.writeQueued.mockImplementation(() => queued.resolve())
		vi.useFakeTimers()
		const updating = hub.updateServerTimeout("shared", 120, "global")
		await queued.promise
		writeSettings("global", { ...config, alwaysAllow: [], timeout: 60 })
		hub["debounceConfigChange"](settingsPath, "global")
		mocks.clients.push(createClient("allowed"))
		precedingWrite.resolve()
		await updating
		await vi.runAllTimersAsync()

		expect(JSON.parse(mocks.files.get(settingsPath)!).mcpServers.shared).toMatchObject({
			alwaysAllow: [],
			timeout: 120,
		})
		expect(connectionFor(hub).server.tools?.[0].alwaysAllow).toBe(false)
		expect(client.close).toHaveBeenCalledOnce()
	})

	it("keeps injected connections alive when reconciling their own settings write echoes", async () => {
		const declared = { ...config, args: ["${env:FIXTURE_SCRIPT}"], timeout: 60 }
		mocks.injectVariables.mockImplementation(async (value: unknown) => ({
			...(value as object),
			args: ["resolved-fixture.js"],
		}))
		const client = createClient("allowed")
		const connection = await connect(client, "global", declared)
		vi.useFakeTimers()
		await hub.updateServerTimeout("shared", 120, "global")
		client.request.mockClear()
		hub["debounceConfigChange"](settingsPath, "global")
		await vi.runAllTimersAsync()

		expect(connectionFor(hub)).toBe(connection)
		expect(client.close).not.toHaveBeenCalled()
		expect(client.request).not.toHaveBeenCalled()
		expect(JSON.parse(connection.server.config)).toMatchObject({ args: ["resolved-fixture.js"], timeout: 120 })
	})

	it.each(["approval", "enabled"])("suppresses reconnects for its own %s policy write echo", async (setting) => {
		const client = createClient("allowed")
		const connection = await connect(client)
		vi.useFakeTimers()
		if (setting === "approval") await hub.toggleToolAlwaysAllow("shared", "global", "allowed", true)
		else await hub.toggleToolEnabledForPrompt("shared", "global", "allowed", false)
		client.request.mockClear()
		hub["debounceConfigChange"](settingsPath, "global")
		await vi.runAllTimersAsync()

		expect(connectionFor(hub)).toBe(connection)
		expect(client.close).not.toHaveBeenCalled()
		expect(client.request).not.toHaveBeenCalled()
		expect(connection.server.tools?.[0]).toMatchObject(
			setting === "approval" ? { alwaysAllow: true } : { enabledForPrompt: false },
		)
	})

	it("discards suppressed configuration events when the hub is disposed", async () => {
		await connect(createClient("allowed"), "global", { ...config, timeout: 60 })
		vi.useFakeTimers()
		await hub.updateServerTimeout("shared", 120, "global")
		hub["debounceConfigChange"](settingsPath, "global")
		await hub.dispose()
		mocks.readFile.mockClear()
		await vi.runAllTimersAsync()

		expect(mocks.readFile).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
		expect(hub.connections).toEqual([])
	})

	it.each(["global", "project"] as const)("uses a saved %s timeout on the next live tool call", async (source) => {
		const client = createClient()
		await connect(client, source, { ...config, timeout: 60 })
		await hub.updateServerTimeout("shared", 120, source)
		client.request.mockClear()
		client.request.mockResolvedValueOnce({ content: [] })
		await hub.callTool("shared", "old", {}, source)

		expect(client.request.mock.calls[0]?.[0].method).toBe("tools/call")
		expect(client.request.mock.calls[0]?.[2]?.timeout).toBe(120_000)
	})

	it("rejects an invalid timeout before persisting or changing the live configuration", async () => {
		await connect(createClient(), "global", { ...config, timeout: 60 })
		const before = mocks.files.get(settingsPath)
		await expect(hub.updateServerTimeout("shared", 3601, "global")).rejects.toThrow()
		expect(mocks.files.get(settingsPath)).toBe(before)
		expect(JSON.parse(connectionFor(hub).server.config).timeout).toBe(60)
	})

	it.each(["approval", "timeout"])(
		"applies a committed %s update to a replacement live connection",
		async (setting) => {
			const original = await connect(createClient("allowed"), "global", {
				...config,
				alwaysAllow: ["allowed"],
				timeout: 60,
			})
			const writing = deferred<void>()
			const release = deferred<void>()
			mocks.beforeWrite = async () => {
				writing.resolve()
				await release.promise
			}
			const updating =
				setting === "approval"
					? hub.toggleToolAlwaysAllow("shared", "global", "allowed", false)
					: hub.updateServerTimeout("shared", 120, "global")
			const updated = updating.catch((error: unknown) => error)
			await writing.promise
			mocks.clients.push(createClient("allowed"))
			await hub["connectToServer"]("shared", ServerConfigSchema.parse(config), "global")
			const replacement = connectionFor(hub)
			expect(replacement).not.toBe(original)
			release.resolve()

			expect(await updated).toBeUndefined()
			if (setting === "approval") expect(replacement.server.tools?.[0].alwaysAllow).toBe(false)
			else expect(JSON.parse(replacement.server.config).timeout).toBe(120)
		},
	)

	it.each(["removed", "disabled", "replaced"])(
		"does not revive a server %s while a restart reads configuration",
		async (change) => {
			const existing = await connect()
			const entering = deferred<void>()
			const release = deferred<void>()
			const restartConfig = mocks.files.get(settingsPath)
			mocks.readFile.mockImplementationOnce(async () => {
				entering.resolve()
				await release.promise
				return restartConfig
			})
			vi.useFakeTimers()
			const restarting = hub.restartConnection("shared", "global")
			await entering.promise
			expect(existing.server.status).toBe("connected")
			if (change === "removed") {
				mocks.files.set(settingsPath, JSON.stringify({ mcpServers: {} }))
				await hub.updateServerConnections({}, "global")
			} else if (change === "disabled") {
				await hub.toggleServerDisabled("shared", true, "global")
			} else {
				const replacement = { ...config, args: ["replacement.js"] }
				writeSettings("global", replacement)
				mocks.clients.push(createClient("replacement"))
				await hub.updateServerConnections({ shared: replacement }, "global")
			}
			// A stale restart must never reach another real connection attempt.
			mocks.clients.push(createClient("stale-restart"))
			release.resolve()
			await vi.runAllTimersAsync()
			await restarting
			if (change === "removed") expect(hub.connections).toEqual([])
			else if (change === "disabled") {
				expect(hub.getAllServers()).toEqual([expect.objectContaining({ disabled: true })])
			} else {
				expect(connectionFor(hub).server.tools?.map((tool) => tool.name)).toEqual(["replacement"])
				expect(JSON.parse(connectionFor(hub).server.config).args).toEqual(["replacement.js"])
			}
			expect(mocks.clients).toHaveLength(1)
		},
	)

	it("collects tools, resources, and templates through empty and nonempty cursors with later-page grants", async () => {
		const client = createClient()
		client.request.mockImplementation(async ({ method, params }) => {
			switch (params?.cursor) {
				case undefined:
					return catalogPage(method, "first", "")
				case "":
					return catalogPage(method, "allowed-later", "last")
				case "last":
					return catalogPage(method, "disabled-later")
				default:
					throw new Error("Unexpected cursor")
			}
		})
		const connection = await connect(client, "global", {
			...config,
			alwaysAllow: ["allowed-later"],
			disabledTools: ["disabled-later"],
		})

		expect(connection.server.status).toBe("connected")
		expect(connection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow, tool.enabledForPrompt])).toEqual([
			["first", false, true],
			["allowed-later", true, true],
			["disabled-later", false, false],
		])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual([
			"first",
			"allowed-later",
			"disabled-later",
		])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual([
			"first",
			"allowed-later",
			"disabled-later",
		])
		for (const method of methods) {
			expect(
				client.request.mock.calls.filter(([request]) => request.method === method).map(([request]) => request),
			).toEqual([{ method }, { method, params: { cursor: "" } }, { method, params: { cursor: "last" } }])
		}
	})

	it("keeps same-name global and project catalogs and tool grants tied to their exact source", async () => {
		const globalClient = createClient()
		globalClient.request.mockImplementation(async ({ method, params }) =>
			catalogPage(method, params ? "global-later" : "global-first", params ? undefined : "global-next"),
		)
		const globalConnection = await connect(globalClient, "global", {
			...config,
			alwaysAllow: ["global-later"],
			disabledTools: ["global-first"],
		})
		const projectClient = createClient()
		projectClient.request.mockImplementation(async ({ method, params }) =>
			catalogPage(method, params ? "project-later" : "project-first", params ? undefined : "project-next"),
		)
		const projectConnection = await connect(projectClient, "project", {
			...config,
			alwaysAllow: ["*"],
			disabledTools: ["project-later"],
		})

		expect(
			globalConnection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow, tool.enabledForPrompt]),
		).toEqual([
			["global-first", false, false],
			["global-later", true, true],
		])
		expect(
			projectConnection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow, tool.enabledForPrompt]),
		).toEqual([
			["project-first", true, true],
			["project-later", true, false],
		])
		expect(hub.getServers()).toEqual([projectConnection.server])
		await hub.listResources("shared", "", "global")
		await hub.listResourceTemplates("shared", "", "project")
		expect(globalClient.request.mock.lastCall?.[0]).toEqual({ method: "resources/list", params: { cursor: "" } })
		expect(projectClient.request.mock.lastCall?.[0]).toEqual({
			method: "resources/templates/list",
			params: { cursor: "" },
		})
	})

	it("keeps initial status connecting and publishes all catalogs only after the final page", async () => {
		const client = createClient("new")
		const lastPage = deferred<CatalogResult>()
		const lastPageStarted = deferred<void>()
		client.request.mockImplementation(async ({ method, params }) => {
			if (method === "resources/templates/list") {
				if (!params) return catalogPage(method, "first", "last")
				lastPageStarted.resolve()
				return lastPage.promise
			}
			return catalogPage(method, "new")
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		await lastPageStarted.promise
		const connection = connectionFor(hub)

		expect(connection.server.status).toBe("connecting")
		expect(connection.server.tools).toBeUndefined()
		expect(connection.server.resources).toBeUndefined()
		expect(connection.server.resourceTemplates).toBeUndefined()
		expect(publications).toEqual([])

		lastPage.resolve(catalogPage("resources/templates/list", "last"))
		await connecting
		expect(connection.server.status).toBe("connected")
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["new"])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["new"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["first", "last"])
		expect(publications).toHaveLength(1)
	})

	it.each(methods)(
		"does not present an incomplete initial catalog as connected after %s later-page failure",
		async (failedMethod) => {
			const client = createClient()
			client.request.mockImplementation(async ({ method, params }) => {
				if (method === failedMethod) {
					if (params) throw new Error("later page unavailable")
					return catalogPage(method, "partial", "next")
				}
				return catalogPage(method, "complete")
			})
			const connection = await connect(client)

			expect(connection.server.status).toBe("disconnected")
			expect(connection.server.error).toContain("later page unavailable")
			expect(connection.server.tools).toBeUndefined()
			expect(connection.server.resources).toBeUndefined()
			expect(connection.server.resourceTemplates).toBeUndefined()
			expect(client.close).toHaveBeenCalled()
			expect(mocks.transports[0].close).toHaveBeenCalled()
		},
	)

	it.each(["unreadable", "missing server", "invalid JSON", "malformed grants"])(
		"retains previous tool authority when completed pagination encounters %s configuration",
		async (failure) => {
			const client = createClient()
			client.request.mockImplementation(async ({ method, params }) =>
				catalogPage(method, params ? "disabled-later" : "allowed-first", params ? undefined : "last"),
			)
			const connection = await connect(client, "global", {
				...config,
				alwaysAllow: ["allowed-first"],
				disabledTools: ["disabled-later"],
			})
			const previous = [connection.server.tools, connection.server.resources, connection.server.resourceTemplates]
			switch (failure) {
				case "unreadable":
					mocks.readFile.mockRejectedValue(new Error("tool configuration unavailable"))
					break
				case "missing server":
					mocks.files.set(settingsPath, JSON.stringify({ mcpServers: {} }))
					break
				case "invalid JSON":
					mocks.files.set(settingsPath, '{"mcpServers":')
					break
				case "malformed grants":
					mocks.files.set(
						settingsPath,
						JSON.stringify({
							mcpServers: { shared: { ...config, alwaysAllow: "*", disabledTools: 7 } },
						}),
					)
					break
			}
			client.request.mockClear()

			await expect(hub["refreshServerCatalog"](connection)).rejects.toThrow()
			expect(client.request.mock.calls.map(([request]) => request)).toEqual([
				{ method: "tools/list" },
				{ method: "tools/list", params: { cursor: "last" } },
			])
			expect(connection.server.tools).toBe(previous[0])
			expect(connection.server.resources).toBe(previous[1])
			expect(connection.server.resourceTemplates).toBe(previous[2])
			expect(
				connection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow, tool.enabledForPrompt]),
			).toEqual([
				["allowed-first", true, true],
				["disabled-later", false, false],
			])
		},
	)

	it("retains the previous complete catalog until every refreshed catalog has completed", async () => {
		const client = createClient()
		const connection = await connect(client)
		const previous = {
			tools: connection.server.tools,
			resources: connection.server.resources,
			templates: connection.server.resourceTemplates,
		}
		const lastPage = deferred<CatalogResult>()
		const started = deferred<void>()
		client.request.mockImplementation(async ({ method, params }) => {
			if (method === "resources/templates/list") {
				if (!params) return catalogPage(method, "new-first", "last")
				started.resolve()
				return lastPage.promise
			}
			return catalogPage(method, "new")
		})
		publications.length = 0
		const refreshing = hub.toggleServerDisabled("shared", false, "global")
		await started.promise

		expect(connection.server.tools).toBe(previous.tools)
		expect(connection.server.resources).toBe(previous.resources)
		expect(connection.server.resourceTemplates).toBe(previous.templates)
		expect(publications).toEqual([])

		lastPage.resolve(catalogPage("resources/templates/list", "new-last"))
		await refreshing
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["new"])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["new"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["new-first", "new-last"])
		expect(publications).toHaveLength(1)
	})

	it.each(methods)(
		"retains all old catalogs and reports a %s refresh failure without successful partial publication",
		async (failedMethod) => {
			const client = createClient()
			const connection = await connect(client)
			const previous = [connection.server.tools, connection.server.resources, connection.server.resourceTemplates]
			client.request.mockImplementation(async ({ method, params }) => {
				if (method === failedMethod && params) throw new Error("refresh page failed")
				return catalogPage(method, "partial-new", method === failedMethod ? "last" : undefined)
			})
			publications.length = 0

			await expect(hub.toggleServerDisabled("shared", false, "global")).rejects.toThrow("refresh page failed")
			expect(connection.server.tools).toBe(previous[0])
			expect(connection.server.resources).toBe(previous[1])
			expect(connection.server.resourceTemplates).toBe(previous[2])
			expect(connection.server.error).toContain("refresh page failed")
			expect(publications).toEqual([])
		},
	)

	it.each(["catalog error", "unrelated server error"])(
		"recovers a transient catalog failure while preserving history and handling the current %s",
		async (currentError) => {
			const client = createClient()
			const connection = await connect(client)
			client.request.mockRejectedValueOnce(new Error("transient catalog failure"))
			await expect(hub["refreshServerCatalog"](connection)).rejects.toThrow("transient catalog failure")
			expect(connection.server.error).toBe("transient catalog failure")
			if (currentError === "unrelated server error") {
				const onStderr = mocks.transports[0].stderr.on.mock.calls.find(([event]) => event === "data")?.[1] as
					| ((data: Buffer) => Promise<void>)
					| undefined
				if (!onStderr) throw new Error("Expected stderr handler")
				await onStderr(Buffer.from("unrelated server warning"))
			}
			client.request.mockImplementation(async ({ method }) => catalogPage(method, "recovered"))

			await hub["refreshServerCatalog"](connection)
			expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["recovered"])
			expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["recovered"])
			expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["recovered"])
			expect(connection.server.error).toBe(currentError === "catalog error" ? "" : "unrelated server warning")
			expect(connection.server.errorHistory).toEqual(
				expect.arrayContaining([expect.objectContaining({ message: "transient catalog failure" })]),
			)
		},
	)

	it.each(["approval", "visibility"])(
		"applies a persisted %s revocation to the last complete tools even when the next remote page fails",
		async (authority) => {
			const client = createClient()
			client.request.mockImplementation(async ({ method, params }) =>
				catalogPage(method, params ? "later" : "first", params ? undefined : "last"),
			)
			const connection = await connect(client, "global", {
				...config,
				alwaysAllow: ["first", "later"],
				disabledTools: [],
			})
			const oldResources = connection.server.resources
			const oldTemplates = connection.server.resourceTemplates
			client.request.mockImplementation(async ({ method, params }) => {
				if (params) throw new Error("remote page failed after saved revocation")
				return catalogPage(method, "incomplete-new", "last")
			})

			const updating =
				authority === "approval"
					? hub.toggleToolAlwaysAllow("shared", "global", "first", false)
					: hub.toggleToolEnabledForPrompt("shared", "global", "first", false)
			await expect(updating).rejects.toThrow("remote page failed after saved revocation")
			expect(
				connection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow, tool.enabledForPrompt]),
			).toEqual([
				["first", authority !== "approval", authority !== "visibility"],
				["later", true, true],
			])
			expect(connection.server.resources).toBe(oldResources)
			expect(connection.server.resourceTemplates).toBe(oldTemplates)
			const saved = JSON.parse(mocks.files.get(settingsPath)!)
			if (authority === "approval") {
				expect(saved.mcpServers.shared.alwaysAllow).toEqual(["later"])
			} else {
				expect(saved.mcpServers.shared.disabledTools).toEqual(["first"])
			}
		},
	)

	it("requires full catalog recovery after a resource failure even when triggered by a tool-grant update", async () => {
		const client = createClient()
		const connection = await connect(client)
		client.request.mockImplementation(async ({ method }) => {
			if (method === "resources/list") throw new Error("resource catalog unavailable")
			return catalogPage(method, "old")
		})
		await expect(hub["refreshServerCatalog"](connection)).rejects.toThrow("resource catalog unavailable")
		client.request.mockClear()
		client.request.mockImplementation(async ({ method }) =>
			catalogPage(method, method === "tools/list" ? "old" : "fully-recovered"),
		)

		await hub.toggleToolAlwaysAllow("shared", "global", "old", true)
		expect(client.request.mock.calls.map(([request]) => request.method)).toEqual(methods)
		expect(connection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow])).toEqual([["old", true]])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["fully-recovered"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["fully-recovered"])
		expect(connection.server.error).toBe("")
		expect(connection.server.errorHistory).toEqual(
			expect.arrayContaining([expect.objectContaining({ message: "resource catalog unavailable" })]),
		)
	})

	it("keeps required tasks hidden when server support is missing, even on a failed grant refresh", async () => {
		const client = createClient()
		client.getServerCapabilities.mockReturnValue({ tools: {} })
		const required = {
			name: "job",
			inputSchema: { type: "object" as const },
			execution: { taskSupport: "required" },
		}
		client.request.mockResolvedValueOnce({ tools: [required] })
		const connection = await connect(client)
		expect(connection.server.tools?.[0]?.enabledForPrompt).toBe(false)
		client.request.mockRejectedValueOnce(new Error("no catalog"))
		await expect(hub.toggleToolAlwaysAllow("shared", "global", "job", true)).rejects.toThrow("no catalog")
		expect(connection.server.tools?.[0]).toMatchObject({ alwaysAllow: true, enabledForPrompt: false })
	})

	it("treats explicitly unadvertised catalogs as empty without unsupported requests", async () => {
		const client = createClient()
		client.getServerCapabilities.mockReturnValue({ tools: {} })
		const connection = await connect(client)

		expect(connection.server.status).toBe("connected")
		expect(connection.server.resources).toEqual([])
		expect(connection.server.resourceTemplates).toEqual([])
		expect(client.request.mock.calls.map(([request]) => request.method)).toEqual(["tools/list"])
	})

	it.each([
		["resources/list", listMcpResourcesTool],
		["resources/templates/list", listMcpResourceTemplatesTool],
	] as const)("keeps other servers' %s results when a sibling advertises only tools", async (method, tool) => {
		const docs = createClient("guide")
		docs.getServerCapabilities.mockReturnValue(undefined)
		const utility = createClient()
		utility.getServerCapabilities.mockReturnValue({ tools: {} })
		utility.request.mockImplementation(async (request) => {
			if (request.method !== "tools/list") throw new Error(`Method not found: ${request.method}`)
			return catalogPage(request.method, "utility")
		})
		const registrations = { docs: config, utility: config }
		mocks.files.set(settingsPath, JSON.stringify({ mcpServers: registrations }))
		mocks.clients.push(docs, utility)
		await hub.updateServerConnections(registrations, "global")
		expect(
			hub
				.getServers()
				.map((server) => server.name)
				.sort(),
		).toEqual(["docs", "utility"])
		docs.request.mockClear()
		utility.request.mockClear()
		const task = { providerRef: { deref: () => ({ getMcpHub: () => hub }) } } as unknown as Task
		const callbacks = {
			askApproval: vi.fn().mockResolvedValue(true),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
		}

		await tool.execute({}, task, callbacks)
		expect(callbacks.handleError).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("fixture://guide"))
		expect(callbacks.askApproval.mock.calls.map(([, text]) => JSON.parse(text).serverName)).toEqual(["docs"])
		expect(docs.request.mock.calls.map(([request]) => request.method)).toEqual([method])
		expect(utility.request).not.toHaveBeenCalled()

		await tool.execute({ server: "utility" }, task, callbacks)
		expect(utility.request.mock.calls.map(([request]) => request.method)).toEqual([method])
		expect(callbacks.handleError).toHaveBeenCalledWith(
			"listing MCP resources",
			new Error(`Method not found: ${method}`),
		)
	})

	it("preserves a tools-only project server's precedence while collecting resource catalogs", async () => {
		await connect(createClient("global-docs"))
		const project = createClient()
		project.getServerCapabilities.mockReturnValue({ tools: {} })
		await connect(project, "project")
		expect(hub.getServers().map((server) => server.source)).toEqual(["project"])
		expect(hub.getServers({ forResourceListing: true })).toEqual([])
	})

	it("rejects a repeated cursor without publishing a bounded prefix", async () => {
		const client = createClient()
		client.request.mockImplementation(async ({ method }) => catalogPage(method, "partial", "repeat"))
		const connection = await connect(client)

		expect(connection.server.status).toBe("disconnected")
		expect(connection.server.error).toContain("repeated")
		expect(connection.server.tools).toBeUndefined()
		expect(client.request).toHaveBeenCalledTimes(2)
	})

	it.each([
		["tools/list", "tools", ListToolsResultSchema],
		["resources/list", "resources", ListResourcesResultSchema],
		["resources/templates/list", "resourceTemplates", ListResourceTemplatesResultSchema],
	] as const)(
		"does not publish a catalog after the SDK rejects a malformed %s later page",
		async (failedMethod, field, schema) => {
			const client = createClient()
			client.request.mockImplementation(async ({ method, params }) => {
				if (method === failedMethod) {
					if (params) return schema.parse({ [field]: [{ name: "missing required field" }] })
					return catalogPage(method, "valid-first", "invalid-last")
				}
				return catalogPage(method, "complete")
			})
			const connection = await connect(client)

			expect(connection.server.status).toBe("disconnected")
			const requiredField =
				failedMethod === "tools/list"
					? "inputSchema"
					: failedMethod === "resources/list"
						? "uri"
						: "uriTemplate"
			expect(connection.server.error).toContain(requiredField)
			expect(connection.server.error).toContain("invalid_type")
			expect(connection.server.tools).toBeUndefined()
			expect(connection.server.resources).toBeUndefined()
			expect(connection.server.resourceTemplates).toBeUndefined()
		},
	)

	it("marks timed-out initial discovery as disconnected and aborts the SDK request", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
		const client = createClient()
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementation(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		const signal = await started.promise

		await vi.advanceTimersByTimeAsync(30_000)
		await connecting
		const connection = connectionFor(hub)
		expect(connection.server.status).toBe("disconnected")
		expect(connection.server.error).toContain("timed out")
		expect(connection.server.tools).toBeUndefined()
		expect(signal?.aborted).toBe(true)
		pendingPage.resolve(catalogPage("tools/list", "late", "later"))
		await pendingPage.promise
		expect(client.request).toHaveBeenCalledTimes(1)
	})

	it.each(["success", "error"])(
		"bounds a stalled final-page grant read by the original catalog deadline and ignores late %s",
		async (lateResult) => {
			const client = createClient()
			const connection = await connect(client)
			const previous = [connection.server.tools, connection.server.resources, connection.server.resourceTemplates]
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
			const pendingConfig = deferred<string>()
			const configStarted = deferred<void>()
			mocks.readFile.mockImplementationOnce(async () => {
				configStarted.resolve()
				return pendingConfig.promise
			})
			client.request.mockClear()
			client.request.mockImplementation(async ({ method, params }) => {
				if (!params) {
					await new Promise<void>((resolve) => setTimeout(resolve, 10_000))
					return catalogPage(method, "new-first", "last")
				}
				return catalogPage(method, "new-last")
			})
			const refreshing = hub["refreshServerCatalog"](connection)
			const rejected = expect(refreshing).rejects.toThrow("timed out")
			await vi.advanceTimersByTimeAsync(10_000)
			await configStarted.promise
			const signal = client.request.mock.lastCall?.[2]?.signal
			expect(client.request.mock.calls.map(([request]) => request)).toEqual([
				{ method: "tools/list" },
				{ method: "tools/list", params: { cursor: "last" } },
			])
			await vi.advanceTimersByTimeAsync(19_999)
			expect(signal?.aborted).toBe(false)
			expect(connection.server.tools).toBe(previous[0])
			await vi.advanceTimersByTimeAsync(1)
			await rejected
			expect(signal?.aborted).toBe(true)
			expect(connection.server.tools).toBe(previous[0])
			expect(connection.server.resources).toBe(previous[1])
			expect(connection.server.resourceTemplates).toBe(previous[2])
			const timeoutError = connection.server.error
			if (lateResult === "success") {
				pendingConfig.resolve(
					JSON.stringify({
						mcpServers: { shared: { ...config, alwaysAllow: ["new-first"], disabledTools: [] } },
					}),
				)
			} else {
				pendingConfig.reject(new Error("late tool configuration error"))
			}
			await pendingConfig.promise.catch(() => undefined)
			expect(connection.server.tools).toBe(previous[0])
			expect(connection.server.resources).toBe(previous[1])
			expect(connection.server.resourceTemplates).toBe(previous[2])
			expect(connection.server.error).toBe(timeoutError)
			expect(client.request).toHaveBeenCalledTimes(2)
		},
	)

	it("aborts a deleted connection's pending refresh promptly and ignores its late page", async () => {
		const client = createClient()
		await connect(client)
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockClear()
		client.request.mockImplementation(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		const refreshing = hub.toggleServerDisabled("shared", false, "global")
		const rejected = expect(refreshing).rejects.toThrow()
		const signal = await started.promise

		await hub.deleteConnection("shared", "global")
		await rejected
		expect(signal?.aborted).toBe(true)
		expect(hub.connections).toEqual([])
		pendingPage.resolve(catalogPage("tools/list", "late", "later"))
		await pendingPage.promise
		expect(client.request).toHaveBeenCalledTimes(1)
		expect(hub.connections).toEqual([])
	})

	it("aborts initial catalog discovery on disposal without waiting for the transport's pending page", async () => {
		const client = createClient()
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementation(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		const signal = await started.promise

		await hub.dispose()
		await connecting
		expect(signal?.aborted).toBe(true)
		expect(hub.connections).toEqual([])
		pendingPage.resolve(catalogPage("tools/list", "late", "later"))
		await pendingPage.promise
		expect(client.request).toHaveBeenCalledTimes(1)
		expect(hub.connections).toEqual([])
	})

	it("aborts an initializing client's handshake on disposal before catalog requests start", async () => {
		const client = createClient()
		const handshake = deferred<void>()
		const started = deferred<AbortSignal | undefined>()
		client.connect.mockImplementationOnce(async (_transport, options) => {
			started.resolve(options?.signal)
			return handshake.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		const signal = await started.promise

		await hub.dispose()
		await connecting
		expect(signal?.aborted).toBe(true)
		expect(client.request).not.toHaveBeenCalled()
		expect(client.close).toHaveBeenCalled()
		expect(hub.connections).toEqual([])
		handshake.resolve()
		await handshake.promise
		expect(client.request).not.toHaveBeenCalled()
		expect(hub.connections).toEqual([])
	})

	it("cancels an unanswered startup handshake when the last provider releases its lease", async () => {
		vi.useFakeTimers()
		const client = createClient()
		const handshake = deferred<void>()
		const started = deferred<AbortSignal | undefined>()
		client.connect.mockImplementationOnce(async (_transport, options) => {
			started.resolve(options?.signal)
			return handshake.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const acquiring = McpServerManager.getInstance(provider.context, provider)
		const cancelled = expect(acquiring).rejects.toMatchObject({ name: "AbortError" })
		const signal = await started.promise

		try {
			const closing = McpServerManager.unregisterProvider(provider)
			await vi.advanceTimersByTimeAsync(0)
			expect(signal?.aborted).toBe(true)
			await closing
			await cancelled
			expect(client.close).toHaveBeenCalled()
			expect(client.request).not.toHaveBeenCalled()
		} finally {
			handshake.resolve()
			await acquiring.catch(() => undefined)
		}
	})

	it("keeps a startup handshake alive for a second pending provider", async () => {
		const client = createClient()
		const handshake = deferred<void>()
		const started = deferred<AbortSignal | undefined>()
		client.connect.mockImplementationOnce(async (_transport, options) => {
			started.resolve(options?.signal)
			return handshake.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const acquiring = McpServerManager.getInstance(provider.context, provider)
		const signal = await started.promise
		const peer = { ...provider } as AlphaProvider
		const peerAcquiring = McpServerManager.getInstance(peer.context, peer)

		try {
			await McpServerManager.unregisterProvider(provider)
			expect(signal?.aborted).toBe(false)
			expect(client.close).not.toHaveBeenCalled()
		} finally {
			handshake.resolve()
		}
		const sharedHub = await peerAcquiring
		expect(await acquiring).toBe(sharedHub)
		expect(sharedHub.getServers()).toMatchObject([{ name: "shared", status: "connected" }])
		await McpServerManager.unregisterProvider(peer)
		expect(client.close).toHaveBeenCalled()
	})

	it("prevents a late enabled-state response from starting a disposed hub's connection", async () => {
		const client = createClient()
		const state = deferred<{ mcpEnabled: boolean }>()
		const started = deferred<void>()
		mocks.getState.mockImplementationOnce(async () => {
			started.resolve()
			return state.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		await started.promise

		await hub.dispose()
		await connecting
		state.resolve({ mcpEnabled: true })
		await state.promise
		expect(client.connect).not.toHaveBeenCalled()
		expect(client.request).not.toHaveBeenCalled()
		expect(mocks.transports).toEqual([])
		expect(hub.connections).toEqual([])
	})

	it("closes the unregistered client when disposal interrupts configuration injection", async () => {
		const client = createClient()
		const injectedConfig = deferred<TestConfig>()
		const started = deferred<void>()
		mocks.injectVariables.mockImplementationOnce(async () => {
			started.resolve()
			return injectedConfig.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		await started.promise

		await hub.dispose()
		await connecting
		expect(client.close).toHaveBeenCalled()
		injectedConfig.resolve(config)
		await injectedConfig.promise
		expect(client.connect).not.toHaveBeenCalled()
		expect(client.request).not.toHaveBeenCalled()
		expect(mocks.transports).toEqual([])
		expect(hub.connections).toEqual([])
	})

	it("closes a process that finishes starting after its unregistered connection attempt was disposed", async () => {
		const client = createClient()
		const pendingStart = deferred<void>()
		const started = deferred<void>()
		const lateProcessClosed = deferred<void>()
		let processRunning = false
		mocks.transportStarts.push(
			vi.fn(async () => {
				started.resolve()
				await pendingStart.promise
				processRunning = true
			}),
		)
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		await started.promise
		const transport = mocks.transports[0]
		transport.close.mockImplementation(async () => {
			if (processRunning) lateProcessClosed.resolve()
			processRunning = false
		})

		await hub.dispose()
		await connecting
		expect(client.connect).not.toHaveBeenCalled()
		pendingStart.resolve()
		await lateProcessClosed.promise
		expect(processRunning).toBe(false)
		expect(client.request).not.toHaveBeenCalled()
		expect(client.close).toHaveBeenCalled()
		expect(hub.connections).toEqual([])
	})

	it("bounds a stalled transport handshake and continues connecting other configured servers", async () => {
		vi.useFakeTimers()
		const stalled = createClient("stalled")
		const handshake = deferred<void>()
		const started = deferred<AbortSignal | undefined>()
		stalled.connect.mockImplementationOnce(async (_transport, options) => {
			started.resolve(options?.signal)
			await handshake.promise
		})
		const healthy = createClient("healthy")
		mocks.clients.push(stalled, healthy)
		const servers = { shared: config, healthy: config }
		mocks.files.set(settingsPath, JSON.stringify({ mcpServers: servers }))
		let settled = false
		const connecting = hub.updateServerConnections(servers).then(() => {
			settled = true
		})
		const startupSignal = await started.promise
		try {
			await vi.advanceTimersByTimeAsync(60_000)
			expect(settled).toBe(true)
			expect(startupSignal?.aborted).toBe(true)
			expect(mocks.transports[0].close).toHaveBeenCalled()
			expect(hub.getAllServers()).toEqual([
				expect.objectContaining({
					name: "shared",
					status: "disconnected",
					error: expect.stringContaining("timed out"),
				}),
				expect.objectContaining({ name: "healthy", status: "connected" }),
			])
		} finally {
			handshake.resolve()
			await connecting
		}
		expect(stalled.request).not.toHaveBeenCalled()
	})

	it("lets a newer same-source attempt win before connection insertion and cleans up the stale startup", async () => {
		const oldClient = createClient("stale")
		const pendingStart = deferred<void>()
		const started = deferred<void>()
		const lateProcessClosed = deferred<void>()
		let oldProcessRunning = false
		mocks.transportStarts.push(
			vi.fn(async () => {
				started.resolve()
				await pendingStart.promise
				oldProcessRunning = true
			}),
		)
		mocks.clients.push(oldClient)
		writeSettings("global", config)
		const oldConnecting = hub.updateServerConnections({ shared: config })
		await started.promise
		const oldTransport = mocks.transports[0]
		oldTransport.close.mockImplementation(async () => {
			if (oldProcessRunning) lateProcessClosed.resolve()
			oldProcessRunning = false
		})
		const replacement = await connect(createClient("newer"), "global", {
			...config,
			args: ["newer.js"],
		})
		await oldConnecting

		expect(hub.connections).toHaveLength(1)
		expect(oldClient.connect).not.toHaveBeenCalled()
		expect(oldClient.close).toHaveBeenCalled()
		expect(replacement.server.status).toBe("connected")
		expect(replacement.server.tools?.map((tool) => tool.name)).toEqual(["newer"])
		pendingStart.resolve()
		await lateProcessClosed.promise
		expect(oldProcessRunning).toBe(false)
		expect(connectionFor(hub)).toBe(replacement)
		expect(replacement.server.error).toBe("")
		expect(replacement.server.resources?.map((resource) => resource.name)).toEqual(["newer"])
	})

	it.each(["global", "project"] as const)(
		"does not connect servers removed from the %s configuration while startup is pending",
		async (source) => {
			const client = createClient()
			const started = deferred<void>()
			const injected = deferred<TestConfig>()
			mocks.clients.push(client, createClient("also removed"))
			mocks.injectVariables.mockImplementationOnce(async () => {
				started.resolve()
				return injected.promise
			})
			const connecting = hub.updateServerConnections({ shared: config, later: config }, source)
			await started.promise

			if (source === "project") await hub["cleanupProjectMcpServers"]()
			else await hub.updateServerConnections({}, source)
			injected.resolve(config)
			await connecting

			expect(client.connect).not.toHaveBeenCalled()
			expect(client.close).toHaveBeenCalled()
			expect(mocks.transports).toEqual([])
			expect(hub.getAllServers()).toEqual([])
		},
	)

	it("ignores an obsolete project file read after a newer configuration removal", async () => {
		const readStarted = deferred<void>()
		const read = deferred<string>()
		mocks.readFile.mockImplementationOnce(async () => {
			readStarted.resolve()
			return read.promise
		})
		const client = createClient()
		mocks.clients.push(client)
		const loading = hub["handleConfigFileChange"](projectSettingsPath, "project")
		await readStarted.promise
		await hub["cleanupProjectMcpServers"]()
		read.resolve(JSON.stringify({ mcpServers: { shared: config } }))
		await loading
		expect(client.connect).not.toHaveBeenCalled()
		expect(hub.getAllServers()).toEqual([])
	})

	it("revokes all MCP dispatch and startup before waiting for the first transport to close", async () => {
		await connect(createClient(), "global")
		const projectClient = createClient()
		await connect(projectClient, "project")
		const closing = deferred<void>()
		const closeStarted = deferred<void>()
		mocks.transports[0].close.mockImplementationOnce(async () => {
			closeStarted.resolve()
			await closing.promise
		})
		const pending = deferred<CatalogResult>()
		const requestStarted = deferred<AbortSignal | undefined>()
		projectClient.request.mockImplementationOnce(async (_request, _schema, options) => {
			requestStarted.resolve(options?.signal)
			return pending.promise
		})
		const running = hub.callTool("shared", "fixture", {}, "project").catch((error: unknown) => error)
		const requestSignal = await requestStarted.promise
		const startupClient = createClient("starting")
		const injectionStarted = deferred<void>()
		const injected = deferred<TestConfig>()
		mocks.clients.push(startupClient)
		mocks.injectVariables.mockImplementationOnce(async () => {
			injectionStarted.resolve()
			return injected.promise
		})
		const startup = hub.updateServerConnections({ shared: config, starting: config }, "global")
		await injectionStarted.promise
		mocks.getState.mockResolvedValue({ mcpEnabled: false })
		const disabled = hub.handleMcpEnabledChange(false)
		try {
			await closeStarted.promise
			expect(requestSignal?.aborted).toBe(true)
			expect(hub.getServers()).toEqual([])
			await expect(hub.callTool("shared", "fixture", {}, "project")).rejects.toThrow()
			await expect(hub.readResource("shared", "fixture://read", "project")).rejects.toThrow()
			await expect(hub.listResources("shared", undefined, "project")).rejects.toThrow()
			await expect(hub.listResourceTemplates("shared", undefined, "project")).rejects.toThrow()
			injected.resolve(config)
			await startup
			expect(startupClient.connect).not.toHaveBeenCalled()
			expect(await running).toMatchObject({ name: "AbortError" })
		} finally {
			injected.resolve(config)
			closing.resolve()
			pending.resolve({})
			await Promise.all([disabled, startup, running])
		}
		expect(hub.getAllServers().map((server) => server.status)).toEqual(["disconnected", "disconnected"])
	})

	it("preserves an active MCP request when an applied enablement setting is replayed", async () => {
		const client = createClient()
		writeSettings("global", config)
		mocks.clients.push(client)
		await hub.handleMcpEnabledChange(true)
		const connection = connectionFor(hub)
		const request = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementationOnce(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return request.promise
		})
		const running = hub.callTool("shared", "fixture", {}, "global").catch((error: unknown) => error)
		const signal = await started.promise
		try {
			await hub.handleMcpEnabledChange(true)
			expect(mocks.transports[0].close).not.toHaveBeenCalled()
			expect(connectionFor(hub)).toBe(connection)
			expect(signal?.aborted).toBe(false)
		} finally {
			request.resolve({})
			await running
		}
		expect(await running).toEqual({})
	})

	it("joins an in-flight enablement and only applies the latest setting after teardown", async () => {
		await connect()
		const startedClosing = deferred<void>()
		const closed = deferred<void>()
		mocks.transports[0].close.mockImplementationOnce(async () => {
			startedClosing.resolve()
			await closed.promise
		})
		const replacement = createClient("replacement")
		mocks.clients.push(replacement)
		mocks.getState.mockResolvedValue({ mcpEnabled: false })
		const disabling = hub.handleMcpEnabledChange(false)
		await startedClosing.promise
		const repeated = hub.handleMcpEnabledChange(false)
		mocks.getState.mockResolvedValue({ mcpEnabled: true })
		const enabling = hub.handleMcpEnabledChange(true)
		try {
			expect(repeated).toBe(disabling)
			expect(replacement.connect).not.toHaveBeenCalled()
		} finally {
			closed.resolve()
			await Promise.all([disabling, repeated, enabling])
		}
		expect(replacement.connect).toHaveBeenCalledOnce()
		expect(mocks.transports).toHaveLength(2)
		expect(connectionFor(hub).client).toBe(replacement)
	})

	it("retries an enablement with an unreadable configuration and preserves its healthy connections", async () => {
		const global = createClient("global")
		const project = createClient("project")
		writeSettings("global", config)
		writeSettings("project", config)
		mocks.clients.push(global, project)
		const readFile = mocks.readFile.getMockImplementation()!
		mocks.readFile.mockImplementation(async (file: string) => {
			if (file === projectSettingsPath) throw new Error("project settings unavailable")
			return readFile(file)
		})
		await hub.handleMcpEnabledChange(true)
		const established = connectionFor(hub)
		expect(established.client).toBe(global)
		expect(project.connect).not.toHaveBeenCalled()
		mocks.readFile.mockImplementation(readFile)

		await hub.handleMcpEnabledChange(true)

		expect(connectionFor(hub)).toBe(established)
		expect(mocks.transports[0].close).not.toHaveBeenCalled()
		expect(connectionFor(hub, "project").client).toBe(project)
		expect(project.connect).toHaveBeenCalledOnce()
	})

	it("keeps a replacement connection healthy when an old refresh or old transport events settle later", async () => {
		const client = createClient()
		await connect(client)
		const oldTransport = mocks.transports[0]
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementation(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		const refreshing = hub.toggleServerDisabled("shared", false, "global")
		const rejected = expect(refreshing).rejects.toThrow()
		const signal = await started.promise
		const replacement = await connect(createClient("replacement"), "global", {
			...config,
			args: ["replacement.js"],
		})
		await rejected
		expect(signal?.aborted).toBe(true)

		pendingPage.resolve(catalogPage("tools/list", "stale", "later"))
		await pendingPage.promise
		await oldTransport.onerror?.(new Error("stale transport failure"))
		await oldTransport.onclose?.()
		expect(connectionFor(hub)).toBe(replacement)
		expect(replacement.server.status).toBe("connected")
		expect(replacement.server.error).toBe("")
		expect(replacement.server.tools?.map((tool) => tool.name)).toEqual(["replacement"])
		expect(replacement.server.resources?.map((resource) => resource.name)).toEqual(["replacement"])
		expect(replacement.server.resourceTemplates?.map((template) => template.name)).toEqual(["replacement"])
	})

	it("cancels active pagination when the transport closes", async () => {
		const client = createClient()
		const connection = await connect(client)
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementationOnce(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		const refreshing = hub["refreshServerCatalog"](connection)
		const rejected = expect(refreshing).rejects.toThrow()
		const signal = await started.promise

		await mocks.transports[0].onclose?.()
		await rejected
		expect(signal?.aborted).toBe(true)
		expect(connection.server.status).toBe("disconnected")
		pendingPage.resolve(catalogPage("tools/list", "late"))
		await pendingPage.promise
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["old"])
	})

	it("keeps requests and the connection available after a recoverable transport error", async () => {
		const client = createClient()
		const connection = await connect(client)
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementationOnce(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		const running = hub.listResources("shared", undefined, "global").catch((error: unknown) => error)
		const signal = await started.promise
		const error = new Error("malformed unsolicited message")
		await mocks.transports[0].onerror?.(error)
		pendingPage.resolve(catalogPage("resources/list", "healthy"))

		expect(await running).toMatchObject({ resources: [{ name: "healthy" }] })
		expect(signal?.aborted).toBe(false)
		expect(connection.server.status).toBe("connected")
		expect(connection.server.errorHistory?.filter((entry) => entry.message === error.message)).toHaveLength(1)
		await expect(hub.listResources("shared", undefined, "global")).resolves.toHaveProperty("resources")
	})

	it("keeps an unrelated pending catalog healthy after a late SDK unknown-response diagnostic", async () => {
		const client = createClient()
		const connection = await connect(client)
		const oldTools = connection.server.tools
		const oldErrorHistory = structuredClone(connection.server.errorHistory)
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementationOnce(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		client.request.mockImplementation(async ({ method }) => catalogPage(method, "healthy"))
		let settled = false
		let failure: unknown
		const finished = hub["refreshServerCatalog"](connection).then(
			() => {
				settled = true
			},
			(error) => {
				settled = true
				failure = error
			},
		)
		const signal = await started.promise
		const diagnostic = new Error("Unknown response ID after a cancelled request")
		await client.onerror?.(diagnostic)

		expect(signal?.aborted).toBe(false)
		expect(settled).toBe(false)
		expect(connection.server.status).toBe("connected")
		expect(connection.server.error).toBe("")
		expect(connection.server.errorHistory).toEqual(oldErrorHistory)
		expect(connection.server.tools).toBe(oldTools)
		pendingPage.resolve(catalogPage("tools/list", "healthy"))
		await finished
		expect(failure).toBeUndefined()
		expect(connection.server.status).toBe("connected")
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["healthy"])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["healthy"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["healthy"])
	})

	it("supersedes a pending refresh on the same connection without allowing stale publication", async () => {
		const client = createClient()
		const connection = await connect(client)
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementationOnce(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		const firstRefresh = hub["refreshServerCatalog"](connection)
		const rejected = expect(firstRefresh).rejects.toThrow()
		const signal = await started.promise
		client.request.mockImplementation(async ({ method }) => catalogPage(method, "latest"))

		await hub["refreshServerCatalog"](connection)
		await rejected
		expect(signal?.aborted).toBe(true)
		pendingPage.resolve(catalogPage("tools/list", "stale"))
		await pendingPage.promise
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["latest"])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["latest"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["latest"])
	})

	it.each([ToolListChangedNotificationSchema, ResourceListChangedNotificationSchema])(
		"lets a catalog-change notification replace pending pagination atomically",
		async (schema) => {
			const client = createClient()
			const connection = await connect(client)
			const pendingPage = deferred<CatalogResult>()
			const started = deferred<AbortSignal | undefined>()
			client.request.mockImplementationOnce(async ({ method }) =>
				catalogPage(method, "stale-first", "stale-last"),
			)
			client.request.mockImplementationOnce(async (_request, _resultSchema, options) => {
				started.resolve(options?.signal)
				return pendingPage.promise
			})
			const refreshing = hub["refreshServerCatalog"](connection)
			const rejected = expect(refreshing).rejects.toThrow()
			const signal = await started.promise
			client.request.mockClear()
			client.request.mockImplementation(async ({ method }) => catalogPage(method, "notification-latest"))
			publications.length = 0

			await notificationHandler(client, schema)()
			await rejected
			expect(signal?.aborted).toBe(true)
			expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["notification-latest"])
			expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["notification-latest"])
			expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual([
				"notification-latest",
			])
			expect(client.request.mock.calls.map(([request]) => request.method)).toEqual(methods)
			expect(publications).toHaveLength(1)
			pendingPage.resolve(catalogPage("tools/list", "stale-last"))
			await pendingPage.promise
			expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["notification-latest"])
			expect(connection.server.status).toBe("connected")
			expect(connection.server.error).toBe("")
		},
	)

	it("coalesces a notification burst during initial pagination and completes with the latest full catalog", async () => {
		const client = createClient()
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementationOnce(async ({ method }) => catalogPage(method, "stale-first", "stale-last"))
		client.request.mockImplementationOnce(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		const signal = await started.promise
		client.request.mockClear()
		client.request.mockImplementation(async ({ method }) => catalogPage(method, "latest-initial"))
		const changed = notificationHandler(client, ToolListChangedNotificationSchema)
		const notifications = Array.from({ length: 40 }, () => changed())

		await Promise.all(notifications)
		await connecting
		const connection = connectionFor(hub)
		expect(signal?.aborted).toBe(true)
		expect(connection.server.status).toBe("connected")
		expect(connection.server.error).toBe("")
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["latest-initial"])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["latest-initial"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["latest-initial"])
		expect(client.request.mock.calls.map(([request]) => request.method)).toEqual(methods)
		pendingPage.resolve(catalogPage("tools/list", "stale-last", "another"))
		await pendingPage.promise
		expect(client.request).toHaveBeenCalledTimes(3)
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["latest-initial"])
	})

	it("retains required full discovery when a tool-grant change supersedes initial resource pagination", async () => {
		const client = createClient("restricted")
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementation(async ({ method, params }, _schema, options) => {
			if (method === "resources/list") {
				if (!params) return catalogPage(method, "old-resource", "old-last")
				started.resolve(options?.signal)
				return pendingPage.promise
			}
			return catalogPage(method, "restricted")
		})
		mocks.clients.push(client)
		writeSettings("global", config)
		const connecting = hub.updateServerConnections({ shared: config })
		const signal = await started.promise
		client.request.mockClear()
		client.request.mockImplementation(async ({ method }) => catalogPage(method, "restricted"))

		await hub.toggleToolAlwaysAllow("shared", "global", "restricted", true)
		await connecting
		const connection = connectionFor(hub)
		expect(signal?.aborted).toBe(true)
		expect(connection.server.status).toBe("connected")
		expect(connection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow])).toEqual([["restricted", true]])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["restricted"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["restricted"])
		expect(client.request.mock.calls.map(([request]) => request.method)).toEqual(methods)
		pendingPage.resolve(catalogPage("resources/list", "stale-resource"))
		await pendingPage.promise
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["restricted"])
	})

	it("preserves a pending resource invalidation when a tool-grant refresh supersedes notification discovery", async () => {
		const client = createClient("restricted")
		const connection = await connect(client)
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementation(async ({ method, params }, _schema, options) => {
			if (method === "resources/list") {
				if (!params) return catalogPage(method, "invalidated-first", "invalidated-last")
				started.resolve(options?.signal)
				return pendingPage.promise
			}
			return catalogPage(method, "restricted")
		})
		const notification = notificationHandler(client, ResourceListChangedNotificationSchema)()
		const signal = await started.promise
		client.request.mockClear()
		client.request.mockImplementation(async ({ method }) =>
			catalogPage(method, method === "tools/list" ? "restricted" : "grant-refreshed-resource"),
		)

		await hub.toggleToolAlwaysAllow("shared", "global", "restricted", true)
		await notification
		expect(signal?.aborted).toBe(true)
		expect(connection.server.tools?.map((tool) => [tool.name, tool.alwaysAllow])).toEqual([["restricted", true]])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["grant-refreshed-resource"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual([
			"grant-refreshed-resource",
		])
		expect(client.request.mock.calls.map(([request]) => request.method)).toEqual(methods)
		pendingPage.resolve(catalogPage("resources/list", "stale-invalidated"))
		await pendingPage.promise
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["grant-refreshed-resource"])
		expect(connection.server.status).toBe("connected")
	})

	it("coalesces invalidations during an owned notification refresh into one follow-up", async () => {
		const client = createClient()
		const connection = await connect(client)
		const previousTools = connection.server.tools
		const pendingPage = deferred<CatalogResult>()
		const started = deferred<AbortSignal | undefined>()
		client.request.mockImplementationOnce(async ({ method }) => catalogPage(method, "invalidated-first", "last"))
		client.request.mockImplementationOnce(async (_request, _schema, options) => {
			started.resolve(options?.signal)
			return pendingPage.promise
		})
		const changed = notificationHandler(client, ResourceListChangedNotificationSchema)
		const firstNotification = changed()
		const signal = await started.promise
		expect(connection.server.tools).toBe(previousTools)
		client.request.mockClear()
		client.request.mockImplementation(async ({ method }) => catalogPage(method, "latest-follow-up"))
		const notifications = Array.from({ length: 40 }, () => changed())

		await Promise.all([firstNotification, ...notifications])
		expect(signal?.aborted).toBe(true)
		expect(client.request.mock.calls.map(([request]) => request.method)).toEqual(methods)
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["latest-follow-up"])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["latest-follow-up"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["latest-follow-up"])
		pendingPage.resolve(catalogPage("tools/list", "invalidated-last"))
		await pendingPage.promise
		expect(client.request).toHaveBeenCalledTimes(3)
	})

	it("waits for queued invalidation when the previous refresh has already fulfilled", async () => {
		const client = createClient()
		const connection = await connect(client)
		client.request.mockImplementation(async ({ method }) => catalogPage(method, "completed-refresh"))
		const refresh = hub["refreshServerCatalog"](connection)
		const finalPage = deferred<CatalogResult>()
		const started = deferred<void>()
		const notification = refresh.then(() => {
			client.request.mockImplementation(async ({ method }) => {
				if (method === "resources/templates/list") {
					started.resolve()
					return finalPage.promise
				}
				return catalogPage(method, "latest-queued")
			})
			return notificationHandler(client, ToolListChangedNotificationSchema)()
		})
		let finished = false
		const waiting = hub["waitForCurrentCatalog"](connection, refresh).then(() => {
			finished = true
		})
		await started.promise

		expect(finished).toBe(false)
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["completed-refresh"])
		finalPage.resolve(catalogPage("resources/templates/list", "latest-queued"))
		await Promise.all([waiting, notification])
		expect(finished).toBe(true)
		expect(connection.server.tools?.map((tool) => tool.name)).toEqual(["latest-queued"])
		expect(connection.server.resources?.map((resource) => resource.name)).toEqual(["latest-queued"])
		expect(connection.server.resourceTemplates?.map((template) => template.name)).toEqual(["latest-queued"])
	})

	describe.each([
		["resources/list", "listResources"],
		["resources/templates/list", "listResourceTemplates"],
	] as const)("explicit one-page %s requests", (method, listMethod) => {
		it.each([undefined, "", "opaque-next"])("preserves cursor %j and returns exactly one page", async (cursor) => {
			const client = createClient()
			const connection = await connect(client)
			const previous = [connection.server.resources, connection.server.resourceTemplates]
			const response = catalogPage(method, "requested", "")
			client.request.mockClear()
			client.request.mockResolvedValue(response)

			expect(await hub[listMethod]("shared", cursor, "global")).toEqual(response)
			expect(client.request).toHaveBeenCalledTimes(1)
			expect(client.request.mock.calls[0][0]).toEqual(
				cursor === undefined ? { method } : { method, params: { cursor } },
			)
			expect(connection.server.resources).toBe(previous[0])
			expect(connection.server.resourceTemplates).toBe(previous[1])
		})

		it("rejects promptly when the caller aborts even if the server ignores its signal", async () => {
			const client = createClient()
			await connect(client)
			const pendingPage = deferred<CatalogResult>()
			client.request.mockClear()
			client.request.mockReturnValue(pendingPage.promise)
			const controller = new AbortController()
			const reason = new Error("user cancelled resource listing")
			const listing = hub[listMethod]("shared", "", "global", controller.signal)
			const rejected = expect(listing).rejects.toBe(reason)
			controller.abort(reason)

			await rejected
			expect(client.request.mock.calls[0][2]?.signal?.aborted).toBe(true)
			pendingPage.resolve(catalogPage(method, "late", "later"))
			await pendingPage.promise
			expect(client.request).toHaveBeenCalledTimes(1)
		})

		it("rejects an already-aborted caller before dispatch", async () => {
			const client = createClient()
			await connect(client)
			client.request.mockClear()
			const controller = new AbortController()
			const reason = new Error("already cancelled")
			controller.abort(reason)

			await expect(hub[listMethod]("shared", "", "global", controller.signal)).rejects.toBe(reason)
			expect(client.request).not.toHaveBeenCalled()
		})

		it("rejects an oversized UTF-8 input cursor before dispatch", async () => {
			const client = createClient()
			await connect(client)
			client.request.mockClear()
			const cursor = "é".repeat(MAX_MCP_PAGINATION_CURSOR_BYTES / 2 + 1)

			await expect(hub[listMethod]("shared", cursor, "global")).rejects.toThrow("cursor")
			expect(client.request).not.toHaveBeenCalled()
		})

		it("cancels an in-flight explicit page when its source-specific connection is deleted", async () => {
			const client = createClient()
			await connect(client)
			const pendingPage = deferred<CatalogResult>()
			client.request.mockClear()
			client.request.mockReturnValue(pendingPage.promise)
			const listing = hub[listMethod]("shared", "", "global")
			const rejected = expect(listing).rejects.toThrow()

			await hub.deleteConnection("shared", "global")
			await rejected
			expect(client.request.mock.calls[0][2]?.signal?.aborted).toBe(true)
			pendingPage.resolve(catalogPage(method, "late"))
			await pendingPage.promise
			expect(hub.connections).toEqual([])
		})
	})
})
