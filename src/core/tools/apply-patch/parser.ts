/**
 * Parser for the apply_patch tool format.
 * Converts patch text into structured hunks following the Codex apply_patch specification.
 *
 * Grammar:
 * Patch := Begin { FileOp } End
 * Begin := "*** Begin Patch" NEWLINE
 * End := "*** End Patch" NEWLINE
 * FileOp := AddFile | DeleteFile | UpdateFile
 * AddFile := "*** Add File: " path NEWLINE { "+" line NEWLINE }
 * DeleteFile := "*** Delete File: " path NEWLINE
 * UpdateFile := "*** Update File: " path NEWLINE [ MoveTo ] { Hunk }
 * MoveTo := "*** Move to: " newPath NEWLINE
 * Hunk := "@@" [ header ] NEWLINE { HunkLine } [ "*** End of File" NEWLINE ]
 * HunkLine := (" " | "-" | "+") text NEWLINE
 */

const BEGIN_PATCH_MARKER = "*** Begin Patch"
const END_PATCH_MARKER = "*** End Patch"
const ADD_FILE_MARKER = "*** Add File: "
const DELETE_FILE_MARKER = "*** Delete File: "
const UPDATE_FILE_MARKER = "*** Update File: "
const MOVE_TO_MARKER = "*** Move to: "
const EOF_MARKER = "*** End of File"
const CHANGE_CONTEXT_MARKER = "@@ "
const EMPTY_CHANGE_CONTEXT_MARKER = "@@"

/**
 * Represents an error during patch parsing.
 */
export class ParseError extends Error {
	constructor(
		message: string,
		public lineNumber?: number,
	) {
		super(lineNumber !== undefined ? `Line ${lineNumber}: ${message}` : message)
		this.name = "ParseError"
	}
}

/**
 * A chunk within an UpdateFile hunk.
 */
export interface UpdateFileChunk {
	/** Optional context line (e.g., class or function name) to narrow search */
	changeContext: string | null
	/** Lines to find and replace (context + removed lines) */
	oldLines: string[]
	/** Lines to replace with (context + added lines) */
	newLines: string[]
	/** Parsed context positions; omitted by programmatic whole-span replacements. */
	contextLineIndices?: Array<[number, number]>
	/** If true, old_lines must match at end of file */
	isEndOfFile: boolean
}

/**
 * Represents a file operation in a patch.
 */
export type Hunk =
	| {
			type: "AddFile"
			path: string
			contents: string
	  }
	| {
			type: "DeleteFile"
			path: string
	  }
	| {
			type: "UpdateFile"
			path: string
			movePath: string | null
			chunks: UpdateFileChunk[]
	  }

/**
 * Result of parsing a patch.
 */
export interface ApplyPatchArgs {
	hunks: Hunk[]
	patch: string
}

/**
 * Check if lines start and end with correct patch markers.
 */
function checkPatchBoundaries(lines: string[]): void {
	if (lines.length === 0) {
		throw new ParseError("Empty patch")
	}

	const firstLine = lines[0]?.trim()
	const lastLine = lines[lines.length - 1]?.trim()

	if (firstLine !== BEGIN_PATCH_MARKER) {
		throw new ParseError("The first line of the patch must be '*** Begin Patch'")
	}

	if (lastLine !== END_PATCH_MARKER) {
		throw new ParseError("The last line of the patch must be '*** End Patch'")
	}
}

/**
 * Parse a single UpdateFileChunk from lines.
 * Returns the parsed chunk and number of lines consumed.
 */
function parseUpdateFileChunk(
	lines: string[],
	offset: number,
	allowMissingContext: boolean,
): { chunk: UpdateFileChunk; linesConsumed: number } {
	const end = lines.length - 1 // Exclude the End Patch marker.
	const lineNumber = offset + 1
	const firstLine = lines[offset]!
	let changeContext: string | null = null
	let headerLines = 0

	// Check for context marker
	if (firstLine === EMPTY_CHANGE_CONTEXT_MARKER) {
		headerLines = 1
	} else if (firstLine.startsWith(CHANGE_CONTEXT_MARKER)) {
		changeContext = firstLine.substring(CHANGE_CONTEXT_MARKER.length)
		headerLines = 1
	} else if (!allowMissingContext) {
		throw new ParseError(`Expected update hunk to start with a @@ context marker, got: '${firstLine}'`, lineNumber)
	}

	if (offset + headerLines >= end) {
		throw new ParseError("Update hunk does not contain any lines", lineNumber + 1)
	}

	const contextLineIndices: Array<[number, number]> = []
	const chunk: UpdateFileChunk = {
		changeContext,
		oldLines: [],
		newLines: [],
		contextLineIndices,
		isEndOfFile: false,
	}

	let parsedLines = 0
	for (let i = offset + headerLines; i < end; i++) {
		const line = lines[i]

		if (line === EOF_MARKER) {
			if (parsedLines === 0) {
				throw new ParseError("Update hunk does not contain any lines", lineNumber + 1)
			}
			chunk.isEndOfFile = true
			parsedLines++
			break
		}

		const firstChar = line.charAt(0)

		// Empty line is treated as context
		if (line === "") {
			contextLineIndices.push([chunk.oldLines.length, chunk.newLines.length])
			chunk.oldLines.push("")
			chunk.newLines.push("")
			parsedLines++
			continue
		}

		switch (firstChar) {
			case " ":
				// Context line
				contextLineIndices.push([chunk.oldLines.length, chunk.newLines.length])
				chunk.oldLines.push(line.substring(1))
				chunk.newLines.push(line.substring(1))
				parsedLines++
				break
			case "+":
				// Added line
				chunk.newLines.push(line.substring(1))
				parsedLines++
				break
			case "-":
				// Removed line
				chunk.oldLines.push(line.substring(1))
				parsedLines++
				break
			default:
				// If we haven't parsed any lines yet, it's an error
				if (parsedLines === 0) {
					throw new ParseError(
						`Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
						lineNumber + 1,
					)
				}
				// Otherwise, assume this is the start of the next hunk
				return { chunk, linesConsumed: parsedLines + headerLines }
		}
	}

	return { chunk, linesConsumed: parsedLines + headerLines }
}

/**
 * Parse a single hunk (file operation) from lines.
 * Returns the parsed hunk and number of lines consumed.
 */
function parseOneHunk(lines: string[], offset: number): { hunk: Hunk; linesConsumed: number } {
	const end = lines.length - 1
	const lineNumber = offset + 1
	const firstLine = lines[offset]!.trim()

	// Add File
	if (firstLine?.startsWith(ADD_FILE_MARKER)) {
		const path = firstLine.substring(ADD_FILE_MARKER.length)
		let contents = ""
		let parsedLines = 1

		for (let i = offset + 1; i < end; i++) {
			const line = lines[i]
			if (line?.startsWith("+")) {
				contents += line.substring(1) + "\n"
				parsedLines++
			} else {
				break
			}
		}

		return {
			hunk: { type: "AddFile", path, contents },
			linesConsumed: parsedLines,
		}
	}

	// Delete File
	if (firstLine?.startsWith(DELETE_FILE_MARKER)) {
		const path = firstLine.substring(DELETE_FILE_MARKER.length)
		return {
			hunk: { type: "DeleteFile", path },
			linesConsumed: 1,
		}
	}

	// Update File
	if (firstLine?.startsWith(UPDATE_FILE_MARKER)) {
		const path = firstLine.substring(UPDATE_FILE_MARKER.length)
		let cursor = offset + 1

		// Check for optional Move to line
		let movePath: string | null = null
		if (lines[cursor]?.startsWith(MOVE_TO_MARKER)) {
			movePath = lines[cursor]!.substring(MOVE_TO_MARKER.length)
			cursor++
		}

		const chunks: UpdateFileChunk[] = []

		while (cursor < end) {
			// Skip blank lines between chunks
			if (lines[cursor]!.trim() === "") {
				cursor++
				continue
			}

			// Stop if we hit another file operation marker
			if (lines[cursor]!.startsWith("***")) {
				break
			}

			const { chunk, linesConsumed } = parseUpdateFileChunk(
				lines,
				cursor,
				chunks.length === 0, // Allow missing context for first chunk
			)
			chunks.push(chunk)
			cursor += linesConsumed
		}

		if (chunks.length === 0) {
			throw new ParseError(`Update file hunk for path '${path}' is empty`, lineNumber)
		}

		return {
			hunk: { type: "UpdateFile", path, movePath, chunks },
			linesConsumed: cursor - offset,
		}
	}

	throw new ParseError(
		`'${firstLine}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
		lineNumber,
	)
}

/**
 * Parse a patch string into structured hunks.
 *
 * @param patch - The patch text to parse
 * @returns Parsed patch with hunks
 * @throws ParseError if the patch is invalid
 */
export function parsePatch(patch: string): ApplyPatchArgs {
	return parsePatchContent(patch)
}

/** Policy and execution must inspect the same accepted file-operation grammar. */
export function getPatchPaths(patch: string): string[] {
	return parsePatch(patch).hunks.flatMap((hunk) =>
		hunk.type === "UpdateFile" && hunk.movePath ? [hunk.path, hunk.movePath] : [hunk.path],
	)
}

/** Rewrite only parsed operation headers, never marker-like update context. */
export function mapPatchPaths(patch: string, mapPath: (filePath: string) => string): string {
	return parsePatchContent(patch, (filePath) => {
		const mapped = mapPath(filePath)
		if (!mapped || /[\r\n]/.test(mapped)) {
			throw new ParseError("Mapped patch paths must be non-empty and contain no line separators")
		}
		return mapped
	}).patch
}

function parsePatchContent(patch: string, mapPath?: (filePath: string) => string): ApplyPatchArgs {
	const trimmedPatch = patch.trim()
	// Patch line separators are syntax; file line endings are restored when applying the hunks.
	const lines = trimmedPatch.split(/\r?\n/)

	// Handle heredoc-wrapped patches (lenient mode)
	let effectiveLines = lines
	if (lines.length >= 4) {
		const firstLine = lines[0]
		const lastLine = lines[lines.length - 1]
		if (
			(firstLine === "<<EOF" || firstLine === "<<'EOF'" || firstLine === '<<"EOF"') &&
			lastLine?.endsWith("EOF")
		) {
			effectiveLines = lines.slice(1, lines.length - 1)
		}
	}

	checkPatchBoundaries(effectiveLines)

	const hunks: Hunk[] = []
	const lastLineIndex = effectiveLines.length - 1
	// Keep a cursor into the patch. Slicing the remaining lines per hunk or chunk
	// would repeatedly copy the unparsed suffix on the extension host.
	let cursor = 1
	while (cursor < lastLineIndex) {
		const { hunk, linesConsumed } = parseOneHunk(effectiveLines, cursor)
		if (mapPath) {
			hunk.path = mapPath(hunk.path)
			const marker =
				hunk.type === "AddFile"
					? ADD_FILE_MARKER
					: hunk.type === "DeleteFile"
						? DELETE_FILE_MARKER
						: UPDATE_FILE_MARKER
			// Codex CLI 970111f6 accepts padded headers. These offsets belong to
			// the parser, so scope checks and execution cannot disagree on targets.
			effectiveLines[cursor] = `${marker}${hunk.path}`
			if (hunk.type === "UpdateFile" && hunk.movePath !== null) {
				hunk.movePath = mapPath(hunk.movePath)
				effectiveLines[cursor + 1] = `${MOVE_TO_MARKER}${hunk.movePath}`
			}
		}
		hunks.push(hunk)
		cursor += linesConsumed
	}

	return {
		hunks,
		patch: effectiveLines.join("\n"),
	}
}
