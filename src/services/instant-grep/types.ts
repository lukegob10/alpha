export interface GrepQuery {
	binary: string
	root: string
	regex: string
	literal?: boolean
	mode?: "content" | "files" | "count"
	glob?: string
	signal?: AbortSignal
	/** Called on absolute paths before reading any file. */
	allow?: (absolutePath: string) => boolean
	canPopulate?: () => boolean
	/** Unique to one approved group of independent reads. Never reuse across calls. */
	batch?: object
}

export interface GrepHit {
	/** Slash-separated path relative to the search root. */
	path: string
	line?: number
	/** One-based UTF-16 column. */
	column?: number
	text?: string
	context?: boolean
	count?: number
}

export interface GrepResult {
	hits: GrepHit[]
	truncated: boolean
}

export interface SearchResult extends GrepResult {
	/** Absent for direct recursive scans with no separate inventory. */
	files?: number
	candidates?: number
}
