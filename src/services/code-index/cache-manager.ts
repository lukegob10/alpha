import * as vscode from "vscode"
import { createHash } from "crypto"
import { ICacheManager } from "./interfaces/cache"
import debounce from "lodash.debounce"
import { safeWriteJson } from "../../utils/safeWriteJson"

type HashCache = {
	version: 1
	targetIdentity: string | null
	fileHashes: Record<string, string>
}

/**
 * Manages the cache for code indexing
 */
export class CacheManager implements ICacheManager {
	private cachePath: vscode.Uri
	private fileHashes: Record<string, string> = {}
	private targetIdentity: string | null = null
	private _debouncedSaveCache: ReturnType<typeof debounce<() => Promise<void>>>
	private saveTail: Promise<void> = Promise.resolve()

	/**
	 * Creates a new cache manager
	 * @param context VS Code extension context
	 * @param workspacePath Path to the workspace
	 */
	constructor(
		private context: vscode.ExtensionContext,
		private workspacePath: string,
	) {
		this.cachePath = vscode.Uri.joinPath(
			context.globalStorageUri,
			`alpha-index-cache-${createHash("sha256").update(workspacePath).digest("hex")}.json`,
		)
		this._debouncedSaveCache = debounce(async () => {
			await this._performSave()
		}, 1500)
	}

	/**
	 * Initializes the cache manager by loading the cache file
	 */
	async initialize(): Promise<void> {
		try {
			const cacheData = await vscode.workspace.fs.readFile(this.cachePath)
			const parsed = JSON.parse(Buffer.from(cacheData).toString("utf8")) as Partial<HashCache> | null
			// A legacy map cannot establish which vector store received its writes.
			if (
				parsed?.version !== 1 ||
				typeof parsed.targetIdentity !== "string" ||
				!/^[a-f0-9]{64}$/.test(parsed.targetIdentity) ||
				!parsed.fileHashes ||
				typeof parsed.fileHashes !== "object" ||
				Array.isArray(parsed.fileHashes) ||
				Object.values(parsed.fileHashes).some((hash) => typeof hash !== "string")
			) {
				throw new Error("Invalid code index hash cache")
			}
			this.targetIdentity = parsed.targetIdentity
			this.fileHashes = parsed.fileHashes
		} catch {
			this.targetIdentity = null
			this.fileHashes = {}
		}
	}

	matchesTarget(targetIdentity: string): boolean {
		return this.targetIdentity === targetIdentity
	}

	/**
	 * Saves the cache to disk
	 */
	private async _performSave(): Promise<void> {
		try {
			await this.writeCache({ ...this.fileHashes })
		} catch (error) {
			console.error("Failed to save cache:", error)
		}
	}

	private writeCache(snapshot: Record<string, string>): Promise<void> {
		const state: HashCache = { version: 1, targetIdentity: this.targetIdentity, fileHashes: snapshot }
		const result = this.saveTail.then(() => safeWriteJson(this.cachePath.fsPath, state))
		this.saveTail = result.catch(() => {})
		return result
	}

	/**
	 * Records an empty cache, optionally binding it to a freshly reset vector target.
	 */
	async clearCacheFile(targetIdentity = this.targetIdentity): Promise<void> {
		this._debouncedSaveCache.cancel()
		// A newly created collection must never be skipped using hashes from its retired predecessor.
		this.targetIdentity = targetIdentity
		this.fileHashes = {}
		try {
			await this.writeCache({})
		} catch (error) {
			console.error("Failed to clear cache file:", error, this.cachePath)
			throw error
		}
	}

	/**
	 * Gets the hash for a file path
	 * @param filePath Path to the file
	 * @returns The hash for the file or undefined if not found
	 */
	getHash(filePath: string): string | undefined {
		return this.fileHashes[filePath]
	}

	/**
	 * Updates the hash for a file path
	 * @param filePath Path to the file
	 * @param hash New hash value
	 */
	updateHash(filePath: string, hash: string): void {
		this.fileHashes[filePath] = hash
		this._debouncedSaveCache()
	}

	/**
	 * Deletes the hash for a file path
	 * @param filePath Path to the file
	 */
	deleteHash(filePath: string): void {
		delete this.fileHashes[filePath]
		this._debouncedSaveCache()
	}

	/**
	 * Flushes any pending debounced cache writes to disk immediately.
	 */
	async flush(): Promise<void> {
		this._debouncedSaveCache.cancel()
		await this._performSave()
	}

	/**
	 * Gets a copy of all file hashes
	 * @returns A copy of the file hashes record
	 */
	getAllHashes(): Record<string, string> {
		return { ...this.fileHashes }
	}
}
