import path from "path"
import os from "os"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ToolScheduler, type ToolExecutionHost, type ToolExecutionMode } from "../ToolScheduler"
import { createToolPolicySnapshot } from "../ToolPolicy"
import { ToolRegistry, type ToolDescriptor } from "../../tools/ToolRegistry"

function fixture(
	mode: ToolExecutionMode,
	count = 12,
	preparation: "read" | "fallback" | "mutation" | "unavailable" = "read",
	durationForCall: (id: string) => number = () => 100,
	requirePreparedCommandRead = false,
	deferResultCommit = false,
	finalizeForCall?: (id: string) => Promise<void>,
) {
	let active = 0
	let peak = 0
	const trace: string[] = []
	const onProgress = vi.fn<(callId?: string) => void | Promise<void>>()
	const getCommandReadPreflight = vi.fn<NonNullable<ToolDescriptor["getCommandReadPreflight"]>>()
	const cwd = path.resolve(os.tmpdir(), "command-batch-fixture")
	const host: ToolExecutionHost = {
		taskId: "batch",
		cwd,
		userMessageContent: [],
		pushToolResultToUserContent(result) {
			host.userMessageContent.push(result)
			return true
		},
		say: async () => {},
		recordToolUsage: vi.fn(),
		askApproval: vi.fn(async () => {
			expect(active).toBe(0)
			trace.push("approval")
			return { response: "yesButtonClicked" as const }
		}),
	}
	const run: ToolDescriptor["execute"] = async ({ call, callbacks }) => {
		active++
		peak = Math.max(peak, active)
		trace.push(`start:${call.id}`)
		await new Promise<void>((resolve) => setTimeout(resolve, durationForCall(call.id!)))
		active--
		trace.push(`end:${call.id}`)
		callbacks.setResultMetadata?.({ status: "success", exitCode: 0 })
		callbacks.pushToolResult(call.id!)
	}
	const descriptor: ToolDescriptor = {
		name: "execute_command",
		aliases: [],
		schema: { type: "function", function: { name: "execute_command", parameters: { type: "object" } } },
		capabilities: {
			concurrency: "serial",
			sideEffects: "workspace",
			controlFlow: false,
			requiresApproval: true,
			parallelCommandRead: true,
		},
		getCommandReadPreflight,
		prepareParallelCommand: async (context) => {
			if (preparation === "unavailable") return undefined
			if (preparation === "mutation" && context.call.id === "command-4") return undefined
			if (!(await context.callbacks.askApproval("command", "git status"))) return undefined
			if (preparation === "fallback") return { scope: cwd, serialFallback: true }
			return {
				scope: cwd,
				run: async (callbacks) => {
					await run({ ...context, callbacks: { ...context.callbacks, ...callbacks } })
					return async () => {
						await finalizeForCall?.(context.call.id!)
						trace.push(`publish:${context.call.id}`)
					}
				},
			}
		},
		execute: async (context) => {
			if (await context.callbacks.askApproval("command", "git status")) await run(context)
		},
	}
	const registry = new ToolRegistry({ includeBuiltIns: false })
	registry.register(descriptor)
	const controller = new AbortController()
	const admission = new AbortController()
	const scheduler = new ToolScheduler({
		executionHost: host,
		registry,
		mode: "code",
		executionMode: mode,
		policy: createToolPolicySnapshot({
			visibleTools: ["execute_command"],
			capabilities: { execute_command: descriptor.capabilities },
		}),
		signal: controller.signal,
		admissionSignal: admission.signal,
		preserveAbortedResults: true,
		requirePreparedCommandRead,
		deferResultCommit,
		onEvent: (event) => {
			if (event.type === "progress") return onProgress(event.callId)
		},
	})
	const calls = Array.from({ length: count }, (_, index) => ({
		type: "tool_call" as const,
		id: `command-${index}`,
		name: requirePreparedCommandRead ? "exec_command" : "execute_command",
		arguments: requirePreparedCommandRead
			? { cmd: "git status", yield_time_ms: 10_000 }
			: { command: "git status" },
	}))
	return {
		scheduler,
		calls,
		host,
		trace,
		controller,
		admission,
		registry,
		descriptor,
		onProgress,
		getCommandReadPreflight,
		peak: () => peak,
		active: () => active,
	}
}

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

function installPreflight(
	test: ReturnType<typeof fixture>,
	check: (id: string, signal?: AbortSignal) => Promise<boolean>,
) {
	test.getCommandReadPreflight.mockImplementation(({ task, call }, policy) => async (signal) => {
		if (!(await check(call.id!, signal))) return undefined
		return (callbacks) => {
			test.trace.push(`approve:${call.id}`)
			return test.descriptor.prepareParallelCommand!({ task, call, callbacks, signal }, policy)
		}
	})
}

describe("approved command batches", () => {
	afterEach(() => vi.useRealTimers())

	it.each(["serial", "selective-parallel"] as const)("measures the same 12 inspections in %s mode", async (mode) => {
		vi.useFakeTimers()
		const test = fixture(mode)
		const started = Date.now()
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		const elapsed = Date.now() - started
		console.info(JSON.stringify({ mode, commands: 12, elapsedMs: elapsed, peakProcesses: test.peak() }))
		expect(outcome.results.map((result) => result.callId)).toEqual(test.calls.map((call) => call.id))
		expect(outcome.results.every((result) => result.status === "success" && result.exitCode === 0)).toBe(true)
		expect(test.host.askApproval).toHaveBeenCalledTimes(12)
		expect(test.host.recordToolUsage).toHaveBeenCalledTimes(12)
		expect(test.active()).toBe(0)
		expect(elapsed).toBe(mode === "serial" ? 1_200 : 300)
		expect(test.peak()).toBe(mode === "serial" ? 1 : 4)
	})

	it("measures time to the first spawn across command approvals and progress publication", async () => {
		vi.useFakeTimers()
		const startedAt = Date.now()
		let firstSpawnMs: number | undefined
		const test = fixture("selective-parallel", 4, "read", () => {
			firstSpawnMs ??= Date.now() - startedAt
			return 100
		})
		const approval = vi.mocked(test.host.askApproval!)
		const approve = approval.getMockImplementation()!
		approval.mockImplementation(async (...args) => {
			await new Promise<void>((resolve) => setTimeout(resolve, 5))
			return approve(...args)
		})
		test.onProgress.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))

		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		const elapsedMs = Date.now() - startedAt
		console.info(
			JSON.stringify({ commands: 4, firstSpawnMs, elapsedMs, progressEvents: test.onProgress.mock.calls.length }),
		)
		expect(firstSpawnMs).toBe(25)
		expect(elapsedMs).toBe(140)
		expect(test.onProgress.mock.calls.map(([callId]) => callId)).toEqual(test.calls.map(({ id }) => id))
		expect(approval).toHaveBeenCalledTimes(4)
		expect(test.trace.slice(0, 4)).toEqual(Array(4).fill("approval"))
		expect(outcome.results.map(({ callId }) => callId)).toEqual(test.calls.map(({ id }) => id))
		expect(outcome.results.every((result) => result.status === "success")).toBe(true)
	})

	it("overlaps a bounded set of checks and consumes approvals in model order", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 6)
		const checks = new Map(test.calls.map(({ id }) => [id, deferred()]))
		const checked: string[] = []
		installPreflight(test, async (id) => {
			checked.push(id)
			await checks.get(id)!.promise
			return true
		})
		const approval = vi.mocked(test.host.askApproval!)

		const pending = test.scheduler.run(test.calls)
		await vi.advanceTimersByTimeAsync(0)
		expect(checked).toEqual(test.calls.slice(0, 4).map(({ id }) => id))
		checks.get("command-1")!.resolve()
		await vi.advanceTimersByTimeAsync(0)
		expect(approval).not.toHaveBeenCalled()
		checks.get("command-0")!.resolve()
		await vi.advanceTimersByTimeAsync(0)
		expect(approval).toHaveBeenCalledTimes(2)
		expect(test.trace.filter((event) => event.startsWith("approve:"))).toEqual([
			"approve:command-0",
			"approve:command-1",
		])
		expect(test.active()).toBe(0)

		for (const gate of checks.values()) gate.resolve()
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(checked).toEqual(test.calls.map(({ id }) => id))
		expect(approval).toHaveBeenCalledTimes(6)
		expect(test.trace.filter((event) => event.startsWith("approve:"))).toEqual(
			test.calls.map(({ id }) => `approve:${id}`),
		)
		expect(test.peak()).toBe(4)
		expect(outcome.results.map(({ callId }) => callId)).toEqual(test.calls.map(({ id }) => id))
		expect(outcome.results.every(({ status }) => status === "success")).toBe(true)
	})

	it("rechecks later candidates after inconclusive isolation exposes a serial command", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 4)
		installPreflight(test, async (id) => {
			test.trace.push(`check:${id}`)
			return id !== "command-1"
		})
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending

		const serialStart = test.trace.indexOf("start:command-1")
		const serialEnd = test.trace.indexOf("end:command-1")
		expect(test.trace.indexOf("end:command-0")).toBeLessThan(serialStart)
		for (const id of ["command-2", "command-3"]) {
			expect(test.trace.indexOf(`check:${id}`)).toBeLessThan(serialStart)
			expect(test.trace.lastIndexOf(`check:${id}`)).toBeGreaterThan(serialEnd)
			expect(test.trace.indexOf(`start:${id}`)).toBeGreaterThan(serialEnd)
		}
		expect(test.host.askApproval).toHaveBeenCalledTimes(4)
		expect(outcome.results.map(({ status }) => status)).toEqual(Array(4).fill("success"))
	})

	it("joins cancelled checks before closing each call without approval or execution", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 6)
		const checked: string[] = []
		const cancelled: string[] = []
		installPreflight(test, async (id, signal) => {
			checked.push(id)
			await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }))
			cancelled.push(id)
			return false
		})
		const pending = test.scheduler.run(test.calls)
		await vi.advanceTimersByTimeAsync(0)
		expect(checked).toEqual(test.calls.slice(0, 4).map(({ id }) => id))
		test.controller.abort()
		const outcome = await pending

		expect(cancelled).toEqual(checked)
		expect(test.host.askApproval).not.toHaveBeenCalled()
		expect(test.trace).toEqual([])
		expect(outcome.status).toBe("aborted")
		expect(outcome.results.map(({ status }) => status)).toEqual(Array(6).fill("cancelled"))
		expect(test.host.userMessageContent).toHaveLength(6)
	})

	it("joins out-of-order processes before publishing their outputs in model-call order", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 4, "read", (id) => 40 - Number(id.split("-")[1]) * 10)
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(test.trace.filter((entry) => entry.startsWith("end:"))).toEqual([
			"end:command-3",
			"end:command-2",
			"end:command-1",
			"end:command-0",
		])
		expect(test.trace.slice(-4)).toEqual(test.calls.map(({ id }) => `publish:${id}`))
		expect(outcome.results.map(({ callId }) => callId)).toEqual(test.calls.map(({ id }) => id))
	})

	it("measures twelve unequal-duration inspections with four bounded workers", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 12, "read", (id) => (id === "command-0" ? 1_000 : 100))
		const started = Date.now()
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		const elapsed = Date.now() - started
		console.info(JSON.stringify({ commands: 12, elapsedMs: elapsed, peakProcesses: test.peak() }))
		// The same fixture took 1,200 ms with fixed four-call windows.
		expect(elapsed).toBe(1_000)
		expect(test.peak()).toBe(4)
		expect(test.host.askApproval).toHaveBeenCalledTimes(12)
		expect(test.active()).toBe(0)
		expect(outcome.results.map(({ callId }) => callId)).toEqual(test.calls.map(({ id }) => id))
	})

	it("bounds the preapproved queue while replenishing workers behind a slow read", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 35, "read", (id) => (id === "command-0" ? 1_000 : 100))
		const pending = test.scheduler.run(test.calls)
		await vi.advanceTimersByTimeAsync(0)
		expect(test.host.askApproval).toHaveBeenCalledTimes(16)
		expect(test.active()).toBe(4)
		await vi.advanceTimersByTimeAsync(100)
		expect(test.trace).toContain("start:command-4")
		expect(test.trace).not.toContain("end:command-0")
		expect(test.host.askApproval).toHaveBeenCalledTimes(16)
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(test.peak()).toBe(4)
		expect(test.active()).toBe(0)
		expect(outcome.parallelBatchCount).toBe(3)
		expect(outcome.results.map(({ callId }) => callId)).toEqual(test.calls.map(({ id }) => id))
		expect(test.trace.filter((entry) => entry.startsWith("publish:"))).toEqual(
			test.calls.map(({ id }) => `publish:${id}`),
		)
	})

	it("joins active processes on cancellation and closes queued calls without starting them", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel")
		const pending = test.scheduler.run(test.calls)
		await vi.advanceTimersByTimeAsync(0)
		expect(test.active()).toBe(4)
		test.controller.abort()
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(test.active()).toBe(0)
		expect(test.trace.filter((entry) => entry.startsWith("start:"))).toHaveLength(4)
		expect(outcome.results).toHaveLength(12)
		expect(outcome.results.every((result) => result.status === "cancelled")).toBe(true)
		expect(test.host.userMessageContent).toHaveLength(12)
	})

	it("drains running commands on steering and cancels preapproved commands that never launched", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 6)
		const dispose = vi.fn(async () => {})
		const settleRejectedRun = vi.fn(() => ({ cleanup: dispose(), finalize: async () => {} }))
		test.getCommandReadPreflight.mockImplementation(({ task, call }, policy) => async () => async (callbacks) => {
			const read = await test.descriptor.prepareParallelCommand!({ task, call, callbacks }, policy)
			return read && { ...read, dispose, settleRejectedRun }
		})

		const pending = test.scheduler.run(test.calls)
		await vi.advanceTimersByTimeAsync(0)
		expect(test.host.askApproval).toHaveBeenCalledTimes(6)
		expect(test.active()).toBe(4)
		test.admission.abort()
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(outcome.results.map(({ status }) => status)).toEqual([
			"success",
			"success",
			"success",
			"success",
			"cancelled",
			"cancelled",
		])
		expect(test.trace).not.toContain("start:command-4")
		expect(test.host.userMessageContent.at(-1)).toMatchObject({ tool_use_id: "command-5", is_error: true })
		expect(dispose).toHaveBeenCalledTimes(2)
		expect(settleRejectedRun).not.toHaveBeenCalled()
	})

	it("does not execute or re-ask a denied prepared command", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 2)
		vi.mocked(test.host.askApproval!).mockResolvedValueOnce({ response: "noButtonClicked" })
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(outcome.results.map((result) => result.status)).toEqual(["denied", "success"])
		expect(test.host.askApproval).toHaveBeenCalledTimes(2)
		expect(test.trace).not.toContain("start:command-0")
		expect(test.onProgress.mock.calls).toEqual([["command-1"]])
	})

	it("retains a settled command denial when an earlier read is stopped", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 3)
		const feedback = "Skip the second read."
		const approve = vi.mocked(test.host.askApproval!)
		approve
			.mockResolvedValueOnce({ response: "yesButtonClicked" })
			.mockResolvedValueOnce({ response: "noButtonClicked", text: feedback })

		const running = test.scheduler.run(test.calls)
		await vi.advanceTimersByTimeAsync(0)
		expect(approve).toHaveBeenCalledTimes(2)
		expect(test.active()).toBe(1)
		test.controller.abort()
		await vi.runAllTimersAsync()
		const outcome = await running

		expect(outcome.status).toBe("aborted")
		expect(outcome.results.map(({ status }) => status)).toEqual(["cancelled", "denied", "cancelled"])
		expect(outcome.results[1].failure).toMatchObject({ reason: "approval_denied", effectsStarted: "no" })
		expect(test.host.userMessageContent).toMatchObject([
			{ tool_use_id: "command-0", is_error: true },
			{ tool_use_id: "command-1", is_error: true, content: expect.stringContaining(feedback) },
			{ tool_use_id: "command-2", is_error: true },
		])
		expect(test.trace.filter((entry) => entry.startsWith("start:"))).toEqual(["start:command-0"])
	})

	it("reuses the exact approval for a serial compatibility fallback", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 2, "fallback")
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(test.peak()).toBe(1)
		expect(test.host.askApproval).toHaveBeenCalledTimes(2)
		expect(outcome.results.every((result) => result.status === "success")).toBe(true)
		expect(test.onProgress.mock.calls).toEqual([["command-0"], ["command-1"]])
	})

	it("keeps unavailable isolated reads eligible for ordinary serial execution after provider EOF", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 1, "unavailable")
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(outcome.results.map((result) => result.status)).toEqual(["success"])
		expect(test.host.askApproval).toHaveBeenCalledOnce()
		expect(test.trace.filter((entry) => entry.startsWith("start:"))).toEqual(["start:command-0"])
		expect(test.host.userMessageContent).toHaveLength(1)
	})

	it("keeps late isolation loss fenced in the early lane with exactly one terminal result", async () => {
		const test = fixture("selective-parallel", 1, "unavailable", () => 0, true, true)
		const outcome = await test.scheduler.run(test.calls)
		expect(outcome.results.map((result) => result.status)).toEqual(["denied"])
		expect(test.host.askApproval).not.toHaveBeenCalled()
		expect(test.trace).toEqual([])
		expect(test.host.userMessageContent).toEqual([])
		await test.scheduler.commitDeferredResults()
		await test.scheduler.commitDeferredResults()
		expect(test.host.userMessageContent).toEqual([
			expect.objectContaining({ type: "tool_result", tool_use_id: "command-0", is_error: true }),
		])
	})

	it("fails closed instead of running an ordinary command when an early read is no longer isolated", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 5, "mutation", () => 0, true)
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		const outcome = await pending
		expect(outcome.results.map((result) => result.status)).toEqual([
			"success",
			"success",
			"success",
			"success",
			"denied",
		])
		expect(test.trace).not.toContain("start:command-4")
	})

	it("admits only isolated reads into the pre-EOF deferred lane", async () => {
		const test = fixture("selective-parallel", 5, "mutation", () => 0, true, true)
		const outcome = await test.scheduler.run(test.calls)

		expect(outcome.results.map((result) => result.status)).toEqual([
			"success",
			"success",
			"success",
			"success",
			"denied",
		])
		expect(test.trace).toContain("start:command-0")
		expect(test.trace).not.toContain("start:command-4")
		expect(test.host.userMessageContent).toEqual([])
		expect(test.trace.filter((entry) => entry.startsWith("publish:"))).toEqual([])

		await test.scheduler.commitDeferredResults()
		expect(test.trace.filter((entry) => entry.startsWith("publish:"))).toEqual([
			"publish:command-0",
			"publish:command-1",
			"publish:command-2",
			"publish:command-3",
		])
		expect(test.host.userMessageContent).toMatchObject([
			{ type: "tool_result", tool_use_id: "command-0", is_error: false },
			{ type: "tool_result", tool_use_id: "command-1", is_error: false },
			{ type: "tool_result", tool_use_id: "command-2", is_error: false },
			{ type: "tool_result", tool_use_id: "command-3", is_error: false },
			{ type: "tool_result", tool_use_id: "command-4", is_error: true },
		])
	})

	it("fails closed when serial policy disables the isolated early executor", async () => {
		const test = fixture("serial", 2, "read", () => 0, true, true)
		const outcome = await test.scheduler.run(test.calls)
		expect(outcome.results.map(({ status }) => status)).toEqual(["denied", "denied"])
		expect(test.trace).toEqual([])
		expect(test.host.askApproval).not.toHaveBeenCalled()
		await test.scheduler.commitDeferredResults()
		expect(test.host.userMessageContent).toMatchObject([
			{ tool_use_id: "command-0", is_error: true },
			{ tool_use_id: "command-1", is_error: true },
		])
	})

	it("observes cancelled receipt publication before joining a prepared command owner", async () => {
		const test = fixture("selective-parallel", 1)
		const publishing = deferred()
		const releasePublication = deferred()
		const publicationError = new Error("Cancelled tool receipt publication failed")
		const run = vi.fn()
		const dispose = vi.fn(async () => {})
		const registry = new ToolRegistry({ includeBuiltIns: false })
		registry.register({
			...test.descriptor,
			prepareParallelCommand: async () => {
				test.controller.abort()
				return { scope: test.host.cwd!, run, dispose }
			},
		})
		const scheduler = new ToolScheduler({
			executionHost: test.host,
			registry,
			mode: "code",
			executionMode: "selective-parallel",
			policy: createToolPolicySnapshot({
				visibleTools: [test.descriptor.name],
				capabilities: { [test.descriptor.name]: test.descriptor.capabilities },
			}),
			signal: test.controller.signal,
			preserveAbortedResults: true,
			onEvent: async (event) => {
				if (event.type !== "tool_result") return
				publishing.resolve()
				await releasePublication.promise
				throw publicationError
			},
		})

		const settlement = expect(scheduler.run(test.calls)).rejects.toBe(publicationError)
		await publishing.promise
		const disposeCallsDuringPublication = dispose.mock.calls.length
		releasePublication.resolve()
		await settlement

		expect(disposeCallsDuringPublication).toBe(0)
		expect(dispose).toHaveBeenCalledOnce()
		expect(run).not.toHaveBeenCalled()
		expect(test.host.userMessageContent).toMatchObject([{ tool_use_id: "command-0", is_error: true }])
	})

	it("discards deferred command presentation when the provider rejects the response", async () => {
		const test = fixture("selective-parallel", 2, "read", () => 0, true, true)
		await test.scheduler.run(test.calls)
		test.scheduler.discardDeferredResults()
		await test.scheduler.commitDeferredResults()
		expect(test.trace.filter((entry) => entry.startsWith("publish:"))).toEqual([])
		expect(test.host.userMessageContent).toEqual([])
	})

	it("finalizes each command once across concurrent commits and a publication retry", async () => {
		const test = fixture("selective-parallel", 2, "read", () => 0, true, true)
		await test.scheduler.run(test.calls)
		const push = test.host.pushToolResultToUserContent.bind(test.host)
		test.host.pushToolResultToUserContent = vi
			.fn()
			.mockImplementationOnce(() => {
				throw new Error("fixture publication failed")
			})
			.mockImplementation(push)
		await expect(test.scheduler.commitDeferredResults()).rejects.toThrow("fixture publication failed")
		await Promise.all([test.scheduler.commitDeferredResults(), test.scheduler.commitDeferredResults()])
		await test.scheduler.commitDeferredResults()
		expect(test.trace.filter((entry) => entry.startsWith("publish:"))).toEqual([
			"publish:command-0",
			"publish:command-1",
		])
		expect(test.host.userMessageContent).toHaveLength(2)
	})

	it("drops held command presentation if cancellation wins before commit", async () => {
		const test = fixture("selective-parallel", 2, "read", () => 0, true, true)
		const outcome = await test.scheduler.run(test.calls)
		test.controller.abort()
		await test.scheduler.commitDeferredResults()
		expect(test.trace.filter((entry) => entry.startsWith("publish:"))).toEqual([])
		expect(outcome.results.map(({ status }) => status)).toEqual(["cancelled", "cancelled"])
		expect(test.host.userMessageContent).toMatchObject([
			{ tool_use_id: "command-0", is_error: true },
			{ tool_use_id: "command-1", is_error: true },
		])
	})

	it("commits a deferred finalizer failure as an error in both returned results and history", async () => {
		const finalize = vi.fn(async () => {
			throw new Error("fixture finalizer failed")
		})
		const test = fixture("selective-parallel", 1, "read", () => 0, true, true, finalize)
		const outcome = await test.scheduler.run(test.calls)
		expect(finalize).not.toHaveBeenCalled()
		expect(outcome.results[0].status).toBe("success")
		await test.scheduler.commitDeferredResults()
		await test.scheduler.commitDeferredResults()
		expect(finalize).toHaveBeenCalledOnce()
		expect(outcome.results[0]).toMatchObject({
			status: "error",
			content: expect.stringContaining("fixture finalizer failed"),
		})
		expect(test.host.userMessageContent).toMatchObject([
			{ tool_use_id: "command-0", is_error: true, content: expect.stringContaining("fixture finalizer failed") },
		])
	})

	it("joins read batches before a mutating command and then resumes batching", async () => {
		vi.useFakeTimers()
		const test = fixture("selective-parallel", 9, "mutation")
		const pending = test.scheduler.run(test.calls)
		await vi.runAllTimersAsync()
		await pending
		const start = test.trace.indexOf("start:command-4")
		expect(test.trace.indexOf("end:command-3")).toBeLessThan(start)
		expect(test.trace.indexOf("start:command-5")).toBeGreaterThan(test.trace.indexOf("end:command-4"))
		expect(test.peak()).toBe(4)
	})
})
