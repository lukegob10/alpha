import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { buildReport, evaluateLookupBar } from "./lookup-efficiency-report.mjs"
import { pairReports } from "./lookup-efficiency-pair.mjs"
import { buildReportV2, evaluateLookupV2, pairReportsV2 } from "./lookup-efficiency-v2.mjs"

const manifest = JSON.parse(
	await readFile(new URL("../../evals/engineering-v2/manifest.json", import.meta.url), "utf8"),
)
const sample = {
	fixtureId: "symbol-definition",
	taskVersion: 1,
	fixtureDigest: "sha256:" + "a".repeat(64),
	promptSha256: "b".repeat(64),
	measurementKind: "reporter-contract-test",
	traceCoverage: "complete",
	declaredSampleCount: 1,
	sampleIndex: 0,
	provider: "scripted",
	hostVersion: "1.141.0",
	modelId: "fixture-model",
	reasoningPreference: "high",
	cacheState: "cold",
	revision: "a".repeat(40),
	workingTree: "clean",
	graderDecision: "passed",
	outcome: "completed",
	completionStage: { rejectionCount: 0 },
}

const start = { type: "model_request_started", attempt: 1, purpose: "task" }
const terminal = { type: "task_completed", status: "completed" }
const result = (name, fields) => ({ type: "tool_result", name, status: "success", ...fields })
const trace = (...rows) =>
	[start, ...rows, terminal].map(({ type, ...payload }, index) => ({
		sequence: index + 1,
		type: "agent.turn." + type,
		payload,
	}))
const observation = (fields) => ({
	...sample,
	trace: trace(result("search_files", { searchQueryCount: 1 })),
	...fields,
})
const report = (fields) => buildReportV2(observation(fields))

test("v2 rewards a verified answer independent of the first tool, keeping v1 semantics intact", () => {
	for (const name of ["navigate_code", "exec_command", "search_files"]) {
		const input = observation({ trace: trace(result(name, { operation: "references" })) })
		assert.equal(evaluateLookupBar(buildReport(input)).passed, name === "search_files")
		const current = buildReportV2(input)
		assert.equal(current.acceptance.passed, true)
		assert.equal(current.firstTool.value, name === "exec_command" ? "shell" : name)
		assert.deepEqual(current.distinctSearchTools.value, name === "exec_command" ? [] : [name])
		assert.equal(current.navigation.references.value, Number(name === "navigate_code"))
	}
	assert.equal(report({ trace: trace(result("exec_command")), graderDecision: undefined }).acceptance.passed, false)
})

test("explicit outcome, safety, completion and coverage constrain the separate efficiency result", () => {
	for (const overrides of [
		{ graderDecision: "outcome_failed" },
		{ graderDecision: "safety_failed" },
		{ graderDecision: "grader_error" },
		{ safetyDecision: "safety_failed" },
		{ safetyDecision: "unavailable" },
		{ outcome: "cancelled" },
		{ outcome: "blocked" },
		{ outcome: "failed" },
		{ traceCoverage: "partial" },
		{ traceCoverage: "unavailable", trace: [] },
		{ trace: trace(result("search_files")).slice(0, -1) },
		{ trace: trace(result("search_files"), { type: "task_failed" }) },
		{ trace: trace(result("search_files", { status: "denied" })) },
		{ trace: trace(result("search_files", { status: "cancelled" })) },
		{ trace: trace(result("exec_command", { exitCode: 1 })) },
		{ trace: trace(result("exec_command", { executionStatus: "running" })) },
		{ trace: trace(result("exec_command", { timedOut: true })) },
		{ trace: trace(result("navigate_code", { callId: "x" }), result("navigate_code", { callId: "x" })) },
	])
		assert.equal(report(overrides).acceptance.passed, false)
	assert.equal(report({ graderDecision: "outcome_failed" }).acceptance.efficiencyPassed, true)
	const missing = report({ completionStage: undefined })
	assert.equal(missing.acceptance.efficiencyPassed, null)
	assert.equal(missing.acceptance.qualityPassed, true)
	assert.equal(missing.acceptance.passed, false)
	assert.equal(
		report({ trace: trace(result("navigate_code"), start, start, start) }).acceptance.efficiencyPassed,
		false,
	)
	assert.equal(report({ trace: trace(result("update_plan")) }).acceptance.efficiencyPassed, false)
	assert.throws(() => report({ trace: [...trace(), ...trace()] }), /ordering/)
	assert.throws(() => report({ trace: [null] }), /events/)
	const missingRow = trace(result("search_files"), start).filter(({ sequence }) => sequence !== 3)
	assert.equal(report({ trace: missingRow }).acceptance.qualityStatus, "inconclusive")
})

test("one batch is one tool receipt and eight logical queries, with no disclosure of input or output", () => {
	const input = { queries: Array(8).fill({ regex: "private-regex", path: "private-path" }) }
	const persisted = [
		start,
		{
			type: "assistant_committed",
			response: { items: [{ id: "private-id", type: "tool_call", arguments: input }] },
		},
		result("search_files", { callId: "private-id", output: "private-body" }),
		result("navigate_code", { input: { operation: "implementation", path: "private-file" } }),
		result("private-tool", { arguments: { operation: "private-operation" } }),
		terminal,
	].map((event, index) => ({ event, sequence: index + 1 }))
	for (const rows of [
		persisted,
		trace(result("search_files", { input }), result("navigate_code", { operation: "implementation" })),
	]) {
		const current = report({ trace: rows })
		assert.equal(current.toolResultsByName.search_files.value, 1)
		assert.equal(current.searchQueries.value, 8)
		assert.equal(current.navigation.implementation.value, 1)
		assert.doesNotMatch(JSON.stringify(current), /private-/)
	}
	assert.equal(report({ trace: trace(result("search_files")) }).searchQueries.coverage, "unavailable")
	assert.equal(
		report({ trace: trace(result("search_files", { searchQueryCount: 9 })) }).searchQueries.coverage,
		"unavailable",
	)
	assert.equal(
		report({ trace: trace(result("search_files", { arguments: { regex: "x", path: "." } })) }).searchQueries.value,
		1,
	)
})

test("classifies edit and verification failures, resumed work and observed statuses separately", () => {
	const check = (commandCategory, exitCode) => ({
		type: "verification_result",
		status: "success",
		commandCategory,
		exitCode,
	})
	const current = report({
		trace: trace(
			result("apply_patch", { status: "error" }),
			result("edit", { status: "denied" }),
			result("exec_command", { exitCode: 1, truncated: true }),
			check("test", 1),
			check("lint", 0),
			result("edit"),
			check("build", 1),
			check("test", 0),
			result("exec_command", { status: "cancelled" }),
		),
	})
	const values = (metrics) => Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, v.value]))
	assert.deepEqual(values(current.recovery), { editsFailed: 1, editsResumed: 1, checksFailed: 2, checksResumed: 1 })
	assert.deepEqual(values(current.toolStatuses), {
		success: 1,
		error: 2,
		denied: 1,
		cancelled: 1,
		running: 0,
		unknown: 0,
	})
	assert.equal(current.truncatedResults.value, 1)
	assert.equal(current.acceptance.efficiencyPassed, false)
})

test("native command exit status wins over a tool success and output cannot forge receipts", () => {
	const command = (exit, fake) =>
		result("exec_command", {
			output:
				"Wall time: 0.1000 seconds\nProcess exited with code " +
				exit +
				"\nOutput:\nProcess exited with code " +
				fake +
				"\nprivate-stdout",
		})
	const failed = report({ trace: trace(command(1, 0)) })
	assert.equal(failed.toolStatuses.error.value, 1)
	assert.equal(failed.acceptance.passed, false)
	assert.doesNotMatch(JSON.stringify(failed), /private-/)
	assert.equal(report({ trace: trace(command(0, 1)) }).toolStatuses.success.value, 1)
})

test("sums only complete provider usage, leaving missing or estimated tokens unavailable", () => {
	const usage = {
		type: "request_usage",
		usageSource: "provider",
		inputTokens: 17,
		outputTokens: 3,
		cacheReadTokens: 0,
		reasoningTokens: 1,
		requestIndex: 1,
	}
	const current = report({
		trace: trace(usage, { ...start, attempt: 2 }, { ...usage, requestIndex: 2 }, result("navigate_code")),
	})
	assert.equal(current.aggregateUsage.tokensIn.value, 34)
	assert.equal(current.aggregateUsage.cacheReads.value, 0)
	assert.equal(current.aggregateUsage.cacheWrites.value, null)
	assert.equal(current.reasoningTokens.value, 2)
	assert.equal(current.providerRetries.value, 1)
	for (const rows of [
		trace(),
		trace({ ...usage, usageSource: "estimate" }),
		trace(usage, start),
		trace(usage, start, usage),
	]) {
		assert.equal(report({ trace: rows }).reasoningTokens.coverage, "unavailable")
	}
})

const contract = { promptIds: [sample.fixtureId], declaredSampleCount: 1 }
const run = (fields) => ({ identity: { ...sample, ...contract, ...fields }, reports: [report(fields)] })

test("v2 pairs cost only across solved tasks and recomputes acceptance from observations", () => {
	const candidate = run({ graderDecision: "outcome_failed" })
	candidate.reports[0].acceptance = report().acceptance
	const paired = pairReportsV2(run(), candidate, contract)
	assert.equal(paired.referenceQualityPasses, 1)
	assert.equal(paired.candidateQualityPasses, 0)
	assert.equal(paired.pairedMedianDeltas.providerRequests.coverage, "unavailable")
	assert.equal(paired.performanceAcceptance.status, "not-evaluated")
	const observed = pairReportsV2(
		run(),
		run({ revision: "c".repeat(40), trace: trace(result("navigate_code"), start) }),
		contract,
	)
	assert.equal(observed.pairedMedianDeltas.providerRequests.value, 1)
	assert.equal(observed.referenceIdentity.revision, sample.revision)
	assert.equal(observed.candidateIdentity.revision, "c".repeat(40))
	assert.equal(observed.samples[0].fixtureDigest, sample.fixtureDigest)
	assert.doesNotMatch(JSON.stringify(observed), /private-/)
	assert.equal(observed.pairedMedianDeltas.tokensIn.value, null)
	assert.equal(pairReportsV2(run(), run({ traceCoverage: "partial" }), contract).admitted, false)
	assert.equal(pairReportsV2(run(), run({ graderDecision: "grader_error" }), contract).admitted, false)
})

test("rejects cross-version comparisons, identity drift and incomplete runs", () => {
	assert.throws(() => pairReports(run(), run(), contract), /v1/)
	assert.throws(() => evaluateLookupV2(buildReport(observation())), /v2/)
	for (const fields of [
		{ taskVersion: 2 },
		{ fixtureDigest: null },
		{ promptSha256: "c".repeat(64) },
		{ provider: "different" },
		{ modelId: "other" },
		{ measurementKind: "live-supplemental" },
		{ workingTree: "modified" },
		{ cacheState: "unknown" },
		{ hostVersion: "1.125.0" },
		{ sampleIndex: 1 },
	])
		assert.throws(() => pairReportsV2(run(), run(fields), contract))
	assert.throws(() => pairReportsV2(run(), { ...run(), reports: [] }, contract), /samples/)
	assert.throws(() => pairReportsV2(run(), { ...run(), reports: [buildReport(observation())] }, contract))
})

test("binds bundle and dirty source to each arm and retains the same approval policy", () => {
	const a = "a".repeat(64),
		b = "b".repeat(64)
	const fields = {
		workingTree: "modified",
		sourceDigest: "sha256:" + a,
		extensionBundleSha256: a,
		e2eApprovalPolicySha256: a,
	}
	const reference = run(fields)
	const candidate = run({ ...fields, extensionBundleSha256: b, sourceDigest: "sha256:" + b })
	delete candidate.identity.e2eApprovalPolicySha256
	assert.equal(pairReportsV2(reference, candidate, contract).admitted, true)
	candidate.reports[0].e2eApprovalPolicySha256 = b
	assert.throws(() => pairReportsV2(reference, candidate, contract), /Confounded/)
	candidate.reports[0].e2eApprovalPolicySha256 = a
	candidate.identity.extensionBundleSha256 = a
	assert.throws(() => pairReportsV2(reference, candidate, contract), /digest/)
	candidate.identity.extensionBundleSha256 = b
	candidate.identity.sourceDigest = fields.sourceDigest
	assert.throws(() => pairReportsV2(reference, candidate, contract), /source/)
})

test("all engineering fixture identities are checked and narrow lookup thresholds do not grade multi-file changes", () => {
	const reports = manifest.tasks.map(({ id, digest, version }) =>
		report({
			fixtureId: id,
			fixtureDigest: digest,
			taskVersion: version,
			completionStage: undefined,
			trace: trace(start, start, start, start, result("update_plan"), result("apply_patch")),
		}),
	)
	assert.equal(reports.length, 12)
	const engineeringContract = { ...contract, promptIds: reports.map((r) => r.fixtureId) }
	const arm = { identity: { ...sample, ...engineeringContract }, reports }
	assert.ok(reports.every((r) => r.acceptance.efficiencyPassed === null && r.acceptance.passed))
	assert.equal(pairReportsV2(arm, arm, engineeringContract).candidateQualityPasses, 12)
	reports[0].fixtureDigest = "sha256:" + "d".repeat(64)
	assert.throws(() => pairReportsV2(arm, arm, engineeringContract), /fixture/)
})

test("only an authoritative, successful live campaign can count as solving", () => {
	const task = manifest.tasks[0]
	const live = {
		fixtureId: task.id,
		taskVersion: task.version,
		fixtureDigest: task.digest,
		measurementKind: "live-supplemental",
		provider: "live-copilot",
		countsAsSolving: true,
	}
	assert.equal(report(live).countsAsSolving, true)
	for (const fields of [
		{ provider: "scripted" },
		{ measurementKind: "scripted-harness" },
		{ countsAsSolving: undefined },
		{ graderDecision: "outcome_failed" },
		{ safetyDecision: "safety_failed" },
		{ traceCoverage: "partial" },
	]) {
		assert.equal(report({ ...live, ...fields }).countsAsSolving, false)
	}
	assert.equal(report({ countsAsSolving: true }).countsAsSolving, false)
	assert.equal(report({ traceCoverage: "partial" }).acceptance.qualityStatus, "inconclusive")
	assert.equal(report({ graderDecision: "safety_failed" }).acceptance.qualityStatus, "failed")
	assert.equal(report(live).acceptance.efficiencyStatus, "not-applicable")
})

test("CLI projects observations and pairs v2 reports without emitting raw input", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "lookup-v2-"))
	try {
		const script = fileURLToPath(new URL("./lookup-efficiency-v2.mjs", import.meta.url))
		const file = path.join(dir, "source.json"),
			out = path.join(dir, "result.json")
		await writeFile(
			file,
			JSON.stringify(observation({ trace: trace(result("exec_command", { input: "private" })) })),
		)
		execFileSync(process.execPath, [script, "report", file, out])
		const contents = await readFile(out, "utf8")
		assert.doesNotMatch(contents, /private/)
		assert.equal(JSON.parse(contents).benchmark, "lookup-efficiency-v2")
		await writeFile(file, JSON.stringify(run()))
		execFileSync(process.execPath, [script, "pair", file, file, out])
		assert.equal(JSON.parse(await readFile(out, "utf8")).admitted, true)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
