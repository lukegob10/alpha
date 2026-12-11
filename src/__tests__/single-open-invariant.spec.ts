// pnpm --dir src test __tests__/single-open-invariant.spec.ts

import { describe, it, expect, vi, beforeEach } from "vitest"
import { AlphaProvider } from "../core/webview/AlphaProvider"
import { TaskSessionRegistry } from "../core/webview/TaskSessionRegistry"
import { API } from "../extension/api"
import * as ProfileValidatorMod from "../shared/ProfileValidator"
import type { Task } from "../core/task/Task"

// Mock Task class used by AlphaProvider to avoid heavy startup
vi.mock("../core/task/Task", () => {
	class TaskStub {
		public taskId: string
		public instanceId = "inst"
		public parentTask?: any
		public apiConfiguration: any
		public rootTask?: any
		constructor(opts: any) {
			this.taskId = opts.historyItem?.id ?? opts.taskId ?? `task-${Math.random().toString(36).slice(2, 8)}`
			this.parentTask = opts.parentTask
			this.apiConfiguration = opts.apiConfiguration ?? { apiProvider: "vertex" }
			opts.onCreated?.(this)
		}
		start() {}
		on() {}
		off() {}
		emit() {}
	}
	return { Task: TaskStub }
})

describe("Task creation and navigation ownership", () => {
	beforeEach(() => {
		vi.restoreAllMocks()
	})

	const serializedTaskCreation = (maxLiveTasks = 3) => {
		const taskSessions = new TaskSessionRegistry(maxLiveTasks)
		taskSessions.register({ taskId: "existing-1" } as Task)
		return {
			taskSessions,
			taskCreationQueue: Promise.resolve(),
			createTaskUnderCreationLock: Reflect.get(AlphaProvider.prototype, "createTaskUnderCreationLock"),
			assertTaskAdmissionOpen: Reflect.get(AlphaProvider.prototype, "assertTaskAdmissionOpen"),
			resolveTaskProfile: Reflect.get(AlphaProvider.prototype, "resolveTaskProfile"),
			assertProviderProfileAvailable: Reflect.get(AlphaProvider.prototype, "assertProviderProfileAvailable"),
			getProviderSettingsForProfileName: Reflect.get(
				AlphaProvider.prototype,
				"getProviderSettingsForProfileName",
			),
			removeTaskFromStack: vi.fn(async () => {
				const task = taskSessions.getActiveTask()
				if (task) taskSessions.unregister(task.taskId, task)
			}),
			addTaskToStack: vi.fn(async (task: Task, options: { focus?: boolean } = {}) => {
				taskSessions.register(task, options)
			}),
		}
	}
	const providerSettingsManager = () => {
		const getProfile = vi.fn(async (_options?: { name: string }) => ({
			id: "default-profile",
			name: "default",
			apiProvider: "vertex",
			consecutiveMistakeLimit: 0,
		}))
		return {
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
			listConfig: vi.fn(async () => [{ id: "default-profile", name: "default", apiProvider: "vertex" }]),
			getProfile,
			getAvailableProfile: vi.fn(async (name: string) => getProfile({ name })),
		}
	}

	it("explicit replacement closes the selected task before opening its replacement", async () => {
		// Allow profile
		vi.spyOn(ProfileValidatorMod.ProfileValidator, "isProfileAllowed").mockReturnValue(true)

		const creation = serializedTaskCreation(1)
		const { removeTaskFromStack, addTaskToStack } = creation

		const provider = {
			...creation,
			// Simulate an existing task present in stack
			taskStack: [{ taskId: "existing-1" }],
			setValues: vi.fn(),
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: "vertex", consecutiveMistakeLimit: 0 },
				organizationAllowList: "*",
				enableCheckpoints: true,
				checkpointTimeout: 60,
			}),
			getProviderSettingsSnapshot: vi.fn(() => ({ apiProvider: "vertex", consecutiveMistakeLimit: 0 })),
			removeTaskFromStack,
			updateGlobalState: vi.fn().mockResolvedValue(undefined),
			addTaskToStack,
			postTaskStateToWebview: vi.fn().mockResolvedValue(undefined),
			postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
			setProviderProfile: vi.fn(),
			log: vi.fn(),
			getStateToPostToWebview: vi.fn(),
			providerSettingsManager: providerSettingsManager(),
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			taskCreationCallback: vi.fn(),
			contextProxy: {
				extensionUri: {},
				getValues: vi.fn(() => ({
					enableCheckpoints: true,
					checkpointTimeout: 60,
					experiments: {},
				})),
				setValue: vi.fn(),
				getValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
		} as unknown as AlphaProvider

		await (AlphaProvider.prototype as any).createTask.call(provider, "New task", undefined, undefined, {
			preserveExisting: false,
		})

		expect(removeTaskFromStack).toHaveBeenCalledTimes(1)
		expect(addTaskToStack).toHaveBeenCalledTimes(1)
	})

	it.each([undefined, true])(
		"root creation preserves existing live tasks with preserveExisting=%s",
		async (preserveExisting) => {
			vi.spyOn(ProfileValidatorMod.ProfileValidator, "isProfileAllowed").mockReturnValue(true)

			const creation = serializedTaskCreation()
			const { removeTaskFromStack, addTaskToStack } = creation

			const provider = {
				...creation,
				taskStack: [{ taskId: "existing-1" }],
				finalizeActiveCompletionCandidate: vi.fn().mockResolvedValue(undefined),
				setValues: vi.fn(),
				getState: vi.fn().mockResolvedValue({
					apiConfiguration: { apiProvider: "vertex", consecutiveMistakeLimit: 0 },
					organizationAllowList: "*",
					enableCheckpoints: true,
					checkpointTimeout: 60,
				}),
				getProviderSettingsSnapshot: vi.fn(() => ({ apiProvider: "vertex", consecutiveMistakeLimit: 0 })),
				removeTaskFromStack,
				updateGlobalState: vi.fn().mockResolvedValue(undefined),
				addTaskToStack,
				postTaskStateToWebview: vi.fn().mockResolvedValue(undefined),
				postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
				setProviderProfile: vi.fn(),
				log: vi.fn(),
				providerSettingsManager: providerSettingsManager(),
				customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
				taskCreationCallback: vi.fn(),
				contextProxy: {
					extensionUri: {},
					getValues: vi.fn(() => ({
						enableCheckpoints: true,
						checkpointTimeout: 60,
						experiments: {},
					})),
					setValue: vi.fn(),
					getValue: vi.fn(),
					setProviderSettings: vi.fn(),
					getProviderSettings: vi.fn(() => ({})),
				},
			} as unknown as AlphaProvider

			await (AlphaProvider.prototype as any).createTask.call(provider, "New task", undefined, undefined, {
				preserveExisting,
			})

			expect(removeTaskFromStack).not.toHaveBeenCalled()
			expect(addTaskToStack).toHaveBeenCalledTimes(1)
		},
	)

	it("Extension multi-session create: blocks when live task cap is reached", async () => {
		vi.spyOn(ProfileValidatorMod.ProfileValidator, "isProfileAllowed").mockReturnValue(true)
		const creation = serializedTaskCreation(1)
		const { addTaskToStack } = creation

		const provider = {
			...creation,
			taskStack: [{ taskId: "existing-1" }],
			finalizeActiveCompletionCandidate: vi.fn().mockResolvedValue(undefined),
			setValues: vi.fn(),
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: "vertex", consecutiveMistakeLimit: 0 },
				organizationAllowList: "*",
				enableCheckpoints: true,
				checkpointTimeout: 60,
			}),
			getProviderSettingsSnapshot: vi.fn(() => ({ apiProvider: "vertex", consecutiveMistakeLimit: 0 })),
			removeTaskFromStack: vi.fn(),
			addTaskToStack,
			setProviderProfile: vi.fn(),
			log: vi.fn(),
			providerSettingsManager: providerSettingsManager(),
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			taskCreationCallback: vi.fn(),
			contextProxy: {
				extensionUri: {},
				getValues: vi.fn(() => ({
					enableCheckpoints: true,
					checkpointTimeout: 60,
					experiments: {},
				})),
				setValue: vi.fn(),
				getValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
		} as unknown as AlphaProvider

		await expect(
			(AlphaProvider.prototype as any).createTask.call(provider, "New task", undefined, undefined, {
				preserveExisting: true,
			}),
		).rejects.toThrow("Maximum live task limit reached")
		expect(addTaskToStack).not.toHaveBeenCalled()
	})

	it("Extension blank task intent: backgrounds current task and resets chat UI", async () => {
		const activeTask = { taskId: "existing-1", emit: vi.fn() }
		const clearFocus = vi.fn()
		const resetNewTaskDraftMode = vi.fn()
		const postTaskStateToWebview = vi.fn().mockResolvedValue(undefined)
		const postStateToWebview = vi.fn(() => new Promise<void>(() => {}))
		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)

		const provider = {
			taskNavigationGeneration: 0,
			setCurrentView: Reflect.get(AlphaProvider.prototype, "setCurrentView"),
			getActiveTask: vi.fn(() => activeTask),
			finalizeActiveCompletionCandidate: vi.fn().mockResolvedValue(undefined),
			taskSessions: { clearFocus },
			resetNewTaskDraftMode,
			postTaskStateToWebview,
			postStateToWebview,
			postMessageToWebview,
			log: vi.fn(),
		} as unknown as AlphaProvider

		await (AlphaProvider.prototype as any).startBlankTask.call(provider)

		expect(provider).toMatchObject({ currentView: { type: "newTaskDraft", draftId: expect.any(String) } })
		expect(clearFocus).toHaveBeenCalledTimes(1)
		expect(resetNewTaskDraftMode).toHaveBeenCalledTimes(1)
		expect(activeTask.emit).toHaveBeenCalledWith("taskUnfocused")
		expect(postTaskStateToWebview).toHaveBeenCalledWith({ clearManagedAgentTree: true })
		expect(postStateToWebview).toHaveBeenCalledTimes(1)
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "chatButtonClicked",
			values: { force: true },
		})
		expect(postMessageToWebview).toHaveBeenCalledWith({ type: "invoke", invoke: "newChat" })
	})

	it("History delete releases a background live task slot", async () => {
		const removeTaskFromStack = vi.fn().mockResolvedValue(undefined)
		const deleteFromHistory = vi.fn().mockResolvedValue(undefined)
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)

		const provider = Object.assign(Object.create(AlphaProvider.prototype), {
			taskSessions: new TaskSessionRegistry(),
			getLiveTask: vi.fn((taskId: string) => (taskId === "background-1" ? { taskId } : undefined)),
			removeTaskFromStack,
			taskHistoryStore: { delete: deleteFromHistory },
			purgeDeletedAgentControlRoots: vi.fn().mockResolvedValue(undefined),
			postStateToWebview,
		}) as AlphaProvider

		await provider.deleteTaskFromState("background-1")

		expect(removeTaskFromStack).toHaveBeenCalledWith({ taskId: "background-1" })
		expect(deleteFromHistory).toHaveBeenCalledWith("background-1")
		expect(postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("direct history restoration without preservation replaces the selected task", async () => {
		const removeTaskFromStack = vi.fn().mockResolvedValue(undefined)
		const addTaskToStack = vi.fn().mockResolvedValue(undefined)
		const updateGlobalState = vi.fn().mockResolvedValue(undefined)

		const provider = {
			taskCreationCallback: vi.fn(),
			setCurrentView: Reflect.get(AlphaProvider.prototype, "setCurrentView"),
			assertProviderProfileAvailable: Reflect.get(AlphaProvider.prototype, "assertProviderProfileAvailable"),
			getProviderSettingsForProfileName: Reflect.get(
				AlphaProvider.prototype,
				"getProviderSettingsForProfileName",
			),
			createTaskWithHistoryItemUnderOwnership: (AlphaProvider.prototype as any)
				.createTaskWithHistoryItemUnderOwnership,
			getTaskOwner: (AlphaProvider.prototype as any).getTaskOwner,
			taskSessions: new TaskSessionRegistry(),
			getCurrentTask: vi.fn(() => undefined), // ensure not rehydrating
			getLiveTask: AlphaProvider.prototype.getLiveTask,
			removeTaskFromStack,
			addTaskToStack,
			updateGlobalState,
			log: vi.fn(),
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			providerSettingsManager: providerSettingsManager(),
			agentControlStore: {
				retryPendingMailboxClaimSettlements: vi.fn().mockResolvedValue(undefined),
			},
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: "vertex", consecutiveMistakeLimit: 0 },
				enableCheckpoints: true,
				checkpointTimeout: 60,
				experiments: {},
			}),
			getProviderSettingsSnapshot: vi.fn(() => ({ apiProvider: "vertex", consecutiveMistakeLimit: 0 })),
			// Methods used by createTaskWithHistoryItem for pending edit cleanup
			getPendingEditOperation: vi.fn().mockReturnValue(undefined),
			clearPendingEditOperation: vi.fn(),
			context: { extension: { packageJSON: {} }, globalStorageUri: { fsPath: "/tmp" } },
			contextProxy: {
				extensionUri: {},
				getValues: vi.fn(() => ({
					currentApiConfigName: "default",
					enableCheckpoints: true,
					checkpointTimeout: 60,
					experiments: {},
				})),
				getValue: vi.fn(),
				setValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
			postTaskStateToWebview: vi.fn(),
			postStateToWebview: vi.fn(),
			scheduleVisibleTranscript: vi.fn(),
		} as unknown as AlphaProvider

		const historyItem = {
			id: "hist-1",
			number: 1,
			ts: Date.now(),
			task: "Task",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			workspace: "/tmp",
		}

		const task = await (AlphaProvider.prototype as any).createTaskWithHistoryItem.call(provider, historyItem)
		expect(task).toBeTruthy()
		expect(provider).toMatchObject({ currentView: { type: "task", taskId: historyItem.id } })
		expect(removeTaskFromStack).toHaveBeenCalledTimes(1)
		expect(addTaskToStack).toHaveBeenCalledTimes(1)
		expect(provider.getLiveTask(historyItem.id)).toBe(task)
	})

	it("IPC task creation preserves the selected task and forwards runtime configuration", async () => {
		const removeTaskFromStack = vi.fn().mockResolvedValue(undefined)
		const createTask = vi.fn().mockResolvedValue({ taskId: "ipc-1" })
		const provider = {
			context: {} as any,
			removeTaskFromStack,
			postStateToWebview: vi.fn(),
			postMessageToWebview: vi.fn(),
			createTask,
			getValues: vi.fn(() => ({})),
			providerSettingsManager: { saveConfig: vi.fn() },
			on: vi.fn((ev: any, cb: any) => {
				if (ev === "taskCreated") {
					// no-op for this test
				}
				return provider
			}),
		} as unknown as AlphaProvider

		const output = { appendLine: vi.fn() } as any
		const api = new API(output, provider, undefined, false)
		const configuration = {
			apiProvider: "fake-ai" as const,
			fakeAi: { id: "runtime-provider", createMessage: vi.fn() },
		}

		const taskId = await api.startNewTask({
			configuration,
			text: "hello",
			images: undefined,
			newTab: false,
		})

		expect(taskId).toBe("ipc-1")
		expect(removeTaskFromStack).not.toHaveBeenCalled()
		expect(createTask).toHaveBeenCalledWith(
			"hello",
			undefined,
			undefined,
			expect.objectContaining({ apiConfiguration: configuration, preserveExisting: true }),
			configuration,
		)
	})

	it("keeps runtime task capacity synchronized with programmatic settings writes", async () => {
		const setValues = vi.fn().mockResolvedValue(undefined)
		const setMaxLiveTasks = vi.fn()
		const provider = {
			contextProxy: { setValues },
			taskSessions: { setMaxLiveTasks },
			setMaxConcurrentTasks: AlphaProvider.prototype.setMaxConcurrentTasks,
		}

		await (AlphaProvider.prototype as any).setValues.call(provider, { maxConcurrentTasks: 6 })

		expect(setValues).toHaveBeenCalledWith({ maxConcurrentTasks: 6 })
		expect(setMaxLiveTasks).toHaveBeenCalledWith(6)
	})
})
