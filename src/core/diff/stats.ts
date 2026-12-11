import { parsePatch, createPatch, createTwoFilesPatch } from "diff"

/**
 * Diff utilities for backend (extension) use.
 * Source of truth for diff normalization and stats.
 */

export interface DiffStats {
	added: number
	removed: number
}

export interface PatchPreviewRequest {
	filename: string
	originalContent: string
	finalContent: string
}

export interface PatchPreview {
	diff: string
	diffStats: DiffStats | null
}

/** Format a patch body for display. The caller supplies a normalized filename. */
export function createPrettyPatch(filename: string, originalContent: string, finalContent: string): string {
	const patch = createPatch(filename, originalContent, finalContent, undefined, undefined, { context: 3 })
	return patch.split("\n").slice(4).join("\n")
}

export function createPatchPreview({ filename, originalContent, finalContent }: PatchPreviewRequest): PatchPreview {
	const diff = sanitizeUnifiedDiff(createPrettyPatch(filename, originalContent, finalContent))
	return { diff, diffStats: computeDiffStats(diff) }
}

/**
 * Remove non-semantic diff noise like "No newline at end of file"
 */
export function sanitizeUnifiedDiff(diff: string): string {
	if (!diff) return diff
	return diff.replace(/\r\n/g, "\n").replace(/(^|\n)[ \t]*(?:\\ )?No newline at end of file[ \t]*(?=\n|$)/gi, "$1")
}

/**
 * Compute +/− counts from a unified diff (ignores headers/hunk lines)
 */
export function computeDiffStats(diff?: string): DiffStats | null {
	if (!diff) return null

	try {
		const patches = parsePatch(diff)
		if (patches.length === 0) return null

		let added = 0
		let removed = 0

		for (const patch of patches) {
			for (const hunk of patch.hunks) {
				for (const line of hunk.lines) {
					if (line.startsWith("+")) added++
					else if (line.startsWith("-")) removed++
				}
			}
		}

		return { added, removed }
	} catch {
		// If parsing fails for any reason, signal no stats
		return null
	}
}

export { computeDiffStats as computeUnifiedDiffStats }

/**
 * Build a unified diff for a brand new file (all content lines are additions).
 * Trailing newline is ignored for line counting and emission.
 */
export function convertNewFileToUnifiedDiff(content: string, filePath?: string): string {
	const newFileName = filePath || "file"
	// Normalize EOLs; rely on library for unified patch formatting
	const normalized = (content || "").replace(/\r\n/g, "\n")
	// Old file is empty (/dev/null), new file has content; zero context to show all lines as additions
	return createTwoFilesPatch("/dev/null", newFileName, "", normalized, undefined, undefined, { context: 0 })
}
