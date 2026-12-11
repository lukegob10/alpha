import { spawn, type ChildProcess } from "child_process"
import { EventEmitter } from "events"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { setTimeout as delay } from "timers/promises"

import { WorktreeIncludeService } from "../worktree-include.js"

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("child_process")>()),
	spawn: vi.fn(),
}))
vi.mock("fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("fs/promises")>()),
	stat: vi.fn(),
}))
vi.mock("timers/promises", () => ({ setTimeout: vi.fn() }))

function barrier() {
	let resolve!: () => void
	const promise = new Promise<void>((release) => (resolve = release))
	return { promise, resolve }
}

it("bounds copy progress reads and stops the interim scan before measuring the final size", async () => {
	const actualFs = await vi.importActual<typeof fs>("fs/promises")
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "worktree-progress-"))
	const source = path.join(root, "source")
	const target = path.join(root, "target")
	const dependencies = path.join(source, "dependencies")
	const child = new EventEmitter()
	let copy: Promise<string[]> | undefined
	let simulatedCopy: Promise<void> | undefined
	let staged: string | undefined
	const tick = barrier()
	const pollStarted = barrier()
	const pollStopped = barrier()
	const statStarted = barrier()
	const releaseStats = barrier()
	const filesRead: string[] = []
	try {
		await fs.mkdir(path.join(dependencies, "nested"), { recursive: true })
		await fs.mkdir(target)
		await fs.writeFile(path.join(source, ".worktreeinclude"), "dependencies\n")
		await fs.writeFile(path.join(source, ".gitignore"), "dependencies\n")
		let bytesCopied = 0
		const fileCount = 49
		for (let index = 0; index < fileCount; index++) {
			const directory = index === fileCount - 1 ? path.join(dependencies, "nested") : dependencies
			const file = path.join(directory, `file-${index}`)
			await fs.writeFile(file, "dependency")
			const { blksize, size } = await actualFs.stat(file)
			bytesCopied += blksize > 0 ? blksize * Math.ceil(size / blksize) : size
		}

		vi.mocked(spawn).mockImplementation((_program, args) => {
			staged = args?.at(process.platform === "win32" ? 1 : -1)
			if (!staged) throw new Error("Missing staged destination")
			simulatedCopy = fs.cp(dependencies, staged, { recursive: true })
			return child as ChildProcess
		})
		vi.mocked(delay).mockImplementation((_ms, _value, options) => {
			const signal = options?.signal
			if (!signal) throw new Error("Expected a cancellable progress timer")
			signal.addEventListener("abort", () => pollStopped.resolve(), { once: true })
			pollStarted.resolve()
			return tick.promise
		})
		vi.mocked(fs.stat).mockImplementation(async (file, options) => {
			if (staged && typeof file === "string" && file.startsWith(staged + path.sep)) {
				filesRead.push(file)
				statStarted.resolve()
				await releaseStats.promise
			}
			return actualFs.stat(file, options)
		})

		const onProgress = vi.fn()
		copy = new WorktreeIncludeService().copyWorktreeIncludeFiles(source, target, onProgress)
		await pollStarted.promise
		await simulatedCopy
		tick.resolve()
		await statStarted.promise
		const admitted = filesRead.length
		expect(admitted).toBeLessThanOrEqual(8)

		child.emit("close", 0)
		await pollStopped.promise
		releaseStats.resolve()

		await expect(copy).resolves.toEqual(["dependencies"])
		expect(filesRead).toHaveLength(admitted + fileCount)
		expect(onProgress.mock.calls).toEqual([
			[{ bytesCopied: 0, itemName: "dependencies" }],
			[{ bytesCopied, itemName: "dependencies" }],
		])
	} finally {
		child.emit("close", 0)
		tick.resolve()
		releaseStats.resolve()
		await simulatedCopy?.catch(() => undefined)
		await copy?.catch(() => undefined)
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("preserves a populated destination created while the native directory copy is running", async () => {
	const actualFs = await vi.importActual<typeof fs>("fs/promises")
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "worktree-late-destination-"))
	const source = path.join(root, "source")
	const target = path.join(root, "target")
	const destination = path.join(target, "dependencies")
	const child = new EventEmitter()
	const started = barrier()
	let copy: Promise<string[]> | undefined
	let staged: string | undefined
	try {
		await fs.mkdir(path.join(source, "dependencies"), { recursive: true })
		await fs.mkdir(target)
		await fs.writeFile(path.join(source, ".worktreeinclude"), "dependencies\n")
		await fs.writeFile(path.join(source, ".gitignore"), "dependencies\n")
		vi.mocked(fs.stat).mockImplementation(actualFs.stat)
		vi.mocked(spawn).mockImplementation((_program, args) => {
			staged = args?.at(process.platform === "win32" ? 1 : -1)
			started.resolve()
			return child as ChildProcess
		})
		copy = new WorktreeIncludeService().copyWorktreeIncludeFiles(source, target, undefined, undefined, {
			requireComplete: true,
		})
		await started.promise
		if (!staged) throw new Error("Missing staged destination")
		await fs.mkdir(staged)
		await fs.writeFile(path.join(staged, "config.txt"), "include source")
		await fs.mkdir(destination)
		await fs.writeFile(path.join(destination, "config.txt"), "new destination")
		child.emit("close", 0)

		await expect(copy).rejects.toThrow('Failed to copy .worktreeinclude item "dependencies"')
		expect(await fs.readFile(path.join(destination, "config.txt"), "utf8")).toBe("new destination")
		expect(await fs.readdir(target)).toEqual(["dependencies"])
	} finally {
		child.emit("close", 0)
		await copy?.catch(() => undefined)
		await fs.rm(root, { recursive: true, force: true })
	}
})
