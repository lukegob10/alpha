import path from "node:path"
import { pathToFileURL } from "node:url"

import type { CommandToolResult } from "@alpha-code/types"
import type { CommandExecutionEvidence } from "../../task/Task"
import { formatCommandToolResult, type ToolCallbacks } from "../BaseTool"
import { withVerificationFeedback } from "../helpers/verificationFeedback"

const root = path.resolve("workspace")
const file = path.join(root, "test", "invoice.test.js")
const evidence: CommandExecutionEvidence = {
	status: "failed",
	exitCode: 1,
	command: "node --test",
	cwd: root,
	executionId: "execution",
	toolCallId: "call",
	startedAt: 0,
}
const result: CommandToolResult = {
	output: [
		"not ok 1 - invoice preserves subtotal",
		"  location: '" + file + ":4:1'",
		"  stack: |-",
		"    TestContext.<anonymous> (" + file + ":5:10)",
	].join("\n"),
	exit_code: 1,
	wall_time_seconds: 1,
}
const snippet = "Nearby saved source (test/invoice.test.js):\n5: assert.equal(total(42), 42)"
const read = vi.fn(async (_file: string, _anchor: number | readonly string[]) => snippet)
const callbacks: ToolCallbacks = {
	commandResultFormat: "codex",
	commandResultMaxOutputTokens: 1000,
	askApproval: vi.fn(),
	handleError: vi.fn(),
	pushToolResult: vi.fn(),
	readRecoverySource: read,
}

describe("verification feedback", () => {
	beforeEach(() => {
		read.mockReset()
	})

	it("prioritizes an assertion frame over the declaration, without altering the receipt", async () => {
		const original = structuredClone(result)
		const display = await withVerificationFeedback(result, evidence, root, callbacks)
		expect(display.output).toContain(
			'Reported diagnostics:\n"not ok 1 - invoice preserves subtotal"\ntest/invoice.test.js:5:10',
		)
		expect(display.output).toContain(snippet)
		expect(display.output.endsWith(original.output)).toBe(true)
		expect(read).toHaveBeenCalledExactlyOnceWith(file, 5)
		expect(result).toEqual(original)
	})

	it.each([
		["pnpm check-types", "invoice.test.js(7,14): error TS2554: Expected two arguments.", 7],
		["pytest", '  File "invoice.test.js", line 29, in test_total', 29],
		["vitest run", " ❯ invoice.test.js:10:3", 10],
		["node --test", "    at calculate (" + pathToFileURL(file).href + ":11:3)", 11],
	] as const)("resolves a %s frame using the actual process working directory", async (command, output, line) => {
		const display = await withVerificationFeedback(
			{ ...result, output },
			{ ...evidence, command, cwd: path.dirname(file) },
			root,
			callbacks,
		)
		expect(display.output).toContain("test/invoice.test.js:" + line)
		expect(read).toHaveBeenCalledExactlyOnceWith(file, line)
	})

	it.each([
		"../unsafe.js",
		".secrets.js",
		".env/visible.js",
		"node_modules/x.js",
		"//server/share/net.js",
		"file://host/private.js",
	])("never requests source for %s", async (candidate) => {
		const unsafe = { ...result, output: "at run (" + candidate + ":5:10)" }
		expect(await withVerificationFeedback(unsafe, evidence, root, callbacks)).toBe(unsafe)
		expect(read).not.toHaveBeenCalled()
	})

	it("keeps captured output and fits the host cap even if a source excerpt cannot fit", async () => {
		const cap = formatCommandToolResult(result, 4000, evidence.toolCallId).length + 300
		read.mockResolvedValueOnce("x".repeat(400))
		const display = await withVerificationFeedback(result, evidence, root, {
			...callbacks,
			getRemainingOutputChars: () => cap,
		})
		expect(read).toHaveBeenCalledOnce()
		expect(formatCommandToolResult(display, 4000, evidence.toolCallId).length).toBeLessThanOrEqual(cap)
		expect(display.output).toContain("Verification failed")
		expect(display.output.endsWith(result.output)).toBe(true)
		expect(display.output).not.toContain("x".repeat(100))
	})

	it("omits unauthorized source and does not shift a capped output cursor", async () => {
		const display = await withVerificationFeedback(result, evidence, root, {
			...callbacks,
			readRecoverySource: undefined,
		})
		expect(display.output).toContain("Verification failed")
		expect(display.output).not.toContain(snippet)
		expect(
			await withVerificationFeedback(result, evidence, root, { ...callbacks, commandResultMaxOutputTokens: 3 }),
		).toBe(result)
		expect(read).not.toHaveBeenCalled()
	})

	it("does not promote partial, interrupted, successful or unrelated commands to diagnostic evidence", async () => {
		for (const patch of [
			{ has_more_output: true },
			{ session_id: 5 },
			{ output_archive_interrupted: true },
			{ exit_code: 0 },
		]) {
			const other = { ...result, ...patch }
			expect(await withVerificationFeedback(other, evidence, root, callbacks)).toBe(other)
		}
		for (const patch of [
			{ command: "echo test" },
			{ status: "timed_out" },
			{ signalName: "SIGTERM" },
			{ exitCode: 2 },
		] as const) {
			expect(await withVerificationFeedback(result, { ...evidence, ...patch }, root, callbacks)).toBe(result)
		}
		expect(read).not.toHaveBeenCalled()
	})

	it("honors cancellation during the authorized source lookup", async () => {
		const controller = new AbortController()
		read.mockImplementationOnce(async () => {
			controller.abort()
			return snippet
		})
		await expect(
			withVerificationFeedback(result, evidence, root, { ...callbacks, signal: controller.signal }),
		).rejects.toBe(controller.signal.reason)
	})
})
