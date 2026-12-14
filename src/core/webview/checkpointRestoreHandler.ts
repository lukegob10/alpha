import * as vscode from "vscode"
import type { CheckpointRestorePayload } from "@alpha-code/types"

import { t } from "../../i18n"
import type { Task } from "../task/Task"
import { saveTaskMessages } from "../task-persistence"
import type { AlphaProvider } from "./AlphaProvider"
import { awaitTaskCancellationBoundary } from "./TaskCancellationBoundary"

export interface CheckpointRestoreConfig {
	provider: AlphaProvider
	currentAlpha: Task
	messageTs: number
	messageIndex: number
	checkpoint: { hash: string }
	operation: "delete" | "edit"
	editData?: {
		editedContent: string
		images?: string[]
		apiConversationHistoryIndex: number
	}
}

const pendingRestarts = new WeakSet<Task>()

export type CheckpointRestoreTarget = { task: Task; owner: AlphaProvider }

export function captureCheckpointRestoreTarget(
	provider: AlphaProvider,
	taskId: string | undefined,
): CheckpointRestoreTarget | undefined {
	if (!taskId) return undefined
	const task = provider.getLiveTask(taskId)
	if (!task) return undefined
	const owner = provider.getTaskOwner(task.taskId) ?? provider
	return { task, owner }
}

async function reopenRewoundTask(
	requester: AlphaProvider,
	owner: AlphaProvider,
	task: Task,
	options: {
		editedPrompt?: { text: string; images?: string[] }
		requireExplicitResume?: boolean
		preserveSelection?: boolean
		isCurrentTask?: () => boolean
	} = {},
): Promise<void> {
	const { editedPrompt, requireExplicitResume, preserveSelection } = options
	const changed = new Error("The task changed before its history could be reopened")
	const isCurrentTask = options.isCurrentTask ?? (() => owner.getLiveTask(task.taskId) === task)
	if (!isCurrentTask()) throw changed
	const { historyItem } = await owner.getTaskWithId(task.taskId, { includeApiConversationHistory: false })
	if (!isCurrentTask()) throw changed

	const background = owner.getCurrentTask()?.taskId !== task.taskId
	let superseded = false
	const restored = await owner.createTaskWithHistoryItem(
		{ ...historyItem, rootTask: task.rootTask, parentTask: task.parentTask },
		{
			...(editedPrompt ? { startTask: false } : {}),
			...(requireExplicitResume ? { requireExplicitResume: true } : {}),
			preserveExisting: true,
			preserveSelection: preserveSelection ?? background,
			background,
			navigationGeneration: owner.getTaskNavigationGeneration(),
			isRestoreCurrent: () => {
				superseded ||= !isCurrentTask()
				return !superseded
			},
		},
	)
	// Superseded admissions can return the current runtime to navigation callers.
	if (superseded || restored === task || owner.getLiveTask(task.taskId) !== restored) throw changed
	if (editedPrompt) await restored.resumeWithEditedMessage(editedPrompt.text, editedPrompt.images)
	if (requester !== owner && requester.getCurrentTask() === restored) await requester.postTaskStateToWebview()
}

// A cold history has checkpoint rows but no service. Initialization needs the live task's cancellation signal.
async function prepareCheckpointRestore(task: Task, isCurrent: () => boolean): Promise<void> {
	await task.historyHydrationReady
	if (!isCurrent()) return
	const { getCheckpointService } = await import("../checkpoints")
	if (!isCurrent()) return
	const service = await getCheckpointService(task)
	if (!service && isCurrent()) throw new Error("The checkpoint is no longer available")
}

export async function handleDirectCheckpointRestore(
	requester: AlphaProvider,
	{ task, owner }: CheckpointRestoreTarget,
	payload: CheckpointRestorePayload,
	isCurrentWebview = () => true,
): Promise<void> {
	let ownsCancellation: (() => boolean) | void
	const isCurrentTask = () => owner.getLiveTask(task.taskId) === task && (ownsCancellation?.() ?? true)
	const isRestoreCurrent = () => isCurrentTask() && isCurrentWebview()
	if (!isRestoreCurrent()) return

	let failed = false
	try {
		await prepareCheckpointRestore(task, isRestoreCurrent)
		if (!isRestoreCurrent()) return

		ownsCancellation = await owner.cancelTask(task.taskId, "checkpoint_restore", undefined, task)
		if (!ownsCancellation || !isCurrentTask()) return
		try {
			const restored = await owner.runWorkspaceMutation(
				task,
				"checkpoint_restore",
				async () => isRestoreCurrent() && task.checkpointRestore({ ...payload, isRestoreCurrent }),
				{ allowStoppedTask: true },
			)
			failed = !restored && isRestoreCurrent()
		} catch {
			failed = isRestoreCurrent()
		} finally {
			// Once Stop has settled, reopen the original history even if no restore committed.
			if (isCurrentTask()) {
				await reopenRewoundTask(requester, owner, task, {
					requireExplicitResume: true,
					preserveSelection: true,
					isCurrentTask,
				})
			}
		}
	} catch {
		failed ||= isRestoreCurrent()
	}
	if (failed && isCurrentWebview()) void vscode.window.showErrorMessage(t("common:errors.checkpoint_failed"))
}

/** Rewind only after the old task has stopped, then resume a fresh instance with the same identity. */
export async function restartTaskFromMessage(
	provider: AlphaProvider,
	task: Task,
	messageTs: number,
	text: string,
	images?: string[],
	checkpoint?: { hash: string },
): Promise<void> {
	if (pendingRestarts.has(task)) return
	if (!text.trim() && !images?.length) return
	const owner = provider.getTaskOwner(task.taskId) ?? provider
	const assertCurrentTask = () => {
		if (owner.getLiveTask(task.taskId) !== task)
			throw new Error("The task changed before the prompt could be restarted")
	}
	pendingRestarts.add(task)
	try {
		assertCurrentTask()
		if (checkpoint) {
			await prepareCheckpointRestore(task, () => owner.getLiveTask(task.taskId) === task)
			assertCurrentTask()
		}
		const abortResult = task.abort ? undefined : await task.abortTask()
		await awaitTaskCancellationBoundary(task, abortResult)
		const rewind = async () => {
			assertCurrentTask()
			if (checkpoint) {
				const restored = await task.checkpointRestore({
					ts: messageTs,
					commitHash: checkpoint.hash,
					mode: "restore",
					operation: "edit",
				})
				if (restored === false) throw new Error("The checkpoint is no longer available")
				assertCurrentTask()
			}
			await task.messageManager.rewindToTimestamp(messageTs, { includeTargetMessage: false })
		}
		if (checkpoint) {
			// Cancellation must join before taking the workspace gate: the old loop
			// may itself need the gate to finish. This host restore outlives that loop.
			await owner.runWorkspaceMutation(task, "restart from checkpoint", rewind, { allowStoppedTask: true })
		} else {
			await rewind()
		}
		await reopenRewoundTask(provider, owner, task, { editedPrompt: { text, images } })
	} finally {
		pendingRestarts.delete(task)
	}
}

/**
 * Handles checkpoint restoration for both delete and edit operations.
 * This consolidates the common logic while handling operation-specific behavior.
 */
export async function handleCheckpointRestoreOperation(config: CheckpointRestoreConfig): Promise<void> {
	const { provider, currentAlpha, messageTs, checkpoint, operation, editData } = config

	try {
		if (operation === "edit") {
			if (!editData) throw new Error("An edited prompt is required")
			await restartTaskFromMessage(
				provider,
				currentAlpha,
				messageTs,
				editData.editedContent,
				editData.images,
				checkpoint,
			)
			return
		}
		const owner = provider.getTaskOwner(currentAlpha.taskId) ?? provider
		const assertCurrentTask = () => {
			if (owner.getLiveTask(currentAlpha.taskId) !== currentAlpha)
				throw new Error("The task changed before its checkpoint could be restored")
		}
		assertCurrentTask()
		await prepareCheckpointRestore(currentAlpha, () => owner.getLiveTask(currentAlpha.taskId) === currentAlpha)
		assertCurrentTask()
		const abortResult = currentAlpha.abort ? undefined : await currentAlpha.abortTask()
		await awaitTaskCancellationBoundary(currentAlpha, abortResult)
		// Join before acquiring the gate: the old loop may need it to finish.
		// Keep replacement outside the gate for the same lifecycle ordering.
		await owner.runWorkspaceMutation(
			currentAlpha,
			"delete from checkpoint",
			async () => {
				assertCurrentTask()
				const restored = await currentAlpha.checkpointRestore({
					ts: messageTs,
					commitHash: checkpoint.hash,
					mode: "restore",
					operation,
				})
				if (restored === false) throw new Error("The checkpoint is no longer available")
				assertCurrentTask()
				await saveTaskMessages({
					messages: currentAlpha.alphaMessages,
					taskId: currentAlpha.taskId,
					globalStoragePath: owner.contextProxy.globalStorageUri.fsPath,
				})
			},
			{ allowStoppedTask: true },
		)
		await reopenRewoundTask(provider, owner, currentAlpha)
	} catch (error) {
		console.error(`Error in checkpoint restore (${operation}):`, error)
		vscode.window.showErrorMessage(
			`Error during checkpoint restore: ${error instanceof Error ? error.message : String(error)}`,
		)
		throw error
	}
}
