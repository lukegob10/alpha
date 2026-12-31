import fs from "fs/promises"
import * as path from "path"
import { randomUUID } from "crypto"
import * as vscode from "vscode"

import {
	CommandExecutionStatus,
	DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE,
	PersistedCommandOutput,
	type AlphaMessageTurn,
	type CommandToolResult,
} from "@alpha-code/types"

import { Task } from "../task/Task"

import { ToolUse, ToolResponse } from "../../shared/tools"
import { findLast } from "../../shared/array"
import { formatResponse } from "../prompts/responses"
import { defaultModeSlug, planModeSlug } from "../../shared/modes"
import {
	ExitCodeDetails,
	AlphaTerminal,
	AlphaTerminalCallbacks,
	AlphaTerminalProcess,
	DirectTerminalCommand,
} from "../../integrations/terminal/types"
import { TerminalRegistry } from "../../integrations/terminal/TerminalRegistry"
import { commandSessionRegistry } from "./CommandSessionRegistry"
import { Terminal } from "../../integrations/terminal/Terminal"
import { BaseTerminal } from "../../integrations/terminal/BaseTerminal"
import { captureCommandShellLaunch, assertCommandShellLaunchUnchanged, getCommandShell } from "../../utils/shell"
import type { CommandShellLaunch } from "../../integrations/terminal/types"
import { OutputArchiveInterruptedError, OutputInterceptor } from "../../integrations/terminal/OutputInterceptor"
import { Package } from "../../shared/package"
import { t } from "../../i18n"
import { getTaskDirectoryPath } from "../../utils/storage"
import {
	BaseTool,
	boundCommandToolResult,
	formatCommandToolResult,
	formatPendingCommandOutput,
	getCommandToolResultLimit,
	TOOL_OUTPUT_TRUNCATION_SUFFIX,
	ToolCallbacks,
	ToolReadDeniedError,
} from "./BaseTool"
import { createToolFailure, type ToolFailureMetadata } from "./ToolFailure"
import { isToolAllowedForMode } from "./validateToolUse"
import { redactTaskPrivatePaths } from "./taskPathPresentation"
import { getPathRelativeToRoot } from "./pathSafety"
import {
	captureWorkspaceMutationState,
	captureWorkspaceMutationDiffBaseline,
	createWorkspaceMutationDiffs,
	compareWorkspaceMutationState,
	requiresWorkspaceMutationReceipt,
	type WorkspaceMutationDiff,
	type WorkspaceMutationDiffBaseline,
	type WorkspaceMutationState,
} from "../agent/VerificationScope"
import { getTrustedCommandExploration } from "./CommandExploration"
import { withVerificationFeedback } from "./helpers/verificationFeedback"
import { getCommandDecision } from "../auto-approval/commands"

class ShellIntegrationError extends Error {
	constructor(
		message: string,
		readonly commandNotSubmitted: boolean,
		readonly outcomeKnown: boolean,
	) {
		super(message)
	}
}
class PreparedCommandCancelledError extends Error {}

const PREPARED_COMMAND_CLEANUP_OBSERVATION_MS = 15_000

const MAX_TURN_FILE_CHANGE_MESSAGE_BYTES = 2 * 1_024 * 1_024
const fileChangeMessageBytesByTask = new WeakMap<Task, Map<number, number>>()

function markCommandTurnFailed(task: Task, turn: AlphaMessageTurn | null, reason?: string): void {
	if (turn && !task.isMessageTurnOpen(turn)) return
	task.didToolFailInCurrentTurn = true
	if (reason) task.suspendAfterCurrentTurn(reason, "error", turn ?? undefined)
}

function reserveFileChangeMessageBytes(task: Task, turnKey: number, bytes: number): boolean {
	let byTurn = fileChangeMessageBytesByTask.get(task)
	if (!byTurn) {
		byTurn = new Map()
		fileChangeMessageBytesByTask.set(task, byTurn)
	}
	const used = byTurn.get(turnKey) ?? 0
	if (used + bytes > MAX_TURN_FILE_CHANGE_MESSAGE_BYTES) return false
	byTurn.set(turnKey, used + bytes)
	// Only a few older turns can still have background commands in flight.
	while (byTurn.size > 8) byTurn.delete(byTurn.keys().next().value!)
	return true
}

type CommandMutationReceiptPhase =
	| "capture-final-state"
	| "compare-final-state"
	| "launch-outcome-unknown"
	| "process-outcome-unknown"
	| "persist-final-receipt"
	| "release-pre-launch-reservation"
	| "release-no-op-receipt"
	| "complete-command-evidence"

export class CommandMutationReceiptError extends Error {
	override readonly name = "CommandMutationReceiptError"

	constructor(
		readonly phase: CommandMutationReceiptPhase,
		readonly observationUnknown: boolean,
		cause: unknown,
	) {
		const detail = cause instanceof Error ? cause.message : String(cause)
		super(`Command mutation receipt failed during ${phase}: ${detail.slice(0, 512)}`, { cause })
	}
}

type CommandExecutionLifecyclePhase = "admit-command" | "launch-command" | "await-command-process"

export class CommandExecutionLifecycleError extends Error {
	override readonly name = "CommandExecutionLifecycleError"

	constructor(
		readonly phase: CommandExecutionLifecyclePhase,
		cause: unknown,
	) {
		const detail = cause instanceof Error ? cause.message : String(cause)
		super(
			phase === "admit-command"
				? `Command was not started because pre-launch bookkeeping failed: ${detail.slice(0, 512)}`
				: `Command execution failed during ${phase}: ${detail.slice(0, 512)}`,
			{ cause },
		)
	}
}

export class CommandOutputBookkeepingError extends Error {
	override readonly name = "CommandOutputBookkeepingError"
	readonly phase = "finalize-command-output" as const

	constructor(cause: unknown) {
		const detail = cause instanceof Error ? cause.message : String(cause)
		super(`Command output bookkeeping failed during finalize-command-output: ${detail.slice(0, 512)}`, { cause })
	}
}

async function finalizeCommandMutationReceipt(
	task: Task,
	owner: ReturnType<Task["providerRef"]["deref"]>,
	mutationBaseline: WorkspaceMutationState | undefined,
	diffBaseline: WorkspaceMutationDiffBaseline | undefined,
	physicalExecutionId: string,
	onIncomplete: () => void,
): Promise<WorkspaceMutationDiff[]> {
	let changes: Awaited<ReturnType<typeof compareWorkspaceMutationState>> | undefined
	if (mutationBaseline) {
		try {
			const after = await captureWorkspaceMutationState(task.cwd, mutationBaseline)
			changes = await compareWorkspaceMutationState(task.cwd, mutationBaseline, after)
		} catch {
			// A terminal process outcome is independent of our bounded diff observer.
			// Record incompleteness durably instead of turning a real exit into failure.
		}
	}

	if (changes && changes.changedPaths.length > 0) {
		try {
			if (!owner) throw new Error("Primary mutation ledger is unavailable")
			const receiptSettled = await owner.recordPrimaryMutation(task, changes.files, false, physicalExecutionId)
			if (!receiptSettled) {
				throw new Error("Primary mutation ledger did not affirm the final receipt")
			}
		} catch (error) {
			throw new CommandMutationReceiptError("persist-final-receipt", false, error)
		}
		if (!mutationBaseline || !diffBaseline) return []
		try {
			return await createWorkspaceMutationDiffs(task.cwd, mutationBaseline, changes, diffBaseline)
		} catch {
			return []
		}
	}

	try {
		if (!owner) throw new Error("Primary mutation ledger is unavailable")
		if (changes) {
			await owner.releasePrimaryMutation(task, physicalExecutionId)
		} else {
			onIncomplete()
			await owner.releasePrimaryMutation(task, physicalExecutionId, true)
		}
	} catch (error) {
		throw new CommandMutationReceiptError("release-no-op-receipt", false, error)
	}
	return []
}

export interface ExecuteCommandParams {
	command: string
	shell?: string | null
	login?: boolean | null
	tty?: boolean | null
	cwd?: string | null
	timeout?: number | null
	verification?: { change_set_ids: string[] } | null
}

type CommandPresentationSlot =
	| "started"
	| "output-status"
	| "command-output"
	| "terminal-status"
	| "evidence"
	| "file-changes"
	| "failure"
	| "metadata"

/** A fixed number of replaceable projections; raw output never waits on this boundary. */
class DeferredCommandPresentation {
	private state: "held" | "ready" | "open" | "discarded" = "held"
	private readonly pending = new Map<
		CommandPresentationSlot,
		(assertOwnership?: () => void) => void | Promise<void>
	>()
	private opening?: Promise<void>
	private draining?: Promise<void>
	private backgroundGuard?: () => void
	private backgroundFailure?: (error: unknown) => void
	private readonly order: readonly CommandPresentationSlot[] = [
		"started",
		"output-status",
		"command-output",
		"terminal-status",
		"evidence",
		"file-changes",
		"failure",
		"metadata",
	]

	publish(
		slot: CommandPresentationSlot,
		operation: (assertOwnership?: () => void) => void | Promise<void>,
	): Promise<void> {
		if (this.state === "discarded") return Promise.resolve()
		if (slot !== "failure" || !this.pending.has(slot)) {
			this.pending.set(slot, operation)
		}
		if (this.state === "open") this.scheduleBackgroundDrain()
		return Promise.resolve()
	}

	open(assertOwnership?: () => void): Promise<void> {
		this.opening ??= (async () => {
			if (this.state !== "held") return
			this.state = "ready"
			const initial = new Map(this.pending)
			this.pending.clear()
			// One fixed pass completes even if a yielded command streams forever.
			// Updates during persistence coalesce for the later ordinary owner.
			for (const slot of this.order) {
				const operation = initial.get(slot)
				if (!operation || this.state !== "ready") continue
				assertOwnership?.()
				await operation(assertOwnership)
				assertOwnership?.()
			}
		})()
		return this.opening
	}

	takeFailurePresentation(): (assertOwnership?: () => void) => Promise<void> {
		const retained = ["evidence", "failure", "metadata"] as const
		const snapshot = retained.map((slot) => this.pending.get(slot))
		this.discard()
		let finalization: Promise<void> | undefined
		return (assertOwnership) => {
			finalization ??= (async () => {
				for (const operation of snapshot) {
					if (!operation) continue
					assertOwnership?.()
					await operation(assertOwnership)
					assertOwnership?.()
				}
			})()
			return finalization
		}
	}

	commit(assertBackgroundOwnership: () => void, onFailure: (error: unknown) => void): void {
		if (this.state !== "ready") throw new Error("Prepared command presentation is not ready for handoff")
		this.backgroundGuard = assertBackgroundOwnership
		this.backgroundFailure = onFailure
		this.state = "open"
		// Only a microtask is scheduled here. The synchronous scheduler handoff
		// itself publishes nothing and starts no additional process/effect.
		this.scheduleBackgroundDrain()
	}

	private scheduleBackgroundDrain(): void {
		if (this.draining || this.state !== "open" || this.pending.size === 0) return
		this.draining = Promise.resolve()
			.then(async () => {
				while (this.state === "open" && this.pending.size > 0) {
					const batch = new Map(this.pending)
					this.pending.clear()
					for (const slot of this.order) {
						const operation = batch.get(slot)
						if (!operation || this.state !== "open") continue
						this.backgroundGuard?.()
						await operation(this.backgroundGuard)
						this.backgroundGuard?.()
					}
				}
			})
			.catch((error: unknown) => {
				this.discard()
				this.backgroundFailure?.(error)
			})
			.finally(() => {
				this.draining = undefined
				this.scheduleBackgroundDrain()
			})
		void this.draining.catch((error: unknown) =>
			console.error("[ExecuteCommandTool] Background command projection failed", error),
		)
	}

	discard(): void {
		this.state = "discarded"
		this.pending.clear()
	}
}

export interface PreparedApprovedCommandRead {
	/** Opens the existing collector once, after the scheduler's effect boundary. */
	run(
		callbacks: Pick<ToolCallbacks, "signal" | "pushToolResult" | "setResultMetadata">,
	): Promise<(assertOwnership?: () => void) => Promise<void>>
	dispose(): Promise<void>
	settleRejectedRun(): {
		cleanup: Promise<void>
		finalize: (assertOwnership?: () => void) => Promise<void>
	}
	/** Synchronous acknowledgment after the scheduler's final cancellation check. */
	commit(): void
}

interface PreparedCommandHost {
	readonly directCommand: DirectTerminalCommand
	readonly beforeLaunch: () => Promise<void>
	readonly presentation: DeferredCommandPresentation
	readonly awaitRun: () => Promise<void>
	readonly onProcessCreated: (process: AlphaTerminalProcess, isArchiveClosed: () => boolean) => void
	readonly onCreationHookFailure: (process: AlphaTerminalProcess) => void
	readonly onSession: (sessionId: number | undefined) => void
	readonly signal: AbortSignal
	readonly isRunAdmitted: () => boolean
}

export function resolveAgentTimeoutMs(timeoutSeconds: number | null | undefined): number {
	return typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0
}

export class ExecuteCommandTool extends BaseTool<"execute_command"> {
	readonly name = "execute_command" as const

	async prepareApprovedRead(
		params: ExecuteCommandParams,
		task: Task,
		callbacks: ToolCallbacks,
		launch: { readonly directCommand: DirectTerminalCommand; readonly beforeLaunch: () => Promise<void> },
	): Promise<PreparedApprovedCommandRead | undefined> {
		const presentation = new DeferredCommandPresentation()
		const cancellation = new AbortController()
		const lifetime = task.getTaskLifetimeCancellationSignal()
		const externalSignal = callbacks.signal ? AbortSignal.any([callbacks.signal, lifetime]) : lifetime
		const signal = AbortSignal.any([externalSignal, cancellation.signal])
		const originalTaskId = task.taskId
		const commandTurn = task.captureMessageTurn?.() ?? null
		let markReady!: () => void
		const ready = new Promise<void>((resolve) => {
			markReady = resolve
		})
		let start!: () => void
		let stop!: (error: Error) => void
		const launchGate = new Promise<void>((resolve, reject) => {
			start = resolve
			stop = reject
		})
		// Observe before preparation can fail without ever reaching the gate.
		void launchGate.catch(() => undefined)
		let reachedGate = false
		let started = false
		let committed = false
		let presentationReady = false
		let disposed = false
		let rejectedProjectionRevoked = false
		let rejectedProjectionReady = false
		let rejectedRun: ReturnType<PreparedApprovedCommandRead["settleRejectedRun"]> | undefined
		let process: AlphaTerminalProcess | undefined
		let physicalExecutionId: string | undefined
		let isArchiveClosed: (() => boolean) | undefined
		let archiveSettled = false
		let physicalCompleted = false
		let confirmedPrelaunchFailure = false
		let producerSettled = false
		let sessionId: number | undefined
		// Scheduler preparation and run share the exact collector. Keep its
		// native output/format wrappers instead of rebinding to unbounded sinks.
		const execution = this.executeApproved(params, task, callbacks, {
			...launch,
			signal,
			isRunAdmitted: () => started,
			presentation,
			awaitRun: async () => {
				reachedGate = true
				markReady()
				await launchGate
			},
			onProcessCreated: (created, closed) => {
				process = created
				physicalExecutionId = created.executionId
				isArchiveClosed = closed
				created.once("shell_execution_complete", () => {
					physicalCompleted = true
				})
			},
			onCreationHookFailure: (created) => {
				if (created === process && created.executionId === physicalExecutionId) confirmedPrelaunchFailure = true
			},
			onSession: (created) => {
				sessionId = created
			},
		})
		void execution.then(
			() => {
				producerSettled = true
				markReady()
			},
			() => {
				producerSettled = true
				markReady()
			},
		)
		let cleanup: Promise<void> | undefined
		let disposal: Promise<void> | undefined
		let firstCleanupFailure: { reason: unknown } | undefined
		const observeCleanup = <T>(operation: Promise<T>): Promise<T> =>
			operation.catch((reason: unknown) => {
				firstCleanupFailure ??= { reason }
				throw reason
			})
		const releaseClosedOriginal = (): boolean => {
			if (
				!process ||
				!producerSettled ||
				!archiveSettled ||
				!isArchiveClosed?.() ||
				task.taskId !== originalTaskId ||
				!physicalExecutionId ||
				process.executionId !== physicalExecutionId ||
				(!physicalCompleted && !confirmedPrelaunchFailure)
			)
				return false
			const session = sessionId === undefined ? undefined : commandSessionRegistry.resolve(task, sessionId)
			if (
				sessionId !== undefined &&
				session?.process === process &&
				session.executionId === physicalExecutionId
			) {
				commandSessionRegistry.release(task, sessionId)
			}
			// Discarding the buffered result also drops its exit callback. Only confirmed cleanup can close
			// the matching command's evidence and wake a turn waiting for that command to finish.
			if (rejectedProjectionRevoked && !task.abandoned && callbacks.toolCallId) {
				task.failCommandExecution?.(callbacks.toolCallId, "cancelled", physicalExecutionId)
			}
			return true
		}
		const dispose = (retainFailure = false): Promise<void> => {
			if (!retainFailure) rejectedProjectionRevoked = true
			if (committed) return Promise.resolve()
			if (disposal) return disposal
			presentation.discard()
			disposed = true
			cancellation.abort()
			stop(new PreparedCommandCancelledError("Prepared command execution was cancelled before presentation"))
			const retry = cleanup !== undefined
			cleanup ??= (async () => {
				// Its rejection is already the scheduler's terminal tool failure.
				// Cleanup joins it without reporting the same failure a second time.
				const producer = execution.then(
					() => undefined,
					() => undefined,
				)
				// Disposal can win while admission awaits. Its local signal prevents
				// dispatch; still recheck the creation hook after the producer joins.
				if (!process) await Promise.allSettled([producer])
				if (process) {
					const original = process
					const originalExecutionId = physicalExecutionId
					const passive = observeCleanup(
						Promise.resolve().then(() => {
							if (!original.waitForOutputFinalization)
								throw new Error("Command archive closure is unavailable")
							return original.waitForOutputFinalization()
						}),
					)
					void passive.then(
						() => {
							archiveSettled = true
						},
						() => {
							archiveSettled = true
						},
					)
					const physical = observeCleanup(
						Promise.resolve().then(async () => {
							if (
								task.taskId !== originalTaskId ||
								!originalExecutionId ||
								original.executionId !== originalExecutionId
							) {
								throw new Error("Prepared command ownership changed before cleanup")
							}
							const owned = [
								...TerminalRegistry.getTerminals(true, originalTaskId),
								...TerminalRegistry.getTerminals(false, originalTaskId),
							].some(
								(terminal) =>
									terminal.taskId === originalTaskId &&
									terminal.process === original &&
									terminal.running,
							)
							if (owned) await original.abort()
						}),
					)
					await Promise.allSettled([physical, passive, producer])
					if (!firstCleanupFailure && !releaseClosedOriginal()) {
						firstCleanupFailure = {
							reason: new Error("Command physical or archive closure is still unconfirmed"),
						}
					}
				}
				if (firstCleanupFailure) throw firstCleanupFailure.reason
			})()
			void cleanup.catch(() => undefined)
			const originalCleanup = cleanup
			// Join the same producer, physical-control and passive archive work
			// before a retry checks proof. Observer flags may still be queued when
			// the actual process run has just settled; never issue a second abort.
			const observation = retry
				? (async () => {
						const [outcome] = await Promise.allSettled([originalCleanup])
						try {
							if (process ? releaseClosedOriginal() : outcome.status === "fulfilled") return
						} catch (reason) {
							throw firstCleanupFailure ? firstCleanupFailure.reason : reason
						}
						if (firstCleanupFailure) throw firstCleanupFailure.reason
						if (outcome.status === "rejected") throw outcome.reason
						throw new Error("Command physical or archive closure is still unconfirmed")
					})()
				: originalCleanup
			let cleanupTimer: NodeJS.Timeout | undefined
			disposal ??= new Promise<void>((resolve, reject) => {
				cleanupTimer = setTimeout(() => {
					const timeout = new Error(
						"Prepared command cleanup remains unconfirmed after 15 seconds; original ownership was retained",
					)
					console.error(`[ExecuteCommandTool] ${timeout.message}`)
					reject(firstCleanupFailure ? firstCleanupFailure.reason : timeout)
				}, PREPARED_COMMAND_CLEANUP_OBSERVATION_MS)
				observation.then(resolve, reject).catch(() => undefined)
			}).finally(() => {
				clearTimeout(cleanupTimer)
				externalSignal.removeEventListener("abort", onAbort)
				// A timeout observes this owner; it is not permanent producer truth.
				// An explicit retry joins the same original cleanup without relaunch.
				disposal = undefined
			})
			return disposal
		}
		const assertRejectedPresentationOwner = (assertOwnership?: () => void): void => {
			if (
				rejectedProjectionRevoked ||
				task.abort ||
				externalSignal.aborted ||
				task.taskId !== originalTaskId ||
				(process && process.executionId !== physicalExecutionId)
			) {
				throw new PreparedCommandCancelledError("Rejected command presentation ownership was revoked")
			}
			assertOwnership?.()
		}
		const onAbort = () => {
			void dispose().catch(() => undefined)
		}
		externalSignal.addEventListener("abort", onAbort, { once: true })
		await ready
		if (!reachedGate || signal.aborted) {
			await dispose()
			externalSignal.removeEventListener("abort", onAbort)
			await execution
			return undefined
		}
		return {
			run: async (runCallbacks) => {
				if (disposed || runCallbacks.signal?.aborted) {
					await dispose()
					throw new Error("Prepared command was cancelled")
				}
				if (started) throw new Error("Prepared command execution cannot be started twice")
				started = true
				start()
				await execution
				return async (assertOwnership) => {
					const assertPresentationOwner = () => {
						if (disposed || task.abort || signal.aborted || task.taskId !== originalTaskId) {
							throw new PreparedCommandCancelledError(
								"Prepared command presentation ownership was revoked",
							)
						}
						assertOwnership?.()
					}
					assertPresentationOwner()
					await presentation.open(assertPresentationOwner)
					assertPresentationOwner()
					presentationReady = true
				}
			},
			dispose: () => dispose(),
			settleRejectedRun: () => {
				if (rejectedRun) return rejectedRun
				const snapshot = presentation.takeFailurePresentation()
				const finalize = async (assertOwnership?: () => void) => {
					const assertOwner = () => assertRejectedPresentationOwner(assertOwnership)
					assertOwner()
					await snapshot(assertOwner)
					assertOwner()
					rejectedProjectionReady = true
				}
				rejectedRun = { cleanup: dispose(true), finalize }
				return rejectedRun
			},
			commit: () => {
				if (committed) return
				if (rejectedRun) {
					assertRejectedPresentationOwner()
					if (!rejectedProjectionReady) throw new Error("Rejected command presentation is not finalized")
					committed = true
					externalSignal.removeEventListener("abort", onAbort)
					return
				}
				if (!presentationReady || disposed || task.abort || signal.aborted || task.taskId !== originalTaskId) {
					throw new PreparedCommandCancelledError(
						"Prepared command ownership changed before presentation handoff",
					)
				}
				const ownsBackgroundPresentation = () =>
					!task.abort &&
					!lifetime.aborted &&
					task.taskId === originalTaskId &&
					(!process || process.executionId === physicalExecutionId)
				presentation.commit(
					() => {
						if (!ownsBackgroundPresentation()) {
							throw new PreparedCommandCancelledError(
								"Background command presentation ownership was revoked",
							)
						}
					},
					(error) => {
						if (error instanceof PreparedCommandCancelledError) return
						if (ownsBackgroundPresentation()) {
							if (callbacks.toolCallId)
								task.failCommandExecution?.(callbacks.toolCallId, "failed", physicalExecutionId)
							markCommandTurnFailed(
								task,
								commandTurn,
								t("common:errors.command_output_bookkeeping_incomplete"),
							)
						}
						console.error("[ExecuteCommandTool] Background command projection failed", error)
					},
				)
				committed = true
				externalSignal.removeEventListener("abort", onAbort)
			},
		}
	}

	async execute(params: ExecuteCommandParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		return this.executeApproved(params, task, callbacks)
	}

	private async executeApproved(
		params: ExecuteCommandParams,
		task: Task,
		callbacks: ToolCallbacks,
		host?: PreparedCommandHost,
	): Promise<void> {
		const { command, tty, shell, login, cwd: requestedCwd, timeout: timeoutSeconds, verification } = params
		const customCwd = requestedCwd ?? undefined
		const { handleError, pushToolResult, askApproval } = callbacks
		let commandResult: CommandToolResult | undefined
		let unpublishedSessionId: number | undefined
		let commandEvidenceId: string | undefined
		let commandProcessId: string | undefined
		let effectsStarted: ToolFailureMetadata["effectsStarted"] = "no"
		let failure: ToolFailureMetadata | undefined
		const sessionHeader = (sessionId: number) => `Process running with session ID ${sessionId}`
		const assertSessionControlBudget = () => {
			const remaining = callbacks.getRemainingOutputChars?.()
			if (remaining === undefined) return
			// Reserve control framing, including the harness suffix, before a command can create a session.
			// The model's max_output_tokens applies to stdout; it must not remove the numeric handle.
			const framing =
				callbacks.commandResultFormat === "codex"
					? formatCommandToolResult(
							{
								wall_time_seconds: Number.MAX_SAFE_INTEGER,
								output: "",
								session_id: Number.MAX_SAFE_INTEGER,
							},
							0,
							callbacks.toolCallId ?? commandEvidenceId,
						)
					: sessionHeader(Number.MAX_SAFE_INTEGER) + "\n"
			const required = framing.length + TOOL_OUTPUT_TRUNCATION_SUFFIX.length
			if (remaining < required) {
				throw new Error(
					`Command was not started because its remaining tool output budget (${remaining} characters) cannot fit required session control information (${required} characters).`,
				)
			}
		}
		const currentEvidence = () =>
			findLast(
				task.getCommandExecutionEvidence?.() ?? [],
				(item) =>
					item.toolCallId === commandEvidenceId &&
					(!commandProcessId || item.executionId === commandProcessId),
			)
		const pushCommandResult = async (result: ToolResponse) => {
			const projection =
				commandResult?.exit_code && typeof result === "string" && !failure
					? await withVerificationFeedback(commandResult, currentEvidence(), task.cwd, callbacks)
					: commandResult
			if (callbacks.commandResultFormat === "codex" && projection && callbacks.pushCommandResult) {
				callbacks.pushCommandResult(
					typeof result === "string" ? projection : { ...projection, output: "" },
					typeof result === "string" ? undefined : result,
				)
				unpublishedSessionId = undefined
				return
			}
			let content: ToolResponse = result
			if (callbacks.commandResultFormat === "codex" && projection) {
				content =
					typeof result === "string"
						? formatCommandToolResult(
								projection,
								getCommandToolResultLimit(callbacks),
								callbacks.toolCallId ?? commandEvidenceId,
							)
						: [
								{
									type: "text",
									text: formatCommandToolResult(
										{ ...projection, output: "" },
										0,
										callbacks.toolCallId ?? commandEvidenceId,
									),
								},
								...result,
							]
			} else if (unpublishedSessionId !== undefined) {
				const header = sessionHeader(unpublishedSessionId)
				content =
					typeof content === "string" ? header + "\n" + content : [{ type: "text", text: header }, ...content]
			}
			pushToolResult(content)
			unpublishedSessionId = undefined
		}
		const reportFailure = (metadata: ToolFailureMetadata) => {
			failure = metadata
			callbacks.setResultMetadata?.({
				status:
					metadata.reason === "policy_denied" || metadata.reason === "approval_denied"
						? "denied"
						: metadata.reason === "cancelled"
							? "cancelled"
							: "error",
				failure: metadata,
			})
		}
		const preLaunchFailure = (
			reason: ToolFailureMetadata["reason"],
			recovery: ToolFailureMetadata["recovery"],
			identity: unknown = command,
		) => {
			reportFailure(
				createToolFailure({
					reason,
					scopeKind: "capability",
					scopeIdentity: ["execute_command", task.cwd, identity],
					effectsStarted: "no",
					outcome: "known",
					recovery,
				}),
			)
		}
		const denyByTaskCommandAuthority = (reason: string) => {
			if (commandEvidenceId) task.failCommandExecution?.(commandEvidenceId, "denied")
			task.recordToolError("exec_command", reason)
			preLaunchFailure("policy_denied", { kind: "user-action" }, "managed-child-command-authority")
			pushToolResult(formatResponse.toolError(reason))
		}
		try {
			if (!command) {
				preLaunchFailure("invalid_arguments", { kind: "repair" })
				callbacks.setResultMetadata?.({ status: "error" })
				task.consecutiveMistakeCount++
				task.recordToolError("execute_command")
				pushToolResult(await task.sayAndCreateMissingParamError("execute_command", "command"))
				return
			}

			if (command.includes("\0")) {
				const message = t("common:errors.command_argument_contains_nul")
				preLaunchFailure("invalid_arguments", { kind: "repair" }, "nul-argument")
				task.consecutiveMistakeCount++
				task.recordToolError(this.name, message)
				pushToolResult(formatResponse.toolError(message))
				return
			}

			let shellLaunch: CommandShellLaunch | undefined
			if (shell != null || login != null) {
				const mode = typeof task.getTaskMode === "function" ? await task.getTaskMode() : defaultModeSlug
				if (mode === planModeSlug || host) {
					denyByTaskCommandAuthority(t("common:commandShell.codeOnly"))
					return
				}
				const owner = await task.providerRef.deref()
				const useExeca =
					tty === false || (tty !== true && (owner?.getValue("terminalShellIntegrationDisabled") ?? true))
				shellLaunch = await captureCommandShellLaunch(
					shell,
					login,
					getCommandShell(useExeca, BaseTerminal.getExecaShellPath()),
				)
				if (callbacks.signal?.aborted || task.abort || task.getTaskLifetimeCancellationSignal().aborted) {
					preLaunchFailure("cancelled", { kind: "user-action" }, "explicit-shell-admission")
					return
				}
			}

			// Native arguments already contain literal shell input; decoding changes approved intent.
			const canonicalCommand = command
			const executionId = task.lastMessageTs?.toString() ?? Date.now().toString()
			commandEvidenceId = callbacks.toolCallId ?? `${executionId}:legacy:${randomUUID()}`
			task.beginCommandExecution?.(commandEvidenceId, executionId, canonicalCommand, verification?.change_set_ids)

			const ignoredFileAttemptedToAccess = task.alphaIgnoreController?.validateCommand(
				canonicalCommand,
				customCwd,
			)

			if (ignoredFileAttemptedToAccess) {
				preLaunchFailure("policy_denied", { kind: "user-action" }, [
					"alphaignore",
					ignoredFileAttemptedToAccess,
				])
				callbacks.setResultMetadata?.({ status: "denied" })
				task.failCommandExecution?.(commandEvidenceId, "denied")
				await task.say("alphaignore_error", ignoredFileAttemptedToAccess)
				pushToolResult(formatResponse.alphaIgnoreError(ignoredFileAttemptedToAccess))
				return
			}

			const initialAuthorityDenial = await task.getTaskCommandDenialReason?.(
				canonicalCommand,
				customCwd,
				host ? "audited-read" : "shell",
			)
			if (initialAuthorityDenial) {
				denyByTaskCommandAuthority(initialAuthorityDenial)
				return
			}

			task.consecutiveMistakeCount = 0

			const askCommandApproval: NonNullable<ToolCallbacks["askCommandApproval"]> =
				callbacks.askCommandApproval ?? (async (...args) => ({ approved: await askApproval(...args) }))
			const commandProgressStatus = customCwd
				? { text: redactTaskPrivatePaths(task, path.resolve(task.cwd, customCwd)) }
				: undefined
			const approvalCommand = shellLaunch
				? `${canonicalCommand}\n${t("common:commandShell.approvalDetail", { shell: shellLaunch.shellPath, login: String(shellLaunch.login) })}`
				: canonicalCommand
			// A changed interpreter must never inherit a command-only rule or reusable grant.
			const approval = shellLaunch
				? await askCommandApproval("command", approvalCommand, commandProgressStatus, true, true)
				: customCwd
					? await askCommandApproval("command", canonicalCommand, commandProgressStatus)
					: await askCommandApproval("command", canonicalCommand)

			if (!approval.approved) {
				task.failCommandExecution?.(commandEvidenceId, "denied")
				return
			}

			const postApprovalAuthorityDenial = await task.getTaskCommandDenialReason?.(
				canonicalCommand,
				customCwd,
				host ? "audited-read" : "shell",
			)
			if (postApprovalAuthorityDenial) {
				denyByTaskCommandAuthority(postApprovalAuthorityDenial)
				return
			}

			const executionMode = typeof task.getTaskMode === "function" ? await task.getTaskMode() : defaultModeSlug
			if (
				(shellLaunch && executionMode === planModeSlug) ||
				!isToolAllowedForMode("execute_command", executionMode, [], undefined, {
					command: canonicalCommand,
					cwd: customCwd ?? null,
					timeout: timeoutSeconds ?? null,
					verification: verification ?? null,
				})
			) {
				task.failCommandExecution?.(commandEvidenceId, "denied")
				task.recordToolError("execute_command", "Command authority changed while approval was pending")
				preLaunchFailure("policy_denied", { kind: "user-action" }, ["mode", executionMode])
				callbacks.setResultMetadata?.({ status: "denied" })
				pushToolResult(
					formatResponse.toolError(
						`Command was not started because it is not allowed in the task's current ${executionMode} mode.`,
					),
				)
				return
			}

			const approvedExecutionId =
				approval.commandExecutionId ??
				(await task.presentApprovedCommand(canonicalCommand, commandProgressStatus))
			const provider = await task.providerRef.deref()
			// Terminal launch needs cached settings, not the full UI projection and its mode-file loading.
			const terminalShellIntegrationDisabled = provider?.getValue("terminalShellIntegrationDisabled") ?? true

			let commandExecutionTimeout: number
			if (callbacks.resolveCommandTimeoutMs) {
				// Ordinary and prepared commands use the same immutable step policy.
				commandExecutionTimeout = callbacks.resolveCommandTimeoutMs(0, canonicalCommand)
			} else {
				// Historical direct callers have no scheduler snapshot.
				const configuration = vscode.workspace.getConfiguration(Package.name)
				const timeoutSeconds = configuration.get<number>("commandExecutionTimeout", 0)
				const timeoutAllowlist = configuration.get<string[]>("commandTimeoutAllowlist", [])
				const allowlisted = getCommandDecision(canonicalCommand, timeoutAllowlist, []) === "auto_approve"
				commandExecutionTimeout = allowlisted ? 0 : timeoutSeconds * 1_000
			}

			// Convert agent-specified timeout from seconds to milliseconds
			const agentTimeout = resolveAgentTimeoutMs(timeoutSeconds)

			const options: ExecuteCommandOptions = {
				executionId: approvedExecutionId,
				toolCallId: commandEvidenceId,
				command: canonicalCommand,
				tty: tty ?? undefined,
				shellLaunch,
				customCwd,
				verificationChangeSetIds: verification?.change_set_ids,
				terminalShellIntegrationDisabled,
				commandExecutionTimeout,
				agentTimeout,
				signal: host?.signal ?? callbacks.signal,
				...(host
					? {
							directCommand: host.directCommand,
							beforeLaunch: host.beforeLaunch,
							presentation: host.presentation,
							onCreationHookFailure: host.onCreationHookFailure,
							capturedExecutionMode: executionMode,
							capturedProvider: provider,
						}
					: {}),
				onProcessCreated: (process, isArchiveClosed) => {
					commandProcessId = process.executionId
					host?.onProcessCreated(process, isArchiveClosed)
				},
				onExecutionState: (state) => {
					effectsStarted = state
				},
				onCommandResult: (result) => {
					host?.onSession(result.session_id)
					unpublishedSessionId = result.session_id
					commandResult =
						callbacks.commandResultMaxOutputTokens === undefined
							? undefined
							: boundCommandToolResult(
									result,
									getCommandToolResultLimit(callbacks),
									callbacks.commandResultFormat,
								)
					if (host)
						callbacks.setResultMetadata?.({
							status: "success",
							executionStatus: result.session_id
								? "running"
								: result.exit_code === 0
									? "success"
									: "error",
							exitCode: result.exit_code,
							...(commandResult ? { commandResult } : {}),
						})
				},
				onFailure: reportFailure,
			}

			try {
				assertSessionControlBudget()
				// Serial preparation stops before collector admission, whose mutation
				// probes must remain behind the scheduler's real effect boundary.
				await host?.awaitRun()
				const [rejected, result] = await executeCommandInTerminal(task, options)

				if (rejected) {
					task.didRejectTool = true
				}

				await pushCommandResult(result)
			} catch (error: unknown) {
				if (!(error instanceof ShellIntegrationError)) throw error
				// Terminal output/marker failures can follow a real command effect. Codex
				// f7167ac, tools/orchestrator.rs returns ordinary execution failures; an
				// alternate transport is safe only with positive pre-submission proof.
				if (tty === true || !error.commandNotSubmitted) throw error
				commandProcessId = undefined

				const status: CommandExecutionStatus = {
					executionId: approvedExecutionId,
					taskId: task.taskId,
					toolCallId: callbacks.toolCallId,
					status: "fallback",
				}
				await task.recordCommandExecutionStatus?.(status, { confirmedPrelaunchFallback: true })
				provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })
				await task.say("shell_integration_warning")

				// Invalidate pending ask from first execution to prevent race condition
				task.supersedePendingAsk()

				assertSessionControlBudget()
				const [rejected, result] = await executeCommandInTerminal(task, {
					...options,
					terminalShellIntegrationDisabled: true,
				})

				if (rejected) {
					task.didRejectTool = true
				}

				await pushCommandResult(result)
			}

			return
		} catch (error) {
			if (error instanceof PreparedCommandCancelledError) {
				if (commandEvidenceId) task.failCommandExecution?.(commandEvidenceId, "cancelled")
				return
			}
			// A failed feedback/response formatter can hide the numeric handle after the process yielded.
			// Return unread output to terminal delivery only when its session result never reached the caller.
			if (unpublishedSessionId !== undefined) {
				commandSessionRegistry.release(task, unpublishedSessionId)
				commandResult = undefined
			}
			if (!failure) {
				const outcomeKnown =
					effectsStarted === "no" ||
					(error instanceof ShellIntegrationError && error.outcomeKnown) ||
					error instanceof CommandOutputBookkeepingError ||
					(error instanceof CommandMutationReceiptError && !error.observationUnknown)
				reportFailure(
					createToolFailure({
						reason:
							effectsStarted === "no"
								? "pre_launch_rejected"
								: outcomeKnown
									? "execution_failed"
									: "outcome_unknown",
						scopeKind: effectsStarted === "no" ? "capability" : "operation",
						scopeIdentity:
							effectsStarted === "no"
								? ["command-admission", task.cwd]
								: ["execute_command", task.cwd, command, customCwd],
						effectsStarted,
						outcome: outcomeKnown ? "known" : "unknown",
						recovery: { kind: outcomeKnown ? "repair" : "verify-outcome" },
					}),
				)
			}
			callbacks.setResultMetadata?.({ status: error instanceof ToolReadDeniedError ? "denied" : "error" })
			if (commandEvidenceId) {
				const evidenceId = commandEvidenceId
				const fail = () => {
					task.failCommandExecution?.(
						evidenceId,
						error instanceof ToolReadDeniedError ? "denied" : "failed",
						commandProcessId,
					)
				}
				if (host?.isRunAdmitted()) await host.presentation.publish("evidence", fail)
				else fail()
			}
			// The scheduler owns the speculative error receipt. Calling its ordinary
			// UI error callback here would publish before assistant durability.
			if (host) throw error
			await handleError("executing command", error as Error)
			return
		} finally {
			const publishMetadata = async (assertOwnership?: () => void) => {
				const evidence = currentEvidence()
				if (evidence) {
					const completedProcessFailure =
						!failure &&
						evidence.status === "failed" &&
						typeof evidence.exitCode === "number" &&
						evidence.signalName === undefined
					if (
						!failure &&
						!completedProcessFailure &&
						evidence.status !== "succeeded" &&
						evidence.status !== "running"
					) {
						const unknown =
							effectsStarted !== "no" &&
							evidence.exitCode === undefined &&
							evidence.status !== "denied" &&
							evidence.status !== "cancelled"
						reportFailure(
							createToolFailure({
								reason: unknown
									? "outcome_unknown"
									: evidence.status === "denied"
										? "approval_denied"
										: evidence.status === "cancelled"
											? "cancelled"
											: "execution_failed",
								scopeKind: "operation",
								scopeIdentity: ["execute_command", task.cwd, command, customCwd],
								effectsStarted,
								outcome: unknown ? "unknown" : "known",
								recovery: { kind: unknown ? "verify-outcome" : "repair" },
							}),
						)
					}
					const trustedExploration =
						evidence.command && evidence.cwd
							? await getTrustedCommandExploration({
									command: evidence.command,
									workspaceRoot: task.cwd,
									cwd: evidence.cwd,
									executionStatus: evidence.status,
									exitCode: evidence.exitCode,
								})
							: undefined
					assertOwnership?.()
					callbacks.setResultMetadata?.({
						executionStatus:
							evidence.status === "running"
								? "running"
								: evidence.status === "succeeded"
									? "success"
									: evidence.status === "denied" || evidence.status === "cancelled"
										? evidence.status
										: "error",
						status:
							evidence.status === "succeeded" || evidence.status === "running" || completedProcessFailure
								? "success"
								: evidence.status === "denied" || evidence.status === "cancelled"
									? evidence.status
									: "error",
						exitCode: evidence.exitCode,
						...(commandResult ? { commandResult } : {}),
						timedOut: evidence.status === "timed_out",
						...(trustedExploration ? { trustedExploration } : {}),
					})
				}
			}
			if (host) await host.presentation.publish("metadata", publishMetadata)
			else await publishMetadata()
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"execute_command">): Promise<void> {
		const command = block.params.command
		await task.ask("command", command ?? "", block.partial).catch(() => {})
	}
}

export type ExecuteCommandOptions = {
	executionId: string
	toolCallId?: string
	command: string
	tty?: boolean
	shellLaunch?: CommandShellLaunch
	customCwd?: string
	verificationChangeSetIds?: readonly string[]
	terminalShellIntegrationDisabled?: boolean
	commandExecutionTimeout?: number
	agentTimeout?: number
	/** Direct argv from the host's audited read-only preparation. */
	directCommand?: DirectTerminalCommand
	beforeLaunch?: () => Promise<void>
	/** Cancels admission; a successfully launched resumable process belongs to the task. */
	signal?: AbortSignal
	/** Internal presentation owner used only by an approved prepared read. */
	presentation?: DeferredCommandPresentation
	onProcessCreated?: (process: AlphaTerminalProcess, isArchiveClosed: () => boolean) => void
	onCreationHookFailure?: (process: AlphaTerminalProcess) => void
	capturedExecutionMode?: string
	capturedProvider?: ReturnType<Task["providerRef"]["deref"]>
	/** Trusted launch boundary for distinguishing rejection from an unknown process outcome. */
	onExecutionState?: (state: ToolFailureMetadata["effectsStarted"]) => void
	onCommandResult?: (result: CommandToolResult) => void
	onFailure?: (failure: ToolFailureMetadata) => void
}

export async function executeCommandInTerminal(
	task: Task,
	{
		executionId,
		toolCallId,
		command,
		tty,
		shellLaunch,
		customCwd,
		verificationChangeSetIds,
		terminalShellIntegrationDisabled = true,
		commandExecutionTimeout = 0,
		agentTimeout = 0,
		onExecutionState,
		onCommandResult,
		onFailure,
		directCommand,
		beforeLaunch,
		signal,
		presentation,
		onProcessCreated,
		onCreationHookFailure,
		capturedExecutionMode,
		capturedProvider,
	}: ExecuteCommandOptions,
): Promise<[boolean, ToolResponse]> {
	const commandTurn = task.captureMessageTurn?.() ?? null
	const commandStartedAt = performance.now()
	const project = (
		slot: CommandPresentationSlot,
		operation: (assertOwnership?: () => void) => void | Promise<void>,
	): Promise<void> => {
		if (presentation) return presentation.publish(slot, operation)
		return Promise.resolve(operation())
	}
	// Convert milliseconds back to seconds for display purposes.
	const commandExecutionTimeoutSeconds = commandExecutionTimeout / 1000
	let workingDir: string
	const physicalExecutionId = `${executionId}:${randomUUID()}`
	let fileChangeTurnKey = task.alphaMessages?.[0]?.ts ?? 0
	for (let index = (task.alphaMessages?.length ?? 0) - 1; index >= 0; index--) {
		const message = task.alphaMessages[index]
		if (message.type === "say" && message.say === "user_feedback") {
			fileChangeTurnKey = message.ts
			break
		}
	}
	let mutationBaseline: WorkspaceMutationState | undefined
	let diffBaseline: WorkspaceMutationDiffBaseline | undefined
	let mutationReceiptCompletion: Promise<WorkspaceMutationDiff[]> | undefined
	let commandMutationCompletion = Promise.resolve()
	let commandMutationFailureHandling: Promise<{ recoveryError?: unknown }> | undefined
	let commandTerminalOutcomeFenced = false
	let fileChangesPublished = false

	const isManagedWorker = task.taskKind === "subagent" && task.subagentRole === "worker"
	const isManagedCommandAgent =
		task.taskKind === "subagent" &&
		(isManagedWorker || task.subagentContextManifest?.runtimePolicy.execute === true)
	const executionMode =
		capturedExecutionMode ?? (typeof task.getTaskMode === "function" ? await task.getTaskMode() : defaultModeSlug)
	const isPlanMode = executionMode === planModeSlug
	const rejectBeforeLaunch = (reason: ToolFailureMetadata["reason"], scope: unknown) =>
		onFailure?.(
			createToolFailure({
				reason,
				scopeKind: "workspace",
				scopeIdentity: ["command-directory", task.cwd, scope],
				effectsStarted: "no",
				outcome: "known",
				recovery: { kind: reason === "policy_denied" ? "user-action" : "repair" },
			}),
		)
	const restrictCommandCwdToWorkspace = isManagedCommandAgent || isPlanMode
	const cancellationResult = (): [boolean, ToolResponse] => {
		if (toolCallId)
			void project("evidence", () => {
				task.failCommandExecution?.(toolCallId, "cancelled")
			})
		return [false, "Command was not started because the task was cancelled."]
	}
	let stepOwnsLaunch = true
	const taskWasCancelled = () =>
		task.abort || (stepOwnsLaunch && signal?.aborted) || task.getTaskLifetimeCancellationSignal().aborted
	if (taskWasCancelled()) return cancellationResult()
	if (shellLaunch && (isPlanMode || directCommand)) {
		rejectBeforeLaunch("policy_denied", "explicit-shell")
		if (toolCallId) task.failCommandExecution?.(toolCallId, "denied")
		return [false, t("common:commandShell.codeOnly")]
	}
	if (tty === true && (isManagedCommandAgent || isPlanMode)) {
		rejectBeforeLaunch("policy_denied", "interactive-terminal")
		if (toolCallId)
			void project("evidence", () => {
				task.failCommandExecution?.(toolCallId, "denied")
			})
		return [false, "Interactive terminals require a foreground Code task; this command was not started."]
	}
	if (isPlanMode && customCwd && path.isAbsolute(customCwd)) {
		rejectBeforeLaunch("policy_denied", customCwd)
		if (toolCallId)
			void project("evidence", () => {
				task.failCommandExecution?.(toolCallId)
			})
		return [false, "Plan commands may use only workspace-relative command directories."]
	}
	if (!customCwd) {
		workingDir = task.cwd
	} else if (path.isAbsolute(customCwd)) {
		workingDir = customCwd
	} else {
		workingDir = path.resolve(task.cwd, customCwd)
	}

	let outsideWorkspaceDirectory: string | undefined
	try {
		await fs.access(workingDir)
		if (restrictCommandCwdToWorkspace) {
			const [realWorkspace, realWorkingDir] = await Promise.all([fs.realpath(task.cwd), fs.realpath(workingDir)])
			if (getPathRelativeToRoot(realWorkspace, realWorkingDir) === undefined) {
				outsideWorkspaceDirectory = realWorkingDir
			}
		}
	} catch (error) {
		rejectBeforeLaunch("pre_launch_rejected", workingDir)
		if (toolCallId)
			void project("evidence", () => {
				task.failCommandExecution?.(toolCallId)
			})
		return [
			false,
			`Working directory '${restrictCommandCwdToWorkspace ? customCwd || "." : workingDir}' does not exist.`,
		]
	}
	if (outsideWorkspaceDirectory) {
		rejectBeforeLaunch("policy_denied", outsideWorkspaceDirectory)
		if (toolCallId)
			void project("evidence", () => {
				task.failCommandExecution?.(toolCallId)
			})
		return [
			false,
			isPlanMode
				? "Plan command directory resolves outside the task workspace."
				: "Editing worker command directory is outside its isolated workspace.",
		]
	}

	let message: { text?: string; images?: string[] } | undefined
	let runInBackground = false
	let completed = false
	let result: string = ""
	let persistedResult: PersistedCommandOutput | undefined
	let exitDetails: ExitCodeDetails | undefined
	let scheduleAgentYield: (() => void) | undefined
	let shellIntegrationError: string | undefined
	let terminalProcessFailure: CommandExecutionLifecycleError | undefined
	let terminalProcessFailureHandling: Promise<void> | undefined
	let hasAskedForCommandOutput = false

	// Managed workers run unattended and must use the terminal provider whose
	// process tree can be deterministically terminated by task cancellation.
	const terminalProvider =
		tty === true
			? "vscode"
			: tty === false || isManagedCommandAgent || terminalShellIntegrationDisabled
				? "execa"
				: "vscode"
	const trackWorkspaceMutation =
		requiresWorkspaceMutationReceipt(task) && !(directCommand && terminalProvider === "execa")
	const provider = capturedProvider ?? (await task.providerRef.deref())
	const postStatus = (status: CommandExecutionStatus): Promise<void> => {
		const slot =
			status.status === "started" ? "started" : status.status === "output" ? "output-status" : "terminal-status"
		const reportStatusError = (error: unknown) =>
			console.error("[ExecuteCommandTool] Could not publish command status", error)
		return project(slot, async () => {
			// A proven prelaunch fallback reuses its approval row with a new physical
			// attempt. Retired transport callbacks cannot publish over that attempt.
			const evidence = toolCallId ? task.getCommandExecutionEvidence?.() : undefined
			if (
				evidence &&
				!evidence.some((entry) => entry.toolCallId === toolCallId && entry.executionId === physicalExecutionId)
			)
				return
			const scopedStatus = { ...status, taskId: task.taskId, toolCallId }
			// Recording updates canonical memory synchronously. Preserve immediate start
			// delivery during runCommand while joining its existing persistence boundary.
			const recording = task.recordCommandExecutionStatus?.(scopedStatus)
			const publication = provider?.postMessageToWebview({
				type: "commandExecutionStatus",
				text: JSON.stringify(scopedStatus),
			})
			const settled = Promise.all([recording, publication])
			if (slot === "terminal-status") {
				// The collector owns the result and mutation receipt. The status row's
				// save and delivery can finish without holding the next model step.
				void settled.catch(reportStatusError)
				return
			}
			await settled
		}).catch(reportStatusError)
	}
	const handleCommandMutationFailure = (error: unknown): Promise<{ recoveryError?: unknown }> => {
		commandMutationFailureHandling ??= (async () => {
			const receiptError =
				error instanceof CommandMutationReceiptError
					? error
					: new CommandMutationReceiptError("complete-command-evidence", false, error)
			let recoveryError: unknown
			if (receiptError.observationUnknown) {
				try {
					const owner = provider
					if (!owner) throw new Error("Primary mutation ledger is unavailable")
					const receiptSettled = await owner.recordPrimaryMutation(
						task,
						{ __unobserved_command_scope__: physicalExecutionId },
						true,
						physicalExecutionId,
					)
					if (!receiptSettled) {
						throw new Error("Primary mutation ledger did not affirm the unresolved receipt")
					}
					// The unresolved receipt now owns this physical reservation. A late
					// terminal callback must not try to settle the same token a second time.
					mutationReceiptCompletion = Promise.resolve([])
				} catch (recoveryFailure) {
					recoveryError =
						recoveryFailure instanceof Error
							? recoveryFailure
							: new Error("Could not persist the unresolved command receipt", { cause: recoveryFailure })
				}
			}

			await project("failure", () => {
				if (toolCallId)
					task.failCommandExecution?.(
						toolCallId,
						commandStopRequested() ? "cancelled" : "failed",
						physicalExecutionId,
					)
				markCommandTurnFailed(
					task,
					commandTurn,
					receiptError.observationUnknown && !recoveryError
						? t("common:errors.command_mutation_observation_incomplete")
						: t("common:errors.command_mutation_receipt_incomplete"),
				)
			})
			console.error(
				`[ExecuteCommandTool] ${redactTaskPrivatePaths(task, receiptError.message)}`,
				recoveryError
					? new AggregateError(
							[receiptError, recoveryError],
							"Failed to preserve unresolved command mutation debt",
						)
					: receiptError,
			)
			return { recoveryError }
		})()
		return commandMutationFailureHandling
	}
	const observeCommandMutationFailure = <T>(operation: Promise<T>): Promise<T> =>
		operation.catch(async (error) => {
			const { recoveryError } = await handleCommandMutationFailure(error)
			if (recoveryError) {
				throw new AggregateError(
					[error, recoveryError],
					"Command mutation observation failed and unresolved debt could not be persisted",
				)
			}
			throw error
		})
	const ensureMutationReceipt = (): Promise<WorkspaceMutationDiff[]> => {
		if (!trackWorkspaceMutation) return Promise.resolve([])
		mutationReceiptCompletion ??= observeCommandMutationFailure(
			finalizeCommandMutationReceipt(task, provider, mutationBaseline, diffBaseline, physicalExecutionId, () => {
				workspaceObservationIncomplete = true
			}),
		)
		return mutationReceiptCompletion
	}
	let mutationReservationAcquired = false
	let workspaceObservationIncomplete = false
	const releaseMutationReservationBeforeLaunch = async (primaryError: unknown): Promise<void> => {
		if (!mutationReservationAcquired) return
		try {
			const owner = provider
			if (!owner) throw new Error("Primary mutation ledger is unavailable")
			await owner.releasePrimaryMutation(task, physicalExecutionId)
			mutationReservationAcquired = false
		} catch (error) {
			const receiptError = new CommandMutationReceiptError("release-pre-launch-reservation", false, error)
			await handleCommandMutationFailure(receiptError)
			throw new AggregateError(
				[primaryError, receiptError],
				"Command did not launch and its mutation reservation could not be released",
			)
		}
	}

	// Get global storage path for persisted output artifacts
	const globalStoragePath = provider?.context?.globalStorageUri?.fsPath
	let interceptor: OutputInterceptor | undefined

	// Create OutputInterceptor if we have storage available
	if (globalStoragePath) {
		const taskDir = await getTaskDirectoryPath(globalStoragePath, task.taskId)
		const storageDir = path.join(taskDir, "command-output")
		interceptor = new OutputInterceptor({
			executionId,
			taskId: task.taskId,
			command,
			storageDir,
			// Archive previews stay fixed; per-call tool-result token limits are applied separately.
			previewSize: DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE,
		})
	}
	let archiveFinalization: Promise<void> | undefined
	const finalizeOutputArchive = (process: AlphaTerminalProcess): Promise<void> => {
		archiveFinalization ??= (async () => {
			if (!interceptor) return
			try {
				const finalized = await interceptor.finalize()
				if (process?.outputArchiveInterrupted) return
				persistedResult = finalized
				if (process && finalized.artifactPath) process.outputArtifactId = path.basename(finalized.artifactPath)
			} catch (error) {
				if (!(error instanceof OutputArchiveInterruptedError)) throw error
			}
		})()
		return archiveFinalization
	}

	let accumulatedOutput = ""
	// Bound accumulated output buffer size to prevent unbounded memory growth for long-running commands.
	// The interceptor preserves full output; this buffer is only for UI display (100KB limit).
	const maxAccumulatedOutputSize = 100_000
	const commandOutputStreamThrottleMs = 150
	let latestCompressedOutput = ""
	let lastQueuedCommandOutput = ""
	let lastCommandOutputEmitAt = 0
	let pendingCommandOutputEmitTimer: NodeJS.Timeout | undefined
	let onCompletedInvoked = false
	let pendingCommandOutput: { text: string; partial: boolean } | undefined
	let commandOutputPublication: Promise<void> | undefined

	const publishCommandOutput = async (text: string, partial: boolean, assertOwnership?: () => void) => {
		assertOwnership?.()
		try {
			await task.say("command_output", text, undefined, partial, undefined, undefined, {
				isNonInteractive: true,
				commandExecutionId: executionId,
				turn: commandTurn,
			})
		} catch (error) {
			console.error("[ExecuteCommandTool] Failed to publish command output:", error)
		}
		assertOwnership?.()
	}
	const queueCommandOutputMessage = (text: string, partial: boolean): Promise<void> => {
		if (partial && (onCompletedInvoked || text === lastQueuedCommandOutput)) {
			return commandOutputPublication ?? Promise.resolve()
		}

		lastQueuedCommandOutput = text
		if (presentation) {
			return project("command-output", (assertOwnership) =>
				Promise.resolve().then(() => publishCommandOutput(text, partial, assertOwnership)),
			)
		}

		pendingCommandOutput = { text, partial }
		commandOutputPublication ??= Promise.resolve().then(async () => {
			try {
				while (pendingCommandOutput) {
					const next = pendingCommandOutput
					pendingCommandOutput = undefined
					await publishCommandOutput(next.text, next.partial)
				}
			} finally {
				commandOutputPublication = undefined
			}
		})
		return commandOutputPublication
	}

	const schedulePartialCommandOutputUpdate = () => {
		if (!latestCompressedOutput || onCompletedInvoked) {
			return
		}

		const emitUpdate = () => {
			pendingCommandOutputEmitTimer = undefined
			lastCommandOutputEmitAt = Date.now()
			void queueCommandOutputMessage(latestCompressedOutput, true)
		}

		const elapsed = Date.now() - lastCommandOutputEmitAt
		if (elapsed >= commandOutputStreamThrottleMs) {
			emitUpdate()
			return
		}

		if (!pendingCommandOutputEmitTimer) {
			pendingCommandOutputEmitTimer = setTimeout(emitUpdate, commandOutputStreamThrottleMs - elapsed)
		}
	}

	// Track output bookkeeping for foreground and yielded commands. The VS Code
	// terminal does not await this callback; Execa also joins its own observers.
	let onCompletedPromise: Promise<void> | undefined
	let resolveOnCompleted: (() => void) | undefined
	let rejectOnCompleted: ((error: CommandOutputBookkeepingError) => void) | undefined
	let outputDrainTimeout: NodeJS.Timeout | undefined
	let backgroundResultReturned = false
	let outputBookkeepingFailure: CommandOutputBookkeepingError | undefined
	let outputBookkeepingFailureHandling: Promise<void> | undefined
	const handleBackgroundOutputBookkeepingFailure = (): Promise<void> => {
		if (!backgroundResultReturned || !outputBookkeepingFailure || !exitDetails) return Promise.resolve()
		const failure = outputBookkeepingFailure
		if (!outputBookkeepingFailureHandling) {
			outputBookkeepingFailureHandling = (async () => {
				// The terminal completion callback owns mutation settlement and may still be
				// running. Wait for it before marking the already-returned command failed so
				// its success projection cannot overwrite this bookkeeping failure.
				await commandMutationCompletion.catch(() => undefined)
				await project("failure", () => {
					if (toolCallId) task.failCommandExecution?.(toolCallId, "failed", physicalExecutionId)
					markCommandTurnFailed(task, commandTurn, t("common:errors.command_output_bookkeeping_incomplete"))
				})
				console.error(`[ExecuteCommandTool] ${redactTaskPrivatePaths(task, failure.message)}`, failure)
			})()
			void outputBookkeepingFailureHandling.catch((error: unknown) => {
				console.error("[ExecuteCommandTool] Failed to preserve background output bookkeeping failure", error)
			})
		}
		return outputBookkeepingFailureHandling
	}
	onCompletedPromise = new Promise((resolve, reject) => {
		resolveOnCompleted = resolve
		rejectOnCompleted = reject
	})
	// Observe immediately for adapters that do not await async callbacks, while
	// retaining the original promise for the foreground join.
	void onCompletedPromise.catch(() => undefined)
	let resumeAfterFailedOutputDrain!: () => void
	const failedOutputDrain = new Promise<void>((resolve) => (resumeAfterFailedOutputDrain = resolve))
	const clearOutputDrainTimeout = () => {
		clearTimeout(outputDrainTimeout)
		outputDrainTimeout = undefined
	}
	const failMissingOutputCompletion = () => {
		clearOutputDrainTimeout()
		if (!exitDetails || onCompletedInvoked || commandTerminalOutcomeFenced) return
		outputBookkeepingFailure ??= new CommandOutputBookkeepingError(
			new Error(t("common:errors.command_output_bookkeeping_incomplete")),
		)
		rejectOnCompleted?.(outputBookkeepingFailure)
		resumeAfterFailedOutputDrain()
		void handleBackgroundOutputBookkeepingFailure()
	}

	let createdProcess: AlphaTerminalProcess | undefined
	const commandStopRequested = () =>
		createdProcess !== undefined && task.isCommandStopRequested?.(createdProcess, physicalExecutionId)
	let creationHookFailure: { cause: unknown } | undefined
	let backgroundPreviewTimer: NodeJS.Timeout | undefined
	let backgroundPreviewPublication: Promise<void> | undefined
	let backgroundPreviewDirty = false
	let backgroundPreviewClosed = false
	const stopBackgroundPreview = () => {
		backgroundPreviewClosed = true
		backgroundPreviewDirty = false
		clearTimeout(backgroundPreviewTimer)
		backgroundPreviewTimer = undefined
		createdProcess?.off("output_available", observeBackgroundOutput)
		createdProcess?.off("error", stopBackgroundPreview)
		createdProcess?.off("terminal_closed", stopBackgroundPreview)
		createdProcess?.off("completed", stopBackgroundPreview)
	}
	const observeBackgroundOutput = () => {
		if (!runInBackground || backgroundPreviewClosed || !createdProcess?.getOutputPreview) return
		backgroundPreviewDirty = true
		if (backgroundPreviewTimer || backgroundPreviewPublication) return
		backgroundPreviewTimer = setTimeout(() => {
			backgroundPreviewTimer = undefined
			if (backgroundPreviewClosed || !backgroundPreviewDirty) return
			backgroundPreviewDirty = false
			// Preview snapshots use each provider's existing sanitation and never advance
			// the model's receipt cursor. A single publication coalesces a blocked UI.
			backgroundPreviewPublication = (async () => {
				const preview = Terminal.compressTerminalOutput(createdProcess?.getOutputPreview?.() ?? "")
				if (preview === latestCompressedOutput) return
				latestCompressedOutput = preview
				await postStatus({ executionId, status: "output", output: preview })
				if (backgroundPreviewClosed) return
				await queueCommandOutputMessage(preview, true)
			})()
				.catch((error) => console.error("[ExecuteCommandTool] Could not publish background progress", error))
				.finally(() => {
					backgroundPreviewPublication = undefined
					if (backgroundPreviewDirty) observeBackgroundOutput()
				})
		}, commandOutputStreamThrottleMs)
	}
	const outputArchive = {
		archiveExecutionId: executionId,
		isClosed: () => interceptor?.isOutputClosed() ?? true,
	}
	const bindCreatedProcess = (process: AlphaTerminalProcess): void => {
		if (createdProcess) {
			if (createdProcess !== process || process.executionId !== physicalExecutionId) {
				throw new Error("Command process identity changed after its archival ownership was bound")
			}
			return
		}
		process.executionId = physicalExecutionId
		createdProcess = process
		if (process.getOutputPreview) {
			process.on("output_available", observeBackgroundOutput)
			process.once("error", stopBackgroundPreview)
			process.once("terminal_closed", stopBackgroundPreview)
			process.once("completed", stopBackgroundPreview)
		}
		onProcessCreated?.(process, outputArchive.isClosed)
		commandSessionRegistry.trackTaskOutput(task, process, physicalExecutionId, outputArchive)
	}
	const callbacks: AlphaTerminalCallbacks = {
		onProcessCreated: (process) => {
			try {
				bindCreatedProcess(process)
			} catch (error) {
				onCreationHookFailure?.(process)
				creationHookFailure = { cause: error }
				throw error
			}
		},
		onOutput: (chunk, _process, signal) => interceptor?.writeWithBackpressure(chunk, signal),
		onOutputClosed: async (process) => {
			try {
				await finalizeOutputArchive(process)
			} catch (error) {
				process.outputArchiveInterrupted = true
				process.outputArtifactId = undefined
				outputBookkeepingFailure ??= new CommandOutputBookkeepingError(error)
				rejectOnCompleted?.(outputBookkeepingFailure)
				// A reader error already owns its actionable failure and unknown
				// mutation receipt. Closing its archive must not replace that error.
				if (!terminalProcessFailure) void handleBackgroundOutputBookkeepingFailure()
				throw outputBookkeepingFailure
			} finally {
				failMissingOutputCompletion()
			}
		},
		onLine: (lines: string, process: AlphaTerminalProcess) => {
			if (runInBackground && process.getOutputPreview) return
			accumulatedOutput += lines

			// Trim accumulated output to prevent unbounded memory growth
			if (accumulatedOutput.length > maxAccumulatedOutputSize) {
				accumulatedOutput = accumulatedOutput.slice(-maxAccumulatedOutputSize)
			}

			// Continue sending compressed output to webview for UI display (unchanged behavior)
			const compressedOutput = Terminal.compressTerminalOutput(accumulatedOutput)
			latestCompressedOutput = compressedOutput
			const status: CommandExecutionStatus = { executionId, status: "output", output: compressedOutput }
			postStatus(status)
			schedulePartialCommandOutputUpdate()

			if (presentation || runInBackground || hasAskedForCommandOutput) {
				return
			}

			// Mark that we've asked to prevent multiple concurrent asks
			hasAskedForCommandOutput = true

			// The command controller owns this user interaction. Output delivery
			// must settle independently so physical completion can join its callbacks.
			void (async () => {
				try {
					const { response, text, images } = await task.ask("command_output", "")

					if (response === "messageResponse") {
						runInBackground = true
						if (text || images?.length) message = { text, images }
						process.continue()
					}
				} catch (_error) {
					// Silently handle ask errors (e.g., "Current ask promise was ignored")
				}
			})()
		},
		onCompleted: async (output: string | undefined, process: AlphaTerminalProcess) => {
			onCompletedInvoked = true
			stopBackgroundPreview()
			clearOutputDrainTimeout()
			try {
				clearTimeout(pendingCommandOutputEmitTimer)
				pendingCommandOutputEmitTimer = undefined
				if (pendingCommandOutput?.partial) pendingCommandOutput = undefined

				// Finalize interceptor and get persisted result.
				// We await finalize() to ensure the artifact file is fully flushed
				// before we advertise the artifact_id to the LLM.
				await finalizeOutputArchive(process)

				// Continue using compressed output for UI display
				result = Terminal.compressTerminalOutput(output ?? "")
				if (interceptor?.isInterrupted() || process?.outputArchiveInterrupted) {
					result += `\n${t("common:errors.command_output_archive_interrupted")}`
				}
				latestCompressedOutput = result

				const artifactNotice = process?.outputArtifactId
					? `\nArtifact ID: ${process.outputArtifactId}\n${t("tools:commandOutputSearch.readTaskArtifact")}`
					: ""
				await queueCommandOutputMessage(result + artifactNotice, false)
				completed = true
				resolveOnCompleted?.()
			} catch (error) {
				outputBookkeepingFailure = new CommandOutputBookkeepingError(error)
				rejectOnCompleted?.(outputBookkeepingFailure)
				void handleBackgroundOutputBookkeepingFailure()
			}
		},
		onShellExecutionStarted: (pid: number | undefined) => {
			scheduleAgentYield?.()
			const status: CommandExecutionStatus = {
				executionId,
				processExecutionId: physicalExecutionId,
				status: "started",
				pid,
				command,
			}
			postStatus(status)
		},
		onShellExecutionComplete: (details: ExitCodeDetails) => {
			const stoppedByUser = commandStopRequested()
			const status: CommandExecutionStatus =
				taskWasCancelled() || stoppedByUser
					? { executionId, status: "cancelled" }
					: details.signalName
						? { executionId, status: "error", error: `Command terminated by ${details.signalName}` }
						: { executionId, status: "exited", exitCode: details.exitCode }
			exitDetails = details
			// A process-level failure already persisted unknown mutation debt and owns
			// the terminal evidence. Late success callbacks may flush output, but must
			// never settle that reservation again or overwrite the failed outcome.
			if (commandMutationFailureHandling || commandTerminalOutcomeFenced) return
			if (toolCallId) task.markCommandExecutionExitObserved?.(toolCallId, physicalExecutionId)
			// Codex 8011b92b unified_exec observes exit and output closure separately.
			// The VS Code shell can exit before its stream and archive finish draining.
			if (!onCompletedInvoked && !outputDrainTimeout)
				outputDrainTimeout = setTimeout(failMissingOutputCompletion, Terminal.getShellIntegrationTimeout())
			commandMutationCompletion = observeCommandMutationFailure(
				(async () => {
					const fileChanges = await ensureMutationReceipt()
					// Output persistence is not mutation observation, but command success
					// must not be published until it has settled. A rejected output gate is
					// surfaced separately by the foreground join or background observer.
					await onCompletedPromise?.catch(() => undefined)
					if (outputBookkeepingFailure || commandMutationFailureHandling || commandTerminalOutcomeFenced)
						return
					if (toolCallId) {
						try {
							await project("evidence", () => {
								if (stoppedByUser)
									task.failCommandExecution?.(toolCallId, "cancelled", physicalExecutionId)
								else task.completeCommandExecution?.(toolCallId, details, physicalExecutionId)
							})
						} catch (error) {
							throw new CommandMutationReceiptError("complete-command-evidence", false, error)
						}
					}
					await postStatus(status)
					if (
						details.exitCode === 0 &&
						!details.signalName &&
						!stoppedByUser &&
						!taskWasCancelled() &&
						!fileChangesPublished
					) {
						fileChangesPublished = true
						await project("file-changes", async (assertOwnership) => {
							for (const change of fileChanges) {
								assertOwnership?.()
								const payload = JSON.stringify({
									tool: "appliedDiff",
									...change,
									changeStatus: "applied",
									commandExecutionId: physicalExecutionId,
								})
								if (!reserveFileChangeMessageBytes(task, fileChangeTurnKey, Buffer.byteLength(payload)))
									break
								await task
									.say("tool", payload, undefined, false, undefined, undefined, {
										isNonInteractive: true,
										turn: commandTurn,
									})
									.catch((error) =>
										console.warn(
											`[ExecuteCommandTool] Could not publish completed file change for ${redactTaskPrivatePaths(task, change.path)} (${physicalExecutionId}): ${redactTaskPrivatePaths(task, String(error)).slice(0, 256)}`,
										),
									)
								assertOwnership?.()
							}
						})
					}
				})(),
			)
			void commandMutationCompletion.catch(() => undefined)
			void handleBackgroundOutputBookkeepingFailure()
		},
	}

	if (terminalProvider === "vscode") {
		callbacks.onNoShellIntegration = async (error: string) => {
			shellIntegrationError = error
		}
	}

	if (taskWasCancelled()) return cancellationResult()
	if (shellLaunch) await assertCommandShellLaunchUnchanged(shellLaunch)
	if (taskWasCancelled()) return cancellationResult()
	const terminal = shellLaunch
		? await TerminalRegistry.getOrCreateTerminal(workingDir, task.taskId, terminalProvider, shellLaunch)
		: await TerminalRegistry.getOrCreateTerminal(workingDir, task.taskId, terminalProvider)
	const releaseTerminalReservation = () => TerminalRegistry.releaseTerminalReservation(terminal, task.taskId)
	if (taskWasCancelled()) {
		releaseTerminalReservation()
		return cancellationResult()
	}

	if (terminal instanceof Terminal) {
		try {
			terminal.terminal.show(true)

			// Update the working directory in case the terminal we asked for has
			// a different working directory so that the model will know where the
			// command actually executed.
			workingDir = terminal.getCurrentWorkingDirectory()
		} catch (error) {
			releaseTerminalReservation()
			throw error
		}
	}

	if (trackWorkspaceMutation) {
		try {
			mutationBaseline = await captureWorkspaceMutationState(task.cwd)
			try {
				diffBaseline = await captureWorkspaceMutationDiffBaseline(task.cwd, mutationBaseline)
			} catch {
				// Presentation evidence is optional; the mutation receipt remains authoritative.
			}
		} catch {
			workspaceObservationIncomplete = true
		}
	}
	let admissionFailure: { error: unknown; cancelled: boolean } | undefined
	try {
		if (taskWasCancelled()) {
			releaseTerminalReservation()
			return cancellationResult()
		}
		if (trackWorkspaceMutation) {
			const owner = provider
			if (!owner) throw new Error("Primary mutation ledger is unavailable")
			await owner.reservePrimaryMutation(task, physicalExecutionId)
			mutationReservationAcquired = true
		}
		if (toolCallId)
			await task.admitCommandExecution?.(
				toolCallId,
				physicalExecutionId,
				command,
				workingDir,
				verificationChangeSetIds,
			)
		if (taskWasCancelled()) {
			admissionFailure = {
				error: new CommandExecutionLifecycleError(
					"launch-command",
					new Error("Command admission was cancelled"),
				),
				cancelled: true,
			}
		}
	} catch (error) {
		admissionFailure = { error, cancelled: taskWasCancelled() }
	}
	if (admissionFailure) {
		releaseTerminalReservation()
		await releaseMutationReservationBeforeLaunch(admissionFailure.error)
		if (admissionFailure.cancelled) return cancellationResult()
		throw new CommandExecutionLifecycleError("admit-command", admissionFailure.error)
	}
	if (taskWasCancelled()) {
		releaseTerminalReservation()
		await releaseMutationReservationBeforeLaunch(new Error("Command admission was cancelled"))
		return cancellationResult()
	}
	try {
		if (shellLaunch) await assertCommandShellLaunchUnchanged(shellLaunch)
		await beforeLaunch?.()
	} catch (error) {
		stopBackgroundPreview()
		releaseTerminalReservation()
		await releaseMutationReservationBeforeLaunch(error)
		if (taskWasCancelled()) return cancellationResult()
		if (error instanceof ToolReadDeniedError) {
			rejectBeforeLaunch("policy_denied", workingDir)
			if (toolCallId)
				await project("evidence", () => {
					task.failCommandExecution?.(toolCallId, "denied", physicalExecutionId)
				})
			throw error
		}
		throw new CommandExecutionLifecycleError("admit-command", error)
	}
	if (taskWasCancelled()) {
		releaseTerminalReservation()
		await releaseMutationReservationBeforeLaunch(new Error("Command launch was cancelled"))
		return cancellationResult()
	}
	let process: ReturnType<AlphaTerminal["runCommand"]>
	try {
		onExecutionState?.("unknown")
		process = terminal.runCommand(command, callbacks, directCommand)
		// Canonical adapters already bound ownership before launch. Retain the
		// same binding for older adapters/fixtures that omit the creation hook.
		bindCreatedProcess(process)
		// A valid resumable process survives request steering. Prepared reads keep
		// their separate disposal owner until the scheduler commits presentation.
		stepOwnsLaunch = false
		onExecutionState?.("yes")
	} catch (error) {
		stopBackgroundPreview()
		releaseTerminalReservation()
		let launchCause = error
		// A canonical creation-hook throw precedes spawn. Its adapter already owns
		// finalization; join that exact archive without assimilating the process.
		if (createdProcess?.waitForOutputFinalization) {
			const [archive] = await Promise.allSettled([createdProcess.waitForOutputFinalization()])
			if (archive.status === "rejected")
				launchCause = new AggregateError(
					[error, archive.reason],
					"Command creation and archive closure failed",
					{ cause: error },
				)
		}
		const launchError = new CommandExecutionLifecycleError("launch-command", launchCause)
		// Only the canonical pre-spawn hook proves non-submission. A failure
		// from runCommand itself or the post-return binding still needs reconciliation.
		if (creationHookFailure && Object.is(error, creationHookFailure.cause)) {
			onExecutionState?.("no")
			await releaseMutationReservationBeforeLaunch(launchError)
		}
		if (mutationReservationAcquired) {
			const receiptError = new CommandMutationReceiptError("launch-outcome-unknown", true, launchError)
			const { recoveryError } = await handleCommandMutationFailure(receiptError)
			if (recoveryError) {
				throw new AggregateError(
					[launchError, recoveryError],
					"Command launch failed and unresolved mutation debt could not be persisted",
				)
			}
		} else if (toolCallId) {
			await project("evidence", () => {
				task.failCommandExecution?.(toolCallId, "failed", physicalExecutionId)
			})
		}
		throw launchError
	}
	task.terminalProcess = process
	const settleUnreportedProcessOutcome = async (error: CommandExecutionLifecycleError): Promise<void> => {
		// Before settlement, a process waiting for the shell can still submit the command.
		if (process.isSettled === true && process.hasSubmittedCommand === false) {
			commandTerminalOutcomeFenced = true
			onExecutionState?.("no")
			await releaseMutationReservationBeforeLaunch(error)
		} else if (mutationReservationAcquired) {
			const receiptError = new CommandMutationReceiptError("process-outcome-unknown", true, error)
			const { recoveryError } = await handleCommandMutationFailure(receiptError)
			if (recoveryError) throw recoveryError
		}
	}
	const onTerminalProcessError = (error: Error) => {
		if (commandTerminalOutcomeFenced) return
		commandTerminalOutcomeFenced = true
		const processError = new CommandExecutionLifecycleError("await-command-process", error)
		terminalProcessFailure = processError
		if (!onCompletedInvoked) {
			// Process disposal owns this failure. Settle the output join now so the
			// drain deadline cannot finalize the same command a second time.
			clearOutputDrainTimeout()
			outputBookkeepingFailure ??= new CommandOutputBookkeepingError(error)
			rejectOnCompleted?.(outputBookkeepingFailure)
		}
		terminalProcessFailureHandling = (async () => {
			// A yielded command no longer has a foreground promise to report failure.
			if (!exitDetails) await settleUnreportedProcessOutcome(processError)
			if (!commandMutationFailureHandling) {
				await project("failure", () => {
					if (toolCallId)
						task.failCommandExecution?.(
							toolCallId,
							commandStopRequested() ? "cancelled" : "failed",
							physicalExecutionId,
						)
					markCommandTurnFailed(
						task,
						commandTurn,
						exitDetails && backgroundResultReturned
							? t("common:errors.command_output_bookkeeping_incomplete")
							: undefined,
					)
				})
			}
		})()
		void terminalProcessFailureHandling.catch((failure) =>
			console.error("[ExecuteCommandTool] Failed to preserve terminal process failure", failure),
		)
	}
	process.once("error", onTerminalProcessError)
	process.once("completed", () => {
		// The process is thenable; returning it makes the completion barrier wait on itself.
		process.removeListener("error", onTerminalProcessError)
	})

	// Dual-timeout logic:
	// - Agent timeout: transitions the command to background (continues running).
	// - User timeout: remains a hard process-lifetime ceiling and aborts the
	//   registry-owned process even if the agent timeout returned first.
	let agentTimeoutId: NodeJS.Timeout | undefined
	let yieldToSession: (() => void) | undefined
	let userTimeoutId: NodeJS.Timeout | undefined
	let isUserTimedOut = false
	let userTimeoutFinalization: Promise<void> | undefined
	const hasLiveCommand = () =>
		!completed &&
		!exitDetails &&
		!process.isSettled &&
		!commandTerminalOutcomeFenced &&
		terminal.taskId === task.taskId &&
		terminal.process === process &&
		terminal.running
	const clearUserTimeout = () => {
		clearTimeout(userTimeoutId)
		process.removeListener("shell_execution_complete", clearUserTimeout)
		process.removeListener("terminal_closed", clearUserTimeout)
		process.removeListener("completed", clearUserTimeoutIfInactive)
		process.removeListener("error", clearUserTimeoutIfInactive)
	}
	const clearUserTimeoutIfInactive = () => {
		if (terminal.process !== process || !terminal.running) clearUserTimeout()
	}
	const finalizeUserTimeout = (): Promise<void> => {
		if (userTimeoutFinalization) return userTimeoutFinalization
		// This owner outlives the foreground race. The agent may already have
		// received a background session when the process-lifetime timeout fires.
		userTimeoutFinalization = (async () => {
			let stopTimer: ReturnType<typeof setTimeout> | undefined
			let acknowledgeExit!: () => void
			const physicalExit = new Promise<void>((resolve) => (acknowledgeExit = resolve))
			// Physical acknowledgement must survive a later presentation observer throwing.
			process.prependOnceListener("shell_execution_complete", acknowledgeExit)
			process.prependOnceListener("terminal_closed", acknowledgeExit)
			if (exitDetails) acknowledgeExit()
			try {
				const stop = exitDetails
					? Promise.resolve()
					: Promise.resolve().then(() => (process.terminate ? process.terminate() : process.abort()))
				await Promise.race([
					Promise.all([stop, physicalExit]),
					new Promise<never>((_, reject) => {
						stopTimer = setTimeout(
							() => reject(new Error("Timed out confirming command termination after its user deadline")),
							11_000,
						)
					}),
				])
			} catch (error) {
				const cleanupError = new CommandExecutionLifecycleError(
					"await-command-process",
					new Error(
						`Command exceeded its timeout and process cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					),
				)
				try {
					await settleUnreportedProcessOutcome(cleanupError)
				} catch (receiptError) {
					throw new AggregateError(
						[cleanupError, receiptError],
						"Timed-out command cleanup and mutation receipt settlement failed",
					)
				}
				throw cleanupError
			} finally {
				clearTimeout(stopTimer)
				process.removeListener("shell_execution_complete", acknowledgeExit)
				process.removeListener("terminal_closed", acknowledgeExit)
			}

			if (!mutationReservationAcquired) return
			const timeoutError = new CommandExecutionLifecycleError(
				"await-command-process",
				new Error(`Command execution timed out after ${commandExecutionTimeout}ms`),
			)
			try {
				if (exitDetails) {
					// The exit callback is fenced and the timeout owns the receipt.
					await ensureMutationReceipt()
				} else {
					await settleUnreportedProcessOutcome(timeoutError)
				}
			} catch (receiptError) {
				throw new AggregateError(
					[timeoutError, receiptError],
					"Timed-out command mutation receipt could not be finalized",
				)
			}
		})()
		// A yielded command has no foreground caller left to observe rejection.
		void userTimeoutFinalization.catch((error) => console.error("Timed-out command finalization failed:", error))
		return userTimeoutFinalization
	}

	try {
		const racers: Promise<void>[] = [process, failedOutputDrain]

		// Like Codex unified_exec (process_manager.rs, 2026-11-21), start the
		// output collection budget with a live process. Shell startup retains
		// its own deadline and can still produce a confirmed prelaunch failure.
		racers.push(
			new Promise<void>((resolve) => {
				yieldToSession = () => {
					if (!hasLiveCommand()) return
					runInBackground = true
					process.continue()
					if (!presentation) task.supersedePendingAsk()
					resolve()
				}
				process.once("leader_exited_with_open_output", yieldToSession)
				if (process.pendingOutputLeaderExit) yieldToSession()
				if (agentTimeout > 0) {
					scheduleAgentYield = () => {
						if (agentTimeoutId || !hasLiveCommand()) return
						agentTimeoutId = setTimeout(yieldToSession!, agentTimeout)
					}
					// Execa can report startup synchronously inside runCommand.
					scheduleAgentYield()
				}
			}),
		)

		// User timeout: abort the command (existing behavior)
		if (commandExecutionTimeout > 0 && !exitDetails) {
			// This ceiling owns the physical process. Output draining has its own
			// bound once the shell has exited.
			process.once("shell_execution_complete", clearUserTimeout)
			process.once("terminal_closed", clearUserTimeout)
			racers.push(
				new Promise<void>((_, reject) => {
					userTimeoutId = setTimeout(() => {
						clearUserTimeout()
						isUserTimedOut = true
						// The timeout now owns the terminal outcome. A callback emitted by
						// process cleanup may still flush output, but it must not settle the
						// reservation or publish success independently of the timeout path.
						commandTerminalOutcomeFenced = true
						const finalization = finalizeUserTimeout()
						try {
							void project("evidence", () => {
								if (toolCallId)
									task.failCommandExecution?.(toolCallId, "timed_out", physicalExecutionId)
							})
							const status: CommandExecutionStatus = { executionId, status: "timeout" }
							postStatus(status)
						} catch (error) {
							console.error("Failed to project a command timeout:", error)
						}
						if (runInBackground) {
							void project("failure", async (assertOwnership) => {
								assertOwnership?.()
								markCommandTurnFailed(task, commandTurn)
								await task.say(
									"error",
									t("common:errors:command_timeout", { seconds: commandExecutionTimeoutSeconds }),
									undefined,
									undefined,
									undefined,
									undefined,
									{ turn: commandTurn },
								)
								assertOwnership?.()
							}).catch((error) => console.error("Failed to report a background command timeout:", error))
						}
						void finalization.then(
							() => reject(new Error(`Command execution timed out after ${commandExecutionTimeout}ms`)),
							(error) => reject(error),
						)
					}, commandExecutionTimeout)
				}),
			)
		}

		await Promise.race(racers)
		if (
			toolCallId &&
			!isUserTimedOut &&
			!shellIntegrationError &&
			!terminalProcessFailure &&
			(message || hasLiveCommand())
		) {
			// Evidence publication can yield to shell exit. Observe that exit and
			// join its receipts before allocating or advertising a live session.
			await project("evidence", () => {
				task.markCommandExecutionBackgrounded?.(toolCallId, physicalExecutionId)
			})
		}
		// Abort cleanup can resolve the process promise before the timeout racer's
		// rejection microtask. The timer has already claimed terminal ownership, so
		// do not let that cleanup ordering turn a timed-out command into success.
		if (isUserTimedOut) {
			throw new Error(`Command execution timed out after ${commandExecutionTimeout}ms`)
		}
	} catch (error) {
		if (isUserTimedOut) {
			await finalizeUserTimeout()
			await project("failure", async (assertOwnership) => {
				assertOwnership?.()
				await task.say(
					"error",
					t("common:errors:command_timeout", { seconds: commandExecutionTimeoutSeconds }),
					undefined,
					undefined,
					undefined,
					undefined,
					{ turn: commandTurn },
				)
				assertOwnership?.()
				markCommandTurnFailed(task, commandTurn)
			})
			if (task.terminalProcess === process) task.terminalProcess = undefined

			return [
				false,
				`The command was terminated after exceeding a user-configured ${commandExecutionTimeoutSeconds}s timeout. Do not try to re-run the command.`,
			]
		}

		const processError = new CommandExecutionLifecycleError("await-command-process", error)
		const failures: unknown[] = [processError]
		const processOutcome =
			terminalProcessFailureHandling ?? (exitDetails ? undefined : settleUnreportedProcessOutcome(processError))
		if (processOutcome) {
			const [failureHandling] = await Promise.allSettled([processOutcome])
			if (failureHandling.status === "rejected") failures.push(failureHandling.reason)
		}
		if (exitDetails) {
			const receiptResult = await Promise.allSettled([commandMutationCompletion])
			if (receiptResult[0].status === "rejected") failures.push(receiptResult[0].reason)
		}
		if (onCompletedInvoked && onCompletedPromise) {
			const outputResult = await Promise.allSettled([onCompletedPromise])
			if (outputResult[0].status === "rejected") failures.push(outputResult[0].reason)
		}
		if (toolCallId && !terminalProcessFailureHandling && !commandMutationFailureHandling)
			await project("evidence", () => {
				task.failCommandExecution?.(toolCallId, "failed", physicalExecutionId)
			})
		if (failures.length > 1) {
			throw new AggregateError(
				failures,
				`Command process and completion bookkeeping failed: ${processError.message}`,
			)
		}
		throw processError
	} finally {
		scheduleAgentYield = undefined
		if (yieldToSession) process.removeListener("leader_exited_with_open_output", yieldToSession)
		clearTimeout(agentTimeoutId)
		const keepUserTimeout =
			commandExecutionTimeout > 0 &&
			!isUserTimedOut &&
			!exitDetails &&
			((runInBackground && !completed && process.isSettled !== true) ||
				(terminal.taskId === task.taskId && terminal.process === process && terminal.running))
		if (keepUserTimeout) {
			// Reader completion/error does not prove physical exit. Keep the hard
			// ceiling on that original command until its shell exits or closes.
			process.on("completed", clearUserTimeoutIfInactive)
			process.on("error", clearUserTimeoutIfInactive)
		} else {
			clearUserTimeout()
		}
		clearTimeout(pendingCommandOutputEmitTimer)
		if (task.terminalProcess === process) task.terminalProcess = undefined
	}

	if (shellIntegrationError) {
		const commandNotSubmitted = process.hasSubmittedCommand === false && exitDetails === undefined
		const outcomeKnown = commandNotSubmitted || exitDetails !== undefined
		const shellError = new ShellIntegrationError(shellIntegrationError, commandNotSubmitted, outcomeKnown)
		const completions: Promise<unknown>[] = []
		if (commandNotSubmitted) {
			onExecutionState?.("no")
			completions.push(releaseMutationReservationBeforeLaunch(shellError))
		} else if (!outcomeKnown && mutationReservationAcquired) {
			const receiptError = new CommandMutationReceiptError("process-outcome-unknown", true, shellError)
			completions.push(
				handleCommandMutationFailure(receiptError).then(({ recoveryError }) => {
					if (recoveryError) throw recoveryError
				}),
			)
		} else {
			completions.push(ensureMutationReceipt())
		}
		if (onCompletedInvoked && onCompletedPromise) completions.push(onCompletedPromise)
		const completionResults = await Promise.allSettled(completions)
		if (toolCallId)
			await project("evidence", () => {
				task.failCommandExecution?.(toolCallId, "failed", physicalExecutionId)
			})
		const failures = completionResults.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
		if (failures.length > 0) {
			throw new AggregateError(
				[shellError, ...failures],
				"Shell integration and command completion bookkeeping failed",
			)
		}
		throw shellError
	}

	if (terminalProcessFailure) {
		await terminalProcessFailureHandling
		throw terminalProcessFailure
	}

	// Wait for onCompleted callback to finish if shell execution completed.
	// This ensures persistedResult is set before we try to use it, fixing the race
	// condition where exitDetails is set (sync) before the async onCompleted finishes.
	if (exitDetails && onCompletedPromise) {
		const [outputResult, mutationResult] = await Promise.allSettled([onCompletedPromise, commandMutationCompletion])
		const failures = [mutationResult, outputResult].flatMap((settled) =>
			settled.status === "rejected" ? [settled.reason] : [],
		)
		if (failures.length === 1) throw failures[0]
		if (failures.length > 1) {
			throw new AggregateError(failures, "Command mutation and output bookkeeping failed")
		}
	}

	if (commandStopRequested()) return [false, "Command was stopped by the user."]

	const sessionId = hasLiveCommand() ? commandSessionRegistry.register(task, process) : undefined
	const leaderExit = sessionId !== undefined ? process.pendingOutputLeaderExit : undefined
	// Codex 8011b92b unified_exec snapshots buffered output at yield. Snapshot
	// Alpha's received output without waiting for UI delivery or consuming a receipt.
	const runningOutput = sessionId !== undefined ? process.getOutputPreview?.() : undefined
	const displayOutput =
		result || (runningOutput && Terminal.compressTerminalOutput(runningOutput)) || latestCompressedOutput
	if (!completed && !exitDetails) {
		backgroundResultReturned = true
		void handleBackgroundOutputBookkeepingFailure()
	}
	onCommandResult?.({
		wall_time_seconds: Math.max(0, (performance.now() - commandStartedAt) / 1000),
		output: redactTaskPrivatePaths(task, persistedResult?.truncated ? persistedResult.preview : displayOutput),
		...(typeof exitDetails?.exitCode === "number" ? { exit_code: exitDetails.exitCode } : {}),
		...(sessionId !== undefined ? { session_id: sessionId } : {}),
		...(leaderExit ? { leader_exit: leaderExit } : {}),
		...(persistedResult?.truncated && persistedResult.artifactPath
			? { artifact_id: path.basename(persistedResult.artifactPath) }
			: {}),
	})

	if (message) {
		const { text, images } = message
		await task.say("user_feedback", text, images)

		return [
			true,
			formatResponse.toolResult(
				redactTaskPrivatePaths(
					task,
					[
						leaderExit && sessionId !== undefined
							? formatPendingCommandOutput(leaderExit, sessionId)
							: `Command is still running in terminal from '${terminal.getCurrentWorkingDirectory().toPosix()}'. execution_id: ${physicalExecutionId}.${sessionId === undefined ? "" : ` session_id: ${sessionId}. Use write_stdin to wait for output or send input.`}`,
						displayOutput.length > 0 ? `Here's the output so far:\n${displayOutput}\n` : "\n",
						`<user_message>\n${text}\n</user_message>`,
					].join("\n"),
				),
				images,
			),
		]
	} else if (completed || exitDetails) {
		const currentWorkingDir = terminal.getCurrentWorkingDirectory().toPosix()
		const displayWorkingDir = isManagedWorker ? "." : currentWorkingDir
		const observationNote = workspaceObservationIncomplete
			? "\nWorkspace diff observation was incomplete; this result reports the process outcome, not a complete inventory of changed files."
			: ""

		// Use persisted output format when output was truncated and spilled to disk
		if (persistedResult?.truncated) {
			return [
				false,
				redactTaskPrivatePaths(
					task,
					formatPersistedOutput(persistedResult, exitDetails, displayWorkingDir) + observationNote,
				),
			]
		}

		// Use inline format for small outputs (original behavior with exit status)
		let exitStatus: string = ""

		if (exitDetails !== undefined) {
			if (exitDetails.signalName) {
				exitStatus = `Process terminated by signal ${exitDetails.signalName}`

				if (exitDetails.coreDumpPossible) {
					exitStatus += " - core dump possible"
				}
			} else if (exitDetails.exitCode === undefined) {
				result += "<VSCE exit code is undefined: terminal output and command execution status is unknown.>"
				exitStatus = `Exit code: <undefined, notify user>`
			} else {
				if (exitDetails.exitCode !== 0) {
					exitStatus += "Command execution was not successful, inspect the cause and adjust as needed.\n"
				}

				exitStatus += `Exit code: ${exitDetails.exitCode}`
			}
		} else {
			result += "<VSCE exitDetails == undefined: terminal output and command execution status is unknown.>"
			exitStatus = `Exit code: <undefined, notify user>`
		}

		return [
			false,
			redactTaskPrivatePaths(
				task,
				`Command executed in terminal within working directory '${displayWorkingDir}'. ${exitStatus}${observationNote}\nOutput:\n${result}`,
			),
		]
	} else {
		return [
			false,
			redactTaskPrivatePaths(
				task,
				[
					leaderExit && sessionId !== undefined
						? formatPendingCommandOutput(leaderExit, sessionId)
						: `Command is still running in terminal ${workingDir ? ` from '${isManagedWorker ? "." : workingDir.toPosix()}'` : ""}. execution_id: ${physicalExecutionId}.${sessionId === undefined ? "" : ` session_id: ${sessionId}. Use write_stdin to wait for output or send input.`}`,
					displayOutput.length > 0 ? `Here's the output so far:\n${displayOutput}\n` : "\n",
					"You will be updated on the terminal status and new output in the future.",
				].join("\n"),
			),
		]
	}
}

/**
 * Format exit status from ExitCodeDetails
 */
function formatExitStatus(exitDetails: ExitCodeDetails | undefined): string {
	if (exitDetails === undefined) {
		return "Exit code: <undefined, notify user>"
	}

	if (exitDetails.signalName) {
		let status = `Process terminated by signal ${exitDetails.signalName}`
		if (exitDetails.coreDumpPossible) {
			status += " - core dump possible"
		}
		return status
	}

	if (exitDetails.exitCode === undefined) {
		return "Exit code: <undefined, notify user>"
	}

	let status = ""
	if (exitDetails.exitCode !== 0) {
		status += "Command execution was not successful, inspect the cause and adjust as needed.\n"
	}
	status += `Exit code: ${exitDetails.exitCode}`
	return status
}

/**
 * Format persisted output result for tool response when output was truncated
 */
function formatPersistedOutput(
	result: PersistedCommandOutput,
	exitDetails: ExitCodeDetails | undefined,
	workingDir: string,
): string {
	const exitStatus = formatExitStatus(exitDetails)
	const sizeStr = formatBytes(result.totalBytes)
	const artifactId = result.artifactPath ? path.basename(result.artifactPath) : ""

	return [
		`Command executed in '${workingDir}'. ${exitStatus}`,
		"",
		`Output (${sizeStr}) persisted. Artifact ID: ${artifactId}`,
		"",
		"Preview:",
		result.preview,
		"",
		t("tools:commandOutputSearch.readTaskArtifact"),
	].join("\n")
}

/**
 * Format bytes to human-readable string
 */
function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

export const executeCommandTool = new ExecuteCommandTool()
