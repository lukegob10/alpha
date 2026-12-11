import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import type { Anthropic } from "@anthropic-ai/sdk"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AgentTurnEvent } from "../../agent/AgentTurnEvents"
import { ToolScheduler, type ToolExecutionHost } from "../../agent/ToolScheduler"
import { getLegacyFileToolSchemas } from "../../prompts/tools/native-tools"
import { ToolRegistry } from "../../tools/ToolRegistry"
import { readFileTool } from "../../tools/ReadFileTool"
import { ToolRepetitionDetector } from "../../tools/ToolRepetitionDetector"
import { OutputInterceptor } from "../../../integrations/terminal/OutputInterceptor"
import { Task } from "../Task"
import type {
	ExitCodeDetails,
	AlphaTerminal,
	AlphaTerminalCallbacks,
	AlphaTerminalProcess,
	AlphaTerminalProcessResultPromise,
} from "../../../integrations/terminal/types"
import { executeCommandInTerminal } from "../../tools/ExecuteCommandTool"
import type { ToolUse } from "../../../shared/tools"

const mutationObservationSuspension = "errors.command_mutation_observation_incomplete"
const mutationReceiptSuspension = "errors.command_mutation_receipt_incomplete"
const outputBookkeepingSuspension = "errors.command_output_bookkeeping_incomplete"

const terminalRegistryMock = vi.hoisted(() => ({
	getOrCreateTerminal: vi.fn(),
	getTerminals: vi.fn(() => []),
	releaseTerminalReservation: vi.fn(),
	releaseTerminalsForTask: vi.fn(),
}))

vi.mock("../../../integrations/terminal/TerminalRegistry", () => ({
	TerminalRegistry: terminalRegistryMock,
}))

const temporaryDirectories = new Set<string>()

async function removeTemporaryDirectory(directory: string): Promise<void> {
	temporaryDirectories.delete(directory)
	await rm(directory, { recursive: true, force: true })
}

async function createFixtureDirectories(): Promise<{
	workspacePath: string
	storagePath: string
	cleanup: () => Promise<void>
}> {
	let fixtureRoot: string | undefined
	try {
		fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "alpha-stage-three-"))
		temporaryDirectories.add(fixtureRoot)
		const workspacePath = path.join(fixtureRoot, "workspace")
		const storagePath = path.join(fixtureRoot, "storage")
		await Promise.all([mkdir(workspacePath), mkdir(storagePath)])
		await writeFile(path.join(workspacePath, "fixture.txt"), "stage-three fixture\n", "utf8")

		return {
			workspacePath,
			storagePath,
			cleanup: async () => removeTemporaryDirectory(fixtureRoot!),
		}
	} catch (error) {
		if (fixtureRoot) await removeTemporaryDirectory(fixtureRoot)
		throw error
	}
}

afterEach(async () => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	const directories = [...temporaryDirectories]
	temporaryDirectories.clear()
	await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
})

type ToolResultBlock = Anthropic.ToolResultBlockParam

type CompletionGate = {
	promise: Promise<void>
	resolve: () => void
}

function completionGate(): CompletionGate {
	let resolvePromise: (() => void) | undefined
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve
	})
	return {
		promise,
		resolve: () => {
			if (!resolvePromise) throw new Error("Completion gate was already resolved")
			const resolve = resolvePromise
			resolvePromise = undefined
			resolve()
		},
	}
}

function response(callId: string, command: string, verificationChangeSetIds: string[] = []) {
	const argumentsValue = {
		command,
		...(verificationChangeSetIds.length > 0 ? { verification: { change_set_ids: verificationChangeSetIds } } : {}),
	}
	return {
		items: [
			{
				type: "tool_call" as const,
				id: callId,
				name: "execute_command",
				arguments: argumentsValue,
			},
		],
		text: "",
		reasoning: "",
		toolCalls: [
			{
				type: "tool_call" as const,
				id: callId,
				name: "execute_command",
				arguments: argumentsValue,
			},
		],
	}
}

function execCommandResponse(callId: string, command: string) {
	const argumentsValue = { cmd: command, yield_time_ms: 1_000 }
	return {
		items: [
			{
				type: "tool_call" as const,
				id: callId,
				name: "exec_command",
				arguments: argumentsValue,
			},
		],
		text: "",
		reasoning: "",
		toolCalls: [
			{
				type: "tool_call" as const,
				id: callId,
				name: "exec_command",
				arguments: argumentsValue,
			},
		],
	}
}

class ControlledProcess extends EventEmitter {
	readonly command: string
	private readonly completion: Promise<void>
	private resolveCompletion!: () => void
	private rejectCompletion!: (error: unknown) => void
	private readonly outputFinalization: Promise<void>
	private resolveOutputFinalization!: () => void
	private rejectOutputFinalization!: (error: unknown) => void
	private readonly callbacks: AlphaTerminalCallbacks
	private completionStarted = false
	private backgrounded = false
	private aborted = false
	private _isSettled = false
	private _isOutputFinalized = false

	constructor(command: string, callbacks: AlphaTerminalCallbacks) {
		super()
		this.command = command
		this.callbacks = callbacks
		this.completion = new Promise<void>((resolve, reject) => {
			this.resolveCompletion = resolve
			this.rejectCompletion = reject
		})
		this.outputFinalization = new Promise<void>((resolve, reject) => {
			this.resolveOutputFinalization = resolve
			this.rejectOutputFinalization = reject
		})
		void this.outputFinalization.catch(() => undefined)
		this.once("shell_execution_complete", (details: ExitCodeDetails) =>
			callbacks.onShellExecutionComplete(details, this as unknown as AlphaTerminalProcess),
		)
		callbacks.onProcessCreated?.(this as unknown as AlphaTerminalProcess)
	}

	get isSettled(): boolean {
		return this._isSettled
	}

	get isOutputFinalized(): boolean {
		return this._isOutputFinalized
	}

	waitForOutputFinalization = () => this.outputFinalization

	private async finishOutput(): Promise<void> {
		const [outcome] = await Promise.allSettled([
			Promise.resolve().then(() => this.callbacks.onOutputClosed?.(this as unknown as AlphaTerminalProcess)),
		])
		this._isOutputFinalized = true
		this.emit("finalized")
		// Archive rejection belongs to the passive barrier; background UI completion is independent.
		if (outcome.status === "rejected") this.rejectOutputFinalization(outcome.reason)
		else this.resolveOutputFinalization()
	}

	continue = vi.fn(() => {
		this.backgrounded = true
		this.resolveCompletion()
		this.emit("continue")
	})

	abort = vi.fn(() => {
		this.aborted = true
		this.emit("aborted")
	})

	hasUnretrievedOutput = () => false
	getUnretrievedOutput = () => ""
	captureUnretrievedOutput = () => ({ commit: () => undefined, release: () => undefined, output: "" })
	trimRetrievedOutput = () => undefined

	then<TResult1 = void, TResult2 = never>(
		onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
		onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
	): Promise<TResult1 | TResult2> {
		return this.completion.then(onfulfilled, onrejected)
	}

	catch<TResult = never>(
		onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
	): Promise<void | TResult> {
		return this.completion.catch(onrejected)
	}

	finally(onfinally?: (() => void) | null): Promise<void> {
		return this.completion.finally(onfinally)
	}

	async complete(
		details: ExitCodeDetails,
		output = "receipt without a machine-readable outcome marker",
	): Promise<void> {
		if (this.completionStarted) throw new Error("Controlled process completed more than once")
		this.completionStarted = true
		await this.callbacks.onCompleted(output, this as unknown as AlphaTerminalProcess)
		this.emit("shell_execution_complete", details)
		this._isSettled = true
		this.emit("completed", output)
		await this.finishOutput()
		this.resolveCompletion()
	}

	async completeShellFirst(
		details: ExitCodeDetails,
		output = "receipt without a machine-readable outcome marker",
	): Promise<void> {
		if (this.completionStarted) throw new Error("Controlled process completed more than once")
		this.completionStarted = true
		this.emit("shell_execution_complete", details)
		const outputCompletion = Promise.resolve(
			this.callbacks.onCompleted(output, this as unknown as AlphaTerminalProcess),
		)
		this._isSettled = true
		this.emit("completed", output)
		await outputCompletion
		await this.finishOutput()
		this.resolveCompletion()
	}

	completeWithoutOutputCallback(details: ExitCodeDetails): void {
		if (this.completionStarted) throw new Error("Controlled process completed more than once")
		this.completionStarted = true
		this.emit("shell_execution_complete", details)
		this._isSettled = true
		this.emit("completed", "")
		this.resolveCompletion()
	}

	async emitLateSuccessCallbacks(
		details: ExitCodeDetails,
		output = "late successful output after process failure",
	): Promise<void> {
		if (!this.completionStarted) throw new Error("Controlled process has not failed")
		this.emit("shell_execution_complete", details)
		await this.callbacks.onCompleted(output, this as unknown as AlphaTerminalProcess)
	}

	fail(error: Error): void {
		if (this.completionStarted) throw new Error("Controlled process completed more than once")
		this.completionStarted = true
		this._isSettled = true
		this.rejectCompletion(error)
	}

	wasBackgrounded(): boolean {
		return this.backgrounded
	}

	wasAborted(): boolean {
		return this.aborted
	}
}

type ControlledTerminal = Omit<AlphaTerminal, "runCommand"> & {
	processForTest?: ControlledProcess
	runStarted: CompletionGate
	runCommand: import("vitest").Mock
}

function controlledTerminal(
	workspacePath: string,
	onRun?: (process: ControlledProcess, callbacks: AlphaTerminalCallbacks) => void,
): ControlledTerminal {
	const runStarted = completionGate()
	const terminal = {
		provider: "execa" as const,
		id: 1,
		busy: false,
		running: false,
		getCurrentWorkingDirectory: vi.fn(() => workspacePath),
		isClosed: vi.fn(() => false),
		setActiveStream: vi.fn(),
		shellExecutionComplete: vi.fn(),
		getProcessOrigin: vi.fn(() => ({ taskId: undefined, cwd: workspacePath })),
		getProcessesWithOutput: vi.fn(() => []),
		getUnretrievedOutput: vi.fn(() => ""),
		getLastCommand: vi.fn(() => ""),
		cleanCompletedProcessQueue: vi.fn(),
		runStarted,
		runCommand: vi.fn((command: string, callbacks: AlphaTerminalCallbacks) => {
			const process = new ControlledProcess(command, callbacks)
			terminal.processForTest = process
			terminal.busy = true
			terminal.running = true
			callbacks.onShellExecutionStarted(1234, process as unknown as AlphaTerminalProcess)
			runStarted.resolve()
			onRun?.(process, callbacks)
			return process as unknown as AlphaTerminalProcessResultPromise
		}),
	} as ControlledTerminal

	return terminal
}

type TaskHarness = {
	task: Task
	workspacePath: string
	provider: {
		context: { globalStorageUri: { fsPath: string } }
		getState: import("vitest").Mock
		getValue: import("vitest").Mock
		postMessageToWebview: import("vitest").Mock
		runWorkspaceMutation: import("vitest").Mock
		recordParentVerificationEvidence: import("vitest").Mock
		reservePrimaryMutation: import("vitest").Mock
		releasePrimaryMutation: import("vitest").Mock
		recordPrimaryMutation: import("vitest").Mock
		captureCommandVerification: import("vitest").Mock
	}
	toolResults: () => ToolResultBlock[]
	cleanup: () => Promise<void>
}

async function createTask(approval: "approve" | "deny" = "approve"): Promise<TaskHarness> {
	const fixture = await createFixtureDirectories()
	const lifetimeController = new AbortController()
	const provider = {
		context: { globalStorageUri: { fsPath: fixture.storagePath } },
		getState: vi.fn().mockResolvedValue({ terminalShellIntegrationDisabled: true }),
		getValue: vi.fn((key: string) => (key === "terminalShellIntegrationDisabled" ? true : undefined)),
		postMessageToWebview: vi.fn(),
		runWorkspaceMutation: vi.fn(async (_task: Task, _label: string, run: () => Promise<void>) => run()),
		recordParentVerificationEvidence: vi.fn().mockResolvedValue(undefined),
		reservePrimaryMutation: vi.fn().mockResolvedValue(undefined),
		releasePrimaryMutation: vi.fn().mockResolvedValue(undefined),
		recordPrimaryMutation: vi.fn().mockResolvedValue(true),
		captureCommandVerification: vi.fn().mockResolvedValue(undefined),
	}
	const userMessageContent: ToolResultBlock[] = []

	try {
		const task = Object.assign(Object.create(Task.prototype), {
			abort: false,
			taskId: "stage-three-command-outcome",
			taskKind: "primary",
			subagentRole: undefined,
			workspacePath: fixture.workspacePath,
			alphaMessages: [],
			apiConversationHistory: [],
			lastMessageTs: 1_700_000_000_000,
			didRejectTool: false,
			didToolFailInCurrentTurn: false,
			consecutiveMistakeCount: 0,
			userMessageContent,
			userMessageContentReady: false,
			currentStreamingDidCheckpoint: true,
			commandExecutionEvidence: new Map(),
			commandStopRequests: new WeakMap(),
			persistedToolResultIds: new Set<string>(),
			pendingCommandVerification: Promise.resolve(),
			checkpointSave: vi.fn(async () => undefined),
			providerRef: new WeakRef(provider),
			alphaIgnoreController: { validateCommand: vi.fn(() => undefined) },
			getTaskMode: vi.fn(async () => "code"),
			shouldStopRepeatedToolCall: vi.fn(() => false),
			toolRepetitionDetector: {
				recordOutcome: vi.fn(() => ({ action: "continue" as const })),
			},
			taskCancellationController: lifetimeController,
			getTaskLifetimeCancellationSignal: vi.fn(() => lifetimeController.signal),
			requestToolApproval: undefined,
			ask: vi.fn(async (type: string) =>
				type === "command_output"
					? { response: "messageResponse", text: "Continue in the background." }
					: { response: approval === "approve" ? "yesButtonClicked" : "noButtonClicked" },
			),
			say: vi.fn(async () => undefined),
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			supersedePendingAsk: vi.fn(),
			terminalProcess: undefined,
			pushToolResultToUserContent(result: ToolResultBlock) {
				if (userMessageContent.some((item) => item.tool_use_id === result.tool_use_id)) return false
				userMessageContent.push(result)
				return true
			},
			// These are the narrow lifecycle seams needed to call the real Task abort
			// method on a prototype harness without constructing a full extension Task.
			waitForOwnedLifecycle: vi.fn(async () => undefined),
			flushApiConversationHistoryPersistence: vi.fn(async () => undefined),
			invalidateStreamingPreviewEpoch: vi.fn(),
			drainStreamingPreviews: vi.fn(async () => undefined),
			releaseSubagentReviewBarrierIfSettled: vi.fn(),
			emitFinalTokenUsageUpdate: vi.fn(),
			emit: vi.fn(),
			dispose: vi.fn(() => lifetimeController.abort()),
			saveAlphaMessages: vi.fn(async () => true),
			appendAgentTurnEvent: vi.fn(async () => undefined),
			flushAgentTurnEvents: vi.fn(async () => undefined),
			finishCanonicalLifecycleCancellation: vi.fn(async () => undefined),
			canonicalLifecycleQueue: Promise.resolve(),
		}) as Task

		return {
			task,
			workspacePath: fixture.workspacePath,
			provider,
			toolResults: () => userMessageContent,
			cleanup: fixture.cleanup,
		}
	} catch (error) {
		await fixture.cleanup()
		throw error
	}
}

async function withTaskHarness<T>(
	testBody: (harness: TaskHarness) => Promise<T>,
	approval: "approve" | "deny" = "approve",
): Promise<T> {
	const harness = await createTask(approval)
	try {
		return await testBody(harness)
	} finally {
		await harness.cleanup()
	}
}

function createScheduler(
	harness: TaskHarness,
	events: AgentTurnEvent[],
	options: { preserveAbortedResults?: boolean; registry?: ToolRegistry } = {},
): ToolScheduler {
	const registry = options.registry ?? new ToolRegistry()
	const executionHost = harness.task as unknown as ToolExecutionHost
	return new ToolScheduler({
		task: harness.task,
		executionHost,
		registry,
		mode: "code",
		validateCall: () => undefined,
		preserveAbortedResults: options.preserveAbortedResults,
		onEvent: (event) => {
			events.push(event)
		},
	})
}

function installTerminal(terminal: ControlledTerminal): void {
	terminalRegistryMock.getOrCreateTerminal.mockResolvedValue(terminal)
}

function toolResultEvents(events: AgentTurnEvent[]) {
	return events.filter((event) => event.type === "tool_result")
}

function verificationEvents(events: AgentTurnEvent[]) {
	return events.filter((event) => event.type === "verification_result")
}

describe("ordinary task tool contracts", () => {
	it.each([
		["exec_command cmd", execCommandResponse("invalid-nul", "node --version\u0000")],
		["execute_command command", response("invalid-nul", "node --version\u0000")],
	] as const)("rejects a NUL in %s before starting a command", async (_name, toolResponse) => {
		await withTaskHarness(async (harness) => {
			const terminal = controlledTerminal(harness.workspacePath, (process) =>
				process.fail(new TypeError('Arguments cannot contain null bytes ("\\0")')),
			)
			installTerminal(terminal)
			terminalRegistryMock.getOrCreateTerminal.mockClear()
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			vi.spyOn(console, "error").mockImplementation(() => undefined)

			const outcome = await createScheduler(harness, []).run(toolResponse)

			expect(outcome.status).toBe("completed")
			expect(outcome.results).toEqual([
				expect.objectContaining({
					callId: "invalid-nul",
					status: "error",
					failure: expect.objectContaining({
						reason: "invalid_arguments",
						effectsStarted: "no",
						outcome: "known",
						recovery: { kind: "repair" },
					}),
				}),
			])
			expect(harness.toolResults()).toEqual([
				expect.objectContaining({ tool_use_id: "invalid-nul", is_error: true }),
			])
			expect(harness.task.ask).not.toHaveBeenCalled()
			expect(terminalRegistryMock.getOrCreateTerminal).not.toHaveBeenCalled()
			expect(harness.provider.reservePrimaryMutation).not.toHaveBeenCalled()
			expect(suspend).not.toHaveBeenCalled()
		})
	})

	it("blocks the failed command retry without suspending independent work", async () => {
		await withTaskHarness(async (harness) => {
			Reflect.set(harness.task, "toolRepetitionDetector", new ToolRepetitionDetector(3, { noProgressLimit: 2 }))
			const events: AgentTurnEvent[] = []
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const terminal = controlledTerminal(harness.workspacePath)
			terminalRegistryMock.getOrCreateTerminal.mockRejectedValue(new Error("terminal unavailable"))

			for (let index = 0; index < 4; index++) {
				const outcome = await createScheduler(harness, events).run(
					response(`unavailable-${index}`, "node --version"),
				)
				expect(outcome.results[0]).toMatchObject({
					status: "error",
					failure: {
						reason: "pre_launch_rejected",
						effectsStarted: "no",
						outcome: "known",
						recovery: { kind: "repair" },
					},
				})
				await harness.task.recordToolCallForStopping("read_file", { path: `unrelated-${index}.ts` }, "success")
			}
			expect(suspend).not.toHaveBeenCalled()
			expect(harness.task.getToolRetryBlock("list_files", { path: "/repository" })).toBeUndefined()

			const blocked = await createScheduler(harness, events).run(response("unavailable-repeat", "node --version"))
			expect(blocked.results[0]).toMatchObject({ status: "error", failure: { reason: "pre_launch_rejected" } })
			expect(blocked.results[0]?.content).toEqual(expect.stringContaining("Correct the reported prerequisite"))
			expect(suspend).not.toHaveBeenCalled()
			expect(harness.task.getToolRetryBlock("execute_command", { command: "node --version" })).toMatchObject({
				reason: "pre_launch_rejected",
			})
			expect(harness.task.getToolRetryBlock("list_files", { path: "/repository" })).toBeUndefined()
			expect(terminal.runCommand).not.toHaveBeenCalled()
			const receipts = harness.toolResults().filter((receipt) => receipt.type === "tool_result")
			expect(receipts).toHaveLength(5)
			expect(receipts.every((receipt) => receipt.is_error === true)).toBe(true)
			expect(new Set(receipts.map((receipt) => receipt.tool_use_id)).size).toBe(5)
			expect(toolResultEvents(events)).toHaveLength(5)
		})
	})

	it.each(["node", "git"])(
		"reports the actual %s process outcome in a large workspace with malformed metadata",
		async (program) => {
			await withTaskHarness(async (harness) => {
				await mkdir(path.join(harness.workspacePath, ".git"))
				await writeFile(path.join(harness.workspacePath, ".git", "HEAD"), "ref: refs/heads/main\n")
				for (let index = 0; index < 256; index++)
					await writeFile(path.join(harness.workspacePath, `entry-${index}`), "")
				const args = program === "node" ? ["--version"] : ["-C", ".", "status"]
				const command = [program, ...args].join(" ")
				const terminal = controlledTerminal(harness.workspacePath, (process) => {
					execFile(
						program,
						args,
						{ cwd: harness.workspacePath, windowsHide: true },
						(error, stdout, stderr) => {
							void process.complete({ exitCode: error ? Number(error.code) : 0 }, stdout + stderr)
						},
					)
				})
				installTerminal(terminal)
				const result = await createScheduler(harness, []).run(response("physical-command", command))
				expect(terminal.runCommand).toHaveBeenCalledOnce()
				expect(result.results[0]).toMatchObject({
					status: "success",
					executionStatus: program === "node" ? "success" : "error",
				})
				expect(result.results[0].content).toEqual(
					expect.stringMatching(program === "node" ? /v\d+\.\d+\.\d+/ : /not a git repository/),
				)
				expect(harness.toolResults()[0].is_error).toBe(false)
			})
		},
	)

	it.each(["node --version", "python --version", "python -m pytest tests", "git -C . status"])(
		"runs approved %s when a non-Git workspace exceeds the observation bound",
		async (command) => {
			await withTaskHarness(async (harness) => {
				for (let index = 0; index < 256; index++) {
					await writeFile(path.join(harness.workspacePath, `file-${index}.txt`), "")
				}
				const terminal = controlledTerminal(harness.workspacePath, (process) => {
					void process.complete({ exitCode: 0 })
				})
				installTerminal(terminal)
				const events: AgentTurnEvent[] = []
				await createScheduler(harness, events).run(response("ordinary-command", command))
				expect(terminal.runCommand).toHaveBeenCalledOnce()
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({ status: "succeeded", exitCode: 0 }),
				])
				expect(toolResultEvents(events)).toEqual([expect.objectContaining({ status: "success" })])
			})
		},
	)

	it("returns every public batch entry through the real scheduler and read handler", async () => {
		await withTaskHarness(async (harness) => {
			await writeFile(path.join(harness.workspacePath, "second.txt"), "one\ntwo\nthree\n")
			Object.assign(harness.task, {
				api: { getModel: () => ({ info: {} }) },
				alphaIgnoreController: { validateAccess: () => true },
				fileContextTracker: { trackFileContext: vi.fn().mockResolvedValue(undefined) },
			})
			const call = {
				type: "tool_call" as const,
				id: "batch",
				name: "read_file",
				arguments: {
					path: "fixture.txt",
					files: [
						{ path: "fixture.txt" },
						{ path: "second.txt", line_ranges: [{ start: 2, end: 2 }] },
						{ path: "missing.txt" },
					],
				},
			}
			const readFileSchema = getLegacyFileToolSchemas().find(
				(schema) => schema.type === "function" && schema.function.name === "read_file",
			)
			if (!readFileSchema) throw new Error("Missing saved read_file compatibility schema")
			const registry = new ToolRegistry({ includeBuiltIns: false })
			registry.register({
				name: "read_file",
				aliases: [],
				schema: readFileSchema,
				capabilities: {
					concurrency: "serial",
					sideEffects: "none",
					controlFlow: false,
					requiresApproval: true,
				},
				execute: async ({ task, call, callbacks }) =>
					readFileTool.handle(task, call as ToolUse<"read_file">, callbacks),
			})
			await createScheduler(harness, [], { registry }).run({
				items: [call],
				text: "",
				reasoning: "",
				toolCalls: [call],
			})
			const output = JSON.stringify(harness.toolResults())
			expect(output).toContain("File: fixture.txt")
			expect(output).toContain("File: second.txt")
			expect(output).toContain("2 | two")
			expect(output).not.toContain("1 | one")
			expect(output).toContain("File: missing.txt")
			expect(harness.toolResults()).toHaveLength(1)
			expect(harness.toolResults()[0].is_error).toBe(true)
		})
	})
})

function resultIds(harness: TaskHarness): string[] {
	return harness.toolResults().map((result) => result.tool_use_id)
}

describe("Stage Three command outcome integration", () => {
	it("records the physical process outcome without deriving assurance from command output", async () => {
		await withTaskHarness(async (harness) => {
			const terminal = controlledTerminal(harness.workspacePath, (terminalProcess) => {
				execFile(
					process.execPath,
					["--version"],
					{ cwd: harness.workspacePath, windowsHide: true },
					(error, stdout, stderr) => {
						void terminalProcess.complete(
							{ exitCode: error ? Number(error.code) || 1 : 0 },
							stdout + stderr + "\n2 passed in 0.12s",
						)
					},
				)
			})
			installTerminal(terminal)
			const complete = vi.spyOn(harness.task, "completeCommandExecution")
			const run = createScheduler(harness, []).run(response("physical-node", "node --version"))
			await run

			expect(terminal.runCommand).toHaveBeenCalledOnce()
			expect(complete).toHaveBeenCalledExactlyOnceWith("physical-node", { exitCode: 0 }, expect.any(String))
			expect(harness.task.getCommandExecutionEvidence()[0]).toEqual(
				expect.objectContaining({ toolCallId: "physical-node", status: "succeeded", exitCode: 0 }),
			)
			expect(harness.task.getCommandExecutionEvidence()[0]).not.toHaveProperty("testValidation")
		})
	})

	it.each([false, true])(
		"settles repository initialization without suspending the task (background: %s)",
		async (background) => {
			await withTaskHarness(async (harness) => {
				const events: AgentTurnEvent[] = []
				const terminal = controlledTerminal(harness.workspacePath)
				installTerminal(terminal)
				const settled = completionGate()
				const complete = harness.task.completeCommandExecution.bind(harness.task)
				vi.spyOn(harness.task, "completeCommandExecution").mockImplementation((...args) => {
					complete(...args)
					settled.resolve()
				})
				const suspend = vi
					.spyOn(harness.task, "suspendAfterCurrentTurn")
					.mockImplementation(() => settled.resolve())
				const run = createScheduler(harness, events).run(response("git-init", "git init -b main"))
				await terminal.runStarted.promise
				if (background) {
					terminal.processForTest!.continue()
					await run
				}
				await promisify(execFile)("git", ["init", "-b", "main"], {
					cwd: harness.workspacePath,
					windowsHide: true,
				})
				await terminal.processForTest!.complete({ exitCode: 0 })
				await settled.promise
				const outcome = await run

				const reservation = harness.provider.reservePrimaryMutation.mock.calls[0]?.[1]
				expect(reservation).toEqual(expect.any(String))
				expect(suspend).not.toHaveBeenCalled()
				expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
				expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					reservation,
				)
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({ toolCallId: "git-init", status: "succeeded", exitCode: 0 }),
				])
				expect(outcome.results).toHaveLength(1)
				expect(outcome.results[0]).toMatchObject({ callId: "git-init", status: "success" })
				expect(toolResultEvents(events)).toHaveLength(1)
				expect(resultIds(harness)).toEqual(["git-init"])
			})
		},
	)

	it.each([false, true])(
		"settles a Git commit without unobserved mutation debt (background: %s)",
		async (background) => {
			await withTaskHarness(async (harness) => {
				const git = (args: string[]) =>
					promisify(execFile)(
						"git",
						[
							"-c",
							"user.name=Command Fixture",
							"-c",
							"user.email=fixture@example.invalid",
							"-c",
							"commit.gpgsign=false",
							"-c",
							`core.hooksPath=${path.join(harness.workspacePath, ".no-hooks")}`,
							...args,
						],
						{ cwd: harness.workspacePath, windowsHide: true },
					)
				await git(["init", "--quiet"])
				await git(["add", "."])
				const events: AgentTurnEvent[] = []
				const terminal = controlledTerminal(harness.workspacePath)
				installTerminal(terminal)
				const settled = completionGate()
				const complete = harness.task.completeCommandExecution.bind(harness.task)
				vi.spyOn(harness.task, "completeCommandExecution").mockImplementation((...args) => {
					complete(...args)
					settled.resolve()
				})
				const suspend = vi
					.spyOn(harness.task, "suspendAfterCurrentTurn")
					.mockImplementation(() => settled.resolve())
				const run = createScheduler(harness, events).run(response("git-commit", 'git commit -m "fixture"'))
				await terminal.runStarted.promise
				if (background) {
					terminal.processForTest!.continue()
					await run
				}
				await git(["commit", "--quiet", "-m", "fixture"])
				await terminal.processForTest!.complete({ exitCode: 0 })
				await settled.promise
				await run

				expect(suspend).not.toHaveBeenCalled()
				expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
				expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					expect.any(String),
				)
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({ toolCallId: "git-commit", status: "succeeded", exitCode: 0 }),
				])
				expect(resultIds(harness)).toEqual(["git-commit"])
			})
		},
	)

	it("reports the receipt persistence phase without inventing unknown mutation scope", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const persistenceError = new Error("durable mutation ledger unavailable")
			harness.provider.recordPrimaryMutation.mockRejectedValue(persistenceError)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const run = createScheduler(harness, events).run(response("receipt-persistence", "pnpm test"))
				await terminal.runStarted.promise
				await writeFile(path.join(harness.workspacePath, "fixture.txt"), "changed by command\n", "utf8")
				await terminal.processForTest!.complete({ exitCode: 0 })
				const outcome = await run

				expect(outcome.results[0]).toMatchObject({
					callId: "receipt-persistence",
					status: "error",
					executionStatus: "error",
				})
				expect(outcome.results[0]?.content).toEqual(
					expect.stringContaining("persist-final-receipt: durable mutation ledger unavailable"),
				)
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledOnce()
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledWith(
					harness.task,
					expect.objectContaining({ "fixture.txt": expect.any(String) }),
					false,
					expect.any(String),
				)
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledWith(mutationReceiptSuspension, "error", undefined)
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({ toolCallId: "receipt-persistence", status: "failed" }),
				])
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("never releases an observed mutation when the ledger does not affirm atomic settlement", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			harness.provider.recordPrimaryMutation.mockResolvedValue(false)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const run = createScheduler(harness, events).run(response("receipt-not-affirmed", "pnpm test"))
				await terminal.runStarted.promise
				await writeFile(path.join(harness.workspacePath, "fixture.txt"), "changed by command\n", "utf8")
				await terminal.processForTest!.complete({ exitCode: 0 })
				const outcome = await run

				expect(outcome.results[0]).toMatchObject({
					callId: "receipt-not-affirmed",
					status: "error",
					executionStatus: "error",
				})
				expect(outcome.results[0]?.content).toEqual(
					expect.stringContaining("persist-final-receipt: Primary mutation ledger did not affirm"),
				)
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledOnce()
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledWith(mutationReceiptSuspension, "error", undefined)
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("records an observed mutation with the admitted token and does not release it as a no-op", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)

			const run = createScheduler(harness, events).run(response("observed-mutation", "pnpm test"))
			await terminal.runStarted.promise
			await writeFile(path.join(harness.workspacePath, "fixture.txt"), "changed by command\n", "utf8")
			await terminal.processForTest!.complete({ exitCode: 0 })
			const outcome = await run
			const reservation = harness.provider.reservePrimaryMutation.mock.calls[0]?.[1]

			expect(outcome.results[0]).toMatchObject({
				callId: "observed-mutation",
				status: "success",
				executionStatus: "success",
			})
			expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledExactlyOnceWith(
				harness.task,
				expect.objectContaining({ "fixture.txt": expect.any(String) }),
				false,
				reservation,
			)
			expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
		})
	})

	it("preserves a terminal outcome when the final workspace diff is unavailable", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const run = createScheduler(harness, events).run(response("unknown-scope", "pnpm test"))
				await terminal.runStarted.promise
				await rm(harness.workspacePath, { recursive: true, force: true })
				await terminal.processForTest!.complete({ exitCode: 0 })
				const outcome = await run

				expect(outcome.results[0]).toMatchObject({
					callId: "unknown-scope",
					status: "success",
					executionStatus: "success",
				})
				expect(outcome.results[0]?.content).toEqual(
					expect.stringContaining("Workspace diff observation was incomplete"),
				)
				expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
				expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					expect.any(String),
					true,
				)
				expect(suspend).not.toHaveBeenCalled()
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("preserves unknown debt when terminal launch throws after reservation", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			terminal.runCommand.mockImplementation(() => {
				throw new Error("terminal launch unavailable")
			})
			installTerminal(terminal)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const outcome = await createScheduler(harness, events).run(response("launch-failure", "pnpm test"))
				const reservation = harness.provider.reservePrimaryMutation.mock.calls[0]?.[1]

				expect(outcome.results[0]).toMatchObject({ callId: "launch-failure", status: "error" })
				expect(outcome.results[0]?.content).toEqual(expect.stringContaining("launch-command"))
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					{ __unobserved_command_scope__: reservation },
					true,
					reservation,
				)
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledWith(mutationObservationSuspension, "error", undefined)
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("preserves unknown debt when an admitted process rejects without a terminal outcome", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const run = createScheduler(harness, events).run(response("process-failure", "pnpm test"))
				await terminal.runStarted.promise
				terminal.processForTest!.fail(new Error("terminal transport failed"))
				const outcome = await run
				const reservation = harness.provider.reservePrimaryMutation.mock.calls[0]?.[1]

				expect(outcome.results[0]).toMatchObject({ callId: "process-failure", status: "error" })
				expect(outcome.results[0]?.content).toEqual(expect.stringContaining("await-command-process"))
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					{ __unobserved_command_scope__: reservation },
					true,
					reservation,
				)
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledWith(mutationObservationSuspension, "error", undefined)
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("preserves unconfirmed timeout debt under the admitted token when abort emits no terminal callback", async () => {
		await withTaskHarness(async (harness) => {
			vi.useFakeTimers()
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const complete = vi.spyOn(harness.task, "completeCommandExecution")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const run = executeCommandInTerminal(harness.task, {
					executionId: "timed-out-without-terminal-outcome",
					toolCallId: "timed-out-without-terminal-outcome",
					command: "pnpm test",
					commandExecutionTimeout: 25,
				})
				const rejected = expect(run).rejects.toThrow("process cleanup failed")
				await terminal.runStarted.promise
				await vi.advanceTimersByTimeAsync(25)
				const reservation = harness.provider.reservePrimaryMutation.mock.calls[0]?.[1]
				expect(terminal.processForTest!.wasAborted()).toBe(true)
				expect(terminal.processForTest!.isSettled).toBe(false)
				expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				await vi.advanceTimersByTimeAsync(11_000)
				await rejected
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					{ __unobserved_command_scope__: reservation },
					true,
					reservation,
				)
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledExactlyOnceWith(mutationObservationSuspension, "error", undefined)
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({
						toolCallId: "timed-out-without-terminal-outcome",
						status: "timed_out",
					}),
				])

				// A late success can finish output cleanup, but the timeout fence owns
				// evidence and the already-settled unknown mutation receipt.
				await terminal.processForTest!.complete({ exitCode: 0 }, "late output")
				await Promise.resolve()
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledOnce()
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(complete).not.toHaveBeenCalled()
				expect(harness.task.getCommandExecutionEvidence()[0]?.status).toBe("timed_out")
			} finally {
				errorSpy.mockRestore()
				vi.useRealTimers()
			}
		})
	})

	it("finalizes a no-op receipt when timeout cleanup emits a terminal outcome", async () => {
		await withTaskHarness(async (harness) => {
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)

			const run = executeCommandInTerminal(harness.task, {
				executionId: "timed-out-with-terminal-outcome",
				toolCallId: "timed-out-with-terminal-outcome",
				command: "pnpm test",
				commandExecutionTimeout: 25,
			})
			await terminal.runStarted.promise
			terminal.processForTest!.abort.mockImplementation(async () => {
				await terminal.processForTest!.complete({ exitCode: undefined, signalName: "SIGTERM" })
			})

			const [rejected] = await run
			const reservation = harness.provider.reservePrimaryMutation.mock.calls[0]?.[1]

			expect(rejected).toBe(false)
			expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledExactlyOnceWith(harness.task, reservation)
			expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
			expect(harness.task.getCommandExecutionEvidence()[0]?.status).toBe("timed_out")
		})
	})

	it("does not let late success callbacks overwrite a failed process outcome", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const complete = vi.spyOn(harness.task, "completeCommandExecution")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const run = createScheduler(harness, events).run(response("process-failure-late-success", "pnpm test"))
				await terminal.runStarted.promise
				terminal.processForTest!.fail(new Error("terminal transport failed"))
				const outcome = await run
				const reservation = harness.provider.reservePrimaryMutation.mock.calls[0]?.[1]

				await terminal.processForTest!.emitLateSuccessCallbacks({ exitCode: 0 })
				await Promise.resolve()

				expect(outcome.results[0]).toMatchObject({ callId: "process-failure-late-success", status: "error" })
				expect(harness.provider.recordPrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					{ __unobserved_command_scope__: reservation },
					true,
					reservation,
				)
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(complete).not.toHaveBeenCalled()
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({ toolCallId: "process-failure-late-success", status: "failed" }),
				])
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("fails output bookkeeping when a terminal outcome omits its completion callback", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")

			const run = createScheduler(harness, events).run(response("missing-output-completion", "pnpm test"))
			await terminal.runStarted.promise
			terminal.processForTest!.completeWithoutOutputCallback({ exitCode: 0 })
			const outcome = await run

			expect(outcome.results[0]).toMatchObject({
				callId: "missing-output-completion",
				status: "error",
				executionStatus: "error",
			})
			expect(outcome.results[0]?.content).toEqual(expect.stringContaining("finalize-command-output"))
			expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledOnce()
			expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
			expect(suspend).not.toHaveBeenCalled()
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({ toolCallId: "missing-output-completion", status: "failed" }),
			])
		})
	})

	it("awaits output bookkeeping in production event order without calling it mutation observation", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const outputError = new Error("command output artifact unavailable")
			const finalize = vi.spyOn(OutputInterceptor.prototype, "finalize").mockRejectedValueOnce(outputError)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")

			try {
				const run = createScheduler(harness, events).run(response("output-bookkeeping", "pnpm test"))
				await terminal.runStarted.promise
				const completion = terminal.processForTest!.completeShellFirst({ exitCode: 0 })
				const outcome = await run
				await completion

				expect(outcome.results[0]).toMatchObject({
					callId: "output-bookkeeping",
					status: "error",
					executionStatus: "error",
				})
				expect(outcome.results[0]?.content).toEqual(expect.stringContaining("finalize-command-output"))
				expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledOnce()
				expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).not.toHaveBeenCalled()
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({ toolCallId: "output-bookkeeping", status: "failed" }),
				])
			} finally {
				finalize.mockRestore()
			}
		})
	})

	it("reports exit 0 as canonical success through the real registry tool", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)

			const run = createScheduler(harness, events).run(execCommandResponse("exit-zero", "pnpm test"))
			await terminal.runStarted.promise
			await terminal.processForTest!.complete({ exitCode: 0 })
			const outcome = await run

			expect(outcome.status).toBe("completed")
			expect(outcome.results).toEqual([
				expect.objectContaining({
					callId: "exit-zero",
					name: "exec_command",
					status: "success",
					executionStatus: "success",
					exitCode: 0,
				}),
			])
			expect(toolResultEvents(events)).toEqual([
				expect.objectContaining({ callId: "exit-zero", name: "exec_command", status: "success" }),
			])
			expect(verificationEvents(events)).toEqual([
				expect.objectContaining({
					commandCategory: "test",
					toolName: "exec_command",
					status: "success",
					exitCode: 0,
				}),
			])
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({
					toolCallId: "exit-zero",
					status: "succeeded",
					exitCode: 0,
					command: "pnpm test",
				}),
			])
			expect(resultIds(harness)).toEqual(["exit-zero"])
		})
	})

	it("reports a nonzero exit as a completed tool transaction with failed process evidence", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)

			const run = createScheduler(harness, events).run(response("exit-nonzero", "pnpm test"))
			await terminal.runStarted.promise
			await terminal.processForTest!.complete({ exitCode: 17 }, "PASS: all checks passed in the output stream")
			const outcome = await run

			expect(outcome.results[0]).toMatchObject({
				callId: "exit-nonzero",
				status: "success",
				executionStatus: "error",
				exitCode: 17,
			})
			expect(toolResultEvents(events)).toEqual([
				expect.objectContaining({ callId: "exit-nonzero", status: "success" }),
			])
			expect(verificationEvents(events)).toEqual([
				expect.objectContaining({ commandCategory: "test", status: "error", exitCode: 17 }),
			])
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({ toolCallId: "exit-nonzero", status: "failed", exitCode: 17 }),
			])
			expect(resultIds(harness)).toEqual(["exit-nonzero"])
			expect(harness.toolResults()[0].is_error).toBe(false)
		})
	})

	it("records denied approval as denied evidence without admitting a terminal process", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)

			const outcome = await createScheduler(harness, events).run(response("denied", "pnpm test"))

			expect(outcome.results[0]).toMatchObject({ callId: "denied", status: "denied" })
			expect(terminal.runCommand).not.toHaveBeenCalled()
			expect(toolResultEvents(events)).toEqual([expect.objectContaining({ callId: "denied", status: "denied" })])
			expect(verificationEvents(events)).toEqual([
				expect.objectContaining({ commandCategory: "test", status: "denied" }),
			])
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({ toolCallId: "denied", status: "denied" }),
			])
			expect(resultIds(harness)).toEqual(["denied"])
		}, "deny")
	})

	it("runs an approved command when optional verification scope capture fails", async () => {
		await withTaskHarness(async (harness) => {
			harness.provider.captureCommandVerification.mockRejectedValue(new Error("verification admission failed"))
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath, (process) => {
				void process.complete({ exitCode: 0 })
			})
			installTerminal(terminal)

			const outcome = await createScheduler(harness, events).run(
				response("admission-failure", "pnpm test", ["change-set-1"]),
			)
			const result = outcome.results[0]

			expect(outcome.status).toBe("completed")
			expect(result).toMatchObject({
				callId: "admission-failure",
				name: "execute_command",
				status: "success",
				executionStatus: "success",
			})
			expect(toolResultEvents(events)).toEqual([
				expect.objectContaining({ callId: "admission-failure", status: "success" }),
			])
			expect(verificationEvents(events)).toEqual([
				expect.objectContaining({ commandCategory: "test", status: "success" }),
			])
			expect(terminal.runCommand).toHaveBeenCalledOnce()
			expect(harness.task.say).not.toHaveBeenCalledWith("shell_integration_warning")
			expect(harness.task.supersedePendingAsk).not.toHaveBeenCalled()
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({
					toolCallId: "admission-failure",
					status: "succeeded",
					verificationVersions: undefined,
					verificationDiagnostics: [expect.objectContaining({ code: "unavailable_scope" })],
				}),
			])
			expect(resultIds(harness)).toEqual(["admission-failure"])
		})
	})

	it.each([1, undefined])(
		"reports a reservation failure before launching a command with agent timeout %s",
		async (agentTimeout) => {
			await withTaskHarness(async (harness) => {
				const terminal = controlledTerminal(harness.workspacePath)
				installTerminal(terminal)
				harness.provider.reservePrimaryMutation.mockRejectedValue(
					Object.assign(new Error("Agent control transaction acquisition wait expired"), { code: "ELOCKED" }),
				)
				await expect(
					executeCommandInTerminal(harness.task, {
						executionId: "busy-ledger",
						toolCallId: "busy-ledger",
						command: "python -m pip install .",
						agentTimeout,
					}),
				).rejects.toMatchObject({
					phase: "admit-command",
					message: expect.stringContaining("Command was not started because pre-launch bookkeeping failed"),
				})
				expect(terminal.runCommand).not.toHaveBeenCalled()
				expect(harness.provider.reservePrimaryMutation).toHaveBeenCalledOnce()
				expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
				expect(harness.task.say).not.toHaveBeenCalledWith("shell_integration_warning")
			})
		},
	)

	it("cancels rejected reservation acquisition without launching or releasing an unacquired reservation", async () => {
		await withTaskHarness(async (harness) => {
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			harness.provider.reservePrimaryMutation.mockImplementation(async () => {
				harness.task.abort = true
				throw Object.assign(new Error("Acquisition cancelled"), { name: "AbortError" })
			})
			const result = await executeCommandInTerminal(harness.task, {
				executionId: "cancelled-reservation",
				toolCallId: "cancelled-reservation",
				command: "python -m pip install .",
			})
			expect(String(result[1])).toMatch(/cancelled/i)
			expect(terminal.runCommand).not.toHaveBeenCalled()
			expect(harness.provider.releasePrimaryMutation).not.toHaveBeenCalled()
		})
	})

	it("preserves admission and pre-launch reservation cleanup failures", async () => {
		await withTaskHarness(async (harness) => {
			vi.spyOn(harness.task, "admitCommandExecution").mockRejectedValue(
				new Error("verification admission failed"),
			)
			harness.provider.releasePrimaryMutation.mockRejectedValue(new Error("reservation release failed"))
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const outcome = await createScheduler(harness, events).run(
					response("admission-release-failure", "pnpm test", ["change-set-1"]),
				)
				const content = String(outcome.results[0]?.content)

				expect(outcome.results[0]).toMatchObject({ callId: "admission-release-failure", status: "error" })
				expect(content).toContain("Command did not launch and its mutation reservation could not be released")
				expect(content).toContain("verification admission failed")
				expect(content).toContain("release-pre-launch-reservation")
				expect(terminal.runCommand).not.toHaveBeenCalled()
				expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledOnce()
				expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledWith(mutationReceiptSuspension, "error", undefined)
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("releases a cancelled admission reservation exactly once when cleanup also fails", async () => {
		await withTaskHarness(async (harness) => {
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)
			harness.provider.releasePrimaryMutation.mockRejectedValue(new Error("reservation release failed"))
			vi.spyOn(harness.task, "admitCommandExecution").mockImplementation(async () => {
				harness.task.abort = true
			})
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				let thrown: unknown
				try {
					await executeCommandInTerminal(harness.task, {
						executionId: "cancelled-admission",
						toolCallId: "cancelled-admission",
						command: "pnpm test",
					})
				} catch (error) {
					thrown = error
				}

				expect(thrown).toBeInstanceOf(AggregateError)
				expect((thrown as AggregateError).errors).toEqual([
					expect.objectContaining({ phase: "launch-command" }),
					expect.objectContaining({ phase: "release-pre-launch-reservation" }),
				])
				expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledExactlyOnceWith(
					harness.task,
					expect.any(String),
				)
				expect(terminal.runCommand).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledExactlyOnceWith(mutationReceiptSuspension, "error", undefined)
			} finally {
				errorSpy.mockRestore()
			}
		})
	})

	it("classifies a backgrounded still-running command as running, not passing progress", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const backgrounded = completionGate()
			const terminal = controlledTerminal(harness.workspacePath)
			// Produce output through the real ExecuteCommandTool callback path. The
			// approval response for command output moves the process to the background
			// without fabricating a terminal completion event.
			terminal.runCommand.mockImplementation((command: string, callbacks: AlphaTerminalCallbacks) => {
				const process = new ControlledProcess(command, callbacks)
				terminal.processForTest = process
				terminal.busy = true
				terminal.running = true
				callbacks.onShellExecutionStarted(1234, process as unknown as AlphaTerminalProcess)
				terminal.runStarted.resolve()
				void Promise.resolve(
					callbacks.onLine("background output\n", process as unknown as AlphaTerminalProcess),
				).then(() => {
					backgrounded.resolve()
				})
				return process as unknown as AlphaTerminalProcessResultPromise
			})
			installTerminal(terminal)

			const outcome = await createScheduler(harness, events).run(response("still-running", "pnpm test"))
			await backgrounded.promise

			expect(outcome.status).toBe("completed")
			expect(outcome.results[0]).toMatchObject({ callId: "still-running", status: "success" })
			expect(outcome.results[0]?.executionStatus).toBe("running")
			expect(toolResultEvents(events)).toEqual([
				expect.objectContaining({ callId: "still-running", status: "success" }),
			])
			expect(verificationEvents(events)).toHaveLength(0)
			expect(harness.task.getCommandExecutionEvidence()).toEqual([
				expect.objectContaining({ toolCallId: "still-running", status: "running" }),
			])
			expect(resultIds(harness)).toEqual(["still-running"])
			expect(terminal.processForTest?.isSettled).toBe(false)
			// The public command promise already yielded; Stop still owns physical exit and output closure.
			const process = terminal.processForTest!
			expect(process.isOutputFinalized).toBe(false)
			const stopRequested = new Promise<void>((resolve) => process.once("aborted", resolve))
			const stopping = harness.task.abortTask()
			await stopRequested
			await process.complete({ exitCode: undefined, signalName: "SIGTERM" }, "background command stopped")
			await stopping
			expect(process.wasAborted()).toBe(true)
			expect(process.isOutputFinalized).toBe(true)
		})
	})

	it("keeps both physical commands and their mutation receipts when consecutive turns reuse a call ID", async () => {
		await withTaskHarness(async (harness) => {
			const terminals: ControlledTerminal[] = []
			terminalRegistryMock.getTerminals.mockImplementation(() => terminals as never)
			const launch = async (command: string) => {
				const terminal = controlledTerminal(harness.workspacePath)
				terminal.taskId = harness.task.taskId
				terminals.push(terminal)
				installTerminal(terminal)
				const run = createScheduler(harness, []).run(execCommandResponse("reused", command))
				await terminal.runStarted.promise
				terminal.process = terminal.processForTest as unknown as AlphaTerminalProcess
				terminal.processForTest!.continue()
				const receipt = (await run).results[0]
				expect(receipt.executionStatus).toBe("running")
				expect(receipt.commandResult?.session_id).toEqual(expect.any(Number))
				return {
					terminal,
					sessionId: receipt.commandResult!.session_id!,
					physicalId: terminal.process.executionId!,
				}
			}
			try {
				const first = await launch("node first.cjs")
				harness.toolResults().length = 0
				const second = await launch("node second.cjs")
				const running = harness.task.getCommandExecutionEvidence()
				const published = completionGate()
				const complete = harness.task.completeCommandExecution.bind(harness.task)
				const completed = vi.spyOn(harness.task, "completeCommandExecution").mockImplementation((...args) => {
					complete(...args)
					if (completed.mock.calls.length === 2) published.resolve()
				})
				for (const [session, exitCode] of [
					[second, 0],
					[first, 7],
				] as const) {
					session.terminal.running = false
					await session.terminal.processForTest!.complete({ exitCode })
				}
				await published.promise
				expect(running).toEqual([
					expect.objectContaining({
						executionId: first.physicalId,
						command: "node first.cjs",
						status: "running",
					}),
					expect.objectContaining({
						executionId: second.physicalId,
						command: "node second.cjs",
						status: "running",
					}),
				])
				expect(harness.provider.releasePrimaryMutation.mock.calls.map(([, id]) => id).sort()).toEqual(
					[first.physicalId, second.physicalId].sort(),
				)
				for (const [session, exitCode] of [
					[first, 7],
					[second, 0],
				] as const) {
					const poll = await createScheduler(harness, []).run([
						{
							type: "tool_call",
							id: `poll-${session.sessionId}`,
							name: "write_stdin",
							arguments: { session_id: session.sessionId },
						},
					])
					expect(poll.results[0].commandResult).toMatchObject({ exit_code: exitCode })
					expect(poll.results[0].commandResult).not.toHaveProperty("session_id")
				}
			} finally {
				terminalRegistryMock.getTerminals.mockReturnValue([])
			}
		})
	})

	it("surfaces output bookkeeping failure after a command was returned as running", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const backgrounded = completionGate()
			const bookkeepingHandled = completionGate()
			const terminal = controlledTerminal(harness.workspacePath)
			terminal.runCommand.mockImplementation((command: string, callbacks: AlphaTerminalCallbacks) => {
				const process = new ControlledProcess(command, callbacks)
				terminal.processForTest = process
				terminal.busy = true
				terminal.running = true
				callbacks.onShellExecutionStarted(1234, process as unknown as AlphaTerminalProcess)
				terminal.runStarted.resolve()
				void Promise.resolve(
					callbacks.onLine("background output\n", process as unknown as AlphaTerminalProcess),
				).then(() => backgrounded.resolve())
				return process as unknown as AlphaTerminalProcessResultPromise
			})
			installTerminal(terminal)
			const finalize = vi
				.spyOn(OutputInterceptor.prototype, "finalize")
				.mockRejectedValueOnce(new Error("command output artifact unavailable"))
			const suspend = vi.spyOn(harness.task, "suspendAfterCurrentTurn").mockImplementation((reason) => {
				if (reason === outputBookkeepingSuspension) bookkeepingHandled.resolve()
			})
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

			try {
				const outcome = await createScheduler(harness, events).run(
					response("background-output-failure", "pnpm test"),
				)
				await backgrounded.promise
				expect(outcome.results[0]).toMatchObject({
					callId: "background-output-failure",
					status: "success",
					executionStatus: "running",
				})

				await terminal.processForTest!.completeShellFirst({ exitCode: 0 })
				await bookkeepingHandled.promise

				expect(harness.provider.releasePrimaryMutation).toHaveBeenCalledOnce()
				expect(harness.provider.recordPrimaryMutation).not.toHaveBeenCalled()
				expect(suspend).toHaveBeenCalledExactlyOnceWith(outputBookkeepingSuspension, "error", undefined)
				expect(harness.task.getCommandExecutionEvidence()).toEqual([
					expect.objectContaining({ toolCallId: "background-output-failure", status: "failed" }),
				])
			} finally {
				finalize.mockRestore()
				errorSpy.mockRestore()
			}
		})
	})

	it("keeps primary command evidence cancelled when a late exit 0 arrives", async () => {
		await withTaskHarness(async (harness) => {
			const events: AgentTurnEvent[] = []
			const terminal = controlledTerminal(harness.workspacePath)
			installTerminal(terminal)

			const run = createScheduler(harness, events, { preserveAbortedResults: true }).run(
				response("cancelled-late-close", "pnpm test"),
			)
			await terminal.runStarted.promise

			// This calls the real Task abort path on a prototype harness. The narrow
			// lifecycle seams in createTask keep persistence/UI teardown inert while
			// preserving the command-evidence transition that cancellation owns.
			const stopRequested = new Promise<void>((resolve) => terminal.processForTest!.once("aborted", resolve))
			const abort = harness.task.abortTask()
			await stopRequested
			await terminal.processForTest!.complete({ exitCode: 0 }, "late successful close after cancellation")
			await abort
			expect(terminal.processForTest!.isOutputFinalized).toBe(true)
			const outcome = await run

			expect(outcome.status).toBe("aborted")
			expect(outcome.results[0]).toMatchObject({
				callId: "cancelled-late-close",
				status: "cancelled",
				executionStatus: "cancelled",
			})
			expect(toolResultEvents(events)).toEqual([
				expect.objectContaining({ callId: "cancelled-late-close", status: "cancelled" }),
			])
			expect(verificationEvents(events)).toEqual([
				expect.objectContaining({ commandCategory: "test", status: "cancelled" }),
			])
			const evidence = harness.task.getCommandExecutionEvidence()
			expect(evidence).toEqual([
				expect.objectContaining({ toolCallId: "cancelled-late-close", status: "cancelled" }),
			])
			expect(evidence[0]?.exitCode).toBeUndefined()
			expect(resultIds(harness)).toEqual(["cancelled-late-close"])
		})
	})
})
