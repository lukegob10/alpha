/**
 * WorktreeIncludeService
 *
 * Platform-agnostic service for handling .worktreeinclude files.
 * Used to copy untracked files (like node_modules) when creating worktrees.
 */

import { execFile, spawn } from "child_process"
import * as fs from "fs/promises"
import * as path from "path"
import { setTimeout as delay } from "timers/promises"
import { promisify } from "util"

import ignore, { type Ignore } from "ignore"

import type { WorktreeIncludeStatus } from "./types.js"
import { createWorktreeGitEnvironment } from "./git-environment.js"
import {
	joinWorktreeProcess,
	WorktreeProcessCleanupError,
	type WorktreeProcessCancellation,
} from "./worktree-process.js"

/**
 * Progress info for copy tracking.
 * Shows activity without trying to predict total size (which is inaccurate).
 */
export interface CopyProgress {
	/** Current bytes copied */
	bytesCopied: number
	/** Name of current item being copied */
	itemName: string
}

/**
 * Callback for reporting copy progress during worktree file copying.
 */
export type CopyProgressCallback = (progress: CopyProgress) => void

const execFileAsync = promisify(execFile)
const MAX_DISCOVERY_ENTRIES = 100_000
const MAX_DISCOVERY_DEPTH = 64
const MAX_PROGRESS_SCAN_STATS = 8

function isFileSystemError(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code
}

/**
 * Service for managing .worktreeinclude files and copying files to new worktrees.
 * All methods are platform-agnostic and don't depend on VSCode APIs.
 */
export class WorktreeIncludeService {
	/**
	 * Check if .worktreeinclude exists in a directory
	 */
	async hasWorktreeInclude(dir: string): Promise<boolean> {
		try {
			await fs.access(path.join(dir, ".worktreeinclude"))
			return true
		} catch {
			return false
		}
	}

	/**
	 * Check if a specific branch has .worktreeinclude file (in git, not local filesystem)
	 * @param cwd - Current working directory (git repo)
	 * @param branch - Branch name to check
	 */
	async branchHasWorktreeInclude(cwd: string, branch: string): Promise<boolean> {
		try {
			const ref = `${branch}:.worktreeinclude`
			// Use git cat-file -e to check if the file exists on the branch (without printing contents)
			await execFileAsync("git", ["cat-file", "-e", "--", ref], {
				cwd,
				env: createWorktreeGitEnvironment(),
			})
			return true
		} catch {
			// File doesn't exist on this branch
			return false
		}
	}

	/**
	 * Get the status of .worktreeinclude and .gitignore
	 */
	async getStatus(dir: string): Promise<WorktreeIncludeStatus> {
		const worktreeIncludePath = path.join(dir, ".worktreeinclude")
		const gitignorePath = path.join(dir, ".gitignore")

		let exists = false
		let hasGitignore = false
		let gitignoreContent: string | undefined

		try {
			await fs.access(worktreeIncludePath)
			exists = true
		} catch {
			exists = false
		}

		try {
			gitignoreContent = await fs.readFile(gitignorePath, "utf-8")
			hasGitignore = true
		} catch {
			hasGitignore = false
		}

		return {
			exists,
			hasGitignore,
			gitignoreContent,
		}
	}

	/**
	 * Create a .worktreeinclude file with the specified content
	 */
	async createWorktreeInclude(dir: string, content: string): Promise<void> {
		await fs.writeFile(path.join(dir, ".worktreeinclude"), content, { encoding: "utf-8", flag: "wx" })
	}

	/**
	 * Copy files matching .worktreeinclude patterns from source to target.
	 * Eligible paths must also match .gitignore. Existing destination contents are preserved.
	 *
	 * @param sourceDir - The source directory containing the files to copy
	 * @param targetDir - The existing checkout directory where files will be copied
	 * @param onProgress - Optional callback to report copy progress (size-based)
	 * @param cancellation - Optional cancellation and subprocess cleanup owner
	 * @param options - Managed startup requires configuration, discovery and copy errors to propagate
	 * @returns Array of copied file/directory paths
	 */
	async copyWorktreeIncludeFiles(
		sourceDir: string,
		targetDir: string,
		onProgress?: CopyProgressCallback,
		cancellation?: WorktreeProcessCancellation,
		{ requireComplete = false }: { requireComplete?: boolean } = {},
	): Promise<string[]> {
		cancellation?.signal.throwIfAborted()
		const worktreeIncludePath = path.join(sourceDir, ".worktreeinclude")
		const gitignorePath = path.join(sourceDir, ".gitignore")

		const worktreeIncludePatterns = await this.parseIgnoreFile(worktreeIncludePath, requireComplete)
		cancellation?.signal.throwIfAborted()
		if (worktreeIncludePatterns.length === 0) return []
		const gitignorePatterns = await this.parseIgnoreFile(gitignorePath, requireComplete)
		cancellation?.signal.throwIfAborted()
		if (gitignorePatterns.length === 0) return []

		// Create ignore matchers
		const worktreeIncludeMatcher = ignore().add(worktreeIncludePatterns)
		const gitignoreMatcher = ignore().add(gitignorePatterns)

		// Find items that match BOTH patterns (intersection)
		const itemsToCopy = await this.findMatchingItems(
			sourceDir,
			worktreeIncludeMatcher,
			gitignoreMatcher,
			requireComplete,
			cancellation?.signal,
		)
		cancellation?.signal.throwIfAborted()

		if (itemsToCopy.length === 0) {
			return []
		}

		const checkout = await fs.realpath(targetDir)
		let bytesCopied = 0

		// Report initial progress
		if (onProgress && itemsToCopy.length > 0) {
			onProgress({ bytesCopied: 0, itemName: itemsToCopy[0]! })
		}

		// Copy the items with progress tracking (no total size calculation)
		const copiedItems: string[] = []
		for (const item of itemsToCopy) {
			cancellation?.signal.throwIfAborted()
			const sourcePath = path.join(sourceDir, item)

			try {
				const stats = await fs.stat(sourcePath)
				if (!stats.isDirectory()) onProgress?.({ bytesCopied, itemName: item })
				const targetPath = await this.prepareDestination(checkout, item, cancellation?.signal)

				if (stats.isDirectory()) {
					bytesCopied = await this.copyDirectoryToNewPath(
						sourcePath,
						targetPath,
						item,
						bytesCopied,
						onProgress,
						cancellation,
					)
				} else {
					await fs.copyFile(sourcePath, targetPath, fs.constants.COPYFILE_EXCL)

					// Update bytes copied
					if (onProgress) bytesCopied += this.getSizeOnDisk(stats)
				}

				copiedItems.push(item)

				// Report progress after copying
				onProgress?.({ bytesCopied, itemName: item })
			} catch (error) {
				if (cancellation?.signal.aborted || error instanceof WorktreeProcessCleanupError) throw error
				if (requireComplete) throw new Error(`Failed to copy .worktreeinclude item "${item}"`, { cause: error })
				// Log but don't fail on individual copy errors
				console.error(`Failed to copy ${item}:`, error)
			}
		}

		return copiedItems
	}

	private async assertLiteralDestinationParent(parent: string): Promise<void> {
		if (path.relative(parent, await fs.realpath(parent)) !== "")
			throw new Error("The worktree include destination parent changed")
	}

	private async prepareDestination(checkout: string, item: string, signal?: AbortSignal): Promise<string> {
		const components = item.split("/")
		const leaf = components.pop()!
		let parent = checkout
		for (const component of components) {
			await this.assertLiteralDestinationParent(parent)
			signal?.throwIfAborted()
			parent = path.join(parent, component)
			await fs.mkdir(parent).catch((error: unknown) => {
				if (!isFileSystemError(error, "EEXIST")) throw error
			})
		}
		await this.assertLiteralDestinationParent(parent)
		signal?.throwIfAborted()
		return path.join(parent, leaf)
	}

	private async copyDirectoryToNewPath(
		source: string,
		target: string,
		itemName: string,
		bytesCopiedBefore: number,
		onProgress?: CopyProgressCallback,
		cancellation?: WorktreeProcessCancellation,
	): Promise<number> {
		const existing = await fs.lstat(target).catch((error: unknown) => {
			if (!isFileSystemError(error, "ENOENT")) throw error
			return undefined
		})
		if (existing) throw new Error("The destination directory item already exists")

		// Stage beside the destination to keep native writes in a private directory.
		// A populated destination created during copying cannot be replaced by rename.
		const parent = path.dirname(target)
		await this.assertLiteralDestinationParent(parent)
		cancellation?.signal.throwIfAborted()
		const staging = await fs.mkdtemp(path.join(parent, ".alpha-"))
		const staged = path.join(staging, "files")
		let bytesCopied: number
		try {
			bytesCopied = await this.copyDirectoryWithProgress(
				source,
				staged,
				itemName,
				bytesCopiedBefore,
				onProgress,
				cancellation,
			)
			await this.assertLiteralDestinationParent(parent)
			cancellation?.signal.throwIfAborted()
			await fs.rename(staged, target)
		} catch (error) {
			if (error instanceof WorktreeProcessCleanupError) throw error
			try {
				await this.assertLiteralDestinationParent(parent)
				await fs.rm(staging, { recursive: true, force: true })
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Worktree include staging cleanup failed")
			}
			throw error
		}
		await this.assertLiteralDestinationParent(parent)
		await fs.rmdir(staging)
		return bytesCopied
	}

	/**
	 * Get the size on disk of a file (accounts for filesystem block allocation).
	 * Uses blksize to calculate actual disk usage including block overhead.
	 */
	private getSizeOnDisk(stats: { size: number; blksize?: number }): number {
		// Calculate size on disk using filesystem block size
		if (stats.blksize !== undefined && stats.blksize > 0) {
			return stats.blksize * Math.ceil(stats.size / stats.blksize)
		}
		// Fallback to logical size when blksize not available
		return stats.size
	}

	private async getDirectorySizeRecursive(dirPath: string, signal?: AbortSignal): Promise<number> {
		signal?.throwIfAborted()
		const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => [])
		let size = 0
		for (let offset = 0; offset < entries.length; offset += MAX_PROGRESS_SCAN_STATS) {
			signal?.throwIfAborted()
			const batch = entries.slice(offset, offset + MAX_PROGRESS_SCAN_STATS)
			const sizes = await Promise.all(
				batch.map(async (entry) => {
					if (!entry.isFile()) return 0
					const stats = await fs.stat(path.join(dirPath, entry.name)).catch(() => undefined)
					return stats ? this.getSizeOnDisk(stats) : 0
				}),
			)
			size += sizes.reduce((sum, fileSize) => sum + fileSize, 0)
			// Finish the batch before descending so nested directories share the same limit.
			for (const entry of batch) {
				if (entry.isDirectory()) {
					size += await this.getDirectorySizeRecursive(path.join(dirPath, entry.name), signal)
				}
			}
		}
		signal?.throwIfAborted()
		return size
	}

	/**
	 * Use the platform's native copy command and measure destination size when reporting progress.
	 */
	private async copyDirectoryWithProgress(
		source: string,
		target: string,
		itemName: string,
		bytesCopiedBefore: number,
		onProgress?: CopyProgressCallback,
		cancellation?: WorktreeProcessCancellation,
	): Promise<number> {
		cancellation?.signal.throwIfAborted()

		const isWindows = process.platform === "win32"
		const program = isWindows ? "robocopy" : "cp"
		// Keep junctions excluded and override Robocopy's default million retries.
		const args = isWindows
			? [source, target, "/E", "/XJ", "/R:1", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NC", "/NS", "/NP"]
			: ["-r", "--", source, target]
		const proc = spawn(program, args, { windowsHide: true, stdio: "ignore" })
		const execution = new Promise<void>((resolve, reject) => {
			proc.once("error", reject)
			proc.once("close", (code) => {
				if (code !== null && (isWindows ? code < 8 : code === 0)) resolve()
				else reject(new Error(`${program} failed with code ${code}`))
			})
		})
		const copy = joinWorktreeProcess(execution, proc, cancellation)
		if (!onProgress) {
			await copy
			return bytesCopiedBefore
		}

		const progress = new AbortController()
		const signal = cancellation ? AbortSignal.any([progress.signal, cancellation.signal]) : progress.signal
		const poll = (async () => {
			while (!signal.aborted) {
				await delay(500, undefined, { signal })
				if (signal.aborted) return
				const currentSize = await this.getDirectorySizeRecursive(target, signal)
				if (signal.aborted) return
				onProgress({ bytesCopied: bytesCopiedBefore + currentSize, itemName })
			}
		})().catch((error: unknown) => {
			if (!signal.aborted) console.error("Failed to update worktree copy progress:", error)
		})

		try {
			await copy
		} finally {
			progress.abort()
			await poll
		}

		const finalSize = await this.getDirectorySizeRecursive(target, cancellation?.signal)
		return bytesCopiedBefore + finalSize
	}

	/**
	 * Parse a .gitignore-style file and return the patterns
	 */
	private async parseIgnoreFile(filePath: string, requireComplete: boolean): Promise<string[]> {
		try {
			const content = await fs.readFile(filePath, "utf-8")
			return content
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line && !line.startsWith("#"))
		} catch (error) {
			if (requireComplete && !isFileSystemError(error, "ENOENT"))
				throw new Error(`Failed to read worktree include configuration "${path.basename(filePath)}"`, {
					cause: error,
				})
			return []
		}
	}

	/**
	 * Find items in sourceDir that match both matchers
	 */
	private async findMatchingItems(
		sourceDir: string,
		includeMatcher: Ignore,
		gitignoreMatcher: Ignore,
		requireComplete: boolean,
		signal?: AbortSignal,
	): Promise<string[]> {
		const matchingItems: string[] = []
		const pending = [{ relativePath: "", depth: 0 }]
		let visited = 0

		while (pending.length > 0) {
			signal?.throwIfAborted()
			const directory = pending.pop()!
			const directoryPath = path.join(sourceDir, directory.relativePath)
			let entries
			try {
				if (directory.relativePath) {
					const stats = await fs.lstat(directoryPath)
					if (!stats.isDirectory() || stats.isSymbolicLink()) continue
				}
				entries = await fs.readdir(directoryPath, { withFileTypes: true })
			} catch (error) {
				if (requireComplete)
					throw new Error(`Failed to scan .worktreeinclude directory "${directory.relativePath || "."}"`, {
						cause: error,
					})
				continue
			}
			for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
				if (++visited > MAX_DISCOVERY_ENTRIES) {
					throw new Error(".worktreeinclude discovery exceeded its file entry limit")
				}
				if (entry.name.toLowerCase() === ".git" || entry.isSymbolicLink()) continue
				const relativePath = directory.relativePath ? `${directory.relativePath}/${entry.name}` : entry.name
				const matchPath = entry.isDirectory() ? `${relativePath}/` : relativePath
				const matchesWorktreeInclude = includeMatcher.ignores(matchPath)
				const matchesGitignore = gitignoreMatcher.ignores(matchPath)

				if (matchesWorktreeInclude && matchesGitignore) {
					matchingItems.push(relativePath)
				} else if (entry.isDirectory()) {
					// Parent directories need not match an include pattern for a descendant to match.
					if (directory.depth >= MAX_DISCOVERY_DEPTH) {
						throw new Error(".worktreeinclude discovery exceeded its directory depth limit")
					}
					pending.push({ relativePath, depth: directory.depth + 1 })
				}
			}
		}

		return matchingItems
	}
}

// Export singleton instance for convenience
export const worktreeIncludeService = new WorktreeIncludeService()
