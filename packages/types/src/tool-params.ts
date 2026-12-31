/**
 * Tool parameter type definitions for native protocol
 */
import { z } from "zod"

export const NAVIGATION_POSITION_OPERATIONS = ["definition", "references", "implementation", "incoming_calls"] as const
export const NAVIGATION_INPUT_LIMITS = { path: 4096, query: 256, expectedText: 256 } as const

const navigationPath = z
	.string()
	.max(NAVIGATION_INPUT_LIMITS.path)
	.refine((text) => !!text.trim() && !text.includes("\0"))
const navigationQuery = z
	.string()
	.max(NAVIGATION_INPUT_LIMITS.query)
	.refine((text) => !!text.trim() && !/[\r\n\0]/.test(text))
const preview = z.boolean().optional()

// Strict provider projections pad inactive fields with null. Drop only those
// placeholders before validating the exact shape for the requested operation.
export const navigateCodeParamsSchema = z.preprocess(
	(value) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return value
		const args: Record<string, unknown> = { ...value }
		for (const key of ["query", "line", "column", "expected_text", "preview"]) {
			if (args[key] === null) delete args[key]
		}
		return args
	},
	z.discriminatedUnion("operation", [
		z.strictObject({
			operation: z.enum(NAVIGATION_POSITION_OPERATIONS),
			path: navigationPath,
			line: z.number().int().positive(),
			column: z.number().int().positive(),
			expected_text: z
				.string()
				.min(1)
				.max(NAVIGATION_INPUT_LIMITS.expectedText)
				.refine((text) => !/[\r\n\0]/.test(text))
				.optional(),
			preview,
		}),
		z.strictObject({
			operation: z.literal("workspace_symbols"),
			path: z.literal("."),
			query: navigationQuery,
			preview,
		}),
		z.strictObject({
			operation: z.literal("document_symbols"),
			path: navigationPath,
			query: navigationQuery.optional(),
			preview,
		}),
	]),
)

export type NavigateCodeParams = z.infer<typeof navigateCodeParamsSchema>

/**
 * Read mode for the read_file tool.
 * - "slice": Simple offset/limit reading (default)
 * - "indentation": Semantic block extraction based on code structure
 */
export type ReadFileMode = "slice" | "indentation"

export const SEARCH_FILES_INPUT_LIMITS = { path: 4_096, regex: 8_192, filePattern: 2_048, queries: 8 } as const

const searchText = (max: number) =>
	z
		.string()
		.max(max)
		.refine((text) => !text.includes("\0"))
const searchOutputMode = z.enum(["content", "files", "count"])
export const searchFilesQuerySchema = z.strictObject({
	path: searchText(SEARCH_FILES_INPUT_LIMITS.path).refine((text) => text.trim().length > 0),
	regex: searchText(SEARCH_FILES_INPUT_LIMITS.regex).min(1),
	file_pattern: searchText(SEARCH_FILES_INPUT_LIMITS.filePattern).nullish(),
	output_mode: searchOutputMode.nullish(),
	literal: z.boolean().nullish(),
})

// Strict providers pad the inactive branch with nulls. Strip only those placeholders,
// so a mixed single and batch request can never silently discard one of its searches.
export const searchFilesParamsSchema = z.union([
	searchFilesQuerySchema
		.extend({ queries: z.null().optional() })
		.transform(({ queries: _queries, ...query }) => query),
	z
		.strictObject({
			queries: z.array(searchFilesQuerySchema).min(1).max(SEARCH_FILES_INPUT_LIMITS.queries),
			path: z.null().optional(),
			regex: z.null().optional(),
			file_pattern: z.null().optional(),
			output_mode: z.null().optional(),
			literal: z.null().optional(),
		})
		.transform(({ queries }) => ({ queries })),
])

export type SearchFilesOutputMode = z.infer<typeof searchOutputMode>
export type SearchFilesQuery = z.infer<typeof searchFilesQuerySchema>
export type SearchFilesParams = z.infer<typeof searchFilesParamsSchema>

/** Optional metadata keeps historical content-only search messages readable. */
export interface SearchFilesQueryResult {
	path: string
	regex: string
	filePattern?: string
	isOutsideWorkspace?: boolean
	content: string
	outputMode?: SearchFilesOutputMode
	literal?: boolean
	searchStatus?: "success" | "error"
}

/**
 * Indentation-mode configuration for the read_file tool.
 */
export interface IndentationParams {
	/** 1-based line number to anchor indentation extraction (defaults to offset) */
	anchor_line?: number
	/** Maximum indentation levels to include above anchor (0 = unlimited) */
	max_levels?: number
	/** Include sibling blocks at the same indentation level */
	include_siblings?: boolean
	/** Include file header (imports, comments at top) */
	include_header?: boolean
	/** Hard cap on lines returned for indentation mode */
	max_lines?: number
}

/**
 * Parameters for the read_file tool (new format).
 *
 * NOTE: This is the canonical, single-file-per-call shape.
 */
export interface ReadFileOptions {
	/** Reading mode: "slice" (default) or "indentation" */
	mode?: ReadFileMode
	/** 1-based line number to start reading from (slice mode, default: 1) */
	offset?: number
	/** Maximum number of lines to read (default: 2000) */
	limit?: number
	/** Indentation-mode configuration (only used when mode === "indentation") */
	indentation?: IndentationParams
	/** Opaque continuation returned by read_file; bound to the file content and selection. */
	continuation?: string | null
}

export interface ReadFileParams extends ReadFileOptions {
	/** Path to the file, relative to workspace */
	path: string
}

/** Parameters for viewing one local image file. */
export interface ViewImageParams {
	/** Path to a supported local image file, relative to the workspace. */
	path: string
}

// ─── Legacy Format Types (Backward Compatibility) ─────────────────────────────

/**
 * Line range specification for legacy read_file format.
 * Represents a contiguous range of lines [start, end] (1-based, inclusive).
 */
export interface LineRange {
	start: number
	end: number
}

/**
 * File entry for legacy read_file format.
 * Supports reading multiple disjoint line ranges from a single file.
 */
export interface FileEntry extends ReadFileOptions {
	/** Path to the file, relative to workspace */
	path: string
	/** Optional list of line ranges to read (if omitted, reads entire file) */
	lineRanges?: LineRange[] | null
	/** Public native-tool spelling; lineRanges remains readable from saved calls. */
	line_ranges?: LineRange[] | null
}

/**
 * Legacy parameters for the read_file tool (pre-refactor format).
 * Supports reading multiple files in a single call with optional line ranges.
 *
 * @deprecated Use ReadFileParams instead. This format is maintained for
 * backward compatibility with existing chat histories.
 */
export interface LegacyReadFileParams extends ReadFileOptions {
	/** Array of file entries to read */
	files: FileEntry[]
	/** Discriminant flag for type narrowing */
	_legacyFormat?: true
}

/**
 * Union type for read_file tool parameters.
 * Supports both new single-file format and legacy multi-file format.
 */
export type ReadFileToolParams = ReadFileParams | LegacyReadFileParams

/**
 * Type guard to check if params are in legacy format.
 */
export function isLegacyReadFileParams(params: ReadFileToolParams): params is LegacyReadFileParams {
	return ("files" in params && params.files != null) || ("_legacyFormat" in params && params._legacyFormat === true)
}

export interface Coordinate {
	x: number
	y: number
}

export interface Size {
	width: number
	height: number
}

export interface GenerateImageParams {
	prompt: string
	path: string
	image?: string
}
