// npx vitest run integrations/terminal/__tests__/ExecaTerminalProcess.spec.ts

const mockPid = 12345
const execFileMock = vitest.hoisted(() => vitest.fn())
const discoverMock = vitest.hoisted(() => vitest.fn())

vitest.mock("node:child_process", () => ({
	execFile: (...args: [string, string[], unknown, unknown]) =>
		(args[1][0] === "-A" ? discoverMock : execFileMock)(...args),
}))

vitest.mock("execa", () => {
	const mockKill = vitest.fn()
	const execa = vitest.fn((options: any) => {
		return (_template: TemplateStringsArray, ...args: any[]) =>
			Object.assign(Promise.resolve({ exitCode: 0 }), {
				pid: mockPid,
				iterable: (_opts: any) =>
					(async function* () {
						yield "test output\n"
					})(),
				kill: mockKill,
			})
	})
	return { execa, ExecaError: class extends Error {} }
})

import { execa, ExecaError } from "execa"
import * as commandShell from "../../../utils/shell"
import * as path from "node:path"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import { ExecaTerminal } from "../ExecaTerminal"
import { BaseTerminal } from "../BaseTerminal"
import type { AlphaTerminal } from "../types"

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (reason: unknown) => void
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise
		reject = rejectPromise
	})
	return { promise, resolve, reject }
}

describe("ExecaTerminalProcess", () => {
	let mockTerminal: AlphaTerminal
	let terminalProcess: ExecaTerminalProcess
	let originalEnv: NodeJS.ProcessEnv

	beforeEach(() => {
		vitest.useFakeTimers()
		originalEnv = { ...process.env }
		process.env.SystemRoot = "C:\\Windows"
		execFileMock.mockReset()
		execFileMock.mockImplementation((_file, _args, _options, callback) => {
			callback(null, "", "")
			return {}
		})
		discoverMock.mockReset().mockImplementation((_file, _args, _options, callback) => callback(null, "", ""))
		BaseTerminal.setExecaShellPath(undefined)
		mockTerminal = {
			provider: "execa",
			id: 1,
			busy: false,
			running: false,
			getCurrentWorkingDirectory: vitest.fn().mockReturnValue("/test/cwd"),
			isClosed: vitest.fn().mockReturnValue(false),
			runCommand: vitest.fn(),
			setActiveStream: vitest.fn(),
			shellExecutionComplete: vitest.fn((details) => {
				mockTerminal.running = false
				mockTerminal.busy = false
				terminalProcess.emit("shell_execution_complete", details)
				mockTerminal.process = undefined
			}),
			getProcessesWithOutput: vitest.fn().mockReturnValue([]),
			getUnretrievedOutput: vitest.fn().mockReturnValue(""),
			getLastCommand: vitest.fn().mockReturnValue(""),
			cleanCompletedProcessQueue: vitest.fn(),
		} as unknown as AlphaTerminal
		terminalProcess = new ExecaTerminalProcess(mockTerminal)
	})

	afterEach(async () => {
		// POSIX runs schedule optional PID refinement after the output stream ends.
		// Settle those callbacks before the next test replaces the process discovery mock.
		await vitest.runOnlyPendingTimersAsync()
		vitest.useRealTimers()
		process.env = originalEnv
		vitest.clearAllMocks()
	})

	describe("trusted direct argv transport", () => {
		it.each([false, true])(
			"does not launch after cancellation in the creation hook (direct argv: %s)",
			async (direct) => {
				const terminal = new ExecaTerminal(90, "/test/cwd")
				const completed = vitest.fn()
				const exited = vitest.fn()
				const closed = vitest.fn()
				const command = terminal.runCommand(
					"cancelled command",
					{
						onProcessCreated: (process) => void process.abort(),
						onLine: vitest.fn(),
						onCompleted: completed,
						onOutputClosed: closed,
						onShellExecutionStarted: vitest.fn(),
						onShellExecutionComplete: exited,
					},
					direct ? { executable: "/trusted/rg", args: ["needle"], env: {} } : undefined,
				)
				await command
				await command.waitForOutputFinalization?.()
				expect(execa).not.toHaveBeenCalled()
				expect(exited).toHaveBeenCalledExactlyOnceWith({ exitCode: 130, signalName: "SIGINT" }, command)
				expect(completed).toHaveBeenCalledExactlyOnceWith("", command)
				expect(closed).toHaveBeenCalledOnce()
				expect(command.isSettled).toBe(true)
				expect(terminal.process).toBeUndefined()
				expect(terminal.running).toBe(false)
				expect(terminal.busy).toBe(false)
			},
		)

		it("launches built-in Windows PowerShell for default commands with UTF-8 output", async () => {
			const originalPlatform = process.platform
			Object.defineProperty(process, "platform", { value: "win32" })
			const spawn = vitest.fn().mockReturnValue(Object.assign(Promise.resolve({ exitCode: 0 }), { pid: mockPid }))
			const factory = vitest.fn().mockReturnValue(spawn)
			vitest.mocked(execa).mockImplementationOnce(factory)
			const command = "Get-Content -LiteralPath 'outside file.txt'"
			try {
				await terminalProcess.run(command)
				const options = factory.mock.lastCall?.[0] as { shell?: boolean | string } | undefined
				expect(options?.shell).toBe(false)
				expect(spawn).toHaveBeenCalledExactlyOnceWith(
					"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
					["-NoProfile", "-Command", expect.stringMatching(/OutputEncoding=.*UTF8.*\nGet-Content/)],
				)
			} finally {
				Object.defineProperty(process, "platform", { value: originalPlatform })
			}
		})

		it("executes an approved shell/startup choice without consulting later global shell settings", async () => {
			const child = Object.assign(Promise.resolve({ exitCode: 0 }), {
				iterable: () =>
					(async function* () {
						yield "selected shell output\n"
					})(),
				kill: vitest.fn(),
			})
			const spawn = vitest.fn().mockReturnValue(child)
			const factory = vitest.fn().mockReturnValue(spawn)
			vitest.mocked(execa).mockImplementationOnce(factory)
			vitest.spyOn(commandShell, "assertCommandShellLaunchUnchanged").mockResolvedValue(undefined)
			Object.assign(mockTerminal, {
				shellLaunch: Object.freeze({
					shellPath: "/bin/bash",
					family: "bash",
					login: false,
					binaryIdentity: "binary",
					identity: "selected",
				}),
			})
			BaseTerminal.setExecaShellPath("changed-global-shell")
			const command = "printf '%s' 'quoted argument;$(literal shell code)'"
			await terminalProcess.run(command)
			expect(factory).toHaveBeenCalledWith(
				expect.objectContaining({ shell: false, extendEnv: true, stdin: "ignore" }),
			)
			expect(spawn).toHaveBeenCalledExactlyOnceWith("/bin/bash", ["-c", command])
		})

		it("executes the captured executable, argv and environment without a shell or ambient extension", async () => {
			const child = Object.assign(Promise.resolve({ exitCode: 0 }), {
				iterable: () =>
					(async function* () {
						yield "argv output\n"
					})(),
				kill: vitest.fn(),
			})
			const spawn = vitest.fn().mockReturnValue(child)
			const factory = vitest.fn().mockReturnValue(spawn)
			vitest.mocked(execa).mockImplementationOnce(factory)
			process.env.UNREVIEWED_COMMAND_ENV = "must not reach the direct child"
			mockTerminal.commandEnv = { TERMINAL_ONLY_ENV: "must not replace the approved snapshot" }
			const executable = path.join(process.platform === "win32" ? "C:\\trusted" : "/trusted", "rg")
			const args = ["--no-config", "-n", "one two;$(not-a-shell)", "src/file with spaces.txt"]
			const env = { PATH: "captured-path", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }
			await terminalProcess.run("display text; $(must-not-be-interpreted)", { executable, args, env })
			expect(factory).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					shell: false,
					extendEnv: false,
					cwd: "/test/cwd",
					env,
					all: true,
					buffer: false,
					stdin: "ignore",
				}),
			)
			expect(spawn).toHaveBeenCalledExactlyOnceWith(executable, args)
			expect(factory.mock.calls[0][0].env).toEqual(env)
			expect(mockTerminal.shellExecutionComplete).toHaveBeenCalledExactlyOnceWith({
				exitCode: 0,
				signalName: undefined,
			})
		})

		it("keeps creation, raw output and finalization ownership on the ordinary Execa adapter", async () => {
			const trace: string[] = []
			const raw: string[] = []
			const child = Object.assign(Promise.resolve({ exitCode: 0 }), {
				iterable: () =>
					(async function* () {
						yield "first without newline"
						yield " and tail\n"
					})(),
				kill: vitest.fn(),
			})
			const spawn = vitest.fn()
			spawn.mockImplementation(() => {
				trace.push("spawn")
				return child
			})
			const factory = vitest.fn().mockReturnValue(spawn)
			vitest.mocked(execa).mockImplementationOnce(factory)
			const terminal = new ExecaTerminal(91, "/test/cwd")
			const completed = vitest.fn()
			const closed = vitest.fn(() => {
				trace.push("closed")
			})
			const command = terminal.runCommand(
				"reviewed rg command",
				{
					onProcessCreated: () => {
						trace.push("created")
					},
					onLine: () => undefined,
					onOutput: (chunk) => {
						raw.push(chunk)
						trace.push("raw")
					},
					onCompleted: completed,
					onOutputClosed: closed,
					onShellExecutionStarted: () => undefined,
					onShellExecutionComplete: () => undefined,
				},
				{ executable: "/trusted/rg", args: ["--no-config", "needle", "src"], env: { LANG: "en_US.UTF-8" } },
			)
			await command
			await command.waitForOutputFinalization?.()
			expect(spawn).toHaveBeenCalledExactlyOnceWith("/trusted/rg", ["--no-config", "needle", "src"])
			expect(factory).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ shell: false, extendEnv: false, env: { LANG: "en_US.UTF-8" } }),
			)
			expect(trace[0]).toBe("created")
			expect(trace[1]).toBe("spawn")
			expect(trace.at(-1)).toBe("closed")
			expect(raw).toEqual(["first without newline", " and tail\n"])
			expect(completed).toHaveBeenCalledExactlyOnceWith("first without newline and tail\n", command)
			expect(closed).toHaveBeenCalledOnce()
			expect(command.isOutputFinalized).toBe(true)
			expect(terminal.process).toBeUndefined()
			expect(terminal.running).toBe(false)
		})
	})

	describe("UTF-8 encoding fix", () => {
		it("makes bundled rg available to the Execa shell when it is absent from PATH", async () => {
			const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH"
			const basePath = process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin"
			const rgPath = path.join(process.platform === "win32" ? "C:\\alpha-rg" : "/alpha-rg", "rg.exe")
			process.env[pathKey] = basePath
			mockTerminal.commandEnv = { [pathKey]: `${path.dirname(rgPath)}${path.delimiter}${basePath}` }

			await terminalProcess.run("rg --version")

			const options = vitest.mocked(execa).mock.lastCall?.[0] as unknown as { env: Record<string, string> }
			expect(options.env[pathKey]).toBe(`${path.dirname(rgPath)}${path.delimiter}${basePath}`)
		})

		it("should set LANG and LC_ALL to en_US.UTF-8", async () => {
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					cwd: "/test/cwd",
					all: true,
					env: expect.objectContaining({
						LANG: "en_US.UTF-8",
						LC_ALL: "en_US.UTF-8",
					}),
				}),
			)
		})

		it("should preserve existing environment variables", async () => {
			process.env.EXISTING_VAR = "existing"
			terminalProcess = new ExecaTerminalProcess(mockTerminal)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			const calledOptions = execaMock.mock.calls[0][0] as any
			expect(calledOptions.env.EXISTING_VAR).toBe("existing")
		})

		it("should override existing LANG and LC_ALL values", async () => {
			process.env.LANG = "C"
			process.env.LC_ALL = "POSIX"
			terminalProcess = new ExecaTerminalProcess(mockTerminal)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			const calledOptions = execaMock.mock.calls[0][0] as any
			expect(calledOptions.env.LANG).toBe("en_US.UTF-8")
			expect(calledOptions.env.LC_ALL).toBe("en_US.UTF-8")
		})

		it("should use execaShellPath when set", async () => {
			BaseTerminal.setExecaShellPath("/bin/bash")
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					shell: "/bin/bash",
				}),
			)
		})

		it("uses the platform shell outside Windows without a configured override", async () => {
			const originalPlatform = process.platform
			Object.defineProperty(process, "platform", { value: "linux" })
			try {
				await terminalProcess.run("echo test")
				const options = vitest.mocked(execa).mock.lastCall?.[0] as unknown as { shell: boolean | string }
				expect(options.shell).toBe(true)
			} finally {
				Object.defineProperty(process, "platform", { value: originalPlatform })
			}
		})
	})

	describe("basic functionality", () => {
		it.each([1, 2, 255])(
			"returns command exit %s and output without dumping them into the host console",
			async (exitCode) => {
				const errorLog = vitest.spyOn(console, "error").mockImplementation(() => undefined)
				const output = "command diagnostic output\n".repeat(4000)
				const commandError = Object.assign(new ExecaError(), { message: output, exitCode })
				const completed = vitest.fn()
				terminalProcess.on("completed", completed)
				vitest.mocked(execa).mockImplementationOnce((() => () => ({
					pid: mockPid,
					iterable: () =>
						(async function* () {
							yield output
							throw commandError
						})(),
				})) as unknown as typeof execa)
				try {
					await terminalProcess.run("rg sample missing-file")
					expect(mockTerminal.shellExecutionComplete).toHaveBeenCalledWith({
						exitCode,
						signalName: undefined,
					})
					expect(completed).toHaveBeenCalledWith(output)
					expect(errorLog).not.toHaveBeenCalled()
				} finally {
					errorLog.mockRestore()
				}
			},
		)

		it("releases the actual terminal binding after a completed command", async () => {
			const terminal = new ExecaTerminal(2, "/test/cwd")
			const command = terminal.runCommand("echo test", {
				onLine: vitest.fn(),
				onCompleted: vitest.fn(),
				onShellExecutionStarted: vitest.fn(),
				onShellExecutionComplete: vitest.fn(),
			})
			await command

			expect(command.isSettled).toBe(true)
			expect(terminal.running).toBe(false)
			expect(terminal.busy).toBe(false)
			expect(terminal.process).toBeUndefined()
		})

		it("should create instance with terminal reference", () => {
			expect(terminalProcess).toBeInstanceOf(ExecaTerminalProcess)
			expect(terminalProcess.terminal).toBe(mockTerminal)
		})

		it("should emit shell_execution_complete with exitCode 0", async () => {
			const spy = vitest.fn()
			terminalProcess.on("shell_execution_complete", spy)
			await terminalProcess.run("echo test")
			expect(spy).toHaveBeenCalledExactlyOnceWith({ exitCode: 0, signalName: undefined })
		})

		it("does not report a cancelled command as a successful execution", async () => {
			const spy = vitest.fn()
			const completed = vitest.fn()
			const exited = deferred<{ exitCode: number }>()
			const outputAccepted = deferred<void>()
			const releaseOutput = deferred<void>()
			const readerFinished = deferred<void>()
			const cancellation = Object.assign(new ExecaError(), { signal: "SIGKILL" })
			terminalProcess.on("shell_execution_complete", spy)
			terminalProcess.on("completed", completed)
			terminalProcess.once("output_available", () => outputAccepted.resolve())
			vitest.mocked(execa).mockImplementationOnce(
				(() => () =>
					Object.assign(exited.promise, {
						// A transport without a published PID must still await its physical result.
						iterable: () =>
							(async function* () {
								try {
									yield "output before cancellation\n"
									await releaseOutput.promise
								} finally {
									readerFinished.resolve()
								}
							})(),
					})) as unknown as typeof execa,
			)
			const run = terminalProcess.run("echo test")
			try {
				await outputAccepted.promise
				await terminalProcess.abort()
				releaseOutput.resolve()
				await readerFinished.promise
				expect(spy).not.toHaveBeenCalled()
				expect(completed).not.toHaveBeenCalled()
				exited.reject(cancellation)
				await run

				expect(spy).toHaveBeenCalledExactlyOnceWith({ exitCode: undefined, signalName: "SIGKILL" })
				expect(completed).toHaveBeenCalledExactlyOnceWith("output before cancellation\n")
				expect(terminalProcess.isSettled).toBe(true)
				expect(terminalProcess.isOutputFinalized).toBe(true)
			} finally {
				releaseOutput.resolve()
				exited.reject(cancellation)
				await run
			}
		})

		it("should emit completed event with full output", async () => {
			const spy = vitest.fn()
			terminalProcess.on("completed", spy)
			await terminalProcess.run("echo test")
			expect(spy).toHaveBeenCalledWith("test output\n")
		})

		it("should set and clear active stream", async () => {
			await terminalProcess.run("echo test")
			expect(mockTerminal.setActiveStream).toHaveBeenCalledWith(expect.any(Object), mockPid)
			expect(mockTerminal.setActiveStream).toHaveBeenLastCalledWith(undefined)
		})

		it("skips POSIX PID refinement after a short command has settled", async () => {
			const originalPlatform = process.platform
			Object.defineProperty(process, "platform", { value: "linux" })
			try {
				await terminalProcess.run("echo test")
				await vitest.advanceTimersByTimeAsync(100)

				expect(discoverMock).not.toHaveBeenCalled()
			} finally {
				Object.defineProperty(process, "platform", { value: originalPlatform })
			}
		})
	})

	describe("trimRetrievedOutput", () => {
		it("clears buffer when all output has been retrieved", () => {
			// Set up a scenario where all output has been retrieved
			terminalProcess["fullOutput"] = "test output data"
			terminalProcess["lastRetrievedIndex"] = 16 // Same as fullOutput.length

			// Access the protected method through type casting
			;(terminalProcess as any).trimRetrievedOutput()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})

		it("does not clear buffer when there is unretrieved output", () => {
			// Set up a scenario where not all output has been retrieved
			terminalProcess["fullOutput"] = "test output data"
			terminalProcess["lastRetrievedIndex"] = 5 // Less than fullOutput.length
			;(terminalProcess as any).trimRetrievedOutput()

			// Buffer should NOT be cleared - there's still unretrieved content
			expect(terminalProcess["fullOutput"]).toBe("test output data")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(5)
		})

		it("does nothing when buffer is already empty", () => {
			terminalProcess["fullOutput"] = ""
			terminalProcess["lastRetrievedIndex"] = 0
			;(terminalProcess as any).trimRetrievedOutput()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})

		it("clears buffer when lastRetrievedIndex exceeds fullOutput length", () => {
			// Edge case: index is greater than current length (could happen if output was modified)
			terminalProcess["fullOutput"] = "short"
			terminalProcess["lastRetrievedIndex"] = 100
			;(terminalProcess as any).trimRetrievedOutput()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})
	})

	describe("abort", () => {
		let originalPlatform: PropertyDescriptor | undefined

		beforeEach(() => {
			originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")
			Object.defineProperty(process, "platform", { value: "win32" })
		})

		afterEach(() => {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform)
		})

		it("uses native taskkill with tree and force flags on Windows", async () => {
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			await terminalProcess.abort()

			expect(execFileMock).toHaveBeenCalledOnce()
			expect(execFileMock.mock.calls[0].slice(0, 3)).toEqual([
				"C:\\Windows\\System32\\taskkill.exe",
				["/PID", "12345", "/T", "/F"],
				{ windowsHide: true, timeout: 5_000 },
			])
			expect(discoverMock).not.toHaveBeenCalled()
		})

		it("returns one shared promise for repeated aborts", async () => {
			let finishTaskkill!: () => void
			execFileMock.mockImplementation((_file, _args, _options, callback) => {
				finishTaskkill = () => callback(null, "", "")
				return {}
			})
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			const first = terminalProcess.abort()
			const second = terminalProcess.abort()

			expect(second).toBe(first)
			await vitest.waitFor(() => expect(execFileMock).toHaveBeenCalledOnce())
			finishTaskkill()
			await expect(first).resolves.toBeUndefined()
		})

		it("rejects a taskkill failure while the root process is still alive", async () => {
			const warning = vitest.spyOn(console, "warn").mockImplementation(() => undefined)
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			const taskkillError = Object.assign(new Error("access denied"), { code: 1 })
			execFileMock.mockImplementation((_file, _args, _options, callback) => {
				callback(taskkillError, "", "")
				return {}
			})
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			try {
				await expect(terminalProcess.abort()).rejects.toThrow("taskkill failed for PID 12345: access denied")
				expect(processKill).toHaveBeenCalledWith(12_345, 0)
			} finally {
				warning.mockRestore()
				processKill.mockRestore()
			}
		})

		it("allows a failed process-tree termination to be retried", async () => {
			const warning = vitest.spyOn(console, "warn").mockImplementation(() => undefined)
			const processKill = vitest.spyOn(process, "kill").mockReturnValue(true)
			execFileMock
				.mockImplementationOnce((_file, _args, _options, callback) => {
					callback(Object.assign(new Error("access denied"), { code: 5 }), "", "")
					return {}
				})
				.mockImplementationOnce((_file, _args, _options, callback) => {
					callback(null, "", "")
					return {}
				})
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			try {
				await expect(terminalProcess.abort()).rejects.toThrow("access denied")
				await expect(terminalProcess.abort()).resolves.toBeUndefined()
				expect(execFileMock).toHaveBeenCalledTimes(2)
			} finally {
				warning.mockRestore()
				processKill.mockRestore()
			}
		})

		it("treats an already-exited taskkill root as successful", async () => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("not found"), { code: "ESRCH" })
			})
			execFileMock.mockImplementation((_file, _args, _options, callback) => {
				callback(Object.assign(new Error("not found"), { code: 128 }), "", "")
				return {}
			})
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			try {
				await expect(terminalProcess.abort()).resolves.toBeUndefined()
			} finally {
				processKill.mockRestore()
			}
		})

		it("reports unconfirmed cleanup when the launcher exits during taskkill with an inherited pipe", async () => {
			const child = {
				pid: mockPid,
				exitCode: null as number | null,
				all: { readableEnded: false, destroyed: false },
			}
			Reflect.set(terminalProcess, "subprocess", child)
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("not found"), { code: "ESRCH" })
			})
			execFileMock.mockImplementation((_file, _args, _options, callback) => {
				child.exitCode = 0
				callback(Object.assign(new Error("not found"), { code: 128 }), "", "")
			})
			try {
				await expect(terminalProcess.abort()).rejects.toThrow("Could not verify process-tree cleanup")
				expect(terminalProcess.isSettled).toBe(false)
				await expect(terminalProcess.abort()).rejects.toThrow("commandSession.unconfirmedStop")
				expect(execFileMock).toHaveBeenCalledOnce()
			} finally {
				processKill.mockRestore()
			}
		})

		it.each(["linux", "darwin", "win32"])(
			"preserves inherited output and declines stale PIDs on %s",
			async (platform) => {
				Object.defineProperty(process, "platform", { value: platform })
				const child = { pid: mockPid, signalCode: "SIGTERM", all: { readableEnded: false, destroyed: false } }
				Reflect.set(terminalProcess, "subprocess", child)
				Reflect.set(terminalProcess, "pid", mockPid + 1)
				mockTerminal.running = true
				mockTerminal.process = terminalProcess
				const kill = vitest.spyOn(process, "kill").mockReturnValue(true)
				try {
					await expect(terminalProcess.interrupt()).rejects.toThrow("commandSession.unconfirmedStop")
					await expect(terminalProcess.abort()).rejects.toThrow("commandSession.unconfirmedStop")
					expect(terminalProcess.isSettled).toBe(false)
					expect(terminalProcess.outputCancellationSignal.aborted).toBe(false)
					expect(discoverMock).not.toHaveBeenCalled()
					expect(execFileMock).not.toHaveBeenCalled()
					expect(kill).not.toHaveBeenCalled()
				} finally {
					kill.mockRestore()
				}
			},
		)

		it("keeps a missing taskkill executable observable", async () => {
			const warning = vitest.spyOn(console, "warn").mockImplementation(() => undefined)
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("not found"), { code: "ESRCH" })
			})
			execFileMock.mockImplementation((_file, _args, _options, callback) => {
				callback(Object.assign(new Error("spawn taskkill ENOENT"), { code: "ENOENT" }), "", "")
				return {}
			})
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			try {
				await expect(terminalProcess.abort()).rejects.toThrow("spawn taskkill ENOENT")
			} finally {
				warning.mockRestore()
				processKill.mockRestore()
			}
		})

		it("keeps a taskkill timeout observable after the root exits", async () => {
			const warning = vitest.spyOn(console, "warn").mockImplementation(() => undefined)
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("not found"), { code: "ESRCH" })
			})
			execFileMock.mockImplementation((_file, _args, _options, callback) => {
				callback(
					Object.assign(new Error("taskkill timed out"), {
						code: null,
						killed: true,
						signal: "SIGTERM",
					}),
					"",
					"",
				)
				return {}
			})
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			try {
				await expect(terminalProcess.abort()).rejects.toThrow("taskkill timed out")
				expect(processKill).not.toHaveBeenCalled()
			} finally {
				warning.mockRestore()
				processKill.mockRestore()
			}
		})

		it("snapshots and kills POSIX descendants before their command shell", async () => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 23_456
			;(terminalProcess as any).pidUpdatePromise = Promise.resolve()
			discoverMock.mockImplementation((_file, _args, _options, callback) => {
				callback(null, "12345 23456\n23456 34567\n", "")
			})

			try {
				await terminalProcess.abort()
				expect(processKill.mock.calls).toEqual([
					[34_567, "SIGKILL"],
					[23_456, "SIGKILL"],
					[12_345, "SIGKILL"],
				])
				expect(Math.max(...discoverMock.mock.invocationCallOrder)).toBeLessThan(
					Math.min(...processKill.mock.invocationCallOrder),
				)
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it("waits for signalled POSIX children to stop without waiting for zombie reaping", async () => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			terminalProcess["subprocess"] = { pid: 12_345 } as ReturnType<typeof execa>
			terminalProcess["pid"] = 23_456
			execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, "12345 Z\n23456 R\n", "")
			})
			execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, "12345 Z\n23456 Z\n", "")
			})
			try {
				let settled = false
				const abort = terminalProcess.abort().then(() => (settled = true))
				await vitest.advanceTimersByTimeAsync(0)
				expect(settled).toBe(false)
				expect(execFileMock).toHaveBeenCalledWith(
					"ps",
					["-o", "pid=,stat=", "-p", "23456,12345"],
					expect.objectContaining({ timeout: 5_000 }),
					expect.any(Function),
				)
				await vitest.advanceTimersByTimeAsync(25)
				await abort
				expect(settled).toBe(true)
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it("bounds POSIX settlement and leaves a failed stop retryable", async () => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			terminalProcess["subprocess"] = { pid: 12_345 } as ReturnType<typeof execa>
			terminalProcess["pid"] = 12_345
			execFileMock.mockImplementation((_file, _args, _options, callback) => callback(null, "12345 R\n", ""))
			try {
				const rejected = expect(terminalProcess.abort()).rejects.toThrow(
					"Timed out waiting for the terminated process tree to stop",
				)
				await vitest.advanceTimersByTimeAsync(5_000)
				await rejected
				execFileMock.mockImplementation((_file, _args, _options, callback) => {
					callback(Object.assign(new Error("no selected processes"), { code: 1 }), "", "")
				})
				await expect(terminalProcess.abort()).resolves.toBeUndefined()
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it.each(["missing ps", "invalid state"])("keeps POSIX settlement failures observable: %s", async (source) => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			terminalProcess["subprocess"] = { pid: 12_345 } as ReturnType<typeof execa>
			terminalProcess["pid"] = 12_345
			execFileMock.mockImplementation((_file, _args, _options, callback) => {
				callback(
					source === "missing ps" ? Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" }) : null,
					source === "invalid state" ? "unexpected output\n" : "",
					"",
				)
			})
			try {
				await expect(terminalProcess.abort()).rejects.toThrow(
					source === "missing ps"
						? "Failed to inspect terminated process-tree state"
						: "Invalid terminated process-tree state from ps",
				)
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it("keeps POSIX process-tree discovery failures observable", async () => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345
			discoverMock.mockImplementation((_file, _args, _options, callback) => {
				callback(new Error("ps failed"), "", "")
			})

			try {
				await expect(terminalProcess.abort()).rejects.toThrow(
					"Failed to get process tree for PID 12345: ps failed",
				)
				expect(processKill).toHaveBeenCalledWith(12_345, "SIGKILL")
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it("bounds POSIX process-tree discovery", async () => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345
			discoverMock.mockImplementation((_file, _args, { timeout }, callback) => {
				setTimeout(() => callback(new Error("ps timed out"), "", ""), timeout)
			})

			try {
				const abort = terminalProcess.abort()
				const rejected = expect(abort).rejects.toThrow("Failed to get process tree for PID 12345: ps timed out")
				await vitest.advanceTimersByTimeAsync(5_000)
				await rejected
				expect(processKill).toHaveBeenCalledWith(12_345, "SIGKILL")
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it("attempts every known POSIX root when an earlier kill fails", async () => {
			const processKill = vitest
				.spyOn(process, "kill")
				.mockImplementationOnce(() => {
					throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
				})
				.mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 23_456

			try {
				await expect(terminalProcess.abort()).rejects.toThrow("Failed to kill process 23456")
				expect(processKill.mock.calls).toEqual([
					[23_456, "SIGKILL"],
					[12_345, "SIGKILL"],
				])
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it("bounds the optional POSIX PID refinement before abort discovery", async () => {
			const warning = vitest.spyOn(console, "warn").mockImplementation(() => undefined)
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			let releaseStream!: () => void
			const subprocess = {
				pid: 12_345,
				iterable: () =>
					(async function* () {
						yield await new Promise<string>((resolve) => (releaseStream = () => resolve("")))
					})(),
				kill: vitest.fn(),
			}
			vitest.mocked(execa).mockImplementationOnce((() => () => subprocess) as any)
			discoverMock.mockImplementationOnce((_file, _args, { timeout }, callback) => {
				setTimeout(() => callback(new Error("ps timed out"), "", ""), timeout)
			})

			const run = terminalProcess.run("long-running-command")
			const abort = terminalProcess.abort()

			try {
				await vitest.advanceTimersByTimeAsync(1_100)
				await expect(abort).resolves.toBeUndefined()
				expect(discoverMock).toHaveBeenCalledTimes(2)
				releaseStream()
				await run
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				warning.mockRestore()
				processKill.mockRestore()
			}
		})

		it("keeps POSIX PID refinement for a pending abort after the command settles", async () => {
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => true)
			Object.defineProperty(process, "platform", { value: "linux" })
			try {
				const run = terminalProcess.run("echo test")
				const abort = terminalProcess.abort()
				await run
				expect(discoverMock).not.toHaveBeenCalled()

				await vitest.advanceTimersByTimeAsync(100)
				await abort

				expect(discoverMock).toHaveBeenCalledTimes(2)
				expect(processKill).toHaveBeenCalledExactlyOnceWith(mockPid, "SIGKILL")
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				processKill.mockRestore()
			}
		})

		it("keeps non-benign POSIX kill failures observable", async () => {
			const warning = vitest.spyOn(console, "warn").mockImplementation(() => undefined)
			const processKill = vitest.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
			})
			Object.defineProperty(process, "platform", { value: "linux" })
			;(terminalProcess as any).subprocess = { pid: 12_345 }
			;(terminalProcess as any).pid = 12_345

			try {
				await expect(terminalProcess.abort()).rejects.toThrow(
					"Failed to kill process 12345: operation not permitted",
				)
			} finally {
				Object.defineProperty(process, "platform", { value: "win32" })
				warning.mockRestore()
				processKill.mockRestore()
			}
		})
	})
})
