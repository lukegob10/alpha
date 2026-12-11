import { describe, expect, it, vi } from "vitest"
import type {
	AgentLifecycleSnapshot,
	AlphaMessage,
	ExtensionMessage,
	ManagedAgentTreeProjection,
	TaskReasoningProjection,
} from "@alpha-code/types"
import { TaskStatus } from "@alpha-code/types"

import { AlphaProvider } from "../AlphaProvider"
import { TaskSessionRegistry } from "../TaskSessionRegistry"
import type { Task } from "../../task/Task"

const barrier = () => {
	let resolve!: () => void
	const promise = new Promise<void>((complete) => {
		resolve = complete
	})
	return { promise, resolve }
}

const reasoning: TaskReasoningProjection = {
	requested: { kind: "default" },
	effective: { kind: "off" },
	capabilities: { kind: "unavailable", canDisable: false },
	fallbackReason: "unavailable",
}

const createTask = (taskId: string): Task =>
	({
		taskId,
		taskKind: "primary",
		taskStatus: TaskStatus.Running,
		taskMode: "code",
		taskApiConfigName: taskId,
		emit: vi.fn(),
		apiConfiguration: { apiProvider: "anthropic", apiModelId: taskId },
		alphaMessages: [{ ts: 1, type: "say", say: "text", text: taskId }],
		getTaskMode: vi.fn(async () => "code"),
		getTaskApiConfigName: vi.fn(async () => taskId),
	}) as unknown as Task

const createProvider = () => {
	const taskSessions = new TaskSessionRegistry()
	const post = vi.fn(async (_message: ExtensionMessage) => undefined)
	const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), {
		taskSessions,
		taskNavigationGeneration: 0,
		alphaMessagesSeq: 0,
		taskStateSeq: 0,
		messageQueueSeq: 0,
		currentTaskTodosSeq: 0,
		currentView: { type: "newTaskDraft" },
		newTaskDraftMode: "code",
		publishedTaskTranscriptRevisions: new Map(),
		taskHistoryStoreReady: Promise.resolve(),
		taskHistoryStore: { get: () => undefined, getByWorkspace: () => [] },
		context: { extension: { packageJSON: { version: "3.2.4" } } },
		contextProxy: { getValue: vi.fn(), getValues: () => ({}) },
		getState: vi.fn(async () => ({ apiConfiguration: { apiProvider: "anthropic" }, mode: "code" })),
		getGlobalState: vi.fn(),
		getReasoningProjection: vi.fn(async () => reasoning),
		getProviderSettingsSnapshot: () => ({ apiProvider: "anthropic" }),
		mergeAllowedCommands: () => [],
		mergeDeniedCommands: () => [],
		buildManagedAgentTreeProjection: vi.fn(async () => undefined),
		getAgentLifecycleSnapshots: () => ({}),
		getAgentLifecycleDegraded: () => ({}),
		getHostProviders: () => [provider],
		postMessageToWebview: post,
		htmlDocumentAutoOpen: { handle: vi.fn(async () => undefined) },
		log: vi.fn(),
	})
	const select = (task: Task | undefined, advanceNavigation = true) => {
		Object.assign(provider, {
			taskNavigationGeneration: provider.getTaskNavigationGeneration() + (advanceNavigation ? 1 : 0),
			currentView: task ? { type: "task", taskId: task.taskId } : { type: "newTaskDraft" },
		})
		if (task) taskSessions.register(task)
		else taskSessions.clearFocus()
	}
	return { provider, taskSessions, post, select }
}

describe("task state navigation ownership", () => {
	it("releases task ownership before awaiting publication of a retired chat", async () => {
		const { provider } = createProvider()
		const started = barrier()
		const finish = barrier()
		const evictions = new Map<string, Promise<void>>()
		Object.assign(provider, {
			subagentResidencyEvictions: evictions,
			postTaskSessionStateToWebview: async () => {
				started.resolve()
				await finish.promise
			},
		})
		const task = createTask("already-retired")
		const unloading = Reflect.get(provider, "unloadIdlePrimary").call(provider, task, () => true)
		try {
			await started.promise
			expect(evictions.has(task.taskId)).toBe(false)
			await expect(provider.focusTask(task.taskId)).resolves.toBe(false)
		} finally {
			finish.resolve()
			await unloading
		}
	})

	it("settles superseded history opens with their request identity", async () => {
		const { provider, taskSessions, post, select } = createProvider()
		const other = createTask("other")
		const saved = createTask("saved")
		select(other)
		taskSessions.register(saved, { focus: false })
		const focusTask = provider.focusTask.bind(provider)
		const firstStarted = barrier()
		const releaseFirst = barrier()
		const secondStarted = barrier()
		const releaseSecond = barrier()
		const focus = vi.spyOn(provider, "focusTask").mockImplementationOnce(async (...args) => {
			firstStarted.resolve()
			await releaseFirst.promise
			return focusTask(...args)
		})

		const oldOpen = provider.showTaskWithId(saved.taskId, undefined, { requestId: "old-open" })
		await firstStarted.promise
		await provider.showTaskWithId(other.taskId)
		focus.mockImplementationOnce(async (...args) => {
			secondStarted.resolve()
			await releaseSecond.promise
			return focusTask(...args)
		})
		const reopen = provider.showTaskWithId(saved.taskId, undefined, { requestId: "new-open" })
		await secondStarted.promise
		try {
			releaseFirst.resolve()
			await expect(oldOpen).resolves.toBe(false)
			expect(post).toHaveBeenCalledWith({
				type: "taskOpenResult",
				taskId: saved.taskId,
				requestId: "old-open",
				success: false,
			})
			expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: "new-open" }))
		} finally {
			releaseSecond.resolve()
			await reopen
		}
		expect(post).toHaveBeenCalledWith({
			type: "taskOpenResult",
			taskId: saved.taskId,
			requestId: "new-open",
			success: true,
		})
	})

	it("resends the complete transcript after an interrupted open received only a newer row", async () => {
		const { provider, taskSessions, post, select } = createProvider()
		const acknowledgement = barrier()
		const release = barrier()
		const first = createTask("first")
		const next = createTask("next")
		select(first)
		taskSessions.register(next, { focus: false })
		Object.assign(provider, { postStateToWebviewWithoutAlphaMessages: vi.fn(async () => undefined) })
		await provider.postTaskStateToWebview()
		const cachedRevision = taskSessions.getTranscriptRevision(first.taskId)
		await provider.showTaskWithId(next.taskId)

		const background: AlphaMessage = { ts: 2, type: "say", say: "text", text: "background row" }
		first.alphaMessages = [...first.alphaMessages, background]
		await provider.postTaskMessageToWebview("messageCreated", first.taskId, background)

		let held = false
		post.mockImplementation(async (message) => {
			if (held || message.type !== "taskOpenResult" || message.taskId !== first.taskId || !message.success) return
			held = true
			acknowledgement.resolve()
			await release.promise
		})
		const interrupted = provider.showTaskWithId(first.taskId, cachedRevision)
		await acknowledgement.promise
		try {
			const foreground: AlphaMessage = { ts: 3, type: "say", say: "text", text: "foreground row" }
			first.alphaMessages = [...first.alphaMessages, foreground]
			await provider.postTaskMessageToWebview("messageCreated", first.taskId, foreground)
			await provider.showTaskWithId(next.taskId)
		} finally {
			release.resolve()
			await interrupted
		}

		post.mockClear()
		const incompleteRevision = taskSessions.getTranscriptRevision(first.taskId)
		await provider.showTaskWithId(first.taskId, incompleteRevision)
		expect(post).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({
					currentTaskId: first.taskId,
					alphaMessages: first.alphaMessages,
					alphaMessagesRevision: incompleteRevision,
				}),
			}),
		)
	})

	it("discards a transcript publication that finishes after a webview relaunch", async () => {
		const { provider, taskSessions, post, select } = createProvider()
		const delivery = barrier()
		const first = createTask("first")
		const next = createTask("next")
		select(first)
		taskSessions.register(next, { focus: false })
		Object.assign(provider, { postStateToWebviewWithoutAlphaMessages: vi.fn(async () => undefined) })
		const entered = barrier()
		post.mockImplementationOnce(async () => {
			entered.resolve()
			await delivery.promise
		})
		const publication = provider.postTaskStateToWebview()
		await entered.promise
		try {
			provider.clearPublishedTaskTranscriptRevisions()
		} finally {
			delivery.resolve()
			await publication
		}

		const obsoleteRevision = taskSessions.getTranscriptRevision(first.taskId)
		await provider.showTaskWithId(next.taskId)
		post.mockClear()
		await provider.showTaskWithId(first.taskId, obsoleteRevision)
		expect(post).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({ currentTaskId: first.taskId, alphaMessages: first.alphaMessages }),
			}),
		)
	})

	it("lets a repeated open of the selected task finish the superseded state publication", async () => {
		const { provider, taskSessions, post, select } = createProvider()
		const entered = barrier()
		const finish = barrier()
		const first = createTask("first")
		const next = createTask("next")
		select(first)
		taskSessions.register(next, { focus: false })
		Object.assign(provider, { postStateToWebviewWithoutAlphaMessages: vi.fn(async () => undefined) })
		vi.mocked(Reflect.get(provider, "getReasoningProjection")).mockImplementationOnce(async () => {
			entered.resolve()
			await finish.promise
			return reasoning
		})

		const opening = provider.showTaskWithId(next.taskId)
		await entered.promise
		await provider.showTaskWithId(next.taskId)
		finish.resolve()
		await opening

		expect(provider.getActiveTaskId()).toBe(next.taskId)
		expect(post).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({ currentTaskId: next.taskId, alphaMessages: next.alphaMessages }),
			}),
		)
		expect(post).toHaveBeenCalledWith({ type: "taskOpenResult", taskId: next.taskId, success: true })
		expect(post).not.toHaveBeenCalledWith({ type: "taskOpenResult", taskId: next.taskId, success: false })
	})

	it.each([false, true])(
		"refreshes a selected task transcript with a cleared delivery cache: %s",
		async (cleared) => {
			const { provider, taskSessions, post, select } = createProvider()
			const task = createTask("selected")
			select(task)
			const revision = taskSessions.getTranscriptRevision(task.taskId)
			Reflect.get(provider, "publishedTaskTranscriptRevisions").set(task.taskId, revision)
			if (cleared) provider.clearPublishedTaskTranscriptRevisions()
			Object.assign(provider, { postStateToWebviewWithoutAlphaMessages: vi.fn(async () => undefined) })

			await provider.showTaskWithId(task.taskId, revision)

			// Reopening may need to resync, but the selected chat must never paint an empty replacement first.
			expect(
				post.mock.calls.flatMap(([{ state }]) => (state?.alphaMessages ? [state.alphaMessages] : [])),
			).toEqual([task.alphaMessages])
			expect(post).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "state",
					state: expect.objectContaining({ currentTaskId: task.taskId, alphaMessages: task.alphaMessages }),
				}),
			)
		},
	)

	it.each([
		"postStateToWebview",
		"postStateToWebviewWithoutTaskHistory",
		"postStateToWebviewWithoutAlphaMessages",
	] as const)(
		"%s restores its independently built tree when compact lifecycle state supersedes it",
		async (method) => {
			const { provider, taskSessions, post, select } = createProvider()
			const entered = barrier()
			const finish = barrier()
			const task = createTask("first")
			select(task)
			const lifecycle: AgentLifecycleSnapshot = {
				version: 1,
				taskId: task.taskId,
				runId: "run",
				turnId: "turn",
				status: "in_progress",
				phase: "working",
				lastSequence: 0,
				items: [],
				steps: [],
				acceptedToolCallIds: [],
				effectStartedToolCallIds: [],
				terminalToolCallIds: [],
				processedEvents: [],
			}
			taskSessions.markLifecycleSnapshot(task.taskId, lifecycle)
			const stale = await provider.getStateToPostToWebview()
			const tree: ManagedAgentTreeProjection = {
				version: 1,
				rootTaskId: task.taskId,
				observedAt: 1,
				nodes: [
					{
						taskId: task.taskId,
						rootTaskId: task.taskId,
						path: "/root",
						nickname: "Root",
						role: "root",
						objective: "Finish the task",
						status: "running",
						createdAt: 1,
						updatedAt: 1,
						depth: 0,
						usage: { inputTokens: 0, outputTokens: 0, cost: 0, durationMs: 0 },
					},
				],
				activity: [],
				capacity: { active: 0, queued: 0, terminal: 0, limit: 1 },
				budgets: { tokenLimit: null, costLimit: null },
				omittedNodeCount: 0,
				omittedActivityCount: 0,
			}
			stale.managedAgentTree = tree
			vi.spyOn(provider, "getStateToPostToWebview").mockImplementationOnce(async () => {
				entered.resolve()
				await finish.promise
				return stale
			})
			const freshTree = { ...tree, observedAt: 2 }
			Object.assign(provider, {
				buildManagedAgentTreeProjection: vi.fn(async () => freshTree),
				htmlDocumentAutoOpen: { handle: vi.fn(async () => undefined) },
			})
			const publishing = provider[method]()
			await entered.promise
			const latestMessage: AlphaMessage = { ts: 2, type: "say", say: "text", text: "New output" }
			Object.assign(task, { alphaMessages: [latestMessage] })
			await provider.postTaskMessageToWebview("messageUpdated", task.taskId, latestMessage)
			await provider.postTaskQueueToWebview(task.taskId, [
				{ id: "queued", text: "Continue", images: [], timestamp: 2 },
			])
			await provider.postTaskTodosToWebview(task.taskId, [])
			taskSessions.markLifecycleSnapshot(task.taskId, { ...lifecycle, phase: "compacting" })
			await provider.postTaskSessionStateToWebview({ includeManagedAgentTree: false })
			const compact = post.mock.calls.at(-1)?.[0]
			finish.resolve()
			await publishing

			const full = post.mock.calls
				.map(([message]) => message)
				.find((message) => message.type === "state" && message.state?.managedAgentTree === tree)
			const repair = post.mock.calls.at(-1)?.[0]
			if (compact?.type !== "state" || full?.type !== "state" || repair?.type !== "state") {
				throw new Error("Expected state publications")
			}
			expect(full.state?.taskStateSeq).toBeLessThan(compact.state?.taskStateSeq ?? 0)
			for (const update of [full, compact, repair]) {
				expect(update.state?.taskNavigationGeneration).toBe(provider.getTaskNavigationGeneration())
			}
			expect(full.state?.messageQueueSeq).toBe(1)
			expect(full.state?.currentTaskTodosSeq).toBe(1)
			expect(full.state?.alphaMessagesSeq).toBe(
				method === "postStateToWebviewWithoutAlphaMessages" ? undefined : 1,
			)
			expect(repair.state?.taskStateSeq).toBeGreaterThan(compact.state?.taskStateSeq ?? 0)
			expect(repair.state?.liveTasksById?.[task.taskId]).toMatchObject({
				activityPhase: "compacting",
				turnId: "turn",
			})
			expect(repair.state?.managedAgentTree).toEqual(freshTree)
			for (const key of ["alphaMessages", "messageQueue", "currentTaskTodos", "mode", "taskReasoning"] as const) {
				expect(repair.state).not.toHaveProperty(key)
			}
		},
	)

	it.each(["task", "blank"] as const)(
		"does not publish an old task transition after a newer %s selection during reasoning projection",
		async (destination) => {
			const { provider, post, select } = createProvider()
			const entered = barrier()
			const finish = barrier()
			Object.assign(provider, {
				getReasoningProjection: vi.fn(async () => {
					entered.resolve()
					await finish.promise
					return reasoning
				}),
			})
			select(createTask("first"))
			const publishing = provider.postTaskStateToWebview()
			await entered.promise
			select(destination === "task" ? createTask("second") : undefined)
			finish.resolve()
			await publishing

			expect(post).not.toHaveBeenCalled()
		},
	)

	it("keeps a full snapshot internally associated with the selection captured before task metadata awaits", async () => {
		const { provider, select } = createProvider()
		const entered = barrier()
		const finish = barrier()
		const first = createTask("first")
		first.getTaskMode = vi.fn(async () => {
			entered.resolve()
			await finish.promise
			return "code"
		})
		select(first)
		const projecting = provider.getStateToPostToWebview()
		await entered.promise
		select(createTask("second"))
		finish.resolve()
		const snapshot = await projecting

		expect(snapshot.currentTaskId).toBe("first")
		expect(snapshot.currentView).toEqual({ type: "task", taskId: "first" })
		expect(snapshot.activeTaskId).toBe("first")
		expect(snapshot.currentApiConfigName).toBe("first")
		expect(snapshot.alphaMessages[0].text).toBe("first")
	})

	it.each([
		"postStateToWebview",
		"postStateToWebviewWithoutTaskHistory",
		"postStateToWebviewWithoutAlphaMessages",
	] as const)("%s does not deliver an obsolete full projection after navigation", async (method) => {
		const { provider, post, select } = createProvider()
		const entered = barrier()
		const finish = barrier()
		const first = createTask("first")
		first.getTaskMode = vi.fn(async () => {
			entered.resolve()
			await finish.promise
			return "code"
		})
		select(first)
		const publishing = provider[method]()
		await entered.promise
		select(createTask("second"))
		finish.resolve()
		await publishing

		expect(post).not.toHaveBeenCalled()
	})

	it("does not deliver the old managed-agent tree after selection changes during its projection", async () => {
		const { provider, post, select } = createProvider()
		const entered = barrier()
		const finish = barrier()
		Object.assign(provider, {
			buildManagedAgentTreeProjection: vi.fn(async () => {
				entered.resolve()
				await finish.promise
				return undefined
			}),
		})
		select(createTask("first"))
		const publishing = provider.postTaskSessionStateToWebview()
		await entered.promise
		select(createTask("second"))
		finish.resolve()
		await publishing

		expect(post).not.toHaveBeenCalled()
	})

	it("still broadcasts a global submission preference when its local full snapshot loses navigation ownership", async () => {
		const { provider, post, select } = createProvider()
		const entered = barrier()
		const finish = barrier()
		const peerPost = vi.fn(async (_message: ExtensionMessage) => undefined)
		const peer = { postMessageToWebview: peerPost }
		Object.assign(provider, {
			contextProxy: { getValue: (key: string) => (key === "autoSteer" ? true : undefined) },
			getHostProviders: () => [provider, peer],
		})
		const first = createTask("first")
		first.getTaskMode = vi.fn(async () => {
			entered.resolve()
			await finish.promise
			return "code"
		})
		select(first)
		const publishing = provider.postStateToWebview()
		await entered.promise
		select(createTask("second"))
		finish.resolve()
		await publishing

		expect(post).not.toHaveBeenCalled()
		expect(peerPost).toHaveBeenCalledWith({ type: "state", state: { autoSteer: true } })
	})

	it.each([
		"postTaskStateToWebview",
		"postStateToWebview",
		"postStateToWebviewWithoutTaskHistory",
		"postStateToWebviewWithoutAlphaMessages",
		"postTaskSessionStateToWebview",
	] as const)("%s does not deliver state from a selection replaced by task creation", async (method) => {
		const { provider, post, select } = createProvider()
		const entered = barrier()
		const finish = barrier()
		Object.assign(provider, {
			getReasoningProjection: vi.fn(async () => {
				entered.resolve()
				await finish.promise
				return reasoning
			}),
			buildManagedAgentTreeProjection: vi.fn(async () => {
				if (method === "postTaskSessionStateToWebview") {
					entered.resolve()
					await finish.promise
				}
				return undefined
			}),
		})
		select(createTask("first"))
		const publishing = provider[method]()
		await entered.promise
		// Task creation and close fallback replace selection directly, independently
		// of showTaskWithId/startBlankTask's explicit navigation generation.
		select(createTask("second"), false)
		finish.resolve()
		await publishing

		expect(post).not.toHaveBeenCalled()
	})

	it("does not restore a closed task into a fresh draft while its transition projection settles", async () => {
		const { provider, taskSessions, post, select } = createProvider()
		const entered = barrier()
		const finish = barrier()
		Object.assign(provider, {
			getReasoningProjection: vi.fn(async () => {
				entered.resolve()
				await finish.promise
				return reasoning
			}),
		})
		const first = createTask("first")
		select(first)
		const publishing = provider.postTaskStateToWebview()
		await entered.promise
		taskSessions.unregister(first.taskId, first)
		select(undefined, false)
		finish.resolve()
		await publishing

		expect(post).not.toHaveBeenCalled()
	})

	it("delivers normal same-selection task state", async () => {
		const { provider, post, select } = createProvider()
		select(createTask("first"))
		await provider.postTaskStateToWebview()

		expect(post).toHaveBeenCalledWith({
			type: "state",
			state: expect.objectContaining({
				currentTaskId: "first",
				currentView: { type: "task", taskId: "first" },
				activeTaskId: "first",
			}),
		})
	})
})
