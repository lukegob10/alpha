import path from "node:path"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"

import type { CommandToolResult } from "@alpha-code/types"
import { classifyVerificationCommand } from "../../agent/CommandVerification"
import type { CommandExecutionEvidence } from "../../task/Task"
import { formatCommandToolResult, getCommandToolResultLimit, type ToolCallbacks } from "../BaseTool"
import { getPathRelativeToRoot } from "../pathSafety"

interface Frame {
	file: string
	line: number
	column?: number
}

// Parse a single bounded diagnostic, never arbitrary paths in prose. A reported
// location is untrusted output and cannot confer authority to read the file.
function parseFrame(text: string, root: string, cwd: string): Frame | undefined {
	const location = text.match(/^location:\s*['"](.+)['"]$/)?.[1]
	const stack = text.match(/\(([^()]+:\d+:\d+)\)$/)?.[1]
	const line = (location ?? stack ?? text).replace(/^(?:at |❯ |--> )/, "")
	const match =
		line.match(/^(.+\.\w+):(\d+)(?::(\d+))?(?::|$)/) ??
		line.match(/^(.+\.\w+)\((\d+),(\d+)\):/) ??
		line.match(/^File "([^"]+)", line (\d+)/)
	if (!match) return
	const number = Number(match[2])
	const column = match[3] ? Number(match[3]) : undefined
	if (
		!Number.isSafeInteger(number) ||
		number < 1 ||
		(column !== undefined && (!Number.isSafeInteger(column) || column < 1))
	)
		return
	let candidate = match[1]
	if (candidate.startsWith("file://")) {
		try {
			const url = new URL(candidate)
			if (url.host) return
			candidate = fileURLToPath(url)
		} catch {
			return
		}
	}
	if (/\p{Cc}|^[/\\]{2}/u.test(candidate) || candidate.split(/[/\\]/).includes("..")) return
	const file = getPathRelativeToRoot(root, path.resolve(cwd, candidate))
	if (
		!file ||
		file.includes(":") ||
		file.split("/").some((part) => part.startsWith(".") || part.toLowerCase() === "node_modules")
	)
		return
	return { file, line: number, column }
}

// Codex cfbdbdcc distinguishes the process exit from tool success. Alpha adds
// a diagnostic to the model projection only. Leave the actual receipt, archive
// and verification evidence intact, including every byte committed by a poll.
export async function withVerificationFeedback(
	result: CommandToolResult,
	evidence: CommandExecutionEvidence | undefined,
	root: string,
	callbacks: ToolCallbacks,
): Promise<CommandToolResult> {
	if (
		!result.exit_code ||
		result.session_id ||
		result.has_more_output ||
		result.output_archive_interrupted ||
		evidence?.status !== "failed" ||
		evidence.exitCode !== result.exit_code ||
		evidence.signalName ||
		!evidence.command ||
		callbacks.commandResultFormat !== "codex"
	)
		return result

	// Only the host's cap includes the original receipt headers and artifact controls.
	const framing = formatCommandToolResult({ ...result, output: "" }, 0, callbacks.toolCallId ?? evidence.toolCallId)
	const hostBudget = (callbacks.getRemainingOutputChars?.() ?? Infinity) - framing.length
	const budget = Math.min(1_600, Math.min(getCommandToolResultLimit(callbacks), hostBudget) - result.output.length)
	if (budget < 100 || !result.output) return result
	const category = classifyVerificationCommand(evidence.command)
	if (!category) return result
	callbacks.signal?.throwIfAborted()
	const lines = stripVTControlCharacters(result.output.slice(0, 32_768)).split(/\r?\n/)
	let failure: string | undefined
	let frame: Frame | undefined
	for (const raw of lines) {
		if (raw.length > 1_024) continue
		const text = raw.trim()
		if (!failure && /^(?:not ok \d+ - |[✖×] |FAIL(?:ED)?\s|--- FAIL: |AssertionError\b|error TS\d+)/.test(text)) {
			failure = text.slice(0, 180)
		}
		const reported = parseFrame(text, root, evidence.cwd ?? root)
		if (!reported) continue
		frame = reported
		// Node TAP lists the test declaration before the actual failed assertion.
		if (!text.startsWith("location:")) break
	}
	if (!frame && !failure) return result
	const summary = [
		"Verification failed (" + category + "). Reported diagnostics:",
		...(failure ? [JSON.stringify(failure)] : []),
		...(frame ? [frame.file + ":" + frame.line + (frame.column ? ":" + frame.column : "")] : []),
	]
	const footer = "\nRecheck the current source before editing.\nCommand output:\n"
	let hint = summary.join("\n") + footer
	if (hint.length > budget) return result
	if (frame && callbacks.readRecoverySource && hint.length + 80 <= budget) {
		const source = await callbacks.readRecoverySource(path.resolve(root, frame.file), frame.line)
		callbacks.signal?.throwIfAborted()
		if (source && source.length + 1 + hint.length <= budget) hint = summary.join("\n") + "\n" + source + footer
	}
	return { ...result, output: hint + result.output }
}
