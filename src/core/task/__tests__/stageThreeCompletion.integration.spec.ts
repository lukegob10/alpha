import { EventEmitter } from "node:events"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import type { Anthropic } from "@anthropic-ai/sdk"
import { AlphaCodeEventName, agentControlStateSchema, type TaskWorkPlan } from "@alpha-code/types"
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry"
import type { AlphaTerminal, AlphaTerminalProcessEvents } from "../../../integrations/terminal/types"

import { AgentControlStore, FileAgentControlPersistence } from "../../agent/AgentControlStore"
import { createAgentResponse } from "../../agent/AgentResponse"
import type { AgentTurnEvent } from "../../agent/AgentTurnEvents"
import { ToolScheduler } from "../../agent/ToolScheduler"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { getLegacyFileToolSchemas } from "../../prompts/tools/native-tools"
import { createAttemptCompletionTool } from "../../prompts/tools/native-tools/attempt_completion"
import { fingerprintContent } from "../../tools/contentVersion"
import { ToolRegistry } from "../../tools/ToolRegistry"
import { ToolRepetitionDetector } from "../../tools/ToolRepetitionDetector"
import { AlphaProvider } from "../../webview/AlphaProvider"
import { Task } from "../Task"
import { WorkspaceMutationGate } from "../WorkspaceMutationGate"

const TASK_ID = "stage-three-completion"
const CHANGE_SET_ID = "applied-worker-change"
const PRIMARY_CHANGE_SET_ID = `primary-change:${TASK_ID}`
const MAX_SCRIPTED_STEPS = 20
const MAX_UNVERIFIED_COMPLETION_ATTEMPTS = 3
const COMPLETION_TEXT = "The requested work is finished."

type ObligationKind = "worker" | "primary"
type UserContent = Anthropic.Messages.ContentBlockParam[]

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((settle) => {
		resolve = settle
	})
	return { promise, resolve }
}

function mockOwnedCommandProcess(task: Task, executionId: string) {
	const process = Object.assign(new EventEmitter<AlphaTerminalProcessEvents>(), { executionId, isSettled: false })
	vi.spyOn(TerminalRegistry, "getTerminals").mockReturnValue([
		{ taskId: task.taskId, running: true, process } as unknown as AlphaTerminal,
	])
	return process
}

async function createHarness() {
	const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "stage-three-completion-"))
	const persistence = new FileAgentControlPersistence(storagePath)
	const store = new AgentControlStore(persistence)
	await store.initialize()
	await store.ensureRoot({ taskId: TASK_ID, objective: "Verify task completion", status: "running" })
	await store.createAgent({
		taskId: "completion-worker",
		parentTaskId: TASK_ID,
		rootTaskId: TASK_ID,
		nickname: "Completion Worker",
		role: "worker",
		objective: "Produce a change requiring parent validation",
		status: "completed",
	})
	const events: AgentTurnEvent[] = []
	const requests: UserContent[] = []
	const completed = vi.fn()
	const say = vi.fn<Task["say"]>(async () => undefined)
	const cancellation = new AbortController()
	let task!: Task
	const ask = vi.fn<Task["ask"]>(async (type) => {
		if (type === "resume_task") {
			// Bounded-completion cases now remain live at a resume boundary. End the
			// fixture there so the test can inspect that boundary without hanging.
			task.abort = true
			cancellation.abort(new Error("Fixture ended after observing the resume boundary"))
		}
		return { response: "yesButtonClicked", text: "", images: [] }
	})
	const presentCompletionResult = vi.fn<Task["presentCompletionResult"]>(async () => undefined)
	const retractCompletionResult = vi.fn<Task["retractCompletionResult"]>(async () => undefined)
	const flush = vi.fn<Task["flushPendingToolResultsToHistory"]>(async () => true)
	const mutationGate = new WorkspaceMutationGate()
	const provider = {
		getParentCompletionDecision: vi.fn(async () => store.getParentCompletionDecision(TASK_ID, TASK_ID)),
		recordParentVerificationEvidence: vi.fn<() => Promise<void>>(async () => undefined),
		runWorkspaceMutation<T>(owner: Task, label: string, operation: () => Promise<T>) {
			return mutationGate.run(owner.taskId, label, operation, () => owner.abort)
		},
		prepareTaskCompletionLifecycle: vi.fn(async () => {
			await store.updateAgentStatus(TASK_ID, "completed", {}, TASK_ID)
		}),
		rollbackTaskCompletionLifecycle: vi.fn(async () => {
			await store.updateAgentStatus(TASK_ID, "pending", {}, TASK_ID)
			await store.updateAgentStatus(TASK_ID, "running", {}, TASK_ID)
		}),
	}

	// Keep the Task loop, engine, completion gate, completion tool, scheduler, and
	// finalizer real. The substituted adapters isolate provider/UI I/O and expose
	// the persistence await without introducing timers or a second completion loop.
	task = Object.assign(Object.create(Task.prototype), {
		taskId: TASK_ID,
		instanceId: "completion-fixture",
		taskKind: "primary",
		workspacePath: storagePath,
		globalStoragePath: storagePath,
		enableCheckpoints: false,
		abort: false,
		isTaskLoopActive: true,
		didComplete: false,
		didEmitTaskCompleted: false,
		didToolFailInCurrentTurn: false,
		userMessageContent: [],
		userMessageContentReady: false,
		apiConversationHistory: [],
		persistedToolResultIds: new Set<string>(),
		alphaMessages: [],
		messageQueueService: new MessageQueueService(),
		taskCancellationController: cancellation,
		commandExecutionEvidence: new Map(),
		pendingWaitAgentResultClaims: new Map(),
		stagedWaitAgentNotifications: new Map(),
		pendingWaitAgentNotificationBlocks: new Set(),
		consecutiveMistakeCount: 0,
		consecutiveMistakeLimit: 3,
		consecutiveNoToolUseCount: 0,
		consecutiveNoAssistantMessagesCount: 0,
		automaticMistakeRecoveryCount: 0,
		toolRepetitionDetector: new ToolRepetitionDetector(3),
		toolUsage: {},
		providerRef: { deref: () => provider },
		say,
		ask,
		presentCompletionResult,
		retractCompletionResult,
		flushPendingToolResultsToHistory: flush,
		requireAlphaMessagesSaved: vi.fn(async () => undefined),
		emitFinalTokenUsageUpdate: vi.fn(),
		beginCanonicalLifecycleTurn: vi.fn(async () => undefined),
		finishCanonicalLifecycleTurn: vi.fn(async () => undefined),
		publishCanonicalLifecycleStepStatus: vi.fn(async () => undefined),
		appendAgentTurnEvent: vi.fn(async (event: AgentTurnEvent) => {
			events.push(event)
		}),
		flushAgentTurnEvents: vi.fn(async () => undefined),
	}) as Task
	task.on(AlphaCodeEventName.TaskCompleted, completed)
	// This integration fixture manually registers historical read calls to test
	// completion bookkeeping. Production Task registries do not register them.
	const builtIns = new ToolRegistry()
	const legacyFileSchemas = getLegacyFileToolSchemas()
	const legacyFileSchema = (name: string) => {
		const schema = legacyFileSchemas.find((schema) => schema.type === "function" && schema.function.name === name)
		if (!schema) throw new Error(`Missing historical ${name} schema fixture`)
		return schema
	}
	const registry = new ToolRegistry({ includeBuiltIns: false })
	registry.register({
		name: "list_files",
		aliases: [],
		schema: legacyFileSchema("list_files"),
		capabilities: { concurrency: "serial", sideEffects: "none", controlFlow: false, requiresApproval: false },
		async execute({ callbacks }) {
			callbacks.pushToolResult("README.md")
		},
	})
	registry.register({
		name: "read_file",
		aliases: [],
		schema: legacyFileSchema("read_file"),
		capabilities: { concurrency: "serial", sideEffects: "none", controlFlow: false, requiresApproval: false },
		async execute({ call, callbacks }) {
			const args = call.nativeArgs
			if (!args || !("path" in args) || typeof args.path !== "string") {
				throw new Error("The read fixture requires the canonical native path argument")
			}
			callbacks.pushToolResult(await fs.readFile(path.join(storagePath, args.path), "utf8"))
		},
	})
	registry.register({
		...builtIns.resolve("shell")!,
		aliases: [],
		capabilities: { concurrency: "serial", sideEffects: "workspace", controlFlow: false, requiresApproval: false },
		async execute({ call, callbacks }) {
			const args = call.nativeArgs
			if (!call.id || !args || !("cmd" in args) || typeof args.cmd !== "string") {
				throw new Error("The command fixture requires canonical native command arguments and an ID")
			}
			const executionId = `fixture-${call.id}`
			task.beginCommandExecution(call.id, executionId, args.cmd)
			task.completeCommandExecution(call.id, { exitCode: 0 }, executionId)
			// A terminal command without captured, matching evidence cannot discharge the ledger debt.
			callbacks.pushToolResult(
				"Command exited with code 0; no current scoped verification evidence was credited.",
			)
		},
	})
	let guardTriggered = false
	const requestStep = vi.fn<Task["runAgentRequests"]>()
	task.runAgentRequests = requestStep

	const installCandidates = (
		beforeCandidate?: (step: number) => void | Promise<void>,
		interleaveReads: boolean | "repair-verification" | readonly string[] = false,
		deferResponseTransaction = false,
	) => {
		requestStep.mockImplementation(async (input) => {
			const receiptIds = task["getQueuedInputReceipts"](input)
			if (receiptIds.length) {
				task.apiConversationHistory.push({ role: "user", content: input, queued_message_ids: receiptIds })
				task.messageQueueService.acknowledgeMessages(receiptIds)
				await task.messageQueueService.flush()
			}
			// Model the request adapter's durable steering consumption; the real
			// steerUserMessage admission and completion-wait interruption remain intact.
			const pendingSteer = Reflect.get(task, "pendingSteerMessage") as
				| { text: string; onPersisted?: () => Promise<void> | void }
				| undefined
			if (pendingSteer) {
				Reflect.set(task, "pendingSteerMessage", undefined)
				input = [...input, { type: "text", text: pendingSteer.text }]
				await pendingSteer.onPersisted?.()
				Reflect.set(task, "steerMessageAwaitingPersistence", false)
			}
			requests.push(structuredClone(input))
			// This is only a test safety net. A production bounded handoff must occur
			// before this guard; throwing here becomes a failed turn, not incomplete.
			if (requests.length > MAX_SCRIPTED_STEPS) {
				guardTriggered = true
				throw new Error("Completion safety guard reached: the task requested more than 20 stagnant steps")
			}
			task.userMessageContent = []
			task.didToolFailInCurrentTurn = false
			const relevantFiles = typeof interleaveReads === "object" ? interleaveReads : undefined
			const relevantPath = relevantFiles?.[requests.length - 1]
			const isRead = relevantFiles
				? relevantPath !== undefined
				: interleaveReads === true && requests.length % 2 === 0
			const isRepair = interleaveReads === "repair-verification" && requests.length > 1
			await beforeCandidate?.(requests.length)
			const response = createAgentResponse(
				isRead || isRepair
					? [
							{
								type: "tool_call",
								id: `${isRepair ? "check" : "read"}-${requests.length}`,
								name: isRepair ? "exec_command" : relevantPath ? "read_file" : "list_files",
								arguments: isRepair
									? {
											cmd: `pnpm${" ".repeat(requests.length)}check-types`,
											workdir: storagePath,
											yield_time_ms: 1000,
										}
									: { path: relevantPath ?? `unrelated-${requests.length}` },
							},
						]
					: [{ type: "text", text: COMPLETION_TEXT }],
			)
			if (isRead || isRepair) {
				const outcome = await new ToolScheduler({
					task,
					registry,
					mode: "code",
					signal: cancellation.signal,
					preserveAbortedResults: true,
					onEvent: (event) => {
						events.push(event)
					},
				}).run(response)
				expect(outcome.results.map((result) => result.status)).toEqual(["success"])
			}
			return {
				status: "completed",
				response,
				...(deferResponseTransaction
					? {
							transaction: {
								commitResponse: async () => ({ status: "completed" as const, response }),
								executeEffects: async () => ({ status: "completed" as const, response }),
								release: () => undefined,
							},
						}
					: {}),
			}
		})
	}

	const addAppliedObligation = async (kind: ObligationKind, files = ["src/changed.ts"]) => {
		const content = "export const changed = true\n"
		for (const file of files) {
			await fs.mkdir(path.dirname(path.join(storagePath, file)), { recursive: true })
			await fs.writeFile(path.join(storagePath, file), content)
		}
		if (kind === "primary") {
			await store.recordPrimaryMutation({
				rootTaskId: TASK_ID,
				parentTaskId: TASK_ID,
				workspacePath: storagePath,
				fileVersions: Object.fromEntries(files.map((file) => [file, fingerprintContent(content)])),
				at: 2_000,
			})
			return
		}
		await store.recordWorkerChangeSet({
			rootTaskId: TASK_ID,
			parentTaskId: TASK_ID,
			workerTaskId: "completion-worker",
			workerPath: "/root/completion_worker",
			workerNickname: "Completion Worker",
			groupId: "completion-group",
			changeSet: {
				id: CHANGE_SET_ID,
				status: "applied",
				changedFiles: files,
				createdAt: 1_000,
				updatedAt: 2_000,
			},
			reviewSource: "apply",
			at: 2_000,
		})
		await store.reconcileVerificationContent(
			TASK_ID,
			CHANGE_SET_ID,
			storagePath,
			Object.fromEntries(files.map((file) => [file, fingerprintContent(content)])),
			TASK_ID,
		)
	}

	const assertDurableObligationPending = async (kind: ObligationKind) => {
		const persisted = agentControlStateSchema.parse(await persistence.read())
		expect(persisted.verificationObligations).toContainEqual(
			expect.objectContaining({
				changeSetId: kind === "primary" ? PRIMARY_CHANGE_SET_ID : CHANGE_SET_ID,
				parentTaskId: TASK_ID,
				status: "pending",
				...(kind === "primary" ? { origin: "primary", contentVersion: 1, workspacePath: storagePath } : {}),
			}),
		)
		expect(store.getParentCompletionDecision(TASK_ID, TASK_ID).allowed).toBe(true)
	}

	const run = () => {
		const initiateTaskLoop = Reflect.get(task, "initiateTaskLoop") as (input: UserContent) => Promise<void>
		return initiateTaskLoop.call(task, [{ type: "text", text: "Finish the requested work." }])
	}

	const assertNotCompleted = () => {
		expect(Reflect.get(task, "didComplete")).toBe(false)
		expect(completed).not.toHaveBeenCalled()
		expect(events.filter((event) => event.type === "task_completed" && event.status === "completed")).toHaveLength(
			0,
		)
	}

	const assertRecoverableStop = () => {
		expect(guardTriggered, "Production must stop before the test's 20-step safety guard").toBe(false)
		expect(requests.length).toBeLessThanOrEqual(MAX_SCRIPTED_STEPS)
		assertNotCompleted()
		expect(ask).toHaveBeenCalledWith("resume_task")
		expect(events.filter((event) => event.type === "task_incomplete")).toHaveLength(0)
		expect(events.filter((event) => event.type === "task_failed")).toHaveLength(0)
		expect(events).toContainEqual(expect.objectContaining({ type: "task_completed", status: "aborted" }))
	}

	const useManagedCompletionDecision = () => {
		// Exercise the production descendant/mailbox decision, not an invented
		// rejection shape. These cases have no command or file-change evidence.
		const managedProvider = Object.assign(Object.create(AlphaProvider.prototype), {
			agentControlStore: store,
			recordParentVerificationEvidence: vi.fn(async () => undefined),
			ensureAgentControlRoot: vi.fn(async () => store.getAgent(TASK_ID, TASK_ID)!),
		}) as AlphaProvider
		provider.getParentCompletionDecision.mockImplementation(() => managedProvider.getParentCompletionDecision(task))
	}

	const useRealManagedCompletionLifecycle = () => {
		const managedProvider = Object.assign(Object.create(AlphaProvider.prototype), {
			agentControlStore: store,
			agentControlStoreReady: Promise.resolve(),
			agentControlRootStatusWrites: new Map<string, Promise<void>>(),
		}) as AlphaProvider
		provider.getParentCompletionDecision.mockImplementation(() => managedProvider.getParentCompletionDecision(task))
		provider.recordParentVerificationEvidence.mockImplementation(() =>
			managedProvider.recordParentVerificationEvidence(task),
		)
		provider.prepareTaskCompletionLifecycle.mockImplementation(() =>
			managedProvider.prepareTaskCompletionLifecycle(TASK_ID),
		)
		provider.rollbackTaskCompletionLifecycle.mockImplementation(() =>
			managedProvider.rollbackTaskCompletionLifecycle(TASK_ID),
		)
		return managedProvider
	}

	return {
		task,
		store,
		persistence,
		events,
		requests,
		completed,
		ask,
		flush,
		provider,
		mutationGate,
		storagePath,
		presentCompletionResult,
		installCandidates,
		addAppliedObligation,
		assertDurableObligationPending,
		assertNotCompleted,
		assertRecoverableStop,
		useManagedCompletionDecision,
		useRealManagedCompletionLifecycle,
		guardTriggered: () => guardTriggered,
		cancel: () => {
			task.abort = true
			cancellation.abort(new Error("Fixture user cancellation"))
		},
		run,
		async dispose() {
			task.messageQueueService.removeAllListeners()
			await store.shutdown()
			await fs.rm(storagePath, { recursive: true, force: true })
		},
	}
}

describe("Stage Three durable completion integration", () => {
	const harnesses: Awaited<ReturnType<typeof createHarness>>[] = []

	afterEach(async () => {
		await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()))
		vi.restoreAllMocks()
		vi.useRealTimers()
	})

	async function setup(advanceOwnerHeartbeat = false) {
		// Long runtime waits must advance the owner's real heartbeat along with
		// completion timers, so install the fake clock before acquiring its lease.
		if (advanceOwnerHeartbeat) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
		const harness = await createHarness()
		harnesses.push(harness)
		harness.installCandidates()
		return harness
	}

	it("runs a configured Stop hook once per completion candidate and feeds its continuation as the next model input", async () => {
		const harness = await setup()
		const configuredHook = {
			command: process.execPath,
			args: [
				"-e",
				"let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{const request=JSON.parse(input);process.stdout.write(JSON.stringify(request.stop_hook_active?{}:{decision:'block',reason:'Check the final result again.'}))})",
			],
		}
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(
			() =>
				({
					get: (key: string) => (key === "completionHooks" ? { stop: [configuredHook] } : undefined),
					inspect: (key: string) =>
						key === "completionHooks"
							? { key: "alpha.completionHooks", globalValue: { stop: [configuredHook] } }
							: undefined,
				}) as any,
		)
		const evaluate = vi.spyOn(harness.task, "evaluateCompletionHooks")
		await harness.run()
		expect(evaluate).toHaveBeenCalledTimes(2)
		expect(harness.requests).toHaveLength(2)
		expect(JSON.stringify(harness.requests[1])).toContain("Check the final result again.")
		expect(harness.presentCompletionResult).toHaveBeenCalledOnce()
		expect(harness.completed).toHaveBeenCalledOnce()
	})

	it("continues configured hook repair until cancellation without promoting completion", async () => {
		const harness = await setup()
		const configuredHook = {
			command: process.execPath,
			args: ["-e", "process.stdout.write(JSON.stringify({decision:'block',reason:'More work is required.'}))"],
		}
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(
			() =>
				({
					get: (key: string) => (key === "completionHooks" ? { stop: [configuredHook] } : undefined),
					inspect: (key: string) =>
						key === "completionHooks"
							? { key: "alpha.completionHooks", globalValue: { stop: [configuredHook] } }
							: undefined,
				}) as any,
		)
		const evaluate = harness.task.evaluateCompletionHooks.bind(harness.task)
		vi.spyOn(harness.task, "evaluateCompletionHooks").mockImplementation(async (...args) => {
			const outcome = await evaluate(...args)
			if (harness.requests.length === 6) harness.cancel()
			return outcome
		})
		await harness.run()
		expect(harness.requests).toHaveLength(6)
		expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		expect(harness.presentCompletionResult).not.toHaveBeenCalled()
		expect(harness.completed).not.toHaveBeenCalled()
	})

	it("selects SubagentStop only for a managed child", async () => {
		const harness = await setup()
		const configuredHook = {
			command: process.execPath,
			args: [
				"-e",
				"let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{const request=JSON.parse(input);process.stdout.write(JSON.stringify({decision:'block',reason:request.hook_event_name+' '+request.agent_type}))})",
			],
		}
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(
			() =>
				({
					get: (key: string) => (key === "completionHooks" ? { subagentStop: [configuredHook] } : undefined),
					inspect: (key: string) =>
						key === "completionHooks"
							? { key: "alpha.completionHooks", globalValue: { subagentStop: [configuredHook] } }
							: undefined,
				}) as any,
		)
		Object.assign(harness.task, { taskKind: "subagent", parentTaskId: "parent", subagentRole: "worker" })
		expect(await harness.task.evaluateCompletionHooks("done")).toEqual({})
		Object.assign(harness.task, { subagentGroupId: "managed-group" })
		expect(await harness.task.evaluateCompletionHooks("done")).toMatchObject({
			prompt: "SubagentStop worker",
			hookPrompt: {
				event: "SubagentStop",
				fragments: [{ hook_run_id: expect.any(String), text: "SubagentStop worker" }],
			},
		})
	})

	it("runs SubagentStop through a managed child's completion loop", async () => {
		const harness = await setup()
		Object.assign(harness.task, {
			taskId: "completion-worker",
			taskKind: "subagent",
			parentTaskId: TASK_ID,
			subagentGroupId: "completion-group",
			subagentRole: "worker",
		})
		const configuredHook = {
			command: process.execPath,
			args: [
				"-e",
				"let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{const request=JSON.parse(input);if(request.hook_event_name!=='SubagentStop'||request.session_id!=='stage-three-completion'||request.agent_id!=='completion-worker'||request.agent_transcript_path!==null)process.exit(3);process.stdout.write(JSON.stringify(request.stop_hook_active?{}:{decision:'block',reason:'Child needs another pass.'}))})",
			],
		}
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(
			() =>
				({
					get: (key: string) => (key === "completionHooks" ? { subagentStop: [configuredHook] } : undefined),
					inspect: (key: string) =>
						key === "completionHooks"
							? { key: "alpha.completionHooks", globalValue: { subagentStop: [configuredHook] } }
							: undefined,
				}) as any,
		)
		const evaluate = vi.spyOn(harness.task, "evaluateCompletionHooks")
		await harness.run()
		expect(evaluate).toHaveBeenCalledTimes(2)
		expect(harness.requests).toHaveLength(2)
		expect(JSON.stringify(harness.requests[1])).toContain("Child needs another pass.")
		expect(harness.presentCompletionResult).toHaveBeenCalledOnce()
		expect(harness.completed).toHaveBeenCalledOnce()
	})

	it("resets the hook active flag when new human guidance is delivered", async () => {
		const harness = await setup()
		const configuredHook = {
			command: process.execPath,
			args: ["-e", "process.stdout.write(JSON.stringify({decision:'block',reason:'Check again.'}))"],
		}
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(
			() =>
				({
					get: (key: string) => (key === "completionHooks" ? { stop: [configuredHook] } : undefined),
					inspect: (key: string) =>
						key === "completionHooks"
							? { key: "alpha.completionHooks", globalValue: { stop: [configuredHook] } }
							: undefined,
				}) as any,
		)
		for (let attempt = 0; attempt < 3; attempt++) {
			expect(await harness.task.evaluateCompletionHooks("done")).toMatchObject({ prompt: "Check again." })
		}
		expect(await harness.task.evaluateCompletionHooks("done")).toMatchObject({ prompt: "Check again." })
		expect(Reflect.get(harness.task, "completionHookActive")).toBe(true)
		const buildUserMessageContent = Reflect.get(harness.task, "buildUserMessageContent") as (
			text: string,
		) => unknown
		buildUserMessageContent.call(harness.task, "Please revisit the task.")
		expect(Reflect.get(harness.task, "completionHookActive")).toBe(false)
		expect(await harness.task.evaluateCompletionHooks("done")).toMatchObject({ prompt: "Check again." })
	})

	async function observePendingCandidate(harness: Awaited<ReturnType<typeof createHarness>>, useFakeClock = true) {
		if (useFakeClock && !vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
		const entered = deferred()
		const gate = harness.task.getCompletionGateDecision.bind(harness.task)
		vi.spyOn(harness.task, "getCompletionGateDecision").mockImplementation(async () => {
			entered.resolve()
			return gate()
		})
		const running = harness.run()
		await Promise.race([
			entered.promise,
			running.then(() => {
				throw new Error("Task ended before evaluating the completion candidate")
			}),
		])
		return { running }
	}

	it("reaches text completion after sixteen distinct successful commands without semantic progress metadata", async () => {
		const harness = await setup()
		const { task } = harness
		const completeStep = task.runAgentRequests
		const registry = new ToolRegistry({ includeBuiltIns: false })
		registry.register({
			...new ToolRegistry().resolve("shell")!,
			capabilities: {
				concurrency: "serial",
				sideEffects: "workspace",
				controlFlow: false,
				requiresApproval: false,
			},
			async execute({ call, callbacks }) {
				const command = call.nativeArgs && "cmd" in call.nativeArgs ? call.nativeArgs.cmd : undefined
				if (!call.id || typeof command !== "string") throw new Error("Missing fixture command")
				task.beginCommandExecution(call.id, call.id, command)
				task.completeCommandExecution(call.id, { exitCode: 0 }, call.id)
				// Match ExecuteCommandTool's successful process receipt, without claiming
				// a supported Git/rg inspection or crediting any acceptance check.
				callbacks.setResultMetadata?.({ status: "success", exitCode: 0 })
				callbacks.pushToolResult("Command exited with code 0.")
			},
		})
		task.runAgentRequests = vi.fn<Task["runAgentRequests"]>(async (input, includeFileDetails, onPersisted) => {
			if (harness.requests.length === 16) return completeStep(input, includeFileDetails, onPersisted)
			harness.requests.push(structuredClone(input))
			task.userMessageContent = []
			const response = createAgentResponse([
				{
					type: "tool_call",
					id: `inspection-${harness.requests.length}`,
					name: "exec_command",
					arguments: {
						cmd: `git status --short # inspection ${harness.requests.length}`,
						workdir: harness.storagePath,
						yield_time_ms: 1000,
					},
				},
			])
			const outcome = await new ToolScheduler({
				task,
				registry,
				mode: "code",
				onEvent: (event) => {
					harness.events.push(event)
				},
			}).run(response)
			expect(outcome.results.map((result) => result.status)).toEqual(["success"])
			return { status: "completed", response }
		})

		await harness.run()
		expect(harness.requests).toHaveLength(17)
		expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		expect(
			harness.events.filter((event) => event.type === "tool_result" && event.name === "exec_command"),
		).toHaveLength(16)
		expect(harness.presentCompletionResult).toHaveBeenCalledOnce()
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(Reflect.get(task, "didComplete")).toBe(true)
	})

	it("completes a settled primary edit in one text response", async () => {
		const harness = await setup()
		await harness.addAppliedObligation("primary", ["README.md"])
		await harness.run()
		expect(harness.requests).toHaveLength(1)
		expect(
			harness.events.filter((event) => event.type === "tool_result" && event.name === "exec_command"),
		).toHaveLength(0)
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.store.getParentCompletionDecision(TASK_ID).allowed).toBe(true)
	})

	it.each(["known", "unknown"] as const)(
		"completes this turn and a follow-up after a settled operation with %s workspace scope",
		async (scope) => {
			const harness = await setup()
			// A retained primary accepts composer input once the preceding request has returned.
			harness.task["isTaskLoopActive"] = false
			const readmePath = path.join(harness.storagePath, "README.md")
			await harness.addAppliedObligation("primary", ["README.md"])
			const readme = await fs.readFile(readmePath, "utf8")
			const executionId = "earlier-command"
			await harness.store.reservePrimaryMutation(TASK_ID, TASK_ID, harness.storagePath, executionId)
			await harness.store.recordPrimaryMutation({
				rootTaskId: TASK_ID,
				parentTaskId: TASK_ID,
				workspacePath: harness.storagePath,
				fileVersions:
					scope === "unknown"
						? { __unobserved_command_scope__: executionId }
						: { "README.md": fingerprintContent(readme) },
				scopeUnresolved: scope === "unknown",
				reservationToken: executionId,
			})
			harness.task.beginCommandExecution("diff-check", "physical-diff-check", "git diff --check")
			harness.task.completeCommandExecution("diff-check", { exitCode: 0 }, "physical-diff-check")

			await harness.run()

			expect(harness.completed).toHaveBeenCalledOnce()
			expect(harness.requests).toHaveLength(1)
			const followup = "Explain the README change."
			const explanation = "The README documents the requested change."
			vi.mocked(harness.task.runAgentRequests).mockImplementationOnce(
				async (input, _includeFileDetails, onPersisted) => {
					harness.requests.push(structuredClone(input))
					await onPersisted?.()
					const response = createAgentResponse([
						{
							type: "tool_call",
							id: "finish-followup",
							name: "attempt_completion",
							arguments: { result: explanation },
						},
					])
					const outcome = await new ToolScheduler({
						task: harness.task,
						// Historical surfaces can still execute the legacy completion action.
						registry: new ToolRegistry({ nativeTools: [createAttemptCompletionTool("primary")] }),
						mode: "code",
					}).run(response)
					expect(outcome.results).toMatchObject([{ callId: "finish-followup", status: "success" }])
					return { status: "completed", response }
				},
			)
			await harness.task.resumeCompletedTaskFollowup(followup)
			await harness.task.waitForTermination()

			expect(harness.completed).toHaveBeenCalledTimes(2)
			expect(harness.requests).toHaveLength(2)
			expect(JSON.stringify(harness.requests[1])).toContain(followup)
			expect(harness.presentCompletionResult).toHaveBeenCalledTimes(2)
			expect(harness.presentCompletionResult).toHaveBeenLastCalledWith(explanation, undefined, false)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.task.say).not.toHaveBeenCalledWith("error", expect.any(String))
			expect(harness.store.getVerificationObligations({ parentTaskId: TASK_ID })).toEqual([
				expect.objectContaining({
					status: "pending",
					...(scope === "unknown" ? { scopeUnresolved: true } : {}),
					mutationReservations: [],
				}),
			])
			expect(await fs.readFile(readmePath, "utf8")).toBe(readme)
		},
	)

	it("finishes text once after a passing acceptance check is reworded without rerunning it", async () => {
		const harness = await setup()
		await fs.writeFile(path.join(harness.storagePath, "check.js"), "process.exit(0)")
		const plan: TaskWorkPlan = {
			objective: "Verify the requested change",
			constraints: [],
			notes: [],
			checks: [
				{
					id: "behavior",
					description: "Run the check",
					command: "node check.js",
					cwd: null,
					paths: ["check.js"],
					reusable: true,
				},
			],
		}
		await harness.task.updateWorkPlan(plan)
		await harness.task.admitCommandExecution("check", "physical-check", "node check.js", harness.storagePath)
		harness.task.completeCommandExecution("check", { exitCode: 0 }, "physical-check")
		await harness.task.getWorkContext()
		await harness.task.updateWorkPlan({
			...plan,
			checks: [{ ...plan.checks[0], description: "Confirm the completed behavior", cwd: "." }],
		})

		await harness.run()

		expect(harness.requests).toHaveLength(1)
		expect(harness.task.workContext?.receipts[0].status).toBe("passed")
		expect(harness.task.getCompletionStageMetrics()).toMatchObject({ candidateCount: 1, rejectionCount: 0 })
		expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		expect(harness.completed).toHaveBeenCalledOnce()
	})

	it("allows text completion with a real durable advisory Worker receipt", async () => {
		const obligationKind: ObligationKind = "worker"
		const harness = await setup()
		await harness.addAppliedObligation(obligationKind)
		await harness.assertDurableObligationPending(obligationKind)

		await harness.run()

		expect(harness.requests).toHaveLength(1)
		expect(harness.completed).toHaveBeenCalledOnce()
		await harness.assertDurableObligationPending(obligationKind)
	})

	it("retains text completion when an advisory Worker receipt arrives during the persistence await", async () => {
		const obligationKind: ObligationKind = "worker"
		const harness = await setup()
		const entered = deferred()
		const release = deferred()
		harness.flush.mockImplementationOnce(async () => {
			entered.resolve()
			await release.promise
			return true
		})
		const running = harness.run()
		try {
			await Promise.race([
				entered.promise,
				running.then(() => {
					throw new Error("Task ended before reaching the completion persistence barrier")
				}),
			])
			expect(harness.provider.getParentCompletionDecision).toHaveBeenCalled()
			await harness.addAppliedObligation(obligationKind)
			await harness.assertDurableObligationPending(obligationKind)
		} finally {
			release.resolve()
			await running
		}

		expect(harness.store.getAgent(TASK_ID, TASK_ID)?.status).toBe("completed")
		await harness.assertDurableObligationPending(obligationKind)
	})

	it("retains one text completion candidate until a running command and its verification publication settle", async () => {
		const harness = await setup()
		const firstCandidateUsage = harness.task.getTokenUsage()
		const publication = deferred()
		harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() => publication.promise)
		harness.task.beginCommandExecution("running-check", "physical-running-check", "pnpm exec vitest run")
		expect(harness.task.hasActiveCommandExecutions()).toBe(true)
		expect(harness.store.getVerificationObligations({ parentTaskId: TASK_ID })).toEqual([])

		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(1_000)
			harness.assertNotCompleted()
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.task.consecutiveMistakeCount).toBe(0)
			harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
			await vi.advanceTimersByTimeAsync(1_000)
			expect(harness.provider.recordParentVerificationEvidence).toHaveBeenCalledOnce()
			harness.assertNotCompleted()
			expect(harness.requests).toHaveLength(1)
		} finally {
			publication.resolve()
			harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
		expect(harness.requests).toHaveLength(1)
		expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.store.getAgent(TASK_ID, TASK_ID)?.status).toBe("completed")
		const metrics = harness.task.getCompletionStageMetrics()
		expect(metrics).toMatchObject({
			candidateCount: 1,
			rejectionCount: 0,
			repairToolCount: 0,
			firstCandidateAt: expect.any(Number),
			persistenceSettledAt: expect.any(Number),
			completedAt: expect.any(Number),
			firstCandidateUsage,
			settledUsage: harness.task.getTokenUsage(),
		})
		expect(metrics.firstCandidateAt).toBeLessThanOrEqual(metrics.persistenceSettledAt!)
		expect(metrics.persistenceSettledAt).toBeLessThanOrEqual(metrics.completedAt!)
		expect(metrics.runtimeWaitMs).toBeGreaterThanOrEqual(2_000)
	})

	it("retains one text candidate until a delayed mutation receipt is durably released", async () => {
		const harness = await setup()
		const token = "delayed-no-op-receipt"
		await harness.store.reservePrimaryMutation(TASK_ID, TASK_ID, harness.storagePath, token)
		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(1_000)
			harness.assertNotCompleted()
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.task.consecutiveMistakeCount).toBe(0)
			const persisted = agentControlStateSchema.parse(await harness.persistence.read())
			expect(persisted.verificationObligations).toContainEqual(
				expect.objectContaining({ mutationReservations: [token], status: "pending" }),
			)
		} finally {
			// A proven no-op has no changed-file debt after its final receipt lands.
			await harness.store.releasePrimaryMutation(TASK_ID, TASK_ID, token)
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
		expect(harness.requests).toHaveLength(1)
		expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.store.getVerificationObligations({ parentTaskId: TASK_ID })).toEqual([])
	})

	it("keeps the same candidate while overlapping command exits settle within their individual deadlines", async () => {
		const harness = await setup(true)
		const { task } = harness
		task.beginCommandExecution("extension", "first", "pnpm --dir src check-types")
		task.beginCommandExecution("webview", "second", "pnpm --dir webview-ui check-types")
		mockOwnedCommandProcess(task, "second")
		task.markCommandExecutionExitObserved("extension", "first")
		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(20_000)
			task.markCommandExecutionExitObserved("webview", "second")
			await vi.advanceTimersByTimeAsync(5_000)
			task.completeCommandExecution("extension", { exitCode: 0 }, "first")
			await vi.advanceTimersByTimeAsync(15_000)
			harness.assertNotCompleted()
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		} finally {
			task.completeCommandExecution("webview", { exitCode: 0 }, "second")
			await vi.advanceTimersByTimeAsync(250)
			await running
		}
		expect(task.getCommandExecutionEvidence().map(({ exitCode }) => exitCode)).toEqual([0, 0])
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.requests).toHaveLength(1)
	})

	it.each(["settles", "stalls"])(
		"observes successive command evidence writes when the second %s",
		async (outcome) => {
			const harness = await setup(true)
			const first = deferred()
			const second = deferred()
			harness.provider.recordParentVerificationEvidence
				.mockImplementationOnce(() => first.promise)
				.mockImplementationOnce(() => second.promise)
			for (const id of ["first", "second"]) {
				harness.task.beginCommandExecution(id, id, "pnpm check-types")
				harness.task.completeCommandExecution(id, { exitCode: 0 }, id)
			}
			const { running } = await observePendingCandidate(harness)
			try {
				await vi.advanceTimersByTimeAsync(20_000)
				expect(harness.provider.recordParentVerificationEvidence).toHaveBeenCalledOnce()
				first.resolve()
				await vi.advanceTimersByTimeAsync(20_000)
				expect(harness.provider.recordParentVerificationEvidence).toHaveBeenCalledTimes(2)
				harness.assertNotCompleted()
				expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
				if (outcome === "stalls") {
					await vi.advanceTimersByTimeAsync(10_001)
					expect(harness.ask).toHaveBeenCalledWith("resume_task")
					expect(harness.task.getCompletionStageMetrics()).toMatchObject({
						lastReasonCode: "runtime_timeout",
						lastWaitReason: "evidence_pending",
					})
				}
			} finally {
				first.resolve()
				second.resolve()
				await vi.advanceTimersByTimeAsync(250)
				await running
			}
			expect(harness.completed).toHaveBeenCalledTimes(outcome === "settles" ? 1 : 0)
			expect(harness.requests).toHaveLength(1)
		},
	)

	it.each([false, true])(
		"tracks the age of each missing mutation receipt (first stays missing: %s)",
		async (stuck) => {
			const harness = await setup(true)
			const { store, storagePath } = harness
			await store.reservePrimaryMutation(TASK_ID, TASK_ID, storagePath, "first")
			const { running } = await observePendingCandidate(harness)
			try {
				await vi.advanceTimersByTimeAsync(20_000)
				await store.reservePrimaryMutation(TASK_ID, TASK_ID, storagePath, "second")
				if (!stuck) await store.releasePrimaryMutation(TASK_ID, TASK_ID, "first")
				await vi.advanceTimersByTimeAsync(20_000)
				harness.assertNotCompleted()
				if (stuck) {
					harness.assertRecoverableStop()
				} else {
					expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
				}
			} finally {
				if (stuck) await store.releasePrimaryMutation(TASK_ID, TASK_ID, "first")
				await store.releasePrimaryMutation(TASK_ID, TASK_ID, "second")
				await vi.advanceTimersByTimeAsync(250)
				await running
			}
			expect(harness.completed).toHaveBeenCalledTimes(stuck ? 0 : 1)
			expect(harness.requests).toHaveLength(1)
		},
	)

	it("rechecks command activity admitted during the text durable completion read", async () => {
		const harness = await setup()
		const entered = deferred()
		const release = deferred()
		harness.provider.getParentCompletionDecision.mockImplementationOnce(async () => {
			const decision = harness.store.getParentCompletionDecision(TASK_ID, TASK_ID)
			entered.resolve()
			await release.promise
			return decision
		})
		const { running } = await observePendingCandidate(harness)
		try {
			await entered.promise
			harness.task.beginCommandExecution("late-check", "physical-late-check", "pnpm exec vitest run")
			release.resolve()
			await vi.advanceTimersByTimeAsync(1_000)
			harness.assertNotCompleted()
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		} finally {
			release.resolve()
			harness.task.completeCommandExecution("late-check", { exitCode: 0 }, "physical-late-check")
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
		expect(harness.requests).toHaveLength(1)
		expect(harness.completed).toHaveBeenCalledOnce()
	})

	it("waits for a healthy command beyond the observation window and completes after its receipt settles", async () => {
		const harness = await setup(true)
		harness.task.beginCommandExecution("running-check", "physical-running-check", "pnpm exec vitest run")
		const process = mockOwnedCommandProcess(harness.task, "physical-running-check")
		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(60_000)
			harness.assertNotCompleted()
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.task.consecutiveMistakeCount).toBe(0)
			expect(harness.task.hasActiveCommandExecutions()).toBe(true)
			expect(process.listenerCount("completed")).toBe(1)
		} finally {
			harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.requests).toHaveLength(1)
		expect(process.eventNames()).toEqual([])
	})

	it("bounds an orphan mutation receipt wait during text completion without a model retry", async () => {
		const harness = await setup()
		await harness.store.reservePrimaryMutation(TASK_ID, TASK_ID, harness.storagePath, "orphan-receipt")
		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(31_000)
			await running
			harness.assertRecoverableStop()
			expect(harness.requests).toHaveLength(1)
			expect(harness.task.consecutiveMistakeCount).toBe(0)
		} finally {
			harness.cancel()
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
	})

	async function setupChildWithPendingReceipt() {
		const harness = await setup(true)
		harness.useManagedCompletionDecision()
		const childId = "shared-workspace-child"
		const token = "child-workspace-edit"
		await harness.store.createAgent({
			taskId: childId,
			parentTaskId: TASK_ID,
			rootTaskId: TASK_ID,
			nickname: "Shared Workspace Child",
			role: "explore",
			objective: "Finish and record a shared workspace edit",
			status: "running",
		})
		await harness.store.reservePrimaryMutation(TASK_ID, TASK_ID, harness.storagePath, token)
		return { harness, childId, token }
	}

	it("waits for a managed child with a pending workspace receipt past the orphan deadline", async () => {
		const { harness, childId, token } = await setupChildWithPendingReceipt()
		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(31_000)
			harness.assertNotCompleted()
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.requests).toHaveLength(1)
		} finally {
			await harness.store.releasePrimaryMutation(TASK_ID, TASK_ID, token)
			await harness.store.updateAgentStatus(childId, "completed", {}, TASK_ID)
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.requests).toHaveLength(1)
	})

	it("starts the orphan deadline after the last managed child stops with the receipt missing", async () => {
		const { harness, childId, token } = await setupChildWithPendingReceipt()
		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(31_000)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			await harness.store.updateAgentStatus(childId, "failed", {}, TASK_ID)
			await vi.advanceTimersByTimeAsync(29_000)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			await vi.advanceTimersByTimeAsync(2_000)
			expect(harness.ask).toHaveBeenCalledWith("resume_task")
			await running
			harness.assertRecoverableStop()
			expect(harness.task.getCompletionStageMetrics()).toMatchObject({ lastReasonCode: "runtime_timeout" })
			expect(harness.store.getVerificationObligations({ parentTaskId: TASK_ID })).toContainEqual(
				expect.objectContaining({ mutationReservations: [token] }),
			)
			expect(harness.requests).toHaveLength(1)
		} finally {
			harness.cancel()
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
	})

	it("bounds a stuck verification publisher during text completion without another model request", async () => {
		const harness = await setup()
		const publication = deferred()
		harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() => publication.promise)
		harness.task.beginCommandExecution("running-check", "physical-running-check", "pnpm exec vitest run")
		harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
		const { running } = await observePendingCandidate(harness)
		let settled = false
		void running.then(() => {
			settled = true
		})
		try {
			await vi.advanceTimersByTimeAsync(31_000)
			expect(settled, "Completion must not wait forever on a finished command's publisher").toBe(true)
			harness.assertRecoverableStop()
			expect(harness.requests).toHaveLength(1)
			expect(harness.task.consecutiveMistakeCount).toBe(0)
		} finally {
			harness.cancel()
			publication.resolve()
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
	})

	it("cancels a text completion wait while verification publication remains unresolved", async () => {
		const harness = await setup()
		const publication = deferred()
		harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() => publication.promise)
		harness.task.beginCommandExecution("running-check", "physical-running-check", "pnpm exec vitest run")
		harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
		const { running } = await observePendingCandidate(harness)
		let settled = false
		void running.then(() => {
			settled = true
		})
		try {
			await vi.advanceTimersByTimeAsync(1_000)
			harness.cancel()
			await vi.advanceTimersByTimeAsync(1_000)
			expect(settled, "Cancellation must settle without waiting for the verification publisher").toBe(true)
			harness.assertNotCompleted()
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.events).toContainEqual(
				expect.objectContaining({ type: "task_completed", status: "aborted" }),
			)
		} finally {
			publication.resolve()
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
	})

	it("consumes real steering during a text completion wait without Resume or losing its persistence receipt", async () => {
		const harness = await setup()
		const onPersisted = vi.fn(async () => undefined)
		const guidance = "Check the new requirement before finishing."
		harness.task.beginCommandExecution("running-check", "physical-running-check", "pnpm exec vitest run")
		const process = mockOwnedCommandProcess(harness.task, "physical-running-check")
		harness.installCandidates((step) => {
			if (step === 2) {
				expect(process.eventNames()).toEqual([])
				harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
			}
		})
		const { running } = await observePendingCandidate(harness)
		try {
			await vi.advanceTimersByTimeAsync(1_000)
			expect(harness.requests).toHaveLength(1)
			expect(process.listenerCount("completed")).toBe(1)
			await harness.task.steerUserMessage(guidance, [], onPersisted)
			await vi.advanceTimersByTimeAsync(1_000)
			await running
			expect(harness.requests).toHaveLength(2)
			expect(JSON.stringify(harness.requests[1])).toContain(guidance)
			expect(onPersisted).toHaveBeenCalledOnce()
			expect(Reflect.get(harness.task, "pendingSteerMessage")).toBeUndefined()
			expect(Reflect.get(harness.task, "steerMessageAwaitingPersistence")).toBe(false)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.completed).toHaveBeenCalledOnce()
		} finally {
			harness.cancel()
			harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
			await vi.advanceTimersByTimeAsync(1_000)
			await running
		}
	})

	it("allows a queued receipt publisher to acquire the workspace mutation gate during text completion settlement", async () => {
		const harness = await setup()
		const token = "queued-receipt"
		await harness.store.reservePrimaryMutation(TASK_ID, TASK_ID, harness.storagePath, token)
		const entered = deferred()
		const release = deferred()
		const heldMutation = harness.mutationGate.run(TASK_ID, "earlier mutation", async () => {
			entered.resolve()
			await release.promise
		})
		await entered.promise
		const publisherQueued = deferred()
		let publication: Promise<void> | undefined
		harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() => {
			publication = harness.provider.runWorkspaceMutation(harness.task, "publish receipt", () =>
				harness.store.releasePrimaryMutation(TASK_ID, TASK_ID, token),
			)
			publisherQueued.resolve()
			return publication
		})
		harness.task.beginCommandExecution("running-check", "physical-running-check", "pnpm exec vitest run")
		let running: Promise<void> | undefined
		try {
			// Gate ordering is controlled by promises. Leave persistence and runtime
			// timers live so filesystem completion cannot strand a frozen follow-up poll.
			const candidate = await observePendingCandidate(harness, false)
			running = candidate.running
			harness.task.completeCommandExecution("running-check", { exitCode: 0 }, "physical-running-check")
			await publisherQueued.promise
			harness.assertNotCompleted()
			expect(harness.provider.recordParentVerificationEvidence).toHaveBeenCalledOnce()
			expect(harness.provider.prepareTaskCompletionLifecycle).not.toHaveBeenCalled()
			release.resolve()
			await heldMutation
			await publication
			await running
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.completed).toHaveBeenCalledOnce()
			expect(harness.store.getVerificationObligations({ parentTaskId: TASK_ID })).toEqual([])
		} finally {
			release.resolve()
			harness.cancel()
			await heldMutation
			await running
		}
	})

	function timeOutBackgroundCommandDuringFinalRead(
		harness: Awaited<ReturnType<typeof createHarness>>,
		waitForPublication = false,
	) {
		const callId = "owned-background"
		const executionId = "owned-background-execution"
		harness.task.beginCommandExecution(callId, executionId, "node application.cjs")
		const active = vi.spyOn(harness.task, "getActiveBackgroundCommandExecutionIds").mockReturnValue([executionId])
		let expired = false
		harness.provider.getParentCompletionDecision.mockImplementation(async () => {
			const decision = harness.store.getParentCompletionDecision(TASK_ID, TASK_ID)
			if (!expired && harness.provider.prepareTaskCompletionLifecycle.mock.calls.length > 0) {
				expired = true
				harness.task.failCommandExecution(callId, "timed_out", executionId)
				active.mockReturnValue([])
				if (waitForPublication) await harness.task["pendingCommandVerification"]
			}
			return decision
		})
		return { executionId, didTimeOut: () => expired }
	}

	it.each(["pending", "settled"] as const)(
		"finishes once when a background command times out during the final read with %s evidence",
		async (state) => {
			const harness = await setup()
			const { executionId, didTimeOut } = timeOutBackgroundCommandDuringFinalRead(harness, state === "settled")
			const publish = vi.fn(async () => undefined)
			if (state === "pending") {
				harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() =>
					harness.mutationGate.run(TASK_ID, "publish timed-out command evidence", publish),
				)
			}

			await harness.run()

			expect(didTimeOut()).toBe(true)
			if (state === "pending") expect(publish).toHaveBeenCalledOnce()
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.presentCompletionResult).toHaveBeenCalledOnce()
			expect(harness.completed).toHaveBeenCalledOnce()
			expect(harness.store.getAgent(TASK_ID, TASK_ID)?.status).toBe("completed")
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({ executionId, status: "timed_out" }),
			])
		},
	)

	it.each(["settles", "publishes every exit", "keeps changing"] as const)(
		"rechecks successive background exits during final reads when command evidence %s",
		async (outcome) => {
			const harness = await setup()
			harness.task.apiConversationHistory.push({
				role: "user",
				content: "<user_message>Where is retryLimit defined?</user_message>",
			})
			const commands = Array.from({ length: outcome === "settles" ? 2 : 6 }, (_, index) => `inspect-${index}`)
			for (const id of commands) {
				harness.task.beginCommandExecution(id, id, "rg retryLimit")
				harness.task.markCommandExecutionBackgrounded(id, id)
			}
			const terminals = commands.map((executionId) => ({
				taskId: TASK_ID,
				running: true,
				process: { executionId, isSettled: false },
			}))
			vi.spyOn(TerminalRegistry, "getTerminals").mockImplementation(() => terminals as unknown as AlphaTerminal[])
			let exits = 0
			harness.provider.getParentCompletionDecision.mockImplementation(async () => {
				const decision = await harness.store.getParentCompletionDecision(TASK_ID, TASK_ID)
				if (harness.store.getAgent(TASK_ID, TASK_ID)?.status === "completed" && exits < commands.length) {
					const id = commands[exits]
					terminals[exits++].running = false
					// A shell notification invalidates the snapshot. Its terminal result arrives after output drains.
					if (exits === 1 || outcome === "publishes every exit")
						harness.task.completeCommandExecution(id, { exitCode: 0 }, id)
					else harness.task.markCommandExecutionExitObserved(id, id)
				}
				return decision
			})

			await harness.run()

			expect(harness.requests).toHaveLength(1)
			expect(harness.provider.recordParentVerificationEvidence).toHaveBeenCalledTimes(
				outcome === "publishes every exit" ? commands.length : 1,
			)
			if (outcome !== "keeps changing") {
				expect(exits).toBe(commands.length)
				expect(harness.completed).toHaveBeenCalledOnce()
				expect(harness.presentCompletionResult).toHaveBeenCalledOnce()
				expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			} else {
				expect(exits).toBeLessThan(commands.length)
				expect(harness.task.getCompletionStageMetrics().lastReasonCode).toBe("stale_content")
				harness.assertRecoverableStop()
			}
		},
	)

	it("completes after a background shell exit during the final read while output and receipts still settle", async () => {
		const harness = await setup()
		const callId = "owned-background"
		const executionId = "owned-background-execution"
		harness.task.beginCommandExecution(callId, executionId, "node application.cjs")
		const active = vi.spyOn(harness.task, "getActiveBackgroundCommandExecutionIds").mockReturnValue([executionId])
		const publish = vi.fn(async () => undefined)
		harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() =>
			harness.mutationGate.run(TASK_ID, "publish completed command evidence", publish),
		)
		const recheckStarted = deferred()
		const releaseOutput = deferred()
		let settlement: Promise<void> | undefined
		const beginWait = harness.task.beginAgentWait.bind(harness.task)
		vi.spyOn(harness.task, "beginAgentWait").mockImplementation(() => {
			const wait = beginWait()
			if (settlement) recheckStarted.resolve()
			return wait
		})
		harness.provider.getParentCompletionDecision.mockImplementation(async () => {
			const decision = harness.store.getParentCompletionDecision(TASK_ID, TASK_ID)
			if (!settlement && harness.provider.prepareTaskCompletionLifecycle.mock.calls.length > 0) {
				active.mockReturnValue([])
				harness.task.markCommandExecutionExitObserved(callId, executionId)
				// The physical exit has released the terminal. Its output and mutation
				// settlement cannot finish until finalization releases the workspace lock.
				settlement = harness.mutationGate.run(TASK_ID, "settle command mutation", async () => {
					await releaseOutput.promise
					harness.task.completeCommandExecution(callId, { exitCode: 0 }, executionId)
				})
			}
			return decision
		})

		const running = harness.run()
		try {
			await Promise.race([
				recheckStarted.promise,
				running.then(() => {
					throw new Error("Task ended before joining the observed command's settlement")
				}),
			])
			harness.assertNotCompleted()
			expect(publish).not.toHaveBeenCalled()
			releaseOutput.resolve()
			await settlement
			await running

			expect(publish).toHaveBeenCalledOnce()
			expect(harness.requests).toHaveLength(1)
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.presentCompletionResult).toHaveBeenCalledOnce()
			expect(harness.completed).toHaveBeenCalledOnce()
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({ executionId, status: "succeeded", exitCode: 0 }),
			])
		} finally {
			releaseOutput.resolve()
			harness.cancel()
			await settlement
			await running
		}
	})

	it("lets real steering interrupt the final evidence recheck and delivers the guidance once", async () => {
		const harness = await setup()
		const { didTimeOut } = timeOutBackgroundCommandDuringFinalRead(harness)
		const publication = deferred()
		harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() => publication.promise)
		const waiting = deferred()
		const begin = harness.task.beginAgentWait.bind(harness.task)
		vi.spyOn(harness.task, "beginAgentWait").mockImplementation(() => {
			const wait = begin()
			if (didTimeOut()) waiting.resolve()
			return wait
		})
		const guidance = "Address the new requirement before finishing."
		const onPersisted = vi.fn(async () => undefined)
		const running = harness.run()
		try {
			await Promise.race([
				waiting.promise,
				running.then(() => {
					throw new Error("Task ended before waiting for the completion evidence")
				}),
			])
			await harness.task.steerUserMessage(guidance, [], onPersisted)
			publication.resolve()
			await running

			expect(harness.requests).toHaveLength(2)
			expect(JSON.stringify(harness.requests[1]).split(guidance)).toHaveLength(2)
			expect(onPersisted).toHaveBeenCalledOnce()
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.completed).toHaveBeenCalledOnce()
		} finally {
			publication.resolve()
			harness.cancel()
			await running
		}
	})

	it("completes text with advisory Worker evidence without requesting repair commands", async () => {
		const harness = await setup()
		await harness.addAppliedObligation("worker")
		harness.installCandidates(async () => {
			for (let read = 0; read < 5; read++) await harness.task.getCompletionGateDecision()
		}, "repair-verification")
		await harness.run()
		expect(harness.requests).toHaveLength(1)
		expect(harness.task.getCompletionStageMetrics()).toMatchObject({
			candidateCount: 1,
			rejectionCount: 0,
			repairToolCount: 0,
		})
		expect(
			harness.events.filter((event) => event.type === "tool_result" && event.name === "exec_command"),
		).toHaveLength(0)
		expect(harness.completed).toHaveBeenCalledOnce()
		await harness.assertDurableObligationPending("worker")
	})

	it("allows text completion after the objective's independent reads without inventing a check", async () => {
		const harness = await setup()
		const files = Array.from({ length: 10 }, (_, index) => `src/changed-${index}.ts`)
		await harness.addAppliedObligation("worker", files)
		harness.installCandidates(undefined, files)
		await harness.run()
		expect(harness.guardTriggered()).toBe(false)
		expect(harness.requests).toHaveLength(files.length + 1)
		expect(
			harness.events.filter((event) => event.type === "tool_result" && event.name === "read_file"),
		).toHaveLength(files.length)
		for (const event of harness.events) {
			if (event.type === "tool_result" && event.name === "read_file") expect(event.status).toBe("success")
		}
		expect(
			harness.events.filter((event) => event.type === "tool_result" && event.name === "exec_command"),
		).toHaveLength(0)
		expect(harness.completed).toHaveBeenCalledOnce()
	})

	it.each(["active descendant", "unconsumed result"] as const)(
		"handles text completion blocked by an %s without file-verification debt",
		async (blocker) => {
			const harness = await setup(blocker === "active descendant")
			harness.useManagedCompletionDecision()
			if (blocker === "active descendant") {
				await harness.store.createAgent({
					taskId: "active-managed-child",
					parentTaskId: TASK_ID,
					rootTaskId: TASK_ID,
					nickname: "Active Managed Child",
					role: "explore",
					objective: "Continue the requested exploration",
					status: "running",
				})
			} else {
				await harness.store.appendEvent({
					eventId: "unconsumed-managed-result",
					rootTaskId: TASK_ID,
					sender: "completion-worker",
					recipient: TASK_ID,
					kind: "result",
					name: "agent_completed",
					payload: {
						taskId: "completion-worker",
						status: "completed",
						summary: "Review this result before finishing.",
					},
				})
			}
			expect(await harness.provider.getParentCompletionDecision()).toMatchObject({
				allowed: false,
				blockingObligations: [],
				message: expect.stringContaining(blocker === "active descendant" ? "still active" : "unconsumed"),
			})

			if (blocker === "active descendant") {
				const { running } = await observePendingCandidate(harness)
				try {
					await vi.advanceTimersByTimeAsync(60_000)
					harness.assertNotCompleted()
					expect(harness.requests).toHaveLength(1)
					expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
				} finally {
					await harness.store.updateAgentStatus("active-managed-child", "completed", {}, TASK_ID)
					await vi.advanceTimersByTimeAsync(1_000)
					await running
				}
				expect(harness.requests).toHaveLength(1)
				expect(harness.completed).toHaveBeenCalledOnce()
				return
			} else {
				await harness.run()
			}

			harness.assertRecoverableStop()
			expect(harness.requests.length).toBeLessThanOrEqual(MAX_UNVERIFIED_COMPLETION_ATTEMPTS)
			expect(harness.presentCompletionResult).not.toHaveBeenCalled()
			expect(harness.provider.prepareTaskCompletionLifecycle).not.toHaveBeenCalled()
			expect(
				harness.events.filter((event) => event.type === "tool_result" || event.type === "tool_batch_started"),
			).toHaveLength(0)
			const persisted = agentControlStateSchema.parse(await harness.persistence.read())
			expect(persisted.verificationObligations).toEqual([])
			const result = persisted.mailbox.find((entry) => entry.eventId === "unconsumed-managed-result")
			expect(result).toBeDefined()
			expect(result?.payload?.status).toBe("completed")
			expect(result?.acknowledgedAt).toBeUndefined()
		},
	)

	it("preserves the durably completed root through real provider text completion gates and reload", async () => {
		const harness = await setup()
		const managedProvider = harness.useRealManagedCompletionLifecycle()

		await harness.run()

		expect(harness.guardTriggered()).toBe(false)
		expect(harness.requests).toHaveLength(1)
		expect(Reflect.get(harness.task, "didComplete")).toBe(true)
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(
			harness.events.filter((event) => event.type === "task_completed" && event.status === "completed"),
		).toHaveLength(1)
		const completed = harness.store.getAgent(TASK_ID, TASK_ID)
		expect(completed).toMatchObject({ role: "root", status: "completed" })
		const persisted = agentControlStateSchema.parse(await harness.persistence.read())
		expect(persisted.agents.filter((agent) => agent.taskId === TASK_ID)).toEqual([completed])

		await managedProvider.recordParentVerificationEvidence(harness.task)
		expect(await managedProvider.getParentCompletionDecision(harness.task)).toMatchObject({ allowed: true })
		expect(harness.store.getAgent(TASK_ID, TASK_ID)).toEqual(completed)

		const reloaded = new AgentControlStore(new FileAgentControlPersistence(harness.storagePath))
		try {
			await reloaded.initialize()
			expect(reloaded.getAgent(TASK_ID, TASK_ID)).toEqual(completed)
			expect(reloaded.listAgents({ rootTaskId: TASK_ID }).filter((agent) => agent.role === "root")).toHaveLength(
				1,
			)
		} finally {
			await reloaded.shutdown()
		}
	})

	it("checks a settled text candidate before hooks and at the durable completion boundary", async () => {
		const harness = await setup()

		await harness.run()

		expect(harness.guardTriggered()).toBe(false)
		expect(harness.requests).toHaveLength(1)
		expect(harness.provider.getParentCompletionDecision).toHaveBeenCalledTimes(2)
		expect(Reflect.get(harness.task, "didComplete")).toBe(true)
		expect(harness.ask).not.toHaveBeenCalled()
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.store.getVerificationObligations({ parentTaskId: TASK_ID })).toEqual([])
		expect(harness.store.getAgent(TASK_ID, TASK_ID)?.status).toBe("completed")
	})

	it("counts accepted tool calls across every response in the completed turn", async () => {
		const harness = await setup()
		for (const file of ["first.ts", "second.ts"]) {
			await fs.writeFile(path.join(harness.storagePath, file), `export const ${file.replace(".ts", "")} = true\n`)
		}
		harness.installCandidates(undefined, ["first.ts", "second.ts"], true)

		await harness.run()

		expect(harness.requests).toHaveLength(3)
		expect(harness.events).toContainEqual(
			expect.objectContaining({ type: "turn_completed", status: "completed", toolCallCount: 2 }),
		)
		expect(harness.events).toContainEqual(
			expect.objectContaining({ type: "task_completed", status: "completed", toolCallCount: 2 }),
		)
	})

	it("preserves queued guidance arriving while text completion is being persisted", async () => {
		const harness = await setup()
		harness.useRealManagedCompletionLifecycle()
		const guidance = "Include the missing explanation before finishing."
		harness.flush.mockImplementationOnce(async () => {
			harness.task.messageQueueService.addMessage(guidance)
			return true
		})

		await harness.run()

		expect(harness.guardTriggered()).toBe(false)
		expect(harness.requests).toHaveLength(2)
		expect(JSON.stringify(harness.requests[1])).toContain(guidance)
		expect(harness.provider.rollbackTaskCompletionLifecycle).toHaveBeenCalledOnce()
		expect(harness.store.getAgent(TASK_ID, TASK_ID)?.status).toBe("completed")
		expect(harness.task.messageQueueService.isEmpty()).toBe(true)
		expect(Reflect.get(harness.task, "didComplete")).toBe(true)
		expect(harness.completed).toHaveBeenCalledOnce()
	})

	it.each(["settle", "steer", "cancel"] as const)(
		"releases the mutation gate when a command receipt arrives during the final completion check (%s)",
		async (action) => {
			const harness = await setup()
			const callId = "background-command"
			const executionId = "background-command-execution"
			harness.task.beginCommandExecution(callId, executionId, "node app.js")
			harness.task.markCommandExecutionBackgrounded(callId, executionId)
			vi.spyOn(TerminalRegistry, "getTerminals").mockReturnValue([
				{
					taskId: TASK_ID,
					running: true,
					process: { executionId, isSettled: false },
				} as unknown as AlphaTerminal,
			])
			const receiptStarted = deferred()
			const releaseReceipt = deferred()
			harness.provider.recordParentVerificationEvidence.mockImplementationOnce(() =>
				harness.mutationGate.run(TASK_ID, "publish command receipt", async () => {
					receiptStarted.resolve()
					await releaseReceipt.promise
				}),
			)
			const readVerdict = harness.provider.getParentCompletionDecision.getMockImplementation()!
			let exited = false
			harness.provider.getParentCompletionDecision.mockImplementation(async () => {
				const decision = await readVerdict()
				if (!exited && harness.store.getAgent(TASK_ID, TASK_ID)?.status === "completed") {
					exited = true
					harness.task.completeCommandExecution(callId, { exitCode: 0 }, executionId)
				}
				return decision
			})

			const running = harness.run()
			try {
				await Promise.race([
					receiptStarted.promise,
					running.then(() => {
						throw new Error("Completion ended before the receipt could acquire the mutation gate")
					}),
				])
				harness.assertNotCompleted()
				expect(harness.store.getAgent(TASK_ID, TASK_ID)?.status).toBe("running")
				if (action === "steer") await harness.task.steerUserMessage("Include the new requirement.")
				if (action === "cancel") {
					harness.cancel()
					await running
				}
			} finally {
				releaseReceipt.resolve()
				await running
			}

			expect(harness.requests).toHaveLength(action === "steer" ? 2 : 1)
			if (action === "steer") {
				expect(JSON.stringify(harness.requests[1]).split("Include the new requirement.")).toHaveLength(2)
			}
			expect(harness.task.say).not.toHaveBeenCalledWith("error", expect.any(String))
			expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
			expect(harness.provider.rollbackTaskCompletionLifecycle).toHaveBeenCalledOnce()
			expect(harness.presentCompletionResult).toHaveBeenCalledTimes(action === "steer" ? 2 : 1)
			expect(harness.completed).toHaveBeenCalledTimes(action === "cancel" ? 0 : 1)
			expect(harness.events.filter((event) => event.type === "turn_completed")).toHaveLength(
				action === "steer" ? 2 : 1,
			)
		},
	)

	it("repairs a blocker found during the final completion check in the same turn", async () => {
		const harness = await setup()
		const configuration = vscode.workspace.getConfiguration()
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
			...configuration,
			get: (key: string, fallback: unknown) => (key === "preventCompletionWithOpenTodos" ? true : fallback),
		} as vscode.WorkspaceConfiguration)
		const todo = { id: "late-todo", content: "Finish the remaining work" }
		harness.flush.mockImplementationOnce(async () => {
			harness.task.todoList = [{ ...todo, status: "pending" }]
			return true
		})
		harness.installCandidates((step) => {
			if (step === 2) harness.task.todoList = [{ ...todo, status: "completed" }]
		})

		await harness.run()

		expect(harness.requests).toHaveLength(2)
		expect(harness.requests[1]).toEqual([
			expect.objectContaining({ type: "text", text: expect.stringContaining("incomplete todos") }),
		])
		expect(harness.task.say).not.toHaveBeenCalledWith("error", expect.any(String))
		expect(harness.ask).not.toHaveBeenCalledWith("resume_task")
		expect(harness.provider.rollbackTaskCompletionLifecycle).toHaveBeenCalledOnce()
		expect(harness.task.retractCompletionResult).toHaveBeenCalledOnce()
		expect(harness.completed).toHaveBeenCalledOnce()
		expect(harness.events.filter((event) => event.type === "turn_completed")).toHaveLength(1)
	})

	it("does not complete a cancelled text candidate", async () => {
		const harness = await setup()
		harness.installCandidates(() => harness.cancel())

		await harness.run()

		harness.assertNotCompleted()
		expect(harness.guardTriggered()).toBe(false)
		expect(harness.requests).toHaveLength(1)
		expect(harness.provider.prepareTaskCompletionLifecycle).not.toHaveBeenCalled()
		expect(harness.events).toContainEqual(expect.objectContaining({ type: "task_completed", status: "aborted" }))
	})
})
