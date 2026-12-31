import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { rgPath } from "@vscode/ripgrep"

import { listFiles, RipgrepError, runRipgrep } from "../ripgrep"
import type { GrepQuery } from "../types"

describe("Instant Grep ripgrep adapter", () => {
	let root: string
	let query: GrepQuery

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "alpha grep "))
		query = { root, binary: rgPath, regex: "word" }
	})

	afterEach(async () => {
		vi.unstubAllEnvs()
		await fs.rm(root, { recursive: true, force: true })
	})

	it("uses the same traversal and ignore rules for inventory and search, without user configuration", async () => {
		await fs.mkdir(path.join(root, ".git"))
		await fs.mkdir(path.join(root, "a"))
		await fs.writeFile(path.join(root, ".config"), "--hidden\n--no-ignore\n")
		vi.stubEnv("RIPGREP_CONFIG_PATH", path.join(root, ".config"))
		await fs.writeFile(path.join(root, ".gitignore"), "skip.ts\n")
		for (const name of ["a/space here.ts", "a.ts", "skip.ts", ".hidden", "-", "--pre"]) {
			await fs.writeFile(path.join(root, name), "--pre word")
		}
		const files = await listFiles(query)
		expect(files).toEqual(["-", "--pre", "a.ts", "a/space here.ts"])
		const search = { ...query, regex: "--pre", literal: true, mode: "files" } as const
		const explicit = await runRipgrep(search, files)
		expect(explicit).toEqual({ hits: files.map((file) => ({ path: file })), truncated: false })
		expect(await runRipgrep(search)).toEqual(explicit)
	})

	it("uses the first match's one-based UTF-16 column and counts occurrences across matching lines", async () => {
		await fs.writeFile(path.join(root, "source.ts"), "before\r\n😀é word word\r\nafter\r\nword")
		const paths = ["source.ts"]
		expect((await runRipgrep(query, paths)).hits).toMatchObject([
			{ line: 1, text: "before", context: true },
			{ line: 2, text: "😀é word word", column: 5, context: false, count: 2 },
			{ line: 3, text: "after", context: true },
			{ line: 4, text: "word", column: 1, context: false, count: 1 },
		])
		expect(await runRipgrep({ ...query, mode: "count" }, paths)).toEqual({
			hits: [{ path: "source.ts", count: 3 }],
			truncated: false,
		})
	})

	it("distinguishes literal, regex and explicit multiline matches", async () => {
		await fs.writeFile(path.join(root, "source.ts"), "x word[0]\ny\nword0\ny\n")
		const search = { ...query, regex: "word[0]\\ny" }
		expect((await runRipgrep(search)).hits).toContainEqual(
			expect.objectContaining({ line: 3, column: 1, text: "word0\ny" }),
		)
		expect((await runRipgrep({ ...search, literal: true })).hits).toEqual([])
		expect(await runRipgrep({ ...query, regex: "word[0]\\x0Ay" })).toEqual(await runRipgrep(search))
		expect((await runRipgrep({ ...query, regex: "word[0]\ny", literal: true })).hits).toContainEqual(
			expect.objectContaining({ line: 1, column: 3, text: "x word[0]\ny" }),
		)
	})

	it.each(["count", "files", "content"] as const)("omits binary matches in %s mode", async (mode) => {
		await fs.writeFile(path.join(root, "binary.dat"), "word\0word\n")
		await fs.writeFile(path.join(root, "text.ts"), "word")
		const search = { ...query, mode }
		const result = await runRipgrep(search, await listFiles(query))
		expect(result).toEqual(await runRipgrep(search))
		expect(result.hits.map((hit) => hit.path)).toEqual(["text.ts"])
	})

	it("bounds broad and very long matches without losing the located symbol", async () => {
		await fs.writeFile(path.join(root, "source.ts"), "x".repeat(900) + "word\n".repeat(400))
		const result = await runRipgrep(query)
		expect(result.truncated).toBe(true)
		expect(result.hits.length).toBeLessThan(400)
		expect(result.hits[0]).toMatchObject({ column: 901, text: expect.stringContaining("word") })
		expect(result.hits[0].text?.length).toBeLessThanOrEqual(602)
	})

	it("reports a partial result instead of buffering an unbounded JSON line or claiming no matches", async () => {
		await fs.writeFile(path.join(root, "minified.js"), "word" + "x".repeat(1_100_000))
		expect(await runRipgrep(query)).toEqual({ hits: [], truncated: true })
	})

	it("reaches the last candidate when the path list exceeds one command line", async () => {
		const longName = "x".repeat(110)
		await fs.writeFile(path.join(root, longName), "absent")
		await fs.writeFile(path.join(root, "last.ts"), "word")
		const paths = [...Array<string>(900).fill(longName), "last.ts"]
		expect(await runRipgrep({ ...query, mode: "files" }, paths)).toEqual({
			hits: [{ path: "last.ts" }],
			truncated: false,
		})
	})

	it("distinguishes no candidates, invalid regex, invalid paths and failed reads", async () => {
		await fs.writeFile(path.join(root, "visible.ts"), "word")
		expect(await runRipgrep(query, [])).toEqual({ hits: [], truncated: false })
		await expect(runRipgrep({ ...query, regex: "[private" }, [])).rejects.toThrow("Invalid Rust regex")
		await expect(runRipgrep(query, ["../other"])).rejects.toThrow(RipgrepError)
		await expect(runRipgrep(query, ["private"])).rejects.toThrow("Ripgrep search failed")
	})

	it("propagates cancellation before spawn and while a search is running", async () => {
		const controller = new AbortController()
		const search = { ...query, signal: controller.signal }
		const running = runRipgrep(search)
		controller.abort()
		await expect(running).rejects.toBe(controller.signal.reason)
		await expect(listFiles(search)).rejects.toBe(controller.signal.reason)
	})
})
