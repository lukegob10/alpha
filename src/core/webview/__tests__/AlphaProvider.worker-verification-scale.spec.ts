import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { managedSubagentWorktreeService, type ManagedWorkerArtifact } from "@alpha-code/core"
import type { SubagentGroupState } from "@alpha-code/types"
import { AgentControlStore, FileAgentControlPersistence } from "../../agent/AgentControlStore"
import { buildAgentControlBenchmarkFixture } from "../../agent/__tests__/fixtures/agentControlBenchmarkFixture"
import { AlphaProvider } from "../AlphaProvider"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
	vi.restoreAllMocks()
	while (cleanups.length) await cleanups.pop()!()
})

async function fixture(count = 4) {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-worker-reconcile-"))
	cleanups.push(() => fs.rm(directory, { recursive: true, force: true }))
	const persistence = new FileAgentControlPersistence(directory)
	const ownerId = "fixture-owner"
	const { state } = buildAgentControlBenchmarkFixture({ retainedAgentCount: count, projectCount: 1, ownerId })
	const rootTaskId = state.agents[0].taskId
	const artifacts = new Map<string, ManagedWorkerArtifact>()
	const groups: SubagentGroupState[] = state.verificationObligations.map((row, index) => {
		const record = state.agents[index + 1]
		const groupId = `group-${index}`
		row.groupId = groupId
		record.groupId = groupId
		const artifact: ManagedWorkerArtifact = {
			id: row.changeSetId,
			taskId: record.taskId,
			groupId,
			status: "applied",
			createdAt: 1,
			updatedAt: 2,
			gitRoot: directory,
			logicalWorkspace: directory,
			logicalWorkspaceFromRoot: "",
			baselineCommit: "a".repeat(40),
			writeScope: ["src"],
			gitRelativeScope: ["src"],
			fileWriteScope: [],
			gitRelativeFileScope: [],
			changes: [{ status: "M", path: row.changedFiles[0], binary: false }],
		}
		artifacts.set(artifact.id, artifact)
		return {
			groupId,
			parentTaskId: rootTaskId,
			status: "completed",
			createdAt: 1,
			agents: [
				{
					taskId: record.taskId,
					nickname: record.nickname,
					objective: record.objective,
					role: "worker",
					status: "completed",
					usage: { durationMs: 1 },
					changeSet: {
						id: row.changeSetId,
						status: "applied",
						createdAt: 1,
						updatedAt: 2,
						changedFiles: row.changedFiles,
					},
				},
			],
		}
	})
	await fs.writeFile(persistence.filePath, JSON.stringify(state))
	const store = new AgentControlStore(persistence, Date.now, { ownerId })
	await store.initialize()
	cleanups.push(() => store.shutdown())
	for (const group of groups) {
		const agent = group.agents[0]
		agent.parentVerification = store.getWorkerVerificationSummary(agent.taskId, rootTaskId)
		agent.requiresParentVerification = Boolean(
			agent.parentVerification?.blocking || agent.parentVerification?.status === "required",
		)
	}
	const parent = {
		taskId: rootTaskId,
		taskKind: "primary",
		alphaMessages: groups.map((subagentGroup) => ({ subagentGroup })),
		upsertSubagentGroup: vi.fn().mockResolvedValue(undefined),
	}
	const provider = Object.assign(Object.create(AlphaProvider.prototype), {
		context: { globalStorageUri: { fsPath: directory } },
		agentControlStore: store,
		agentControlStoreReady: Promise.resolve(),
		preparedSubagentGroups: new Map(),
		agentControlRootStatusWrites: new Map(),
		publishParentVerificationTransition: vi.fn().mockResolvedValue(undefined),
		updateWorkerChangeSetHistory: vi.fn().mockResolvedValue(undefined),
	})
	const load = vi
		.spyOn(managedSubagentWorktreeService, "load")
		.mockImplementation(async (_, id) => artifacts.get(id)!)
	const reads = vi.spyOn(persistence, "read")
	const writes = vi.spyOn(persistence, "write")
	return {
		directory,
		parent,
		provider,
		persistence,
		store,
		rootTaskId,
		groups,
		artifacts,
		load,
		reads,
		writes,
		run: () => provider.synchronizeParentVerificationObligations(parent),
	}
}

it("checks retained Worker artifacts against one fresh ledger per bounded group without rewriting history", async () => {
	const f = await fixture(33)
	const before = structuredClone(f.parent.alphaMessages)
	await f.run()
	expect(f.load).toHaveBeenCalledTimes(33)
	expect(f.reads.mock.calls.length).toBeLessThanOrEqual(3)
	expect(f.writes).not.toHaveBeenCalled()
	expect(f.parent.upsertSubagentGroup).not.toHaveBeenCalled()
	expect(f.parent.alphaMessages).toEqual(before)
})

async function replaceLedger(
	f: Awaited<ReturnType<typeof fixture>>,
	change: (state: ReturnType<AgentControlStore["getSnapshot"]>) => void,
) {
	const external = new FileAgentControlPersistence(f.directory)
	const state = f.store.getSnapshot()
	change(state)
	await external.write(state)
}

it("detects a newly persisted obligation and repairs just its Worker projection", async () => {
	const f = await fixture()
	await replaceLedger(f, (state) => {
		const previous = state.verificationObligations[1]
		state.verificationObligations.push({
			...previous,
			id: "worker-change:external",
			changeSetId: "external",
			status: "required",
			review: undefined,
			appliedAt: undefined,
			createdAt: previous.createdAt + 2,
			updatedAt: previous.updatedAt + 2,
		})
	})
	await f.run()
	expect(f.parent.upsertSubagentGroup).toHaveBeenCalledTimes(1)
	expect(f.parent.upsertSubagentGroup.mock.calls[0][0]).toBe(f.groups[1])
	expect(f.groups[1].agents[0].parentVerification).toEqual(
		f.store.getWorkerVerificationSummary(f.groups[1].agents[0].taskId, f.rootTaskId),
	)
	expect(f.store.getVerificationObligations({ rootTaskId: f.rootTaskId })).toHaveLength(5)
	expect(f.writes).not.toHaveBeenCalled()
	f.parent.upsertSubagentGroup.mockClear()
	await f.run()
	expect(f.parent.upsertSubagentGroup).not.toHaveBeenCalled()
})

it("rejects foreign root ownership even when all inspected artifacts agree", async () => {
	const f = await fixture()
	const foreign = new FileAgentControlPersistence(f.directory)
	await foreign.acquireOwnerLease("foreign-host", { staleMs: 20000, updateMs: 5000, onCompromised: () => {} })
	cleanups.push(() => foreign.releaseOwnerLease("foreign-host"))
	await replaceLedger(f, (state) => {
		state.agents[0].runtimeOwnerId = "foreign-host"
	})
	await expect(f.run()).rejects.toThrow("owned by another live extension host")
	expect(f.writes).not.toHaveBeenCalled()
	expect(f.parent.upsertSubagentGroup).not.toHaveBeenCalled()
})

it("adopts unowned active records through the ordinary durable ownership check", async () => {
	const f = await fixture()
	await replaceLedger(f, (state) => {
		delete state.agents[0].runtimeOwnerId
	})
	await f.run()
	expect(f.writes).toHaveBeenCalledTimes(1)
	expect(f.store.getAgent(f.rootTaskId)?.runtimeOwnerId).toBe("fixture-owner")
	f.writes.mockClear()
	await f.run()
	expect(f.writes).not.toHaveBeenCalled()
})

it("does not reapply a captured artifact after a concurrent Discard takes ownership", async () => {
	const f = await fixture()
	const agent = f.groups[0].agents[0]
	const newer = { ...agent.changeSet!, status: "discarded" as const, updatedAt: 3 }
	f.load.mockImplementationOnce(async (_, id) => {
		agent.changeSet = newer
		return f.artifacts.get(id)!
	})
	await f.run()
	expect(agent.changeSet).toBe(newer)
	expect(f.provider.updateWorkerChangeSetHistory).not.toHaveBeenCalled()
	expect(f.parent.upsertSubagentGroup).not.toHaveBeenCalled()
})

it.each(["proof", "fallback", "same-group"])(
	"reconciles the replacement transcript during %s without restoring an obsolete group",
	async (phase) => {
		const f = await fixture()
		const original = f.groups[phase === "same-group" ? 0 : 3]
		const replacement = structuredClone(original)
		const worker = replacement.agents[0]
		worker.changeSet = { ...worker.changeSet!, id: "new-proposal", status: "pending_review" }
		const artifact = f.artifacts.get(original.agents[0].changeSet!.id)!
		f.artifacts.set("new-proposal", { ...artifact, id: "new-proposal", status: "pending_review" })
		let calls = 0
		f.load.mockImplementation(async (_, id) => {
			if (++calls === (phase === "proof" ? 1 : 2)) {
				if (phase === "same-group") f.parent.alphaMessages[0] = { subagentGroup: replacement }
				else f.parent.alphaMessages = [{ subagentGroup: replacement }]
			}
			if (phase !== "proof" && calls === 1) return { ...f.artifacts.get(id)!, status: "discarded" }
			return f.artifacts.get(id)!
		})
		await f.run()
		expect(f.store.getVerificationObligations().find((row) => row.changeSetId === "new-proposal")?.status).toBe(
			"required",
		)
		expect(f.parent.upsertSubagentGroup.mock.calls.map((args) => args[0])).toEqual([replacement])
	},
)

it("repairs a lone stale blocking flag once", async () => {
	const f = await fixture()
	const expected = f.groups[1].agents[0].requiresParentVerification
	f.groups[1].agents[0].requiresParentVerification = !expected
	await f.run()
	expect(f.groups[1].agents[0].requiresParentVerification).toBe(expected)
	expect(f.parent.upsertSubagentGroup.mock.calls.map((args) => args[0])).toEqual([f.groups[1]])
	await f.run()
	expect(f.parent.upsertSubagentGroup).toHaveBeenCalledTimes(1)
})

it("rolls back a failed transition and retries without publishing partial verification", async () => {
	const f = await fixture()
	await replaceLedger(f, (state) => {
		state.verificationObligations[1].status = "required"
		delete state.verificationObligations[1].review
		delete state.verificationObligations[1].appliedAt
	})
	f.writes.mockRejectedValueOnce(new Error("write failed"))
	await expect(f.run()).rejects.toThrow("write failed")
	expect(f.provider.publishParentVerificationTransition).not.toHaveBeenCalled()
	expect(f.parent.upsertSubagentGroup).not.toHaveBeenCalled()
	expect(JSON.parse(await fs.readFile(f.persistence.filePath, "utf8")).verificationObligations[1].status).toBe(
		"required",
	)
	await f.run()
	expect(
		f.store.getVerificationObligations().find((row) => row.workerTaskId === f.groups[1].agents[0].taskId)?.status,
	).toBe("pending")
	expect(f.provider.publishParentVerificationTransition).toHaveBeenCalledTimes(1)
	expect(f.parent.upsertSubagentGroup).toHaveBeenCalledTimes(1)
	await f.run()
	expect(f.provider.publishParentVerificationTransition).toHaveBeenCalledTimes(1)
})

it("rejects an artifact belonging to a different Worker before publishing it", async () => {
	const f = await fixture()
	const artifact = f.artifacts.get(f.groups[1].agents[0].changeSet!.id)!
	artifact.taskId = f.groups[2].agents[0].taskId
	await expect(f.run()).rejects.toThrow("does not match its recorded Worker and group")
	expect(f.writes).not.toHaveBeenCalled()
	expect(f.parent.upsertSubagentGroup).not.toHaveBeenCalled()
})
