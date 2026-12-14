import type { InternalTaskEnvelope } from "./InternalTaskEnvelope"
import type {
	SubagentChangeSetState,
	SubagentRunState,
	SubagentStopReason,
	SubagentVerification,
} from "@alpha-code/types"

export type InternalTaskStatus =
	| "completed"
	| "blocked"
	| "failed"
	| "denied"
	| "cancelled"
	| "timed_out"
	| "interrupted"
export interface InternalTaskResult {
	taskId: string
	status: InternalTaskStatus
	summary: string
	evidence: Array<{ kind: string; reference: string; outcome?: string }>
	changedFiles: string[]
	verification: Array<{ command?: string; status: string; exitCode?: number }>
	displayVerification?: SubagentVerification[]
	changeSet?: SubagentChangeSetState
	remainingRisks: string[]
	usage: SubagentRunState["usage"]
	modelRouteId: string
	requiresParentVerification: boolean
	/** Stable terminal cause, independent of presentation status. */
	stopReason?: SubagentStopReason
}
export type InternalTaskRunner = (
	envelope: InternalTaskEnvelope,
	signal: AbortSignal,
	acceptCompletion: () => void,
) => Promise<Omit<InternalTaskResult, "modelRouteId" | "requiresParentVerification">>

export type InternalTaskCancellationKind =
	| "parent_cancelled"
	| "ancestor_cancelled"
	| "user_cancelled"
	| "timed_out"
	| "interrupted"
	| "input_token_limit"
	| "output_token_limit"
	| "root_token_budget"
	| "root_cost_budget"

/** Typed abort reason shared with runners while retaining a useful Error message for logs and transcripts. */
export class InternalTaskCancellationError extends Error {
	constructor(
		readonly kind: InternalTaskCancellationKind,
		message: string,
	) {
		super(message)
		this.name = "InternalTaskCancellationError"
	}
}

/** Shutdown interrupts every active turn in the tree, including turns owned by a nested parent. */
export class HostShutdownInterruption extends InternalTaskCancellationError {
	readonly lifecycleReason = "host_shutdown"

	constructor() {
		super("interrupted", "Extension host shut down")
	}
}

/** A runner failed before it created an addressable child task or durable history entry. */
export class InternalTaskNeverLaunchedError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = "InternalTaskNeverLaunchedError"
	}
}

const cancellationMessage = (reason: unknown, fallback: string): string => {
	if (reason instanceof Error && reason.message.trim()) return reason.message
	if (typeof reason === "string" && reason.trim()) return reason
	return fallback
}

export class BoundedDelegationManager {
	private readonly activeByRoot = new Map<string, number>()
	private readonly pending: Array<{
		rootKey: string
		maxConcurrency: number
		wake: () => void
	}> = []
	private readonly activeRuns = new Map<string, { controller: AbortController; completionAccepted: boolean }>()
	private readonly completions = new Map<string, Promise<InternalTaskResult>>()
	constructor(
		private readonly runner: InternalTaskRunner,
		private readonly maxConcurrency: number | ((envelope: InternalTaskEnvelope) => number) = 2,
	) {
		if (typeof maxConcurrency === "number" && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)) {
			throw new Error("Internal task concurrency must be a positive integer")
		}
	}

	cancel(
		taskId: string,
		reason: string | Error = "Internal task cancelled by user",
		stopReason: Exclude<
			SubagentStopReason,
			| "completed"
			| "failed"
			| "timeout"
			| "authority_denied"
			| "depth_limit"
			| "orphaned"
			| "recovery_failed"
			| "never_launched"
		> = "cancelled",
	): boolean {
		const kind: InternalTaskCancellationKind = stopReason === "cancelled" ? "user_cancelled" : stopReason
		return this.abortRun(taskId, kind, reason)
	}

	interrupt(taskId: string, reason: string | Error = "Internal task interrupted by parent"): boolean {
		return this.abortRun(taskId, "interrupted", reason)
	}

	private abortRun(taskId: string, kind: InternalTaskCancellationKind, reason: string | Error): boolean {
		const run = this.activeRuns.get(taskId)
		if (!run || run.controller.signal.aborted || run.completionAccepted) return false

		run.controller.abort(
			new InternalTaskCancellationError(kind, cancellationMessage(reason, "Internal task cancelled by user")),
		)
		return true
	}

	async run(
		envelope: InternalTaskEnvelope,
		parentSignal?: AbortSignal,
		onStarted?: () => void,
		onRegistered?: (signal: AbortSignal) => void,
	): Promise<InternalTaskResult> {
		if (this.activeRuns.has(envelope.id)) throw new Error(`Internal task is already running: ${envelope.id}`)
		const completion = this.execute(envelope, parentSignal, onStarted, onRegistered)
		this.completions.set(envelope.id, completion)
		try {
			return await completion
		} finally {
			if (this.completions.get(envelope.id) === completion) this.completions.delete(envelope.id)
		}
	}

	/** Join owned execution and cleanup for either blocking or asynchronous callers. */
	waitForResult(taskId: string): Promise<InternalTaskResult> | undefined {
		return this.completions.get(taskId)
	}

	private async execute(
		envelope: InternalTaskEnvelope,
		parentSignal?: AbortSignal,
		onStarted?: () => void,
		onRegistered?: (signal: AbortSignal) => void,
	): Promise<InternalTaskResult> {
		const rootKey = envelope.rootTaskId ?? envelope.parentTaskId
		const controller = new AbortController()
		const run = { controller, completionAccepted: false }
		this.activeRuns.set(envelope.id, run)
		const cancelFromParent = () => {
			// Codex 15ceac7a derives the outcome from TurnComplete. Alpha may still
			// be committing that outcome to child history and the parent mailbox.
			if (run.completionAccepted) return
			if (parentSignal?.reason instanceof HostShutdownInterruption) {
				controller.abort(parentSignal.reason)
				return
			}
			controller.abort(
				new InternalTaskCancellationError(
					"parent_cancelled",
					cancellationMessage(parentSignal?.reason, "Parent task cancelled"),
				),
			)
		}
		let parentListenerAttached = false
		if (parentSignal?.aborted) {
			cancelFromParent()
		} else if (parentSignal) {
			parentSignal.addEventListener("abort", cancelFromParent, { once: true })
			parentListenerAttached = true
		}

		let acquired = false
		const started = Date.now()
		try {
			// Observers capture the same signal for pre-aborted, queued, and running work.
			onRegistered?.(controller.signal)
			controller.signal.throwIfAborted()
			// Capture admission policy once. Cleanup for another run must not invoke
			// a caller's resolver again or replace a queued run's frozen limit.
			await this.acquire(rootKey, this.getMaxConcurrency(envelope), controller.signal)
			acquired = true
			controller.signal.throwIfAborted()
			onStarted?.()
			// A lifecycle observer may synchronously cancel the run in response to
			// the started notification. Do not invoke the child runner in that case.
			controller.signal.throwIfAborted()
			const result = await this.runner(envelope, controller.signal, () => {
				run.completionAccepted = true
			})
			if (result.taskId !== envelope.id) {
				throw new Error(`Sub-agent runner returned task ${result.taskId} for handle ${envelope.id}`)
			}
			const cancelled = controller.signal.aborted
			return {
				...result,
				// Cancellation is a requested cause, not proof that owned cleanup succeeded.
				status:
					cancelled && result.status !== "failed"
						? this.getCancellationStatus(controller.signal)
						: result.status,
				stopReason: cancelled
					? this.getCancellationStopReason(controller.signal)
					: (result.stopReason ?? this.getDefaultStopReason(result.status)),
				usage: { ...result.usage, durationMs: result.usage.durationMs || Date.now() - started },
				modelRouteId: envelope.modelRoute.id,
				requiresParentVerification: result.changedFiles.length > 0,
			}
		} catch (error) {
			const neverLaunched = error instanceof InternalTaskNeverLaunchedError
			const cause = neverLaunched ? error.cause : error
			const cancellationError =
				cause === controller.signal.reason ||
				cause instanceof InternalTaskCancellationError ||
				(cause instanceof Error && cause.name === "AbortError")
			const status =
				controller.signal.aborted && cancellationError
					? this.getCancellationStatus(controller.signal)
					: "failed"
			return {
				taskId: envelope.id,
				status,
				summary: error instanceof Error ? error.message : String(error),
				evidence: [],
				changedFiles: [],
				verification: [],
				remainingRisks: ["Child task did not complete successfully"],
				usage: { durationMs: Date.now() - started },
				modelRouteId: envelope.modelRoute.id,
				requiresParentVerification: false,
				stopReason: neverLaunched
					? "never_launched"
					: controller.signal.aborted
						? this.getCancellationStopReason(controller.signal)
						: "failed",
			}
		} finally {
			if (parentListenerAttached) parentSignal?.removeEventListener("abort", cancelFromParent)
			if (acquired) this.release(rootKey)
			if (this.activeRuns.get(envelope.id) === run) this.activeRuns.delete(envelope.id)
		}
	}
	async runBatch(envelopes: InternalTaskEnvelope[], parentSignal?: AbortSignal): Promise<InternalTaskResult[]> {
		const ids = new Set(envelopes.map((item) => item.id))
		if (ids.size !== envelopes.length) throw new Error("Duplicate child task ID in delegation batch")
		for (const item of envelopes) {
			if (this.activeRuns.has(item.id)) throw new Error(`Internal task is already running: ${item.id}`)
		}
		const remaining = new Map(envelopes.map((item) => [item.id, item]))
		for (const item of envelopes)
			for (const dependency of item.dependencies)
				if (!ids.has(dependency)) throw new Error(`Unknown child dependency: ${dependency}`)
		// Validate the entire graph before any runner can create side effects.
		const batches: InternalTaskEnvelope[][] = []
		while (remaining.size) {
			const ready = [...remaining.values()]
				.filter((item) => item.dependencies.every((id) => !remaining.has(id)))
				.sort((a, b) => a.id.localeCompare(b.id))
			if (!ready.length) throw new Error("Cyclic child dependencies")
			batches.push(ready)
			for (const item of ready) remaining.delete(item.id)
		}
		const results = new Map<string, InternalTaskResult>()
		for (const ready of batches) {
			// Other submissions may have claimed a later stage while its dependencies ran.
			for (const item of ready) {
				if (this.activeRuns.has(item.id)) throw new Error(`Internal task is already running: ${item.id}`)
			}
			for (const result of await Promise.all(ready.map((item) => this.run(item, parentSignal)))) {
				results.set(result.taskId, result)
			}
		}
		return envelopes.map((item) => results.get(item.id)!)
	}
	private async acquire(rootKey: string, maxConcurrency: number, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted()
		if (this.getActive(rootKey) < maxConcurrency) {
			this.activeByRoot.set(rootKey, this.getActive(rootKey) + 1)
			return
		}
		await new Promise<void>((resolve, reject) => {
			const wake = () => {
				signal.removeEventListener("abort", cancel)
				this.activeByRoot.set(rootKey, this.getActive(rootKey) + 1)
				resolve()
			}
			const cancel = () => {
				const i = this.pending.findIndex((entry) => entry.wake === wake)
				if (i >= 0) this.pending.splice(i, 1)
				reject(signal.reason)
			}
			this.pending.push({ rootKey, maxConcurrency, wake })
			signal.addEventListener("abort", cancel, { once: true })
		})
	}
	private release(rootKey: string): void {
		const active = Math.max(0, this.getActive(rootKey) - 1)
		if (active === 0) this.activeByRoot.delete(rootKey)
		else this.activeByRoot.set(rootKey, active)

		const nextIndex = this.pending.findIndex(
			(entry) => entry.rootKey === rootKey && this.getActive(rootKey) < entry.maxConcurrency,
		)
		if (nextIndex >= 0) this.pending.splice(nextIndex, 1)[0].wake()
	}

	private getActive(rootKey: string): number {
		return this.activeByRoot.get(rootKey) ?? 0
	}

	private getMaxConcurrency(envelope: InternalTaskEnvelope): number {
		const value = typeof this.maxConcurrency === "function" ? this.maxConcurrency(envelope) : this.maxConcurrency
		if (!Number.isInteger(value) || value < 1) {
			throw new Error("Internal task concurrency must be a positive integer")
		}
		return value
	}

	private getCancellationStatus(signal: AbortSignal): "cancelled" | "timed_out" | "interrupted" {
		if (!(signal.reason instanceof InternalTaskCancellationError)) return "cancelled"
		if (signal.reason.kind === "timed_out") return "timed_out"
		if (signal.reason.kind === "interrupted") return "interrupted"
		return "cancelled"
	}

	private getCancellationStopReason(signal: AbortSignal): SubagentStopReason {
		if (!(signal.reason instanceof InternalTaskCancellationError)) return "cancelled"
		switch (signal.reason.kind) {
			case "user_cancelled":
				return "cancelled"
			case "timed_out":
				return "timeout"
			default:
				return signal.reason.kind
		}
	}

	private getDefaultStopReason(status: InternalTaskStatus): SubagentStopReason {
		if (status === "completed" || status === "blocked") return "completed"
		if (status === "cancelled") return "cancelled"
		if (status === "denied") return "authority_denied"
		if (status === "timed_out") return "timeout"
		if (status === "interrupted") return "interrupted"
		return "failed"
	}
}
