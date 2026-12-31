import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { z } from "zod"

import { loadEngineeringSet, readEngineeringCase } from "./engineering"
import { projectEngineeringAttempt } from "./engineeringReport"
import { runProblemSolvingAttempt } from "./problemSolvingCampaign"
import { extensionBundleDigest, workingTreeIdentity } from "./problemSolvingLive"
import { digestBenchmarkDirectory } from "./loader"

const repository = path.resolve(import.meta.dirname, "../../../..")
const evalRoot = path.join(repository, "evals")
const runner = path.join(repository, "apps/vscode-e2e")
const hostVersion = "1.141.0"
const replacements = z
	.array(
		z.strictObject({
			path: z.string().regex(/^src\/(?:[\w-]+\/)*[\w.-]+\.js$/),
			before: z.string().min(1),
			after: z.string(),
		}),
	)
	.min(1)
	.max(32)

async function applyReference(workspace: string, reference: Buffer) {
	for (const edit of replacements.parse(JSON.parse(reference.toString("utf8")))) {
		const target = path.join(workspace, edit.path)
		const text = (await fs.readFile(target, "utf8")).replace(/\r\n/g, "\n")
		assert.equal(text.split(edit.before).length, 2, "Ambiguous reference edit")
		await fs.writeFile(
			target,
			text.replace(edit.before, () => edit.after),
		)
	}
}

async function check() {
	const { values } = parseArgs({ options: { host: { type: "string" }, output: { type: "string" } } })
	const { tasks } = await loadEngineeringSet(evalRoot)
	const source = path.resolve(values.host ?? repository)
	const output = values.output
		? path.resolve(values.output)
		: await fs.mkdtemp(path.join(os.tmpdir(), "alpha-engineering-"))
	if (values.output) await fs.mkdir(output)
	const captured = path.join(output, "host")
	const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim()
	const tree = workingTreeIdentity(source, "engineering-v2")
	const identity = {
		revision,
		workingTree: tree.clean ? ("clean" as const) : ("modified" as const),
		sourceDigest: "sha256:" + tree.digest,
		extensionBundleSha256: values.host ? await extensionBundleDigest(source) : "",
		cacheState: "cold" as const,
		declaredSampleCount: 1,
		promptIds: tasks.map((task) => task.id),
		provider: "scripted" as const,
		hostVersion,
		modelId: "engineering-script",
		reasoningPreference: "none",
	}
	if (values.host) {
		// The same consumer and frozen workload exercise both source-built extensions.
		execFileSync(
			process.execPath,
			[
				"./out/runTest.js",
				"--vscode-version",
				hostVersion,
				"--provider",
				"scripted",
				"--require-all-tests",
				"--file",
				"engineering-v2.test",
				"--extension-development-path",
				path.join(source, "src"),
			],
			{ cwd: runner, stdio: "inherit", env: { ...process.env, ALPHA_ENGINEERING_V2_OUTPUT: captured } },
		)
		assert.equal(await extensionBundleDigest(source), identity.extensionBundleSha256)
		assert.deepEqual(workingTreeIdentity(source, "engineering-v2"), tree)
	}
	const reports = []
	for (const task of tasks) {
		const { reference } = await readEngineeringCase(evalRoot, task)
		for (const arm of values.host ? ["scripted"] : ["original", "reference"]) {
			const host = path.join(captured, task.id)
			const attempt = await runProblemSolvingAttempt({
				evalRoot,
				repositoryRoot: repository,
				suite: "engineering-v2",
				taskId: task.id,
				predeclaredDigest: task.digest,
				attemptRoot: output,
				attemptId: task.id + "-" + arm,
				hostVersion,
				provider: identity.provider,
				runExtension: async ({ workspace }) => {
					if (arm !== "original") await applyReference(workspace, reference)
					if (arm === "scripted") {
						// Only grade captured outputs identical to the controlled solution.
						// Never import arbitrary code from an external evidence directory.
						assert.equal(
							await digestBenchmarkDirectory(path.join(host, "workspace")),
							await digestBenchmarkDirectory(workspace),
							task.id,
						)
					}
					return {
						phase: "sample",
						status: "passed",
						buildIdentity: revision,
						modelId: identity.modelId,
						effort: identity.reasoningPreference,
						usage: { cost: null, inputTokens: null, outputTokens: null, requests: null },
					}
				},
			})
			assert.equal(attempt.countsAsSolving, false)
			assert.equal(attempt.graderDecision, arm === "original" ? "outcome_failed" : "passed", task.id + " " + arm)
			if (arm === "scripted") {
				const trace = JSON.parse(await fs.readFile(path.join(host, "trace.json"), "utf8"))
				const report = await projectEngineeringAttempt(attempt, trace, identity)
				assert.equal(report.acceptance.passed, true, task.id + " missing complete scripted evidence")
				reports.push(report)
			}
		}
	}
	if (values.host)
		await fs.writeFile(
			path.join(output, "engineering.json"),
			JSON.stringify({ identity, reports }, null, 2) + "\n",
			{ flag: "wx" },
		)
	console.log(
		JSON.stringify({
			suite: "engineering-v2",
			cases: tasks.length,
			verified: values.host ? "scripted-author-check" : "original-fails-reference-passes",
			output,
			countsAsSolving: false,
		}),
	)
}

await check()
