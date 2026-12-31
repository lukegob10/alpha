import { mkdir, mkdtemp, realpath, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { rgPath } from "@vscode/ripgrep"

import { InstantGrep } from ".."
import { runRipgrep } from "../ripgrep"
import type { GrepQuery } from "../types"

describe("Instant Grep search", () => {
	let root: string
	let engine: InstantGrep
	let query: GrepQuery
	const save = (name: string, content: string | Buffer) => writeFile(path.join(root, name), content)

	beforeEach(async () => {
		root = await realpath(await mkdtemp(path.join(tmpdir(), "alpha-grep-")))
		engine = new InstantGrep()
		query = { binary: rgPath, root, regex: "target", mode: "files" }
		await save("a.ts", "target")
		await save("b.ts", "absent")
	})

	afterEach(async () => {
		engine.clear()
		await engine.warm()
		await rm(root, { recursive: true, force: true })
	})

	it("filters files on a different query, refreshes same-size edits, additions, deletes and renames", async () => {
		const stamp = new Date(1000000000000)
		await utimes(path.join(root, "b.ts"), stamp, stamp)
		expect(await engine.search(query)).toMatchObject({ files: 2, candidates: 2, hits: [{ path: "a.ts" }] })
		await engine.warm()
		expect(await engine.search({ ...query, regex: "absent" })).toMatchObject({
			candidates: 1,
			hits: [{ path: "b.ts" }],
		})
		await save("b.ts", "target")
		await utimes(path.join(root, "b.ts"), stamp, stamp)
		await rename(path.join(root, "a.ts"), path.join(root, "c.ts"))
		await save("new.ts", "target")
		expect((await engine.search(query)).hits).toEqual([{ path: "b.ts" }, { path: "c.ts" }, { path: "new.ts" }])
		await engine.warm()
		await rm(path.join(root, "c.ts"))
		await save(".ignore", "new.ts\n")
		expect((await engine.search(query)).hits).toEqual([{ path: "b.ts" }])
	})

	it("applies current policy and glob before a cache fill or a hit", async () => {
		await mkdir(path.join(root, "sub"))
		await save("sub/file.ts", "target")
		await save("extra.js", "target")
		await save(".ignore", "b.ts\n")
		const restricted = { ...query, glob: "*.ts", allow: (file: string) => file !== path.join(root, "a.ts") }
		expect(await engine.search(restricted)).toMatchObject({ files: 1, hits: [{ path: "sub/file.ts" }] })
		await engine.warm()
		expect(await engine.search({ ...query, regex: "missing" })).toMatchObject({ files: 3, candidates: 2 })
		await engine.warm()
		expect((await engine.search({ ...query, glob: "sub/**/*.ts" })).hits).toEqual([{ path: "sub/file.ts" }])
		expect((await engine.search({ ...restricted, allow: () => false })).hits).toEqual([])
		await expect(engine.search({ ...query, glob: "{1..999999}" })).rejects.toThrow("pattern")
	})

	it("checks unfilterable and oversized files with the exact matcher in all modes", async () => {
		await save("wide.md", Buffer.from("\ufefftarget\ntarget", "utf16le"))
		await save("large.txt", "filler\n".repeat(40000) + "target")
		await engine.search(query)
		await engine.warm()
		for (const mode of ["files", "count", "content"] as const) {
			const search = { ...query, mode, regex: "\\btarget\\b" }
			expect(await engine.search(search)).toMatchObject({ ...(await runRipgrep(search)), candidates: 3 })
		}
		await expect(engine.search({ ...query, regex: "missing(", glob: "*.js" })).rejects.toThrow("regex")
	})

	it("honors cancellation and disposal and stops populating on policy changes", async () => {
		const controller = new AbortController()
		controller.abort()
		await expect(engine.search({ ...query, signal: controller.signal })).rejects.toThrow()
		await engine.search({ ...query, canPopulate: () => false })
		await engine.warm()
		expect((await engine.search(query)).candidates).toBe(2)
		engine.clear()
		await engine.warm()
		expect((await engine.search(query)).candidates).toBe(2)
	})

	it("scopes a batch inventory to its root and checks fresh versions and permissions per pattern", async () => {
		const batch = {}
		await engine.search({ ...query, batch })
		await engine.warm()
		await save("b.ts", "target")
		const allowed = (file: string) => file !== path.join(root, "a.ts")
		expect((await engine.search({ ...query, batch, allow: allowed })).hits).toEqual([{ path: "b.ts" }])
		await mkdir(path.join(root, "another"))
		await save("another/c.ts", "target")
		expect((await engine.search({ ...query, batch, root: path.join(root, "another") })).hits).toEqual([
			{ path: "c.ts" },
		])
		expect((await engine.search({ ...query, batch: {} })).hits).toHaveLength(3)
	})
})
