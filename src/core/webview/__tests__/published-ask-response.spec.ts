import type { AlphaAsk, AlphaMessage } from "@alpha-code/types"

import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { Task } from "../../task/Task"
import type { AlphaProvider } from "../AlphaProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

function correlatedFixture(save: () => Promise<void>) {
	const queue = new MessageQueueService({ load: async () => [], save })
	const task = Object.assign(Object.create(Task.prototype), {
		taskId: "correlated-published-ask",
		workspacePath: process.cwd(),
		taskKind: "primary",
		abort: false,
		isInitialized: false,
		_started: false,
		alphaMessages: [],
		apiConversationHistory: [],
		activeAsk: { type: "followup", ts: 10 },
		messageQueueService: queue,
		cancelAutoApprovalTimeout: vi.fn(),
		resetMistakeRecoveryState: vi.fn(),
		checkpointSave: vi.fn(async () => undefined),
	}) as Task
	const provider = {
		getLiveTask: vi.fn(() => task),
		canAcceptTaskInput: vi.fn(() => true),
		getState: vi.fn(async () => ({})),
		postMessageToWebview: vi.fn(async () => {}),
		postTaskQueueToWebview: vi.fn(async () => {}),
		queueMessageForTaskDurably: vi.fn(
			async (_taskId: string, text: string, images?: string[], requestId?: string) =>
				Boolean(await queue.addMessageDurably(text, images, requestId)),
		),
		log: vi.fn(),
	} as unknown as AlphaProvider
	Object.assign(task, { providerRef: { deref: () => provider } })
	const message = {
		type: "askResponse" as const,
		taskId: task.taskId,
		askMessageTs: 10,
		askResponse: "messageResponse" as const,
		text: "Use this answer",
		requestId: "ask-receipt",
	}
	return { task, queue, provider, message }
}

describe("published ask response admission", () => {
	afterEach(() => vi.useRealTimers())

	it.each([undefined, "unknownResponse"])("rejects %s without consuming the active follow-up", async (response) => {
		const { task, provider, message } = correlatedFixture(async () => {})
		const reply = { type: message.type, taskId: message.taskId, askMessageTs: 10, requestId: message.requestId }
		if (response !== undefined) Reflect.set(reply, "askResponse", response)
		await webviewMessageHandler(provider, reply)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({ requestId: reply.requestId, status: "rejected" }),
			}),
		)
		expect(task.cancelAutoApprovalTimeout).not.toHaveBeenCalled()
		expect(task["askResponse"]).toBeUndefined()
	})

	it.each<AlphaAsk>(["followup", "completion_result", "resume_task", "resume_completed_task"])(
		"accepts a reply to %s before attention status is populated",
		async (askType) => {
			vi.useFakeTimers()
			const publication = deferred()
			const finishPublication = deferred()
			const task = Object.assign(Object.create(Task.prototype), {
				taskId: "published-ask-task",
				instanceId: "published-ask-instance",
				taskKind: "primary",
				workspacePath: "F:/alpha-fork/Alpha-Code",
				abort: false,
				taskCancellationController: new AbortController(),
				alphaMessages: [] as AlphaMessage[],
				messageQueueService: new MessageQueueService(),
				providerRef: { deref: () => undefined },
				addToAlphaMessages: vi.fn(async (message: AlphaMessage) => {
					task.alphaMessages.push(message)
					// The client can see the ask before the host finishes publishing its state.
					publication.resolve()
					await finishPublication.promise
				}),
				saveAlphaMessages: vi.fn(async () => undefined),
				updateAlphaMessage: vi.fn(async () => undefined),
				cancelAutoApprovalTimeout: vi.fn(),
				checkpointSave: vi.fn(async () => undefined),
				emit: vi.fn(),
			}) as Task
			const provider = {
				getLiveTask: vi.fn(() => task),
				canAcceptTaskInput: vi.fn(() => true),
				getState: vi.fn(async () => ({})),
				log: vi.fn(),
			} as unknown as AlphaProvider
			const pending = task.ask(askType, "Ready for a reply", false)
			void pending.catch(() => undefined)
			try {
				await Promise.race([
					publication.promise,
					pending.then(() => {
						throw new Error("Ask settled before its message was published")
					}),
				])
				const publishedAsk = task.alphaMessages.at(-1)!
				expect(publishedAsk.ask).toBe(askType)
				expect(task.getActiveAskTimestamp()).toBe(publishedAsk.ts)
				expect(task.taskAsk).toBeUndefined()
				await webviewMessageHandler(provider, {
					type: "askResponse",
					taskId: task.taskId,
					askMessageTs: publishedAsk.ts,
					askResponse: "messageResponse",
					text: "Continue with this answer",
					images: [],
				})
				finishPublication.resolve()
				await expect(pending).resolves.toMatchObject({
					response: "messageResponse",
					text: "Continue with this answer",
				})
			} finally {
				finishPublication.resolve()
				task.abort = true
				await vi.advanceTimersByTimeAsync(100)
				await pending.catch(() => undefined)
			}
		},
	)

	it("acknowledges a correlated ask reply only after durable admission and deduplicates retry", async () => {
		const started = deferred()
		const saved = deferred()
		const { task, queue, provider, message } = correlatedFixture(async () => {
			started.resolve()
			await saved.promise
		})
		const handling = webviewMessageHandler(provider, message)
		await Promise.race([
			started.promise,
			handling.then(() => {
				throw new Error("Handler settled before durable admission")
			}),
		])
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
		expect(task["askResponse"]).toBeUndefined()
		saved.resolve()
		await handling
		expect(provider.postMessageToWebview).toHaveBeenLastCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({
					requestId: "ask-receipt",
					command: "askResponse",
					status: "accepted",
				}),
			}),
		)
		expect(task["askResponseText"]).toBe("Use this answer")
		await webviewMessageHandler(provider, message)
		expect(queue.getClaimedMessageIds()).toEqual(["ask-receipt"])
	})

	it("rejects a correlated ask reply when durable admission fails and preserves the ask slot", async () => {
		const { task, queue, provider, message } = correlatedFixture(async () => {
			throw new Error("queue write failed")
		})
		await webviewMessageHandler(provider, message)
		expect(provider.postMessageToWebview).toHaveBeenLastCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({ command: "askResponse", status: "rejected" }),
			}),
		)
		expect(task["askResponse"]).toBeUndefined()
		expect(queue.getMessage("ask-receipt")).toBeUndefined()
	})

	it("durably admits an untargeted correlated reply during the turn-to-ask gap", async () => {
		const { task, queue, provider, message } = correlatedFixture(async () => {})
		Reflect.set(task, "activeAsk", undefined)
		await webviewMessageHandler(provider, { ...message, askMessageTs: undefined })
		expect(queue.messages.map((entry) => entry.id)).toEqual(["ask-receipt"])
		expect(provider.postMessageToWebview).toHaveBeenLastCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({ command: "askResponse", status: "accepted" }),
			}),
		)
	})

	it("keeps durable acceptance when async-card annotation fails", async () => {
		const { task, provider, message } = correlatedFixture(async () => {})
		vi.spyOn(task, "markAsyncUserInputAnswered").mockRejectedValueOnce(new Error("annotation write failed"))
		await webviewMessageHandler(provider, { ...message, asyncUserInputMessageTs: 20 })
		expect(provider.postMessageToWebview).toHaveBeenLastCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({ command: "askResponse", status: "accepted" }),
			}),
		)
		expect(provider.postMessageToWebview).not.toHaveBeenCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({ status: "rejected" }),
			}),
		)
	})

	it("never binds an earlier async answer to a blocking ask published after the client sent it", async () => {
		const started = deferred()
		const saved = deferred()
		const { task, queue, provider, message } = correlatedFixture(async () => {
			started.resolve()
			await saved.promise
		})
		// The client sent this card from an idle projection; a different ask now owns the host.
		Reflect.set(task, "activeAsk", { type: "followup", ts: 30 })
		const annotate = vi.spyOn(task, "markAsyncUserInputAnswered").mockResolvedValue(true)
		const dispatch = webviewMessageHandler(provider, {
			...message,
			askMessageTs: undefined,
			asyncUserInputMessageTs: 2,
		})
		await started.promise
		saved.resolve()
		await dispatch

		expect(task["askResponse"]).toBeUndefined()
		expect(task.getActiveAskTimestamp()).toBe(30)
		expect(queue.messages.map(({ id }) => id)).toEqual([message.requestId])
		expect(provider.queueMessageForTaskDurably).toHaveBeenCalledWith(
			task.taskId,
			"Use this answer",
			[],
			message.requestId,
			{ source: "human" },
		)
		expect(annotate).toHaveBeenCalledExactlyOnceWith(2)
		expect(provider.postMessageToWebview).toHaveBeenLastCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({ command: "askResponse", status: "accepted" }),
			}),
		)
	})

	it("uses a durable stable receipt for completed-task follow-up retries", async () => {
		const { task, queue, provider, message } = correlatedFixture(async () => {})
		task.markCompleted()
		// Admission remains durable while the resumed input awaits consumption.
		const resume = vi.spyOn(task, "resumeCompletedTaskFollowup").mockResolvedValue(undefined)
		const projecting = deferred()
		const projected = deferred()
		vi.mocked(provider.postTaskQueueToWebview).mockImplementationOnce(async () => {
			projecting.resolve()
			await projected.promise
		})
		const followup = { ...message, type: "resumeCompletedTask" as const }
		const handling = webviewMessageHandler(provider, followup)
		await Promise.race([
			projecting.promise,
			handling.then(() => {
				throw new Error("Handler settled before publishing its retained receipt")
			}),
		])
		try {
			expect(provider.postMessageToWebview).not.toHaveBeenCalled()
			expect(queue.messages.map((entry) => entry.id)).toEqual(["ask-receipt"])
		} finally {
			projected.resolve()
		}
		await handling
		await webviewMessageHandler(provider, followup)
		expect(resume).toHaveBeenCalledOnce()
		expect(resume).toHaveBeenCalledWith("Use this answer", [], "human", ["ask-receipt"])
		expect(queue.messages.map((entry) => entry.id)).toEqual(["ask-receipt"])
		expect(provider.postTaskQueueToWebview).toHaveBeenCalledTimes(2)
		for (const call of [1, 2]) {
			expect(provider.postTaskQueueToWebview).toHaveBeenNthCalledWith(call, task.taskId, queue.visibleMessages)
			expect(vi.mocked(provider.postTaskQueueToWebview).mock.invocationCallOrder[call - 1]).toBeLessThan(
				vi.mocked(provider.postMessageToWebview).mock.invocationCallOrder[call - 1],
			)
		}
		expect(provider.postMessageToWebview).toHaveBeenCalledTimes(2)
		expect(provider.postMessageToWebview).toHaveBeenLastCalledWith(
			expect.objectContaining({
				chatCommandResult: expect.objectContaining({
					requestId: "ask-receipt",
					taskId: task.taskId,
					command: "resumeCompletedTask",
					status: "accepted",
					deliveryState: "queued",
				}),
			}),
		)
	})
})
