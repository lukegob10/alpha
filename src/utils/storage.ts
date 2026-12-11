import * as vscode from "vscode"
import * as path from "path"
import * as fs from "fs/promises"
import { constants as fsConstants } from "fs"

import { Package } from "../shared/package"
import { t } from "../i18n"

function isAbsoluteStoragePath(value: unknown): value is string {
	return typeof value === "string" && !value.includes("\0") && path.isAbsolute(value)
}

/**
 * Gets the base storage path for conversations
 * If a custom path is configured, uses that path
 * Otherwise uses the default VSCode extension global storage path
 */
export async function getStorageBasePath(defaultPath: string, { readOnly = false } = {}): Promise<string> {
	let customStoragePath: unknown

	try {
		customStoragePath = vscode.workspace.getConfiguration(Package.name).get("customStoragePath", "")
	} catch {
		console.warn("Could not access VSCode configuration - using default path")
		return defaultPath
	}

	if (!isAbsoluteStoragePath(customStoragePath)) {
		if (!readOnly && typeof customStoragePath === "string" && customStoragePath && vscode.window) {
			void vscode.window.showErrorMessage(
				t("common:errors.custom_storage_path_unusable", { path: customStoragePath }),
			)
		}
		return defaultPath
	}

	try {
		if (readOnly) {
			if (!(await fs.stat(customStoragePath)).isDirectory()) return defaultPath
		} else {
			await fs.mkdir(customStoragePath, { recursive: true })
		}

		// Check directory write permission without creating temp files
		await fs.access(customStoragePath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK)

		return customStoragePath
	} catch (error) {
		if (readOnly) {
			// A missing path may be a new configured root that the next write creates.
			return (error as NodeJS.ErrnoException).code === "ENOENT" ? customStoragePath : defaultPath
		}
		// If path is unusable, report error and fall back to default path
		console.error(`Custom storage path is unusable: ${error instanceof Error ? error.message : String(error)}`)
		if (vscode.window) {
			vscode.window.showErrorMessage(t("common:errors.custom_storage_path_unusable", { path: customStoragePath }))
		}
		return defaultPath
	}
}

/** Resolves the configured storage location without creating or modifying directories. */
export function getStorageBasePathReadOnly(defaultPath: string): string {
	try {
		const customStoragePath = vscode.workspace.getConfiguration(Package.name).get("customStoragePath", "")
		return isAbsoluteStoragePath(customStoragePath) ? customStoragePath : defaultPath
	} catch {
		return defaultPath
	}
}

/**
 * Gets the storage directory path for a task
 */
export function resolveTaskDirectoryPath(basePath: string, taskId: string): string {
	const isSinglePathComponent =
		taskId.length > 0 &&
		taskId !== "." &&
		taskId !== ".." &&
		!taskId.includes("\0") &&
		path.posix.basename(taskId) === taskId &&
		path.win32.basename(taskId) === taskId &&
		!path.posix.isAbsolute(taskId) &&
		!path.win32.isAbsolute(taskId)

	if (!isSinglePathComponent) {
		throw new Error("Invalid task ID")
	}

	const tasksRoot = path.resolve(basePath, "tasks")
	const taskDir = path.resolve(tasksRoot, taskId)
	const relativeTaskPath = path.relative(tasksRoot, taskDir)
	if (
		!relativeTaskPath ||
		relativeTaskPath === ".." ||
		relativeTaskPath.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relativeTaskPath)
	) {
		throw new Error("Invalid task ID")
	}

	return taskDir
}

function isResolvedPathWithin(rootPath: string, candidatePath: string): boolean {
	const relativePath = path.relative(rootPath, candidatePath)
	return (
		relativePath === "" ||
		(!path.isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`))
	)
}

/**
 * Resolves one existing task directory without creating storage. Missing task
 * directories remain valid paths so read-only callers can report absent data.
 */
export async function resolveExistingTaskDirectoryPathReadOnly(defaultPath: string, taskId: string): Promise<string> {
	return resolveExistingTaskDirectoryInStorage(getStorageBasePathReadOnly(defaultPath), taskId)
}

/** Resolve against a captured storage base without reading configuration again. */
export async function resolveExistingTaskDirectoryInStorage(storageBasePath: string, taskId: string): Promise<string> {
	const taskDirectory = resolveTaskDirectoryPath(storageBasePath, taskId)
	const tasksRoot = path.dirname(taskDirectory)
	try {
		const taskStats = await fs.lstat(taskDirectory)
		if (!taskStats.isDirectory() || taskStats.isSymbolicLink()) {
			throw new Error("Task storage path is not a regular directory")
		}
		const [realStorageBasePath, realTasksRoot, realTaskDirectory] = await Promise.all([
			fs.realpath(storageBasePath),
			fs.realpath(tasksRoot),
			fs.realpath(taskDirectory),
		])
		const expectedTasksRoot = path.resolve(realStorageBasePath, "tasks")
		if (
			path.relative(expectedTasksRoot, realTasksRoot) !== "" ||
			!isResolvedPathWithin(realTasksRoot, realTaskDirectory) ||
			realTasksRoot === realTaskDirectory
		) {
			throw new Error("Task storage path escapes its configured storage root")
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
	}
	return taskDirectory
}

export async function getTaskDirectoryPath(globalStoragePath: string, taskId: string): Promise<string> {
	const basePath = await getStorageBasePath(globalStoragePath)
	const taskDir = resolveTaskDirectoryPath(basePath, taskId)
	await fs.mkdir(taskDir, { recursive: true })
	return taskDir
}

/**
 * Gets the settings directory path
 */
export async function getSettingsDirectoryPath(globalStoragePath: string): Promise<string> {
	const basePath = await getStorageBasePath(globalStoragePath)
	const settingsDir = path.join(basePath, "settings")
	await fs.mkdir(settingsDir, { recursive: true })
	return settingsDir
}

/**
 * Gets the cache directory path
 */
export async function getCacheDirectoryPath(globalStoragePath: string): Promise<string> {
	const basePath = await getStorageBasePath(globalStoragePath)
	const cacheDir = path.join(basePath, "cache")
	await fs.mkdir(cacheDir, { recursive: true })
	return cacheDir
}

/**
 * Prompts the user to set a custom storage path
 * Displays an input box allowing the user to enter a custom path
 */
export async function promptForCustomStoragePath(): Promise<void> {
	if (!vscode.window || !vscode.workspace) {
		console.error("VS Code API not available")
		return
	}

	let currentPath = ""
	try {
		const currentConfig = vscode.workspace.getConfiguration(Package.name)
		currentPath = currentConfig.get<string>("customStoragePath", "")
	} catch (error) {
		console.error("Could not access configuration")
		return
	}

	const result = await vscode.window.showInputBox({
		value: currentPath,
		placeHolder: t("common:storage.path_placeholder"),
		prompt: t("common:storage.prompt_custom_path"),
		validateInput: (input) => {
			if (!input) {
				return null // Allow empty value (use default path)
			}

			try {
				// Validate path format
				path.parse(input)

				// Check if path is absolute
				if (!path.isAbsolute(input)) {
					return t("common:storage.enter_absolute_path")
				}

				return null // Path format is valid
			} catch (e) {
				return t("common:storage.enter_valid_path")
			}
		},
	})

	// If user canceled the operation, result will be undefined
	if (result !== undefined) {
		try {
			const currentConfig = vscode.workspace.getConfiguration(Package.name)
			await currentConfig.update("customStoragePath", result, vscode.ConfigurationTarget.Global)

			if (result) {
				try {
					// Test if path is accessible
					await fs.mkdir(result, { recursive: true })
					await fs.access(result, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK)
					vscode.window.showInformationMessage(t("common:info.custom_storage_path_set", { path: result }))
				} catch (error) {
					vscode.window.showErrorMessage(
						t("common:errors.cannot_access_path", {
							path: result,
							error: error instanceof Error ? error.message : String(error),
						}),
					)
				}
			} else {
				vscode.window.showInformationMessage(t("common:info.default_storage_path"))
			}
		} catch (error) {
			console.error("Failed to update configuration", error)
		}
	}
}
