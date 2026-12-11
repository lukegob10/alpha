import fs from "fs/promises"
import * as path from "path"

/**
 * Asynchronously creates missing parent directories for a file path.
 *
 * @param filePath - The full path to a file.
 * @param assertActive - Throws when preparation should stop before another filesystem operation.
 * @returns A promise that resolves to an array of newly created directories.
 */
export async function createDirectoriesForFile(filePath: string, assertActive?: () => void): Promise<string[]> {
	const newDirectories: string[] = []
	const normalizedFilePath = path.normalize(filePath) // Normalize path for cross-platform compatibility
	const directoryPath = path.dirname(normalizedFilePath)

	let currentPath = directoryPath
	const dirsToCreate: string[] = []

	// Traverse up the directory tree and collect missing directories
	assertActive?.()
	while (true) {
		const exists = await fileExistsAtPath(currentPath)
		assertActive?.()
		if (exists) break
		dirsToCreate.push(currentPath)
		const parentPath = path.dirname(currentPath)
		if (parentPath === currentPath) {
			throw new Error(`Cannot create directories because the filesystem root is unavailable: ${currentPath}`)
		}
		currentPath = parentPath
	}

	// Create directories from the topmost missing one down to the target directory
	for (let i = dirsToCreate.length - 1; i >= 0; i--) {
		assertActive?.()
		await fs.mkdir(dirsToCreate[i])
		newDirectories.push(dirsToCreate[i])
	}

	return newDirectories
}

/**
 * Helper function to check if a path exists.
 *
 * @param path - The path to check.
 * @returns A promise that resolves to true if the path exists, false otherwise.
 */
export async function fileExistsAtPath(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath)
		return true
	} catch {
		return false
	}
}
