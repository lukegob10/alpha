import path from "path"
import { isUtf8 } from "node:buffer"
import fs from "fs/promises"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"

import { analyzeShellCommands, tokenizeShellCommands } from "../auto-approval/shellCommand"
import { getPathRelativeToRoot, resolvePathWithExistingAncestor } from "../tools/pathSafety"

export const LOCK_TEXT_SYMBOL = "\u{1F512}"

/**
 * Controls LLM access to files by enforcing ignore patterns.
 * Designed to be instantiated once in Alpha.ts and passed to file manipulation services.
 * Uses the 'ignore' library to support standard .gitignore syntax in .alphaignore files.
 */
export class AlphaIgnoreController {
	private cwd: string
	private ignoreInstance: Ignore
	private disposables: vscode.Disposable[] = []
	private loadGeneration = 0
	private latestLoad = Promise.resolve()
	private policyLoaded = false
	alphaIgnoreContent: string | undefined

	constructor(cwd: string) {
		this.cwd = cwd
		this.ignoreInstance = ignore()
		this.alphaIgnoreContent = undefined
		// Set up file watcher for .alphaignore
		this.setupFileWatcher()
	}

	/**
	 * Initialize the controller by loading custom patterns
	 * Must be called after construction and before using the controller
	 */
	async initialize(): Promise<void> {
		await this.reload()
		await this.waitForPolicy()
	}

	async waitForPolicy(): Promise<void> {
		let load = this.latestLoad
		for (;;) {
			await load
			if (load === this.latestLoad) break
			load = this.latestLoad
		}
		if (!this.policyLoaded) throw new Error("Unable to load .alphaignore policy")
	}

	private reload(): Promise<void> {
		return (this.latestLoad = this.loadAlphaIgnore())
	}

	/**
	 * Set up the file watcher for .alphaignore changes
	 */
	private setupFileWatcher(): void {
		const alphaIgnorePattern = new vscode.RelativePattern(this.cwd, ".alphaignore")
		const fileWatcher = vscode.workspace.createFileSystemWatcher(alphaIgnorePattern)

		// Watch for changes and updates
		this.disposables.push(
			fileWatcher.onDidChange(() => this.reload()),
			fileWatcher.onDidCreate(() => this.reload()),
			fileWatcher.onDidDelete(() => this.reload()),
		)

		// Add fileWatcher itself to disposables
		this.disposables.push(fileWatcher)
	}

	/**
	 * Load custom patterns from .alphaignore if it exists
	 */
	private async loadAlphaIgnore(): Promise<void> {
		const generation = ++this.loadGeneration
		try {
			const ignorePath = path.join(this.cwd, ".alphaignore")
			// Only confirmed absence may remove known restrictions. Inspect the entry
			// itself so unreadable files and dangling policy links retain the last rules.
			const ignoreFile = await fs.lstat(ignorePath).catch((error: unknown) => {
				if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
					return undefined
				}
				throw error
			})
			if (ignoreFile) {
				const bytes = await fs.readFile(ignorePath)
				if (!isUtf8(bytes)) throw new Error(".alphaignore must contain valid UTF-8")
				const content = bytes.toString("utf8")
				const nextIgnoreInstance = ignore().add(content).add(".alphaignore")
				if (generation !== this.loadGeneration) return

				this.alphaIgnoreContent = content
				this.ignoreInstance = nextIgnoreInstance
			} else {
				if (generation !== this.loadGeneration) return

				this.alphaIgnoreContent = undefined
				this.ignoreInstance = ignore()
			}
			this.policyLoaded = true
		} catch (error) {
			// Retain the last known-good policy if the file cannot be reloaded.
			console.error("Unexpected error loading .alphaignore:", error)
		}
	}

	/**
	 * Lexical prefilter for inventories that do not follow links. Avoid resolving
	 * every entry synchronously. Callers must still verify the real target before
	 * publishing results and must not use this check to authorize direct reads.
	 */
	validateDiscoveredPath(filePath: string, directory = false): boolean {
		if (!this.policyLoaded) return false
		const relative = getPathRelativeToRoot(this.cwd, path.resolve(this.cwd, filePath))
		if (!relative) return false
		return (
			this.alphaIgnoreContent === undefined || !this.ignoreInstance.ignores(directory ? `${relative}/` : relative)
		)
	}

	/**
	 * Check if a file should be accessible to the LLM
	 * Automatically resolves symlinks
	 * @param filePath - Path to check (relative to cwd)
	 * @returns true if file is accessible, false if ignored
	 */
	validateAccess(filePath: string): boolean {
		if (!this.policyLoaded) return false
		// Always allow access if .alphaignore does not exist
		if (this.alphaIgnoreContent === undefined) {
			return true
		}
		try {
			const absolutePath = path.resolve(this.cwd, filePath)
			const lexicalRelativePath = getPathRelativeToRoot(this.cwd, absolutePath)

			if (lexicalRelativePath !== undefined && this.ignoreInstance.ignores(lexicalRelativePath)) {
				return false
			}

			// Follow symlinks and junctions, including for a not-yet-created file.
			const realRoot = resolvePathWithExistingAncestor(this.cwd)
			const realPath = resolvePathWithExistingAncestor(absolutePath)
			const relativePath = getPathRelativeToRoot(realRoot, realPath)

			// Ignore policy is workspace-relative. Outside targets are handled by the
			// separate outside-workspace approval boundary.
			return relativePath === undefined || !this.ignoreInstance.ignores(relativePath)
		} catch (error) {
			// Allow access to files outside cwd or on errors (backward compatibility)
			return true
		}
	}

	/**
	 * Check if a terminal command should be allowed to execute based on file access patterns
	 * @param command - Terminal command to validate
	 * @param workingDirectory - Command working directory, relative to the workspace root when not absolute
	 * @returns path of file that is being accessed if it is being accessed, undefined if command is allowed
	 */
	validateCommand(command: string, workingDirectory: string = "."): string | undefined {
		if (!this.policyLoaded) return ".alphaignore"
		// Always allow if no .alphaignore exists
		if (this.alphaIgnoreContent === undefined) {
			return undefined
		}

		// Commands that read file contents
		const fileReadingCommands = [
			// Unix commands
			"cat",
			"less",
			"more",
			"head",
			"tail",
			"grep",
			"awk",
			"sed",
			// PowerShell commands and aliases
			"get-content",
			"gc",
			"type",
			"select-string",
			"sls",
		]

		const shellAnalysis = analyzeShellCommands(command)
		const commandSources = [command, ...shellAnalysis.commands]
		for (const parts of commandSources.flatMap((source) => tokenizeShellCommands(source))) {
			if (parts.length === 0 || !fileReadingCommands.includes(parts[0].toLowerCase())) continue

			// This check precedes shell dispatch. A command name alone cannot establish cmdlet parameter semantics.
			for (const argument of parts.slice(1)) {
				const inlinePathParameter = argument.match(/^-(?:LiteralPath|Path):(.+)$/i)
				if (argument.startsWith("-") && !inlinePathParameter) continue
				const candidatePath = inlinePathParameter?.[1] ?? argument
				if (!this.validateAccess(path.resolve(this.cwd, workingDirectory, candidatePath))) {
					return candidatePath
				}
			}
		}
		if (shellAnalysis.malformedSubstitution) {
			return "malformed shell substitution"
		}

		return undefined
	}

	/**
	 * Filter an array of paths, removing those that should be ignored
	 * @param paths - Array of paths to filter (relative to cwd)
	 * @returns Array of allowed paths
	 */
	filterPaths(paths: string[]): string[] {
		try {
			return paths
				.map((p) => ({
					path: p,
					allowed: this.validateAccess(p),
				}))
				.filter((x) => x.allowed)
				.map((x) => x.path)
		} catch (error) {
			console.error("Error filtering paths:", error)
			return [] // Fail closed for security
		}
	}

	/**
	 * Clean up resources when the controller is no longer needed
	 */
	dispose(): void {
		this.loadGeneration++
		this.disposables.forEach((d) => d.dispose())
		this.disposables = []
	}

	/**
	 * Get formatted instructions about the .alphaignore file for the LLM
	 * @returns Formatted instructions or undefined if .alphaignore doesn't exist
	 */
	getInstructions(): string | undefined {
		if (this.alphaIgnoreContent === undefined) {
			return undefined
		}

		return `# .alphaignore\n\n(The following is provided by a root-level .alphaignore file where the user has specified files and directories that should not be accessed. When using list_files, you'll notice a ${LOCK_TEXT_SYMBOL} next to files that are blocked. Attempting to access the file's contents e.g. through read_file will result in an error.)\n\n${this.alphaIgnoreContent}\n.alphaignore`
	}
}
