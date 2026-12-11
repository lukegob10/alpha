import type { Mock } from "vitest"
import * as vscode from "vscode"
import { createHash } from "crypto"
import debounce from "lodash.debounce"
import { CacheManager } from "../cache-manager"

// Mock safeWriteJson utility
vitest.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vitest.fn().mockResolvedValue(undefined),
}))

// Import the mocked version
import { safeWriteJson } from "../../../utils/safeWriteJson"

// Mock vscode
vitest.mock("vscode", () => ({
	Uri: {
		joinPath: vitest.fn(),
	},
	workspace: {
		fs: {
			readFile: vitest.fn(),
			writeFile: vitest.fn(),
			delete: vitest.fn(),
		},
	},
}))

// Mock debounce to execute immediately
vitest.mock("lodash.debounce", () => ({
	default: vitest.fn(function (fn) {
		return Object.assign(fn, { cancel: vitest.fn() })
	}),
}))

describe("CacheManager", () => {
	let mockContext: vscode.ExtensionContext
	let mockWorkspacePath: string
	let mockCachePath: vscode.Uri
	let cacheManager: CacheManager
	const targetIdentity = "a".repeat(64)
	const persisted = (fileHashes: Record<string, string>, identity: string | null = null) => ({
		version: 1,
		targetIdentity: identity,
		fileHashes,
	})

	beforeEach(() => {
		// Reset all mocks
		vitest.clearAllMocks()
		vitest.mocked(safeWriteJson).mockReset().mockResolvedValue(undefined)

		// Mock context
		mockWorkspacePath = "/mock/workspace"
		mockCachePath = { fsPath: "/mock/storage/cache.json" } as vscode.Uri
		mockContext = {
			globalStorageUri: { fsPath: "/mock/storage" } as vscode.Uri,
		} as vscode.ExtensionContext

		// Mock Uri.joinPath
		;(vscode.Uri.joinPath as Mock).mockReturnValue(mockCachePath)

		// Create cache manager instance
		cacheManager = new CacheManager(mockContext, mockWorkspacePath)
	})

	describe("constructor", () => {
		it("should correctly set up cachePath using Uri.joinPath and crypto.createHash", () => {
			const expectedHash = createHash("sha256").update(mockWorkspacePath).digest("hex")

			expect(vscode.Uri.joinPath).toHaveBeenCalledWith(
				mockContext.globalStorageUri,
				`alpha-index-cache-${expectedHash}.json`,
			)
		})

		it("should set up debounced save function", () => {
			expect(debounce).toHaveBeenCalledWith(expect.any(Function), 1500)
		})
	})

	describe("initialize", () => {
		it("loads the VS Code Uint8Array cache contract", async () => {
			;(vscode.workspace.fs.readFile as Mock).mockResolvedValue(
				new TextEncoder().encode(JSON.stringify(persisted({ "file.ts": "hash" }, targetIdentity))),
			)
			await cacheManager.initialize()
			expect(cacheManager.matchesTarget(targetIdentity)).toBe(true)
			expect(cacheManager.getHash("file.ts")).toBe("hash")
		})
		it("loads saved hashes for the matching vector target", async () => {
			const mockCache = { "file1.ts": "hash1", "file2.ts": "hash2" }
			const mockBuffer = Buffer.from(JSON.stringify(persisted(mockCache, targetIdentity)))
			;(vscode.workspace.fs.readFile as Mock).mockResolvedValue(mockBuffer)

			await cacheManager.initialize()

			expect(vscode.workspace.fs.readFile).toHaveBeenCalledWith(mockCachePath)
			expect(cacheManager.matchesTarget(targetIdentity)).toBe(true)
			expect(cacheManager.matchesTarget("b".repeat(64))).toBe(false)
			expect(cacheManager.getAllHashes()).toEqual(mockCache)
		})

		it("does not adopt hashes from the legacy cache with no destination identity", async () => {
			;(vscode.workspace.fs.readFile as Mock).mockResolvedValue(Buffer.from('{"file.ts":"unscoped-hash"}'))
			await cacheManager.initialize()

			expect(cacheManager.matchesTarget(targetIdentity)).toBe(false)
			expect(cacheManager.getHash("file.ts")).toBeUndefined()
		})

		it("should handle missing cache file by creating empty cache", async () => {
			;(vscode.workspace.fs.readFile as Mock).mockRejectedValue(new Error("File not found"))

			await cacheManager.initialize()

			expect(cacheManager.getAllHashes()).toEqual({})
		})
	})

	describe("hash management", () => {
		it("should update hash and trigger save", async () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)
			await cacheManager.flush()

			expect(cacheManager.getHash(filePath)).toBe(hash)
			expect(safeWriteJson).toHaveBeenCalled()
		})

		it("should delete hash and trigger save", async () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)
			cacheManager.deleteHash(filePath)
			await cacheManager.flush()

			expect(cacheManager.getHash(filePath)).toBeUndefined()
			expect(safeWriteJson).toHaveBeenCalled()
		})

		it("should return shallow copy of hashes", () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)
			const hashes = cacheManager.getAllHashes()

			// Modify the returned object
			hashes[filePath] = "modified"

			// Original should remain unchanged
			expect(cacheManager.getHash(filePath)).toBe(hash)
		})
	})

	describe("saving", () => {
		it("should save cache to disk with correct data", async () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)
			await cacheManager.flush()

			expect(safeWriteJson).toHaveBeenCalledWith(mockCachePath.fsPath, expect.any(Object))

			// Verify the saved data
			const savedData = (safeWriteJson as Mock).mock.calls[0][1]
			expect(savedData).toEqual(persisted({ [filePath]: hash }))
		})

		it("should handle save errors gracefully", async () => {
			const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(() => {})
			;(safeWriteJson as Mock).mockRejectedValue(new Error("Save failed"))

			cacheManager.updateHash("test.ts", "hash")

			// Wait for any pending promises
			await new Promise((resolve) => setTimeout(resolve, 0))

			expect(consoleErrorSpy).toHaveBeenCalledWith("Failed to save cache:", expect.any(Error))

			consoleErrorSpy.mockRestore()
		})
	})

	describe("clearCacheFile", () => {
		it("settles an older save before clearing so it cannot resurrect stale hashes", async () => {
			let release!: () => void
			const pending = new Promise<void>((resolve) => {
				release = resolve
			})
			const writes: unknown[] = []
			;(safeWriteJson as Mock).mockImplementationOnce(async (_path: string, value: unknown) => {
				writes.push(value)
				await pending
			})
			;(safeWriteJson as Mock).mockImplementation(async (_path: string, value: unknown) => {
				writes.push(value)
			})
			cacheManager.updateHash("file.ts", "old-hash")
			await Promise.resolve()
			const clear = cacheManager.clearCacheFile(targetIdentity)
			await Promise.resolve()
			expect(writes).toEqual([persisted({ "file.ts": "old-hash" })])
			release()
			await clear
			expect(writes).toEqual([persisted({ "file.ts": "old-hash" }), persisted({}, targetIdentity)])
			expect(cacheManager.getAllHashes()).toEqual({})
		})
		it("should clear cache file and reset state", async () => {
			cacheManager.updateHash("test.ts", "hash")

			// Reset the mock to ensure safeWriteJson succeeds for clearCacheFile
			;(safeWriteJson as Mock).mockClear()
			;(safeWriteJson as Mock).mockResolvedValue(undefined)

			await cacheManager.clearCacheFile()

			expect(safeWriteJson).toHaveBeenCalledWith(mockCachePath.fsPath, persisted({}))
			expect(cacheManager.getAllHashes()).toEqual({})
		})

		it("reports clear failures and prevents old hashes from hiding an empty collection", async () => {
			cacheManager.updateHash("test.ts", "old-hash")
			await cacheManager.flush()
			const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(() => {})
			const error = new Error("Save failed")
			;(safeWriteJson as Mock).mockRejectedValueOnce(error)

			await expect(cacheManager.clearCacheFile()).rejects.toThrow(error)
			expect(cacheManager.getAllHashes()).toEqual({})

			expect(consoleErrorSpy).toHaveBeenCalledWith(
				"Failed to clear cache file:",
				expect.any(Error),
				mockCachePath,
			)

			consoleErrorSpy.mockRestore()
		})
	})
})
