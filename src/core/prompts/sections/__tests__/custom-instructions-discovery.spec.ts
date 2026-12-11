import fs from "fs/promises"
import os from "os"
import path from "path"

vi.mock("../../../../services/search/file-search", () => ({ executeRipgrep: vi.fn() }))
vi.mock("os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("os")>()
	const homedir = vi.fn(actual.homedir)
	return { ...actual, homedir, default: { ...actual, homedir } }
})

import { executeRipgrep } from "../../../../services/search/file-search"
import {
	addCustomInstructionParts,
	addCustomInstructions,
	loadApplicableAgentInstructionSources,
	loadRuleFiles,
} from "../custom-instructions"

describe("custom instruction assembly discovery", () => {
	let fixture: string
	let cwd: string
	let home: string

	async function write(relative: string, content: string) {
		const target = path.join(fixture, relative)
		await fs.mkdir(path.dirname(target), { recursive: true })
		await fs.writeFile(target, content)
	}

	const assemble = (enableSubfolderRules = true, useAgentRules = true) =>
		addCustomInstructions("mode guidance", "global guidance", cwd, "code", {
			settings: { enableSubfolderRules, useAgentRules, todoListEnabled: true, newTaskRequireTodos: false },
		})

	beforeEach(async () => {
		fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "alpha-instruction-discovery-")))
		cwd = path.join(fixture, "workspace")
		home = path.join(fixture, "home")
		await fs.mkdir(cwd, { recursive: true })
		await fs.mkdir(home, { recursive: true })
		vi.mocked(os.homedir).mockReturnValue(home)
		vi.mocked(executeRipgrep).mockReset()
		vi.mocked(executeRipgrep).mockResolvedValue([
			{ path: "z/.alpha/rules/rule.md", type: "file" },
			{ path: "a/.alpha/rules/rule.md", type: "file" },
		])
		for (const [directory, label] of [
			["home", "global"],
			["workspace", "project"],
			["workspace/a", "a"],
			["workspace/z", "z"],
		]) {
			await write(`${directory}/.alpha/rules-code/rule.md`, `${label} mode`)
			await write(`${directory}/.alpha/rules/rule.md`, `${label} generic`)
		}
		await write("workspace/AGENTS.md", "root agent")
		await write("workspace/AGENTS.local.md", "root personal")
		await write("workspace/a/AGENT.md", "a agent")
		await write("workspace/z/AGENTS.local.md", "z personal")
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(fixture, { recursive: true, force: true })
	})

	function normalized(text: string) {
		return text.replaceAll("\\", "/")
	}

	it("preserves the complete ordered prompt while discovering once per assembly", async () => {
		const prompt = await assemble()
		expect(normalized(prompt)).toMatchSnapshot()
		expect(executeRipgrep).toHaveBeenCalledTimes(1)
	})

	it("performs fresh discovery and reads on the next assembly", async () => {
		const first = await assemble()
		await write("workspace/a/AGENT.md", "updated a agent")
		await write("workspace/new/AGENTS.md", "new agent")
		vi.mocked(executeRipgrep).mockResolvedValue([{ path: "new/.alpha/rules/rule.md", type: "file" }])
		const second = await assemble()
		expect(first).toContain("a agent")
		expect(second).toContain("new agent")
		expect(second).not.toContain("a agent")
		await write("workspace/new/AGENTS.md", "updated new agent")
		expect(await assemble()).toContain("updated new agent")
		expect(executeRipgrep).toHaveBeenCalledTimes(3)
	})

	it("shares one project budget with personal and optional descendant instructions in both assembly paths", async () => {
		const rootText = "R".repeat(32 * 1_024 - 12)
		await write("workspace/AGENTS.md", rootText)
		await write("workspace/AGENTS.local.md", "LLLL")
		await write("workspace/a/AGENT.md", "😀".repeat(10_000))
		await write("workspace/z/AGENTS.local.md", "must not bypass the budget")
		const sources = await loadApplicableAgentInstructionSources(cwd, true)
		expect(sources.map(({ text }) => text)).toEqual([rootText, "LLLL", "😀😀"])
		expect(sources.reduce((total, source) => total + Buffer.byteLength(source.text, "utf8"), 0)).toBe(32 * 1_024)

		const parts = await addCustomInstructionParts("", "", cwd, "code", {
			settings: {
				enableSubfolderRules: true,
				useAgentRules: true,
				todoListEnabled: false,
				newTaskRequireTodos: false,
			},
		})
		const agentRules = parts.find(({ origin }) => origin === "agent-rules")!.content
		expect(agentRules).toContain(rootText)
		expect(agentRules).toContain("LLLL")
		expect(agentRules.match(/😀/gu)).toHaveLength(2)
		expect(agentRules).not.toContain("must not bypass the budget")
	})

	it("does no recursive discovery when disabled", async () => {
		expect(normalized(await assemble(false))).toMatchSnapshot()
		expect(executeRipgrep).not.toHaveBeenCalled()
	})

	it("loads ancestor Alpha rules when a nested folder is opened, even with subfolder and agent rules disabled", async () => {
		await write("workspace/.git", "repository marker")
		await write("workspace/a/nested/.alpha/rules/rule.md", "nested generic")
		await write(".alpha/rules/rule.md", "outside the repository")
		cwd = path.join(cwd, "a", "nested")

		const prompt = await assemble(false, false)

		expect(prompt.match(/^\w+ generic$/gm)).toEqual([
			"global generic",
			"project generic",
			"a generic",
			"nested generic",
		])
		expect(prompt.match(/^\w+ mode$/gm)).toEqual(["global mode", "project mode", "a mode"])
		expect(prompt).not.toContain("outside the repository")
		expect(prompt).not.toContain("z generic")
		expect(prompt).not.toContain("root agent")
		expect(executeRipgrep).not.toHaveBeenCalled()
	})

	it("ignores ancestor Alpha rule directories linked outside the project", async () => {
		await write("workspace/.git", "repository marker")
		await write("outside/rules/rule.md", "outside the repository")
		const link = path.join(cwd, "a", "nested", ".alpha")
		await fs.mkdir(path.dirname(link))
		await fs.symlink(path.join(fixture, "outside"), link, process.platform === "win32" ? "junction" : "dir")
		cwd = path.join(path.dirname(link), "opened")
		await fs.mkdir(cwd)

		const prompt = await assemble(false, false)

		expect(prompt).toContain("project generic")
		expect(prompt).not.toContain("outside the repository")
	})

	it("retains root rules after discovery failure and retries discovery on the next assembly", async () => {
		vi.mocked(executeRipgrep).mockRejectedValueOnce(new Error("Discovery unavailable"))
		const first = await assemble()
		expect(first).toContain("root agent")
		expect(first).toContain("project generic")
		expect(first).not.toContain("a agent")
		expect(await assemble()).toContain("a agent")
		expect(executeRipgrep).toHaveBeenCalledTimes(2)
	})

	it("omits absent rule sources and disabled agent rules", async () => {
		for (const directory of [home, cwd, path.join(cwd, "a"), path.join(cwd, "z")]) {
			await fs.rm(path.join(directory, ".alpha"), { recursive: true })
		}
		expect(normalized(await assemble(true, false))).toMatchSnapshot()
		expect(executeRipgrep).toHaveBeenCalledTimes(1)
	})

	it("uses supplied agent sources while retaining ordinary rule discovery", async () => {
		const prompt = await addCustomInstructions("", "", cwd, "code", {
			settings: {
				enableSubfolderRules: true,
				useAgentRules: true,
				todoListEnabled: true,
				newTaskRequireTodos: false,
			},
			agentInstructionSources: [{ kind: "agents", ref: path.join(cwd, "AGENTS.md"), text: "frozen agent" }],
		})
		expect(prompt).toContain("frozen agent")
		expect(prompt).not.toContain("root agent")
		expect(executeRipgrep).toHaveBeenCalledTimes(1)
	})

	it("keeps standalone generic-rule calls fresh", async () => {
		expect(await loadRuleFiles(cwd, true)).toContain("project generic")
		await write("workspace/.alpha/rules/rule.md", "changed generic")
		expect(await loadRuleFiles(cwd, true)).toContain("changed generic")
		expect(executeRipgrep).toHaveBeenCalledTimes(2)
	})

	it("orders duplicate rule filenames by their original paths regardless of enumeration order", async () => {
		await write("workspace/.alpha/rules/a/rule.md", "first nested rule")
		await write("workspace/.alpha/rules/b/rule.md", "second nested rule")
		const rulesDirectory = path.join(cwd, ".alpha", "rules")
		const original = fs.readdir.bind(fs)
		vi.spyOn(fs, "readdir").mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
			const entries = await original(...args)
			if (String(args[0]) === rulesDirectory) {
				entries.sort((a, b) => b.parentPath.localeCompare(a.parentPath))
			}
			return entries
		})

		const prompt = await loadRuleFiles(cwd)
		expect(prompt.match(/^.*nested rule$/gm)).toEqual(["first nested rule", "second nested rule"])
	})

	it("bounds file I/O across mode and generic rule directories while preserving their order", async () => {
		const names = Array.from({ length: 32 }, (_, index) => `fixture-rule-${String(index).padStart(2, "0")}`)
		const reverseNames = [...names].reverse()
		for (const rules of ["rules", "rules-code"]) {
			for (const name of reverseNames) {
				await write(`workspace/.alpha/${rules}/nested/${name}.md`, `${rules} ${name}`)
			}
		}

		const isRule = (filePath: unknown) => /^fixture-rule-\d+\.md$/.test(path.basename(String(filePath)))
		let active = 0
		let peak = 0
		async function track<T>(operation: () => Promise<T>): Promise<T> {
			active++
			peak = Math.max(peak, active)
			try {
				// Let all operations admitted in this turn start before settling any of them.
				await new Promise<void>((resolve) => setImmediate(resolve))
				return await operation()
			} finally {
				active--
			}
		}
		const stat = fs.stat.bind(fs)
		const readFile = fs.readFile.bind(fs)
		vi.spyOn(fs, "stat").mockImplementation((...args: Parameters<typeof fs.stat>) =>
			isRule(args[0]) ? track(() => stat(...args)) : stat(...args),
		)
		vi.spyOn(fs, "readFile").mockImplementation((...args: Parameters<typeof fs.readFile>) =>
			isRule(args[0]) ? track(() => readFile(...args)) : readFile(...args),
		)

		const prompt = await assemble(false, false)

		expect(peak).toBeGreaterThan(0)
		expect(peak).toBeLessThanOrEqual(16)
		expect(prompt.match(/^rules(?:-code)? fixture-rule-\d+$/gm)).toEqual([
			...names.map((name) => `rules-code ${name}`),
			...names.map((name) => `rules ${name}`),
		])
	})

	it("shares discovery without requiring a mode or live agent sources", async () => {
		const prompt = await addCustomInstructions("", "", cwd, "", {
			settings: {
				enableSubfolderRules: true,
				useAgentRules: true,
				todoListEnabled: true,
				newTaskRequireTodos: false,
			},
			agentInstructionSources: [],
		})
		expect(prompt).toContain("a generic")
		expect(prompt).not.toContain("a mode")
		expect(prompt).not.toContain("root agent")
		expect(executeRipgrep).toHaveBeenCalledTimes(1)
	})
})
