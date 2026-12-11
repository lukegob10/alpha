import * as fs from "fs/promises"
import * as path from "path"
import { createHash } from "crypto"
import type { Connection, Table } from "@lancedb/lancedb"

import { t } from "../../../i18n"
import {
	DEFAULT_LOCAL_INDEX_PATH,
	DEFAULT_MAX_SEARCH_RESULTS,
	DEFAULT_SEARCH_MIN_SCORE,
	MAX_REUSABLE_FILE_POINTS,
} from "../constants"
import { IVectorStore, Payload, PointStruct, VectorStoreSearchResult } from "../interfaces"

import { codeTerms, lexicalText } from "../shared/lexical"
import { CODE_INDEX_VERSION, relativeIndexPath } from "../shared/embedding-input"

const TABLE_NAME = "code_blocks"
const METADATA_ID = "__indexing_metadata__"
const CODE_TYPE = "code"
const METADATA_TYPE = "metadata"
let lanceDbModule: Promise<typeof import("@lancedb/lancedb")> | undefined

// Indexing is optional: importing extension services must not load a platform-specific native binding.
function loadLanceDb() {
	return (lanceDbModule ??= import("@lancedb/lancedb").catch((error: unknown) => {
		throw new Error(
			t("embeddings:vectorStore.lanceBackendUnavailable", {
				platform: `${process.platform}-${process.arch}`,
				errorMessage: error instanceof Error ? error.message : String(error),
			}),
			{ cause: error },
		)
	}))
}

const SEARCH_COLUMNS = [
	"id",
	"filePath",
	"codeChunk",
	"startLine",
	"endLine",
	"segmentHash",
	"context",
	"identifier",
	"chunkType",
	"fileHash",
	"startOffset",
	"endOffset",
	"tokenCount",
]

type LanceDbRecord = {
	indexIdentity: string
	context: string
	identifier: string
	chunkType: string
	lexicalText: string
	fileHash: string
	startOffset: number
	endOffset: number
	tokenCount: number
	id: string
	type: string
	filePath: string
	codeChunk: string
	startLine: number
	endLine: number
	segmentHash: string
	vectorSize: number
	indexingComplete: boolean
	startedAt: number
	completedAt: number
	vector: number[]
}

export class LanceDbVectorStore implements IVectorStore {
	private database?: { connection: Connection; directory: string; tableName: string }
	private table?: Table
	private lexicalDirty = true
	private lexicalRefresh?: Promise<void>
	private readonly dbPath: string

	constructor(
		private readonly workspacePath: string,
		localIndexPath: string | undefined,
		private readonly vectorSize: number,
		private readonly indexIdentity = "code-index-" + CODE_INDEX_VERSION,
	) {
		this.dbPath = path.resolve(workspacePath, localIndexPath || DEFAULT_LOCAL_INDEX_PATH)
	}

	private async resolveTarget() {
		const [directory, workspace] = await Promise.all([fs.realpath(this.dbPath), fs.realpath(this.workspacePath)])
		// The default table belongs to this workspace. Other directories can contain several workspaces' indexes
		// or a legacy table with no record of its owner.
		const tableName =
			directory === path.join(workspace, DEFAULT_LOCAL_INDEX_PATH)
				? TABLE_NAME
				: `${TABLE_NAME}_${createHash("sha256").update(workspace).digest("hex")}`
		return { directory, tableName }
	}

	async getCacheIdentity(): Promise<string> {
		const { directory, tableName } = this.database ?? (await this.resolveTarget())
		return createHash("sha256")
			.update(JSON.stringify(["lancedb", directory, tableName, this.indexIdentity, this.vectorSize]))
			.digest("hex")
	}

	private async getDb() {
		if (!this.database) {
			const lancedb = await loadLanceDb()
			await fs.mkdir(this.dbPath, { recursive: true })
			const target = await this.resolveTarget()
			this.database = { ...target, connection: await lancedb.connect(target.directory) }
		}

		return this.database
	}

	private async getTable(): Promise<Table | undefined> {
		if (this.table) {
			return this.table
		}

		const { connection, tableName } = await this.getDb()
		if (!(await this.collectionExists())) {
			return undefined
		}

		this.table = await connection.openTable(tableName)
		return this.table
	}

	private metadataRecord(indexingComplete: boolean): LanceDbRecord {
		const now = Date.now()

		return {
			id: METADATA_ID,
			indexIdentity: this.indexIdentity,
			context: "",
			identifier: "",
			chunkType: "",
			lexicalText: "",
			fileHash: "",
			startOffset: -1,
			endOffset: -1,
			tokenCount: 0,
			type: METADATA_TYPE,
			filePath: "",
			codeChunk: "",
			startLine: 0,
			endLine: 0,
			segmentHash: "",
			vectorSize: this.vectorSize,
			indexingComplete,
			startedAt: indexingComplete ? 0 : now,
			completedAt: indexingComplete ? now : 0,
			vector: new Array(this.vectorSize).fill(0),
		}
	}

	private toRecord(point: PointStruct): LanceDbRecord {
		return {
			id: String(point.id),
			indexIdentity: this.indexIdentity,
			context: String(point.payload.context ?? ""),
			identifier: String(point.payload.identifier ?? ""),
			chunkType: String(point.payload.chunkType ?? ""),
			lexicalText: codeTerms(lexicalText(point.payload)).join(" "),
			fileHash: String(point.payload.fileHash ?? ""),
			startOffset: Number(point.payload.startOffset ?? -1),
			endOffset: Number(point.payload.endOffset ?? -1),
			tokenCount: Number(point.payload.tokenCount ?? 0),
			type: CODE_TYPE,
			filePath: this.normalizeStoredPath(String(point.payload.filePath ?? "")),
			codeChunk: String(point.payload.codeChunk ?? ""),
			startLine: Number(point.payload.startLine ?? 0),
			endLine: Number(point.payload.endLine ?? 0),
			segmentHash: String(point.payload.segmentHash ?? ""),
			vectorSize: this.vectorSize,
			indexingComplete: false,
			startedAt: 0,
			completedAt: 0,
			vector: point.vector,
		}
	}

	private normalizeStoredPath(filePath: string): string {
		return relativeIndexPath(filePath, this.workspacePath)
	}

	private escapeSqlString(value: string): string {
		return value.replace(/'/g, "''")
	}

	private distanceToScore(distance: unknown): number {
		if (typeof distance !== "number" || Number.isNaN(distance)) {
			return 0
		}

		return Math.max(0, Math.min(1, 1 - distance))
	}

	private async createFreshTable(): Promise<void> {
		const { connection, tableName } = await this.getDb()
		const lancedb = await loadLanceDb()
		if (await this.collectionExists()) {
			await connection.dropTable(tableName)
		}

		this.table = await connection.createTable(tableName, [this.metadataRecord(false)], { mode: "overwrite" })
		await this.table.createIndex("lexicalText", {
			config: lancedb.Index.fts({ baseTokenizer: "whitespace", stem: false, removeStopWords: false }),
		})
	}

	private async ensureVectorDimension(table: Table): Promise<boolean> {
		const metadataRows = await table.query().where(`type = '${METADATA_TYPE}'`).limit(1).toArray()
		if (metadataRows[0]?.indexIdentity !== this.indexIdentity) return false
		const storedVectorSize = Number(metadataRows[0]?.vectorSize)

		if (storedVectorSize > 0) {
			return storedVectorSize === this.vectorSize
		}

		const rows = await table.query().limit(1).toArray()
		const vector = rows[0]?.vector
		return !Array.isArray(vector) || vector.length === this.vectorSize
	}

	async initialize(): Promise<boolean> {
		try {
			const table = await this.getTable()

			if (!table) {
				await this.createFreshTable()
				return true
			}

			if (!(await this.ensureVectorDimension(table))) {
				await this.createFreshTable()
				return true
			}

			this.table = table
			return false
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			console.error(`[LanceDbVectorStore] Failed to initialize local index at ${this.dbPath}:`, error)
			throw new Error(t("embeddings:vectorStore.lanceConnectionFailed", { indexPath: this.dbPath, errorMessage }))
		}
	}

	async upsertPoints(points: PointStruct[]): Promise<void> {
		if (points.length === 0) {
			return
		}

		const table = await this.getTable()
		if (!table) {
			throw new Error(t("embeddings:serviceFactory.localIndexPathMissing"))
		}

		await table
			.mergeInsert("id")
			.whenMatchedUpdateAll()
			.whenNotMatchedInsertAll()
			.execute(points.map((point) => this.toRecord(point)))
		this.lexicalDirty = true
	}

	async getPointsByFilePath(filePath: string): Promise<PointStruct[]> {
		const table = await this.getTable()
		if (!table) return []
		const filter = `type = '${CODE_TYPE}' AND filePath = '${this.escapeSqlString(this.normalizeStoredPath(filePath))}'`
		const rows = await table.query().where(filter).limit(MAX_REUSABLE_FILE_POINTS).toArray()
		return rows.map((row) => ({ id: String(row.id), vector: Array.from(row.vector), payload: this.toPayload(row) }))
	}

	async replaceFilePoints(filePath: string, points: PointStruct[]): Promise<void> {
		const normalized = this.normalizeStoredPath(filePath)
		if (points.some((point) => this.normalizeStoredPath(String(point.payload.filePath)) !== normalized)) {
			throw new Error(t("embeddings:incremental.invalidReplacement"))
		}
		if (!points.length) return this.deletePointsByFilePath(filePath)
		const table = await this.getTable()
		if (!table) throw new Error(t("embeddings:serviceFactory.localIndexPathMissing"))
		await table
			.mergeInsert("id")
			.whenMatchedUpdateAll()
			.whenNotMatchedInsertAll()
			.whenNotMatchedBySourceDelete({
				where: `type = '${CODE_TYPE}' AND filePath = '${this.escapeSqlString(normalized)}'`,
			})
			.execute(points.map((point) => this.toRecord(point)))
		this.lexicalDirty = true
	}

	async search(
		queryVector: number[],
		directoryPrefix?: string,
		minScore?: number,
		maxResults?: number,
	): Promise<VectorStoreSearchResult[]> {
		const table = await this.getTable()
		if (!table) {
			return []
		}

		const rows = await table
			.vectorSearch(queryVector)
			.distanceType("cosine")
			.where(this.searchFilter(directoryPrefix))
			.select([...SEARCH_COLUMNS, "_distance"])
			.limit(maxResults ?? DEFAULT_MAX_SEARCH_RESULTS)
			.toArray()

		const scoreThreshold = minScore ?? DEFAULT_SEARCH_MIN_SCORE

		return rows
			.map((row: Record<string, unknown>): VectorStoreSearchResult => {
				const score = this.distanceToScore(row._distance ?? row._score)
				const payload = this.toPayload(row)

				return {
					id: String(row.id),
					score,
					payload,
				}
			})
			.filter((result: VectorStoreSearchResult) => result.score >= scoreThreshold)
	}

	private toPayload(row: Record<string, unknown>): Payload {
		return {
			filePath: String(row.filePath ?? ""),
			codeChunk: String(row.codeChunk ?? ""),
			startLine: Number(row.startLine ?? 0),
			endLine: Number(row.endLine ?? 0),
			segmentHash: String(row.segmentHash ?? ""),
			context: String(row.context ?? ""),
			identifier: String(row.identifier ?? ""),
			chunkType: String(row.chunkType ?? ""),
			fileHash: String(row.fileHash ?? ""),
			startOffset: Number(row.startOffset ?? -1),
			endOffset: Number(row.endOffset ?? -1),
			tokenCount: Number(row.tokenCount ?? 0),
		}
	}

	private async refreshLexicalIndex(table: Table): Promise<void> {
		if (this.lexicalRefresh) await this.lexicalRefresh
		if (!this.lexicalDirty) return
		this.lexicalDirty = false
		this.lexicalRefresh = table
			.optimize()
			.then(() => {})
			.catch((error) => {
				this.lexicalDirty = true
				throw error
			})
			.finally(() => {
				this.lexicalRefresh = undefined
			})
		await this.lexicalRefresh
	}

	private searchFilter(directoryPrefix?: string): string {
		const prefix = directoryPrefix ? relativeIndexPath(directoryPrefix, this.workspacePath).replace(/\/$/, "") : "."
		const filter = "type = '" + CODE_TYPE + "'"
		if (prefix === ".") return filter
		const escaped = this.escapeSqlString(prefix)
		return filter + " AND (filePath = '" + escaped + "' OR starts_with(filePath, '" + escaped + "/'))"
	}

	async searchLexical(
		query: string,
		directoryPrefix?: string,
		maxResults: number = DEFAULT_MAX_SEARCH_RESULTS,
	): Promise<VectorStoreSearchResult[]> {
		const terms = [...new Set(codeTerms(query))].join(" ")
		if (!terms) return []
		const table = await this.getTable()
		if (!table) return []
		// LanceDB 0.27.2 can miss updated rows in filtered FTS until optimization.
		await this.refreshLexicalIndex(table)
		const rows = await table
			.query()
			.fullTextSearch(terms, { columns: ["lexicalText"] })
			.where(this.searchFilter(directoryPrefix))
			.select([...SEARCH_COLUMNS, "_score"])
			.limit(maxResults)
			.toArray()
		return rows.map((row) => ({
			id: String(row.id),
			score: Number(row._score),
			payload: this.toPayload(row),
		}))
	}

	async deletePointsByFilePath(filePath: string): Promise<void> {
		await this.deletePointsByMultipleFilePaths([filePath])
	}

	async deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void> {
		if (filePaths.length === 0) {
			return
		}

		const table = await this.getTable()
		if (!table) {
			return
		}

		const normalizedPaths = filePaths.map(
			(filePath) => `'${this.escapeSqlString(this.normalizeStoredPath(filePath))}'`,
		)
		await table.delete(`filePath IN (${normalizedPaths.join(", ")})`)
		this.lexicalDirty = true
	}

	async clearCollection(): Promise<void> {
		await this.createFreshTable()
	}

	async deleteCollection(): Promise<void> {
		const { connection, tableName } = await this.getDb()
		if (await this.collectionExists()) {
			await connection.dropTable(tableName)
		}
		this.table = undefined
	}

	async collectionExists(): Promise<boolean> {
		const { connection, tableName } = await this.getDb()
		return (await connection.tableNames()).includes(tableName)
	}

	async hasIndexedData(): Promise<boolean> {
		const table = await this.getTable()
		if (!table) {
			return false
		}

		const codeRows = await table.countRows(`type = '${CODE_TYPE}'`)
		if (codeRows === 0) {
			return false
		}

		const metadataRows = await table.query().where(`id = '${METADATA_ID}'`).limit(1).toArray()
		if (metadataRows.length > 0) {
			return metadataRows[0]?.indexingComplete === true
		}

		return true
	}

	async markIndexingComplete(): Promise<void> {
		const table = await this.getTable()
		if (table) await this.refreshLexicalIndex(table)
		await this.upsertMetadata(true)
	}

	async markIndexingIncomplete(): Promise<void> {
		await this.upsertMetadata(false)
	}

	private async upsertMetadata(indexingComplete: boolean): Promise<void> {
		const table = await this.getTable()
		if (!table) {
			await this.createFreshTable()
			if (!indexingComplete) {
				return
			}
		}

		const currentTable = await this.getTable()
		if (!currentTable) {
			throw new Error(t("embeddings:serviceFactory.localIndexPathMissing"))
		}

		await currentTable
			.mergeInsert("id")
			.whenMatchedUpdateAll()
			.whenNotMatchedInsertAll()
			.execute([this.metadataRecord(indexingComplete)])
	}
}
