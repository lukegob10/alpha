import { QdrantClient, Schemas } from "@qdrant/js-client-rest"
import { createHash } from "crypto"
import * as path from "path"
import { v5 as uuidv5 } from "uuid"
import { IVectorStore } from "../interfaces/vector-store"
import { VectorStoreSearchResult, PointStruct } from "../interfaces"
import {
	DEFAULT_MAX_SEARCH_RESULTS,
	DEFAULT_SEARCH_MIN_SCORE,
	QDRANT_CODE_BLOCK_NAMESPACE,
	MAX_REUSABLE_FILE_POINTS,
	BATCH_SEGMENT_THRESHOLD,
} from "../constants"
import { t } from "../../../i18n"
import { lexicalText, lexicalVector } from "../shared/lexical"
import { CODE_INDEX_VERSION, relativeIndexPath } from "../shared/embedding-input"

/**
 * Qdrant implementation of the vector store interface
 */
export class QdrantVectorStore implements IVectorStore {
	private readonly vectorSize!: number
	private readonly DISTANCE_METRIC = "Cosine"

	private client: QdrantClient
	private readonly collectionName: string
	private readonly qdrantUrl: string = "http://localhost:6333"
	private readonly workspacePath: string

	/**
	 * Creates a new Qdrant vector store
	 * @param workspacePath Path to the workspace
	 * @param url Optional URL to the Qdrant server
	 */
	constructor(
		workspacePath: string,
		url: string,
		vectorSize: number,
		apiKey?: string,
		private readonly indexIdentity = "code-index-" + CODE_INDEX_VERSION,
	) {
		// Parse the URL to determine the appropriate QdrantClient configuration
		const parsedUrl = this.parseQdrantUrl(url)

		// Store the resolved URL for our property
		this.qdrantUrl = parsedUrl
		this.workspacePath = workspacePath

		try {
			const urlObj = new URL(parsedUrl)

			// Always use host-based configuration with explicit ports to avoid QdrantClient defaults
			let port: number
			let useHttps: boolean

			if (urlObj.port) {
				// Explicit port specified - use it and determine protocol
				port = Number(urlObj.port)
				useHttps = urlObj.protocol === "https:"
			} else {
				// No explicit port - use protocol defaults
				if (urlObj.protocol === "https:") {
					port = 443
					useHttps = true
				} else {
					// http: or other protocols default to port 80
					port = 80
					useHttps = false
				}
			}

			this.client = new QdrantClient({
				host: urlObj.hostname,
				https: useHttps,
				port: port,
				prefix: urlObj.pathname === "/" ? undefined : urlObj.pathname.replace(/\/+$/, ""),
				apiKey,
				timeout: 30_000,
				headers: {
					"User-Agent": "Alpha",
				},
			})
		} catch (urlError) {
			// If URL parsing fails, fall back to URL-based config
			// Note: This fallback won't correctly handle prefixes, but it's a last resort for malformed URLs.
			this.client = new QdrantClient({
				url: parsedUrl,
				apiKey,
				timeout: 30_000,
				headers: {
					"User-Agent": "Alpha",
				},
			})
		}

		// Generate collection name from workspace path
		const hash = createHash("sha256").update(workspacePath).digest("hex")
		this.vectorSize = vectorSize
		this.collectionName = `ws-${hash.substring(0, 16)}`
	}

	async getCacheIdentity(): Promise<string> {
		const url = new URL(this.qdrantUrl)
		const endpoint = url.origin + url.pathname.replace(/\/+$/, "")
		return createHash("sha256")
			.update(JSON.stringify(["qdrant", endpoint, this.collectionName, this.indexIdentity, this.vectorSize]))
			.digest("hex")
	}

	/**
	 * Parses and normalizes Qdrant server URLs to handle various input formats
	 * @param url Raw URL input from user
	 * @returns Properly formatted URL for QdrantClient
	 */
	private parseQdrantUrl(url: string | undefined): string {
		// Handle undefined/null/empty cases
		if (!url || url.trim() === "") {
			return "http://localhost:6333"
		}

		const trimmedUrl = url.trim()

		// Check if it starts with a protocol
		if (!trimmedUrl.startsWith("http://") && !trimmedUrl.startsWith("https://") && !trimmedUrl.includes("://")) {
			// No protocol - treat as hostname
			return this.parseHostname(trimmedUrl)
		}

		try {
			// Attempt to parse as complete URL - return as-is, let constructor handle ports
			const parsedUrl = new URL(trimmedUrl)
			return trimmedUrl
		} catch {
			// Failed to parse as URL - treat as hostname
			return this.parseHostname(trimmedUrl)
		}
	}

	/**
	 * Handles hostname-only inputs
	 * @param hostname Raw hostname input
	 * @returns Properly formatted URL with http:// prefix
	 */
	private parseHostname(hostname: string): string {
		if (hostname.includes(":")) {
			// Has port - add http:// prefix if missing
			return hostname.startsWith("http") ? hostname : `http://${hostname}`
		} else {
			// No port - add http:// prefix without port (let constructor handle port assignment)
			return `http://${hostname}`
		}
	}

	private async getCollectionInfo(): Promise<Schemas["CollectionInfo"] | null> {
		try {
			return await this.client.getCollection(this.collectionName)
		} catch (error) {
			// The pinned Qdrant REST client's ApiError exposes the HTTP status directly.
			if (error && typeof error === "object" && "status" in error && error.status === 404) return null
			throw error
		}
	}

	/**
	 * Initializes the vector store
	 * @returns Promise resolving to boolean indicating if a new collection was created
	 */
	async initialize(): Promise<boolean> {
		let created = false
		try {
			const collectionInfo = await this.getCollectionInfo()

			if (collectionInfo === null) {
				await this.client.createCollection(this.collectionName, {
					sparse_vectors: { lexical: { modifier: "idf" } },
					vectors: {
						size: this.vectorSize,
						distance: this.DISTANCE_METRIC,
						on_disk: true,
					},
					hnsw_config: {
						m: 64,
						ef_construct: 512,
						on_disk: true,
					},
				})
				created = true
			} else {
				// Collection exists, check vector size
				const vectorsConfig = collectionInfo.config?.params?.vectors
				let existingVectorSize: number

				if (typeof vectorsConfig === "number") {
					existingVectorSize = vectorsConfig
				} else if (
					vectorsConfig &&
					typeof vectorsConfig === "object" &&
					"size" in vectorsConfig &&
					typeof vectorsConfig.size === "number"
				) {
					existingVectorSize = vectorsConfig.size
				} else {
					existingVectorSize = 0 // Fallback for unknown configuration
				}

				if (existingVectorSize === this.vectorSize) {
					created = false // Exists and correct
				} else {
					// Exists but wrong vector size, recreate with enhanced error handling
					created = await this._recreateCollectionWithNewDimension(existingVectorSize)
				}
			}

			if (!created) {
				const metadata = await this.client.retrieve(this.collectionName, {
					ids: [uuidv5("__indexing_metadata__", QDRANT_CODE_BLOCK_NAMESPACE)],
					with_payload: true,
				})
				if (metadata[0]?.payload?.indexIdentity !== this.indexIdentity) {
					await this.client.updateCollection(this.collectionName, {
						sparse_vectors: { lexical: { modifier: "idf" } },
					})
					await this.clearCollection()
					created = true
				}
			}

			// Create payload indexes
			await this._createPayloadIndexes()
			return created
		} catch (error: any) {
			const errorMessage = error?.message || error
			console.error(
				`[QdrantVectorStore] Failed to initialize Qdrant collection "${this.collectionName}":`,
				errorMessage,
			)

			// If this is already a vector dimension mismatch error (identified by cause), re-throw it as-is
			if (error instanceof Error && error.cause !== undefined) {
				throw error
			}

			// Otherwise, provide a more user-friendly error message that includes the original error
			throw new Error(
				t("embeddings:vectorStore.qdrantConnectionFailed", { qdrantUrl: this.qdrantUrl, errorMessage }),
			)
		}
	}

	/**
	 * Recreates the collection with a new vector dimension, handling failures gracefully.
	 * @param existingVectorSize The current vector size of the existing collection
	 * @returns Promise resolving to boolean indicating if a new collection was created
	 */
	private async _recreateCollectionWithNewDimension(existingVectorSize: number): Promise<boolean> {
		console.warn(
			`[QdrantVectorStore] Collection ${this.collectionName} exists with vector size ${existingVectorSize}, but expected ${this.vectorSize}. Recreating collection.`,
		)

		let deleteResult: boolean | undefined
		let recreationAttempted = false

		try {
			console.log(`[QdrantVectorStore] Deleting existing collection ${this.collectionName}...`)
			// Qdrant resolves the metadata operation after commit and can return false
			// if it already found the collection absent. Confirm absence before creating.
			deleteResult = await this.client.deleteCollection(this.collectionName)
			if ((await this.getCollectionInfo()) !== null) {
				throw new Error("Collection still exists after deletion attempt")
			}

			console.log(
				`[QdrantVectorStore] Creating new collection ${this.collectionName} with vector size ${this.vectorSize}...`,
			)
			recreationAttempted = true
			await this.client.createCollection(this.collectionName, {
				sparse_vectors: { lexical: { modifier: "idf" } },
				vectors: {
					size: this.vectorSize,
					distance: this.DISTANCE_METRIC,
					on_disk: true,
				},
				hnsw_config: {
					m: 64,
					ef_construct: 512,
					on_disk: true,
				},
			})
			console.log(`[QdrantVectorStore] Successfully created new collection ${this.collectionName}`)
			return true
		} catch (recreationError) {
			const errorMessage = recreationError instanceof Error ? recreationError.message : String(recreationError)

			// Provide detailed error context based on what stage failed
			let contextualErrorMessage: string
			if (deleteResult === undefined) {
				contextualErrorMessage = `Failed to delete existing collection with vector size ${existingVectorSize}. ${errorMessage}`
			} else if (!recreationAttempted) {
				contextualErrorMessage = `Collection deletion completed but failed verification step. ${errorMessage}`
			} else {
				contextualErrorMessage = `Collection absence was confirmed but failed to create new collection with vector size ${this.vectorSize}. ${errorMessage}`
			}

			console.error(
				`[QdrantVectorStore] CRITICAL: Failed to recreate collection ${this.collectionName} for dimension change (${existingVectorSize} -> ${this.vectorSize}). ${contextualErrorMessage}`,
			)

			// Create a comprehensive error message for the user
			const dimensionMismatchError = new Error(
				t("embeddings:vectorStore.vectorDimensionMismatch", {
					errorMessage: contextualErrorMessage,
				}),
			)

			// Preserve the original error context
			dimensionMismatchError.cause = recreationError
			throw dimensionMismatchError
		}
	}

	/**
	 * Creates payload indexes for the collection, handling errors gracefully.
	 */
	private async _createPayloadIndexes(): Promise<void> {
		// Create index for the 'type' field to enable metadata filtering
		try {
			await this.client.createPayloadIndex(this.collectionName, {
				field_name: "type",
				field_schema: "keyword",
			})
		} catch (indexError: any) {
			const errorMessage = (indexError?.message || "").toLowerCase()
			if (!errorMessage.includes("already exists")) {
				console.warn(
					`[QdrantVectorStore] Could not create payload index for type on ${this.collectionName}. Details:`,
					indexError?.message || indexError,
				)
			}
		}

		// Create indexes for pathSegments fields
		for (let i = 0; i <= 4; i++) {
			try {
				await this.client.createPayloadIndex(this.collectionName, {
					field_name: `pathSegments.${i}`,
					field_schema: "keyword",
				})
			} catch (indexError: any) {
				const errorMessage = (indexError?.message || "").toLowerCase()
				if (!errorMessage.includes("already exists")) {
					console.warn(
						`[QdrantVectorStore] Could not create payload index for pathSegments.${i} on ${this.collectionName}. Details:`,
						indexError?.message || indexError,
					)
				}
			}
		}
	}

	/**
	 * Upserts points into the vector store
	 * @param points Array of points to upsert
	 */
	async upsertPoints(
		points: Array<{
			id: string
			vector: number[]
			payload: Record<string, any>
		}>,
	): Promise<void> {
		try {
			const processedPoints = points.map((point) => {
				if (point.payload?.filePath) {
					const segments = relativeIndexPath(point.payload.filePath, this.workspacePath)
						.split("/")
						.filter(Boolean)
					const pathSegments = segments.reduce(
						(acc: Record<string, string>, segment: string, index: number) => {
							acc[index.toString()] = segment
							return acc
						},
						{},
					)
					return {
						...point,
						vector: { "": point.vector, lexical: lexicalVector(lexicalText(point.payload)) },
						payload: {
							...point.payload,
							pathSegments,
						},
					}
				}
				return point
			})

			await this.client.upsert(this.collectionName, {
				points: processedPoints,
				wait: true,
			})
		} catch (error) {
			console.error("Failed to upsert points:", error)
			throw error
		}
	}

	private searchFilter(directoryPrefix?: string): Schemas["Filter"] {
		const prefix = directoryPrefix ? relativeIndexPath(directoryPrefix, this.workspacePath) : "."
		const must =
			prefix.replace(/\/$/, "") === "."
				? []
				: prefix
						.split("/")
						.filter(Boolean)
						.map((segment, index) => ({
							key: "pathSegments." + index,
							match: { value: segment },
						}))
		return { ...(must.length ? { must } : {}), must_not: [{ key: "type", match: { value: "metadata" } }] }
	}

	async searchLexical(
		query: string,
		directoryPrefix?: string,
		maxResults: number = DEFAULT_MAX_SEARCH_RESULTS,
	): Promise<VectorStoreSearchResult[]> {
		const vector = lexicalVector(query, true)
		if (!vector.indices.length) return []
		const result = await this.client.query(this.collectionName, {
			query: vector,
			using: "lexical",
			filter: this.searchFilter(directoryPrefix),
			limit: maxResults,
			with_payload: true,
		})
		return result.points.flatMap((point) => this.decodeSearchPoint(point))
	}

	private decodeSearchPoint({ id, score, payload }: Schemas["ScoredPoint"]): VectorStoreSearchResult[] {
		if (!payload) return []
		const { filePath, codeChunk, startLine, endLine, context, ...metadata } = payload
		if (
			typeof filePath !== "string" ||
			typeof codeChunk !== "string" ||
			typeof startLine !== "number" ||
			!Number.isInteger(startLine) ||
			startLine < 1 ||
			typeof endLine !== "number" ||
			!Number.isInteger(endLine) ||
			endLine < startLine
		) {
			return []
		}
		return [
			{
				id,
				score,
				payload: {
					...metadata,
					filePath,
					codeChunk,
					startLine,
					endLine,
					...(typeof context === "string" ? { context } : {}),
				},
			},
		]
	}

	/**
	 * Searches for similar vectors
	 * @param queryVector Vector to search for
	 * @param directoryPrefix Optional directory prefix to filter results
	 * @param minScore Optional minimum score threshold
	 * @param maxResults Optional maximum number of results to return
	 * @returns Promise resolving to search results
	 */
	async search(
		queryVector: number[],
		directoryPrefix?: string,
		minScore?: number,
		maxResults?: number,
	): Promise<VectorStoreSearchResult[]> {
		try {
			const mergedFilter = this.searchFilter(directoryPrefix)

			const searchRequest = {
				query: queryVector,
				filter: mergedFilter,
				score_threshold: minScore ?? DEFAULT_SEARCH_MIN_SCORE,
				limit: maxResults ?? DEFAULT_MAX_SEARCH_RESULTS,
				params: {
					hnsw_ef: 128,
					exact: false,
				},
				with_payload: {
					include: [
						"filePath",
						"codeChunk",
						"startLine",
						"endLine",
						"pathSegments",
						"context",
						"identifier",
						"chunkType",
						"startOffset",
						"endOffset",
						"fileHash",
						"tokenCount",
						"segmentHash",
					],
				},
			}

			const operationResult = await this.client.query(this.collectionName, searchRequest)
			return operationResult.points.flatMap((point) => this.decodeSearchPoint(point))
		} catch (error) {
			console.error("Failed to search points:", error)
			throw error
		}
	}

	/**
	 * Deletes points by file path
	 * @param filePath Path of the file to delete points for
	 */
	async getPointsByFilePath(filePath: string): Promise<PointStruct[]> {
		const response = await this.client.scroll(this.collectionName, {
			filter: { must: [{ key: "filePath", match: { value: relativeIndexPath(filePath, this.workspacePath) } }] },
			limit: MAX_REUSABLE_FILE_POINTS,
			with_payload: true,
			with_vector: true,
		})
		return response.points.flatMap((point) => {
			const vector = Array.isArray(point.vector) ? point.vector : point.vector?.[""]
			return Array.isArray(vector) && point.payload
				? [{ id: String(point.id), vector, payload: point.payload }]
				: []
		})
	}

	async replaceFilePoints(filePath: string, points: PointStruct[]): Promise<void> {
		const normalized = relativeIndexPath(filePath, this.workspacePath)
		if (
			points.some((point) => relativeIndexPath(String(point.payload.filePath), this.workspacePath) !== normalized)
		) {
			throw new Error(t("embeddings:incremental.invalidReplacement"))
		}
		// Qdrant settles each upsert before pruning. Retries are idempotent and a failed upsert retains old chunks.
		for (let offset = 0; offset < points.length; offset += BATCH_SEGMENT_THRESHOLD) {
			await this.upsertPoints(points.slice(offset, offset + BATCH_SEGMENT_THRESHOLD))
		}
		await this.client.delete(this.collectionName, {
			filter: {
				must: [{ key: "filePath", match: { value: normalized } }],
				...(points.length ? { must_not: [{ has_id: points.map((point) => point.id) }] } : {}),
			},
			wait: true,
		})
	}

	async deletePointsByFilePath(filePath: string): Promise<void> {
		return this.deletePointsByMultipleFilePaths([filePath])
	}

	async deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void> {
		if (filePaths.length === 0) {
			return
		}

		try {
			// Mutation callers need to distinguish a confirmed missing collection from
			// a connectivity failure; the general collectionExists() helper intentionally
			// collapses both cases for non-mutating startup checks.
			try {
				await this.client.getCollection(this.collectionName)
			} catch (collectionError: any) {
				const status =
					collectionError?.status || collectionError?.response?.status || collectionError?.statusCode
				if (status === 404) {
					console.warn(
						`[QdrantVectorStore] Skipping deletion - collection "${this.collectionName}" does not exist`,
					)
					return
				}
				throw collectionError
			}

			const filters = filePaths.map((filePath) => ({
				must: [{ key: "filePath", match: { value: relativeIndexPath(filePath, this.workspacePath) } }],
			}))

			// Use 'should' to match any of the file paths (OR condition)
			const filter = filters.length === 1 ? filters[0] : { should: filters }

			await this.client.delete(this.collectionName, {
				filter,
				wait: true,
			})
		} catch (error: any) {
			// Extract more detailed error information
			const errorMessage = error?.message || String(error)
			const errorStatus = error?.status || error?.response?.status || error?.statusCode
			const errorDetails = error?.response?.data || error?.data || ""

			console.error(`[QdrantVectorStore] Failed to delete points by file paths:`, {
				error: errorMessage,
				status: errorStatus,
				details: errorDetails,
				collection: this.collectionName,
				fileCount: filePaths.length,
				// Include first few file paths for debugging (avoid logging too many)
				samplePaths: filePaths.slice(0, 3),
			})
			throw error
		}
	}

	/**
	 * Deletes the entire collection.
	 */
	async deleteCollection(): Promise<void> {
		try {
			// Qdrant returns false when the collection is already absent. An existence
			// lookup here would also interpret connection failures as absence.
			await this.client.deleteCollection(this.collectionName)
		} catch (error) {
			console.error(`[QdrantVectorStore] Failed to delete collection ${this.collectionName}:`, error)
			throw error // Re-throw to allow calling code to handle it
		}
	}

	/**
	 * Clears all points from the collection
	 */
	async clearCollection(): Promise<void> {
		try {
			await this.client.delete(this.collectionName, {
				filter: {
					must: [],
				},
				wait: true,
			})
		} catch (error) {
			console.error("Failed to clear collection:", error)
			throw error
		}
	}

	/**
	 * Checks if the collection exists
	 * @returns Promise resolving to boolean indicating if the collection exists
	 */
	async collectionExists(): Promise<boolean> {
		try {
			return (await this.getCollectionInfo()) !== null
		} catch (error) {
			if (error instanceof Error) {
				console.warn(
					`[QdrantVectorStore] Warning during getCollectionInfo for "${this.collectionName}":`,
					error.message,
				)
			}
			return false
		}
	}

	/**
	 * Checks if the collection exists and has indexed points
	 * @returns Promise resolving to boolean indicating if the collection exists and has points
	 */
	async hasIndexedData(): Promise<boolean> {
		try {
			const collectionInfo = await this.getCollectionInfo()
			if (!collectionInfo) {
				return false
			}
			// Check if the collection has any points indexed
			const pointsCount = collectionInfo.points_count ?? 0
			if (pointsCount === 0) {
				return false
			}

			// Check if the indexing completion marker exists
			// Use a deterministic UUID generated from a constant string
			const metadataId = uuidv5("__indexing_metadata__", QDRANT_CODE_BLOCK_NAMESPACE)
			const metadataPoints = await this.client.retrieve(this.collectionName, {
				ids: [metadataId],
			})

			// If marker exists, use it to determine completion status
			if (metadataPoints.length > 0) {
				return metadataPoints[0].payload?.indexing_complete === true
			}

			// Backward compatibility: No marker exists (old index or pre-marker version)
			// Fall back to old logic - assume complete if collection has points
			console.log(
				"[QdrantVectorStore] No indexing metadata marker found. Using backward compatibility mode (checking points_count > 0).",
			)
			return pointsCount > 0
		} catch (error) {
			console.warn("[QdrantVectorStore] Failed to check if collection has data:", error)
			return false
		}
	}

	/**
	 * Marks the indexing process as complete by storing metadata
	 * Should be called after a successful full workspace scan or incremental scan
	 */
	async markIndexingComplete(): Promise<void> {
		try {
			// Create a metadata point with a deterministic UUID to mark indexing as complete
			// Use uuidv5 to generate a consistent UUID from a constant string
			const metadataId = uuidv5("__indexing_metadata__", QDRANT_CODE_BLOCK_NAMESPACE)

			await this.client.upsert(this.collectionName, {
				points: [
					{
						id: metadataId,
						vector: new Array(this.vectorSize).fill(0),
						payload: {
							type: "metadata",
							indexIdentity: this.indexIdentity,
							indexing_complete: true,
							completed_at: Date.now(),
						},
					},
				],
				wait: true,
			})
			console.log("[QdrantVectorStore] Marked indexing as complete")
		} catch (error) {
			console.error("[QdrantVectorStore] Failed to mark indexing as complete:", error)
			throw error
		}
	}

	/**
	 * Marks the indexing process as incomplete by storing metadata
	 * Should be called at the start of indexing to indicate work in progress
	 */
	async markIndexingIncomplete(): Promise<void> {
		try {
			// Create a metadata point with a deterministic UUID to mark indexing as incomplete
			// Use uuidv5 to generate a consistent UUID from a constant string
			const metadataId = uuidv5("__indexing_metadata__", QDRANT_CODE_BLOCK_NAMESPACE)

			await this.client.upsert(this.collectionName, {
				points: [
					{
						id: metadataId,
						vector: new Array(this.vectorSize).fill(0),
						payload: {
							type: "metadata",
							indexIdentity: this.indexIdentity,
							indexing_complete: false,
							started_at: Date.now(),
						},
					},
				],
				wait: true,
			})
			console.log("[QdrantVectorStore] Marked indexing as incomplete (in progress)")
		} catch (error) {
			console.error("[QdrantVectorStore] Failed to mark indexing as incomplete:", error)
			throw error
		}
	}
}
