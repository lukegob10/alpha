import { AlphaCodeEventName } from "../events.js"
import { ackSchema, IpcMessageType, IpcOrigin, ipcMessageSchema, TaskCommandName, taskCommandSchema } from "../ipc.js"
import { vertexModels } from "../providers/vertex.js"

describe("IPC Types", () => {
	it("preserves both Vertex Gemini Pro pricing tiers across a models response round trip", () => {
		const response = {
			type: IpcMessageType.TaskEvent,
			origin: IpcOrigin.Server,
			data: { eventName: AlphaCodeEventName.ModelsResponse, payload: [vertexModels] },
		}
		const received = ipcMessageSchema.parse(JSON.parse(JSON.stringify(response)))
		if (
			received.type !== IpcMessageType.TaskEvent ||
			received.data.eventName !== AlphaCodeEventName.ModelsResponse
		) {
			throw new Error("Expected a models response")
		}
		const [models] = received.data.payload
		expect(Object.keys(models)).toEqual(Object.keys(vertexModels))
		for (const id of ["gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools"]) {
			expect(models[id]).toMatchObject({
				contextWindow: 1_048_576,
				maxTokens: 65_536,
				tiers: [
					{ contextWindow: 200_000, inputPrice: 2, outputPrice: 12, cacheReadsPrice: 0.2 },
					{ contextWindow: 1_048_576, inputPrice: 4, outputPrice: 18, cacheReadsPrice: 0.4 },
				],
			})
		}
	})

	describe("ackSchema capabilities", () => {
		const acknowledgement = { clientId: "client", pid: 101, ppid: 100 }

		it("keeps legacy acknowledgements valid without inventing capabilities", () => {
			expect(ackSchema.parse(acknowledgement)).toEqual(acknowledgement)
		})

		it.each([false, true])("preserves explicit targeted cancellation support %s", (supported) => {
			const ack = { ...acknowledgement, capabilities: { targetedTaskCancellation: supported } }

			expect(ackSchema.parse(ack)).toEqual(ack)
		})

		it.each([null, "true", 1])("rejects malformed targeted cancellation support %j", (supported) => {
			expect(
				ackSchema.safeParse({ ...acknowledgement, capabilities: { targetedTaskCancellation: supported } })
					.success,
			).toBe(false)
		})
	})

	describe("TaskCommandName", () => {
		it("should include ResumeTask command", () => {
			expect(TaskCommandName.ResumeTask).toBe("ResumeTask")
		})

		it("should include DeleteQueuedMessage command", () => {
			expect(TaskCommandName.DeleteQueuedMessage).toBe("DeleteQueuedMessage")
		})

		it("should have all expected task commands", () => {
			const expectedCommands = [
				"StartNewTask",
				"CancelTask",
				"CloseTask",
				"ResumeTask",
				"SendMessage",
				"DeleteQueuedMessage",
			]
			const actualCommands = Object.values(TaskCommandName)

			expectedCommands.forEach((command) => {
				expect(actualCommands).toContain(command)
			})
		})

		describe("Error Handling", () => {
			it("should handle ResumeTask command gracefully when task not found", () => {
				// This test verifies the schema validation - the actual error handling
				// for invalid task IDs is tested at the API level, not the schema level
				const resumeTaskCommand = {
					commandName: TaskCommandName.ResumeTask,
					data: "non-existent-task-id",
				}

				const result = taskCommandSchema.safeParse(resumeTaskCommand)
				expect(result.success).toBe(true)

				if (result.success && result.data.commandName === TaskCommandName.ResumeTask) {
					expect(result.data.commandName).toBe("ResumeTask")
					expect(result.data.data).toBe("non-existent-task-id")
				}
			})
		})
	})

	describe("taskCommandSchema", () => {
		it("preserves legacy CancelTask commands without a target", () => {
			const command = { commandName: TaskCommandName.CancelTask }

			expect(taskCommandSchema.parse(command)).toEqual(command)
		})

		it("preserves an explicit CancelTask target", () => {
			const command = {
				commandName: TaskCommandName.CancelTask,
				data: { taskId: "background-root" },
			}

			expect(taskCommandSchema.parse(command)).toEqual(command)
		})

		it.each([null, "background-root", {}, { taskId: "" }, { taskId: 123 }])(
			"rejects malformed explicit CancelTask data %j instead of losing its target",
			(data) => {
				expect(taskCommandSchema.safeParse({ commandName: TaskCommandName.CancelTask, data }).success).toBe(
					false,
				)
			},
		)

		it("should validate ResumeTask command with taskId", () => {
			const resumeTaskCommand = {
				commandName: TaskCommandName.ResumeTask,
				data: "task-123",
			}

			const result = taskCommandSchema.safeParse(resumeTaskCommand)
			expect(result.success).toBe(true)

			if (result.success && result.data.commandName === TaskCommandName.ResumeTask) {
				expect(result.data.commandName).toBe("ResumeTask")
				expect(result.data.data).toBe("task-123")
			}
		})

		it("should reject ResumeTask command with invalid data", () => {
			const invalidCommand = {
				commandName: TaskCommandName.ResumeTask,
				data: 123, // Should be string
			}

			const result = taskCommandSchema.safeParse(invalidCommand)
			expect(result.success).toBe(false)
		})

		it("should reject ResumeTask command without data", () => {
			const invalidCommand = {
				commandName: TaskCommandName.ResumeTask,
				// Missing data field
			}

			const result = taskCommandSchema.safeParse(invalidCommand)
			expect(result.success).toBe(false)
		})

		it("should validate DeleteQueuedMessage command with messageId", () => {
			const command = {
				commandName: TaskCommandName.DeleteQueuedMessage,
				data: "msg-abc-123",
			}

			const result = taskCommandSchema.safeParse(command)
			expect(result.success).toBe(true)

			if (result.success && result.data.commandName === TaskCommandName.DeleteQueuedMessage) {
				expect(result.data.commandName).toBe("DeleteQueuedMessage")
				expect(result.data.data).toBe("msg-abc-123")
			}
		})

		it("should reject DeleteQueuedMessage command with invalid data", () => {
			const invalidCommand = {
				commandName: TaskCommandName.DeleteQueuedMessage,
				data: 123, // Should be string
			}

			const result = taskCommandSchema.safeParse(invalidCommand)
			expect(result.success).toBe(false)
		})

		it("should reject DeleteQueuedMessage command without data", () => {
			const invalidCommand = {
				commandName: TaskCommandName.DeleteQueuedMessage,
				// Missing data field
			}

			const result = taskCommandSchema.safeParse(invalidCommand)
			expect(result.success).toBe(false)
		})
	})
})
