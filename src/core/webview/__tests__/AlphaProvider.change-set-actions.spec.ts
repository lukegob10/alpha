import { execFile } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { promisify } from "util"

import { managedSubagentWorktreeService, type ManagedWorkerArtifact } from "@alpha-code/core"
import type { SubagentGroupState } from "@alpha-code/types"

import { AgentControlStore, InMemoryAgentControlPersistence } from "../../agent/AgentControlStore"
import { Task } from "../../task/Task"
import { WorkspaceMutationGate } from "../../task/WorkspaceMutationGate"
import { AlphaProvider } from "../AlphaProvider"

const execFileAsync = promisify(execFile)
const TEST_TIMEOUT_MS = 30_000

describe("AlphaProvider Worker change-set actions", () => {
	let root: string
	let repo: string
	let storage: string

	const git = async (args: string[]) =>
		String((await execFileAsync("git", args, { cwd: repo, encoding: "utf8" })).stdout).trim()

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-provider-apply-"))
		repo = path.join(root, "repo")
		storage = path.join(root, "storage")
		await fs.mkdir(repo, { recursive: true })
		await git(["init"])
		await git(["config", "user.name", "Test User"])
		await git(["config", "user.email", "test@example.com"])
		await fs.writeFile(path.join(repo, "README.md"), "baseline\n")
		await git(["add", "-A"])
		await git(["commit", "-m", "initial"])
	}, TEST_TIMEOUT_MS)

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	}, TEST_TIMEOUT_MS)

	const createArtifact = async (content = "worker change\n", taskId = "worker-1") => {
		const scope = await managedSubagentWorktreeService.validateScope(repo, ["docs/worker.txt"])
		const prepared = await managedSubagentWorktreeService.create(storage, taskId, scope)
		await fs.mkdir(path.join(prepared.workspacePath, "docs"), { recursive: true })
		await fs.writeFile(path.join(prepared.workspacePath, "docs/worker.txt"), content)
		return managedSubagentWorktreeService.capture(storage, prepared.artifact.id)
	}

	const createHarness = async (artifact: ManagedWorkerArtifact) => {
		const persistence = new InMemoryAgentControlPersistence()
		const store = new AgentControlStore(persistence)
		await store.initialize()
		await store.ensureRoot({ taskId: "parent-1", objective: "Coordinate work", status: "running" })
		await store.createAgent({
			taskId: "worker-1",
			parentTaskId: "parent-1",
			nickname: "Worker",
			role: "worker",
			objective: "Create docs/worker.txt",
			status: "completed",
		})

		const group: SubagentGroupState = {
			groupId: "group-1",
			parentTaskId: "parent-1",
			status: "completed",
			createdAt: artifact.createdAt,
			completedAt: artifact.updatedAt,
			agents: [
				{
					taskId: "worker-1",
					nickname: "Worker",
					role: "worker",
					objective: "Create docs/worker.txt",
					writeScope: ["docs/worker.txt"],
					status: "completed",
					changedFiles: ["docs/worker.txt"],
					changeSet: {
						id: artifact.id,
						status: "pending_review",
						changedFiles: ["docs/worker.txt"],
						createdAt: artifact.createdAt,
						updatedAt: artifact.updatedAt,
					},
					usage: { durationMs: 1 },
				},
			],
		}

		const parent = Object.assign(Object.create(Task.prototype), {
			taskId: "parent-1",
			taskKind: "primary",
			workspacePath: repo,
			_taskMode: "code",
			taskApprovalModePersistence: Promise.resolve(),
			metadata: { task: "Coordinate work" },
			alphaMessages: [{ ts: 1, type: "say", say: "subagent_group", subagentGroup: group }],
			abort: false,
			taskCancellationController: new AbortController(),
			didComplete: false,
			isTaskLoopActive: true,
			activeAsk: { type: "followup", ts: 2 },
			askResponse: undefined,
			isWaitingForFirstChunk: false,
			isStreaming: false,
			presentAssistantMessageHasPendingUpdates: false,
			pendingSteerMessage: undefined,
			messageQueueService: { isEmpty: () => true },
			commandExecutionEvidence: new Map(),
			saveAlphaMessages: vi.fn(async () => true),
			upsertSubagentGroup: vi.fn(async () => undefined),
		}) as Task

		const historyItems = new Map<string, any>([
			["parent-1", { id: "parent-1", task: "Coordinate work" }],
			["worker-1", { id: "worker-1", task: "Create docs/worker.txt", parentTaskId: "parent-1" }],
		])
		const provider = Object.assign(Object.create(AlphaProvider.prototype), {
			context: { globalStorageUri: { fsPath: storage } },
			taskHistoryStore: { get: (taskId: string) => historyItems.get(taskId) },
			taskSessions: { getTask: (taskId: string) => (taskId === parent.taskId ? parent : undefined) },
			workspaceMutationGate: new WorkspaceMutationGate(),
			agentControlStore: store,
			agentControlStoreReady: Promise.resolve(),
			agentControlRootStatusWrites: new Map(),
			preparedSubagentGroups: new Map(),
			subagentDescriptors: new Map(),
			getTaskWithId: vi.fn(async (taskId: string) => ({ historyItem: historyItems.get(taskId) })),
			updateTaskHistory: vi.fn(async (item: any) => {
				historyItems.set(item.id, item)
				return [...historyItems.values()]
			}),
			postStateToWebviewWithoutTaskHistory: vi.fn(async () => undefined),
			log: vi.fn(),
		}) as AlphaProvider
		;(parent as any).providerRef = new WeakRef(provider)

		return { provider, parent, group, store, persistence, historyItems }
	}

	const configureAutoApplyPolicy = async (
		provider: AlphaProvider,
		historyItems: Map<string, any>,
		approvalMode: "ask" | "auto" | "bypass",
	) => {
		const parent = provider.getLiveTask("parent-1")
		if (!parent) throw new Error("The Worker fixture must retain its owning parent task")
		await expect(parent.setTaskApprovalMode(approvalMode, { waitForPersistence: true })).resolves.toBe(true)
		;(provider as any).contextProxy = {
			getValues: () => ({ approvalMode }),
		}
		vi.spyOn(provider as any, "mergeAllowedCommands").mockReturnValue([])
		vi.spyOn(provider as any, "mergeDeniedCommands").mockReturnValue([])
		historyItems.get("worker-1").subagentContextManifest = {
			runtimePolicy: {
				autoApproval: {
					autoApprovalEnabled: true,
					alwaysAllowReadOnly: true,
					alwaysAllowReadOnlyOutsideWorkspace: approvalMode === "bypass",
					alwaysAllowWrite: true,
					alwaysAllowWriteOutsideWorkspace: approvalMode === "bypass",
					alwaysAllowWriteProtected: approvalMode === "bypass",
					alwaysAllowTickets: true,
					alwaysAllowExecute: true,
					alwaysAllowSubagents: true,
					commandApproval: {
						algorithm: "sha256-salted-prefix-v1",
						salt: "0".repeat(64),
						allowAll: approvalMode === "bypass",
						denyAll: false,
						allowed: [],
						denied: [],
					},
				},
			},
		}
	}

	it(
		"denies Apply capability and execution in Plan while allowing Discard",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent } = await createHarness(artifact)
			parent.setTaskMode("architect")

			await expect(
				provider.getSubagentChangeSetActionCapability("parent-1", "group-1", artifact.id),
			).resolves.toMatchObject({
				allowed: false,
				state: "unavailable",
				actions: {
					apply: { allowed: false, state: "unavailable" },
					discard: { allowed: true, state: "available" },
				},
			})

			await expect(provider.applySubagentChangeSet("parent-1", "group-1", artifact.id)).resolves.toMatchObject({
				success: false,
				message: expect.stringContaining("Plan mode cannot apply"),
			})
			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("pending_review")
			await expect(provider.discardSubagentChangeSet("parent-1", "group-1", artifact.id)).resolves.toMatchObject({
				success: true,
				changeSetStatus: "discarded",
			})
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"rechecks Plan mode inside the mutation gate before applying",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent } = await createHarness(artifact)
			const runWorkspaceMutation = provider.runWorkspaceMutation.bind(provider)
			vi.spyOn(provider, "runWorkspaceMutation").mockImplementation(async (task, label, run) => {
				parent.setTaskMode("architect")
				return runWorkspaceMutation(task, label, run)
			})

			await expect(provider.applySubagentChangeSet("parent-1", "group-1", artifact.id)).resolves.toMatchObject({
				success: false,
				message: expect.stringContaining("Plan mode cannot apply"),
			})
			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("pending_review")
			await expect(fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).rejects.toThrow()
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"lands the reviewed patch, survives reload without mandatory checks, and records optional evidence once",
		async () => {
			const artifact = await createArtifact("verified worker change\n")
			const { provider, parent, group, store, persistence, historyItems } = await createHarness(artifact)

			const first = await provider.applySubagentChangeSet("parent-1", "group-1", artifact.id)
			expect(first).toMatchObject({ success: true, changeSetStatus: "applied" })
			expect((await fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"verified worker change\n",
			)
			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("applied")
			expect(group.agents[0]).toMatchObject({
				changeSet: { status: "applied" },
				parentVerification: { status: "pending", blocking: false },
				requiresParentVerification: false,
			})
			expect(historyItems.get("worker-1").subagentChangeSet.status).toBe("applied")
			expect(store.getVerificationObligations({ parentTaskId: "parent-1" })).toMatchObject([
				{ status: "pending", review: { decision: "approved", source: "apply" } },
			])
			expect(
				store.getSnapshot().mailbox.filter((entry) => entry.name === "parent_verification_pending"),
			).toHaveLength(1)

			const repeated = await provider.applySubagentChangeSet("parent-1", "group-1", artifact.id)
			expect(repeated).toMatchObject({ success: true, changeSetStatus: "applied" })
			expect(
				store.getSnapshot().mailbox.filter((entry) => entry.name === "parent_verification_pending"),
			).toHaveLength(1)

			const reloaded = new AgentControlStore(persistence)
			await reloaded.initialize()
			expect(reloaded.getVerificationObligations({ parentTaskId: "parent-1" })).toMatchObject([
				{ status: "pending" },
			])

			const obligation = store.getVerificationObligations({ parentTaskId: "parent-1" })[0]!
			;(parent as any).commandExecutionEvidence.set("verify-1", {
				toolCallId: "verify-1",
				executionId: "execution-1",
				status: "succeeded",
				command: "powershell -Command Get-Content docs/worker.txt",
				verificationChangeSetIds: [artifact.id],
				startedAt: obligation.appliedAt! + 1,
				completedAt: obligation.appliedAt! + 2,
				exitCode: 0,
			})
			await provider.recordParentVerificationEvidence(parent)

			expect(store.getVerificationObligations({ parentTaskId: "parent-1" })).toMatchObject([
				{
					status: "satisfied",
					verification: { status: "passed", matchedFiles: ["docs/worker.txt"] },
				},
			])
			expect(await provider.getParentCompletionDecision(parent)).toMatchObject({ allowed: true })
		},
		TEST_TIMEOUT_MS,
	)

	it.each(["auto", "bypass"] as const)(
		"auto-applies an in-scope Worker proposal under captured %s write approval",
		async (approvalMode) => {
			const artifact = await createArtifact("automatically approved worker change\n")
			const { provider, parent, group, historyItems } = await createHarness(artifact)
			await configureAutoApplyPolicy(provider, historyItems, approvalMode)

			await provider.autoApplyPendingSubagentChangeSets(parent.taskId)

			expect((await fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
				"automatically approved worker change\n",
			)
			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("applied")
			expect(group.agents[0]?.changeSet?.status).toBe("applied")
		},
		TEST_TIMEOUT_MS,
	)

	it.each(["auto-apply", "discard"] as const)(
		"preserves a Worker %s across terminal publication with cloned transcript groups",
		async (action) => {
			const artifact = await createArtifact()
			const { provider, parent, group, historyItems } = await createHarness(artifact)
			const prepared = { group: structuredClone(group), envelopes: [] }
			prepared.group.status = "running"
			delete prepared.group.completedAt
			Object.assign(provider, {
				preparedSubagentGroups: new Map([[group.groupId, prepared]]),
				publishedSubagentResults: new Set(),
				retainCompletedSubagentGroup: vi.fn(),
			})
			Object.assign(parent, {
				// Keep Task's real commit/clone boundary; only filesystem persistence is isolated.
				upsertSubagentGroup: Task.prototype.upsertSubagentGroup.bind(parent),
				enqueueAlphaMessagesSave: vi.fn(async (snapshot: () => unknown, committed: () => void) => {
					snapshot()
					committed()
					return true
				}),
				updateAlphaMessage: vi.fn(async () => undefined),
			})
			await configureAutoApplyPolicy(provider, historyItems, action === "auto-apply" ? "auto" : "ask")
			const result = {
				taskId: "worker-1",
				status: "completed",
				summary: "Worker finished",
				changedFiles: ["docs/worker.txt"],
				changeSet: structuredClone(group.agents[0]!.changeSet),
				usage: { durationMs: 1 },
			}

			await Reflect.get(provider, "applySubagentResult").call(provider, prepared, result)
			if (action === "discard") {
				await expect(
					provider.discardSubagentChangeSet(parent.taskId, group.groupId, artifact.id),
				).resolves.toMatchObject({ success: true })
			}
			const expectedStatus = action === "auto-apply" ? "applied" : "discarded"
			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe(expectedStatus)
			expect(parent.alphaMessages[0]!.subagentGroup?.agents[0]?.changeSet?.status).toBe(expectedStatus)
			expect(parent.alphaMessages[0]!.subagentGroup).not.toBe(prepared.group)

			await Reflect.get(provider, "finalizeSpawnedSubagent").call(
				provider,
				parent,
				prepared,
				{},
				Promise.resolve(result),
				() => Promise.resolve(),
				vi.fn(),
				vi.fn(),
			)

			expect(parent.alphaMessages[0]!.subagentGroup?.agents[0]).toMatchObject({
				changeSet: { status: expectedStatus },
				parentVerification: { status: action === "auto-apply" ? "pending" : "not_applicable" },
				requiresParentVerification: false,
			})
			expect(Reflect.get(parent, "hasPendingSubagentChangeSetReview").call(parent)).toBe(false)
		},
		TEST_TIMEOUT_MS,
	)

	it.each(["applied", "discarded"] as const)(
		"repairs a reloaded pending review from an already %s artifact without repeating the action",
		async (status) => {
			const artifact = await createArtifact()
			if (status === "applied") await managedSubagentWorktreeService.apply(storage, artifact.id)
			else await managedSubagentWorktreeService.discard(storage, artifact.id)
			const { provider, parent, group, store, historyItems } = await createHarness(artifact)
			await configureAutoApplyPolicy(provider, historyItems, "ask")
			const apply = vi.spyOn(managedSubagentWorktreeService, "apply")
			const discard = vi.spyOn(managedSubagentWorktreeService, "discard")
			try {
				await provider.autoApplyPendingSubagentChangeSets(parent.taskId)

				expect(group.agents[0]).toMatchObject({
					changeSet: { status },
					parentVerification: { status: status === "applied" ? "pending" : "not_applicable" },
					requiresParentVerification: false,
				})
				expect(historyItems.get("worker-1").subagentChangeSet.status).toBe(status)
				expect(Reflect.get(parent, "hasPendingSubagentChangeSetReview").call(parent)).toBe(false)
				const obligations = store.getVerificationObligations({ parentTaskId: parent.taskId })
				const mailbox = store.getSnapshot().mailbox

				await provider.autoApplyPendingSubagentChangeSets(parent.taskId)

				expect(store.getVerificationObligations({ parentTaskId: parent.taskId })).toEqual(obligations)
				expect(store.getSnapshot().mailbox).toEqual(mailbox)
				expect(apply).not.toHaveBeenCalled()
				expect(discard).not.toHaveBeenCalled()
			} finally {
				apply.mockRestore()
				discard.mockRestore()
			}
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"does not undo a newer Worker apply with a delayed pending-review recovery read",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent, group, store, historyItems } = await createHarness(artifact)
			await configureAutoApplyPolicy(provider, historyItems, "ask")
			let entered!: () => void
			const reading = new Promise<void>((resolve) => (entered = resolve))
			let release!: (artifact: ManagedWorkerArtifact) => void
			const staleRead = new Promise<ManagedWorkerArtifact>((resolve) => (release = resolve))
			const load = vi.spyOn(managedSubagentWorktreeService, "load").mockImplementationOnce(() => {
				entered()
				return staleRead
			})
			const recovery = provider.autoApplyPendingSubagentChangeSets(parent.taskId)
			try {
				await reading
				await expect(
					provider.applySubagentChangeSet(parent.taskId, group.groupId, artifact.id),
				).resolves.toMatchObject({ success: true, changeSetStatus: "applied" })
				release(artifact)
				await recovery

				expect(group.agents[0]).toMatchObject({
					changeSet: { status: "applied" },
					parentVerification: { status: "pending" },
					requiresParentVerification: false,
				})
				expect(store.getVerificationObligations({ parentTaskId: parent.taskId })).toMatchObject([
					{ status: "pending", review: { decision: "approved", source: "apply" } },
				])
			} finally {
				release(artifact)
				await recovery
				load.mockRestore()
			}
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"keeps an unresolved Worker review pending when its artifact cannot be recovered",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent, group, store, historyItems } = await createHarness(artifact)
			await configureAutoApplyPolicy(provider, historyItems, "ask")
			const load = vi
				.spyOn(managedSubagentWorktreeService, "load")
				.mockRejectedValue(new Error("Artifact metadata is unavailable"))
			try {
				await provider.autoApplyPendingSubagentChangeSets(parent.taskId)

				expect(group.agents[0]?.changeSet?.status).toBe("pending_review")
				expect(Reflect.get(parent, "hasPendingSubagentChangeSetReview").call(parent)).toBe(true)
				expect(store.getVerificationObligations({ parentTaskId: parent.taskId })).toMatchObject([
					{ status: "required" },
				])
			} finally {
				load.mockRestore()
			}
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"rechecks the current task approval mode under the mutation gate before applying",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent, group, historyItems } = await createHarness(artifact)
			await configureAutoApplyPolicy(provider, historyItems, "auto")
			const getCapability = provider.getSubagentChangeSetActionCapability.bind(provider)
			vi.spyOn(provider, "getSubagentChangeSetActionCapability").mockImplementation(async (...args) => {
				const capability = await getCapability(...args)
				parent.setTaskApprovalMode("ask")
				return capability
			})

			await provider.autoApplyPendingSubagentChangeSets(parent.taskId)

			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("pending_review")
			expect(group.agents[0]?.changeSet?.status).toBe("pending_review")
			expect(parent.getTaskApprovalMode()).toBe("ask")
			await expect(fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).rejects.toThrow()
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"keeps Worker proposals in review when the current task approval mode is Ask",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent, group, historyItems } = await createHarness(artifact)
			await configureAutoApplyPolicy(provider, historyItems, "ask")

			await provider.autoApplyPendingSubagentChangeSets(parent.taskId)

			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("pending_review")
			expect(group.agents[0]?.changeSet?.status).toBe("pending_review")
			await expect(fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).rejects.toThrow()
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"makes the immediate Worker the durable verification owner for a nested Worker",
		async () => {
			const artifact = await createArtifact("nested worker change\n", "nested-worker")
			const store = new AgentControlStore(new InMemoryAgentControlPersistence())
			await store.initialize()
			await store.ensureRoot({ taskId: "root-1", objective: "Coordinate work", status: "running" })
			await store.createAgent({
				taskId: "outer-worker",
				parentTaskId: "root-1",
				rootTaskId: "root-1",
				nickname: "Outer Worker",
				role: "worker",
				objective: "Own the private checkout",
				status: "running",
			})
			await store.createAgent({
				taskId: "nested-worker",
				parentTaskId: "outer-worker",
				rootTaskId: "root-1",
				nickname: "Nested Worker",
				role: "worker",
				objective: "Create docs/worker.txt",
				status: "completed",
			})
			const group: SubagentGroupState = {
				groupId: "nested-group",
				parentTaskId: "outer-worker",
				status: "completed",
				createdAt: artifact.createdAt,
				completedAt: artifact.updatedAt,
				agents: [
					{
						taskId: "nested-worker",
						nickname: "Nested Worker",
						role: "worker",
						objective: "Create docs/worker.txt",
						writeScope: ["docs/worker.txt"],
						status: "completed",
						changedFiles: ["docs/worker.txt"],
						changeSet: {
							id: artifact.id,
							status: "pending_review",
							changedFiles: ["docs/worker.txt"],
							createdAt: artifact.createdAt,
							updatedAt: artifact.updatedAt,
						},
						usage: { durationMs: 1 },
					},
				],
			}
			const workerParent = Object.assign(Object.create(Task.prototype), {
				taskId: "outer-worker",
				rootTaskId: "root-1",
				taskKind: "subagent",
				workspacePath: repo,
				_taskMode: "code",
				taskApprovalMode: "ask",
				subagentRole: "worker",
				subagentContextManifest: { runtimePolicy: { role: "worker" } },
				metadata: { task: "Own the private checkout" },
				alphaMessages: [{ ts: 1, type: "say", say: "subagent_group", subagentGroup: group }],
				abort: false,
				taskCancellationController: new AbortController(),
				didComplete: false,
				isTaskLoopActive: true,
				activeAsk: { type: "followup", ts: 2 },
				askResponse: undefined,
				isWaitingForFirstChunk: false,
				isStreaming: false,
				presentAssistantMessageHasPendingUpdates: false,
				pendingSteerMessage: undefined,
				messageQueueService: { isEmpty: () => true },
				commandExecutionEvidence: new Map(),
				upsertSubagentGroup: vi.fn(async () => undefined),
			}) as Task
			const historyItems = new Map<string, any>([
				["outer-worker", { id: "outer-worker", task: "Own the private checkout", parentTaskId: "root-1" }],
				[
					"nested-worker",
					{ id: "nested-worker", task: "Create docs/worker.txt", parentTaskId: "outer-worker" },
				],
			])
			const provider = Object.assign(Object.create(AlphaProvider.prototype), {
				context: { globalStorageUri: { fsPath: storage } },
				taskSessions: {
					getTask: (taskId: string) => (taskId === workerParent.taskId ? workerParent : undefined),
					getLiveTaskIds: () => [workerParent.taskId],
				},
				workspaceMutationGate: new WorkspaceMutationGate(),
				agentControlStore: store,
				agentControlStoreReady: Promise.resolve(),
				agentControlRootStatusWrites: new Map(),
				preparedSubagentGroups: new Map(),
				subagentDescriptors: new Map(),
				getTaskWithId: vi.fn(async (taskId: string) => ({ historyItem: historyItems.get(taskId) })),
				updateTaskHistory: vi.fn(async (item: any) => {
					historyItems.set(item.id, item)
					return [...historyItems.values()]
				}),
				postStateToWebviewWithoutTaskHistory: vi.fn(async () => undefined),
				log: vi.fn(),
			}) as AlphaProvider
			;(workerParent as any).providerRef = new WeakRef(provider)

			expect(await provider.applySubagentChangeSet("outer-worker", "nested-group", artifact.id)).toMatchObject({
				success: true,
				changeSetStatus: "applied",
			})
			expect(store.getVerificationObligations({ parentTaskId: "outer-worker" })).toMatchObject([
				{ workerTaskId: "nested-worker", status: "pending" },
			])
			expect(store.getParentCompletionDecision("outer-worker", "root-1").allowed).toBe(true)
			expect(store.getParentCompletionDecision("root-1", "root-1").allowed).toBe(true)
			expect(
				store.readMailbox("outer-worker", { rootTaskId: "root-1" }).entries.map((entry) => entry.name),
			).toEqual(["parent_verification_pending"])
			expect(store.readMailbox("root-1", { rootTaskId: "root-1" }).entries).toEqual([])

			const obligation = store.getVerificationObligations({ parentTaskId: "outer-worker" })[0]!
			;(workerParent as any).commandExecutionEvidence.set("nested-verify", {
				toolCallId: "nested-verify",
				executionId: "nested-execution",
				status: "succeeded",
				command: "Get-Content docs/worker.txt",
				verificationChangeSetIds: [artifact.id],
				startedAt: obligation.appliedAt! + 1,
				completedAt: obligation.appliedAt! + 2,
				exitCode: 0,
			})
			await provider.recordParentVerificationEvidence(workerParent)

			expect(store.getVerificationObligations({ parentTaskId: "outer-worker" })).toMatchObject([
				{ status: "satisfied", verification: { status: "passed" } },
			])
			expect(await provider.getParentCompletionDecision(workerParent)).toMatchObject({ allowed: true })
			expect(
				store.readMailbox("outer-worker", { rootTaskId: "root-1" }).entries.map((entry) => entry.name),
			).toEqual(["parent_verification_pending", "parent_verification_satisfied"])
			expect(store.readMailbox("root-1", { rootTaskId: "root-1" }).entries).toEqual([])
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"keeps a proposal quarantined when saved metadata points Apply at another repository",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent, group, store } = await createHarness(artifact)
			const foreignRepo = path.join(root, "foreign")
			await git(["clone", "--quiet", "--no-local", repo, foreignRepo])
			const capturedBlob = artifact.changes[0]?.afterHash
			if (!capturedBlob) throw new Error("The fixture did not capture the added file")
			const metadataPath = path.join(storage, "subagent-change-sets", artifact.id, "metadata.json")
			await fs.writeFile(metadataPath, JSON.stringify({ ...artifact, gitRoot: foreignRepo }))

			const result = await provider.applySubagentChangeSet(parent.taskId, group.groupId, artifact.id)

			expect(result).toMatchObject({
				success: false,
				message: expect.stringContaining("parent workspace"),
			})
			for (const workspace of [repo, foreignRepo]) {
				await expect(fs.stat(path.join(workspace, "docs/worker.txt"))).rejects.toMatchObject({ code: "ENOENT" })
			}
			await expect(git(["-C", foreignRepo, "cat-file", "-e", capturedBlob])).rejects.toMatchObject({ code: 1 })
			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("pending_review")
			expect(store.getVerificationObligations({ parentTaskId: parent.taskId })).toEqual([])
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"keeps a conflicting Apply quarantined and does not create a false pending obligation",
		async () => {
			const artifact = await createArtifact()
			await fs.mkdir(path.join(repo, "docs"), { recursive: true })
			await fs.writeFile(path.join(repo, "docs/worker.txt"), "parent change\n")
			const { provider, group, store } = await createHarness(artifact)

			const result = await provider.applySubagentChangeSet("parent-1", "group-1", artifact.id)

			expect(result).toMatchObject({ success: false, changeSetStatus: "conflicted" })
			expect(await fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).toBe("parent change\n")
			expect(group.agents[0]).toMatchObject({
				changeSet: { status: "conflicted" },
				parentVerification: { status: "required", blocking: false },
			})
			expect(store.getVerificationObligations({ parentTaskId: "parent-1" })).toMatchObject([
				{ status: "required" },
			])
			expect(store.getSnapshot().mailbox.some((entry) => entry.name === "parent_verification_pending")).toBe(
				false,
			)
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"discards idempotently as not_applicable without landing the patch",
		async () => {
			const artifact = await createArtifact()
			const { provider, store } = await createHarness(artifact)

			expect(await provider.discardSubagentChangeSet("parent-1", "group-1", artifact.id)).toMatchObject({
				success: true,
				changeSetStatus: "discarded",
			})
			expect(await provider.discardSubagentChangeSet("parent-1", "group-1", artifact.id)).toMatchObject({
				success: true,
				changeSetStatus: "discarded",
			})
			await expect(fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).rejects.toThrow()
			expect(store.getVerificationObligations({ parentTaskId: "parent-1" })).toMatchObject([
				{ status: "not_applicable", review: { decision: "rejected", source: "discard" } },
			])
			expect(store.getParentCompletionDecision("parent-1").allowed).toBe(true)
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"keeps Apply blocked but allows proposal cleanup after the parent completes",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent, store } = await createHarness(artifact)
			;(parent as any).didComplete = true

			const capability = await provider.getSubagentChangeSetActionCapability("parent-1", "group-1", artifact.id)
			expect(capability).toMatchObject({
				allowed: false,
				state: "unavailable",
				reason: "The parent task has already completed.",
				actions: {
					apply: { allowed: false, state: "unavailable" },
					discard: { allowed: true, state: "available" },
				},
			})

			await expect(provider.applySubagentChangeSet("parent-1", "group-1", artifact.id)).resolves.toMatchObject({
				success: false,
				capability: { actions: { discard: { allowed: true } } },
			})
			expect((await managedSubagentWorktreeService.load(storage, artifact.id)).status).toBe("pending_review")

			await expect(provider.discardSubagentChangeSet("parent-1", "group-1", artifact.id)).resolves.toMatchObject({
				success: true,
				changeSetStatus: "discarded",
			})
			await expect(fs.readFile(path.join(repo, "docs/worker.txt"), "utf8")).rejects.toThrow()
			expect(store.getVerificationObligations({ parentTaskId: "parent-1" })).toMatchObject([
				{ status: "not_applicable", review: { decision: "rejected", source: "discard" } },
			])
		},
		TEST_TIMEOUT_MS,
	)

	it(
		"a parent cannot complete while an active descendant is running",
		async () => {
			const artifact = await createArtifact()
			const { provider, parent, store } = await createHarness(artifact)

			await provider.discardSubagentChangeSet("parent-1", "group-1", artifact.id)
			await store.updateAgentStatus("worker-1", "pending", {}, "parent-1")
			await store.updateAgentStatus("worker-1", "running", {}, "parent-1")

			const decision = await provider.getParentCompletionDecision(parent)

			expect(decision).toMatchObject({ allowed: false })
			expect(decision.message).toContain("managed descendant is still active")
			expect(decision.message).toContain("/root/worker")
			expect(decision.message).toContain("then give a final answer")
			expect(decision.message).not.toContain("attempt_completion")
		},
		TEST_TIMEOUT_MS,
	)

	it.each(["completed", "failed"] as const)(
		"blocks completion while an undelivered %s descendant result remains unowned",
		async (status) => {
			const artifact = await createArtifact()
			const { provider, parent, store } = await createHarness(artifact)

			await provider.discardSubagentChangeSet("parent-1", "group-1", artifact.id)
			const { entry } = await store.appendEvent({
				eventId: "worker-1-result",
				rootTaskId: "parent-1",
				sender: "worker-1",
				recipient: "parent-1",
				kind: "result",
				name: "agent_result",
				payload: { taskId: "worker-1", status, report: "Worker finished." },
			})

			const blocked = await provider.getParentCompletionDecision(parent)

			expect(blocked).toMatchObject({ allowed: false })
			expect(blocked.message).toContain("terminal result remains unconsumed")
			expect(blocked.message).toContain("then give a final answer")
			expect(blocked.message).not.toContain("attempt_completion")

			await store.acknowledge("parent-1", entry.sequence, "parent-1")
			await expect(provider.getParentCompletionDecision(parent)).resolves.toMatchObject({ allowed: true })
		},
		TEST_TIMEOUT_MS,
	)
})
