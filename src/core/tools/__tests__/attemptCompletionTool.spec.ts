import { AlphaCodeEventName, TodoItem } from "@alpha-code/types"

import { AttemptCompletionToolUse } from "../../../shared/tools"
import { PendingAsyncHookContextError } from "../../agent/AsyncLifecycleHooks"

// Mock the formatResponse module before importing the tool
vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		toolError: vi.fn((msg: string) => `Error: ${msg}`),
		toolResult: vi.fn((msg: string) => `Result: ${msg}`),
		toolDenied: vi.fn(() => "Denied"),
	},
}))

// Mock vscode module
vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn(() => ({
			get: vi.fn(),
		})),
	},
}))

// Mock Package module
vi.mock("../../../shared/package", () => ({
	Package: {
		name: "alpha",
	},
}))

import { attemptCompletionTool, AttemptCompletionCallbacks } from "../AttemptCompletionTool"
import { Task } from "../../task/Task"
import * as vscode from "vscode"

describe("attemptCompletionTool", () => {
	let mockTask: Partial<Task>
	let mockPushToolResult: import("vitest").Mock
	let mockAskApproval: import("vitest").Mock
	let mockHandleError: import("vitest").Mock
	let mockToolDescription: import("vitest").Mock
	let mockAskFinishSubTaskApproval: import("vitest").Mock
	let mockGetConfiguration: import("vitest").Mock
	let mockGetParentCompletionDecision: import("vitest").Mock

	beforeEach(() => {
		mockPushToolResult = vi.fn()
		mockAskApproval = vi.fn()
		mockHandleError = vi.fn()
		mockToolDescription = vi.fn()
		mockAskFinishSubTaskApproval = vi.fn()
		mockGetConfiguration = vi.fn(() => ({
			get: vi.fn((key: string, defaultValue: any) => {
				if (key === "preventCompletionWithOpenTodos") {
					return defaultValue // Default to false unless overridden in test
				}
				return defaultValue
			}),
		}))
		mockGetParentCompletionDecision = vi.fn().mockResolvedValue({ allowed: true })

		// Setup vscode mock
		vi.mocked(vscode.workspace.getConfiguration).mockImplementation(mockGetConfiguration)

		mockTask = {
			retainQueuedMessageToolReply: vi.fn(),
			hasPendingAgentMessages: vi.fn(() => false),
			hasPendingAsyncLifecycleHookContext: vi.fn(() => false),
			recordCompletionCandidate: vi.fn(),
			evaluateCompletionHooks: vi.fn(async () => ({})),
			getTaskLifetimeCancellationSignal: vi.fn(() => new AbortController().signal),
			recordCompletionRejection: vi.fn((decision) => decision),
			waitForCompletionGateDecision: vi.fn(async () => {
				const todos = mockTask.getOpenTodoCompletionDecision?.()
				if (todos) return todos
				return mockTask.getCompletionGateDecision!()
			}),
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			todoList: undefined,
			say: vi.fn().mockResolvedValue(undefined),
			presentCompletionResult: vi.fn().mockResolvedValue(undefined),
			completeGoalTurn: vi.fn().mockResolvedValue(false),
			retractCompletionResult: vi.fn().mockResolvedValue(undefined),
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
			messageQueueService: {
				dequeueMessage: vi.fn().mockReturnValue(undefined),
			} as any,
			suspendAfterCurrentTurn: vi.fn(),
			pushToolResultToUserContent: vi.fn().mockReturnValue(true),
			removePendingToolResult: vi.fn().mockReturnValue(true),
			markCompleted: vi.fn(),
			emitFinalTokenUsageUpdate: vi.fn(),
			emit: vi.fn(),
			getTokenUsage: vi.fn().mockReturnValue({}),
			toolUsage: {},
			taskKind: "primary",
			hasActiveCommandExecutions: vi.fn().mockReturnValue(false),
			getOpenTodoCompletionDecision: vi.fn(() => {
				const enabled = vscode.workspace
					.getConfiguration("alpha")
					.get<boolean>("preventCompletionWithOpenTodos", false)
				const hasIncompleteTodos = mockTask.todoList?.some((todo) => todo.status !== "completed") === true
				return enabled && hasIncompleteTodos
					? {
							allowed: false,
							modelCanResolveRejection: true,
							message:
								"Cannot complete task while there are incomplete todos. Please finish all todos before attempting completion.",
						}
					: undefined
			}),
			getCompletionGateDecision: vi.fn(async () => {
				try {
					return {
						...(await mockGetParentCompletionDecision()),
						modelCanResolveRejection: true,
					}
				} catch (error) {
					return {
						allowed: false,
						modelCanResolveRejection: false,
						message: `Cannot verify managed-agent completion obligations right now: ${error instanceof Error ? error.message : String(error)}`,
					}
				}
			}),
			providerRef: {
				deref: () => ({ getParentCompletionDecision: mockGetParentCompletionDecision }),
			} as any,
			taskId: "task_1",
			apiConfiguration: { apiProvider: "test" } as any,
			api: { getModel: vi.fn().mockReturnValue({ id: "test-model", info: {} }) } as any,
		}
		mockTask.finalizeTaskCompletion = vi.fn().mockImplementation(async () => {
			mockTask.markCompleted?.()
			mockTask.emitFinalTokenUsageUpdate?.()
			;(mockTask.emit as any)?.(
				AlphaCodeEventName.TaskCompleted,
				"task_1",
				mockTask.getTokenUsage?.() ?? {},
				mockTask.toolUsage ?? {},
			)
			return true
		})
	})

	it("finalizes a verified primary completion without waiting for acknowledgement", async () => {
		await attemptCompletionTool.execute({ result: "Task complete." }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "verified-primary-completion",
		})

		expect(mockTask.ask).not.toHaveBeenCalled()
		expect(mockTask.presentCompletionResult).toHaveBeenCalledExactlyOnceWith("Task complete.", undefined, false)
		expect(mockTask.finalizeTaskCompletion).toHaveBeenCalledOnce()
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("finishes one goal turn without completing the task while the goal remains active", async () => {
		vi.mocked(mockTask.completeGoalTurn!).mockResolvedValue(true)
		await attemptCompletionTool.execute({ result: "First requirement verified." }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "goal-progress-completion",
		})
		expect(mockTask.completeGoalTurn).toHaveBeenCalledExactlyOnceWith("First requirement verified.")
		expect(mockTask.presentCompletionResult).not.toHaveBeenCalled()
		expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
		expect(mockTask.markCompleted).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith(
			JSON.stringify({ status: "success", goalContinues: true }),
		)
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it.each(["primary", "subagent"] as const)(
		"defers %s completion until ready async hook context is consumed",
		async (kind) => {
			mockTask = { ...mockTask, taskKind: kind }
			vi.mocked(mockTask.hasPendingAsyncLifecycleHookContext!).mockReturnValue(true)

			await attemptCompletionTool.execute({ result: "Unchecked answer." }, mockTask as Task, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
				toolCallId: "completion-before-background-review",
			})

			expect(mockTask.evaluateCompletionHooks).not.toHaveBeenCalled()
			expect(mockTask.completeGoalTurn).not.toHaveBeenCalled()
			expect(mockTask.presentCompletionResult).not.toHaveBeenCalled()
			expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
			expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith(
				JSON.stringify({ status: "success", requiresContinuation: true }),
			)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(mockTask.suspendAfterCurrentTurn).not.toHaveBeenCalled()
			expect(mockHandleError).not.toHaveBeenCalled()
		},
	)

	it("returns a continuation receipt when async context arrives during completion persistence", async () => {
		vi.mocked(mockTask.finalizeTaskCompletion!).mockImplementationOnce(async () => {
			vi.mocked(mockTask.hasPendingAsyncLifecycleHookContext!).mockReturnValue(true)
			return false
		})

		await attemptCompletionTool.execute({ result: "Unchecked answer." }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "completion-during-background-review",
		})

		expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith(
			JSON.stringify({ status: "success", requiresContinuation: true }),
		)
		expect(mockTask.markCompleted).not.toHaveBeenCalled()
		expect(mockTask.recordToolError).not.toHaveBeenCalled()
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("returns the actual repair request when final verification rejects a staged completion", async () => {
		const message = "Review the worker result before completing."
		vi.mocked(mockTask.finalizeTaskCompletion!).mockImplementationOnce(async (_toolCallId, onRejected) => {
			onRejected?.({
				allowed: false,
				modelCanResolveRejection: true,
				reasonCode: "child_results_unconsumed",
				message,
			})
			return false
		})
		await attemptCompletionTool.execute({ result: "Done." }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "late-verification-repair",
		})

		expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message))
		expect(mockTask.suspendAfterCurrentTurn).not.toHaveBeenCalled()
		expect(mockTask.consecutiveMistakeCount).toBe(0)
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("reports completion failures with the task completion context", async () => {
		const error = new Error("Completion hooks failed")
		vi.mocked(mockTask.evaluateCompletionHooks!).mockRejectedValueOnce(error)

		await attemptCompletionTool.execute({ result: "Task complete." }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "failed-primary-completion",
		})

		expect(mockHandleError).toHaveBeenCalledExactlyOnceWith("completing task", error)
		expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
		expect(mockPushToolResult).not.toHaveBeenCalled()
	})

	it("defers goal progress hooks to the canonical turn admission boundary", async () => {
		vi.mocked(mockTask.completeGoalTurn!).mockResolvedValue(true)
		vi.mocked(mockTask.evaluateCompletionHooks!).mockResolvedValue({ prompt: "Run the required validation." })
		await attemptCompletionTool.execute({ result: "First requirement verified." }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "hook-rejected-goal-progress",
		})
		expect(mockTask.completeGoalTurn).toHaveBeenCalledExactlyOnceWith("First requirement verified.")
		expect(mockTask.evaluateCompletionHooks).not.toHaveBeenCalled()
		expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith(
			JSON.stringify({ status: "success", goalContinues: true }),
		)
	})

	it.each(["hooks", "presentation"] as const)("does not finalize when cancelled during %s", async (stage) => {
		const cancellation = new AbortController()
		mockTask.getTaskLifetimeCancellationSignal = vi.fn(() => cancellation.signal)
		if (stage === "hooks") {
			vi.mocked(mockTask.evaluateCompletionHooks!).mockImplementationOnce(async () => {
				cancellation.abort()
				return {}
			})
		} else {
			vi.mocked(mockTask.presentCompletionResult!).mockImplementationOnce(async () => {
				cancellation.abort()
			})
		}

		await attemptCompletionTool.execute({ result: "Task complete." }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "cancelled-primary-completion",
		})

		expect(mockTask.ask).not.toHaveBeenCalled()
		expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
		expect(mockTask.markCompleted).not.toHaveBeenCalled()
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("prevents an editing worker from completing while a command is active", async () => {
		;(mockTask as any).taskKind = "subagent"
		;(mockTask as any).subagentRole = "worker"
		mockTask.hasActiveCommandExecutions = vi.fn().mockReturnValue(true)
		mockTask.waitForCompletionGateDecision = vi.fn().mockResolvedValue({
			allowed: false,
			classification: "blocked",
			reasonCode: "runtime_timeout",
			modelCanResolveRejection: false,
			message: "The command is still running after the runtime settlement deadline.",
		})
		const callbacks: AttemptCompletionCallbacks = {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
		}
		await attemptCompletionTool.execute({ result: "Verification passed." }, mockTask as Task, callbacks)

		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("command is still running"))
		expect(mockTask.presentCompletionResult).not.toHaveBeenCalled()
		expect(mockTask.emit).not.toHaveBeenCalledWith(AlphaCodeEventName.TaskCompleted, expect.anything())
	})

	it("binds queued guidance selected by the interrupted completion gate to its completion call", async () => {
		mockTask.waitForCompletionGateDecision = vi.fn(async () => ({
			allowed: false,
			reasonCode: "interrupted" as const,
			modelCanResolveRejection: true,
		}))
		mockTask.hasPendingSteerMessage = vi.fn(() => false)
		mockTask.resetCompletionRecoveryState = vi.fn()
		const queued = { id: "gate-guidance", text: "Verify the change", timestamp: 1 }
		vi.mocked(mockTask.messageQueueService!.dequeueMessage).mockReturnValueOnce(queued)
		const callbacks: AttemptCompletionCallbacks = {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
			toolCallId: "completion-gate-call",
		}
		await attemptCompletionTool.execute({ result: "Done" }, mockTask as Task, callbacks)
		expect(mockTask.retainQueuedMessageToolReply).toHaveBeenCalledExactlyOnceWith("completion-gate-call", queued)
		expect(mockTask.presentCompletionResult).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining(queued.text))
	})

	it("feeds a Stop hook rejection through the completion tool result without finalizing", async () => {
		vi.mocked(mockTask.evaluateCompletionHooks!).mockResolvedValue({ prompt: "Check the final result again." })
		const callbacks: AttemptCompletionCallbacks = {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
		}
		await attemptCompletionTool.execute({ result: "Task complete." }, mockTask as Task, callbacks)
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Check the final result again."))
		expect(mockTask.presentCompletionResult).not.toHaveBeenCalled()
		expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
	})

	it.each(["pending", "failed"])(
		"rejects attempt_completion at the production boundary while verification is %s",
		async (status) => {
			mockGetParentCompletionDecision.mockResolvedValue({
				allowed: false,
				message: `Worker verification is ${status}.`,
			})
			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}

			await attemptCompletionTool.execute({ result: "Task complete." }, mockTask as Task, callbacks)

			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining(status))
			expect(mockTask.presentCompletionResult).not.toHaveBeenCalled()
			expect(mockTask.ask).not.toHaveBeenCalled()
			expect(mockTask.markCompleted).not.toHaveBeenCalled()
		},
	)

	it("rechecks verification immediately before the terminal transition", async () => {
		mockGetParentCompletionDecision
			.mockResolvedValueOnce({ allowed: true })
			.mockResolvedValueOnce({ allowed: false, message: "A Worker verification obligation became pending." })
		const callbacks: AttemptCompletionCallbacks = {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
		}

		await attemptCompletionTool.execute({ result: "Task complete." }, mockTask as Task, callbacks)

		expect(mockTask.presentCompletionResult).toHaveBeenCalledWith("Task complete.", undefined, false)
		expect(mockTask.ask).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("became pending"))
		expect(mockTask.retractCompletionResult).toHaveBeenCalledOnce()
		expect(mockTask.markCompleted).not.toHaveBeenCalled()
	})

	it("fails closed when the durable completion decision cannot be loaded", async () => {
		mockGetParentCompletionDecision.mockRejectedValue(new Error("ledger unavailable"))
		const callbacks: AttemptCompletionCallbacks = {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
			toolDescription: mockToolDescription,
		}

		await attemptCompletionTool.execute({ result: "Task complete." }, mockTask as Task, callbacks)

		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("ledger unavailable"))
		expect(mockTask.markCompleted).not.toHaveBeenCalled()
		expect(mockTask.consecutiveMistakeCount).toBe(0)
		expect(mockTask.recordToolError).not.toHaveBeenCalled()
	})

	describe("todo list validation", () => {
		it("should allow completion when there is no todo list", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			mockTask.todoList = undefined

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			// Should not call pushToolResult with an error for empty todo list
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
		})

		it("should allow completion when todo list is empty", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			mockTask.todoList = []

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
		})

		it("should allow completion when all todos are completed", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const completedTodos: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "completed" },
			]

			mockTask.todoList = completedTodos

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
		})

		it("should prevent completion when there are pending todos", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithPending: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
			]

			mockTask.todoList = todosWithPending

			// Enable the setting to prevent completion with open todos
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should prevent completion when there are in-progress todos", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithInProgress: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "in_progress" },
			]

			mockTask.todoList = todosWithInProgress

			// Enable the setting to prevent completion with open todos
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should prevent completion when there are mixed incomplete todos", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const mixedTodos: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
				{ id: "3", content: "Third task", status: "in_progress" },
			]

			mockTask.todoList = mixedTodos

			// Enable the setting to prevent completion with open todos
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should allow completion when setting is disabled even with incomplete todos", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithPending: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
			]

			mockTask.todoList = todosWithPending

			// Ensure the setting is disabled (default behavior)
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return false // Setting is disabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			// Should not prevent completion when setting is disabled
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should prevent completion when setting is enabled with incomplete todos", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithPending: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
			]

			mockTask.todoList = todosWithPending

			// Enable the setting
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			// Should prevent completion when setting is enabled and there are incomplete todos
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should allow completion when setting is enabled but all todos are completed", async () => {
			const block: AttemptCompletionToolUse = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const completedTodos: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "completed" },
			]

			mockTask.todoList = completedTodos

			// Enable the setting
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			// Should allow completion when setting is enabled but all todos are completed
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		describe("tool failure guardrail", () => {
			it("allows an explicit completion after a settled tool failure when hooks and integrity gates accept it", async () => {
				const block: AttemptCompletionToolUse = {
					type: "tool_use",
					id: "managed-completion",
					name: "attempt_completion",
					params: { result: "Task completed successfully" },
					nativeArgs: { result: "Task completed successfully" },
					partial: false,
				}

				mockTask.todoList = undefined
				mockTask.didToolFailInCurrentTurn = true

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				const mockSay = vi.fn()
				mockTask.say = mockSay

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockSay).not.toHaveBeenCalledWith("error", expect.anything())
				expect(mockTask.evaluateCompletionHooks).toHaveBeenCalledExactlyOnceWith("Task completed successfully")
				expect(mockTask.finalizeTaskCompletion).toHaveBeenCalledOnce()
			})

			it("should allow completion when no tools failed", async () => {
				const block: AttemptCompletionToolUse = {
					type: "tool_use",
					id: "blocked-managed-completion",
					name: "attempt_completion",
					params: { result: "Task completed successfully" },
					nativeArgs: { result: "Task completed successfully" },
					partial: false,
				}

				mockTask.todoList = undefined
				mockTask.didToolFailInCurrentTurn = false

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockTask.consecutiveMistakeCount).toBe(0)
				expect(mockTask.recordToolError).not.toHaveBeenCalled()
			})
		})

		describe("completion lifecycle", () => {
			it("completes a managed sub-agent without legacy parent reopen or user approval", async () => {
				const block: AttemptCompletionToolUse = {
					type: "tool_use",
					id: "accepted-completion",
					name: "attempt_completion",
					params: { result: "Read-only findings" },
					nativeArgs: { result: "Read-only findings" },
					partial: false,
				}
				;(mockTask as any).taskKind = "subagent"
				;(mockTask as any).parentTaskId = "parent"
				mockTask.providerRef = {
					deref: () => ({
						reopenParentFromDelegation: vi.fn(),
						getTaskWithId: vi.fn(),
						getParentCompletionDecision: mockGetParentCompletionDecision,
					}),
				} as any

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}
				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockTask.ask).not.toHaveBeenCalled()
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockPushToolResult).toHaveBeenCalledWith("")
				expect((mockTask as any).subagentCompletionOutcome).toBe("completed")
				expect(mockTask.emit).toHaveBeenCalledWith(
					AlphaCodeEventName.TaskCompleted,
					"task_1",
					expect.anything(),
					expect.anything(),
				)
			})

			it("replaces a rolled-back legacy handoff receipt with a hook continuation", async () => {
				const callId = "legacy-child-completion"
				Object.assign(mockTask, {
					parentTaskId: "parent",
					flushPendingToolResultsToHistory: vi.fn(async () => true),
					rollbackPersistedToolResult: vi.fn(async () => true),
					providerRef: {
						deref: () => ({
							getTaskWithId: vi.fn(async () => ({ historyItem: { status: "active" } })),
							reopenParentFromDelegation: vi.fn().mockRejectedValue(new PendingAsyncHookContextError()),
						}),
					},
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				await attemptCompletionTool.execute({ result: "First answer." }, mockTask as Task, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: callId,
				})

				expect(mockTask.rollbackPersistedToolResult).toHaveBeenCalledExactlyOnceWith(callId)
				expect(mockTask.retractCompletionResult).toHaveBeenCalledOnce()
				expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith(
					JSON.stringify({ status: "success", requiresContinuation: true }),
				)
				expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
				expect(mockTask.suspendAfterCurrentTurn).not.toHaveBeenCalled()
			})

			it("fails closed when a legacy child cannot load its handoff state", async () => {
				;(mockTask as any).parentTaskId = "parent"
				mockTask.providerRef = {
					deref: () => ({
						getTaskWithId: vi.fn().mockRejectedValue(new Error("history unavailable")),
						reopenParentFromDelegation: vi.fn(),
					}),
				} as any

				await attemptCompletionTool.execute({ result: "Child result" }, mockTask as Task, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockTask.retractCompletionResult).toHaveBeenCalledTimes(1)
				expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("history unavailable"))
				expect(mockTask.ask).not.toHaveBeenCalled()
				expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
			})

			it("fails closed when a legacy child has a non-returnable status", async () => {
				;(mockTask as any).parentTaskId = "parent"
				mockTask.providerRef = {
					deref: () => ({
						getTaskWithId: vi.fn().mockResolvedValue({ historyItem: { status: "delegated" } }),
						reopenParentFromDelegation: vi.fn(),
					}),
				} as any

				await attemptCompletionTool.execute({ result: "Child result" }, mockTask as Task, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockTask.retractCompletionResult).toHaveBeenCalledTimes(1)
				expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("status delegated"))
				expect(mockTask.ask).not.toHaveBeenCalled()
				expect(mockTask.finalizeTaskCompletion).not.toHaveBeenCalled()
			})

			it("records a blocked managed sub-agent outcome before completing its internal lifecycle", async () => {
				const block: AttemptCompletionToolUse = {
					type: "tool_use",
					id: "blocked-managed-completion",
					name: "attempt_completion",
					params: {
						result: "The assigned objective requires unavailable write authority.",
						outcome: "blocked",
					},
					nativeArgs: {
						result: "The assigned objective requires unavailable write authority.",
						outcome: "blocked",
					},
					partial: false,
				}
				;(mockTask as any).taskKind = "subagent"

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}
				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect((mockTask as any).subagentCompletionOutcome).toBe("blocked")
				expect(mockTask.emit).toHaveBeenCalledWith(
					AlphaCodeEventName.TaskCompleted,
					"task_1",
					expect.anything(),
					expect.anything(),
				)
			})

			it("emits TaskCompleted only after verified completion is durably finalized", async () => {
				const block: AttemptCompletionToolUse = {
					type: "tool_use",
					id: "accepted-primary-completion",
					name: "attempt_completion",
					params: { result: "2" },
					nativeArgs: { result: "2" },
					partial: false,
				}

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockPushToolResult).toHaveBeenCalledWith("")
				expect(mockTask.finalizeTaskCompletion).toHaveBeenCalledOnce()
				expect(
					(mockTask.finalizeTaskCompletion as import("vitest").Mock).mock.invocationCallOrder[0],
				).toBeLessThan(mockPushToolResult.mock.invocationCallOrder[0])
				expect(mockTask.markCompleted).toHaveBeenCalled()
				expect(mockTask.emit).toHaveBeenCalledWith(
					AlphaCodeEventName.TaskCompleted,
					"task_1",
					expect.anything(),
					expect.anything(),
				)
			})

			it.each(["presentation", "queue", "finalization"])(
				"preserves the final answer without completing the task for a follow-up via %s",
				async (delivery) => {
					const block: AttemptCompletionToolUse = {
						type: "tool_use",
						name: "attempt_completion",
						params: { result: "2" },
						nativeArgs: { result: "2" },
						partial: false,
					}

					const queueGuidance = () =>
						vi.mocked(mockTask.messageQueueService!.dequeueMessage).mockReturnValueOnce({
							id: "queued",
							text: "Different question now: what is 3+3?",
							images: [],
							timestamp: 1,
						})
					if (delivery === "presentation") {
						vi.mocked(mockTask.presentCompletionResult!).mockImplementationOnce(async () => {
							queueGuidance()
						})
					} else if (delivery === "queue") {
						queueGuidance()
					} else if (delivery === "finalization") {
						vi.mocked(mockTask.finalizeTaskCompletion!).mockImplementationOnce(async () => {
							queueGuidance()
							return false
						})
					}

					const callbacks: AttemptCompletionCallbacks = {
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolDescription: mockToolDescription,
						toolCallId: "completion-followup",
					}

					await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

					expect(mockHandleError).not.toHaveBeenCalled()
					expect(mockTask.emit).not.toHaveBeenCalledWith(
						AlphaCodeEventName.TaskCompleted,
						expect.anything(),
						expect.anything(),
						expect.anything(),
					)
					expect(mockTask.retractCompletionResult).not.toHaveBeenCalled()
					expect(mockTask.say).toHaveBeenCalledWith(
						"user_feedback",
						"Different question now: what is 3+3?",
						[],
						undefined,
						undefined,
						undefined,
						{ queuedMessageIds: ["queued"], feedbackSource: "steer" },
					)
					expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("<user_message>"))
					expect(mockTask.ask).not.toHaveBeenCalled()
					expect(mockTask.retainQueuedMessageToolReply).toHaveBeenCalledExactlyOnceWith(
						"completion-followup",
						expect.objectContaining({ id: "queued" }),
					)
				},
			)
		})
	})
})
