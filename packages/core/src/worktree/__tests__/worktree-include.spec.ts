import * as fs from "fs/promises"
import { writeFileSync } from "fs"
import * as path from "path"
import * as os from "os"
import { execFile } from "child_process"
import { promisify } from "util"

import { WorktreeIncludeService } from "../worktree-include.js"

const execFileAsync = promisify(execFile)

async function execGit(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" })
	return stdout
}

describe("WorktreeIncludeService", () => {
	let service: WorktreeIncludeService
	let tempDir: string

	beforeEach(async () => {
		service = new WorktreeIncludeService()
		// Create a temp directory for each test
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "worktree-test-"))
	})

	afterEach(async () => {
		// Clean up temp directory
		try {
			await fs.rm(tempDir, { recursive: true })
		} catch {
			// Ignore cleanup errors
		}
	})

	describe("hasWorktreeInclude", () => {
		it("should return true when .worktreeinclude exists", async () => {
			await fs.writeFile(path.join(tempDir, ".worktreeinclude"), "node_modules")

			const result = await service.hasWorktreeInclude(tempDir)

			expect(result).toBe(true)
		})

		it("should return false when .worktreeinclude does not exist", async () => {
			const result = await service.hasWorktreeInclude(tempDir)

			expect(result).toBe(false)
		})

		it("should return false for non-existent directory", async () => {
			const result = await service.hasWorktreeInclude("/non/existent/path")

			expect(result).toBe(false)
		})
	})

	describe("branchHasWorktreeInclude", () => {
		it("should detect .worktreeinclude on the specified branch", async () => {
			const repoDir = path.join(tempDir, "repo")
			await fs.mkdir(repoDir, { recursive: true })

			await execGit(repoDir, ["init"])
			await execGit(repoDir, ["config", "user.name", "Test User"])
			await execGit(repoDir, ["config", "user.email", "test@example.com"])

			await fs.writeFile(path.join(repoDir, "README.md"), "test")
			await execGit(repoDir, ["add", "README.md"])
			await execGit(repoDir, ["commit", "-m", "init"])

			const baseBranch = (await execGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()

			expect(await service.branchHasWorktreeInclude(repoDir, baseBranch)).toBe(false)

			await execGit(repoDir, ["checkout", "-b", "with-include"])
			await fs.writeFile(path.join(repoDir, ".worktreeinclude"), "node_modules")
			await execGit(repoDir, ["add", ".worktreeinclude"])
			await execGit(repoDir, ["commit", "-m", "add include"])

			expect(await service.branchHasWorktreeInclude(repoDir, "with-include")).toBe(true)
		}, 30_000)
	})

	describe("getStatus", () => {
		it("should return correct status when both files exist", async () => {
			const gitignoreContent = "node_modules\n.env\ndist"
			await fs.writeFile(path.join(tempDir, ".worktreeinclude"), "node_modules")
			await fs.writeFile(path.join(tempDir, ".gitignore"), gitignoreContent)

			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(true)
			expect(result.hasGitignore).toBe(true)
			expect(result.gitignoreContent).toBe(gitignoreContent)
		})

		it("should return correct status when only .gitignore exists", async () => {
			const gitignoreContent = "node_modules\n.env"
			await fs.writeFile(path.join(tempDir, ".gitignore"), gitignoreContent)

			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(false)
			expect(result.hasGitignore).toBe(true)
			expect(result.gitignoreContent).toBe(gitignoreContent)
		})

		it("should return correct status when only .worktreeinclude exists", async () => {
			await fs.writeFile(path.join(tempDir, ".worktreeinclude"), "node_modules")

			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(true)
			expect(result.hasGitignore).toBe(false)
			expect(result.gitignoreContent).toBeUndefined()
		})

		it("should return correct status when neither file exists", async () => {
			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(false)
			expect(result.hasGitignore).toBe(false)
			expect(result.gitignoreContent).toBeUndefined()
		})
	})

	describe("createWorktreeInclude", () => {
		it("should create .worktreeinclude file with specified content", async () => {
			const content = "node_modules\n.env\ndist"

			await service.createWorktreeInclude(tempDir, content)

			const fileContent = await fs.readFile(path.join(tempDir, ".worktreeinclude"), "utf-8")
			expect(fileContent).toBe(content)
		})

		it("preserves an existing .worktreeinclude file when a stale create request arrives", async () => {
			await fs.writeFile(path.join(tempDir, ".worktreeinclude"), "old content")

			await expect(service.createWorktreeInclude(tempDir, "new content")).rejects.toMatchObject({
				code: "EEXIST",
			})

			const fileContent = await fs.readFile(path.join(tempDir, ".worktreeinclude"), "utf-8")
			expect(fileContent).toBe("old content")
		})
	})

	// These integrations launch native robocopy/cp processes; cold Windows CI startup can exceed the unit-test deadline.
	describe("copyWorktreeIncludeFiles", { timeout: 30_000 }, () => {
		let sourceDir: string
		let targetDir: string

		beforeEach(async () => {
			sourceDir = path.join(tempDir, "source")
			targetDir = path.join(tempDir, "target")
			await fs.mkdir(sourceDir, { recursive: true })
			await fs.mkdir(targetDir, { recursive: true })
		})

		it("should return empty array when no .worktreeinclude exists", async () => {
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir, undefined, undefined, {
				requireComplete: true,
			})

			expect(result).toEqual([])
		})

		it("should return empty array when no .gitignore exists", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir, undefined, undefined, {
				requireComplete: true,
			})

			expect(result).toEqual([])
		})

		it("requires readable include configuration for managed worktrees", async () => {
			await fs.mkdir(path.join(sourceDir, ".worktreeinclude"))
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules")

			await expect(
				service.copyWorktreeIncludeFiles(sourceDir, targetDir, undefined, undefined, { requireComplete: true }),
			).rejects.toThrow('Failed to read worktree include configuration ".worktreeinclude"')
			await expect(service.copyWorktreeIncludeFiles(sourceDir, targetDir)).resolves.toEqual([])
		})

		it("preserves tracked files from the target branch when include paths collide", async () => {
			await execGit(sourceDir, ["init"])
			await execGit(sourceDir, ["config", "user.name", "Test User"])
			await execGit(sourceDir, ["config", "user.email", "test@example.com"])
			await execGit(sourceDir, ["commit", "--allow-empty", "-m", "source base"])
			const base = (await execGit(sourceDir, ["rev-parse", "HEAD"])).trim()
			await execGit(sourceDir, ["switch", "-c", "tracked-target"])
			await fs.mkdir(path.join(sourceDir, "assets"))
			await fs.writeFile(path.join(sourceDir, "config.txt"), "tracked configuration")
			await fs.writeFile(path.join(sourceDir, "assets", "config.txt"), "tracked nested configuration")
			await execGit(sourceDir, ["add", "."])
			await execGit(sourceDir, ["commit", "-m", "tracked target files"])
			await execGit(sourceDir, ["switch", "-c", "copy-source", base])
			await execGit(sourceDir, ["worktree", "add", targetDir, "tracked-target"])
			const patterns = "config.txt\nassets/\nclean.txt"
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), patterns)
			await fs.writeFile(path.join(sourceDir, ".gitignore"), patterns)
			await fs.mkdir(path.join(sourceDir, "assets"))
			await fs.writeFile(path.join(sourceDir, "config.txt"), "local configuration")
			await fs.writeFile(path.join(sourceDir, "assets", "config.txt"), "local nested configuration")
			await fs.writeFile(path.join(sourceDir, "clean.txt"), "no collision")

			expect(await service.copyWorktreeIncludeFiles(sourceDir, targetDir)).toEqual(["clean.txt"])
			expect(await fs.readFile(path.join(targetDir, "config.txt"), "utf8")).toBe("tracked configuration")
			expect(await fs.readFile(path.join(targetDir, "assets", "config.txt"), "utf8")).toBe(
				"tracked nested configuration",
			)
			expect(await fs.readFile(path.join(targetDir, "clean.txt"), "utf8")).toBe("no collision")
			expect(await fs.readdir(path.join(targetDir, "assets"))).toEqual(["config.txt"])
		})

		it("preserves a destination created after discovery and fails a strict copy", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "config.txt")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "config.txt")
			await fs.writeFile(path.join(sourceDir, "config.txt"), "include source")
			const destination = path.join(targetDir, "config.txt")
			const onProgress = vi.fn().mockImplementationOnce(() => {
				writeFileSync(destination, "new destination", { flag: "wx" })
			})

			await expect(
				service.copyWorktreeIncludeFiles(sourceDir, targetDir, onProgress, undefined, {
					requireComplete: true,
				}),
			).rejects.toMatchObject({ cause: { code: "EEXIST" } })
			expect(await fs.readFile(destination, "utf8")).toBe("new destination")
		})

		it("rejects aliased destination parents before creating any folders or copying files", async () => {
			const outside = path.join(tempDir, "outside")
			const sourceParent = path.join(sourceDir, "branch-path", "new-folder")
			await fs.mkdir(outside)
			await fs.writeFile(path.join(outside, "sentinel.txt"), "outside contents")
			await fs.symlink(
				outside,
				path.join(targetDir, "branch-path"),
				process.platform === "win32" ? "junction" : "dir",
			)
			await fs.mkdir(path.join(sourceParent, "assets"), { recursive: true })
			await fs.writeFile(path.join(sourceParent, "config.txt"), "include source")
			await fs.writeFile(path.join(sourceParent, "assets", "data.txt"), "asset source")
			const patterns = "branch-path/new-folder/config.txt\nbranch-path/new-folder/assets/"
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), patterns)
			await fs.writeFile(path.join(sourceDir, ".gitignore"), patterns)

			await expect(service.copyWorktreeIncludeFiles(sourceDir, targetDir)).resolves.toEqual([])
			await expect(
				service.copyWorktreeIncludeFiles(sourceDir, targetDir, undefined, undefined, { requireComplete: true }),
			).rejects.toMatchObject({ cause: { message: "The worktree include destination parent changed" } })
			expect(await fs.readdir(outside)).toEqual(["sentinel.txt"])
			expect(await fs.readFile(path.join(outside, "sentinel.txt"), "utf8")).toBe("outside contents")
		})

		it("should return empty array when patterns do not match", async () => {
			// .worktreeinclude wants node_modules, .gitignore only ignores .env
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), ".env")
			await fs.mkdir(path.join(sourceDir, "node_modules"), { recursive: true })

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toEqual([])
		})

		it("should copy files that match both patterns", async () => {
			// Both files include node_modules
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules")
			// Create a file in node_modules
			await fs.mkdir(path.join(sourceDir, "node_modules"), { recursive: true })
			await fs.writeFile(path.join(sourceDir, "node_modules", "package.json"), '{"name": "test"}')

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toContain("node_modules")
			// Verify the file was copied
			const copiedContent = await fs.readFile(path.join(targetDir, "node_modules", "package.json"), "utf-8")
			expect(copiedContent).toBe('{"name": "test"}')
		})

		it.each([
			["node_modules/", "node_modules"],
			["node_modules", "node_modules/"],
			["node_modules/", "node_modules/"],
		])("copies directory-only patterns from %s and %s", async (includePattern, ignorePattern) => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), includePattern)
			await fs.writeFile(path.join(sourceDir, ".gitignore"), ignorePattern)
			await fs.mkdir(path.join(sourceDir, "node_modules"))
			await fs.writeFile(path.join(sourceDir, "node_modules", "dependency.js"), "export const value = 1")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toEqual(["node_modules"])
			expect(await fs.readFile(path.join(targetDir, "node_modules", "dependency.js"), "utf8")).toBe(
				"export const value = 1",
			)
		})

		it("does not match files with directory-only patterns", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules/")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules/")
			await fs.writeFile(path.join(sourceDir, "node_modules"), "a file, not a directory")

			expect(await service.copyWorktreeIncludeFiles(sourceDir, targetDir)).toEqual([])
			await expect(fs.access(path.join(targetDir, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" })
		})

		it("should only copy intersection of patterns", async () => {
			// .worktreeinclude: node_modules, dist
			// .gitignore: node_modules, .env
			// Only node_modules should be copied (intersection)
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules\ndist")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules\n.env")
			await fs.mkdir(path.join(sourceDir, "node_modules"), { recursive: true })
			await fs.mkdir(path.join(sourceDir, "dist"), { recursive: true })
			await fs.writeFile(path.join(sourceDir, ".env"), "SECRET=123")
			await fs.writeFile(path.join(sourceDir, "node_modules", "test.txt"), "test")
			await fs.writeFile(path.join(sourceDir, "dist", "main.js"), "console.log('dist')")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			// Only node_modules should be in the result (matches both)
			expect(result).toContain("node_modules")
			expect(result).not.toContain("dist") // only in .worktreeinclude
			expect(result).not.toContain(".env") // only in .gitignore

			// Verify node_modules was copied
			const nodeModulesExists = await fs
				.access(path.join(targetDir, "node_modules"))
				.then(() => true)
				.catch(() => false)
			expect(nodeModulesExists).toBe(true)

			// Verify dist was NOT copied
			const distExists = await fs
				.access(path.join(targetDir, "dist"))
				.then(() => true)
				.catch(() => false)
			expect(distExists).toBe(false)
		})

		it("should skip .git directory", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), ".git")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), ".git")
			await fs.mkdir(path.join(sourceDir, ".git"), { recursive: true })
			await fs.writeFile(path.join(sourceDir, ".git", "config"), "[core]")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).not.toContain(".git")
		})

		it("should copy single files", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), ".env.local")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), ".env.local")
			await fs.writeFile(path.join(sourceDir, ".env.local"), "LOCAL_VAR=value")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toContain(".env.local")
			const copiedContent = await fs.readFile(path.join(targetDir, ".env.local"), "utf-8")
			expect(copiedContent).toBe("LOCAL_VAR=value")
		})

		it("copies nested matches while respecting negations in either pattern file", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "packages/*/*.env\n!packages/app/excluded.env")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "*.env\n!packages/app/public.env")
			await fs.mkdir(path.join(sourceDir, "packages", "app"), { recursive: true })
			for (const name of ["private.env", "excluded.env", "public.env"]) {
				await fs.writeFile(path.join(sourceDir, "packages", "app", name), name)
			}

			expect(await service.copyWorktreeIncludeFiles(sourceDir, targetDir)).toEqual(["packages/app/private.env"])
			expect(await fs.readFile(path.join(targetDir, "packages", "app", "private.env"), "utf8")).toBe(
				"private.env",
			)
			await expect(fs.access(path.join(targetDir, "packages", "app", "excluded.env"))).rejects.toMatchObject({
				code: "ENOENT",
			})
			await expect(fs.access(path.join(targetDir, "packages", "app", "public.env"))).rejects.toMatchObject({
				code: "ENOENT",
			})
		})

		it("copies nested directory-only matches without requiring their parents to match", async () => {
			const included = path.join(sourceDir, "packages", "app", "dependencies")
			await fs.mkdir(included, { recursive: true })
			await fs.writeFile(path.join(included, "dependency.js"), "module contents")
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "packages/*/dependencies/")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "dependencies/")

			expect(await service.copyWorktreeIncludeFiles(sourceDir, targetDir)).toEqual(["packages/app/dependencies"])
			expect(
				await fs.readFile(path.join(targetDir, "packages", "app", "dependencies", "dependency.js"), "utf8"),
			).toBe("module contents")
		})

		it("does not traverse symlinks or nested Git metadata to discover matching files", async () => {
			const outside = path.join(tempDir, "outside")
			await fs.mkdir(outside)
			await fs.writeFile(path.join(outside, "private.env"), "outside contents")
			await fs.mkdir(path.join(sourceDir, "packages", ".git"), { recursive: true })
			await fs.writeFile(path.join(sourceDir, "packages", ".git", "private.env"), "git metadata")
			await fs.symlink(
				outside,
				path.join(sourceDir, "packages", "linked"),
				process.platform === "win32" ? "junction" : "dir",
			)
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "**/*.env")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "*.env")

			expect(await service.copyWorktreeIncludeFiles(sourceDir, targetDir)).toEqual([])
			expect(await fs.readdir(targetDir)).toEqual([])
			expect(await fs.readFile(path.join(outside, "private.env"), "utf8")).toBe("outside contents")
		})

		it.skipIf(process.platform !== "win32")("does not follow a junction inside a copied directory", async () => {
			const outside = path.join(tempDir, "outside")
			const dependencies = path.join(sourceDir, "dependencies")
			await fs.mkdir(outside)
			await fs.mkdir(dependencies)
			const canary = path.join(outside, "private.env")
			await fs.writeFile(canary, "outside contents")
			await fs.writeFile(path.join(dependencies, "dependency.js"), "dependency contents")
			await fs.symlink(outside, path.join(dependencies, "linked"), "junction")
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "dependencies/\n")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "dependencies/\n")

			expect(await service.copyWorktreeIncludeFiles(sourceDir, targetDir)).toEqual(["dependencies"])
			const copied = path.join(targetDir, "dependencies")
			expect(await fs.readFile(path.join(copied, "dependency.js"), "utf8")).toBe("dependency contents")
			await expect(fs.lstat(path.join(copied, "linked"))).rejects.toMatchObject({ code: "ENOENT" })
			expect(await fs.readFile(canary, "utf8")).toBe("outside contents")
		})

		it("fails explicitly when nested discovery exceeds its depth bound", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "**/*.env")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "*.env")
			const nested = path.join(sourceDir, ...Array.from({ length: 65 }, () => "d"))
			await fs.mkdir(nested, { recursive: true })
			await fs.writeFile(path.join(nested, "private.env"), "too deep")

			await expect(service.copyWorktreeIncludeFiles(sourceDir, targetDir)).rejects.toThrow(/depth/i)
			expect(await fs.readdir(targetDir)).toEqual([])
		})

		it("should ignore comment lines in pattern files", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "# comment\nnode_modules\n# another comment")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules")
			await fs.mkdir(path.join(sourceDir, "node_modules"), { recursive: true })

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toContain("node_modules")
		})

		it("should call progress callback with bytesCopied progress", async () => {
			// Set up files to copy
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules\n.env.local")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules\n.env.local")
			await fs.mkdir(path.join(sourceDir, "node_modules"), { recursive: true })
			await fs.writeFile(path.join(sourceDir, "node_modules", "test.txt"), "test")
			await fs.writeFile(path.join(sourceDir, ".env.local"), "LOCAL_VAR=value")

			const progressCalls: Array<{ bytesCopied: number; itemName: string }> = []
			const onProgress = vi.fn((progress: { bytesCopied: number; itemName: string }) => {
				progressCalls.push({ ...progress })
			})

			await service.copyWorktreeIncludeFiles(sourceDir, targetDir, onProgress)

			// Should be called multiple times (initial + after each copy)
			expect(onProgress).toHaveBeenCalled()

			// bytesCopied should increase over time
			expect(progressCalls.length).toBeGreaterThan(0)
			const finalCall = progressCalls[progressCalls.length - 1]
			expect(finalCall?.bytesCopied).toBeGreaterThan(0)

			// Each call should have an item name
			expect(progressCalls.every((p) => typeof p.itemName === "string")).toBe(true)
		})

		it("should not fail when progress callback is not provided", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules")
			await fs.mkdir(path.join(sourceDir, "node_modules"), { recursive: true })

			const scheduleTimer = vi.spyOn(globalThis, "setTimeout")
			try {
				await expect(service.copyWorktreeIncludeFiles(sourceDir, targetDir)).resolves.toEqual(["node_modules"])
				expect(scheduleTimer).not.toHaveBeenCalledWith(expect.any(Function), 500)
			} finally {
				scheduleTimer.mockRestore()
			}
		})
	})
})
