import * as fs from "fs/promises"
import * as fsSync from "fs"
import * as path from "path"
import { createHash, randomUUID } from "crypto"
import { isDeepStrictEqual } from "util"
import { AsyncLocalStorage } from "async_hooks"
import * as lockfile from "proper-lockfile"
import { ZodError } from "zod"
import {
	AGENT_CONTROL_OPERATIONS,
	AgentControlTransactionError,
	AgentControlTransactionQueue,
	DEFAULT_MAX_PENDING_TRANSACTIONS,
	DEFAULT_TRANSACTION_WAIT_TIMEOUT_MS,
	createTransactionDiagnostic,
	logTransactionDiagnostic,
	throwIfTransactionCancelled,
	transactionReleaseFailureCode,
	waitForTransactionRetry,
	type AgentControlOperation,
	type AgentControlTransactionDiagnostic,
	type AgentControlTransactionOptions,
	type FileAgentControlPersistenceOptions,
} from "./AgentControlTransaction"
import { AgentControlLockWaiter } from "./AgentControlLockWaiter"
import { AgentControlTransactionGuard } from "./AgentControlTransactionGuard"

export { AgentControlTransactionError } from "./AgentControlTransaction"
export type {
	AgentControlTransactionDiagnostic,
	AgentControlTransactionOptions,
	FileAgentControlPersistenceOptions,
} from "./AgentControlTransaction"

import {
	agentCanonicalPathSchema,
	resolveAgentPathReference,
	agentControlStateSchema,
	agentRuntimeOwnerIdSchema,
	type AgentCanonicalPath,
	type AgentControlState,
	type AgentLifecycleStatus,
	type AgentMailboxCursor,
	type AgentMailboxEntry,
	type AgentMailboxKind,
	type AgentRecord,
	type AgentRuntimeSnapshot,
	type AgentRuntimeOwnerId,
	type AgentTerminalResultMetadata,
	type ClosedAgentTombstone,
	type ParentVerificationObligation,
	type ParentVerificationReview,
	type ParentVerificationSummary,
	type SubagentChangeSetState,
} from "@alpha-code/types"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { safeWriteJson } from "../../utils/safeWriteJson"
import {
	decideParentCompletion,
	parentVerificationObligationId,
	summarizeParentVerification,
	type ParentCompletionDecision,
} from "./ParentVerification"

const ACTIVE_STATUSES = new Set<AgentLifecycleStatus>(["pending", "running", "cancelling"])
const TERMINAL_STATUSES = new Set<AgentLifecycleStatus>(["completed", "blocked", "failed", "cancelled", "timed_out"])
const CLOSABLE_STATUSES = new Set<AgentLifecycleStatus>([...TERMINAL_STATUSES, "interrupted"])
const DEFAULT_OWNER_LEASE_STALE_MS = 60_000
const DEFAULT_OWNER_LEASE_UPDATE_MS = 10_000
const DEFAULT_RECOVERY_SCAN_INTERVAL_MS = 30_000
const TRANSACTION_LOCK_RETRY_DELAYS_MS = [50, 100, 200, 400] as const
const TRANSACTION_LOCK_RELEASE_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const
const TRANSIENT_RENAME_ERROR_CODES = new Set(["EACCES", "EBUSY", "EPERM"])
const TRANSIENT_RELEASE_CLEANUP_ERROR_CODES = new Set(["EACCES", "EBUSY", "EPERM", "ENOTEMPTY"])
const TRANSACTION_FILE_REPLACE_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const

const ALLOWED_TRANSITIONS: Record<AgentLifecycleStatus, ReadonlySet<AgentLifecycleStatus>> = {
	pending: new Set([
		"running",
		"cancelling",
		"interrupted",
		"completed",
		"blocked",
		"failed",
		"cancelled",
		"timed_out",
	]),
	running: new Set(["cancelling", "interrupted", "completed", "blocked", "failed", "cancelled", "timed_out"]),
	cancelling: new Set(["interrupted", "completed", "blocked", "failed", "cancelled", "timed_out"]),
	interrupted: new Set(["pending", "cancelled"]),
	completed: new Set(["pending"]),
	blocked: new Set(["pending"]),
	failed: new Set(["pending"]),
	cancelled: new Set(),
	timed_out: new Set(["pending"]),
}

const initialState = (now: number): AgentControlState => ({
	version: 2,
	updatedAt: now,
	nextSequence: 1,
	agents: [],
	tombstones: [],
	mailbox: [],
	mailboxCursors: {},
	verificationObligations: [],
})

const clone = <T>(value: T): T => structuredClone(value)

const matchesValidated = <T>(value: unknown, validated: T): value is T => isDeepStrictEqual(value, validated)

function validateStateChanges(state: AgentControlState, validated?: AgentControlState): AgentControlState {
	return validated
		? parseIsolatedState(state, validated).comparisonState
		: clone(agentControlStateSchema.parse(state))
}

function parseIsolatedState(
	stored: unknown,
	validated: AgentControlState,
): PersistedAgentControlState & { comparisonState: AgentControlState } {
	if (
		typeof stored !== "object" ||
		stored === null ||
		!("version" in stored) ||
		stored.version !== 2 ||
		!("agents" in stored) ||
		!Array.isArray(stored.agents) ||
		!("tombstones" in stored) ||
		!Array.isArray(stored.tombstones) ||
		!("mailbox" in stored) ||
		!Array.isArray(stored.mailbox) ||
		!("verificationObligations" in stored) ||
		!Array.isArray(stored.verificationObligations)
	) {
		const state = clone(agentControlStateSchema.parse(stored))
		return { state, comparisonState: clone(state), migrated: false }
	}

	// Each retained record is validated independently of its array position.
	// Equality against an owned normalized snapshot also proves that defaults and
	// removal of unknown typed fields were applied before a record can be reused.
	const prepare = <T>(records: unknown[], previous: readonly T[]) => {
		const changed: unknown[] = []
		const entries = Array.from(records, (record, index): { record: T; previous: T } | { changedIndex: number } => {
			if (index < previous.length && matchesValidated(record, previous[index])) {
				return { record, previous: previous[index] }
			}
			const changedIndex = changed.length
			changed.push(record)
			return { changedIndex }
		})
		return {
			changed,
			restore: (parsed: T[]) =>
				entries.map((entry) => ("record" in entry ? entry.record : parsed[entry.changedIndex])),
			comparison: (parsed: T[]) =>
				entries.map((entry) => ("previous" in entry ? entry.previous : parsed[entry.changedIndex])),
		}
	}
	const agents = prepare(stored.agents, validated.agents)
	const tombstones = prepare(stored.tombstones, validated.tombstones)
	const mailbox = prepare(stored.mailbox, validated.mailbox)
	const obligations = prepare(stored.verificationObligations, validated.verificationObligations)
	let changed: AgentControlState
	try {
		changed = agentControlStateSchema.parse({
			...stored,
			agents: agents.changed,
			tombstones: tombstones.changed,
			mailbox: mailbox.changed,
			verificationObligations: obligations.changed,
		})
	} catch (error) {
		if (!(error instanceof ZodError)) throw error
		// Reduced arrays must not renumber durable-record diagnostics. Use the
		// canonical complete parse on this failure path, retaining its exact errors.
		const state = clone(agentControlStateSchema.parse(stored))
		return { state, comparisonState: clone(state), migrated: false }
	}
	// The read owns its graph. Reuse equal read records as the mutable draft, but
	// keep comparison records in the previous immutable projection. Changed opaque
	// leaves also need distinct ownership on both sides of the comparison.
	const state = clone(changed)
	const comparisonState = clone(changed)
	state.agents = agents.restore(state.agents)
	state.tombstones = tombstones.restore(state.tombstones)
	state.mailbox = mailbox.restore(state.mailbox)
	state.verificationObligations = obligations.restore(state.verificationObligations)
	comparisonState.agents = agents.comparison(comparisonState.agents)
	comparisonState.tombstones = tombstones.comparison(comparisonState.tombstones)
	comparisonState.mailbox = mailbox.comparison(comparisonState.mailbox)
	comparisonState.verificationObligations = obligations.comparison(comparisonState.verificationObligations)
	return { state, comparisonState, migrated: false }
}
interface TransactionLockOwner {
	token: string
	pid: number
	operation?: AgentControlOperation
	/** Derived from the filesystem shape, never trusted from serialized metadata. */
	fileLock?: boolean
}

interface ActiveTransaction {
	signal?: AbortSignal
	token: string
	committed: boolean
	finished: boolean
}

interface OwnerLeaseMetadata {
	token: string
	pid: number
}

interface OwnerLeaseHandle {
	token: string
	directory: Pick<fsSync.BigIntStats, "dev" | "ino">
	release: () => Promise<void>
}

interface PersistedAgentControlState {
	state: AgentControlState
	migrated: boolean
	comparisonState?: AgentControlState
}

/** Replaceable persistence seam used by the production file store and deterministic tests. */
export interface AgentControlPersistence {
	/** Share the same admission limits with the store queue in front of persistence. */
	readonly transactionWaitTimeoutMs?: number
	readonly maxPendingTransactions?: number
	/** Report rejections that occur before the persistence transaction is invoked. */
	reportTransactionDiagnostic?(diagnostic: AgentControlTransactionDiagnostic): void
	read(): Promise<unknown | undefined>
	/** Every returned graph is exclusively owned by the caller, including opaque nested values. */
	readIsolated?(): Promise<unknown | undefined>
	write(state: AgentControlState): Promise<void>
	/**
	 * Optional exclusive transaction boundary for persistence shared by multiple
	 * store instances or processes. Implementations must hold the boundary for
	 * the complete read-modify-write operation. Persistence without this hook
	 * retains the store's in-process serialization semantics.
	 */
	withTransaction?<T>(operation: () => Promise<T>, options?: AgentControlTransactionOptions): Promise<T>
	/** Optional commit fence for implementations whose transaction lock can be stolen after staleness. */
	assertTransactionOwner?(): Promise<void>
	/** Optional activation-scoped lease seam used by cross-process persistence. */
	acquireOwnerLease?(
		ownerId: AgentRuntimeOwnerId,
		options: { staleMs: number; updateMs: number; onCompromised: (error: Error) => void },
	): Promise<void>
	isOwnerLeaseLive?(ownerId: AgentRuntimeOwnerId, staleMs: number): Promise<boolean>
	isOwnerProcessLive?(ownerId: AgentRuntimeOwnerId): Promise<boolean | undefined>
	tryRevokeOwnerLease?(ownerId: AgentRuntimeOwnerId, staleMs: number): Promise<boolean>
	releaseOwnerLease?(ownerId: AgentRuntimeOwnerId): Promise<void>
}

export class InMemoryAgentControlPersistence implements AgentControlPersistence {
	private state: AgentControlState | undefined

	constructor(state?: AgentControlState) {
		this.state = state ? clone(state) : undefined
	}

	async read(): Promise<AgentControlState | undefined> {
		return this.state ? clone(this.state) : undefined
	}

	async write(state: AgentControlState): Promise<void> {
		this.state = clone(state)
	}
}

export class FileAgentControlPersistence implements AgentControlPersistence {
	readonly filePath: string
	private readonly transactionLockPath: string
	private readonly ownerLeaseDirectory: string
	private readonly ownerLeaseHandles = new Map<AgentRuntimeOwnerId, OwnerLeaseHandle>()
	private activeTransaction?: ActiveTransaction
	private releasedTransactionToken?: string
	private readonly transactionContext = new AsyncLocalStorage<ActiveTransaction>()
	private readonly transactionQueue: AgentControlTransactionQueue
	private transactionGuard?: AgentControlTransactionGuard
	readonly transactionWaitTimeoutMs: number
	readonly maxPendingTransactions: number

	constructor(
		globalStoragePath: string,
		private readonly options: FileAgentControlPersistenceOptions = {},
	) {
		this.filePath = path.join(globalStoragePath, GlobalFileNames.agentControl)
		// Keep the former directory namespace: atomic file publication also refuses
		// an existing legacy directory, so mixed-version hosts cannot run concurrently.
		this.transactionLockPath = `${this.filePath}.transaction.lock`
		this.ownerLeaseDirectory = `${this.filePath}.owners`
		this.transactionWaitTimeoutMs = options.transactionWaitTimeoutMs ?? DEFAULT_TRANSACTION_WAIT_TIMEOUT_MS
		this.maxPendingTransactions = options.maxPendingTransactions ?? DEFAULT_MAX_PENDING_TRANSACTIONS
		if (!Number.isFinite(this.transactionWaitTimeoutMs) || this.transactionWaitTimeoutMs <= 0) {
			throw new Error("Agent control transaction wait timeout must be positive")
		}
		if (
			!Number.isSafeInteger(this.maxPendingTransactions) ||
			this.maxPendingTransactions < 1 ||
			this.maxPendingTransactions > DEFAULT_MAX_PENDING_TRANSACTIONS
		) {
			throw new Error("Agent control pending transaction limit must be between 1 and 64")
		}
		this.transactionQueue = new AgentControlTransactionQueue(this.maxPendingTransactions)
	}

	async acquireOwnerLease(
		ownerId: AgentRuntimeOwnerId,
		options: { staleMs: number; updateMs: number; onCompromised: (error: Error) => void },
	): Promise<void> {
		if (this.ownerLeaseHandles.has(ownerId)) return
		await fs.mkdir(this.ownerLeaseDirectory, { recursive: true })
		const token = randomUUID()
		const leasePath = this.ownerLeasePath(ownerId)
		let compromised = false
		const release = await lockfile.lock(leasePath, {
			stale: options.staleMs,
			update: options.updateMs,
			realpath: false,
			retries: 0,
			onCompromised: (error) => {
				compromised = true
				if (this.ownerLeaseHandles.get(ownerId)?.token === token) {
					this.ownerLeaseHandles.delete(ownerId)
				}
				options.onCompromised(error)
			},
		})
		try {
			const directory = await fs.lstat(`${leasePath}.lock`, { bigint: true })
			if (!directory.isDirectory()) throw new Error("Runtime owner lease path is not a directory")
			if (compromised) return
			await fs.writeFile(
				this.ownerLeaseMetadataPath(ownerId),
				JSON.stringify({ token, pid: process.pid }),
				"utf8",
			)
			if (!compromised) this.ownerLeaseHandles.set(ownerId, { token, directory, release })
		} catch (error) {
			if (!compromised) await release()
			throw error
		}
	}

	async isOwnerLeaseLive(ownerId: AgentRuntimeOwnerId, staleMs: number): Promise<boolean> {
		const leasePath = this.ownerLeasePath(ownerId)
		const handle = this.ownerLeaseHandles.get(ownerId)
		if (!handle) return lockfile.check(leasePath, { stale: staleMs, realpath: false })

		// The heartbeat can be overdue after suspension while the original lock
		// directory is still held. Check its identity at the local write fence.
		try {
			const directory = await fs.lstat(`${leasePath}.lock`, { bigint: true })
			return (
				this.ownerLeaseHandles.get(ownerId) === handle &&
				directory.isDirectory() &&
				directory.dev === handle.directory.dev &&
				directory.ino === handle.directory.ino
			)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
			throw error
		}
	}

	async isOwnerProcessLive(ownerId: AgentRuntimeOwnerId): Promise<boolean | undefined> {
		const metadata = await this.readOwnerLeaseMetadata(ownerId)
		if (metadata) return this.isProcessLive(metadata.pid)
		try {
			await fs.stat(`${this.ownerLeasePath(ownerId)}.lock`)
			return undefined
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
			throw error
		}
	}

	async tryRevokeOwnerLease(ownerId: AgentRuntimeOwnerId, staleMs: number): Promise<boolean> {
		let release: () => Promise<void>
		try {
			release = await lockfile.lock(this.ownerLeasePath(ownerId), {
				stale: staleMs,
				update: Math.max(1_000, Math.min(DEFAULT_OWNER_LEASE_UPDATE_MS, staleMs / 2)),
				realpath: false,
				retries: 0,
				onCompromised: () => undefined,
			})
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ELOCKED") return false
			throw error
		}
		await release()
		await fs.rm(this.ownerLeaseMetadataPath(ownerId), { force: true })
		return true
	}

	async releaseOwnerLease(ownerId: AgentRuntimeOwnerId): Promise<void> {
		const handle = this.ownerLeaseHandles.get(ownerId)
		if (!handle) return
		this.ownerLeaseHandles.delete(ownerId)
		try {
			await handle.release()
		} catch (error) {
			if (!new Set(["ENOENT", "ENOTACQUIRED", "ERELEASED"]).has((error as NodeJS.ErrnoException).code ?? "")) {
				throw error
			}
		}
		const metadata = await this.readOwnerLeaseMetadata(ownerId)
		if (metadata?.token === handle.token) {
			await fs.rm(this.ownerLeaseMetadataPath(ownerId), { force: true })
		}
	}

	private ownerLeasePath(ownerId: AgentRuntimeOwnerId): string {
		return path.join(this.ownerLeaseDirectory, ownerId)
	}

	private ownerLeaseMetadataPath(ownerId: AgentRuntimeOwnerId): string {
		return path.join(this.ownerLeaseDirectory, `${ownerId}.json`)
	}

	private async readOwnerLeaseMetadata(ownerId: AgentRuntimeOwnerId): Promise<OwnerLeaseMetadata | undefined> {
		let serialized: string
		try {
			const metadataPath = this.ownerLeaseMetadataPath(ownerId)
			const stat = await fs.lstat(metadataPath)
			if (!stat.isFile() || stat.size > 1_024) return undefined
			serialized = await this.readBoundedLockMetadata(metadataPath, 1_024)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
			throw error
		}
		let value: unknown
		try {
			value = JSON.parse(serialized)
		} catch {
			return undefined
		}
		if (
			typeof value !== "object" ||
			value === null ||
			!("token" in value) ||
			typeof value.token !== "string" ||
			!("pid" in value) ||
			!Number.isSafeInteger(value.pid) ||
			(value.pid as number) <= 0 ||
			(value.pid as number) > 2_147_483_647
		)
			return undefined
		return { token: value.token, pid: value.pid as number }
	}

	async withTransaction<T>(operation: () => Promise<T>, options: AgentControlTransactionOptions = {}): Promise<T> {
		const started = performance.now()
		const diagnostic = createTransactionDiagnostic(options)
		let dequeued = false
		try {
			return await this.transactionQueue.run(
				async (queueWaitMs) => {
					dequeued = true
					diagnostic.queueWaitMs += queueWaitMs
					return this.runTransaction(operation, options, diagnostic)
				},
				options.signal,
				Math.max(0, this.transactionWaitTimeoutMs - diagnostic.queueWaitMs),
			)
		} catch (error) {
			if (!dequeued) diagnostic.queueWaitMs += performance.now() - started
			if (error instanceof AgentControlTransactionError) {
				diagnostic.outcome = error.code === "ABORT_ERR" ? "cancelled" : "error"
				error.diagnostic = { ...diagnostic }
			}
			throw error
		} finally {
			this.reportTransactionDiagnostic(diagnostic)
		}
	}

	reportTransactionDiagnostic(diagnostic: AgentControlTransactionDiagnostic): void {
		// Observers cannot change durable outcomes, and only this closed metadata
		// shape is logged. Filesystem errors can contain sensitive absolute paths.
		try {
			this.options.onTransactionDiagnostic?.({ ...diagnostic })
		} catch {
			// Diagnostics are best effort.
		}
		logTransactionDiagnostic(diagnostic)
	}

	private async runTransaction<T>(
		operation: () => Promise<T>,
		options: AgentControlTransactionOptions,
		diagnostic: AgentControlTransactionDiagnostic,
	): Promise<T> {
		const transaction: ActiveTransaction = {
			token: randomUUID(),
			committed: false,
			finished: false,
			signal: options.signal,
		}
		const acquiringAt = performance.now()
		const guard = new AgentControlTransactionGuard(`${this.filePath}.coordination.sqlite`)
		let guardWaiter: AgentControlLockWaiter | undefined
		try {
			await fs.mkdir(path.dirname(this.transactionLockPath), { recursive: true })
			const deadline = acquiringAt + this.transactionWaitTimeoutMs - diagnostic.queueWaitMs
			let retriedAbsentOwner = false
			for (let attempt = 0; ; attempt++) {
				const checkpoint = guardWaiter?.checkpoint() ?? 0
				throwIfTransactionCancelled(options.signal)
				if (performance.now() >= deadline) {
					throw new AgentControlTransactionError(
						"Agent control bookkeeping is busy; transaction acquisition wait expired (no operation was started)",
						"ELOCKED",
					)
				}
				if (await guard.tryAcquire()) break
				diagnostic.ownerState = "live"
				diagnostic.attempts++
				if (!guardWaiter) {
					guardWaiter = new AgentControlLockWaiter(this.transactionLockPath)
					continue
				}
				const owner = await this.observeTransactionLockForAcquisition()
				if (owner && typeof owner === "object") {
					diagnostic.ownerPid = owner.pid
					diagnostic.ownerOperation = owner.operation
				}
				if (!owner && !retriedAbsentOwner) {
					retriedAbsentOwner = true
					continue
				}
				retriedAbsentOwner = !owner
				const delay = TRANSACTION_LOCK_RETRY_DELAYS_MS[attempt] ?? 400
				await guardWaiter.wait(
					checkpoint,
					Math.max(0, Math.min(delay, deadline - performance.now())),
					options.signal,
				)
			}
			this.transactionGuard = guard
			diagnostic.acquisitionWaitMs = performance.now() - acquiringAt
			await this.acquireTransactionLock(transaction.token, options, diagnostic)
		} catch (error) {
			this.transactionGuard = undefined
			guard.close()
			throw error
		} finally {
			guardWaiter?.close()
			diagnostic.acquisitionWaitMs = performance.now() - acquiringAt
		}
		this.activeTransaction = transaction
		const holdingAt = performance.now()
		let result: T
		let operationFailed = false
		let operationError: unknown
		try {
			throwIfTransactionCancelled(options.signal)
			if (diagnostic.queueWaitMs + diagnostic.acquisitionWaitMs >= this.transactionWaitTimeoutMs) {
				throw new AgentControlTransactionError("Agent control transaction acquisition wait expired", "ELOCKED")
			}
			result = await this.transactionContext.run(transaction, operation)
			transaction.finished = true
			// A real file write performs its final fence synchronously with the
			// atomic rename. Read-only/test transactions still validate ownership
			// before release.
			if (!transaction.committed) await this.assertTransactionOwner()
		} catch (error) {
			operationFailed = true
			operationError = error
		}
		transaction.finished = true
		diagnostic.holdMs = performance.now() - holdingAt
		diagnostic.committed = transaction.committed
		const releasingAt = performance.now()
		let releaseFailed = false
		try {
			await this.releaseTransactionLock(transaction.token, diagnostic)
			delete diagnostic.releaseFailurePhase
		} catch (error) {
			releaseFailed = true
			diagnostic.releaseFailurePhase ??= "unknown"
			diagnostic.releaseFailureCode = transactionReleaseFailureCode(error)
			// Publish local proof only after every release/marker attempt settled.
			// The instance queue and finished fence forbid any later write by this
			// owner, even when the durable marker could not be written.
			this.releasedTransactionToken = transaction.token
		} finally {
			this.transactionGuard = undefined
			guard.close()
		}
		if (this.activeTransaction === transaction) {
			this.activeTransaction = undefined
		}
		diagnostic.releaseMs = performance.now() - releasingAt
		diagnostic.releaseFailed = releaseFailed
		// Preserve the mutation failure when both the operation and cleanup fail.
		if (operationFailed) throw operationError
		// The OS guard has released ownership even if marker cleanup failed.
		// Preserve every successful, fenced operation, including initialization
		// and read-only work. A marker is diagnostic evidence, not a live mutex.
		diagnostic.outcome = "success"
		return result!
	}

	async assertTransactionOwner(): Promise<void> {
		const transaction = this.activeTransaction
		if (!transaction || !this.transactionGuard?.owned) throw new Error("Agent control transaction is not active")
		const observed = await this.readTransactionLock(this.transactionLockPath)
		if (observed?.token !== transaction.token) throw new Error("Agent control transaction ownership was lost")
	}

	private assertTransactionOwnerSync(): void {
		const transaction = this.activeTransaction
		if (!transaction || !this.transactionGuard?.owned) throw new Error("Agent control transaction is not active")
		let observed: TransactionLockOwner
		try {
			const descriptor = fsSync.openSync(
				fsSync.lstatSync(this.transactionLockPath).isDirectory()
					? this.transactionLockOwnerPath(this.transactionLockPath)
					: this.transactionLockPath,
				"r",
			)
			try {
				const buffer = Buffer.alloc(1_025)
				const bytesRead = fsSync.readSync(descriptor, buffer, 0, buffer.length, 0)
				if (bytesRead > 1_024) throw new Error("Agent control lock metadata exceeds its limit")
				observed = this.parseTransactionLock(buffer.subarray(0, bytesRead).toString("utf8"))
			} finally {
				fsSync.closeSync(descriptor)
			}
		} catch (error) {
			throw new Error("Agent control transaction ownership was lost", { cause: error })
		}
		if (observed.token !== transaction.token) throw new Error("Agent control transaction ownership was lost")
	}

	private async commitTransactionFile(temporaryPath: string, destinationPath: string): Promise<void> {
		const transaction = this.activeTransaction
		for (let attempt = 0; ; attempt++) {
			if (
				!transaction ||
				transaction !== this.activeTransaction ||
				transaction.finished ||
				this.transactionContext.getStore() !== transaction
			) {
				throw new Error("Agent control transaction ownership was lost")
			}
			if (attempt > 0) throwIfTransactionCancelled(transaction.signal)
			// Every attempt fences and replaces in one uninterrupted JavaScript turn.
			// Fence errors cannot enter the OS-rename retry path below.
			this.assertTransactionOwnerSync()
			try {
				fsSync.renameSync(temporaryPath, destinationPath)
			} catch (error) {
				const delayMs = TRANSACTION_FILE_REPLACE_RETRY_DELAYS_MS[attempt]
				if (
					process.platform !== "win32" ||
					!TRANSIENT_RENAME_ERROR_CODES.has((error as NodeJS.ErrnoException).code ?? "") ||
					delayMs === undefined
				) {
					throw error
				}
				// Windows replacement may be denied by a transient sharing conflict.
				// Keep this closed temp and its lock; never rerun the transaction body.
				await waitForTransactionRetry(delayMs, transaction.signal)
				continue
			}
			transaction.committed = true
			return
		}
	}

	private async acquireTransactionLock(
		transactionToken: string,
		options: AgentControlTransactionOptions,
		diagnostic: AgentControlTransactionDiagnostic,
	): Promise<void> {
		const deadline =
			performance.now() + this.transactionWaitTimeoutMs - diagnostic.queueWaitMs - diagnostic.acquisitionWaitMs
		await fs.mkdir(path.dirname(this.transactionLockPath), { recursive: true })
		const owner: TransactionLockOwner = {
			token: transactionToken,
			pid: process.pid,
			operation: diagnostic.operation,
		}
		let waiter: AgentControlLockWaiter | undefined
		let retriedAbsentLock = false
		try {
			for (let attempt = 0; ; attempt++) {
				const checkpoint = waiter?.checkpoint() ?? 0
				throwIfTransactionCancelled(options.signal)
				if (performance.now() >= deadline) {
					if (diagnostic.ownerState === "legacy" || diagnostic.ownerState === "unreadable") {
						throw new AgentControlTransactionError(
							"Agent control lock ownership cannot be verified. Close all Alpha extension hosts using this global storage, then remove only agent_control.json.transaction.lock and reopen Alpha. Do not remove it while any host is running.",
							diagnostic.ownerState === "legacy" ? "ELOCKLEGACY" : "ELOCKOWNER",
						)
					}
					throw new AgentControlTransactionError(
						"Agent control bookkeeping is busy; transaction acquisition wait expired (no operation was started)",
						"ELOCKED",
					)
				}
				diagnostic.attempts++
				if (await this.tryCreateTransactionLock(owner, options.signal)) return
				if (!waiter) {
					waiter = new AgentControlLockWaiter(this.transactionLockPath)
					// Retry after registration so a release before the watcher started
					// cannot strand us until a later owner's release or polling deadline.
					continue
				}
				const observed = await this.observeTransactionLockForAcquisition()
				if (observed === "legacy" || observed === "unreadable") {
					diagnostic.ownerState = observed
					delete diagnostic.ownerPid
					delete diagnostic.ownerOperation
					if (await this.tryQuarantineUnownedTransactionLock()) continue
					// Older hosts can reserve a directory before publishing their owner.
					// Honor that protocol; new file locks are always published complete.
					await waiter.wait(
						checkpoint,
						Math.max(0, Math.min(400, deadline - performance.now())),
						options.signal,
					)
					continue
				}
				diagnostic.ownerPid = observed?.pid
				diagnostic.ownerOperation = observed?.operation
				diagnostic.ownerState = observed ? "live" : "none"
				// The holder released between publication and observation. Do not sleep
				// through a known admission opportunity while it reacquires the lock.
				if (!observed) {
					if (retriedAbsentLock) {
						// Bound repeated free/mkdir-lost races; a fresh release can still
						// wake this fallback without spinning on an old notification.
						await waiter.wait(
							waiter.checkpoint(),
							Math.max(0, Math.min(50, deadline - performance.now())),
							options.signal,
						)
					}
					retriedAbsentLock = !retriedAbsentLock
					continue
				}
				retriedAbsentLock = false
				// A regular file belongs to the new protocol. Exclusive OS ownership
				// proves that its former transaction ended, even if its PID is still
				// alive/reused or every metadata cleanup attempt failed.
				if (observed.fileLock) {
					diagnostic.ownerState = "released"
					if (await this.tryReapReleasedTransactionLock(observed)) continue
				}
				if (
					this.releasedTransactionToken === observed.token ||
					(await this.isTransactionLockMarkedReleased(this.transactionLockPath, observed.token))
				) {
					diagnostic.ownerState = "released"
					if (await this.tryReapReleasedTransactionLock(observed)) {
						if (this.releasedTransactionToken === observed.token) this.releasedTransactionToken = undefined
						continue
					}
				}
				if (!this.isProcessLive(observed.pid)) {
					diagnostic.ownerState = "dead"
					if (await this.tryReapTransactionLock(observed)) continue
				}
				const delayMs = TRANSACTION_LOCK_RETRY_DELAYS_MS[Math.max(0, attempt - 1)] ?? 400
				await waiter.wait(
					checkpoint,
					Math.max(0, Math.min(delayMs, deadline - performance.now())),
					options.signal,
				)
			}
		} finally {
			waiter?.close()
		}
	}

	private async observeTransactionLockForAcquisition(): Promise<
		TransactionLockOwner | "legacy" | "unreadable" | undefined
	> {
		try {
			return await this.readTransactionLock(this.transactionLockPath)
		} catch (readError) {
			try {
				const lock = await fs.stat(this.transactionLockPath)
				if (lock.isDirectory()) {
					// Older directory owners could crash before publishing metadata.
					// Recovery must also check activation leases before moving them.
					return (readError as NodeJS.ErrnoException).code === "ENOENT" ? "legacy" : "unreadable"
				}
			} catch {
				// Preserve the original parsing/read failure below.
			}
			return "unreadable"
		}
	}

	private async tryCreateTransactionLock(owner: TransactionLockOwner, signal?: AbortSignal): Promise<boolean> {
		throwIfTransactionCancelled(signal)
		// Finish and close immutable metadata before the no-replace link claims the
		// canonical path. A crash during preparation leaves only an unused candidate;
		// a crash after publication always leaves an identifiable process owner.
		const candidatePath = `${this.transactionLockPath}.candidate.${owner.token}`
		try {
			await fs.writeFile(candidatePath, JSON.stringify(owner), {
				encoding: "utf8",
				flag: "wx",
				mode: 0o600,
				flush: true,
			})
			throwIfTransactionCancelled(signal)
			try {
				await fs.link(candidatePath, this.transactionLockPath)
				return true
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
				throw error
			}
		} finally {
			try {
				await fs.unlink(candidatePath)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					// Candidates never control admission. Cleanup cannot abandon a
					// published owner or mask the original cancellation/write failure.
					console.warn(
						"[AgentControlStore] Lock candidate cleanup failed",
						transactionReleaseFailureCode(error),
					)
				}
			}
		}
	}

	private async tryQuarantineUnownedTransactionLock(): Promise<boolean> {
		if (!this.transactionGuard?.owned) return false
		let observed: Awaited<ReturnType<typeof fs.lstat>>
		try {
			observed = await fs.lstat(this.transactionLockPath)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
			throw error
		}
		if (observed.isDirectory()) {
			// Production hosts acquire an activation lease before any transaction.
			// An unknown legacy directory is repairable only when we hold our own
			// lease and every foreign lease proves its process is dead. A missing
			// or malformed foreign owner remains a reason to wait, never to steal.
			if (this.ownerLeaseHandles.size === 0) return false
			const entries: string[] = []
			const directory = await fs.opendir(this.ownerLeaseDirectory)
			for await (const entry of directory) {
				if (entries.length >= 1_024 || entry.isSymbolicLink()) return false
				entries.push(entry.name)
			}
			const ownerIds = new Set(entries.map((entry) => entry.replace(/(?:\.json|\.lock)$/, "")))
			for (const ownerId of ownerIds) {
				if (!agentRuntimeOwnerIdSchema.safeParse(ownerId).success) return false
				if (this.ownerLeaseHandles.has(ownerId)) continue
				const metadata = await this.readOwnerLeaseMetadata(ownerId)
				if (!metadata || this.isProcessLive(metadata.pid)) return false
			}
		} else if (!observed.isFile()) {
			return false
		}
		let current: Awaited<ReturnType<typeof fs.lstat>>
		try {
			current = await fs.lstat(this.transactionLockPath)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
			throw error
		}
		if (
			current.dev !== observed.dev ||
			current.ino !== observed.ino ||
			current.birthtimeMs !== observed.birthtimeMs
		) {
			return false
		}
		// Preserve malformed/ownerless metadata for diagnosis; task history and
		// agent_control.json are never reset. OS ownership serializes new reapers.
		try {
			await this.renameTransactionLock(
				this.transactionLockPath,
				`${this.transactionLockPath}.quarantine.${randomUUID()}`,
			)
			return true
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? ""
			if (code === "ENOENT") return true
			if (TRANSIENT_RENAME_ERROR_CODES.has(code)) return false
			throw error
		}
	}

	private async tryReapTransactionLock(observed: TransactionLockOwner): Promise<boolean> {
		return this.reapTransactionLock(observed, false)
	}

	private async reapTransactionLock(observed: TransactionLockOwner, released: boolean): Promise<boolean> {
		let stat: Awaited<ReturnType<typeof fs.lstat>>
		try {
			stat = await fs.lstat(this.transactionLockPath)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
			throw error
		}
		if (stat.isFile()) {
			if (!this.transactionGuard?.owned) return false
			const current = await this.readTransactionLock(this.transactionLockPath)
			if (current?.token !== observed.token) return false
			// All file-lock recovery holds the same OS mutex; no live writer or
			// delayed reaper can enter between this comparison and the unlink.
			try {
				await fs.unlink(this.transactionLockPath)
				return true
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? ""
				if (code === "ENOENT") return true
				if (TRANSIENT_RENAME_ERROR_CODES.has(code)) return false
				throw error
			}
		}
		// Legacy reapers need permanent no-replace destinations. New file owners
		// are serialized by the OS guard and cannot be stranded by old tombstones.
		try {
			await fs.stat(`${this.transactionLockPath}.released.${observed.token}`)
			return false
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
		}
		const reapPath = `${this.transactionLockPath}.reap.${observed.token}`
		try {
			await this.renameTransactionLock(this.transactionLockPath, reapPath)
		} catch (error) {
			try {
				// A permanent deterministic tombstone means a previous reaper already
				// moved this exact owner. It also prevents a delayed stale reaper from
				// renaming a newly acquired non-empty lock directory on any platform.
				await fs.stat(reapPath)
				return false
			} catch (reapStatError) {
				if ((reapStatError as NodeJS.ErrnoException).code !== "ENOENT") throw reapStatError
			}
			try {
				await fs.stat(this.transactionLockPath)
				if (TRANSIENT_RENAME_ERROR_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
					return false
				}
				throw error
			} catch (lockStatError) {
				if ((lockStatError as NodeJS.ErrnoException).code === "ENOENT") return true
				throw error
			}
		}

		const quarantined = await this.readTransactionLock(reapPath)
		if (
			!quarantined ||
			quarantined.token !== observed.token ||
			(released
				? this.releasedTransactionToken !== observed.token &&
					!(await this.isTransactionLockMarkedReleased(reapPath, observed.token))
				: this.isProcessLive(quarantined.pid))
		) {
			throw new Error("Agent control transaction reaper quarantined an unexpected live owner")
		}
		// Keep the non-empty tombstone permanently. Removing it would allow a
		// delayed second reaper for the old token to capture a successor's lock.
		return true
	}

	private async releaseTransactionLock(
		transactionToken: string,
		diagnostic: AgentControlTransactionDiagnostic,
	): Promise<void> {
		diagnostic.releaseFailurePhase = "owner-read"
		const observed = await this.readTransactionLock(this.transactionLockPath)
		if (!observed || observed.token !== transactionToken) return
		const releasePath = `${this.transactionLockPath}.release.${transactionToken}`
		for (let attempt = 0; ; attempt++) {
			diagnostic.releaseFailurePhase = "rename"
			try {
				await this.renameTransactionLock(this.transactionLockPath, releasePath)
				break
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? ""
				if (code === "ENOENT") return
				const delayMs = TRANSACTION_LOCK_RELEASE_RETRY_DELAYS_MS[attempt]
				if (!TRANSIENT_RENAME_ERROR_CODES.has(code) || delayMs === undefined) {
					// A committed write must remain successful, but the live owner may not
					// permanently block the next transaction. Publish a durable release
					// marker that any store instance can safely quarantine by exact token.
					diagnostic.releaseFailurePhase = "release-marker"
					await this.markTransactionLockReleased(transactionToken)
					diagnostic.releaseFailurePhase = "rename"
					throw error
				}

				await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
				// A transient Windows file lock can clear between attempts. Recheck the
				// token so a delayed retry can never move a successor's lock.
				diagnostic.releaseFailurePhase = "owner-read"
				const current = await this.readTransactionLock(this.transactionLockPath)
				if (!current || current.token !== transactionToken) return
			}
		}
		// The body is finished and its canonical marker is gone. Let successors
		// proceed while Windows finishes cleanup of this token-specific path.
		this.transactionGuard?.close()
		await this.removeReleasedTransactionLockDirectory(releasePath, diagnostic)
	}

	private async removeReleasedTransactionLockDirectory(
		releasePath: string,
		diagnostic: AgentControlTransactionDiagnostic,
	): Promise<void> {
		// Only the renamed, token-specific directory is eligible for these retries.
		// A successor may already own the canonical lock while cleanup is pending.
		const directory = (await fs.lstat(releasePath)).isDirectory()
		const removals: Array<{
			phase: "cleanup-owner" | "cleanup-directory"
			remove: () => Promise<void>
		}> = directory
			? [
					{ phase: "cleanup-owner", remove: () => fs.unlink(this.transactionLockOwnerPath(releasePath)) },
					{ phase: "cleanup-directory", remove: () => fs.rmdir(releasePath) },
				]
			: [{ phase: "cleanup-owner", remove: () => fs.unlink(releasePath) }]
		for (const { phase, remove } of removals) {
			diagnostic.releaseFailurePhase = phase
			for (let attempt = 0; ; attempt++) {
				try {
					await remove()
					break
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code ?? ""
					if (code === "ENOENT") break
					const delayMs = TRANSACTION_LOCK_RELEASE_RETRY_DELAYS_MS[attempt]
					if (
						process.platform !== "win32" ||
						!TRANSIENT_RELEASE_CLEANUP_ERROR_CODES.has(code) ||
						delayMs === undefined
					) {
						throw error
					}
					// Windows may defer unlink until another read handle closes. Finish
					// cleanup despite transaction cancellation; never remove unknown children.
					await waitForTransactionRetry(delayMs)
				}
			}
		}
	}

	private transactionLockReleasedMarkerPath(lockPath: string): string {
		return path.join(lockPath, "released")
	}

	private async markTransactionLockReleased(transactionToken: string): Promise<void> {
		const observed = await this.readTransactionLock(this.transactionLockPath)
		if (!observed || observed.token !== transactionToken) return
		const markerPath = (await fs.lstat(this.transactionLockPath)).isDirectory()
			? this.transactionLockReleasedMarkerPath(this.transactionLockPath)
			: `${this.transactionLockPath}.release-marker.${transactionToken}`
		try {
			await fs.writeFile(markerPath, transactionToken, { encoding: "utf8", flag: "wx" })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
			const retainedToken = await fs.readFile(markerPath, "utf8")
			if (retainedToken !== transactionToken) {
				throw new Error("Agent control transaction release marker belongs to another owner")
			}
		}
	}

	private async isTransactionLockMarkedReleased(lockPath: string, transactionToken: string): Promise<boolean> {
		try {
			const markerPath = (await fs.lstat(lockPath)).isDirectory()
				? this.transactionLockReleasedMarkerPath(lockPath)
				: `${this.transactionLockPath}.release-marker.${transactionToken}`
			return (await this.readBoundedLockMetadata(markerPath, 128)) === transactionToken
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
			throw error
		}
	}

	private async tryReapReleasedTransactionLock(observed: TransactionLockOwner): Promise<boolean> {
		return this.reapTransactionLock(observed, true)
	}

	private async renameTransactionLock(source: string, destination: string): Promise<void> {
		await fs.rename(source, destination)
	}

	private async readTransactionLock(lockPath: string): Promise<TransactionLockOwner | undefined> {
		try {
			const stat = await fs.lstat(lockPath)
			if (!stat.isDirectory() && !stat.isFile())
				throw new Error("Agent control lock is not a regular file or directory")
			return this.parseTransactionLock(
				await this.readBoundedLockMetadata(
					stat.isDirectory() ? this.transactionLockOwnerPath(lockPath) : lockPath,
					1_024,
				),
				stat.isFile(),
			)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				try {
					await fs.stat(lockPath)
				} catch (statError) {
					if ((statError as NodeJS.ErrnoException).code === "ENOENT") return undefined
				}
			}
			throw error
		}
	}

	private transactionLockOwnerPath(lockPath: string): string {
		return path.join(lockPath, "owner.json")
	}

	private async readBoundedLockMetadata(filePath: string, limit: number): Promise<string> {
		const file = await fs.open(filePath, "r")
		try {
			const buffer = Buffer.alloc(limit + 1)
			const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
			if (bytesRead > limit) throw new Error("Agent control lock metadata exceeds its limit")
			return buffer.subarray(0, bytesRead).toString("utf8")
		} finally {
			await file.close()
		}
	}

	private parseTransactionLock(serialized: string, fileLock = false): TransactionLockOwner {
		const candidate = JSON.parse(serialized) as Partial<TransactionLockOwner>
		if (
			!candidate ||
			typeof candidate.token !== "string" ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(candidate.token) ||
			!Number.isSafeInteger(candidate.pid) ||
			candidate.pid! <= 0 ||
			candidate.pid! > 2_147_483_647
		) {
			throw new Error("Agent control transaction lock metadata is invalid")
		}
		return {
			token: candidate.token,
			pid: candidate.pid!,
			operation: AGENT_CONTROL_OPERATIONS.includes(candidate.operation!) ? candidate.operation : undefined,
			fileLock,
		}
	}

	private isProcessLive(pid: number): boolean {
		try {
			process.kill(pid, 0)
			return true
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === "ESRCH") return false
			if (code === "EPERM") return true
			throw error
		}
	}

	async read(): Promise<unknown | undefined> {
		try {
			return JSON.parse(await fs.readFile(this.filePath, "utf8"))
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return undefined
			}
			throw error
		}
	}

	async readIsolated(): Promise<unknown | undefined> {
		return this.read()
	}

	async write(state: AgentControlState): Promise<void> {
		const context = this.transactionContext.getStore()
		if (!context) return this.withTransaction(() => this.write(state))
		if (context !== this.activeTransaction || context.finished)
			throw new Error("Agent control transaction ownership was lost")
		await safeWriteJson(this.filePath, state, {
			prettyPrint: true,
			serializationBufferSize: 65_536,
			atomicReplace: true,
			externalTransaction: true,
			commitTempFile: (source, destination) => this.commitTransactionFile(source, destination),
		})
	}
}

export interface EnsureRootInput {
	taskId: string
	nickname?: string
	objective?: string
	groupId?: string
	status?: "pending" | "running" | "interrupted"
	snapshot?: AgentRuntimeSnapshot
}

/** A projected Worker receipt to compare only within a freshly owned root transaction. */
export interface WorkerVerificationObservation {
	workerTaskId: string
	workerNickname: string
	groupId: string
	changeSet: SubagentChangeSetState
	summary?: ParentVerificationSummary
	requiresParentVerification?: boolean
}

export interface CreateAgentInput {
	taskId: string
	parentTaskId: string
	rootTaskId?: string
	groupId?: string
	nickname: string
	role: "explore" | "review" | "worker"
	objective: string
	status?: AgentLifecycleStatus
	snapshot?: AgentRuntimeSnapshot
}

export interface UpdateAgentStatusInput {
	snapshot?: AgentRuntimeSnapshot
	terminalResult?: AgentTerminalResultMetadata
	pendingFollowupEventId?: string | null
	/** A retained child may resume in its own continuation group after a blocking batch. */
	groupId?: string
	at?: number
}

export interface RecordWorkerChangeSetInput {
	rootTaskId: string
	parentTaskId: string
	workerTaskId: string
	workerPath?: string
	workerNickname: string
	groupId: string
	changeSet: SubagentChangeSetState
	reviewSource?: ParentVerificationReview["source"]
	at?: number
}

export interface ParentCommandVerificationEvidence {
	toolCallId: string
	executionId: string
	status: "running" | "succeeded" | "failed" | "denied" | "cancelled" | "timed_out"
	exitCode?: number
	signalName?: string
	startedAt: number
	completedAt?: number
	/** Ephemeral command text retained for diagnostics, never used to infer verification scope. */
	command?: string
	/** Applied Worker change sets this command explicitly verifies. */
	verificationChangeSetIds?: readonly string[]
	cwd?: string
	/** Captured by the host at physical process admission, never supplied by the model. */
	verificationVersions?: Record<
		string,
		{
			contentVersion: number
			contentFingerprint: string
			scopePath: string
			commandDigest: string
			repositoryDigest: string
			/** Process assurance binds the command and content; it does not prove test coverage. */
			assurance?: "process"
			/** Legacy verifier fields remain readable but are never inferred by the generic resolver. */
			kind?: "test" | "types" | "lint" | "format"
			matchedFiles?: string[]
		}
	>
}

export interface RecordPrimaryMutationInput {
	rootTaskId: string
	parentTaskId: string
	/** Managed descendant that made the shared-workspace change, attributed with the parent's receipt. */
	contributorTaskId?: string
	workspacePath: string
	fileVersions: Record<string, string>
	/** Settle this admitted mutation together with the final content receipt. */
	reservationToken?: string
	dependencyVersions?: Record<string, string>
	scopeUnresolved?: boolean
	verificationRequirements?: Record<string, Array<"test" | "types" | "lint">>
	at?: number
}

function verificationFingerprint(files: Record<string, string>): string {
	return createHash("sha256")
		.update(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))))
		.digest("hex")
}

function hasVerificationCoverage(obligation: ParentVerificationObligation): boolean {
	if (obligation.verification?.assurance === "process") return true
	return (
		obligation.contentVersion === undefined ||
		obligation.changedFiles.every((file) => {
			const required = obligation.verificationRequirements?.[file] ?? []
			const checks = obligation.verifiedChecks?.[file] ?? []
			return required.length ? required.every((kind) => checks.includes(kind)) : checks.length > 0
		})
	)
}

export interface RecordWorkerChangeSetResult {
	obligation?: ParentVerificationObligation
	changed: boolean
	previousStatus?: ParentVerificationObligation["status"]
}

export interface AppendAgentMailboxEventInput {
	eventId?: string
	rootTaskId?: string
	sender?: string
	recipient: string
	kind: AgentMailboxKind
	name: string
	payload?: Record<string, unknown>
	createdAt?: number
}

export interface AppendAgentMailboxEventResult {
	entry: AgentMailboxEntry
	appended: boolean
}

export interface ReadAgentMailboxOptions {
	rootTaskId?: string
	afterSequence?: number
	limit?: number
	includeDelivered?: boolean
	kinds?: AgentMailboxKind[]
}

export interface AgentMailboxRead {
	entries: AgentMailboxEntry[]
	cursor: AgentMailboxCursor
	nextSequence: number
}

export type AgentMailboxClaimChannel = "wait" | "automatic"
type AgentMailboxClaimDisposition = "acknowledge" | "release"

export interface ClaimAgentMailboxOptions {
	rootTaskId?: string
	afterSequence?: number
	limit?: number
	kinds?: AgentMailboxKind[]
	/** Select final-result statuses without consuming ordinary lifecycle interruption. */
	resultStatuses?: AgentLifecycleStatus[]
	payloadTaskIds?: string[]
	excludeSenderTaskIds?: string[]
	channel: AgentMailboxClaimChannel
	claimId?: string
}

export interface AgentMailboxClaim {
	claimId: string
	channel: AgentMailboxClaimChannel
	entries: AgentMailboxEntry[]
}

export interface ListAgentsOptions {
	rootTaskId?: string
	parentTaskId?: string
	includeRoot?: boolean
	statuses?: AgentLifecycleStatus[]
}

export interface ResolveAgentTargetOptions {
	rootTaskId?: string
	includeClosed?: boolean
}

export interface ClosedAgentTarget {
	closed: true
	tombstone: ClosedAgentTombstone
}

export interface OpenAgentTarget {
	closed: false
	record: AgentRecord
}

export type ResolvedAgentTarget = OpenAgentTarget | ClosedAgentTarget
export type AgentMailboxListener = (entry: AgentMailboxEntry) => void

interface MutableAddress {
	taskId: string
	path: AgentCanonicalPath
	rootTaskId: string
}

interface PendingMailboxClaimSettlement {
	claimId: string
	recipientTaskId: string
	rootTaskId: string
	disposition: AgentMailboxClaimDisposition
}

interface OwnerLeaseRecovery {
	readonly previousOwnerIds: Set<AgentRuntimeOwnerId>
	readonly causes: Error[]
	targetOwnerId?: AgentRuntimeOwnerId
}

type AgentControlOwnerLeasePersistence = AgentControlPersistence &
	Required<
		Pick<
			AgentControlPersistence,
			"withTransaction" | "acquireOwnerLease" | "isOwnerLeaseLive" | "tryRevokeOwnerLease" | "releaseOwnerLease"
		>
	>

export interface AgentControlStoreOptions {
	ownerId?: string
	ownerLeaseStaleMs?: number
	ownerLeaseUpdateMs?: number
	/** Zero disables periodic stale-owner recovery. Lease heartbeats remain active. */
	recoveryScanIntervalMs?: number
}

const hasOwnerLeasePersistence = (
	persistence: AgentControlPersistence,
): persistence is AgentControlOwnerLeasePersistence =>
	Boolean(
		persistence.withTransaction &&
			persistence.acquireOwnerLease &&
			persistence.isOwnerLeaseLive &&
			persistence.tryRevokeOwnerLease &&
			persistence.releaseOwnerLease,
	)

/**
 * Durable source of truth for agent identity, tree state, and parent/child mailboxes.
 *
 * Canonical paths are unique within a root task. Mutations are serialized and the
 * complete versioned snapshot is atomically replaced after each successful write.
 */
export class AgentControlStore {
	private static readonly globalStores = new Map<string, AgentControlStore>()
	private static runtimeOwnerId = agentRuntimeOwnerIdSchema.parse(randomUUID())
	private state: AgentControlState
	/** One normalized, privately owned validation baseline; never exposed as a mutable draft. */
	private validatedState?: AgentControlState
	private initialized = false
	private disposed = false
	private shutdownOperation?: Promise<void>
	private initialization?: Promise<void>
	private readonly writeQueue: AgentControlTransactionQueue
	private readonly listeners = new Set<AgentMailboxListener>()
	private readonly pendingMailboxClaimSettlements = new Map<string, PendingMailboxClaimSettlement>()
	private runtimeOwnerId: AgentRuntimeOwnerId
	private readonly ownerLeaseStaleMs: number
	private readonly ownerLeaseUpdateMs: number
	private readonly recoveryScanIntervalMs: number
	private ownerLeaseGeneration = 0
	private ownerLeaseHeld = false
	private ownerLeaseCompromisedError?: Error
	private ownerLeaseRecovery?: OwnerLeaseRecovery
	private readonly staleOwnerObservations = new Set<AgentRuntimeOwnerId>()
	private recoveryScanTimer?: ReturnType<typeof setInterval>
	private recoveryScanInFlight?: Promise<void>

	constructor(
		private readonly persistence: AgentControlPersistence,
		private readonly now: () => number = Date.now,
		options: AgentControlStoreOptions = {},
	) {
		this.state = initialState(this.now())
		this.writeQueue = new AgentControlTransactionQueue(persistence.maxPendingTransactions)
		this.runtimeOwnerId = agentRuntimeOwnerIdSchema.parse(options.ownerId ?? randomUUID())
		this.ownerLeaseStaleMs = options.ownerLeaseStaleMs ?? DEFAULT_OWNER_LEASE_STALE_MS
		this.ownerLeaseUpdateMs = options.ownerLeaseUpdateMs ?? DEFAULT_OWNER_LEASE_UPDATE_MS
		this.recoveryScanIntervalMs = options.recoveryScanIntervalMs ?? 0
		if (!Number.isFinite(this.ownerLeaseStaleMs) || this.ownerLeaseStaleMs < 2_000) {
			throw new Error("Agent owner lease stale interval must be at least 2,000ms")
		}
		if (
			!Number.isFinite(this.ownerLeaseUpdateMs) ||
			this.ownerLeaseUpdateMs < 1_000 ||
			this.ownerLeaseUpdateMs > this.ownerLeaseStaleMs / 2
		) {
			throw new Error("Agent owner lease update interval must be between 1,000ms and half the stale interval")
		}
		if (!Number.isFinite(this.recoveryScanIntervalMs) || this.recoveryScanIntervalMs < 0) {
			throw new Error("Agent owner recovery scan interval must be non-negative")
		}
	}

	static forGlobalStorage(globalStoragePath: string, now?: () => number): AgentControlStore {
		const key = path.resolve(globalStoragePath)
		let store = this.globalStores.get(key)
		if (!store) {
			store = new AgentControlStore(new FileAgentControlPersistence(key), now, {
				ownerId: this.runtimeOwnerId,
				recoveryScanIntervalMs: DEFAULT_RECOVERY_SCAN_INTERVAL_MS,
			})
			this.globalStores.set(key, store)
		}
		return store
	}

	static async shutdownGlobalStores(): Promise<void> {
		const stores = [...this.globalStores.values()]
		const results = await Promise.allSettled(stores.map((store) => store.shutdown()))
		this.globalStores.clear()
		this.runtimeOwnerId = agentRuntimeOwnerIdSchema.parse(randomUUID())
		const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
		if (failures.length > 0) {
			throw new AggregateError(
				failures.map(({ reason }) => reason),
				"Failed to shut down one or more agent control stores",
			)
		}
	}

	/** Load persisted state and convert abandoned active runs to interrupted exactly once. */
	async initialize(): Promise<void> {
		if (this.disposed) throw new Error("AgentControlStore cannot be reinitialized after shutdown")
		if (this.initialized) return
		if (this.initialization) return this.initialization

		const initialization = this.withWriteLock(
			async (queueWaitMs) => {
				if (this.disposed) throw new Error("AgentControlStore cannot be reinitialized after shutdown")
				if (this.initialized) {
					return
				}

				const acquiredOwnerLease = await this.acquireOwnerLease()
				try {
					let loadedState!: AgentControlState
					let recoveredEvents: AgentMailboxEntry[] = []
					await this.withPersistenceTransaction(
						async () => {
							await this.assertCurrentOwnerLease()
							const persisted = await this.readPersistedState()
							const draft = persisted.state

							const recoveredAt = this.now()
							const recovery = await this.recoverAbandonedState(draft, recoveredAt)

							if (recovery.changed || persisted.migrated) {
								draft.updatedAt = recoveredAt
								agentControlStateSchema.parse(draft)
								await this.assertCurrentOwnerLease()
								await this.assertPersistenceTransaction()
								await this.persistence.write(draft)
							}

							loadedState = draft
							recoveredEvents = recovery.events
						},
						{ operation: "initialize", queueWaitMs },
					)
					this.state = loadedState
					this.validatedState = undefined
					this.initialized = true
					this.publish(recoveredEvents)
				} catch (error) {
					if (acquiredOwnerLease) await this.releaseOwnerLease()
					throw error
				}
			},
			{ operation: "initialize" },
		)
		this.initialization = initialization
		try {
			await initialization
			this.startRecoveryScan()
		} finally {
			if (this.initialization === initialization) this.initialization = undefined
		}
	}

	async flush(): Promise<void> {
		await this.writeQueue.whenIdle()
	}

	/** Release this extension-host activation's lease without touching retained records. */
	async shutdown(): Promise<void> {
		if (this.shutdownOperation) return this.shutdownOperation
		const shutdown = this.drainAndReleaseOwnerLease()
		this.shutdownOperation = shutdown
		try {
			await shutdown
		} catch (error) {
			if (this.shutdownOperation === shutdown) this.shutdownOperation = undefined
			throw error
		}
	}

	private async drainAndReleaseOwnerLease(): Promise<void> {
		this.disposed = true
		this.stopRecoveryScan()
		await this.recoveryScanInFlight?.catch(() => undefined)
		await this.initialization?.catch(() => undefined)
		// Initialization starts the scan after its transaction completes. Stop it
		// again in case shutdown raced an in-flight initialization.
		this.stopRecoveryScan()
		// Cleanup drains already admitted work independently of its admission
		// deadline. New queue submissions are blocked once disposed is set.
		await this.writeQueue.whenIdle()
		await this.releaseOwnerLease()
		this.initialized = false
		this.validatedState = undefined
	}

	/** Reap active records only after their previous runtime owner's lease is revoked. */
	async recoverAbandonedOwners(): Promise<number> {
		this.assertInitialized()
		if (!this.hasOwnerLeases()) return 0
		return this.withWriteLock(
			async (queueWaitMs) => {
				let recoveredState!: AgentControlState
				let recoveredEvents: AgentMailboxEntry[] = []
				let recoveredRecordCount = 0
				let ownerLeaseRecovery: OwnerLeaseRecovery | undefined
				await this.withPersistenceTransaction(
					async () => {
						ownerLeaseRecovery = await this.ensureCurrentOwnerLease()
						const persisted = await this.readPersistedState()
						const draft = persisted.state
						const ownerLeaseChanged = ownerLeaseRecovery
							? this.applyOwnerLeaseRecovery(draft, ownerLeaseRecovery)
							: false
						const recoveredAt = this.now()
						const recovery = await this.recoverAbandonedState(draft, recoveredAt)
						if (ownerLeaseChanged || recovery.changed || persisted.migrated) {
							draft.updatedAt = recoveredAt
							agentControlStateSchema.parse(draft)
							await this.assertCurrentOwnerLease()
							await this.assertPersistenceTransaction()
							await this.persistence.write(draft)
						}
						recoveredState = draft
						recoveredEvents = recovery.events
						recoveredRecordCount = recovery.recordCount
					},
					{ operation: "recovery", queueWaitMs },
				)
				this.state = recoveredState
				this.validatedState = undefined
				this.completeOwnerLeaseRecovery(ownerLeaseRecovery)
				this.publish(recoveredEvents)
				return recoveredRecordCount
			},
			{ operation: "recovery" },
		)
	}

	getSnapshot(): AgentControlState {
		this.assertInitialized()
		return clone(this.state)
	}

	/**
	 * Permanently remove one managed-agent tree after its owning root task is
	 * explicitly deleted. No time-based pruning is used because retained mailbox
	 * and verification records remain audit evidence while task history exists.
	 */
	async purgeRoot(rootTaskId: string): Promise<boolean> {
		this.assertInitialized()
		if (!rootTaskId.trim()) throw new Error("A root task ID is required")
		// Legacy IDs can contain colons. Match the entire key using its stored recipient.
		const isRootCursor = ([key, cursor]: [string, AgentMailboxCursor]) =>
			key === `${rootTaskId}:${cursor.recipientTaskId}` ||
			(!key.includes(":") && key === this.cursorKey(rootTaskId, cursor.recipientTaskId))
		const hasRetainedState = (state: AgentControlState) =>
			state.agents.some((record) => record.rootTaskId === rootTaskId) ||
			state.tombstones.some((record) => record.rootTaskId === rootTaskId) ||
			state.mailbox.some((entry) => entry.rootTaskId === rootTaskId) ||
			Object.hasOwn(state.humanReadCursors ?? {}, rootTaskId) ||
			Object.entries(state.mailboxCursors).some(isRootCursor) ||
			state.verificationObligations.some((obligation) => obligation.rootTaskId === rootTaskId)

		// Preserve the existing no-write fast path for in-process persistence.
		// File-backed persistence must inspect durable state while holding its
		// cross-process transaction boundary.
		if (!this.persistence.withTransaction && !hasRetainedState(this.state)) return false

		const purged = await this.transact((draft) => {
			if (!hasRetainedState(draft)) return false
			this.assertTreeOwned(draft, rootTaskId, "purge its root")
			draft.agents = draft.agents.filter((record) => record.rootTaskId !== rootTaskId)
			draft.tombstones = draft.tombstones.filter((record) => record.rootTaskId !== rootTaskId)
			draft.mailbox = draft.mailbox.filter((entry) => entry.rootTaskId !== rootTaskId)
			if (draft.humanReadCursors) delete draft.humanReadCursors[rootTaskId]
			draft.mailboxCursors = Object.fromEntries(
				Object.entries(draft.mailboxCursors).filter((entry) => !isRootCursor(entry)),
			)
			draft.verificationObligations = draft.verificationObligations.filter(
				(obligation) => obligation.rootTaskId !== rootTaskId,
			)
			return true
		})
		if (purged) {
			for (const [claimId, settlement] of this.pendingMailboxClaimSettlements) {
				if (settlement.rootTaskId === rootTaskId) this.pendingMailboxClaimSettlements.delete(claimId)
			}
		}
		return purged
	}

	/** Wait outside the transaction queues without cancelling the shared prerequisite. */
	async waitForTransactionPrerequisite(
		prerequisite: Promise<unknown> | undefined,
		options: AgentControlTransactionOptions = {},
	): Promise<AgentControlTransactionOptions> {
		if (!prerequisite) return options
		const startedAt = performance.now()
		const diagnostic = createTransactionDiagnostic(options)
		const elapsedBeforeWait = diagnostic.queueWaitMs
		const timeoutMs = this.persistence.transactionWaitTimeoutMs ?? DEFAULT_TRANSACTION_WAIT_TIMEOUT_MS
		const remainingMs = Math.max(0, timeoutMs - elapsedBeforeWait)
		let sharedFailure = false
		try {
			throwIfTransactionCancelled(options.signal)
			if (remainingMs === 0) {
				throw new AgentControlTransactionError("Agent control prerequisite wait expired", "ELOCKED")
			}
			await new Promise<void>((resolve, reject) => {
				let settled = false
				const settle = (complete: () => void) => {
					if (settled) return
					settled = true
					clearTimeout(timer)
					options.signal?.removeEventListener("abort", abort)
					complete()
				}
				const abort = () =>
					settle(() =>
						reject(
							new AgentControlTransactionError(
								"Agent control transaction acquisition was cancelled",
								"ABORT_ERR",
							),
						),
					)
				const timer = setTimeout(
					() =>
						settle(() =>
							reject(
								new AgentControlTransactionError("Agent control prerequisite wait expired", "ELOCKED"),
							),
						),
					remainingMs,
				)
				options.signal?.addEventListener("abort", abort, { once: true })
				// Both handlers remain attached after a caller leaves, so a late shared
				// rejection is observed without changing the shared writer's outcome.
				void prerequisite.then(
					() => settle(resolve),
					(error: unknown) =>
						settle(() => {
							sharedFailure = true
							reject(error)
						}),
				)
				if (options.signal?.aborted) abort()
			})
			throwIfTransactionCancelled(options.signal)
			const queueWaitMs = elapsedBeforeWait + Math.max(0, performance.now() - startedAt)
			if (queueWaitMs >= timeoutMs) {
				throw new AgentControlTransactionError("Agent control prerequisite wait expired", "ELOCKED")
			}
			return { ...options, queueWaitMs }
		} catch (error) {
			// A shared failure belongs to its original writer. Only this caller's
			// admission rejection gets a new bounded diagnostic here.
			if (!sharedFailure && error instanceof AgentControlTransactionError) {
				diagnostic.queueWaitMs = elapsedBeforeWait + Math.max(0, performance.now() - startedAt)
				diagnostic.outcome = error.code === "ABORT_ERR" ? "cancelled" : "error"
				error.diagnostic = { ...diagnostic }
				try {
					if (this.persistence.reportTransactionDiagnostic)
						this.persistence.reportTransactionDiagnostic(diagnostic)
					else logTransactionDiagnostic(diagnostic)
				} catch {
					// An observer cannot replace the admission rejection.
				}
			}
			throw error
		}
	}

	/** Register the primary parent even when it is not managed as a subagent run. */
	async ensureRoot(input: EnsureRootInput, options?: AgentControlTransactionOptions): Promise<AgentRecord> {
		return this.transact((draft) => clone(this.ensureRootInDraft(draft, input)), options)
	}

	private ensureRootInDraft(draft: AgentControlState, input: EnsureRootInput): AgentRecord {
		const existing = draft.agents.find((record) => record.taskId === input.taskId)
		if (existing) {
			if (existing.role !== "root" || existing.rootTaskId !== input.taskId || existing.path !== "/root") {
				throw new Error(`Task ${input.taskId} is already registered as a non-root agent`)
			}
			this.assertRecordOwned(draft, existing, "operate this root task")
			this.claimRecordOwnership(existing)
			return existing
		}

		this.assertTaskIdAvailable(draft, input.taskId)
		const timestamp = this.now()
		const status = input.status ?? "running"
		const record: AgentRecord = {
			taskId: input.taskId,
			path: "/root",
			rootTaskId: input.taskId,
			groupId: input.groupId,
			nickname: input.nickname?.trim() || "root",
			role: "root",
			objective: input.objective ?? "",
			status,
			createdAt: timestamp,
			updatedAt: timestamp,
			startedAt: status === "running" ? timestamp : undefined,
			interruptedAt: status === "interrupted" ? timestamp : undefined,
			...(this.hasOwnerLeases() && ACTIVE_STATUSES.has(status) ? { runtimeOwnerId: this.runtimeOwnerId } : {}),
			snapshot: input.snapshot ? clone(input.snapshot) : undefined,
		}
		draft.agents.push(record)
		return record
	}

	get usesDurableTransactions(): boolean {
		return this.persistence.withTransaction !== undefined
	}

	/**
	 * Certify a no-op at one durable read, including the same root ownership check/adoption
	 * as ordinary reconciliation. Real transitions still use the ordered per-Worker writer.
	 */
	async confirmWorkerVerificationObservations(
		root: EnsureRootInput,
		observations: readonly WorkerVerificationObservation[],
		options?: AgentControlTransactionOptions,
	): Promise<boolean> {
		return this.transact((draft) => {
			this.ensureRootInDraft(draft, root)
			return observations.every((item) => {
				const id = parentVerificationObligationId(item.changeSet.id)
				const obligation = draft.verificationObligations.find((row) => row.id === id)
				if (!obligation) return false
				const worker = this.resolveRecord(draft, item.workerTaskId, root.taskId)
				const input = {
					rootTaskId: root.taskId,
					parentTaskId: root.taskId,
					workerTaskId: item.workerTaskId,
					workerNickname: item.workerNickname,
					workerPath: worker?.path,
					groupId: item.groupId,
					changeSet: item.changeSet,
				}
				if (
					!this.matchesVerificationIdentity(obligation, input) ||
					this.changeSetWouldAdvance(obligation, input)
				)
					return false
				const summary = summarizeParentVerification(
					this.selectVerificationObligations(draft, {
						rootTaskId: root.taskId,
						workerTaskId: item.workerTaskId,
					}),
				)
				return (
					isDeepStrictEqual(item.summary, summary) &&
					item.requiresParentVerification ===
						Boolean(summary && (summary.blocking || summary.status === "required"))
				)
			})
		}, options)
	}

	async createAgent(input: CreateAgentInput): Promise<AgentRecord> {
		return this.transact((draft) => {
			this.assertTaskIdAvailable(draft, input.taskId)
			const parent = draft.agents.find((record) => record.taskId === input.parentTaskId)
			if (!parent) {
				throw new Error(
					`Parent agent ${input.parentTaskId} is not registered; call ensureRoot first when it is the primary task`,
				)
			}
			if (input.rootTaskId && input.rootTaskId !== parent.rootTaskId) {
				throw new Error(`Root task ${input.rootTaskId} does not match parent root ${parent.rootTaskId}`)
			}
			if (!ACTIVE_STATUSES.has(parent.status)) {
				throw new Error(`Parent agent ${parent.path} cannot create a child while status is ${parent.status}`)
			}
			this.assertRecordOwned(draft, parent, "create a child")
			this.claimRecordOwnership(parent)

			const timestamp = this.now()
			const status = input.status ?? "pending"
			const record: AgentRecord = {
				taskId: input.taskId,
				path: this.allocatePath(draft, parent.rootTaskId, parent.path, input.nickname),
				parentTaskId: parent.taskId,
				parentPath: parent.path,
				rootTaskId: parent.rootTaskId,
				groupId: input.groupId,
				nickname: input.nickname.trim() || "agent",
				role: input.role,
				objective: input.objective,
				status,
				createdAt: timestamp,
				updatedAt: timestamp,
				startedAt: status === "running" ? timestamp : undefined,
				interruptedAt: status === "interrupted" ? timestamp : undefined,
				finishedAt: TERMINAL_STATUSES.has(status) ? timestamp : undefined,
				...(this.hasOwnerLeases() && ACTIVE_STATUSES.has(status)
					? { runtimeOwnerId: this.runtimeOwnerId }
					: {}),
				snapshot: input.snapshot ? clone(input.snapshot) : undefined,
			}
			draft.agents.push(record)
			return clone(record)
		})
	}

	async updateAgentStatus(
		target: string,
		status: AgentLifecycleStatus,
		input: UpdateAgentStatusInput = {},
		rootTaskId?: string,
		options?: AgentControlTransactionOptions,
	): Promise<AgentRecord> {
		return this.transact((draft) => {
			return clone(this.applyAgentStatusTransition(draft, target, status, input, rootTaskId))
		}, options)
	}

	/** Commit a lifecycle transition and its parent mailbox event in one durable transaction. */
	async updateAgentStatusAndAppendEvent(
		target: string,
		status: AgentLifecycleStatus,
		input: UpdateAgentStatusInput,
		eventInput: AppendAgentMailboxEventInput,
		rootTaskId?: string,
	): Promise<{ record: AgentRecord; event: AgentMailboxEntry; appended: boolean }> {
		return this.transact((draft) => {
			if (eventInput.eventId) {
				const existing = draft.mailbox.find((entry) => entry.eventId === eventInput.eventId)
				if (existing) {
					this.assertIdempotentEvent(existing, eventInput)
					const current = this.requireMutableRecord(draft, target, rootTaskId)
					this.assertRecordOwned(draft, current, "replay its lifecycle")
					const eventTarget =
						existing.kind === "followup"
							? existing.recipientTaskId
							: (existing.senderTaskId ?? existing.recipientTaskId)
					if (current.rootTaskId !== existing.rootTaskId || current.taskId !== eventTarget) {
						throw new Error(`Mailbox event ID ${existing.eventId} belongs to a different agent lifecycle`)
					}
					// A committed event cannot replay an old transition over a successor turn.
					// Only a rolled-back, unlaunched follow-up retains authority to readmit
					// the same receipt; starting its runner consumes that explicit authority.
					const readmitFollowup =
						existing.kind === "followup" &&
						status === "pending" &&
						input.pendingFollowupEventId === existing.eventId &&
						current.pendingFollowupEventId === existing.eventId &&
						CLOSABLE_STATUSES.has(current.status)
					const record = readmitFollowup
						? this.applyAgentStatusTransition(draft, target, status, input, rootTaskId)
						: current
					return { record: clone(record), event: clone(existing), appended: false }
				}
			}
			const record = this.applyAgentStatusTransition(draft, target, status, input, rootTaskId)
			const event = this.appendNewMailboxEvent(draft, eventInput)
			return { record: clone(record), event: clone(event), appended: true }
		})
	}

	private applyAgentStatusTransition(
		draft: AgentControlState,
		target: string,
		status: AgentLifecycleStatus,
		input: UpdateAgentStatusInput,
		rootTaskId?: string,
	): AgentRecord {
		const record = this.requireMutableRecord(draft, target, rootTaskId)
		this.assertRecordOwned(draft, record, "update its lifecycle")
		const timestamp = input.at ?? this.now()
		if (record.status !== status && !ALLOWED_TRANSITIONS[record.status].has(status)) {
			throw new Error(`Invalid agent lifecycle transition ${record.status} -> ${status} for ${record.path}`)
		}
		if (input.terminalResult && input.terminalResult.status !== status) {
			throw new Error(
				`Terminal result status ${input.terminalResult.status} does not match agent status ${status}`,
			)
		}
		if (input.terminalResult && !TERMINAL_STATUSES.has(status)) {
			throw new Error(`Agent status ${status} cannot contain terminal result metadata`)
		}
		if (input.groupId !== undefined) {
			if (status !== "pending" || record.role === "root" || !input.groupId.trim()) {
				throw new Error("A child continuation group can only be assigned during pending admission")
			}
			record.groupId = input.groupId
		}

		const newAdmission = status === "pending" && record.status !== "pending"
		record.status = status
		this.claimRecordOwnership(record)
		record.updatedAt = timestamp
		if (input.pendingFollowupEventId === null) delete record.pendingFollowupEventId
		else if (input.pendingFollowupEventId !== undefined)
			record.pendingFollowupEventId = input.pendingFollowupEventId
		if (input.snapshot) this.replaceAgentSnapshot(record, input.snapshot, newAdmission)
		else if (newAdmission && record.snapshot?.metadata) delete record.snapshot.metadata.sharedWorkspaceChangedFiles
		if (ACTIVE_STATUSES.has(status) && record.snapshot) {
			delete record.snapshot.stopReason
			if (Object.keys(record.snapshot).length === 0) delete record.snapshot
		}
		if (status === "running") record.startedAt ??= timestamp
		if (status === "interrupted") record.interruptedAt = timestamp
		if (status === "pending") {
			delete record.finishedAt
			delete record.interruptedAt
			delete record.terminalResult
		}
		if (TERMINAL_STATUSES.has(status)) {
			record.finishedAt = timestamp
			record.terminalResult = input.terminalResult
				? clone(input.terminalResult)
				: { status: status as AgentTerminalResultMetadata["status"], completedAt: timestamp }
		}
		return record
	}

	/** Restore only the unlaunched admission that still owns this pending row. */
	async rollbackAgentFollowup(previous: AgentRecord, eventId: string): Promise<boolean> {
		return this.transact((draft) => {
			const index = draft.agents.findIndex(
				(record) => record.taskId === previous.taskId && record.rootTaskId === previous.rootTaskId,
			)
			const record = draft.agents[index]
			if (!record || record.status !== "pending" || record.pendingFollowupEventId !== eventId) return false
			this.assertRecordOwned(draft, record, "roll back follow-up admission")
			if (!CLOSABLE_STATUSES.has(previous.status))
				throw new Error("Follow-up rollback requires a terminal record")
			// The mailbox instruction remains authoritative even though no runner started.
			draft.agents[index] = { ...clone(previous), pendingFollowupEventId: eventId }
			return true
		})
	}

	async updateAgentSnapshot(
		target: string,
		snapshot: AgentRuntimeSnapshot,
		rootTaskId?: string,
	): Promise<AgentRecord> {
		return this.transact((draft) => {
			const record = this.requireMutableRecord(draft, target, rootTaskId)
			this.assertRecordOwned(draft, record, "update its runtime snapshot")
			this.claimRecordOwnership(record)
			this.replaceAgentSnapshot(record, snapshot)
			record.updatedAt = this.now()
			return clone(record)
		})
	}

	private replaceAgentSnapshot(record: AgentRecord, snapshot: AgentRuntimeSnapshot, newAdmission = false): void {
		const changedFiles = record.snapshot?.metadata?.sharedWorkspaceChangedFiles
		record.snapshot = clone(snapshot)
		if (newAdmission) {
			if (record.snapshot.metadata) delete record.snapshot.metadata.sharedWorkspaceChangedFiles
		} else if (changedFiles !== undefined) {
			record.snapshot.metadata = { ...record.snapshot.metadata, sharedWorkspaceChangedFiles: clone(changedFiles) }
		}
	}

	resolveTarget(target: string, options: ResolveAgentTargetOptions = {}): ResolvedAgentTarget | undefined {
		this.assertInitialized()
		const record = this.resolveRecord(this.state, target, options.rootTaskId)
		if (record) {
			return { closed: false, record: clone(record) }
		}
		if (!options.includeClosed) {
			return undefined
		}
		const tombstone = this.resolveTombstone(this.state, target, options.rootTaskId)
		return tombstone ? { closed: true, tombstone: clone(tombstone) } : undefined
	}

	getAgent(target: string, rootTaskId?: string): AgentRecord | undefined {
		const resolved = this.resolveTarget(target, { rootTaskId })
		return resolved && !resolved.closed ? resolved.record : undefined
	}

	/** Codex b75d1e8 V2 resolves relative names from the caller; authority is checked by the host afterward. */
	resolveAgentReference(callerTaskId: string, target: string, rootTaskId?: string): AgentRecord | undefined {
		this.assertInitialized()
		const caller = this.getAgent(callerTaskId, rootTaskId)
		if (!caller) return undefined
		const byId = this.state.agents.find(
			(record) => record.taskId === target && record.rootTaskId === caller.rootTaskId,
		)
		if (byId) return clone(byId)
		let canonical: string
		try {
			canonical = resolveAgentPathReference(caller.path, target)
		} catch {
			// Legacy callsigns and saved IDs need not use V2's lowercase path syntax.
			return target.includes("/") ? undefined : this.getAgent(target, caller.rootTaskId)
		}
		const exact = this.getAgent(canonical, caller.rootTaskId)
		if (exact) return exact
		const segments = canonical.split("/").slice(2)
		const records = new Map(this.state.agents.map((record) => [record.taskId, record]))
		const aliases = this.state.agents.filter((record) => {
			if (record.rootTaskId !== caller.rootTaskId) return false
			let current: AgentRecord | undefined = record
			const seen = new Set<string>()
			for (let index = segments.length - 1; index >= 0; index--) {
				if (!current?.parentTaskId || seen.has(current.taskId)) return false
				seen.add(current.taskId)
				const persistedName = current.path.split("/").at(-1)
				if (segments[index] !== persistedName && segments[index] !== current.nickname) return false
				current = records.get(current.parentTaskId)
			}
			return current?.taskId === caller.rootTaskId
		})
		if (aliases.length > 1)
			throw new Error(`Agent reference ${target} is ambiguous; provide a task ID or canonical path`)
		if (aliases[0]) return clone(aliases[0])
		return target.includes("/") ? undefined : this.getAgent(target, caller.rootTaskId)
	}

	listAgents(options: ListAgentsOptions = {}): AgentRecord[] {
		this.assertInitialized()
		const statuses = options.statuses ? new Set(options.statuses) : undefined
		return this.state.agents
			.filter((record) => !options.rootTaskId || record.rootTaskId === options.rootTaskId)
			.filter((record) => !options.parentTaskId || record.parentTaskId === options.parentTaskId)
			.filter((record) => options.includeRoot !== false || record.role !== "root")
			.filter((record) => !statuses || statuses.has(record.status))
			.sort((left, right) => left.path.localeCompare(right.path) || left.createdAt - right.createdAt)
			.map(clone)
	}

	listClosedAgents(rootTaskId: string): ClosedAgentTombstone[] {
		this.assertInitialized()
		return this.state.tombstones
			.filter((record) => record.rootTaskId === rootTaskId && record.taskId !== rootTaskId)
			.map(clone)
	}

	listChildren(parent: string, rootTaskId?: string): AgentRecord[] {
		const parentRecord = this.getAgent(parent, rootTaskId)
		if (!parentRecord) {
			throw new Error(`Unknown parent agent target: ${parent}`)
		}
		return this.listAgents({ rootTaskId: parentRecord.rootTaskId, parentTaskId: parentRecord.taskId })
	}

	/** Return detached records in stable parent-before-child order, including active descendants of idle parents. */
	listDescendants(parent: string, rootTaskId?: string, selection: "all" | "active" = "all"): AgentRecord[] {
		this.assertInitialized()
		const parentRecord = this.resolveRecord(this.state, parent, rootTaskId)
		if (!parentRecord) {
			throw new Error(`Unknown parent agent target: ${parent}`)
		}

		const byParent = new Map<string, AgentRecord[]>()
		for (const record of this.state.agents) {
			if (record.rootTaskId !== parentRecord.rootTaskId || !record.parentTaskId) continue
			const children = byParent.get(record.parentTaskId)
			if (children) children.push(record)
			else byParent.set(record.parentTaskId, [record])
		}

		const descendants: AgentRecord[] = []
		const visit = (taskId: string) => {
			const children = byParent.get(taskId)
			if (!children) return
			children.sort((left, right) => left.path.localeCompare(right.path) || left.createdAt - right.createdAt)
			for (const child of children) {
				if (selection === "all" || ACTIVE_STATUSES.has(child.status)) descendants.push(clone(child))
				visit(child.taskId)
			}
		}
		visit(parentRecord.taskId)
		return descendants
	}

	isDescendant(parent: string, candidate: string, rootTaskId?: string): boolean {
		const parentRecord = this.getAgent(parent, rootTaskId)
		const candidateRecord = this.getAgent(candidate, parentRecord?.rootTaskId ?? rootTaskId)
		if (!parentRecord || !candidateRecord || parentRecord.rootTaskId !== candidateRecord.rootTaskId) return false

		let cursor: AgentRecord | undefined = candidateRecord
		const visited = new Set<string>()
		while (cursor.parentTaskId) {
			if (cursor.parentTaskId === parentRecord.taskId) return true
			if (visited.has(cursor.parentTaskId)) return false
			visited.add(cursor.parentTaskId)
			cursor = this.getAgent(cursor.parentTaskId, parentRecord.rootTaskId)
			if (!cursor) return false
		}
		return false
	}

	getVerificationObligations(
		options: {
			rootTaskId?: string
			parentTaskId?: string
			workerTaskId?: string
		} = {},
	): ParentVerificationObligation[] {
		this.assertInitialized()
		return this.selectVerificationObligations(this.state, options).map(clone)
	}
	private selectVerificationObligations(
		state: AgentControlState,
		options: {
			rootTaskId?: string
			parentTaskId?: string
			workerTaskId?: string
		} = {},
	): ParentVerificationObligation[] {
		return state.verificationObligations
			.filter((item) => !options.rootTaskId || item.rootTaskId === options.rootTaskId)
			.filter((item) => !options.parentTaskId || item.parentTaskId === options.parentTaskId)
			.filter((item) => !options.workerTaskId || item.workerTaskId === options.workerTaskId)
			.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
	}

	getWorkerVerificationSummary(workerTaskId: string, rootTaskId?: string): ParentVerificationSummary | undefined {
		return summarizeParentVerification(this.getVerificationObligations({ rootTaskId, workerTaskId }))
	}

	getParentCompletionDecision(
		parentTaskId: string,
		rootTaskId?: string,
		activeBackgroundExecutionIds: readonly string[] = [],
	): ParentCompletionDecision {
		return decideParentCompletion(
			this.getVerificationObligations({ rootTaskId, parentTaskId }),
			activeBackgroundExecutionIds,
		)
	}

	/** Actual primary file changes extend the existing ledger, independently of provider history. */
	async reservePrimaryMutation(
		parentTaskId: string,
		rootTaskId: string,
		workspacePath: string,
		token: string,
		options?: AgentControlTransactionOptions,
	): Promise<void> {
		await this.transact(
			(draft) => {
				this.assertParentMutationOwned(draft, parentTaskId, rootTaskId, "reserve primary mutation")
				const id = `primary-change:${parentTaskId}`
				const at = this.now()
				let obligation = draft.verificationObligations.find((item) => item.id === id)
				if (!obligation) {
					obligation = {
						id,
						changeSetId: id,
						origin: "primary",
						rootTaskId,
						parentTaskId,
						workspacePath,
						workerTaskId: parentTaskId,
						workerNickname: "Primary agent",
						groupId: id,
						changedFiles: [],
						status: "pending",
						createdAt: at,
						updatedAt: at,
						appliedAt: at,
						fileVersions: {},
						contentVersion: 1,
						contentFingerprint: verificationFingerprint({}),
					}
					draft.verificationObligations.push(obligation)
				}
				obligation.mutationReservations = [...new Set([...(obligation.mutationReservations ?? []), token])]
				obligation.status = "pending"
				obligation.updatedAt = at
				obligation.reason = "An admitted workspace mutation has not published its final content receipt."
			},
			{ ...options, operation: "reserve-primary-mutation" },
		)
	}

	/** Release only after the final content receipt is durable (including proven no-ops/denials). */
	async releasePrimaryMutation(
		parentTaskId: string,
		rootTaskId: string,
		token: string,
		observationIncomplete = false,
	): Promise<void> {
		await this.transact((draft) => {
			this.assertParentMutationOwned(draft, parentTaskId, rootTaskId, "settle primary mutation")
			if (observationIncomplete) {
				const obligation = draft.verificationObligations.find(
					(item) => item.id === `primary-change:${parentTaskId}`,
				)
				if (!obligation?.mutationReservations?.includes(token))
					throw new Error("Primary mutation release did not match an active reservation")
				obligation.observationIncomplete = true
				obligation.reason = "Command completed; its complete workspace diff was unavailable."
				obligation.contentVersion = (obligation.contentVersion ?? 0) + 1
				delete obligation.verification
				delete obligation.verifiedChecks
				this.invalidateAppliedWorkerEvidence(draft, parentTaskId, this.now())
			}
			if (!this.settlePrimaryMutationReservation(draft, parentTaskId, token)) {
				throw new Error("Primary mutation release did not match an active reservation")
			}
		})
	}

	/** Record a final content receipt, optionally settling its reservation atomically. */
	async recordPrimaryMutation(input: RecordPrimaryMutationInput): Promise<ParentVerificationObligation | undefined> {
		if (Object.keys(input.fileVersions).length === 0) return undefined
		return this.transact((draft) => {
			this.assertParentMutationOwned(draft, input.parentTaskId, input.rootTaskId, "record primary changes")
			const id = `primary-change:${input.parentTaskId}`
			const at = input.at ?? this.now()
			let obligation = draft.verificationObligations.find((item) => item.id === id)
			if (
				input.reservationToken !== undefined &&
				!obligation?.mutationReservations?.includes(input.reservationToken)
			) {
				throw new Error("Primary mutation receipt did not match an active reservation")
			}
			if (!obligation) {
				obligation = {
					id,
					changeSetId: id,
					origin: "primary",
					rootTaskId: input.rootTaskId,
					parentTaskId: input.parentTaskId,
					workerTaskId: input.parentTaskId,
					workerNickname: "Primary agent",
					groupId: id,
					changedFiles: [],
					status: "pending",
					createdAt: at,
					updatedAt: at,
					appliedAt: at,
				}
				draft.verificationObligations.push(obligation)
			}
			const requirements = input.verificationRequirements
				? { ...obligation.verificationRequirements, ...input.verificationRequirements }
				: obligation.verificationRequirements
			const receiptFiles = { ...obligation.fileVersions, ...input.dependencyVersions, ...input.fileVersions }
			const boundedFiles = Object.fromEntries(
				Object.entries(receiptFiles)
					.sort(([a], [b]) => a.localeCompare(b))
					.slice(0, 256),
			)
			if (Object.keys(receiptFiles).length > 256) obligation.observationIncomplete = true
			this.updateVerificationContent(obligation, input.workspacePath, boundedFiles, at, requirements)
			obligation.changedFiles = [...new Set([...obligation.changedFiles, ...Object.keys(input.fileVersions)])]
				.sort()
				.filter((file) => Object.hasOwn(boundedFiles, file))
			if (input.scopeUnresolved) {
				obligation.scopeUnresolved = true
				obligation.status = "pending"
				obligation.reason = "The workspace effects of an earlier operation could not be verified."
				delete obligation.verification
				delete obligation.verifiedChecks
			}
			this.invalidateAppliedWorkerEvidence(
				draft,
				input.parentTaskId,
				at,
				input.scopeUnresolved ? undefined : input.fileVersions,
			)
			// A final content receipt and its admitted reservation must share one
			// durable transaction. Otherwise a projection failure after this write can
			// strand a reservation even though the receipt is already complete.
			if (input.reservationToken !== undefined) {
				if (!this.settlePrimaryMutationReservation(draft, input.parentTaskId, input.reservationToken)) {
					throw new Error("Primary mutation receipt failed to settle its active reservation")
				}
			}
			if (input.contributorTaskId !== undefined && !input.scopeUnresolved) {
				const contributor = this.requireMutableRecord(draft, input.contributorTaskId, input.rootTaskId)
				const owner = this.requireMutableRecord(draft, input.parentTaskId, input.rootTaskId)
				if (!contributor.path.startsWith(`${owner.path}/`)) {
					throw new Error("Shared-workspace mutation contributor must be a descendant of its receipt owner")
				}
				let current: AgentRecord | undefined = contributor
				while (current && current.taskId !== owner.taskId) {
					this.assertRecordOwned(draft, current, "attribute its workspace mutation")
					const previous = current.snapshot?.metadata?.sharedWorkspaceChangedFiles
					const changedFiles = [
						...new Set([
							...(Array.isArray(previous)
								? previous.filter((file): file is string => typeof file === "string")
								: []),
							...Object.keys(input.fileVersions),
						]),
					]
						.sort()
						.slice(0, 256)
					current.snapshot = {
						...current.snapshot,
						metadata: { ...current.snapshot?.metadata, sharedWorkspaceChangedFiles: changedFiles },
					}
					const parentTaskId: string | undefined = current.parentTaskId
					current = draft.agents.find((agent) => agent.taskId === parentTaskId)
				}
			}
			return clone(obligation)
		})
	}

	/** Without a complete set of changed paths, any applied Worker's earlier checks may be stale. */
	private invalidateAppliedWorkerEvidence(
		draft: AgentControlState,
		parentTaskId: string,
		at: number,
		changedFiles?: Record<string, string>,
	): void {
		for (const worker of draft.verificationObligations) {
			if (worker.origin === "primary" || worker.parentTaskId !== parentTaskId || worker.appliedAt === undefined)
				continue
			if (changedFiles && !worker.changedFiles.some((file) => Object.hasOwn(changedFiles, file))) continue
			if (changedFiles) worker.appliedAt = at
			worker.status = "pending"
			worker.contentVersion = (worker.contentVersion ?? 0) + 1
			worker.updatedAt = at
			worker.reason = changedFiles
				? "Parent edits changed this applied change set; earlier command evidence is no longer current."
				: "A later workspace operation had unknown effects. Earlier Worker command evidence is no longer current."
			delete worker.verification
			delete worker.verifiedChecks
		}
	}

	/** Settle one reservation after its final receipt has been added to the draft. */
	private settlePrimaryMutationReservation(draft: AgentControlState, parentTaskId: string, token: string): boolean {
		const obligation = draft.verificationObligations.find((item) => item.id === `primary-change:${parentTaskId}`)
		if (!obligation?.mutationReservations?.includes(token)) return false
		obligation.mutationReservations = obligation.mutationReservations.filter((item) => item !== token)
		if (obligation.mutationReservations.length > 0) return true
		if (obligation.changedFiles.length === 0 && !obligation.scopeUnresolved && !obligation.observationIncomplete) {
			draft.verificationObligations = draft.verificationObligations.filter((item) => item !== obligation)
			return true
		}
		obligation.status = obligation.scopeUnresolved
			? "pending"
			: obligation.verification?.status === "passed" && hasVerificationCoverage(obligation)
				? "satisfied"
				: obligation.verification?.status === "failed"
					? "failed"
					: "pending"
		obligation.updatedAt = this.now()
		return true
	}

	/**
	 * Invalidate optional process evidence after a content snapshot cannot be refreshed.
	 * The change-set identity is explicit so this cannot manufacture a primary-only
	 * obligation or accidentally invalidate a sibling change set.
	 */
	async invalidateVerificationEvidence(
		parentTaskId: string,
		changeSetId: string,
		rootTaskId: string,
		expectedEvidence?: { executionId?: string; contentVersion: number },
	): Promise<boolean> {
		return this.transact((draft) => {
			this.assertParentMutationOwned(draft, parentTaskId, rootTaskId, "invalidate verification evidence")
			const obligation = draft.verificationObligations.find(
				(item) =>
					item.parentTaskId === parentTaskId &&
					item.changeSetId === changeSetId &&
					item.rootTaskId === rootTaskId,
			)
			if (!obligation || obligation.appliedAt === undefined) return false
			// A filesystem observation may wait behind a newer receipt transaction.
			// Compare its identity while holding the ledger transaction, not before it.
			if (
				expectedEvidence &&
				(obligation.verification?.executionId !== expectedEvidence.executionId ||
					obligation.contentVersion !== expectedEvidence.contentVersion)
			)
				return false
			const reason = "Optional verification evidence could not be revalidated against current content."
			if (!obligation.verification && obligation.reason === reason) return false
			obligation.status = "pending"
			obligation.contentVersion = (obligation.contentVersion ?? 0) + 1
			obligation.updatedAt = this.now()
			obligation.reason = reason
			delete obligation.verification
			delete obligation.verifiedChecks
			return true
		})
	}

	async reconcileVerificationContent(
		parentTaskId: string,
		changeSetId: string,
		workspacePath: string,
		fileVersions: Record<string, string>,
		rootTaskId?: string,
		verificationRequirements?: ParentVerificationObligation["verificationRequirements"],
	): Promise<ParentVerificationObligation | undefined> {
		return this.transact((draft) => {
			this.assertParentMutationOwned(draft, parentTaskId, rootTaskId, "reconcile verification content")
			const obligation = draft.verificationObligations.find(
				(item) =>
					item.parentTaskId === parentTaskId &&
					item.changeSetId === changeSetId &&
					(!rootTaskId || item.rootTaskId === rootTaskId),
			)
			if (!obligation || obligation.appliedAt === undefined) return undefined
			if (obligation.changedFiles.some((file) => !Object.hasOwn(fileVersions, file))) {
				throw new Error("Verification content snapshot does not cover every changed file")
			}
			this.updateVerificationContent(
				obligation,
				workspacePath,
				fileVersions,
				this.now(),
				verificationRequirements,
			)
			return clone(obligation)
		})
	}

	private updateVerificationContent(
		obligation: ParentVerificationObligation,
		workspacePath: string,
		files: Record<string, string>,
		at: number,
		verificationRequirements = obligation.verificationRequirements,
	): void {
		if (Object.keys(files).length > 256) throw new Error("Verification change scope exceeds 256 files")
		const fingerprint = verificationFingerprint(files)
		if (
			obligation.contentFingerprint === fingerprint &&
			obligation.workspacePath === workspacePath &&
			isDeepStrictEqual(obligation.verificationRequirements, verificationRequirements)
		)
			return
		obligation.workspacePath = workspacePath
		obligation.fileVersions = { ...files }
		obligation.contentFingerprint = fingerprint
		obligation.contentVersion = (obligation.contentVersion ?? 0) + 1
		obligation.verificationRequirements = clone(verificationRequirements)
		obligation.status = "pending"
		obligation.appliedAt = at
		obligation.updatedAt = at
		obligation.reason =
			"Workspace content changed; optional command evidence has not been captured for this version."
		delete obligation.verification
		delete obligation.verifiedChecks
	}

	hasUnappliedWorkerVerification(workerTaskId: string, rootTaskId?: string): boolean {
		return this.getVerificationObligations({ rootTaskId, workerTaskId }).some(
			(obligation) => obligation.status === "required",
		)
	}

	/**
	 * Reconcile one persisted Worker change-set state into the durable obligation
	 * ledger. Replays are no-ops, and stale quarantined projections can never
	 * regress an already-applied obligation.
	 */
	async recordWorkerChangeSet(input: RecordWorkerChangeSetInput): Promise<RecordWorkerChangeSetResult> {
		this.assertInitialized()
		const changedFiles = [...new Set(input.changeSet.changedFiles)].sort()
		if (changedFiles.length === 0) return { changed: false }

		const obligationId = parentVerificationObligationId(input.changeSet.id)
		if (!this.persistence.withTransaction) {
			const before = this.state.verificationObligations.find((item) => item.id === obligationId)
			const wouldChange = !before || this.changeSetWouldAdvance(before, input)
			if (!wouldChange) return { obligation: clone(before), changed: false, previousStatus: before.status }
		}

		return this.transact((draft) => {
			this.assertParentMutationOwned(
				draft,
				input.parentTaskId,
				input.rootTaskId,
				"record Worker verification state",
			)
			const timestamp = input.at ?? this.now()
			let obligation = draft.verificationObligations.find((item) => item.id === obligationId)
			if (obligation && !this.changeSetWouldAdvance(obligation, input)) {
				return { obligation: clone(obligation), changed: false, previousStatus: obligation.status }
			}
			const previousStatus = obligation?.status
			if (obligation) {
				this.assertVerificationIdentity(obligation, input)
			} else {
				for (const previous of draft.verificationObligations) {
					if (
						previous.workerTaskId === input.workerTaskId &&
						previous.status === "required" &&
						previous.changeSetId !== input.changeSet.id
					) {
						previous.status = "superseded"
						previous.supersededByChangeSetId = input.changeSet.id
						previous.reason = "A newer Worker proposal replaced this unapplied change set."
						previous.updatedAt = timestamp
					}
				}

				obligation = {
					id: obligationId,
					rootTaskId: input.rootTaskId,
					parentTaskId: input.parentTaskId,
					workerTaskId: input.workerTaskId,
					workerPath: input.workerPath,
					workerNickname: input.workerNickname,
					groupId: input.groupId,
					changeSetId: input.changeSet.id,
					changedFiles,
					status: "required",
					createdAt: input.changeSet.createdAt,
					updatedAt: timestamp,
				}
				draft.verificationObligations.push(obligation)
			}

			obligation.workerPath = input.workerPath ?? obligation.workerPath
			obligation.workerNickname = input.workerNickname
			obligation.changedFiles = changedFiles
			this.applyChangeSetTransition(obligation, input, timestamp)
			return { obligation: clone(obligation), changed: true, previousStatus }
		})
	}

	/** Persist explicitly scoped terminal parent-command evidence against applied obligations. */
	async recordParentVerificationEvidence(
		parentTaskId: string,
		evidence: readonly ParentCommandVerificationEvidence[],
		rootTaskId?: string,
	): Promise<ParentVerificationObligation[]> {
		this.assertInitialized()
		const terminalEvidence = evidence
			.filter(
				(item): item is ParentCommandVerificationEvidence & { completedAt: number } =>
					item.status !== "running" && item.completedAt !== undefined,
			)
			.sort(
				(left, right) =>
					left.completedAt - right.completedAt || left.toolCallId.localeCompare(right.toolCallId),
			)
		if (terminalEvidence.length === 0) return []

		if (!this.persistence.withTransaction) {
			const candidates = this.state.verificationObligations.filter(
				(item) =>
					item.parentTaskId === parentTaskId &&
					(!rootTaskId || item.rootTaskId === rootTaskId) &&
					(item.status === "pending" ||
						item.status === "failed" ||
						(item.status === "satisfied" && item.contentVersion !== undefined)) &&
					item.appliedAt !== undefined,
			)
			const wouldChange = candidates.some((item) => {
				const selected = this.selectVerificationEvidence(item, terminalEvidence)
				if (!selected) return false
				const status = selected.evidence.status === "succeeded" ? "passed" : "failed"
				return (
					item.verification?.executionId !== selected.evidence.executionId ||
					item.verification.status !== status ||
					!isDeepStrictEqual(item.verifiedChecks, selected.verifiedChecks)
				)
			})
			if (!wouldChange) return []
		}

		return this.transact((draft) => {
			this.assertParentMutationOwned(draft, parentTaskId, rootTaskId, "record parent verification evidence")
			const changed: ParentVerificationObligation[] = []
			for (const obligation of draft.verificationObligations) {
				if (
					obligation.parentTaskId !== parentTaskId ||
					(rootTaskId && obligation.rootTaskId !== rootTaskId) ||
					(obligation.status !== "pending" &&
						obligation.status !== "failed" &&
						!(obligation.status === "satisfied" && obligation.contentVersion !== undefined))
				)
					continue

				const selected = this.selectVerificationEvidence(obligation, terminalEvidence)
				if (!selected) continue
				const status = selected.evidence.status === "succeeded" ? "passed" : "failed"
				if (
					obligation.verification?.executionId === selected.evidence.executionId &&
					obligation.verification.status === status &&
					isDeepStrictEqual(obligation.verifiedChecks, selected.verifiedChecks)
				)
					continue

				const captured = selected.evidence.verificationVersions?.[obligation.changeSetId]
				obligation.verifiedChecks = selected.verifiedChecks
				obligation.verification = {
					status,
					toolCallId: selected.evidence.toolCallId,
					executionId: selected.evidence.executionId,
					startedAt: selected.evidence.startedAt,
					completedAt: selected.evidence.completedAt,
					exitCode: selected.evidence.exitCode,
					signalName: selected.evidence.signalName,
					matchedFiles: selected.matchedFiles,
					...captured,
					cwd: selected.evidence.cwd,
				}
				const covered = hasVerificationCoverage(obligation)
				const processAssurance = captured?.assurance === "process"
				obligation.status = status === "failed" ? "failed" : covered ? "satisfied" : "pending"
				obligation.reason =
					status === "passed"
						? covered
							? processAssurance
								? "Current process evidence is associated with the applied change set and content."
								: "Legacy verification evidence satisfies the persisted advisory checks."
							: "A current legacy check passed; additional persisted advisory checks remain unverified."
						: processAssurance
							? "The latest associated process did not complete successfully."
							: "The latest persisted legacy check did not complete successfully."
				obligation.updatedAt = selected.evidence.completedAt
				changed.push(clone(obligation))
			}
			return changed
		})
	}

	/** Terminal and interrupted records remain queryable until this explicit close. */
	async closeAgent(
		target: string,
		rootTaskId?: string,
		budgetUsage?: ClosedAgentTombstone["budgetUsage"],
		orchestration?: ClosedAgentTombstone["orchestration"],
	): Promise<ClosedAgentTombstone> {
		return this.transact((draft) => {
			const record = this.requireMutableRecord(draft, target, rootTaskId)
			this.assertRecordOwned(draft, record, "close it")
			if (!CLOSABLE_STATUSES.has(record.status)) {
				throw new Error(`Agent ${record.path} cannot be closed while status is ${record.status}`)
			}
			if (draft.agents.some((candidate) => candidate.parentTaskId === record.taskId)) {
				throw new Error(`Agent ${record.path} cannot be closed while it has retained children`)
			}
			const retainedOrchestration = record.snapshot?.contextManifest?.orchestration ?? orchestration
			if (retainedOrchestration && retainedOrchestration.ancestry.rootTaskId !== record.rootTaskId) {
				throw new Error(`Agent ${record.path} retained orchestration from a different root`)
			}

			const tombstone: ClosedAgentTombstone = {
				taskId: record.taskId,
				path: record.path,
				parentTaskId: record.parentTaskId,
				rootTaskId: record.rootTaskId,
				status: record.status as ClosedAgentTombstone["status"],
				closedAt: this.now(),
				stopReason: record.terminalResult?.stopReason ?? record.snapshot?.stopReason,
				budgetUsage: {
					tokens: Math.max(
						budgetUsage?.tokens ?? 0,
						(record.terminalResult?.usage?.inputTokens ?? 0) +
							(record.terminalResult?.usage?.outputTokens ?? 0),
						(record.snapshot?.usage?.inputTokens ?? 0) + (record.snapshot?.usage?.outputTokens ?? 0),
					),
					cost: Math.max(
						budgetUsage?.cost ?? 0,
						record.terminalResult?.usage?.cost ?? 0,
						record.snapshot?.usage?.cost ?? 0,
					),
				},
				...(retainedOrchestration ? { orchestration: clone(retainedOrchestration) } : {}),
			}
			draft.agents = draft.agents.filter((candidate) => candidate.taskId !== record.taskId)
			draft.tombstones.push(tombstone)
			return clone(tombstone)
		})
	}

	private changeSetWouldAdvance(
		obligation: ParentVerificationObligation,
		input: RecordWorkerChangeSetInput,
	): boolean {
		this.assertVerificationIdentity(obligation, input)
		if (input.workerPath && input.workerPath !== obligation.workerPath) return true
		if (input.workerNickname !== obligation.workerNickname) return true
		if (!isDeepStrictEqual([...new Set(input.changeSet.changedFiles)].sort(), obligation.changedFiles)) return true
		if (input.changeSet.status === "applied") {
			return obligation.status === "required"
		}
		if (["discarded", "scope_violation", "unavailable"].includes(input.changeSet.status)) {
			return obligation.status === "required"
		}
		return false
	}

	private applyChangeSetTransition(
		obligation: ParentVerificationObligation,
		input: RecordWorkerChangeSetInput,
		timestamp: number,
	): void {
		if (input.changeSet.status === "applied") {
			if (["satisfied", "pending", "failed"].includes(obligation.status)) return
			obligation.status = "pending"
			obligation.review = {
				decision: "approved",
				source: input.reviewSource === "apply" ? "apply" : "recovered_application",
				recordedAt: timestamp,
			}
			obligation.appliedAt = timestamp
			obligation.updatedAt = timestamp
			obligation.reason = "Worker changes were reviewed and applied; parent verification is pending."
			delete obligation.verification
			delete obligation.supersededByChangeSetId
			return
		}

		if (["discarded", "scope_violation", "unavailable"].includes(input.changeSet.status)) {
			if (["satisfied", "pending", "failed"].includes(obligation.status)) return
			obligation.status = "not_applicable"
			obligation.review = {
				decision: "rejected",
				source: input.reviewSource === "discard" ? "discard" : "recovered_disposition",
				recordedAt: timestamp,
			}
			obligation.updatedAt = timestamp
			obligation.reason =
				input.changeSet.status === "discarded"
					? "The quarantined Worker proposal was explicitly discarded."
					: (input.changeSet.error ?? "The Worker proposal was not eligible for application.")
			delete obligation.appliedAt
			delete obligation.verification
			delete obligation.supersededByChangeSetId
			return
		}

		if (obligation.status === "required") {
			obligation.updatedAt = Math.max(obligation.updatedAt, timestamp)
			obligation.reason =
				input.changeSet.status === "conflicted"
					? "Worker changes remain quarantined because application conflicted."
					: "Worker changes remain quarantined until explicit review and application."
		}
	}

	private selectVerificationEvidence(
		obligation: ParentVerificationObligation,
		evidence: readonly (ParentCommandVerificationEvidence & { completedAt: number })[],
	):
		| {
				evidence: ParentCommandVerificationEvidence & { completedAt: number }
				matchedFiles: string[]
				verifiedChecks?: Record<string, string[]>
		  }
		| undefined {
		if (obligation.appliedAt === undefined) return undefined
		if (obligation.scopeUnresolved) return undefined
		if (obligation.mutationReservations?.length) return undefined
		const relevant = evidence.flatMap((item) => {
			if (item.startedAt < obligation.appliedAt!) return []
			if (!item.verificationChangeSetIds?.includes(obligation.changeSetId)) return []
			if (item.completedAt < item.startedAt) return []
			// Historical receipts retain their legacy reader. Newly admitted commands
			// always carry cwd and must upgrade an obligation through the scoped verifier.
			if (obligation.contentVersion === undefined && item.cwd) return []
			if (obligation.contentVersion !== undefined) {
				const captured = item.verificationVersions?.[obligation.changeSetId]
				if (
					!captured ||
					!item.cwd ||
					captured.contentVersion !== obligation.contentVersion ||
					captured.contentFingerprint !== obligation.contentFingerprint
				)
					return []
				if (!obligation.workspacePath || !path.isAbsolute(item.cwd) || !path.isAbsolute(captured.scopePath))
					return []
				const within = (root: string, candidate: string) => {
					const relative = path.relative(root, candidate)
					return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)
				}
				const matchedFiles = captured.matchedFiles ?? obligation.changedFiles
				if (
					matchedFiles.length === 0 ||
					!within(obligation.workspacePath, item.cwd) ||
					!within(obligation.workspacePath, captured.scopePath) ||
					!matchedFiles.every(
						(file) =>
							obligation.changedFiles.includes(file) &&
							within(captured.scopePath, path.resolve(obligation.workspacePath!, file)),
					)
				)
					return []
				if (item.status === "succeeded" && (item.exitCode !== 0 || item.signalName)) return []
				if (obligation.verification && item.completedAt < obligation.verification.completedAt) return []
			}
			return [
				{
					evidence: item,
					matchedFiles: [
						...(item.verificationVersions?.[obligation.changeSetId]?.matchedFiles ??
							obligation.changedFiles),
					],
				},
			]
		})
		if (relevant.length === 0) return undefined
		if (obligation.contentVersion === undefined)
			return relevant.find((item) => item.evidence.status === "succeeded") ?? relevant.at(-1)
		const verifiedChecks = clone(obligation.verifiedChecks ?? {})
		for (const entry of relevant) {
			// Generic process assurance deliberately does not infer a verifier kind.
			// Keep explicitly persisted legacy kinds readable for old receipts, but do
			// not fabricate a check for a command that supplied no such identity.
			const kind = entry.evidence.verificationVersions?.[obligation.changeSetId]?.kind
			if (!kind) continue
			for (const file of entry.matchedFiles) {
				const checks = new Set(verifiedChecks[file] ?? [])
				if (entry.evidence.status === "succeeded") checks.add(kind)
				else checks.delete(kind)
				verifiedChecks[file] = [...checks].sort()
			}
		}
		return {
			...relevant.at(-1)!,
			...(Object.keys(verifiedChecks).length > 0 ? { verifiedChecks } : {}),
		}
	}

	private assertVerificationIdentity(
		obligation: ParentVerificationObligation,
		input: RecordWorkerChangeSetInput,
	): void {
		if (!this.matchesVerificationIdentity(obligation, input)) {
			throw new Error(`Verification obligation ${obligation.id} was reused with different identity`)
		}
	}

	private matchesVerificationIdentity(
		obligation: ParentVerificationObligation,
		input: RecordWorkerChangeSetInput,
	): boolean {
		return (
			obligation.changeSetId === input.changeSet.id &&
			obligation.rootTaskId === input.rootTaskId &&
			obligation.parentTaskId === input.parentTaskId &&
			obligation.workerTaskId === input.workerTaskId &&
			obligation.groupId === input.groupId
		)
	}

	async appendEvent(input: AppendAgentMailboxEventInput): Promise<AppendAgentMailboxEventResult> {
		return this.transact((draft) => this.appendMailboxEvent(draft, input))
	}

	/** Decide active follow-up delivery in the same transaction as its mailbox admission. */
	async appendEventWhileRecipientActive(
		input: AppendAgentMailboxEventInput,
	): Promise<AppendAgentMailboxEventResult | undefined> {
		return this.transact((draft) => {
			const recipient = this.requireMutableRecord(draft, input.recipient, input.rootTaskId)
			if (recipient.status !== "pending" && recipient.status !== "running") return undefined
			return this.appendMailboxEvent(draft, input)
		})
	}

	private appendMailboxEvent(
		draft: AgentControlState,
		input: AppendAgentMailboxEventInput,
	): AppendAgentMailboxEventResult {
		if (input.eventId) {
			const existing = draft.mailbox.find((entry) => entry.eventId === input.eventId)
			if (existing) {
				this.assertIdempotentEvent(existing, input)
				return { entry: clone(existing), appended: false }
			}
		}

		return { entry: clone(this.appendNewMailboxEvent(draft, input)), appended: true }
	}

	private appendNewMailboxEvent(draft: AgentControlState, input: AppendAgentMailboxEventInput): AgentMailboxEntry {
		const recipient = this.requireOpenAddress(draft, input.recipient, input.rootTaskId)
		const sender = input.sender
			? this.requireOwnedAddress(draft, input.sender, recipient.rootTaskId, "publish an event")
			: undefined
		if (!sender) this.assertTreeOwned(draft, recipient.rootTaskId, "publish an event")
		const entry: AgentMailboxEntry = {
			eventId: input.eventId ?? randomUUID(),
			sequence: draft.nextSequence++,
			rootTaskId: recipient.rootTaskId,
			senderTaskId: sender?.taskId,
			senderPath: sender?.path,
			recipientTaskId: recipient.taskId,
			recipientPath: recipient.path,
			kind: input.kind,
			name: input.name,
			payload: input.payload ? clone(input.payload) : undefined,
			createdAt: input.createdAt ?? this.now(),
		}
		draft.mailbox.push(entry)
		return entry
	}

	getHumanReadSequence(rootTaskId: string): number {
		this.assertInitialized()
		return this.state.humanReadCursors?.[rootTaskId] ?? 0
	}

	/** Viewing activity does not claim, deliver or acknowledge model input. */
	async markActivityRead(rootTaskId: string, sequence: number): Promise<number> {
		if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid activity read sequence")
		return this.transact((draft) => {
			this.requireAddress(draft, rootTaskId, rootTaskId)
			const current = draft.humanReadCursors?.[rootTaskId] ?? 0
			const highest = draft.mailbox.reduce(
				(last, entry) => (entry.rootTaskId === rootTaskId ? Math.max(last, entry.sequence) : last),
				current,
			)
			if (sequence > highest) throw new Error("Activity read sequence is ahead of the stored mailbox")
			const next = Math.max(current, sequence)
			draft.humanReadCursors = { ...draft.humanReadCursors, [rootTaskId]: next }
			return next
		})
	}

	readMailbox(recipient: string, options: ReadAgentMailboxOptions = {}): AgentMailboxRead {
		this.assertInitialized()
		const address = this.requireAddress(this.state, recipient, options.rootTaskId)
		const cursor = this.cursorFor(this.state, address)
		const afterSequence = options.afterSequence ?? cursor.lastDeliveredSequence
		const limit = Math.max(1, Math.min(options.limit ?? 100, 1_000))
		const kinds = options.kinds ? new Set(options.kinds) : undefined
		const entries = this.state.mailbox
			.filter((entry) => entry.rootTaskId === address.rootTaskId && entry.recipientTaskId === address.taskId)
			.filter((entry) => entry.sequence > afterSequence)
			.filter(
				(entry) =>
					options.includeDelivered !== false ||
					(entry.deliveredAt === undefined && entry.claimId === undefined),
			)
			.filter((entry) => !kinds || kinds.has(entry.kind))
			.sort((left, right) => left.sequence - right.sequence)
			.slice(0, limit)
			.map(clone)
		return {
			entries,
			cursor: clone(cursor),
			nextSequence: entries.at(-1)?.sequence ?? afterSequence,
		}
	}

	/**
	 * Claim unread mailbox entries transactionally. A claim is durable ownership:
	 * no competing consumer can select the same entries before ACK or release.
	 */
	async claimMailbox(recipient: string, options: ClaimAgentMailboxOptions): Promise<AgentMailboxClaim> {
		const claimId = options.claimId?.trim() || randomUUID()
		const claimedAt = this.now()
		return this.transact((draft) => {
			const address = this.requireOwnedAddress(draft, recipient, options.rootTaskId, "claim its mailbox")
			const existing = draft.mailbox.filter((entry) => entry.claimId === claimId)
			if (existing.length > 0) {
				if (
					existing.some(
						(entry) =>
							entry.rootTaskId !== address.rootTaskId ||
							entry.recipientTaskId !== address.taskId ||
							entry.claimChannel !== options.channel ||
							(this.hasOwnerLeases() &&
								entry.claimOwnerId !== undefined &&
								entry.claimOwnerId !== this.runtimeOwnerId),
					)
				) {
					throw new Error(`Mailbox claim ID ${claimId} was reused with different ownership`)
				}
				if (this.hasOwnerLeases()) {
					for (const entry of existing) {
						if (entry.acknowledgedAt === undefined) entry.claimOwnerId ??= this.runtimeOwnerId
					}
				}
				return {
					claimId,
					channel: options.channel,
					entries: existing.filter((entry) => entry.acknowledgedAt === undefined).map(clone),
				}
			}

			const afterSequence = options.afterSequence ?? 0
			if (!Number.isInteger(afterSequence) || afterSequence < 0) {
				throw new Error("Mailbox sequence must be a non-negative integer")
			}
			const limit = Math.max(1, Math.min(options.limit ?? 100, 1_000))
			const kinds = options.kinds ? new Set(options.kinds) : undefined
			const payloadTaskIds = options.payloadTaskIds ? new Set(options.payloadTaskIds) : undefined
			const resultStatuses = options.resultStatuses ? new Set<string>(options.resultStatuses) : undefined
			const excludedSenders = options.excludeSenderTaskIds ? new Set(options.excludeSenderTaskIds) : undefined
			const entries = draft.mailbox
				.filter((entry) => entry.rootTaskId === address.rootTaskId && entry.recipientTaskId === address.taskId)
				.filter((entry) => entry.sequence > afterSequence)
				.filter((entry) => entry.acknowledgedAt === undefined && entry.claimId === undefined)
				.filter((entry) => !kinds || kinds.has(entry.kind))
				.filter(
					(entry) =>
						!resultStatuses ||
						entry.kind !== "result" ||
						(typeof entry.payload?.status === "string" && resultStatuses.has(entry.payload.status)),
				)
				.filter((entry) => !entry.senderTaskId || !excludedSenders?.has(entry.senderTaskId))
				.filter(
					(entry) =>
						!payloadTaskIds ||
						(typeof entry.payload?.taskId === "string" && payloadTaskIds.has(entry.payload.taskId)),
				)
				.sort((left, right) => left.sequence - right.sequence)
				.slice(0, limit)
			for (const entry of entries) {
				entry.claimId = claimId
				entry.claimedAt = claimedAt
				entry.claimChannel = options.channel
				if (this.hasOwnerLeases()) entry.claimOwnerId = this.runtimeOwnerId
			}

			return { claimId, channel: options.channel, entries: entries.map(clone) }
		})
	}

	/** Commit a claim after its entries have been handed to the owning consumer. */
	async acknowledgeMailboxClaim(
		recipient: string,
		claimId: string,
		rootTaskId?: string,
		acknowledgedAt = this.now(),
	): Promise<AgentMailboxCursor> {
		return this.transact((draft) => {
			const address = this.requireOwnedAddress(draft, recipient, rootTaskId, "acknowledge its mailbox")
			const claimedEntries = draft.mailbox.filter((entry) => entry.claimId === claimId)
			if (claimedEntries.length === 0) throw new Error(`Unknown mailbox claim: ${claimId}`)
			if (
				claimedEntries.some(
					(entry) =>
						entry.rootTaskId !== address.rootTaskId ||
						entry.recipientTaskId !== address.taskId ||
						(entry.claimOwnerId !== undefined && entry.claimOwnerId !== this.runtimeOwnerId),
				)
			) {
				throw new Error(`Mailbox claim ${claimId} belongs to a different recipient`)
			}
			for (const entry of claimedEntries) {
				entry.deliveredAt ??= acknowledgedAt
				entry.acknowledgedAt ??= acknowledgedAt
			}

			const cursor = this.cursorFromReceipts(draft, address)
			cursor.updatedAt = acknowledgedAt
			draft.mailboxCursors[this.cursorKey(address.rootTaskId, address.taskId)] = cursor
			return clone(cursor)
		})
	}

	/** Release an unfinished claim so another consumer may retry it. */
	async releaseMailboxClaim(recipient: string, claimId: string, rootTaskId?: string): Promise<number> {
		return this.transact((draft) => {
			const address = this.requireOwnedAddress(draft, recipient, rootTaskId, "release its mailbox claim")
			const claimedEntries = draft.mailbox.filter((entry) => entry.claimId === claimId)
			if (
				claimedEntries.some(
					(entry) =>
						entry.rootTaskId !== address.rootTaskId ||
						entry.recipientTaskId !== address.taskId ||
						(entry.claimOwnerId !== undefined && entry.claimOwnerId !== this.runtimeOwnerId),
				)
			) {
				throw new Error(`Mailbox claim ${claimId} belongs to a different recipient`)
			}
			let released = 0
			for (const entry of claimedEntries) {
				if (entry.acknowledgedAt !== undefined) continue
				delete entry.claimId
				delete entry.claimedAt
				delete entry.claimChannel
				delete entry.claimOwnerId
				released++
			}
			return released
		})
	}

	/**
	 * Remember a mailbox-claim settlement until its durable write succeeds.
	 * The store outlives individual Task instances, so a same-host task replacement
	 * can finish an ACK or release without changing its exact-once disposition.
	 */
	async settleMailboxClaim(
		recipient: string,
		claimId: string,
		disposition: AgentMailboxClaimDisposition,
		rootTaskId?: string,
	): Promise<void> {
		this.assertInitialized()
		const normalizedClaimId = claimId.trim()
		if (!normalizedClaimId) throw new Error("A mailbox claim ID is required")
		// Pin the accepted claim's identity before any fallible persistence work.
		// ACK/release revalidate ownership against the durable transaction below.
		const address = this.requireAddress(this.state, recipient, rootTaskId)
		const settlement: PendingMailboxClaimSettlement = {
			claimId: normalizedClaimId,
			recipientTaskId: address.taskId,
			rootTaskId: address.rootTaskId,
			disposition,
		}
		const pending = this.pendingMailboxClaimSettlements.get(normalizedClaimId)
		if (
			pending &&
			(pending.recipientTaskId !== settlement.recipientTaskId ||
				pending.rootTaskId !== settlement.rootTaskId ||
				pending.disposition !== settlement.disposition)
		) {
			throw new Error(`Mailbox claim ${normalizedClaimId} already has a different pending settlement`)
		}
		this.pendingMailboxClaimSettlements.set(normalizedClaimId, settlement)

		if (disposition === "acknowledge") {
			await this.acknowledgeMailboxClaim(address.taskId, normalizedClaimId, address.rootTaskId)
		} else {
			await this.releaseMailboxClaim(address.taskId, normalizedClaimId, address.rootTaskId)
		}
		if (this.pendingMailboxClaimSettlements.get(normalizedClaimId) === settlement) {
			this.pendingMailboxClaimSettlements.delete(normalizedClaimId)
		}
	}

	/** Retry same-host claim settlements retained across Task replacement. */
	async retryPendingMailboxClaimSettlements(recipient: string, rootTaskId?: string): Promise<number> {
		const pending = [...this.pendingMailboxClaimSettlements.values()].filter(
			(settlement) =>
				settlement.recipientTaskId === recipient &&
				(rootTaskId === undefined || settlement.rootTaskId === rootTaskId),
		)
		if (pending.length === 0) return 0
		this.assertInitialized()
		for (const settlement of pending) {
			await this.settleMailboxClaim(
				settlement.recipientTaskId,
				settlement.claimId,
				settlement.disposition,
				settlement.rootTaskId,
			)
		}
		return pending.length
	}

	getWaitClaimEntries(recipient: string, rootTaskId: string, claimId: string): AgentMailboxEntry[] {
		this.assertInitialized()
		return this.state.mailbox
			.filter(
				(entry) =>
					entry.recipientTaskId === recipient &&
					entry.rootTaskId === rootTaskId &&
					entry.claimChannel === "wait" &&
					entry.claimId === claimId,
			)
			.map(clone)
	}

	getUnacknowledgedMailboxEntries(
		recipient: string,
		options: Pick<ReadAgentMailboxOptions, "rootTaskId" | "kinds"> = {},
	): AgentMailboxEntry[] {
		this.assertInitialized()
		const address = this.requireAddress(this.state, recipient, options.rootTaskId)
		const kinds = options.kinds ? new Set(options.kinds) : undefined
		return this.state.mailbox
			.filter(
				(entry) =>
					entry.rootTaskId === address.rootTaskId &&
					entry.recipientTaskId === address.taskId &&
					entry.acknowledgedAt === undefined &&
					(!kinds || kinds.has(entry.kind)),
			)
			.sort((left, right) => left.sequence - right.sequence)
			.map(clone)
	}

	/** Read receipt metadata for the selected task without cloning message bodies or provider data. */
	getPendingMailboxDiagnostics(recipient: string, rootTaskId: string) {
		this.assertInitialized()
		const address = this.requireAddress(this.state, recipient, rootTaskId)
		let pendingCount = 0
		let claimedCount = 0
		const entries: Array<
			Pick<AgentMailboxEntry, "eventId" | "kind" | "sequence" | "claimId" | "claimChannel" | "createdAt">
		> = []
		for (let index = this.state.mailbox.length - 1; index >= 0; index--) {
			const entry = this.state.mailbox[index]
			if (
				entry.rootTaskId !== address.rootTaskId ||
				entry.recipientTaskId !== address.taskId ||
				entry.acknowledgedAt !== undefined
			)
				continue
			pendingCount++
			if (entry.claimId !== undefined) claimedCount++
			if (entries.length < 32) {
				const { eventId, kind, sequence, claimId, claimChannel, createdAt } = entry
				entries.push({ eventId, kind, sequence, claimId, claimChannel, createdAt })
			}
		}
		return {
			available: true,
			pendingCount,
			claimedCount,
			entries: entries.reverse(),
			truncated: pendingCount > entries.length,
		}
	}

	/** Read only the bounded metadata window needed by the managed-tree UI. */
	getRecentRootMailboxEntries(
		rootTaskId: string,
		limit: number,
	): { entries: AgentMailboxEntry[]; totalCount: number } {
		this.assertInitialized()
		if (!rootTaskId.trim()) throw new Error("A root task ID is required")
		if (!Number.isInteger(limit) || limit < 0 || limit > 1_000) {
			throw new Error("Mailbox activity limit must be an integer between 0 and 1,000")
		}

		let totalCount = 0
		const entries: AgentMailboxEntry[] = []
		for (let index = this.state.mailbox.length - 1; index >= 0; index--) {
			const entry = this.state.mailbox[index]
			if (entry.rootTaskId !== rootTaskId) continue
			totalCount++
			if (entries.length < limit) entries.push(clone(entry))
		}
		entries.sort((left, right) => right.sequence - left.sequence)
		return { entries, totalCount }
	}

	getMailboxCursor(recipient: string, rootTaskId?: string): AgentMailboxCursor {
		this.assertInitialized()
		return clone(this.cursorFor(this.state, this.requireAddress(this.state, recipient, rootTaskId)))
	}

	async markDelivered(
		recipient: string,
		throughSequence: number,
		rootTaskId?: string,
		deliveredAt = this.now(),
	): Promise<AgentMailboxCursor> {
		return this.advanceMailbox(recipient, throughSequence, rootTaskId, deliveredAt, false)
	}

	async acknowledge(
		recipient: string,
		throughSequence: number,
		rootTaskId?: string,
		acknowledgedAt = this.now(),
	): Promise<AgentMailboxCursor> {
		return this.advanceMailbox(recipient, throughSequence, rootTaskId, acknowledgedAt, true)
	}

	subscribe(listener: AgentMailboxListener): () => void {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	private async advanceMailbox(
		recipient: string,
		throughSequence: number,
		rootTaskId: string | undefined,
		timestamp: number,
		acknowledge: boolean,
	): Promise<AgentMailboxCursor> {
		if (!Number.isInteger(throughSequence) || throughSequence < 0) {
			throw new Error("Mailbox sequence must be a non-negative integer")
		}
		return this.transact((draft) => {
			const address = this.requireOwnedAddress(
				draft,
				recipient,
				rootTaskId,
				acknowledge ? "acknowledge its mailbox" : "mark its mailbox delivered",
			)
			const effectiveThroughSequence = Math.min(throughSequence, draft.nextSequence - 1)
			for (const entry of draft.mailbox) {
				if (
					entry.rootTaskId === address.rootTaskId &&
					entry.recipientTaskId === address.taskId &&
					entry.sequence <= effectiveThroughSequence
				) {
					entry.deliveredAt ??= timestamp
					if (acknowledge) {
						entry.acknowledgedAt ??= timestamp
					}
				}
			}

			const key = this.cursorKey(address.rootTaskId, address.taskId)
			const cursor = this.cursorFor(draft, address)
			cursor.lastDeliveredSequence = Math.max(cursor.lastDeliveredSequence, effectiveThroughSequence)
			if (acknowledge) {
				cursor.lastAcknowledgedSequence = Math.max(cursor.lastAcknowledgedSequence, effectiveThroughSequence)
			}
			cursor.updatedAt = timestamp
			draft.mailboxCursors[key] = cursor
			return clone(cursor)
		})
	}

	private async transact<T>(
		mutate: (draft: AgentControlState) => T,
		options?: AgentControlTransactionOptions,
	): Promise<T> {
		this.assertInitialized()
		return this.withWriteLock(
			async (queueWaitMs) => {
				let committedState!: AgentControlState
				let committedValidatedState!: AgentControlState
				let publishedEntries: AgentMailboxEntry[] = []
				let value!: T
				let ownerLeaseRecovery: OwnerLeaseRecovery | undefined
				await this.withPersistenceTransaction(
					async () => {
						ownerLeaseRecovery = await this.ensureCurrentOwnerLease()
						const reloadDurableState = this.persistence.withTransaction !== undefined
						const persisted = reloadDurableState ? await this.readPersistedState(true) : undefined
						const base = persisted ? persisted.comparisonState : this.state
						// Parsing already produces an isolated draft. Keep the read-only comparison
						// separately so failed mutations cannot escape into storage or the local view.
						const draft = persisted?.state ?? clone(this.state)
						if (ownerLeaseRecovery) this.applyOwnerLeaseRecovery(draft, ownerLeaseRecovery)
						const previousMailboxLength = draft.mailbox.length
						value = mutate(draft)

						// A file transaction may have refreshed state while finding the
						// requested mutation already applied. Refresh the local projection but
						// avoid rewriting an identical complete snapshot.
						if (persisted?.comparisonState && !persisted.migrated && isDeepStrictEqual(draft, base)) {
							committedState = draft
							committedValidatedState = persisted.comparisonState
							return
						}

						draft.updatedAt = this.now()
						const validated = validateStateChanges(draft, persisted?.comparisonState ?? this.validatedState)
						await this.assertCurrentOwnerLease()
						await this.assertPersistenceTransaction()
						await this.persistence.write(draft)
						committedState = draft
						committedValidatedState = validated
						publishedEntries = draft.mailbox.slice(previousMailboxLength)
					},
					{ operation: "mutation", ...options, queueWaitMs },
				)
				this.state = committedState
				this.validatedState = committedValidatedState
				this.completeOwnerLeaseRecovery(ownerLeaseRecovery)
				this.publish(publishedEntries)
				return value
			},
			{ operation: "mutation", ...options },
		)
	}

	private ownerLeasePersistence(): AgentControlOwnerLeasePersistence | undefined {
		return hasOwnerLeasePersistence(this.persistence) ? this.persistence : undefined
	}

	private hasOwnerLeases(): boolean {
		return this.ownerLeasePersistence() !== undefined
	}

	private async acquireOwnerLease(ownerId = this.runtimeOwnerId): Promise<boolean> {
		const persistence = this.ownerLeasePersistence()
		if (!persistence || this.ownerLeaseHeld) return false
		const generation = ++this.ownerLeaseGeneration
		let compromisedDuringAcquire: Error | undefined
		await persistence.acquireOwnerLease(ownerId, {
			staleMs: this.ownerLeaseStaleMs,
			updateMs: this.ownerLeaseUpdateMs,
			onCompromised: (error) => {
				if (generation !== this.ownerLeaseGeneration) return
				compromisedDuringAcquire = error
				this.ownerLeaseHeld = false
				this.ownerLeaseCompromisedError = error
				this.recordOwnerLeaseCompromise(ownerId, error)
				console.error(`[AgentControlStore] Runtime owner lease ${ownerId} was compromised`, error)
			},
		})
		if (generation !== this.ownerLeaseGeneration || compromisedDuringAcquire) {
			throw new Error(`Agent runtime owner lease ${ownerId} was compromised while it was being acquired`, {
				cause: compromisedDuringAcquire,
			})
		}
		this.runtimeOwnerId = ownerId
		this.ownerLeaseHeld = true
		this.ownerLeaseCompromisedError = undefined
		return true
	}

	private async releaseOwnerLease(): Promise<void> {
		const persistence = this.ownerLeasePersistence()
		if (!persistence) return
		const ownerId = this.runtimeOwnerId
		this.ownerLeaseGeneration++
		this.ownerLeaseHeld = false
		await persistence.releaseOwnerLease(ownerId)
	}

	private recordOwnerLeaseCompromise(ownerId: AgentRuntimeOwnerId, error: Error): void {
		const recovery =
			this.ownerLeaseRecovery ??
			({
				previousOwnerIds: new Set<AgentRuntimeOwnerId>(),
				causes: [],
			} satisfies OwnerLeaseRecovery)
		recovery.previousOwnerIds.add(ownerId)
		recovery.causes.push(error)
		this.ownerLeaseRecovery = recovery
	}

	private async ensureCurrentOwnerLease(): Promise<OwnerLeaseRecovery | undefined> {
		const persistence = this.ownerLeasePersistence()
		if (!persistence) return undefined
		if (this.ownerLeaseHeld && !this.ownerLeaseCompromisedError) {
			if (await persistence.isOwnerLeaseLive(this.runtimeOwnerId, this.ownerLeaseStaleMs)) {
				return this.ownerLeaseRecovery
			}
			const expired = new Error(`Agent runtime owner lease ${this.runtimeOwnerId} expired`)
			this.ownerLeaseCompromisedError = expired
			this.recordOwnerLeaseCompromise(this.runtimeOwnerId, expired)
			await this.releaseOwnerLease()
		}

		if (!this.ownerLeaseRecovery) {
			throw new Error(`Agent runtime owner lease ${this.runtimeOwnerId} is not held`, {
				cause: this.ownerLeaseCompromisedError,
			})
		}

		const nextOwnerId = agentRuntimeOwnerIdSchema.parse(randomUUID())
		await this.acquireOwnerLease(nextOwnerId)
		this.ownerLeaseRecovery.targetOwnerId = nextOwnerId
		return this.ownerLeaseRecovery
	}

	private applyOwnerLeaseRecovery(draft: AgentControlState, recovery: OwnerLeaseRecovery): boolean {
		const acceptedOwnerIds = new Set(recovery.previousOwnerIds)
		acceptedOwnerIds.add(this.runtimeOwnerId)
		// A heartbeat can fail while a successful transaction is still writing or
		// releasing its lock. Compare against the local state published by the last
		// successful transaction, after the store queue has drained that operation.
		const changedTaskIds: string[] = []
		for (const { taskId, status, runtimeOwnerId } of this.state.agents) {
			if (!ACTIVE_STATUSES.has(status) || !runtimeOwnerId || !recovery.previousOwnerIds.has(runtimeOwnerId))
				continue
			const record = draft.agents.find((candidate) => candidate.taskId === taskId)
			if (
				!record ||
				!ACTIVE_STATUSES.has(record.status) ||
				!record.runtimeOwnerId ||
				!acceptedOwnerIds.has(record.runtimeOwnerId)
			)
				changedTaskIds.push(taskId)
		}
		const changedMailboxEventIds: string[] = []
		for (const { eventId, claimId, acknowledgedAt, claimOwnerId } of this.state.mailbox) {
			if (
				!claimId ||
				acknowledgedAt !== undefined ||
				!claimOwnerId ||
				!recovery.previousOwnerIds.has(claimOwnerId)
			)
				continue
			const entry = draft.mailbox.find((candidate) => candidate.eventId === eventId)
			if (
				!entry ||
				!entry.claimId ||
				entry.acknowledgedAt !== undefined ||
				!entry.claimOwnerId ||
				!acceptedOwnerIds.has(entry.claimOwnerId)
			)
				changedMailboxEventIds.push(eventId)
		}
		if (changedTaskIds.length > 0 || changedMailboxEventIds.length > 0) {
			const changedOwnership = [
				changedTaskIds.length > 0 ? `tasks: ${changedTaskIds.join(", ")}` : undefined,
				changedMailboxEventIds.length > 0 ? `mailbox events: ${changedMailboxEventIds.join(", ")}` : undefined,
			]
				.filter(Boolean)
				.join("; ")
			throw new Error(
				`Agent runtime ownership changed after its lease was compromised (${changedOwnership}). Reload the VS Code window before continuing.`,
				{ cause: recovery.causes.at(-1) },
			)
		}

		let changed = false
		for (const record of draft.agents) {
			if (
				ACTIVE_STATUSES.has(record.status) &&
				record.runtimeOwnerId &&
				recovery.previousOwnerIds.has(record.runtimeOwnerId)
			) {
				record.runtimeOwnerId = this.runtimeOwnerId
				changed = true
			}
		}
		for (const entry of draft.mailbox) {
			if (
				entry.claimId &&
				entry.acknowledgedAt === undefined &&
				entry.claimOwnerId &&
				recovery.previousOwnerIds.has(entry.claimOwnerId)
			) {
				entry.claimOwnerId = this.runtimeOwnerId
				changed = true
			}
		}
		recovery.targetOwnerId = this.runtimeOwnerId
		return changed
	}

	private completeOwnerLeaseRecovery(recovery: OwnerLeaseRecovery | undefined): void {
		if (
			!recovery ||
			this.ownerLeaseRecovery !== recovery ||
			!this.ownerLeaseHeld ||
			this.ownerLeaseCompromisedError ||
			recovery.targetOwnerId !== this.runtimeOwnerId
		)
			return
		this.ownerLeaseRecovery = undefined
	}

	private async assertCurrentOwnerLease(): Promise<void> {
		const persistence = this.ownerLeasePersistence()
		if (!persistence) return
		if (this.ownerLeaseCompromisedError) {
			throw new Error(`Agent runtime owner lease ${this.runtimeOwnerId} was compromised`, {
				cause: this.ownerLeaseCompromisedError,
			})
		}
		if (!this.ownerLeaseHeld) throw new Error(`Agent runtime owner lease ${this.runtimeOwnerId} is not held`)
		if (!(await persistence.isOwnerLeaseLive(this.runtimeOwnerId, this.ownerLeaseStaleMs))) {
			const expired = new Error(`Agent runtime owner lease ${this.runtimeOwnerId} expired`)
			this.ownerLeaseCompromisedError = expired
			this.recordOwnerLeaseCompromise(this.runtimeOwnerId, expired)
			await this.releaseOwnerLease()
			throw expired
		}
	}

	private async resolveLiveOwnerIds(draft: AgentControlState): Promise<Set<AgentRuntimeOwnerId>> {
		const persistence = this.ownerLeasePersistence()
		if (!persistence) return new Set()
		const ownerIds = new Set<AgentRuntimeOwnerId>()
		for (const record of draft.agents) {
			if (ACTIVE_STATUSES.has(record.status) && record.runtimeOwnerId) ownerIds.add(record.runtimeOwnerId)
		}
		for (const entry of draft.mailbox) {
			if (entry.claimId && entry.acknowledgedAt === undefined && entry.claimOwnerId) {
				ownerIds.add(entry.claimOwnerId)
			}
		}
		for (const observedOwnerId of this.staleOwnerObservations) {
			if (!ownerIds.has(observedOwnerId)) this.staleOwnerObservations.delete(observedOwnerId)
		}

		const liveOwnerIds = new Set<AgentRuntimeOwnerId>()
		for (const ownerId of ownerIds) {
			// A suspended extension host remains the owner regardless of how
			// many times a peer observes its overdue heartbeat.
			const live =
				(await persistence.isOwnerLeaseLive(ownerId, this.ownerLeaseStaleMs)) ||
				(await persistence.isOwnerProcessLive?.(ownerId))
			if (live) {
				this.staleOwnerObservations.delete(ownerId)
				liveOwnerIds.add(ownerId)
				continue
			}
			if (live === undefined && !this.staleOwnerObservations.has(ownerId)) {
				// Give a legacy owner without process evidence one scan to refresh.
				this.staleOwnerObservations.add(ownerId)
				liveOwnerIds.add(ownerId)
				continue
			}
			this.staleOwnerObservations.delete(ownerId)
			// Acquiring a stale owner's lock while the state transaction is held
			// is the fencing step: a concurrent renewal wins with ELOCKED; a
			// successful acquire/release compromises the suspended old handle.
			const revoked = await persistence.tryRevokeOwnerLease(ownerId, this.ownerLeaseStaleMs)
			if (!revoked) liveOwnerIds.add(ownerId)
		}
		return liveOwnerIds
	}

	private async recoverAbandonedState(
		draft: AgentControlState,
		recoveredAt: number,
	): Promise<{ changed: boolean; recordCount: number; events: AgentMailboxEntry[] }> {
		const events: AgentMailboxEntry[] = []
		let recordCount = 0
		let claimCount = 0
		let inactiveOwnerCount = 0
		const liveOwnerIds = await this.resolveLiveOwnerIds(draft)
		for (const entry of draft.mailbox) {
			if (!entry.claimId || entry.acknowledgedAt !== undefined) continue
			if (entry.claimOwnerId && liveOwnerIds.has(entry.claimOwnerId)) continue
			if (entry.claimChannel === "wait") {
				// Preserve the receipt for API-history reconciliation, but do not
				// assign it to an unrelated periodic reaper. The eventual recipient
				// owner may settle an unowned retained claim.
				if (entry.claimOwnerId !== undefined) {
					delete entry.claimOwnerId
					claimCount++
				}
				continue
			}
			delete entry.claimId
			delete entry.claimedAt
			delete entry.claimChannel
			delete entry.claimOwnerId
			claimCount++
		}

		for (const record of draft.agents) {
			if (!ACTIVE_STATUSES.has(record.status)) {
				if (this.hasOwnerLeases() && record.runtimeOwnerId !== undefined) {
					delete record.runtimeOwnerId
					inactiveOwnerCount++
				}
				continue
			}
			if (record.runtimeOwnerId && liveOwnerIds.has(record.runtimeOwnerId)) continue

			const previousStatus = record.status
			const previousUpdatedAt = record.updatedAt
			const previousOwnerId = record.runtimeOwnerId
			record.status = "interrupted"
			record.updatedAt = recoveredAt
			record.interruptedAt = recoveredAt
			if (this.hasOwnerLeases()) delete record.runtimeOwnerId
			recordCount++

			const parent = record.parentTaskId
				? draft.agents.find((candidate) => candidate.taskId === record.parentTaskId)
				: undefined
			const stopReason = record.parentTaskId && !parent ? "orphaned" : "interrupted"
			record.snapshot = { ...record.snapshot, stopReason }
			const recoveryRecipient =
				parent ??
				(record.parentTaskId
					? draft.agents.find(
							(candidate) => candidate.taskId === record.rootTaskId && candidate.role === "root",
						)
					: undefined)
			if (!recoveryRecipient) continue

			const eventId = `agent-recovery:${record.rootTaskId}:${record.taskId}:${previousOwnerId ?? "legacy"}:${previousStatus}:${previousUpdatedAt}`
			if (!draft.mailbox.some((entry) => entry.eventId === eventId)) {
				const entry: AgentMailboxEntry = {
					eventId,
					sequence: draft.nextSequence++,
					rootTaskId: record.rootTaskId,
					senderTaskId: record.taskId,
					senderPath: record.path,
					recipientTaskId: recoveryRecipient.taskId,
					recipientPath: recoveryRecipient.path,
					kind: "lifecycle",
					name: "recovered_interrupted",
					payload: {
						previousStatus,
						stopReason,
						...(parent ? {} : { orphaned: true, missingParentTaskId: record.parentTaskId }),
					},
					createdAt: recoveredAt,
				}
				draft.mailbox.push(entry)
				events.push(entry)
			}

			const resultEventId = `agent-recovery-result:${record.rootTaskId}:${record.taskId}:${previousOwnerId ?? "legacy"}:${previousStatus}:${previousUpdatedAt}`
			if (!draft.mailbox.some((entry) => entry.eventId === resultEventId)) {
				const entry: AgentMailboxEntry = {
					eventId: resultEventId,
					sequence: draft.nextSequence++,
					rootTaskId: record.rootTaskId,
					senderTaskId: record.taskId,
					senderPath: record.path,
					recipientTaskId: recoveryRecipient.taskId,
					recipientPath: recoveryRecipient.path,
					kind: "result",
					name: "agent_interrupted",
					payload: {
						taskId: record.taskId,
						path: record.path,
						...(record.groupId ? { groupId: record.groupId } : {}),
						status: "interrupted",
						summary:
							stopReason === "orphaned"
								? "The sub-agent was orphaned because its parent was unavailable during recovery."
								: "The extension reloaded before this sub-agent finished.",
						stopReason,
						previousStatus,
					},
					createdAt: recoveredAt,
				}
				draft.mailbox.push(entry)
				events.push(entry)
			}
		}

		return { changed: recordCount > 0 || claimCount > 0 || inactiveOwnerCount > 0, recordCount, events }
	}

	private startRecoveryScan(): void {
		if (!this.hasOwnerLeases() || this.recoveryScanIntervalMs <= 0 || this.recoveryScanTimer) return
		this.recoveryScanTimer = setInterval(() => {
			if (this.recoveryScanInFlight) return
			const scan = this.recoverAbandonedOwners().then(
				() => undefined,
				(error) => {
					console.error("[AgentControlStore] Failed to recover abandoned runtime owners", error)
				},
			)
			this.recoveryScanInFlight = scan
			void scan.then(() => {
				if (this.recoveryScanInFlight === scan) this.recoveryScanInFlight = undefined
			})
		}, this.recoveryScanIntervalMs)
		this.recoveryScanTimer.unref?.()
	}

	private stopRecoveryScan(): void {
		if (!this.recoveryScanTimer) return
		clearInterval(this.recoveryScanTimer)
		this.recoveryScanTimer = undefined
	}

	private async readPersistedState(forTransaction = false): Promise<PersistedAgentControlState> {
		const stored = this.persistence.readIsolated
			? await this.persistence.readIsolated()
			: await this.persistence.read()
		if (stored !== undefined && this.validatedState && this.persistence.readIsolated) {
			const parsed = parseIsolatedState(stored, this.validatedState)
			const highestSequence = parsed.state.mailbox.reduce(
				(highest, entry) => Math.max(highest, entry.sequence),
				0,
			)
			parsed.state.nextSequence = Math.max(parsed.state.nextSequence, highestSequence + 1)
			parsed.comparisonState.nextSequence = parsed.state.nextSequence
			parsed.migrated =
				typeof stored === "object" && stored !== null && "version" in stored && stored.version === 1
			return forTransaction ? parsed : { state: parsed.state, migrated: parsed.migrated }
		}
		const state = stored === undefined ? initialState(this.now()) : agentControlStateSchema.parse(stored)
		// Zod copies typed fields, but unknown-valued records keep opaque nested
		// references. Detach those leaves before using the parsed graph as a draft.
		for (const entry of state.mailbox) if (entry.payload) entry.payload = clone(entry.payload)
		for (const agent of state.agents) {
			if (agent.snapshot?.metadata) agent.snapshot.metadata = clone(agent.snapshot.metadata)
			if (agent.terminalResult?.metadata) agent.terminalResult.metadata = clone(agent.terminalResult.metadata)
		}
		const highestSequence = state.mailbox.reduce((highest, entry) => Math.max(highest, entry.sequence), 0)
		state.nextSequence = Math.max(state.nextSequence, highestSequence + 1)
		return {
			state,
			// Defaults, migration and sequence repair can change parsed values. In those
			// cases compare against an isolated normalized snapshot, preserving no-op semantics.
			comparisonState: forTransaction ? clone(state) : undefined,
			migrated:
				stored !== undefined &&
				typeof stored === "object" &&
				stored !== null &&
				"version" in stored &&
				stored.version === 1,
		}
	}

	private withPersistenceTransaction<T>(
		operation: () => Promise<T>,
		options?: AgentControlTransactionOptions,
	): Promise<T> {
		return this.persistence.withTransaction ? this.persistence.withTransaction(operation, options) : operation()
	}

	private async assertPersistenceTransaction(): Promise<void> {
		await this.persistence.assertTransactionOwner?.()
	}

	private async withWriteLock<T>(
		operation: (queueWaitMs: number) => Promise<T>,
		options?: AgentControlTransactionOptions,
	): Promise<T> {
		if (this.disposed) throw new Error("AgentControlStore cannot accept transactions after shutdown")
		const startedAt = performance.now()
		const elapsedBeforeQueue = createTransactionDiagnostic(options).queueWaitMs
		let operationStarted = false
		try {
			return await this.writeQueue.run(
				async (queueWaitMs) => {
					operationStarted = true
					return operation(elapsedBeforeQueue + queueWaitMs)
				},
				options?.signal,
				Math.max(
					0,
					(this.persistence.transactionWaitTimeoutMs ?? DEFAULT_TRANSACTION_WAIT_TIMEOUT_MS) -
						elapsedBeforeQueue,
				),
			)
		} catch (error) {
			// Once handed to the operation, the persistence boundary owns reporting.
			// Queue-only rejection never reaches that boundary, so report it here.
			if (!operationStarted && error instanceof AgentControlTransactionError) {
				const diagnostic = createTransactionDiagnostic({
					...options,
					queueWaitMs: elapsedBeforeQueue + performance.now() - startedAt,
				})
				diagnostic.outcome = error.code === "ABORT_ERR" ? "cancelled" : "error"
				error.diagnostic = { ...diagnostic }
				try {
					if (this.persistence.reportTransactionDiagnostic)
						this.persistence.reportTransactionDiagnostic(diagnostic)
					else logTransactionDiagnostic(diagnostic)
				} catch {
					// Observer failure must not replace the queue rejection.
				}
			}
			throw error
		}
	}

	private allocatePath(
		draft: AgentControlState,
		rootTaskId: string,
		parentPath: AgentCanonicalPath,
		nickname: string,
	): AgentCanonicalPath {
		const base = this.pathSegment(nickname)
		const usedPaths = new Set(
			[
				...draft.agents.filter((record) => record.rootTaskId === rootTaskId),
				...draft.tombstones.filter((record) => record.rootTaskId === rootTaskId),
			].map((record) => record.path),
		)
		let suffix = 1
		let candidate = `${parentPath}/${base}`
		while (usedPaths.has(candidate)) {
			suffix++
			candidate = `${parentPath}/${base}-${suffix}`
		}
		return agentCanonicalPathSchema.parse(candidate)
	}

	private pathSegment(nickname: string): string {
		if (!nickname.includes("/") && agentCanonicalPathSchema.safeParse(`/root/${nickname}`).success) return nickname
		return (
			nickname
				.normalize("NFKD")
				.replace(/[\u0300-\u036f]/g, "")
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "") || "agent"
		)
	}

	private assertTaskIdAvailable(draft: AgentControlState, taskId: string): void {
		if (
			draft.agents.some((record) => record.taskId === taskId) ||
			draft.tombstones.some((record) => record.taskId === taskId)
		) {
			throw new Error(`Agent task ID ${taskId} has already been used`)
		}
	}

	private resolveRecord(draft: AgentControlState, target: string, rootTaskId?: string): AgentRecord | undefined {
		const byId = draft.agents.find((record) => record.taskId === target)
		if (byId) {
			if (rootTaskId && byId.rootTaskId !== rootTaskId) {
				return undefined
			}
			return byId
		}
		const byPath = this.resolvePath(draft.agents, target, rootTaskId)
		if (byPath || target.startsWith("/")) return byPath

		const matches = draft.agents.filter(
			(record) => record.nickname === target && (!rootTaskId || record.rootTaskId === rootTaskId),
		)
		if (matches.length > 1) {
			throw new Error(`Agent task_name ${target} is ambiguous; provide a task ID or canonical path`)
		}
		return matches[0]
	}

	private resolveTombstone(
		draft: AgentControlState,
		target: string,
		rootTaskId?: string,
	): ClosedAgentTombstone | undefined {
		const byId = draft.tombstones.find((record) => record.taskId === target)
		if (byId) {
			if (rootTaskId && byId.rootTaskId !== rootTaskId) {
				return undefined
			}
			return byId
		}
		return this.resolvePath(draft.tombstones, target, rootTaskId)
	}

	private resolvePath<T extends { path: AgentCanonicalPath; rootTaskId: string }>(
		items: T[],
		target: string,
		rootTaskId?: string,
	): T | undefined {
		if (!target.startsWith("/")) {
			return undefined
		}
		agentCanonicalPathSchema.parse(target)
		const matches = items.filter((item) => item.path === target && (!rootTaskId || item.rootTaskId === rootTaskId))
		if (matches.length > 1) {
			throw new Error(`Agent path ${target} is ambiguous; provide rootTaskId`)
		}
		return matches[0]
	}

	private requireMutableRecord(draft: AgentControlState, target: string, rootTaskId?: string): AgentRecord {
		const record = this.resolveRecord(draft, target, rootTaskId)
		if (!record) {
			throw new Error(`Unknown agent target: ${target}`)
		}
		return record
	}

	private assertRecordOwned(draft: AgentControlState, record: AgentRecord, action: string): void {
		this.assertTreeOwned(draft, record.rootTaskId, action)
	}

	private assertTreeOwned(draft: AgentControlState, rootTaskId: string, action: string): void {
		if (!this.hasOwnerLeases()) return
		const foreignClaim = draft.mailbox.find(
			(entry) =>
				entry.rootTaskId === rootTaskId &&
				entry.claimId !== undefined &&
				entry.acknowledgedAt === undefined &&
				entry.claimOwnerId !== undefined &&
				entry.claimOwnerId !== this.runtimeOwnerId,
		)
		if (foreignClaim) {
			throw new Error(
				`Agent tree ${rootTaskId} has a mailbox claim owned by another live extension host and this host cannot ${action}`,
			)
		}
		const foreignActiveRecord = draft.agents.find(
			(candidate) =>
				candidate.rootTaskId === rootTaskId &&
				ACTIVE_STATUSES.has(candidate.status) &&
				candidate.runtimeOwnerId !== undefined &&
				candidate.runtimeOwnerId !== this.runtimeOwnerId,
		)
		if (foreignActiveRecord) {
			throw new Error(
				`Agent tree ${rootTaskId} is owned by another live extension host and this host cannot ${action}`,
			)
		}
		for (const candidate of draft.agents) {
			if (
				candidate.rootTaskId === rootTaskId &&
				ACTIVE_STATUSES.has(candidate.status) &&
				candidate.runtimeOwnerId === undefined
			) {
				candidate.runtimeOwnerId = this.runtimeOwnerId
			}
		}
	}

	private assertParentMutationOwned(
		draft: AgentControlState,
		parentTaskId: string,
		rootTaskId: string | undefined,
		action: string,
	): void {
		const parent = this.resolveRecord(draft, parentTaskId, rootTaskId)
		if (parent) {
			this.assertRecordOwned(draft, parent, action)
			this.claimRecordOwnership(parent)
			return
		}
		const tombstone = this.resolveTombstone(draft, parentTaskId, rootTaskId)
		if (!tombstone) throw new Error(`Unknown parent agent target: ${parentTaskId}`)
		this.assertTreeOwned(draft, tombstone.rootTaskId, action)
	}

	private claimRecordOwnership(record: AgentRecord): void {
		if (!this.hasOwnerLeases()) return
		if (ACTIVE_STATUSES.has(record.status)) record.runtimeOwnerId = this.runtimeOwnerId
		else delete record.runtimeOwnerId
	}

	private requireOwnedAddress(
		draft: AgentControlState,
		target: string,
		rootTaskId: string | undefined,
		action: string,
	): MutableAddress {
		const record = this.resolveRecord(draft, target, rootTaskId)
		if (!record) {
			throw new Error(`Unknown or closed agent target: ${target}`)
		}
		this.assertRecordOwned(draft, record, action)
		this.claimRecordOwnership(record)
		return { taskId: record.taskId, path: record.path, rootTaskId: record.rootTaskId }
	}

	private requireAddress(draft: AgentControlState, target: string, rootTaskId?: string): MutableAddress {
		const record = this.resolveRecord(draft, target, rootTaskId)
		if (record) {
			return { taskId: record.taskId, path: record.path, rootTaskId: record.rootTaskId }
		}
		const tombstone = this.resolveTombstone(draft, target, rootTaskId)
		if (tombstone) {
			return { taskId: tombstone.taskId, path: tombstone.path, rootTaskId: tombstone.rootTaskId }
		}
		throw new Error(`Unknown agent target: ${target}`)
	}

	private requireOpenAddress(draft: AgentControlState, target: string, rootTaskId?: string): MutableAddress {
		const record = this.resolveRecord(draft, target, rootTaskId)
		if (!record) {
			throw new Error(`Unknown or closed agent target: ${target}`)
		}
		return { taskId: record.taskId, path: record.path, rootTaskId: record.rootTaskId }
	}

	private cursorFor(draft: AgentControlState, address: MutableAddress): AgentMailboxCursor {
		const key = this.cursorKey(address.rootTaskId, address.taskId)
		const stored = draft.mailboxCursors[key]
		if (stored) return stored
		// An older writer could overwrite a different recipient's cursor at a shared legacy key.
		const legacyKey = `${address.rootTaskId}:${address.taskId}`
		if (key !== legacyKey) {
			const legacy = draft.mailboxCursors[legacyKey]
			return this.cursorFromReceipts(
				draft,
				address,
				legacy?.recipientTaskId === address.taskId ? legacy : undefined,
			)
		}
		return {
			recipientTaskId: address.taskId,
			recipientPath: address.path,
			lastDeliveredSequence: 0,
			lastAcknowledgedSequence: 0,
			updatedAt: 0,
		}
	}

	private cursorFromReceipts(
		draft: AgentControlState,
		address: MutableAddress,
		legacy?: AgentMailboxCursor,
	): AgentMailboxCursor {
		const entries = draft.mailbox
			.filter((entry) => entry.rootTaskId === address.rootTaskId && entry.recipientTaskId === address.taskId)
			.sort((left, right) => left.sequence - right.sequence)
		let updatedAt = legacy?.updatedAt ?? 0
		const contiguousThrough = (field: "deliveredAt" | "acknowledgedAt", previous = 0) => {
			let through = 0
			for (const entry of entries) {
				if (entry[field] === undefined) {
					// A global watermark can cover other agents' sequence numbers but cannot skip unread mail.
					return previous < entry.sequence ? Math.max(previous, through) : through
				}
				through = entry.sequence
				updatedAt = Math.max(updatedAt, entry[field])
			}
			return Math.max(through, previous)
		}
		const lastDeliveredSequence = contiguousThrough("deliveredAt", legacy?.lastDeliveredSequence)
		const lastAcknowledgedSequence = contiguousThrough("acknowledgedAt", legacy?.lastAcknowledgedSequence)
		return {
			recipientTaskId: address.taskId,
			recipientPath: address.path,
			lastDeliveredSequence,
			lastAcknowledgedSequence,
			updatedAt,
		}
	}

	private cursorKey(rootTaskId: string, taskId: string): string {
		if (!rootTaskId.includes(":") && !taskId.includes(":")) return `${rootTaskId}:${taskId}`
		// Base64url preserves the pair and contains no colon, so it cannot collide with a legacy key.
		return Buffer.from(JSON.stringify([rootTaskId, taskId])).toString("base64url")
	}

	private assertIdempotentEvent(existing: AgentMailboxEntry, input: AppendAgentMailboxEventInput): void {
		const same =
			existing.kind === input.kind &&
			existing.name === input.name &&
			(!input.rootTaskId || existing.rootTaskId === input.rootTaskId) &&
			(existing.recipientTaskId === input.recipient || existing.recipientPath === input.recipient) &&
			(!input.sender || existing.senderTaskId === input.sender || existing.senderPath === input.sender) &&
			(input.createdAt === undefined || existing.createdAt === input.createdAt) &&
			(input.payload === undefined || isDeepStrictEqual(existing.payload, input.payload))
		if (!same) {
			throw new Error(`Mailbox event ID ${existing.eventId} was reused with different content`)
		}
	}

	private publish(entries: AgentMailboxEntry[]): void {
		for (const entry of entries) {
			for (const listener of this.listeners) {
				try {
					listener(clone(entry))
				} catch {
					// Subscriber failures cannot roll back an already durable event.
				}
			}
		}
	}

	private assertInitialized(): void {
		if (!this.initialized) {
			throw new Error("AgentControlStore.initialize() must complete before use")
		}
	}
}
