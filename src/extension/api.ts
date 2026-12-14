import { assertSupportedApiProvider } from "../shared/api"
import { EventEmitter } from "events"
import * as path from "path"
import * as os from "os"

import * as vscode from "vscode"

import {
	type AlphaCodeAPI,
	type AlphaCodeSettings,
	type AlphaCodeEvents,
	type ModelProbeResult,
	type ProviderSettings,
	type ProviderSettingsEntry,
	type TaskEvent,
	type TaskCommand,
	AlphaCodeEventName,
	assertPrimaryMode,
	TaskCommandName,
	isSecretStateKey,
	IpcOrigin,
	IpcMessageType,
	vertexModels,
	vscodeLlmModels,
} from "@alpha-code/types"
import { IpcServer } from "@alpha-code/ipc"

import { Package } from "../shared/package"
import { AlphaProvider } from "../core/webview/AlphaProvider"
import { openAlphaInNewTab } from "../activate/registerCommands"
import { getSkillCommands } from "../services/skills/skillInvocation"
import { defaultModeSlug } from "../shared/modes"
import { probeModel } from "../api/probeModel"
import { ProviderProfileSaveError } from "../core/config/ProviderSettingsManager"
import { prepareUserMessageImages } from "../core/mentions/prepareUserMessageImages"
import { textHasImageMention } from "../core/mentions/resolveImageMentions"
import { getWorkspacePath } from "../utils/path"
import { readExecutionIdentity } from "./executionIdentity"

export class API extends EventEmitter<AlphaCodeEvents> implements AlphaCodeAPI {
	private readonly outputChannel: vscode.OutputChannel
	private readonly sidebarProvider: AlphaProvider
	private readonly context: vscode.ExtensionContext
	private readonly ipc?: IpcServer
	private readonly log: (...args: unknown[]) => void
	private readonly observedProviders = new WeakSet<AlphaProvider>()
	private readonly modelProbeLifetime = new AbortController()
	private readonly modelProbes = new Set<Promise<ModelProbeResult>>()
	private nextNavigation = 0
	private sidebarNavigation = 0
	private selectedNavigation = 0
	private apiEditor?: WeakRef<AlphaProvider>

	constructor(
		outputChannel: vscode.OutputChannel,
		provider: AlphaProvider,
		socketPath?: string,
		enableLogging = false,
	) {
		super()

		this.outputChannel = outputChannel
		this.sidebarProvider = provider
		this.context = provider.context

		if (enableLogging) {
			this.log = (...args: unknown[]) => {
				this.outputChannelLog(...args)
				console.log(args)
			}
		} else {
			this.log = () => {}
		}

		this.registerListeners(this.sidebarProvider)

		if (socketPath) {
			const identity = readExecutionIdentity(this.context.extensionPath, vscode.version)
			void identity.catch(() => undefined)
			const ipc = (this.ipc = new IpcServer(socketPath, this.log, () => identity, {
				capabilities: { targetedTaskCancellation: true, presentationModelCallOptOut: true },
			}))
			this.context.subscriptions.push(ipc)

			ipc.listen()
			this.log(`[API] ipc server started: socketPath=${socketPath}, pid=${process.pid}, ppid=${process.ppid}`)

			const handleTaskCommand = async (clientId: string, command: TaskCommand) => {
				const sendResponse = (eventName: AlphaCodeEventName, payload: unknown[]) => {
					ipc.send(clientId, {
						type: IpcMessageType.TaskEvent,
						origin: IpcOrigin.Server,
						data: { eventName, payload } as TaskEvent,
					})
				}

				switch (command.commandName) {
					case TaskCommandName.StartNewTask:
						this.log("[API] StartNewTask")
						await this.startNewTask(command.data)
						break
					case TaskCommandName.CancelTask:
						this.log(`[API] CancelTask`)
						if (command.data !== undefined) {
							await this.sidebarProvider.cancelTask(command.data.taskId)
						} else {
							await this.cancelCurrentTask()
						}
						break
					case TaskCommandName.CloseTask:
						this.log("[API] CloseTask")
						// The native command reports whether all requested saves completed.
						if (
							(await vscode.commands.executeCommand<boolean>("workbench.action.files.saveFiles")) !== true
						) {
							throw new Error("Could not save files before closing the task window")
						}
						await vscode.commands.executeCommand("workbench.action.closeWindow")
						break
					case TaskCommandName.ResumeTask:
						this.log("[API] ResumeTask")
						await this.resumeTask(command.data)
						break
					case TaskCommandName.SendMessage:
						this.log("[API] SendMessage")
						await this.sendMessage(command.data.text, command.data.images)
						break
					case TaskCommandName.GetCommands:
						try {
							const task = this.sidebarProvider.getCurrentTask()
							const mode = task
								? await task.getTaskMode()
								: ((await this.sidebarProvider.getState()).mode ?? defaultModeSlug)
							const skillsManager = task
								? await this.sidebarProvider.getSkillsManager(task)
								: this.sidebarProvider.getSkillsManager()
							const commands = getSkillCommands(skillsManager?.getSkillsForMode(mode) ?? [])

							sendResponse(AlphaCodeEventName.CommandsResponse, [
								commands.map((cmd) => ({
									name: cmd.name,
									source: cmd.source,
									filePath: cmd.filePath,
									description: cmd.description,
									argumentHint: cmd.argumentHint,
								})),
							])
						} catch (error) {
							sendResponse(AlphaCodeEventName.CommandsResponse, [[]])
						}

						break
					case TaskCommandName.GetModes:
						try {
							const modes = await this.sidebarProvider.getModes()
							sendResponse(AlphaCodeEventName.ModesResponse, [modes])
						} catch (error) {
							sendResponse(AlphaCodeEventName.ModesResponse, [[]])
						}

						break
					case TaskCommandName.GetModels:
						try {
							const { apiConfiguration } = await this.sidebarProvider.getState()
							const models =
								apiConfiguration.apiProvider === "vertex"
									? vertexModels
									: apiConfiguration.apiProvider === "vscode-lm"
										? vscodeLlmModels
										: {}

							sendResponse(AlphaCodeEventName.ModelsResponse, [models])
						} catch (error) {
							sendResponse(AlphaCodeEventName.ModelsResponse, [{}])
						}

						break
					case TaskCommandName.DeleteQueuedMessage:
						this.log("[API] DeleteQueuedMessage")
						await this.deleteQueuedMessage(command.data)
						break
				}
			}

			ipc.on(IpcMessageType.TaskCommand, (clientId, command) => {
				void handleTaskCommand(clientId, command).catch(() => {
					// Command failures can include prompts and tool output in their error messages.
					this.log(`[API] ${command.commandName} failed`)
				})
			})
		}
	}

	public override emit<K extends keyof AlphaCodeEvents>(
		eventName: K,
		...args: K extends keyof AlphaCodeEvents ? AlphaCodeEvents[K] : never
	) {
		this.broadcastEvent(eventName, args)
		return super.emit(eventName, ...args)
	}

	private broadcastEvent<K extends keyof AlphaCodeEvents>(eventName: K, args: AlphaCodeEvents[K]) {
		this.ipc?.broadcast({
			type: IpcMessageType.TaskEvent,
			origin: IpcOrigin.Server,
			data: { eventName, payload: args } as TaskEvent,
		})
	}

	private publishTaskEvent<K extends keyof AlphaCodeEvents>(eventName: K, ...args: AlphaCodeEvents[K]) {
		this.broadcastEvent(eventName, args)
		const reportFailure = () => this.outputChannel.appendLine(`[API] Task observer failed for ${eventName}`)
		for (const listener of this.rawListeners(eventName)) {
			try {
				const result = Reflect.apply(listener, this, args) as PromiseLike<unknown> | undefined
				if (typeof result?.then === "function") void Promise.resolve(result).catch(reportFailure)
			} catch {
				reportFailure()
			}
		}
	}

	public async startNewTask({
		configuration,
		text,
		images: inputImages,
		newTab,
		presentationModelCalls,
	}: {
		configuration?: AlphaCodeSettings
		text?: string
		images?: string[]
		newTab?: boolean
		presentationModelCalls?: false
	}) {
		if (presentationModelCalls !== undefined && presentationModelCalls !== false) {
			throw new Error("presentationModelCalls only supports false")
		}
		if (text !== undefined && typeof text !== "string") {
			throw new TypeError("Task text must be a string")
		}
		if (inputImages !== undefined && !Array.isArray(inputImages)) {
			throw new TypeError("Task images must be an array of base64 image data URIs")
		}
		const images = inputImages && [...inputImages]
		if (
			images?.some(
				(image) => typeof image !== "string" || !/^data:image\/[^;,\s]+(?:;[^,]*)?;base64,.+/is.test(image),
			)
		) {
			throw new TypeError("Task images must be base64 image data URIs")
		}
		if (configuration?.mode !== undefined) assertPrimaryMode(configuration.mode)

		const navigation = ++this.nextNavigation
		// Host focus and profile lookup can both outlive the originating editor's selection.
		const workspacePath = getWorkspacePath(path.join(os.homedir(), "Desktop"))
		assertSupportedApiProvider(configuration?.apiProvider)
		const { apiConfiguration, taskApiConfigName } =
			configuration?.apiProvider !== undefined && !configuration.currentApiConfigName
				? { apiConfiguration: configuration, taskApiConfigName: undefined }
				: await this.sidebarProvider.resolveApiTaskConfiguration(configuration)
		assertSupportedApiProvider(apiConfiguration.apiProvider)
		let provider: AlphaProvider
		const canFocusSidebar = () => navigation >= this.sidebarNavigation && navigation >= this.selectedNavigation

		if (newTab) {
			provider = await openAlphaInNewTab({
				context: this.context,
				outputChannel: this.outputChannel,
				scheduledTaskService: this.sidebarProvider.getScheduledTaskService(),
				observeEditor: (editor) => this.registerListeners(editor),
			})
		} else {
			if (canFocusSidebar()) await vscode.commands.executeCommand(`${Package.name}.SidebarProvider.focus`)
			if (canFocusSidebar()) this.sidebarNavigation = navigation
			provider = this.sidebarProvider
		}

		const options: Parameters<AlphaProvider["createTask"]>[3] = {
			preserveExisting: true,
			// A superseded start still owns its task, but loses the right to select the sidebar.
			...(!newTab && (canFocusSidebar() ? { shouldFocus: canFocusSidebar } : { background: true })),
			consecutiveMistakeLimit: Number.MAX_SAFE_INTEGER,
			workspacePath,
			apiConfiguration,
			...(taskApiConfigName === undefined ? {} : { taskApiConfigName }),
			...(presentationModelCalls === false ? { presentationModelCalls } : {}),
		}

		let task: Awaited<ReturnType<AlphaProvider["createTask"]>>
		try {
			task = await provider.createTask(text, images, undefined, options, configuration)
			if (!task) throw new Error("Failed to create task due to policy restrictions")
		} catch (error) {
			if (newTab) {
				await provider
					.dispose()
					.catch(() => this.outputChannel.appendLine("Failed to dispose editor chat provider"))
			}
			throw error
		}
		if (newTab || canFocusSidebar()) {
			this.selectTaskView(navigation, newTab ? provider : undefined)
			await provider.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
		}
		return task.taskId
	}

	public async resumeTask(taskId: string): Promise<void> {
		const navigation = ++this.nextNavigation
		await vscode.commands.executeCommand(`${Package.name}.SidebarProvider.focus`)
		const timeoutMs = 5_000
		if (!(await this.sidebarProvider.waitForWebviewLaunch(timeoutMs))) {
			this.log(`[API#waitForWebviewLaunch] webview did not launch within ${timeoutMs}ms`)
		}

		// showTaskWithId assigns its own generation on entry. A delayed focus must
		// not turn an older API request into the provider's newest navigation.
		if (navigation < this.sidebarNavigation || navigation < this.selectedNavigation) {
			throw new Error("The requested task is no longer selected")
		}
		this.sidebarNavigation = navigation
		const opened = await this.sidebarProvider.showTaskWithId(taskId)
		if (!opened || this.sidebarProvider.getCurrentTask()?.taskId !== taskId) {
			throw new Error("The requested task is no longer selected")
		}
		this.selectTaskView(navigation)

		if (!this.sidebarProvider.viewLaunched) {
			this.log(
				`[API#resumeTask] webview not launched after resume for task ${taskId}; continuing in headless mode`,
			)
		}
	}

	public async isTaskInHistory(taskId: string): Promise<boolean> {
		return this.sidebarProvider.isTaskInHistory(taskId)
	}

	private selectTaskView(navigation: number, editor?: AlphaProvider): void {
		// An older successful open can finish after the API has selected a newer view.
		if (navigation < this.selectedNavigation) return
		this.selectedNavigation = navigation
		this.apiEditor = editor ? new WeakRef(editor) : undefined
	}

	private getCurrentTaskProvider(): AlphaProvider | undefined {
		const provider = this.apiEditor ? this.apiEditor.deref() : this.sidebarProvider
		return provider?.isDisposed ? undefined : provider
	}

	public getCurrentTaskStack() {
		const provider = this.getCurrentTaskProvider()
		if (!provider) return []
		const stack = provider.getCurrentTaskStack()
		const currentTask = provider.getCurrentTask()
		return currentTask && !stack.includes(currentTask.taskId) ? [...stack, currentTask.taskId] : stack
	}

	public async clearCurrentTask(_lastMessage?: string) {
		const provider = this.getCurrentTaskProvider()
		const task = provider?.getCurrentTask()
		if (!provider || !task) return
		await provider.removeTaskFromStack({ taskId: task.taskId, expectedTask: task })
		await provider.postStateToWebview()
	}

	public async cancelCurrentTask() {
		const provider = this.getCurrentTaskProvider()
		const task = provider?.getCurrentTask()
		if (provider && task) await provider.cancelTask(task.taskId)
	}

	public async sendMessage(text?: string, images?: string[]) {
		const provider = this.getCurrentTaskProvider()
		const currentTask = provider?.getCurrentTask()

		// Runtime admission owns delivery even while the webview is editing or
		// hydrating another chat. A posted UI invoke is only a transport receipt.
		if (provider && currentTask) {
			if (images?.length || textHasImageMention(text ?? "")) {
				const prepared = await prepareUserMessageImages(
					{ text, images, task: currentTask, signal: currentTask.getTaskLifetimeCancellationSignal() },
					() => provider.getState(),
				)
				if (provider.isDisposed || provider.getLiveTask(currentTask.taskId) !== currentTask) {
					throw new Error("The task is no longer available to receive the message")
				}
				text = prepared.text
				images = prepared.images
			}
			await currentTask.submitUserMessage(text ?? "", images)
			return
		}
		if (!provider?.viewLaunched) {
			throw new Error("Cannot send a message without a current task or an open chat view")
		}

		await provider.sendMessageToDraft(text, images)
	}

	public async deleteQueuedMessage(messageId: string) {
		const currentTask = this.getCurrentTaskProvider()?.getCurrentTask()

		if (!currentTask) {
			this.log("[API#deleteQueuedMessage] no current task")
			return
		}

		await currentTask.messageQueueService.removeMessageDurably(messageId)
	}

	public async pressPrimaryButton() {
		await this.pressChatButton("primaryButtonClick")
	}

	public async pressSecondaryButton() {
		await this.pressChatButton("secondaryButtonClick")
	}

	private async pressChatButton(invoke: "primaryButtonClick" | "secondaryButtonClick") {
		const provider = this.getCurrentTaskProvider()
		const target = provider?.captureNativeChatInputTarget()
		if (!provider || target?.kind !== "task") return
		await provider.postMessageToWebview({ type: "invoke", invoke, nativeChatInputTarget: target })
	}

	public isReady() {
		return this.getCurrentTaskProvider()?.viewLaunched ?? false
	}

	/** @internal Called when a view starts owning tasks, before any restore. */
	public registerListeners(provider: AlphaProvider) {
		if (this.observedProviders.has(provider)) return
		this.observedProviders.add(provider)
		provider.on(AlphaCodeEventName.TaskCompleted, (...completion) => {
			this.publishTaskEvent(AlphaCodeEventName.TaskCompleted, ...completion)
		})
		provider.on(AlphaCodeEventName.TaskDelegated, (parentTaskId, childTaskId) => {
			this.publishTaskEvent(AlphaCodeEventName.TaskDelegated, parentTaskId, childTaskId)
		})
		provider.on(AlphaCodeEventName.TaskDelegationCompleted, (parentTaskId, childTaskId, summary) => {
			this.publishTaskEvent(AlphaCodeEventName.TaskDelegationCompleted, parentTaskId, childTaskId, summary)
		})
		provider.on(AlphaCodeEventName.TaskDelegationResumed, (parentTaskId, childTaskId) => {
			this.publishTaskEvent(AlphaCodeEventName.TaskDelegationResumed, parentTaskId, childTaskId)
		})
		provider.on(AlphaCodeEventName.TaskUserMessage, (taskId) => {
			this.publishTaskEvent(AlphaCodeEventName.TaskUserMessage, taskId)
		})
		provider.on(AlphaCodeEventName.ModeChanged, (mode) => {
			this.publishTaskEvent(AlphaCodeEventName.ModeChanged, mode)
		})
		provider.on(AlphaCodeEventName.ProviderProfileChanged, ({ name, provider }) => {
			if (provider) this.publishTaskEvent(AlphaCodeEventName.ProviderProfileChanged, { name, provider })
		})
		provider.on(AlphaCodeEventName.TaskCreated, (task) => {
			// Task Lifecycle

			task.on(AlphaCodeEventName.TaskStarted, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskStarted, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskAborted, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskAborted, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskFocused, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskFocused, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskUnfocused, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskUnfocused, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskActive, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskActive, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskInteractive, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskInteractive, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskResumable, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskResumable, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskIdle, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskIdle, task.taskId)
			})

			// Subtask Lifecycle

			task.on(AlphaCodeEventName.TaskPaused, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskPaused, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskUnpaused, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskUnpaused, task.taskId)
			})

			task.on(AlphaCodeEventName.TaskSpawned, (childTaskId) => {
				this.publishTaskEvent(AlphaCodeEventName.TaskSpawned, task.taskId, childTaskId)
			})

			// Task Execution

			task.on(AlphaCodeEventName.Message, (message) => {
				this.publishTaskEvent(AlphaCodeEventName.Message, { taskId: task.taskId, ...message })
			})

			task.on(AlphaCodeEventName.TaskModeSwitched, (taskId, mode) => {
				this.publishTaskEvent(AlphaCodeEventName.TaskModeSwitched, taskId, mode)
			})

			task.on(AlphaCodeEventName.TaskAskResponded, () => {
				this.publishTaskEvent(AlphaCodeEventName.TaskAskResponded, task.taskId)
			})

			task.on(AlphaCodeEventName.QueuedMessagesUpdated, (taskId, messages) => {
				this.publishTaskEvent(AlphaCodeEventName.QueuedMessagesUpdated, taskId, messages)
			})

			// Task Analytics

			task.on(AlphaCodeEventName.TaskToolFailed, (taskId, tool, error) => {
				this.publishTaskEvent(AlphaCodeEventName.TaskToolFailed, taskId, tool, error)
			})

			task.on(AlphaCodeEventName.TaskTokenUsageUpdated, (_, tokenUsage, toolUsage) => {
				this.publishTaskEvent(AlphaCodeEventName.TaskTokenUsageUpdated, task.taskId, tokenUsage, toolUsage)
			})

			// Let's go!

			this.publishTaskEvent(AlphaCodeEventName.TaskCreated, task.taskId)
		})
	}

	// Logging

	private outputChannelLog(...args: unknown[]) {
		for (const arg of args) {
			if (arg === null) {
				this.outputChannel.appendLine("null")
			} else if (arg === undefined) {
				this.outputChannel.appendLine("undefined")
			} else if (typeof arg === "string") {
				this.outputChannel.appendLine(arg)
			} else if (arg instanceof Error) {
				this.outputChannel.appendLine(`Error: ${arg.message}\n${arg.stack || ""}`)
			} else {
				try {
					this.outputChannel.appendLine(
						JSON.stringify(
							arg,
							(key, value) => {
								if (typeof value === "bigint") return `BigInt(${value})`
								if (typeof value === "function") return `Function: ${value.name || "anonymous"}`
								if (typeof value === "symbol") return value.toString()
								return value
							},
							2,
						),
					)
				} catch (error) {
					this.outputChannel.appendLine(`[Non-serializable object: ${Object.prototype.toString.call(arg)}]`)
				}
			}
		}
	}

	// Global Settings Management

	public getConfiguration(): AlphaCodeSettings {
		// Arbitrary custom headers can carry credentials and are stored in SecretStorage.
		return Object.fromEntries(
			Object.entries(this.sidebarProvider.getValues()).filter(
				([key]) => key !== "openAiHeaders" && !isSecretStateKey(key),
			),
		)
	}

	public async setConfiguration(values: AlphaCodeSettings) {
		await this.sidebarProvider.setConfiguration(values)
	}

	public probeModel(signal?: AbortSignal): Promise<ModelProbeResult> {
		const lifetime = this.modelProbeLifetime.signal
		const requestSignal = signal ? AbortSignal.any([signal, lifetime]) : lifetime
		// Claim the operation before it can call into model selection or transport code.
		const operation = Promise.resolve()
			.then(() => probeModel(() => this.sidebarProvider.getProviderSettingsSnapshot(), requestSignal))
			.finally(() => {
				this.modelProbes.delete(operation)
			})
		if (!requestSignal.aborted) this.modelProbes.add(operation)
		return operation
	}

	async stopModelProbes(): Promise<void> {
		this.modelProbeLifetime.abort()
		await Promise.allSettled(this.modelProbes)
	}

	// Provider Profile Management

	public getProfiles(): string[] {
		return this.sidebarProvider.getProviderProfileEntries().map(({ name }) => name)
	}

	public getProfileEntry(name: string): ProviderSettingsEntry | undefined {
		return this.sidebarProvider.getProviderProfileEntry(name)
	}

	public async createProfile(name: string, profile?: ProviderSettings, activate: boolean = true) {
		try {
			const { id } = await this.sidebarProvider.upsertProviderProfile(
				{ name, createOnly: true },
				profile ?? {},
				activate,
			)
			return id
		} catch (error) {
			if (error instanceof ProviderProfileSaveError && error.code === "conflict") {
				throw new Error(`Profile with name "${name}" already exists`)
			}
			throw new Error(`Failed to create profile with name "${name}"`, { cause: error })
		}
	}

	public async updateProfile(
		name: string,
		profile: ProviderSettings,
		activate: boolean = true,
	): Promise<string | undefined> {
		const entry = this.getProfileEntry(name)

		if (!entry) {
			throw new Error(`Profile with name "${name}" does not exist`)
		}

		try {
			const { id } = await this.sidebarProvider.upsertProviderProfile(
				{ id: entry.id, expectedName: name },
				profile,
				activate,
			)
			return id
		} catch (error) {
			if (error instanceof ProviderProfileSaveError && error.code === "notFound") {
				throw new Error(`Profile with name "${name}" does not exist`)
			}
			throw new Error(`Failed to update profile with name "${name}"`, { cause: error })
		}
	}

	public async upsertProfile(
		name: string,
		profile: ProviderSettings,
		activate: boolean = true,
	): Promise<string | undefined> {
		const id = await this.sidebarProvider.upsertProviderProfile(name, profile, activate)

		if (!id) {
			throw new Error(`Failed to upsert profile with name "${name}"`)
		}

		return id
	}

	public async deleteProfile(name: string): Promise<void> {
		const entry = this.getProfileEntry(name)

		if (!entry) {
			throw new Error(`Profile with name "${name}" does not exist`)
		}

		await this.sidebarProvider.deleteProviderProfile(entry)
	}

	public getActiveProfile(): string | undefined {
		return this.getConfiguration().currentApiConfigName
	}

	public async setActiveProfile(name: string): Promise<string | undefined> {
		const entry = this.getProfileEntry(name)

		if (!entry) {
			throw new Error(`Profile with name "${name}" does not exist`)
		}

		await this.sidebarProvider.activateProviderProfile({ name })
		return this.getActiveProfile()
	}
}
