import { execFile } from "child_process"
import crypto from "crypto"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { promisify } from "util"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ManagedSubagentWorktreeService, type ManagedWorkerCreationOptions } from "../managed-subagent-worktree.js"

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>()
	return { ...actual, copyFile: vi.fn(actual.copyFile) }
})

const execFileAsync = promisify(execFile)
const WORKTREE_TEST_TIMEOUT_MS = 30_000

describe("ManagedSubagentWorktreeService", () => {
	let root: string
	let repo: string
	let storage: string
	let service: ManagedSubagentWorktreeService

	const git = async (args: string[], cwd = repo) =>
		String((await execFileAsync("git", args, { cwd, encoding: "utf8" })).stdout).trim()
	const write = async (relativePath: string, content: string | Buffer) => {
		const target = path.join(repo, relativePath)
		await fs.mkdir(path.dirname(target), { recursive: true })
		await fs.writeFile(target, content)
	}

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-worker-"))
		repo = path.join(root, "repo with spaces")
		storage = path.join(root, "extension storage")
		await fs.mkdir(repo, { recursive: true })
		await git(["init"])
		await git(["config", "user.name", "Test User"])
		await git(["config", "user.email", "test@example.com"])
		await write("src/value.txt", "base\n")
		await write("keep.txt", "keep\n")
		await git(["add", "-A"])
		await git(["commit", "-m", "initial"])
		service = new ManagedSubagentWorktreeService()
	}, WORKTREE_TEST_TIMEOUT_MS)

	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(root, { recursive: true, force: true })
	}, WORKTREE_TEST_TIMEOUT_MS)

	it(
		"captures staged and committed Worker edits without changing the parent's branch or index",
		async () => {
			await git(["config", "core.autocrlf", "false"])
			const parentHead = await git(["rev-parse", "HEAD"])
			const parentBranch = await git(["branch", "--show-current"])
			const parentIndex = await git(["diff", "--cached", "--binary"])
			const prepared = await service.create(storage, "worker-git", await service.validateScope(repo, ["src"]))
			await git(["switch", "-c", "worker-implementation"], prepared.workspacePath)
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "committed worker edit\n")
			await git(["add", "src/value.txt"], prepared.workspacePath)
			await git(["commit", "-m", "worker implementation"], prepared.workspacePath)
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "final worker edit\n")
			await git(["add", "src/value.txt"], prepared.workspacePath)

			const captured = await service.capture(storage, prepared.artifact.id)
			expect(captured.status).toBe("pending_review")
			expect(captured.changes.map((change) => change.path)).toEqual(["src/value.txt"])
			await service.apply(storage, captured.id)
			expect(await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).toBe("final worker edit\n")
			expect(await git(["rev-parse", "HEAD"])).toBe(parentHead)
			expect(await git(["branch", "--show-current"])).toBe(parentBranch)
			expect(await git(["diff", "--cached", "--binary"])).toBe(parentIndex)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it.skipIf(process.platform !== "win32").each([202, 218])(
		"uses long Windows storage length %i with spaces for nested Workers without changing Git configuration",
		async (storageLength) => {
			let longStorage = path.join(await fs.realpath(root), "long storage")
			while (longStorage.length < storageLength) {
				const remaining = storageLength - longStorage.length
				const componentLength = remaining > 63 ? Math.min(62, remaining - 3) : remaining - 1
				if (componentLength < 1) throw new Error("Test storage path cannot fit another component")
				longStorage = path.join(longStorage, "s".repeat(componentLength))
			}
			expect(longStorage.length).toBe(storageLength)
			expect(Math.max(...longStorage.split(path.sep).map((part) => part.length))).toBeLessThanOrEqual(62)
			await fs.mkdir(longStorage, { recursive: true })
			await fs.writeFile(path.join(longStorage, "external.txt"), "keep\n")
			await git(["config", "core.longpaths", "false"])
			await write("src/value.txt", "staged\n")
			await git(["add", "src/value.txt"])
			await write("src/value.txt", "working\n")
			const indexBefore = await git(["diff", "--cached", "--binary"])
			const headBefore = await git(["rev-parse", "HEAD"])
			const validated = await service.validateScope(path.join(repo, "src"), ["value.txt"])
			const prepared = await service.create(longStorage, "long-path-worker", validated)
			const physicalWorktree = await fs.realpath(prepared.artifact.worktreePath!)
			try {
				expect(
					path.join(longStorage, "subagent-change-sets", prepared.artifact.id, "snapshot.index").length,
				).toBe(storageLength + 73)
				expect((await fs.realpath(prepared.workspacePath)).length).toBeLessThan(220)
				expect(
					(await new ManagedSubagentWorktreeService().load(longStorage, prepared.artifact.id)).worktreePath,
				).toBe(prepared.artifact.worktreePath)
				expect(
					(await fs.readFile(path.join(prepared.workspacePath, "value.txt"), "utf8")).replace(/\r\n/g, "\n"),
				).toBe("working\n")
				const nestedScope = await service.validateScope(prepared.workspacePath, ["value.txt"])
				expect(nestedScope.logicalWorkspace).toBe(await fs.realpath(prepared.workspacePath))
				expect(nestedScope.gitRelativeFileScope).toEqual(["src/value.txt"])
				const nested = await service.create(longStorage, "nested-long-path-worker", nestedScope)
				try {
					await fs.writeFile(path.join(nested.workspacePath, "value.txt"), "worker\n")
					const nestedArtifact = await service.capture(longStorage, nested.artifact.id)
					expect(nestedArtifact).toMatchObject({
						status: "pending_review",
						changes: [expect.objectContaining({ path: "src/value.txt" })],
					})
					expect(nestedArtifact.worktreePath).toBeUndefined()
					expect(nestedArtifact.error).toBeUndefined()
					await expect(fs.stat(nested.artifact.worktreePath!)).rejects.toMatchObject({ code: "ENOENT" })
					expect(await service.apply(longStorage, nested.artifact.id)).toEqual({ status: "applied" })
				} finally {
					await service.deleteArtifact(longStorage, nested.artifact.id)
				}
				const artifact = await service.capture(longStorage, prepared.artifact.id)
				expect(artifact.status, artifact.error).toBe("pending_review")
				expect(artifact.worktreePath).toBeUndefined()
				expect(artifact.error).toBeUndefined()
				await expect(fs.stat(prepared.artifact.worktreePath!)).rejects.toMatchObject({ code: "ENOENT" })
				expect(artifact.changes.map((change) => change.path)).toEqual(["src/value.txt"])
				expect(await service.apply(longStorage, artifact.id)).toEqual({ status: "applied" })
				expect((await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
					"worker\n",
				)
				expect(await git(["diff", "--cached", "--binary"])).toBe(indexBefore)
				expect(await git(["rev-parse", "HEAD"])).toBe(headBefore)
				expect(await git(["config", "--local", "core.longpaths"])).toBe("false")
				expect(await git(["worktree", "list", "--porcelain"])).not.toContain(
					physicalWorktree.replace(/\\/g, "/"),
				)
				expect(await fs.readFile(path.join(longStorage, "external.txt"), "utf8")).toBe("keep\n")
			} finally {
				await service.deleteArtifact(longStorage, prepared.artifact.id)
			}
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"removes owned startup artifacts when baseline snapshotting fails before worktree registration",
		async () => {
			const validated = await service.validateScope(repo, ["src"])
			const gitDirectory = path.join(repo, ".git")
			const savedGitDirectory = path.join(root, "saved-git")
			await fs.mkdir(storage, { recursive: true })
			await fs.writeFile(path.join(storage, "external.txt"), "keep\n")
			await fs.rename(gitDirectory, savedGitDirectory)
			try {
				await expect(service.create(storage, "snapshot-failure-worker", validated)).rejects.toThrow(
					"not a git repository",
				)
				expect(await fs.readdir(path.join(storage, "subagent-change-sets"))).toEqual([])
				expect(await fs.readdir(path.join(storage, "subagent-worktrees"))).toEqual([])
				expect(await fs.readFile(path.join(storage, "external.txt"), "utf8")).toBe("keep\n")
			} finally {
				await fs.rename(savedGitDirectory, gitDirectory)
			}
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"removes the registered checkout and owned artifacts after a partial include copy",
		async () => {
			await write(".gitignore", "a-include.txt\nb-include.txt\n")
			await write(".worktreeinclude", "a-include.txt\nb-include.txt\n")
			await write("a-include.txt", "copied before failure\n")
			await write("b-include.txt", "still in source\n")
			const validated = await service.validateScope(repo, ["src"])
			const headBefore = await git(["rev-parse", "HEAD"])
			const worktreesBefore = await git(["worktree", "list", "--porcelain"])
			await fs.mkdir(storage, { recursive: true })
			await fs.writeFile(path.join(storage, "external.txt"), "keep\n")
			const { copyFile } = await vi.importActual<typeof fs>("fs/promises")
			const failure = Object.assign(new Error("include failed"), { code: "EACCES" })
			await vi.mocked(fs.copyFile).withImplementation(
				async (source, target, mode) => {
					if (path.basename(String(source)) === "b-include.txt") {
						const applied = path.join(path.dirname(String(target)), "a-include.txt")
						expect(await fs.readFile(applied, "utf8")).toBe("copied before failure\n")
						throw failure
					}
					await copyFile(source, target, mode)
				},
				async () => {
					await expect(service.create(storage, "inclusion-failure-worker", validated)).rejects.toMatchObject({
						message: expect.stringContaining("b-include.txt"),
						cause: failure,
					})
				},
			)
			expect(await fs.readdir(path.join(storage, "subagent-change-sets"))).toEqual([])
			expect(await fs.readdir(path.join(storage, "subagent-worktrees"))).toEqual([])
			expect(await git(["worktree", "list", "--porcelain"])).toBe(worktreesBefore)
			expect(await git(["rev-parse", "HEAD"])).toBe(headBefore)
			expect(await fs.readFile(path.join(storage, "external.txt"), "utf8")).toBe("keep\n")
			expect(await fs.readFile(path.join(repo, "b-include.txt"), "utf8")).toBe("still in source\n")
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it.each(["artifact", "checkout"] as const)(
		"preserves an existing %s directory when startup cannot claim ownership",
		async (collision) => {
			const id = "00000000-0000-4000-8000-000000000001"
			const existing = path.join(
				storage,
				collision === "artifact" ? "subagent-change-sets" : "subagent-worktrees",
				id,
			)
			await fs.mkdir(existing, { recursive: true })
			await fs.writeFile(path.join(existing, "external.txt"), "keep\n")
			const worktreesBefore = await git(["worktree", "list", "--porcelain"])
			const validated = await service.validateScope(repo, ["src"])
			vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(id)
			await expect(service.create(storage, "collision-worker", validated)).rejects.toMatchObject({
				code: "EEXIST",
			})
			expect(await fs.readdir(existing)).toEqual(["external.txt"])
			expect(await fs.readFile(path.join(existing, "external.txt"), "utf8")).toBe("keep\n")
			expect(await git(["worktree", "list", "--porcelain"])).toBe(worktreesBefore)
			if (collision === "checkout")
				expect(await fs.readdir(path.join(storage, "subagent-change-sets"))).toEqual([])
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"snapshots a dirty checkout without changing the parent branch or index, then applies unstaged",
		async () => {
			await write("src/value.txt", "staged\n")
			await git(["add", "src/value.txt"])
			await write("src/value.txt", "working\n")
			await write("src/untracked.txt", "untracked\n")
			const branchBefore = await git(["rev-parse", "--abbrev-ref", "HEAD"])
			const indexBefore = await git(["diff", "--cached", "--binary"])
			const statusBefore = await git(["status", "--porcelain=v1"])

			const validated = await service.validateScope(repo, ["src"])
			const prepared = await service.create(storage, "worker-1", validated)
			expect(
				(await fs.readFile(path.join(prepared.workspacePath, "src/value.txt"), "utf8")).replace(/\r\n/g, "\n"),
			).toBe("working\n")
			expect(
				(await fs.readFile(path.join(prepared.workspacePath, "src/untracked.txt"), "utf8")).replace(
					/\r\n/g,
					"\n",
				),
			).toBe("untracked\n")
			expect(await git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe(branchBefore)
			expect(await git(["diff", "--cached", "--binary"])).toBe(indexBefore)
			expect(await git(["status", "--porcelain=v1"])).toBe(statusBefore)

			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "worker\n")
			await fs.writeFile(path.join(prepared.workspacePath, "src/new.bin"), Buffer.from([0, 1, 2, 255]))
			const artifact = await service.capture(storage, prepared.artifact.id)
			expect(artifact.status).toBe("pending_review")
			expect(artifact.changes.map((change) => change.path).sort()).toEqual(["src/new.bin", "src/value.txt"])
			expect((await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"working\n",
			)

			expect(await service.apply(storage, artifact.id)).toEqual({ status: "applied" })
			expect(await service.apply(storage, artifact.id)).toEqual({ status: "applied" })
			expect((await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"worker\n",
			)
			expect(await fs.readFile(path.join(repo, "src/new.bin"))).toEqual(Buffer.from([0, 1, 2, 255]))
			expect(await git(["diff", "--cached", "--binary"])).toBe(indexBefore)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"allows a host-selected whole-workspace scope while rejecting the same scope from legacy callers",
		async () => {
			await expect(service.validateScope(repo, ["."])).rejects.toThrow("traversal")
			const validated = await service.validateScope(repo, ["."], { allowWorkspaceRoot: true })
			const prepared = await service.create(storage, "whole-workspace-worker", validated)
			await fs.writeFile(path.join(prepared.workspacePath, "keep.txt"), "changed\n")
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "changed\n")
			const artifact = await service.capture(storage, prepared.artifact.id)
			expect(artifact.status).toBe("pending_review")
			expect(artifact.changes.map((change) => change.path).sort()).toEqual(["keep.txt", "src/value.txt"])
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"recovers an exact patch that landed before applied metadata was persisted",
		async () => {
			const validated = await service.validateScope(repo, ["src/value.txt"])
			const prepared = await service.create(storage, "worker-recovery", validated)
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "worker recovery\n")
			const artifact = await service.capture(storage, prepared.artifact.id)
			const patchPath = path.join(storage, "subagent-change-sets", artifact.id, artifact.patchFile!)

			await git(["apply", "--binary", "--whitespace=nowarn", patchPath])
			expect((await service.load(storage, artifact.id)).status).toBe("pending_review")

			expect(await service.apply(storage, artifact.id)).toEqual({ status: "applied" })
			expect((await service.load(storage, artifact.id)).status).toBe("applied")
			expect((await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"worker recovery\n",
			)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"snapshots and applies in an initialized repository before its first commit",
		async () => {
			repo = path.join(root, "unborn repo")
			await fs.mkdir(repo, { recursive: true })
			await git(["init"])
			await write("README.md", "uncommitted baseline\n")
			const branchBefore = await git(["symbolic-ref", "--short", "HEAD"])
			const indexBefore = await git(["ls-files", "--stage"])

			const validated = await service.validateScope(repo, ["docs/subagent-worker-smoke-test.md"])
			expect(validated.fileWriteScope).toEqual(["docs/subagent-worker-smoke-test.md"])
			const prepared = await service.create(storage, "worker-unborn", validated)
			expect(
				(await fs.readFile(path.join(prepared.workspacePath, "README.md"), "utf8")).replace(/\r\n/g, "\n"),
			).toBe("uncommitted baseline\n")

			await fs.mkdir(path.join(prepared.workspacePath, "docs"), { recursive: true })
			await fs.writeFile(path.join(prepared.workspacePath, "docs/subagent-worker-smoke-test.md"), "worker\n")
			const artifact = await service.capture(storage, prepared.artifact.id)

			expect(artifact.status).toBe("pending_review")
			expect(artifact.changes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ status: "A", path: "docs/subagent-worker-smoke-test.md" }),
				]),
			)
			await expect(git(["rev-parse", "--verify", "HEAD"])).rejects.toThrow()
			await expect(fs.readFile(path.join(repo, "docs/subagent-worker-smoke-test.md"), "utf8")).rejects.toThrow()

			expect(await service.apply(storage, artifact.id)).toEqual({ status: "applied" })
			expect(
				(await fs.readFile(path.join(repo, "docs/subagent-worker-smoke-test.md"), "utf8")).replace(
					/\r\n/g,
					"\n",
				),
			).toBe("worker\n")
			expect(await git(["symbolic-ref", "--short", "HEAD"])).toBe(branchBefore)
			expect(await git(["ls-files", "--stage"])).toBe(indexBefore)
			await expect(git(["rev-parse", "--verify", "HEAD"])).rejects.toThrow()
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"keeps a touched-path conflict quarantined without partially applying",
		async () => {
			const validated = await service.validateScope(repo, ["src"])
			const prepared = await service.create(storage, "worker-2", validated)
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "worker\n")
			await fs.writeFile(path.join(prepared.workspacePath, "src/other.txt"), "other\n")
			const artifact = await service.capture(storage, prepared.artifact.id)
			await write("src/value.txt", "parent\n")

			const result = await service.apply(storage, artifact.id)
			expect(result.status).toBe("conflicted")
			expect(result.conflictPaths).toContain("src/value.txt")
			expect(await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).toBe("parent\n")
			await expect(fs.readFile(path.join(repo, "src/other.txt"), "utf8")).rejects.toThrow()
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"keeps a proposed deletion conflicted when the parent path becomes a directory",
		async () => {
			const prepared = await service.create(
				storage,
				"worker-directory-conflict",
				await service.validateScope(repo, ["src/value.txt"]),
			)
			await fs.unlink(path.join(prepared.workspacePath, "src/value.txt"))
			const artifact = await service.capture(storage, prepared.artifact.id)
			await fs.unlink(path.join(repo, "src/value.txt"))
			await write("src/value.txt/external.txt", "external user work\n")

			expect(await service.apply(storage, artifact.id)).toEqual({
				status: "conflicted",
				conflictPaths: ["src/value.txt"],
			})
			expect((await service.load(storage, artifact.id)).status).toBe("conflicted")
			expect(await fs.readFile(path.join(repo, "src/value.txt/external.txt"), "utf8")).toBe(
				"external user work\n",
			)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"keeps a recovered rename conflicted when its old path becomes a directory",
		async () => {
			const prepared = await service.create(
				storage,
				"worker-rename-directory-conflict",
				await service.validateScope(repo, ["src"]),
			)
			await fs.rename(
				path.join(prepared.workspacePath, "src/value.txt"),
				path.join(prepared.workspacePath, "src/renamed.txt"),
			)
			const artifact = await service.capture(storage, prepared.artifact.id)
			const patchPath = path.join(storage, "subagent-change-sets", artifact.id, artifact.patchFile!)
			await git(["apply", "--binary", "--whitespace=nowarn", patchPath])
			await write("src/value.txt/external.txt", "external user work\n")

			const result = await service.apply(storage, artifact.id)

			expect(result.status).toBe("conflicted")
			expect(result.conflictPaths).toContain("src/value.txt")
			expect((await service.load(storage, artifact.id)).status).toBe("conflicted")
			expect(await fs.readFile(path.join(repo, "src/value.txt/external.txt"), "utf8")).toBe(
				"external user work\n",
			)
			expect((await fs.readFile(path.join(repo, "src/renamed.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"base\n",
			)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it.each(["EACCES", "EIO"])(
		"does not settle or apply a deletion when reading the parent content fails with %s",
		async (code) => {
			await git(["config", "core.filemode", "false"])
			const prepared = await service.create(
				storage,
				"worker-unreadable-parent",
				await service.validateScope(repo, ["src/value.txt"]),
			)
			await fs.unlink(path.join(prepared.workspacePath, "src/value.txt"))
			const artifact = await service.capture(storage, prepared.artifact.id)
			const failure = Object.assign(new Error("Parent content could not be read"), { code })
			const gitOwner = service as unknown as {
				git(
					cwd: string,
					args: string[],
					env?: NodeJS.ProcessEnv,
					creation?: ManagedWorkerCreationOptions,
					input?: Buffer,
				): Promise<string>
			}
			const actualGit = gitOwner.git.bind(service)
			vi.spyOn(gitOwner, "git").mockImplementation(async (cwd, args, env, creation, input) => {
				if (args[0] === "hash-object" && args.includes("--path=src/value.txt")) throw failure
				return actualGit(cwd, args, env, creation, input)
			})

			await expect(service.apply(storage, artifact.id)).rejects.toBe(failure)
			expect((await service.load(storage, artifact.id)).status).toBe("pending_review")
			expect(await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).toBe("base\n")
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	for (const { phase, expectedKind } of [
		{ phase: "before", expectedKind: "file" },
		{ phase: "after", expectedKind: "file" },
		{ phase: "before", expectedKind: "symlink" },
		{ phase: "after", expectedKind: "symlink" },
	] as const) {
		it(
			`rejects a substituted ${expectedKind} in the ${phase} state even when executable bits are ignored`,
			async ({ skip }) => {
				await git(["config", "core.filemode", "false"])
				await git(["config", "core.symlinks", "true"])
				await git(["config", "core.autocrlf", "false"])
				await write("src/target.txt", "external user work\n")
				const replaceWithSymlink = async (directory: string) => {
					const file = path.join(directory, "src/value.txt")
					await fs.unlink(file)
					try {
						await fs.symlink("target.txt", file, "file")
					} catch (error) {
						if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") skip()
						throw error
					}
				}
				if (phase === "before") {
					if (expectedKind === "symlink") await replaceWithSymlink(repo)
					else await write("src/value.txt", "target.txt")
				}
				const prepared = await service.create(
					storage,
					"worker-substituted-path",
					await service.validateScope(repo, ["src/value.txt"]),
				)
				if (phase === "after" && expectedKind === "symlink") {
					await replaceWithSymlink(prepared.workspacePath)
				} else {
					await fs.unlink(path.join(prepared.workspacePath, "src/value.txt"))
					await fs.writeFile(
						path.join(prepared.workspacePath, "src/value.txt"),
						phase === "after" ? "target.txt" : "worker change\n",
					)
				}
				const artifact = await service.capture(storage, prepared.artifact.id)
				expect(artifact.changes[0]?.[phase === "before" ? "beforeMode" : "afterMode"]).toBe(
					expectedKind === "file" ? "100644" : "120000",
				)
				if (expectedKind === "file") await replaceWithSymlink(repo)
				else {
					await fs.unlink(path.join(repo, "src/value.txt"))
					await write("src/value.txt", "target.txt")
				}

				expect(await service.apply(storage, artifact.id)).toEqual({
					status: "conflicted",
					conflictPaths: ["src/value.txt"],
				})
				expect((await service.load(storage, artifact.id)).status).toBe("conflicted")
				expect((await fs.lstat(path.join(repo, "src/value.txt"))).isSymbolicLink()).toBe(
					expectedKind === "file",
				)
				if (expectedKind === "file") {
					expect(await fs.readlink(path.join(repo, "src/value.txt"))).toBe("target.txt")
				} else {
					expect(await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).toBe("target.txt")
				}
				expect(await fs.readFile(path.join(repo, "src/target.txt"), "utf8")).toBe("external user work\n")
			},
			WORKTREE_TEST_TIMEOUT_MS,
		)
	}

	it(
		"applies and recognizes an already applied symlink change in a SHA-256 repository",
		async ({ skip }) => {
			const sha256Repo = path.join(root, "sha256")
			await fs.mkdir(sha256Repo)
			await git(["init", "--object-format=sha256"], sha256Repo)
			await git(["config", "core.symlinks", "true"], sha256Repo)
			await fs.writeFile(path.join(sha256Repo, "before.txt"), "before\n")
			await fs.writeFile(path.join(sha256Repo, "after.txt"), "after\n")
			const link = path.join(sha256Repo, "link.txt")
			try {
				await fs.symlink("before.txt", link, "file")
			} catch (error) {
				if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") skip()
				throw error
			}
			const worker = await service.create(
				storage,
				"sha256-worker",
				await service.validateScope(sha256Repo, ["link.txt"]),
			)
			const workerLink = path.join(worker.workspacePath, "link.txt")
			await fs.unlink(workerLink)
			await fs.symlink("after.txt", workerLink, "file")
			const artifact = await service.capture(storage, worker.artifact.id)
			expect(artifact.changes).toEqual([
				expect.objectContaining({
					beforeMode: "120000",
					afterMode: "120000",
					beforeHash: expect.stringMatching(/^[a-f0-9]{64}$/),
				}),
			])
			const metadata = path.join(storage, "subagent-change-sets", artifact.id, "metadata.json")
			const pendingReceipt = await fs.readFile(metadata)

			await expect(service.apply(storage, artifact.id)).resolves.toEqual({ status: "applied" })
			expect(await fs.readlink(link)).toBe("after.txt")
			await fs.writeFile(metadata, pendingReceipt)
			await expect(new ManagedSubagentWorktreeService().apply(storage, artifact.id)).resolves.toEqual({
				status: "applied",
			})
			expect(await fs.readlink(link)).toBe("after.txt")
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"captures and applies renames and deletions without staging them",
		async () => {
			await write("src/rename-me.txt", "rename me\n")
			await write("src/delete-me.txt", "delete me\n")
			await git(["add", "src/rename-me.txt", "src/delete-me.txt"])
			await git(["commit", "-m", "rename and delete fixtures"])

			const validated = await service.validateScope(repo, ["src"])
			const prepared = await service.create(storage, "worker-rename-delete", validated)
			await fs.rename(
				path.join(prepared.workspacePath, "src/rename-me.txt"),
				path.join(prepared.workspacePath, "src/renamed.txt"),
			)
			await fs.unlink(path.join(prepared.workspacePath, "src/delete-me.txt"))

			const artifact = await service.capture(storage, prepared.artifact.id)
			expect(artifact.status).toBe("pending_review")
			expect(artifact.changes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						status: expect.stringMatching(/^R/),
						previousPath: "src/rename-me.txt",
						path: "src/renamed.txt",
					}),
					expect.objectContaining({ status: "D", path: "src/delete-me.txt" }),
				]),
			)

			expect(await service.apply(storage, artifact.id)).toEqual({ status: "applied" })
			expect((await fs.readFile(path.join(repo, "src/renamed.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"rename me\n",
			)
			await expect(fs.readFile(path.join(repo, "src/rename-me.txt"), "utf8")).rejects.toThrow()
			await expect(fs.readFile(path.join(repo, "src/delete-me.txt"), "utf8")).rejects.toThrow()
			expect(await git(["diff", "--cached", "--name-only"])).toBe("")
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"rejects unsafe scope syntax and final changes outside scope",
		async () => {
			await expect(service.validateScope(repo, ["../outside"])).rejects.toThrow(/traversal|escapes/)
			await expect(service.validateScope(repo, [path.resolve(repo, "src")])).rejects.toThrow(/relative/)
			await expect(service.validateScope(repo, ["src/**"])).rejects.toThrow(/globs/)
			await expect(service.validateScope(repo, [".git/config"])).rejects.toThrow(/\.git/)

			const validated = await service.validateScope(repo, ["src/value.txt"])
			const prepared = await service.create(storage, "worker-3", validated)
			await fs.writeFile(path.join(prepared.workspacePath, "keep.txt"), "violation\n")
			const artifact = await service.capture(storage, prepared.artifact.id)
			expect(artifact.status).toBe("scope_violation")
			expect(artifact.error).toContain("keep.txt")
			await expect(service.apply(storage, artifact.id)).rejects.toThrow(/not available/)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"treats a missing scope as an exact file rather than a recursive directory",
		async () => {
			const validated = await service.validateScope(repo, ["docs/new.md"])
			expect(validated.fileWriteScope).toEqual(["docs/new.md"])
			const prepared = await service.create(storage, "worker-missing-file-scope", validated)
			await fs.mkdir(path.join(prepared.workspacePath, "docs/new.md"), { recursive: true })
			await fs.writeFile(path.join(prepared.workspacePath, "docs/new.md/escape.txt"), "outside exact scope\n")

			const artifact = await service.capture(storage, prepared.artifact.id)

			expect(artifact.status).toBe("scope_violation")
			expect(artifact.error).toContain("docs/new.md/escape.txt")
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"copies ignored worktree support files without including them in the change set",
		async () => {
			await write(".gitignore", "support.env\n")
			await write(".worktreeinclude", "support.env\n")
			await write("support.env", "secretless support\n")
			await git(["add", ".gitignore", ".worktreeinclude"])
			await git(["commit", "-m", "worktree support"])

			const validated = await service.validateScope(repo, ["src"])
			const prepared = await service.create(storage, "worker-4", validated)
			expect(await fs.readFile(path.join(prepared.workspacePath, "support.env"), "utf8")).toBe(
				"secretless support\n",
			)
			await fs.writeFile(path.join(prepared.workspacePath, "support.env"), "changed support\n")
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "worker\n")
			const artifact = await service.capture(storage, prepared.artifact.id)
			expect(artifact.changes.map((change) => change.path)).toEqual(["src/value.txt"])
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"auto-discards an empty capture instead of creating a pending review",
		async () => {
			const validated = await service.validateScope(repo, ["src/value.txt"])
			const prepared = await service.create(storage, "worker-no-change", validated)

			const artifact = await service.capture(storage, prepared.artifact.id)

			expect(artifact).toMatchObject({ status: "discarded", changes: [] })
			expect(artifact.patchFile).toBeUndefined()
			await expect(
				fs.access(path.join(storage, "subagent-change-sets", artifact.id, "changes.patch")),
			).rejects.toThrow()
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"leaves a Worker with a live task owner untouched when another view requests recovery",
		async () => {
			const validated = await service.validateScope(repo, ["src"])
			const prepared = await service.create(storage, "worker-owned", validated)
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "still working\n")
			const metadataPath = path.join(storage, "subagent-change-sets", prepared.artifact.id, "metadata.json")
			const metadataBefore = await fs.readFile(metadataPath, "utf8")
			const reloadedService = new ManagedSubagentWorktreeService()

			const recovered = await reloadedService.recoverOrphans(storage, {
				hasTaskOwner: (taskId) => taskId === prepared.artifact.taskId,
			})

			expect(recovered).toEqual([])
			expect(await fs.readFile(metadataPath, "utf8")).toBe(metadataBefore)
			expect((await fs.readFile(path.join(prepared.workspacePath, "src/value.txt"), "utf8")).trim()).toBe(
				"still working",
			)
			const orphaned = await reloadedService.recoverOrphans(storage, { hasTaskOwner: () => false })
			expect(orphaned).toHaveLength(1)
			expect(orphaned[0]).toMatchObject({ status: "pending_review", partial: true })
			await expect(fs.access(prepared.workspacePath)).rejects.toThrow()
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"recovers partial changes from an orphaned active worktree after reload",
		async () => {
			const validated = await service.validateScope(repo, ["src"])
			const prepared = await service.create(storage, "worker-orphan", validated)
			await fs.writeFile(path.join(prepared.workspacePath, "src/value.txt"), "recover me\n")

			const reloadedService = new ManagedSubagentWorktreeService()
			const recovered = await reloadedService.recoverOrphans(storage)

			expect(recovered).toHaveLength(1)
			const recoveredArtifact = recovered[0]!
			expect(recoveredArtifact).toEqual(
				expect.objectContaining({
					id: prepared.artifact.id,
					status: "pending_review",
					partial: true,
				}),
			)
			expect(recoveredArtifact.changes).toEqual(
				expect.arrayContaining([expect.objectContaining({ status: "M", path: "src/value.txt" })]),
			)
			await expect(fs.access(prepared.workspacePath)).rejects.toThrow()
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"layers a nested Worker worktree through its owning parent before the root checkout",
		async () => {
			const parentScope = await service.validateScope(repo, ["src"])
			const parentWorker = await service.create(storage, "parent-worker", parentScope)
			await fs.writeFile(path.join(parentWorker.workspacePath, "src/value.txt"), "parent in progress\n")

			const nestedScope = await service.validateScope(parentWorker.workspacePath, ["src/nested.txt"])
			const nestedWorker = await service.create(storage, "nested-worker", nestedScope)
			expect(
				(await fs.readFile(path.join(nestedWorker.workspacePath, "src/value.txt"), "utf8")).replace(
					/\r\n/g,
					"\n",
				),
			).toBe("parent in progress\n")
			await fs.writeFile(path.join(nestedWorker.workspacePath, "src/nested.txt"), "nested change\n")

			const nestedArtifact = await service.capture(storage, nestedWorker.artifact.id)
			expect(nestedArtifact.status).toBe("pending_review")
			await expect(fs.readFile(path.join(repo, "src/nested.txt"), "utf8")).rejects.toThrow()
			await expect(fs.readFile(path.join(parentWorker.workspacePath, "src/nested.txt"), "utf8")).rejects.toThrow()

			expect(await service.apply(storage, nestedArtifact.id)).toEqual({ status: "applied" })
			expect(
				(await fs.readFile(path.join(parentWorker.workspacePath, "src/nested.txt"), "utf8")).replace(
					/\r\n/g,
					"\n",
				),
			).toBe("nested change\n")
			await expect(fs.readFile(path.join(repo, "src/nested.txt"), "utf8")).rejects.toThrow()

			const parentArtifact = await service.capture(storage, parentWorker.artifact.id)
			expect(parentArtifact.changes.map((change) => change.path).sort()).toEqual([
				"src/nested.txt",
				"src/value.txt",
			])
			expect(await service.apply(storage, parentArtifact.id)).toEqual({ status: "applied" })
			expect((await fs.readFile(path.join(repo, "src/nested.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"nested change\n",
			)
			expect((await fs.readFile(path.join(repo, "src/value.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"parent in progress\n",
			)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"quarantines a nested Worker even if cancellation already removed its owning parent worktree",
		async () => {
			const parentScope = await service.validateScope(repo, ["src"])
			const parentWorker = await service.create(storage, "cancelled-parent-worker", parentScope)
			await fs.writeFile(path.join(parentWorker.workspacePath, "src/value.txt"), "parent partial\n")

			const nestedScope = await service.validateScope(parentWorker.workspacePath, ["src/nested.txt"])
			const nestedWorker = await service.create(storage, "cancelled-nested-worker", nestedScope)
			await fs.writeFile(path.join(nestedWorker.workspacePath, "src/nested.txt"), "nested partial\n")

			// Reproduce the old cancellation race: the owning Worker captured and
			// removed its layer before its nested Worker finished quarantine capture.
			await service.capture(storage, parentWorker.artifact.id, true)
			await expect(fs.access(parentWorker.workspacePath)).rejects.toThrow()

			const nestedArtifact = await service.capture(storage, nestedWorker.artifact.id, true)
			expect(nestedArtifact).toMatchObject({ status: "pending_review", partial: true })
			expect(nestedArtifact.worktreePath, nestedArtifact.error).toBeUndefined()
			expect(nestedArtifact.changes).toEqual(
				expect.arrayContaining([expect.objectContaining({ status: "A", path: "src/nested.txt" })]),
			)
			await expect(fs.access(nestedWorker.workspacePath)).rejects.toThrow()
			expect(await git(["worktree", "list", "--porcelain"])).not.toContain(nestedWorker.artifact.id)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)

	it(
		"recovers a nested Worker whose legacy metadata lost its still-existing worktree path",
		async () => {
			const parentScope = await service.validateScope(repo, ["src"])
			const parentWorker = await service.create(storage, "legacy-parent-worker", parentScope)
			const nestedScope = await service.validateScope(parentWorker.workspacePath, ["src/nested.txt"])
			const nestedWorker = await service.create(storage, "legacy-nested-worker", nestedScope)
			await fs.writeFile(path.join(nestedWorker.workspacePath, "src/nested.txt"), "legacy nested partial\n")

			await service.capture(storage, parentWorker.artifact.id, true)
			const metadataPath = path.join(storage, "subagent-change-sets", nestedWorker.artifact.id, "metadata.json")
			const legacyMetadata = JSON.parse(await fs.readFile(metadataPath, "utf8"))
			delete legacyMetadata.worktreePath
			await fs.writeFile(metadataPath, JSON.stringify(legacyMetadata, null, 2), "utf8")

			const recovered = await new ManagedSubagentWorktreeService().recoverOrphans(storage)

			expect(recovered).toHaveLength(1)
			expect(recovered[0]).toMatchObject({
				id: nestedWorker.artifact.id,
				status: "pending_review",
				partial: true,
			})
			expect(recovered[0]!.changes).toEqual(
				expect.arrayContaining([expect.objectContaining({ status: "A", path: "src/nested.txt" })]),
			)
			expect(recovered[0]!.worktreePath, recovered[0]!.error).toBeUndefined()
			await expect(fs.access(nestedWorker.workspacePath)).rejects.toThrow()
			expect(await git(["worktree", "list", "--porcelain"])).not.toContain(nestedWorker.artifact.id)
		},
		WORKTREE_TEST_TIMEOUT_MS,
	)
})
