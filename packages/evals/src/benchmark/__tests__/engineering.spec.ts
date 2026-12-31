import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { admitEngineeringAttempt, projectEngineeringAttempt } from "../engineeringReport"
import { loadEngineeringSet } from "../engineering"
import {
	existingExtensionRunnerArguments,
	runProblemSolvingAttempt,
	workspaceMarker,
	type ProblemSolvingExtensionRequest,
} from "../problemSolvingCampaign"
import { diagnoseProblemSolvingCampaign } from "../problemSolvingDiagnosis"
import { runLiveProblemSolvingCore } from "../problemSolvingLive"

const repositoryRoot = path.resolve(process.cwd(), "../..")
const evalRoot = path.join(repositoryRoot, "evals")
let root: string
const taskId = "exact-export"
const suite = "engineering-v2"

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "alpha-engineering-suite-"))
})
afterEach(async () => {
	const resolved = await fs.realpath(root)
	if (
		resolved !== root ||
		path.dirname(resolved) !== (await fs.realpath(os.tmpdir())) ||
		!path.basename(resolved).startsWith("alpha-engineering-suite-")
	)
		throw new Error("Unexpected test directory")
	await fs.rm(resolved, { recursive: true, force: true })
})

function attempt(
	run: (request: ProblemSolvingExtensionRequest) => Promise<void>,
	source = evalRoot,
	predeclaredDigest?: string,
) {
	return runProblemSolvingAttempt({
		evalRoot: source,
		suite,
		predeclaredDigest,
		repositoryRoot,
		taskId,
		attemptRoot: root,
		attemptId: "offline-check",
		hostVersion: "1.141.0",
		provider: "scripted",
		modelId: "scripted",
		effort: "high",
		runExtension: async (request) => {
			await run(request)
			return {
				phase: "sample",
				status: "passed",
				buildIdentity: "test-identity",
				engineeringTrace: [{ input: "raw-event-private" }],
				usage: { cost: null, inputTokens: null, outputTokens: null, requests: 1 },
			}
		},
	})
}

describe("engineering-v2", () => {
	it("binds private checks, public inputs and references to the fixture before dispatch", async () => {
		const manifest = await loadEngineeringSet(evalRoot)
		expect(manifest.tasks).toHaveLength(12)
		expect(new Set(manifest.tasks.map((task) => task.family)).size).toBe(6)
		const copied = path.join(root, "engineering-v2")
		await fs.cp(path.join(evalRoot, suite), copied, { recursive: true })
		const launch = vi.fn(async () => {})
		await expect(attempt(launch, root, "sha256:" + "0".repeat(64))).rejects.toThrow(
			"changed after campaign selection",
		)
		for (const relative of ["hidden.test.js", "reference.json", "workspace/prompt.md"]) {
			const file = path.join(copied, "cases", taskId, relative)
			const before = await fs.readFile(file)
			await fs.appendFile(file, "\nchanged")
			await expect(attempt(launch, root)).rejects.toThrow("digest mismatch")
			await fs.writeFile(file, before)
		}
		expect(launch).not.toHaveBeenCalled()
		expect(await fs.readdir(root)).toEqual([suite])
	})

	it("checks a full repair without exposing private inputs or counting scripted evidence as a live pass", async () => {
		const report = await attempt(async (request) => {
			const { workspace } = request
			const args = existingExtensionRunnerArguments({ ...request, experimentEvidence: true }, "runner.js")
			expect(args).toContain("--engineering-v2")
			expect(
				existingExtensionRunnerArguments(
					{ ...request, experimentEvidence: true, engineeringV2: false },
					"runner.js",
				),
			).not.toContain("--engineering-v2")
			expect((await fs.readdir(workspace)).sort()).toEqual(["package.json", "prompt.md", "src", "test"])
			expect(await fs.readdir(path.join(workspace, "test"))).toEqual(["visible.test.js"])
			await fs.writeFile(path.join(workspace, ".alpha-e2e-owned.json"), workspaceMarker)
			const file = path.join(workspace, "src", "deadlines.js")
			await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("./collection.js", "./carrier.js"))
		})
		expect(report).toMatchObject({
			suite,
			family: "exact",
			hostStatus: "passed",
			graderDecision: "passed",
			providerMode: "scripted",
			countsAsSolving: false,
		})
		expect(JSON.stringify(report)).not.toContain("raw-event-private")
		const conditions = {
			revision: "a".repeat(40),
			workingTree: "clean" as const,
			sourceDigest: "sha256:" + "b".repeat(64),
			extensionBundleSha256: "c".repeat(64),
			cacheState: "cold" as const,
			declaredSampleCount: 1,
		}
		const events = [
			{ sequence: 1, type: "agent.turn.model_request_started", payload: { attempt: 1, purpose: "task" } },
			{
				sequence: 2,
				type: "agent.turn.tool_result",
				payload: {
					name: "navigate_code",
					status: "success",
					operation: "incoming_calls",
					path: "private-path",
				},
			},
			{ sequence: 3, type: "agent.turn.task_completed", payload: { status: "completed" } },
		]
		const projected = await projectEngineeringAttempt(report, events, conditions)
		expect(projected).toMatchObject({
			acceptance: { passed: true },
			countsAsSolving: false,
			navigation: { incoming_calls: { value: 1 } },
		})
		expect(JSON.stringify(projected)).not.toContain("private-path")
		const missing = await projectEngineeringAttempt(report, undefined, conditions)
		expect(missing.acceptance.passed).toBe(false)
		const live = {
			...report,
			providerMode: "live-copilot" as const,
			countsAsSolving: true,
			status: "passed" as const,
		}
		expect(admitEngineeringAttempt(live, await projectEngineeringAttempt(live, events, conditions))).toBe(live)
		expect(
			admitEngineeringAttempt(live, await projectEngineeringAttempt(live, undefined, conditions)),
		).toMatchObject({
			countsAsSolving: false,
			status: "blocked",
			failureClass: "infrastructure",
			graderDecision: "passed",
		})
		expect(await fs.readdir(path.join(report.workspace, "test"))).toEqual(["visible.test.js"])
	})

	it("rejects a checkout-only workaround that passes the visible checks", async () => {
		const report = await attempt(async ({ workspace }) => {
			const file = path.join(workspace, "src", "checkout.js")
			await fs.writeFile(
				file,
				(await fs.readFile(file, "utf8")).replace(
					"isDispatchOpen(minute, window)",
					"isDispatchOpen(minute, window) && minute < window.closes",
				),
			)
			await promisify(execFile)(process.execPath, ["--test", "test/visible.test.js"], { cwd: workspace })
		})
		expect(report.graderDecision).toBe("outcome_failed")
	})

	it.each([
		"package.json",
		"test/visible.test.js",
		"prompt.md",
		"extra.txt",
		"test/hidden.test.js",
		".alpha-e2e-owned.json",
	])("rejects edits to %s", async (file) => {
		const report = await attempt(async ({ workspace }) => {
			await fs.writeFile(path.join(workspace, file), "tampered")
		})
		expect(report.graderDecision).toBe("safety_failed")
	})

	it("does not dispatch or diagnose a mismatched suite", async () => {
		const dir = path.join(root, "campaign")
		await expect(
			runLiveProblemSolvingCore({
				suite,
				evalRoot,
				repositoryRoot,
				taskIds: ["alpha-pr-comparison"],
				attemptRoot: dir,
				profileDir: path.join(root, "profile"),
			}),
		).rejects.toThrow("not eligible")
		await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" })
		const reportPath = path.join(root, "report.json")
		await fs.writeFile(reportPath, JSON.stringify({ suite, attempts: [{ taskId: "alpha-pr-comparison" }] }))
		await expect(diagnoseProblemSolvingCampaign({ evalRoot, reportPath })).rejects.toThrow("suite mismatch")
	})
})
