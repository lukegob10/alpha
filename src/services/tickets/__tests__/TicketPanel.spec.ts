import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { TicketPanel } from "../TicketPanel"
import type { AlphaProvider } from "../../../core/webview/AlphaProvider"
import { t } from "../../../i18n"
import { TicketStore } from "../TicketStore"
vi.mock("../TicketTaskLink", () => ({ workOnTicket: vi.fn() }))
vi.mock("vscode", () => ({
	commands: { executeCommand: vi.fn() },
	workspace: {
		workspaceFolders: [],
		onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
		createFileSystemWatcher: vi.fn(() => ({
			dispose: vi.fn(),
			onDidCreate: vi.fn(() => ({ dispose: vi.fn() })),
			onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
			onDidDelete: vi.fn(() => ({ dispose: vi.fn() })),
		})),
	},
	window: { registerWebviewPanelSerializer: vi.fn(() => ({ dispose: vi.fn() })), createWebviewPanel: vi.fn() },
	ExtensionMode: { Production: 1, Development: 2, Test: 3 },
	CancellationError: class CancellationError extends Error {},
	ViewColumn: { Beside: 2 },
	env: { language: "en" },
	Uri: { joinPath: vi.fn(() => "asset"), file: vi.fn((fsPath) => ({ scheme: "file", fsPath })) },
	RelativePattern: vi.fn(),
}))
beforeEach(() => {
	vi.clearAllMocks()
	vi.spyOn(vscode.workspace, "workspaceFolders", "get").mockReturnValue([])
	vi.spyOn(TicketStore, "initializeWorkspace").mockResolvedValue()
})
afterEach(() => vi.restoreAllMocks())

function deferred<T = void>() {
	let resolve!: (value: T) => void
	let reject!: (error: Error) => void
	const promise = new Promise<T>((done, fail) => {
		resolve = done
		reject = fail
	})
	return { promise, resolve, reject }
}
function setupProject() {
	vi.spyOn(vscode.workspace, "workspaceFolders", "get").mockReturnValue([
		{ name: "Project", index: 0, uri: { scheme: "file", fsPath: "/project" } as vscode.Uri },
	])
	const result = { tickets: [{ id: "ticket", name: "Still here" }], total: 1, invalidFiles: [] }
	const store = {
		projectId: "project",
		workspace: "/project",
		directory: "/tickets/project",
		prepareReferences: vi.fn().mockResolvedValue(undefined),
		list: vi.fn().mockResolvedValue(result),
		create: vi.fn(),
		delete: vi.fn(),
		read: vi.fn(),
		relations: vi.fn(),
	}
	vi.spyOn(TicketStore, "forWorkspace").mockResolvedValue(store as unknown as TicketStore)
	return { store, result }
}
function createPanel(provider: Partial<AlphaProvider> = {}) {
	let receive: (message: unknown) => void = () => {}
	let close: () => void = () => {}
	const webview = {
		options: {},
		html: "",
		cspSource: "test",
		asWebviewUri: vi.fn(),
		postMessage: vi.fn(),
		onDidReceiveMessage: vi.fn((callback) => {
			receive = callback
			return { dispose: vi.fn() }
		}),
	}
	const nativePanel = {
		webview,
		reveal: vi.fn(),
		dispose: vi.fn(() => close()),
		onDidDispose: vi.fn((callback) => {
			close = callback
			return { dispose: vi.fn() }
		}),
	}
	vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(nativePanel as unknown as vscode.WebviewPanel)
	const panel = new TicketPanel(
		{
			subscriptions: [],
			extensionUri: "extension",
			extensionMode: vscode.ExtensionMode.Production,
		} as unknown as vscode.ExtensionContext,
		provider as AlphaProvider,
	)
	return { panel, webview, receive: (message: unknown) => receive(message), nativePanel }
}
const listRequest = (requestId: string, project = "project") => ({
	type: "ticketRequest",
	requestId,
	project,
	operation: { action: "list", input: {} },
})
const ticketTarget = { project: "project", id: "a97392fe-59bf-4f80-8a10-51b2cb62a38f" }
const otherTicketTarget = { project: "project", id: "04ccd42a-0cbd-4d7a-aa23-b9762253a897" }

describe("ticket panel navigation", () => {
	it("passes the selected status and creation ID to the editor create transaction", async () => {
		const { store } = setupProject()
		const input = { name: "New ticket" }
		const creationId = ticketTarget.id
		const result = { ...input, status: "complete" }
		store.create.mockResolvedValue(result)
		const { panel, webview, receive } = createPanel()
		const ready = deferred()
		const response = deferred<unknown>()
		webview.postMessage.mockImplementation(async (message) => {
			if (message.type === "ticketProjects") ready.resolve()
			if (message.type === "ticketResponse") response.resolve(message)
			return true
		})
		try {
			await panel.open()
			receive({ type: "ticketsReady" })
			await ready.promise
			receive({
				type: "ticketRequest",
				requestId: "create",
				project: "project",
				operation: { action: "create", input, initialStatus: "complete", creationId },
			})
			await expect(response.promise).resolves.toEqual({ type: "ticketResponse", requestId: "create", result })
			expect(store.create).toHaveBeenCalledExactlyOnceWith(input, undefined, "complete", creationId)
		} finally {
			panel.dispose()
		}
	})

	it.each([true, false])("validates linked conversation membership (linked: %s)", async (linked) => {
		const { store } = setupProject()
		store.read.mockResolvedValue({ linkedTaskIds: linked ? ["linked-task"] : ["other-task"] })
		const showTaskWithId = vi.fn().mockResolvedValue(undefined)
		const { panel, webview, receive } = createPanel({ showTaskWithId })
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		receive({
			type: "ticketRequest",
			requestId: "linked",
			project: "project",
			operation: { action: "openLinkedTask", id: "a97392fe-59bf-4f80-8a10-51b2cb62a38f", taskId: "linked-task" },
		})
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: "ticketResponse", requestId: "linked" }),
			),
		)
		if (linked) expect(showTaskWithId).toHaveBeenCalledExactlyOnceWith("linked-task")
		else {
			expect(showTaskWithId).not.toHaveBeenCalled()
			expect(webview.postMessage).toHaveBeenCalledWith({
				type: "ticketResponse",
				requestId: "linked",
				error: "This conversation is not linked to the ticket",
			})
		}
		panel.dispose()
	})
	it("loads relations through the selected project store", async () => {
		const { store } = setupProject()
		const relations = { children: [{ id: "child", name: "Direct child" }] }
		store.relations.mockResolvedValue(relations)
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		const id = "a97392fe-59bf-4f80-8a10-51b2cb62a38f"
		receive({
			type: "ticketRequest",
			requestId: "relations",
			project: "project",
			operation: { action: "relations", id },
		})
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith({
				type: "ticketResponse",
				requestId: "relations",
				result: relations,
			}),
		)
		expect(store.relations).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal))
		panel.dispose()
	})
	it.each([undefined, null, { preserveFocus: false }, { preserveFocus: true }])(
		"opens and reveals the ticket board with command menu context %j",
		async (context) => {
			const { panel, nativePanel, webview, receive } = createPanel()
			await panel.open(context)
			expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce()
			expect(webview.html).toContain('data-view="tickets"')
			expect(webview.html).toContain("'strict-dynamic'")
			expect(webview.html).toMatch(/<script nonce="[A-Za-z0-9]+" type="module"/)
			receive({ type: "ticketsReady" })
			await vi.waitFor(() =>
				expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
			)
			await panel.open(context)
			expect(nativePanel.reveal).toHaveBeenCalledOnce()
			expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce()
			expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ticketOpen" }))
			panel.dispose()
		},
	)

	it.each([{}, { project: "project" }, { preserveFocus: false, project: "project", id: "invalid" }])(
		"still rejects malformed ticket targets %j",
		async (target) => {
			const { panel, nativePanel } = createPanel()
			await panel.open(target)
			expect(vscode.window.createWebviewPanel).not.toHaveBeenCalled()
			await panel.open()
			await panel.open(target)
			expect(nativePanel.reveal).not.toHaveBeenCalled()
			panel.dispose()
		},
	)

	it("publishes deletion and refresh only after the selected store commits", async () => {
		const { store } = setupProject()
		const pending = deferred()
		const ticket = { id: "a97392fe-59bf-4f80-8a10-51b2cb62a38f", revision: "revision", name: "Delete this" }
		store.delete.mockImplementation(async () => {
			await pending.promise
			return ticket
		})
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		receive({
			type: "ticketRequest",
			requestId: "delete",
			project: "project",
			operation: { action: "delete", input: { id: ticket.id, expectedRevision: ticket.revision } },
		})
		await vi.waitFor(() =>
			expect(store.delete).toHaveBeenCalledExactlyOnceWith({ id: ticket.id, expectedRevision: ticket.revision }),
		)
		expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ticketChanged" }))
		pending.resolve()
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith({ type: "ticketChanged", project: "project" }),
		)
		expect(webview.postMessage.mock.calls.slice(-2)).toEqual([
			[{ type: "ticketResponse", requestId: "delete", result: ticket }],
			[{ type: "ticketChanged", project: "project" }],
		])
		panel.dispose()
	})

	it("returns a failed deletion without reporting a committed change", async () => {
		const { store } = setupProject()
		store.delete.mockRejectedValue(new Error("Ticket changed; reload before deleting"))
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		receive({
			type: "ticketRequest",
			requestId: "stale-delete",
			project: "project",
			operation: { action: "delete", input: { id: "PRO-01", expectedRevision: "stale" } },
		})
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith({
				type: "ticketResponse",
				requestId: "stale-delete",
				error: "Ticket changed; reload before deleting",
			}),
		)
		expect(store.delete).toHaveBeenCalledExactlyOnceWith({ id: "PRO-01", expectedRevision: "stale" })
		expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ticketChanged" }))
		panel.dispose()
	})

	it("rejects unknown projects and revision-free delete requests", async () => {
		const { store } = setupProject()
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		receive({
			type: "ticketRequest",
			requestId: "invalid-delete",
			project: "project",
			operation: { action: "delete", input: { id: "PRO-01" } },
		})
		receive({
			type: "ticketRequest",
			requestId: "foreign-delete",
			project: "other-project",
			operation: { action: "delete", input: { id: "PRO-01", expectedRevision: "revision" } },
		})
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith({
				type: "ticketResponse",
				requestId: "foreign-delete",
				error: "Open the ticket's project workspace first",
			}),
		)
		expect(store.delete).not.toHaveBeenCalled()
		expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ticketChanged" }))
		panel.dispose()
	})

	it("keeps the latest discovery snapshot when an older load fails late", async () => {
		const { store, result } = setupProject()
		const previous = deferred()
		store.prepareReferences.mockReturnValueOnce(previous.promise)
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() => expect(store.prepareReferences).toHaveBeenCalledOnce())
		receive(listRequest("waiting"))
		vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls.at(-1)![0]({ added: [], removed: [] })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		previous.reject(new Error("Obsolete discovery failed"))
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith({ type: "ticketResponse", requestId: "waiting", result }),
		)
		expect(webview.postMessage.mock.calls.filter(([message]) => message.error)).toEqual([])
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledOnce()
		panel.dispose()
	})
	it("skips reference preparation when a project load is superseded before resolving its store", async () => {
		const { store } = setupProject()
		const previous = deferred<TicketStore>()
		vi.mocked(TicketStore.forWorkspace).mockReturnValueOnce(previous.promise)
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		expect(TicketStore.forWorkspace).toHaveBeenCalledOnce()
		vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls.at(-1)![0]({ added: [], removed: [] })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		previous.resolve(store as unknown as TicketStore)
		await previous.promise
		expect(store.prepareReferences).toHaveBeenCalledOnce()
		panel.dispose()
	})
	it.each(["list", "read", "relations"] as const)("cancels %s when its panel is replaced", async (action) => {
		const { store, result } = setupProject()
		const reading = deferred<typeof result>()
		const read = store[action]
		read.mockResolvedValue(result).mockReturnValueOnce(reading.promise)
		const operation =
			action === "list" ? { action, input: {} } : { action, id: "a97392fe-59bf-4f80-8a10-51b2cb62a38f" }
		const request = (requestId: string) => ({ type: "ticketRequest", requestId, project: "project", operation })
		const { panel, webview, receive, nativePanel } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		receive(request("old"))
		await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
		const signal = read.mock.calls[0][1]
		expect(signal?.aborted).toBe(false)
		nativePanel.dispose()
		expect(signal?.aborted).toBe(true)
		const nextWebview = { ...webview, postMessage: vi.fn() }
		vi.mocked(vscode.window.createWebviewPanel).mockReturnValue({
			...nativePanel,
			webview: nextWebview,
		} as unknown as vscode.WebviewPanel)
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(nextWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		reading.resolve(result)
		receive(request("new"))
		await vi.waitFor(() =>
			expect(nextWebview.postMessage).toHaveBeenCalledWith({ type: "ticketResponse", requestId: "new", result }),
		)
		expect(nextWebview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: "old" }))
		expect(read.mock.calls[1][1]?.aborted).toBe(false)
		panel.dispose()
	})
	it("waits for project initialization before handling a restored list request", async () => {
		const { store, result } = setupProject()
		const preparation = deferred()
		store.prepareReferences.mockReturnValue(preparation.promise)
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() => expect(store.prepareReferences).toHaveBeenCalled())
		receive(listRequest("restored"))
		expect(webview.postMessage.mock.calls.filter(([message]) => message.type === "ticketResponse")).toEqual([])
		preparation.resolve()
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith({ type: "ticketResponse", requestId: "restored", result }),
		)
		panel.dispose()
	})
	it.each(["opening", "preparing"] as const)(
		"keeps a healthy project usable when %s a sibling fails",
		async (failure) => {
			const { store, result } = setupProject()
			const damaged = { name: "Damaged", index: 0, uri: vscode.Uri.file("/damaged") }
			const healthy = { name: "Healthy", index: 1, uri: vscode.Uri.file("/project") }
			vi.spyOn(vscode.workspace, "workspaceFolders", "get").mockReturnValue([damaged, healthy])
			const error = new Error("damaged ticket storage")
			vi.mocked(TicketStore.initializeWorkspace).mockRejectedValueOnce(error)
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.mocked(TicketStore.forWorkspace).mockImplementation(async (workspace) => {
				if (workspace === healthy.uri.fsPath) return store as unknown as TicketStore
				if (failure === "opening") throw error
				return { prepareReferences: vi.fn().mockRejectedValue(error) } as unknown as TicketStore
			})
			const { panel, webview, receive } = createPanel()
			const projects = deferred<unknown>()
			const response = deferred<unknown>()
			webview.postMessage.mockImplementation((message) => {
				if (message.type === "ticketProjects") projects.resolve(message)
				if (message.type === "ticketResponse") response.resolve(message)
			})
			try {
				await panel.open()
				receive({ type: "ticketsReady" })
				receive(listRequest("healthy"))
				await expect(projects.promise).resolves.toEqual({
					type: "ticketProjects",
					language: "en",
					projects: [{ id: store.projectId, name: "project" }],
					error: t("common:ticketNavigation.unavailableProjects", { projects: "Damaged" }),
				})
				await expect(response.promise).resolves.toEqual({
					type: "ticketResponse",
					requestId: "healthy",
					result,
				})
				expect(TicketStore.initializeWorkspace).toHaveBeenCalledWith(
					healthy.uri.fsPath,
					expect.any(AbortSignal),
				)
			} finally {
				panel.dispose()
			}
		},
	)

	it("waits for workspace refresh and rejects projects actually removed from the workspace", async () => {
		const { store, result } = setupProject()
		const { panel, webview, receive } = createPanel()
		await panel.open()
		receive({ type: "ticketsReady" })
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ticketProjects" })),
		)
		const preparation = deferred()
		store.prepareReferences.mockReturnValue(preparation.promise)
		const workspaceChanged = vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls.at(-1)![0]
		workspaceChanged({ added: [], removed: [] })
		await vi.waitFor(() => expect(store.prepareReferences).toHaveBeenCalledTimes(2))
		receive(listRequest("refresh"))
		expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: "refresh" }))
		preparation.resolve()
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith({ type: "ticketResponse", requestId: "refresh", result }),
		)
		vi.spyOn(vscode.workspace, "workspaceFolders", "get").mockReturnValue([])
		workspaceChanged({ added: [], removed: [] })
		receive(listRequest("removed"))
		await vi.waitFor(() =>
			expect(webview.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ requestId: "removed", error: "Open the ticket's project workspace first" }),
			),
		)
		panel.dispose()
	})
	it("finishes a targeted open only after project discovery and renderer acceptance", async () => {
		const { store } = setupProject()
		const preparing = deferred()
		const prepared = deferred()
		store.prepareReferences.mockImplementation(() => {
			preparing.resolve()
			return prepared.promise
		})
		const { panel, webview, receive } = createPanel()
		const posted = deferred<string>()
		webview.postMessage.mockImplementation((message) => {
			if (message.type === "ticketOpen") posted.resolve(message.requestId)
			return Promise.resolve(true)
		})

		try {
			const result = vi.fn()
			const opening = panel.open(ticketTarget)
			void opening.then(result, result)
			await panel.open()
			receive({ type: "ticketsReady" })
			await preparing.promise
			expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ticketOpen" }))
			expect(result).not.toHaveBeenCalled()

			prepared.resolve()
			const requestId = await posted.promise
			expect(webview.postMessage).toHaveBeenCalledWith({ type: "ticketOpen", requestId, target: ticketTarget })
			receive({ type: "ticketOpenAccepted", requestId: otherTicketTarget.id })
			await Promise.resolve()
			expect(result).not.toHaveBeenCalled()
			receive({ type: "ticketOpenAccepted", requestId })
			await opening
			expect(result).toHaveBeenCalledOnce()
		} finally {
			panel.dispose()
		}
	})

	it("cancels superseded and closed requests without reusing an older receipt", async () => {
		const { panel, webview, receive, nativePanel } = createPanel()
		await panel.open()
		const firstPost = deferred<string>()
		webview.postMessage.mockImplementation((message) => {
			if (message.type === "ticketOpen" && message.target.id === ticketTarget.id) {
				firstPost.resolve(message.requestId)
			}
			return Promise.resolve(true)
		})

		try {
			const before = panel.open(ticketTarget)
			const superseded = expect(before).rejects.toBeInstanceOf(vscode.CancellationError)
			receive({ type: "ticketsReady" })
			const firstRequestId = await firstPost.promise
			const next = panel.open(otherTicketTarget)
			const closed = expect(next).rejects.toBeInstanceOf(vscode.CancellationError)
			await superseded
			expect(webview.postMessage).toHaveBeenLastCalledWith(
				expect.objectContaining({ type: "ticketOpen", target: otherTicketTarget }),
			)
			receive({ type: "ticketOpenAccepted", requestId: firstRequestId })
			nativePanel.dispose()
			await closed
		} finally {
			panel.dispose()
		}
	})

	it.each([
		["drops", () => Promise.resolve(false)],
		["rejects", () => Promise.reject(new Error("Ticket transport failed"))],
	])("rejects a targeted open when VS Code %s its message", async (_label, postTarget) => {
		const { panel, webview, receive } = createPanel()
		webview.postMessage.mockImplementation((message) =>
			message.type === "ticketOpen" ? postTarget() : Promise.resolve(true),
		)
		try {
			const opening = expect(panel.open(ticketTarget)).rejects.toThrow(t("common:ticketNavigation.undelivered"))
			receive({ type: "ticketsReady" })
			await opening
		} finally {
			panel.dispose()
		}
	})

	it("times out when a live webview does not accept the delivered request", async () => {
		vi.useFakeTimers()
		const { panel, webview, receive } = createPanel()
		const posted = deferred()
		webview.postMessage.mockImplementation((message) => {
			if (message.type === "ticketOpen") posted.resolve()
			return Promise.resolve(true)
		})
		try {
			const opening = expect(panel.open(ticketTarget)).rejects.toThrow(t("common:ticketNavigation.timeout"))
			receive({ type: "ticketsReady" })
			await posted.promise
			await vi.advanceTimersByTimeAsync(30_000)
			await opening
		} finally {
			panel.dispose()
			vi.useRealTimers()
		}
	})
})
