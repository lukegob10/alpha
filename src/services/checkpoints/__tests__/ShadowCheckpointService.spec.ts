// npx vitest run src/services/checkpoints/__tests__/ShadowCheckpointService.spec.ts

import fs from "fs/promises"
import path from "path"
import os from "os"
import { EventEmitter } from "events"
import { execFile } from "child_process"
import { promisify } from "util"

import { type DiffResult, simpleGit, SimpleGit } from "simple-git"

import { fileExistsAtPath } from "../../../utils/fs"
import * as fileSearch from "../../../services/search/file-search"

import { RepoPerTaskCheckpointService } from "../RepoPerTaskCheckpointService"

let tmpDir: string

const deferred = () => {
	let resolve!: () => void
	const promise = new Promise<void>((resolvePromise) => {
		resolve = resolvePromise
	})
	return { promise, resolve }
}

beforeAll(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-checkpoint-service-"))
})

afterAll(async () => {
	// Git processes can release handles a little after their promise settles on
	// Windows. Use Node's bounded retry support and a run-unique root so parallel
	// suites cannot delete one another's repositories.
	await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}, 60_000)

const initWorkspaceRepo = async ({
	workspaceDir,
	userName = "Alpha",
	userEmail = "support@alpha.invalid",
	testFileName = "test.txt",
	textFileContent = "Hello, world!",
}: {
	workspaceDir: string
	userName?: string
	userEmail?: string
	testFileName?: string
	textFileContent?: string
}) => {
	// Create a temporary directory for testing.
	await fs.mkdir(workspaceDir, { recursive: true })

	// Initialize git repo.
	const git = simpleGit(workspaceDir)
	await git.init()
	await git.addConfig("user.name", userName)
	await git.addConfig("user.email", userEmail)

	// Create test file.
	const testFile = path.join(workspaceDir, testFileName)
	await fs.writeFile(testFile, textFileContent)

	// Create initial commit.
	await git.add(".")
	await git.commit("Initial commit")!

	return { git, testFile }
}

describe("checkpoint path guards", () => {
	it("rejects normalized aliases of protected directories", () => {
		const protectedAlias = `${os.homedir()}${path.sep}.`
		expect(
			() => new RepoPerTaskCheckpointService("task", path.join(tmpDir, "shadow"), protectedAlias, () => {}),
		).toThrow(`Cannot use checkpoints in ${protectedAlias}`)
	})

	it("rejects filesystem roots", () => {
		const filesystemRoot = path.parse(tmpDir).root
		expect(
			() => new RepoPerTaskCheckpointService("task", path.join(tmpDir, "shadow"), filesystemRoot, () => {}),
		).toThrow(`Cannot use checkpoints in ${filesystemRoot}`)
	})
})

describe.each([[RepoPerTaskCheckpointService, "RepoPerTaskCheckpointService"]])(
	"CheckpointService",
	(klass, prefix) => {
		const taskId = "test-task"

		let workspaceGit: SimpleGit
		let testFile: string
		let service: RepoPerTaskCheckpointService

		beforeEach(async () => {
			const shadowDir = path.join(tmpDir, `${prefix}-${Date.now()}`)
			const workspaceDir = path.join(tmpDir, `workspace-${Date.now()}`)
			const repo = await initWorkspaceRepo({ workspaceDir })

			workspaceGit = repo.git
			testFile = repo.testFile

			service = await klass.create({ taskId, shadowDir, workspaceDir, log: () => {} })
			await service.initShadowGit()
		})

		afterEach(async () => {
			vitest.restoreAllMocks()
		})

		describe(`${klass.name}#initShadowGit`, () => {
			it("does not replace a competing service's published first snapshot", async () => {
				const shadowDir = await fs.mkdtemp(path.join(tmpDir, "competing-"))
				const winner = new klass(taskId, shadowDir, service.workspaceDir, () => {})
				class SlowerService extends RepoPerTaskCheckpointService {
					protected override async writeExcludeFile(dotGitDir = this.dotGitDir) {
						await super.writeExcludeFile(dotGitDir)
						await winner.initShadowGit()
						await fs.writeFile(testFile, "changed after the first commit")
					}
				}
				const slower = new SlowerService(taskId, shadowDir, service.workspaceDir, () => {})
				await expect(slower.initShadowGit()).rejects.toThrow()
				expect(slower.isInitialized).toBe(false)
				expect(await simpleGit(shadowDir).revparse(["HEAD"])).toBe(winner.baseHash)
				expect(await fs.readdir(shadowDir)).toEqual([".git"])
			})

			it("recovers if the first cancelled add strands its index lock", async () => {
				const shadowDir = await fs.mkdtemp(path.join(tmpDir, "cancelled-"))
				const controller = new AbortController()
				class CancelAtFirstSnapshot extends RepoPerTaskCheckpointService {
					protected override async writeExcludeFile(dotGitDir = this.dotGitDir) {
						// Simulate a killed Git process that cannot clean up its own lock.
						await fs.writeFile(path.join(dotGitDir, "index.lock"), "", { flag: "wx" })
						controller.abort(new Error("stop before staging"))
					}
				}
				const interrupted = new CancelAtFirstSnapshot(taskId, shadowDir, service.workspaceDir, () => {})
				await expect(interrupted.initShadowGit(undefined, controller.signal)).rejects.toThrow(
					"stop before staging",
				)
				const reopened = new klass(taskId, shadowDir, service.workspaceDir, () => {})
				await expect(reopened.initShadowGit()).resolves.toMatchObject({ created: true })
				expect(await fs.readdir(shadowDir)).toEqual([".git"])
			})

			it.each([false, true])("recovers an interrupted first snapshot (configured = %s)", async (configured) => {
				const shadowDir = await fs.mkdtemp(path.join(tmpDir, "interrupted-"))
				const git = simpleGit(shadowDir)
				await git.init()
				if (configured) {
					await git.addConfig("core.worktree", service.workspaceDir)
					await fs.writeFile(path.join(service.workspaceDir, "stale.log"), "partial stage")
					await git.add(["-f", "stale.log"])
				}
				const reopened = new klass(taskId, shadowDir, service.workspaceDir, () => {})
				await expect(reopened.initShadowGit()).resolves.toMatchObject({ created: true })
				expect(await git.raw(["ls-files", "--", "stale.log"])).toBe("")
				await fs.writeFile(testFile, "second snapshot")
				expect((await reopened.saveCheckpoint("after recovery"))?.commit).toBeTruthy()
				await reopened.restoreCheckpoint(reopened.baseHash!)
				expect(await fs.readFile(testFile, "utf8")).toBe("Hello, world!")
			})

			it("preserves existing history if HEAD points at a missing branch", async () => {
				const git = simpleGit(service.checkpointsDir)
				await git.raw(["symbolic-ref", "HEAD", "refs/heads/missing"])
				const reopened = new klass(taskId, service.checkpointsDir, service.workspaceDir, () => {})
				await expect(reopened.initShadowGit()).rejects.toThrow()
				expect(await git.raw(["rev-list", "--all"])).toBe(service.baseHash + "\n")
				expect(await git.raw(["symbolic-ref", "HEAD"])).toBe("refs/heads/missing\n")
			})

			it("does not adopt an unfinished snapshot from another workspace", async () => {
				const shadowDir = await fs.mkdtemp(path.join(tmpDir, "different-workspace-"))
				const git = simpleGit(shadowDir)
				await git.init()
				await git.addConfig("core.worktree", service.workspaceDir)
				const other = await fs.mkdtemp(path.join(tmpDir, "other-"))
				const reopened = new klass(taskId, shadowDir, other, () => {})
				await expect(reopened.initShadowGit()).rejects.toThrow("original workspace")
				expect((await git.getConfig("core.worktree")).value).toBe(service.workspaceDir)
			})

			it("logs the phases needed to attribute shadow repository initialization time", async () => {
				const workspaceDir = path.join(tmpDir, `phase-workspace-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir })
				const messages: string[] = []
				const timedService = await klass.create({
					taskId,
					shadowDir: path.join(tmpDir, `phase-shadow-${Date.now()}`),
					workspaceDir,
					log: (message) => messages.push(message),
				})

				await timedService.initShadowGit()

				const summary = messages.find((message) => message.includes("initialized shadow repo with base commit"))
				expect(summary).toBeDefined()
				for (const phase of [
					"shadow lookup",
					"nested repository scan",
					"shadow directory setup",
					"git init",
					"worktree config",
					"exclude file write",
					"git add",
					"index validation",
					"initial commit",
				]) {
					expect(summary).toContain(phase)
				}
				expect(messages.some((message) => message.includes("scan phases: exclude-pattern discovery"))).toBe(
					true,
				)
				expect(messages.some((message) => message.includes("ripgrep resolution/process"))).toBe(true)
			})
		})

		describe(`${klass.name}#getDiff`, () => {
			it("reads historical diffs without staging unrelated live files", async () => {
				await fs.writeFile(testFile, "Checkpoint content")
				const checkpoint = await service.saveCheckpoint("Saved content")
				const shadowGit = simpleGit(service.checkpointsDir)
				await fs.writeFile(path.join(service.workspaceDir, "untracked.txt"), "Live work")
				await fs.writeFile(testFile, "Unsaved checkpoint changes")

				const diff = await service.getDiff({ from: service.baseHash, to: checkpoint!.commit })
				expect(diff.map(({ content }) => content)).toEqual([
					{ before: "Hello, world!", after: "Checkpoint content" },
				])
				expect(await shadowGit.diff(["--cached"])).toBe("")
				expect(await shadowGit.raw(["ls-files", "--", "untracked.txt"])).toBe("")
				expect(await fs.readFile(testFile, "utf8")).toBe("Unsaved checkpoint changes")
			})

			it("returns the correct diff between commits", async () => {
				await fs.writeFile(testFile, "Ahoy, world!")
				const commit1 = await service.saveCheckpoint("Ahoy, world!")
				expect(commit1?.commit).toBeTruthy()

				await fs.writeFile(testFile, "Goodbye, world!")
				const commit2 = await service.saveCheckpoint("Goodbye, world!")
				expect(commit2?.commit).toBeTruthy()

				const diff1 = await service.getDiff({ to: commit1!.commit })
				expect(diff1).toHaveLength(1)
				expect(diff1[0].paths.relative).toBe("test.txt")
				expect(diff1[0].paths.absolute).toBe(testFile)
				expect(diff1[0].content.before).toBe("Hello, world!")
				expect(diff1[0].content.after).toBe("Ahoy, world!")

				const diff2 = await service.getDiff({ from: service.baseHash, to: commit2!.commit })
				expect(diff2).toHaveLength(1)
				expect(diff2[0].paths.relative).toBe("test.txt")
				expect(diff2[0].paths.absolute).toBe(testFile)
				expect(diff2[0].content.before).toBe("Hello, world!")
				expect(diff2[0].content.after).toBe("Goodbye, world!")

				const diff12 = await service.getDiff({ from: commit1!.commit, to: commit2!.commit })
				expect(diff12).toHaveLength(1)
				expect(diff12[0].paths.relative).toBe("test.txt")
				expect(diff12[0].paths.absolute).toBe(testFile)
				expect(diff12[0].content.before).toBe("Ahoy, world!")
				expect(diff12[0].content.after).toBe("Goodbye, world!")
			})

			it("handles new files in diff", async () => {
				const newFile = path.join(service.workspaceDir, "new.txt")
				await fs.writeFile(newFile, "New file content")
				const commit = await service.saveCheckpoint("Add new file")
				expect(commit?.commit).toBeTruthy()

				const changes = await service.getDiff({ to: commit!.commit })
				const change = changes.find((c) => c.paths.relative === "new.txt")
				expect(change).toBeDefined()
				expect(change?.content.before).toBe("")
				expect(change?.content.after).toBe("New file content")
			})

			it("handles deleted files in diff", async () => {
				const fileToDelete = path.join(service.workspaceDir, "new.txt")
				await fs.writeFile(fileToDelete, "New file content")
				const commit1 = await service.saveCheckpoint("Add file")
				expect(commit1?.commit).toBeTruthy()

				await fs.unlink(fileToDelete)
				const commit2 = await service.saveCheckpoint("Delete file")
				expect(commit2?.commit).toBeTruthy()

				const changes = await service.getDiff({ from: commit1!.commit, to: commit2!.commit })
				const change = changes.find((c) => c.paths.relative === "new.txt")
				expect(change).toBeDefined()
				expect(change!.content.before).toBe("New file content")
				expect(change!.content.after).toBe("")
			})

			it("compares both real paths and snapshots of a renamed and edited file", async () => {
				const shadowGit = simpleGit(service.checkpointsDir)
				await shadowGit.addConfig("diff.renames", "true")
				const unchanged = Array.from({ length: 8 }, (_, index) => `Unchanged line ${index}\n`).join("")
				const before = `${unchanged}Original line\n`
				const after = `${unchanged}Edited line\n`
				await fs.writeFile(testFile, before)
				const baseline = await service.saveCheckpoint("Before rename")
				const relative = "renamed # café.txt"
				const absolute = path.join(service.workspaceDir, relative)
				await fs.rename(testFile, absolute)
				await fs.writeFile(absolute, after)

				const live = await service.getDiff({ from: baseline!.commit })
				const checkpoint = await service.saveCheckpoint("After rename and edit")
				const historical = await service.getDiff({ from: baseline!.commit, to: checkpoint!.commit })
				const expected = [
					{ paths: { relative: "test.txt", absolute: testFile }, content: { before, after: "" } },
					{ paths: { relative, absolute }, content: { before: "", after } },
				]
				for (const diff of [live, historical]) {
					expect(diff).toHaveLength(2)
					expect(diff).toEqual(expect.arrayContaining(expected))
				}
			})

			it("returns the link blob instead of reading through a workspace symlink", async ({ skip }) => {
				const checkpointGit = (service as unknown as { git: SimpleGit }).git
				const externalFile = path.join(tmpDir, `${path.basename(service.workspaceDir)}-outside.txt`)
				const linkPath = path.join(service.workspaceDir, "outside-link.txt")
				const secret = "SECRET_OUTSIDE_WORKSPACE"
				await fs.writeFile(externalFile, secret)
				await checkpointGit.addConfig("core.symlinks", "true")

				try {
					await fs.symlink(externalFile, linkPath, "file")
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code
					if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
						skip()
						return
					}
					throw error
				}

				const changes = await service.getDiff({ from: service.baseHash })
				const stagedEntry = await checkpointGit.raw(["ls-files", "-s", "--", "outside-link.txt"])
				const stagedLink = await checkpointGit.show([":outside-link.txt"])
				const change = changes.find(({ paths }) => paths.relative === "outside-link.txt")

				expect(stagedEntry).toMatch(/^120000 /)
				expect(change?.content.after).toBe(stagedLink)
				expect(change?.content.after).not.toContain(secret)
			})
		})

		describe(`${klass.name} checkpoint transactions`, () => {
			it("refuses to clean a nested repository created after initialization", async () => {
				const nested = await initWorkspaceRepo({ workspaceDir: path.join(service.workspaceDir, "new-repo") })
				const head = await nested.git.revparse(["HEAD"])
				await fs.writeFile(nested.testFile, "uncommitted nested edit")
				await fs.writeFile(testFile, "workspace edit")
				await expect(service.restoreCheckpoint(service.baseHash!)).rejects.toThrow(/nested git repository/i)
				expect(await nested.git.revparse(["HEAD"])).toBe(head)
				expect(await fs.readFile(nested.testFile, "utf8")).toBe("uncommitted nested edit")
				expect(await fs.readFile(testFile, "utf8")).toBe("workspace edit")
			})

			it("protects linked worktrees with a .git file during restore", async () => {
				const linked = path.join(service.workspaceDir, "linked")
				await workspaceGit.raw(["worktree", "add", "--detach", linked, "HEAD"])
				const gitfile = path.join(linked, ".git")
				const marker = await fs.readFile(gitfile, "utf8")
				await expect(service.restoreCheckpoint(service.baseHash!)).rejects.toThrow(
					/nested git repository.*linked/i,
				)
				expect(await fs.readFile(gitfile, "utf8")).toBe(marker)
			})

			it("does not mutate the workspace if the restore expires during the nested repository scan", async () => {
				await fs.writeFile(testFile, "current edit")
				let current = true
				vitest.spyOn(fileSearch, "executeRipgrep").mockImplementationOnce(async () => {
					current = false
					return []
				})
				await expect(service.restoreCheckpoint(service.baseHash!, () => current)).resolves.toBe(false)
				expect(await fs.readFile(testFile, "utf8")).toBe("current edit")
			})

			it("does not restore while a checkpoint save is inspecting staged changes", async () => {
				const checkpointGit = (service as unknown as { git: SimpleGit }).git
				const diffStarted = deferred()
				const releaseDiff = deferred()
				const operations: string[] = []
				const asyncGit = checkpointGit as unknown as {
					diffSummary(options: string[]): Promise<DiffResult>
				}
				const diffSummary = asyncGit.diffSummary.bind(asyncGit)

				vitest.spyOn(asyncGit, "diffSummary").mockImplementationOnce(async (options) => {
					operations.push("save-diff-start")
					diffStarted.resolve()
					await releaseDiff.promise
					operations.push("save-diff-end")
					return diffSummary(options)
				})
				const clean = vitest.spyOn(checkpointGit, "clean")

				await fs.writeFile(testFile, "Content to checkpoint")
				const save = service.saveCheckpoint("Serialized save")
				await diffStarted.promise

				const restore = service.restoreCheckpoint(service.baseHash!)
				await Promise.resolve()
				const operationsBeforeRelease = [...operations]
				const cleanCallsBeforeRelease = clean.mock.calls.length

				releaseDiff.resolve()
				await Promise.all([save, restore])

				expect(operationsBeforeRelease).toEqual(["save-diff-start"])
				expect(cleanCallsBeforeRelease).toBe(0)
				expect(operations).toEqual(["save-diff-start", "save-diff-end"])
				expect(clean).toHaveBeenCalledTimes(1)
			})

			it("continues checkpoint transactions after a save fails", async () => {
				const checkpointGit = (service as unknown as { git: SimpleGit }).git
				vitest.spyOn(checkpointGit, "add").mockRejectedValueOnce(new Error("staging failed"))

				await expect(service.saveCheckpoint("Failed save")).rejects.toThrow("staging failed")
				await expect(service.restoreCheckpoint(service.baseHash!)).resolves.toBeUndefined()
			})
		})

		describe(`${klass.name}#saveCheckpoint`, () => {
			it("restores a saved workspace snapshot and removes files created afterward", async () => {
				const checkpointSentinel = path.join(service.workspaceDir, "checkpoint-sentinel.txt")
				const laterSentinel = path.join(service.workspaceDir, "later-sentinel.txt")
				await fs.writeFile(testFile, "Saved tracked content")
				await fs.writeFile(checkpointSentinel, "Saved untracked content")

				const checkpoint = await service.saveCheckpoint("Restore fixture checkpoint")
				expect(checkpoint?.commit).toBeTruthy()

				await fs.writeFile(testFile, "Changed after checkpoint")
				await fs.writeFile(laterSentinel, "Must be removed by restore")
				await service.restoreCheckpoint(checkpoint!.commit)

				expect(await fs.readFile(testFile, "utf8")).toBe("Saved tracked content")
				expect(await fs.readFile(checkpointSentinel, "utf8")).toBe("Saved untracked content")
				await expect(fs.access(laterSentinel)).rejects.toThrow()
			})

			it("fails closed when staging files fails", async () => {
				const checkpointGit = (service as unknown as { git: SimpleGit }).git
				const baseHash = service.baseHash
				const checkpointHandler = vitest.fn()
				service.on("checkpoint", checkpointHandler)
				await fs.writeFile(testFile, "Content that must not be partially checkpointed")

				vitest.spyOn(checkpointGit, "add").mockRejectedValueOnce(new Error("git add failed"))
				const commitSpy = vitest.spyOn(checkpointGit, "commit")

				await expect(service.saveCheckpoint("Must fail closed")).rejects.toThrow("git add failed")
				expect(commitSpy).not.toHaveBeenCalled()
				expect(checkpointHandler).not.toHaveBeenCalled()
				expect(service.getCheckpoints()).toEqual([])
				expect(service.baseHash).toBe(baseHash)
			})

			it("creates a checkpoint if there are pending changes", async () => {
				await fs.writeFile(testFile, "Ahoy, world!")
				const commit1 = await service.saveCheckpoint("First checkpoint")
				expect(commit1?.commit).toBeTruthy()
				const details1 = await service.getDiff({ to: commit1!.commit })
				expect(details1[0].content.before).toContain("Hello, world!")
				expect(details1[0].content.after).toContain("Ahoy, world!")

				await fs.writeFile(testFile, "Hola, world!")
				const commit2 = await service.saveCheckpoint("Second checkpoint")
				expect(commit2?.commit).toBeTruthy()
				const details2 = await service.getDiff({ from: commit1!.commit, to: commit2!.commit })
				expect(details2[0].content.before).toContain("Ahoy, world!")
				expect(details2[0].content.after).toContain("Hola, world!")

				// Switch to checkpoint 1.
				await service.restoreCheckpoint(commit1!.commit)
				expect(await fs.readFile(testFile, "utf-8")).toBe("Ahoy, world!")

				// Switch to checkpoint 2.
				await service.restoreCheckpoint(commit2!.commit)
				expect(await fs.readFile(testFile, "utf-8")).toBe("Hola, world!")

				// Switch back to initial commit.
				expect(service.baseHash).toBeTruthy()
				await service.restoreCheckpoint(service.baseHash!)
				expect(await fs.readFile(testFile, "utf-8")).toBe("Hello, world!")
			})

			it("preserves workspace and index state after saving checkpoint", async () => {
				// Create three files with different states: staged, unstaged, and mixed.
				const unstagedFile = path.join(service.workspaceDir, "unstaged.txt")
				const stagedFile = path.join(service.workspaceDir, "staged.txt")
				const mixedFile = path.join(service.workspaceDir, "mixed.txt")

				await fs.writeFile(unstagedFile, "Initial unstaged")
				await fs.writeFile(stagedFile, "Initial staged")
				await fs.writeFile(mixedFile, "Initial mixed")
				await workspaceGit.add(["."])
				const result = await workspaceGit.commit("Add initial files")
				expect(result?.commit).toBeTruthy()

				await fs.writeFile(unstagedFile, "Modified unstaged")

				await fs.writeFile(stagedFile, "Modified staged")
				await workspaceGit.add([stagedFile])

				await fs.writeFile(mixedFile, "Modified mixed - staged")
				await workspaceGit.add([mixedFile])
				await fs.writeFile(mixedFile, "Modified mixed - unstaged")

				// Save checkpoint.
				const commit = await service.saveCheckpoint("Test checkpoint")
				expect(commit?.commit).toBeTruthy()

				// Verify workspace state is preserved.
				const status = await workspaceGit.status()

				// All files should be modified.
				expect(status.modified).toContain("unstaged.txt")
				expect(status.modified).toContain("staged.txt")
				expect(status.modified).toContain("mixed.txt")

				// Only staged and mixed files should be staged.
				expect(status.staged).not.toContain("unstaged.txt")
				expect(status.staged).toContain("staged.txt")
				expect(status.staged).toContain("mixed.txt")

				// Verify file contents.
				expect(await fs.readFile(unstagedFile, "utf-8")).toBe("Modified unstaged")
				expect(await fs.readFile(stagedFile, "utf-8")).toBe("Modified staged")
				expect(await fs.readFile(mixedFile, "utf-8")).toBe("Modified mixed - unstaged")

				// Verify staged changes (--cached shows only staged changes).
				const stagedDiff = await workspaceGit.diff(["--cached", "mixed.txt"])
				expect(stagedDiff).toContain("-Initial mixed")
				expect(stagedDiff).toContain("+Modified mixed - staged")

				// Verify unstaged changes (shows working directory changes).
				const unstagedDiff = await workspaceGit.diff(["mixed.txt"])
				expect(unstagedDiff).toContain("-Modified mixed - staged")
				expect(unstagedDiff).toContain("+Modified mixed - unstaged")
			})

			it("does not create a checkpoint if there are no pending changes", async () => {
				const commit0 = await service.saveCheckpoint("Zeroth checkpoint")
				expect(commit0?.commit).toBeFalsy()

				await fs.writeFile(testFile, "Ahoy, world!")
				const commit1 = await service.saveCheckpoint("First checkpoint")
				expect(commit1?.commit).toBeTruthy()

				const commit2 = await service.saveCheckpoint("Second checkpoint")
				expect(commit2?.commit).toBeFalsy()
			})

			it("includes untracked files in checkpoints", async () => {
				// Create an untracked file.
				const untrackedFile = path.join(service.workspaceDir, "untracked.txt")
				await fs.writeFile(untrackedFile, "I am untracked!")

				// Save a checkpoint with the untracked file.
				const commit1 = await service.saveCheckpoint("Checkpoint with untracked file")
				expect(commit1?.commit).toBeTruthy()

				// Verify the untracked file was included in the checkpoint.
				const details = await service.getDiff({ to: commit1!.commit })
				expect(details[0].content.before).toContain("")
				expect(details[0].content.after).toContain("I am untracked!")

				// Create another checkpoint with a different state.
				await fs.writeFile(testFile, "Changed tracked file")
				const commit2 = await service.saveCheckpoint("Second checkpoint")
				expect(commit2?.commit).toBeTruthy()

				// Restore first checkpoint and verify untracked file is preserved.
				await service.restoreCheckpoint(commit1!.commit)
				expect(await fs.readFile(untrackedFile, "utf-8")).toBe("I am untracked!")
				expect(await fs.readFile(testFile, "utf-8")).toBe("Hello, world!")

				// Restore second checkpoint and verify untracked file remains (since
				// restore preserves untracked files)
				await service.restoreCheckpoint(commit2!.commit)
				expect(await fs.readFile(untrackedFile, "utf-8")).toBe("I am untracked!")
				expect(await fs.readFile(testFile, "utf-8")).toBe("Changed tracked file")
			})

			it("handles file deletions correctly", async () => {
				await fs.writeFile(testFile, "I am tracked!")
				const untrackedFile = path.join(service.workspaceDir, "new.txt")
				await fs.writeFile(untrackedFile, "I am untracked!")
				const commit1 = await service.saveCheckpoint("First checkpoint")
				expect(commit1?.commit).toBeTruthy()

				await fs.unlink(testFile)
				await fs.unlink(untrackedFile)
				const commit2 = await service.saveCheckpoint("Second checkpoint")
				expect(commit2?.commit).toBeTruthy()

				// Verify files are gone.
				await expect(fs.readFile(testFile, "utf-8")).rejects.toThrow()
				await expect(fs.readFile(untrackedFile, "utf-8")).rejects.toThrow()

				// Restore first checkpoint.
				await service.restoreCheckpoint(commit1!.commit)
				expect(await fs.readFile(testFile, "utf-8")).toBe("I am tracked!")
				expect(await fs.readFile(untrackedFile, "utf-8")).toBe("I am untracked!")

				// Restore second checkpoint.
				await service.restoreCheckpoint(commit2!.commit)
				await expect(fs.readFile(testFile, "utf-8")).rejects.toThrow()
				await expect(fs.readFile(untrackedFile, "utf-8")).rejects.toThrow()
			})

			it("does not create a checkpoint for ignored files", async () => {
				// Create a file that matches an ignored pattern (e.g., .log file).
				const ignoredFile = path.join(service.workspaceDir, "ignored.log")
				await fs.writeFile(ignoredFile, "Initial ignored content")

				const commit = await service.saveCheckpoint("Ignored file checkpoint")
				expect(commit?.commit).toBeFalsy()

				await fs.writeFile(ignoredFile, "Modified ignored content")

				const commit2 = await service.saveCheckpoint("Ignored file modified checkpoint")
				expect(commit2?.commit).toBeFalsy()

				expect(await fs.readFile(ignoredFile, "utf-8")).toBe("Modified ignored content")
			})

			it("excludes the generated Alpha code index from the initial snapshot but keeps Alpha documents", async () => {
				const generatedIndexFile = path.join(
					service.workspaceDir,
					".alpha",
					"code-index",
					"lancedb",
					"data",
					"index.lance",
				)
				const documentFile = path.join(service.workspaceDir, ".alpha", "documents", "review.html")
				await fs.mkdir(path.dirname(generatedIndexFile), { recursive: true })
				await fs.mkdir(path.dirname(documentFile), { recursive: true })
				await fs.writeFile(generatedIndexFile, "generated index data")
				await fs.writeFile(documentFile, "<h1>Review</h1>")

				const logs: string[] = []
				const initialService = new klass(
					service.taskId,
					path.join(tmpDir, `${prefix}-generated-index-${Date.now()}`),
					service.workspaceDir,
					(message) => logs.push(message),
				)
				await initialService.initShadowGit()

				const shadowGit = simpleGit(initialService.checkpointsDir)
				const trackedPaths = await shadowGit.raw(["ls-files"])
				expect(trackedPaths.split(/\r?\n/)).not.toContain(".alpha/code-index/lancedb/data/index.lance")
				expect(trackedPaths.split(/\r?\n/)).toContain(".alpha/documents/review.html")
				expect(logs.join("\n")).toMatch(/git add \d+ms, index validation \d+ms, initial commit \d+ms/)

				await fs.writeFile(generatedIndexFile, "updated generated index data")
				expect(await initialService.saveCheckpoint("Ignore generated index changes")).toBeUndefined()
			})

			it("does not create a checkpoint for LFS files", async () => {
				// Create a .gitattributes file with LFS patterns.
				const gitattributesPath = path.join(service.workspaceDir, ".gitattributes")
				await fs.writeFile(gitattributesPath, "*.lfs filter=lfs diff=lfs merge=lfs -text")

				// Re-initialize the service to trigger a write to .git/info/exclude.
				service = new klass(service.taskId, service.checkpointsDir, service.workspaceDir, () => {})
				const excludesPath = path.join(service.checkpointsDir, ".git", "info", "exclude")
				expect((await fs.readFile(excludesPath, "utf-8")).split("\n")).not.toContain("*.lfs")
				await service.initShadowGit()
				expect((await fs.readFile(excludesPath, "utf-8")).split("\n")).toContain("*.lfs")

				const commit0 = await service.saveCheckpoint("Add gitattributes")
				expect(commit0?.commit).toBeTruthy()

				// Create a file that matches an LFS pattern.
				const lfsFile = path.join(service.workspaceDir, "foo.lfs")
				await fs.writeFile(lfsFile, "Binary file content simulation")

				const commit = await service.saveCheckpoint("LFS file checkpoint")
				expect(commit?.commit).toBeFalsy()

				await fs.writeFile(lfsFile, "Modified binary content")

				const commit2 = await service.saveCheckpoint("LFS file modified checkpoint")
				expect(commit2?.commit).toBeFalsy()

				expect(await fs.readFile(lfsFile, "utf-8")).toBe("Modified binary content")
			})
		})

		describe(`${klass.name}#create`, () => {
			it("detects edits despite inherited ignorestat and split-index settings", async () => {
				const shadowGit = simpleGit(service.checkpointsDir)
				await shadowGit.addConfig("core.ignorestat", "true")
				await shadowGit.addConfig("core.splitIndex", "true")
				await fs.writeFile(testFile, "First change")
				expect((await service.saveCheckpoint("First change"))?.commit).toBeTruthy()
				await fs.writeFile(testFile, "Second change, with a different length")
				const saved = await service.saveCheckpoint("Capture subsequent edit")
				expect(saved?.commit).toBeTruthy()
				const diff = await service.getDiff({ from: service.baseHash, to: saved!.commit })
				expect(diff[0].content).toEqual({
					before: "Hello, world!",
					after: "Second change, with a different length",
				})
			})

			it("does not publish an initial baseline when staging fails", async () => {
				const failedShadowDir = path.join(tmpDir, `${prefix}-failed-initial-stage-${Date.now()}`)
				const failedWorkspaceDir = path.join(tmpDir, `workspace-failed-initial-stage-${Date.now()}`)
				await fs.mkdir(failedWorkspaceDir, { recursive: true })
				await fs.writeFile(path.join(failedWorkspaceDir, "test.txt"), "Must not become a partial baseline")

				const failedService = new klass(taskId, failedShadowDir, failedWorkspaceDir, () => {})
				vitest.spyOn(failedService as any, "stageAll").mockRejectedValueOnce(new Error("git add failed"))

				await expect(failedService.initShadowGit()).rejects.toThrow("git add failed")
				expect(failedService.baseHash).toBeUndefined()
				expect(failedService.isInitialized).toBe(false)
				await expect(simpleGit(failedShadowDir).revparse(["--verify", "HEAD"])).rejects.toThrow()

				await fs.rm(failedShadowDir, { recursive: true, force: true })
				await fs.rm(failedWorkspaceDir, { recursive: true, force: true })
			})

			it("migrates tracked .venv files out of an existing shadow repository without deleting them", async () => {
				const trackedVenvFile = path.join(service.workspaceDir, ".venv", "tracked.txt")
				await fs.mkdir(path.dirname(trackedVenvFile), { recursive: true })
				await fs.writeFile(trackedVenvFile, "Keep this workspace dependency")

				const shadowGit = simpleGit(service.checkpointsDir)
				await shadowGit.addConfig("user.name", "Alpha")
				await shadowGit.addConfig("user.email", "support@alpha.invalid")
				await shadowGit.add(["-f", ".venv/tracked.txt"])
				const legacyCommit = await shadowGit.commit("Legacy tracked virtual environment")
				expect(legacyCommit.commit).toBeTruthy()
				expect((await shadowGit.raw(["ls-files", "--", ".venv/tracked.txt"])).trim()).toBe(".venv/tracked.txt")

				const migratedService = new klass(
					service.taskId,
					service.checkpointsDir,
					service.workspaceDir,
					() => {},
				)
				await migratedService.initShadowGit()

				expect(await fs.readFile(trackedVenvFile, "utf-8")).toBe("Keep this workspace dependency")
				expect((await shadowGit.raw(["ls-files", "--", ".venv/tracked.txt"])).trim()).toBe("")
				expect(migratedService.baseHash).toBe(await shadowGit.revparse(["HEAD"]))
				expect(migratedService.baseHash).not.toBe(legacyCommit.commit)
			})

			it("migrates tracked Alpha code-index files without deleting workspace data or checkpoint history", async () => {
				const codeIndexFile = path.join(
					service.workspaceDir,
					".alpha",
					"code-index",
					"lancedb",
					"data",
					"legacy.lance",
				)
				await fs.mkdir(path.dirname(codeIndexFile), { recursive: true })
				await fs.writeFile(codeIndexFile, "Keep workspace cache data")

				const shadowGit = simpleGit(service.checkpointsDir)
				await shadowGit.addConfig("user.name", "Alpha")
				await shadowGit.addConfig("user.email", "support@alpha.invalid")
				await shadowGit.add(["-f", ".alpha/code-index/lancedb/data/legacy.lance"])
				const legacyCommit = await shadowGit.commit("Legacy code-index baseline")
				expect(legacyCommit.commit).toBeTruthy()

				const migratedService = new klass(
					service.taskId,
					service.checkpointsDir,
					service.workspaceDir,
					() => {},
				)
				await migratedService.initShadowGit()

				expect(await fs.readFile(codeIndexFile, "utf-8")).toBe("Keep workspace cache data")
				expect((await shadowGit.raw(["ls-files", "--", ".alpha/code-index"])).trim()).toBe("")
				expect(migratedService.baseHash).not.toBe(legacyCommit.commit)
				expect(
					await shadowGit.raw([
						"merge-base",
						"--is-ancestor",
						legacyCommit.commit,
						migratedService.baseHash!,
					]),
				).toBe("")
			})

			it("initializes a git repository if one does not already exist", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}2-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace2-${Date.now()}`)
				await fs.mkdir(workspaceDir)

				const newTestFile = path.join(workspaceDir, "test.txt")
				await fs.writeFile(newTestFile, "Hello, world!")
				expect(await fs.readFile(newTestFile, "utf-8")).toBe("Hello, world!")

				// Ensure the git repository was initialized.
				const newService = await klass.create({ taskId, shadowDir, workspaceDir, log: () => {} })
				const { created } = await newService.initShadowGit()
				expect(created).toBeTruthy()

				const gitDir = path.join(newService.checkpointsDir, ".git")
				expect(await fs.stat(gitDir)).toBeTruthy()

				// Save a new checkpoint: Ahoy, world!
				await fs.writeFile(newTestFile, "Ahoy, world!")
				const commit1 = await newService.saveCheckpoint("Ahoy, world!")
				expect(commit1?.commit).toBeTruthy()
				expect(await fs.readFile(newTestFile, "utf-8")).toBe("Ahoy, world!")

				// Restore "Hello, world!"
				await newService.restoreCheckpoint(newService.baseHash!)
				expect(await fs.readFile(newTestFile, "utf-8")).toBe("Hello, world!")

				// Restore "Ahoy, world!"
				await newService.restoreCheckpoint(commit1!.commit)
				expect(await fs.readFile(newTestFile, "utf-8")).toBe("Ahoy, world!")

				await fs.rm(newService.checkpointsDir, { recursive: true, force: true })
				await fs.rm(newService.workspaceDir, { recursive: true, force: true })
			})
		})

		describe(`${klass.name}#hasNestedGitRepositories`, () => {
			it("throws error when nested git repositories are detected during initialization", async () => {
				// Create a new temporary workspace and service for this test.
				const shadowDir = path.join(tmpDir, `${prefix}-nested-git-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-nested-git-${Date.now()}`)

				// Create a primary workspace repo.
				await fs.mkdir(workspaceDir, { recursive: true })
				const mainGit = simpleGit(workspaceDir)
				await mainGit.init()
				await mainGit.addConfig("user.name", "Alpha")
				await mainGit.addConfig("user.email", "support@alpha.invalid")

				// Create a nested repo inside the workspace.
				const nestedRepoPath = path.join(workspaceDir, "nested-project")
				await fs.mkdir(nestedRepoPath, { recursive: true })
				const nestedGit = simpleGit(nestedRepoPath)
				await nestedGit.init()
				await nestedGit.addConfig("user.name", "Alpha")
				await nestedGit.addConfig("user.email", "support@alpha.invalid")

				// Add a file to the nested repo.
				const nestedFile = path.join(nestedRepoPath, "nested-file.txt")
				await fs.writeFile(nestedFile, "Content in nested repo")
				await nestedGit.add(".")
				await nestedGit.commit("Initial commit in nested repo")

				// Create a test file in the main workspace.
				const mainFile = path.join(workspaceDir, "main-file.txt")
				await fs.writeFile(mainFile, "Content in main repo")
				await mainGit.add(".")
				await mainGit.commit("Initial commit in main repo")

				// Confirm nested git directory exists before initialization.
				const nestedGitDir = path.join(nestedRepoPath, ".git")
				const headFile = path.join(nestedGitDir, "HEAD")
				await fs.writeFile(headFile, "HEAD")
				expect(await fileExistsAtPath(nestedGitDir)).toBe(true)

				vitest.spyOn(fileSearch, "executeRipgrep").mockImplementation(({ args }) => {
					if (args.includes("**/.git/HEAD")) {
						// Return the HEAD file path, not the .git directory
						const headFilePath = path.join(path.relative(workspaceDir, nestedGitDir), "HEAD")
						return Promise.resolve([
							{
								path: headFilePath,
								type: "file", // HEAD is a file, not a folder
								label: "HEAD",
							},
						])
					} else {
						return Promise.resolve([])
					}
				})

				const service = new klass(taskId, shadowDir, workspaceDir, () => {})

				// Verify that initialization throws an error when nested git repos are detected
				// The error message now includes the specific path of the nested repository
				await expect(service.initShadowGit()).rejects.toThrowError(
					/Checkpoints are disabled because a nested git repository was detected at:/,
				)

				// Clean up.
				vitest.restoreAllMocks()
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
			})

			it("succeeds when no nested git repositories are detected", async () => {
				// Create a new temporary workspace and service for this test.
				const shadowDir = path.join(tmpDir, `${prefix}-no-nested-git-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-no-nested-git-${Date.now()}`)

				// Create a primary workspace repo without any nested repos.
				await fs.mkdir(workspaceDir, { recursive: true })
				const mainGit = simpleGit(workspaceDir)
				await mainGit.init()
				await mainGit.addConfig("user.name", "Alpha")
				await mainGit.addConfig("user.email", "support@alpha.invalid")

				// Create a test file in the main workspace.
				const mainFile = path.join(workspaceDir, "main-file.txt")
				await fs.writeFile(mainFile, "Content in main repo")
				await mainGit.add(".")
				await mainGit.commit("Initial commit in main repo")

				const searchSpy = vitest.spyOn(fileSearch, "executeRipgrep").mockImplementation(() => {
					// Return empty array to simulate no nested git repos found
					return Promise.resolve([])
				})

				const service = new klass(taskId, shadowDir, workspaceDir, () => {})

				// Verify that initialization succeeds when no nested git repos are detected
				await expect(service.initShadowGit()).resolves.not.toThrow()
				expect(service.isInitialized).toBe(true)
				const searchArgs = searchSpy.mock.calls[0][0].args
				expect(searchArgs).toContain("!**/.venv/**")
				expect(searchArgs).toContain("!**/node_modules/**")
				expect(searchArgs).toContain("!**/.alpha/code-index/**")
				expect(searchArgs).toContain("--follow")

				// Clean up.
				vitest.restoreAllMocks()
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
			})

			it("does not scan nested repositories under checkpoint-excluded directories", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}-nested-git-excluded-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-nested-git-excluded-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir })
				const nestedRepoDir = path.join(workspaceDir, "node_modules", "nested-repo")
				await fs.mkdir(nestedRepoDir, { recursive: true })
				await simpleGit(nestedRepoDir).init()

				const service = new klass(taskId, shadowDir, workspaceDir, () => {})
				await expect(service.initShadowGit()).resolves.not.toThrow()
				expect(service.isInitialized).toBe(true)

				vitest.restoreAllMocks()
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
			})

			it("rejects a nested repository when the workspace re-includes an excluded directory", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}-nested-git-reincluded-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-nested-git-reincluded-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir })
				await fs.writeFile(path.join(workspaceDir, ".gitignore"), "!node_modules/\n!node_modules/**\n")

				const nestedRepoDir = path.join(workspaceDir, "node_modules", "nested-repo")
				await fs.mkdir(nestedRepoDir, { recursive: true })
				const nestedGit = simpleGit(nestedRepoDir)
				await nestedGit.init()
				await nestedGit.addConfig("user.name", "Nested repository")
				await nestedGit.addConfig("user.email", "nested@example.invalid")
				await fs.writeFile(path.join(nestedRepoDir, "nested.txt"), "nested")
				await nestedGit.add(".")
				await nestedGit.commit("initial nested commit")

				const service = new klass(taskId, shadowDir, workspaceDir, () => {})
				await expect(service.initShadowGit()).rejects.toThrow(
					/Checkpoints are disabled because a nested git repository was detected at:/,
				)

				vitest.restoreAllMocks()
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
			})

			it("reports an uncommitted nested repository re-included by the workspace", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}-nested-git-reincluded-uncommitted-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-nested-git-reincluded-uncommitted-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir })
				await fs.writeFile(path.join(workspaceDir, ".gitignore"), "!node_modules/\n!node_modules/**\n")

				const nestedRepoDir = path.join(workspaceDir, "node_modules", "nested-repo")
				await fs.mkdir(nestedRepoDir, { recursive: true })
				await simpleGit(nestedRepoDir).init()

				const service = new klass(taskId, shadowDir, workspaceDir, () => {})
				await expect(service.initShadowGit()).rejects.toThrow(
					/Checkpoints are disabled because a nested git repository was detected at: node_modules[\\/]nested-repo/,
				)

				vitest.restoreAllMocks()
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
			})

			it("continues to reject legacy nested repositories under checkpoint-excluded directories", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}-legacy-nested-git-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-legacy-nested-git-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir })
				const nestedRepoDir = path.join(workspaceDir, "node_modules", "nested-repo")
				await fs.mkdir(nestedRepoDir, { recursive: true })
				await simpleGit(nestedRepoDir).init()

				await fs.mkdir(shadowDir, { recursive: true })
				const shadowGit = simpleGit(shadowDir)
				await shadowGit.init()
				await shadowGit.addConfig("core.worktree", workspaceDir)
				await shadowGit.addConfig("user.name", "Alpha")
				await shadowGit.addConfig("user.email", "noreply@example.com")
				await shadowGit.commit("legacy empty baseline", { "--allow-empty": null })

				const service = new klass(taskId, shadowDir, workspaceDir, () => {})
				await expect(service.initShadowGit()).rejects.toThrow(
					/Checkpoints are disabled because a nested git repository was detected at:/,
				)

				vitest.restoreAllMocks()
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
			})

			it("continues to detect nested repositories reached through workspace directory links", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}-nested-git-link-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-nested-git-link-${Date.now()}`)
				const linkedRepoDir = path.join(tmpDir, `linked-nested-repo-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir })
				await fs.mkdir(linkedRepoDir, { recursive: true })
				await simpleGit(linkedRepoDir).init()
				await fs.symlink(
					linkedRepoDir,
					path.join(workspaceDir, "linked-repo"),
					process.platform === "win32" ? "junction" : "dir",
				)

				const service = new klass(taskId, shadowDir, workspaceDir, () => {})
				await expect(service.initShadowGit()).rejects.toThrow(
					/Checkpoints are disabled because a nested git repository was detected at:/,
				)

				vitest.restoreAllMocks()
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
				await fs.rm(linkedRepoDir, { recursive: true, force: true })
			})

			it("fails closed when nested repository detection cannot complete", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}-nested-scan-error-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace-nested-scan-error-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir })
				const scanError = new Error("ripgrep unavailable")
				vitest.spyOn(fileSearch, "executeRipgrep").mockRejectedValue(scanError)
				const testService = new klass(taskId, shadowDir, workspaceDir, () => {})

				await expect(testService.initShadowGit()).rejects.toThrow(
					"Unable to verify that the workspace contains no nested Git repositories",
				)
				expect(testService.isInitialized).toBe(false)
			})
		})

		describe(`${klass.name}#events`, () => {
			it("emits initialize event when service is created", async () => {
				const shadowDir = path.join(tmpDir, `${prefix}3-${Date.now()}`)
				const workspaceDir = path.join(tmpDir, `workspace3-${Date.now()}`)
				await fs.mkdir(workspaceDir, { recursive: true })

				const newTestFile = path.join(workspaceDir, "test.txt")
				await fs.writeFile(newTestFile, "Testing events!")

				// Create a mock implementation of emit to track events.
				const emitSpy = vitest.spyOn(EventEmitter.prototype, "emit")

				// Create the service - this will trigger the initialize event.
				const newService = await klass.create({ taskId, shadowDir, workspaceDir, log: () => {} })
				await newService.initShadowGit()

				// Find the initialize event in the emit calls.
				let initializeEvent = null

				for (let i = 0; i < emitSpy.mock.calls.length; i++) {
					const call = emitSpy.mock.calls[i]

					if (call[0] === "initialize") {
						initializeEvent = call[1]
						break
					}
				}

				// Restore the spy.
				emitSpy.mockRestore()

				// Verify the event was emitted with the correct data.
				expect(initializeEvent).not.toBeNull()
				expect(initializeEvent.type).toBe("initialize")
				expect(initializeEvent.workspaceDir).toBe(workspaceDir)
				expect(initializeEvent.baseHash).toBeTruthy()
				expect(typeof initializeEvent.created).toBe("boolean")
				expect(typeof initializeEvent.duration).toBe("number")

				// Verify the event was emitted with the correct data.
				expect(initializeEvent).not.toBeNull()
				expect(initializeEvent.type).toBe("initialize")
				expect(initializeEvent.workspaceDir).toBe(workspaceDir)
				expect(initializeEvent.baseHash).toBeTruthy()
				expect(typeof initializeEvent.created).toBe("boolean")
				expect(typeof initializeEvent.duration).toBe("number")

				// Clean up.
				await fs.rm(shadowDir, { recursive: true, force: true })
				await fs.rm(workspaceDir, { recursive: true, force: true })
			})

			it("emits checkpoint event when saving checkpoint", async () => {
				const checkpointHandler = vitest.fn()
				service.on("checkpoint", checkpointHandler)

				await fs.writeFile(testFile, "Changed content for checkpoint event test")
				const result = await service.saveCheckpoint("Test checkpoint event")
				expect(result?.commit).toBeDefined()

				expect(checkpointHandler).toHaveBeenCalledTimes(1)
				const eventData = checkpointHandler.mock.calls[0][0]
				expect(eventData.type).toBe("checkpoint")
				expect(eventData.toHash).toBeDefined()
				expect(eventData.toHash).toBe(result!.commit)
				expect(typeof eventData.duration).toBe("number")
			})

			it("emits restore event when restoring checkpoint", async () => {
				// First create a checkpoint to restore.
				await fs.writeFile(testFile, "Content for restore test")
				const commit = await service.saveCheckpoint("Checkpoint for restore test")
				expect(commit?.commit).toBeTruthy()

				// Change the file again.
				await fs.writeFile(testFile, "Changed after checkpoint")

				// Setup restore event listener.
				const restoreHandler = vitest.fn()
				service.on("restore", restoreHandler)

				// Restore the checkpoint.
				await service.restoreCheckpoint(commit!.commit)

				// Verify the event was emitted.
				expect(restoreHandler).toHaveBeenCalledTimes(1)
				const eventData = restoreHandler.mock.calls[0][0]
				expect(eventData.type).toBe("restore")
				expect(eventData.commitHash).toBe(commit!.commit)
				expect(typeof eventData.duration).toBe("number")

				// Verify the file was actually restored.
				expect(await fs.readFile(testFile, "utf-8")).toBe("Content for restore test")
			})

			it("emits error event when an error occurs", async () => {
				const errorHandler = vitest.fn()
				service.on("error", errorHandler)

				// Force an error by providing an invalid commit hash.
				const invalidCommitHash = "invalid-commit-hash"

				// Try to restore an invalid checkpoint.
				try {
					await service.restoreCheckpoint(invalidCommitHash)
				} catch (error) {
					// Expected to throw, we're testing the event emission.
				}

				// Verify the error event was emitted.
				expect(errorHandler).toHaveBeenCalledTimes(1)
				const eventData = errorHandler.mock.calls[0][0]
				expect(eventData.type).toBe("error")
				expect(eventData.error).toBeInstanceOf(Error)
			})

			it("preserves untracked workspace files when the restore target is invalid", async () => {
				const untrackedFile = path.join(service.workspaceDir, "untracked-before-invalid-restore.txt")
				await fs.writeFile(untrackedFile, "keep this file")

				const nonexistentCommitHash = "f".repeat(service.baseHash!.length)
				await expect(service.restoreCheckpoint(nonexistentCommitHash)).rejects.toThrow()

				expect(await fs.readFile(untrackedFile, "utf-8")).toBe("keep this file")
			})

			it("preserves the original restore failure when no error listener is registered", async () => {
				expect(service.listenerCount("error")).toBe(0)

				let caught: unknown
				try {
					await service.restoreCheckpoint("invalid-commit-hash")
				} catch (error) {
					caught = error
				}

				expect(caught).toBeInstanceOf(Error)
				expect((caught as Error).message).not.toContain("Unhandled error")
			})

			it("supports multiple event listeners for the same event", async () => {
				const checkpointHandler1 = vitest.fn()
				const checkpointHandler2 = vitest.fn()

				service.on("checkpoint", checkpointHandler1)
				service.on("checkpoint", checkpointHandler2)

				await fs.writeFile(testFile, "Content for multiple listeners test")
				const result = await service.saveCheckpoint("Testing multiple listeners")

				// Verify both handlers were called with the same event data.
				expect(checkpointHandler1).toHaveBeenCalledTimes(1)
				expect(checkpointHandler2).toHaveBeenCalledTimes(1)

				const eventData1 = checkpointHandler1.mock.calls[0][0]
				const eventData2 = checkpointHandler2.mock.calls[0][0]

				expect(eventData1).toEqual(eventData2)
				expect(eventData1.type).toBe("checkpoint")
				expect(eventData1.toHash).toBe(result?.commit)
			})

			it("allows removing event listeners", async () => {
				const checkpointHandler = vitest.fn()

				// Add the listener.
				service.on("checkpoint", checkpointHandler)

				// Make a change and save a checkpoint.
				await fs.writeFile(testFile, "Content for remove listener test - part 1")
				await service.saveCheckpoint("Testing listener - part 1")

				// Verify handler was called.
				expect(checkpointHandler).toHaveBeenCalledTimes(1)
				checkpointHandler.mockClear()

				// Remove the listener.
				service.off("checkpoint", checkpointHandler)

				// Make another change and save a checkpoint.
				await fs.writeFile(testFile, "Content for remove listener test - part 2")
				await service.saveCheckpoint("Testing listener - part 2")

				// Verify handler was not called after being removed.
				expect(checkpointHandler).not.toHaveBeenCalled()
			})
		})

		describe(`${klass.name}#saveCheckpoint with allowEmpty option`, () => {
			it("creates checkpoint with allowEmpty=true even when no changes", async () => {
				// No changes made, but force checkpoint creation
				const result = await service.saveCheckpoint("Empty checkpoint", { allowEmpty: true })

				expect(result).toBeDefined()
				expect(result?.commit).toBeTruthy()
				expect(typeof result?.commit).toBe("string")
			})

			it("does not create checkpoint with allowEmpty=false when no changes", async () => {
				const result = await service.saveCheckpoint("No changes checkpoint", { allowEmpty: false })

				expect(result).toBeUndefined()
			})

			it("does not create checkpoint by default when no changes", async () => {
				const result = await service.saveCheckpoint("Default behavior checkpoint")

				expect(result).toBeUndefined()
			})

			it("creates checkpoint with changes regardless of allowEmpty setting", async () => {
				await fs.writeFile(testFile, "Modified content for allowEmpty test")

				const resultWithAllowEmpty = await service.saveCheckpoint("With changes and allowEmpty", {
					allowEmpty: true,
				})
				expect(resultWithAllowEmpty?.commit).toBeTruthy()

				await fs.writeFile(testFile, "Another modification for allowEmpty test")

				const resultWithoutAllowEmpty = await service.saveCheckpoint("With changes, no allowEmpty")
				expect(resultWithoutAllowEmpty?.commit).toBeTruthy()
			})

			it("emits checkpoint event for empty commits when allowEmpty=true", async () => {
				const checkpointHandler = vitest.fn()
				service.on("checkpoint", checkpointHandler)

				const result = await service.saveCheckpoint("Empty checkpoint event test", { allowEmpty: true })

				expect(checkpointHandler).toHaveBeenCalledTimes(1)
				const eventData = checkpointHandler.mock.calls[0][0]
				expect(eventData.type).toBe("checkpoint")
				expect(eventData.toHash).toBe(result?.commit)
				expect(typeof eventData.duration).toBe("number")
			})

			it("does not emit checkpoint event when no changes and allowEmpty=false", async () => {
				// First, create a checkpoint to ensure we're not in the initial state
				await fs.writeFile(testFile, "Setup content")
				await service.saveCheckpoint("Setup checkpoint")

				// Reset the file to original state
				await fs.writeFile(testFile, "Hello, world!")
				await service.saveCheckpoint("Reset to original")

				// Now test with no changes and allowEmpty=false
				const checkpointHandler = vitest.fn()
				service.on("checkpoint", checkpointHandler)

				const result = await service.saveCheckpoint("No changes, no event", { allowEmpty: false })

				expect(result).toBeUndefined()
				expect(checkpointHandler).not.toHaveBeenCalled()
			})

			it("handles multiple empty checkpoints correctly", async () => {
				const commit1 = await service.saveCheckpoint("First empty checkpoint", { allowEmpty: true })
				expect(commit1?.commit).toBeTruthy()

				const commit2 = await service.saveCheckpoint("Second empty checkpoint", { allowEmpty: true })
				expect(commit2?.commit).toBeTruthy()

				// Commits should be different
				expect(commit1?.commit).not.toBe(commit2?.commit)
			})

			it("logs correct message for allowEmpty option", async () => {
				const logMessages: string[] = []
				const testService = await klass.create({
					taskId: "log-test",
					shadowDir: path.join(tmpDir, `log-test-${Date.now()}`),
					workspaceDir: service.workspaceDir,
					log: (message: string) => logMessages.push(message),
				})
				await testService.initShadowGit()

				await testService.saveCheckpoint("Test logging with allowEmpty", { allowEmpty: true })

				const saveCheckpointLogs = logMessages.filter(
					(msg) => msg.includes("starting checkpoint save") && msg.includes("allowEmpty: true"),
				)
				expect(saveCheckpointLogs).toHaveLength(1)

				await testService.saveCheckpoint("Test logging without allowEmpty")

				const defaultLogs = logMessages.filter(
					(msg) => msg.includes("starting checkpoint save") && msg.includes("allowEmpty: false"),
				)
				expect(defaultLogs).toHaveLength(1)
			})

			it("maintains checkpoint history with empty commits", async () => {
				// Create a regular checkpoint
				await fs.writeFile(testFile, "Regular change")
				const regularCommit = await service.saveCheckpoint("Regular checkpoint")
				expect(regularCommit?.commit).toBeTruthy()

				// Create an empty checkpoint
				const emptyCommit = await service.saveCheckpoint("Empty checkpoint", { allowEmpty: true })
				expect(emptyCommit?.commit).toBeTruthy()

				// Create another regular checkpoint
				await fs.writeFile(testFile, "Another regular change")
				const anotherCommit = await service.saveCheckpoint("Another regular checkpoint")
				expect(anotherCommit?.commit).toBeTruthy()

				// Verify we can restore to the empty checkpoint
				await service.restoreCheckpoint(emptyCommit!.commit)
				expect(await fs.readFile(testFile, "utf-8")).toBe("Regular change")

				// Verify we can restore to other checkpoints
				await service.restoreCheckpoint(regularCommit!.commit)
				expect(await fs.readFile(testFile, "utf-8")).toBe("Regular change")

				await service.restoreCheckpoint(anotherCommit!.commit)
				expect(await fs.readFile(testFile, "utf-8")).toBe("Another regular change")
			})

			it("handles getDiff correctly with empty commits", async () => {
				// Create a regular checkpoint
				await fs.writeFile(testFile, "Content before empty")
				const beforeEmpty = await service.saveCheckpoint("Before empty")
				expect(beforeEmpty?.commit).toBeTruthy()

				// Create an empty checkpoint
				const emptyCommit = await service.saveCheckpoint("Empty checkpoint", { allowEmpty: true })
				expect(emptyCommit?.commit).toBeTruthy()

				// Get diff between regular commit and empty commit
				const diff = await service.getDiff({
					from: beforeEmpty!.commit,
					to: emptyCommit!.commit,
				})

				// Should have no differences since empty commit doesn't change anything
				expect(diff).toHaveLength(0)
			})

			it("works correctly in integration with new task workflow", async () => {
				// Simulate the new task workflow where we force a checkpoint even with no changes
				// This tests the specific use case mentioned in the git commit

				// Start with a clean state (no pending changes)
				const initialState = await service.saveCheckpoint("Check initial state")
				expect(initialState).toBeUndefined() // No changes, so no commit

				// Force a checkpoint for new task (this is the new functionality)
				const newTaskCheckpoint = await service.saveCheckpoint("New task checkpoint", { allowEmpty: true })
				expect(newTaskCheckpoint?.commit).toBeTruthy()

				// Verify the checkpoint was created and can be restored
				await fs.writeFile(testFile, "Work done in new task")
				const workCommit = await service.saveCheckpoint("Work in new task")
				expect(workCommit?.commit).toBeTruthy()

				// Restore to the new task checkpoint
				await service.restoreCheckpoint(newTaskCheckpoint!.commit)

				// File should be back to original state
				expect(await fs.readFile(testFile, "utf-8")).toBe("Hello, world!")
			})

			it("does not apply git templates when initializing shadow repo", async () => {
				// This test verifies that git init uses --template="" and GIT_TEMPLATE_DIR
				// is stripped, preventing system/user git hooks from leaking into the shadow repo.
				const templateDir = path.join(tmpDir, `git-template-${Date.now()}`)
				const hooksDir = path.join(templateDir, "hooks")
				await fs.mkdir(hooksDir, { recursive: true })
				await fs.writeFile(path.join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1", { mode: 0o755 })

				const testShadowDir = path.join(tmpDir, `shadow-template-test-${Date.now()}`)
				const testWorkspaceDir = path.join(tmpDir, `workspace-template-test-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir: testWorkspaceDir })

				const originalTemplateDir = process.env.GIT_TEMPLATE_DIR
				process.env.GIT_TEMPLATE_DIR = templateDir

				try {
					const testService = await klass.create({
						taskId: `test-template-${Date.now()}`,
						shadowDir: testShadowDir,
						workspaceDir: testWorkspaceDir,
						log: () => {},
					})
					await testService.initShadowGit()

					// Verify no hooks were copied from the template
					const shadowHooksDir = path.join(testShadowDir, ".git", "hooks")
					let hookFiles: string[] = []

					try {
						hookFiles = await fs.readdir(shadowHooksDir)
					} catch {
						// hooks dir may not exist at all, which is fine
					}

					// The pre-commit hook from the template should NOT be present
					expect(hookFiles).not.toContain("pre-commit")
				} finally {
					if (originalTemplateDir !== undefined) {
						process.env.GIT_TEMPLATE_DIR = originalTemplateDir
					} else {
						delete process.env.GIT_TEMPLATE_DIR
					}

					await fs.rm(testShadowDir, { recursive: true, force: true })
					await fs.rm(testWorkspaceDir, { recursive: true, force: true })
					await fs.rm(templateDir, { recursive: true, force: true })
				}
			})

			it("isolates checkpoint operations from GIT_DIR environment variable", async () => {
				// This test verifies the fix for the issue where GIT_DIR environment variable
				// causes checkpoint commits to go to the wrong repository.
				// In the real-world Dev Container scenario, GIT_DIR is set BEFORE Alpha starts,
				// so we need to set it BEFORE creating the checkpoint service.

				// Create a separate git directory to simulate GIT_DIR pointing elsewhere
				const externalGitDir = path.join(tmpDir, `external-git-${Date.now()}`)
				await fs.mkdir(externalGitDir, { recursive: true })
				const externalGit = simpleGit(externalGitDir)
				await externalGit.init()
				await externalGit.addConfig("user.name", "External User")
				await externalGit.addConfig("user.email", "external@example.com")

				// Create and commit a file in the external repo
				const externalFile = path.join(externalGitDir, "external.txt")
				await fs.writeFile(externalFile, "External content")
				await externalGit.add(".")
				await externalGit.commit("External commit")

				// Store the original commit count in the external repo
				const externalLogBefore = await externalGit.log()
				const externalCommitCountBefore = externalLogBefore.total

				// Initialize the workspace repo BEFORE setting GIT_DIR
				// (In Dev Containers, the workspace repo already exists before GIT_DIR is set)
				const testShadowDir = path.join(tmpDir, `shadow-git-dir-test-${Date.now()}`)
				const testWorkspaceDir = path.join(tmpDir, `workspace-git-dir-test-${Date.now()}`)
				const testRepo = await initWorkspaceRepo({ workspaceDir: testWorkspaceDir })

				// Set GIT_DIR to point to the external repository BEFORE creating the service
				// This simulates the Dev Container environment where GIT_DIR is already set
				const originalGitDir = process.env.GIT_DIR
				const externalDotGit = path.join(externalGitDir, ".git")
				process.env.GIT_DIR = externalDotGit

				try {
					// Create a new checkpoint service with GIT_DIR already set
					// This is the key difference - we're creating the service
					// while GIT_DIR is set, just like in a real Dev Container
					const testService = await klass.create({
						taskId: `test-git-dir-${Date.now()}`,
						shadowDir: testShadowDir,
						workspaceDir: testWorkspaceDir,
						log: () => {},
					})
					await testService.initShadowGit()

					// Make a change in the workspace and save a checkpoint
					const testWorkspaceFile = path.join(testWorkspaceDir, "test.txt")
					await fs.writeFile(testWorkspaceFile, "Modified with GIT_DIR set")
					const commit = await testService.saveCheckpoint("Checkpoint with GIT_DIR set")
					expect(commit?.commit).toBeTruthy()

					// Verify the checkpoint was saved in the shadow repo, not the external repo
					// Temporarily clear GIT_DIR to check the external repo
					delete process.env.GIT_DIR
					const externalGitCheck = simpleGit(externalGitDir)
					const externalLogAfter = await externalGitCheck.log()
					const externalCommitCountAfter = externalLogAfter.total
					// Restore GIT_DIR
					process.env.GIT_DIR = externalDotGit

					// External repo should have the same number of commits (no new commits)
					expect(externalCommitCountAfter).toBe(externalCommitCountBefore)

					// Verify the checkpoint is accessible in the shadow repo
					const diff = await testService.getDiff({ to: commit!.commit })
					expect(diff).toHaveLength(1)
					expect(diff[0].paths.relative).toBe("test.txt")
					expect(diff[0].content.after).toBe("Modified with GIT_DIR set")

					// Verify we can restore the checkpoint
					await fs.writeFile(testWorkspaceFile, "Another modification")
					await testService.restoreCheckpoint(commit!.commit)
					expect(await fs.readFile(testWorkspaceFile, "utf-8")).toBe("Modified with GIT_DIR set")
				} finally {
					// Restore original GIT_DIR
					if (originalGitDir !== undefined) {
						process.env.GIT_DIR = originalGitDir
					} else {
						delete process.env.GIT_DIR
					}

					// Clean up external git directory
					await fs.rm(externalGitDir, { recursive: true, force: true })
				}
			})

			it("isolates checkpoint operations from GIT_CONFIG_COUNT environment config", async () => {
				const testShadowDir = path.join(tmpDir, `shadow-git-config-test-${Date.now()}`)
				const testWorkspaceDir = path.join(tmpDir, `workspace-git-config-test-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir: testWorkspaceDir })

				const originalGitConfigCount = process.env.GIT_CONFIG_COUNT
				const originalGitConfigKey0 = process.env.GIT_CONFIG_KEY_0
				const originalGitConfigValue0 = process.env.GIT_CONFIG_VALUE_0

				process.env.GIT_CONFIG_COUNT = "1"
				process.env.GIT_CONFIG_KEY_0 = "core.autocrlf"
				const secretConfigValue = "Authorization: Bearer checkpoint-secret"
				process.env.GIT_CONFIG_VALUE_0 = secretConfigValue
				const consoleLogSpy = vitest.spyOn(console, "log").mockImplementation(() => {})

				try {
					// Prove the inherited value is an effective failure canary without
					// relying on checkpoint diagnostics to reveal environment filtering.
					await expect(
						promisify(execFile)("git", ["config", "--bool", "--get", "core.autocrlf"], {
							cwd: testWorkspaceDir,
							windowsHide: true,
						}),
					).rejects.toMatchObject({ code: 128 })

					const testService = await klass.create({
						taskId: `test-git-config-${Date.now()}`,
						shadowDir: testShadowDir,
						workspaceDir: testWorkspaceDir,
						log: () => {},
					})

					await expect(testService.initShadowGit()).resolves.not.toThrow()
					await fs.writeFile(path.join(testWorkspaceDir, "test.txt"), "Checkpoint with isolated Git config")
					const checkpoint = await testService.saveCheckpoint("Isolated inherited Git config")
					expect(checkpoint?.commit).toBeTruthy()
					const diff = await testService.getDiff({ to: checkpoint!.commit })
					expect(diff).toHaveLength(1)
					expect(diff[0].paths.relative).toBe("test.txt")
					expect(diff[0].content.after).toBe("Checkpoint with isolated Git config")
					const logOutput = consoleLogSpy.mock.calls.flat().join(" ")
					expect(logOutput).not.toContain(secretConfigValue)
				} finally {
					if (originalGitConfigCount !== undefined) {
						process.env.GIT_CONFIG_COUNT = originalGitConfigCount
					} else {
						delete process.env.GIT_CONFIG_COUNT
					}

					if (originalGitConfigKey0 !== undefined) {
						process.env.GIT_CONFIG_KEY_0 = originalGitConfigKey0
					} else {
						delete process.env.GIT_CONFIG_KEY_0
					}

					if (originalGitConfigValue0 !== undefined) {
						process.env.GIT_CONFIG_VALUE_0 = originalGitConfigValue0
					} else {
						delete process.env.GIT_CONFIG_VALUE_0
					}

					await fs.rm(testShadowDir, { recursive: true, force: true })
					await fs.rm(testWorkspaceDir, { recursive: true, force: true })
				}
			})

			it("isolates checkpoint operations from inherited pager environment variables", async () => {
				const testShadowDir = path.join(tmpDir, `shadow-git-pager-test-${Date.now()}`)
				const testWorkspaceDir = path.join(tmpDir, `workspace-git-pager-test-${Date.now()}`)
				await initWorkspaceRepo({ workspaceDir: testWorkspaceDir })

				const originalGitPager = process.env.GIT_PAGER
				const originalPager = process.env.PAGER
				process.env.GIT_PAGER = "untrusted-pager --execute"
				process.env.PAGER = "untrusted-pager --execute"

				try {
					const testService = await klass.create({
						taskId: `test-git-pager-${Date.now()}`,
						shadowDir: testShadowDir,
						workspaceDir: testWorkspaceDir,
						log: () => {},
					})

					await expect(testService.initShadowGit()).resolves.not.toThrow()
				} finally {
					if (originalGitPager !== undefined) {
						process.env.GIT_PAGER = originalGitPager
					} else {
						delete process.env.GIT_PAGER
					}
					if (originalPager !== undefined) {
						process.env.PAGER = originalPager
					} else {
						delete process.env.PAGER
					}

					await fs.rm(testShadowDir, { recursive: true, force: true })
					await fs.rm(testWorkspaceDir, { recursive: true, force: true })
				}
			})
		})
	},
)

describe("worktree path comparison", () => {
	it("accepts core.worktree with trailing newline from git output", async () => {
		const shadowDir = path.join(tmpDir, `worktree-trim-${Date.now()}`)
		const workspaceDir = path.join(tmpDir, `workspace-trim-${Date.now()}`)

		try {
			await fs.mkdir(workspaceDir, { recursive: true })
			const mainGit = simpleGit(workspaceDir)
			await mainGit.init()
			await mainGit.addConfig("user.name", "Alpha")
			await mainGit.addConfig("user.email", "support@alpha.invalid")

			await fs.writeFile(path.join(workspaceDir, "main.txt"), "main content")
			await mainGit.add("main.txt")
			await mainGit.commit("Initial commit")

			vitest.spyOn(fileSearch, "executeRipgrep").mockImplementation(() => {
				return Promise.resolve([])
			})

			// First init to create the shadow repo
			const service1 = new RepoPerTaskCheckpointService("trim-test", shadowDir, workspaceDir, () => {})
			await service1.initShadowGit()

			// Second init with stubbed worktree returning a trailing newline
			const service2 = new RepoPerTaskCheckpointService("trim-test-2", shadowDir, workspaceDir, () => {})
			vitest.spyOn(service2 as any, "getShadowGitConfigWorktree").mockResolvedValue(workspaceDir + "\n")

			await service2.initShadowGit()
		} finally {
			vitest.restoreAllMocks()
			await fs.rm(shadowDir, { recursive: true, force: true })
			await fs.rm(workspaceDir, { recursive: true, force: true })
		}
	})

	it("throws when core.worktree is missing", async () => {
		const shadowDir = path.join(tmpDir, `worktree-missing-${Date.now()}`)
		const workspaceDir = path.join(tmpDir, `workspace-missing-${Date.now()}`)

		try {
			await fs.mkdir(workspaceDir, { recursive: true })
			const mainGit = simpleGit(workspaceDir)
			await mainGit.init()
			await mainGit.addConfig("user.name", "Alpha")
			await mainGit.addConfig("user.email", "support@alpha.invalid")

			await fs.writeFile(path.join(workspaceDir, "main.txt"), "main content")
			await mainGit.add("main.txt")
			await mainGit.commit("Initial commit")

			vitest.spyOn(fileSearch, "executeRipgrep").mockImplementation(() => {
				return Promise.resolve([])
			})

			// First init to create the shadow repo
			const service1 = new RepoPerTaskCheckpointService("missing-test", shadowDir, workspaceDir, () => {})
			await service1.initShadowGit()

			// Remove core.worktree from the shadow git config
			const shadowGit = simpleGit(shadowDir)
			await shadowGit.raw(["config", "--unset", "core.worktree"])

			// Second init should throw because core.worktree is missing
			const service2 = new RepoPerTaskCheckpointService("missing-test-2", shadowDir, workspaceDir, () => {})
			await expect(service2.initShadowGit()).rejects.toThrowError(/core\.worktree to be set/)
		} finally {
			vitest.restoreAllMocks()
			await fs.rm(shadowDir, { recursive: true, force: true })
			await fs.rm(workspaceDir, { recursive: true, force: true })
		}
	})
})
