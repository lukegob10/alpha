import EventEmitter from "events"
import type { CommandToolResult } from "@alpha-code/types"

export type AlphaTerminalProvider = "vscode" | "execa"

export const DEFAULT_TERMINAL_OUTPUT_RECEIPT_MAX_CHARACTERS = 50_000
export const MAX_TERMINAL_OUTPUT_BUFFER_BYTES = 1_048_576
export const MAX_RETAINED_TERMINAL_PROCESSES = 64
/** Maximum cleanup prefix carried into a later receipt's rendered output. */
export const MAX_TERMINAL_OUTPUT_RECEIPT_CARRY_CHARACTERS = 32

export interface TerminalOutputReceipt {
	readonly output: string
	/** Unread raw output remains outside this reservation at capture time. */
	readonly hasMoreOutput?: boolean
	commit(): void
	release(): void
}

/** Captured host-only argv. Model arguments cannot select this transport. */
export interface DirectTerminalCommand {
	readonly executable: string
	readonly args: readonly string[]
	readonly env: Readonly<Record<string, string>>
}

/** Immutable, validated interpreter identity captured before command approval. */
export interface CommandShellLaunch {
	readonly shellPath: string
	readonly family: "sh" | "bash" | "zsh" | "powershell" | "cmd"
	readonly login: boolean
	readonly binaryIdentity: string
	readonly identity: string
}

export interface TerminalProcessOrigin {
	readonly taskId: string | undefined
	readonly cwd: string
}

export interface AlphaTerminal {
	readonly shellLaunch?: CommandShellLaunch
	provider: AlphaTerminalProvider
	id: number
	busy: boolean
	running: boolean
	taskId?: string
	commandEnv?: Record<string, string>
	process?: AlphaTerminalProcess
	getCurrentWorkingDirectory(): string
	isClosed: () => boolean
	runCommand: (
		command: string,
		callbacks: AlphaTerminalCallbacks,
		directCommand?: DirectTerminalCommand,
	) => AlphaTerminalProcessResultPromise
	setActiveStream(stream: AsyncIterable<string> | undefined, pid?: number): void
	shellExecutionComplete(exitDetails: ExitCodeDetails): void
	getProcessOrigin(process: AlphaTerminalProcess): TerminalProcessOrigin | undefined
	getProcessesWithOutput(): AlphaTerminalProcess[]
	getUnretrievedOutput(): string
	getLastCommand(include?: (process: AlphaTerminalProcess) => boolean): string
	cleanCompletedProcessQueue(): void
}

export interface AlphaTerminalCallbacks {
	/** Binds task-owned archival lifetime before launch or any transport callback. */
	onProcessCreated?: (process: AlphaTerminalProcess) => void
	/** Lossless archival sink, independent of detachable line/UI listeners. */
	onOutput?: (chunk: string, process: AlphaTerminalProcess, signal: AbortSignal) => void | Promise<void>
	/** Closes archival ownership on success, reader failure, and terminal disposal. */
	onOutputClosed?: (process: AlphaTerminalProcess) => void | Promise<void>
	onLine: (line: string, process: AlphaTerminalProcess) => void
	onCompleted: (output: string | undefined, process: AlphaTerminalProcess) => void | Promise<void>
	onShellExecutionStarted: (pid: number | undefined, process: AlphaTerminalProcess) => void
	onShellExecutionComplete: (details: ExitCodeDetails, process: AlphaTerminalProcess) => void
	onNoShellIntegration?: (message: string, process: AlphaTerminalProcess) => void
}

export interface AlphaTerminalProcess extends EventEmitter<AlphaTerminalProcessEvents> {
	executionId?: string
	/** Advertised only after the lossless artifact has finished flushing. */
	outputArtifactId?: string
	outputArchiveInterrupted?: boolean
	writeInput?: (input: string) => void | Promise<void>
	interrupt?: () => void | Promise<void>
	/** Hard stop for a user deadline; resolves only after physical command/terminal exit. */
	terminate?: () => Promise<void>
	setOutputWriter?: (writer: (chunk: string, signal: AbortSignal) => void | Promise<void>) => void
	setOutputFinalizer?: (finalizer: () => void | Promise<void>) => void
	finalizeOutput?: () => Promise<void>
	/** Passive archival barrier; never starts finalization or observes the UI/yield thenable. */
	waitForOutputFinalization?: () => Promise<void>
	/** Interrupt only an outstanding raw write before finalization, without physical control. */
	cancelPendingOutputWrite?: () => void
	readonly outputCancellationSignal?: AbortSignal
	hasActiveOutputReceipt?: () => boolean
	/** Non-consuming, provider-sanitized bounded transcript for command progress. */
	getOutputPreview?: () => string
	command: string
	/** Host proof used to reject automatic replay after a terminal observation failure. */
	readonly hasSubmittedCommand?: boolean
	readonly pendingOutputLeaderExit?: CommandToolResult["leader_exit"]
	/** True only after the process emitted its terminal completed/error event. */
	isSettled?: boolean
	/** Completed observers and output persistence have released their ownership. */
	isOutputFinalized?: boolean
	run: (command: string, directCommand?: DirectTerminalCommand) => Promise<void>
	continue: () => void
	abort: () => void | Promise<void>
	hasUnretrievedOutput: () => boolean
	getUnretrievedOutput: () => string
	/**
	 * Captures at most maxCharacters raw characters without consuming them.
	 * A cap cannot split a surrogate pair; a one-unit budget may return empty.
	 * Cleanup may emit up to MAX_TERMINAL_OUTPUT_RECEIPT_CARRY_CHARACTERS
	 * additional deferred ESC/CSI prefix characters in a later receipt.
	 * With boundRenderedOutput, that overflow stays unread for the next receipt.
	 */
	captureUnretrievedOutput(maxCharacters?: number, boundRenderedOutput?: boolean): TerminalOutputReceipt
	trimRetrievedOutput: () => void
}

export type AlphaTerminalProcessResultPromise = AlphaTerminalProcess & Promise<void>

export interface AlphaTerminalProcessEvents {
	output_available: []
	output_receipt_released: []
	finalized: []
	terminal_closed: []
	line: [line: string]
	continue: []
	completed: [output?: string]
	stream_available: [stream: AsyncIterable<string>]
	shell_execution_started: [pid: number | undefined]
	leader_exited_with_open_output: []
	shell_execution_complete: [exitDetails: ExitCodeDetails]
	error: [error: Error]
	no_shell_integration: [message: string]
}

export interface ExitCodeDetails {
	exitCode: number | undefined
	signal?: number | undefined
	signalName?: string
	coreDumpPossible?: boolean
}
