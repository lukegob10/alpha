import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { rgPath } from "@vscode/ripgrep"

import { literalFiles } from "../literal"
import { RipgrepError, runRipgrep } from "../ripgrep"
import type { GrepQuery } from "../types"

describe("Instant Grep bounded literal verification", () => {
	let root: string
	let query: GrepQuery
	beforeEach(async () => {
		root = await realpath(await mkdtemp(path.join(tmpdir(), "alpha literal ")))
		query = { binary: rgPath, root, mode: "files", regex: "needle" }
	})

	afterEach(async () => rm(root, { recursive: true, force: true }))

	it("agrees with rg on identifiers, literal metacharacters, Unicode, empty files and order across batches", async () => {
		const files = ["z", "y", "x", "w", "v", "u", "a", "b"]
		for (const [index, file] of files.entries()) {
			await writeFile(path.join(root, file), index % 2 ? "" : "😀needle[0]\r\nneedle")
		}
		for (const search of [
			query,
			{ ...query, literal: true, regex: "😀needle[0]" },
			{ ...query, regex: "NEEDLE" },
		]) {
			expect(await literalFiles(search, files)).toEqual(await runRipgrep(search, files))
		}
	})

	it("defers other modes, regex operators and ambiguous encodings to the exact matcher", async () => {
		for (const regex of ["foo.bar", "a|b", "^foo", "ab\\d", "😀", "foo\nbar"]) {
			expect(await literalFiles({ ...query, regex }, ["x"])).toBeUndefined()
		}
		expect(await literalFiles({ ...query, mode: "content" }, ["x"])).toBeUndefined()
		expect(await literalFiles({ ...query, mode: "count" }, ["x"])).toBeUndefined()
		for (const content of ["\uFEFFneedle", "needle\0", Buffer.from("\uFEFFneedle", "utf16le"), Buffer.of(0xff)]) {
			await writeFile(path.join(root, "x"), content)
			expect(await literalFiles(query, ["x"])).toBeUndefined()
		}
	})

	it("caps the number of candidates, individual reads and cumulative bytes", async () => {
		expect(await literalFiles(query, Array<string>(65).fill("x"))).toBeUndefined()
		await writeFile(path.join(root, "x"), Buffer.alloc(2 * 1024 * 1024 + 1, 97))
		expect(await literalFiles(query, ["x"])).toBeUndefined()
		await writeFile(path.join(root, "x"), Buffer.alloc(2 * 1024 * 1024, 97))
		expect(await literalFiles(query, Array<string>(5).fill("x"))).toBeUndefined()
	})

	it("rejects invalid paths, policy denials and cancellation", async () => {
		await writeFile(path.join(root, "x"), "needle")
		await expect(literalFiles(query, ["../other"])).rejects.toThrow(RipgrepError)
		await expect(literalFiles({ ...query, allow: () => false }, ["x"])).rejects.toThrow(RipgrepError)
		const controller = new AbortController()
		const pending = literalFiles({ ...query, signal: controller.signal }, ["x"])
		controller.abort()
		await expect(pending).rejects.toBe(controller.signal.reason)
	})
})
