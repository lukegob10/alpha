import fs from "fs/promises"
import type { BigIntStats } from "fs"
import path from "path"
import * as vscode from "vscode"

import { type AlphaSayTool, DEFAULT_WRITE_DELAY_MS } from "@alpha-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { fileExistsAtPath } from "../../utils/fs"
import { arePathsEqual } from "../../utils/path"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolResponse, ToolUse } from "../../shared/tools"
import { ApplyPatchError, parsePatch, ParseError, processAllHunks } from "./apply-patch"
import { editMismatch } from "./helpers/editMismatch"
import type { ApplyPatchFileChange, Hunk } from "./apply-patch"
import { formatPatchPreview } from "./helpers/formatPatchPreview"
import { PatchRemovalRecoveryError, removeApprovedFile } from "./conditionalFileRemoval"
import { getTaskReadablePath, isTaskPathOutsideWorkspace } from "./taskPathPresentation"
import type { ExpectedFileState, WriteDiagnosticsBatch } from "../../integrations/editor/DiffViewProvider"
import { t } from "../../i18n"

interface ApplyPatchParams {
	patch: string
}

interface PatchWriteDiagnostics {
	mode: boolean | WriteDiagnosticsBatch
	delayMs: number
}

interface ApplyPatchChangeOutcome {
	status: "success" | "denied" | "error" | "cancelled"
	result: ToolResponse
}

interface PatchFileResult {
	path: string
	movePath?: string
	status: "applied" | "skipped" | "error"
	reason?: string
	result?: ToolResponse
}

interface PreflightChange {
	change: ApplyPatchFileChange
	isWriteProtected: boolean
	expectedMoveFileState?: ExpectedFileState
	expectedRemovalStat?: BigIntStats
}

function isPatchCancelled(task: Task, callbacks: ToolCallbacks): boolean {
	return !!((callbacks.signal ?? task.getTaskCancellationSignal())?.aborted || task.abort || task.abandoned)
}

function assertPatchPathAccess(task: Task, relPath: string): void {
	if (task.alphaIgnoreController?.validateAccess(relPath) === false) {
		throw new Error(formatResponse.alphaIgnoreError(relPath))
	}
}

function writeProtectionChangedMessage(relPath: string): string {
	return `Write protection changed after approval: ${relPath}`
}

function assertPatchWriteProtection(task: Task, relPath: string, wasWriteProtected: boolean): void {
	if (!wasWriteProtected && task.alphaProtectedController?.isWriteProtected(relPath)) {
		throw new Error(writeProtectionChangedMessage(relPath))
	}
}

function assertSourceEditorClean(absolutePath: string, relPath: string): void {
	if (
		vscode.workspace.textDocuments.some(
			(document) =>
				document.uri.scheme === "file" && arePathsEqual(document.uri.fsPath, absolutePath) && document.isDirty,
		)
	) {
		throw new Error(
			t("tools:fileConflicts.delete", {
				path: relPath,
				reason: t("tools:fileConflicts.reasons.fileUnsavedChanges"),
			}),
		)
	}
}

async function reportRemovalFailure(task: Task, cause: unknown, message: string): Promise<void> {
	try {
		await task.say("error", message)
	} catch (notificationError) {
		// Task.say rejects during abort. The tool receipt must still identify the only recoverable copy.
		if (!(cause instanceof PatchRemovalRecoveryError)) throw notificationError
		if (!task.abort) console.warn("Could not display patch recovery instructions in the task")
	}
}

export class ApplyPatchTool extends BaseTool<"apply_patch"> {
	readonly name = "apply_patch" as const

	private static readonly FILE_HEADER_MARKERS = ["*** Add File: ", "*** Delete File: ", "*** Update File: "] as const

	private extractFirstPathFromPatch(patch: string | undefined): string | undefined {
		if (!patch) {
			return undefined
		}

		const lines = patch.split("\n")
		const hasTrailingNewline = patch.endsWith("\n")
		const completeLines = hasTrailingNewline ? lines : lines.slice(0, -1)

		for (const rawLine of completeLines) {
			const line = rawLine.trim()

			for (const marker of ApplyPatchTool.FILE_HEADER_MARKERS) {
				if (!line.startsWith(marker)) {
					continue
				}

				const candidatePath = line.substring(marker.length).trim()
				if (candidatePath.length > 0) {
					return candidatePath
				}
			}
		}

		return undefined
	}

	async execute(params: ApplyPatchParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { patch } = params
		const { handleError, pushToolResult } = callbacks

		try {
			// Validate required parameters
			if (!patch) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				pushToolResult(await task.sayAndCreateMissingParamError("apply_patch", "patch"))
				return
			}

			// Parse the patch
			let parsedPatch
			try {
				parsedPatch = parsePatch(patch)
			} catch (error) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage =
					error instanceof ParseError
						? `Invalid patch format: ${error.message}`
						: `Failed to parse patch: ${error instanceof Error ? error.message : String(error)}`
				pushToolResult(formatResponse.toolError(errorMessage))
				return
			}

			if (parsedPatch.hunks.length === 0) {
				// Codex apply-patch/src/lib.rs rejects an empty hunk list (2026-11-21).
				callbacks.setResultMetadata?.({ status: "error" })
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				pushToolResult(formatResponse.toolError(t("tools:applyPatch.noOperations")))
				return
			}

			const files: PatchFileResult[] = parsedPatch.hunks.map((hunk) => ({
				path: hunk.path,
				movePath: hunk.type === "UpdateFile" ? (hunk.movePath ?? undefined) : undefined,
				status: "skipped",
				reason: "Not attempted",
			}))
			const prepared: Array<PreflightChange | undefined> = []
			let status: ApplyPatchChangeOutcome["status"] = "success"
			let mismatch: { file: PatchFileResult; expected: readonly string[] } | undefined
			// Validate the full patch before approval. Report every target's outcome
			// without reading ignored paths or partially applying an invalid patch.
			for (const [index, hunk] of parsedPatch.hunks.entries()) {
				if (isPatchCancelled(task, callbacks)) {
					files[index].reason = "Patch cancelled before preflight"
					status = "cancelled"
					continue
				}
				try {
					const paths = [hunk.path, hunk.type === "UpdateFile" ? hunk.movePath : undefined]
					const ignored = paths.find(
						(candidate) => candidate && !task.alphaIgnoreController?.validateAccess(candidate),
					)
					if (ignored) {
						files[index].reason = `Access denied by .alphaignore: ${ignored}`
						if (status === "success") status = "denied"
						await task.say("alphaignore_error", ignored)
						continue
					}
					const absolutePath = path.resolve(task.cwd, hunk.path)
					const isWriteProtected = task.alphaProtectedController?.isWriteProtected(hunk.path) || false
					if (hunk.type === "AddFile" && (await fileExistsAtPath(absolutePath))) {
						throw new Error(`File already exists: ${hunk.path}. Use Update File instead.`)
					}
					let expectedMoveFileState: ExpectedFileState | undefined
					if (
						hunk.type === "UpdateFile" &&
						hunk.movePath &&
						!arePathsEqual(absolutePath, path.resolve(task.cwd, hunk.movePath))
					) {
						if (task.alphaProtectedController?.isWriteProtected(hunk.movePath)) {
							throw new Error(`Cannot move file to write-protected path: ${hunk.movePath}`)
						}
						const moveAbsolutePath = path.resolve(task.cwd, hunk.movePath)
						if (isTaskPathOutsideWorkspace(task, moveAbsolutePath) && task.taskKind !== "primary") {
							throw new Error(`Cannot move file to path outside workspace: ${hunk.movePath}`)
						}
						expectedMoveFileState = await captureExpectedFileState(moveAbsolutePath)
					}
					const [change] = await processAllHunks([hunk], (filePath) =>
						fs.readFile(path.resolve(task.cwd, filePath), "utf8"),
					)
					const expectedRemovalStat =
						change.type === "delete" || expectedMoveFileState
							? await fs.lstat(absolutePath, { bigint: true })
							: undefined
					prepared[index] = { change, isWriteProtected, expectedMoveFileState, expectedRemovalStat }
				} catch (error) {
					if (error instanceof ApplyPatchError && error.expectedLines) {
						mismatch ??= { file: files[index], expected: error.expectedLines }
					}
					files[index].status = "error"
					files[index].reason = error instanceof Error ? error.message : String(error)
					status = "error"
				}
			}

			// Codex CLI 970111f6cb62 verifies the full patch and approves its paths
			// before execution. A failed preflight or rejected batch cannot leave
			// earlier files written while later files still await authorization.
			if (status === "success")
				await assertDistinctPatchTargets(task.cwd, parsedPatch.hunks, () => isPatchCancelled(task, callbacks))
			let stopped = status === "success" ? undefined : "Not attempted because patch preflight failed"
			let batchApproved = false
			const batch = prepared.filter((entry): entry is PreflightChange => {
				if (!entry) return false
				const { change } = entry
				return (
					change.type !== "update" ||
					change.newContent !== change.originalContent ||
					!!(
						change.movePath &&
						!arePathsEqual(path.resolve(task.cwd, change.path), path.resolve(task.cwd, change.movePath))
					)
				)
			})
			if (!stopped && batch.length > 1) {
				const signal = callbacks.signal ?? task.getTaskCancellationSignal()
				let batchDiffs: AlphaSayTool["batchDiffs"]
				try {
					batchDiffs = await this.batchApprovalDiffs(batch, task, signal)
				} catch (error) {
					status = isPatchCancelled(task, callbacks) ? "cancelled" : "error"
					stopped = error instanceof Error ? error.message : String(error)
				}
				if (batchDiffs && !isPatchCancelled(task, callbacks)) {
					for (const entry of batch) {
						entry.isWriteProtected ||=
							task.alphaProtectedController?.isWriteProtected(entry.change.path) || false
					}
					const isProtected = batch.some((entry) => entry.isWriteProtected)
					const message = JSON.stringify({
						tool: "appliedDiff",
						batchDiffs,
						isProtected,
						isOutsideWorkspace: batch.some(({ change }) =>
							[change.path, change.movePath].some(
								(candidate) =>
									candidate && isTaskPathOutsideWorkspace(task, path.resolve(task.cwd, candidate)),
							),
						),
					} satisfies AlphaSayTool)
					batchApproved = await callbacks.askApproval("tool", message, undefined, isProtected)
					if (!batchApproved && !isPatchCancelled(task, callbacks)) {
						task.didRejectTool = true
						status = "denied"
						stopped = "Changes were rejected by the user."
					}
				}
				if (isPatchCancelled(task, callbacks)) {
					status = "cancelled"
					stopped = "Patch cancelled during approval"
				}
			}
			const state =
				!stopped && batch.some(({ change }) => change.type !== "delete")
					? await task.providerRef.deref()?.getState()
					: undefined
			const diagnosticsEnabled = state?.diagnosticsEnabled !== false && state?.includeDiagnosticMessages !== false
			const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
			// A move has two filesystem effects. Collect diagnostics after the source cleanup.
			const deferredDiagnostics: WriteDiagnosticsBatch | undefined =
				diagnosticsEnabled &&
				(batch.length > 1 || batch.some((entry) => entry.expectedMoveFileState !== undefined))
					? { delayMs: writeDelayMs }
					: undefined
			const diagnostics: PatchWriteDiagnostics = {
				mode: deferredDiagnostics ?? diagnosticsEnabled,
				delayMs: writeDelayMs,
			}
			for (const [index, entry] of prepared.entries()) {
				if (!entry) continue
				const file = files[index]
				if (!stopped && isPatchCancelled(task, callbacks)) {
					stopped = "Patch cancelled"
					status = "cancelled"
				}
				if (stopped) {
					file.reason = stopped
					continue
				}
				const { change, expectedMoveFileState } = entry
				const isWriteProtected =
					entry.isWriteProtected || task.alphaProtectedController?.isWriteProtected(change.path) || false
				const absolutePath = path.resolve(task.cwd, change.path)
				const markApplied = () => {
					file.status = "applied"
					task.didEditFile = true
				}
				let outcome: ApplyPatchChangeOutcome
				try {
					// Recheck access after earlier files' approval waits.
					const deniedPath = [change.path, change.movePath].find(
						(candidate) => candidate && !task.alphaIgnoreController?.validateAccess(candidate),
					)
					if (batchApproved && isWriteProtected && !entry.isWriteProtected) {
						outcome = {
							status: "denied",
							result: writeProtectionChangedMessage(change.path),
						}
					} else if (deniedPath) {
						outcome = { status: "denied", result: `Access denied by .alphaignore: ${deniedPath}` }
					} else if (change.type === "add") {
						outcome = await this.handleAddFile(
							change,
							absolutePath,
							change.path,
							task,
							callbacks,
							isWriteProtected,
							markApplied,
							diagnostics,
							batchApproved,
						)
					} else if (change.type === "delete") {
						outcome = await this.handleDeleteFile(
							change,
							absolutePath,
							change.path,
							task,
							callbacks,
							isWriteProtected,
							markApplied,
							batchApproved,
							entry.expectedRemovalStat,
						)
					} else {
						outcome = await this.handleUpdateFile(
							change,
							absolutePath,
							change.path,
							task,
							callbacks,
							isWriteProtected,
							markApplied,
							diagnostics,
							expectedMoveFileState,
							batchApproved,
							entry.expectedRemovalStat,
						)
					}
				} catch (error) {
					outcome = {
						status: isPatchCancelled(task, callbacks) ? "cancelled" : "error",
						result: error instanceof Error ? error.message : String(error),
					}
					await task.diffViewProvider.reset()
				}
				file.status =
					file.status === "applied" || outcome.status === "success"
						? "applied"
						: outcome.status === "error"
							? "error"
							: "skipped"
				if (outcome.status === "success") {
					file.result = outcome.result
					delete file.reason
				} else {
					file.reason =
						(file.status === "applied" ? "Changes saved, but follow-up failed: " : "") +
						(typeof outcome.result === "string" ? outcome.result : JSON.stringify(outcome.result))
					status = outcome.status
					stopped = `Not attempted after ${outcome.status} in ${change.path}`
				}
			}

			let problems: string | undefined
			if (deferredDiagnostics?.before && !isPatchCancelled(task, callbacks)) {
				try {
					problems = await task.diffViewProvider.collectWriteDiagnostics(
						deferredDiagnostics.before,
						deferredDiagnostics.delayMs,
						callbacks.signal ?? task.getTaskCancellationSignal(),
					)
				} catch (error) {
					if (!isPatchCancelled(task, callbacks)) {
						problems = `Post-save diagnostics could not be collected: ${error instanceof Error ? error.message : error}`
					}
				}
			}
			if (status === "success" && isPatchCancelled(task, callbacks)) status = "cancelled"
			// Enrich only one failed preflight, after checking all targets. A later
			// save failure cannot use this path because effects may have started.
			if (status === "error" && mismatch) {
				const { file, expected } = mismatch
				const { hint, failure } = await editMismatch(this.name, file.path, expected, callbacks)
				if (isPatchCancelled(task, callbacks)) {
					status = "cancelled"
					callbacks.setResultMetadata?.({ status })
				} else {
					file.reason += "\n" + hint
					callbacks.setResultMetadata?.({ status, failure, outputFormat: "json" })
				}
			} else callbacks.setResultMetadata?.({ status })
			if (status === "success") {
				task.consecutiveMistakeCount = 0
				task.recordToolUsage("apply_patch")
			} else if (status === "error") {
				task.consecutiveMistakeCount++
				task.didToolFailInCurrentTurn = true
				task.recordToolError("apply_patch")
			}
			pushToolResult(JSON.stringify({ files, problems: problems || undefined }))
		} catch (error) {
			await handleError("apply patch", error as Error)
			await task.diffViewProvider.reset()
		}
	}

	private async batchApprovalDiffs(entries: PreflightChange[], task: Task, signal: AbortSignal) {
		const batchDiffs: NonNullable<AlphaSayTool["batchDiffs"]> = []
		for (const { change } of entries) {
			const originalContent = change.originalContent ?? ""
			const finalContent = change.newContent ?? ""
			const { diff, diffStats } = await formatPatchPreview(
				{ filename: change.path, originalContent, finalContent },
				signal,
			)
			const content = change.movePath
				? `${diff}\n\nMove destination: ${getTaskReadablePath(task, change.movePath)}`
				: diff
			batchDiffs.push({
				path: getTaskReadablePath(task, change.path),
				key: change.path,
				changeCount: 1,
				content,
				originalContent,
				finalContent,
				diffStats: diffStats ?? undefined,
			})
		}
		return batchDiffs
	}

	private async handleAddFile(
		change: ApplyPatchFileChange,
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
		onApplied: () => void,
		diagnostics: PatchWriteDiagnostics,
		preapproved = false,
	): Promise<ApplyPatchChangeOutcome> {
		const { askApproval } = callbacks

		// Check if file already exists
		const fileExists = await fileExistsAtPath(absolutePath)
		if (fileExists) {
			task.consecutiveMistakeCount++
			task.recordToolError("apply_patch")
			const errorMessage = `File already exists: ${relPath}. Use Update File instead.`
			await task.say("error", errorMessage)
			return { status: "error", result: formatResponse.toolError(errorMessage) }
		}

		const newContent = change.newContent || ""
		// Initialize diff view for new file
		task.diffViewProvider.editType = "create"
		task.diffViewProvider.originalContent = undefined

		let didApprove = preapproved
		if (!preapproved) {
			const { diff, diffStats } = await formatPatchPreview(
				{ filename: relPath, originalContent: "", finalContent: newContent },
				callbacks.signal ?? task.getTaskCancellationSignal(),
			)
			if (!isPatchCancelled(task, callbacks)) {
				isWriteProtected ||= task.alphaProtectedController?.isWriteProtected(relPath) || false
				const message = JSON.stringify({
					tool: "newFileCreated",
					path: getTaskReadablePath(task, relPath),
					diff,
					isOutsideWorkspace: isTaskPathOutsideWorkspace(task, absolutePath),
					content: diff,
					originalContent: "",
					finalContent: newContent,
					isProtected: isWriteProtected,
					diffStats: diffStats ?? undefined,
				} satisfies AlphaSayTool)
				didApprove = await askApproval("tool", message, undefined, isWriteProtected)
			}
		}

		if (!didApprove || isPatchCancelled(task, callbacks)) {
			await task.diffViewProvider.reset()
			task.didRejectTool = !isPatchCancelled(task, callbacks)
			return isPatchCancelled(task, callbacks)
				? { status: "cancelled", result: "Patch cancelled during approval" }
				: { status: "denied", result: "Changes were rejected by the user." }
		}

		await task.diffViewProvider.saveDirectly(
			relPath,
			newContent,
			false,
			diagnostics.mode,
			diagnostics.delayMs,
			{ exists: false },
			() => assertPatchWriteProtection(task, relPath, isWriteProtected),
			callbacks.signal,
		)

		onApplied()
		// Track file edit operation
		await task.fileContextTracker.trackFileContext(relPath, "alpha_edited" as RecordSource)
		task.didEditFile = true

		const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, true)
		await task.diffViewProvider.reset()
		task.processQueuedMessages()
		return { status: "success", result: message }
	}

	private async handleDeleteFile(
		change: ApplyPatchFileChange,
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
		onApplied: () => void,
		preapproved = false,
		preflightStat?: BigIntStats,
	): Promise<ApplyPatchChangeOutcome> {
		const { askApproval } = callbacks
		const isCancelled = () => isPatchCancelled(task, callbacks)
		const assertCanDelete = () => {
			if (isCancelled()) throw new Error(t("tools:applyPatch.deleteCancelled"))
			assertPatchPathAccess(task, relPath)
			assertPatchWriteProtection(task, relPath, isWriteProtected)

			assertSourceEditorClean(absolutePath, relPath)
		}

		try {
			assertCanDelete()
			if (!(await fileExistsAtPath(absolutePath))) {
				task.consecutiveMistakeCount++
				throw new Error(`File not found: ${relPath}. Cannot delete a non-existent file.`)
			}
			// Retain the parsed snapshot so an earlier hunk's approval wait cannot
			// silently adopt user edits to a later deletion target.
			const expectedState: ExpectedFileState = { exists: true, content: change.originalContent ?? "" }
			const expectedStat = preflightStat ?? (await fs.lstat(absolutePath, { bigint: true }))
			await task.diffViewProvider.assertExpectedFileState(absolutePath, relPath, expectedState)
			assertCanDelete()

			const isOutsideWorkspace = isTaskPathOutsideWorkspace(task, absolutePath)
			const sharedMessageProps: AlphaSayTool = {
				tool: "appliedDiff",
				path: getTaskReadablePath(task, relPath),
				diff: `File will be deleted: ${relPath}`,
				isOutsideWorkspace,
			}

			const completeMessage = JSON.stringify({
				...sharedMessageProps,
				content: `Delete file: ${relPath}`,
				originalContent: expectedState.content,
				finalContent: "",
				isProtected: isWriteProtected,
			} satisfies AlphaSayTool)

			const didApprove = preapproved || (await askApproval("tool", completeMessage, undefined, isWriteProtected))

			if (isCancelled()) throw new Error(t("tools:applyPatch.deleteCancelled"))
			if (!didApprove) {
				task.didRejectTool = true
				return { status: "denied", result: "Delete operation was rejected by the user." }
			}

			assertCanDelete()
			await task.diffViewProvider.assertExpectedFileState(absolutePath, relPath, expectedState)
			const currentStat = await fs.lstat(absolutePath, { bigint: true })
			const changedMessage = t("tools:fileConflicts.delete", {
				path: relPath,
				reason: t("tools:fileConflicts.reasons.fileChangedDuringApproval"),
			})
			// Content alone cannot distinguish a replacement containing the same text.
			if (
				(["dev", "ino", "birthtimeNs", "ctimeNs", "mtimeNs", "size"] as const).some(
					(key) => currentStat[key] !== expectedStat[key],
				)
			) {
				throw new Error(changedMessage)
			}
			assertCanDelete()
			await removeApprovedFile(
				absolutePath,
				expectedStat,
				expectedState.content,
				assertCanDelete,
				changedMessage,
				onApplied,
			)
		} catch (error) {
			if (isCancelled() && !(error instanceof PatchRemovalRecoveryError)) {
				return { status: "cancelled", result: t("tools:applyPatch.deleteCancelled") }
			}
			const errorMessage = `Failed to delete file '${relPath}': ${error instanceof Error ? error.message : String(error)}`
			await reportRemovalFailure(task, error, errorMessage)
			task.recordToolError("apply_patch")
			return { status: "error", result: formatResponse.toolError(errorMessage) }
		}

		task.didEditFile = true
		task.processQueuedMessages()
		return { status: "success", result: `Successfully deleted ${relPath}` }
	}

	private async handleUpdateFile(
		change: ApplyPatchFileChange,
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
		onApplied: () => void,
		diagnostics: PatchWriteDiagnostics,
		expectedMoveFileState?: ExpectedFileState,
		preapproved = false,
		preflightRemovalStat?: BigIntStats,
	): Promise<ApplyPatchChangeOutcome> {
		const { askApproval } = callbacks

		// Check if file exists
		const fileExists = await fileExistsAtPath(absolutePath)
		if (!fileExists) {
			task.consecutiveMistakeCount++
			task.recordToolError("apply_patch")
			const errorMessage = `File not found: ${relPath}. Cannot update a non-existent file.`
			await task.say("error", errorMessage)
			return { status: "error", result: formatResponse.toolError(errorMessage) }
		}

		const originalContent = change.originalContent || ""
		const newContent = change.newContent || ""
		// Initialize diff view
		task.diffViewProvider.editType = "modify"
		task.diffViewProvider.originalContent = originalContent

		const moveAbsolutePath = change.movePath ? path.resolve(task.cwd, change.movePath) : undefined
		const effectiveMovePath =
			change.movePath && moveAbsolutePath && path.relative(absolutePath, moveAbsolutePath) !== ""
				? change.movePath
				: undefined
		// An unchanged body can still rename the file; that effect must pass the
		// same approval and stale-source/destination checks as a content update.
		if (originalContent === newContent && !effectiveMovePath) {
			await task.diffViewProvider.reset()
			return { status: "success", result: `No changes needed for '${relPath}'` }
		}
		const expectedSourceFileState: ExpectedFileState = { exists: true, content: originalContent }

		// Validate and snapshot the move destination before asking for approval.
		// The save boundary re-checks this snapshot before
		// writing so an approval cannot authorize a changed destination.
		if (effectiveMovePath && moveAbsolutePath) {
			const moveAccessAllowed = task.alphaIgnoreController?.validateAccess(effectiveMovePath)
			if (!moveAccessAllowed) {
				await task.say("alphaignore_error", effectiveMovePath)
				await task.diffViewProvider.reset()
				return { status: "error", result: formatResponse.alphaIgnoreError(effectiveMovePath) }
			}

			const isMovePathWriteProtected = task.alphaProtectedController?.isWriteProtected(effectiveMovePath) || false
			if (isMovePathWriteProtected) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage = `Cannot move file to write-protected path: ${effectiveMovePath}`
				await task.say("error", errorMessage)
				await task.diffViewProvider.reset()
				return { status: "error", result: formatResponse.toolError(errorMessage) }
			}

			const isMoveOutsideWorkspace = isTaskPathOutsideWorkspace(task, moveAbsolutePath)
			if (isMoveOutsideWorkspace && task.taskKind !== "primary") {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage = `Cannot move file to path outside workspace: ${effectiveMovePath}`
				await task.say("error", errorMessage)
				await task.diffViewProvider.reset()
				return { status: "error", result: formatResponse.toolError(errorMessage) }
			}

			expectedMoveFileState ??= await captureExpectedFileState(moveAbsolutePath)
			await task.diffViewProvider.assertExpectedFileState(
				moveAbsolutePath,
				effectiveMovePath,
				expectedMoveFileState,
			)
		}

		let didApprove = preapproved
		if (!preapproved) {
			const { diff, diffStats } = await formatPatchPreview(
				{ filename: relPath, originalContent, finalContent: newContent },
				callbacks.signal ?? task.getTaskCancellationSignal(),
			)
			if (!isPatchCancelled(task, callbacks)) {
				isWriteProtected ||= task.alphaProtectedController?.isWriteProtected(relPath) || false
				const isOutsideWorkspace =
					isTaskPathOutsideWorkspace(task, absolutePath) ||
					!!(effectiveMovePath && moveAbsolutePath && isTaskPathOutsideWorkspace(task, moveAbsolutePath))
				const message = JSON.stringify({
					tool: "appliedDiff",
					path: getTaskReadablePath(task, relPath),
					diff,
					originalContent,
					isOutsideWorkspace,
					content: effectiveMovePath
						? `${diff}\n\nMove destination: ${getTaskReadablePath(task, effectiveMovePath)}`
						: diff,
					finalContent: newContent,
					isProtected: isWriteProtected,
					diffStats: diffStats ?? undefined,
				} satisfies AlphaSayTool)
				didApprove = await askApproval("tool", message, undefined, isWriteProtected)
			}
		}

		if (!didApprove || isPatchCancelled(task, callbacks)) {
			await task.diffViewProvider.reset()
			task.didRejectTool = !isPatchCancelled(task, callbacks)
			return isPatchCancelled(task, callbacks)
				? { status: "cancelled", result: "Patch cancelled during approval" }
				: { status: "denied", result: "Changes were rejected by the user." }
		}

		// Handle file move if specified and distinct from the source path.
		if (effectiveMovePath && moveAbsolutePath && expectedMoveFileState) {
			// Either baseline read can yield; both paths must remain allowed at commit.
			const validateSourceAccess = () => {
				assertPatchPathAccess(task, relPath)
				assertPatchWriteProtection(task, relPath, isWriteProtected)
			}
			const validateMoveAccess = () => {
				validateSourceAccess()
				assertPatchPathAccess(task, effectiveMovePath)
				// A protected destination is rejected before approval.
				assertPatchWriteProtection(task, effectiveMovePath, false)
			}
			validateMoveAccess()
			await task.diffViewProvider.assertExpectedFileState(absolutePath, relPath, expectedSourceFileState)
			if (isPatchCancelled(task, callbacks)) {
				await task.diffViewProvider.reset()
				return { status: "cancelled", result: "Patch cancelled" }
			}

			// Save new content to the new path
			await task.diffViewProvider.saveDirectly(
				effectiveMovePath,
				newContent,
				false,
				diagnostics.mode,
				diagnostics.delayMs,
				expectedMoveFileState,
				validateMoveAccess,
				callbacks.signal,
			)

			// The destination is committed even if cancellation or source cleanup
			// prevents the move from finishing. Preserve that effect in the receipt.
			onApplied()
			await task.fileContextTracker.trackFileContext(effectiveMovePath, "alpha_edited" as RecordSource)
			const cancelledMove = async (): Promise<ApplyPatchChangeOutcome> => {
				await task.diffViewProvider.reset()
				task.processQueuedMessages()
				return {
					status: "cancelled",
					result: t("tools:applyPatch.moveCancelledSourcePreserved", {
						destination: getTaskReadablePath(task, effectiveMovePath),
						source: getTaskReadablePath(task, relPath),
					}),
				}
			}
			if (isPatchCancelled(task, callbacks)) return cancelledMove()

			// Re-check immediately before removing the source. If it changed after
			// the destination write, report the partial move and preserve the source.
			try {
				validateSourceAccess()
				await task.diffViewProvider.assertExpectedFileState(absolutePath, relPath, expectedSourceFileState)
				validateSourceAccess()
			} catch (error) {
				if (isPatchCancelled(task, callbacks)) return cancelledMove()
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage = `Updated '${effectiveMovePath}', but the source '${relPath}' changed before it could be removed; the source was preserved: ${
					error instanceof Error ? error.message : String(error)
				}`
				await task.say("error", errorMessage)
				await task.diffViewProvider.reset()
				task.processQueuedMessages()
				return { status: "error", result: formatResponse.toolError(errorMessage) }
			}

			// Delete the original file
			if (isPatchCancelled(task, callbacks)) return cancelledMove()
			try {
				const assertCanRemove = () => {
					if (isPatchCancelled(task, callbacks)) throw new Error(t("tools:applyPatch.deleteCancelled"))
					validateSourceAccess()
					assertSourceEditorClean(absolutePath, relPath)
				}
				await removeApprovedFile(
					absolutePath,
					preflightRemovalStat ?? (await fs.lstat(absolutePath, { bigint: true })),
					originalContent,
					assertCanRemove,
					t("tools:fileConflicts.delete", {
						path: relPath,
						reason: t("tools:fileConflicts.reasons.fileChangedDuringApproval"),
					}),
				)
			} catch (error) {
				if (isPatchCancelled(task, callbacks) && !(error instanceof PatchRemovalRecoveryError))
					return cancelledMove()
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage = `Updated '${effectiveMovePath}', but failed to remove original '${relPath}': ${
					error instanceof Error ? error.message : String(error)
				}`
				await reportRemovalFailure(task, error, errorMessage)
				await task.diffViewProvider.reset()
				task.processQueuedMessages()
				return { status: "error", result: formatResponse.toolError(errorMessage) }
			}
		} else {
			// Save changes to the same file
			await task.diffViewProvider.saveDirectly(
				relPath,
				newContent,
				false,
				diagnostics.mode,
				diagnostics.delayMs,
				expectedSourceFileState,
				() => assertPatchWriteProtection(task, relPath, isWriteProtected),
				callbacks.signal,
			)

			onApplied()
			await task.fileContextTracker.trackFileContext(relPath, "alpha_edited" as RecordSource)
		}

		task.didEditFile = true

		const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, false)
		await task.diffViewProvider.reset()
		task.processQueuedMessages()
		return { status: "success", result: message }
	}

	override async handlePartial(task: Task, block: ToolUse<"apply_patch">): Promise<void> {
		const patch: string | undefined = block.params.patch
		const candidateRelPath = this.extractFirstPathFromPatch(patch)
		const fallbackDisplayPath = path.basename(task.cwd) || "workspace"
		const resolvedRelPath = candidateRelPath ?? ""
		const absolutePath = path.resolve(task.cwd, resolvedRelPath)
		const displayPath = candidateRelPath ? getTaskReadablePath(task, candidateRelPath) : fallbackDisplayPath

		let patchPreview: string | undefined
		if (patch) {
			// Show first few lines of the patch
			const lines = patch.split("\n").slice(0, 5)
			patchPreview = lines.join("\n") + (patch.split("\n").length > 5 ? "\n..." : "")
		}

		const sharedMessageProps: AlphaSayTool = {
			tool: "appliedDiff",
			path: displayPath || path.basename(task.cwd) || "workspace",
			diff: patchPreview || "Parsing patch...",
			isOutsideWorkspace: isTaskPathOutsideWorkspace(task, absolutePath),
		}

		await task.ask("tool", JSON.stringify(sharedMessageProps), block.partial).catch(() => {})
	}
}

/** Beyond Codex 15ceac7aa9c6, Alpha preflights move destinations and their required directories before approval. */
async function assertDistinctPatchTargets(cwd: string, hunks: Hunk[], isCancelled: () => boolean): Promise<void> {
	const paths = hunks.flatMap((hunk) => {
		if (hunk.type === "UpdateFile" && hunk.movePath) {
			const source = path.resolve(cwd, hunk.path)
			if (!arePathsEqual(source, path.resolve(cwd, hunk.movePath))) return [hunk.path, hunk.movePath]
		}
		return [hunk.path]
	})
	if (paths.length < 2) return
	const targets = new Map<string, string>()
	const identities = new Map<string, string>()
	const requiredDirectories = new Set<string>()
	for (const filePath of paths) {
		if (isCancelled()) return
		const key = await patchTargetIdentity(path.resolve(cwd, filePath), identities, requiredDirectories)
		if (targets.has(key)) throw new Error(`Multiple operations target ${filePath}`)
		targets.set(key, filePath)
	}
	for (const key of requiredDirectories) {
		const filePath = targets.get(key)
		if (filePath !== undefined) throw new Error(t("tools:applyPatch.fileDirectoryConflict", { path: filePath }))
	}
}

async function patchTargetIdentity(
	absolute: string,
	identities: Map<string, string>,
	requiredDirectories: Set<string>,
): Promise<string> {
	const cached = identities.get(absolute)
	if (cached !== undefined) return cached
	let key: string
	try {
		// Device and inode also identify hard links, directory junctions and case aliases on the actual volume.
		const stat = await fs.stat(absolute, { bigint: true })
		if (stat.ino !== 0n) key = `file:${stat.dev}:${stat.ino}`
		else {
			const real = await fs.realpath(absolute)
			key = `path:${process.platform === "win32" ? real.toLowerCase() : real}`
		}
	} catch (error) {
		const parent = path.dirname(absolute)
		if (!isFileNotFoundError(error) || parent === absolute) throw error
		// A dangling link is an occupied name. The exclusive create used for a missing
		// target cannot commit through it; discover that before approving earlier hunks.
		const entry = await fs.lstat(absolute).catch((linkError: unknown) => {
			if (!isFileNotFoundError(linkError)) throw linkError
			return undefined
		})
		if (entry) throw new Error(`Cannot create a patch target through an unresolved path: ${absolute}`)
		const ancestor = await patchTargetIdentity(parent, identities, requiredDirectories)
		requiredDirectories.add(ancestor)
		const name = path.basename(absolute)
		key = `${ancestor}\0${process.platform === "win32" ? name.toLowerCase() : name}`
	}
	identities.set(absolute, key)
	return key
}

async function captureExpectedFileState(absolutePath: string): Promise<ExpectedFileState> {
	try {
		return { exists: true, content: await fs.readFile(absolutePath, "utf8") }
	} catch (error) {
		if (isFileNotFoundError(error)) {
			return { exists: false }
		}

		throw error
	}
}

function isFileNotFoundError(error: unknown): boolean {
	return isFileSystemError(error, "ENOENT")
}

function isFileSystemError(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code
}

export const applyPatchTool = new ApplyPatchTool()
