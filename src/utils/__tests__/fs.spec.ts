import fs from "fs/promises"
import path from "path"

import { createDirectoriesForFile } from "../fs"

vi.mock("fs/promises", () => ({
	default: {
		access: vi.fn(),
		mkdir: vi.fn(),
	},
}))

describe("createDirectoriesForFile", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(fs.mkdir).mockResolvedValue(undefined)
	})

	it("rejects an inaccessible filesystem root without repeatedly probing the same path", async () => {
		const root = path.parse(process.cwd()).root
		vi.mocked(fs.access).mockRejectedValue(new Error("root unavailable"))

		await expect(createDirectoriesForFile(path.join(root, "missing", "file.txt"))).rejects.toThrow(
			"filesystem root is unavailable",
		)
		expect(fs.access).toHaveBeenCalledTimes(2)
		expect(fs.mkdir).not.toHaveBeenCalled()
	})

	it("creates and reports only missing parent directories in ancestor order", async () => {
		const base = path.join(path.parse(process.cwd()).root, "workspace")
		const first = path.join(base, "first")
		const second = path.join(first, "second")
		vi.mocked(fs.access).mockImplementation(async (candidate) => {
			if (candidate !== base) throw new Error("missing directory")
		})

		await expect(createDirectoriesForFile(path.join(second, "file.txt"))).resolves.toEqual([first, second])
		expect(vi.mocked(fs.mkdir).mock.calls).toEqual([[first], [second]])
	})

	it("does not create a parent when cancellation arrives during the existence check", async () => {
		const controller = new AbortController()
		const base = path.join(path.parse(process.cwd()).root, "workspace")
		const first = path.join(base, "first")
		vi.mocked(fs.access).mockImplementation(async (candidate) => {
			if (candidate === first) {
				controller.abort()
				throw new Error("missing directory")
			}
		})

		await expect(
			createDirectoriesForFile(path.join(first, "file.txt"), () => controller.signal.throwIfAborted()),
		).rejects.toBe(controller.signal.reason)
		expect(fs.mkdir).not.toHaveBeenCalled()
	})

	it("stops dispatching nested parent creation after an in-flight mkdir", async () => {
		const controller = new AbortController()
		const cancellation = new Error("directory creation cancelled")
		const base = path.join(path.parse(process.cwd()).root, "workspace")
		const first = path.join(base, "first")
		const second = path.join(first, "second")
		vi.mocked(fs.access).mockImplementation(async (candidate) => {
			if (candidate !== base) throw new Error("missing directory")
		})
		vi.mocked(fs.mkdir).mockImplementationOnce(async () => {
			controller.abort(cancellation)
			return undefined
		})

		await expect(
			createDirectoriesForFile(path.join(second, "file.txt"), () => controller.signal.throwIfAborted()),
		).rejects.toBe(cancellation)
		expect(vi.mocked(fs.mkdir).mock.calls).toEqual([[first]])
	})
})
