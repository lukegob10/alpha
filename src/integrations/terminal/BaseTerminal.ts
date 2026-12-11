import { truncateOutput, applyRunLengthEncoding } from "../misc/extract-text"
import { MAX_RETAINED_TERMINAL_PROCESSES } from "./types"

import type {
	AlphaTerminalProvider,
	AlphaTerminal,
	AlphaTerminalCallbacks,
	AlphaTerminalProcess,
	AlphaTerminalProcessResultPromise,
	ExitCodeDetails,
	TerminalProcessOrigin,
} from "./types"

export abstract class BaseTerminal implements AlphaTerminal {
	public readonly provider: AlphaTerminalProvider
	public readonly id: number
	public readonly initialCwd: string

	public busy: boolean
	public running: boolean
	protected streamClosed: boolean

	public taskId?: string
	private activeProcess?: AlphaTerminalProcess
	// A reused adapter still holds unread output from its previous commands.
	private readonly processOrigins = new WeakMap<AlphaTerminalProcess, TerminalProcessOrigin>()
	public completedProcesses: AlphaTerminalProcess[] = []

	constructor(provider: AlphaTerminalProvider, id: number, cwd: string) {
		this.provider = provider
		this.id = id
		this.initialCwd = cwd
		this.busy = false
		this.running = false
		this.streamClosed = false
	}

	public getCurrentWorkingDirectory(): string {
		return this.initialCwd
	}

	public get process(): AlphaTerminalProcess | undefined {
		return this.activeProcess
	}

	public set process(process: AlphaTerminalProcess | undefined) {
		if (process && !this.processOrigins.has(process)) {
			this.processOrigins.set(process, { taskId: this.taskId, cwd: this.getCurrentWorkingDirectory() })
		}
		this.activeProcess = process
	}

	public getProcessOrigin(process: AlphaTerminalProcess): TerminalProcessOrigin | undefined {
		return this.processOrigins.get(process)
	}

	abstract isClosed(): boolean

	abstract runCommand(command: string, callbacks: AlphaTerminalCallbacks): AlphaTerminalProcessResultPromise

	/**
	 * Sets the active stream for this terminal and notifies the process
	 * @param stream The stream to set, or undefined to clean up
	 * @throws Error if process is undefined when a stream is provided
	 */
	public setActiveStream(stream: AsyncIterable<string> | undefined, pid?: number): void {
		if (stream) {
			if (!this.process) {
				this.running = false

				console.warn(
					`[Terminal ${this.provider}/${this.id}] process is undefined, so cannot set terminal stream (probably user-initiated non-Alpha command)`,
				)

				return
			}

			this.running = true
			this.streamClosed = false
			this.process.emit("shell_execution_started", pid)
			this.process.emit("stream_available", stream)
		} else {
			this.streamClosed = true
		}
	}

	/**
	 * Handles shell execution completion for this terminal.
	 * @param exitDetails The exit details of the shell execution
	 */
	public shellExecutionComplete(exitDetails: ExitCodeDetails) {
		this.busy = false
		this.running = false

		const completed = this.process
		if (!completed) return

		// Add to the front of the queue (most recent first).
		if (completed.isOutputFinalized === false || completed.hasUnretrievedOutput()) {
			this.completedProcesses.unshift(completed)
		}

		try {
			completed.emit("shell_execution_complete", exitDetails)
		} finally {
			// An exit observer can synchronously reuse this terminal.
			if (this.process === completed) this.process = undefined
			this.cleanCompletedProcessQueue()
		}
	}

	public get isStreamClosed(): boolean {
		return this.streamClosed
	}

	/**
	 * Gets the last executed command
	 * @returns The last command string or empty string if none
	 */
	public getLastCommand(include?: (process: AlphaTerminalProcess) => boolean): string {
		if (this.process && (!include || include(this.process))) return this.process.command || ""
		const completed = include ? this.completedProcesses.find(include) : this.completedProcesses[0]
		return completed?.command || ""
	}

	/**
	 * Cleans the process queue by removing processes that no longer have unretrieved output
	 * or don't belong to the current task
	 */
	public cleanCompletedProcessQueue(): void {
		let retained = 0
		this.completedProcesses = this.completedProcesses.filter((process) => {
			process.trimRetrievedOutput()
			// A VS Code shell can exit before its reader delivers the first byte.
			if (process.isOutputFinalized === false) return true
			if (!process.hasUnretrievedOutput()) return false
			// A shell end event can precede reader/persistence completion. Never
			// prune a live reader or a reserved output transaction.
			if (!process.isSettled || (this.process === process && this.running) || process.hasActiveOutputReceipt?.())
				return true
			return ++retained <= MAX_RETAINED_TERMINAL_PROCESSES
		})
	}

	/**
	 * Gets all processes with unretrieved output
	 * @returns Array of processes with unretrieved output
	 */
	public getProcessesWithOutput(): AlphaTerminalProcess[] {
		this.cleanCompletedProcessQueue()
		return this.completedProcesses.filter((process) => process.hasUnretrievedOutput())
	}

	/**
	 * Gets all unretrieved output from both active and completed processes
	 * @returns Combined unretrieved output from all processes
	 */
	public getUnretrievedOutput(): string {
		let output = ""

		// First check completed processes to maintain chronological order
		for (const process of this.completedProcesses) {
			const processOutput = process.getUnretrievedOutput()

			if (processOutput) {
				output += processOutput
			}
		}

		// Then check active process for most recent output
		const activeOutput = this.process?.getUnretrievedOutput()

		if (activeOutput) {
			output += activeOutput
		}

		this.cleanCompletedProcessQueue()
		return output
	}

	public static defaultShellIntegrationTimeout = 5_000
	private static shellIntegrationTimeout: number = BaseTerminal.defaultShellIntegrationTimeout
	private static shellIntegrationDisabled: boolean = false
	private static terminalZshClearEolMark: boolean = true
	private static terminalZshOhMy: boolean = false
	private static terminalZshP10k: boolean = false
	private static terminalZdotdir: boolean = false
	private static execaShellPath: string | undefined = undefined

	/**
	 * Compresses terminal output by applying run-length encoding and truncating to line limit
	 * @param input The terminal output to compress
	 * @returns The compressed terminal output
	 */
	public static setShellIntegrationTimeout(timeoutMs: number): void {
		BaseTerminal.shellIntegrationTimeout = timeoutMs
	}

	public static getShellIntegrationTimeout(): number {
		return BaseTerminal.shellIntegrationTimeout
	}

	public static setShellIntegrationDisabled(disabled: boolean): void {
		BaseTerminal.shellIntegrationDisabled = disabled
	}

	public static getShellIntegrationDisabled(): boolean {
		return BaseTerminal.shellIntegrationDisabled
	}

	/**
	 * Sets whether to clear the ZSH EOL mark
	 * @param enabled Whether to clear the ZSH EOL mark
	 */
	public static setTerminalZshClearEolMark(enabled: boolean): void {
		BaseTerminal.terminalZshClearEolMark = enabled
	}

	/**
	 * Gets whether to clear the ZSH EOL mark
	 * @returns Whether the ZSH EOL mark clearing is enabled
	 */
	public static getTerminalZshClearEolMark(): boolean {
		return BaseTerminal.terminalZshClearEolMark
	}

	/**
	 * Sets whether to enable Oh My Zsh shell integration
	 * @param enabled Whether to enable Oh My Zsh shell integration
	 */
	public static setTerminalZshOhMy(enabled: boolean): void {
		BaseTerminal.terminalZshOhMy = enabled
	}

	/**
	 * Gets whether Oh My Zsh shell integration is enabled
	 * @returns Whether Oh My Zsh shell integration is enabled
	 */
	public static getTerminalZshOhMy(): boolean {
		return BaseTerminal.terminalZshOhMy
	}

	/**
	 * Sets whether to enable Powerlevel10k shell integration
	 * @param enabled Whether to enable Powerlevel10k shell integration
	 */
	public static setTerminalZshP10k(enabled: boolean): void {
		BaseTerminal.terminalZshP10k = enabled
	}

	/**
	 * Gets whether Powerlevel10k shell integration is enabled
	 * @returns Whether Powerlevel10k shell integration is enabled
	 */
	public static getTerminalZshP10k(): boolean {
		return BaseTerminal.terminalZshP10k
	}

	/**
	 * Compresses terminal output by applying run-length encoding and truncating to reasonable limits.
	 * Uses hardcoded defaults: 500 lines, 50K characters - these are UI display limits to prevent
	 * memory issues, not the command output preview limit applied to model context.
	 * @param input The terminal output to compress
	 * @returns The compressed terminal output
	 */
	public static compressTerminalOutput(input: string): string {
		// Hardcoded UI display limits - these prevent unbounded memory growth
		// in the chat display, separate from the LLM context limits
		const LINE_LIMIT = 500
		const CHARACTER_LIMIT = 50_000

		return truncateOutput(applyRunLengthEncoding(input), LINE_LIMIT, CHARACTER_LIMIT)
	}

	/**
	 * Sets whether to enable ZDOTDIR handling for zsh
	 * @param enabled Whether to enable ZDOTDIR handling
	 */
	public static setTerminalZdotdir(enabled: boolean): void {
		BaseTerminal.terminalZdotdir = enabled
	}

	/**
	 * Gets whether ZDOTDIR handling is enabled
	 * @returns Whether ZDOTDIR handling is enabled
	 */
	public static getTerminalZdotdir(): boolean {
		return BaseTerminal.terminalZdotdir
	}

	public static setExecaShellPath(shellPath: string | undefined): void {
		BaseTerminal.execaShellPath = shellPath
	}

	public static getExecaShellPath(): string | undefined {
		return BaseTerminal.execaShellPath
	}
}
