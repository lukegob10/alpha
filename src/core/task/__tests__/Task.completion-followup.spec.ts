import { Task } from "../Task"
import { AlphaProvider } from "../../webview/AlphaProvider"
import { TaskSessionRegistry } from "../../webview/TaskSessionRegistry"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import type { AlphaMessage } from "@alpha-code/types"
import { createAgentResponse } from "../../agent/AgentResponse"

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((finish) => {
		resolve = finish
	})
	return { promise, resolve }
}

function createTask(onScreen = true) {
	const queue = new MessageQueueService()
	const task = Object.assign(Object.create(Task.prototype), {
		taskId: "completion-race-task",
		instanceId: "completion-race-instance",
		taskKind: "primary",
		abort: false,
		taskCancellationController: new AbortController(),
		didComplete: false,
		didEmitTaskCompleted: false,
		isTaskLoopActive: false,
		isAgentTurnEngineActive: false,
		isStreaming: false,
		alphaMessages: [],
		apiConversationHistory: [],
		messageQueueService: queue,
		providerRef: {
			deref: () => ({ getState: async () => ({}), isTaskOnScreen: () => onScreen }),
		},
		addToAlphaMessages: vi.fn(async (message: AlphaMessage) => {
			task.alphaMessages.push(message)
		}),
		saveAlphaMessages: vi.fn(async () => true),
		enqueueAlphaMessagesSave: vi.fn(async (snapshot: () => AlphaMessage[], onPersisted?: () => void) => {
			snapshot()
			onPersisted?.()
			return true
		}),
		updateAlphaMessage: vi.fn(async () => undefined),
		cancelAutoApprovalTimeout: vi.fn(),
		checkpointSave: vi.fn(async () => undefined),
		resetMistakeRecoveryState: vi.fn(),
		emit: vi.fn(),
	}) as Task
	return { task, queue }
}

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

it("consumes admitted independent messages if completion wins after mailbox admission", async () => {
	const { task } = createTask()
	let pending = false
	Object.assign(task, {
		isInitialized: true,
		_started: true,
		agentMessageInbox: {
			receive: vi.fn(async () => {
				pending = true
			}),
			hasPending: () => pending,
		},
	})
	const ending = deferred()
	task["ownBackgroundLifecycle"]("resume", ending.promise)
	const resumed = vi.spyOn(task, "resumeCompletedTaskFollowup").mockImplementation(async () => {
		pending = false
		Object.assign(task, { didComplete: false })
	})
	const provider = Object.assign(Object.create(AlphaProvider.prototype), {
		taskSessions: new TaskSessionRegistry(),
		getTaskOwner: () => undefined,
		assertCrossTaskRoot: vi.fn(),
		getDirectCrossTask: vi.fn(async () => ({ task })),
		getLiveTask: vi.fn(() => task),
	}) as AlphaProvider

	await expect(
		provider.sendIndependentTaskMessage(
			{ taskId: "launcher", taskKind: "primary" } as Task,
			task.taskId,
			"Finish the report",
		),
	).resolves.toMatchObject({ status: "buffered" })
	task.markCompleted()
	ending.resolve()
	await ending.promise
	await task["queuedInputWakePromise"]

	expect(resumed).toHaveBeenCalledExactlyOnceWith("Continue with the pending agent messages.", [], "agent")
	expect(pending).toBe(false)
})

it("coalesces independent wake requests while the preceding lifecycle drains", async () => {
	const { task } = createTask()
	task.markCompleted()
	const ending = deferred()
	Object.assign(task, { ownedLifecyclePromise: ending.promise, agentMessageInbox: { hasPending: () => true } })
	task.markIndependentAgentMessagesPending()
	const resume = vi.fn(async (_text: string, persisted?: () => void | Promise<void>) => persisted?.())
	Object.assign(task, { resumeTaskFromHistory: resume })
	const wakes = Array.from({ length: 10 }, () => task.resumeIndependentAgentMessages())

	expect(new Set(wakes).size).toBe(1)
	expect(resume).not.toHaveBeenCalled()
	ending.resolve()
	await expect(Promise.all(wakes)).resolves.toEqual(Array(10).fill(true))
	expect(resume).toHaveBeenCalledOnce()
})

it.each(["passive", "cancelled", "managed", "requires human input"])(
	"does not wake %s mail after lifecycle settlement",
	async (kind) => {
		const { task } = createTask()
		Object.assign(task, {
			isInitialized: true,
			_started: true,
			agentMessageInbox: { hasPending: () => true },
		})
		if (kind !== "passive") task.markIndependentAgentMessagesPending()
		if (kind === "cancelled") task.abort = true
		if (kind === "managed") Object.assign(task, { taskKind: "subagent" })
		if (kind === "requires human input") task["resumeRequiresExplicitInput"] = true
		const resumed = vi.spyOn(task, "resumeCompletedTaskFollowup").mockResolvedValue(undefined)
		const ending = deferred()
		task["ownBackgroundLifecycle"]("resume", ending.promise)
		task.markCompleted()
		expect(await task.resumeIndependentAgentMessages()).toBe(false)
		ending.resolve()
		await ending.promise
		await task["queuedInputWakePromise"]

		expect(resumed).not.toHaveBeenCalled()
	},
)

it("clears a consumed independent wake request before later passive mail arrives", async () => {
	const { task } = createTask()
	let pending = true
	Object.assign(task, {
		isInitialized: true,
		_started: true,
		agentMessageAdmissions: new Set(),
		agentMessageInbox: {
			hasPending: () => pending,
			deliver: vi.fn(async () => {
				pending = false
			}),
			receive: vi.fn(async () => {
				pending = true
			}),
		},
	})
	task.markIndependentAgentMessagesPending()
	await task["deliverAgentMessages"]()
	await task.receiveAgentMessage({ id: "later-passive", senderTaskId: "parent", text: "Passive observation" })
	const resumed = vi.spyOn(task, "resumeCompletedTaskFollowup").mockResolvedValue(undefined)
	const ending = deferred()
	task["ownBackgroundLifecycle"]("resume", ending.promise)
	task.markCompleted()
	expect(await task.resumeIndependentAgentMessages()).toBe(false)
	ending.resolve()
	await ending.promise
	await task["queuedInputWakePromise"]

	expect(resumed).not.toHaveBeenCalled()
	expect(pending).toBe(true)
})

it("keeps late guidance available when a completion response already owns the ask slot", async () => {
	vi.useFakeTimers()
	const { task, queue } = createTask()
	const opened = deferred()
	let activeAsk: Task["activeAsk"]
	Object.defineProperty(task, "activeAsk", {
		get: () => activeAsk,
		set: (value: Task["activeAsk"]) => {
			activeAsk = value
			if (value) opened.resolve()
		},
	})
	const pending = task.ask("completion_result", "", false)
	await opened.promise
	expect(task.handleWebviewAskResponse("yesButtonClicked", undefined, undefined, undefined, activeAsk!.ts)).toBe(true)
	const guidance = queue.addMessage("Include the missing cancellation case.")!
	await vi.advanceTimersByTimeAsync(100)
	const response = await pending
	expect(response.response).toBe("yesButtonClicked")
	expect(queue.getClaimedMessageIds()).toEqual([])
	expect(queue.messages).toEqual([guidance])
})

it("does not orphan queued guidance when off-screen completion auto-accepts its ask", async () => {
	const { task, queue } = createTask(false)
	const guidance = queue.addMessage("A queued follow-up still needs a model request.")!
	const response = await task.ask("completion_result", "", false)
	// Every selected entry must belong to the result that will persist it. An
	// auto-accepted slot may instead leave guidance pending for the next consumer.
	expect(queue.getClaimedMessageIds()).toEqual(response.queuedMessageIds ?? [])
	expect(queue.messages.map((message) => message.id).concat(response.queuedMessageIds ?? [])).toContain(guidance.id)
})

it("starts a same-task follow-up if completion wins before durable input is staged", async () => {
	const { task, queue } = createTask()
	const enteringAdmission = deferred()
	const releaseAdmission = deferred()
	const add = queue.addMessageDurably.bind(queue)
	vi.spyOn(queue, "addMessageDurably").mockImplementation(async (...args) => {
		enteringAdmission.resolve()
		await releaseAdmission.promise
		return add(...args)
	})
	const resume = vi.spyOn(task, "resumeCompletedTaskFollowup").mockResolvedValue(undefined)
	const accepted = task.submitUserMessage("Do the next task in this conversation.")
	await enteringAdmission.promise
	task.markCompleted()
	releaseAdmission.resolve()
	await accepted
	expect(resume).toHaveBeenCalledOnce()
})

it("allows a completed follow-up to retry after its first durable write fails", async () => {
	const { task } = createTask()
	task.markCompleted()
	const resume = vi.fn(async (_text: string, persisted?: () => void | Promise<void>) => persisted?.())
	resume.mockRejectedValueOnce(new Error("first continuation write failed"))
	Object.assign(task, { resumeTaskFromHistory: resume })
	await expect(task.resumeCompletedTaskFollowup("Keep my continuation draft.")).rejects.toThrow(
		"first continuation write failed",
	)
	expect(task.isCompleted()).toBe(true)
	await expect(task.resumeCompletedTaskFollowup("Keep my continuation draft.")).resolves.toBeUndefined()
	expect(resume).toHaveBeenCalledTimes(2)
})

it("joins a successful preceding terminal lifecycle before resuming the same task", async () => {
	const { task } = createTask()
	task.markCompleted()
	const ending = deferred()
	Object.assign(task, { ownedLifecyclePromise: ending.promise })
	const resume = vi.fn(async (_text: string, persisted?: () => void | Promise<void>) => persisted?.())
	Object.assign(task, { resumeTaskFromHistory: resume })
	const accepted = task.resumeCompletedTaskFollowup("The following question.")
	await Promise.resolve()
	expect(resume).not.toHaveBeenCalled()
	ending.resolve()
	await accepted
	expect(resume).toHaveBeenCalledOnce()
})

it.each(["timeout", "cancellation"] as const)(
	"preserves the old lifecycle and queued follow-up when its admission wait ends by %s",
	async (interruption) => {
		vi.useFakeTimers()
		const { task, queue } = createTask()
		task.markCompleted()
		const guidance = queue.addMessage("Keep the follow-up while the old turn finalizes.")!
		const ending = deferred()
		task["ownBackgroundLifecycle"]("resume", ending.promise)
		const resume = vi.fn(async (_text: string, persisted?: () => void) => {
			queue.acknowledgeMessages([guidance.id])
			persisted?.()
		})
		Object.assign(task, { resumeTaskFromHistory: resume })
		let finished = false
		let failure: unknown
		const accepted = task.resumeCompletedTaskFollowup(guidance.text, [], "human", [guidance.id]).then(
			() => {
				finished = true
			},
			(error: unknown) => {
				finished = true
				failure = error
			},
		)
		try {
			if (interruption === "timeout") {
				await vi.advanceTimersByTimeAsync(29_999)
				expect(finished).toBe(false)
				await vi.advanceTimersByTimeAsync(1)
			} else {
				task["taskCancellationController"].abort()
				await vi.advanceTimersByTimeAsync(0)
			}

			expect(finished).toBe(true)
			expect(failure).toBeInstanceOf(Error)
			expect(task["ownedLifecyclePromise"]).toBe(ending.promise)
			expect(task["steerMessageAwaitingPersistence"]).toBe(false)
			expect(task.isCompleted()).toBe(true)
			expect(resume).not.toHaveBeenCalled()
			expect(queue.getClaimedMessageIds()).toEqual([])
			expect(queue.messages).toEqual([guidance])
		} finally {
			ending.resolve()
			await accepted
		}
		expect(task["ownedLifecyclePromise"]).toBeUndefined()
		expect(resume).not.toHaveBeenCalled()
		if (interruption === "timeout") {
			await task.resumeCompletedTaskFollowup(guidance.text, [], "human", [guidance.id])
			expect(resume).toHaveBeenCalledOnce()
			expect(queue.hasUnconsumedInput()).toBe(false)
		}
	},
)

it.each((["task", "goal"] as const).flatMap((guard) => ([1, 2] as const).map((checkpoint) => ({ guard, checkpoint }))))(
	"releases queued input when the $guard guard declines at checkpoint $checkpoint",
	async ({ guard, checkpoint }) => {
		const { task, queue } = createTask()
		task.markCompleted()
		Object.assign(task, { isInitialized: true, _started: true })
		const guidance = queue.addMessage("Keep this accepted input available for explicit retry.")!
		const resume = vi.fn(async (_text: string, persisted?: () => void) => {
			queue.acknowledgeMessages([guidance.id])
			persisted?.()
		})
		Object.assign(task, { resumeTaskFromHistory: resume })
		queue.on("stateChanged", () => {
			void task["wakeQueuedInputWhenIdle"]().catch(() => undefined)
		})
		let checks = 0
		const admissible = () => ++checks !== checkpoint
		const taskGuard = guard === "task" ? admissible : undefined
		const goalGuard = guard === "goal" ? async () => admissible() : undefined

		await task.resumeCompletedTaskFollowup(guidance.text, [], "human", [guidance.id], taskGuard, goalGuard)
		await task["queuedInputWakePromise"]
		expect(queue.getClaimedMessageIds()).toEqual([])
		expect(queue.messages).toEqual([guidance])
		expect(task["steerMessageAwaitingPersistence"]).toBe(false)
		expect(task.isCompleted()).toBe(true)
		expect(resume).not.toHaveBeenCalled()

		await task.resumeCompletedTaskFollowup(guidance.text, [], "human", [guidance.id], taskGuard, goalGuard)
		expect(resume).toHaveBeenCalledOnce()
		expect(queue.hasUnconsumedInput()).toBe(false)
	},
)

it("selects a completed-task follow-up for immediate delivery while the previous lifecycle drains", async () => {
	const { task, queue } = createTask()
	task.markCompleted()
	const guidance = queue.addMessage("The following question.")!
	const ending = deferred()
	Object.assign(task, { ownedLifecyclePromise: ending.promise })
	const resume = vi.fn(async (_text: string, persisted?: () => void | Promise<void>) => {
		expect(queue.getClaimedMessageIds()).toEqual([guidance.id])
		queue.acknowledgeMessages([guidance.id])
		await persisted?.()
	})
	Object.assign(task, { resumeTaskFromHistory: resume })
	const accepted = task.resumeCompletedTaskFollowup(guidance.text, [], "human", [guidance.id])
	try {
		expect(queue.getClaimedMessageIds()).toEqual([guidance.id])
		expect(queue.messages).toEqual([])
		expect(queue.visibleMessages).toEqual([{ ...guidance, deliveryState: "delivering" }])
		expect(resume).not.toHaveBeenCalled()
	} finally {
		ending.resolve()
		await accepted
	}
	expect(resume).toHaveBeenCalledOnce()
	expect(queue.hasUnconsumedInput()).toBe(false)
})

it("releases an immediate follow-up receipt when the previous terminal lifecycle cannot be joined", async () => {
	const { task, queue } = createTask()
	task.markCompleted()
	const guidance = queue.addMessage("Keep this question available.")!
	Object.assign(task, { ownedLifecyclePromise: Promise.reject(new Error("terminal journal failed")) })
	const resume = vi.fn()
	Object.assign(task, { resumeTaskFromHistory: resume })

	await expect(task.resumeCompletedTaskFollowup(guidance.text, [], "human", [guidance.id])).rejects.toThrow(
		"terminal journal failed",
	)

	expect(queue.getClaimedMessageIds()).toEqual([])
	expect(queue.messages).toEqual([guidance])
	expect(task.isCompleted()).toBe(true)
	expect(resume).not.toHaveBeenCalled()
})

it("keeps a follow-up recoverable when cancellation wins while the preceding terminal lifecycle drains", async () => {
	const { task, queue } = createTask()
	task.markCompleted()
	const guidance = queue.addMessage("Keep my cancelled follow-up available.")!
	const ending = deferred()
	Object.assign(task, { ownedLifecyclePromise: ending.promise })
	const resume = vi.fn(async (_text: string, persisted?: () => void) => persisted?.())
	Object.assign(task, { resumeTaskFromHistory: resume })
	const accepted = task.resumeCompletedTaskFollowup(guidance.text, [], "human", [guidance.id])
	task.abort = true
	ending.resolve()

	await expect(accepted).rejects.toThrow("cancelled")
	expect(resume).not.toHaveBeenCalled()
	expect(task.abort).toBe(true)
	expect(task.isCompleted()).toBe(true)
	expect(queue.getClaimedMessageIds()).toEqual([])
	expect(queue.messages).toEqual([guidance])
})

it.each([undefined, false, true] as const)(
	"copies exact admission IDs into a canonical feedback row with partial=%s",
	async (partial) => {
		const { task } = createTask()
		const queuedMessageIds = ["follow-up-request"]
		await task.say("user_feedback", "The following question.", [], partial, undefined, undefined, {
			queuedMessageIds,
		})
		queuedMessageIds.push("another-request")

		expect(task.alphaMessages).toHaveLength(1)
		expect(task.alphaMessages[0]).toMatchObject({
			type: "say",
			say: "user_feedback",
			text: "The following question.",
			queuedMessageIds: ["follow-up-request"],
		})
	},
)

it("retains the exact admission identity when partial feedback is finalized", async () => {
	const { task } = createTask()
	await task.say("user_feedback", "The following", [], true, undefined, undefined, {
		queuedMessageIds: ["follow-up-request"],
	})
	await task.say("user_feedback", "The following question.", [], false)

	expect(task.alphaMessages).toHaveLength(1)
	expect(task.alphaMessages[0]).toMatchObject({
		type: "say",
		say: "user_feedback",
		partial: false,
		text: "The following question.",
		queuedMessageIds: ["follow-up-request"],
	})
})

it("keeps already-consumed feedback immutable when its receipt is retried", async () => {
	const { task } = createTask()
	await task.say("user_feedback", "Accepted question.", ["accepted.png"], undefined, undefined, undefined, {
		queuedMessageIds: ["accepted-request"],
	})
	const accepted = structuredClone(task.alphaMessages[0])
	task.apiConversationHistory.push({
		role: "user",
		content: "Accepted question.",
		queued_message_ids: ["accepted-request"],
	})
	const resetProgress = vi.fn()
	const resetCompletion = vi.spyOn(task, "resetCompletionRecoveryState")
	const evidence = vi.fn()
	Object.assign(task, {
		toolRepetitionDetector: { resetProgress },
		completionRuntimeRevision: 7,
		workContext: { protected: true },
		enqueueCommandEvidence: evidence,
	})

	await task.say("user_feedback", "Stale edited question.", ["stale.png"], undefined, undefined, undefined, {
		queuedMessageIds: ["accepted-request"],
	})

	expect(task.alphaMessages).toEqual([accepted])
	expect(task["updateAlphaMessage"]).not.toHaveBeenCalled()
	expect(task["enqueueAlphaMessagesSave"]).not.toHaveBeenCalled()
	expect(resetProgress).not.toHaveBeenCalled()
	expect(resetCompletion).not.toHaveBeenCalled()
	expect(evidence).not.toHaveBeenCalled()
	expect(task["completionRuntimeRevision"]).toBe(7)
})

it("keeps matching text with different admission IDs as distinct feedback", async () => {
	const { task } = createTask()
	for (const id of ["first-request", "second-request"]) {
		await task.say("user_feedback", "The same question.", [], undefined, undefined, undefined, {
			queuedMessageIds: [id],
		})
	}

	expect(task.alphaMessages.map((message) => message.queuedMessageIds)).toEqual([
		["first-request"],
		["second-request"],
	])
})

it("does not merge an overlapping batch of admission IDs into earlier feedback", async () => {
	const { task } = createTask()
	await task.say("user_feedback", "First batch.", [], undefined, undefined, undefined, {
		queuedMessageIds: ["first-request", "second-request"],
	})
	await task.say("user_feedback", "Overlapping batch.", [], undefined, undefined, undefined, {
		queuedMessageIds: ["second-request"],
	})

	expect(task.alphaMessages.map((message) => message.text)).toEqual(["First batch.", "Overlapping batch."])
})

it("keeps automatic feedback separate from retried human admission", async () => {
	const { task } = createTask()
	await task.say("user_feedback", "Pending question.", [], undefined, undefined, undefined, {
		queuedMessageIds: ["pending-request"],
	})
	const feedbackTs = task.alphaMessages[0].ts
	await task.say("user_feedback", "Automatic retry guidance.", [], undefined, undefined, undefined, {
		feedbackSource: "automatic",
		queuedMessageIds: ["pending-request"],
	})
	await task.say("user_feedback", "Edited question.", [], undefined, undefined, undefined, {
		queuedMessageIds: ["pending-request"],
	})

	expect(task.alphaMessages).toEqual([
		expect.objectContaining({ ts: feedbackTs, text: "Edited question.", queuedMessageIds: ["pending-request"] }),
		expect.objectContaining({ text: "Automatic retry guidance." }),
	])
	expect(task.alphaMessages[1].queuedMessageIds).toBeUndefined()
})

it("matches receipt identity when unrelated transcript rows share its timestamp", async () => {
	const { task } = createTask()
	task.alphaMessages = [
		{ ts: 1, type: "say", say: "text", text: "An unrelated row." },
		{ ts: 1, type: "say", say: "user_feedback", text: "Pending question.", queuedMessageIds: ["pending-request"] },
	]
	await task.say("user_feedback", "Edited question.", [], undefined, undefined, undefined, {
		queuedMessageIds: ["pending-request"],
	})

	expect(task.alphaMessages.map((message) => message.text)).toEqual(["An unrelated row.", "Edited question."])
})

it("leaves an unconsumed feedback row unchanged when its retry update cannot be saved", async () => {
	const { task } = createTask()
	await task.say("user_feedback", "Keep this pending question.", [], undefined, undefined, undefined, {
		queuedMessageIds: ["pending-request"],
	})
	const pending = structuredClone(task.alphaMessages[0])
	vi.mocked(task["enqueueAlphaMessagesSave"]).mockResolvedValue(false)

	await expect(
		task.say("user_feedback", "Edited pending question.", [], undefined, undefined, undefined, {
			queuedMessageIds: ["pending-request"],
		}),
	).rejects.toThrow("Unable to persist the retried user feedback")
	expect(task.alphaMessages).toEqual([pending])
	expect(task["updateAlphaMessage"]).not.toHaveBeenCalled()
})

it("preserves a pending partial feedback update instead of reusing an earlier complete row", async () => {
	const { task } = createTask()
	await task.say("user_feedback", "Earlier question.", [], undefined, undefined, undefined, {
		queuedMessageIds: ["pending-request"],
	})
	await task.say("user_feedback", "Partial question.", [], true, undefined, undefined, {
		queuedMessageIds: ["pending-request"],
	})
	await task.say("user_feedback", "Final partial question.", [], false, undefined, undefined, {
		queuedMessageIds: ["pending-request"],
	})

	expect(task.alphaMessages.map((message) => message.text)).toEqual(["Earlier question.", "Final partial question."])
	expect(task.alphaMessages[1].partial).toBe(false)
	expect(task["enqueueAlphaMessagesSave"]).not.toHaveBeenCalled()
})

it("starts one idle queued follow-up and carries its selected receipt to the history consumer", async () => {
	const { task, queue } = createTask()
	Object.assign(task, { isInitialized: true, _started: true })
	const admission = deferred()
	const release = deferred()
	const resume = vi.fn(
		async (
			_text: string,
			persisted?: () => void,
			_images?: string[],
			options?: { queuedMessageIds?: string[] },
		) => {
			admission.resolve()
			await release.promise
			persisted?.()
			queue.acknowledgeMessages(options?.queuedMessageIds ?? [])
		},
	)
	Object.assign(task, { resumeTaskFromHistory: resume })
	const accepted = task.submitUserMessage("Follow up after the previous loop returned.")
	await admission.promise
	const selected = queue.getClaimedMessageIds()
	expect(selected).toHaveLength(1)
	expect(resume).toHaveBeenCalledWith(
		"Follow up after the previous loop returned.",
		expect.any(Function),
		[],
		expect.objectContaining({ queuedMessageIds: selected, inputOrigin: "human", reuseRetainedHistory: true }),
	)
	const secondWake = task["wakeQueuedInputWhenIdle"]()
	release.resolve()
	await Promise.all([accepted, secondWake])
	expect(resume).toHaveBeenCalledOnce()
	expect(queue.hasUnconsumedInput()).toBe(false)
})

it("keeps idle admission recoverable when selection persistence fails", async () => {
	const { task, queue } = createTask()
	Object.assign(task, { isInitialized: true, _started: true })
	const resume = vi.fn()
	Object.assign(task, { resumeTaskFromHistory: resume })
	const flush = queue.flush.bind(queue)
	vi.spyOn(queue, "flush").mockImplementation(async () => {
		if (queue.getClaimedMessageIds().length) throw new Error("selection write failed")
		await flush()
	})
	await expect(task.submitUserMessage("Keep this accepted guidance.")).resolves.toBeUndefined()
	expect(resume).not.toHaveBeenCalled()
	expect(queue.getClaimedMessageIds()).toEqual([])
	expect(queue.messages.map((entry) => entry.text)).toEqual(["Keep this accepted guidance."])
})

it("retains accepted completed-task input in FIFO when retained preparation and its wake cannot proceed", async () => {
	const { task, queue } = createTask()
	Object.assign(task, { isInitialized: true, _started: true })
	task.markCompleted()
	const prepare = vi.fn(async () => {
		throw new Error("retained preparation failed")
	})
	const resume = vi.fn()
	Object.assign(task, { prepareForRetainedLifecycle: prepare, resumeTaskFromHistory: resume })
	// Use the production wake ownership rule: a failed wake's release event
	// cannot recursively restart that same owner indefinitely.
	queue.on("stateChanged", () => {
		void task["wakeQueuedInputWhenIdle"]().catch(() => undefined)
	})

	await expect(
		task.submitUserMessage(
			"Keep this accepted follow-up available.",
			[],
			undefined,
			undefined,
			undefined,
			"request-1",
		),
	).resolves.toBeUndefined()
	await task["queuedInputWakePromise"]?.catch(() => undefined)

	expect(prepare).toHaveBeenCalled()
	expect(resume).not.toHaveBeenCalled()
	expect(task.isCompleted()).toBe(true)
	expect(task["queuedInputWakePromise"]).toBeUndefined()
	expect(queue.getClaimedMessageIds()).toEqual([])
	expect(queue.messages).toEqual([
		expect.objectContaining({ id: "request-1", text: "Keep this accepted follow-up available." }),
	])
	expect(task.apiConversationHistory.some((message) => message.queued_message_ids?.includes("request-1"))).toBe(false)
	expect(task.alphaMessages.some((message) => message.queuedMessageIds?.includes("request-1"))).toBe(false)
})

it("preserves a concurrent Stop while preparing retained queue input", async () => {
	const { task, queue } = createTask()
	task.markCompleted()
	await queue.addMessageDurably("Follow up", [], "queued")
	const saving = deferred()
	const saved = deferred()
	const cleanup = deferred()
	vi.spyOn(queue, "flush").mockImplementationOnce(async () => {
		saving.resolve()
		await saved.promise
	})
	const abort = vi.fn(async () => {
		task.abort = true
		task["taskCancellationController"].abort()
		await cleanup.promise
	})
	Object.assign(task, {
		performAbortTask: abort,
		finalizeTerminationAfterAbort: (aborting: Promise<void>) => aborting,
	})
	const admission = task.resumeCompletedTaskFollowup("Follow up", [], "human", ["queued"])
	await saving.promise
	const stop = task.beginTaskCancellation()
	try {
		saved.resolve()
		await expect(admission).rejects.toThrow(/cancelled/i)
		expect(task.beginTaskCancellation()).toBe(stop)
		expect(abort).toHaveBeenCalledOnce()
		expect(queue.messages.map(({ id }) => id)).toEqual(["queued"])
		const joined = task.waitForTermination().then(() => "terminated")
		expect(await Promise.race([joined, new Promise((resolve) => setImmediate(resolve, "held"))])).toBe("held")
		cleanup.resolve()
		await expect(joined).resolves.toBe("terminated")
	} finally {
		cleanup.resolve()
		await stop.termination
	}
})

it("does not clear a newer lifecycle owner when an older lifecycle settles", async () => {
	const { task } = createTask()
	const old = deferred()
	const current = deferred()
	task["ownBackgroundLifecycle"]("resume", old.promise)
	task["ownBackgroundLifecycle"]("resume", current.promise)
	old.resolve()
	await old.promise
	expect(task["ownedLifecyclePromise"]).toBe(current.promise)
	current.resolve()
	await current.promise
	expect(task["ownedLifecyclePromise"]).toBeUndefined()
})

function createCompletionTask() {
	const { task } = createTask()
	Object.assign(task, {
		taskCancellationController: new AbortController(),
		userMessageContent: [],
		enableCheckpoints: false,
		runAgentRequests: vi.fn(async () => ({
			status: "completed",
			response: createAgentResponse([{ type: "text", text: "The requested work is done." }]),
		})),
		beginCanonicalLifecycleTurn: vi.fn(async () => undefined),
		getCanonicalLifecycleSnapshot: vi.fn(() => undefined),
		publishCanonicalLifecycleStepStatus: vi.fn(async () => undefined),
		appendAgentTurnEvent: vi.fn(async () => undefined),
		finishCanonicalLifecycleTurn: vi.fn(async () => undefined),
		flushAgentTurnEvents: vi.fn(async () => undefined),
		maybeCompactAfterTurn: vi.fn(async () => undefined),
		recordCompletionCandidate: vi.fn(),
		waitForCompletionGateDecision: vi.fn(async () => ({ allowed: true })),
		evaluateCompletionHooks: vi.fn(async () => ({})),
		presentCompletionResult: vi.fn(async () => undefined),
		finalizeTaskCompletion: vi.fn(async () => {
			task.markCompleted()
			return true
		}),
		say: vi.fn(async () => undefined),
		ask: vi.fn(async (type: string) => {
			if (type === "resume_task") task.abort = true
			return { response: "yesButtonClicked" }
		}),
	})
	return task
}

it("completes ordinary text through the real turn engine without waiting for acknowledgement", async () => {
	const task = createCompletionTask()
	await task["initiateTaskLoop"]([{ type: "text", text: "Finish the work." }])
	expect(task.isCompleted()).toBe(true)
	expect(task["runAgentRequests"]).toHaveBeenCalledOnce()
	expect(task.ask).not.toHaveBeenCalled()
})

it.each(["presentCompletionResult", "finalizeTaskCompletion"] as const)(
	"offers a visible recovery boundary when late %s fails",
	async (operation) => {
		const task = createCompletionTask()
		const failure = new Error(`late ${operation} write failed`)
		vi.mocked(task[operation]).mockRejectedValueOnce(failure)
		const outcome = task["initiateTaskLoop"]([{ type: "text", text: "Finish the work." }]).catch(
			(error: unknown) => error,
		)
		expect(await outcome).toBeUndefined()
		expect(task[operation]).toHaveBeenCalledOnce()
		expect(task.ask).toHaveBeenCalledWith("resume_task")
		expect(task.isCompleted()).toBe(false)
	},
)

it("does not reopen a durably completed task if publishing the final turn fails", async () => {
	const task = createCompletionTask()
	vi.mocked(task["finishCanonicalLifecycleTurn"]).mockRejectedValueOnce(new Error("Final turn publication failed"))

	await task["initiateTaskLoop"]([{ type: "text", text: "Finish the work." }])

	expect(task.isCompleted()).toBe(true)
	expect(task["finalizeTaskCompletion"]).toHaveBeenCalledOnce()
	expect(task.ask).not.toHaveBeenCalledWith("resume_task")
})
