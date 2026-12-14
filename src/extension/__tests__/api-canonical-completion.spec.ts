import EventEmitter from "node:events"
import fs from "node:fs/promises"
import type * as vscode from "vscode"
import {
	AlphaCodeEventName,
	IpcMessageType,
	ipcMessageSchema,
	type TokenUsage,
	type ToolUsage,
} from "@alpha-code/types"

import { API } from "../api"
import { AlphaProvider } from "../../core/webview/AlphaProvider"
import type { Task } from "../../core/task/Task"

const ipc = vi.hoisted(() => ({ broadcast: vi.fn() }))
vi.mock("../executionIdentity", () => ({ readExecutionIdentity: vi.fn().mockResolvedValue(undefined) }))
vi.mock("../../activate/registerCommands", () => ({ openAlphaInNewTab: vi.fn() }))
vi.mock("@alpha-code/ipc", () => ({
	IpcServer: vi.fn().mockImplementation(function () {
		return { listen: vi.fn(), on: vi.fn(), dispose: vi.fn(), broadcast: ipc.broadcast }
	}),
}))

const tokenUsage: TokenUsage = { totalTokensIn: 3, totalTokensOut: 1, totalCost: 0, contextTokens: 4 }
const toolUsage: ToolUsage = {}

function barrier() {
	let resolve!: () => void
	const promise = new Promise<void>((complete) => (resolve = complete))
	return { promise, resolve }
}

function harness(withIpc = true, enableLogging = false) {
	const provider = Object.assign(new EventEmitter(), {
		context: { subscriptions: [] as vscode.Disposable[] },
		pendingManagedTaskCompletions: new Map<string, { tokenUsage: TokenUsage; toolUsage: ToolUsage }>(),
		getLiveTask: vi.fn().mockReturnValue(undefined),
		markTaskLifecycle: vi.fn(),
		log: vi.fn(),
	})
	const appendLine = vi.fn()
	const api = new API(
		{ appendLine } as unknown as vscode.OutputChannel,
		provider as unknown as AlphaProvider,
		withIpc ? "completion-test-socket" : undefined,
		enableLogging,
	)
	const completed = vi.fn()
	api.on(AlphaCodeEventName.TaskCompleted, completed)
	const child = Object.assign(new EventEmitter(), {
		taskId: "managed-child",
		parentTaskId: "root",
		taskKind: "subagent",
	}) as unknown as Task
	child.on(AlphaCodeEventName.TaskCompleted, (taskId, tokenUsage, toolUsage) => {
		provider.pendingManagedTaskCompletions.set(taskId, { tokenUsage, toolUsage })
	})
	provider.emit(AlphaCodeEventName.TaskCreated, child)
	ipc.broadcast.mockClear()
	const publish = (taskId = child.taskId) =>
		Reflect.get(AlphaProvider.prototype, "publishDurableManagedTaskCompletion").call(provider, taskId, "completed")
	return { provider, api, completed, child, publish, appendLine }
}

describe("API canonical completion", () => {
	beforeEach(() => vi.clearAllMocks())

	it("forwards exactly one API and IPC child completion after the provider accepts its durable result", async () => {
		const { provider, api, completed, child, publish } = harness()
		const committed = barrier()
		const accepting = committed.promise.then(() => publish())
		child.emit(AlphaCodeEventName.TaskCompleted, child.taskId, tokenUsage, toolUsage)
		expect(completed).not.toHaveBeenCalled()
		expect(ipc.broadcast).not.toHaveBeenCalled()

		committed.resolve()
		await accepting
		publish()
		expect(completed).toHaveBeenCalledExactlyOnceWith(child.taskId, tokenUsage, toolUsage, { isSubtask: true })
		expect(ipc.broadcast).toHaveBeenCalledExactlyOnceWith({
			type: IpcMessageType.TaskEvent,
			origin: "server",
			data: {
				eventName: AlphaCodeEventName.TaskCompleted,
				payload: [child.taskId, tokenUsage, toolUsage, { isSubtask: true }],
			},
		})
		for (const disposable of provider.context.subscriptions) disposable.dispose()
		api.removeAllListeners()
	})

	it("publishes no API or IPC success when the durable result commit fails", async () => {
		const { completed, child, publish } = harness()
		const committing = barrier()
		const accepting = committing.promise
			.then(() => {
				throw new Error("result/mailbox commit failed")
			})
			.then(() => publish())
		const outcome = Promise.allSettled([accepting])
		child.emit(AlphaCodeEventName.TaskCompleted, child.taskId, tokenUsage, toolUsage)
		committing.resolve()
		const [result] = await outcome

		expect(result.status).toBe("rejected")
		expect(completed).not.toHaveBeenCalled()
		expect(ipc.broadcast).not.toHaveBeenCalled()
	})

	it("keeps managed completion classified after runtime detachment without observing its creation", () => {
		const { provider, completed, publish } = harness()
		const taskId = "detached-managed-child"
		provider.pendingManagedTaskCompletions.set(taskId, { tokenUsage, toolUsage })

		publish(taskId)

		expect(provider.getLiveTask).not.toHaveBeenCalled()
		expect(completed).toHaveBeenCalledExactlyOnceWith(taskId, tokenUsage, toolUsage, { isSubtask: true })
		expect(ipc.broadcast).toHaveBeenCalledExactlyOnceWith({
			type: IpcMessageType.TaskEvent,
			origin: "server",
			data: {
				eventName: AlphaCodeEventName.TaskCompleted,
				payload: [taskId, tokenUsage, toolUsage, { isSubtask: true }],
			},
		})
	})

	it("registers a provider once and classifies a fork's first real completion as primary", async () => {
		const { provider, api, completed } = harness()
		api.registerListeners(provider as unknown as AlphaProvider)
		const taskId = "fork"
		const idleFork = Object.assign(new EventEmitter(), { taskId })
		provider.emit(AlphaCodeEventName.TaskCreated, idleFork)
		idleFork.emit(AlphaCodeEventName.TaskIdle)
		idleFork.removeAllListeners()
		expect(completed).not.toHaveBeenCalled()
		ipc.broadcast.mockClear()

		await Reflect.get(AlphaProvider.prototype, "completeTaskLifecycle").call(
			provider,
			taskId,
			tokenUsage,
			toolUsage,
			{
				rootAlreadyPrepared: true,
				isSubtask: false,
			},
		)

		expect(provider.getLiveTask).not.toHaveBeenCalled()
		expect(completed).toHaveBeenCalledExactlyOnceWith(taskId, tokenUsage, toolUsage, { isSubtask: false })
		expect(ipc.broadcast).toHaveBeenCalledExactlyOnceWith({
			type: IpcMessageType.TaskEvent,
			origin: "server",
			data: {
				eventName: AlphaCodeEventName.TaskCompleted,
				payload: [taskId, tokenUsage, toolUsage, { isSubtask: false }],
			},
		})
	})
})

describe("API task event delivery", () => {
	beforeEach(() => vi.clearAllMocks())

	it("observes the original editor runtime exactly once after sidebar resume", async () => {
		const { api, provider, completed } = harness()
		const editor = new EventEmitter()
		api.registerListeners(editor as unknown as AlphaProvider)
		const task = Object.assign(new EventEmitter(), { taskId: "editor-chat", submitUserMessage: vi.fn() })
		editor.emit(AlphaCodeEventName.TaskCreated, task)
		Object.assign(provider, {
			waitForWebviewLaunch: vi.fn().mockResolvedValue(true),
			showTaskWithId: vi.fn().mockResolvedValue(true),
			getCurrentTask: () => task,
		})
		await api.resumeTask(task.taskId)
		await api.sendMessage("Follow up")
		expect(task.submitUserMessage).toHaveBeenCalledExactlyOnceWith("Follow up", undefined)
		const received = vi.fn()
		api.on(AlphaCodeEventName.Message, received)
		ipc.broadcast.mockClear()
		const reply = { action: "created", message: { ts: 1, type: "say", text: "Reply" } }
		task.emit(AlphaCodeEventName.Message, reply)
		editor.emit(AlphaCodeEventName.TaskCompleted, task.taskId, tokenUsage, toolUsage, { isSubtask: false })
		expect(received).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, ...reply })
		expect(completed).toHaveBeenCalledExactlyOnceWith(task.taskId, tokenUsage, toolUsage, { isSubtask: false })
		expect(ipc.broadcast.mock.calls.map(([message]) => message.data.eventName)).toEqual([
			AlphaCodeEventName.Message,
			AlphaCodeEventName.TaskCompleted,
		])
	})

	it.each([
		{ event: AlphaCodeEventName.TaskDelegated, payload: ["parent", "child"] },
		{ event: AlphaCodeEventName.TaskDelegationCompleted, payload: ["parent", "child", "Done"] },
		{ event: AlphaCodeEventName.TaskDelegationResumed, payload: ["parent", "child"] },
		{ event: AlphaCodeEventName.TaskUserMessage, payload: ["task"] },
		{ event: AlphaCodeEventName.ModeChanged, payload: ["architect"] },
		{ event: AlphaCodeEventName.ProviderProfileChanged, payload: [{ name: "Selected", provider: "openai" }] },
	])("relays $event from its provider to API and IPC observers", ({ event, payload }) => {
		const { provider, api } = harness()
		const received = vi.fn()
		api.on(event, received)
		provider.emit(event, ...payload)

		expect(received).toHaveBeenCalledExactlyOnceWith(...payload)
		expect(ipc.broadcast).toHaveBeenCalledOnce()
		const [message] = ipc.broadcast.mock.calls[0]
		expect(ipcMessageSchema.parse(JSON.parse(JSON.stringify(message)))).toEqual({
			type: IpcMessageType.TaskEvent,
			origin: "server",
			data: { eventName: event, payload },
		})
	})

	it("keeps task creation and later observers running after a public listener throws", () => {
		const { provider, api, appendLine } = harness()
		const event = AlphaCodeEventName.TaskCreated
		const seen: string[] = []
		const removed = (taskId: string) => seen.push(`removed:${taskId}`)
		api.prependOnceListener(event, function (this: API, taskId) {
			expect(this).toBe(api)
			seen.push(`first:${taskId}`)
			api.off(event, removed)
			throw new Error("observer secret canary")
		})
		api.on(event, removed)
		api.on(event, (taskId) => seen.push(`last:${taskId}`))
		const owningListener = vi.fn()
		provider.on(event, owningListener)
		const first = Object.assign(new EventEmitter(), { taskId: "first-task" })
		const second = Object.assign(new EventEmitter(), { taskId: "second-task" })

		expect(() => provider.emit(event, first)).not.toThrow()
		provider.emit(event, second)

		expect(seen).toEqual(["first:first-task", "removed:first-task", "last:first-task", "last:second-task"])
		expect(owningListener.mock.calls).toEqual([[first], [second]])
		expect(ipc.broadcast.mock.calls.map(([message]) => message.data.payload)).toEqual([
			["first-task"],
			["second-task"],
		])
		expect(appendLine).toHaveBeenCalledExactlyOnceWith(`[API] Task observer failed for ${event}`)
	})

	it("owns asynchronous observer rejections without blocking synchronous delivery", async () => {
		const { api, child, appendLine } = harness(false)
		const event = AlphaCodeEventName.TaskAskResponded
		const rejected = Promise.reject(new Error("observer secret canary"))
		const received = vi.fn()
		api.once(event, () => rejected)
		api.on(event, received)

		try {
			child.emit(event)
			expect(received).toHaveBeenCalledExactlyOnceWith(child.taskId)
			await Promise.resolve()
			expect(appendLine).toHaveBeenCalledExactlyOnceWith(`[API] Task observer failed for ${event}`)
		} finally {
			await rejected.catch(() => undefined)
		}
	})

	it("preserves direct public EventEmitter failures", () => {
		const { api } = harness(false)
		api.once(AlphaCodeEventName.TaskCreated, () => {
			throw new Error("direct public emit failed")
		})
		expect(() => api.emit(AlphaCodeEventName.TaskCreated, "task-id")).toThrow("direct public emit failed")
	})

	it("delivers final messages without serializing them into diagnostic logs", () => {
		const { api, child, appendLine } = harness(false, true)
		const appendFile = vi.spyOn(fs, "appendFile").mockResolvedValue(undefined)
		const received = vi.fn()
		api.on(AlphaCodeEventName.Message, received)
		const toJSON = vi.fn(() => ({ ts: 1, type: "say", text: "Final message", partial: false }))
		const message = {
			action: "created" as const,
			message: { ts: 1, type: "say" as const, text: "Final message", partial: false, toJSON },
		}

		try {
			child.emit(AlphaCodeEventName.Message, message)

			expect(toJSON).not.toHaveBeenCalled()
			expect(appendFile).not.toHaveBeenCalled()
			expect(JSON.stringify(appendLine.mock.calls)).not.toContain("Final message")
			expect(received).toHaveBeenCalledExactlyOnceWith({ taskId: child.taskId, ...message })
		} finally {
			appendFile.mockRestore()
		}
	})
})
