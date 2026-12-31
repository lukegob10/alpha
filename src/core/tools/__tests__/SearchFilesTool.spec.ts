import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { searchFiles } from "../../../services/instant-grep"
import { RipgrepError } from "../../../services/instant-grep/ripgrep"
import { getBinPath } from "../../../services/ripgrep"
import type { Task } from "../../task/Task"
import { searchFilesTool } from "../SearchFilesTool"

vi.mock("../../../services/instant-grep", () => ({ searchFiles: vi.fn() }))
vi.mock("../../../services/ripgrep", async (load) => ({
	...(await load<typeof import("../../../services/ripgrep")>()),
	getBinPath: vi.fn(),
}))

const search = vi.mocked(searchFiles)
const approved = vi.fn(async (_type: string, _message?: string) => true)
const output = vi.fn()
const metadata = vi.fn()
const callbacks = { askApproval: approved, pushToolResult: output, setResultMetadata: metadata, handleError: vi.fn() }
const query = { path: "src", regex: "find(", literal: true, file_pattern: "*.ts" }
const result = {
	files: 3,
	candidates: 1,
	truncated: false,
	hits: [
		{ path: "a.ts", line: 1, context: true, text: "// first" },
		{ path: "a.ts", line: 2, column: 4, text: "🚀 find()" },
	],
}
let temp: string
let cwd: string
let task: Task
const policy = {
	waitForPolicy: vi.fn(async () => {}),
	validateAccess: vi.fn((file: string) => !file.includes("hidden")),
	validateDiscoveredPath: vi.fn((file: string) => !file.includes("hidden")),
	alphaIgnoreContent: undefined as string | undefined,
}

beforeEach(async () => {
	vi.resetAllMocks()
	policy.alphaIgnoreContent = undefined
	vi.mocked(getBinPath).mockResolvedValue("rg")
	search.mockResolvedValue(result)
	temp = await mkdtemp(path.join(tmpdir(), "alpha-search-"))
	cwd = path.join(temp, "project")
	await mkdir(path.join(cwd, "src"), { recursive: true })
	await writeFile(path.join(cwd, "src", "a.ts"), "// first\n🚀 find()")
	task = { cwd, alphaIgnoreController: policy } as unknown as Task
})

afterEach(async () => rm(temp, { recursive: true, force: true }))

it("approves one scoped read and returns workspace locations usable by navigate_code", async () => {
	await searchFilesTool.execute(query, task, callbacks)
	expect(approved).toHaveBeenCalledOnce()
	expect(JSON.parse(approved.mock.calls[0][1]!)).toMatchObject({
		tool: "searchFiles",
		path: "src",
		regex: "find(",
		filePattern: "*.ts",
		outputMode: "content",
		literal: true,
		isOutsideWorkspace: false,
	})
	expect(search).toHaveBeenCalledWith(
		expect.objectContaining({
			regex: "find(",
			glob: "*.ts",
			mode: "content",
			literal: true,
			allow: undefined,
		}),
	)
	expect(output).toHaveBeenCalledExactlyOnceWith("src/a.ts-1- // first\nsrc/a.ts:2:4: 🚀 find()")
	expect(metadata).toHaveBeenCalledWith({ status: "success", truncated: false })
})

it("keeps independent query results when a sibling regex fails and never exposes raw errors", async () => {
	search
		.mockResolvedValueOnce({ ...result, hits: [{ path: "a.ts" }] })
		.mockRejectedValueOnce(new RipgrepError("Invalid Rust regex"))
		.mockRejectedValueOnce(new Error("secret from stderr"))
		.mockResolvedValueOnce({ ...result, hits: [{ path: "a.ts", count: 5 }] })
	await searchFilesTool.execute(
		{
			queries: [
				{ ...query, output_mode: "files" },
				{ path: ".", regex: "[" },
				{ path: ".", regex: "x" },
				{ ...query, output_mode: "count" },
			],
		},
		task,
		callbacks,
	)
	expect(approved).toHaveBeenCalledOnce()
	expect(JSON.parse(approved.mock.calls[0][1]!).batchSearches).toHaveLength(4)
	expect(output).toHaveBeenCalledOnce()
	const text = output.mock.calls[0][0]
	expect(text).toContain("[1] src/a.ts")
	expect(text).toContain("Invalid Rust regex")
	expect(text).not.toContain("secret from stderr")
	expect(text).toContain("[4] src/a.ts:5")
	expect(metadata).toHaveBeenCalledWith({ status: "error", truncated: false })
})

it("rejects malformed native calls without consulting the workspace", async () => {
	await searchFilesTool.execute({ queries: Array(9).fill(query) }, task, callbacks)
	expect(metadata).toHaveBeenCalledWith({
		status: "error",
		failure: expect.objectContaining({ reason: "invalid_arguments" }),
	})
	expect(approved).not.toHaveBeenCalled()
	expect(search).not.toHaveBeenCalled()
})

it("reports missing ripgrep as an error, distinct from a successful empty lookup", async () => {
	vi.mocked(getBinPath).mockResolvedValueOnce(undefined)
	await searchFilesTool.execute(query, task, callbacks)
	expect(search).not.toHaveBeenCalled()
	expect(metadata).toHaveBeenCalledWith({ status: "error" })
	search.mockResolvedValueOnce({ ...result, hits: [] })
	await searchFilesTool.execute(query, task, callbacks)
	expect(metadata).toHaveBeenLastCalledWith({ status: "success", truncated: false })
	expect(output.mock.calls[1][0]).toBeTruthy()
})

it("does not search after denied or cancelled approval", async () => {
	approved.mockResolvedValueOnce(false)
	await searchFilesTool.execute(query, task, callbacks)
	const controller = new AbortController()
	approved.mockImplementationOnce(async () => {
		controller.abort()
		return true
	})
	await expect(
		searchFilesTool.execute(query, task, { ...callbacks, signal: controller.signal }),
	).rejects.toMatchObject({ name: "AbortError" })
	expect(getBinPath).not.toHaveBeenCalled()
	expect(search).not.toHaveBeenCalled()
	expect(output).not.toHaveBeenCalled()
})

it("stops a batch when cancelled during a search", async () => {
	const controller = new AbortController()
	search.mockImplementationOnce(async ({ signal }) => {
		expect(signal).toBe(controller.signal)
		controller.abort()
		throw new Error("cancelled")
	})
	await expect(
		searchFilesTool.execute({ queries: [query, query] }, task, { ...callbacks, signal: controller.signal }),
	).rejects.toMatchObject({ name: "AbortError" })
	expect(search).toHaveBeenCalledOnce()
	expect(output).not.toHaveBeenCalled()
})

it("rechecks directory identity after approval and rejects links outside the root", async () => {
	await symlink(temp, path.join(cwd, "link"), "junction")
	await mkdir(path.join(cwd, ".hidden"))
	await searchFilesTool.execute({ ...query, path: ".hidden" }, task, callbacks)
	await searchFilesTool.execute({ ...query, path: "link" }, task, callbacks)
	await searchFilesTool.execute({ ...query, path: ".." }, task, callbacks)
	expect(approved).not.toHaveBeenCalled()
	approved.mockImplementationOnce(async () => {
		await rm(path.join(cwd, "allowed"), { recursive: true })
		await symlink(temp, path.join(cwd, "allowed"), "junction")
		return true
	})
	await mkdir(path.join(cwd, "allowed"))
	await searchFilesTool.execute({ ...query, path: "allowed" }, task, callbacks)
	expect(approved).toHaveBeenCalledOnce()
	expect(search).not.toHaveBeenCalled()
	expect(metadata).toHaveBeenLastCalledWith(expect.objectContaining({ status: "denied" }))
})

it("accepts a workspace opened through a junction without exposing the canonical path", async () => {
	const alias = path.join(temp, "alias")
	await symlink(cwd, alias, "junction")
	Object.assign(task, { cwd: alias })
	await searchFilesTool.execute({ ...query, path: path.join(alias, "src") }, task, callbacks)
	expect(output.mock.calls[0][0]).toContain("src/a.ts:2:4")
	expect(output.mock.calls[0][0]).not.toContain(temp)
})

it("uses workspace-relative ignore checks before search and denies stale or inaccessible hits", async () => {
	policy.alphaIgnoreContent = "hidden.ts"
	await writeFile(path.join(cwd, "src", "hidden.ts"), "sensitive")
	search.mockImplementationOnce(async ({ root, allow }) => {
		expect(allow?.(path.join(root, "a.ts"))).toBe(true)
		expect(allow?.(path.join(root, "hidden.ts"))).toBe(false)
		expect(allow?.(path.join(root, "..", "outside.ts"))).toBe(false)
		return { ...result, hits: [{ path: "hidden.ts", text: "sensitive" }] }
	})
	await searchFilesTool.execute(query, task, callbacks)
	expect(policy.validateDiscoveredPath).toHaveBeenCalledWith(path.join("src", "hidden.ts"))
	expect(metadata).toHaveBeenCalledWith({ status: "denied" })
	expect(output.mock.calls[0][0]).not.toContain("sensitive")
})

it("requires fresh approval if an ignore policy is relaxed while awaiting approval", async () => {
	policy.alphaIgnoreContent = "*.ts"
	approved.mockImplementationOnce(async () => {
		policy.alphaIgnoreContent = undefined
		return true
	})
	await searchFilesTool.execute(query, task, callbacks)
	expect(metadata).toHaveBeenCalledWith({ status: "denied" })
	expect(search).not.toHaveBeenCalled()
})

it("suppresses results when ignore policy changes during execution", async () => {
	search.mockImplementationOnce(async () => {
		policy.alphaIgnoreContent = "*.ts"
		return result
	})
	await searchFilesTool.execute(query, task, callbacks)
	expect(metadata).toHaveBeenCalledWith({ status: "denied" })
	expect(output.mock.calls[0][0]).not.toContain("find()")
})

it("budgets broad searches independently and reports truncation", async () => {
	search.mockResolvedValueOnce({ ...result, hits: Array(30).fill(result.hits[1]) })
	await searchFilesTool.execute({ queries: [query, query] }, task, {
		...callbacks,
		getRemainingOutputChars: () => 200,
	})
	const text = output.mock.calls[0][0]
	expect(text.length).toBeLessThanOrEqual(200)
	expect(text).toContain("[2] src/a.ts")
	expect(text.isWellFormed()).toBe(true)
	expect(metadata).toHaveBeenCalledWith({ status: "success", truncated: true })
})

it("prioritizes exact match locations over neighboring context under a tight output cap", async () => {
	await searchFilesTool.execute(query, task, { ...callbacks, getRemainingOutputChars: () => 30 })
	expect(output).toHaveBeenCalledExactlyOnceWith("src/a.ts:2:4: 🚀 find()")
})
