import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WebviewMessage } from "@alpha-code/types"
import type * as vscode from "vscode"

vi.mock("../webviewMessageHandler", () => ({ webviewMessageHandler: vi.fn() }))

import { AlphaProvider } from "../AlphaProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"
import * as workspacePath from "../../../utils/path"

function deferred() {
	let resolve!: () => void
	let reject!: (error: Error) => void
	const promise = new Promise<void>((accept, fail) => {
		resolve = accept
		reject = fail
	})
	return { promise, resolve, reject }
}

const drain = () => new Promise<void>((resolve) => setImmediate(resolve))

function fixture() {
	const getActiveTaskId = vi.fn<() => string | undefined>(() => "task-one")
	const tasks = new Map<string, { taskId: string; cwd: string }>()
	const getLiveTask = vi.fn((taskId: string): { taskId: string; cwd: string } | undefined => {
		if (!tasks.has(taskId)) tasks.set(taskId, { taskId, cwd: `/workspace/${taskId}` })
		return tasks.get(taskId)
	})
	let cwd = "/workspace"
	let attached = true
	const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), {
		taskSessions: { getOwnedTasks: () => [] },
		taskStack: [],
		subagentRunFinalizations: new Map(),
		webviewMessageQueue: Promise.resolve(),
		taskControlMessageQueues: new Map(),
		immediateWebviewOperations: new Set(),
		webviewDisposables: [],
		webviewLaunchWaiters: new Set(),
		publishedTaskTranscriptRevisions: new Map(),
		getActiveTaskId,
		getCurrentTask: () => {
			const taskId = getActiveTaskId()
			return taskId ? getLiveTask(taskId) : undefined
		},
		getLiveTask,
		clearWebviewFocus: vi.fn(),
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		log: vi.fn(),
	})
	Object.defineProperty(provider, "cwd", { get: () => cwd })
	let receive!: (message: WebviewMessage) => Promise<void> | undefined
	const webview = {
		onDidReceiveMessage: (handler: typeof receive) => {
			receive = handler
			return { dispose: vi.fn() }
		},
	} as unknown as vscode.Webview
	Reflect.get(provider, "setWebviewMessageListener").call(
		provider,
		webview,
		() => attached && Reflect.get(provider, "_disposed") !== true,
	)
	return {
		provider,
		receive,
		getActiveTaskId,
		getLiveTask,
		setCwd: (next: string) => (cwd = next),
		detach: () => {
			attached = false
			Reflect.get(provider, "clearWebviewResources").call(provider)
		},
	}
}

function fileSearch(requestId: string, taskId?: string): WebviewMessage {
	return { type: "searchFiles", requestId, query: requestId, ...(taskId ? { taskId } : {}) }
}

function dispatchedFileRequests() {
	return vi
		.mocked(webviewMessageHandler)
		.mock.calls.map(([, message]) => message)
		.filter((message) => message.type === "searchFiles")
}

function fileSearchOptions(requestId: string) {
	return vi.mocked(webviewMessageHandler).mock.calls.find(([, message]) => message.requestId === requestId)?.[2]
		?.fileSearch
}

beforeEach(() => {
	vi.mocked(webviewMessageHandler).mockReset()
})

describe("commit picker provider dispatch", () => {
	const query = (requestId: string): WebviewMessage => ({ type: "searchCommits", requestId, query: requestId })
	const calls = () =>
		vi.mocked(webviewMessageHandler).mock.calls.filter(([, message]) => message.type === "searchCommits")

	it("keeps speculative lookups off task submission and searches only the latest pending query", async () => {
		const entered = deferred()
		const held = deferred()
		const submitted = vi.fn()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "r") {
				entered.resolve()
				await held.promise
			}
			if (message.type === "newTask") submitted()
		})
		const { receive, setCwd } = fixture()
		const first = receive(query("r"))
		await entered.promise
		const later = ["re", "rep", "repa", "repai", "repair"].map((requestId) => receive(query(requestId)))
		setCwd("/different-workspace")
		const submission = receive({ type: "newTask", text: "Review this change" })
		await Promise.resolve()
		try {
			expect(submitted).toHaveBeenCalledOnce()
			expect(calls()[0]?.[2]?.commitSearch?.signal.aborted).toBe(true)
		} finally {
			held.resolve()
			await Promise.all([first, ...later, submission])
		}
		expect(calls().map(([, message]) => message.requestId)).toEqual(["r", "repair"])
		expect(calls()[1]?.[2]?.commitSearch?.cwd).toBe("/workspace")
	})

	it("cancels the active lookup and drops pending work when the view detaches", async () => {
		const entered = deferred()
		const held = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") {
				entered.resolve()
				await held.promise
			}
		})
		const { receive, detach } = fixture()
		const first = receive(query("first"))
		await entered.promise
		const latest = receive(query("latest"))
		detach()
		try {
			expect(calls()[0]?.[2]?.commitSearch?.signal.aborted).toBe(true)
		} finally {
			held.resolve()
			await Promise.all([first, latest])
		}
		expect(calls().map(([, message]) => message.requestId)).toEqual(["first"])
	})
})

describe("OpenAI model discovery dispatch", () => {
	const discovery = (requestId: string): WebviewMessage => ({
		type: "requestOpenAiModels",
		requestId,
		values: { baseUrl: "https://api.example.com/v1", apiKey: "test-key" },
	})
	const signalFor = (requestId: string) =>
		vi.mocked(webviewMessageHandler).mock.calls.find(([, message]) => message.requestId === requestId)?.[2]
			?.openAiModelDiscoverySignal
	const cancel = (requestId: string): WebviewMessage => ({ type: "cancelOpenAiModelDiscovery", requestId })

	it("cancels the admitted lookup on cleanup and ignores a repeated cancellation after its successor starts", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
		})
		const { receive } = fixture()
		const first = receive(discovery("first"))
		try {
			expect(signalFor("first")?.aborted).toBe(false)
			await receive(cancel("first"))
			expect(signalFor("first")?.aborted).toBe(true)
		} finally {
			blocked.resolve()
			await first
		}
		const successor = receive(discovery("successor"))
		await receive(cancel("first"))
		expect(signalFor("successor")?.aborted).toBe(false)
		await successor
	})

	it("drops a cancelled pending lookup while the superseded lookup is still settling", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
		})
		const { receive } = fixture()
		const first = receive(discovery("first"))
		const pending = receive(discovery("pending"))
		try {
			await receive(cancel("pending"))
			expect(signalFor("first")?.aborted).toBe(true)
		} finally {
			blocked.resolve()
			await Promise.all([first, pending])
		}
		expect(signalFor("pending")).toBeUndefined()
	})

	it("keeps the latest lookup off the settings write queue", async () => {
		const blocked = deferred()
		const saved = vi.fn()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
			if (message.type === "customInstructions") saved()
		})
		const { receive } = fixture()
		const first = receive(discovery("first"))
		await drain()
		const superseded = receive(discovery("superseded"))
		const latest = receive(discovery("latest"))
		const save = receive({ type: "customInstructions", text: "new settings" })
		await drain()
		try {
			expect(saved).toHaveBeenCalledOnce()
			expect(signalFor("first")?.aborted).toBe(true)
		} finally {
			blocked.resolve()
			await Promise.all([first, superseded, latest, save])
		}
		expect(vi.mocked(webviewMessageHandler).mock.calls.map(([, message]) => message.requestId)).toEqual([
			"first",
			undefined,
			"latest",
		])
	})

	it("cancels a lookup when its view detaches", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockReturnValue(blocked.promise)
		const { receive, detach } = fixture()
		const running = receive(discovery("first"))
		await drain()
		detach()
		try {
			expect(signalFor("first")?.aborted).toBe(true)
		} finally {
			blocked.resolve()
			await running
		}
	})
})

describe("file picker provider dispatch", () => {
	it("uses the draft workspace while an outgoing task is still active", async () => {
		const { receive, getLiveTask } = fixture()
		const getWorkspacePath = vi.spyOn(workspacePath, "getWorkspacePath").mockReturnValue("/current-draft-root")
		try {
			await receive({ type: "searchFiles", requestId: "draft", query: "file", workspaceScope: true })

			expect(dispatchedFileRequests()).toEqual([
				{ type: "searchFiles", requestId: "draft", query: "file", workspaceScope: true },
			])
			expect(fileSearchOptions("draft")?.cwd).toBe("/current-draft-root")
			expect(getLiveTask).not.toHaveBeenCalled()
		} finally {
			getWorkspacePath.mockRestore()
		}
	})

	it("coalesces twenty queries behind one joined reader while unrelated commands remain available", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
		})
		const { receive } = fixture()
		const first = receive(fileSearch("first"))
		await drain()
		const later = Array.from({ length: 19 }, (_, index) => receive(fileSearch(`query-${index + 1}`)))
		const mutation = receive({ type: "customInstructions", text: "current rules" })
		await drain()
		try {
			expect(fileSearchOptions("first")?.signal.aborted).toBe(true)
			expect(dispatchedFileRequests().map((message) => message.requestId)).toEqual(["first"])
			expect(
				vi
					.mocked(webviewMessageHandler)
					.mock.calls.some(([, message]) => message.type === "customInstructions"),
			).toBe(true)
		} finally {
			blocked.resolve()
			await Promise.all([first, ...later, mutation])
		}
		expect(dispatchedFileRequests().map((message) => message.requestId)).toEqual(["first", "query-19"])
	})

	it("admits file lookup during a queued command without changing command ordering", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.type === "customInstructions") await blocked.promise
		})
		const { receive } = fixture()
		const firstMutation = receive({ type: "customInstructions", text: "first" })
		await drain()
		const secondMutation = receive({ type: "mode", text: "architect" })
		const lookup = receive(fileSearch("lookup"))
		await drain()
		try {
			expect(dispatchedFileRequests()).toHaveLength(1)
			expect(vi.mocked(webviewMessageHandler).mock.calls.some(([, message]) => message.type === "mode")).toBe(
				false,
			)
		} finally {
			blocked.resolve()
			await Promise.all([firstMutation, secondMutation, lookup])
		}
		expect(vi.mocked(webviewMessageHandler).mock.calls.at(-1)?.[1].type).toBe("mode")
	})

	it("isolates file queries from another provider and from ticket lookup in the same conversation", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
		})
		const firstView = fixture()
		const otherView = fixture()
		const first = firstView.receive(fileSearch("first"))
		await drain()
		const sibling = otherView.receive(fileSearch("sibling"))
		const ticket = firstView.receive({ type: "searchTickets", requestId: "ticket", query: "ticket" })
		await drain()
		try {
			expect(dispatchedFileRequests().map((message) => message.requestId)).toEqual(["first", "sibling"])
			expect(fileSearchOptions("first")?.signal.aborted).toBe(false)
			expect(
				vi.mocked(webviewMessageHandler).mock.calls.some(([, message]) => message.type === "searchTickets"),
			).toBe(true)
		} finally {
			blocked.resolve()
			await Promise.all([first, sibling, ticket])
		}
	})

	it("captures the draft project before the latest pending query can outlive navigation", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
		})
		const { receive, getActiveTaskId, setCwd } = fixture()
		getActiveTaskId.mockReturnValue(undefined)
		const first = receive(fileSearch("first"))
		await drain()
		const latest = receive(fileSearch("latest"))
		setCwd("/different-project")
		blocked.resolve()
		await Promise.all([first, latest])
		expect(fileSearchOptions("latest")?.cwd).toBe("/workspace")
	})

	it("cancels discovery and drops pending queries when the owning webview is replaced", async () => {
		const blocked = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
		})
		const { receive, detach } = fixture()
		const first = receive(fileSearch("first"))
		await drain()
		const pending = receive(fileSearch("pending"))
		detach()
		try {
			expect(fileSearchOptions("first")?.signal.aborted).toBe(true)
			await receive(fileSearch("old-view"))
		} finally {
			blocked.resolve()
			await Promise.all([first, pending])
		}
		expect(dispatchedFileRequests().map((message) => message.requestId)).toEqual(["first"])
	})

	it("cancels file discovery before provider disposal joins the existing global queue", async () => {
		const blocked = deferred()
		const joining = deferred()
		vi.mocked(webviewMessageHandler).mockImplementation(async (_provider, message) => {
			if (message.requestId === "first") await blocked.promise
		})
		const { provider, receive } = fixture()
		const first = receive(fileSearch("first"))
		await drain()
		const pending = receive(fileSearch("pending"))
		Reflect.set(provider, "webviewMessageQueue", joining.promise)
		const disposal = provider.dispose()
		const failure = new Error("controlled global queue join failure")
		const rejected = expect(disposal).rejects.toBe(failure)
		try {
			expect(fileSearchOptions("first")?.signal.aborted).toBe(true)
		} finally {
			joining.reject(failure)
			await rejected
			blocked.resolve()
			await Promise.all([first, pending])
		}
		expect(dispatchedFileRequests().map((message) => message.requestId)).toEqual(["first"])
	})
})
