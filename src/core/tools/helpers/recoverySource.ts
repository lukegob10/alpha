import { isUtf8 } from "node:buffer"
import { constants, type BigIntStats } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import * as vscode from "vscode"

import { arePathsEqual } from "../../../utils/path"
import { isPathAllowed, isToolAllowed, type ToolPolicySnapshot } from "../../agent/ToolPolicy"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { getPathRelativeToRoot } from "../pathSafety"
import type { TaskReadGrant } from "../ToolRegistry"

const MAX_BYTES = 256 * 1024

// A nearby match may guide the next read. It must never replace the exact edit matcher.
function locate(lines: string[], expected: readonly string[]): number | undefined {
	const anchors = expected
		.slice(0, 12)
		.map((line) => line.slice(0, 240).trim())
		.filter((line) => line.length >= 8)
	const identifiers = anchors
		.flatMap((line) => line.match(/[A-Za-z_$][\w$]{7,}/g) ?? [])
		.filter((token) => !["function", "interface", "undefined", "implements", "constructor"].includes(token))
		.sort((a, b) => b.length - a.length)
		.slice(0, 8)
	for (const anchor of [...anchors, ...identifiers]) {
		let candidate: number | undefined
		for (const [index, line] of lines.entries()) {
			if (!line.includes(anchor)) continue
			if (candidate !== undefined) {
				candidate = undefined
				break
			}
			candidate = index
		}
		if (candidate !== undefined) return candidate
	}
	return undefined
}

function excerpt(relative: string, bytes: Buffer, anchor: number | readonly string[]): string | undefined {
	if (!isUtf8(bytes) || bytes.includes(0)) return
	const lines = bytes
		.toString()
		.replace(/^\uFEFF/, "")
		.split(/\r\n?|\n/)
	if (lines.at(-1) === "") lines.pop()
	const center = typeof anchor === "number" ? anchor - 1 : locate(lines, anchor)
	if (center === undefined || !Number.isSafeInteger(center) || center < 0 || center >= lines.length) return
	const start = Math.max(0, center - 2)
	const text = lines.slice(start, center + 3).map((line, index) => {
		const clipped = line.length > 180 ? line.slice(0, 179) + "…" : line
		return `${start + index + 1}: ${clipped}`
	})
	return `Nearby saved source (${relative}):\n${text.join("\n")}`
}

function stable(before: BigIntStats, after: BigIntStats) {
	return (
		after.isFile() &&
		after.nlink === 1n &&
		before.dev === after.dev &&
		before.ino === after.ino &&
		before.size === after.size &&
		before.ctimeNs === after.ctimeNs &&
		before.mtimeNs === after.mtimeNs
	)
}

export function recoverySourceReader(
	tool: string,
	task: Task,
	policy: ToolPolicySnapshot | undefined,
	grant: TaskReadGrant | undefined,
	signal?: AbortSignal,
): ToolCallbacks["readRecoverySource"] {
	if (
		!["apply_patch", "edit", "exec_command", "execute_command", "write_stdin", "manage_command"].includes(tool) ||
		!grant?.enabled ||
		!policy?.approval.autoApprovalEnabled ||
		!isToolAllowed(policy, "search_files") ||
		task.taskKind !== "primary" ||
		grant.workspaceRoot !== task.cwd
	)
		return

	return async (file, anchor) => {
		const ignored = task.alphaIgnoreController
		const protectedFiles = task.alphaProtectedController
		if (!ignored || !protectedFiles || !file || file.split(/[\\/]/).includes("..")) return
		const absolute = path.resolve(task.cwd, file)
		const relative = getPathRelativeToRoot(task.cwd, absolute)
		if (
			!relative ||
			relative.length > 240 ||
			/[:\r\n]/.test(relative) ||
			relative.split("/").some((part) => part.startsWith("."))
		)
			return
		const allowed = async () => {
			await ignored.waitForPolicy()
			return (
				!signal?.aborted &&
				!task.abort &&
				!task.abandoned &&
				task.alphaIgnoreController === ignored &&
				task.alphaProtectedController === protectedFiles &&
				!task.getTaskToolDenialReason?.("search_files") &&
				isPathAllowed(policy, absolute, task.cwd) &&
				ignored.validateAccess(relative) &&
				!protectedFiles.isWriteProtected(relative) &&
				!vscode.workspace.textDocuments.some(
					(document) =>
						document.isDirty &&
						document.uri.scheme === "file" &&
						arePathsEqual(document.uri.fsPath, absolute),
				)
			)
		}
		try {
			if (!(await allowed())) return
			// VS Code can lowercase a Windows drive letter. Resolve just the
			// workspace root, then require an exact, non-aliased relative path.
			const root = await realpath(task.cwd)
			const canonical = path.join(root, relative)
			if (!arePathsEqual(root, task.cwd) || (await realpath(absolute)) !== canonical) return
			const stat = await lstat(absolute, { bigint: true })
			if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_BYTES || signal?.aborted) return
			const bytes = Buffer.allocUnsafe(Number(stat.size))
			const handle = await open(
				absolute,
				constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
			)
			try {
				if (!stable(stat, await handle.stat({ bigint: true }))) return
				if ((await handle.read(bytes)).bytesRead !== bytes.length) return
			} finally {
				await handle.close()
			}
			if (
				!(await allowed()) ||
				(await realpath(absolute)) !== canonical ||
				!stable(stat, await lstat(absolute, { bigint: true })) ||
				signal?.aborted
			)
				return
			return excerpt(relative, bytes, anchor)
		} catch {
			// Missing, replaced or unreadable evidence must not mask the original failure.
			return undefined
		}
	}
}
