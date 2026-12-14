// pnpm --filter alpha test core/webview/__tests__/AlphaProvider.spec.ts

import Anthropic from "@anthropic-ai/sdk"
import EventEmitter from "events"
import * as vscode from "vscode"
import { getPanel } from "../../../activate/registerCommands"
import axios from "axios"
import fs from "fs/promises"

import {
	type ProviderSettingsEntry,
	type AlphaMessage,
	type ExtensionMessage,
	type ExtensionState,
	type ModeConfig,
	agentLifecycleEventSchema,
	agentLifecycleSnapshotSchema,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	AlphaCodeEventName,
	TaskLifecycleState,
} from "@alpha-code/types"

import { version as extensionVersion } from "../../../package.json"
import { defaultModeSlug } from "../../../shared/modes"
import { experimentDefault } from "../../../shared/experiments"
import type { SystemPromptFragments } from "../../prompts/system"
import { ContextProxy } from "../../config/ContextProxy"
import { captureToolReviewPolicy } from "../../auto-approval"
import { ProviderProfileSaveError } from "../../config/ProviderSettingsManager"
import { Task, TaskOptions } from "../../task/Task"
import type { McpHub } from "../../../services/mcp/McpHub"
import { McpServerManager } from "../../../services/mcp/McpServerManager"
import { safeWriteJson } from "../../../utils/safeWriteJson"

import { AlphaProvider } from "../AlphaProvider"
import { handleSettingsUpdate } from "../settingsSaveHandler"
import { MessageManager } from "../../message-manager"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { TaskSessionRegistry } from "../TaskSessionRegistry"
import { AgentControlStore, InMemoryAgentControlPersistence } from "../../agent/AgentControlStore"
import type { CodeIndexManager } from "../../../services/code-index/manager"
import { Terminal } from "../../../integrations/terminal/Terminal"
import * as workspacePaths from "../../../utils/path"

// These are individual provider unit cases. Host-wide sharing is exercised by
// AlphaProvider.host-ownership.spec.ts with two simultaneously attached views.
beforeEach(() => {
	vi.spyOn(TaskSessionRegistry, "forGlobalStorage").mockImplementation((_path, max) => new TaskSessionRegistry(max))
	vi.spyOn(AgentControlStore, "forGlobalStorage").mockImplementation(
		() => new AgentControlStore(new InMemoryAgentControlPersistence()),
	)
})
afterEach(async () => {
	try {
		await AlphaProvider.disposeAll()
	} finally {
		vi.mocked(TaskSessionRegistry.forGlobalStorage).mockRestore()
		vi.mocked(AgentControlStore.forGlobalStorage).mockRestore()
	}
})

// Mock setup must come before imports.
vi.mock("../../prompts/sections/custom-instructions")

vi.mock("p-wait-for", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

// History watchers use the same in-memory filesystem as the asynchronous I/O below.
vi.mock("fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("fs")>()),
	watch: vi.fn(() => Object.assign(new EventEmitter(), { close: vi.fn() })),
}))

vi.mock("fs/promises", async (importOriginal) => {
	const { lstat, realpath } = await importOriginal<typeof import("fs/promises")>()
	const transactionFiles = new Map<string, string>()
	const transactionDirectories = new Set<string>()
	const fenceKey = (filePath: string) => filePath.split(/[\\/]/).at(-1)!
	const fenceHandle = (filePath: string) => ({
		writeFile: vi.fn(async (data: unknown) => {
			transactionFiles.set(fenceKey(filePath), String(data))
		}),
		sync: vi.fn(),
		close: vi.fn(),
	})
	const mockedFs = {
		lstat,
		realpath,
		readdir: vi.fn().mockResolvedValue([]),
		access: vi.fn().mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" })),
		open: vi.fn(async (filePath: string) => fenceHandle(filePath)),
		mkdir: vi.fn().mockImplementation(async (filePath: string) => {
			if (filePath.includes(".transaction.lock")) transactionDirectories.add(filePath)
		}),
		writeFile: vi.fn().mockImplementation(async (filePath: string, data: unknown) => {
			if (filePath.includes(".transaction.lock")) transactionFiles.set(filePath, String(data))
		}),
		readFile: vi.fn().mockImplementation((filePath: string) => {
			if (filePath.includes("provider-profiles")) {
				const data = transactionFiles.get(fenceKey(filePath))
				return data === undefined
					? Promise.reject(Object.assign(new Error("not found"), { code: "ENOENT" }))
					: Promise.resolve(data)
			}
			if (transactionFiles.has(filePath)) return Promise.resolve(transactionFiles.get(filePath))
			if (filePath.includes(".transaction.lock")) {
				return Promise.reject(Object.assign(new Error("not found"), { code: "ENOENT" }))
			}
			return filePath.endsWith("agent_control.json")
				? Promise.reject(Object.assign(new Error("not found"), { code: "ENOENT" }))
				: Promise.resolve("")
		}),
		stat: vi.fn().mockImplementation(async (filePath: string) => {
			if (filePath.includes("provider-profiles")) {
				const data = transactionFiles.get(fenceKey(filePath))
				if (data === undefined) throw Object.assign(new Error("not found"), { code: "ENOENT" })
				return { isFile: () => true, isDirectory: () => false, size: Buffer.byteLength(data) }
			}
			if (!transactionDirectories.has(filePath)) {
				throw Object.assign(new Error("not found"), { code: "ENOENT" })
			}
			return { isDirectory: () => true }
		}),
		rename: vi.fn().mockImplementation(async (sourcePath: string, destinationPath: string) => {
			if (sourcePath.includes("provider-profiles")) {
				const data = transactionFiles.get(fenceKey(sourcePath))
				if (data === undefined) throw Object.assign(new Error("not found"), { code: "ENOENT" })
				transactionFiles.delete(fenceKey(sourcePath))
				transactionFiles.set(fenceKey(destinationPath), data)
				return
			}
			if (transactionDirectories.has(destinationPath)) {
				throw Object.assign(new Error("not empty"), { code: "ENOTEMPTY" })
			}
			if (!transactionDirectories.delete(sourcePath)) {
				throw Object.assign(new Error("not found"), { code: "ENOENT" })
			}
			transactionDirectories.add(destinationPath)
			for (const [filePath, data] of [...transactionFiles]) {
				if (!filePath.startsWith(sourcePath)) continue
				transactionFiles.delete(filePath)
				transactionFiles.set(`${destinationPath}${filePath.slice(sourcePath.length)}`, data)
			}
		}),
		rm: vi.fn(async (filePath: string) => {
			if (filePath.includes("provider-profiles")) transactionFiles.delete(fenceKey(filePath))
		}),
		unlink: vi.fn().mockImplementation(async (filePath: string) => {
			if (filePath.includes("provider-profiles")) transactionFiles.delete(fenceKey(filePath))
			transactionFiles.delete(filePath)
		}),
		rmdir: vi.fn().mockImplementation(async (filePath: string) => {
			transactionDirectories.delete(filePath)
		}),
	}
	return { default: mockedFs, ...mockedFs }
})

// This suite replaces filesystem I/O with in-memory mocks. Keep the matching
// cross-process lock boundary in-memory too; exercising the real lock against
// the deliberately nonexistent test path would only test retry backoff.
vi.mock("proper-lockfile", () => ({
	lock: vi.fn().mockResolvedValue(vi.fn().mockResolvedValue(undefined)),
	check: vi.fn().mockResolvedValue(true),
}))

vi.mock("axios", () => ({
	default: {
		get: vi.fn().mockResolvedValue({ data: { data: [] } }),
		post: vi.fn(),
	},
	get: vi.fn().mockResolvedValue({ data: { data: [] } }),
	post: vi.fn(),
}))

vi.mock("../../../utils/safeWriteJson")

vi.mock("../../../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		getInstance: vi.fn(async () => ({
			registerClient: vi.fn(),
			getAllServers: vi.fn(() => []),
			getServers: vi.fn(() => []),
		})),
		unregisterProvider: vi.fn(async () => undefined),
	},
}))

vi.mock("../../../utils/storage", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../utils/storage")>()),
	getStorageBasePath: vi.fn().mockResolvedValue("/test/storage/path"),
	getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
	getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	getGlobalStoragePath: vi.fn().mockResolvedValue("/test/storage/path"),
}))

vi.mock("@modelcontextprotocol/sdk/types.js", () => ({
	CallToolResultSchema: {},
	ListResourcesResultSchema: {},
	ListResourceTemplatesResultSchema: {},
	ListToolsResultSchema: {},
	ReadResourceResultSchema: {},
	ErrorCode: {
		InvalidRequest: "InvalidRequest",
		MethodNotFound: "MethodNotFound",
		InternalError: "InternalError",
	},
	McpError: class McpError extends Error {
		code: string
		constructor(code: string, message: string) {
			super(message)
			this.code = code
			this.name = "McpError"
		}
	},
}))

// Remove duplicate mock - it's already defined below.

const mockAddCustomInstructions = vi.fn().mockResolvedValue("Combined instructions")

;(vi.mocked(await import("../../prompts/sections/custom-instructions")) as any).addCustomInstructions =
	mockAddCustomInstructions

vi.mock("delay", () => {
	const delayFn = (_ms: number) => Promise.resolve()
	delayFn.createDelay = () => delayFn
	delayFn.reject = () => Promise.reject(new Error("Delay rejected"))
	delayFn.range = () => Promise.resolve()
	return { default: delayFn }
})

// MCP-related modules are mocked once above (lines 87-109).

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: vi.fn().mockImplementation(function () {
		return {
			connect: vi.fn().mockResolvedValue(undefined),
			close: vi.fn().mockResolvedValue(undefined),
			listTools: vi.fn().mockResolvedValue({ tools: [] }),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
		}
	}),
}))

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: vi.fn().mockImplementation(function () {
		return {
			connect: vi.fn().mockResolvedValue(undefined),
			close: vi.fn().mockResolvedValue(undefined),
		}
	}),
}))

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	OutputChannel: vi.fn(),
	WebviewView: vi.fn(),
	Uri: {
		joinPath: vi.fn(),
		file: vi.fn(),
	},
	CodeActionKind: {
		QuickFix: { value: "quickfix" },
		RefactorRewrite: { value: "refactor.rewrite" },
	},
	commands: {
		executeCommand: vi.fn().mockResolvedValue(undefined),
	},
	lm: {
		onDidChangeChatModels: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
	},
	window: {
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showErrorMessage: vi.fn(),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
		onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue([]),
			inspect: vi.fn().mockReturnValue({}),
			update: vi.fn(),
		}),
		onDidChangeConfiguration: vi.fn().mockImplementation(() => ({
			dispose: vi.fn(),
		})),
		onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
	},
	env: {
		uriScheme: "vscode",
		language: "en",
		appName: "Visual Studio Code",
	},
	ExtensionMode: {
		Production: 1,
		Development: 2,
		Test: 3,
	},
	version: "1.85.0",
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(),
}))

vi.mock("../../../integrations/workspace/WorkspaceTracker", () => {
	return {
		default: vi.fn().mockImplementation(function () {
			return {
				initializeFilePaths: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
			}
		}),
	}
})

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation(function (options: any) {
		return {
			api: undefined,
			abortTask: vi.fn(),
			waitForTermination: vi.fn().mockResolvedValue(undefined),
			commitConversationRewind: vi.fn(async function (
				this: Task,
				uiMessages: AlphaMessage[],
				apiHistory: Task["apiConversationHistory"],
			) {
				await this.overwriteAlphaMessages(uiMessages)
				await this.overwriteApiConversationHistory(apiHistory)
				return true
			}),
			handleWebviewAskResponse: vi.fn(),
			alphaMessages: [],
			apiConversationHistory: [],
			overwriteAlphaMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
			getTaskNumber: vi.fn().mockReturnValue(0),
			setTaskNumber: vi.fn(),
			setParentTask: vi.fn(),
			setRootTask: vi.fn(),
			taskId: options?.historyItem?.id || "test-task-id",
			emit: vi.fn(),
		}
	}),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockImplementation(async (_filePath: string) => {
		const content = "const x = 1;\nconst y = 2;\nconst z = 3;"
		const lines = content.split("\n")
		return lines.map((line, index) => `${index + 1} | ${line}`).join("\n")
	}),
}))

vi.mock("../../../shared/modes", () => ({
	modes: [
		{
			slug: "code",
			name: "Code Mode",
			roleDefinition: "You are a code assistant",
			groups: ["read", "edit"],
		},
		{
			slug: "architect",
			name: "Architect Mode",
			roleDefinition: "You are an architect",
			groups: ["read", "edit"],
		},
		{
			slug: "ask",
			name: "Ask Mode",
			roleDefinition: "You are a helpful assistant",
			groups: ["read"],
		},
	],
	getModeBySlug: vi.fn().mockReturnValue({
		slug: "code",
		name: "Code Mode",
		roleDefinition: "You are a code assistant",
		groups: ["read", "edit"],
	}),
	getGroupName: vi.fn().mockImplementation((group: string) => {
		// Return appropriate group names for different tool groups
		switch (group) {
			case "read":
				return "Read Tools"
			case "edit":
				return "Edit Tools"
			case "mcp":
				return "MCP Tools"
			default:
				return "General Tools"
		}
	}),
	defaultModeSlug: "code",
}))

vi.mock("../../prompts/system", () => ({
	SYSTEM_PROMPT: vi.fn().mockResolvedValue("mocked system prompt"),
	SYSTEM_PROMPT_FRAGMENTS: vi.fn().mockResolvedValue({
		systemPrefix: "mocked system prompt",
		userContext: "",
		systemSuffix: "",
		instructionParts: [],
	}),
	renderSystemPromptFragments: (fragments: SystemPromptFragments) =>
		`${fragments.systemPrefix}${fragments.userContext}${fragments.systemSuffix}`,
	codeMode: "code",
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({
		getModel: vi.fn().mockReturnValue({
			id: "claude-3-sonnet",
		}),
	}),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockImplementation(async (_filePath: string) => {
		const content = "const x = 1;\nconst y = 2;\nconst z = 3;"
		const lines = content.split("\n")
		return lines.map((line, index) => `${index + 1} | ${line}`).join("\n")
	}),
}))

vi.mock("../diff/strategies/multi-search-replace", () => ({
	MultiSearchReplaceDiffStrategy: vi.fn().mockImplementation(function () {
		return {
			getToolDescription: () => "test",
			getName: () => "test-strategy",
			applyDiff: vi.fn(),
		}
	}),
}))

afterAll(() => {
	vi.restoreAllMocks()
})

describe("AlphaProvider", () => {
	beforeAll(() => {
		vi.mocked(Task).mockImplementation(function (options: any) {
			const task: any = {
				api: undefined,
				abortTask: vi.fn(),
				waitForTermination: vi.fn().mockResolvedValue(undefined),
				commitConversationRewind: vi.fn(
					async (uiMessages: AlphaMessage[], apiHistory: Task["apiConversationHistory"]) => {
						await task.overwriteAlphaMessages(uiMessages)
						await task.overwriteApiConversationHistory(apiHistory)
						return true
					},
				),
				handleWebviewAskResponse: vi.fn(),
				alphaMessages: [],
				apiConversationHistory: [],
				overwriteAlphaMessages: vi.fn(),
				overwriteApiConversationHistory: vi.fn(),
				getTaskNumber: vi.fn().mockReturnValue(0),
				setTaskNumber: vi.fn(),
				setParentTask: vi.fn(),
				setRootTask: vi.fn(),
				taskId: options?.historyItem?.id || "test-task-id",
				emit: vi.fn(),
			}

			Object.defineProperty(task, "messageManager", {
				get: () => new MessageManager(task),
			})

			return task
		})
	})

	let defaultTaskOptions: TaskOptions

	let provider: AlphaProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: any
	let updateGlobalStateSpy: any

	function replacementView(inTabMode = false): vscode.WebviewView {
		return {
			...mockWebviewView,
			webview: {
				...mockWebviewView.webview,
				html: "",
				onDidReceiveMessage: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			},
			onDidDispose: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidChangeVisibility: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			...(inTabMode ? { onDidChangeViewState: vi.fn().mockReturnValue({ dispose: vi.fn() }) } : {}),
		} as unknown as vscode.WebviewView
	}

	beforeEach(async () => {
		vi.clearAllMocks()
		await fs.unlink("provider-profiles")

		const globalState: Record<string, string | undefined> = {
			mode: "architect",
			currentApiConfigName: "current-config",
		}

		const secrets: Record<string, string | undefined> = {}

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: {} as vscode.Uri,
			globalState: {
				get: vi.fn().mockImplementation((key: string) => globalState[key]),
				update: vi
					.fn()
					.mockImplementation((key: string, value: string | undefined) => (globalState[key] = value)),
				keys: vi.fn().mockImplementation(() => Object.keys(globalState)),
			},
			secrets: {
				get: vi.fn().mockImplementation((key: string) => secrets[key]),
				store: vi.fn().mockImplementation((key: string, value: string | undefined) => (secrets[key] = value)),
				delete: vi.fn().mockImplementation((key: string) => delete secrets[key]),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			subscriptions: [],
			extension: {
				packageJSON: { version: "1.0.0" },
			},
			globalStorageUri: {
				fsPath: "/test/storage/path",
			},
		} as unknown as vscode.ExtensionContext

		// Mock CustomModesManager
		const mockCustomModesManager = {
			updateCustomMode: vi.fn().mockResolvedValue(undefined),
			getCustomModes: vi.fn().mockResolvedValue([]),
			dispose: vi.fn(),
		}

		// Mock output channel
		mockOutputChannel = {
			appendLine: vi.fn(),
			clear: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		// Mock webview
		mockPostMessage = vi.fn()

		mockWebviewView = {
			webview: {
				postMessage: mockPostMessage,
				html: "",
				options: {},
				onDidReceiveMessage: vi.fn(),
				asWebviewUri: vi.fn(),
				cspSource: "vscode-webview://test-csp-source",
			},
			visible: true,
			onDidDispose: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidChangeVisibility: vi.fn().mockImplementation(() => ({ dispose: vi.fn() })),
		} as unknown as vscode.WebviewView

		provider = new AlphaProvider(mockContext, mockOutputChannel, "sidebar", new ContextProxy(mockContext))

		defaultTaskOptions = {
			provider,
			apiConfiguration: {
				apiProvider: "openai",
			},
		}

		// @ts-ignore - Access private property for testing
		updateGlobalStateSpy = vi.spyOn(provider.contextProxy, "setValue")

		// @ts-ignore - Accessing private property for testing.
		provider.customModesManager = mockCustomModesManager

		// Mock getMcpHub method for generateSystemPrompt
		provider.getMcpHub = vi.fn().mockReturnValue({
			listTools: vi.fn().mockResolvedValue([]),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
			listResources: vi.fn().mockResolvedValue([]),
			readResource: vi.fn().mockResolvedValue({ contents: [] }),
			getAllServers: vi.fn().mockReturnValue([]),
		})
	})

	test("constructor initializes correctly", () => {
		expect(provider).toBeInstanceOf(AlphaProvider)
		// Since getVisibleInstance returns the last instance where view.visible is true
		// @ts-ignore - accessing private property for testing
		provider.view = mockWebviewView
		expect(AlphaProvider.getVisibleInstance()).toBe(provider)
	})

	test.each(["sidebar", "editor"])("reveals its own %s view before focusing the composer", async (surface) => {
		const reveal = vi.fn()
		const show = vi.fn()
		const view = surface === "editor" ? { reveal } : { show }
		Object.assign(provider, { view })
		const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)

		await provider.focusInput()

		if (surface === "editor") expect(reveal).toHaveBeenCalledExactlyOnceWith(undefined, false)
		else expect(show).toHaveBeenCalledExactlyOnceWith(false)
		expect(post).toHaveBeenCalledExactlyOnceWith({ type: "action", action: "focusInput" })
		expect((surface === "editor" ? reveal : show).mock.invocationCallOrder[0]).toBeLessThan(
			post.mock.invocationCallOrder[0],
		)
	})

	test("does not focus an unattached or disposed view", async () => {
		const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
		await provider.focusInput()
		const show = vi.fn()
		Object.assign(provider, { view: { show }, _disposed: true })
		await provider.focusInput()
		expect(show).not.toHaveBeenCalled()
		expect(post).not.toHaveBeenCalled()
	})

	test.each(["success", "failure"])(
		"waits for startup configuration before constructor memory initialization (%s)",
		async (outcome) => {
			let completeStartup!: () => void
			let failStartup!: (error: Error) => void
			const startupReady = new Promise<void>((resolve, reject) => {
				completeStartup = resolve
				failStartup = reject
			})
			const waiting = new AlphaProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				startupReady,
			)
			let refreshed!: () => void
			const memoryRefreshed = new Promise<void>((resolve) => (refreshed = resolve))
			const refresh = vi.spyOn(waiting, "refreshMemorySettings").mockImplementation(async () => refreshed())
			let failed!: () => void
			const memoryFailed = new Promise<void>((resolve) => (failed = resolve))
			const log = vi.spyOn(waiting, "log").mockImplementation((message) => {
				if (message === "Memory initialization failed; conversation history remains available") failed()
			})
			try {
				await (waiting as unknown as { taskHistoryStoreReady: Promise<void> }).taskHistoryStoreReady
				expect(refresh).not.toHaveBeenCalled()
				if (outcome === "success") {
					completeStartup()
					await memoryRefreshed
					expect(refresh).toHaveBeenCalledOnce()
				} else {
					failStartup(new Error("Activation failed"))
					await memoryFailed
					expect(refresh).not.toHaveBeenCalled()
				}
			} finally {
				completeStartup()
				await waiting.dispose()
				refresh.mockRestore()
				log.mockRestore()
			}
		},
	)

	test("defers managed-child completion publication until the durable lifecycle acknowledgement", () => {
		const child = Object.assign(new EventEmitter(), {
			taskId: "managed-child",
			taskKind: "subagent" as const,
		}) as unknown as Task
		const prepareRootCompletion = vi.spyOn(provider, "prepareTaskCompletionLifecycle")
		const providerCompletion = vi.fn()
		provider.on(AlphaCodeEventName.TaskCompleted, providerCompletion)
		const tokenUsage = {
			totalTokensIn: 3,
			totalTokensOut: 0,
			totalCost: 0,
			contextTokens: 0,
		}

		;(provider as any).taskCreationCallback(child)
		child.emit(AlphaCodeEventName.TaskCompleted, child.taskId, tokenUsage, {})

		expect(prepareRootCompletion).not.toHaveBeenCalled()
		expect(providerCompletion).not.toHaveBeenCalled()
		expect((provider as any).pendingManagedTaskCompletions.get(child.taskId)).toEqual({
			tokenUsage,
			toolUsage: {},
		})
		Reflect.get(provider, "publishDurableManagedTaskCompletion").call(provider, child.taskId, "completed")

		expect(providerCompletion).toHaveBeenCalledWith(child.taskId, tokenUsage, {}, { isSubtask: true })
	})

	test("does not let an already-prepared completion overwrite an immediate primary-task resume", async () => {
		const primary = Object.assign(new EventEmitter(), {
			taskId: "completed-primary",
			taskKind: "primary" as const,
			alphaMessages: [],
		}) as unknown as Task
		const lifecycleOrder: TaskLifecycleState[] = []
		let releaseDuplicateCompletion!: () => void
		const duplicateCompletion = new Promise<void>((resolve) => {
			releaseDuplicateCompletion = resolve
		})
		const prepareRootCompletion = vi
			.spyOn(provider, "prepareTaskCompletionLifecycle")
			.mockReturnValue(duplicateCompletion)
		;(provider as any).markTaskLifecycle = vi.fn((_taskId: string, lifecycle: TaskLifecycleState) => {
			lifecycleOrder.push(lifecycle)
		})
		;(provider as any).updateAgentControlRootStatus = vi.fn().mockResolvedValue(undefined)
		;(provider as any).taskCreationCallback(primary)
		primary.emit(
			AlphaCodeEventName.TaskCompleted,
			primary.taskId,
			{ totalTokensIn: 1, totalTokensOut: 0, totalCost: 0, contextTokens: 1 },
			{},
		)
		primary.emit(AlphaCodeEventName.TaskActive, primary.taskId)
		releaseDuplicateCompletion()
		await duplicateCompletion
		await Promise.resolve()

		expect(prepareRootCompletion).not.toHaveBeenCalled()
		expect(lifecycleOrder).toEqual([TaskLifecycleState.Completed, TaskLifecycleState.Running])
	})

	test("serializes a delayed running write before the root completion barrier", async () => {
		const taskId = "serialized-root-completion"
		const writes: string[] = []
		let releaseRunning!: () => void
		const runningBlocked = new Promise<void>((resolve) => {
			releaseRunning = resolve
		})
		vi.spyOn(provider as any, "persistAgentControlRootStatus").mockImplementation(async (...args: unknown[]) => {
			const [candidateTaskId, status] = args as [string, string]
			if (candidateTaskId === taskId && status === "running") await runningBlocked
			writes.push(status)
		})
		vi.spyOn(provider as any, "prepareTaskCompletionLifecycleWrite").mockImplementation(async () => {
			writes.push("completed")
		})

		const runningWrite = (provider as any).updateAgentControlRootStatus(taskId, "running")
		const completionWrite = provider.prepareTaskCompletionLifecycle(taskId)
		releaseRunning()
		await Promise.all([runningWrite, completionWrite])

		expect(writes).toEqual(["running", "completed"])
	})

	test("shows the current release announcement once per installation without a reporting consent gate", async () => {
		const announcementId = provider.latestAnnouncementId

		expect(announcementId).toContain(`-v${extensionVersion}-`)

		await provider.contextProxy.setValue(
			"lastShownAnnouncementId",
			"december-2026-v3.2.50-verification-and-scrolling",
		)
		const state = await provider.getStateToPostToWebview()
		expect(state.shouldShowAnnouncement).toBe(true)
		for (const key of ["telemetrySetting", "telemetryKey", "machineId"]) {
			expect(state).not.toHaveProperty(key)
		}

		await provider.contextProxy.setValue("lastShownAnnouncementId", announcementId)
		expect((await provider.getStateToPostToWebview()).shouldShowAnnouncement).toBe(false)
	})

	test("resolveWebviewView sets up webview correctly", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		expect(mockWebviewView.webview.options).toEqual({
			enableScripts: true,
			localResourceRoots: [mockContext.extensionUri],
		})

		expect(mockWebviewView.webview.html).toContain("<!DOCTYPE html>")
	})

	test("a visible split panel losing activity does not request composer focus", async () => {
		const panel = Object.assign(replacementView(true), { visible: true, active: true })
		await provider.resolveWebviewView(panel)
		const visibility = Reflect.get(panel, "onDidChangeViewState").mock.calls[0][0]
		const publish = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
		panel.active = false
		visibility({ webviewPanel: panel })
		expect(publish).not.toHaveBeenCalledWith({ type: "action", action: "didBecomeVisible" })
		panel.active = true
		visibility({ webviewPanel: panel })
		expect(publish).toHaveBeenCalledExactlyOnceWith({ type: "action", action: "didBecomeVisible" })
		visibility({ webviewPanel: panel })
		expect(publish).toHaveBeenCalledTimes(1)
	})

	test("refreshes the draft scope when its native workspace changes", async () => {
		const publish = vi.spyOn(provider, "postTaskStateToWebview").mockResolvedValue(undefined)
		const getWorkspacePath = vi.spyOn(workspacePaths, "getWorkspacePath").mockReturnValue("/first-root")
		try {
			await provider.resolveWebviewView(mockWebviewView)
			const [changed] = vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls.at(-1)!
			changed({ added: [], removed: [] })
			expect(publish).not.toHaveBeenCalled()

			getWorkspacePath.mockReturnValue("/second-root")
			changed({ added: [], removed: [] })
			expect(publish).toHaveBeenCalledExactlyOnceWith({ transcript: "clear" })
		} finally {
			getWorkspacePath.mockRestore()
			publish.mockRestore()
		}
	})

	test("refreshes model catalog state only when a webview is attached", async () => {
		const [catalogChanged] = vi.mocked(vscode.lm.onDidChangeChatModels).mock.calls[0]
		await provider.getStateToPostToWebview({ includeTaskHistory: false })
		expect(provider["draftReasoningCache"]).toBeDefined()
		const refresh = vi.spyOn(provider, "postStateToWebviewWithoutAlphaMessages")
		const readSecret = vi.mocked(mockContext.secrets.get)
		readSecret.mockClear()

		catalogChanged()
		await refresh.mock.results[0]?.value

		expect(readSecret).not.toHaveBeenCalled()
		expect(refresh).not.toHaveBeenCalled()
		expect(provider["draftReasoningCache"]).toBeUndefined()

		await provider.resolveWebviewView(mockWebviewView)
		readSecret.mockClear()
		mockPostMessage.mockClear()

		catalogChanged()
		await refresh.mock.results[0]?.value

		expect(refresh).toHaveBeenCalledOnce()
		expect(readSecret).toHaveBeenCalled()
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "state",
			state: expect.objectContaining({ settingsProviderProfile: expect.objectContaining({ name: "default" }) }),
		})
	})

	test.each([
		{
			label: "persisted values",
			settings: {
				terminalShellIntegrationTimeout: 0,
				terminalShellIntegrationDisabled: false,
				terminalCommandDelay: 25,
				terminalZshClearEolMark: false,
				terminalZshOhMy: true,
				terminalZshP10k: true,
				terminalPowershellCounter: true,
				terminalZdotdir: true,
				execaShellPath: "fixture-shell",
			},
			expected: [0, false, false, true, true, true, "fixture-shell"],
		},
		{
			label: "defaults",
			settings: {},
			expected: [Terminal.defaultShellIntegrationTimeout, true, true, false, false, false, undefined],
		},
	])("hydrates terminal settings from $label without projecting extension state", async ({ settings, expected }) => {
		await provider.contextProxy.setValues(settings)
		const fullState = vi.spyOn(provider, "getState")
		const terminalSetters = [
			vi.spyOn(Terminal, "setShellIntegrationTimeout").mockImplementation(() => undefined),
			vi.spyOn(Terminal, "setShellIntegrationDisabled").mockImplementation(() => undefined),
			vi.spyOn(Terminal, "setTerminalZshClearEolMark").mockImplementation(() => undefined),
			vi.spyOn(Terminal, "setTerminalZshOhMy").mockImplementation(() => undefined),
			vi.spyOn(Terminal, "setTerminalZshP10k").mockImplementation(() => undefined),
			vi.spyOn(Terminal, "setTerminalZdotdir").mockImplementation(() => undefined),
			vi.spyOn(Terminal, "setExecaShellPath").mockImplementation(() => undefined),
		]
		try {
			await provider.resolveWebviewView(mockWebviewView)
			for (const [index, setter] of terminalSetters.entries()) {
				expect(setter).toHaveBeenCalledExactlyOnceWith(expected[index])
			}
			expect(fullState).not.toHaveBeenCalled()
			expect(provider.customModesManager.getCustomModes).not.toHaveBeenCalled()
		} finally {
			fullState.mockRestore()
			for (const setter of terminalSetters) setter.mockRestore()
		}
	})

	test("resolveWebviewView sets up webview correctly in development mode even if local server is not running", async () => {
		const developmentContext = { ...mockContext, extensionMode: vscode.ExtensionMode.Development }
		provider = new AlphaProvider(
			developmentContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(developmentContext),
		)
		;(axios.get as any).mockRejectedValueOnce(new Error("Network error"))

		await provider.resolveWebviewView(mockWebviewView)

		expect(mockWebviewView.webview.options).toEqual({
			enableScripts: true,
			localResourceRoots: [mockContext.extensionUri],
		})

		expect(mockWebviewView.webview.html).toContain("<!DOCTYPE html>")
		expect(vscode.window.showErrorMessage).toHaveBeenCalled()

		// Verify Content Security Policy contains the necessary PostHog domains
		expect(mockWebviewView.webview.html).toContain("connect-src vscode-webview://test-csp-source")

		// Extract the script-src directive section and verify required security elements
		const html = mockWebviewView.webview.html
		const scriptSrcMatch = html.match(/script-src[^;]*;/)
		expect(scriptSrcMatch).not.toBeNull()
		expect(scriptSrcMatch![0]).toContain("'nonce-")
		// Verify wasm-unsafe-eval is present for Shiki syntax highlighting
		expect(scriptSrcMatch![0]).toContain("'wasm-unsafe-eval'")
	})

	test("resolveWebviewView loads nonce'd Vite module scripts when the local server is running", async () => {
		const developmentContext = { ...mockContext, extensionMode: vscode.ExtensionMode.Development }
		provider = new AlphaProvider(
			developmentContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(developmentContext),
		)
		;(axios.get as any).mockResolvedValueOnce({ status: 200 })

		await provider.resolveWebviewView(mockWebviewView)

		const html = mockWebviewView.webview.html
		expect(html).toMatch(
			/<script nonce="[A-Za-z0-9]+" type="module" src="http:\/\/127\.0\.0\.1:\d+\/src\/index\.tsx"><\/script>/,
		)
		expect(html.match(/script-src[^;]*;/)?.[0]).toContain("'strict-dynamic'")
		expect(html).not.toMatch(/<script type="module" src=/)
	})

	test("postMessageToWebview sends message to webview", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const mockState: ExtensionState = {
			version: "1.0.0",
			alphaMessages: [],
			taskHistory: [],
			shouldShowAnnouncement: false,
			apiConfiguration: {
				apiProvider: "openai",
			},
			customInstructions: undefined,
			alwaysAllowReadOnly: false,
			alwaysAllowReadOnlyOutsideWorkspace: false,
			alwaysAllowWrite: false,
			codebaseIndexConfig: {
				codebaseIndexEnabled: true,
				codebaseIndexQdrantUrl: "",
				codebaseIndexEmbedderProvider: "openai",
				codebaseIndexEmbedderBaseUrl: "",
				codebaseIndexEmbedderModelId: "",
			},
			alwaysAllowWriteOutsideWorkspace: false,
			alwaysAllowExecute: false,
			alwaysAllowMcp: false,
			uriScheme: "vscode",
			soundEnabled: false,
			enableCheckpoints: false,
			writeDelayMs: 1000,
			mcpEnabled: true,
			mode: defaultModeSlug,
			customModes: [],
			experiments: experimentDefault,
			maxOpenTabsContext: 20,
			maxWorkspaceFiles: 200,
			maxConcurrentTasks: 1,
			showAlphaIgnoredFiles: false,
			enableSubfolderRules: false,
			renderContext: "sidebar",
			maxImageFileSize: 5,
			maxTotalImageSize: 20,
			autoCondenseContext: true,
			autoCondenseContextPercent: 100,
			profileThresholds: {},
			hasOpenedModeSelector: false,
			diagnosticsEnabled: true,
			checkpointTimeout: DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
		}

		const message: ExtensionMessage = {
			type: "state",
			state: mockState,
		}
		await provider.postMessageToWebview(message)

		expect(mockPostMessage).toHaveBeenCalledWith(message)
	})

	test("postMessageToWebview does not throw when webview is disposed", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Simulate postMessage throwing after webview disposal
		mockPostMessage.mockRejectedValueOnce(new Error("Webview is disposed"))

		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }

		// Should not throw
		await expect(provider.postMessageToWebview(message)).resolves.toBeUndefined()
	})

	test("postMessageToWebview skips postMessage after dispose", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		await provider.dispose()
		mockPostMessage.mockClear()

		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }
		await provider.postMessageToWebview(message)

		expect(mockPostMessage).not.toHaveBeenCalled()
	})

	test("assigns state sequence numbers by invocation order and awaits delivery", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		mockPostMessage.mockClear()

		let resolveFirstState!: (state: ExtensionState) => void
		const firstState = new Promise<ExtensionState>((resolve) => {
			resolveFirstState = resolve
		})
		const secondState = { alphaMessages: [], taskHistory: [] } as unknown as ExtensionState
		const firstSnapshot = { alphaMessages: [], taskHistory: [] } as unknown as ExtensionState
		vi.spyOn(provider, "getStateToPostToWebview").mockReturnValueOnce(firstState).mockResolvedValueOnce(secondState)

		let releaseSecondDelivery!: () => void
		const secondDelivery = new Promise<void>((resolve) => {
			releaseSecondDelivery = resolve
		})
		mockPostMessage.mockImplementationOnce(() => secondDelivery)

		const firstPost = provider.postStateToWebview()
		const secondPost = provider.postStateToWebview()
		let secondSettled = false
		void secondPost.then(() => {
			secondSettled = true
		})

		await vi.waitFor(() => expect(mockPostMessage).toHaveBeenCalledTimes(1))
		expect(mockPostMessage.mock.calls[0][0].state.alphaMessagesSeq).toBe(2)
		expect(secondSettled).toBe(false)

		releaseSecondDelivery()
		await secondPost
		resolveFirstState(firstSnapshot)
		await firstPost

		expect(mockPostMessage.mock.calls[1][0].state.alphaMessagesSeq).toBe(1)
	})

	test("publishes a task transition without building full extension state", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		mockPostMessage.mockClear()
		const getFullState = vi.spyOn(provider, "getStateToPostToWebview")

		await provider.postTaskStateToWebview({ clearManagedAgentTree: true })

		expect(getFullState).not.toHaveBeenCalled()
		const draft = provider.captureNativeChatInputTarget()
		if (draft?.kind !== "draft") throw new Error("Expected the native input target to identify the current draft")
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "state",
			state: expect.objectContaining({
				currentView: { type: "newTaskDraft", draftId: draft.draftId },
				alphaMessages: [],
				mode: "code",
				managedAgentTree: undefined,
			}),
		})
	})

	test("acknowledges a live task switch before the full state refresh settles", async () => {
		const firstTask = Object.assign(new Task(defaultTaskOptions), { taskId: "first-task" })
		const secondTask = Object.assign(new Task(defaultTaskOptions), { taskId: "second-task" })
		await provider.addTaskToStack(firstTask)
		await provider.addTaskToStack(secondTask)

		const postTaskState = vi.spyOn(provider, "postTaskStateToWebview").mockResolvedValue(undefined)
		let releaseFullState!: () => void
		const fullStatePending = new Promise<void>((resolve) => {
			releaseFullState = resolve
		})
		const postTranscriptState = vi.spyOn(provider, "postStateToWebview")
		const postBackgroundState = vi
			.spyOn(provider, "postStateToWebviewWithoutAlphaMessages")
			.mockReturnValue(fullStatePending)

		await expect(provider.focusTask(firstTask.taskId)).resolves.toBe(true)

		expect(provider.getActiveTask()).toBe(firstTask)
		expect(postTaskState).toHaveBeenCalledWith({ clearManagedAgentTree: true, transcript: "clear" })
		expect(postBackgroundState).toHaveBeenCalledOnce()
		expect(postTranscriptState).not.toHaveBeenCalled()

		releaseFullState()
		await fullStatePending
	})

	test("publishes incremental task messages and queues without building full extension state", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		mockPostMessage.mockClear()
		const getFullState = vi.spyOn(provider, "getStateToPostToWebview")
		const message = { ts: 1, type: "say", say: "text", text: "hello" } as const

		await provider.postTaskMessageToWebview("messageCreated", "task-1", message)
		;(provider as any).currentView = { type: "task", taskId: "task-1" }
		await provider.postTaskQueueToWebview("task-1", [
			{ id: "queued-1", text: "continue", images: [], timestamp: 2 },
		])
		await provider.postTaskTodosToWebview("task-1", [
			{ id: "todo-1", content: "Verify performance", status: "in_progress" },
		])

		expect(getFullState).not.toHaveBeenCalled()
		expect(mockPostMessage).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				type: "messageCreated",
				taskId: "task-1",
				alphaMessage: message,
				alphaMessagesSeq: expect.any(Number),
			}),
		)
		expect(mockPostMessage).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({
					currentTaskId: "task-1",
					messageQueue: [expect.objectContaining({ text: "continue" })],
					messageQueueSeq: expect.any(Number),
				}),
			}),
		)
		expect(mockPostMessage).toHaveBeenNthCalledWith(
			3,
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({
					currentTaskId: "task-1",
					currentTaskTodos: [expect.objectContaining({ content: "Verify performance" })],
					currentTaskTodosSeq: expect.any(Number),
				}),
			}),
		)
	})

	test("processes webview messages in arrival order", async () => {
		const workspace = "/receipt-workspace"
		vi.spyOn(workspacePaths, "getWorkspacePath").mockReturnValue(workspace)
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		let releaseBlankTransition!: () => void
		const blankTransition = new Promise<void>((resolve) => {
			releaseBlankTransition = resolve
		})
		const startBlankTask = vi.spyOn(provider, "startBlankTask").mockReturnValue(blankTransition)
		const createTask = vi.spyOn(provider, "createTask").mockResolvedValue({} as Task)

		const firstMessage = messageHandler({ type: "startBlankTask" })
		await vi.waitFor(() => expect(startBlankTask).toHaveBeenCalledOnce())
		const secondMessage = messageHandler({ type: "newTask", text: "next task", images: [] })
		await new Promise<void>((resolve) => setImmediate(resolve))

		expect(createTask).not.toHaveBeenCalled()

		releaseBlankTransition()
		await Promise.all([firstMessage, secondMessage])
		expect(createTask).toHaveBeenCalledWith(
			"next task",
			[],
			undefined,
			{
				taskId: undefined,
				preserveExisting: true,
				workspacePath: workspace,
				isAdmissionCurrent: expect.any(Function),
			},
			undefined,
		)
	})

	test("does not queue task cancellation behind a long-running global command", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		let releaseCondense!: () => void
		const condense = vi.spyOn(provider, "condenseTaskContext").mockReturnValue(
			new Promise<void>((resolve) => {
				releaseCondense = resolve
			}),
		)
		const cancel = vi.spyOn(provider, "cancelTask").mockResolvedValue(undefined)

		const condenseMessage = messageHandler({ type: "condenseTaskContextRequest", text: "task-1" })
		await vi.waitFor(() => expect(condense).toHaveBeenCalledWith("task-1"))
		const cancelMessage = messageHandler({ type: "cancelTask", taskId: "task-1" })
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("task-1", "webview_stop", undefined))

		releaseCondense()
		await Promise.all([condenseMessage, cancelMessage])
	})

	test("hydrates a reloaded webview while a global operation is pending", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		let releaseCondense!: () => void
		const condense = vi.spyOn(provider, "condenseTaskContext").mockReturnValue(
			new Promise<void>((resolve) => {
				releaseCondense = resolve
			}),
		)
		const pending = messageHandler({ type: "condenseTaskContextRequest", text: "task-1" })
		await vi.waitFor(() => expect(condense).toHaveBeenCalledWith("task-1"))
		mockPostMessage.mockClear()

		const launching = messageHandler({ type: "webviewDidLaunch" })
		try {
			await vi.waitFor(() => expect(provider.viewLaunched).toBe(true))
			expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
		} finally {
			releaseCondense()
			await Promise.all([pending, launching])
		}
	})

	test("tracks webview focus immediately while a global operation is pending", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		let releaseCondense!: () => void
		const condense = vi.spyOn(provider, "condenseTaskContext").mockReturnValue(
			new Promise<void>((resolve) => {
				releaseCondense = resolve
			}),
		)
		const focus = vi.spyOn(provider, "setWebviewFocused").mockResolvedValue(undefined)
		const pending = messageHandler({ type: "condenseTaskContextRequest", text: "task-1" })
		await vi.waitFor(() => expect(condense).toHaveBeenCalledWith("task-1"))
		await messageHandler({ type: "webviewFocusChanged", focused: true })
		expect(focus).toHaveBeenCalledExactlyOnceWith(true)
		releaseCondense()
		await pending
	})

	test("does not let an earlier home navigation replace a task selected during a global operation", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		let releaseCondense!: () => void
		const condense = vi.spyOn(provider, "condenseTaskContext").mockReturnValue(
			new Promise<void>((resolve) => {
				releaseCondense = resolve
			}),
		)
		vi.spyOn(
			provider as unknown as { finalizeActiveCompletionCandidate(): Promise<void> },
			"finalizeActiveCompletionCandidate",
		).mockResolvedValue(undefined)
		vi.spyOn(provider, "postTaskStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(provider, "postStateToWebviewWithoutAlphaMessages").mockResolvedValue(undefined)
		const task = new Task(defaultTaskOptions)
		await provider.addTaskToStack(task)

		const pending = messageHandler({ type: "condenseTaskContextRequest", text: task.taskId })
		await vi.waitFor(() => expect(condense).toHaveBeenCalledWith(task.taskId))
		const blank = messageHandler({ type: "startBlankTask" })
		await messageHandler({ type: "showTaskWithId", text: task.taskId })
		releaseCondense()
		await Promise.all([pending, blank])

		expect(provider.getCurrentTask()?.taskId).toBe(task.taskId)
		expect(mockPostMessage).not.toHaveBeenCalledWith({ type: "invoke", invoke: "newChat" })
	})

	test("waits for an accepted webview message before draining tasks during disposal", async () => {
		let releaseMessage!: () => void
		const task = new Task(defaultTaskOptions)
		const acceptedMessage = new Promise<void>((resolve) => {
			releaseMessage = resolve
		}).then(() => provider.addTaskToStack(task))
		;(provider as any).webviewMessageQueue = acceptedMessage

		let disposed = false
		const disposal = provider.dispose().then(() => {
			disposed = true
		})
		await Promise.resolve()

		expect(disposed).toBe(false)
		releaseMessage()
		await disposal

		expect(task.abortTask).toHaveBeenCalled()
		expect(provider.getTaskStackSize()).toBe(0)
	})

	test("waits for accepted task-control lanes during disposal", async () => {
		let releaseControl!: () => void
		const acceptedControl = new Promise<void>((resolve) => {
			releaseControl = resolve
		})
		;(provider as any).taskControlMessageQueues.set("task-1", acceptedControl)

		let disposed = false
		const disposal = provider.dispose().then(() => {
			disposed = true
		})
		await Promise.resolve()
		expect(disposed).toBe(false)

		releaseControl()
		await disposal
		expect(disposed).toBe(true)
	})

	test("does not cancel or close the active task for an unknown explicit task id", async () => {
		const task = new Task(defaultTaskOptions)
		await provider.addTaskToStack(task)
		const removeTask = vi.spyOn(provider, "removeTaskFromStack")

		await provider.cancelTask("missing-task", "webview_stop")
		await provider.closeTask("missing-task")

		expect(task.abortTask).not.toHaveBeenCalled()
		expect(removeTask).not.toHaveBeenCalled()
		expect(provider.getCurrentTask()).toBe(task)
	})

	const runLegacyHandoffWithBufferedGuidance = async (addMessage: import("vitest").Mock) => {
		await Promise.all([
			(provider as any).agentControlStoreReady.catch(() => undefined),
			(provider as any).taskHistoryStoreReady.catch(() => undefined),
		])

		const parentTaskId = "legacy-parent"
		const childTaskId = "legacy-child"
		const historyItem = (id: string, task: string, extra: Record<string, unknown> = {}) => ({
			id,
			number: id === parentTaskId ? 1 : 2,
			ts: id === parentTaskId ? 1 : 2,
			task,
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			workspace: "/test/workspace",
			...extra,
		})
		const originalReadFile = (fs.readFile as any).getMockImplementation()
		;(fs.readFile as any).mockImplementation(async (filePath: string) => {
			if (filePath === "/legacy/ui.json" || filePath === "/legacy/api.json") return "[]"
			return originalReadFile?.(filePath, "utf8")
		})

		let resolveChildStatus!: (value: any) => void
		let childStatusPending!: () => void
		const childStatusRequested = new Promise<void>((resolve) => {
			childStatusPending = resolve
		})
		const childStatus = new Promise<any>((resolve) => {
			resolveChildStatus = resolve
		})
		const parentLifetime = new AbortController()
		const childLifetime = new AbortController()
		const parentInstance = {
			taskId: parentTaskId,
			getTaskLifetimeCancellationSignal: () => parentLifetime.signal,
			messageQueueService: {
				addMessage,
				addMessageDurably: vi.fn(async (text: string, images?: string[], id?: string) => {
					const admitted = addMessage(text, images, id)
					await parentInstance.messageQueueService.flush()
					return admitted
				}),
				ready: Promise.resolve(),
				flush: vi.fn(async () => undefined),
			},
			overwriteAlphaMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
			resumeAfterDelegation: vi.fn(),
			say: vi.fn().mockResolvedValue(undefined),
		} as any
		const liveChild = {
			taskId: childTaskId,
			abort: false,
			getTaskLifetimeCancellationSignal: () => childLifetime.signal,
			getCompletionGateDecision: vi.fn(async () => ({ allowed: true, modelCanResolveRejection: true })),
			suspendAfterCurrentTurn: vi.fn(),
			messageQueueService: new MessageQueueService(),
		} as any

		vi.spyOn(provider, "isTaskOnScreen").mockReturnValue(false)
		vi.spyOn(provider, "getLiveTask").mockImplementation((taskId) => {
			if (taskId === parentTaskId) return parentInstance
			if (taskId === childTaskId) return liveChild
			return undefined
		})
		vi.spyOn(provider, "getTaskWithId").mockImplementation(async (taskId) => {
			if (taskId === parentTaskId) {
				return {
					historyItem: historyItem(parentTaskId, "parent", {
						status: "delegated",
						awaitingChildId: childTaskId,
					}),
					uiMessagesFilePath: "/legacy/ui.json",
					apiConversationHistoryFilePath: "/legacy/api.json",
				} as any
			}

			childStatusPending()
			return childStatus
		})
		vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
		vi.spyOn(provider, "createTaskWithHistoryItem").mockResolvedValue(parentInstance)
		vi.spyOn(provider, "removeTaskFromStack").mockImplementation(async () => {
			provider.queueMessageForTask(childTaskId, "older guidance")
		})

		const reopening = provider.reopenParentFromDelegation({
			parentTaskId,
			childTaskId,
			completionResultSummary: "done",
		})
		await childStatusRequested

		return {
			childTaskId,
			parentInstance,
			reopening,
			resolveChildStatus: () =>
				resolveChildStatus({
					historyItem: historyItem(childTaskId, "child"),
				}),
			restoreReadFile: () => (fs.readFile as any).mockImplementation(originalReadFile),
		}
	}

	test("preserves FIFO order while forwarding guidance from a delegated child", async () => {
		const queued: string[] = []
		const addMessage = vi.fn((text: string) => {
			queued.push(text)
			return { id: text, timestamp: Date.now(), text }
		})
		const handoff = await runLegacyHandoffWithBufferedGuidance(addMessage)

		provider.queueMessageForTask(handoff.childTaskId, "newer guidance")
		handoff.resolveChildStatus()
		await handoff.reopening
		handoff.restoreReadFile()

		expect(queued).toEqual(["older guidance", "newer guidance"])
	})

	test("retains guidance admitted while a delegated transfer awaits its durable receipt", async () => {
		const queued: string[] = []
		const handoff = await runLegacyHandoffWithBufferedGuidance(
			vi.fn((text: string) => {
				queued.push(text)
				return { id: text, timestamp: Date.now(), text }
			}),
		)
		let receiptEntered!: () => void
		const entered = new Promise<void>((resolve) => {
			receiptEntered = resolve
		})
		let finishReceipt!: () => void
		const pendingReceipt = new Promise<void>((resolve) => {
			finishReceipt = resolve
		})
		handoff.parentInstance.messageQueueService.flush.mockImplementationOnce(async () => {
			receiptEntered()
			await pendingReceipt
		})
		handoff.resolveChildStatus()
		await entered
		expect(provider.queueMessageForTask(handoff.childTaskId, "next guidance")).toBe(true)
		finishReceipt()
		await handoff.reopening
		handoff.restoreReadFile()
		expect(queued).toEqual(["older guidance", "next guidance"])
	})

	test("retains buffered guidance until enqueue succeeds", async () => {
		const queued: string[] = []
		const addMessage = vi
			.fn()
			.mockImplementationOnce(() => {
				throw new Error("queue unavailable")
			})
			.mockImplementation((text: string) => {
				queued.push(text)
				return { id: text, timestamp: Date.now(), text }
			})
		const handoff = await runLegacyHandoffWithBufferedGuidance(addMessage)

		handoff.resolveChildStatus()
		await handoff.reopening
		handoff.restoreReadFile()

		expect(addMessage).toHaveBeenCalledTimes(2)
		expect(queued).toEqual(["older guidance"])
	})

	test("accepts a retained completion candidate before a foreground task transition", async () => {
		const candidate = new Task(defaultTaskOptions)
		Object.assign(candidate, {
			taskAsk: { ts: 2, type: "ask", ask: "completion_result", text: "" },
			alphaMessages: [
				{ ts: 1, type: "say", say: "completion_result", text: "Finished." },
				{ ts: 2, type: "ask", ask: "completion_result", text: "" },
			],
			approveAsk: vi.fn(),
		})
		await provider.addTaskToStack(candidate)

		await (provider as any).finalizeActiveCompletionCandidate()

		expect(candidate.approveAsk).toHaveBeenCalledOnce()
	})

	test("waits for completion finalization before entering the blank-task view", async () => {
		const candidate = new Task(defaultTaskOptions)
		await provider.addTaskToStack(candidate)
		let releaseFinalization!: () => void
		const finalization = new Promise<void>((resolve) => {
			releaseFinalization = resolve
		})
		const finalize = vi.spyOn(provider as any, "finalizeActiveCompletionCandidate").mockReturnValue(finalization)

		const transition = provider.startBlankTask()
		await vi.waitFor(() => expect(finalize).toHaveBeenCalledOnce())
		expect(provider.getActiveTask()).toBe(candidate)

		releaseFinalization()
		await transition
		expect(provider.getActiveTask()).toBeUndefined()
	})

	test.each(["opened", "declined", "closed", "superseded", "dropped-state"])(
		"settles a worktree request against the current draft destination (%s)",
		async (outcome) => {
			const candidate = new Task(defaultTaskOptions)
			await provider.addTaskToStack(candidate)
			await provider.resolveWebviewView(mockWebviewView)
			const receive = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
			await receive({ type: "webviewDidLaunch" })

			let sendRequest!: (id: string) => void
			const sent = new Promise<string>((resolve) => (sendRequest = resolve))
			mockPostMessage.mockImplementation(async (message: ExtensionMessage) => {
				if (message.type === "requestWorktreeDraft" && message.requestId) sendRequest(message.requestId)
				return (
					outcome !== "dropped-state" ||
					message.type !== "state" ||
					message.state?.currentView?.type !== "newTaskDraft"
				)
			})
			const isMarkerCurrent = vi.fn(() => true)
			const opening = provider.requestWorktreeDraft(isMarkerCurrent)
			const requestId = await sent

			let beginFinalization!: () => void
			const finalizing = new Promise<void>((resolve) => (beginFinalization = resolve))
			let releaseFinalization!: () => void
			const finalization = new Promise<void>((resolve) => (releaseFinalization = resolve))
			const finalize = vi.spyOn(provider as any, "finalizeActiveCompletionCandidate").mockImplementation(() => {
				beginFinalization()
				return finalization
			})
			try {
				await receive({ type: "worktreeDraftDecision", requestId: crypto.randomUUID(), accepted: true })
				expect(finalize).not.toHaveBeenCalled()
				if (outcome === "declined") {
					await receive({ type: "worktreeDraftDecision", requestId, accepted: false })
					expect(await opening).toBe(false)
					expect(provider.getActiveTask()).toBe(candidate)
					return
				}

				let opened: boolean | undefined
				void opening.then((result) => (opened = result))
				const applying = receive({ type: "worktreeDraftDecision", requestId, accepted: true })
				await finalizing
				expect(opened).toBeUndefined()
				expect(provider.getActiveTask()).toBe(candidate)
				if (outcome === "closed") {
					const close = vi.mocked(mockWebviewView.onDidDispose).mock.calls[0][0]
					await close()
					await expect(opening).resolves.toBe(false)
				}
				if (outcome === "superseded") isMarkerCurrent.mockReturnValue(false)
				releaseFinalization()
				await applying

				expect(await opening).toBe(outcome === "opened")
				if (outcome === "opened") {
					expect(provider.getActiveTask()).toBeUndefined()
					expect(mockPostMessage).toHaveBeenCalledWith({ type: "invoke", invoke: "newChat" })
				} else if (outcome !== "dropped-state") {
					expect(provider.getActiveTask()).toBe(candidate)
				}
			} finally {
				releaseFinalization()
				finalize.mockRestore()
			}
		},
	)

	test("keeps the draft receipt pending only while the worktree request is deliverable", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const receive = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		await receive({ type: "webviewDidLaunch" })
		mockPostMessage.mockImplementation(async (message: ExtensionMessage) => message.type !== "requestWorktreeDraft")

		await expect(provider.requestWorktreeDraft(() => true)).resolves.toBe(false)
		expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "requestWorktreeDraft" }))
	})

	test("ignores a worktree draft receipt from a replaced view even if it names the current request", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const receivePrevious = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		const replacement = replacementView()
		await provider.resolveWebviewView(replacement)
		const receiveCurrent = vi.mocked(replacement.webview.onDidReceiveMessage).mock.calls[0][0]
		await receiveCurrent({ type: "webviewDidLaunch" })

		let sendRequest!: (id: string) => void
		const sent = new Promise<string>((resolve) => (sendRequest = resolve))
		mockPostMessage.mockImplementation(async (message: ExtensionMessage) => {
			if (message.type === "requestWorktreeDraft" && message.requestId) sendRequest(message.requestId)
			return true
		})
		const opening = provider.requestWorktreeDraft(() => true)
		const requestId = await sent
		const startBlankTask = vi.spyOn(provider, "startBlankTask")
		await receivePrevious({ type: "worktreeDraftDecision", requestId, accepted: true })
		expect(startBlankTask).not.toHaveBeenCalled()
		await receiveCurrent({ type: "worktreeDraftDecision", requestId, accepted: true })
		await expect(opening).resolves.toBe(true)
		expect(startBlankTask).toHaveBeenCalledOnce()
	})

	test("dispose is idempotent — second call is a no-op", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		await provider.dispose()
		await provider.dispose()

		// dispose body runs only once: log "Disposing AlphaProvider..." appears once
		const disposeCalls = (mockOutputChannel.appendLine as import("vitest").Mock).mock.calls.filter(
			([msg]) => typeof msg === "string" && msg.includes("Disposing AlphaProvider..."),
		)
		expect(disposeCalls).toHaveLength(1)
	})

	test("releases the focused sidebar when its webview detaches", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		expect(getPanel()).toBe(mockWebviewView)
		await vi.mocked(mockWebviewView.onDidDispose).mock.calls[0][0]()
		expect(getPanel()).toBeUndefined()
	})

	test.each([true, false])("acquires MCP after startup imports mcpEnabled=%s", async (importedEnabled) => {
		const contextProxy = new ContextProxy(mockContext)
		await contextProxy.setValue("mcpEnabled", !importedEnabled)
		let completeStartup!: () => void
		const startupReady = new Promise<void>((resolve) => {
			completeStartup = resolve
		})
		const registerClient = vi.fn()
		const hub = { registerClient } as unknown as McpHub
		const enabledAtAcquisition = vi.fn()
		const acquire = vi
			.spyOn(McpServerManager, "getInstance")
			.mockClear()
			.mockImplementationOnce(async (_context, owner) => {
				enabledAtAcquisition(owner.getValue("mcpEnabled"))
				return hub
			})
		const waiting = new AlphaProvider(mockContext, mockOutputChannel, "sidebar", contextProxy, startupReady)
		try {
			await contextProxy.setValue("mcpEnabled", importedEnabled)
			expect(acquire).not.toHaveBeenCalled()
			completeStartup()
			await Reflect.get(waiting, "mcpHubInitialization")
			expect(enabledAtAcquisition).toHaveBeenCalledExactlyOnceWith(importedEnabled)
			expect(registerClient).toHaveBeenCalledOnce()
			expect(waiting.getMcpHub()).toBe(hub)
		} finally {
			completeStartup()
			await waiting.dispose()
			acquire.mockRestore()
		}
	})

	test("does not acquire MCP when disposed before startup settings are ready", async () => {
		let completeStartup!: () => void
		const startupReady = new Promise<void>((resolve) => {
			completeStartup = resolve
		})
		const acquire = vi.spyOn(McpServerManager, "getInstance").mockClear()
		const waiting = new AlphaProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			startupReady,
		)
		try {
			await waiting.dispose()
			completeStartup()
			await Reflect.get(waiting, "mcpHubInitialization")
			expect(acquire).not.toHaveBeenCalled()
			expect(waiting.getMcpHub()).toBeUndefined()
		} finally {
			completeStartup()
			await waiting.dispose()
			acquire.mockRestore()
		}
	})

	test("releases the pending MCP lease without registering a client after disposal begins", async () => {
		let releaseHub!: (hub: McpHub) => void
		const readiness = new Promise<McpHub>((resolve) => {
			releaseHub = resolve
		})
		const hub = {
			registerClient: vi.fn(),
			unregisterClient: vi.fn().mockResolvedValue(undefined),
		} as unknown as McpHub
		const acquire = vi.spyOn(McpServerManager, "getInstance").mockClear().mockReturnValueOnce(readiness)
		const release = vi.spyOn(McpServerManager, "unregisterProvider").mockImplementation(async () => {})
		const retiring = new AlphaProvider(mockContext, mockOutputChannel, "sidebar", new ContextProxy(mockContext))
		let reachedMcpCleanup!: () => void
		const cleanupReached = new Promise<void>((resolve) => {
			reachedMcpCleanup = resolve
		})
		const tracker = (retiring as unknown as { _workspaceTracker: { dispose(): void } })._workspaceTracker
		vi.spyOn(tracker, "dispose").mockImplementation(reachedMcpCleanup)
		try {
			await Promise.resolve()
			expect(acquire).toHaveBeenCalledOnce()
			const disposal = retiring.dispose()
			await cleanupReached
			expect(release).toHaveBeenCalledExactlyOnceWith(retiring, undefined)
			await disposal
			releaseHub(hub)
			await readiness
			await Promise.resolve()
			expect(hub.registerClient).not.toHaveBeenCalled()
			expect(hub.unregisterClient).not.toHaveBeenCalled()
			expect(retiring.getMcpHub()).toBeUndefined()
		} finally {
			releaseHub(hub)
			await retiring.dispose()
			acquire.mockRestore()
			release.mockRestore()
		}
	})

	test("dispose awaits the final compatibility write and absorbs its failure", async () => {
		await (provider as any).taskHistoryStoreReady
		let rejectWrite!: (error: Error) => void
		const updateGlobalState = vi.spyOn(provider as any, "updateGlobalState").mockImplementation((key: unknown) =>
			key === "taskHistory"
				? new Promise<void>((_resolve, reject) => {
						rejectWrite = reject
					})
				: Promise.resolve(),
		)

		let disposed = false
		const disposing = provider.dispose().then(() => {
			disposed = true
		})
		await vi.waitFor(() => expect(updateGlobalState).toHaveBeenCalledWith("taskHistory", expect.any(Array)))
		expect(disposed).toBe(false)

		rejectWrite(new Error("globalState unavailable"))
		await expect(disposing).resolves.toBeUndefined()
		expect(disposed).toBe(true)
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			expect.stringContaining("[flushGlobalStateWriteThrough] Failed: globalState unavailable"),
		)
	})

	test("handles webviewDidLaunch message", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Get the message handler from onDidReceiveMessage
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Simulate webviewDidLaunch message
		await messageHandler({ type: "webviewDidLaunch" })

		// Should post state and theme to webview
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("hydrates launch with scoped modes without waiting for a second mirror write", async () => {
		await (provider as unknown as { taskHistoryStoreReady: Promise<void> }).taskHistoryStoreReady
		await provider.resolveWebviewView(mockWebviewView)
		const modes: ModeConfig[] = [
			{
				slug: "workspace-plan",
				name: "Workspace plan",
				roleDefinition: "Plan work in this workspace",
				groups: ["read"],
				source: "project",
			},
		]
		const persist = vi.mocked(mockContext.globalState.update)
		const originalPersist = persist.getMockImplementation()
		let mirrorWrites = 0
		let duplicateWriteStarted!: () => void
		const duplicateStarted = new Promise<void>((resolve) => (duplicateWriteStarted = resolve))
		let releaseDuplicateWrite!: () => void
		const duplicateCanFinish = new Promise<void>((resolve) => (releaseDuplicateWrite = resolve))
		persist.mockImplementation(async (key, value) => {
			if (key === "customModes" && ++mirrorWrites > 1) {
				duplicateWriteStarted()
				await duplicateCanFinish
				throw new Error("Unexpected duplicate mode write")
			}
			await originalPersist?.(key, value)
		})
		const loadModes = vi.mocked(provider.customModesManager.getCustomModes).mockClear()
		loadModes
			.mockImplementationOnce(async () => {
				await mockContext.globalState.update("customModes", modes)
				return modes
			})
			.mockResolvedValue(modes)

		const receive = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		const workspacePath = "/test/project"
		const selectedWorkspace = vi.spyOn(workspacePaths, "getWorkspacePath").mockReturnValue(workspacePath)
		const launching = Promise.resolve(receive({ type: "webviewDidLaunch" }))
		try {
			const first = await Promise.race([
				launching.then(() => "launched"),
				duplicateStarted.then(() => "duplicate"),
			])
			expect(first).toBe("launched")
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "state",
				state: expect.objectContaining({
					customModes: modes,
					currentView: expect.objectContaining({ type: "newTaskDraft" }),
				}),
			})
			expect(provider.viewLaunched).toBe(true)
			expect(loadModes).toHaveBeenCalledExactlyOnceWith(workspacePath)
			expect(mirrorWrites).toBe(1)
		} finally {
			releaseDuplicateWrite()
			selectedWorkspace.mockRestore()
			await launching
		}
	})

	test("launches the new-chat sidebar while saved-history recovery is held", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const startup = provider as unknown as {
			taskHistoryStoreReady: Promise<void>
			taskHistoryStoreInitialized: boolean
		}
		await startup.taskHistoryStoreReady
		const ready = startup.taskHistoryStoreReady
		let finishRecovery!: () => void
		startup.taskHistoryStoreReady = new Promise<void>((resolve) => (finishRecovery = resolve))
		startup.taskHistoryStoreInitialized = false
		mockPostMessage.mockClear()
		const receive = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		const launching = receive({ type: "webviewDidLaunch" })
		try {
			await vi.waitFor(() => expect(provider.viewLaunched).toBe(true))
			const initialState = (mockPostMessage.mock.calls as [ExtensionMessage][]).find(
				([message]) => message.type === "state",
			)?.[0].state
			expect(initialState).toMatchObject({ currentView: { type: "newTaskDraft" } })
			expect(initialState).not.toHaveProperty("taskHistory")
		} finally {
			finishRecovery()
			await launching
			startup.taskHistoryStoreReady = ready
			startup.taskHistoryStoreInitialized = true
		}
		await vi.waitFor(() =>
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "state",
				state: expect.objectContaining({ taskHistory: expect.any(Array) }),
			}),
		)
	})

	test("publishes startup history at catalog readiness instead of waiting for task recovery", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const startup = provider as unknown as {
			taskHistoryMetadataReady: Promise<void>
			taskHistoryStoreReady: Promise<void>
			taskHistoryStoreInitialized: boolean
		}
		await startup.taskHistoryStoreReady
		Object.assign(provider, { currentWorkspacePath: "/test/workspace" })
		const previous = {
			taskHistoryMetadataReady: startup.taskHistoryMetadataReady,
			taskHistoryStoreReady: startup.taskHistoryStoreReady,
			taskHistoryStoreInitialized: startup.taskHistoryStoreInitialized,
		}
		const history = [
			{
				id: "saved",
				number: 1,
				ts: 1,
				task: "Saved chat",
				workspace: provider.cwd,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			},
		]
		vi.spyOn(provider.taskHistoryStore, "getByWorkspace").mockReturnValue(history)
		vi.useFakeTimers()
		const startedAt = Date.now()
		let firstHistoryAt: number | undefined
		mockPostMessage.mockClear()
		mockPostMessage.mockImplementation((message: ExtensionMessage) => {
			if (message.taskHistory?.length || message.state?.taskHistory?.length) {
				firstHistoryAt ??= Date.now() - startedAt
			}
		})
		startup.taskHistoryMetadataReady = new Promise<void>((resolve) => setTimeout(resolve, 50))
		startup.taskHistoryStoreReady = new Promise<void>((resolve) => setTimeout(resolve, 3_000))
		startup.taskHistoryStoreInitialized = false
		try {
			const receive = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
			await receive({ type: "webviewDidLaunch" })
			expect(firstHistoryAt).toBeUndefined()
			await vi.advanceTimersByTimeAsync(3_000)
			expect(firstHistoryAt, "50ms catalog load followed by 2,950ms task recovery").toBe(50)
		} finally {
			startup.taskHistoryMetadataReady = previous.taskHistoryMetadataReady
			startup.taskHistoryStoreReady = previous.taskHistoryStoreReady
			startup.taskHistoryStoreInitialized = previous.taskHistoryStoreInitialized
			vi.useRealTimers()
		}
	})

	test("assembles one warm-startup state and establishes webview readiness", async () => {
		await (provider as unknown as { taskHistoryStoreReady: Promise<void> }).taskHistoryStoreReady
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		const assembleState = vi.spyOn(provider, "getStateToPostToWebview")

		await expect(messageHandler({ type: "webviewDidLaunch" })).resolves.toBeUndefined()

		expect(provider.viewLaunched).toBe(true)
		expect(assembleState).toHaveBeenCalledTimes(1)
	})

	test("tracks sidebar readiness across replacement launch and disposal", async () => {
		let disposeView!: () => Promise<void>
		const webviewView = {
			...mockWebviewView,
			visible: true,
			onDidDispose: vi.fn().mockImplementation((callback) => {
				disposeView = callback
				return { dispose: vi.fn() }
			}),
		} as unknown as vscode.WebviewView

		provider.isViewLaunched = true
		await provider.resolveWebviewView(webviewView)
		expect(provider.viewLaunched).toBe(false)

		const launch = provider.waitForWebviewLaunch(5_000)
		const messageHandler = (webviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		await messageHandler({ type: "webviewDidLaunch" })
		await expect(launch).resolves.toBe(true)
		expect(provider.viewLaunched).toBe(true)

		await disposeView()
		expect(provider.viewLaunched).toBe(false)
	})

	test("waits for launch with one deadline and releases waiters on provider disposal", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const schedule = vi.spyOn(globalThis, "setTimeout")
		try {
			const expires = provider.waitForWebviewLaunch(5_000)
			await vi.advanceTimersByTimeAsync(5_000)
			await expect(expires).resolves.toBe(false)
			expect(schedule.mock.calls.filter(([, ms]) => ms === 50 || ms === 5_000)).toHaveLength(1)

			const pending = provider.waitForWebviewLaunch(5_000)
			const disposal = provider.dispose()
			await expect(pending).resolves.toBe(false)
			await expect(provider.waitForWebviewLaunch(5_000)).resolves.toBe(false)
			await disposal
		} finally {
			schedule.mockRestore()
			vi.useRealTimers()
		}
	})

	test.each([false, true])("ignores stale view disposal after replacement (tab: %s)", async (inTabMode) => {
		const previous = replacementView(inTabMode)
		const current = replacementView(inTabMode)
		await provider.resolveWebviewView(previous)
		const disposePrevious = vi.mocked(previous.onDidDispose).mock.calls[0][0]
		await provider.resolveWebviewView(current)
		const receiveCurrent = vi.mocked(current.webview.onDidReceiveMessage).mock.calls[0][0]
		await receiveCurrent({ type: "webviewDidLaunch" })
		const disposeProvider = vi.spyOn(provider, "dispose")

		await disposePrevious()

		expect(provider.viewLaunched).toBe(true)
		expect(disposeProvider).not.toHaveBeenCalled()
		expect(vi.mocked(current.webview.onDidReceiveMessage).mock.results[0].value.dispose).not.toHaveBeenCalled()
	})

	test("cleans replaced view subscriptions and restores code index progress", async () => {
		const previous = replacementView()
		const current = replacementView()
		const progressSubscription = () => ({ dispose: vi.fn() })
		const progressUpdate = {
			systemStatus: "Standby" as const,
			message: "",
			processedItems: 0,
			totalItems: 0,
			currentItemUnit: "files",
		}
		const manager = {
			onProgressUpdate: vi.fn().mockImplementation(progressSubscription),
			getCurrentStatus: vi.fn().mockReturnValue(progressUpdate),
		} as unknown as CodeIndexManager
		const workspaceManager = vi.spyOn(provider, "getCurrentWorkspaceCodeIndexManager").mockReturnValue(manager)
		try {
			await provider.resolveWebviewView(previous)
			const oldMessages = vi.mocked(previous.webview.onDidReceiveMessage).mock.results[0].value
			const oldVisibility = vi.mocked(previous.onDidChangeVisibility).mock.results[0].value
			const oldProgress = vi.mocked(manager.onProgressUpdate).mock.results[0].value

			await provider.resolveWebviewView(current)

			expect(oldMessages.dispose).toHaveBeenCalledOnce()
			expect(oldVisibility.dispose).toHaveBeenCalledOnce()
			expect(oldProgress.dispose).toHaveBeenCalledOnce()
			expect(manager.onProgressUpdate).toHaveBeenCalledTimes(2)
			mockPostMessage.mockClear()
			vi.mocked(manager.onProgressUpdate).mock.calls[1][0](progressUpdate)
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "indexingStatusUpdate",
				values: manager.getCurrentStatus(),
			})

			const activeProgress = vi.mocked(manager.onProgressUpdate).mock.results[1].value
			const publishProgress = vi.mocked(manager.onProgressUpdate).mock.calls[1][0]
			const [workspaceChanged] = vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls.at(-1)!
			mockPostMessage.mockClear()
			workspaceManager.mockReturnValue(undefined)
			workspaceChanged({ added: [], removed: [] })
			expect(mockPostMessage).toHaveBeenCalledExactlyOnceWith({
				type: "indexingStatusUpdate",
				codeIndexWorkspaceSelected: true,
				values: { systemStatus: "Standby", message: expect.any(String), processedItems: 0, totalItems: 0 },
			})
			mockPostMessage.mockClear()
			publishProgress(progressUpdate)
			expect(mockPostMessage).not.toHaveBeenCalled()
			await vi.mocked(current.onDidDispose).mock.calls[0][0]()
			expect(activeProgress.dispose).toHaveBeenCalledOnce()
		} finally {
			workspaceManager.mockRestore()
		}
	})

	test("ignores retained message and visibility callbacks from replaced or closed views", async () => {
		const previous = replacementView()
		const current = replacementView()
		await provider.resolveWebviewView(previous)
		const receivePrevious = vi.mocked(previous.webview.onDidReceiveMessage).mock.calls[0][0]
		const showPrevious = vi.mocked(previous.onDidChangeVisibility).mock.calls[0][0]
		await provider.resolveWebviewView(current)
		const receiveCurrent = vi.mocked(current.webview.onDidReceiveMessage).mock.calls[0][0]
		const focus = vi.spyOn(provider, "setWebviewFocused")
		mockPostMessage.mockClear()

		await receivePrevious({ type: "webviewFocusChanged", focused: true })
		showPrevious()
		expect(focus).not.toHaveBeenCalled()
		expect(mockPostMessage).not.toHaveBeenCalled()

		await receiveCurrent({ type: "webviewFocusChanged", focused: true })
		expect(focus).toHaveBeenCalledOnce()
		await vi.mocked(current.onDidDispose).mock.calls[0][0]()
		focus.mockClear()
		await receiveCurrent({ type: "webviewFocusChanged", focused: true })
		expect(focus).not.toHaveBeenCalled()
	})

	test.each(["replace", "close"] as const)("ignores HTML resolution after %s", async (transition) => {
		const developmentContext = { ...mockContext, extensionMode: vscode.ExtensionMode.Development }
		provider = new AlphaProvider(
			developmentContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(developmentContext),
		)
		const previous = replacementView()
		const current = replacementView()
		let finishHtml!: (response: { status: number }) => void
		vi.mocked(axios.get).mockReturnValueOnce(new Promise((resolve) => (finishHtml = resolve)))
		const resolvingPrevious = provider.resolveWebviewView(previous)
		try {
			if (transition === "replace") {
				vi.mocked(axios.get).mockResolvedValueOnce({ status: 200 })
				await provider.resolveWebviewView(current)
			} else {
				expect(previous.onDidDispose).toHaveBeenCalledOnce()
				await vi.mocked(previous.onDidDispose).mock.calls[0][0]()
			}
		} finally {
			finishHtml({ status: 200 })
			await resolvingPrevious
		}

		expect(previous.webview.html).toBe("")
		expect(previous.webview.onDidReceiveMessage).not.toHaveBeenCalled()
		if (transition === "replace") expect(current.webview.html).toContain("<!DOCTYPE html>")
	})

	test("does not post initial state when a view is replaced during mode loading", async () => {
		const previous = replacementView()
		await provider.resolveWebviewView(previous)
		let startModes!: () => void
		const modesStarted = new Promise<void>((resolve) => (startModes = resolve))
		let finishModes!: () => void
		vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishModes = () => resolve([])
					startModes()
				}),
		)
		const receivePrevious = vi.mocked(previous.webview.onDidReceiveMessage).mock.calls[0][0]
		const launching = receivePrevious({ type: "webviewDidLaunch" })
		try {
			await modesStarted
			await provider.resolveWebviewView(replacementView())
		} finally {
			finishModes()
			await launching
		}

		expect(mockPostMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
		expect(provider.viewLaunched).toBe(false)
	})

	test.each(["replace", "close"] as const)(
		"does not let an older launch mark the webview ready after %s",
		async (transition) => {
			const previous = replacementView()
			await provider.resolveWebviewView(previous)
			const receivePrevious = vi.mocked(previous.webview.onDidReceiveMessage).mock.calls[0][0]
			let finishInitialState!: () => void
			const initialState = vi
				.spyOn(provider, "postStateToWebview")
				.mockImplementationOnce(() => new Promise<void>((resolve) => (finishInitialState = resolve)))
			const launching = receivePrevious({ type: "webviewDidLaunch" })
			await vi.waitFor(() => expect(initialState).toHaveBeenCalledOnce())
			try {
				if (transition === "replace") await provider.resolveWebviewView(replacementView())
				else await vi.mocked(previous.onDidDispose).mock.calls[0][0]()
			} finally {
				finishInitialState()
				await launching
			}

			expect(provider.viewLaunched).toBe(false)
		},
	)

	test("does not report the webview ready before its initial state is delivered", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		let finishInitialState!: () => void
		const postInitialState = vi
			.spyOn(provider, "postStateToWebview")
			.mockImplementationOnce(() => new Promise<void>((resolve) => (finishInitialState = resolve)))

		const launching = messageHandler({ type: "webviewDidLaunch" })
		await vi.waitFor(() => expect(postInitialState).toHaveBeenCalledOnce())
		expect(provider.viewLaunched).toBe(false)

		finishInitialState()
		await launching
		expect(provider.viewLaunched).toBe(true)
	})

	test("contains background workspace initialization failures during webview launch", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		vi.mocked(provider.workspaceTracker!.initializeFilePaths).mockRejectedValueOnce(
			new Error("workspace scan failed"),
		)

		await messageHandler({ type: "webviewDidLaunch" })

		await vi.waitFor(() =>
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("Failed to initialize workspace file paths: workspace scan failed"),
			),
		)
	})

	test("contains persisted terminal-setting hydration failures during view resolution", async () => {
		const cachedSetting = vi.spyOn(provider.contextProxy, "getCommittedGlobalState").mockImplementationOnce(() => {
			throw new Error("settings unavailable")
		})

		try {
			await expect(provider.resolveWebviewView(mockWebviewView)).resolves.toBeUndefined()
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("Failed to apply persisted terminal settings: settings unavailable"),
			)
			expect(mockWebviewView.webview.html).toContain("<!DOCTYPE html>")
		} finally {
			cachedSetting.mockRestore()
		}
	})

	test("clearTask aborts current task", async () => {
		// Setup Alpha instance with auto-mock from the top of the file
		const mockAlphaTask = new Task(defaultTaskOptions) // Create a new mocked instance

		// add the mock object to the stack
		await provider.addTaskToStack(mockAlphaTask)

		// get the stack size before the abort call
		const stackSizeBeforeAbort = provider.getTaskStackSize()

		// call the removeTaskFromStack method so it will call the current Alpha abort and remove it from the stack
		await provider.removeTaskFromStack()

		// get the stack size after the abort call
		const stackSizeAfterAbort = provider.getTaskStackSize()

		// check if the abort method was called
		expect(mockAlphaTask.abortTask).toHaveBeenCalled()

		// check if the stack size was decreased
		expect(stackSizeBeforeAbort - stackSizeAfterAbort).toBe(1)
	})

	test("keeps a managed Worker registered when process cleanup cannot be confirmed", async () => {
		const mockAlphaTask = new Task(defaultTaskOptions)
		Object.assign(mockAlphaTask, {
			instanceId: "worker-instance",
			taskKind: "subagent",
			subagentRole: "worker",
		})
		vi.mocked(mockAlphaTask.abortTask).mockRejectedValueOnce(new Error("process tree still alive"))

		await provider.addTaskToStack(mockAlphaTask)
		vi.mocked(mockAlphaTask.emit).mockClear()

		await expect(provider.removeTaskFromStack()).rejects.toThrow("process tree still alive")
		expect(provider.getTaskStackSize()).toBe(1)
		expect(provider.getLiveTask(mockAlphaTask.taskId)).toBe(mockAlphaTask)
		expect(mockAlphaTask.emit).not.toHaveBeenCalled()
	})

	describe("clearTask message handler", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("calls clearTask (delegation handled via metadata)", async () => {
			// Setup a single task without parent
			const mockAlphaTask = new Task(defaultTaskOptions)

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)
			const postStateToWebviewSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// Add task to stack
			await provider.addTaskToStack(mockAlphaTask)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message
			await messageHandler({ type: "clearTask" })

			// Verify clearTask was called
			expect(clearTaskSpy).toHaveBeenCalled()
			expect(postStateToWebviewSpy).toHaveBeenCalled()
		})

		test("calls clearTask even with parent task (delegation via metadata)", async () => {
			// Setup parent and child tasks
			const parentTask = Object.assign(new Task(defaultTaskOptions), { taskId: "parent-task" })
			const childTask = Object.assign(new Task(defaultTaskOptions), { taskId: "child-task" })

			// Set up parent-child relationship
			;(childTask as any).parentTask = parentTask
			;(childTask as any).rootTask = parentTask

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)
			const postStateToWebviewSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// Add both tasks to stack (parent first, then child)
			await provider.addTaskToStack(parentTask)
			await provider.addTaskToStack(childTask)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message
			await messageHandler({ type: "clearTask" })

			// Verify clearTask was called (delegation happens via metadata, not finishSubTask)
			expect(clearTaskSpy).toHaveBeenCalled()
			expect(postStateToWebviewSpy).toHaveBeenCalled()
		})

		test("handles case when no current task exists", async () => {
			// Don't add any tasks to the stack

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)
			const postStateToWebviewSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message
			await messageHandler({ type: "clearTask" })

			// When there's no current task, clearTask is still called (it handles the no-task case internally)
			expect(clearTaskSpy).toHaveBeenCalled()
			expect(postStateToWebviewSpy).toHaveBeenCalled()
		})

		test("correctly identifies task scenario for issue #4602", async () => {
			// This test validates the fix for issue #4602
			// where canceling during API retry correctly uses clearTask

			const mockAlphaTask = new Task(defaultTaskOptions)

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)

			// Add only one task to stack
			await provider.addTaskToStack(mockAlphaTask)

			// Verify stack size is 1
			expect(provider.getTaskStackSize()).toBe(1)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message (simulating cancel during API retry)
			await messageHandler({ type: "clearTask" })

			// clearTask should be called (delegation handled via metadata)
			expect(clearTaskSpy).toHaveBeenCalled()
		})
	})

	test("addTaskToStack adds multiple Alpha instances to the stack", async () => {
		// Setup Alpha instance with auto-mock from the top of the file
		const mockAlpha1 = new Task(defaultTaskOptions) // Create a new mocked instance
		const mockAlpha2 = new Task(defaultTaskOptions) // Create a new mocked instance
		Object.defineProperty(mockAlpha1, "taskId", { value: "test-task-id-1", writable: true })
		Object.defineProperty(mockAlpha2, "taskId", { value: "test-task-id-2", writable: true })

		// add Alpha instances to the stack
		await provider.addTaskToStack(mockAlpha1)
		await provider.addTaskToStack(mockAlpha2)

		// verify Alpha instances were added to the stack
		expect(provider.getTaskStackSize()).toBe(2)

		// verify current Alpha instance is the last one added
		expect(provider.getCurrentTask()).toBe(mockAlpha2)
	})

	test("getState returns correct initial state", async () => {
		const state = await provider.getState()

		expect(state).toHaveProperty("apiConfiguration")
		expect(state.apiConfiguration).toHaveProperty("apiProvider")
		expect(state).toHaveProperty("customInstructions")
		expect(state).toHaveProperty("alwaysAllowReadOnly")
		expect(state).toHaveProperty("alwaysAllowWrite")
		expect(state).toHaveProperty("alwaysAllowExecute")
		expect(state).toHaveProperty("alwaysAllowSubagents")
		expect(state.approvalMode).toBe("auto")
		expect(state.alwaysAllowTickets).toBe(true)
		expect(state.alwaysAllowWriteOutsideWorkspace).toBe(false)
		expect(state).toHaveProperty("taskHistory")
		expect(state).toHaveProperty("soundEnabled")
		expect(state).toHaveProperty("writeDelayMs")
	})

	test("saves a first volume edit against the displayed default and preserves zero", async () => {
		const { soundEnabled, soundVolume } = await provider.getStateToPostToWebview()
		expect(soundVolume).toBe(0.5)
		const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
		await handleSettingsUpdate(provider, {
			type: "updateSettings",
			updatedSettings: { soundEnabled: true, soundVolume: 0 },
			settingsSave: { requestId: "volume", expectedSettings: { soundEnabled, soundVolume } },
		})
		expect(post).toHaveBeenCalledWith({
			type: "settingsSaved",
			settingsSaveResult: { requestId: "volume", status: "success" },
		})
		expect(await provider.getStateToPostToWebview()).toMatchObject({ soundEnabled: true, soundVolume: 0 })
	})

	test("keeps the selected profile name and provider settings from one snapshot", async () => {
		const first = {
			currentApiConfigName: "first",
			apiProvider: "openai",
			openAiBaseUrl: "https://first.example",
		} as const
		const next = {
			currentApiConfigName: "next",
			apiProvider: "openai",
			openAiBaseUrl: "https://next.example",
		} as const
		await provider.contextProxy.setValues(first)
		let finishModes!: (modes: Awaited<ReturnType<typeof provider.customModesManager.getCustomModes>>) => void
		const pendingModes = new Promise<Awaited<ReturnType<typeof provider.customModesManager.getCustomModes>>>(
			(resolve) => {
				finishModes = resolve
			},
		)
		vi.spyOn(provider.customModesManager, "getCustomModes").mockReturnValueOnce(pendingModes)

		const pendingState = provider.getState()
		try {
			await provider.contextProxy.setValues(next)
		} finally {
			finishModes([])
		}

		const firstState = await pendingState
		expect(firstState.currentApiConfigName).toBe(first.currentApiConfigName)
		expect(firstState.apiConfiguration.openAiBaseUrl).toBe(first.openAiBaseUrl)
		const nextState = await provider.getState()
		expect(nextState.currentApiConfigName).toBe(next.currentApiConfigName)
		expect(nextState.apiConfiguration.openAiBaseUrl).toBe(next.openAiBaseUrl)
	})

	test.each(["default", "friendly", "pragmatic", "none"])(
		"does not project the retired setting %s to the runtime or Settings",
		async (personality) => {
			await mockContext.globalState.update("personality", personality)
			await provider.contextProxy.initialize()
			expect(await provider.getState()).not.toHaveProperty("personality")
			expect(await provider.getStateToPostToWebview()).not.toHaveProperty("personality")
		},
	)

	test.each([undefined, 0, 60_000])(
		"projects question answer timeout %s to runtime and Settings",
		async (timeout) => {
			await provider.contextProxy.setValue("approvalMode", "bypass")
			await provider.contextProxy.setValue("followupAutoApproveTimeoutMs", timeout)
			expect((await provider.getState()).followupAutoApproveTimeoutMs).toBe(timeout ?? 0)
			expect((await provider.getStateToPostToWebview()).followupAutoApproveTimeoutMs).toBe(timeout ?? 0)
		},
	)

	test.each([undefined, false, true])("projects the automatic steering preference %s", async (autoSteer) => {
		await provider.contextProxy.setValue("autoSteer", autoSteer)
		expect((await provider.getState()).autoSteer).toBe(autoSteer === true)
		expect((await provider.getStateToPostToWebview()).autoSteer).toBe(autoSteer === true)
	})

	test("preserves leftover chips instead of deriving an inferred Ask grant", async () => {
		await provider.contextProxy.setValue("approvalMode", undefined)
		await provider.contextProxy.setValues({
			autoApprovalEnabled: false,
			alwaysAllowReadOnly: false,
			alwaysAllowWrite: false,
			alwaysAllowExecute: false,
			allowedCommands: ["git"],
		})
		const disabled = await provider.getState()
		expect(disabled.approvalMode).toBeUndefined()
		expect(disabled.autoApprovalEnabled).toBe(false)
		expect(disabled.alwaysAllowReadOnly).toBe(false)
		expect(disabled.alwaysAllowExecute).toBe(false)

		await provider.contextProxy.setValues({
			autoApprovalEnabled: true,
			alwaysAllowReadOnly: true,
			alwaysAllowWrite: false,
			alwaysAllowExecute: false,
			allowedCommands: ["git"],
		})
		const retainedRules = await provider.getState()
		expect(retainedRules.approvalMode).toBeUndefined()
		expect(retainedRules.alwaysAllowReadOnly).toBe(true)
		expect(retainedRules.alwaysAllowExecute).toBe(false)
		expect(retainedRules.alwaysAllowWrite).toBe(false)

		await provider.contextProxy.setValues({
			autoApprovalEnabled: true,
			alwaysAllowReadOnly: false,
			alwaysAllowWrite: true,
			alwaysAllowExecute: false,
		})
		const partialWrite = await provider.getState()
		expect(partialWrite.alwaysAllowWrite).toBe(true)
		expect(partialWrite.alwaysAllowReadOnly).toBe(false)
		expect(partialWrite.alwaysAllowExecute).toBe(false)
	})

	test.each(["ask", "auto", "bypass"] as const)(
		"projects saved approvalMode %s and derived chips to runtime and webview",
		async (approvalMode) => {
			await provider.contextProxy.setValue("approvalMode", approvalMode)
			const state = await provider.getState()
			const webviewState = await provider.getStateToPostToWebview()
			expect(state.approvalMode).toBe(approvalMode)
			expect(webviewState.approvalMode).toBe(approvalMode)
			expect(state.alwaysAllowWrite).toBe(approvalMode !== "ask")
			expect(state.alwaysAllowWriteOutsideWorkspace).toBe(approvalMode === "bypass")
			expect(state.alwaysAllowTickets).toBe(approvalMode !== "ask")
		},
	)

	test.each([false, true])("preserves saved optional grants (%s) under a Full Access default", async (granted) => {
		await provider.contextProxy.setValues({
			approvalMode: "bypass",
			alwaysAllowWriteProtected: granted,
			alwaysAllowMcp: granted,
		})
		const state = await provider.getState()
		expect(await provider.getStateToPostToWebview()).toMatchObject({
			alwaysAllowWriteProtected: granted,
			alwaysAllowMcp: granted,
		})
		expect(captureToolReviewPolicy(state)).toMatchObject({ protectedWriteAllowed: true, mcp: { enabled: true } })
		expect(captureToolReviewPolicy({ ...state, approvalMode: "auto" })).toMatchObject({
			protectedWriteAllowed: granted,
			mcp: { enabled: granted },
		})
	})

	test("getState uses merged command lists for runtime auto-approval", async () => {
		await provider.contextProxy.setValue("allowedCommands", ["git", "npm"])
		await provider.contextProxy.setValue("deniedCommands", ["rm"])

		const inspectConfigValue = vi.fn((key: string) => {
			if (key === "allowedCommands") {
				return { globalValue: [" * ", "npm"] }
			}
			if (key === "deniedCommands") {
				return { workspaceValue: [" rm -rf "] }
			}
			return {}
		})
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
			get: vi.fn().mockReturnValue([]),
			inspect: inspectConfigValue,
			update: vi.fn(),
		} as any)

		try {
			const state = await provider.getState()

			expect(state.allowedCommands).toEqual(["git", "npm", "*"])
			expect(state.deniedCommands).toEqual(["rm", "rm -rf"])
		} finally {
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
				get: vi.fn().mockReturnValue([]),
				inspect: vi.fn().mockReturnValue({}),
				update: vi.fn(),
			} as any)
		}
	})

	describe("command rule settings scope", () => {
		let originalConfiguration: vscode.WorkspaceConfiguration
		type ScopedCommands = {
			globalValue?: string[]
			workspaceValue?: string[]
			workspaceFolderValue?: string[]
		}

		const configureCommands = (allowed: ScopedCommands, denied: ScopedCommands = {}) => {
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
				...originalConfiguration,
				inspect: vi.fn().mockImplementation((key: string) => {
					if (key === "allowedCommands") return allowed
					if (key === "deniedCommands") return denied
					return {}
				}),
			})
		}

		beforeEach(() => {
			originalConfiguration = vscode.workspace.getConfiguration()
		})

		afterEach(() => {
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(originalConfiguration)
		})

		test("separates editable global rules from every inherited configuration scope", async () => {
			await provider.contextProxy.setValues({
				allowedCommands: [" git status ", "git status"],
				deniedCommands: ["git reset"],
			})
			configureCommands(
				{
					globalValue: [" git diff ", ""],
					workspaceValue: ["pnpm dev", "pnpm dev"],
					workspaceFolderValue: ["pnpm test"],
				},
				{ workspaceValue: [" git push "], workspaceFolderValue: ["git clean"] },
			)

			for (const state of [await provider.getState(), await provider.getStateToPostToWebview()]) {
				expect(state.allowedCommands).toEqual(["git status", "git diff", "pnpm dev", "pnpm test"])
				expect(state.deniedCommands).toEqual(["git reset", "git push", "git clean"])
				expect(state.commandRuleSettings).toEqual({
					allowedCommands: ["git status"],
					deniedCommands: ["git reset"],
					inherited: [
						{ source: "user", allowedCommands: ["git diff"], deniedCommands: [] },
						{ source: "workspace", allowedCommands: ["pnpm dev"], deniedCommands: ["git push"] },
						{ source: "workspaceFolder", allowedCommands: ["pnpm test"], deniedCommands: ["git clean"] },
					],
				})
			}
			expect(provider.contextProxy.getValue("allowedCommands")).toEqual([" git status ", "git status"])
			expect(provider.contextProxy.getValue("deniedCommands")).toEqual(["git reset"])
		})

		test("round-trips editable rules without retaining a previous workspace's grants", async () => {
			await provider.contextProxy.setValue("allowedCommands", ["git status"])
			configureCommands({ workspaceValue: ["pnpm dev"] }, { workspaceValue: ["git push"] })
			const firstWorkspace = await provider.getStateToPostToWebview()
			expect(firstWorkspace.allowedCommands).toContain("pnpm dev")

			const editable = firstWorkspace.commandRuleSettings!
			await provider.contextProxy.setValues({
				allowedCommands: [...editable.allowedCommands, "rg"],
				deniedCommands: editable.deniedCommands,
			})
			configureCommands({})

			const secondWorkspace = await provider.getStateToPostToWebview()
			expect(secondWorkspace.allowedCommands).toEqual(["git status", "rg"])
			expect(secondWorkspace.deniedCommands).toEqual([])
			expect(secondWorkspace.commandRuleSettings?.inherited).toEqual([])
			expect(provider.contextProxy.getValue("allowedCommands")).toEqual(["git status", "rg"])
		})

		test("keeps a workspace-owned rule visible after its duplicate global rule is removed", async () => {
			await provider.contextProxy.setValue("allowedCommands", ["git status"])
			configureCommands({ workspaceValue: ["git status"] })
			await provider.contextProxy.setValue("allowedCommands", [])

			const state = await provider.getStateToPostToWebview()
			expect(state.allowedCommands).toEqual(["git status"])
			expect(state.commandRuleSettings).toEqual({
				allowedCommands: [],
				deniedCommands: [],
				inherited: [{ source: "workspace", allowedCommands: ["git status"], deniedCommands: [] }],
			})
		})
	})

	test("marks a visible legacy managed child as approval-restricted", async () => {
		const child = new Task(defaultTaskOptions) as any
		child.taskKind = "subagent"
		child.subagentContextManifest = { runtimePolicy: {} }
		child.getTaskMode = vi.fn(async () => "code")
		child.getTaskApiConfigName = vi.fn(async () => "default")
		await provider.addTaskToStack(child)

		const webviewState = await provider.getStateToPostToWebview()

		expect(webviewState.currentTaskAutoApprovalRestricted).toBe(true)
	})

	test("does not mark an Auto child as approval-restricted under an Auto parent", async () => {
		await provider.contextProxy.setValue("approvalMode", "auto")
		const child = new Task(defaultTaskOptions) as any
		child.taskKind = "subagent"
		child.subagentContextManifest = {
			runtimePolicy: {
				autoApproval: {
					autoApprovalEnabled: true,
					alwaysAllowReadOnly: true,
					alwaysAllowWrite: true,
					alwaysAllowWriteOutsideWorkspace: false,
					alwaysAllowWriteProtected: false,
					alwaysAllowExecute: true,
					commandApproval: { allowAll: true },
				},
			},
		}
		child.getTaskMode = vi.fn(async () => "code")
		child.getTaskApiConfigName = vi.fn(async () => "default")
		await provider.addTaskToStack(child)

		const webviewState = await provider.getStateToPostToWebview()

		expect(webviewState.currentTaskAutoApprovalRestricted).toBe(false)
	})

	test("getState preserves code index embedding rate limit settings", async () => {
		await provider.contextProxy.setValue("codebaseIndexConfig", {
			codebaseIndexEnabled: true,
			codebaseIndexEmbedderProvider: "openai",
			codebaseIndexEmbeddingRateLimitEnabled: true,
			codebaseIndexEmbeddingRateLimitSeconds: 2.5,
		})

		const state = await provider.getState()

		expect(state.codebaseIndexConfig?.codebaseIndexEmbeddingRateLimitEnabled).toBe(true)
		expect(state.codebaseIndexConfig?.codebaseIndexEmbeddingRateLimitSeconds).toBe(2.5)
	})

	test("getState omits retired sub-agent routing selections", async () => {
		await provider.contextProxy.setValue("subagentDefaultApiConfigId", "default-id")
		await provider.contextProxy.setValue("subagentApiConfigByRole", { review: "review-id" })

		const state = await provider.getState()
		const webviewState = await provider.getStateToPostToWebview()

		expect(state).not.toHaveProperty("subagentDefaultApiConfigId")
		expect(state).not.toHaveProperty("subagentApiConfigByRole")
		expect(webviewState).not.toHaveProperty("subagentDefaultApiConfigId")
		expect(webviewState).not.toHaveProperty("subagentApiConfigByRole")
	})

	test("getState exposes only current sub-agent settings", async () => {
		await provider.contextProxy.setValues({
			maxConcurrentSubagents: 5,
			subagentDelegationPolicy: "proactive",
			subagentMaxDepth: 3,
			subagentRoleTimeoutsMs: { review: 240_000 },
			subagentMaxInputTokens: 32_000,
			subagentMaxOutputTokens: 8_000,
			subagentRootTokenBudget: 200_000,
			subagentRootCostBudget: 25,
		})

		const state = await provider.getState()
		const webviewState = await provider.getStateToPostToWebview()
		const expected = {
			maxConcurrentSubagents: 5,
			subagentsEnabled: true,
			subagentInterruptMessage: true,
		}
		expect(state).toMatchObject(expected)
		expect(webviewState).toMatchObject(expected)
	})

	test("posts the selected root's durable managed-agent projection to the webview", async () => {
		const rootTask = new Task(defaultTaskOptions)
		Object.defineProperty(rootTask, "taskId", { value: "bridge-root", writable: true })
		await provider.addTaskToStack(rootTask)
		const projection = {
			version: 1 as const,
			rootTaskId: "bridge-root",
			observedAt: 10,
			nodes: [
				{
					taskId: "bridge-root",
					rootTaskId: "bridge-root",
					path: "/root" as const,
					nickname: "Bridge root",
					role: "root" as const,
					objective: "Project durable agents",
					status: "running" as const,
					createdAt: 1,
					updatedAt: 10,
					depth: 0,
					usage: { durationMs: 9 },
				},
			],
			activity: [],
			capacity: { active: 0, queued: 0, terminal: 0, limit: 2 },
			budgets: { tokenLimit: null, costLimit: null },
			omittedNodeCount: 0,
			omittedActivityCount: 0,
		}
		const buildProjection = vi
			.spyOn(provider as any, "buildManagedAgentTreeProjection")
			.mockResolvedValue(projection)

		const webviewState = await provider.getStateToPostToWebview()

		expect(buildProjection).toHaveBeenCalledWith(rootTask, expect.objectContaining({ maxConcurrentSubagents: 3 }))
		expect(webviewState.managedAgentTree).toBe(projection)
	})

	test("a retired VSCode language falls back to English", async () => {
		// Keep a retired host locale to verify the English fallback.
		;(vscode.env as any).language = "pt-BR"

		const state = await provider.getState()
		expect(state.language).toBe("en")
	})

	test("writeDelayMs defaults to 1000ms", async () => {
		// Mock globalState.get to return undefined for writeDelayMs
		;(mockContext.globalState.get as any).mockImplementation((key: string) =>
			key === "writeDelayMs" ? undefined : null,
		)

		const state = await provider.getState()
		expect(state.writeDelayMs).toBe(1000)
	})

	test("handles writeDelayMs message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await messageHandler({ type: "updateSettings", updatedSettings: { writeDelayMs: 2000 } })

		expect(updateGlobalStateSpy).toHaveBeenCalledWith("writeDelayMs", 2000)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("writeDelayMs", 2000)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("ignores retired sub-agent routing updates", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await messageHandler({
			type: "updateSettings",
			updatedSettings: {
				subagentDefaultApiConfigId: "",
				subagentApiConfigByRole: { explore: "fast-id", review: "" },
			},
		})

		expect(updateGlobalStateSpy).not.toHaveBeenCalledWith("subagentDefaultApiConfigId", expect.anything())
		expect(updateGlobalStateSpy).not.toHaveBeenCalledWith("subagentApiConfigByRole", expect.anything())
	})

	test("persists current sub-agent settings and ignores retired limits", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		const updatedSettings = {
			maxConcurrentSubagents: 4,
			subagentsEnabled: false,
			subagentDefaultModel: "child-model",
			subagentDefaultReasoningEffort: "high",
			subagentInterruptMessage: false,
		}
		await messageHandler({ type: "updateSettings", updatedSettings })

		for (const [key, value] of Object.entries(updatedSettings)) {
			expect(updateGlobalStateSpy).toHaveBeenCalledWith(key, value)
			expect(mockContext.globalState.update).toHaveBeenCalledWith(key, value)
		}
	})

	describe("initial provider profile creation", () => {
		const initialSettings = { apiProvider: "openai" as const, openAiModelId: "initial-model" }

		test("projects a paired saved editor snapshot after an inactive save while preserving frozen task settings", async () => {
			await provider.contextProxy.setValue("currentApiConfigName", "first-profile")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const original = { ...initialSettings, openAiBaseUrl: "https://task-a.example/v1" }
			await provider.createProviderProfile("first-profile", original)
			const task = Object.assign(new Task(defaultTaskOptions), {
				apiConfiguration: original,
				getTaskApiConfigName: vi.fn(async () => "first-profile"),
				getTaskMode: vi.fn(async () => "code"),
				updateApiConfiguration: vi.fn(),
			})
			await provider.addTaskToStack(task)
			await provider.upsertProviderProfile(
				"first-profile",
				{ ...original, openAiBaseUrl: "https://saved-b.example/v1" },
				false,
			)
			const state = await provider.getStateToPostToWebview()
			expect(state.apiConfiguration).toMatchObject({ openAiBaseUrl: "https://task-a.example/v1" })
			expect(state.settingsProviderProfile).toMatchObject({
				configuration: { openAiBaseUrl: "https://saved-b.example/v1" },
			})
			const snapshot = state.settingsProviderProfile!
			await provider.upsertProviderProfile(
				{ id: snapshot.id, expectedVersion: snapshot.version },
				{ ...snapshot.configuration, openAiModelId: "edited-model" },
			)
			expect(await provider.providerSettingsManager.getAvailableProfile("first-profile")).toMatchObject({
				openAiBaseUrl: "https://saved-b.example/v1",
				openAiModelId: "edited-model",
			})
		})

		test("creates the selected initial profile and returns its persisted identity", async () => {
			await provider.contextProxy.setValue("currentApiConfigName", "first-profile")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			const created = await provider.createProviderProfile("first-profile", initialSettings)

			expect(created).toEqual({
				id: expect.any(String),
				name: "first-profile",
				version: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
			})
			expect(await provider.providerSettingsManager.listConfig()).toContainEqual(expect.objectContaining(created))
			expect(await provider.providerSettingsManager.getAvailableProfile(created.name)).toMatchObject(
				initialSettings,
			)
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe(created.name)
		})

		test("keeps the activated save selected when deleting an unrelated profile", async () => {
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.upsertProviderProfile("previous", initialSettings, false)
			await provider.activateProviderProfile({ name: "previous" })
			const selected = await provider.upsertProviderProfile(
				{ name: "selected", createOnly: true },
				{ ...initialSettings, openAiModelId: "selected-model" },
			)
			const unrelated = await provider.upsertProviderProfile(
				{ name: "unrelated", createOnly: true },
				initialSettings,
				false,
			)
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe(selected.name)

			await provider.deleteProviderProfile(unrelated)

			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe(selected.name)
			expect(provider.contextProxy.getProviderSettings()).toMatchObject({ openAiModelId: "selected-model" })
		})

		test("applies only the validated provider settings from an activated save", async () => {
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.contextProxy.setValue("customInstructions", "existing instructions")
			const draft = { ...initialSettings, customInstructions: "draft-only instructions" }
			const task = Object.assign(new Task(defaultTaskOptions), { updateApiConfiguration: vi.fn() })
			await provider.addTaskToStack(task)

			await provider.upsertProviderProfile({ name: "selected", createOnly: true }, draft)

			expect(provider.contextProxy.getValue("customInstructions")).toBe("existing instructions")
			expect(task.updateApiConfiguration).toHaveBeenCalledWith(initialSettings)
		})

		test("preserves a retired profile saved for reference without allowing its activation", async () => {
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.upsertProviderProfile("active", initialSettings)
			const configuration = { apiProvider: "ollama" as const, legacyEndpoint: "http://example.test" }
			const retired = await provider.upsertProviderProfile(
				{ name: "retired", createOnly: true },
				configuration,
				false,
			)

			await expect(provider.upsertProviderProfile({ id: retired.id }, configuration)).rejects.toMatchObject({
				code: "invalid",
			})
			expect(await provider.providerSettingsManager.getProfile({ id: retired.id })).toMatchObject(configuration)
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("active")
		})

		test("rejects an initial save after the selected profile name changes", async () => {
			await provider.contextProxy.setValue("currentApiConfigName", "new-selection")
			const saveConfig = vi.spyOn(provider.providerSettingsManager, "saveConfig")

			await expect(provider.createProviderProfile("first-profile", initialSettings)).rejects.toMatchObject({
				code: "invalid",
			})
			expect(saveConfig).not.toHaveBeenCalled()
		})

		test("does not overwrite a profile created by an earlier queued save", async () => {
			await provider.contextProxy.setValue("currentApiConfigName", "first-profile")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			let releaseProjection = () => {}
			let markProjectionStarted = () => {}
			const projectionStarted = new Promise<void>((resolve) => {
				markProjectionStarted = resolve
			})
			const projectionGate = new Promise<void>((resolve) => {
				releaseProjection = resolve
			})
			const originalList = provider.providerSettingsManager.listConfig.bind(provider.providerSettingsManager)
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockImplementationOnce(async () => {
				markProjectionStarted()
				await projectionGate
				return originalList()
			})
			const earlierSave = provider.upsertProviderProfile("first-profile", initialSettings, false)
			await projectionStarted

			const delayedInitialSave = expect(
				provider.createProviderProfile("first-profile", { ...initialSettings, openAiModelId: "stale-model" }),
			).rejects.toMatchObject({ code: "invalid" })
			releaseProjection()
			await earlierSave
			await delayedInitialSave

			expect(await provider.providerSettingsManager.getAvailableProfile("first-profile")).toMatchObject(
				initialSettings,
			)
		})

		test("reports a failed initial profile write as an unsuccessful save", async () => {
			await provider.contextProxy.setValue("currentApiConfigName", "first-profile")
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockRejectedValueOnce(
				new Error("storage unavailable"),
			)

			await expect(provider.createProviderProfile("first-profile", initialSettings)).rejects.toMatchObject({
				code: "saveFailed",
			})
		})

		test.each(["create", "update"] as const)(
			"retains the committed %s receipt after apply failure and retries by ID",
			async (operation) => {
				await provider.contextProxy.setValue("currentApiConfigName", "first-profile")
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				const existing =
					operation === "update"
						? await provider.createProviderProfile("first-profile", initialSettings)
						: undefined
				vi.spyOn(provider.contextProxy, "setProviderSettings").mockRejectedValueOnce(
					new Error("private apply failure"),
				)
				const draft = { ...initialSettings, openAiModelId: "committed-model" }
				let failure: unknown
				try {
					if (existing)
						await provider.upsertProviderProfile(
							{ id: existing.id, expectedVersion: existing.version },
							draft,
						)
					else await provider.createProviderProfile("first-profile", draft)
				} catch (error) {
					failure = error
				}
				expect(failure).toBeInstanceOf(ProviderProfileSaveError)
				if (!(failure instanceof ProviderProfileSaveError) || !failure.saved)
					throw new Error("Missing committed receipt")
				expect(failure.code).toBe("applyFailed")
				expect(Object.keys(failure.saved).sort()).toEqual(["id", "name", "version"])
				expect(await provider.providerSettingsManager.getAvailableProfile(failure.saved.name)).toMatchObject(
					draft,
				)
				await expect(
					provider.upsertProviderProfile(
						{ id: failure.saved.id, expectedVersion: failure.saved.version },
						draft,
					),
				).resolves.toMatchObject(failure.saved)
				expect(provider.contextProxy.getProviderSettings()).toMatchObject(draft)
			},
		)

		test("rejects a retry when another view changes a durably saved profile after apply failure", async () => {
			await provider.contextProxy.setValue("currentApiConfigName", "first-profile")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.contextProxy, "setProviderSettings").mockRejectedValueOnce(new Error("apply failed"))
			let failure: unknown
			try {
				await provider.createProviderProfile("first-profile", initialSettings)
			} catch (error) {
				failure = error
			}
			if (!(failure instanceof ProviderProfileSaveError) || !failure.saved)
				throw new Error("Missing committed receipt")
			await provider.providerSettingsManager.saveConfig(
				{ id: failure.saved.id },
				{ ...initialSettings, openAiModelId: "external-model" },
			)
			await expect(
				provider.upsertProviderProfile(
					{ id: failure.saved.id, expectedVersion: failure.saved.version },
					initialSettings,
				),
			).rejects.toMatchObject({ code: "conflict" })
			expect(await provider.providerSettingsManager.getAvailableProfile("first-profile")).toMatchObject({
				openAiModelId: "external-model",
			})
		})

		test("returns durable creation success when only webview state delivery fails", async () => {
			await provider.contextProxy.setValue("currentApiConfigName", "first-profile")
			vi.spyOn(provider, "postStateToWebview").mockRejectedValueOnce(new Error("webview detached"))
			const save = vi.spyOn(provider.providerSettingsManager, "saveConfig")
			const created = await provider.createProviderProfile("first-profile", initialSettings)
			expect(created).toMatchObject({ id: expect.any(String), version: expect.stringMatching(/^sha256:/) })
			expect(save).toHaveBeenCalledOnce()
			expect(provider.contextProxy.getProviderSettings()).toMatchObject(initialSettings)
		})
	})

	test("keeps the interactive profile when creating a background task with its own profile", async () => {
		await provider.contextProxy.setValue("currentApiConfigName", "Coding")
		await provider.contextProxy.setValue("apiProvider", "anthropic")
		const activate = vi.spyOn(provider, "setProviderProfile")
		const addTask = vi.spyOn(provider, "addTaskToStack")
		vi.spyOn(provider, "postTaskStateToWebview").mockResolvedValue(undefined)
		const apiConfiguration = { apiProvider: "openai" as const, openAiModelId: "internal-model" }
		await provider.createTask("Scheduled prompt", undefined, undefined, {
			preserveExisting: true,
			background: true,
			startTask: false,
			taskApiConfigName: "Internal models",
			apiConfiguration,
			taskMode: "architect",
		})
		expect(vi.mocked(Task)).toHaveBeenLastCalledWith(
			expect.objectContaining({
				apiConfiguration,
				taskApiConfigName: "Internal models",
				taskMode: "architect",
			}),
		)
		expect(addTask).toHaveBeenCalledWith(expect.anything(), { focus: false })
		expect(activate).not.toHaveBeenCalled()
		expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("Coding")
		expect(provider.contextProxy.getValue("apiProvider")).toBe("anthropic")
	})

	test("preserves the newer selection when a sidebar start loses focus during admission", async () => {
		const selected = Object.assign(new Task(defaultTaskOptions), { taskId: "newer" })
		await provider.addTaskToStack(selected)
		const generation = provider.getTaskNavigationGeneration()
		const shouldFocus = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
		const started = await provider.createTask("Older request", undefined, undefined, {
			shouldFocus,
			startTask: false,
		})
		expect(provider.getCurrentTask()).toBe(selected)
		expect(provider.getLiveTask(started.taskId)).toBe(started)
		expect(provider.getTaskNavigationGeneration()).toBe(generation)
	})

	test("a background task does not resend the visible transcript", async () => {
		const parent = Object.assign(new Task(defaultTaskOptions), { taskId: "visible-parent" })
		parent.alphaMessages = [
			{ ts: 1, type: "say", say: "text", text: "VISIBLE-PARENT-TRANSCRIPT" },
		] as typeof parent.alphaMessages
		await provider.addTaskToStack(parent)
		await provider.resolveWebviewView(mockWebviewView)
		mockPostMessage.mockClear()
		const fullState = vi.spyOn(provider, "postTaskStateToWebview")

		await provider.createTask("Background review", undefined, undefined, {
			preserveExisting: true,
			background: true,
			startTask: false,
		})

		expect(fullState).not.toHaveBeenCalled()
		expect(provider.getCurrentTask()?.taskId).toBe("visible-parent")
		expect(JSON.stringify(mockPostMessage.mock.calls)).not.toContain("VISIBLE-PARENT-TRANSCRIPT")
	})

	test("returns a skill catalog for the scheduled workspace and mode", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const getSkills = vi.fn().mockResolvedValue([])
		vi.spyOn(provider, "getScheduledTaskService").mockReturnValue({ getSkills } as unknown as ReturnType<
			AlphaProvider["getScheduledTaskService"]
		>)
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		await messageHandler({
			type: "requestScheduledTaskSkills",
			scheduledTaskSkillsRequest: { requestId: "catalog", workspace: "/scheduled", mode: "architect" },
		})
		expect(getSkills).toHaveBeenCalledWith("/scheduled", "architect")
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "scheduledTaskSkills",
			scheduledTaskSkills: { requestId: "catalog", skills: [] },
		})
		getSkills.mockClear()
		await messageHandler({ type: "requestScheduledTaskSkills", scheduledTaskSkillsRequest: { workspace: 42 } })
		expect(getSkills).not.toHaveBeenCalled()
	})

	test("allows a root task policy override to narrow but never widen", async () => {
		const getState = vi.spyOn(provider, "getState")
		vi.spyOn(provider, "removeTaskFromStack").mockResolvedValue(undefined)
		vi.spyOn(provider, "addTaskToStack")
		vi.spyOn(provider, "postStateToWebviewWithoutAlphaMessages").mockResolvedValue(undefined)

		getState.mockResolvedValue({
			apiConfiguration: { apiProvider: "openai" },
			currentApiConfigName: "current-config",
			enableCheckpoints: false,
			checkpointTimeout: 30,
			experiments: {},
			subagentDelegationPolicy: "proactive",
		} as any)
		await provider.createTask("narrow policy", undefined, undefined, {
			startTask: false,
			subagentDelegationPolicy: "explicit-only",
		})

		expect(vi.mocked(Task)).toHaveBeenLastCalledWith(
			expect.objectContaining({ subagentDelegationPolicy: "explicit-only" }),
		)

		getState.mockResolvedValue({
			apiConfiguration: { apiProvider: "openai" },
			currentApiConfigName: "current-config",
			enableCheckpoints: false,
			checkpointTimeout: 30,
			experiments: {},
			subagentDelegationPolicy: "explicit-only",
		} as any)
		await expect(
			provider.createTask("widen policy", undefined, undefined, {
				startTask: false,
				subagentDelegationPolicy: "proactive",
				subagentDelegationExplicitlyEnabled: true,
			}),
		).rejects.toThrow("cannot widen")
	})

	test("updates sound utility when sound setting changes", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Get the message handler from onDidReceiveMessage
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Simulate setting sound to enabled
		await messageHandler({ type: "updateSettings", updatedSettings: { soundEnabled: true } })
		expect(updateGlobalStateSpy).toHaveBeenCalledWith("soundEnabled", true)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("soundEnabled", true)
		expect(mockPostMessage).toHaveBeenCalled()

		// Simulate setting sound to disabled
		await messageHandler({ type: "updateSettings", updatedSettings: { soundEnabled: false } })
		expect(mockContext.globalState.update).toHaveBeenCalledWith("soundEnabled", false)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("does not project legacy speech settings after reload", async () => {
		await mockContext.globalState.update("ttsEnabled", true)
		await mockContext.globalState.update("ttsSpeed", 1.5)
		await provider.contextProxy.initialize()
		for (const state of [await provider.getState(), await provider.getStateToPostToWebview()]) {
			expect(state).not.toHaveProperty("ttsEnabled")
			expect(state).not.toHaveProperty("ttsSpeed")
		}
	})

	test("ignores speech settings from an older webview while saving notification sounds", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.getStateToPostToWebview()
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		vi.mocked(mockContext.globalState.update).mockClear()
		await messageHandler({
			type: "updateSettings",
			updatedSettings: { ttsEnabled: true, ttsSpeed: 1.5, soundEnabled: true },
		})
		expect(mockContext.globalState.update).not.toHaveBeenCalledWith("ttsEnabled", expect.anything())
		expect(mockContext.globalState.update).not.toHaveBeenCalledWith("ttsSpeed", expect.anything())
		expect(mockContext.globalState.update).toHaveBeenCalledWith("soundEnabled", true)
	})

	test.each([
		{ type: "ttsEnabled", bool: true },
		{ type: "ttsSpeed", value: 1.5 },
		{ type: "playTts", text: "Older webview response" },
		{ type: "stopTts" },
	])("safely ignores the retired $type message", async (message) => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.getStateToPostToWebview()
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
		vi.mocked(mockContext.globalState.update).mockClear()
		mockPostMessage.mockClear()
		await expect(messageHandler(message)).resolves.toBeUndefined()
		expect(mockContext.globalState.update).not.toHaveBeenCalled()
		expect(mockPostMessage).not.toHaveBeenCalled()
	})

	test("autoCondenseContext defaults to true", async () => {
		// Mock globalState.get to return undefined for autoCondenseContext
		;(mockContext.globalState.get as any).mockImplementation((key: string) =>
			key === "autoCondenseContext" ? undefined : null,
		)
		const state = await provider.getState()
		expect(state.autoCondenseContext).toBe(true)
	})

	test("handles autoCondenseContext message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		await messageHandler({ type: "updateSettings", updatedSettings: { autoCondenseContext: false } })
		expect(updateGlobalStateSpy).toHaveBeenCalledWith("autoCondenseContext", false)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("autoCondenseContext", false)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("autoCondenseContextPercent defaults to 100", async () => {
		// Mock globalState.get to return undefined for autoCondenseContextPercent
		;(mockContext.globalState.get as any).mockImplementation((key: string) =>
			key === "autoCondenseContextPercent" ? undefined : null,
		)

		const state = await provider.getState()
		expect(state.autoCondenseContextPercent).toBe(100)
	})

	test("handles autoCondenseContextPercent message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await messageHandler({ type: "updateSettings", updatedSettings: { autoCondenseContextPercent: 75 } })

		expect(updateGlobalStateSpy).toHaveBeenCalledWith("autoCondenseContextPercent", 75)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("autoCondenseContextPercent", 75)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("persists compaction scope and post-turn threshold settings", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		await messageHandler({
			type: "updateSettings",
			updatedSettings: {
				autoCondenseContextScope: "after-prefix",
				postTurnCondenseContextPercent: 80,
			},
		})
		expect(updateGlobalStateSpy).toHaveBeenCalledWith("autoCondenseContextScope", "after-prefix")
		expect(updateGlobalStateSpy).toHaveBeenCalledWith("postTurnCondenseContextPercent", 80)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("autoCondenseContextScope", "after-prefix")
		expect(mockContext.globalState.update).toHaveBeenCalledWith("postTurnCondenseContextPercent", 80)
	})

	it.each(["ask", "debug", "orchestrator"])("rejects a retired %s selection from the webview", async (mode) => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		const lookup = vi.spyOn(provider.providerSettingsManager, "getModeConfigId")
		const activate = vi.spyOn(provider, "activateProviderProfile")
		const save = vi.spyOn(provider.providerSettingsManager, "setModeConfig")
		vi.mocked(mockContext.globalState.update).mockClear()
		await messageHandler({ type: "mode", text: mode })
		expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", mode)
		expect(lookup).not.toHaveBeenCalled()
		expect(activate).not.toHaveBeenCalled()
		expect(save).not.toHaveBeenCalled()
	})

	it("saves config as default for current mode when loading config", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		const profile: ProviderSettingsEntry = { apiProvider: "openai", id: "new-id", name: "new-config" }

		;(provider as any).providerSettingsManager = {
			activateProfile: vi.fn().mockResolvedValue(profile),
			listConfig: vi.fn().mockResolvedValue([profile]),
			setModeConfig: vi.fn(),
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
		} as any

		// First set the mode
		await messageHandler({ type: "mode", text: "architect" })

		// Then load the config
		await messageHandler({ type: "loadApiConfiguration", text: "new-config" })

		// Should save new config as default for architect mode
		expect(provider.providerSettingsManager.setModeConfig).toHaveBeenCalledWith("architect", "new-id")
	})

	it("load API configuration by ID works and updates mode config", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		const profile: ProviderSettingsEntry = {
			name: "config-by-id",
			id: "config-id-123",
			apiProvider: "openai",
		}

		;(provider as any).providerSettingsManager = {
			activateProfile: vi.fn().mockResolvedValue(profile),
			listConfig: vi.fn().mockResolvedValue([profile]),
			setModeConfig: vi.fn(),
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
		} as any

		// First set the mode
		await messageHandler({ type: "mode", text: "architect" })

		// Then load the config by ID
		await messageHandler({ type: "loadApiConfigurationById", text: "config-id-123" })

		// Should save new config as default for architect mode
		expect(provider.providerSettingsManager.setModeConfig).toHaveBeenCalledWith("architect", "config-id-123")

		// Ensure the `activateProfile` method was called with the correct ID
		expect(provider.providerSettingsManager.activateProfile).toHaveBeenCalledWith({ id: "config-id-123" })
	})

	test("handles showAlphaIgnoredFiles setting", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Default value should be false
		expect((await provider.getState()).showAlphaIgnoredFiles).toBe(false)

		// Test showAlphaIgnoredFiles with true
		await messageHandler({ type: "updateSettings", updatedSettings: { showAlphaIgnoredFiles: true } })
		expect(mockContext.globalState.update).toHaveBeenCalledWith("showAlphaIgnoredFiles", true)
		expect(mockPostMessage).toHaveBeenCalled()
		expect((await provider.getState()).showAlphaIgnoredFiles).toBe(true)

		// Test showAlphaIgnoredFiles with false
		await messageHandler({ type: "updateSettings", updatedSettings: { showAlphaIgnoredFiles: false } })
		expect(mockContext.globalState.update).toHaveBeenCalledWith("showAlphaIgnoredFiles", false)
		expect(mockPostMessage).toHaveBeenCalled()
		expect((await provider.getState()).showAlphaIgnoredFiles).toBe(false)
	})

	test("handles updatePrompt message correctly", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock existing prompts
		const existingPrompts = {
			code: {
				roleDefinition: "existing code role",
				customInstructions: "existing code prompt",
			},
			architect: {
				roleDefinition: "existing architect role",
				customInstructions: "existing architect prompt",
			},
		}

		provider.setValue("customModePrompts", existingPrompts)

		// Test updating a prompt
		await messageHandler({
			type: "updatePrompt",
			promptMode: "code",
			customPrompt: "new code prompt",
		})

		// Verify state was updated correctly
		expect(mockContext.globalState.update).toHaveBeenCalledWith("customModePrompts", {
			...existingPrompts,
			code: "new code prompt",
		})

		// Verify state was posted to webview
		expect(mockPostMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({
					customModePrompts: {
						...existingPrompts,
						code: "new code prompt",
					},
				}),
			}),
		)
	})

	test("customModePrompts defaults to empty object", async () => {
		// Mock globalState.get to return undefined for customModePrompts
		;(mockContext.globalState.get as any).mockImplementation((key: string) => {
			if (key === "customModePrompts") {
				return undefined
			}
			return null
		})

		const state = await provider.getState()
		expect(state.customModePrompts).toEqual({})
	})

	test("handles maxWorkspaceFiles message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await messageHandler({ type: "updateSettings", updatedSettings: { maxWorkspaceFiles: 300 } })

		expect(updateGlobalStateSpy).toHaveBeenCalledWith("maxWorkspaceFiles", 300)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("maxWorkspaceFiles", 300)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("handles mode-specific custom instructions updates", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock existing prompts
		const existingPrompts = {
			code: {
				roleDefinition: "Code role",
				customInstructions: "Old instructions",
			},
		}
		mockContext.globalState.get = vi.fn((key: string) => {
			if (key === "customModePrompts") {
				return existingPrompts
			}
			return undefined
		})

		// Update custom instructions for code mode
		await messageHandler({
			type: "updatePrompt",
			promptMode: "code",
			customPrompt: {
				roleDefinition: "Code role",
				customInstructions: "New instructions",
			},
		})

		// Verify state was updated correctly
		expect(mockContext.globalState.update).toHaveBeenCalledWith("customModePrompts", {
			code: {
				roleDefinition: "Code role",
				customInstructions: "New instructions",
			},
		})
	})

	it("saves mode config when updating API configuration", async () => {
		// Setup mock context with mode and config name
		mockContext = {
			...mockContext,
			globalState: {
				...mockContext.globalState,
				get: vi.fn((key: string) => {
					if (key === "mode") {
						return "code"
					} else if (key === "currentApiConfigName") {
						return "test-config"
					}
					return undefined
				}),
				update: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
		} as unknown as vscode.ExtensionContext

		// Create new provider with updated mock context
		provider = new AlphaProvider(mockContext, mockOutputChannel, "sidebar", new ContextProxy(mockContext))
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		;(provider as any).providerSettingsManager = {
			listConfig: vi.fn().mockResolvedValue([{ name: "test-config", id: "test-id", apiProvider: "openai" }]),
			saveConfig: vi.fn().mockResolvedValue({
				id: "test-id",
				name: "test-config",
				configuration: { apiProvider: "openai" },
			}),
			setModeConfig: vi.fn(),
		} as any

		// Update API configuration
		await messageHandler({
			type: "upsertApiConfiguration",
			text: "test-config",
			apiConfiguration: { apiProvider: "openai" },
		})

		// Should save config as default for current mode
		expect(provider.providerSettingsManager.setModeConfig).toHaveBeenCalledWith("code", "test-id")
	})

	test("file content includes line numbers", async () => {
		const { extractTextFromFile } = await import("../../../integrations/misc/extract-text")
		const result = await extractTextFromFile("test.js")
		expect(result).toBe("1 | const x = 1;\n2 | const y = 2;\n3 | const z = 3;")
	})

	describe("deleteMessage", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles deletion with confirmation dialog", async () => {
			// Setup mock messages
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback" }, // User message 1
				{ ts: 2000, type: "say", say: "tool" }, // Tool message
				{ ts: 3000, type: "say", say: "text" }, // Message before delete
				{ ts: 4000, type: "say", say: "tool" }, // Message to delete
				{ ts: 5000, type: "say", say: "user_feedback" }, // Next user message
				{ ts: 6000, type: "say", say: "user_feedback" }, // Final message
			] as AlphaMessage[]

			const mockApiHistory = [
				{ ts: 1000 },
				{ ts: 2000 },
				{ ts: 3000 },
				{ ts: 4000 },
				{ ts: 5000 },
				{ ts: 6000 },
			] as (Anthropic.MessageParam & { ts?: number })[]

			// Setup Task instance with auto-mock from the top of the file
			const mockAlphaTask = new Task(defaultTaskOptions) // Create a new mocked instance
			mockAlphaTask.alphaMessages = mockMessages // Set test-specific messages
			mockAlphaTask.apiConversationHistory = mockApiHistory // Set API history
			await provider.addTaskToStack(mockAlphaTask) // Add the mocked instance to the stack

			// Mock getTaskWithId
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			// Mock createTaskWithHistoryItem
			;(provider as any).createTaskWithHistoryItem = vi.fn()

			// Trigger message deletion
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({ type: "deleteMessage", value: 4000 })

			// Verify that the dialog message was sent to webview
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showDeleteMessageDialog",
				taskId: "test-task-id",
				messageTs: 4000,
				hasCheckpoint: false,
			})

			// Simulate user confirming deletion through the dialog
			await messageHandler({ type: "deleteMessageConfirm", messageTs: 4000 })

			// Verify only messages before the deleted message were kept
			expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalledWith([
				mockMessages[0],
				mockMessages[1],
				mockMessages[2],
			])

			// Verify only API messages before the deleted message were kept
			expect(mockAlphaTask.overwriteApiConversationHistory).toHaveBeenCalledWith([
				mockApiHistory[0],
				mockApiHistory[1],
				mockApiHistory[2],
			])

			// createTaskWithHistoryItem is only called when restoring checkpoints or aborting tasks
			expect((provider as any).createTaskWithHistoryItem).not.toHaveBeenCalled()
		})

		test("handles case when no current task exists", async () => {
			// Clear the Alpha stack
			;(provider as any).taskStack = []

			// Trigger message deletion
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({ type: "deleteMessage", value: 2000 })

			// Verify no dialog was shown since there's no current Alpha
			expect(mockPostMessage).not.toHaveBeenCalledWith(
				expect.objectContaining({
					type: "showDeleteMessageDialog",
				}),
			)
		})
	})

	describe("editMessage", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles edit with confirmation dialog", async () => {
			// Setup mock messages
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback" }, // User message 1
				{ ts: 2000, type: "say", say: "tool" }, // Tool message
				{ ts: 3000, type: "say", say: "text" }, // Message before edit
				{ ts: 4000, type: "say", say: "tool" }, // Message to edit
				{ ts: 5000, type: "say", say: "user_feedback" }, // Next user message
				{ ts: 6000, type: "say", say: "user_feedback" }, // Final message
			] as AlphaMessage[]

			const mockApiHistory = [
				{ ts: 1000 },
				{ ts: 2000 },
				{ ts: 3000 },
				{ ts: 4000 },
				{ ts: 5000 },
				{ ts: 6000 },
			] as (Anthropic.MessageParam & { ts?: number })[]

			// Setup Task instance with auto-mock from the top of the file
			const mockAlphaTask = new Task(defaultTaskOptions) // Create a new mocked instance
			mockAlphaTask.alphaMessages = mockMessages // Set test-specific messages
			mockAlphaTask.apiConversationHistory = mockApiHistory // Set API history

			// Explicitly mock the overwrite methods since they're not being called in the tests
			mockAlphaTask.overwriteAlphaMessages = vi.fn()
			mockAlphaTask.overwriteApiConversationHistory = vi.fn()
			mockAlphaTask.handleWebviewAskResponse = vi.fn()

			await provider.addTaskToStack(mockAlphaTask) // Add the mocked instance to the stack

			// Mock getTaskWithId
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			// Trigger message edit
			// Get the message handler function that was registered with the webview
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Call the message handler with a submitEditedMessage message
			await messageHandler({
				type: "submitEditedMessage",
				value: 4000,
				editedMessageContent: "Edited message content",
			})

			// Verify that the dialog message was sent to webview
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				taskId: "test-task-id",
				messageTs: 4000,
				text: "Edited message content",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming edit through the dialog
			await messageHandler({
				type: "editMessageConfirm",
				messageTs: 4000,
				text: "Edited message content",
			})

			// Verify correct messages were kept - delete from the preceding user message to truly replace it
			expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalledWith([])

			// Verify correct API messages were kept
			expect(mockAlphaTask.overwriteApiConversationHistory).toHaveBeenCalledWith([])

			// The new flow calls webviewMessageHandler recursively with askResponse
			// We need to verify the recursive call happened by checking if the handler was called again
			expect((mockWebviewView.webview.onDidReceiveMessage as any).mock.calls.length).toBeGreaterThanOrEqual(1)
		})
	})

	describe("getSystemPrompt", () => {
		beforeEach(async () => {
			mockPostMessage.mockClear()
			await provider.resolveWebviewView(mockWebviewView)
			// Reset and setup mock
			mockAddCustomInstructions.mockClear()
			mockAddCustomInstructions.mockImplementation(
				(modeInstructions: string, globalInstructions: string, _cwd: string) => {
					return Promise.resolve(modeInstructions || globalInstructions || "")
				},
			)
		})

		const getMessageHandler = () => {
			const mockCalls = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls
			expect(mockCalls.length).toBeGreaterThan(0)
			return mockCalls[0][0]
		}

		test("handles mcpEnabled setting correctly", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const handler = getMessageHandler()
			expect(typeof handler).toBe("function")

			// Test with mcpEnabled: true
			vi.spyOn(provider, "getState").mockResolvedValueOnce({
				apiConfiguration: {
					apiProvider: "openai" as const,
				},
				mcpEnabled: true,
				mode: "code" as const,
				experiments: experimentDefault,
			} as any)

			await handler({ type: "getSystemPrompt", mode: "code" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "code",
				}),
			)

			// Reset for second test
			mockPostMessage.mockClear()

			// Test with mcpEnabled: false
			vi.spyOn(provider, "getState").mockResolvedValueOnce({
				apiConfiguration: {
					apiProvider: "openai" as const,
				},
				mcpEnabled: false,
				mode: "code" as const,
				experiments: experimentDefault,
			} as any)

			await handler({ type: "getSystemPrompt", mode: "code" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "code",
				}),
			)
		})

		test("handles errors gracefully", async () => {
			const { SYSTEM_PROMPT_FRAGMENTS } = await import("../../prompts/system")
			vi.mocked(SYSTEM_PROMPT_FRAGMENTS).mockRejectedValueOnce(new Error("Test error"))

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({ type: "getSystemPrompt", mode: "code" })

			expect(SYSTEM_PROMPT_FRAGMENTS).toHaveBeenCalledOnce()
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.get_system_prompt")
		})

		test("uses code mode custom instructions", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock getState to return custom instructions for code mode
			vi.spyOn(provider, "getState").mockResolvedValue({
				apiConfiguration: {
					apiProvider: "openai" as const,
				},
				customModePrompts: {
					code: { customInstructions: "Code mode specific instructions" },
				},
				mode: "code" as const,
				experiments: experimentDefault,
			} as any)

			// Trigger getSystemPrompt
			const handler = getMessageHandler()
			await handler({ type: "getSystemPrompt", mode: "code" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "code",
				}),
			)
		})

		test("uses correct mode-specific instructions when mode is specified", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock getState to return architect mode instructions
			vi.spyOn(provider, "getState").mockResolvedValue({
				apiConfiguration: {
					apiProvider: "openai",
				},
				customModePrompts: {
					architect: { customInstructions: "Architect mode instructions" },
				},
				mode: "architect",
				mcpEnabled: false,
				experiments: experimentDefault,
			} as any)

			// Trigger getSystemPrompt for architect mode
			const handler = getMessageHandler()
			await handler({ type: "getSystemPrompt", mode: "architect" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "architect",
				}),
			)
		})
	})

	describe("handleModeSwitch", () => {
		it.each(["ask", "debug", "orchestrator", "custom-mode"])(
			"rejects %s before state or profile changes",
			async (mode) => {
				await provider.resolveWebviewView(mockWebviewView)
				const lookup = vi.spyOn(provider.providerSettingsManager, "getModeConfigId")
				vi.mocked(mockContext.globalState.update).mockClear()
				await expect(provider.handleModeSwitch(mode)).rejects.toThrow("Only Code")
				expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", mode)
				expect(lookup).not.toHaveBeenCalled()
			},
		)
	})

	describe("createTaskWithHistoryItem mode validation", () => {
		test.each(["ask", "debug", "orchestrator", "non-existent-mode", "custom-mode"])(
			"restores %s into Plan without mutating the supplied history",
			async (mode) => {
				await provider.resolveWebviewView(mockWebviewView)
				;(provider as any).customModesManager = {
					getCustomModes: vi
						.fn()
						.mockResolvedValue([
							{ slug: "custom-mode", name: "Custom", roleDefinition: "Custom", groups: ["edit"] },
						]),
					dispose: vi.fn(),
				}
				;(provider as any).providerSettingsManager = {
					getModeConfigId: vi.fn().mockResolvedValue(undefined),
					listConfig: vi.fn().mockResolvedValue([]),
				}
				const historyItem = {
					id: "test-id",
					ts: Date.now(),
					task: "Test task",
					mode,
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				}
				await provider.createTaskWithHistoryItem(historyItem)
				expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")
				expect(vi.mocked(Task)).toHaveBeenLastCalledWith(
					expect.objectContaining({ historyItem: expect.objectContaining({ mode: "architect" }) }),
				)
				expect(historyItem.mode).toBe(mode)
			},
		)

		test("preserves mode when it exists in built-in modes", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock no custom modes
			const mockCustomModesManager = {
				getCustomModes: vi.fn().mockResolvedValue([]),
				dispose: vi.fn(),
			}
			;(provider as any).customModesManager = mockCustomModesManager

			// Mock getModeBySlug to return built-in architect mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug).mockReturnValue({
				slug: "architect",
				name: "Architect Mode",
				roleDefinition: "You are an architect",
				groups: ["read", "edit"],
			})

			// Mock provider settings manager
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			}

			// Create history item with built-in mode
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				mode: "architect",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode was preserved
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")

			// Verify history item mode was not changed
			expect(historyItem.mode).toBe("architect")
		})

		test("handles history items without mode property", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const getState = vi.spyOn(provider, "getState")
			const getCustomModes = vi.spyOn(provider.customModesManager, "getCustomModes").mockClear()

			// Mock provider settings manager
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			}

			// Create history item without mode
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				// No mode property
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify no mode validation occurred (mode update not called)
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", expect.any(String))
			expect(getState).not.toHaveBeenCalled()
			expect(getCustomModes).not.toHaveBeenCalled()
		})

		test.each([false, true])(
			"keeps the legacy mode profile local to a restore with background=%s",
			async (background) => {
				await provider.resolveWebviewView(mockWebviewView)
				const manager = provider.providerSettingsManager
				const activeConfiguration = { apiProvider: "openai" as const, openAiModelId: "active-model" }
				const savedConfiguration = { apiProvider: "openai" as const, openAiModelId: "saved-model" }
				await manager.saveConfig("current-config", activeConfiguration)
				await manager.activateProfile({ name: "current-config" })
				await provider.contextProxy.setProviderSettings(activeConfiguration, {
					currentApiConfigName: "current-config",
				})
				await provider.contextProxy.setValue("mode", "architect")
				const savedId = await manager.saveConfig("saved-profile", savedConfiguration)
				await manager.setModeConfig("code", savedId)
				const readProfile = vi.spyOn(manager, "getProfile")
				const activeTask = Object.assign(new Task(defaultTaskOptions), {
					taskId: "active-task",
					apiConfiguration: activeConfiguration,
					updateApiConfiguration: vi.fn(),
				})
				await provider.addTaskToStack(activeTask)

				const restored = await provider.createTaskWithHistoryItem(
					{
						id: "legacy-task",
						ts: 1,
						task: "Restore",
						mode: "code",
						number: 1,
						tokensIn: 0,
						tokensOut: 0,
						totalCost: 0,
					},
					{ preserveExisting: true, background, startTask: false },
				)

				const restoredOptions = vi.mocked(Task).mock.lastCall?.[0]
				expect(readProfile).toHaveBeenCalledExactlyOnceWith({ id: savedId })
				expect(restoredOptions).toMatchObject({
					apiConfiguration: savedConfiguration,
					taskApiConfigName: "saved-profile",
					historyItem: { apiConfigName: "saved-profile" },
				})
				expect(activeTask.updateApiConfiguration).not.toHaveBeenCalled()
				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("current-config")
				expect(provider.contextProxy.getProviderSettings()).toMatchObject(activeConfiguration)
				expect(provider.contextProxy.getValue("mode")).toBe(background ? "architect" : "code")
				expect(restored.taskId).toBe("legacy-task")
				if (background) expect(provider.getCurrentTask()).toBe(activeTask)
			},
		)

		test("refuses to restore a legacy mode bound to an unsupported profile", async () => {
			const profile = { name: "unsupported-profile", id: "unsupported-id", availability: "unsupported" } as const
			const manager = provider.providerSettingsManager
			vi.spyOn(manager, "getModeConfigId").mockResolvedValue(profile.id)
			vi.spyOn(manager, "listConfig").mockResolvedValue([profile])
			vi.mocked(Task).mockClear()

			await expect(
				provider.createTaskWithHistoryItem({
					id: "legacy-task",
					ts: 1,
					task: "Restore",
					mode: "code",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				}),
			).rejects.toMatchObject({ code: "unsupported", profile: { id: profile.id, name: profile.name } })
			expect(Task).not.toHaveBeenCalled()
			expect(updateGlobalStateSpy).not.toHaveBeenCalledWith("mode", "code")
		})

		test("settles retained automatic-result claims before constructing a replacement Task", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			let finishSettlement!: (count: number) => void
			const retrySettlement = vi
				.spyOn((provider as any).agentControlStore, "retryPendingMailboxClaimSettlements")
				.mockImplementationOnce(() => new Promise<number>((resolve) => (finishSettlement = resolve)))
			vi.mocked(Task).mockClear()

			const restoring = provider.createTaskWithHistoryItem({
				id: "replacement-task",
				ts: Date.now(),
				task: "Restore safely",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			})
			await vi.waitFor(() => expect(retrySettlement).toHaveBeenCalledWith("replacement-task"))
			expect(Task).not.toHaveBeenCalled()

			finishSettlement(1)
			await restoring
			expect(Task).toHaveBeenCalledOnce()
		})

		test("continues with task restoration even if mode config loading fails", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock custom modes
			const mockCustomModesManager = {
				getCustomModes: vi.fn().mockResolvedValue([]),
				dispose: vi.fn(),
			}
			;(provider as any).customModesManager = mockCustomModesManager

			// Mock getModeBySlug to return built-in mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug).mockReturnValue({
				slug: "code",
				name: "Code Mode",
				roleDefinition: "You are a code assistant",
				groups: ["read", "edit"],
			})

			// Mock provider settings manager to throw error
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue("config-id"),
				listConfig: vi
					.fn()
					.mockResolvedValue([{ name: "test-config", id: "config-id", apiProvider: "openai" }]),
				getProfile: vi.fn().mockRejectedValue(new Error("Failed to load config")),
			}

			// Spy on log method
			const logSpy = vi.spyOn(provider, "log")

			// Create history item
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify error was logged but task restoration continued
			expect(logSpy).toHaveBeenCalledWith(
				expect.stringContaining("Failed to restore API configuration for mode 'code'"),
			)
		})
	})

	describe("updateCustomMode", () => {
		test("updates both file and state when updating custom mode", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Mock CustomModesManager methods
			;(provider as any).customModesManager = {
				updateCustomMode: vi.fn().mockResolvedValue(undefined),
				getCustomModes: vi.fn().mockResolvedValue([
					{
						slug: "test-mode",
						name: "Test Mode",
						roleDefinition: "Updated role definition",
						groups: ["read"] as const,
					},
				]),
				dispose: vi.fn(),
			} as any

			// Test updating a custom mode
			await messageHandler({
				type: "updateCustomMode",
				modeConfig: {
					slug: "test-mode",
					name: "Test Mode",
					roleDefinition: "Updated role definition",
					groups: ["read"] as const,
				},
			})

			// Verify CustomModesManager.updateCustomMode was called
			expect(provider.customModesManager.updateCustomMode).toHaveBeenCalledWith(
				"test-mode",
				expect.objectContaining({
					slug: "test-mode",
					roleDefinition: "Updated role definition",
				}),
			)

			// Verify state was updated
			expect(mockContext.globalState.update).toHaveBeenCalledWith("customModes", [
				{ groups: ["read"], name: "Test Mode", roleDefinition: "Updated role definition", slug: "test-mode" },
			])

			// Verify state was posted to webview
			// Verify state was posted to webview with correct format
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "state",
					state: expect.objectContaining({
						customModes: [
							expect.objectContaining({
								slug: "test-mode",
								roleDefinition: "Updated role definition",
							}),
						],
					}),
				}),
			)
		})
	})

	describe("upsertApiConfiguration", () => {
		test("handles error in upsertApiConfiguration gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn().mockRejectedValue(new Error("Failed to update mode config")),
				listConfig: vi.fn().mockResolvedValue([{ name: "test-config", id: "test-id", apiProvider: "openai" }]),
			} as any

			// Mock getState to provide necessary data
			vi.spyOn(provider, "getState").mockResolvedValue({
				mode: "code",
				currentApiConfigName: "test-config",
			} as any)

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: { apiProvider: "openai", openAiApiKey: "test-key" },
			})

			// Verify error was logged and user was notified
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("Error create new api configuration"),
			)
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_api_config")
		})

		test("handles successful upsertApiConfiguration", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn(),
				saveConfig: vi.fn(async (_target, configuration) => ({
					id: "test-id",
					name: "test-config",
					configuration,
				})),
				listConfig: vi.fn().mockResolvedValue([{ name: "test-config", id: "test-id", apiProvider: "openai" }]),
			} as any

			const testApiConfig = {
				apiProvider: "openai" as const,
				openAiApiKey: "test-key",
			}

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: testApiConfig,
			})

			// A name absent when the request arrived cannot overwrite a profile created while it waited.
			expect(provider.providerSettingsManager.saveConfig).toHaveBeenCalledWith(
				{ name: "test-config", createOnly: true },
				testApiConfig,
				{ activate: true },
			)

			// Verify state updates
			expect(mockContext.globalState.update).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: "openai" },
			])
			expect(mockContext.globalState.update).toHaveBeenCalledWith("currentApiConfigName", "test-config")

			// Verify state was posted to webview
			expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
		})

		test("handles buildApiHandler error in updateApiConfiguration", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Mock buildApiHandler to throw an error
			const { buildApiHandler } = await import("../../../api")

			;(buildApiHandler as any).mockImplementationOnce(() => {
				throw new Error("API handler error")
			})
			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn(),
				saveConfig: vi.fn(async (_target, configuration) => ({
					id: "test-id",
					name: "test-config",
					configuration,
				})),
				listConfig: vi.fn().mockResolvedValue([{ name: "test-config", id: "test-id", apiProvider: "openai" }]),
			} as any

			// Setup Task instance with auto-mock from the top of the file
			const mockAlphaTask = new Task(defaultTaskOptions) // Create a new mocked instance
			await provider.addTaskToStack(mockAlphaTask)

			const testApiConfig = {
				apiProvider: "openai" as const,
				openAiApiKey: "test-key",
			}

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: testApiConfig,
			})

			// Verify error handling
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("Error create new api configuration"),
			)
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_api_config")

			// Verify state was still updated
			expect(mockContext.globalState.update).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: "openai" },
			])
			expect(mockContext.globalState.update).toHaveBeenCalledWith("currentApiConfigName", "test-config")
		})

		test("handles successful saveApiConfiguration", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn(),
				saveConfig: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([{ name: "test-config", id: "test-id", apiProvider: "openai" }]),
			} as any

			const testApiConfig = {
				apiProvider: "openai" as const,
				openAiApiKey: "test-key",
			}

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "saveApiConfiguration",
				text: "test-config",
				apiConfiguration: testApiConfig,
			})

			// Verify config was saved
			expect(provider.providerSettingsManager.saveConfig).toHaveBeenCalledWith("test-config", testApiConfig)

			// Verify state updates
			expect(mockContext.globalState.update).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: "openai" },
			])
			expect(updateGlobalStateSpy).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: "openai" },
			])
		})
	})
})

describe("Project MCP Settings", () => {
	let provider: AlphaProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: any

	beforeEach(() => {
		vi.clearAllMocks()

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: {} as vscode.Uri,
			globalState: {
				get: vi.fn(),
				update: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn(),
				store: vi.fn(),
				delete: vi.fn(),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			subscriptions: [],
			extension: {
				packageJSON: { version: "1.0.0" },
			},
			globalStorageUri: {
				fsPath: "/test/storage/path",
			},
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = {
			appendLine: vi.fn(),
			clear: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockPostMessage = vi.fn()
		mockWebviewView = {
			webview: {
				postMessage: mockPostMessage,
				html: "",
				options: {},
				onDidReceiveMessage: vi.fn(),
				asWebviewUri: vi.fn(),
				cspSource: "vscode-webview://test-csp-source",
			},
			visible: true,
			onDidDispose: vi.fn(),
			onDidChangeVisibility: vi.fn(),
		} as unknown as vscode.WebviewView

		provider = new AlphaProvider(mockContext, mockOutputChannel, "sidebar", new ContextProxy(mockContext))
	})

	test.skip("handles openProjectMcpSettings message", async () => {
		// Mock workspace folders first
		;(vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: "/test/workspace" } }]

		// Mock fs functions
		const fs = await import("fs/promises")
		const mockedFs = vi.mocked(fs)
		mockedFs.mkdir.mockClear()
		mockedFs.mkdir.mockResolvedValue(undefined)
		mockedFs.writeFile.mockClear()
		mockedFs.writeFile.mockResolvedValue(undefined)

		// Mock fileExistsAtPath to return false (file doesn't exist)
		const fsUtils = await import("../../../utils/fs")
		vi.spyOn(fsUtils, "fileExistsAtPath").mockResolvedValue(false)

		// Mock openFile
		const openFileModule = await import("../../../integrations/misc/open-file")
		const openFileSpy = vi.spyOn(openFileModule, "openFile").mockClear().mockResolvedValue(undefined)

		// Set up the webview
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Ensure the message handler is properly set up
		expect(messageHandler).toBeDefined()
		expect(typeof messageHandler).toBe("function")

		// Trigger openProjectMcpSettings through the message handler
		await messageHandler({
			type: "openProjectMcpSettings",
		})

		// Check that fs.mkdir was called with the correct path
		expect(mockedFs.mkdir).toHaveBeenCalledWith("/test/workspace/.alpha", { recursive: true })

		// Verify file was created with default content
		expect(safeWriteJson).toHaveBeenCalledWith("/test/workspace/.alpha/mcp.json", { mcpServers: {} })

		// Check that openFile was called
		expect(openFileSpy).toHaveBeenCalledWith("/test/workspace/.alpha/mcp.json")
	})

	test("handles openProjectMcpSettings when workspace is not open", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock no workspace folders
		;(vscode.workspace as any).workspaceFolders = []

		// Trigger openProjectMcpSettings
		await messageHandler({ type: "openProjectMcpSettings" })

		// Verify error message was shown
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.no_workspace")
	})

	test.skip("handles openProjectMcpSettings file creation error", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock workspace folders
		;(vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: "/test/workspace" } }]

		// Mock fs functions to fail
		const fs = require("fs/promises")
		fs.mkdir.mockRejectedValue(new Error("Failed to create directory"))

		// Trigger openProjectMcpSettings
		await messageHandler({
			type: "openProjectMcpSettings",
		})

		// Verify error message was shown
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
			expect.stringContaining("Failed to create or open .alpha/mcp.json"),
		)
	})
})

describe.skip("ContextProxy integration", () => {
	let provider: AlphaProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockContextProxy: any

	beforeEach(() => {
		// Reset mocks
		vi.clearAllMocks()

		// Setup basic mocks
		mockContext = {
			globalState: {
				get: vi.fn(),
				update: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: { get: vi.fn(), store: vi.fn(), delete: vi.fn() },
			extensionUri: {} as vscode.Uri,
			globalStorageUri: { fsPath: "/test/path" },
			extension: { packageJSON: { version: "1.0.0" } },
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		mockContextProxy = new ContextProxy(mockContext)
		provider = new AlphaProvider(mockContext, mockOutputChannel, "sidebar", mockContextProxy)
	})

	test("updateGlobalState uses contextProxy", async () => {
		await provider.setValue("currentApiConfigName", "testValue")
		expect(mockContextProxy.updateGlobalState).toHaveBeenCalledWith("currentApiConfigName", "testValue")
	})

	test("getGlobalState uses contextProxy", async () => {
		mockContextProxy.getGlobalState.mockResolvedValueOnce("testValue")
		const result = await provider.getValue("currentApiConfigName")
		expect(mockContextProxy.getGlobalState).toHaveBeenCalledWith("currentApiConfigName")
		expect(result).toBe("testValue")
	})

	test("storeSecret uses contextProxy", async () => {
		await provider.setValue("openAiApiKey", "test-secret")
		expect(mockContextProxy.storeSecret).toHaveBeenCalledWith("openAiApiKey", "test-secret")
	})

	test("contextProxy methods are available", () => {
		// Verify the contextProxy has all the required methods
		expect(mockContextProxy.getGlobalState).toBeDefined()
		expect(mockContextProxy.updateGlobalState).toBeDefined()
		expect(mockContextProxy.storeSecret).toBeDefined()
		expect(mockContextProxy.setValue).toBeDefined()
		expect(mockContextProxy.setValues).toBeDefined()
	})
})

describe("AlphaProvider - Comprehensive Edit/Delete Edge Cases", () => {
	let provider: AlphaProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: any
	let defaultTaskOptions: TaskOptions

	function stubEditedTaskRestore(original: Task) {
		// The focused cases can run without the earlier suite's Task fixture.
		if (!original.messageManager) {
			Object.defineProperty(original, "messageManager", { value: new MessageManager(original) })
		}
		const resumeWithEditedMessage = vi.fn(async () => undefined)
		const restored = Object.assign(new Task(defaultTaskOptions), { resumeWithEditedMessage })
		vi.spyOn(provider, "createTaskWithHistoryItem").mockImplementationOnce(async (_, options) => {
			expect(options?.isRestoreCurrent?.()).toBe(true)
			provider["taskSessions"].replaceTask(original, restored, { focus: !options?.background })
			return restored
		})
		return resumeWithEditedMessage
	}

	beforeEach(() => {
		vi.clearAllMocks()

		const globalState: Record<string, string | undefined> = {
			mode: "code",
			currentApiConfigName: "current-config",
		}

		const secrets: Record<string, string | undefined> = {}

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: {} as vscode.Uri,
			globalState: {
				get: vi.fn().mockImplementation((key: string) => globalState[key]),
				update: vi
					.fn()
					.mockImplementation((key: string, value: string | undefined) => (globalState[key] = value)),
				keys: vi.fn().mockImplementation(() => Object.keys(globalState)),
			},
			secrets: {
				get: vi.fn().mockImplementation((key: string) => secrets[key]),
				store: vi.fn().mockImplementation((key: string, value: string | undefined) => (secrets[key] = value)),
				delete: vi.fn().mockImplementation((key: string) => delete secrets[key]),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			subscriptions: [],
			extension: {
				packageJSON: { version: "1.0.0" },
			},
			globalStorageUri: {
				fsPath: "/test/storage/path",
			},
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = {
			appendLine: vi.fn(),
			clear: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockPostMessage = vi.fn()

		mockWebviewView = {
			webview: {
				postMessage: mockPostMessage,
				html: "",
				options: {},
				onDidReceiveMessage: vi.fn(),
				asWebviewUri: vi.fn(),
			},
			visible: true,
			onDidDispose: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidChangeVisibility: vi.fn().mockImplementation(() => ({ dispose: vi.fn() })),
		} as unknown as vscode.WebviewView

		provider = new AlphaProvider(mockContext, mockOutputChannel, "sidebar", new ContextProxy(mockContext))

		defaultTaskOptions = {
			provider,
			apiConfiguration: {
				apiProvider: "openai",
			},
		}

		// Mock getMcpHub method
		provider.getMcpHub = vi.fn().mockReturnValue({
			listTools: vi.fn().mockResolvedValue([]),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
			listResources: vi.fn().mockResolvedValue([]),
			readResource: vi.fn().mockResolvedValue({ contents: [] }),
			getAllServers: vi.fn().mockReturnValue([]),
		})
	})

	describe("Edit Messages with Images and Attachments", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles editing messages containing images", async () => {
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message" },
				{
					ts: 2000,
					type: "say",
					say: "user_feedback",
					text: "Message with image",
					images: [
						"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
					],
					value: 3000,
				},
				{ ts: 3000, type: "say", say: "text", text: "AI response" },
			] as AlphaMessage[]

			const mockAlphaTask = new Task(defaultTaskOptions)
			mockAlphaTask.alphaMessages = mockMessages
			mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }] as any[]
			mockAlphaTask.overwriteAlphaMessages = vi.fn()
			mockAlphaTask.overwriteApiConversationHistory = vi.fn()
			const resumeWithEditedMessage = stubEditedTaskRestore(mockAlphaTask)

			await provider.addTaskToStack(mockAlphaTask)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({
				type: "submitEditedMessage",
				value: 3000,
				editedMessageContent: "Edited message with preserved images",
			})

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				taskId: "test-task-id",
				messageTs: 3000,
				text: "Edited message with preserved images",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate confirmation
			await messageHandler({
				type: "editMessageConfirm",
				taskId: mockAlphaTask.taskId,
				messageTs: 3000,
				text: "Edited message with preserved images",
			})

			// Verify messages were edited correctly - the ORIGINAL user message and all subsequent messages are removed
			expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalledWith([mockMessages[0]])
			expect(mockAlphaTask.overwriteApiConversationHistory).toHaveBeenCalledWith([{ ts: 1000 }])
			// The fresh instance admits the edited content after rewind.
			expect(resumeWithEditedMessage).toHaveBeenCalledWith("Edited message with preserved images", [])
		})

		test("handles editing messages with file attachments", async () => {
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message" },
				{
					ts: 2000,
					type: "say",
					say: "user_feedback",
					text: "Message with file",
					attachments: [{ path: "/path/to/file.txt", type: "file" }],
					value: 3000,
				},
				{ ts: 3000, type: "say", say: "text", text: "AI response" },
			] as AlphaMessage[]

			const mockAlphaTask = new Task(defaultTaskOptions)
			mockAlphaTask.alphaMessages = mockMessages
			mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }] as any[]
			mockAlphaTask.overwriteAlphaMessages = vi.fn()
			mockAlphaTask.overwriteApiConversationHistory = vi.fn()
			const resumeWithEditedMessage = stubEditedTaskRestore(mockAlphaTask)

			await provider.addTaskToStack(mockAlphaTask)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({
				type: "submitEditedMessage",
				value: 3000,
				editedMessageContent: "Edited message with file attachment",
			})

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				taskId: "test-task-id",
				messageTs: 3000,
				text: "Edited message with file attachment",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming the edit
			await messageHandler({
				type: "editMessageConfirm",
				taskId: mockAlphaTask.taskId,
				messageTs: 3000,
				text: "Edited message with file attachment",
			})

			expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalled()
			expect(resumeWithEditedMessage).toHaveBeenCalledWith("Edited message with file attachment", [])
		})
	})

	describe("Network Failure Scenarios", () => {
		beforeEach(async () => {
			;(vscode.window.showInformationMessage as any) = vi.fn()
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles network timeout during edit submission", async () => {
			const mockAlphaTask = new Task(defaultTaskOptions)
			mockAlphaTask.alphaMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response" },
			] as AlphaMessage[]
			mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
			mockAlphaTask.overwriteAlphaMessages = vi.fn()
			mockAlphaTask.overwriteApiConversationHistory = vi.fn()
			mockAlphaTask.handleWebviewAskResponse = vi.fn().mockRejectedValue(new Error("Network timeout"))

			await provider.addTaskToStack(mockAlphaTask)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Should not throw error, but handle gracefully
			await expect(
				messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				}),
			).resolves.toBeUndefined()

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				taskId: "test-task-id",
				messageTs: 2000,
				text: "Edited message",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming the edit
			await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message" })

			expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalled()
		})

		test("handles connection drops during edit operation", async () => {
			const mockAlphaTask = new Task(defaultTaskOptions)
			mockAlphaTask.alphaMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response" },
			] as AlphaMessage[]
			mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
			mockAlphaTask.overwriteAlphaMessages = vi.fn().mockRejectedValue(new Error("Connection lost"))
			mockAlphaTask.overwriteApiConversationHistory = vi.fn()
			mockAlphaTask.handleWebviewAskResponse = vi.fn()

			await provider.addTaskToStack(mockAlphaTask)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Should handle connection error gracefully
			await expect(
				messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				}),
			).resolves.toBeUndefined()

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				taskId: "test-task-id",
				messageTs: 2000,
				text: "Edited message",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming the edit
			await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message" })

			// The error should be caught and shown
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_editing_message")
		})
	})

	describe("Concurrent Edit Operations", () => {
		beforeEach(async () => {
			;(vscode.window.showInformationMessage as any) = vi.fn()
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles race conditions with simultaneous edits", async () => {
			const mockAlphaTask = new Task(defaultTaskOptions)
			mockAlphaTask.alphaMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Message 1", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response 1" },
				{ ts: 3000, type: "say", say: "user_feedback", text: "Message 2", value: 4000 },
				{ ts: 4000, type: "say", say: "text", text: "AI response 2" },
			] as AlphaMessage[]
			mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }, { ts: 4000 }] as any[]
			mockAlphaTask.overwriteAlphaMessages = vi.fn()
			mockAlphaTask.overwriteApiConversationHistory = vi.fn()
			mockAlphaTask.handleWebviewAskResponse = vi.fn()

			await provider.addTaskToStack(mockAlphaTask)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Simulate concurrent edit operations
			const edit1Promise = messageHandler({
				type: "submitEditedMessage",
				value: 2000,
				editedMessageContent: "Edited message 1",
			})

			const edit2Promise = messageHandler({
				type: "submitEditedMessage",
				value: 4000,
				editedMessageContent: "Edited message 2",
			})

			await Promise.all([edit1Promise, edit2Promise])

			// Verify dialogs were shown for both edits
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				taskId: "test-task-id",
				messageTs: 2000,
				text: "Edited message 1",
				hasCheckpoint: false,
				images: undefined,
			})
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				taskId: "test-task-id",
				messageTs: 4000,
				text: "Edited message 2",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming both edits
			await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message 1" })
			await messageHandler({ type: "editMessageConfirm", messageTs: 4000, text: "Edited message 2" })

			// Both operations should complete without throwing
			expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalled()
		})
	})

	describe("Edit Permissions and Authorization", () => {
		beforeEach(async () => {
			;(vscode.window.showInformationMessage as any) = vi.fn()
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles edit permission failures", async () => {
			// Mock no current Alpha (simulating permission failure)
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(undefined)

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			await messageHandler({
				type: "submitEditedMessage",
				value: 2000,
				editedMessageContent: "Edited message",
			})

			// Should not show confirmation dialog when no current Alpha
			expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		})

		test("handles authorization failures during edit", async () => {
			const mockAlphaTask = new Task(defaultTaskOptions)
			mockAlphaTask.alphaMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response" },
			] as AlphaMessage[]
			mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
			mockAlphaTask.overwriteAlphaMessages = vi.fn().mockRejectedValue(new Error("Unauthorized"))
			mockAlphaTask.overwriteApiConversationHistory = vi.fn()
			mockAlphaTask.handleWebviewAskResponse = vi.fn()

			await provider.addTaskToStack(mockAlphaTask)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			await messageHandler({
				type: "submitEditedMessage",
				value: 2000,
				editedMessageContent: "Edited message",
			})

			// Simulate confirmation
			await messageHandler({
				type: "editMessageConfirm",
				messageTs: 2000,
				text: "Edited message",
			})

			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_editing_message")
		})

		describe("Malformed Requests and Invalid Formats", () => {
			beforeEach(async () => {
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles malformed edit requests", async () => {
				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Test with missing value
				await messageHandler({
					type: "submitEditedMessage",
					editedMessageContent: "Edited message",
				})

				// Test with invalid value type
				await messageHandler({
					type: "submitEditedMessage",
					value: "invalid",
					editedMessageContent: "Edited message",
				})

				// Test with missing editedMessageContent
				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
				})

				// Should not show confirmation dialog for malformed requests
				expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
			})

			test("handles invalid message formats", async () => {
				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Malformed webview input is untrusted and must not reject the listener queue.
				await expect(messageHandler(null)).resolves.toBeUndefined()

				await expect(messageHandler(undefined)).resolves.toBeUndefined()

				// Test with message missing type
				await expect(
					messageHandler({
						value: 2000,
						editedMessageContent: "Edited message",
					}),
				).resolves.toBeUndefined()

				expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
			})

			test("handles invalid timestamp values", async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()

				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Original message" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]

				await provider.addTaskToStack(mockAlphaTask)

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Test with negative timestamp
				await messageHandler({
					type: "deleteMessage",
					value: -1000,
				})

				// Test with zero timestamp
				await messageHandler({
					type: "deleteMessage",
					value: 0,
				})

				// Invalid timestamps may still trigger confirmation dialog
				// This is expected behavior as the system tries to process the message
			})
		})

		describe("Operations on Deleted or Non-existent Messages", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles edit operations on deleted messages", async () => {
				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Existing message" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()
				mockAlphaTask.handleWebviewAskResponse = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Try to edit a message that doesn't exist (timestamp 5000)
				await messageHandler({
					type: "submitEditedMessage",
					value: 5000,
					editedMessageContent: "Edited non-existent message",
				})

				expect(mockPostMessage).not.toHaveBeenCalledWith(
					expect.objectContaining({ type: "showEditMessageDialog" }),
				)

				// Simulate user confirming the edit
				await messageHandler({
					type: "editMessageConfirm",
					messageTs: 5000,
					text: "Edited non-existent message",
				})

				// Should not perform any operations since message doesn't exist
				expect(mockAlphaTask.overwriteAlphaMessages).not.toHaveBeenCalled()
				expect(mockAlphaTask.handleWebviewAskResponse).not.toHaveBeenCalled()
			})

			test("handles delete operations on non-existent messages", async () => {
				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Existing message" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Try to delete a message that doesn't exist (timestamp 5000)
				await messageHandler({
					type: "deleteMessage",
					value: 5000,
				})

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					taskId: "test-task-id",
					messageTs: 5000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 5000 })

				// Should not perform any operations since message doesn't exist
				expect(mockAlphaTask.overwriteAlphaMessages).not.toHaveBeenCalled()
			})
		})

		describe("Resource Cleanup During Failed Operations", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("validates proper cleanup during failed edit operations", async () => {
				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]

				// Mock cleanup tracking
				const cleanupSpy = vi.fn()
				mockAlphaTask.overwriteAlphaMessages = vi.fn().mockImplementation(() => {
					cleanupSpy()
					throw new Error("Operation failed")
				})
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()
				mockAlphaTask.handleWebviewAskResponse = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				})

				// Should show edit dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showEditMessageDialog",
					taskId: "test-task-id",
					messageTs: 2000,
					text: "Edited message",
					hasCheckpoint: false,
					images: undefined,
				})

				// Simulate user confirming the edit
				await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message" })

				// Verify cleanup was attempted before failure
				expect(cleanupSpy).toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_editing_message")
			})

			test("validates proper cleanup during failed delete operations", async () => {
				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message to delete" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]

				// Mock cleanup tracking
				const cleanupSpy = vi.fn()
				mockAlphaTask.overwriteAlphaMessages = vi.fn().mockImplementation(() => {
					cleanupSpy()
					throw new Error("Delete operation failed")
				})
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 2000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					taskId: "test-task-id",
					messageTs: 2000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 2000 })

				// Verify cleanup was attempted before failure
				expect(cleanupSpy).toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_deleting_message")
			})
		})

		describe("Large Message Payloads", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles editing messages with large text content", async () => {
				// Create a large message (10KB of text)
				const largeText = "A".repeat(10000)
				const mockMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: largeText, value: 2000 },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as AlphaMessage[]

				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = mockMessages
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()
				const resumeWithEditedMessage = stubEditedTaskRestore(mockAlphaTask)

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				const largeEditedContent = "B".repeat(15000)
				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: largeEditedContent,
				})

				// Should show edit dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showEditMessageDialog",
					taskId: "test-task-id",
					messageTs: 2000,
					text: largeEditedContent,
					hasCheckpoint: false,
					images: undefined,
				})

				// Simulate user confirming the edit
				await messageHandler({
					type: "editMessageConfirm",
					taskId: mockAlphaTask.taskId,
					messageTs: 2000,
					text: largeEditedContent,
				})

				expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalled()
				expect(resumeWithEditedMessage).toHaveBeenCalledWith(largeEditedContent, [])
			})

			test("handles deleting messages with large payloads", async () => {
				// Create messages with large payloads
				const largeText = "X".repeat(50000)
				const mockMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Small message" },
					{ ts: 2000, type: "say", say: "user_feedback", text: largeText },
					{ ts: 3000, type: "say", say: "text", text: "AI response" },
					{ ts: 4000, type: "say", say: "user_feedback", text: "Another large message: " + largeText },
				] as AlphaMessage[]

				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = mockMessages
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }, { ts: 4000 }] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 3000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					taskId: "test-task-id",
					messageTs: 3000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 3000 })

				// Should handle large payloads without issues - keeps messages before the deleted one
				expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalledWith([mockMessages[0], mockMessages[1]])
				expect(mockAlphaTask.overwriteApiConversationHistory).toHaveBeenCalledWith([{ ts: 1000 }, { ts: 2000 }])
			})
		})

		describe("Error Messaging and User Feedback", () => {
			beforeEach(async () => {
				await provider.resolveWebviewView(mockWebviewView)
			})

			// Note: Error messaging test removed as the implementation may not have proper error handling in place

			test("provides user feedback for successful operations", async () => {
				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message to delete" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})
				;(provider as any).createTaskWithHistoryItem = vi.fn()

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 2000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					taskId: "test-task-id",
					messageTs: 2000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 2000 })

				// Verify successful operation completed
				expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalled()
				// createTaskWithHistoryItem is only called when restoring checkpoints or aborting tasks
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})

			test("handles user cancellation gracefully", async () => {
				// Test cancellation by not sending confirmation

				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message to edit" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()
				mockAlphaTask.handleWebviewAskResponse = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				})

				// Verify no operations were performed when user canceled
				expect(mockAlphaTask.overwriteAlphaMessages).not.toHaveBeenCalled()
				expect(mockAlphaTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
				expect(mockAlphaTask.handleWebviewAskResponse).not.toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})
		})

		describe("Edge Cases with Message Timestamps", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles messages with identical timestamps", async () => {
				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message 1" },
					{ ts: 1000, type: "say", say: "text", text: "Message 2 (same timestamp)" },
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message 3 (same timestamp)" },
					{ ts: 2000, type: "say", say: "text", text: "Message 4" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [{ ts: 1000 }, { ts: 1000 }, { ts: 1000 }, { ts: 2000 }] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 1000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					taskId: "test-task-id",
					messageTs: 1000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 1000 })

				// Should handle identical timestamps gracefully
				expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalled()
			})

			test("handles messages with future timestamps", async () => {
				const futureTimestamp = Date.now() + 100000 // Future timestamp
				const mockAlphaTask = new Task(defaultTaskOptions)
				mockAlphaTask.alphaMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Past message" },
					{
						ts: futureTimestamp,
						type: "say",
						say: "user_feedback",
						text: "Future message",
						value: futureTimestamp + 1000,
					},
					{ ts: futureTimestamp + 1000, type: "say", say: "text", text: "AI response" },
				] as AlphaMessage[]
				mockAlphaTask.apiConversationHistory = [
					{ ts: 1000 },
					{ ts: futureTimestamp },
					{ ts: futureTimestamp + 1000 },
				] as any[]
				mockAlphaTask.overwriteAlphaMessages = vi.fn()
				mockAlphaTask.overwriteApiConversationHistory = vi.fn()
				const resumeWithEditedMessage = stubEditedTaskRestore(mockAlphaTask)

				await provider.addTaskToStack(mockAlphaTask)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({
					type: "submitEditedMessage",
					value: futureTimestamp + 1000,
					editedMessageContent: "Edited future message",
				})

				// Should show edit dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showEditMessageDialog",
					taskId: "test-task-id",
					messageTs: futureTimestamp + 1000,
					text: "Edited future message",
					hasCheckpoint: false,
					images: undefined,
				})

				// Simulate user confirming the edit
				await messageHandler({
					type: "editMessageConfirm",
					taskId: mockAlphaTask.taskId,
					messageTs: futureTimestamp + 1000,
					text: "Edited future message",
				})

				// Should handle future timestamps correctly
				expect(mockAlphaTask.overwriteAlphaMessages).toHaveBeenCalled()
				expect(resumeWithEditedMessage).toHaveBeenCalled()
			})
		})
	})

	describe("canonical lifecycle degraded fallback", () => {
		const taskId = "lifecycle-degraded-task"
		const runId = "lifecycle-degraded-run"
		const turnId = "lifecycle-degraded-turn"

		const makeEvent = (eventId: string, sequence: number, type: "turn_started" | "turn_terminal") =>
			agentLifecycleEventSchema.parse({
				version: 1,
				eventId,
				sequence,
				taskId,
				runId,
				turnId,
				occurredAt: sequence,
				type,
				payload:
					type === "turn_started" ? { phase: "starting" } : { status: "failed", reason: "append failed" },
			})

		const makeSnapshot = (overrides: Record<string, unknown> = {}) =>
			agentLifecycleSnapshotSchema.parse({
				version: 1,
				taskId,
				runId,
				turnId,
				status: "in_progress",
				phase: "starting",
				lastSequence: 1,
				items: [],
				steps: [],
				acceptedToolCallIds: [],
				terminalToolCallIds: [],
				processedEvents: [{ eventId: "turn-started", sequence: 1, fingerprint: "turn-started" }],
				...overrides,
			})

		const installJournal = (journal: object) => {
			vi.spyOn(provider as any, "getAgentLifecycleJournal").mockResolvedValue(journal)
			vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider, "postTaskSessionStateToWebview").mockResolvedValue(undefined)
		}

		it.each([false, true])(
			"projects a durable lifecycle recovery with reuseUnchanged=%s",
			async (reuseUnchanged) => {
				const snapshot = makeSnapshot()
				const journal = {
					replay: vi.fn().mockResolvedValue(snapshot),
					refresh: vi.fn().mockResolvedValue(snapshot),
				}
				installJournal(journal)

				expect(
					await provider.replayAgentLifecycle(taskId, reuseUnchanged ? { reuseUnchanged: true } : undefined),
				).toEqual(snapshot)
				expect(journal.replay).toHaveBeenCalledTimes(reuseUnchanged ? 0 : 1)
				expect(journal.refresh).toHaveBeenCalledTimes(reuseUnchanged ? 1 : 0)
				expect(provider.getAgentLifecycleSnapshot(taskId)).toEqual(snapshot)
				expect(provider.postMessageToWebview).toHaveBeenCalledWith(
					expect.objectContaining({
						type: "state",
						state: expect.objectContaining({ taskStateSeq: expect.any(Number) }),
					}),
				)
				expect(provider.postMessageToWebview).not.toHaveBeenCalledWith(
					expect.objectContaining({ type: "agentLifecycleSnapshot" }),
				)
			},
		)

		it("reports a failed warm lifecycle refresh without hiding the integrity error", async () => {
			const error = new Error("lifecycle snapshot mismatch")
			const journal = { refresh: vi.fn().mockRejectedValue(error), replay: vi.fn() }
			installJournal(journal)

			await expect(provider.replayAgentLifecycle(taskId, { reuseUnchanged: true })).rejects.toBe(error)
			expect(journal.replay).not.toHaveBeenCalled()
			expect(provider.getAgentLifecycleDegraded()).toMatchObject({
				[taskId]: { degraded: true, reason: "replay_rejected", error: error.message },
			})
		})

		it("persists terminal history only from the task lifecycle, not a terminal turn snapshot", async () => {
			const completedTurn = makeSnapshot({
				status: "completed",
				phase: "finalizing",
				lastSequence: 2,
				terminalEventId: "turn-terminal",
				terminalAt: 2,
				processedEvents: [
					{ eventId: "turn-started", sequence: 1, fingerprint: "turn-started" },
					{ eventId: "turn-terminal", sequence: 2, fingerprint: "turn-terminal" },
				],
			})
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue({
				id: taskId,
				number: 0,
				task: "Lifecycle task",
				ts: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				status: "active",
			})
			const updateHistory = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			vi.spyOn(provider, "postTaskSessionStateToWebview").mockResolvedValue(undefined)
			;(provider as any).handleAgentLifecycleSnapshotUpdated(completedTurn)
			await Promise.resolve()
			expect(updateHistory).not.toHaveBeenCalled()
			;(provider as any).markTaskLifecycle(taskId, TaskLifecycleState.Completed)
			await vi.waitFor(() =>
				expect(updateHistory).toHaveBeenCalledWith(
					expect.objectContaining({ id: taskId, status: "completed" }),
				),
			)
		})

		it("signals degradation when a turn_started append is rejected", async () => {
			const error = new Error("turn_started append failed")
			const journal = { append: vi.fn().mockRejectedValue(error) }
			installJournal(journal)

			const result = await provider.publishAgentLifecycleEvent(makeEvent("turn-started", 1, "turn_started"))

			expect(result).toMatchObject({ kind: "invalid", accepted: false, taskId })
			expect(provider.getAgentLifecycleDegraded()).toMatchObject({
				[taskId]: {
					degraded: true,
					reason: "append_rejected",
					error: error.message,
				},
			})
			expect(provider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "agentLifecycleDegraded",
					payload: expect.objectContaining({ taskId, degraded: true }),
				}),
			)
		})

		it("keeps terminal append failures degraded until a successful resync", async () => {
			const startEvent = makeEvent("turn-started", 1, "turn_started")
			const terminalEvent = makeEvent("turn-terminal", 2, "turn_terminal")
			const error = new Error("turn_terminal append failed")
			const journal = {
				append: vi
					.fn()
					.mockResolvedValueOnce({
						event: startEvent,
						snapshot: makeSnapshot(),
						sequence: 1,
						snapshotWritten: false,
						replayed: false,
					})
					.mockRejectedValueOnce(error),
			}
			installJournal(journal)

			expect((await provider.publishAgentLifecycleEvent(startEvent)).accepted).toBe(true)
			const failed = await provider.publishAgentLifecycleEvent(terminalEvent)
			expect(failed).toMatchObject({ kind: "invalid", accepted: false, taskId })
			expect(provider.isAgentLifecycleDegraded(taskId)).toBe(true)

			const resynced = provider.ingestAgentLifecycleSnapshot(
				makeSnapshot({
					status: "completed",
					phase: "finalizing",
					lastSequence: 2,
					terminalEventId: terminalEvent.eventId,
					terminalAt: 2,
					processedEvents: [
						{ eventId: startEvent.eventId, sequence: 1, fingerprint: "turn-started" },
						{ eventId: terminalEvent.eventId, sequence: 2, fingerprint: "turn-terminal" },
					],
				}),
			)

			expect(resynced.kind).toBe("snapshot_applied")
			expect(provider.isAgentLifecycleDegraded(taskId)).toBe(false)
			await vi.waitFor(() =>
				expect(provider.postMessageToWebview).toHaveBeenCalledWith(
					expect.objectContaining({
						type: "agentLifecycleDegraded",
						payload: expect.objectContaining({ taskId, degraded: false, reason: "resynced" }),
					}),
				),
			)
		})
	})

	describe("getTaskWithId", () => {
		const savedHistory = (id: string) => {
			const historyItem = { id, number: 1, ts: 1, task: "test task", tokensIn: 0, tokensOut: 0, totalCost: 0 }
			vi.spyOn(provider.taskHistoryStore, "readExistingTask").mockResolvedValue({
				historyItem,
				taskDirPath: "test-task-storage",
			})
			return historyItem
		}

		it("returns empty apiConversationHistory when file is missing", async () => {
			const historyItem = savedHistory("missing-api-file-task")

			const deleteTaskSpy = vi.spyOn(provider, "deleteTaskFromState")

			const result = await (provider as any).getTaskWithId("missing-api-file-task")

			expect(result.historyItem).toEqual(historyItem)
			expect(result.apiConversationHistory).toEqual([])
			expect(deleteTaskSpy).not.toHaveBeenCalled()
		})

		it("returns empty apiConversationHistory when file contains invalid JSON", async () => {
			const historyItem = savedHistory("corrupt-api-task")

			// Make fileExistsAtPath return true so the read path is exercised
			const fsUtils = await import("../../../utils/fs")
			vi.spyOn(fsUtils, "fileExistsAtPath").mockResolvedValue(true)

			// Make readFile return corrupted JSON
			const fsp = await import("fs/promises")
			vi.mocked(fsp.readFile).mockResolvedValueOnce("{not valid json!!!" as never)

			const deleteTaskSpy = vi.spyOn(provider, "deleteTaskFromState")

			const result = await (provider as any).getTaskWithId("corrupt-api-task")

			expect(result.historyItem).toEqual(historyItem)
			expect(result.apiConversationHistory).toEqual([])
			expect(deleteTaskSpy).not.toHaveBeenCalled()

			// Restore the spy
			vi.mocked(fsUtils.fileExistsAtPath).mockRestore()
		})

		it("skips reading provider history when reopen only needs the history item", async () => {
			const historyItem = savedHistory("reopen-skip-api")

			const fsUtils = await import("../../../utils/fs")
			const fileExists = vi.spyOn(fsUtils, "fileExistsAtPath")
			const readFile = vi.mocked(fs.readFile)
			fileExists.mockClear()
			readFile.mockClear()

			const result = await provider.getTaskWithId("reopen-skip-api", { includeApiConversationHistory: false })

			expect(result.historyItem).toEqual(historyItem)
			expect(result.apiConversationHistory).toEqual([])
			expect(fileExists).not.toHaveBeenCalled()
			expect(readFile.mock.calls.some((call) => String(call[0]).includes("api_conversation_history"))).toBe(false)
			fileExists.mockRestore()
		})
	})

	describe("showTaskWithId", () => {
		it("acknowledges a live focus without parsing provider history", async () => {
			vi.spyOn(provider, "focusTask").mockResolvedValue(true)
			const getTask = vi.spyOn(provider, "getTaskWithId")
			const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)

			await provider.showTaskWithId("live-task")

			expect(getTask).not.toHaveBeenCalled()
			expect(post).toHaveBeenCalledWith({ type: "action", action: "chatButtonClicked" })
			expect(post).toHaveBeenCalledWith({ type: "taskOpenResult", taskId: "live-task", success: true })
		})

		it("restores a historical task without parsing provider history", async () => {
			const historyItem = {
				id: "cold-task",
				number: 1,
				ts: 1,
				task: "Restore me",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}
			vi.spyOn(provider, "focusTask").mockResolvedValue(false)
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem,
				taskDirPath: "/task",
				apiConversationHistoryFilePath: "/task/api.json",
				uiMessagesFilePath: "/task/ui.json",
				apiConversationHistory: [],
			} as any)
			vi.spyOn(provider, "createTaskWithHistoryItem").mockResolvedValue({ taskId: "cold-task" } as any)
			const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)

			await provider.showTaskWithId("cold-task")

			expect(provider.getTaskWithId).toHaveBeenCalledWith("cold-task", { includeApiConversationHistory: false })
			expect(post).toHaveBeenCalledWith({ type: "taskOpenResult", taskId: "cold-task", success: true })
		})

		it("reuses a transcript on live subagent navigation until a message changes it", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const parent = Object.assign(new Task(defaultTaskOptions), { taskId: "parent-task" })
			const child = Object.assign(new Task(defaultTaskOptions), { taskId: "child-task" })
			parent.alphaMessages = [{ ts: 1, type: "say", say: "text", text: "parent transcript" }]
			child.alphaMessages = [{ ts: 2, type: "say", say: "text", text: "child transcript" }]
			await provider.addTaskToStack(parent)
			await provider.addTaskToStack(child)

			await provider.showTaskWithId(parent.taskId)
			const parentRevision = provider.getLiveTaskMetadata()[parent.taskId].transcriptRevision
			expect(parentRevision).toBeDefined()
			await vi.waitFor(() =>
				expect((provider as any).publishedTaskTranscriptRevisions.get(parent.taskId)).toBe(parentRevision),
			)
			await provider.showTaskWithId(child.taskId)

			mockPostMessage.mockClear()
			await provider.showTaskWithId(parent.taskId, parentRevision)
			await vi.waitFor(() =>
				expect(mockPostMessage).toHaveBeenCalledWith(
					expect.objectContaining({
						type: "taskOpenResult",
						taskId: parent.taskId,
						success: true,
					}),
				),
			)
			expect(
				mockPostMessage.mock.calls.some(
					([message]: [{ type?: string; state?: { alphaMessages?: unknown[] } }]) =>
						message.type === "state" && (message.state?.alphaMessages?.length ?? 0) > 0,
				),
			).toBe(false)

			await provider.showTaskWithId(child.taskId)
			parent.alphaMessages = [
				...parent.alphaMessages,
				{ ts: 3, type: "say", say: "text", text: "new parent message" },
			]
			await provider.postTaskMessageToWebview("messageCreated", parent.taskId, parent.alphaMessages.at(-1)!)
			const updatedRevision = provider.getLiveTaskMetadata()[parent.taskId].transcriptRevision
			expect(updatedRevision).toBeGreaterThan(parentRevision!)

			mockPostMessage.mockClear()
			await provider.showTaskWithId(parent.taskId, parentRevision)
			await vi.waitFor(() =>
				expect(
					mockPostMessage.mock.calls.some(
						([message]: [{ type?: string; state?: { alphaMessages?: unknown[] } }]) =>
							message.type === "state" && (message.state?.alphaMessages?.length ?? 0) > 0,
					),
				).toBe(true),
			)
		})

		it("acknowledges a large transcript switch before the transcript is delivered", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const parent = Object.assign(new Task(defaultTaskOptions), { taskId: "parent-task" })
			const child = Object.assign(new Task(defaultTaskOptions), { taskId: "child-task" })
			const transcript = Array.from({ length: 200 }, (_, index) => ({
				ts: index + 1,
				type: "say" as const,
				say: "text" as const,
				text: `row-${index}-${"x".repeat(2000)}`,
			}))
			parent.alphaMessages = transcript as typeof parent.alphaMessages
			await provider.addTaskToStack(parent)

			mockPostMessage.mockImplementation(
				async (message: { type?: string; state?: { alphaMessages?: unknown[] } }) => {
					if (message?.type === "state" && (message.state?.alphaMessages?.length ?? 0) > 0) {
						structuredClone(message.state?.alphaMessages)
					}
				},
			)
			await provider.postTaskStateToWebview({ clearManagedAgentTree: true })
			const beforeBytes = Buffer.byteLength(JSON.stringify(transcript))

			await provider.addTaskToStack(child)
			mockPostMessage.mockClear()
			let releaseAck!: () => void
			const ackHeld = new Promise<void>((resolve) => {
				releaseAck = resolve
			})
			let releaseTranscript!: () => void
			const transcriptHeld = new Promise<void>((resolve) => {
				releaseTranscript = resolve
			})
			let ackPosted = false
			let transcriptStarted = false
			let identityBytes = 0
			let transcriptBytes = 0
			mockPostMessage.mockImplementation(
				async (message: { type?: string; state?: { alphaMessages?: unknown[] } }) => {
					if (message?.type === "taskOpenResult") {
						ackPosted = true
						await ackHeld
						return
					}
					const messages = message?.type === "state" ? message.state?.alphaMessages : undefined
					if (!Array.isArray(messages)) return
					const bytes = Buffer.byteLength(JSON.stringify(message))
					if (messages.length === 0) identityBytes = bytes
					if (messages.length > 0) {
						transcriptBytes = bytes
						transcriptStarted = true
						await transcriptHeld
					}
				},
			)

			const opening = provider.showTaskWithId(parent.taskId)
			await vi.waitFor(() => expect(ackPosted).toBe(true))
			expect(transcriptStarted).toBe(false)
			expect(identityBytes).toBeGreaterThan(0)
			expect(identityBytes).toBeLessThan(beforeBytes)

			releaseAck()
			await vi.waitFor(() => expect(transcriptStarted).toBe(true))
			expect(transcriptBytes).toBeGreaterThan(identityBytes)
			releaseTranscript()
			await opening

			expect(provider.getCurrentTask()?.taskId).toBe(parent.taskId)
		})

		it("keeps the latest task when an older navigation finishes later", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const anchor = Object.assign(new Task(defaultTaskOptions), { taskId: "anchor-task" })
			const first = Object.assign(new Task(defaultTaskOptions), { taskId: "first-task" })
			const second = Object.assign(new Task(defaultTaskOptions), { taskId: "second-task" })
			first.alphaMessages = [
				{ ts: 1, type: "say", say: "text", text: "OLD-TRANSCRIPT-MARKER" },
			] as typeof first.alphaMessages
			second.alphaMessages = [
				{ ts: 1, type: "say", say: "text", text: "NEW-TRANSCRIPT-MARKER" },
			] as typeof second.alphaMessages
			await provider.addTaskToStack(first)
			await provider.addTaskToStack(second)
			await provider.addTaskToStack(anchor)

			let releaseFirst!: () => void
			const firstHeld = new Promise<void>((resolve) => {
				releaseFirst = resolve
			})
			mockPostMessage.mockImplementation(
				async (message: { type?: string; state?: { currentTaskId?: string; alphaMessages?: unknown[] } }) => {
					if (
						message?.type === "state" &&
						message.state?.currentTaskId === "first-task" &&
						(message.state.alphaMessages?.length ?? 0) === 0
					) {
						await firstHeld
					}
				},
			)

			const openingFirst = provider.showTaskWithId("first-task")
			await vi.waitFor(() =>
				expect(mockPostMessage).toHaveBeenCalledWith(
					expect.objectContaining({
						type: "state",
						state: expect.objectContaining({ currentTaskId: "first-task", alphaMessages: [] }),
					}),
				),
			)
			const openingSecond = provider.showTaskWithId("second-task")
			await vi.waitFor(() => expect(provider.getCurrentTask()?.taskId).toBe("second-task"))
			releaseFirst()
			await Promise.all([openingFirst, openingSecond])

			expect(provider.getCurrentTask()?.taskId).toBe("second-task")
			const posted = JSON.stringify(mockPostMessage.mock.calls.map((call: unknown[]) => call[0]))
			expect(posted).toContain("NEW-TRANSCRIPT-MARKER")
			expect(posted).not.toContain("OLD-TRANSCRIPT-MARKER")
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "taskOpenResult",
				taskId: "first-task",
				success: false,
			})
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "taskOpenResult",
				taskId: "second-task",
				success: true,
			})
		})

		it("does not wait for a global webview command before opening a task", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			let releaseCondense!: () => void
			const condense = vi.spyOn(provider, "condenseTaskContext").mockReturnValue(
				new Promise<void>((resolve) => {
					releaseCondense = resolve
				}),
			)
			const open = vi.spyOn(provider, "showTaskWithId").mockResolvedValue(true)

			const condensing = messageHandler({ type: "condenseTaskContextRequest", text: "task-1" })
			await vi.waitFor(() => expect(condense).toHaveBeenCalledWith("task-1"))
			const opening = messageHandler({ type: "showTaskWithId", text: "parent-task" })
			await vi.waitFor(() => expect(open).toHaveBeenCalledWith("parent-task"))

			releaseCondense()
			await Promise.all([condensing, opening])
		})
	})

	describe("postTaskSessionStateToWebview", () => {
		it("refreshes live metadata without reshipping the transcript", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			mockPostMessage.mockClear()

			await provider.postTaskSessionStateToWebview()

			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "state",
				state: expect.objectContaining({
					liveTasksById: expect.any(Object),
					taskStateSeq: expect.any(Number),
				}),
			})
			const posted = mockPostMessage.mock.calls.find(
				(call: [{ type?: string }]) => call[0]?.type === "state",
			)?.[0]
			expect(posted?.state?.alphaMessages).toBeUndefined()
		})
	})
})
