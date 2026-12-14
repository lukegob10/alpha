import * as path from "path"
import matter from "gray-matter"
import * as vscode from "vscode"

// Use vi.hoisted to ensure mocks are available during hoisting
const {
	mockStat,
	mockReadFile,
	mockReaddir,
	mockHomedir,
	mockDirectoryExists,
	mockFileExists,
	mockRealpath,
	mockMkdir,
	mockWriteFile,
	mockRm,
	mockRename,
	mockRmdir,
	mockCreateFileSystemWatcher,
	mockWatchers,
	mockProjectInstructionDirectories,
	mockUpdateSkillModesInDocument,
} = vi.hoisted(() => {
	const watchers: Array<{
		onDidChange: import("vitest").Mock
		onDidCreate: import("vitest").Mock
		onDidDelete: import("vitest").Mock
		dispose: import("vitest").Mock
	}> = []

	return {
		mockStat: vi.fn(),
		mockReadFile: vi.fn(),
		mockReaddir: vi.fn(),
		mockHomedir: vi.fn(),
		mockDirectoryExists: vi.fn(),
		mockFileExists: vi.fn(),
		mockRealpath: vi.fn(),
		mockMkdir: vi.fn(),
		mockWriteFile: vi.fn(),
		mockRm: vi.fn(),
		mockRename: vi.fn(),
		mockRmdir: vi.fn(),
		mockProjectInstructionDirectories: vi.fn(),
		mockUpdateSkillModesInDocument: vi.fn(),
		mockWatchers: watchers,
		mockCreateFileSystemWatcher: vi.fn(() => {
			const watcher = {
				onDidChange: vi.fn(),
				onDidCreate: vi.fn(),
				onDidDelete: vi.fn(),
				dispose: vi.fn(),
			}
			watchers.push(watcher)
			return watcher
		}),
	}
})

// Platform-agnostic test paths
// Use forward slashes for consistency, then normalize with path.normalize
const HOME_DIR = process.platform === "win32" ? "C:\\Users\\testuser" : "/home/user"
const PROJECT_DIR = process.platform === "win32" ? "C:\\test\\project" : "/test/project"
const SHARED_DIR = process.platform === "win32" ? "C:\\shared\\skills" : "/shared/skills"

// Helper to create platform-appropriate paths
const p = (...segments: string[]) => path.join(...segments)

// Mock fs/promises module
vi.mock("fs/promises", () => ({
	default: {
		stat: mockStat,
		readFile: mockReadFile,
		readdir: mockReaddir,
		realpath: mockRealpath,
		mkdir: mockMkdir,
		writeFile: mockWriteFile,
		rm: mockRm,
		rename: mockRename,
		rmdir: mockRmdir,
	},
	stat: mockStat,
	readFile: mockReadFile,
	readdir: mockReaddir,
	realpath: mockRealpath,
	mkdir: mockMkdir,
	writeFile: mockWriteFile,
	rm: mockRm,
	rename: mockRename,
	rmdir: mockRmdir,
}))

// Mock os module
vi.mock("os", () => ({
	homedir: mockHomedir,
}))

// Mock vscode
vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: mockCreateFileSystemWatcher,
	},
	RelativePattern: vi.fn(),
}))

// Document transactions have real-file/version coverage in SkillsManager.mutation.spec.ts.
vi.mock("../skillMutation", async (original) => ({
	...(await original<typeof import("../skillMutation")>()),
	updateSkillModesInDocument: mockUpdateSkillModesInDocument,
}))

// @alpha-code/types imports provider defaults as value exports; keep this unit test independent
// of optional provider package resolution.
vi.mock("ai-sdk-provider-poe/code", () => ({
	POE_DEFAULT_BASE_URL: "https://api.poe.com/v1",
	poeDefaultModelId: "poe-default-model",
	getPoeDefaultModelInfo: vi.fn(() => ({})),
}))

// Global alpha directory - computed once
const GLOBAL_ALPHA_DIR = p(HOME_DIR, ".alpha")
const GLOBAL_AGENTS_DIR = p(HOME_DIR, ".agents")

// Mock config helpers
vi.mock("../../config-paths", () => ({
	getGlobalAgentsDirectory: () => GLOBAL_AGENTS_DIR,
	getProjectAgentsDirectoryForCwd: (cwd: string) => p(cwd, ".agents"),
	getProjectInstructionDirectoriesForCwd: mockProjectInstructionDirectories,
	directoryExists: mockDirectoryExists,
	fileExists: mockFileExists,
}))

// Mock i18n
vi.mock("../../../i18n", () => ({
	t: (key: string, params?: Record<string, any>) => {
		const translations: Record<string, string> = {
			"skills:errors.name_length": `Skill name must be 1-${params?.maxLength} characters (got ${params?.length})`,
			"skills:errors.name_format":
				"Skill name must be lowercase letters/numbers/hyphens only (no leading/trailing hyphen, no consecutive hyphens)",
			"skills:errors.description_length": `Skill description must be 1-1024 characters (got ${params?.length})`,
			"skills:errors.no_workspace": "Cannot create project skill: no workspace folder is open",
			"skills:errors.already_exists": `Skill "${params?.name}" already exists at ${params?.path}`,
			"skills:errors.not_found": `Skill "${params?.name}" not found in ${params?.source}${params?.modeInfo}`,
		}
		return translations[key] || key
	},
}))

import { SkillsManager } from "../SkillsManager"
import type { AlphaProvider } from "../../../core/webview/AlphaProvider"
import { getSkillsSection } from "../../../core/prompts/sections/skills"

describe("SkillsManager", () => {
	let skillsManager: SkillsManager
	let mockProvider: Partial<AlphaProvider>

	it("retains the captured instruction byte budget for child instruction snapshots", async () => {
		const discovery = { projectRootMarkers: [".git"], projectDocMaxBytes: 64_000 }
		const manager = new SkillsManager(mockProvider as AlphaProvider, PROJECT_DIR, {
			projectInstructionDiscovery: discovery,
		})
		discovery.projectDocMaxBytes = 1
		expect(manager.getProjectInstructionDiscoveryOptions().projectDocMaxBytes).toBe(64_000)
		expect(Object.isFrozen(manager.getProjectInstructionDiscoveryOptions())).toBe(true)
		await manager.dispose()
	})

	// Pre-computed paths for tests
	const globalSkillsDir = p(GLOBAL_ALPHA_DIR, "skills")
	const globalSkillsCodeDir = p(GLOBAL_ALPHA_DIR, "skills-code")
	const globalSkillsArchitectDir = p(GLOBAL_ALPHA_DIR, "skills-architect")
	const projectAlphaDir = p(PROJECT_DIR, ".alpha")
	const projectSkillsDir = p(projectAlphaDir, "skills")
	// .agents directory paths
	const globalAgentsSkillsDir = p(GLOBAL_AGENTS_DIR, "skills")
	const globalAgentsSkillsCodeDir = p(GLOBAL_AGENTS_DIR, "skills-code")
	const projectAgentsDir = p(PROJECT_DIR, ".agents")
	const projectAgentsSkillsDir = p(projectAgentsDir, "skills")

	beforeEach(() => {
		vi.clearAllMocks()
		mockWatchers.length = 0
		mockHomedir.mockReturnValue(HOME_DIR)
		mockProjectInstructionDirectories.mockImplementation(async (cwd: string) => ({ root: cwd, directories: [cwd] }))

		// Create mock provider
		mockProvider = {
			cwd: PROJECT_DIR,
			postMessageToWebview: vi.fn(),
			customModesManager: {
				getCustomModes: vi.fn().mockResolvedValue([]),
			} as any,
		}

		skillsManager = new SkillsManager(mockProvider as AlphaProvider)
	})

	afterEach(async () => {
		await skillsManager.dispose()
	})

	describe("discovery publication", () => {
		function prepareDiscovery() {
			mockDirectoryExists.mockImplementation(async (candidate: string) => candidate === globalSkillsDir)
			mockRealpath.mockImplementation(async (candidate: string) => candidate)
			mockReaddir.mockResolvedValue(["test-skill"])
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockResolvedValue(true)
		}
		const skillText = (description: string) =>
			`---\nname: test-skill\ndescription: ${description}\n---\nInstructions`

		it.each(["directory", "metadata"] as const)(
			"preserves the last catalog after an incomplete %s read",
			async (read) => {
				prepareDiscovery()
				mockDirectoryExists.mockImplementation(
					async (dir: string) => dir === globalSkillsDir || dir === projectSkillsDir,
				)
				mockReadFile.mockImplementation(async (file: string) =>
					skillText(file.startsWith(projectSkillsDir) ? "Project override" : "Global skill"),
				)
				await skillsManager.discoverSkills()
				const previous = skillsManager.getSkillsMetadata()
				const failure = Object.assign(new Error("Could not read skills"), {
					code: read === "directory" ? "EACCES" : "EIO",
				})
				if (read === "directory") {
					mockReaddir.mockImplementation(async (dir: string) => {
						if (dir === projectSkillsDir) throw failure
						return ["test-skill"]
					})
				} else {
					mockReadFile.mockImplementation(async (file: string) => {
						if (file.startsWith(projectSkillsDir)) throw failure
						return skillText("Global skill")
					})
				}

				await expect(skillsManager.refreshSkills()).rejects.toBe(failure)
				expect(skillsManager.getSkillsMetadata()).toEqual(previous)
				await expect(skillsManager.getSkillContent("test-skill", "code")).rejects.toThrow(
					"skills:errors.catalog_unavailable",
				)
				await expect(skillsManager.getExplicitSkillContent("test-skill", "code")).rejects.toThrow(
					"skills:errors.catalog_unavailable",
				)
				await expect(skillsManager.deleteSkill("test-skill", "global")).rejects.toThrow(
					"skills:errors.catalog_unavailable",
				)
				await expect(skillsManager.moveSkill("test-skill", "global", undefined, "code")).rejects.toThrow(
					"skills:errors.catalog_unavailable",
				)
				await expect(skillsManager.updateSkillModes("test-skill", "global", ["code"])).rejects.toThrow(
					"skills:errors.catalog_unavailable",
				)
				expect(mockRm).not.toHaveBeenCalled()
				expect(mockRename).not.toHaveBeenCalled()
				expect(mockUpdateSkillModesInDocument).not.toHaveBeenCalled()

				// A genuine deletion is a complete scan and makes the surviving global skill selectable again.
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === projectSkillsDir) throw Object.assign(new Error("Deleted"), { code: "ENOENT" })
					return ["test-skill"]
				})
				await skillsManager.refreshSkills()
				await expect(skillsManager.getSkillContent("test-skill", "code")).resolves.toMatchObject({
					source: "global",
				})
			},
		)

		it("keeps the last complete catalog available while a refresh is reading", async () => {
			prepareDiscovery()
			mockReadFile.mockResolvedValue(skillText("Published"))
			await skillsManager.discoverSkills()
			let release!: (value: string) => void
			let reading!: () => void
			const started = new Promise<void>((resolve) => {
				reading = resolve
			})
			mockReadFile.mockImplementation(() => {
				reading()
				return new Promise<string>((resolve) => {
					release = resolve
				})
			})
			const refreshing = skillsManager.discoverSkills()
			await started
			expect(skillsManager.getSkillsForMode("code").map(({ description }) => description)).toEqual(["Published"])
			await expect(skillsManager.deleteSkill("test-skill", "global")).rejects.toThrow(
				"skills:errors.catalog_unavailable",
			)
			expect(mockRm).not.toHaveBeenCalled()
			release(skillText("Refreshed"))
			await refreshing
			expect(skillsManager.getSkillsForMode("code").map(({ description }) => description)).toEqual(["Refreshed"])
		})

		it("does not republish an older discovery after a newer refresh completes", async () => {
			prepareDiscovery()
			let release!: (value: string) => void
			let reading!: () => void
			const started = new Promise<void>((resolve) => {
				reading = resolve
			})
			mockReadFile
				.mockImplementationOnce(() => {
					reading()
					return new Promise<string>((resolve) => {
						release = resolve
					})
				})
				.mockResolvedValue(skillText("Newer"))
			const older = skillsManager.discoverSkills()
			await started
			await skillsManager.discoverSkills()
			release(skillText("Older"))
			await older
			expect(skillsManager.getSkillsForMode("code").map(({ description }) => description)).toEqual(["Newer"])
		})

		it("does not resurrect the catalog when disposal interrupts discovery", async () => {
			prepareDiscovery()
			let release!: (value: string) => void
			let reading!: () => void
			const started = new Promise<void>((resolve) => {
				reading = resolve
			})
			mockReadFile.mockImplementation(() => {
				reading()
				return new Promise<string>((resolve) => {
					release = resolve
				})
			})
			const discovering = skillsManager.discoverSkills()
			await started
			await skillsManager.dispose()
			release(skillText("Disposed"))
			await discovering
			expect(skillsManager.getAllSkills()).toEqual([])
		})
	})

	describe("built-in skills", () => {
		const extensionDir = p(SHARED_DIR, "installed-extension")
		const builtinSkillsDir = p(extensionDir, "assets", "skills")
		const builtinPath = p(builtinSkillsDir, "rich-documents", "SKILL.md")
		let disabled: string[]
		let files: Map<string, string>

		const addSkill = (directory: string, name = "rich-documents", mode?: string) => {
			files.set(
				p(directory, name, "SKILL.md"),
				`---\nname: ${name}\ndescription: Documents from ${directory}\n${mode ? `modeSlugs: [${mode}]\n` : ""}---\nInstructions from ${directory}`,
			)
		}

		beforeEach(() => {
			disabled = []
			files = new Map()
			Object.defineProperty(mockProvider, "contextProxy", {
				configurable: true,
				value: {
					extensionUri: { fsPath: extensionDir },
					getValue: vi.fn((key: string) => (key === "disabledBuiltinSkills" ? disabled : undefined)),
				} as unknown as AlphaProvider["contextProxy"],
			})
			mockDirectoryExists.mockImplementation(async (directory: string) =>
				[...files.keys()].some((file) => path.dirname(path.dirname(file)) === directory),
			)
			mockFileExists.mockImplementation(async (file: string) => files.has(file))
			mockRealpath.mockImplementation(async (directory: string) => directory)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockReaddir.mockImplementation(async (directory: string) =>
				[...files.keys()]
					.filter((file) => path.dirname(path.dirname(file)) === directory)
					.map((file) => path.basename(path.dirname(file))),
			)
			mockReadFile.mockImplementation(async (file: string) => {
				const content = files.get(file)
				if (content === undefined) throw Object.assign(new Error("File not found"), { code: "ENOENT" })
				return content
			})
			addSkill(builtinSkillsDir)
		})

		it("discovers installed assets without copying defaults or eagerly reading linked resources", async () => {
			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillsForMode("code")).toEqual([
				expect.objectContaining({ name: "rich-documents", source: "builtin", path: builtinPath }),
			])
			expect(mockReadFile.mock.calls.map(([file]) => file)).toEqual([builtinPath])
			expect(mockMkdir).not.toHaveBeenCalled()
			expect(mockWriteFile).not.toHaveBeenCalled()
		})

		it.each(["debug", "mermaid-design"])("discovers %s and loads its instructions on demand", async (name) => {
			const actualFs = await vi.importActual<typeof import("fs/promises")>("fs/promises")
			const packaged = await actualFs.readFile(p(__dirname, "../../../assets/skills", name, "SKILL.md"), "utf8")
			const skillPath = p(builtinSkillsDir, name, "SKILL.md")
			files.set(skillPath, packaged)
			await skillsManager.discoverSkills()

			for (const mode of ["code", "architect"]) {
				const skill = await skillsManager.getSkillContent(name, mode)
				expect(skill).toMatchObject({ name, source: "builtin", path: skillPath })
				if (!skill) throw new Error(`Packaged ${name} skill was not discovered`)
				expect(skill.description.length).toBeGreaterThan(0)
				expect(skill.description.length).toBeLessThanOrEqual(1024)
				expect(skill.instructions.length).toBeGreaterThan(0)
				const catalog = await getSkillsSection(skillsManager, mode)
				expect(catalog).toContain(`<name>${name}</name>`)
				expect(catalog).not.toContain(skill.instructions)
			}

			disabled = [name]
			expect(await skillsManager.getSkillContent(name, "code")).toBeNull()
			expect(await getSkillsSection(skillsManager, "code")).not.toContain(`<name>${name}</name>`)
			addSkill(projectSkillsDir, name)
			await skillsManager.refreshSkills()
			expect((await skillsManager.getSkillContent(name, "code"))?.source).toBe("project")
			files.delete(p(projectSkillsDir, name, "SKILL.md"))
			await skillsManager.refreshSkills()
			expect(await skillsManager.getSkillContent(name, "code")).toBeNull()
			expect((await skillsManager.getSkillContent("rich-documents", "code"))?.source).toBe("builtin")
			expect(mockMkdir).not.toHaveBeenCalled()
			expect(mockWriteFile).not.toHaveBeenCalled()
		})

		it("resolves project then personal overrides and restores the bundled fallback when overrides disappear", async () => {
			addSkill(globalSkillsDir)
			addSkill(projectSkillsDir)
			await skillsManager.discoverSkills()
			expect((await skillsManager.getSkillContent("rich-documents", "code"))?.source).toBe("project")
			expect((await skillsManager.getSkillContent("rich-documents"))?.source).toBe("project")
			files.delete(p(projectSkillsDir, "rich-documents", "SKILL.md"))
			await skillsManager.refreshSkills()
			expect((await skillsManager.getSkillContent("rich-documents", "code"))?.source).toBe("global")
			files.delete(p(globalSkillsDir, "rich-documents", "SKILL.md"))
			await skillsManager.refreshSkills()
			expect((await skillsManager.getSkillContent("rich-documents", "code"))?.source).toBe("builtin")
		})

		it("keeps user directory and mode precedence when a bundled skill shares the name", async () => {
			addSkill(globalAgentsSkillsDir)
			addSkill(globalSkillsDir)
			addSkill(globalSkillsCodeDir, "rich-documents", "code")
			addSkill(projectSkillsDir, "rich-documents", "architect")
			await skillsManager.discoverSkills()
			expect((await skillsManager.getSkillContent("rich-documents", "code"))?.path).toBe(
				p(globalSkillsCodeDir, "rich-documents", "SKILL.md"),
			)
			expect((await skillsManager.getSkillContent("rich-documents", "architect"))?.source).toBe("project")
			expect((await skillsManager.getSkillContent("rich-documents", "ask"))?.path).toBe(
				p(globalSkillsDir, "rich-documents", "SKILL.md"),
			)
		})

		it("disables only the bundled default while retaining overrides, unrelated skills, and inspectable metadata", async () => {
			addSkill(projectSkillsDir, "rich-documents", "architect")
			addSkill(builtinSkillsDir, "other-skill")
			await skillsManager.discoverSkills()
			disabled = ["rich-documents"]
			expect(skillsManager.getSkillsForMode("code").map((skill) => skill.name)).toEqual(["other-skill"])
			expect(await skillsManager.getSkillContent("rich-documents", "code")).toBeNull()
			expect((await skillsManager.getSkillContent("rich-documents", "architect"))?.source).toBe("project")
			expect(skillsManager.getSkillsMetadata()).toContainEqual(
				expect.objectContaining({ source: "builtin", name: "rich-documents" }),
			)
			files.delete(p(projectSkillsDir, "rich-documents", "SKILL.md"))
			await skillsManager.refreshSkills()
			expect(await skillsManager.getSkillContent("rich-documents")).toBeNull()
			disabled = []
			expect((await skillsManager.getSkillContent("rich-documents", "code"))?.source).toBe("builtin")
		})

		it("applies persisted disablement when a new manager starts", async () => {
			disabled = ["rich-documents"]
			const reloaded = new SkillsManager(mockProvider as AlphaProvider)
			try {
				await reloaded.initialize()
				expect(reloaded.getSkillsForMode("code")).toEqual([])
				expect(reloaded.findSkillByNameAndSource("rich-documents", "builtin")?.path).toBe(builtinPath)
			} finally {
				await reloaded.dispose()
			}
		})

		it("retains the exact captured built-in path after disabling and introducing an override", async () => {
			await skillsManager.discoverSkills()
			const captured = await skillsManager.getSkillContent("rich-documents", "code")
			disabled = ["rich-documents"]
			addSkill(projectSkillsDir)
			await skillsManager.refreshSkills()
			expect((await skillsManager.getSkillContent("rich-documents", "code"))?.source).toBe("project")
			expect(await skillsManager.getSkillContentByPath("rich-documents", builtinPath)).toEqual(captured)
			expect(await skillsManager.getSkillContentByPath("other-name", builtinPath)).toBeNull()
			expect(
				await skillsManager.getSkillContentByPath("rich-documents", p(PROJECT_DIR, "unknown", "SKILL.md")),
			).toBeNull()
		})

		it.each(["delete", "move", "update"])(
			"rejects %s through a personal skill alias into installed assets",
			async (operation) => {
				addSkill(globalSkillsDir)
				await skillsManager.discoverSkills()
				mockRealpath.mockImplementation(async (candidate: string) => {
					const relative = path.relative(globalSkillsDir, candidate)
					return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
						? p(builtinSkillsDir, relative)
						: candidate
				})
				const result =
					operation === "delete"
						? skillsManager.deleteSkill("rich-documents", "global")
						: operation === "move"
							? skillsManager.moveSkill("rich-documents", "global", undefined, "code")
							: skillsManager.updateSkillModes("rich-documents", "global", ["code"])
				await expect(result).rejects.toThrow("skills:errors.builtin_read_only")
				for (const mutation of [mockMkdir, mockWriteFile, mockRm, mockRename, mockRmdir])
					expect(mutation).not.toHaveBeenCalled()
			},
		)

		it("rejects creation through a linked skill root even when the new directory is missing", async () => {
			mockRealpath.mockImplementation(async (candidate: string) => {
				if (candidate === globalAgentsSkillsDir) return builtinSkillsDir
				if (candidate.startsWith(`${globalAgentsSkillsDir}${path.sep}`))
					throw Object.assign(new Error("Missing"), { code: "ENOENT" })
				return candidate
			})
			await expect(skillsManager.createSkill("new-skill", "global", "New skill")).rejects.toThrow(
				"skills:errors.builtin_read_only",
			)
			expect(mockMkdir).not.toHaveBeenCalled()
			expect(mockWriteFile).not.toHaveBeenCalled()
		})

		it("rejects moving a user skill into a mode directory linked to bundled assets", async () => {
			addSkill(globalSkillsDir, "user-skill")
			await skillsManager.discoverSkills()
			mockRealpath.mockImplementation(async (candidate: string) => {
				if (candidate === globalSkillsCodeDir) return builtinSkillsDir
				if (candidate.startsWith(`${globalSkillsCodeDir}${path.sep}`))
					throw Object.assign(new Error("Missing"), { code: "ENOENT" })
				return candidate
			})
			await expect(skillsManager.moveSkill("user-skill", "global", undefined, "code")).rejects.toThrow(
				"skills:errors.builtin_read_only",
			)
			expect(mockMkdir).not.toHaveBeenCalled()
			expect(mockRename).not.toHaveBeenCalled()
		})

		it("rejects deleting a user alias whose target contains the installed skill root", async () => {
			addSkill(globalSkillsDir)
			await skillsManager.discoverSkills()
			mockRealpath.mockImplementation(async (candidate: string) =>
				candidate === p(globalSkillsDir, "rich-documents") ? extensionDir : candidate,
			)
			await expect(skillsManager.deleteSkill("rich-documents", "global")).rejects.toThrow(
				"skills:errors.builtin_read_only",
			)
			expect(mockRm).not.toHaveBeenCalled()
		})

		it("preserves user symlink edits outside the bundled root, including a similarly named sibling", async () => {
			addSkill(globalSkillsDir)
			await skillsManager.discoverSkills()
			const userFile = p(globalSkillsDir, "rich-documents", "SKILL.md")
			mockRealpath.mockImplementation(async (candidate: string) =>
				candidate === userFile ? p(`${builtinSkillsDir}-personal`, "rich-documents", "SKILL.md") : candidate,
			)
			await skillsManager.updateSkillModes("rich-documents", "global", ["architect"])
			expect(mockUpdateSkillModesInDocument).toHaveBeenCalledWith(userFile, ["architect"], expect.any(Function))
		})

		it("rejects bundled mutations before touching disk, including a no-op move", async () => {
			await skillsManager.discoverSkills()
			mockReadFile.mockClear()
			const operations = [
				() => skillsManager.createSkill("rich-documents", "builtin", "Description"),
				() => skillsManager.deleteSkill("rich-documents", "builtin"),
				() => skillsManager.moveSkill("rich-documents", "builtin", undefined, "code"),
				() => skillsManager.moveSkill("rich-documents", "builtin", undefined, undefined),
				() => skillsManager.updateSkillModes("rich-documents", "builtin", ["code"]),
			]
			for (const operation of operations)
				await expect(operation()).rejects.toThrow("skills:errors.builtin_read_only")
			for (const mutation of [mockMkdir, mockWriteFile, mockRm, mockRename, mockRmdir, mockReadFile]) {
				expect(mutation).not.toHaveBeenCalled()
			}
		})
	})

	describe("discoverSkills", () => {
		it("discovers portable repository skills from the project root through cwd with nearer overrides", async () => {
			const nestedDir = p(PROJECT_DIR, "packages", "app")
			const ancestorSkillsDir = p(PROJECT_DIR, "packages", ".agents", "skills")
			const nestedSkillsDir = p(nestedDir, ".agents", "skills")
			const skillFiles = new Map([
				[p(projectAgentsSkillsDir, "shared", "SKILL.md"), "Repository"],
				[p(projectAgentsSkillsDir, "root-only", "SKILL.md"), "Root only"],
				[p(ancestorSkillsDir, "shared", "SKILL.md"), "Package"],
				[p(nestedSkillsDir, "shared", "SKILL.md"), "Nested"],
			])
			mockProjectInstructionDirectories.mockResolvedValue({
				root: PROJECT_DIR,
				directories: [PROJECT_DIR, p(PROJECT_DIR, "packages"), nestedDir],
			})
			mockDirectoryExists.mockImplementation(async (dir: string) =>
				[projectAgentsSkillsDir, ancestorSkillsDir, nestedSkillsDir].includes(dir),
			)
			mockRealpath.mockImplementation(async (candidate: string) => candidate)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === projectAgentsSkillsDir) return ["shared", "root-only"]
				return dir === ancestorSkillsDir || dir === nestedSkillsDir ? ["shared"] : []
			})
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => skillFiles.has(file))
			mockReadFile.mockImplementation(
				async (file: string) =>
					`---\nname: ${path.basename(path.dirname(file))}\ndescription: ${skillFiles.get(file)}\n---\nInstructions`,
			)
			const scoped = new SkillsManager(mockProvider as AlphaProvider, nestedDir)

			try {
				await scoped.discoverSkills()
				// Recursive portable discovery sorts each root; nearer overrides retain their exact paths.
				expect(scoped.getSkillsForMode("code")).toEqual([
					expect.objectContaining({
						name: "root-only",
						description: "Root only",
						source: "project",
						path: p(projectAgentsSkillsDir, "root-only", "SKILL.md"),
					}),
					expect.objectContaining({
						name: "shared",
						description: "Nested",
						source: "project",
						path: p(nestedSkillsDir, "shared", "SKILL.md"),
					}),
				])
				expect(mockDirectoryExists).not.toHaveBeenCalledWith(p(path.dirname(PROJECT_DIR), ".agents", "skills"))
			} finally {
				await scoped.dispose()
			}
		})

		it("retains the exact discovered path for frozen children when a same-source Alpha override appears", async () => {
			const portablePath = p(projectAgentsSkillsDir, "shared", "SKILL.md")
			const alphaPath = p(projectSkillsDir, "shared", "SKILL.md")
			let includePortable = true
			let includeAlpha = false
			mockDirectoryExists.mockImplementation(
				async (dir: string) =>
					(dir === projectAgentsSkillsDir && includePortable) || (dir === projectSkillsDir && includeAlpha),
			)
			mockRealpath.mockImplementation(async (candidate: string) => candidate)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === projectAgentsSkillsDir || dir === projectSkillsDir ? ["shared"] : [],
			)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(
				async (file: string) =>
					(includePortable && file === portablePath) || (includeAlpha && file === alphaPath),
			)
			mockReadFile.mockImplementation(
				async (file: string) =>
					`---\nname: shared\ndescription: ${file === portablePath ? "Portable" : "Alpha"}\n---\n${file} instructions`,
			)
			await skillsManager.discoverSkills()
			const captured = await skillsManager.getSkillContent("shared", "code")
			expect(captured).toMatchObject({ path: portablePath, description: "Portable" })
			includeAlpha = true
			await skillsManager.refreshSkills()

			expect((await skillsManager.getSkillContent("shared", "code"))?.path).toBe(alphaPath)
			expect(await skillsManager.getSkillContentByPath("shared", portablePath)).toEqual(captured)
			expect(await skillsManager.getSkillContentByPath("other-name", portablePath)).toBeNull()
			mockReadFile.mockClear()
			expect(
				await skillsManager.getSkillContentByPath("shared", p(PROJECT_DIR, "unknown", "SKILL.md")),
			).toBeNull()
			expect(mockReadFile).not.toHaveBeenCalled()

			includePortable = false
			await skillsManager.refreshSkills()
			mockReadFile.mockClear()
			expect(await skillsManager.getSkillContentByPath("shared", portablePath)).toBeNull()
			expect(mockReadFile).not.toHaveBeenCalled()
			await skillsManager.dispose()
			expect(await skillsManager.getSkillContentByPath("shared", alphaPath)).toBeNull()
		})

		it("discovers scheduled workspace skills without watching or reading the coding workspace", async () => {
			const scheduledDir = p(PROJECT_DIR, "scheduled")
			const skillDir = p(scheduledDir, ".agents", "skills", "review")
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === p(scheduledDir, ".agents", "skills"))
			mockRealpath.mockImplementation(async (dir: string) => dir)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === p(scheduledDir, ".agents", "skills") ? ["review"] : [],
			)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === p(skillDir, "SKILL.md"))
			mockReadFile.mockResolvedValue(
				"---\nname: review\ndescription: Review work\nmodeSlugs: [architect]\n---\nUse the checklist.",
			)
			const scoped = new SkillsManager(mockProvider as AlphaProvider, scheduledDir)
			await scoped.discoverSkills()
			expect(scoped.getSkillsForMode("architect")).toEqual([
				expect.objectContaining({ name: "review", path: p(skillDir, "SKILL.md") }),
			])
			expect(scoped.getSkillsForMode("code")).toEqual([])
			expect(mockDirectoryExists).not.toHaveBeenCalledWith(projectSkillsDir)
			expect(mockDirectoryExists).not.toHaveBeenCalledWith(projectAgentsSkillsDir)
			expect(mockCreateFileSystemWatcher).not.toHaveBeenCalled()
			await scoped.dispose()
		})

		it("should discover skills from global directory", async () => {
			const pdfSkillDir = p(globalSkillsDir, "pdf-processing")
			const pdfSkillMd = p(pdfSkillDir, "SKILL.md")

			// Setup mocks
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["pdf-processing"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === pdfSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === pdfSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === pdfSkillMd) {
					return `---
name: pdf-processing
description: Extract text and tables from PDF files
---

# PDF Processing

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("pdf-processing")
			expect(skills[0].description).toBe("Extract text and tables from PDF files")
			expect(skills[0].source).toBe("global")
		})

		it("should discover skills from project directory", async () => {
			const codeReviewDir = p(projectSkillsDir, "code-review")
			const codeReviewMd = p(codeReviewDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === projectSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === projectSkillsDir) {
					return ["code-review"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === codeReviewDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === codeReviewMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === codeReviewMd) {
					return `---
name: code-review
description: Review code for best practices
---

# Code Review

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("code-review")
			expect(skills[0].source).toBe("project")
		})

		it("should discover mode-specific skills", async () => {
			const refactoringDir = p(globalSkillsCodeDir, "refactoring")
			const refactoringMd = p(refactoringDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsCodeDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsCodeDir) {
					return ["refactoring"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === refactoringDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === refactoringMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === refactoringMd) {
					return `---
name: refactoring
description: Refactor code for better maintainability
---

# Refactoring

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("refactoring")
			expect(skills[0].mode).toBe("code")
		})

		it("should skip skills with missing required fields", async () => {
			const invalidSkillDir = p(globalSkillsDir, "invalid-skill")
			const invalidSkillMd = p(invalidSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["invalid-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === invalidSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === invalidSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === invalidSkillMd) {
					return `---
name: invalid-skill
---

# Missing description field`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills where name doesn't match directory", async () => {
			const mySkillDir = p(globalSkillsDir, "my-skill")
			const mySkillMd = p(mySkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["my-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === mySkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === mySkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === mySkillMd) {
					return `---
name: different-name
description: Name doesn't match directory
---

# Mismatched name`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with invalid name formats (spec compliance)", async () => {
			const invalidNames = [
				"PDF-processing", // uppercase
				"-pdf", // leading hyphen
				"pdf-", // trailing hyphen
				"pdf--processing", // consecutive hyphens
			]

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? invalidNames : []))

			mockStat.mockImplementation(async (pathArg: string) => {
				if (invalidNames.some((name) => pathArg === p(globalSkillsDir, name))) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return invalidNames.some((name) => file === p(globalSkillsDir, name, "SKILL.md"))
			})

			mockReadFile.mockImplementation(async (file: string) => {
				const match = invalidNames.find((name) => file === p(globalSkillsDir, name, "SKILL.md"))
				if (!match) throw new Error("File not found")
				return `---
name: ${match}
description: Invalid name format
---

# Invalid Skill`
			})

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with name longer than 64 characters (spec compliance)", async () => {
			const longName = "a".repeat(65)
			const longDir = p(globalSkillsDir, longName)
			const longMd = p(longDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? [longName] : []))

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === longDir) return { isDirectory: () => true }
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => file === longMd)
			mockReadFile.mockResolvedValue(`---
name: ${longName}
description: Too long name
---

# Long Name Skill`)

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with empty/whitespace-only description (spec compliance)", async () => {
			const skillDir = p(globalSkillsDir, "valid-name")
			const skillMd = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["valid-name"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) return { isDirectory: () => true }
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue(`---
name: valid-name
description: "   "
---

# Empty Description`)

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with too-long descriptions (spec compliance)", async () => {
			const skillDir = p(globalSkillsDir, "valid-name")
			const skillMd = p(skillDir, "SKILL.md")
			const longDescription = "d".repeat(1025)

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["valid-name"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) return { isDirectory: () => true }
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue(`---
name: valid-name
description: ${longDescription}
---

# Too Long Description`)

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should handle symlinked skills directory", async () => {
			const sharedSkillDir = p(SHARED_DIR, "shared-skill")
			const sharedSkillMd = p(sharedSkillDir, "SKILL.md")

			// Simulate .alpha/skills being a symlink to /shared/skills
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			// realpath resolves the symlink to the actual directory
			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === globalSkillsDir) {
					return SHARED_DIR
				}
				return pathArg
			})

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === SHARED_DIR) {
					return ["shared-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sharedSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === sharedSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === sharedSkillMd) {
					return `---
name: shared-skill
description: A skill from a symlinked directory
---

# Shared Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("shared-skill")
			expect(skills[0].source).toBe("global")
		})

		it("should handle symlinked skill subdirectory", async () => {
			const myAliasDir = p(globalSkillsDir, "my-alias")
			const myAliasMd = p(myAliasDir, "SKILL.md")

			// Simulate .alpha/skills/my-alias being a symlink to /external/actual-skill
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["my-alias"]
				}
				return []
			})

			// fs.stat follows symlinks, so it returns the target directory info
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === myAliasDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === myAliasMd
			})

			// The skill name in frontmatter must match the symlink name (my-alias)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === myAliasMd) {
					return `---
name: my-alias
description: A skill accessed via symlink
---

# My Alias Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("my-alias")
			expect(skills[0].source).toBe("global")
		})

		it("should discover skills from global .agents directory", async () => {
			const agentSkillDir = p(globalAgentsSkillsDir, "agent-skill")
			const agentSkillMd = p(agentSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalAgentsSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalAgentsSkillsDir) {
					return ["agent-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === agentSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === agentSkillMd) {
					return `---
name: agent-skill
description: A skill from .agents directory shared across AI coding tools
---

# Agent Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("agent-skill")
			expect(skills[0].description).toBe("A skill from .agents directory shared across AI coding tools")
			expect(skills[0].source).toBe("global")
		})

		it("should discover skills from project .agents directory", async () => {
			const projectAgentSkillDir = p(projectAgentsSkillsDir, "project-agent-skill")
			const projectAgentSkillMd = p(projectAgentSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === projectAgentsSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === projectAgentsSkillsDir) {
					return ["project-agent-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === projectAgentSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === projectAgentSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === projectAgentSkillMd) {
					return `---
name: project-agent-skill
description: A project-level skill from .agents directory
---

# Project Agent Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("project-agent-skill")
			expect(skills[0].source).toBe("project")
		})

		it("should refresh skills from project .agents directory on demand", async () => {
			const projectAgentSkillDir = p(projectAgentsSkillsDir, "refreshed-agent-skill")
			const projectAgentSkillMd = p(projectAgentSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === projectAgentsSkillsDir
			})
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === projectAgentsSkillsDir) {
					return ["refreshed-agent-skill"]
				}
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === projectAgentSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === projectAgentSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === projectAgentSkillMd) {
					return `---
name: refreshed-agent-skill
description: Refreshed from project .agents
---

# Refreshed Agent Skill`
				}
				throw new Error("File not found")
			})

			const skills = await skillsManager.refreshSkills()

			expect(skills).toHaveLength(1)
			expect(skills[0]).toMatchObject({
				name: "refreshed-agent-skill",
				description: "Refreshed from project .agents",
				source: "project",
			})
		})

		it("should prioritize .alpha skills over .agents skills with same name", async () => {
			const agentSkillDir = p(globalAgentsSkillsDir, "common-skill")
			const agentSkillMd = p(agentSkillDir, "SKILL.md")
			const alphaSkillDir = p(globalSkillsDir, "common-skill")
			const alphaSkillMd = p(alphaSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalAgentsSkillsDir || dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalAgentsSkillsDir || dir === globalSkillsDir) {
					return ["common-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentSkillDir || pathArg === alphaSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === agentSkillMd || file === alphaSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === agentSkillMd) {
					return `---
name: common-skill
description: Agent version (should be overridden)
---

# Agent Common Skill`
				}
				if (file === alphaSkillMd) {
					return `---
name: common-skill
description: Alpha version (should take priority)
---

# Alpha Common Skill`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getSkillsForMode("code")
			const commonSkill = skills.find((s) => s.name === "common-skill")
			expect(commonSkill).toBeDefined()
			// .alpha should override .agents
			expect(commonSkill?.description).toBe("Alpha version (should take priority)")
		})

		it("should discover mode-specific skills from .agents directory", async () => {
			const agentCodeSkillDir = p(globalAgentsSkillsCodeDir, "agent-code-skill")
			const agentCodeSkillMd = p(agentCodeSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalAgentsSkillsCodeDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalAgentsSkillsCodeDir) {
					return ["agent-code-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentCodeSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === agentCodeSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === agentCodeSkillMd) {
					return `---
name: agent-code-skill
description: A code mode skill from .agents directory
---

# Agent Code Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("agent-code-skill")
			expect(skills[0].mode).toBe("code")
		})
	})

	describe("file watchers", () => {
		describe("refresh coalescing", () => {
			beforeEach(() => vi.stubEnv("NODE_ENV", "development"))
			afterEach(() => vi.unstubAllEnvs())

			const skillText = (description: string) =>
				`---\nname: test-skill\ndescription: ${description}\n---\nInstructions`

			async function prepareWatchers(beforeInitialize?: () => void) {
				mockDirectoryExists.mockImplementation(async (candidate: string) => candidate === globalSkillsDir)
				mockRealpath.mockImplementation(async (candidate: string) => candidate)
				mockReaddir.mockImplementation(async (candidate: string) =>
					candidate === globalSkillsDir ? ["test-skill"] : [],
				)
				mockStat.mockResolvedValue({ isDirectory: () => true })
				mockFileExists.mockResolvedValue(true)
				mockReadFile.mockResolvedValue(skillText("Initial"))
				beforeInitialize?.()
				await skillsManager.initialize()
				mockProjectInstructionDirectories.mockClear()
			}

			function emitChange(index = 0) {
				return mockWatchers[index % mockWatchers.length]!.onDidChange.mock.calls[0]![0]({
					fsPath: p(globalSkillsDir, "test-skill", "SKILL.md"),
				})
			}

			it("coalesces overlapping watcher bursts into one catalog refresh and publication", async () => {
				await prepareWatchers()
				await Promise.all(Array.from({ length: 50 }, (_, index) => emitChange(index)))

				const measurements = {
					events: 50,
					projectRootLookups: mockProjectInstructionDirectories.mock.calls.length,
					publications: vi.mocked(mockProvider.postMessageToWebview!).mock.calls.length,
				}
				console.info("SKILLS_WATCH_BURST_BENCHMARK", JSON.stringify(measurements))
				expect(measurements).toEqual({ events: 50, projectRootLookups: 1, publications: 1 })
				expect(skillsManager.getSkillsForMode("code")[0]?.description).toBe("Initial")
			})

			it("repeats one invalidated scan and publishes the latest catalog after edits during a read", async () => {
				await prepareWatchers()
				let release!: (value: string) => void
				let reading!: () => void
				const started = new Promise<void>((resolve) => {
					reading = resolve
				})
				mockReadFile.mockImplementationOnce(() => {
					reading()
					return new Promise<string>((resolve) => {
						release = resolve
					})
				})
				const first = emitChange()
				await started
				const changed = Array.from({ length: 50 }, (_, index) => emitChange(index))
				expect(mockProjectInstructionDirectories).toHaveBeenCalledTimes(1)
				expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
				mockReadFile.mockResolvedValue(skillText("Latest"))
				release(skillText("Obsolete"))
				await Promise.all([first, ...changed])

				expect(mockProjectInstructionDirectories).toHaveBeenCalledTimes(2)
				expect(mockProvider.postMessageToWebview).toHaveBeenCalledOnce()
				expect(skillsManager.getSkillsForMode("code")[0]?.description).toBe("Latest")
				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
					type: "skills",
					skills: [expect.objectContaining({ description: "Latest" })],
				})
			})

			it("reports a failed watcher batch once and recovers on a later event", async () => {
				await prepareWatchers()
				using reported = vi.spyOn(console, "warn").mockImplementation(() => {})
				const failure = new Error("Root lookup failed")
				mockProjectInstructionDirectories.mockRejectedValueOnce(failure)
				await Promise.all(Array.from({ length: 3 }, (_, index) => emitChange(index)))
				expect(reported).toHaveBeenCalledExactlyOnceWith(
					"Failed to refresh skills after a file change:",
					failure,
				)
				expect(skillsManager.getSkillsForMode("code")[0]?.description).toBe("Initial")
				expect(mockProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
					type: "skills",
					skillsError: "unavailable",
				})

				mockProjectInstructionDirectories.mockRejectedValueOnce(failure)
				await expect(skillsManager.refreshSkills()).rejects.toBe(failure)
				expect(reported).toHaveBeenCalledTimes(1)

				mockReadFile.mockResolvedValue(skillText("Recovered"))
				await emitChange()

				expect(skillsManager.getSkillsForMode("code")[0]?.description).toBe("Recovered")
				expect(mockProvider.postMessageToWebview).toHaveBeenCalledTimes(2)
				expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
					type: "skills",
					skills: [expect.objectContaining({ description: "Recovered" })],
				})
			})

			it("keeps watchers available when the first metadata read fails", async () => {
				using reported = vi.spyOn(console, "warn").mockImplementation(() => {})
				const failure = Object.assign(new Error("Could not read skills"), { code: "EACCES" })
				await prepareWatchers(() => mockReadFile.mockRejectedValueOnce(failure))
				expect(reported).toHaveBeenCalledExactlyOnceWith("Failed to refresh skill catalog:", failure)
				await expect(skillsManager.getSkillContent("test-skill", "code")).rejects.toThrow(
					"skills:errors.catalog_unavailable",
				)
				await emitChange()
				await expect(skillsManager.getSkillContent("test-skill", "code")).resolves.toMatchObject({
					description: "Initial",
				})
			})

			it.each([
				{ failure: "discovery", latestFails: false },
				{ failure: "discovery", latestFails: true },
				{ failure: "publication", latestFails: false },
				{ failure: "publication", latestFails: true },
			])(
				"serves an explicit change queued behind a failed $failure (latest fails: $latestFails)",
				async ({ failure, latestFails }) => {
					await prepareWatchers()
					using reported = vi.spyOn(console, "warn").mockImplementation(() => {})
					let failOperation!: (error: Error) => void
					let operationStarted!: () => void
					const started = new Promise<void>((resolve) => {
						operationStarted = resolve
					})
					const pendingOperation = () => {
						operationStarted()
						return new Promise<never>((_resolve, reject) => {
							failOperation = reject
						})
					}
					const publication = vi.mocked(mockProvider.postMessageToWebview!)
					if (failure === "discovery") {
						mockProjectInstructionDirectories.mockImplementationOnce(pendingOperation)
					} else {
						publication.mockImplementationOnce(pendingOperation)
					}
					const first = emitChange()
					await started
					const latestError = new Error("Latest operation failed")
					if (latestFails) {
						if (failure === "discovery") {
							mockProjectInstructionDirectories.mockRejectedValueOnce(latestError)
						} else {
							publication.mockRejectedValueOnce(latestError)
						}
					}
					mockReadFile.mockResolvedValue(skillText("Latest"))
					const latest = emitChange()
					failOperation(new Error("Obsolete operation failed"))
					await Promise.all([first, latest])
					if (latestFails) {
						expect(reported).toHaveBeenCalledExactlyOnceWith(
							"Failed to refresh skills after a file change:",
							latestError,
						)
					} else {
						expect(reported).not.toHaveBeenCalled()
					}

					expect(mockProjectInstructionDirectories).toHaveBeenCalledTimes(2)
					expect(publication).toHaveBeenCalledTimes(failure === "publication" ? 2 : 1)
					if (failure === "discovery" && latestFails) {
						expect(publication).toHaveBeenLastCalledWith({ type: "skills", skillsError: "unavailable" })
					}
					expect(skillsManager.getSkillsForMode("code")[0]?.description).toBe(
						failure === "discovery" && latestFails ? "Initial" : "Latest",
					)
				},
			)

			it("discards queued watcher work after disposal without starting discovery", async () => {
				await prepareWatchers()
				const refreshing = emitChange()
				await skillsManager.dispose()
				await refreshing

				expect(mockProjectInstructionDirectories).not.toHaveBeenCalled()
				expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
				expect(skillsManager.getAllSkills()).toEqual([])
			})

			it("does not publish or rescan when disposed during a watcher read", async () => {
				await prepareWatchers()
				let release!: (value: string) => void
				let reading!: () => void
				const started = new Promise<void>((resolve) => {
					reading = resolve
				})
				mockReadFile.mockImplementationOnce(() => {
					reading()
					return new Promise<string>((resolve) => {
						release = resolve
					})
				})
				const refreshing = emitChange()
				await started
				const changed = emitChange()
				await skillsManager.dispose()
				release(skillText("Disposed"))
				await Promise.all([refreshing, changed])

				expect(mockProjectInstructionDirectories).toHaveBeenCalledTimes(1)
				expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
				expect(skillsManager.getAllSkills()).toEqual([])
			})
		})

		it("refreshes task-scoped watcher catalogs without publishing foreground skills", async () => {
			const previousNodeEnv = process.env.NODE_ENV
			process.env.NODE_ENV = "development"
			const scoped = new SkillsManager(mockProvider as AlphaProvider, PROJECT_DIR, { notifyWebview: false })
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === projectAgentsSkillsDir)
			mockRealpath.mockImplementation(async (candidate: string) => candidate)
			mockReaddir.mockResolvedValue(["scoped-skill"])
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockResolvedValue(true)
			let description = "Initial scoped description"
			mockReadFile.mockImplementation(
				async () => `---\nname: scoped-skill\ndescription: ${description}\n---\nBody`,
			)

			try {
				await scoped.initialize()
				expect(scoped.getSkillsForMode("code")[0]?.description).toBe(description)
				const projectWatcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex(
						([base, glob]) => base === PROJECT_DIR && glob === ".agents/{skills,skills-*}/**/SKILL.md",
					)
				const watcher = mockWatchers[projectWatcherIndex]!
				for (const [index, event] of [
					watcher.onDidChange,
					watcher.onDidCreate,
					watcher.onDidDelete,
				].entries()) {
					description = `Refreshed scoped description ${index}`
					await event.mock.calls[0]![0]({ fsPath: p(projectAgentsSkillsDir, "scoped-skill", "SKILL.md") })
					expect(scoped.getSkillsForMode("code")[0]?.description).toBe(description)
				}
				expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
				await scoped.dispose()
				for (const fileWatcher of mockWatchers) expect(fileWatcher.dispose).toHaveBeenCalledOnce()
			} finally {
				await scoped.dispose()
				process.env.NODE_ENV = previousNodeEnv
			}
		})

		it("watches portable ancestor roots for nested tasks without watching sibling scopes", async () => {
			const previousNodeEnv = process.env.NODE_ENV
			process.env.NODE_ENV = "development"
			const nestedDir = p(PROJECT_DIR, "nested")
			const scoped = new SkillsManager(mockProvider as AlphaProvider, nestedDir)
			mockProjectInstructionDirectories.mockResolvedValue({
				root: PROJECT_DIR,
				directories: [PROJECT_DIR, nestedDir],
			})
			mockDirectoryExists.mockResolvedValue(false)

			try {
				await scoped.initialize()
				expect(vscode.RelativePattern).toHaveBeenCalledWith(
					PROJECT_DIR,
					".agents/{skills,skills-*}/**/SKILL.md",
				)
				expect(vscode.RelativePattern).toHaveBeenCalledWith(nestedDir, ".agents/{skills,skills-*}/**/SKILL.md")
				expect(vscode.RelativePattern).not.toHaveBeenCalledWith(
					p(PROJECT_DIR, "sibling"),
					".agents/{skills,skills-*}/**/SKILL.md",
				)
				expect(mockWatchers).toHaveLength(30)
				const projectWatcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex(
						([base, glob]) => base === PROJECT_DIR && glob === ".agents/{skills,skills-*}/**/SKILL.md",
					)
				const createHandler = mockWatchers[projectWatcherIndex].onDidCreate.mock.calls[0]?.[0]
				await createHandler({ fsPath: projectAgentsSkillsDir })
				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "skills", skills: [] })
				await scoped.dispose()
				for (const watcher of mockWatchers) expect(watcher.dispose).toHaveBeenCalledOnce()
			} finally {
				await scoped.dispose()
				process.env.NODE_ENV = previousNodeEnv
			}
		})

		it("watches stable roots and posts refreshed skills when SKILL.md changes", async () => {
			const previousNodeEnv = process.env.NODE_ENV
			process.env.NODE_ENV = "development"

			try {
				const projectAgentSkillDir = p(projectAgentsSkillsDir, "watched-agent-skill")
				const projectAgentSkillMd = p(projectAgentSkillDir, "SKILL.md")

				mockDirectoryExists.mockImplementation(async (dir: string) => {
					return dir === projectAgentsSkillsDir
				})
				mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === projectAgentsSkillsDir) {
						return ["watched-agent-skill"]
					}
					return []
				})
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === projectAgentSkillDir) {
						return { isDirectory: () => true }
					}
					throw new Error("Not found")
				})
				mockFileExists.mockImplementation(async (file: string) => file === projectAgentSkillMd)
				mockReadFile.mockImplementation(async (file: string) => {
					if (file === projectAgentSkillMd) {
						return `---
name: watched-agent-skill
description: Updated through watcher refresh
---

# Watched Agent Skill`
					}
					throw new Error("File not found")
				})

				await skillsManager.initialize()

				expect(mockCreateFileSystemWatcher).toHaveBeenCalledTimes(24)
				const projectWatcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex(
						([base, glob]) => base === PROJECT_DIR && glob === ".agents/{skills,skills-*}/**/SKILL.md",
					)
				const createHandler = mockWatchers[projectWatcherIndex].onDidCreate.mock.calls[0]?.[0]
				expect(createHandler).toBeTypeOf("function")

				await createHandler({ fsPath: projectAgentSkillMd })

				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
					type: "skills",
					skills: [
						expect.objectContaining({
							name: "watched-agent-skill",
							description: "Updated through watcher refresh",
							source: "project",
						}),
					],
				})
			} finally {
				process.env.NODE_ENV = previousNodeEnv
			}
		})

		it("refreshes project .agents skills when the skills tree is created after startup", async () => {
			const previousNodeEnv = process.env.NODE_ENV
			process.env.NODE_ENV = "development"

			try {
				const projectAgentSkillDir = p(projectAgentsSkillsDir, "new-agent-skill")
				const projectAgentSkillMd = p(projectAgentSkillDir, "SKILL.md")
				let projectAgentsSkillsAvailable = false

				mockDirectoryExists.mockImplementation(async (dir: string) => {
					return projectAgentsSkillsAvailable && dir === projectAgentsSkillsDir
				})
				mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
				mockReaddir.mockImplementation(async (dir: string) => {
					if (projectAgentsSkillsAvailable && dir === projectAgentsSkillsDir) {
						return ["new-agent-skill"]
					}
					return []
				})
				mockStat.mockImplementation(async (pathArg: string) => {
					if (projectAgentsSkillsAvailable && pathArg === projectAgentSkillDir) {
						return { isDirectory: () => true }
					}
					throw new Error("Not found")
				})
				mockFileExists.mockImplementation(async (file: string) => {
					return projectAgentsSkillsAvailable && file === projectAgentSkillMd
				})
				mockReadFile.mockImplementation(async (file: string) => {
					if (projectAgentsSkillsAvailable && file === projectAgentSkillMd) {
						return `---
name: new-agent-skill
description: Added by the skills hub
---

# New Agent Skill`
					}
					throw new Error("File not found")
				})

				await skillsManager.initialize()
				expect(skillsManager.getAllSkills()).toHaveLength(0)

				projectAgentsSkillsAvailable = true
				const projectWatcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex(
						([base, glob]) => base === PROJECT_DIR && glob === ".agents/{skills,skills-*}/*",
					)
				const createHandler = mockWatchers[projectWatcherIndex].onDidCreate.mock.calls[0]?.[0]
				expect(createHandler).toBeTypeOf("function")

				await createHandler({ fsPath: projectAgentSkillDir })

				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
					type: "skills",
					skills: [
						expect.objectContaining({
							name: "new-agent-skill",
							description: "Added by the skills hub",
							source: "project",
						}),
					],
				})
			} finally {
				process.env.NODE_ENV = previousNodeEnv
			}
		})
	})

	describe("getSkillsForMode", () => {
		it("should return skills filtered by mode", async () => {
			const genericSkillDir = p(globalSkillsDir, "generic-skill")
			const codeSkillDir = p(globalSkillsCodeDir, "code-skill")

			// Setup skills for testing
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return [globalSkillsDir, globalSkillsCodeDir].includes(dir)
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["generic-skill"]
				}
				if (dir === globalSkillsCodeDir) {
					return ["code-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === genericSkillDir || pathArg === codeSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockImplementation(async (file: string) => {
				if (file.includes("generic-skill")) {
					return `---
name: generic-skill
description: Generic skill
---
Instructions`
				}
				if (file.includes("code-skill")) {
					return `---
name: code-skill
description: Code skill
---
Instructions`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const codeSkills = skillsManager.getSkillsForMode("code")

			// Should include both generic and code-specific skills
			expect(codeSkills.length).toBe(2)
			expect(codeSkills.map((s) => s.name)).toContain("generic-skill")
			expect(codeSkills.map((s) => s.name)).toContain("code-skill")
		})

		it("should apply project > global override", async () => {
			const globalSharedSkillDir = p(globalSkillsDir, "shared-skill")
			const projectSharedSkillDir = p(projectSkillsDir, "shared-skill")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return [globalSkillsDir, projectSkillsDir].includes(dir)
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["shared-skill"]
				}
				if (dir === projectSkillsDir) {
					return ["shared-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === globalSharedSkillDir || pathArg === projectSharedSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockResolvedValue(`---
name: shared-skill
description: Shared skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const skills = skillsManager.getSkillsForMode("code")
			const sharedSkill = skills.find((s) => s.name === "shared-skill")

			// Project skill should override global
			expect(sharedSkill?.source).toBe("project")
		})

		it("should apply mode-specific > generic override", async () => {
			const genericTestSkillDir = p(globalSkillsDir, "test-skill")
			const codeTestSkillDir = p(globalSkillsCodeDir, "test-skill")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return [globalSkillsDir, globalSkillsCodeDir].includes(dir)
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				if (dir === globalSkillsCodeDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === genericTestSkillDir || pathArg === codeTestSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: Test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const skills = skillsManager.getSkillsForMode("code")
			const testSkill = skills.find((s) => s.name === "test-skill")

			// Mode-specific should override generic
			expect(testSkill?.mode).toBe("code")
		})

		it("should not include mode-specific skills for other modes", async () => {
			const architectOnlyDir = p(globalSkillsArchitectDir, "architect-only")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsArchitectDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsArchitectDir) {
					return ["architect-only"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === architectOnlyDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockResolvedValue(`---
name: architect-only
description: Only for architect mode
---
Instructions`)

			await skillsManager.discoverSkills()

			const codeSkills = skillsManager.getSkillsForMode("code")
			const architectSkill = codeSkills.find((s) => s.name === "architect-only")

			expect(architectSkill).toBeUndefined()
		})
	})

	describe("getSkillContent", () => {
		it("should return full skill content", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			const skillContent = `---
name: test-skill
description: A test skill
---

# Test Skill

## Instructions

1. Do this
2. Do that`

			mockReadFile.mockResolvedValue(skillContent)

			await skillsManager.discoverSkills()

			const content = await skillsManager.getSkillContent("test-skill")

			expect(content).not.toBeNull()
			expect(content?.name).toBe("test-skill")
			expect(content?.instructions).toContain("# Test Skill")
			expect(content?.instructions).toContain("1. Do this")
		})

		it("should return null for non-existent skill", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			const content = await skillsManager.getSkillContent("non-existent")

			expect(content).toBeNull()
		})
	})

	describe("dispose", () => {
		it("should clean up resources", async () => {
			await skillsManager.dispose()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})
	})

	describe("getSkillsMetadata", () => {
		it("should return all skills metadata", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const metadata = skillsManager.getSkillsMetadata()

			expect(metadata).toHaveLength(1)
			expect(metadata[0].name).toBe("test-skill")
			expect(metadata[0].description).toBe("A test skill")
		})
	})

	describe("getSkill", () => {
		it("should return a skill by name, source, and mode", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const skill = skillsManager.getSkill("test-skill", "global")

			expect(skill).toBeDefined()
			expect(skill?.name).toBe("test-skill")
			expect(skill?.source).toBe("global")
		})

		it("should return undefined for non-existent skill", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			const skill = skillsManager.getSkill("non-existent", "global")

			expect(skill).toBeUndefined()
		})
	})

	describe("createSkill", () => {
		it.each([{ modes: "code" }, { modes: ["code", 42] }, { modes: null }])(
			"rejects malformed mode lists before creating a file ($modes)",
			async ({ modes }) => {
				mockRealpath.mockImplementation(async (candidate: string) => candidate)
				mockFileExists.mockResolvedValue(false)
				await expect(
					skillsManager.createSkill("new-skill", "global", "Description", modes as unknown as string[]),
				).rejects.toThrow("skills:errors.invalid_mode_slugs")
				expect(mockMkdir).not.toHaveBeenCalled()
				expect(mockWriteFile).not.toHaveBeenCalled()
			},
		)

		it.each(["Build: lint and test", "Preserve # literal text", "First line\nmodeSlugs: [architect]"])(
			"round-trips description as YAML data: %s",
			async (description) => {
				mockDirectoryExists.mockResolvedValue(false)
				mockRealpath.mockImplementation(async (candidate: string) => candidate)
				mockFileExists.mockResolvedValue(false)
				mockMkdir.mockResolvedValue(undefined)
				mockWriteFile.mockResolvedValue(undefined)

				await skillsManager.createSkill("new-skill", "global", description, ["code"])

				const parsed = matter(mockWriteFile.mock.calls[0][1])
				expect(parsed.data).toEqual({ name: "new-skill", description, modeSlugs: ["code"] })
			},
		)

		it("should create a new global skill", async () => {
			// Setup: no existing skills
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			const createdPath = await skillsManager.createSkill("new-skill", "global", "A new skill description")

			expect(createdPath).toBe(p(GLOBAL_AGENTS_DIR, "skills", "new-skill", "SKILL.md"))
			expect(mockMkdir).toHaveBeenCalledWith(p(GLOBAL_AGENTS_DIR, "skills", "new-skill"), { recursive: true })
			expect(mockWriteFile).toHaveBeenCalled()

			// Verify the content written
			const writeCall = mockWriteFile.mock.calls[0]
			expect(writeCall[0]).toBe(p(GLOBAL_AGENTS_DIR, "skills", "new-skill", "SKILL.md"))
			expect(writeCall[1]).toContain("name: new-skill")
			expect(writeCall[1]).toContain("description: A new skill description")
		})

		it("should create a mode-specific skill with modeSlugs array", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			const createdPath = await skillsManager.createSkill("code-skill", "global", "A code skill", ["code"])

			// Skills are always created in the generic skills directory now; mode info is in frontmatter
			expect(createdPath).toBe(p(GLOBAL_AGENTS_DIR, "skills", "code-skill", "SKILL.md"))

			// Verify frontmatter contains modeSlugs
			const writeCall = mockWriteFile.mock.calls[0]
			expect(writeCall[1]).toContain("modeSlugs:")
			expect(writeCall[1]).toContain("- code")
		})

		it("should create a project skill", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			const createdPath = await skillsManager.createSkill("project-skill", "project", "A project skill")

			expect(createdPath).toBe(p(projectAgentsDir, "skills", "project-skill", "SKILL.md"))
		})

		it("should throw error for invalid skill name", async () => {
			await expect(skillsManager.createSkill("Invalid-Name", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for skill name that is too long", async () => {
			const longName = "a".repeat(65)
			await expect(skillsManager.createSkill(longName, "global", "Description")).rejects.toThrow(
				"Skill name must be 1-64 characters",
			)
		})

		it("should throw error for skill name starting with hyphen", async () => {
			await expect(skillsManager.createSkill("-invalid", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for skill name ending with hyphen", async () => {
			await expect(skillsManager.createSkill("invalid-", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for skill name with consecutive hyphens", async () => {
			await expect(skillsManager.createSkill("invalid--name", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for empty description", async () => {
			await expect(skillsManager.createSkill("valid-name", "global", "   ")).rejects.toThrow(
				"Skill description must be 1-1024 characters",
			)
		})

		it("should throw error for description that is too long", async () => {
			const longDesc = "d".repeat(1025)
			await expect(skillsManager.createSkill("valid-name", "global", longDesc)).rejects.toThrow(
				"Skill description must be 1-1024 characters",
			)
		})

		it("should throw error if skill already exists", async () => {
			mockFileExists.mockResolvedValue(true)

			await expect(skillsManager.createSkill("existing-skill", "global", "Description")).rejects.toThrow(
				"already exists",
			)
		})
	})

	describe("deleteSkill", () => {
		it("should delete an existing skill", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			// Setup: skill exists
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockRm.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists
			expect(skillsManager.getSkill("test-skill", "global")).toBeDefined()

			// Delete the skill
			await skillsManager.deleteSkill("test-skill", "global")

			expect(mockRm).toHaveBeenCalledWith(testSkillDir, { recursive: true, force: true })
		})

		it("should throw error if skill does not exist", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			await expect(skillsManager.deleteSkill("non-existent", "global")).rejects.toThrow("not found")
		})
	})

	describe("moveSkill", () => {
		it("should move a skill from generic to mode-specific directory", async () => {
			const sourceDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ALPHA_DIR, "skills-code", "test-skill")
			const destSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-code")

			// Setup: skill exists in generic skills directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists
			expect(skillsManager.getSkill("test-skill", "global")).toBeDefined()

			// Move the skill to code mode
			await skillsManager.moveSkill("test-skill", "global", undefined, "code")

			expect(mockMkdir).toHaveBeenCalledWith(destSkillsDir, { recursive: true })
			expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
		})

		it("should move a skill from one mode to another", async () => {
			const sourceSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ALPHA_DIR, "skills-architect", "test-skill")
			const destSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-architect")

			// Setup: skill exists in code mode directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists with mode
			expect(skillsManager.getSkill("test-skill", "global", "code")).toBeDefined()

			// Move the skill to architect mode
			await skillsManager.moveSkill("test-skill", "global", "code", "architect")

			expect(mockMkdir).toHaveBeenCalledWith(destSkillsDir, { recursive: true })
			expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
		})

		it("should move a skill from mode-specific to generic directory", async () => {
			const sourceSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(globalSkillsDir, "test-skill")

			// Setup: skill exists in code mode directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists with mode
			expect(skillsManager.getSkill("test-skill", "global", "code")).toBeDefined()

			// Move the skill to generic (no mode)
			await skillsManager.moveSkill("test-skill", "global", "code", undefined)

			expect(mockMkdir).toHaveBeenCalledWith(globalSkillsDir, { recursive: true })
			expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
		})

		it("should not do anything when source and destination modes are the same", async () => {
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			const testSkillDir = p(globalSkillsDir, "test-skill")
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === p(testSkillDir, "SKILL.md")
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			// Try to move skill to the same mode (undefined -> undefined)
			await skillsManager.moveSkill("test-skill", "global", undefined, undefined)

			// Should not call rename
			expect(mockRename).not.toHaveBeenCalled()
		})

		it("should throw error if skill does not exist", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			await expect(skillsManager.moveSkill("non-existent", "global", undefined, "code")).rejects.toThrow(
				"not found",
			)
		})

		it("should throw error if skill already exists at destination", async () => {
			const sourceDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ALPHA_DIR, "skills-code", "test-skill")
			const destSkillMd = p(destDir, "SKILL.md")

			// Setup: skill exists in both locations
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in both source and destination
				if (file === testSkillMd) return true
				if (file === destSkillMd) return true
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			await expect(skillsManager.moveSkill("test-skill", "global", undefined, "code")).rejects.toThrow(
				"already exists",
			)
		})

		it("should clean up empty source skills directory after moving", async () => {
			const sourceSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ALPHA_DIR, "skills-architect", "test-skill")
			const destSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-architect")

			// Setup: skill exists in code mode directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			// Track readdir calls - return skill for discovery, empty for cleanup check
			let readdirCallCount = 0
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					readdirCallCount++
					// First call is for discovery, return the skill
					// Second call is for cleanup check after move, return empty
					if (readdirCallCount === 1) {
						return ["test-skill"]
					}
					return []
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Move the skill to architect mode
			await skillsManager.moveSkill("test-skill", "global", "code", "architect")

			// Verify empty directory was cleaned up
			expect(mockRmdir).toHaveBeenCalledWith(sourceSkillsDir)
		})

		it("should not clean up source skills directory if it still has other skills", async () => {
			const sourceSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ALPHA_DIR, "skills-architect", "test-skill")
			const destSkillsDir = p(GLOBAL_ALPHA_DIR, "skills-architect")

			// Setup: skill exists in code mode directory along with another skill
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			// Track readdir calls - return skill for discovery, non-empty for cleanup check
			let readdirCallCount = 0
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					readdirCallCount++
					// First call is for discovery
					if (readdirCallCount === 1) {
						return ["test-skill", "another-skill"]
					}
					// Second call for cleanup - still has another skill
					return ["another-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir || pathArg === p(sourceSkillsDir, "another-skill")) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				if (file === p(sourceSkillsDir, "another-skill", "SKILL.md")) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Move the skill to architect mode
			await skillsManager.moveSkill("test-skill", "global", "code", "architect")

			// Verify directory was NOT cleaned up (still has other skills)
			expect(mockRmdir).not.toHaveBeenCalled()
		})
	})
})
