import * as vscode from "vscode"
import * as path from "path"

import { getPathRelativeToRoot } from "../../core/tools/pathSafety"
import { listFiles } from "../../services/glob/list-files"
import type { AlphaProvider } from "../../core/webview/AlphaProvider"
import { arePathsEqual, getWorkspacePath, toRelativePath } from "../../utils/path"

const MAX_INITIAL_FILES = 1_000

// Note: this is not a drop-in replacement for listFiles at the start of tasks, since that will be done for Desktops when there is no workspace selected
class WorkspaceTracker {
	private providerRef: WeakRef<AlphaProvider>
	private disposables: vscode.Disposable[] = []
	private workspaceWatcher?: vscode.FileSystemWatcher
	private filePaths: Set<string> = new Set()
	private readonly pendingCreates = new Map<string, symbol>()
	private updateTimer: NodeJS.Timeout | null = null
	private prevWorkSpacePath: string | undefined
	private resetTimer: NodeJS.Timeout | null = null
	private disposed = false
	private generation = 0
	private needsDiscovery = false
	private discovery?: { controller: AbortController; deletedPaths: Set<string> }

	private get workspaceFolder(): vscode.WorkspaceFolder | undefined {
		const cwd = this.providerRef.deref()?.cwd ?? getWorkspacePath()
		return cwd
			? vscode.workspace.workspaceFolders?.find(
					({ uri }) => uri.scheme === "file" && arePathsEqual(uri.fsPath, cwd),
				)
			: undefined
	}

	get cwd() {
		return this.workspaceFolder?.uri.fsPath
	}
	constructor(provider: AlphaProvider) {
		this.providerRef = new WeakRef(provider)
		this.registerListeners()
	}

	async initializeFilePaths() {
		// should not auto get filepaths for desktop since it would immediately show permission popup before Alpha ever creates a file
		const cwd = this.cwd
		if (this.disposed || !cwd || this.prevWorkSpacePath !== cwd) {
			return
		}
		const generation = this.generation
		this.needsDiscovery = true
		this.discovery?.controller.abort()
		const discovery = { controller: new AbortController(), deletedPaths: new Set<string>() }
		this.discovery = discovery
		const { signal } = discovery.controller
		try {
			const [files] = await listFiles(cwd, true, MAX_INITIAL_FILES, signal)
			if (signal.aborted || !this.isCurrentWorkspace(cwd, generation)) return
			for (const file of files.slice(0, MAX_INITIAL_FILES)) {
				const normalizedPath = path.resolve(cwd, file)
				if (!wasDeletedDuringDiscovery(normalizedPath, discovery.deletedPaths)) {
					this.filePaths.add(file.endsWith("/") ? normalizedPath + "/" : normalizedPath)
				}
			}
			this.needsDiscovery = false
			this.workspaceDidUpdate()
		} catch (error) {
			if (!signal.aborted) throw error
		} finally {
			if (this.discovery === discovery) this.discovery = undefined
		}
	}

	private isCurrentWorkspace(cwd: string | undefined, generation: number): boolean {
		return !this.disposed && this.generation === generation && this.cwd === cwd
	}

	private registerListeners() {
		const folder = this.workspaceFolder
		this.prevWorkSpacePath = folder?.uri.fsPath
		this.watchWorkspace(folder)
		this.disposables.push(
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				if (this.prevWorkSpacePath !== this.cwd) this.workspaceDidReset()
			}),
			vscode.window.tabGroups.onDidChangeTabs(() => {
				// Reset if workspace path has changed
				if (this.prevWorkSpacePath !== this.cwd) {
					this.workspaceDidReset()
				} else {
					// Otherwise just update
					this.workspaceDidUpdate()
				}
			}),
		)
	}

	private watchWorkspace(folder: vscode.WorkspaceFolder | undefined) {
		this.workspaceWatcher?.dispose()
		this.workspaceWatcher = undefined
		if (!folder) return
		const cwd = folder.uri.fsPath
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**"), false, true)
		this.workspaceWatcher = watcher
		const matchesWorkspace = (uri: vscode.Uri) =>
			this.workspaceWatcher === watcher &&
			this.cwd === cwd &&
			uri.scheme === "file" &&
			getPathRelativeToRoot(cwd, uri.fsPath) !== undefined
		watcher.onDidCreate((uri) => {
			if (!matchesWorkspace(uri)) return
			return this.addFilePath(cwd, uri)
				.then((added) => {
					if (added) this.workspaceDidUpdate()
				})
				.catch((error) => console.error("Failed to track a new workspace path", error))
		})
		// Renaming files triggers a delete and create event.
		watcher.onDidDelete((uri) => {
			if (matchesWorkspace(uri) && this.removeFilePath(cwd, uri.fsPath)) this.workspaceDidUpdate()
		})
	}

	private getOpenedTabsInfo(cwd = this.cwd) {
		const tabs: Array<{ label: string; isActive: boolean; path: string }> = []
		if (!cwd) return tabs
		for (const group of vscode.window.tabGroups.all) {
			for (const { input, label, isActive } of group.tabs) {
				if (!(input instanceof vscode.TabInputText) || input.uri.scheme !== "file") continue
				const relative = getPathRelativeToRoot(cwd, input.uri.fsPath)
				if (!relative) continue
				const tab = { label, isActive, path: relative }
				if (isActive) tabs.unshift(tab)
				else tabs.push(tab)
			}
		}
		return tabs
	}

	private workspaceDidReset() {
		if (this.disposed) return
		const generation = ++this.generation
		this.discovery?.controller.abort()
		this.pendingCreates.clear()
		if (this.resetTimer) {
			clearTimeout(this.resetTimer)
		}
		if (this.updateTimer) {
			clearTimeout(this.updateTimer)
			this.updateTimer = null
		}
		this.resetTimer = setTimeout(() => {
			this.resetTimer = null
			void this.resetWorkspace(this.workspaceFolder, generation).catch((error) =>
				console.error("Failed to initialize workspace file suggestions", error),
			)
		}, 300) // Debounce for 300ms
	}

	private async resetWorkspace(folder: vscode.WorkspaceFolder | undefined, generation: number): Promise<void> {
		const cwd = folder?.uri.fsPath
		if (!this.isCurrentWorkspace(cwd, generation)) return
		if (this.prevWorkSpacePath === cwd) {
			// The root returned during the debounce, but its in-flight discovery may have been aborted.
			if (!this.needsDiscovery) this.workspaceDidUpdate()
			else if (this.discovery?.controller.signal.aborted !== false) await this.initializeFilePaths()
			return
		}
		this.filePaths.clear()
		this.prevWorkSpacePath = cwd
		this.needsDiscovery = !!cwd
		this.watchWorkspace(folder)
		await this.providerRef.deref()?.postMessageToWebview({
			type: "workspaceUpdated",
			workspaceCwd: cwd,
			filePaths: [],
			openedTabs: this.getOpenedTabsInfo(cwd),
		})
		if (this.isCurrentWorkspace(cwd, generation)) await this.initializeFilePaths()
	}

	private workspaceDidUpdate() {
		const cwd = this.cwd
		const generation = this.generation
		if (this.disposed || !cwd || this.prevWorkSpacePath !== cwd) return
		if (this.updateTimer) {
			this.updateTimer.refresh()
			return
		}
		this.updateTimer = setTimeout(() => {
			this.updateTimer = null
			if (!this.isCurrentWorkspace(cwd, generation)) {
				return
			}

			const relativeFilePaths = Array.from(this.filePaths).map((file) => toRelativePath(file, cwd))
			const provider = this.providerRef.deref()
			if (!provider) return
			void provider
				.postMessageToWebview({
					type: "workspaceUpdated",
					workspaceCwd: cwd,
					filePaths: relativeFilePaths,
					openedTabs: this.getOpenedTabsInfo(cwd),
				})
				.catch((error) => console.error("Failed to publish workspace file suggestions", error))
		}, 300) // Debounce for 300ms
	}

	private async addFilePath(cwd: string, uri: vscode.Uri): Promise<boolean> {
		const generation = this.generation
		// Allow for some buffer to account for files being created/deleted during a task
		if (
			this.disposed ||
			this.prevWorkSpacePath !== cwd ||
			this.filePaths.size + this.pendingCreates.size >= MAX_INITIAL_FILES * 2
		)
			return false

		const normalizedPath = path.resolve(uri.fsPath)
		const creation = Symbol()
		this.pendingCreates.set(normalizedPath, creation)
		try {
			const stat = await Promise.resolve(vscode.workspace.fs.stat(uri)).catch((error: unknown) =>
				error &&
				typeof error === "object" &&
				"code" in error &&
				(error.code === "FileNotFound" || error.code === "ENOENT")
					? null
					: undefined,
			)
			if (stat === null) return false
			if (!this.isCurrentWorkspace(cwd, generation) || this.pendingCreates.get(normalizedPath) !== creation)
				return false
			const isDirectory = stat && (stat.type & vscode.FileType.Directory) !== 0
			this.filePaths.add(isDirectory && !normalizedPath.endsWith("/") ? normalizedPath + "/" : normalizedPath)
			return true
		} finally {
			if (this.pendingCreates.get(normalizedPath) === creation) this.pendingCreates.delete(normalizedPath)
		}
	}

	private removeFilePath(cwd: string, filePath: string): boolean {
		if (this.disposed || this.prevWorkSpacePath !== cwd) return false
		const normalizedPath = path.resolve(filePath)
		// A folder event may be the only notice that its children were removed.
		// Keep this deletion through discovery even if a watcher then adds a new entry.
		this.discovery?.deletedPaths.add(normalizedPath)
		this.pendingCreates.delete(normalizedPath)
		const removedFile = this.filePaths.delete(normalizedPath)
		let removed = this.filePaths.delete(normalizedPath + "/") || removedFile
		const descendantPrefix = path.join(normalizedPath, path.sep)
		for (const pending of this.pendingCreates.keys()) {
			if (pending.startsWith(descendantPrefix)) this.pendingCreates.delete(pending)
		}
		for (const tracked of this.filePaths) {
			if (tracked.startsWith(descendantPrefix)) {
				this.filePaths.delete(tracked)
				removed = true
			}
		}
		return removed
	}

	public dispose() {
		if (this.disposed) return
		this.disposed = true
		this.generation++
		this.discovery?.controller.abort()
		this.pendingCreates.clear()
		this.workspaceWatcher?.dispose()
		this.workspaceWatcher = undefined
		if (this.updateTimer) {
			clearTimeout(this.updateTimer)
			this.updateTimer = null
		}
		if (this.resetTimer) {
			clearTimeout(this.resetTimer)
			this.resetTimer = null
		}
		this.disposables.forEach((d) => d.dispose())
		this.disposables = [] // Clear the array
	}
}

function wasDeletedDuringDiscovery(filePath: string, deletedPaths: ReadonlySet<string>): boolean {
	if (deletedPaths.size === 0) return false
	for (;;) {
		if (deletedPaths.has(filePath)) return true
		const parent = path.dirname(filePath)
		if (parent === filePath) return false
		filePath = parent
	}
}

export default WorkspaceTracker
