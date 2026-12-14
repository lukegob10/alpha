// npx vitest services/code-index/processors/__tests__/scanner.spec.ts

import { DirectoryScanner } from "../scanner"
import { stat } from "fs/promises"
import * as vscode from "vscode"
import { AlphaIgnoreController } from "../../../../core/ignore/AlphaIgnoreController"
import { BATCH_PROCESSING_CONCURRENCY, MAX_LIST_FILES_LIMIT_CODE_INDEX, PARSING_CONCURRENCY } from "../../constants"
import { EmbeddingRequestError } from "../../shared/embedding-retry"
import * as embeddingInput from "../../shared/embedding-input"
import { resolveIndexFilePath } from "../../shared/get-relative-path"

// Unit fixtures use virtual paths; real junction admission is covered by indexing-containment.spec.ts.
vi.mock("../../shared/get-relative-path", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../shared/get-relative-path")>()),
	resolveIndexFilePath: vi.fn(async (filePath: string) => ({ absolutePath: filePath, relativePath: filePath })),
}))

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn(),
		writeFile: vi.fn(),
		mkdir: vi.fn(),
		access: vi.fn(),
		rename: vi.fn(),
		constants: {},
	},
	stat: vi.fn(),
}))

// Create a simple mock for vscode since we can't access the real one
vi.mock("vscode", () => ({
	workspace: {
		workspaceFolders: [
			{
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		],
		getWorkspaceFolder: vi.fn().mockReturnValue({
			uri: {
				fsPath: "/mock/workspace",
			},
		}),
		fs: {
			readFile: vi.fn().mockResolvedValue(Buffer.from("test content")),
		},
	},
	Uri: {
		file: vi.fn().mockImplementation((path) => path),
	},
	window: {
		activeTextEditor: {
			document: {
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		},
	},
}))

vi.mock("../../../../core/ignore/AlphaIgnoreController")
vi.mock("ignore")

// Override the Jest-based mock with a vitest-compatible version
vi.mock("../../../glob/list-files", () => ({
	listFiles: vi.fn(),
}))

describe("DirectoryScanner", () => {
	let scanner: DirectoryScanner
	let mockEmbedder: any
	let mockVectorStore: any
	let mockCodeParser: any
	let mockCacheManager: any
	let mockIgnoreInstance: any
	let mockStats: any

	beforeEach(async () => {
		vi.clearAllMocks()
		mockEmbedder = {
			createEmbeddings: vi
				.fn()
				.mockImplementation(async (texts: string[]) => ({ embeddings: texts.map(() => [0.1, 0.2, 0.3]) })),
			embedderInfo: { name: "mock-embedder", dimensions: 384 },
		}
		mockVectorStore = {
			getPointsByFilePath: vi.fn().mockResolvedValue([]),
			replaceFilePoints: vi.fn(async (filePath: string, points: unknown[]) => {
				if (points.length) await mockVectorStore.upsertPoints(points)
				else await mockVectorStore.deletePointsByMultipleFilePaths([filePath])
			}),
			upsertPoints: vi.fn().mockResolvedValue(undefined),
			deletePointsByFilePath: vi.fn().mockResolvedValue(undefined),
			deletePointsByMultipleFilePaths: vi.fn().mockResolvedValue(undefined),
			initialize: vi.fn().mockResolvedValue(true),
			search: vi.fn().mockResolvedValue([]),
			clearCollection: vi.fn().mockResolvedValue(undefined),
			deleteCollection: vi.fn().mockResolvedValue(undefined),
			collectionExists: vi.fn().mockResolvedValue(true),
		}
		mockCodeParser = {
			parseFile: vi.fn().mockResolvedValue([]),
		}
		mockCacheManager = {
			getHash: vi.fn().mockReturnValue(undefined),
			getAllHashes: vi.fn().mockReturnValue({}),
			updateHash: vi.fn().mockResolvedValue(undefined),
			deleteHash: vi.fn().mockResolvedValue(undefined),
			initialize: vi.fn().mockResolvedValue(undefined),
			clearCacheFile: vi.fn().mockResolvedValue(undefined),
		}
		mockIgnoreInstance = {
			ignores: vi.fn().mockReturnValue(false),
		}

		scanner = new DirectoryScanner(
			mockEmbedder,
			mockVectorStore,
			mockCodeParser,
			mockCacheManager,
			mockIgnoreInstance,
		)

		// Mock default implementations - create proper Stats object
		mockStats = {
			size: 1024,
			isFile: () => true,
			isDirectory: () => false,
			isBlockDevice: () => false,
			isCharacterDevice: () => false,
			isSymbolicLink: () => false,
			isFIFO: () => false,
			isSocket: () => false,
			dev: 0,
			ino: 0,
			mode: 0,
			nlink: 0,
			uid: 0,
			gid: 0,
			rdev: 0,
			blksize: 0,
			blocks: 0,
			atimeMs: 0,
			mtimeMs: 0,
			ctimeMs: 0,
			birthtimeMs: 0,
			atime: new Date(),
			mtime: new Date(),
			ctime: new Date(),
			birthtime: new Date(),
			atimeNs: BigInt(0),
			mtimeNs: BigInt(0),
			ctimeNs: BigInt(0),
			birthtimeNs: BigInt(0),
		}
		vi.mocked(stat).mockResolvedValue(mockStats)
		vi.mocked(vscode.workspace.fs.readFile).mockResolvedValue(Buffer.from("test content"))

		// Get and mock the listFiles function
		const { listFiles } = await import("../../../glob/list-files")
		vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js"], false])
	})

	describe("scanDirectory", () => {
		afterEach(() => vi.restoreAllMocks())

		it("discovers only supported candidates before checking Alpha ignore policy and disposes its watcher", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([
				["test/allowed.ts", "test/blocked.ts", "test/image.png", "test/node_modules/vendor.ts"],
				false,
			])
			const filter = vi
				.spyOn(AlphaIgnoreController.prototype, "filterPaths")
				.mockImplementation((paths) => paths.filter((filePath) => filePath !== "test/blocked.ts"))
			const dispose = vi.spyOn(AlphaIgnoreController.prototype, "dispose")
			const controller = new AbortController()
			await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			expect(listFiles).toHaveBeenCalledWith("/test", true, MAX_LIST_FILES_LIMIT_CODE_INDEX, controller.signal, {
				includeDirectories: false,
				rejectOnError: true,
			})
			expect(filter).toHaveBeenCalledWith(["test/allowed.ts", "test/blocked.ts"])
			expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(1)
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("test/allowed.ts", expect.anything())
			expect(dispose).toHaveBeenCalledOnce()
		})

		it("releases the discovery ignore watcher when initialization fails", async () => {
			vi.spyOn(AlphaIgnoreController.prototype, "initialize").mockRejectedValueOnce(
				new Error("ignore read failed"),
			)
			const dispose = vi.spyOn(AlphaIgnoreController.prototype, "dispose")
			await expect(scanner.scanDirectory("/test")).rejects.toThrow("ignore read failed")
			expect(dispose).toHaveBeenCalledOnce()
			expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled()
		})

		it("rejects incomplete discovery before pruning an omitted file from the index", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			const error = new Error("ripgrep process exited with code 2")
			vi.mocked(listFiles).mockImplementationOnce(async (_directory, _recursive, _limit, _signal, options) => {
				if (options?.rejectOnError) throw error
				return [["test/partial.ts"], false]
			})
			mockCacheManager.getAllHashes.mockReturnValue({ "test/omitted.ts": "hash" })
			await expect(scanner.scanDirectory("/test")).rejects.toBe(error)
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
		})

		it("propagates discovery cancellation without pruning cached files", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			const controller = new AbortController()
			const reason = new DOMException("Discovery cancelled", "AbortError")
			vi.mocked(listFiles).mockImplementationOnce(async (_directory, _recursive, _limit, signal) => {
				expect(signal).toBe(controller.signal)
				controller.abort(reason)
				signal?.throwIfAborted()
				return [[], false]
			})
			await expect(
				scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal),
			).rejects.toBe(reason)
			expect(mockCacheManager.getAllHashes).not.toHaveBeenCalled()
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
		})

		it("admits paths only as parser slots free up and stops admitting them on cancellation", async () => {
			const files = Array.from({ length: PARSING_CONCURRENCY * 10 }, (_, index) => `test/file${index}.ts`)
			let pathsAdmitted = 0
			const paths = new Proxy(files, {
				get(target, key, receiver) {
					if (typeof key === "string" && /^\d+$/.test(key)) pathsAdmitted++
					return Reflect.get(target, key, receiver)
				},
			})
			vi.spyOn(AlphaIgnoreController.prototype, "filterPaths").mockReturnValue(paths)
			let release!: () => void
			const blocked = new Promise<void>((resolve) => {
				release = resolve
			})
			let notifyFull!: () => void
			const full = new Promise<void>((resolve) => {
				notifyFull = resolve
			})
			let resolving = 0
			const controller = new AbortController()
			await vi.mocked(resolveIndexFilePath).withImplementation(
				async () => {
					if (++resolving === PARSING_CONCURRENCY) notifyFull()
					await blocked
					return undefined
				},
				async () => {
					const scan = scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
					await full
					const admittedBeforeCancel = pathsAdmitted
					controller.abort()
					release()
					await scan

					expect(admittedBeforeCancel).toBe(PARSING_CONCURRENCY)
					expect(pathsAdmitted).toBe(PARSING_CONCURRENCY)
					expect(resolveIndexFilePath).toHaveBeenCalledTimes(PARSING_CONCURRENCY)
					expect(mockCacheManager.getAllHashes).not.toHaveBeenCalled()
					expect(mockVectorStore.replaceFilePoints).not.toHaveBeenCalled()
				},
			)
		})

		it("should skip files larger than MAX_FILE_SIZE_BYTES", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])

			// Create large file mock stats
			const largeFileStats = {
				...mockStats,
				size: 2 * 1024 * 1024, // 2MB > 1MB limit
			}
			vi.mocked(stat).mockResolvedValueOnce(largeFileStats)

			const result = await scanner.scanDirectory("/test")
			expect(result.stats.skipped).toBe(1)
			expect(mockCodeParser.parseFile).not.toHaveBeenCalled()
		})

		it("should parse changed files and return empty codeBlocks array", async () => {
			// Create scanner without embedder to test the non-embedding path
			const scannerNoEmbeddings = new DirectoryScanner(
				null as any, // No embedder
				null as any, // No vector store
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
			)

			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "test content",
					start_line: 1,
					end_line: 5,
					identifier: "test",
					type: "function",
					fileHash: "hash",
					segmentHash: "segment-hash",
				},
			]
			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			const result = await scannerNoEmbeddings.scanDirectory("/test")
			expect(result.stats.processed).toBe(1)
		})

		it("should process embeddings for new/changed files", async () => {
			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "test content",
					start_line: 1,
					end_line: 5,
					identifier: "test",
					type: "function",
					fileHash: "hash",
					segmentHash: "segment-hash",
				},
			]
			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			await scanner.scanDirectory("/test")
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalled()
			expect(mockVectorStore.upsertPoints).toHaveBeenCalled()
		})

		it("should delete points for removed files", async () => {
			;(mockCacheManager.getAllHashes as any).mockReturnValue({ "old/file.js": "old-hash" })

			await scanner.scanDirectory("/test")
			expect(mockVectorStore.deletePointsByFilePath).toHaveBeenCalledWith("old/file.js")
			expect(mockCacheManager.deleteHash).toHaveBeenCalledWith("old/file.js")
		})

		it("stops pruning after settling the deletion that was underway when cancelled", async () => {
			const controller = new AbortController()
			mockCacheManager.getAllHashes.mockReturnValue({ "old/first.js": "hash1", "old/second.js": "hash2" })
			mockVectorStore.deletePointsByFilePath.mockImplementationOnce(async () => controller.abort())

			await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			expect(mockVectorStore.deletePointsByFilePath).toHaveBeenCalledExactlyOnceWith("old/first.js")
			expect(mockCacheManager.deleteHash).toHaveBeenCalledExactlyOnceWith("old/first.js")
		})

		it("should filter out files in hidden directories", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			// Mock listFiles to return files including some in hidden directories
			vi.mocked(listFiles).mockResolvedValue([
				[
					"test/file1.js",
					"test/.hidden/file2.js",
					".git/config",
					"src/.next/static/file3.js",
					"normal/file4.js",
				],
				false,
			])

			// Mock parseFile to track which files are actually processed
			const processedFiles: string[] = []
			;(mockCodeParser.parseFile as any).mockImplementation((filePath: string) => {
				processedFiles.push(filePath)
				return []
			})

			await scanner.scanDirectory("/test")

			// Verify that only non-hidden files were processed
			expect(processedFiles).toEqual(["test/file1.js", "normal/file4.js"])
			expect(processedFiles).not.toContain("test/.hidden/file2.js")
			expect(processedFiles).not.toContain(".git/config")
			expect(processedFiles).not.toContain("src/.next/static/file3.js")

			// Verify the stats
			expect(mockCodeParser.parseFile).toHaveBeenCalledTimes(2)
		})

		it("should process markdown files alongside code files", async () => {
			// Create scanner without embedder to test the non-embedding path
			const scannerNoEmbeddings = new DirectoryScanner(
				null as any, // No embedder
				null as any, // No vector store
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
			)

			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/README.md", "test/app.js", "docs/guide.markdown"], false])

			const mockMarkdownBlocks: any[] = [
				{
					file_path: "test/README.md",
					content: "# Introduction\nThis is a comprehensive guide...",
					start_line: 1,
					end_line: 10,
					identifier: "Introduction",
					type: "markdown_header_h1",
					fileHash: "md-hash",
					segmentHash: "md-segment-hash",
				},
			]

			const mockJsBlocks: any[] = [
				{
					file_path: "test/app.js",
					content: "function main() { return 'hello'; }",
					start_line: 1,
					end_line: 3,
					identifier: "main",
					type: "function",
					fileHash: "js-hash",
					segmentHash: "js-segment-hash",
				},
			]

			const mockMarkdownBlocks2: any[] = [
				{
					file_path: "docs/guide.markdown",
					content: "## Getting Started\nFollow these steps...",
					start_line: 1,
					end_line: 8,
					identifier: "Getting Started",
					type: "markdown_header_h2",
					fileHash: "markdown-hash",
					segmentHash: "markdown-segment-hash",
				},
			]

			// Mock parseFile to return different blocks based on file extension
			;(mockCodeParser.parseFile as any).mockImplementation((filePath: string) => {
				if (filePath.endsWith(".md")) {
					return mockMarkdownBlocks
				} else if (filePath.endsWith(".markdown")) {
					return mockMarkdownBlocks2
				} else if (filePath.endsWith(".js")) {
					return mockJsBlocks
				}
				return []
			})

			const result = await scannerNoEmbeddings.scanDirectory("/test")

			// Verify all files were processed
			expect(mockCodeParser.parseFile).toHaveBeenCalledTimes(3)
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("test/README.md", expect.any(Object))
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("test/app.js", expect.any(Object))
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("docs/guide.markdown", expect.any(Object))

			// Verify processing still works without codeBlocks accumulation
			expect(result.stats.processed).toBe(3)
		})

		it("should generate unique point IDs for each block from the same file", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/large-doc.md"], false])

			// Mock multiple blocks from the same file with different segmentHash values
			const mockBlocks: any[] = [
				{
					file_path: "test/large-doc.md",
					content: "# Introduction\nThis is the intro section...",
					start_line: 1,
					end_line: 10,
					identifier: "Introduction",
					type: "markdown_header_h1",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-1",
				},
				{
					file_path: "test/large-doc.md",
					content: "## Getting Started\nHere's how to begin...",
					start_line: 11,
					end_line: 20,
					identifier: "Getting Started",
					type: "markdown_header_h2",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-2",
				},
				{
					file_path: "test/large-doc.md",
					content: "## Advanced Topics\nFor advanced users...",
					start_line: 21,
					end_line: 30,
					identifier: "Advanced Topics",
					type: "markdown_header_h2",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-3",
				},
			]

			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			await scanner.scanDirectory("/test")

			// Verify that upsertPoints was called with unique IDs for each block
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(1)
			const upsertCall = mockVectorStore.upsertPoints.mock.calls[0]
			const points = upsertCall[0]

			// Extract the IDs from the points
			const pointIds = points.map((point: any) => point.id)

			// Verify all IDs are unique
			expect(pointIds).toHaveLength(3)
			expect(new Set(pointIds).size).toBe(3) // All IDs should be unique

			// Verify that each point has the correct payload
			expect(points[0].payload.segmentHash).toBe("unique-segment-hash-1")
			expect(points[1].payload.segmentHash).toBe("unique-segment-hash-2")
			expect(points[2].payload.segmentHash).toBe("unique-segment-hash-3")
		})

		it("keeps a modified file in one logical batch across the segment threshold", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => ({
				embeddings: texts.map(() => [0.1, 0.2, 0.3]),
			}))
			mockCodeParser.parseFile.mockResolvedValue(
				[1, 2, 3].map((line) => ({
					file_path: "test/file1.js",
					content: `block ${line}`,
					start_line: line,
					end_line: line,
					identifier: `block-${line}`,
					type: "function",
					fileHash: "new-hash",
					segmentHash: `segment-${line}`,
				})),
			)
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)

			await thresholdScanner.scanDirectory("/test")

			expect(mockVectorStore.replaceFilePoints).toHaveBeenCalledOnce()
			expect(mockVectorStore.replaceFilePoints).toHaveBeenCalledWith("test/file1.js", expect.any(Array))
			expect(mockEmbedder.createEmbeddings.mock.calls.map(([texts]: [string[]]) => texts.length)).toEqual([2, 1])
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
			expect(mockCacheManager.updateHash).toHaveBeenCalledOnce()
			expect(mockEmbedder.createEmbeddings.mock.invocationCallOrder[1]).toBeLessThan(
				mockVectorStore.replaceFilePoints.mock.invocationCallOrder[0],
			)
			expect(mockVectorStore.upsertPoints.mock.invocationCallOrder[0]).toBeLessThan(
				mockCacheManager.updateHash.mock.invocationCallOrder[0],
			)
		})

		it("reuses validated embeddings when a vector-store write is retried", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
				mockCodeParser.parseFile.mockResolvedValue([
					{
						file_path: "test/file1.js",
						content: "function fixture() {}",
						start_line: 1,
						end_line: 1,
						type: "function",
						identifier: "fixture",
						fileHash: "new-hash",
						segmentHash: "segment",
					},
				])
				mockVectorStore.upsertPoints.mockRejectedValueOnce(new Error("Temporary storage failure"))
				const run = scanner.scanDirectory("/test")
				await vi.runAllTimersAsync()
				await run
				expect(mockEmbedder.createEmbeddings).toHaveBeenCalledOnce()
				expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(2)
				expect(mockVectorStore.upsertPoints.mock.calls[0][0]).toEqual(
					mockVectorStore.upsertPoints.mock.calls[1][0],
				)
				expect(mockCacheManager.updateHash).toHaveBeenCalledOnce()
			} finally {
				vi.useRealTimers()
			}
		})

		it("retries a failed file without rewriting an already committed sibling", async () => {
			vi.useFakeTimers()
			try {
				mockVectorStore.replaceFilePoints
					.mockResolvedValueOnce(undefined)
					.mockRejectedValueOnce(new Error("busy"))
				const onError = vi.fn()
				const run = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				await run

				expect(onError).not.toHaveBeenCalled()
				expect(mockVectorStore.replaceFilePoints.mock.calls.map(([file]: [string]) => file)).toEqual([
					"test/file1.js",
					"test/file2.js",
					"test/file2.js",
				])
				expect(mockCacheManager.updateHash).toHaveBeenCalledTimes(2)
			} finally {
				vi.useRealTimers()
			}
		})

		it("partitions a mixed batch in one pass and reuses the partition on a storage retry", async () => {
			vi.useFakeTimers()
			try {
				const files = Array.from({ length: 20 }, (_, index) => `test/file${index}.ts`)
				const { listFiles } = await import("../../../glob/list-files")
				vi.mocked(listFiles).mockResolvedValue([files, false])
				const chunks = (file: string) => (file === files[0] ? [] : [1, 2, 3].map((line) => `${file}:${line}`))
				mockCodeParser.parseFile.mockImplementation(async (file: string) =>
					chunks(file).map((content, index) => ({
						file_path: file,
						content,
						start_line: index + 1,
						end_line: index + 1,
						segmentHash: content,
					})),
				)
				const createPoint = embeddingInput.createIndexPoint
				let pathReads = 0
				vi.spyOn(embeddingInput, "createIndexPoint").mockImplementation((...args) => {
					const point = createPoint(...args)
					const filePath = point.payload.filePath
					Object.defineProperty(point.payload, "filePath", {
						get: () => {
							pathReads++
							return filePath
						},
					})
					return point
				})
				mockVectorStore.replaceFilePoints.mockRejectedValueOnce(new Error("busy"))

				const run = scanner.scanDirectory("/test")
				await vi.runAllTimersAsync()
				await run

				const totalPoints = files.flatMap(chunks).length
				expect(pathReads).toBeLessThanOrEqual(totalPoints)
				expect(mockVectorStore.replaceFilePoints).toHaveBeenCalledTimes(files.length + 1)
				for (const [file, points] of mockVectorStore.replaceFilePoints.mock.calls) {
					expect(points.map((point: ReturnType<typeof createPoint>) => point.payload.codeChunk)).toEqual(
						chunks(file),
					)
				}
				expect(mockCacheManager.updateHash).toHaveBeenCalledTimes(files.length)
			} finally {
				vi.useRealTimers()
			}
		})

		it("embeds and stores a parsed file while another file is still being parsed", async () => {
			mockEmbedder.embedderInfo.preferredBatchSize = 8
			const streamingScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				60,
			)
			let finishParsing!: () => void
			const parsingBlocked = new Promise<void>((resolve) => {
				finishParsing = resolve
			})
			let firstFileIndexed!: () => void
			const indexed = new Promise<void>((resolve) => {
				firstFileIndexed = resolve
			})
			mockCodeParser.parseFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith("file2.js")) await parsingBlocked
				return [
					{
						file_path: filePath,
						content: "source",
						start_line: 1,
						end_line: 1,
						identifier: "fixture",
						type: "function",
						fileHash: "hash",
						segmentHash: filePath,
					},
				]
			})
			const scan = streamingScanner.scanDirectory("/test", undefined, firstFileIndexed)
			try {
				await indexed
				expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
				expect(mockEmbedder.createEmbeddings).toHaveBeenCalledWith(
					[expect.stringContaining("file1.js")],
					undefined,
					"document",
					undefined,
					undefined,
					undefined,
				)
			} finally {
				finishParsing()
				await scan
			}
			expect(mockCacheManager.updateHash).toHaveBeenCalledTimes(2)
		})

		it("commits file metadata when the block count exactly matches the threshold", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => ({
				embeddings: texts.map(() => [0.1, 0.2, 0.3]),
			}))
			mockCodeParser.parseFile.mockResolvedValue(
				[1, 2].map((line) => ({
					file_path: "test/file1.js",
					content: `block ${line}`,
					start_line: line,
					end_line: line,
					identifier: `block-${line}`,
					type: "function",
					fileHash: "new-hash",
					segmentHash: `segment-${line}`,
				})),
			)
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)

			await thresholdScanner.scanDirectory("/test")

			expect(mockVectorStore.replaceFilePoints).toHaveBeenCalledWith("test/file1.js", expect.any(Array))
			expect(mockCacheManager.updateHash).toHaveBeenCalledOnce()
		})

		it("removes stale vectors before caching a changed file that now parses to zero blocks", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			mockCodeParser.parseFile.mockResolvedValue([])

			await scanner.scanDirectory("/test")

			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledWith(["test/file1.js"])
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).toHaveBeenCalledOnce()
			expect(mockVectorStore.deletePointsByMultipleFilePaths.mock.invocationCallOrder[0]).toBeLessThan(
				mockCacheManager.updateHash.mock.invocationCallOrder[0],
			)
		})

		it("preserves cached vectors when an existing file cannot be read transiently", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCacheManager.getAllHashes.mockReturnValue({ "test/file1.js": "old-hash" })
			vi.mocked(vscode.workspace.fs.readFile).mockRejectedValueOnce(new Error("temporary read failure"))
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			await scanner.scanDirectory("/test", vi.fn())

			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
			consoleErrorSpy.mockRestore()
		})

		it("preserves cached vectors when discovery finds a file whose stat fails transiently", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCacheManager.getAllHashes.mockReturnValue({ "test/file1.js": "old-hash" })
			vi.mocked(stat).mockRejectedValueOnce(new Error("temporary stat failure"))
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				const onError = vi.fn()
				await scanner.scanDirectory("/test", onError)

				expect(onError).toHaveBeenCalledOnce()
				expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
				expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("retains entries absent from a truncated discovery and reports that reconciliation is incomplete", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/discovered.js"], true])
			mockCacheManager.getAllHashes.mockReturnValue({ "test/omitted.js": "old-hash" })
			const onError = vi.fn()

			await scanner.scanDirectory("/test", onError)

			expect(onError).toHaveBeenCalledOnce()
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
		})

		it("surfaces a rejected batch without an unhandled cleanup rejection", async () => {
			vi.useFakeTimers()
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				const { listFiles } = await import("../../../glob/list-files")
				vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
				mockCodeParser.parseFile.mockResolvedValue([
					{
						file_path: "test/file1.js",
						content: "const value = 1",
						start_line: 1,
						end_line: 1,
						identifier: "value",
						type: "variable",
						fileHash: "new-hash",
						segmentHash: "segment-1",
					},
				])
				mockEmbedder.createEmbeddings.mockRejectedValue(new Error("embedding service unavailable"))
				const reportedFailure = new Error("batch failure callback")

				const scanPromise = scanner.scanDirectory("/test", () => {
					throw reportedFailure
				})
				const rejection = expect(scanPromise).rejects.toBe(reportedFailure)

				await vi.runAllTimersAsync()
				await rejection
			} finally {
				consoleErrorSpy.mockRestore()
				vi.useRealTimers()
			}
		})

		it("should stop processing files when signal is aborted", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js", "test/file3.js"], false])

			// Create an already-aborted signal
			const controller = new AbortController()
			controller.abort()

			const result = await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			// No files should have been processed since signal was already aborted
			expect(mockCodeParser.parseFile).not.toHaveBeenCalled()
			expect(result.stats.processed).toBe(0)
		})

		it("should stop processing batches when signal is aborted mid-scan", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js"], false])

			const controller = new AbortController()

			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "function hello() {}",
					start_line: 1,
					end_line: 3,
					identifier: "hello",
					type: "function",
					fileHash: "hash1",
					segmentHash: "seg-hash-1",
				},
			]

			// Abort after first file is parsed
			;(mockCodeParser.parseFile as any).mockImplementation(async () => {
				controller.abort()
				return mockBlocks
			})

			// AbortError should propagate up (the orchestrator handles it in its catch block)
			await expect(
				scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal),
			).rejects.toThrow("Indexing aborted")
		})

		it("should not process deleted files when signal is aborted", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([[], false])

			// Set up cached files that would normally be detected as deleted
			;(mockCacheManager.getAllHashes as any).mockReturnValue({ "old/file.js": "old-hash" })

			// Create an already-aborted signal
			const controller = new AbortController()
			controller.abort()

			await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			// Deleted file cleanup should not have run
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
		})
	})
	it("preserves an existing index when the provider returns too few vectors", async () => {
		vi.useFakeTimers()
		try {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			mockCodeParser.parseFile.mockResolvedValue(
				[1, 2].map((line) => ({
					file_path: "test/file1.js",
					content: "source " + line,
					start_line: line,
					end_line: line,
					identifier: "source",
					type: "function",
					fileHash: "new-hash",
					segmentHash: "segment-" + line,
				})),
			)
			mockEmbedder.createEmbeddings.mockResolvedValue({ embeddings: [[1, 2, 3]] })
			const onError = vi.fn()
			const scanning = scanner.scanDirectory("/test", onError)
			await vi.runAllTimersAsync()
			await scanning
			expect(onError).toHaveBeenCalledOnce()
			expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})
	it("does not multiply a settled provider retry budget at the scanner layer", async () => {
		vi.useFakeTimers()
		try {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCodeParser.parseFile.mockResolvedValue([
				{
					file_path: "test/file1.js",
					content: "source",
					start_line: 1,
					end_line: 1,
					type: "function",
					fileHash: "new-hash",
					segmentHash: "segment",
				},
			])
			mockEmbedder.createEmbeddings.mockRejectedValue(
				new EmbeddingRequestError(new Error("Provider retry budget exhausted")),
			)
			const onError = vi.fn()
			const scanning = scanner.scanDirectory("/test", onError)
			await vi.runAllTimersAsync()
			await scanning
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledOnce()
			expect(onError).toHaveBeenCalledOnce()
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})
	it("counts progress once after all storage writes and hashes settle", async () => {
		vi.useFakeTimers()
		try {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCodeParser.parseFile.mockResolvedValue(
				[1, 2].map((line) => ({
					file_path: "test/file1.js",
					content: "source",
					start_line: line,
					end_line: line,
					type: "function",
					fileHash: "new-hash",
					segmentHash: "segment-" + line,
				})),
			)
			mockVectorStore.upsertPoints
				.mockResolvedValueOnce(undefined)
				.mockRejectedValueOnce(new Error("Temporary storage failure"))
			const progress = vi.fn()
			const chunked = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				1,
			)
			const scanning = chunked.scanDirectory("/test", undefined, progress)
			await vi.runAllTimersAsync()
			await scanning
			expect(progress.mock.calls.reduce((sum, [count]) => sum + count, 0)).toBe(2)
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(2)
		} finally {
			vi.useRealTimers()
		}
	})
	it("settles an in-flight embedding request on cancellation without replacing the index", async () => {
		const { listFiles } = await import("../../../glob/list-files")
		vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
		mockCacheManager.getHash.mockReturnValue("old-hash")
		mockCodeParser.parseFile.mockResolvedValue([
			{
				file_path: "test/file1.js",
				content: "source",
				start_line: 1,
				end_line: 1,
				identifier: "source",
				type: "function",
				fileHash: "new-hash",
				segmentHash: "segment",
			},
		])
		let started!: () => void
		const requestStarted = new Promise<void>((resolve) => {
			started = resolve
		})
		let finish!: (value: { embeddings: number[][] }) => void
		mockEmbedder.createEmbeddings.mockImplementation(() => {
			started()
			return new Promise((resolve) => {
				finish = resolve
			})
		})
		const controller = new AbortController()
		const scanning = scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
		await requestStarted
		controller.abort()
		finish({ embeddings: [[1, 2, 3]] })
		await scanning
		expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
		expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
		expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
	})

	it("finishes only admitted file writes when cancelling a mixed batch of changed files", async () => {
		const batchSize = 3
		const maxInFlightFiles = batchSize * BATCH_PROCESSING_CONCURRENCY
		const files = Array.from({ length: maxInFlightFiles * 4 }, (_, index) => `test/file${index}.ts`)
		const { listFiles } = await import("../../../glob/list-files")
		vi.mocked(listFiles).mockResolvedValue([files, false])
		mockCacheManager.getHash.mockReturnValue("old-hash")
		mockCodeParser.parseFile.mockImplementation(async (filePath: string) =>
			filePath === files[0]
				? [
						{
							file_path: filePath,
							content: "source",
							start_line: 1,
							end_line: 1,
							identifier: "source",
							type: "function",
							fileHash: "new-hash",
							segmentHash: "segment",
						},
					]
				: [],
		)
		let notifyWrite!: () => void
		const writeStarted = new Promise<void>((resolve) => {
			notifyWrite = resolve
		})
		let release!: () => void
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		mockVectorStore.replaceFilePoints.mockImplementationOnce(async () => {
			notifyWrite()
			await blocked
		})
		const scanner = new DirectoryScanner(
			mockEmbedder,
			mockVectorStore,
			mockCodeParser,
			mockCacheManager,
			mockIgnoreInstance,
			batchSize,
		)
		const controller = new AbortController()
		const scanning = scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
		const settled = scanning.catch((error: unknown) => {
			expect(error).toMatchObject({ name: "AbortError" })
		})
		await writeStarted
		const admittedFiles = mockVectorStore.replaceFilePoints.mock.calls.map(([file]: [string]) => file)
		controller.abort()
		release()
		await settled

		expect(mockVectorStore.replaceFilePoints).toHaveBeenCalledTimes(admittedFiles.length)
		expect(mockCacheManager.updateHash.mock.calls.map(([file]: [string]) => file).sort()).toEqual(
			admittedFiles.sort(),
		)
		expect(mockCacheManager.updateHash).toHaveBeenCalledWith(files[0], expect.any(String))
	})
})
