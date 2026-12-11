import type { CodebaseSearchDiagnostics } from "@alpha-code/types"

/**
 * Interface for vector database clients
 */
export type PointStruct = {
	id: string
	vector: number[]
	payload: Record<string, any>
}

export interface IVectorStore {
	/** Fingerprint of the physical target and its index format, excluding credentials. */
	getCacheIdentity(): Promise<string>
	/** Reads one file's current chunks, including vectors, for exact-input embedding reuse. */
	getPointsByFilePath(filePath: string): Promise<PointStruct[]>
	/** Replaces one file after embeddings are ready. Failed writes must not eagerly erase old chunks. */
	replaceFilePoints(filePath: string, points: PointStruct[]): Promise<void>
	/** Indexed lexical candidates; scores are local to this retrieval channel. */
	searchLexical?(query: string, directoryPrefix?: string, maxResults?: number): Promise<VectorStoreSearchResult[]>
	/**
	 * Initializes the vector store
	 * @returns Promise resolving to boolean indicating if a new collection was created
	 */
	initialize(): Promise<boolean>

	/**
	 * Upserts points into the vector store
	 * @param points Array of points to upsert
	 */
	upsertPoints(points: PointStruct[]): Promise<void>

	/**
	 * Searches for similar vectors
	 * @param queryVector Vector to search for
	 * @param directoryPrefix Optional directory prefix to filter results
	 * @param minScore Optional minimum score threshold
	 * @param maxResults Optional maximum number of results to return
	 * @returns Promise resolving to search results
	 */
	search(
		queryVector: number[],
		directoryPrefix?: string,
		minScore?: number,
		maxResults?: number,
	): Promise<VectorStoreSearchResult[]>

	/**
	 * Deletes points by file path
	 * @param filePath Path of the file to delete points for
	 */
	deletePointsByFilePath(filePath: string): Promise<void>

	/**
	 * Deletes points by multiple file paths
	 * @param filePaths Array of file paths to delete points for
	 */
	deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void>

	/**
	 * Clears all points from the collection
	 */
	clearCollection(): Promise<void>

	/**
	 * Deletes the entire collection.
	 */
	deleteCollection(): Promise<void>

	/**
	 * Checks if the collection exists
	 * @returns Promise resolving to boolean indicating if the collection exists
	 */
	collectionExists(): Promise<boolean>

	/**
	 * Checks if the collection exists and has indexed points
	 * @returns Promise resolving to boolean indicating if the collection exists and has points
	 */
	hasIndexedData(): Promise<boolean>

	/**
	 * Marks the indexing process as complete by storing metadata
	 * Should be called after a successful full workspace scan or incremental scan
	 */
	markIndexingComplete(): Promise<void>

	/**
	 * Marks the indexing process as incomplete by storing metadata
	 * Should be called at the start of indexing to indicate work in progress
	 */
	markIndexingIncomplete(): Promise<void>
}

export interface VectorStoreSearchResult {
	id: string | number
	score: number
	scoreType?: "hybrid"
	semanticScore?: number
	lexicalScore?: number
	payload?: Payload | null
}

export interface CodeIndexSearchResponse {
	results: VectorStoreSearchResult[]
	diagnostics: CodebaseSearchDiagnostics
}

export interface Payload {
	filePath: string
	codeChunk: string
	startLine: number
	endLine: number
	context?: string
	[key: string]: any
}
