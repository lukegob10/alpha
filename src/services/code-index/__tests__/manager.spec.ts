import { CodeIndexManager } from "../manager"
import { CodeIndexConfigManager } from "../config-manager"
import { CodeIndexServiceFactory } from "../service-factory"
import { CodeIndexOrchestrator } from "../orchestrator"
import { CodeIndexSearchService } from "../search-service"
import { CacheManager } from "../cache-manager"
import { AlphaIgnoreController } from "../../../core/ignore/AlphaIgnoreController"
import type { MockedClass } from "vitest"
import * as path from "path"

const deferred = <T>() => {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise
	})
	return { promise, resolve }
}

// Helper: create a mock vscode.Uri from an fsPath
function mockUri(fsPath: string, scheme = "file") {
	return {
		fsPath,
		scheme,
		authority: "",
		path: fsPath,
		toString: (skipEncoding?: boolean) => `${scheme}://${fsPath}`,
	}
}

vi.hoisted(() => vi.resetModules())

// Mock vscode module
vi.mock("vscode", () => {
	const testPath = require("path")
	const testWorkspacePath = testPath.join(testPath.sep, "test", "workspace")
	return {
		Uri: {
			from: ({ scheme, path }: { scheme: string; path: string }) => mockUri(path, scheme),
			file: (p: string) => ({
				fsPath: p,
				scheme: "file",
				authority: "",
				path: p,
				toString: (_skipEncoding?: boolean) => `file://${p}`,
			}),
			joinPath: vi.fn((...args: any[]) => ({ fsPath: args.join("/") })),
		},
		window: {
			activeTextEditor: null,
		},
		workspace: {
			workspaceFolders: [
				{
					uri: {
						fsPath: testWorkspacePath,
						scheme: "file",
						authority: "",
						path: testWorkspacePath,
						toString: (_skipEncoding?: boolean) => `file://${testWorkspacePath}`,
					},
					name: "test",
					index: 0,
				},
			],
			createFileSystemWatcher: vi.fn().mockReturnValue({
				onDidCreate: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				onDidDelete: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				dispose: vi.fn(),
			}),
			getWorkspaceFolder: vi.fn(),
			onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
		},
		RelativePattern: vi.fn().mockImplementation(function (base: any, pattern: any) {
			return { base, pattern }
		}),
	}
})

// Mock fs/promises for AlphaIgnoreController
vi.mock("fs/promises", () => ({
	default: {
		lstat: vi.fn().mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" })),
		readFile: vi.fn().mockRejectedValue(new Error("File not found")), // Simulate no .gitignore/.alphaignore
	},
}))

// Mock file utils for AlphaIgnoreController
vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(false), // Simulate no .alphaignore file
}))

// Mock ignore module
vi.mock("ignore", () => ({
	default: vi.fn().mockImplementation(
		(() => {
			const instance = {
				add: vi.fn(),
				ignores: vi.fn().mockReturnValue(false),
			}
			return function () {
				return instance
			}
		})(),
	),
}))

vi.mock("../state-manager", () => ({
	CodeIndexStateManager: vi.fn().mockImplementation(function () {
		return {
			onProgressUpdate: vi.fn(),
			getCurrentStatus: vi.fn(),
			dispose: vi.fn(),
			setSystemState: vi.fn(),
		}
	}),
}))

vi.mock("../service-factory")
const MockedCodeIndexServiceFactory = CodeIndexServiceFactory as MockedClass<typeof CodeIndexServiceFactory>

describe("CodeIndexManager - handleSettingsChange regression", () => {
	let mockContext: any
	let manager: CodeIndexManager

	it("cancels in-flight retrieval before stopping the index", () => {
		const cancelPending = vi.fn()
		const stopIndexing = vi.fn()
		;(manager as unknown as { _searchService: { cancelPending: () => void } })._searchService = { cancelPending }
		;(
			manager as unknown as {
				_orchestrator: Pick<CodeIndexOrchestrator, "stopIndexing" | "dispose" | "whenIdle">
			}
		)._orchestrator = {
			stopIndexing,
			dispose: vi.fn(),
			whenIdle: vi.fn().mockResolvedValue(undefined),
		}
		manager.stopIndexing()
		expect(cancelPending).toHaveBeenCalledOnce()
		expect(stopIndexing).toHaveBeenCalledOnce()
		expect(cancelPending.mock.invocationCallOrder[0]).toBeLessThan(stopIndexing.mock.invocationCallOrder[0])
	})

	// Define test paths for use in tests
	const testWorkspacePath = path.join(path.sep, "test", "workspace")
	const testExtensionPath = path.join(path.sep, "test", "extension")
	const testStoragePath = path.join(path.sep, "test", "storage")
	const testGlobalStoragePath = path.join(path.sep, "test", "global-storage")
	const testLogPath = path.join(path.sep, "test", "log")

	beforeEach(() => {
		// Clear all instances before each test
		CodeIndexManager.disposeAll()
		vi.spyOn(CodeIndexOrchestrator.prototype, "startIndexing").mockResolvedValue(undefined)

		const workspaceStateStore: Record<string, any> = {}
		const globalStateStore: Record<string, any> = {}
		mockContext = {
			subscriptions: [],
			workspaceState: {
				get: vi.fn((key: string, defaultValue?: any) => workspaceStateStore[key] ?? defaultValue),
				update: vi.fn(async (key: string, value: any) => {
					workspaceStateStore[key] = value
				}),
			} as any,
			globalState: {
				get: vi.fn((key: string, defaultValue?: any) => globalStateStore[key] ?? defaultValue),
				update: vi.fn(async (key: string, value: any) => {
					globalStateStore[key] = value
				}),
			} as any,
			extensionUri: {} as any,
			extensionPath: testExtensionPath,
			asAbsolutePath: vi.fn(),
			storageUri: {} as any,
			storagePath: testStoragePath,
			globalStorageUri: {} as any,
			globalStoragePath: testGlobalStoragePath,
			logUri: {} as any,
			logPath: testLogPath,
			extensionMode: 3, // vscode.ExtensionMode.Test
			secrets: {} as any,
			environmentVariableCollection: {} as any,
			extension: {} as any,
			languageModelAccessInformation: {} as any,
		}

		manager = CodeIndexManager.getInstance(mockContext)!
	})

	afterEach(() => {
		CodeIndexManager.disposeAll()
		vi.mocked(CodeIndexOrchestrator.prototype.startIndexing).mockRestore()
	})

	it("keeps the current index on a file-backed folder when a virtual editor is selected", async () => {
		const { Uri, window, workspace } = await import("vscode")
		const workspaceFolders = workspace.workspaceFolders
		const activeTextEditor = window.activeTextEditor
		const virtualFolder = {
			uri: Uri.from({ scheme: "example-fs", path: "/virtual-workspace" }),
			name: "virtual",
			index: 0,
		} satisfies import("vscode").WorkspaceFolder
		Object.assign(window, { activeTextEditor: { document: { uri: virtualFolder.uri } } })
		Object.assign(workspace, { workspaceFolders: [virtualFolder, ...(workspaceFolders ?? [])] })
		vi.mocked(workspace.getWorkspaceFolder).mockReturnValueOnce(virtualFolder)

		try {
			expect(CodeIndexManager.getInstance(mockContext)).toBe(manager)
		} finally {
			Object.assign(window, { activeTextEditor })
			Object.assign(workspace, { workspaceFolders })
		}
	})

	it("initializes newly added native roots and retires a removed root before it can be reopened", async () => {
		const { Uri, workspace } = await import("vscode")
		const originalFolders = workspace.workspaceFolders ?? []
		const folder = { uri: Uri.file(path.join(path.sep, "test", "added")), name: "added", index: 1 }
		const virtual = { uri: Uri.from({ scheme: "example-fs", path: "/virtual" }), name: "virtual", index: 2 }
		const held = deferred<void>()
		const starting = deferred<void>()
		let change!: (event: import("vscode").WorkspaceFoldersChangeEvent) => void
		const detach = vi.fn()
		vi.mocked(workspace.onDidChangeWorkspaceFolders).mockImplementationOnce((listener) => {
			change = listener
			return { dispose: detach }
		})
		const loadConfiguration = CodeIndexConfigManager.prototype.loadConfiguration
		const configure = vi.spyOn(CodeIndexConfigManager.prototype, "loadConfiguration")
		const proxy = {
			getGlobalState: vi.fn(),
			getSecret: vi.fn(),
			isInitialized: true,
			refreshSecrets: vi.fn().mockResolvedValue(undefined),
		} as unknown as Parameters<CodeIndexManager["initialize"]>[0]
		const lifecycle = CodeIndexManager.startWorkspaceLifecycle(mockContext, proxy, vi.fn())
		try {
			configure.mockImplementationOnce(async function (this: CodeIndexConfigManager, options) {
				starting.resolve(undefined)
				await held.promise
				return loadConfiguration.call(this, options)
			})
			Object.assign(workspace, { workspaceFolders: [...originalFolders, folder, virtual] })
			change({ added: [folder, virtual], removed: [] })
			await starting.promise
			const original = CodeIndexManager.getInstance(mockContext, folder.uri.fsPath)!
			expect(CodeIndexManager.getInstance(mockContext, virtual.uri.fsPath)).toBeUndefined()
			expect(configure).toHaveBeenCalledTimes(2)

			Object.assign(workspace, { workspaceFolders: originalFolders })
			change({ added: [], removed: [folder, virtual] })
			expect(CodeIndexManager.getInstance(mockContext, folder.uri.fsPath)).toBeUndefined()
			expect(CodeIndexManager.getAllInstances()).not.toContain(original)
			Object.assign(workspace, { workspaceFolders: [...originalFolders, folder] })
			change({ added: [folder], removed: [] })
			const replacement = CodeIndexManager.getInstance(mockContext, folder.uri.fsPath)!
			expect(replacement).not.toBe(original)
			const initializeReplacement = replacement.initialize(proxy)
			await Promise.resolve()
			expect(configure).toHaveBeenCalledTimes(2)
			held.resolve(undefined)
			await initializeReplacement
			expect(configure.mock.calls.length).toBeGreaterThan(2)
			await lifecycle.dispose()
			expect(detach).toHaveBeenCalledOnce()
			expect(CodeIndexManager.getAllInstances()).toEqual([])
			expect(CodeIndexManager.getInstance(mockContext, folder.uri.fsPath)).toBeUndefined()
		} finally {
			held.resolve(undefined)
			await lifecycle.dispose()
			Object.assign(workspace, { workspaceFolders: originalFolders })
			configure.mockRestore()
		}
	})

	it("bounds concurrent workspace bootstrap and drops roots removed while waiting", async () => {
		const { Uri, workspace } = await import("vscode")
		const originalFolders = workspace.workspaceFolders
		const folders = ["one", "two", "three", "four"].map((name, index) => ({
			uri: Uri.file(path.join(path.sep, "test", name)),
			name,
			index,
		}))
		Object.assign(workspace, { workspaceFolders: folders.slice(0, 3) })
		let change!: (event: import("vscode").WorkspaceFoldersChangeEvent) => void
		vi.mocked(workspace.onDidChangeWorkspaceFolders).mockImplementationOnce((listener) => {
			change = listener
			return { dispose: vi.fn() }
		})
		const held = deferred<void>()
		const resumed = deferred<void>()
		const loadConfiguration = CodeIndexConfigManager.prototype.loadConfiguration
		const configure = vi.spyOn(CodeIndexConfigManager.prototype, "loadConfiguration")
		const holdConfiguration = async function (
			this: CodeIndexConfigManager,
			options: Parameters<typeof loadConfiguration>[0],
		) {
			await held.promise
			return loadConfiguration.call(this, options)
		}
		configure.mockImplementationOnce(holdConfiguration).mockImplementationOnce(holdConfiguration)
		configure.mockImplementationOnce(async function (this: CodeIndexConfigManager, options) {
			resumed.resolve(undefined)
			return loadConfiguration.call(this, options)
		})
		const proxy = {
			getGlobalState: vi.fn(),
			getSecret: vi.fn(),
			isInitialized: true,
		} as unknown as Parameters<CodeIndexManager["initialize"]>[0]
		const lifecycle = CodeIndexManager.startWorkspaceLifecycle(mockContext, proxy, vi.fn())
		try {
			expect(configure).toHaveBeenCalledTimes(2)
			const removed = CodeIndexManager.getInstance(mockContext, folders[2].uri.fsPath)
			Object.assign(workspace, { workspaceFolders: [folders[0], folders[1], folders[3]] })
			change({ added: [folders[3]], removed: [folders[2]] })
			expect(CodeIndexManager.getAllInstances()).not.toContain(removed)
			expect(configure).toHaveBeenCalledTimes(2)
			held.resolve(undefined)
			await resumed.promise
			await lifecycle.dispose()
			expect(configure).toHaveBeenCalledTimes(3)
		} finally {
			held.resolve(undefined)
			await lifecycle.dispose()
			Object.assign(workspace, { workspaceFolders: originalFolders })
			configure.mockRestore()
		}
	})

	describe("handleSettingsChange", () => {
		it("should not throw when called on uninitialized manager (regression test)", async () => {
			// This is the core regression test: handleSettingsChange() should not throw
			// when called before the manager is initialized (during first-time configuration)

			// Ensure manager is not initialized
			expect(manager.isInitialized).toBe(false)

			// Mock a minimal config manager that simulates first-time configuration
			const mockConfigManager = {
				loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: true }),
				isFeatureConfigured: true,
				isFeatureEnabled: true,
				getConfig: vi.fn().mockReturnValue({
					isConfigured: true,
					embedderProvider: "vertex",
					modelId: "gemini-embedding-001",
					qdrantUrl: "http://localhost:6333",
					qdrantApiKey: "test-key",
					searchMinScore: 0.4,
				}),
			}
			;(manager as any)._configManager = mockConfigManager

			// Mock cache manager
			const mockCacheManager = {
				initialize: vi.fn(),
				clearCacheFile: vi.fn(),
			}
			;(manager as any)._cacheManager = mockCacheManager

			// Mock the feature state to simulate valid configuration that would normally trigger restart
			vi.spyOn(manager, "isFeatureEnabled", "get").mockReturnValue(true)
			vi.spyOn(manager, "isFeatureConfigured", "get").mockReturnValue(true)

			// Mock service factory to handle _recreateServices call
			const mockServiceFactoryInstance = {
				configManager: mockConfigManager,
				workspacePath: testWorkspacePath,
				cacheManager: mockCacheManager,
				createEmbedder: vi.fn().mockReturnValue({ embedderInfo: { name: "vertex" } }),
				createVectorStore: vi.fn().mockReturnValue({}),
				createDirectoryScanner: vi.fn().mockReturnValue({}),
				createFileWatcher: vi.fn().mockReturnValue({
					onDidStartBatchProcessing: vi.fn(),
					onBatchProgressUpdate: vi.fn(),
					watch: vi.fn(),
					stop: vi.fn(),
					stopWatcher: vi.fn(),
					dispose: vi.fn(),
				}),
				createServices: vi.fn().mockReturnValue({
					embedder: { embedderInfo: { name: "vertex" } },
					vectorStore: {},
					scanner: {},
					fileWatcher: {
						onDidStartBatchProcessing: vi.fn(),
						onBatchProgressUpdate: vi.fn(),
						watch: vi.fn(),
						stop: vi.fn(),
						stopWatcher: vi.fn(),
						dispose: vi.fn(),
					},
				}),
				validateEmbedder: vi.fn().mockResolvedValue({ valid: true }),
			}
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance as any
			})

			// The key test: this should NOT throw "CodeIndexManager not initialized" error
			await expect(manager.handleSettingsChange()).resolves.not.toThrow()

			// Verify that loadConfiguration was called (the method should still work)
			expect(mockConfigManager.loadConfiguration).toHaveBeenCalled()
		})

		it("should work normally when manager is initialized", async () => {
			// Mock a complete config manager with all required properties
			const mockConfigManager = {
				loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: true }),
				isFeatureConfigured: true,
				isFeatureEnabled: true,
				getConfig: vi.fn().mockReturnValue({
					isConfigured: true,
					embedderProvider: "vertex",
					modelId: "gemini-embedding-001",
					qdrantUrl: "http://localhost:6333",
					qdrantApiKey: "test-key",
					searchMinScore: 0.4,
				}),
			}
			;(manager as any)._configManager = mockConfigManager

			// Mock cache manager
			const mockCacheManager = {
				initialize: vi.fn(),
				clearCacheFile: vi.fn(),
			}
			;(manager as any)._cacheManager = mockCacheManager

			// Simulate an initialized manager by setting the required properties
			;(manager as any)._orchestrator = {
				stopWatcher: vi.fn(),
				stopIndexing: vi.fn(),
				whenIdle: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
			}
			;(manager as any)._searchService = { cancelPending: vi.fn() }

			// Verify manager is considered initialized
			expect(manager.isInitialized).toBe(true)

			// Mock the feature state
			vi.spyOn(manager, "isFeatureEnabled", "get").mockReturnValue(true)
			vi.spyOn(manager, "isFeatureConfigured", "get").mockReturnValue(true)

			// Mock service factory to handle _recreateServices call
			const mockServiceFactoryInstance = {
				configManager: mockConfigManager,
				workspacePath: testWorkspacePath,
				cacheManager: mockCacheManager,
				createEmbedder: vi.fn().mockReturnValue({ embedderInfo: { name: "vertex" } }),
				createVectorStore: vi.fn().mockReturnValue({}),
				createDirectoryScanner: vi.fn().mockReturnValue({}),
				createFileWatcher: vi.fn().mockReturnValue({
					onDidStartBatchProcessing: vi.fn(),
					onBatchProgressUpdate: vi.fn(),
					watch: vi.fn(),
					stop: vi.fn(),
					stopWatcher: vi.fn(),
					dispose: vi.fn(),
				}),
				createServices: vi.fn().mockReturnValue({
					embedder: { embedderInfo: { name: "vertex" } },
					vectorStore: {},
					scanner: {},
					fileWatcher: {
						onDidStartBatchProcessing: vi.fn(),
						onBatchProgressUpdate: vi.fn(),
						watch: vi.fn(),
						stop: vi.fn(),
						stopWatcher: vi.fn(),
						dispose: vi.fn(),
					},
				}),
				validateEmbedder: vi.fn().mockResolvedValue({ valid: true }),
			}
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance as any
			})

			// Mock the methods that would be called during restart
			const recreateServicesSpy = vi.spyOn(manager as any, "_recreateServices")

			await manager.handleSettingsChange()

			// Verify that the restart sequence was called
			expect(mockConfigManager.loadConfiguration).toHaveBeenCalled()
			// _recreateServices should be called when requiresRestart is true
			expect(recreateServicesSpy).toHaveBeenCalled()
			expect(CodeIndexOrchestrator.prototype.startIndexing).toHaveBeenCalledOnce()
		})

		it("should handle case when config manager is not set", async () => {
			// Ensure config manager is not set (edge case)
			;(manager as any)._configManager = undefined

			// This should not throw an error
			await expect(manager.handleSettingsChange()).resolves.not.toThrow()
		})

		it("retires active services before returning for an invalid provider configuration", async () => {
			const idle = deferred<void>()
			const idleStarted = deferred<void>()
			const oldOrchestrator = {
				stopIndexing: vi.fn(),
				whenIdle: vi.fn(() => {
					idleStarted.resolve(undefined)
					return idle.promise
				}),
				dispose: vi.fn(),
			}
			;(manager as any)._orchestrator = oldOrchestrator
			;(manager as any)._searchService = { cancelPending: vi.fn() }
			;(manager as any)._serviceFactory = {}
			;(manager as any)._cacheManager = {}

			const configurationError = "Unsupported legacy embedding provider"
			const mockConfigManager = {
				loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: true }),
				isFeatureConfigured: false,
				isFeatureEnabled: true,
				configurationError,
			}
			;(manager as any)._configManager = mockConfigManager
			const setSystemState = vi.spyOn((manager as any)._stateManager, "setSystemState")

			let settled = false
			const transition = manager.handleSettingsChange().then(() => {
				settled = true
			})

			await idleStarted.promise
			expect(oldOrchestrator.stopIndexing).toHaveBeenCalledOnce()
			expect(oldOrchestrator.whenIdle).toHaveBeenCalledOnce()
			expect(oldOrchestrator.dispose).not.toHaveBeenCalled()
			expect(settled).toBe(false)
			expect((manager as any)._orchestrator).toBeUndefined()
			expect((manager as any)._searchService).toBeUndefined()
			expect((manager as any)._serviceFactory).toBeUndefined()

			idle.resolve(undefined)
			await transition

			expect(oldOrchestrator.dispose).toHaveBeenCalledOnce()
			expect(setSystemState).toHaveBeenCalledWith("Error", configurationError)
			await expect(manager.searchIndex("stale vector query")).rejects.toThrow("not initialized")
		})
	})

	describe("embedder validation integration", () => {
		let mockServiceFactoryInstance: any
		let mockStateManager: any
		let mockEmbedder: any
		let mockVectorStore: any
		let mockScanner: any
		let mockFileWatcher: any

		beforeEach(() => {
			// Mock service factory objects
			mockEmbedder = { embedderInfo: { name: "vertex" } }
			mockVectorStore = {}
			mockScanner = {}
			mockFileWatcher = {
				onDidStartBatchProcessing: vi.fn(),
				onBatchProgressUpdate: vi.fn(),
				watch: vi.fn(),
				stop: vi.fn(),
				stopWatcher: vi.fn(),
				dispose: vi.fn(),
			}

			// Mock service factory instance
			mockServiceFactoryInstance = {
				createServices: vi.fn().mockReturnValue({
					embedder: mockEmbedder,
					vectorStore: mockVectorStore,
					scanner: mockScanner,
					fileWatcher: mockFileWatcher,
				}),
				validateEmbedder: vi.fn(),
			}

			// Mock the ServiceFactory constructor
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance
			})

			// Mock state manager methods directly on the existing instance
			mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()

			// Mock config manager
			const mockConfigManager = {
				loadConfiguration: vitest.fn().mockResolvedValue({ requiresRestart: false }),
				isFeatureConfigured: true,
				isFeatureEnabled: true,
				getConfig: vitest.fn().mockReturnValue({
					isConfigured: true,
					embedderProvider: "vertex",
					modelId: "gemini-embedding-001",
					qdrantUrl: "http://localhost:6333",
					qdrantApiKey: "test-key",
					searchMinScore: 0.4,
				}),
			}
			;(manager as any)._configManager = mockConfigManager
		})

		it("should validate embedder during _recreateServices when validation succeeds", async () => {
			// Arrange
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })

			// Act - directly call the private method for testing
			await (manager as any)._recreateServices()

			// Assert
			expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled()
			const createdEmbedder = mockServiceFactoryInstance.createServices.mock.results[0].value.embedder
			expect(mockServiceFactoryInstance.validateEmbedder).toHaveBeenCalledWith(
				createdEmbedder,
				expect.any(AbortSignal),
			)
			expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Error", expect.any(String))
		})

		it("rejects clearing an unavailable index", async () => {
			const configManager = (manager as any)._configManager
			configManager.isFeatureEnabled = false
			await expect(manager.clearIndexData()).rejects.toThrow("orchestrator.clearUnavailable")

			configManager.isFeatureEnabled = true
			await expect(manager.clearIndexData()).rejects.toThrow("orchestrator.clearUnavailable")
			expect(mockServiceFactoryInstance.createServices).not.toHaveBeenCalled()
		})

		it("settles a dispatched clear before creating replacement services", async () => {
			const deleteStarted = deferred<void>()
			const releaseDelete = deferred<void>()
			mockVectorStore.deleteCollection = vi.fn(async () => {
				deleteStarted.resolve(undefined)
				await releaseDelete.promise
			})
			mockFileWatcher.whenIdle = vi.fn().mockResolvedValue(undefined)
			const clearCacheFile = vi.fn().mockResolvedValue(undefined)
			;(manager as any)._cacheManager = { clearCacheFile }
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })
			await manager.initialize({} as Parameters<CodeIndexManager["initialize"]>[0])

			const clear = manager.clearIndexData()
			await deleteStarted.promise
			const watcherStopsBeforeReplacement = mockFileWatcher.stop.mock.calls.length
			const successorDelete = vi.fn()
			mockServiceFactoryInstance.createServices.mockReturnValue({
				embedder: mockEmbedder,
				vectorStore: { deleteCollection: successorDelete },
				scanner: mockScanner,
				fileWatcher: { ...mockFileWatcher },
			})
			const configurationLoaded = deferred<void>()
			const configManager = (manager as any)._configManager
			configManager.loadConfiguration.mockImplementation(async () => {
				configManager.serviceRevision = 1
				configurationLoaded.resolve(undefined)
				return { requiresRestart: true, serviceRevision: 1 }
			})

			const replacement = manager.handleSettingsChange()
			await configurationLoaded.promise
			await Promise.resolve()
			await Promise.resolve()
			const serviceCreationsWhileDeleting = mockServiceFactoryInstance.createServices.mock.calls.length
			const cacheClearsWhileDeleting = clearCacheFile.mock.calls.length
			const watcherStopsWhileDeleting = mockFileWatcher.stop.mock.calls.length
			releaseDelete.resolve(undefined)
			await Promise.all([clear, replacement])

			expect(serviceCreationsWhileDeleting).toBe(1)
			expect(cacheClearsWhileDeleting).toBe(0)
			expect(watcherStopsWhileDeleting).toBe(watcherStopsBeforeReplacement)
			expect(clearCacheFile).toHaveBeenCalledOnce()
			expect(clearCacheFile.mock.invocationCallOrder[0]).toBeLessThan(
				mockServiceFactoryInstance.createServices.mock.invocationCallOrder[1],
			)
			expect(successorDelete).not.toHaveBeenCalled()
			expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Standby", "orchestrator.clearSucceeded")
			expect(mockStateManager.setSystemState).toHaveBeenLastCalledWith("Standby", "")
		})

		it("does not recreate services when disposed during startup configuration loading", async () => {
			const configuration = deferred<{ requiresRestart: boolean }>()
			const configurationStarted = deferred<void>()
			const configManager = (manager as any)._configManager
			configManager.loadConfiguration.mockImplementation(() => {
				configurationStarted.resolve(undefined)
				return configuration.promise
			})
			;(manager as any)._cacheManager = { initialize: vi.fn() }
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })
			const initialization = manager.initialize({} as Parameters<CodeIndexManager["initialize"]>[0])
			await configurationStarted.promise
			manager.dispose()
			configuration.resolve({ requiresRestart: false })
			await initialization

			expect(mockServiceFactoryInstance.createServices).not.toHaveBeenCalled()
			expect(CodeIndexOrchestrator.prototype.startIndexing).not.toHaveBeenCalled()
			expect(manager.isInitialized).toBe(false)
			expect(mockStateManager.dispose).toHaveBeenCalledOnce()
		})

		it("does not recreate services when disposed during startup cache loading", async () => {
			const cache = deferred<void>()
			const cacheStarted = deferred<void>()
			const initializeCache = vi.spyOn(CacheManager.prototype, "initialize").mockImplementation(() => {
				cacheStarted.resolve(undefined)
				return cache.promise
			})
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })
			const initialization = manager.initialize({} as Parameters<CodeIndexManager["initialize"]>[0])
			try {
				await cacheStarted.promise
				manager.dispose()
				cache.resolve(undefined)
				await initialization

				expect(mockServiceFactoryInstance.createServices).not.toHaveBeenCalled()
				expect(CodeIndexOrchestrator.prototype.startIndexing).not.toHaveBeenCalled()
				expect(manager.isInitialized).toBe(false)
			} finally {
				cache.resolve(undefined)
				await initialization
				initializeCache.mockRestore()
			}
		})

		it.each([true, false])("discards startup validation after indexing is disabled (valid=%s)", async (valid) => {
			const validation = deferred<{ valid: boolean }>()
			const validationStarted = deferred<void>()
			const configManager = (manager as any)._configManager
			;(manager as any)._cacheManager = { initialize: vi.fn() }
			mockServiceFactoryInstance.validateEmbedder.mockImplementation(() => {
				validationStarted.resolve(undefined)
				return validation.promise
			})

			const initialization = manager.initialize({} as Parameters<CodeIndexManager["initialize"]>[0])
			await validationStarted.promise
			configManager.isFeatureEnabled = false
			await manager.handleSettingsChange()
			validation.resolve({ valid })
			await initialization

			expect(CodeIndexOrchestrator.prototype.startIndexing).not.toHaveBeenCalled()
			expect(manager.isInitialized).toBe(false)
			expect(mockFileWatcher.dispose).toHaveBeenCalledOnce()
			expect(mockStateManager.setSystemState).toHaveBeenLastCalledWith("Standby", "Code indexing is disabled")
		})

		it.each([true, false])("discards validation from superseded embedding settings (valid=%s)", async (valid) => {
			let model = "old-model"
			const contextProxy = {
				getGlobalState: () => ({
					codebaseIndexEnabled: true,
					codebaseIndexEmbedderProvider: "openai",
					codebaseIndexEmbedderModelId: model,
					codebaseIndexEmbedderModelDimension: 3,
					codebaseIndexOpenAiCompatibleBaseUrl: "http://embeddings.invalid",
				}),
				getSecret: vi.fn(),
				refreshSecrets: vi.fn().mockResolvedValue(undefined),
			} as unknown as Parameters<CodeIndexManager["initialize"]>[0]
			const configManager = new CodeIndexConfigManager(contextProxy)
			;(manager as any)._configManager = configManager
			;(manager as any)._cacheManager = { initialize: vi.fn() }
			mockFileWatcher.whenIdle = vi.fn().mockResolvedValue(undefined)
			const selectedWatcher = { ...mockFileWatcher, dispose: vi.fn() }
			const selectedEmbedder = { embedderInfo: { name: "openai" } }
			mockServiceFactoryInstance.createServices.mockReturnValueOnce({
				embedder: mockEmbedder,
				vectorStore: mockVectorStore,
				scanner: mockScanner,
				fileWatcher: mockFileWatcher,
			})
			mockServiceFactoryInstance.createServices.mockReturnValueOnce({
				embedder: selectedEmbedder,
				vectorStore: mockVectorStore,
				scanner: mockScanner,
				fileWatcher: selectedWatcher,
			})
			const olderValidation = deferred<{ valid: boolean; error?: string }>()
			const currentValidation = deferred<{ valid: boolean }>()
			const olderStarted = deferred<void>()
			const currentStarted = deferred<void>()
			mockServiceFactoryInstance.validateEmbedder
				.mockImplementationOnce(() => {
					olderStarted.resolve(undefined)
					return olderValidation.promise
				})
				.mockImplementationOnce(() => {
					currentStarted.resolve(undefined)
					return currentValidation.promise
				})

			const initialization = manager.initialize(contextProxy)
			await olderStarted.promise
			const configurationLoaded = deferred<void>()
			const load = configManager.loadConfiguration.bind(configManager)
			vi.spyOn(configManager, "loadConfiguration").mockImplementationOnce(async (options) => {
				const result = await load(options)
				configurationLoaded.resolve(undefined)
				return result
			})
			model = "selected-model"
			const reconfiguration = manager.handleSettingsChange()
			const settled = Promise.allSettled([initialization, reconfiguration])
			await configurationLoaded.promise
			olderValidation.resolve({ valid, error: "Rejected previous credentials" })
			await currentStarted.promise
			const startedBeforeCurrentValidation = vi.mocked(CodeIndexOrchestrator.prototype.startIndexing).mock.calls
				.length
			currentValidation.resolve({ valid: true })

			expect(await settled).toEqual([
				{ status: "fulfilled", value: { requiresRestart: false } },
				{ status: "fulfilled", value: undefined },
			])
			expect(startedBeforeCurrentValidation).toBe(0)
			expect(CodeIndexOrchestrator.prototype.startIndexing).toHaveBeenCalledOnce()
			expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Error", expect.any(String))
			expect(mockFileWatcher.dispose).toHaveBeenCalledOnce()
			expect(selectedWatcher.dispose).not.toHaveBeenCalled()
			expect(manager.isInitialized).toBe(true)
		})

		it.each(["initialize", "handleSettingsChange"] as const)(
			"releases provisional watchers when disposed during %s validation",
			async (operation) => {
				const validation = deferred<{ valid: boolean }>()
				const validationStarted = deferred<void>()
				;(manager as any)._cacheManager = { initialize: vi.fn() }
				;(manager as any)._configManager.loadConfiguration.mockResolvedValue({ requiresRestart: true })
				mockServiceFactoryInstance.validateEmbedder.mockImplementation(() => {
					validationStarted.resolve(undefined)
					return validation.promise
				})
				const initialization =
					operation === "initialize"
						? manager.initialize({} as Parameters<CodeIndexManager["initialize"]>[0])
						: manager.handleSettingsChange()
				await validationStarted.promise
				const signal = mockServiceFactoryInstance.validateEmbedder.mock.calls[0][1]
				await manager.dispose()
				const provisionalDisposals = mockFileWatcher.dispose.mock.calls.length
				validation.resolve({ valid: true })
				await initialization

				expect(signal).toMatchObject({ aborted: true })
				expect(provisionalDisposals).toBe(1)
				expect(mockFileWatcher.dispose).toHaveBeenCalledOnce()
				expect(CodeIndexOrchestrator.prototype.startIndexing).not.toHaveBeenCalled()
				expect(manager.isInitialized).toBe(false)
				expect(mockStateManager.dispose).toHaveBeenCalledOnce()
			},
		)

		it("releases the ignore watcher when service creation fails", async () => {
			const disposeIgnore = vi.spyOn(AlphaIgnoreController.prototype, "dispose")
			mockServiceFactoryInstance.createServices.mockImplementation(() => {
				throw new Error("Invalid configuration")
			})
			try {
				await expect((manager as any)._recreateServices()).rejects.toThrow("Invalid configuration")
				expect(disposeIgnore).toHaveBeenCalledOnce()
			} finally {
				disposeIgnore.mockRestore()
			}
		})

		it("keeps disposal terminal across queued recovery and later initialization", async () => {
			const recovery = manager.recoverFromError()
			manager.dispose()
			manager.dispose()
			await recovery
			await manager.initialize({} as Parameters<CodeIndexManager["initialize"]>[0])
			await manager.handleSettingsChange()
			await manager.startIndexing()

			expect(mockServiceFactoryInstance.createServices).not.toHaveBeenCalled()
			expect(CodeIndexOrchestrator.prototype.startIndexing).not.toHaveBeenCalled()
			expect(mockStateManager.setSystemState).not.toHaveBeenCalled()
			expect(mockStateManager.dispose).toHaveBeenCalledOnce()
			expect(manager.isInitialized).toBe(false)
			expect(CodeIndexManager.getInstance(mockContext)).not.toBe(manager)
		})

		it.each([true, false])(
			"starts indexing after a provider change only when the workspace is enabled (%s)",
			async (workspaceEnabled) => {
				await manager.setWorkspaceEnabled(workspaceEnabled)
				const configManager = (manager as any)._configManager
				configManager.loadConfiguration.mockResolvedValue({ requiresRestart: true })
				mockEmbedder.embedderInfo.name = "vertex"
				mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })
				;(manager as any)._cacheManager = { initialize: vi.fn() }

				await manager.handleSettingsChange()

				expect(mockServiceFactoryInstance.validateEmbedder).toHaveBeenCalledWith(
					mockEmbedder,
					expect.any(AbortSignal),
				)
				expect(CodeIndexOrchestrator.prototype.startIndexing).toHaveBeenCalledTimes(workspaceEnabled ? 1 : 0)
			},
		)

		it.each(["global", "workspace"] as const)(
			"rejects a new search after a %s disable even when the index retains an Error state",
			async (scope) => {
				const configManager = (manager as any)._configManager
				;(manager as any)._cacheManager = { initialize: vi.fn() }
				mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })
				await manager.initialize({} as Parameters<CodeIndexManager["initialize"]>[0])
				mockStateManager.state = "Error"
				const search = vi.spyOn(CodeIndexSearchService.prototype, "searchIndexWithDiagnostics")

				try {
					expect(manager.isSearchAvailable).toBe(true)
					if (scope === "global") configManager.isFeatureEnabled = false
					else await manager.setWorkspaceEnabled(false)
					expect(manager.isSearchAvailable).toBe(false)
					await expect(manager.searchIndexWithDiagnostics("query")).rejects.toThrow(/disabled/i)
					expect(search).not.toHaveBeenCalled()
				} finally {
					search.mockRestore()
				}
			},
		)

		it("loads enabled global settings when the selected root has no loaded configuration", async () => {
			;(manager as any)._configManager = undefined
			;(manager as any)._cacheManager = { initialize: vi.fn() }
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })
			const contextProxy = {
				isInitialized: true,
				getGlobalState: () => ({
					codebaseIndexEnabled: true,
					codebaseIndexEmbedderProvider: "vertex",
					codebaseIndexVertexProjectId: "project",
					codebaseIndexVertexRegion: "global",
				}),
				getSecret: () => undefined,
			} as unknown as Parameters<CodeIndexManager["initialize"]>[0]

			expect(manager.isFeatureEnabled).toBe(false)
			await manager.handleSettingsChange(contextProxy, { refreshSecrets: false })

			expect(manager.isFeatureEnabled).toBe(true)
			expect(manager.isInitialized).toBe(true)
			expect(CodeIndexOrchestrator.prototype.startIndexing).toHaveBeenCalledOnce()
		})

		it("should set error state when embedder validation fails", async () => {
			// Arrange
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({
				valid: false,
				error: "embeddings:validation.authenticationFailed",
			})

			// Act & Assert
			await expect((manager as any)._recreateServices()).rejects.toThrow(
				"embeddings:validation.authenticationFailed",
			)

			// Assert other expectations
			expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled()
			const createdEmbedder = mockServiceFactoryInstance.createServices.mock.results[0].value.embedder
			expect(mockServiceFactoryInstance.validateEmbedder).toHaveBeenCalledWith(
				createdEmbedder,
				expect.any(AbortSignal),
			)
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith(
				"Error",
				"embeddings:validation.authenticationFailed",
			)
		})

		it.each([true, false])(
			"retries failed Gemini validation with unchanged settings after workspace enablement (%s)",
			async (validOnRetry) => {
				mockEmbedder.embedderInfo.name = "gemini"
				;(manager as any)._cacheManager = { initialize: vi.fn() }
				mockServiceFactoryInstance.validateEmbedder
					.mockResolvedValueOnce({ valid: false, error: "HTTP 402: prepayment credits depleted" })
					.mockResolvedValueOnce({ valid: validOnRetry, error: "HTTP 402: prepayment credits depleted" })
				const contextProxy = {} as Parameters<CodeIndexManager["initialize"]>[0]

				await expect(manager.initialize(contextProxy)).rejects.toThrow("HTTP 402")
				expect(manager.isInitialized).toBe(false)
				expect(mockFileWatcher.dispose).toHaveBeenCalledOnce()
				await manager.setWorkspaceEnabled(false)
				await manager.initialize(contextProxy)
				expect(mockStateManager.setSystemState).toHaveBeenLastCalledWith(
					"Standby",
					"Indexing not enabled for this workspace",
				)
				await manager.setWorkspaceEnabled(true)

				if (validOnRetry) {
					await manager.initialize(contextProxy)
					expect(manager.isInitialized).toBe(true)
					expect(CodeIndexOrchestrator.prototype.startIndexing).toHaveBeenCalledOnce()
				} else {
					await expect(manager.initialize(contextProxy)).rejects.toThrow("HTTP 402")
					expect(mockStateManager.setSystemState).toHaveBeenLastCalledWith(
						"Error",
						"HTTP 402: prepayment credits depleted",
					)
					expect(CodeIndexOrchestrator.prototype.startIndexing).not.toHaveBeenCalled()
				}
				expect(mockServiceFactoryInstance.validateEmbedder).toHaveBeenCalledTimes(2)
				expect(manager.getCurrentStatus().workspaceEnabled).toBe(true)
			},
		)

		it("rebuilds initialized services after an indexing error before the next start", async () => {
			;(manager as any)._cacheManager = { initialize: vi.fn() }
			mockFileWatcher.whenIdle = vi.fn().mockResolvedValue(undefined)
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({ valid: true })
			const contextProxy = {} as Parameters<CodeIndexManager["initialize"]>[0]
			await manager.initialize(contextProxy)
			expect(manager.isInitialized).toBe(true)

			// A running scanner can fail after the initial credential check succeeds.
			mockStateManager.state = "Error"
			await manager.initialize(contextProxy)

			expect(mockServiceFactoryInstance.validateEmbedder).toHaveBeenCalledTimes(2)
			expect(CodeIndexOrchestrator.prototype.startIndexing).toHaveBeenCalledTimes(2)
			expect(manager.isInitialized).toBe(true)
		})

		it("should set generic error state when embedder validation throws", async () => {
			// Arrange
			// Since the real service factory catches exceptions, we should mock it to resolve with an error
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({
				valid: false,
				error: "embeddings:validation.configurationError",
			})

			// Act & Assert
			await expect((manager as any)._recreateServices()).rejects.toThrow(
				"embeddings:validation.configurationError",
			)

			// Assert other expectations
			expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled()
			const createdEmbedder = mockServiceFactoryInstance.createServices.mock.results[0].value.embedder
			expect(mockServiceFactoryInstance.validateEmbedder).toHaveBeenCalledWith(
				createdEmbedder,
				expect.any(AbortSignal),
			)
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith(
				"Error",
				"embeddings:validation.configurationError",
			)
		})

		it("should handle embedder creation failure", async () => {
			// Arrange
			mockServiceFactoryInstance.createServices.mockImplementation(() => {
				throw new Error("Invalid configuration")
			})

			// Act & Assert - should throw the error
			await expect((manager as any)._recreateServices()).rejects.toThrow("Invalid configuration")

			// Should not attempt validation if embedder creation fails
			expect(mockServiceFactoryInstance.validateEmbedder).not.toHaveBeenCalled()
		})
	})

	describe("recoverFromError", () => {
		let mockConfigManager: any
		let mockCacheManager: any
		let mockStateManager: any

		beforeEach(() => {
			// Mock config manager
			mockConfigManager = {
				loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: false }),
				isFeatureConfigured: true,
				isFeatureEnabled: true,
				getConfig: vi.fn().mockReturnValue({
					isConfigured: true,
					embedderProvider: "vertex",
					modelId: "gemini-embedding-001",
					qdrantUrl: "http://localhost:6333",
					qdrantApiKey: "test-key",
					searchMinScore: 0.4,
				}),
			}
			;(manager as any)._configManager = mockConfigManager

			// Mock cache manager
			mockCacheManager = {
				initialize: vi.fn(),
				clearCacheFile: vi.fn(),
			}
			;(manager as any)._cacheManager = mockCacheManager

			// Mock state manager
			mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()
			mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
				systemStatus: "Error",
				message: "Failed during initial scan: fetch failed",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			// Mock orchestrator and search service to simulate initialized state
			;(manager as any)._orchestrator = {
				stopWatcher: vi.fn(),
				stopIndexing: vi.fn(),
				whenIdle: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
				state: "Error",
			}
			;(manager as any)._searchService = { cancelPending: vi.fn() }
			;(manager as any)._serviceFactory = {}
		})

		it("should clear error state when recoverFromError is called", async () => {
			// Act
			await manager.recoverFromError()

			// Assert
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "")
		})

		it("retires the active orchestrator before concurrent recovery calls settle", async () => {
			const idle = deferred<void>()
			const oldOrchestrator = {
				stopWatcher: vi.fn(),
				stopIndexing: vi.fn(),
				whenIdle: vi.fn().mockReturnValue(idle.promise),
				dispose: vi.fn(),
				state: "Error",
			}
			;(manager as any)._orchestrator = oldOrchestrator
			const firstRecovery = manager.recoverFromError()
			let secondSettled = false
			const secondRecovery = manager.recoverFromError().then(() => {
				secondSettled = true
			})
			await Promise.resolve()
			const orchestratorBeforeRelease = (manager as any)._orchestrator
			const secondSettledBeforeRelease = secondSettled

			idle.resolve(undefined)
			await Promise.all([firstRecovery, secondRecovery])

			expect(oldOrchestrator.stopIndexing).toHaveBeenCalledTimes(1)
			expect(oldOrchestrator.whenIdle).toHaveBeenCalledTimes(1)
			expect(oldOrchestrator.dispose).toHaveBeenCalledTimes(1)
			expect(orchestratorBeforeRelease).toBe(oldOrchestrator)
			expect(secondSettledBeforeRelease).toBe(false)
			expect((manager as any)._orchestrator).toBeUndefined()
		})

		it("preserves recreate, recover, recreate call order", async () => {
			const firstRecreateStarted = deferred<void>()
			const releaseFirstRecreate = deferred<void>()
			const recoveryStarted = deferred<void>()
			const releaseRecovery = deferred<void>()
			const operations: string[] = []
			const internals = manager as any
			vi.spyOn(internals, "recreateServicesExclusive")
				.mockImplementationOnce(async () => {
					operations.push("recreate-a-start")
					firstRecreateStarted.resolve(undefined)
					await releaseFirstRecreate.promise
					operations.push("recreate-a-end")
				})
				.mockImplementationOnce(async () => {
					operations.push("recreate-c")
				})
			vi.spyOn(internals, "recoverFromErrorExclusive").mockImplementationOnce(async () => {
				operations.push("recover-b-start")
				recoveryStarted.resolve(undefined)
				await releaseRecovery.promise
				operations.push("recover-b-end")
			})

			const firstRecreate = internals._recreateServices()
			await firstRecreateStarted.promise
			const recovery = manager.recoverFromError()
			const secondRecreate = internals._recreateServices()
			expect(operations).toEqual(["recreate-a-start"])

			releaseFirstRecreate.resolve(undefined)
			await recoveryStarted.promise
			expect(operations).toEqual(["recreate-a-start", "recreate-a-end", "recover-b-start"])

			releaseRecovery.resolve(undefined)
			await Promise.all([firstRecreate, recovery, secondRecreate])

			expect(operations).toEqual([
				"recreate-a-start",
				"recreate-a-end",
				"recover-b-start",
				"recover-b-end",
				"recreate-c",
			])
		})

		it("should reset internal service instances", async () => {
			// Verify initial state
			expect((manager as any)._configManager).toBeDefined()
			expect((manager as any)._serviceFactory).toBeDefined()
			expect((manager as any)._orchestrator).toBeDefined()
			expect((manager as any)._searchService).toBeDefined()

			// Act
			await manager.recoverFromError()

			// Assert - all service instances should be undefined
			expect((manager as any)._configManager).toBeUndefined()
			expect((manager as any)._serviceFactory).toBeUndefined()
			expect((manager as any)._orchestrator).toBeUndefined()
			expect((manager as any)._searchService).toBeUndefined()
		})

		it("should make manager report as not initialized after recovery", async () => {
			// Verify initial state
			expect(manager.isInitialized).toBe(true)

			// Act
			await manager.recoverFromError()

			// Assert
			expect(manager.isInitialized).toBe(false)
		})

		it("should allow re-initialization after recovery", async () => {
			// Setup mock for re-initialization
			const mockServiceFactoryInstance = {
				createServices: vi.fn().mockReturnValue({
					embedder: { embedderInfo: { name: "vertex" } },
					vectorStore: {},
					scanner: {},
					fileWatcher: {
						onDidStartBatchProcessing: vi.fn(),
						onBatchProgressUpdate: vi.fn(),
						watch: vi.fn(),
						stop: vi.fn(),
						stopWatcher: vi.fn(),
						dispose: vi.fn(),
					},
				}),
				validateEmbedder: vi.fn().mockResolvedValue({ valid: true }),
			}
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance as any
			})

			// Act - recover from error
			await manager.recoverFromError()

			// Verify manager is not initialized
			expect(manager.isInitialized).toBe(false)

			// Mock context proxy for initialization
			const mockContextProxy = {
				getValue: vi.fn(),
				setValue: vi.fn(),
				storeSecret: vi.fn(),
				getSecret: vi.fn(),
				refreshSecrets: vi.fn().mockResolvedValue(undefined),
				getGlobalState: vi.fn().mockReturnValue({
					codebaseIndexEnabled: true,
					codebaseIndexQdrantUrl: "http://localhost:6333",
					codebaseIndexEmbedderProvider: "vertex",
					codebaseIndexEmbedderModelId: "gemini-embedding-001",
					codebaseIndexEmbedderModelDimension: 1536,
					codebaseIndexVertexProjectId: "project",
					codebaseIndexVertexRegion: "global",
					codebaseIndexSearchMaxResults: 10,
					codebaseIndexSearchMinScore: 0.4,
				}),
			}

			// Enable workspace indexing before re-initialization
			await manager.setWorkspaceEnabled(true)

			// Re-initialize
			await manager.initialize(mockContextProxy as any)

			// Assert - manager should be initialized again
			expect(manager.isInitialized).toBe(true)
			expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled()
			expect(mockServiceFactoryInstance.validateEmbedder).toHaveBeenCalled()
		})

		it("should be safe to call when not in error state (idempotent)", async () => {
			// Setup manager in non-error state
			mockStateManager.getCurrentStatus.mockReturnValue({
				systemStatus: "Standby",
				message: "",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			// Verify initial state is not error
			const initialStatus = manager.getCurrentStatus()
			expect(initialStatus.systemStatus).not.toBe("Error")

			// Act - call recoverFromError when not in error state
			await expect(manager.recoverFromError()).resolves.not.toThrow()

			// Assert - should still clear state and service instances
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "")
			expect((manager as any)._configManager).toBeUndefined()
			expect((manager as any)._serviceFactory).toBeUndefined()
			expect((manager as any)._orchestrator).toBeUndefined()
			expect((manager as any)._searchService).toBeUndefined()
		})

		it("should continue recovery even if setSystemState throws", async () => {
			// Setup state manager to throw on setSystemState
			mockStateManager.setSystemState.mockImplementation(() => {
				throw new Error("State update failed")
			})

			// Setup manager with service instances
			;(manager as any)._configManager = mockConfigManager
			;(manager as any)._serviceFactory = {}
			;(manager as any)._orchestrator = {
				stopWatcher: vi.fn(),
				stopIndexing: vi.fn(),
				whenIdle: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
			}
			;(manager as any)._searchService = { cancelPending: vi.fn() }

			// Spy on console.error
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// Act - should not throw despite setSystemState error
			await expect(manager.recoverFromError()).resolves.not.toThrow()

			// Assert - error should be logged
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				"Failed to clear error state during recovery:",
				expect.any(Error),
			)

			// Assert - service instances should still be cleared
			expect((manager as any)._configManager).toBeUndefined()
			expect((manager as any)._serviceFactory).toBeUndefined()
			expect((manager as any)._orchestrator).toBeUndefined()
			expect((manager as any)._searchService).toBeUndefined()

			// Cleanup
			consoleErrorSpy.mockRestore()
		})
	})

	describe("workspace-enabled gating", () => {
		it("should not start indexing when workspace is not enabled", async () => {
			await manager.setAutoEnableDefault(false)

			const mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()
			mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
				systemStatus: "Standby",
				message: "",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			expect(manager.isWorkspaceEnabled).toBe(false)

			await manager.startIndexing()

			expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Indexing", expect.any(String))
		})

		it("should include workspaceEnabled in getCurrentStatus", async () => {
			await manager.setAutoEnableDefault(false)

			const mockStateManager = (manager as any)._stateManager
			mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
				systemStatus: "Standby",
				message: "",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			const status = manager.getCurrentStatus()
			expect(status.workspaceEnabled).toBe(false)
		})

		it("should persist workspace enabled state", async () => {
			await manager.setAutoEnableDefault(false)
			expect(manager.isWorkspaceEnabled).toBe(false)

			await manager.setWorkspaceEnabled(true)
			expect(manager.isWorkspaceEnabled).toBe(true)

			await manager.setWorkspaceEnabled(false)
			expect(manager.isWorkspaceEnabled).toBe(false)
		})

		it("should store enablement per folder URI, not per window", async () => {
			CodeIndexManager.disposeAll()

			const vscode = await import("vscode")

			const folderAPath = path.join(path.sep, "test", "folderA")
			const folderBPath = path.join(path.sep, "test", "folderB")
			const folderAUri = mockUri(folderAPath)
			const folderBUri = mockUri(folderBPath)

			// Both folders share the same workspaceState (same window)
			const sharedStore: Record<string, any> = {}
			const sharedContext = {
				...mockContext,
				workspaceState: {
					get: vi.fn((key: string, defaultValue?: any) => sharedStore[key] ?? defaultValue),
					update: vi.fn(async (key: string, value: any) => {
						sharedStore[key] = value
					}),
				} as any,
				globalState: {
					get: vi.fn((_key: string, _defaultValue?: any) => false),
					update: vi.fn(),
				} as any,
			}

			// Patch workspaceFolders to include both folders
			;(vscode.workspace as any).workspaceFolders = [
				{ uri: folderAUri, name: "folderA", index: 0 },
				{ uri: folderBUri, name: "folderB", index: 1 },
			]

			const managerA = CodeIndexManager.getInstance(sharedContext as any, folderAPath)!
			const managerB = CodeIndexManager.getInstance(sharedContext as any, folderBPath)!

			// Both start disabled (autoEnableDefault is false via globalState mock)
			expect(managerA.isWorkspaceEnabled).toBe(false)
			expect(managerB.isWorkspaceEnabled).toBe(false)

			// Enable A only
			await managerA.setWorkspaceEnabled(true)

			expect(managerA.isWorkspaceEnabled).toBe(true)
			expect(managerB.isWorkspaceEnabled).toBe(false)

			// Enable B, disable A
			await managerB.setWorkspaceEnabled(true)
			await managerA.setWorkspaceEnabled(false)

			expect(managerA.isWorkspaceEnabled).toBe(false)
			expect(managerB.isWorkspaceEnabled).toBe(true)

			CodeIndexManager.disposeAll()
		})
	})

	describe("stopIndexing", () => {
		it("should delegate to orchestrator.stopIndexing()", () => {
			const mockOrchestrator = {
				stopIndexing: vi.fn(),
				stopWatcher: vi.fn(),
				whenIdle: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
				state: "Indexing",
			}
			;(manager as any)._orchestrator = mockOrchestrator

			manager.stopIndexing()

			expect(mockOrchestrator.stopIndexing).toHaveBeenCalled()
		})

		it("should be safe to call when orchestrator is not set", () => {
			;(manager as any)._orchestrator = undefined

			expect(() => manager.stopIndexing()).not.toThrow()
		})
	})

	describe("handleSettingsChange - disable toggle bug fix", () => {
		it("should abort active indexing when feature is disabled", async () => {
			const mockOrchestrator = {
				stopIndexing: vi.fn(),
				stopWatcher: vi.fn(),
				whenIdle: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
				state: "Indexing",
			}
			;(manager as any)._orchestrator = mockOrchestrator

			const mockConfigManager = {
				loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: false }),
				isFeatureConfigured: true,
				isFeatureEnabled: false,
			}
			;(manager as any)._configManager = mockConfigManager

			const mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()

			await manager.handleSettingsChange()

			expect(mockOrchestrator.stopIndexing).toHaveBeenCalled()
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "Code indexing is disabled")
		})
	})
})
