import type { HistoryItem } from "@alpha-code/types"

import type { CompletionGateDecision, Task } from "../task/Task"
import { PendingAsyncHookContextError } from "../agent/AsyncLifecycleHooks"
import { formatResponse } from "../prompts/responses"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface AttemptCompletionParams {
	result: string
	command?: string
	outcome?: "completed" | "blocked"
}

export interface AttemptCompletionCallbacks extends ToolCallbacks {
	askFinishSubTaskApproval: () => Promise<boolean>
	toolDescription: () => string
}

/**
 * Interface for provider methods needed by AttemptCompletionTool for delegation handling.
 */
interface DelegationProvider {
	getTaskWithId(
		id: string,
		options?: { includeApiConversationHistory?: boolean },
	): Promise<{ historyItem: HistoryItem }>
	reopenParentFromDelegation(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
	}): Promise<void>
}

export class AttemptCompletionTool extends BaseTool<"attempt_completion"> {
	readonly name = "attempt_completion" as const

	async execute(params: AttemptCompletionParams, task: Task, callbacks: AttemptCompletionCallbacks): Promise<void> {
		const { result, outcome } = params
		const { handleError, pushToolResult, askFinishSubTaskApproval, toolCallId } = callbacks
		task.recordCompletionCandidate()

		if (task.taskKind === "primary" && outcome === "blocked" && result?.trim()) {
			// Accepting a handoff does not complete the task or discharge its verification obligations.
			task.suspendAfterCurrentTurn(result, "blocked")
			pushToolResult(JSON.stringify({ status: "success", outcome: "blocked" }))
			return
		}

		try {
			if (!result) {
				task.consecutiveMistakeCount++
				task.recordToolError("attempt_completion")
				pushToolResult(await task.sayAndCreateMissingParamError("attempt_completion", "result"))
				return
			}
			if (await this.rejectCompletionWithPendingParentVerification(task, pushToolResult, toolCallId)) return
			if (task.hasPendingAsyncLifecycleHookContext?.()) {
				pushToolResult(JSON.stringify({ status: "success", requiresContinuation: true }))
				return
			}
			// Goal progress finishes through the staged turn boundary, which owns its Stop hooks.
			if (await task.completeGoalTurn?.(result)) {
				pushToolResult(JSON.stringify({ status: "success", goalContinues: true }))
				return
			}
			const hookOutcome = await task.evaluateCompletionHooks(result)
			if (task.abort || task.getTaskLifetimeCancellationSignal().aborted) return
			if (hookOutcome.prompt) {
				pushToolResult(formatResponse.toolError(hookOutcome.prompt))
				return
			}

			task.consecutiveMistakeCount = 0

			await task.presentCompletionResult(result, undefined, false)
			if (task.abort || task.getTaskLifetimeCancellationSignal().aborted) return

			if (task.taskKind === "subagent") {
				// task.say may yield long enough for a nested child to finish. Recheck
				// the durable completion decision at the final transition boundary.
				if (await this.rejectCompletionWithPendingParentVerification(task, pushToolResult, toolCallId)) {
					await task.retractCompletionResult()
					return
				}
				task.subagentCompletionOutcome = outcome === "blocked" ? "blocked" : "completed"
				await this.commitAcceptedCompletion(task, pushToolResult, toolCallId)
				return
			}

			// Check for subtask using parentTaskId (metadata-driven delegation)
			if (task.parentTaskId) {
				// Check if this subtask has already completed and returned to parent
				// to prevent duplicate tool_results when user revisits from history
				const provider = task.providerRef.deref() as DelegationProvider | undefined
				if (!provider) {
					await this.rejectLegacyParentReturn(
						task,
						pushToolResult,
						"Cannot finish the delegated child because its parent handoff provider is unavailable.",
					)
					return
				}

				try {
					const { historyItem } = await provider.getTaskWithId(task.taskId, {
						includeApiConversationHistory: false,
					})
					const status = historyItem?.status

					if (status === "completed") {
						// A completed historical child may show its result for review
						// without reopening the parent a second time.
					} else if (status === "active") {
						const delegation = await this.delegateToParent(
							task,
							result,
							provider,
							askFinishSubTaskApproval,
							pushToolResult,
							toolCallId,
						)
						if (delegation === "delegated") {
							return
						}
						if (delegation !== "continue") return
					} else {
						await this.rejectLegacyParentReturn(
							task,
							pushToolResult,
							`Cannot finish the delegated child while task ${task.taskId} has status ${status ?? "unknown"}.`,
						)
						return
					}
				} catch (error) {
					if (error instanceof PendingAsyncHookContextError) {
						await task.retractCompletionResult()
						pushToolResult(JSON.stringify({ status: "success", requiresContinuation: true }))
						return
					}
					await this.rejectLegacyParentReturn(
						task,
						pushToolResult,
						`Cannot verify the delegated child handoff for task ${task.taskId}: ${error instanceof Error ? error.message : String(error)}`,
					)
					return
				}
			}

			// Completion is a runtime transition, not a user approval. Pending guidance
			// continues the conversation before the durable finalizer can close it.
			const queuedFollowup = task.messageQueueService.dequeueMessage()
			if (queuedFollowup) task.retainQueuedMessageToolReply?.(toolCallId, queuedFollowup)
			const feedbackText = queuedFollowup?.text ?? ""
			const feedbackImages = queuedFollowup?.images ?? []

			if (!feedbackText.trim() && feedbackImages.length === 0) {
				// Presentation can yield while descendants or guidance arrive. Recheck
				// the durable gate immediately before the persisted transition.
				if (await this.rejectCompletionWithPendingParentVerification(task, pushToolResult, toolCallId)) {
					await task.retractCompletionResult()
					return
				}
				await this.commitAcceptedCompletion(task, pushToolResult, toolCallId)
				return
			}

			// Continue the conversation without retracting the previous answer's durable trace boundary.
			await task.say("user_feedback", feedbackText, feedbackImages, undefined, undefined, undefined, {
				feedbackSource: "steer",
				queuedMessageIds: queuedFollowup ? [queuedFollowup.id] : undefined,
			})

			const toolFeedback = `<user_message>\n${feedbackText}\n</user_message>`
			pushToolResult(formatResponse.toolResult(toolFeedback, feedbackImages))
		} catch (error) {
			await handleError("completing task", error as Error)
		}
	}

	private async rejectCompletionWithPendingParentVerification(
		task: Task,
		pushToolResult: AttemptCompletionCallbacks["pushToolResult"],
		toolCallId?: string,
	): Promise<boolean> {
		const decision = await task.waitForCompletionGateDecision()
		if (decision.allowed) return false
		await this.reportCompletionRejection(task, decision, pushToolResult, toolCallId)
		return true
	}

	private async reportCompletionRejection(
		task: Task,
		decision: CompletionGateDecision,
		pushToolResult: AttemptCompletionCallbacks["pushToolResult"],
		toolCallId?: string,
	): Promise<void> {
		if (task.hasPendingAgentMessages()) {
			pushToolResult(
				formatResponse.toolError(decision.message ?? "Read pending agent messages before completing."),
			)
			return
		}
		if (decision.reasonCode === "interrupted") {
			if (task.hasPendingSteerMessage()) {
				pushToolResult(formatResponse.toolError(decision.message ?? "Completion interrupted by user guidance."))
				return
			}
			const queued = task.messageQueueService.dequeueMessage()
			if (queued) {
				task.retainQueuedMessageToolReply?.(toolCallId, queued)
				task.resetCompletionRecoveryState()
				await task.retractCompletionResult()
				await task.say("user_feedback", queued.text, queued.images, undefined, undefined, undefined, {
					feedbackSource: "steer",
					queuedMessageIds: [queued.id],
				})
				pushToolResult(
					formatResponse.toolResult(`<user_message>\n${queued.text}\n</user_message>`, queued.images),
				)
				return
			}
		}
		decision = task.recordCompletionRejection(decision)

		const errorMsg =
			decision.message ??
			"Cannot complete while applied Worker changes still require parent review and verification."
		if (decision.modelCanResolveRejection) {
			task.recordToolError("attempt_completion")
		} else {
			task.suspendAfterCurrentTurn(errorMsg)
		}
		pushToolResult(formatResponse.toolError(errorMsg))
	}

	private async rejectLegacyParentReturn(
		task: Task,
		pushToolResult: AttemptCompletionCallbacks["pushToolResult"],
		message: string,
	): Promise<void> {
		console.error(`[AttemptCompletionTool] ${message}`)
		await task.retractCompletionResult()
		pushToolResult(formatResponse.toolError(message))
	}

	/**
	 * Handles the common delegation flow when a subtask completes.
	 * Returns:
	 * - "delegated" when completion was approved and parent resumed
	 * - "denied" when user denied finishing the subtask
	 * - "continue" when caller should fall through to primary completion finalization
	 */
	private async delegateToParent(
		task: Task,
		result: string,
		provider: DelegationProvider,
		askFinishSubTaskApproval: () => Promise<boolean>,
		pushToolResult: AttemptCompletionCallbacks["pushToolResult"],
		toolCallId?: string,
	): Promise<"delegated" | "denied" | "continue"> {
		const didApprove = await askFinishSubTaskApproval()

		if (!didApprove) {
			pushToolResult(formatResponse.toolDenied())
			return "denied"
		}

		if (!toolCallId?.trim()) {
			throw new Error(
				"Cannot return the delegated child because the completion tool call has no durable identifier.",
			)
		}
		const staged = task.pushToolResultToUserContent({
			type: "tool_result",
			tool_use_id: toolCallId,
			content: "(tool did not return anything)",
		})
		if (!staged) {
			throw new Error("Cannot return the delegated child because its completion result was already recorded.")
		}
		if (!(await task.flushPendingToolResultsToHistory())) {
			task.removePendingToolResult(toolCallId)
			throw new Error("Cannot return the delegated child because its completion result could not be persisted.")
		}

		try {
			await provider.reopenParentFromDelegation({
				parentTaskId: task.parentTaskId!,
				childTaskId: task.taskId,
				completionResultSummary: result,
			})
		} catch (error) {
			try {
				await task.rollbackPersistedToolResult(toolCallId)
			} catch (rollbackError) {
				task.suspendAfterCurrentTurn(
					"The delegated-child handoff could not be committed or rolled back durably. Resume after reviewing task history.",
				)
				throw new AggregateError(
					[error, rollbackError],
					"The delegated-child handoff failed and its completion result could not be rolled back.",
				)
			}
			throw error
		}

		return "delegated"
	}

	private async commitAcceptedCompletion(
		task: Task,
		pushToolResult: AttemptCompletionCallbacks["pushToolResult"],
		toolCallId?: string,
	): Promise<boolean> {
		if (!toolCallId?.trim()) {
			throw new Error("Cannot complete the task because the completion tool call has no durable identifier.")
		}
		const staged = task.pushToolResultToUserContent({
			type: "tool_result",
			tool_use_id: toolCallId,
			content: "(tool did not return anything)",
		})
		try {
			let rejection: CompletionGateDecision | undefined
			const finalized = await task.finalizeTaskCompletion(staged ? toolCallId : undefined, (decision) => {
				rejection = decision
			})
			if (!finalized) {
				if (toolCallId) task.removePendingToolResult(toolCallId)
				const queued = task.messageQueueService.dequeueMessage()
				if (queued) {
					task.retainQueuedMessageToolReply?.(toolCallId, queued)
					await task.say("user_feedback", queued.text, queued.images, undefined, undefined, undefined, {
						feedbackSource: "steer",
						queuedMessageIds: [queued.id],
					})
					pushToolResult(
						formatResponse.toolResult(`<user_message>\n${queued.text}\n</user_message>`, queued.images),
					)
					return false
				}
				if (task.hasPendingAsyncLifecycleHookContext?.()) {
					pushToolResult(JSON.stringify({ status: "success", requiresContinuation: true }))
					return false
				}
				if (rejection) {
					await this.reportCompletionRejection(task, rejection, pushToolResult, toolCallId)
					return false
				}
				pushToolResult(formatResponse.toolError("Task completion was not verified and remains incomplete."))
				return false
			}
			pushToolResult("")
			return true
		} catch (error) {
			if (toolCallId) task.removePendingToolResult(toolCallId)
			task.suspendAfterCurrentTurn(
				"Task completion could not be committed durably. Resume after reviewing the task lifecycle and transcript.",
			)
			await task.retractCompletionResult().catch(() => undefined)
			throw error
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"attempt_completion">): Promise<void> {
		const result: string | undefined = block.params.result
		const command: string | undefined = block.params.command

		const lastMessage = task.alphaMessages.at(-1)

		if (command) {
			if (lastMessage && lastMessage.ask === "command") {
				await task.ask("command", command ?? "", block.partial).catch(() => {})
			} else {
				await task.presentCompletionResult(result ?? "", undefined, false)
				await task.ask("command", command ?? "", block.partial).catch(() => {})
			}
		} else {
			await task.presentCompletionResult(result ?? "", undefined, block.partial)
		}
	}
}

export const attemptCompletionTool = new AttemptCompletionTool()
