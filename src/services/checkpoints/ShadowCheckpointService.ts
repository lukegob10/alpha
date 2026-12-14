import fs from "fs/promises"
import { realpathSync } from "fs"
import os from "os"
import * as path from "path"
import crypto from "crypto"
import EventEmitter from "events"

import { simpleGit, type SimpleGit, type SimpleGitOptions } from "simple-git"
import pWaitFor from "p-wait-for"
import * as vscode from "vscode"

import { fileExistsAtPath } from "../../utils/fs"
import { arePathsEqual } from "../../utils/path"
import { executeRipgrep } from "../../services/search/file-search"
import { t } from "../../i18n"

import { CheckpointDiff, CheckpointResult, CheckpointEventMap } from "./types"
import { getExcludePatterns } from "./excludes"

type CheckpointSimpleGitOptions = Partial<SimpleGitOptions> & {
	unsafe?: NonNullable<SimpleGitOptions["unsafe"]> & {
		allowUnsafeConfigEnvCount?: boolean
		allowUnsafeTemplateDir?: boolean
	}
}

const EXCLUDED_VENV_PATHSPECS = [":(glob).venv", ":(glob).venv/**", ":(glob)**/.venv", ":(glob)**/.venv/**"] as const
const EXCLUDED_CHECKPOINT_PATHSPECS = [...EXCLUDED_VENV_PATHSPECS, ".alpha/code-index"] as const
const CHECKPOINT_COMMIT_HASH_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

/**
 * Creates a SimpleGit instance with sanitized environment variables to prevent
 * interference from inherited git environment variables like GIT_DIR and GIT_WORK_TREE.
 * This ensures checkpoint operations always target the intended shadow repository.
 *
 * @param baseDir - The directory where git operations should be executed
 * @returns A SimpleGit instance with sanitized environment
 */
function createSanitizedGit(baseDir: string, signal?: AbortSignal): SimpleGit {
	// Create a clean environment by explicitly unsetting git-related environment variables
	// that could interfere with checkpoint operations
	const sanitizedEnv: Record<string, string> = {}

	// Copy all environment variables except git-specific ones
	for (const [key, value] of Object.entries(process.env)) {
		// Skip git environment variables that would override repository location
		// or inject process-level Git config into checkpoint operations.
		if (
			key === "GIT_DIR" ||
			key === "GIT_WORK_TREE" ||
			key === "GIT_INDEX_FILE" ||
			key === "GIT_OBJECT_DIRECTORY" ||
			key === "GIT_ALTERNATE_OBJECT_DIRECTORIES" ||
			key === "GIT_CEILING_DIRECTORIES" ||
			key === "GIT_TEMPLATE_DIR" ||
			key === "GIT_PAGER" ||
			key === "PAGER" ||
			key === "GIT_CONFIG_COUNT" ||
			key === "GIT_CONFIG_PARAMETERS" ||
			/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)
		) {
			continue
		}

		// Only include defined values
		if (value !== undefined) {
			sanitizedEnv[key] = value
		}
	}

	const options: CheckpointSimpleGitOptions = {
		baseDir,
		abort: signal,
		// Keep checkpoint commits deterministic without spawning config commands.
		config: [
			// Checkpoints must observe edits even when user Git settings favor cached
			// metadata, and the task's index must remain self-contained.
			"core.ignorestat=false",
			"core.splitIndex=false",
			"commit.gpgSign=false",
			"user.name=Alpha",
			"user.email=noreply@example.com",
		],
		unsafe: {
			allowUnsafeConfigEnvCount: true,
			allowUnsafeTemplateDir: true,
		},
	}

	// Create git instance and set the sanitized environment
	const git = simpleGit(options)

	// Use the .env() method to set the complete sanitized environment
	// This replaces the inherited environment with our sanitized version
	git.env(sanitizedEnv)

	return git
}

export abstract class ShadowCheckpointService extends EventEmitter {
	public readonly taskId: string
	public readonly checkpointsDir: string
	public readonly workspaceDir: string

	protected _checkpoints: string[] = []
	protected _baseHash?: string

	protected readonly dotGitDir: string
	protected git?: SimpleGit
	protected readonly log: (message: string) => void
	protected shadowGitConfigWorktree?: string
	private checkpointOperationTail: Promise<void> = Promise.resolve()

	public get baseHash() {
		return this._baseHash
	}

	protected set baseHash(value: string | undefined) {
		this._baseHash = value
	}

	public get isInitialized() {
		return !!this.git
	}

	public getCheckpoints(): string[] {
		return this._checkpoints.slice()
	}

	constructor(taskId: string, checkpointsDir: string, workspaceDir: string, log: (message: string) => void) {
		super()

		const homedir = os.homedir()
		const desktopPath = path.join(homedir, "Desktop")
		const documentsPath = path.join(homedir, "Documents")
		const downloadsPath = path.join(homedir, "Downloads")
		const protectedPaths = [homedir, desktopPath, documentsPath, downloadsPath]
		let canonicalWorkspaceDir: string
		try {
			canonicalWorkspaceDir = realpathSync.native(path.resolve(workspaceDir))
		} catch {
			throw new Error(`Cannot use checkpoints in ${workspaceDir}`)
		}
		const canonicalProtectedPaths = protectedPaths.map((protectedPath) => {
			try {
				return realpathSync.native(path.resolve(protectedPath))
			} catch {
				return path.resolve(protectedPath)
			}
		})
		const filesystemRoot = path.parse(canonicalWorkspaceDir).root

		if (
			arePathsEqual(canonicalWorkspaceDir, filesystemRoot) ||
			canonicalProtectedPaths.some((protectedPath) => arePathsEqual(protectedPath, canonicalWorkspaceDir))
		) {
			throw new Error(`Cannot use checkpoints in ${workspaceDir}`)
		}

		this.taskId = taskId
		this.checkpointsDir = checkpointsDir
		this.workspaceDir = workspaceDir

		this.dotGitDir = path.join(this.checkpointsDir, ".git")
		this.log = log
	}

	public async initShadowGit(onInit?: () => Promise<void>, signal?: AbortSignal) {
		if (this.git) {
			throw new Error("Shadow git repo already initialized")
		}

		const startTime = Date.now()
		const phaseDurations: string[] = []
		const measurePhase = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
			const phaseStartTime = Date.now()
			try {
				signal?.throwIfAborted()
				const result = await operation()
				signal?.throwIfAborted()
				return result
			} finally {
				phaseDurations.push(`${name} ${Date.now() - phaseStartTime}ms`)
			}
		}

		const existingShadowRepository = await measurePhase("shadow lookup", () => fileExistsAtPath(this.dotGitDir))
		const nestedScanStartTime = Date.now()
		const nestedGitPath = await this.getNestedGitRepository(existingShadowRepository ? "existing" : "new", signal)
		signal?.throwIfAborted()
		const nestedScanDuration = Date.now() - nestedScanStartTime

		if (nestedGitPath) {
			this.throwNestedGitRepositoryError(nestedGitPath)
		}

		await measurePhase("shadow directory setup", () => fs.mkdir(this.checkpointsDir, { recursive: true }))
		const gitClientSetupStartTime = Date.now()
		const git = createSanitizedGit(this.checkpointsDir, signal)
		phaseDurations.push(`git client setup ${Date.now() - gitClientSetupStartTime}ms`)

		let created = false
		let initialSnapshotDuration: number | undefined
		let initialSnapshotBreakdown: string | undefined

		let hasBaseline = false
		if (existingShadowRepository) {
			this.log(`[${this.constructor.name}#initShadowGit] shadow git repo already exists at ${this.dotGitDir}`)
			const worktree = await measurePhase("worktree config lookup", () => this.getShadowGitConfigWorktree(git))
			if (worktree && !arePathsEqual(worktree.trim(), this.workspaceDir)) {
				throw new Error(
					`Checkpoints can only be used in the original workspace: ${worktree.trim()} !== ${this.workspaceDir}`,
				)
			}
			hasBaseline = await measurePhase("baseline verification", () => this.hasCommittedBaseline(git, signal))
			if (hasBaseline && !worktree) {
				throw new Error("Checkpoints require core.worktree to be set in the shadow git config")
			}
		}
		if (hasBaseline) {
			await measurePhase("exclude file write", () => this.writeExcludeFile())
			await measurePhase("tracked exclude migration", () => this.migrateTrackedExcludes(git))
			this.baseHash = await measurePhase("base commit lookup", () => git.revparse(["HEAD"]))
		} else {
			this.log(`[${this.constructor.name}#initShadowGit] creating shadow git repo at ${this.checkpointsDir}`)
			// A terminated Git process can strand index.lock. Publish a fresh database only
			// after its first commit, without replacing a competing service's nonempty .git.
			const staging = existingShadowRepository
				? undefined
				: await fs.mkdtemp(path.join(this.checkpointsDir, ".init-"))
			try {
				const initialGit = staging ? createSanitizedGit(staging, signal) : git
				const initialGitDir = staging ? path.join(staging, ".git") : this.dotGitDir
				if (!existingShadowRepository) {
					await measurePhase("git init", () => initialGit.init({ "--template": "" }))
				} else {
					// A failed initial add may have left files staged that are now excluded.
					await measurePhase("clear incomplete index", () => initialGit.raw(["read-tree", "--empty"]))
				}
				await measurePhase(
					"worktree config",
					() => initialGit.addConfig("core.worktree", this.workspaceDir), // Sets the working tree to the current workspace.
				)
				await measurePhase("exclude file write", () => this.writeExcludeFile(initialGitDir))
				const initialSnapshotStartTime = Date.now()
				const stageStartTime = Date.now()
				try {
					await this.stageAll(initialGit)
				} catch (error) {
					signal?.throwIfAborted()
					// Git can fail before writing a gitlink for an uncommitted nested repository.
					const nestedGitPathAfterStageFailure = await this.getNestedGitRepository("existing", signal)
					if (nestedGitPathAfterStageFailure) {
						this.throwNestedGitRepositoryError(nestedGitPathAfterStageFailure)
					}
					throw error
				}
				signal?.throwIfAborted()
				const stageDuration = Date.now() - stageStartTime
				const indexValidationStartTime = Date.now()
				const nestedGitlinkPath = await this.getNestedGitRepositoryFromIndex(initialGit)
				signal?.throwIfAborted()
				const indexValidationDuration = Date.now() - indexValidationStartTime
				if (nestedGitlinkPath) {
					this.throwNestedGitRepositoryError(nestedGitlinkPath)
				}
				const commitStartTime = Date.now()
				const { commit } = await initialGit.commit("initial commit", { "--allow-empty": null })
				signal?.throwIfAborted()
				const commitDuration = Date.now() - commitStartTime
				initialSnapshotDuration = Date.now() - initialSnapshotStartTime
				initialSnapshotBreakdown = `git add ${stageDuration}ms, index validation ${indexValidationDuration}ms, initial commit ${commitDuration}ms`
				if (staging) await fs.rename(initialGitDir, this.dotGitDir)
				this.baseHash = commit
				created = true
			} finally {
				if (staging) await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 })
			}
		}

		const duration = Date.now() - startTime
		const durationDetails = [
			`nested repository scan ${nestedScanDuration}ms`,
			`setup phases: ${phaseDurations.join(", ")}`,
			...(initialSnapshotDuration === undefined
				? []
				: [`initial snapshot ${initialSnapshotDuration}ms (${initialSnapshotBreakdown})`]),
		].join(", ")

		this.log(
			`[${this.constructor.name}#initShadowGit] initialized shadow repo with base commit ${this.baseHash} in ${duration}ms (${durationDetails})`,
		)

		signal?.throwIfAborted()
		// The initialization signal ends with that attempt. Keep later host restore
		// operations independent from a cancelled task or an expired init deadline.
		this.git = signal ? createSanitizedGit(this.checkpointsDir) : git
		try {
			await onInit?.()
			signal?.throwIfAborted()
		} catch (error) {
			this.git = undefined
			throw error
		}

		this.emit("initialize", {
			type: "initialize",
			workspaceDir: this.workspaceDir,
			baseHash: this.baseHash,
			created,
			duration,
		})

		return { created, duration }
	}

	// Add basic excludes directly in git config, while respecting any
	// .gitignore in the workspace.
	// .git/info/exclude is local to the shadow git repo, so it's not
	// shared with the main repo - and won't conflict with user's
	// .gitignore.
	protected async writeExcludeFile(dotGitDir = this.dotGitDir) {
		await fs.mkdir(path.join(dotGitDir, "info"), { recursive: true })
		const patterns = await getExcludePatterns(this.workspaceDir)
		await fs.writeFile(path.join(dotGitDir, "info", "exclude"), patterns.join("\n"))
	}

	private async hasCommittedBaseline(git: SimpleGit, signal?: AbortSignal): Promise<boolean> {
		try {
			await git.revparse(["--verify", "HEAD^{commit}"])
			return true
		} catch (error) {
			signal?.throwIfAborted()
			// Only resume an unborn first snapshot. A broken HEAD in a repository with
			// history must never turn into another initial commit.
			if (!(await fs.lstat(this.dotGitDir)).isDirectory()) throw error
			const head = await git.raw(["symbolic-ref", "HEAD"])
			if (!head.startsWith("refs/heads/")) throw error
			if (await git.raw(["rev-list", "--all", "--reflog", "--max-count=1"])) throw error
			return false
		}
	}

	private async stageAll(git: SimpleGit) {
		try {
			await git.add([".", "--ignore-errors"])
		} catch (error) {
			const normalizedError = error instanceof Error ? error : new Error(String(error))
			this.log(`[${this.constructor.name}#stageAll] failed to add files to git: ${normalizedError.message}`)
			throw normalizedError
		}
	}

	private async migrateTrackedExcludes(git: SimpleGit): Promise<void> {
		// A failed add can leave this private index partially staged. Rebuild it
		// from the last complete checkpoint before applying exclusion migrations.
		await git.raw(["read-tree", "HEAD"])

		const trackedExcludedPaths = await git.raw(["ls-files", "-z", "--", ...EXCLUDED_CHECKPOINT_PATHSPECS])
		if (!trackedExcludedPaths) {
			return
		}

		// Remove generated or dependency paths from the shadow index only. The user's
		// workspace remains untouched and the new excludes prevent re-staging.
		await git.raw(["rm", "-r", "-f", "--cached", "--ignore-unmatch", "--", ...EXCLUDED_CHECKPOINT_PATHSPECS])

		const stagedChanges = await git.diffSummary(["--cached"])
		const unexpectedChanges = stagedChanges.files.filter(({ file }) => {
			const normalizedPath = file.replace(/\\/g, "/")
			const isExcludedVenv = normalizedPath.split("/").includes(".venv")
			const isExcludedCodeIndex =
				normalizedPath === ".alpha/code-index" || normalizedPath.startsWith(".alpha/code-index/")
			return !isExcludedVenv && !isExcludedCodeIndex
		})
		if (unexpectedChanges.length > 0) {
			throw new Error(
				`Checkpoint exclusion migration staged unexpected paths: ${unexpectedChanges
					.map(({ file }) => file)
					.join(", ")}`,
			)
		}

		const { commit } = await git.commit("Update checkpoint exclusions")
		if (!commit) {
			throw new Error("Checkpoint exclusion migration did not create a commit")
		}

		this.log(
			`[${this.constructor.name}#migrateTrackedExcludes] removed ${stagedChanges.files.length} tracked excluded path(s) from the shadow repository`,
		)
	}

	private throwNestedGitRepositoryError(nestedGitPath: string): never {
		const relativePath = path.relative(this.workspaceDir, nestedGitPath)
		const message = t("common:errors.nested_git_repos_warning", { path: relativePath })
		vscode.window.showErrorMessage(message)

		throw new Error(
			`Checkpoints are disabled because a nested git repository was detected at: ${relativePath}. ` +
				"Please remove or relocate nested git repositories to use the checkpoints feature.",
		)
	}

	private async getNestedGitRepository(
		scan: "new" | "existing" | "restore",
		signal?: AbortSignal,
	): Promise<string | null> {
		try {
			signal?.throwIfAborted()
			// New snapshots can skip checkpoint-excluded directories. Existing indexes may still track
			// files there, and a workspace .gitignore can override the shadow repo's exclude file.
			const excludePatternStartTime = Date.now()
			const excludePatterns = await getExcludePatterns(this.workspaceDir)
			const excludePatternDuration = Date.now() - excludePatternStartTime
			const checkpointExcludedDirectories = excludePatterns
				.filter(
					(pattern) =>
						pattern.endsWith("/") &&
						pattern !== ".git/" &&
						(scan === "new" || (scan === "existing" && pattern === ".venv/")),
				)
				.map((pattern) => `!**/${pattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")}/**`)

			// Linked worktrees and submodules can have a .git file instead of a directory.
			const args = [
				"--files",
				"--hidden",
				"--follow",
				"-g",
				"**/.git",
				"-g",
				"**/.git/HEAD",
				...checkpointExcludedDirectories.flatMap((pattern) => ["-g", pattern]),
				this.workspaceDir,
			]

			const ripgrepStartTime = Date.now()
			const gitPaths = await executeRipgrep({ args, workspacePath: this.workspaceDir, signal })
			signal?.throwIfAborted()
			const ripgrepDuration = Date.now() - ripgrepStartTime
			this.log(
				`[${this.constructor.name}#getNestedGitRepository] task ${this.taskId} scan phases: exclude-pattern discovery ${excludePatternDuration}ms, ripgrep resolution/process ${ripgrepDuration}ms`,
			)

			const nestedGitPaths = gitPaths.filter(({ type, path: filePath }) => {
				if (type !== "file") return false
				const normalizedPath = filePath.replace(/\\/g, "/")
				return (
					!normalizedPath.startsWith(".git/") &&
					(normalizedPath.endsWith("/.git") || normalizedPath.endsWith("/.git/HEAD"))
				)
			})

			if (nestedGitPaths.length > 0) {
				const marker = nestedGitPaths[0].path
				const gitDir = path.basename(marker) === ".git" ? marker : path.dirname(marker)
				const repoDir = path.dirname(gitDir)

				const absolutePath = path.join(this.workspaceDir, repoDir)

				this.log(
					`[${this.constructor.name}#getNestedGitRepository] found ${nestedGitPaths.length} nested git repositories, first at: ${repoDir}`,
				)
				return absolutePath
			}

			return null
		} catch (error) {
			this.log(
				`[${this.constructor.name}#getNestedGitRepository] failed to check for nested git repos: ${error instanceof Error ? error.message : String(error)}`,
			)

			throw new Error("Unable to verify that the workspace contains no nested Git repositories", {
				cause: error,
			})
		}
	}

	private async getNestedGitRepositoryFromIndex(git: SimpleGit): Promise<string | undefined> {
		const entries = (await git.raw(["ls-files", "--stage", "-z"])).split("\0")
		for (const entry of entries) {
			const pathSeparator = entry.indexOf("\t")
			if (pathSeparator === -1 || entry.slice(0, pathSeparator).split(" ", 1)[0] !== "160000") {
				continue
			}

			return path.resolve(this.workspaceDir, entry.slice(pathSeparator + 1))
		}

		return undefined
	}

	private async getShadowGitConfigWorktree(git: SimpleGit) {
		if (!this.shadowGitConfigWorktree) {
			// A failed read is not evidence that initialization stopped before binding the workspace.
			this.shadowGitConfigWorktree = (await git.getConfig("core.worktree")).value || undefined
		}

		return this.shadowGitConfigWorktree
	}

	private enqueueCheckpointOperation<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.checkpointOperationTail.then(operation, operation)
		this.checkpointOperationTail = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	public saveCheckpoint(
		message: string,
		options?: { allowEmpty?: boolean; suppressMessage?: boolean; signal?: AbortSignal },
	): Promise<CheckpointResult | undefined> {
		return this.enqueueCheckpointOperation(() => {
			options?.signal?.throwIfAborted()
			return this.saveCheckpointTransaction(message, options)
		})
	}

	private async saveCheckpointTransaction(
		message: string,
		options?: { allowEmpty?: boolean; suppressMessage?: boolean; signal?: AbortSignal },
	): Promise<CheckpointResult | undefined> {
		try {
			this.log(
				`[${this.constructor.name}#saveCheckpoint] starting checkpoint save (allowEmpty: ${options?.allowEmpty ?? false})`,
			)

			if (!this.git) {
				throw new Error("Shadow git repo not initialized")
			}
			const signal = options?.signal
			signal?.throwIfAborted()
			const git = signal ? createSanitizedGit(this.checkpointsDir, signal) : this.git

			const startTime = Date.now()
			await this.stageAll(git)
			signal?.throwIfAborted()

			if (!options?.allowEmpty) {
				const stagedChanges = await git.diffSummary(["--cached"])
				signal?.throwIfAborted()
				if (stagedChanges.files.length === 0) {
					const duration = Date.now() - startTime
					this.log(
						`[${this.constructor.name}#saveCheckpoint] found no staged changes after ${duration}ms; skipping checkpoint commit`,
					)
					return undefined
				}
			}

			const commitArgs = options?.allowEmpty ? { "--allow-empty": null } : undefined
			const result = await git.commit(message, commitArgs)
			signal?.throwIfAborted()
			const fromHash = this._checkpoints[this._checkpoints.length - 1] ?? this.baseHash!
			const toHash = result.commit || fromHash
			const duration = Date.now() - startTime

			if (result.commit) {
				this._checkpoints.push(toHash)
				this.emit("checkpoint", {
					type: "checkpoint",
					fromHash,
					toHash,
					duration,
					suppressMessage: options?.suppressMessage ?? false,
				})
			}

			if (result.commit) {
				this.log(
					`[${this.constructor.name}#saveCheckpoint] checkpoint saved in ${duration}ms -> ${result.commit}`,
				)
				return result
			} else {
				this.log(`[${this.constructor.name}#saveCheckpoint] found no changes to commit in ${duration}ms`)
				return undefined
			}
		} catch (e) {
			const error = e instanceof Error ? e : new Error(String(e))
			this.log(`[${this.constructor.name}#saveCheckpoint] failed to create checkpoint: ${error.message}`)
			this.emitCheckpointError(error)
			throw error
		}
	}

	public restoreCheckpoint(commitHash: string, isCurrent?: () => boolean): Promise<void | false> {
		return this.enqueueCheckpointOperation(() => this.restoreCheckpointTransaction(commitHash, isCurrent))
	}

	private async restoreCheckpointTransaction(commitHash: string, isCurrent?: () => boolean): Promise<void | false> {
		if (isCurrent?.() === false) return false
		try {
			this.log(`[${this.constructor.name}#restoreCheckpoint] starting checkpoint restore`)

			const git = this.git
			if (!git) {
				throw new Error("Shadow git repo not initialized")
			}

			if (!CHECKPOINT_COMMIT_HASH_PATTERN.test(commitHash)) {
				throw new Error("Invalid checkpoint commit hash")
			}

			const resolvedCommitHash = (await git.revparse(["--verify", `${commitHash}^{commit}`])).trim()
			if (isCurrent?.() === false) return false
			const nestedGitPath = await this.getNestedGitRepository("restore")
			if (isCurrent?.() === false) return false
			if (nestedGitPath) this.throwNestedGitRepositoryError(nestedGitPath)
			const start = Date.now()
			// Keep Git's nested-repository protection if one appears after the scan.
			// Once clean starts, keep the restore transaction joined through reset.
			await git.clean("f", ["-d"])
			await git.reset(["--hard", resolvedCommitHash])

			// Remove all checkpoints after the specified commitHash.
			const checkpointIndex = this._checkpoints.indexOf(resolvedCommitHash)

			if (checkpointIndex !== -1) {
				this._checkpoints = this._checkpoints.slice(0, checkpointIndex + 1)
			}

			const duration = Date.now() - start
			this.emit("restore", { type: "restore", commitHash: resolvedCommitHash, duration })
			this.log(
				`[${this.constructor.name}#restoreCheckpoint] restored checkpoint ${resolvedCommitHash} in ${duration}ms`,
			)
		} catch (e) {
			const error = e instanceof Error ? e : new Error(String(e))
			this.log(`[${this.constructor.name}#restoreCheckpoint] failed to restore checkpoint: ${error.message}`)
			this.emitCheckpointError(error)
			throw error
		}
	}

	public getDiff({ from, to }: { from?: string; to?: string }): Promise<CheckpointDiff[]> {
		return this.enqueueCheckpointOperation(() => this.getDiffTransaction({ from, to }))
	}

	private async readCurrentDiffContent(git: SimpleGit, relativePath: string, absolutePath: string): Promise<string> {
		try {
			const stats = await fs.lstat(absolutePath)
			return stats.isSymbolicLink()
				? await git.show([`:${relativePath}`])
				: await fs.readFile(absolutePath, "utf8")
		} catch {
			return ""
		}
	}

	private async getDiffTransaction({ from, to }: { from?: string; to?: string }): Promise<CheckpointDiff[]> {
		if (!this.git) {
			throw new Error("Shadow git repo not initialized")
		}

		const result = []

		if (!from) {
			from = (await this.git.raw(["rev-list", "--max-parents=0", "HEAD"])).trim()
		}

		// Only live-workspace comparisons need staging to include untracked files.
		// Historical comparisons read immutable commits and must not touch the index.
		if (!to) {
			await this.stageAll(this.git)
		}

		this.log(`[${this.constructor.name}#getDiff] diffing ${to ? `${from}..${to}` : `${from}..HEAD`}`)
		// Each checkpoint diff entry has one path. Keep both paths of a rename as separate entries.
		const revision = to ? `${from}..${to}` : from
		const files = await this.git.raw(["diff", "--name-only", "--no-renames", "-z", revision, "--"])

		const cwdPath = (await this.getShadowGitConfigWorktree(this.git)) || this.workspaceDir || ""

		for (const relPath of files.split("\0").filter(Boolean)) {
			const absPath = path.join(cwdPath, relPath)
			const before = await this.git.show([`${from}:${relPath}`]).catch(() => "")

			const after = to
				? await this.git.show([`${to}:${relPath}`]).catch(() => "")
				: await this.readCurrentDiffContent(this.git, relPath, absPath)

			result.push({ paths: { relative: relPath, absolute: absPath }, content: { before, after } })
		}

		return result
	}

	/**
	 * EventEmitter
	 */

	private emitCheckpointError(error: Error): void {
		// Node treats an unhandled "error" event as a new exception. Preserve the
		// original Git error when the UI has not registered an observer yet.
		if (this.listenerCount("error") > 0) {
			this.emit("error", { type: "error", error })
		}
	}

	override emit<K extends keyof CheckpointEventMap>(event: K, data: CheckpointEventMap[K]) {
		return super.emit(event, data)
	}

	override on<K extends keyof CheckpointEventMap>(event: K, listener: (data: CheckpointEventMap[K]) => void) {
		return super.on(event, listener)
	}

	override off<K extends keyof CheckpointEventMap>(event: K, listener: (data: CheckpointEventMap[K]) => void) {
		return super.off(event, listener)
	}

	override once<K extends keyof CheckpointEventMap>(event: K, listener: (data: CheckpointEventMap[K]) => void) {
		return super.once(event, listener)
	}

	/**
	 * Storage
	 */

	public static hashWorkspaceDir(workspaceDir: string) {
		return crypto.createHash("sha256").update(workspaceDir).digest("hex").toString().slice(0, 8)
	}

	protected static taskRepoDir({ taskId, globalStorageDir }: { taskId: string; globalStorageDir: string }) {
		return path.join(globalStorageDir, "tasks", taskId, "checkpoints")
	}

	protected static workspaceRepoDir({
		globalStorageDir,
		workspaceDir,
	}: {
		globalStorageDir: string
		workspaceDir: string
	}) {
		return path.join(globalStorageDir, "checkpoints", this.hashWorkspaceDir(workspaceDir))
	}

	public static async deleteTask({
		taskId,
		globalStorageDir,
		workspaceDir,
	}: {
		taskId: string
		globalStorageDir: string
		workspaceDir: string
	}) {
		const workspaceRepoDir = this.workspaceRepoDir({ globalStorageDir, workspaceDir })
		try {
			const repo = await fs.lstat(workspaceRepoDir)
			const dotGit = await fs.lstat(path.join(workspaceRepoDir, ".git"))
			if (!repo.isDirectory() || repo.isSymbolicLink() || !dotGit.isDirectory() || dotGit.isSymbolicLink()) {
				throw new Error("Invalid legacy checkpoint repository")
			}
		} catch (error) {
			// Current checkpoints live inside each task directory. Most chat deletions
			// have no legacy shared repository to clean up.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return
			throw error
		}
		const branchName = `alpha-${taskId}`
		const git = createSanitizedGit(workspaceRepoDir)
		const success = await this.deleteBranch(git, branchName)

		if (success) {
			console.log(`[${this.name}#deleteTask.${taskId}] deleted branch ${branchName}`)
		} else {
			throw new Error(`Could not delete legacy checkpoint branch ${branchName}`)
		}
	}

	public static async deleteBranch(git: SimpleGit, branchName: string) {
		const branches = await git.branchLocal()

		if (!branches.all.includes(branchName)) {
			return true
		}

		const currentBranch = await git.revparse(["--abbrev-ref", "HEAD"])

		if (currentBranch === branchName) {
			const worktree = await git.getConfig("core.worktree")

			try {
				await git.raw(["config", "--unset", "core.worktree"])
				await git.reset(["--hard"])
				await git.clean("f", ["-d"])
				const defaultBranch = branches.all.includes("main") ? "main" : "master"
				await git.checkout([defaultBranch, "--force"])

				await pWaitFor(
					async () => {
						const newBranch = await git.revparse(["--abbrev-ref", "HEAD"])
						return newBranch === defaultBranch
					},
					{ interval: 500, timeout: 2_000 },
				)

				await git.branch(["-D", branchName])
				return true
			} catch (error) {
				console.error(
					`[${this.constructor.name}#deleteBranch] failed to delete branch ${branchName}: ${error instanceof Error ? error.message : String(error)}`,
				)

				return false
			} finally {
				if (worktree.value) {
					await git.addConfig("core.worktree", worktree.value)
				}
			}
		} else {
			await git.branch(["-D", branchName])
			return true
		}
	}
}
