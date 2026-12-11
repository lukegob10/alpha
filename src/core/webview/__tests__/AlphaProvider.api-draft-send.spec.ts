import { describe, expect, it, vi } from "vitest"
import type * as vscode from "vscode"
import type { ExtensionMessage, WebviewMessage } from "@alpha-code/types"

import { AlphaProvider } from "../AlphaProvider"
import { TaskSessionRegistry } from "../TaskSessionRegistry"
import { API } from "../../../extension/api"
import type { Task } from "../../task/Task"

const draftId = "e1606243-3078-4b32-8eeb-51d3f2bea210"

function barrier() {
	let release!: () => void
	const promise = new Promise<void>((resolve) => (release = resolve))
	return { promise, release }
}

function createFixture(queue = Promise.resolve()) {
	let receive!: (message: WebviewMessage) => Promise<void> | undefined
	const postMessage = vi.fn<(message: ExtensionMessage) => Promise<boolean>>().mockResolvedValue(true)
	const webview = {
		postMessage,
		onDidReceiveMessage: (listener: typeof receive) => {
			receive = listener
			return { dispose: vi.fn() }
		},
	}
	const view = { webview }
	const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), {
		context: { subscriptions: [] },
		contextProxy: {},
		currentView: { type: "newTaskDraft", draftId },
		taskNavigationGeneration: 0,
		taskSessions: new TaskSessionRegistry(),
		webviewLaunched: true,
		webviewMessageQueue: queue,
		webviewDisposables: [],
		view,
		log: vi.fn(),
		clearWebviewFocus: vi.fn(),
		clearPublishedTaskTranscriptRevisions: vi.fn(),
		updateGlobalState: vi.fn().mockResolvedValue(undefined),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
	})
	const admit = vi.spyOn(provider, "createTask").mockResolvedValue({} as Task)
	provider["setWebviewMessageListener"](webview as unknown as vscode.Webview, () => Reflect.get(provider, "view") === view)
	const api = new API({ appendLine: vi.fn() } as unknown as vscode.OutputChannel, provider)
	const reply = (requestId: string, status: "accepted" | "busy" | "replaced" = "accepted") =>
		receive(
			status === "accepted"
				? { type: "apiDraftSendResponse", requestId, status, taskApprovalMode: "ask" }
				: { type: "apiDraftSendResponse", requestId, status },
		)
	return { api, provider, admit, postMessage, reply }
}

describe("public API draft admission", () => {
	it("waits for host admission and rejects a concurrent nonempty draft send", async () => {
		const { api, admit, postMessage, reply } = createFixture()
		const entered = barrier()
		const admission = barrier()
		admit.mockImplementation(async () => {
			entered.release()
			await admission.promise
			return {} as Task
		})
		const settled = vi.fn()
		const first = api.sendMessage("  Inspect the workspace  ").then(settled)
		const request = postMessage.mock.calls[0][0]
		expect(request).toMatchObject({ invoke: "sendToDraft", nativeChatInputTarget: { kind: "draft", draftId } })
		expect(settled).not.toHaveBeenCalled()

		const handling = reply(request.requestId!)
		await entered.promise
		expect(settled).not.toHaveBeenCalled()
		await expect(api.sendMessage("A distinct second prompt")).rejects.toThrow("already submitting")
		expect(admit).toHaveBeenCalledExactlyOnceWith(
			"Inspect the workspace",
			[],
			undefined,
			expect.objectContaining({ taskId: request.requestId, taskApprovalMode: "ask", preserveExisting: true }),
			undefined,
		)
		admission.release()
		await Promise.all([first, handling])
		expect(settled).toHaveBeenCalledOnce()
		await reply(request.requestId!)
		expect(admit).toHaveBeenCalledOnce()
	})

	it("surfaces rejected task admission and lets the same draft accept a later send", async () => {
		const { api, admit, postMessage, reply } = createFixture()
		const effect = barrier()
		const failure = new Error("Cannot persist the new task")
		admit.mockImplementationOnce(async () => {
			await effect.promise
			throw failure
		})
		const first = api.sendMessage("First submission")
		const rejection = expect(first).rejects.toBe(failure)
		const handling = reply(postMessage.mock.calls[0][0].requestId!)
		effect.release()
		await Promise.all([rejection, handling])

		const second = api.sendMessage("Second submission")
		await reply(postMessage.mock.lastCall![0].requestId!)
		await expect(second).resolves.toBeUndefined()
		expect(admit).toHaveBeenCalledTimes(2)
	})

	it.each(["busy", "replaced"] as const)("rejects a renderer response reporting %s", async (status) => {
		const { api, admit, postMessage, reply } = createFixture()
		const sending = api.sendMessage("Do not admit this")
		const rejection = expect(sending).rejects.toThrow(status === "busy" ? "already submitting" : "no longer selected")
		await reply(postMessage.mock.calls[0][0].requestId!, status)
		await rejection
		expect(admit).not.toHaveBeenCalled()
	})

	it("checks the receipt-time draft again after queued navigation", async () => {
		const queue = barrier()
		const { api, provider, admit, postMessage, reply } = createFixture(queue.promise)
		const sending = api.sendMessage("Never send this to the next draft")
		const rejection = expect(sending).rejects.toThrow("no longer selected")
		const handling = reply(postMessage.mock.calls[0][0].requestId!)
		Object.assign(provider, {
			currentView: { type: "newTaskDraft", draftId: "04319933-50ca-4ef1-8c66-d3004cafec9d" },
			taskNavigationGeneration: 1,
		})
		queue.release()
		await Promise.all([rejection, handling])
		expect(admit).not.toHaveBeenCalled()
	})

	it("rejects an unavailable transport and ignores its late response", async () => {
		const { api, admit, postMessage, reply } = createFixture()
		postMessage.mockResolvedValueOnce(false)
		await expect(api.sendMessage("Never delivered")).rejects.toThrow("did not receive")
		await reply(postMessage.mock.calls[0][0].requestId!)
		expect(admit).not.toHaveBeenCalled()
	})

	it("expires a posted request with no renderer response", async () => {
		vi.useFakeTimers()
		try {
			const { api, admit, postMessage, reply } = createFixture()
			const sending = api.sendMessage("Posted message")
			const rejection = expect(sending).rejects.toThrow("did not receive")
			await vi.advanceTimersByTimeAsync(5_000)
			await rejection
			await reply(postMessage.mock.calls[0][0].requestId!)
			expect(admit).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it("rejects a replaced attachment and ignores the previous renderer response", async () => {
		const { api, provider, admit, postMessage, reply } = createFixture()
		const sending = api.sendMessage("Do not admit this")
		const rejection = expect(sending).rejects.toThrow("webview closed")
		provider["clearWebviewResources"]()
		await rejection
		await reply(postMessage.mock.calls[0][0].requestId!)
		expect(admit).not.toHaveBeenCalled()
	})

	it("applies a draft-only Plan command without creating an empty task", async () => {
		const { api, provider, admit, postMessage, reply } = createFixture()
		const sending = api.sendMessage("/plan")
		await reply(postMessage.mock.calls[0][0].requestId!)
		await expect(sending).resolves.toBeUndefined()
		expect(provider.getNewTaskDraftMode()).toBe("architect")
		expect(admit).not.toHaveBeenCalled()
	})

	it("treats an empty draft send as a no-op", async () => {
		const { api, postMessage } = createFixture()
		await expect(api.sendMessage("  ", [])).resolves.toBeUndefined()
		expect(postMessage).not.toHaveBeenCalled()
	})
})
