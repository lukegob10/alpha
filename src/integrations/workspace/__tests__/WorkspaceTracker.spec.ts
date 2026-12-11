import type { Mock } from "vitest"
import path from "node:path"
import * as vscode from "vscode"
import WorkspaceTracker from "../WorkspaceTracker"
import { AlphaProvider } from "../../../core/webview/AlphaProvider"
import { listFiles } from "../../../services/glob/list-files"
import { getWorkspacePath } from "../../../utils/path"

// Mock functions - must be defined before vitest.mock calls
const mockOnDidCreate = vitest.fn()
const mockOnDidDelete = vitest.fn()
const mockDispose = vitest.fn()
const mockWatcherDispose = vitest.fn()

// Store registered tab change callback
let registeredTabChangeCallback: (() => Promise<void>) | null = null
let registeredWorkspaceChangeCallback: (() => void) | null = null

// Mock workspace path
vitest.mock("../../../utils/path", () => ({
	arePathsEqual: (left: string, right: string) => path.resolve(left) === path.resolve(right),
	getWorkspacePath: vitest.fn().mockReturnValue("/test/workspace"),
	toRelativePath: vitest.fn((path, cwd) => {
		// Handle both Windows and POSIX paths by using path.relative
		const relativePath = require("path").relative(cwd, path)
		// Convert to forward slashes for consistency
		let normalizedPath = relativePath.replace(/\\/g, "/")
		// Add trailing slash if original path had one
		return path.endsWith("/") ? normalizedPath + "/" : normalizedPath
	}),
}))

// Mock watcher - must be defined after mockDispose but before vitest.mock("vscode")
const createMockWatcher = () => ({
	onDidCreate: mockOnDidCreate.mockReturnValue({ dispose: mockDispose }),
	onDidDelete: mockOnDidDelete.mockReturnValue({ dispose: mockDispose }),
	dispose: mockWatcherDispose,
})

// Mock vscode
vitest.mock("vscode", () => ({
	window: {
		tabGroups: {
			onDidChangeTabs: vitest.fn((callback) => {
				registeredTabChangeCallback = callback
				return { dispose: mockDispose }
			}),
			all: [],
		},
		onDidChangeActiveTextEditor: vitest.fn(() => ({ dispose: vitest.fn() })),
	},
	workspace: {
		workspaceFolders: [],
		onDidChangeWorkspaceFolders: vitest.fn((callback) => {
			registeredWorkspaceChangeCallback = callback
			return { dispose: mockDispose }
		}),
		createFileSystemWatcher: vitest.fn(() => createMockWatcher()),
		fs: {
			stat: vitest.fn().mockResolvedValue({ type: 1 }), // FileType.File = 1
		},
	},
	FileType: { File: 1, Directory: 2 },
	RelativePattern: class {
		readonly baseUri: vscode.Uri
		constructor(
			base: vscode.WorkspaceFolder,
			readonly pattern: string,
		) {
			this.baseUri = base.uri
		}
	},
	TabInputText: class {
		constructor(readonly uri: vscode.Uri) {}
	},
	Uri: { file: vitest.fn((fsPath: string) => ({ fsPath, scheme: "file" })) },
}))

vitest.mock("../../../services/glob/list-files", () => ({
	listFiles: vitest.fn(),
}))

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

describe("WorkspaceTracker", () => {
	let workspaceTracker: WorkspaceTracker
	let mockProvider: AlphaProvider

	beforeEach(() => {
		vitest.clearAllMocks()
		vitest.useFakeTimers()
		;(vscode.workspace.fs.stat as Mock).mockResolvedValue({ type: 1 })

		// Reset all mock implementations
		registeredTabChangeCallback = null
		registeredWorkspaceChangeCallback = null
		Object.assign(vscode.workspace, {
			workspaceFolders: ["/test/workspace", "/test/new-workspace"].map((root, index) => ({
				uri: vscode.Uri.file(root),
				name: path.basename(root),
				index,
			})),
		})
		Object.assign(vscode.window.tabGroups, { all: [] })

		// Reset workspace path mock
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")

		// Create provider mock
		mockProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
		} as unknown as AlphaProvider & { postMessageToWebview: Mock }

		// Create tracker instance
		workspaceTracker = new WorkspaceTracker(mockProvider)

		// Ensure the tab change callback was registered
		expect(registeredTabChangeCallback).not.toBeNull()
	})

	afterEach(() => {
		workspaceTracker.dispose()
		vitest.clearAllTimers()
		vitest.useRealTimers()
	})

	it("should initialize with workspace files", async () => {
		const mockFiles = [["/test/workspace/file1.ts", "/test/workspace/file2.ts"], false]
		;(listFiles as Mock).mockResolvedValue(mockFiles)

		await workspaceTracker.initializeFilePaths()
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: expect.arrayContaining(["file1.ts", "file2.ts"]),
			openedTabs: [],
		})
		expect((mockProvider.postMessageToWebview as Mock).mock.calls[0][0].filePaths).toHaveLength(2)
	})

	it("should handle file creation events", async () => {
		// Get the creation callback and call it
		const [[callback]] = mockOnDidCreate.mock.calls
		await callback(vscode.Uri.file("/test/workspace/newfile.ts"))
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: ["newfile.ts"],
			openedTabs: [],
		})
	})

	it("tracks only native files and tabs in the selected root", async () => {
		const folder = vscode.workspace.workspaceFolders![1]
		const sibling = vscode.Uri.file("/test/workspace/first-root.ts")
		const current = vscode.Uri.file("/test/new-workspace/current.ts")
		const virtual = { ...vscode.Uri.file("/test/new-workspace/virtual.ts"), scheme: "git" } as vscode.Uri
		workspaceTracker.dispose()
		vitest.clearAllMocks()
		vitest.mocked(getWorkspacePath).mockReturnValue(folder.uri.fsPath)
		workspaceTracker = new WorkspaceTracker(mockProvider)
		Object.assign(vscode.window.tabGroups, {
			all: [
				{
					tabs: [sibling, virtual, current].map((uri) => ({
						input: new vscode.TabInputText(uri),
						label: path.basename(uri.fsPath),
						isActive: uri === current,
					})),
				},
			],
		})

		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ baseUri: folder.uri, pattern: "**" }),
			false,
			true,
		)
		const [[create]] = mockOnDidCreate.mock.calls
		const [[remove]] = mockOnDidDelete.mock.calls
		await create(sibling)
		await create(virtual)
		await create(current)
		remove({ ...current, scheme: "git" })
		await vitest.runAllTimersAsync()

		expect(vscode.workspace.fs.stat).toHaveBeenCalledExactlyOnceWith(current)
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "workspaceUpdated",
			workspaceCwd: folder.uri.fsPath,
			filePaths: ["current.ts"],
			openedTabs: [{ label: "current.ts", isActive: true, path: "current.ts" }],
		})
	})

	it("retires the watcher and clears inventory when its folder is removed", async () => {
		const [[create]] = mockOnDidCreate.mock.calls
		Object.assign(mockProvider, { cwd: "/test/workspace" })
		Object.assign(vscode.workspace, { workspaceFolders: vscode.workspace.workspaceFolders?.slice(1) })
		vitest.mocked(getWorkspacePath).mockReturnValue("/test/new-workspace")
		registeredWorkspaceChangeCallback!()
		await vitest.runAllTimersAsync()
		await create(vscode.Uri.file("/test/workspace/retired.ts"))

		expect(mockWatcherDispose).toHaveBeenCalledOnce()
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledOnce()
		expect(vscode.workspace.fs.stat).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "workspaceUpdated",
			workspaceCwd: undefined,
			filePaths: [],
			openedTabs: [],
		})
	})

	it("does not watch or scan folders in an empty window", async () => {
		workspaceTracker.dispose()
		vitest.clearAllMocks()
		Object.assign(vscode.workspace, { workspaceFolders: undefined })
		vitest.mocked(getWorkspacePath).mockReturnValue("")
		workspaceTracker = new WorkspaceTracker(mockProvider)
		await workspaceTracker.initializeFilePaths()

		expect(vscode.workspace.createFileSystemWatcher).not.toHaveBeenCalled()
		expect(listFiles).not.toHaveBeenCalled()
	})

	it("should handle file deletion events", async () => {
		// First add a file
		const [[createCallback]] = mockOnDidCreate.mock.calls
		await createCallback(vscode.Uri.file("/test/workspace/file.ts"))
		vitest.runAllTimers()

		// Then delete it
		const [[deleteCallback]] = mockOnDidDelete.mock.calls
		await deleteCallback(vscode.Uri.file("/test/workspace/file.ts"))
		vitest.runAllTimers()

		// The last call should have empty filePaths
		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: [],
			openedTabs: [],
		})
	})

	it("does not re-add a deleted file when a pending create stat finishes", async () => {
		const stat = deferred<{ type: vscode.FileType }>()
		;(vscode.workspace.fs.stat as Mock).mockReturnValueOnce(stat.promise)
		const [[create]] = mockOnDidCreate.mock.calls
		const [[remove]] = mockOnDidDelete.mock.calls
		const uri = vscode.Uri.file("/test/workspace/removed.ts")
		const adding = create(uri)
		remove(uri)
		stat.resolve({ type: vscode.FileType.File })
		await adding
		await vitest.runAllTimersAsync()
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("should handle directory paths correctly", async () => {
		// Mock stat to return directory type
		;(vscode.workspace.fs.stat as Mock).mockResolvedValueOnce({ type: 2 }) // FileType.Directory = 2

		const [[callback]] = mockOnDidCreate.mock.calls
		await callback(vscode.Uri.file("/test/workspace/newdir"))
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: ["newdir/"],
			openedTabs: [],
		})
		const lastCall = (mockProvider.postMessageToWebview as Mock).mock.calls.slice(-1)[0]
		expect(lastCall[0].filePaths).toHaveLength(1)
	})

	it("should respect file limits", async () => {
		// Create array of unique file paths for initial load
		const files = Array.from({ length: 1001 }, (_, i) => `/test/workspace/file${i}.ts`)
		;(listFiles as Mock).mockResolvedValue([files, false])

		await workspaceTracker.initializeFilePaths()
		vitest.runAllTimers()

		// Should only have 1000 files initially
		const expectedFiles = Array.from({ length: 1000 }, (_, i) => `file${i}.ts`).sort()
		const calls = (mockProvider.postMessageToWebview as Mock).mock.calls

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: expect.arrayContaining(expectedFiles),
			openedTabs: [],
		})
		expect(calls[0][0].filePaths).toHaveLength(1000)

		// Should allow adding up to 2000 total files
		const [[callback]] = mockOnDidCreate.mock.calls
		for (let i = 0; i < 1000; i++) {
			await callback(vscode.Uri.file(`/test/workspace/extra${i}.ts`))
		}
		vitest.runAllTimers()

		const lastCall = (mockProvider.postMessageToWebview as Mock).mock.calls.slice(-1)[0]
		expect(lastCall[0].filePaths).toHaveLength(2000)

		// Adding one more file beyond 2000 should not increase the count
		await callback(vscode.Uri.file("/test/workspace/toomany.ts"))
		vitest.runAllTimers()

		const finalCall = (mockProvider.postMessageToWebview as Mock).mock.calls.slice(-1)[0]
		expect(finalCall[0].filePaths).toHaveLength(2000)
	})

	it("should clean up watchers and timers on dispose", () => {
		// Set up updateTimer
		const [[callback]] = mockOnDidCreate.mock.calls
		callback(vscode.Uri.file("/test/workspace/file.ts"))

		workspaceTracker.dispose()
		expect(mockDispose).toHaveBeenCalled()
		vitest.runAllTimers() // Ensure any pending timers are cleared

		// No more updates should happen after dispose
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("should handle workspace path changes when tabs change", async () => {
		expect(registeredTabChangeCallback).not.toBeNull()

		// Set initial workspace path and create tracker
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")
		workspaceTracker = new WorkspaceTracker(mockProvider)

		// Clear any initialization calls
		vitest.clearAllMocks()

		// Mock listFiles to return some files
		const mockFiles = [["/test/new-workspace/file1.ts"], false]
		;(listFiles as Mock).mockResolvedValue(mockFiles)

		// Change workspace path
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")

		// Simulate tab change event
		await registeredTabChangeCallback!()

		// Run the debounce timer for workspaceDidReset
		vitest.advanceTimersByTime(300)

		// Should clear file paths and reset workspace
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/new-workspace",
			filePaths: [],
			openedTabs: [],
		})

		// Run all remaining timers to complete initialization
		await Promise.resolve() // Wait for initializeFilePaths to complete
		vitest.runAllTimers()

		// Should initialize file paths for new workspace
		expect(listFiles).toHaveBeenCalledWith("/test/new-workspace", true, 1000, expect.any(AbortSignal))
		expect(mockWatcherDispose).toHaveBeenCalledOnce()
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ baseUri: vscode.workspace.workspaceFolders![1].uri, pattern: "**" }),
			false,
			true,
		)
		vitest.runAllTimers()
	})

	it("should not update file paths if workspace changes during initialization", async () => {
		const discovery = deferred<[string[], boolean]>()
		;(listFiles as Mock).mockReturnValueOnce(discovery.promise)
		const initPromise = workspaceTracker.initializeFilePaths()
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")
		discovery.resolve([["/test/workspace/file1.ts", "/test/workspace/file2.ts"], false])
		await initPromise
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("cancels the previous workspace discovery and publishes the reset workspace", async () => {
		const discovery = deferred<[string[], boolean]>()
		vitest
			.mocked(listFiles)
			.mockReturnValueOnce(discovery.promise)
			.mockResolvedValueOnce([["/test/new-workspace/current.ts"], false])
		const previous = workspaceTracker.initializeFilePaths()
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")
		await registeredTabChangeCallback!()
		expect(vitest.mocked(listFiles).mock.calls[0][3]?.aborted).toBe(true)
		await vitest.runAllTimersAsync()
		discovery.resolve([["/test/workspace/stale.ts"], false])
		await previous
		await vitest.runAllTimersAsync()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/new-workspace",
			filePaths: ["current.ts"],
			openedTabs: [],
		})
	})

	it.each(["pending", "complete"] as const)(
		"preserves %s discovery when the tracked root is quickly removed and restored",
		async (state) => {
			const folders = vscode.workspace.workspaceFolders!
			const cwd = folders[1].uri.fsPath
			Object.assign(mockProvider, { cwd })
			workspaceTracker.dispose()
			workspaceTracker = new WorkspaceTracker(mockProvider)
			const initialFiles = deferred<[string[], boolean]>()
			const list = vitest.mocked(listFiles).mockReset().mockReturnValueOnce(initialFiles.promise)
			if (state === "pending") list.mockResolvedValueOnce([[path.join(cwd, "current.ts")], false])
			const initialization = workspaceTracker.initializeFilePaths()
			const initialSignal = list.mock.calls[0][3]
			if (state === "complete") {
				initialFiles.resolve([[path.join(cwd, "original.ts")], false])
				await initialization
				await vitest.runAllTimersAsync()
			}

			Object.assign(vscode.workspace, { workspaceFolders: folders.slice(0, 1) })
			registeredWorkspaceChangeCallback!()
			Object.assign(vscode.workspace, { workspaceFolders: folders })
			registeredWorkspaceChangeCallback!()
			await vitest.runAllTimersAsync()
			initialFiles.resolve([[path.join(cwd, "stale.ts")], false])
			await initialization
			await vitest.runAllTimersAsync()

			expect(list).toHaveBeenCalledTimes(state === "pending" ? 2 : 1)
			expect(initialSignal?.aborted).toBe(state === "pending")
			expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
				type: "workspaceUpdated",
				workspaceCwd: cwd,
				filePaths: [state === "pending" ? "current.ts" : "original.ts"],
				openedTabs: [],
			})
		},
	)

	it("should discard a superseded initialization in the same workspace", async () => {
		const discovery = deferred<[string[], boolean]>()
		;(listFiles as Mock)
			.mockReturnValueOnce(discovery.promise)
			.mockResolvedValueOnce([["/test/workspace/current.ts"], false])
		const staleInitialization = workspaceTracker.initializeFilePaths()
		await workspaceTracker.initializeFilePaths()
		expect(vitest.mocked(listFiles).mock.calls[0][3]?.aborted).toBe(true)
		discovery.resolve([["/test/workspace/stale.ts"], false])
		await staleInitialization
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: ["current.ts"],
			openedTabs: [],
		})
	})

	it("keeps a watcher deletion when the scan still contains the deleted path", async () => {
		const discovery = deferred<[string[], boolean]>()
		vitest.mocked(listFiles).mockReturnValueOnce(discovery.promise)
		const initialization = workspaceTracker.initializeFilePaths()
		const [[remove]] = mockOnDidDelete.mock.calls
		remove(vscode.Uri.file("/test/workspace/deleted.ts"))
		discovery.resolve([["/test/workspace/deleted.ts", "/test/workspace/current.ts"], false])
		await initialization
		await vitest.runAllTimersAsync()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: ["current.ts"],
			openedTabs: [],
		})
	})

	it("drops descendants from an in-flight scan when the watcher reports only their folder deletion", async () => {
		const discovery = deferred<[string[], boolean]>()
		vitest.mocked(listFiles).mockReturnValueOnce(discovery.promise)
		const initialization = workspaceTracker.initializeFilePaths()
		const [[remove]] = mockOnDidDelete.mock.calls
		remove(vscode.Uri.file("/test/workspace/deleted"))
		discovery.resolve([
			["/test/workspace/deleted/", "/test/workspace/deleted/nested/file.ts", "/test/workspace/deleted-copy.ts"],
			false,
		])
		await initialization
		await vitest.runAllTimersAsync()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: ["deleted-copy.ts"],
			openedTabs: [],
		})
	})

	it("drops tracked and pending children on a folder deletion", async () => {
		vitest
			.mocked(listFiles)
			.mockResolvedValueOnce([
				["/test/workspace/deleted/", "/test/workspace/deleted/tracked.ts", "/test/workspace/deleted-copy.ts"],
				false,
			])
		await workspaceTracker.initializeFilePaths()
		const stat = deferred<vscode.FileStat>()
		vitest.mocked(vscode.workspace.fs.stat).mockReturnValueOnce(stat.promise)
		const [[create]] = mockOnDidCreate.mock.calls
		const [[remove]] = mockOnDidDelete.mock.calls
		const creation = create(vscode.Uri.file("/test/workspace/deleted/pending.ts"))
		remove(vscode.Uri.file("/test/workspace/deleted"))
		stat.resolve({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: 0 })
		await creation
		await vitest.runAllTimersAsync()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: ["deleted-copy.ts"],
			openedTabs: [],
		})
	})

	it("retains the watcher entry when a deleted directory is recreated as a file during discovery", async () => {
		const discovery = deferred<[string[], boolean]>()
		vitest.mocked(listFiles).mockReturnValueOnce(discovery.promise)
		const initialization = workspaceTracker.initializeFilePaths()
		const [[remove]] = mockOnDidDelete.mock.calls
		const [[create]] = mockOnDidCreate.mock.calls
		const uri = vscode.Uri.file("/test/workspace/replaced")
		remove(uri)
		await create(uri)
		discovery.resolve([[`${uri.fsPath}/`], false])
		await initialization
		await vitest.runAllTimersAsync()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/workspace",
			filePaths: ["replaced"],
			openedTabs: [],
		})
	})

	it("should not publish discovery completed after disposal", async () => {
		const discovery = deferred<[string[], boolean]>()
		;(listFiles as Mock).mockReturnValueOnce(discovery.promise)
		const initialization = workspaceTracker.initializeFilePaths()
		workspaceTracker.dispose()
		expect(vitest.mocked(listFiles).mock.calls[0][3]?.aborted).toBe(true)
		discovery.resolve([["/test/workspace/file.ts"], false])
		await initialization

		expect(vitest.getTimerCount()).toBe(0)
		vitest.runAllTimers()
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("should not publish file creation completed after disposal", async () => {
		const stat = deferred<{ type: number }>()
		;(vscode.workspace.fs.stat as Mock).mockReturnValueOnce(stat.promise)
		const [[callback]] = mockOnDidCreate.mock.calls
		const creation = callback(vscode.Uri.file("/test/workspace/file.ts"))
		workspaceTracker.dispose()
		stat.resolve({ type: 1 })
		await creation

		expect(vitest.getTimerCount()).toBe(0)
		vitest.runAllTimers()
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("should not publish file creation from a previous workspace", async () => {
		const stat = deferred<{ type: number }>()
		;(vscode.workspace.fs.stat as Mock).mockReturnValueOnce(stat.promise)
		const [[callback]] = mockOnDidCreate.mock.calls
		const creation = callback(vscode.Uri.file("/test/workspace/stale.ts"))
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")
		;(listFiles as Mock).mockResolvedValueOnce([["/test/new-workspace/current.ts"], false])
		await registeredTabChangeCallback!()
		await vitest.advanceTimersByTimeAsync(300)
		stat.resolve({ type: 1 })
		await creation
		await vitest.runAllTimersAsync()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/new-workspace",
			filePaths: ["current.ts"],
			openedTabs: [],
		})
	})

	it("should discard a pending update when the workspace changes before reset", async () => {
		;(listFiles as Mock).mockResolvedValueOnce([["/test/workspace/stale.ts"], false])
		await workspaceTracker.initializeFilePaths()
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("should not resume a workspace reset after disposal", async () => {
		const published = deferred<void>()
		;(mockProvider.postMessageToWebview as Mock).mockReturnValueOnce(published.promise)
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")
		await registeredTabChangeCallback!()
		vitest.advanceTimersByTime(300)
		workspaceTracker.dispose()
		published.resolve()
		await vitest.runAllTimersAsync()

		expect(listFiles).not.toHaveBeenCalled()
		expect(vitest.getTimerCount()).toBe(0)
	})

	it("should retain a pending workspace reset when discovery is requested", async () => {
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")
		;(listFiles as Mock).mockResolvedValueOnce([["/test/new-workspace/current.ts"], false])
		await registeredTabChangeCallback!()
		await workspaceTracker.initializeFilePaths()
		await vitest.runAllTimersAsync()

		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/new-workspace",
			filePaths: ["current.ts"],
			openedTabs: [],
		})
	})

	it("should clear resetTimer when calling workspaceDidReset multiple times", async () => {
		expect(registeredTabChangeCallback).not.toBeNull()

		// Set initial workspace path
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")

		// Create tracker instance to set initial prevWorkSpacePath
		workspaceTracker = new WorkspaceTracker(mockProvider)

		// Change workspace path to trigger update
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")

		// Call workspaceDidReset through tab change event
		await registeredTabChangeCallback!()

		// Call again before timer completes
		await registeredTabChangeCallback!()

		// Advance timer
		vitest.advanceTimersByTime(300)

		// Should only have one call to postMessageToWebview
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			workspaceCwd: "/test/new-workspace",
			filePaths: [],
			openedTabs: [],
		})
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledTimes(1)
	})

	it("should handle dispose with active resetTimer", async () => {
		expect(registeredTabChangeCallback).not.toBeNull()

		// Mock workspace path change to trigger resetTimer
		;(getWorkspacePath as Mock).mockReturnValueOnce("/test/workspace").mockReturnValueOnce("/test/new-workspace")

		// Trigger resetTimer
		await registeredTabChangeCallback!()

		// Dispose before timer completes
		workspaceTracker.dispose()

		// Advance timer
		vitest.advanceTimersByTime(300)

		// Should have called dispose on all disposables
		expect(mockDispose).toHaveBeenCalled()

		// No postMessage should be called after dispose
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})
})
