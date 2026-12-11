import * as fs from "fs"
import * as path from "path"
import { EventEmitter } from "node:events"
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

import { OutputInterceptor } from "../OutputInterceptor"
import { TerminalOutputPreviewSize } from "@alpha-code/types"

// Mock filesystem operations
vi.mock("fs", () => ({
	default: {
		existsSync: vi.fn(),
		mkdirSync: vi.fn(),
		createWriteStream: vi.fn(),
		promises: {
			mkdir: vi.fn().mockResolvedValue(undefined),
			readdir: vi.fn(),
			unlink: vi.fn(),
		},
	},
	existsSync: vi.fn(),
	mkdirSync: vi.fn(),
	createWriteStream: vi.fn(),
	promises: {
		mkdir: vi.fn().mockResolvedValue(undefined),
		readdir: vi.fn(),
		unlink: vi.fn(),
	},
}))

class WriteStreamFixture extends EventEmitter {
	writableNeedDrain = false
	writableFinished = false
	destroyed = false
	closed = false
	write = vi.fn((_chunk: string) => true)
	end = vi.fn((callback?: () => void) => {
		this.writableFinished = true
		this.emit("finish")
		callback?.()
		this.closed = true
		this.emit("close")
		return this
	})
	destroy = vi.fn((error?: Error) => {
		this.destroyed = true
		queueMicrotask(() => {
			if (error) this.emit("error", error)
			this.closed = true
			this.emit("close")
		})
		return this
	})
}

describe("OutputInterceptor", () => {
	let mockWriteStream: WriteStreamFixture
	let storageDir: string

	beforeEach(() => {
		vi.clearAllMocks()

		storageDir = path.normalize("/tmp/test-storage")

		mockWriteStream = new WriteStreamFixture()

		vi.mocked(fs.existsSync).mockReturnValue(true)
		vi.mocked(fs.createWriteStream).mockReturnValue(mockWriteStream as unknown as fs.WriteStream)
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	// GREEN-only controls for the new sink-lifetime query. The fixture uses the
	// same separate finish/close facts that finalize already waits for.
	describe("Actual sink closure", () => {
		it("reports no sink while output remains in memory", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo small",
				storageDir,
				previewSize: "small",
			})
			expect(interceptor.isOutputClosed()).toBe(true)
			interceptor.write("small output")
			expect(interceptor.isOutputClosed()).toBe(true)
			expect(fs.createWriteStream).not.toHaveBeenCalled()
			await interceptor.finalize()
			expect(interceptor.isOutputClosed()).toBe(true)
		})

		it("requires the spilled sink close fact even after destroy and finish", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo large",
				storageDir,
				previewSize: "small",
			})
			interceptor.write("x".repeat(6000))
			expect(interceptor.hasSpilledToDisk()).toBe(true)
			expect(interceptor.isOutputClosed()).toBe(false)
			mockWriteStream.destroyed = true
			expect(interceptor.isOutputClosed()).toBe(false)
			mockWriteStream.writableFinished = true
			mockWriteStream.emit("finish")
			expect(interceptor.isOutputClosed()).toBe(false)
			mockWriteStream.closed = true
			mockWriteStream.emit("close")
			expect(interceptor.isOutputClosed()).toBe(true)
			await interceptor.finalize()
			expect(interceptor.isOutputClosed()).toBe(true)
		})
	})

	describe("Buffering behavior", () => {
		it("does not retain empty writes or create an artifact", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})
			for (let index = 0; index < 10_000; index++) interceptor.write("")
			expect((interceptor as unknown as { pendingChunks: string[] }).pendingChunks).toHaveLength(0)
			expect(fs.createWriteStream).not.toHaveBeenCalled()
			expect(await interceptor.finalize()).toMatchObject({ preview: "", totalBytes: 0, artifactPath: null })
		})

		it("should keep small output in memory without spilling to disk", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small", // 5KB
			})

			const smallOutput = "Hello World\n"
			interceptor.write(smallOutput)

			expect(interceptor.hasSpilledToDisk()).toBe(false)
			expect(fs.createWriteStream).not.toHaveBeenCalled()

			const result = await interceptor.finalize()
			expect(result.preview).toBe(smallOutput)
			expect(result.truncated).toBe(false)
			expect(result.artifactPath).toBe(null)
			expect(result.totalBytes).toBe(Buffer.byteLength(smallOutput, "utf8"))
		})

		it("should spill to disk when output exceeds threshold", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small", // 5KB = 5120 bytes
			})

			// Write enough data to exceed 5KB threshold
			const chunk = "x".repeat(2 * 1024) // 2KB chunk
			interceptor.write(chunk) // 2KB - should stay in memory
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			interceptor.write(chunk) // 4KB - should stay in memory
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			interceptor.write(chunk) // 6KB - should trigger spill
			expect(interceptor.hasSpilledToDisk()).toBe(true)
			expect(fs.createWriteStream).toHaveBeenCalledWith(path.join(storageDir, "cmd-12345.txt"))
			expect(mockWriteStream.write).toHaveBeenCalled()
		})

		it("should truncate preview after spilling to disk using head/tail split", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small", // 5KB
			})

			// Write data that exceeds threshold
			const chunk = "x".repeat(6000)
			interceptor.write(chunk)

			expect(interceptor.hasSpilledToDisk()).toBe(true)

			const result = await interceptor.finalize()
			expect(result.truncated).toBe(true)
			expect(result.artifactPath).toBe(path.join(storageDir, "cmd-12345.txt"))
			// Preview is head (1024) + omission indicator + tail (1024)
			// The omission indicator adds some extra bytes
			expect(result.preview).toContain("[...")
			expect(result.preview).toContain("bytes omitted...]")
		})

		it("should write subsequent chunks directly to disk after spilling", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			const largeChunk = "x".repeat(6000)
			interceptor.write(largeChunk)
			expect(interceptor.hasSpilledToDisk()).toBe(true)

			// Clear mock to track next write
			mockWriteStream.write.mockClear()

			// Write another chunk - should go directly to disk
			const nextChunk = "y".repeat(1000)
			interceptor.write(nextChunk)

			expect(mockWriteStream.write).toHaveBeenCalledWith(nextChunk)
		})
	})

	describe("Threshold settings", () => {
		it("should handle small (5KB) threshold correctly", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Write exactly 5KB
			interceptor.write("x".repeat(5 * 1024))
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			// Write more to exceed 5KB
			interceptor.write("x")
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})

		it("should handle medium (10KB) threshold correctly", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "medium",
			})

			// Write exactly 10KB
			interceptor.write("x".repeat(10 * 1024))
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			// Write more to exceed 10KB
			interceptor.write("x")
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})

		it("should handle large (20KB) threshold correctly", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "large",
			})

			// Write exactly 20KB
			interceptor.write("x".repeat(20 * 1024))
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			// Write more to exceed 20KB
			interceptor.write("x")
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})
	})

	describe("Artifact creation", () => {
		it("should create directory if it doesn't exist", () => {
			vi.mocked(fs.existsSync).mockReturnValue(false)

			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			interceptor.write("x".repeat(6000))

			expect(fs.mkdirSync).toHaveBeenCalledWith(storageDir, { recursive: true })
		})

		it("should create artifact file with correct naming pattern", () => {
			const executionId = "1706119234567"
			const interceptor = new OutputInterceptor({
				executionId,
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			interceptor.write("x".repeat(6000))

			expect(fs.createWriteStream).toHaveBeenCalledWith(path.join(storageDir, `cmd-${executionId}.txt`))
		})

		it("should write head and tail buffers to artifact when spilling", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120 bytes, so head=2560, tail=2560
			})

			const fullOutput = "x".repeat(10000)
			interceptor.write(fullOutput)

			// The write stream should receive the head buffer content first
			// (spillToDisk writes head + tail that existed at spill time)
			expect(mockWriteStream.write).toHaveBeenCalled()
			// Verify that we're writing to disk
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})

		it("should get artifact path from getArtifactPath() method", () => {
			const executionId = "12345"
			const interceptor = new OutputInterceptor({
				executionId,
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			const expectedPath = path.join(storageDir, `cmd-${executionId}.txt`)
			expect(interceptor.getArtifactPath()).toBe(expectedPath)
		})
	})

	describe("finalize() method", () => {
		it("waits for the owned finish and close events before advertising an artifact", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})
			interceptor.write("x".repeat(6000))
			mockWriteStream.end.mockImplementation(() => mockWriteStream)
			let finished = false
			const result = interceptor.finalize().then((value) => {
				finished = true
				return value
			})
			expect(mockWriteStream.end).toHaveBeenCalledOnce()
			expect(finished).toBe(false)
			expect(mockWriteStream.listenerCount("finish")).toBe(1)
			mockWriteStream.writableFinished = true
			mockWriteStream.emit("finish")
			expect(finished).toBe(false)
			mockWriteStream.closed = true
			mockWriteStream.emit("close")
			expect(await result).toMatchObject({
				truncated: true,
				artifactPath: path.join(storageDir, "cmd-12345.txt"),
			})
			expect(mockWriteStream.listenerCount("finish")).toBe(0)
			expect(mockWriteStream.listenerCount("close")).toBe(0)
		})

		it("preserves an artifact stream error observed before finalization", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})
			interceptor.write("x".repeat(6000))
			const failure = new Error("artifact write failed")
			mockWriteStream.emit("error", failure)
			await expect(interceptor.finalize()).rejects.toBe(failure)
			expect(() => interceptor.write("later output")).toThrow(failure)
			expect(mockWriteStream.end).not.toHaveBeenCalled()
		})

		it("cancels a blocked write and removes temporary drain/close listeners", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})
			const entered = new Promise<void>((resolve) => {
				mockWriteStream.write.mockImplementation(() => {
					mockWriteStream.writableNeedDrain = true
					resolve()
					return false
				})
			})
			const controller = new AbortController()
			mockWriteStream.destroy.mockImplementation(() => {
				mockWriteStream.destroyed = true
				return mockWriteStream
			})
			const waiting = interceptor.writeWithBackpressure("x".repeat(6000), controller.signal)
			await entered
			expect(mockWriteStream.listenerCount("drain")).toBe(1)
			const failure = new Error("write cancelled")
			controller.abort(failure)
			await expect(waiting).rejects.toBe(failure)
			expect(mockWriteStream.destroy).toHaveBeenCalledWith(failure)
			expect(mockWriteStream.listenerCount("drain")).toBe(0)
			expect(mockWriteStream.listenerCount("close")).toBe(0)
			let finalized = false
			const close = interceptor.finalize().then(
				() => {
					throw new Error("Interrupted output must not advertise a complete artifact")
				},
				(error: unknown) => {
					finalized = true
					return error
				},
			)
			expect(finalized).toBe(false)
			expect(mockWriteStream.listenerCount("close")).toBe(1)
			mockWriteStream.closed = true
			mockWriteStream.emit("close")
			expect(await close).toMatchObject({ name: "OutputArchiveInterruptedError", cause: failure })
			expect(mockWriteStream.listenerCount("close")).toBe(0)
		})

		it("should return preview output for small commands", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo hello",
				storageDir,
				previewSize: "small",
			})

			const output = "Hello World\n"
			interceptor.write(output)

			const result = await interceptor.finalize()

			expect(result.preview).toBe(output)
			expect(result.totalBytes).toBe(Buffer.byteLength(output, "utf8"))
			expect(result.artifactPath).toBe(null)
			expect(result.truncated).toBe(false)
		})

		it("should return PersistedCommandOutput for large commands with head/tail preview", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			const largeOutput = "x".repeat(10000)
			interceptor.write(largeOutput)

			const result = await interceptor.finalize()

			expect(result.truncated).toBe(true)
			expect(result.artifactPath).toBe(path.join(storageDir, "cmd-12345.txt"))
			expect(result.totalBytes).toBe(Buffer.byteLength(largeOutput, "utf8"))
			// Preview should contain head + omission indicator + tail
			expect(result.preview).toContain("[...")
			expect(result.preview).toContain("bytes omitted...]")
		})

		it("should close write stream when finalizing", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			interceptor.write("x".repeat(6000))
			await interceptor.finalize()

			expect(mockWriteStream.end).toHaveBeenCalled()
		})

		it("should include correct metadata (artifactId, size, truncated flag)", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Must exceed 5KB = 5120 bytes to trigger truncation
			const output = "x".repeat(6000)
			interceptor.write(output)

			const result = await interceptor.finalize()

			expect(result).toHaveProperty("preview")
			expect(result).toHaveProperty("totalBytes", 6000)
			expect(result).toHaveProperty("artifactPath")
			expect(result).toHaveProperty("truncated", true)
			expect(result.artifactPath).toMatch(/cmd-12345\.txt$/)
		})
	})

	describe("Cleanup methods", () => {
		it("keeps referenced numeric and UUID artifacts while removing only validated unreferenced filenames", async () => {
			const retainedId = "f5a8b79e-1f3a-4d2c-a3df-9a7d6b8e2c10"
			const removedId = "714aeb9b-744b-4fd9-862b-17a20e9fb785"
			const files = [
				"cmd-123.txt",
				"cmd-456.txt",
				`cmd-${retainedId}.txt`,
				`cmd-${removedId}.txt`,
				"cmd-unrecognized.txt",
				"cmd-123.txt:stream",
				"cmd-456.txt\n",
				"cmd-456.txt\r",
				`cmd-${removedId}.txt\r\n`,
				"../cmd-789.txt",
				"other-file.txt",
			]
			vi.mocked(fs.promises.readdir).mockResolvedValue(files as never)
			vi.mocked(fs.promises.unlink).mockResolvedValue(undefined)

			await OutputInterceptor.cleanupByIds(storageDir, new Set(["123", retainedId]))

			expect(vi.mocked(fs.promises.unlink).mock.calls.map(([file]) => file)).toEqual([
				path.join(storageDir, "cmd-456.txt"),
				path.join(storageDir, `cmd-${removedId}.txt`),
			])
		})

		it("limits selective removal to candidates captured before a rewind", async () => {
			vi.mocked(fs.promises.readdir).mockResolvedValue(["cmd-123.txt", "cmd-456.txt", "cmd-789.txt"] as never)
			vi.mocked(fs.promises.unlink).mockResolvedValue(undefined)

			await OutputInterceptor.cleanupByIds(storageDir, new Set(["123"]), new Set(["123", "456"]))

			expect(fs.promises.unlink).toHaveBeenCalledExactlyOnceWith(path.join(storageDir, "cmd-456.txt"))
		})

		it("limits full cleanup to recognized artifact filenames", async () => {
			const artifact = "cmd-f5a8b79e-1f3a-4d2c-a3df-9a7d6b8e2c10.txt"
			vi.mocked(fs.promises.readdir).mockResolvedValue([
				artifact,
				"cmd-123.txt",
				"cmd-not-an-artifact.txt",
				"cmd-123.txt.bak",
				"cmd-123.txt\n",
				`${artifact}\r`,
				"cmd-123.txt/../other.txt",
				"other-file.txt",
			] as never)
			vi.mocked(fs.promises.unlink).mockResolvedValue(undefined)

			await OutputInterceptor.cleanup(storageDir)

			expect(vi.mocked(fs.promises.unlink).mock.calls.map(([file]) => file)).toEqual([
				path.join(storageDir, artifact),
				path.join(storageDir, "cmd-123.txt"),
			])
		})

		it("should clean up all artifacts in directory", async () => {
			const mockFiles = ["cmd-12345.txt", "cmd-67890.txt", "other-file.txt", "cmd-11111.txt"]
			vi.mocked(fs.promises.readdir).mockResolvedValue(mockFiles as any)
			vi.mocked(fs.promises.unlink).mockResolvedValue(undefined)

			await OutputInterceptor.cleanup(storageDir)

			expect(fs.promises.readdir).toHaveBeenCalledWith(storageDir)
			expect(fs.promises.unlink).toHaveBeenCalledTimes(3)
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-12345.txt"))
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-67890.txt"))
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-11111.txt"))
			expect(fs.promises.unlink).not.toHaveBeenCalledWith(path.join(storageDir, "other-file.txt"))
		})

		it("should handle cleanup when directory doesn't exist", async () => {
			vi.mocked(fs.promises.readdir).mockRejectedValue(new Error("ENOENT"))

			// Should not throw
			await expect(OutputInterceptor.cleanup(storageDir)).resolves.toBeUndefined()
		})

		it("should clean up specific artifacts by executionIds", async () => {
			const mockFiles = ["cmd-12345.txt", "cmd-67890.txt", "cmd-11111.txt"]
			vi.mocked(fs.promises.readdir).mockResolvedValue(mockFiles as any)
			vi.mocked(fs.promises.unlink).mockResolvedValue(undefined)

			// Keep 12345 and 67890, delete 11111
			const keepIds = new Set(["12345", "67890"])
			await OutputInterceptor.cleanupByIds(storageDir, keepIds)

			expect(fs.promises.unlink).toHaveBeenCalledTimes(1)
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-11111.txt"))
			expect(fs.promises.unlink).not.toHaveBeenCalledWith(path.join(storageDir, "cmd-12345.txt"))
			expect(fs.promises.unlink).not.toHaveBeenCalledWith(path.join(storageDir, "cmd-67890.txt"))
		})

		it("should handle unlink errors gracefully", async () => {
			const mockFiles = ["cmd-12345.txt", "cmd-67890.txt"]
			vi.mocked(fs.promises.readdir).mockResolvedValue(mockFiles as any)
			vi.mocked(fs.promises.unlink).mockRejectedValue(new Error("Permission denied"))

			// Should not throw even if unlink fails
			await expect(OutputInterceptor.cleanup(storageDir)).resolves.toBeUndefined()
		})
	})

	describe("getBufferForUI() method", () => {
		it("should return current buffer for UI updates", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			const output = "Hello World"
			interceptor.write(output)

			expect(interceptor.getBufferForUI()).toBe(output)
		})

		it("should return head + tail buffer after spilling to disk", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			// Trigger spill
			const largeOutput = "x".repeat(10000)
			interceptor.write(largeOutput)

			const buffer = interceptor.getBufferForUI()
			// Buffer for UI is head + tail (no omission indicator for smooth streaming)
			expect(Buffer.byteLength(buffer, "utf8")).toBeLessThanOrEqual(5120)
		})
	})

	describe("Head/Tail split behavior", () => {
		it("returns all unarchived output when a character spans the preview midpoint", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})
			const head = "x".repeat(2559)
			const tail = "🚀" + "y".repeat(2557)
			await interceptor.writeWithBackpressure(head)
			await interceptor.writeWithBackpressure(tail)

			expect(await interceptor.finalize()).toEqual({
				totalBytes: 5120,
				preview: head + tail,
				artifactPath: null,
				truncated: false,
			})
			expect(interceptor.getBufferForUI()).toBe(head + tail)
		})

		it("should preserve first 50% and last 50% of output", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			// Create identifiable head and tail content
			const headContent = "HEAD".repeat(750) // 3000 bytes
			const middleContent = "M".repeat(6000) // 6000 bytes (will be omitted)
			const tailContent = "TAIL".repeat(750) // 3000 bytes

			interceptor.write(headContent)
			interceptor.write(middleContent)
			interceptor.write(tailContent)

			const result = await interceptor.finalize()

			// Should start with HEAD content (first 2560 bytes of head budget)
			expect(result.preview.startsWith("HEAD")).toBe(true)
			// Should end with TAIL content (last 2560 bytes)
			expect(result.preview.endsWith("TAIL")).toBe(true)
			// Should have omission indicator
			expect(result.preview).toContain("[...")
			expect(result.preview).toContain("bytes omitted...]")
		})

		it("should not add omission indicator when output fits in budget", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB
			})

			const smallOutput = "Hello World\n"
			interceptor.write(smallOutput)

			const result = await interceptor.finalize()

			// No omission indicator for small output
			expect(result.preview).toBe(smallOutput)
			expect(result.preview).not.toContain("[...")
		})

		it("should handle output that exactly fills head budget", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560
			})

			// Write exactly 2560 bytes (head budget)
			const exactHeadContent = "x".repeat(2560)
			interceptor.write(exactHeadContent)

			const result = await interceptor.finalize()

			// Should fit entirely in head, no truncation
			expect(result.preview).toBe(exactHeadContent)
			expect(result.truncated).toBe(false)
		})

		it("should split single large chunk across head and tail", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			// Write a single chunk larger than preview budget
			// First 2560 chars go to head, last 2560 chars go to tail
			const content = "A".repeat(2560) + "B".repeat(4000) + "C".repeat(2560)
			interceptor.write(content)

			const result = await interceptor.finalize()

			// Head should have A's
			expect(result.preview.startsWith("A")).toBe(true)
			// Tail should have C's
			expect(result.preview.endsWith("C")).toBe(true)
			// Should have omission indicator
			expect(result.preview).toContain("[...")
		})
	})
})
