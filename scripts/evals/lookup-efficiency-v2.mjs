import { readFile, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import {
	caseIds,
	count,
	measurementKinds,
	projectObservation,
	traceFromPersistedAgentTurns,
	unavailable,
} from "./lookup-efficiency-report.mjs"
import { median } from "./lookup-efficiency-pair.mjs"

const benchmark = "lookup-efficiency-v2"
const manifest = JSON.parse(
	await readFile(new URL("../../evals/engineering-v2/manifest.json", import.meta.url), "utf8"),
)
const engineering = new Map(manifest.tasks.map((task) => [task.id, task]))
const operations = [
	"definition",
	"references",
	"implementation",
	"incoming_calls",
	"workspace_symbols",
	"document_symbols",
]
const statuses = ["success", "error", "denied", "cancelled"]
const comparisonFields = ["provider", "hostVersion", "modelId", "reasoningPreference", "cacheState"]
const editTools = new Set(["apply_patch", "edit", "edit_file", "apply_diff", "write_to_file", "search_replace"])
const terminalEvents = new Set(["agent.turn.task_completed", "agent.turn.task_failed", "agent.turn.task_incomplete"])
const validCount = (n) => Number.isSafeInteger(n) && n >= 0
const hash = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)
const digest = (s) => typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s)
const validId = (s) => typeof s === "string" && /^[\w./:+-]{1,128}$/.test(s)

function requireEvidence(condition, message) {
	if (!condition) throw new Error(message)
}

function searchSize(payload, input) {
	const projected = payload.searchQueryCount ?? payload.queryCount
	if (projected !== undefined) return projected
	if (Array.isArray(input?.queries)) return input.queries.length
	if (typeof input?.regex === "string" && typeof input.path === "string") return 1
	return null
}

function receiptStatus(payload) {
	if (["denied", "cancelled"].includes(payload.status)) return payload.status
	if (payload.timedOut || payload.ok === false || (typeof payload.exitCode === "number" && payload.exitCode !== 0))
		return "error"
	if (payload.status === "error") return "error"
	// Persisted receipts may precede processTask's command metadata normalization.
	// Only inspect the control header. A command's stdout can forge later lines.
	if (
		["exec_command", "write_stdin"].includes(payload.name) &&
		typeof payload.output === "string" &&
		payload.executionStatus === undefined &&
		payload.exitCode === undefined
	) {
		const header =
			/^(?:Chunk ID: [^\r\n]+\r?\n)?Wall time: \d+\.\d{4} seconds\r?\n(?:Process exited with code (-?\d+)|Process running with session ID [1-9]\d*)\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n/.exec(
				payload.output,
			)
		if (header && !header[1]) return "running"
		if (header && Number(header[1]) !== 0) return "error"
	}
	const status = payload.executionStatus ?? payload.status
	return statuses.includes(status) || status === "running" ? status : "unknown"
}

// These sequences are diagnostics. A later successful edit alone cannot
// establish that the original defect was fixed.
function projectOperations(trace, coverage) {
	const observed = (n) =>
		coverage === "unavailable"
			? unavailable("Trace unavailable")
			: count(n, coverage === "complete" ? "complete" : "observed")
	const calls = new Map()
	const results = new Set()
	const tools = Object.fromEntries([...statuses, "running", "unknown"].map((name) => [name, 0]))
	const navigation = Object.fromEntries([...operations, "unknown"].map((name) => [name, 0]))
	const pendingChecks = new Set()
	const verification = { success: 0, error: 0, denied: 0, cancelled: 0, unknown: 0 }
	let editsFailed = 0,
		editsResumed = 0,
		checksFailed = 0,
		checksResumed = 0
	let pendingEdit = false,
		searchQueries = 0,
		unknownSearch = false,
		truncated = 0
	let terminal = null,
		consistent = true
	let previousSequence
	for (const { type, payload, sequence } of trace) {
		if (previousSequence !== undefined && sequence !== previousSequence + 1) consistent = false
		previousSequence = sequence
		if (terminal && type === "agent.turn.model_request_started") consistent = false
		if (terminalEvents.has(type)) {
			if (terminal) consistent = false
			terminal =
				type === "agent.turn.task_completed" && payload.status === "completed" ? "completed" : "incomplete"
		}
		if (type === "agent.turn.assistant_committed" && Array.isArray(payload.response?.items)) {
			for (const item of payload.response.items) {
				if (item?.type === "tool_call" && typeof item.id === "string") calls.set(item.id, item.arguments)
			}
		}
		if (type === "agent.turn.tool_call" && typeof payload.callId === "string")
			calls.set(payload.callId, payload.input)
		if (type === "agent.turn.verification_result") {
			const key = payload.commandCategory
			if (!["test", "build", "lint", "typecheck"].includes(key)) continue
			const status = receiptStatus(payload)
			verification[status === "running" ? "unknown" : status]++
			if (status === "error") {
				checksFailed++
				pendingChecks.add(key)
			} else if (status === "success" && pendingChecks.delete(key)) checksResumed++
		}
		if (type !== "agent.turn.tool_result") continue
		if (terminal) consistent = false
		const name = payload.name ?? payload.tool
		const input = payload.input ?? payload.arguments ?? calls.get(payload.callId)
		if (typeof payload.callId === "string") {
			if (results.has(payload.callId)) consistent = false
			results.add(payload.callId)
			calls.delete(payload.callId)
		}
		const status = receiptStatus(payload)
		tools[status]++
		if (payload.truncated === true) truncated++
		if (name === "search_files") {
			const n = searchSize(payload, input)
			if (!validCount(n) || n < 1 || n > 8) unknownSearch = true
			else searchQueries += n
		} else if (name === "navigate_code") {
			const operation = payload.operation ?? input?.operation
			navigation[operations.includes(operation) ? operation : "unknown"]++
		} else if (editTools.has(name)) {
			if (status === "error") {
				editsFailed++
				pendingEdit = true
			} else if (status === "success" && pendingEdit) {
				editsResumed++
				pendingEdit = false
			}
		}
	}
	const metrics = (values) => Object.fromEntries(Object.entries(values).map(([key, n]) => [key, observed(n)]))
	return {
		terminal,
		consistent: consistent && !calls.size && !tools.unknown,
		toolStatuses: metrics(tools),
		truncatedResults: observed(truncated),
		searchQueries: unknownSearch ? unavailable("Search batch size unavailable") : observed(searchQueries),
		navigation: metrics(navigation),
		verification: metrics(verification),
		recovery: metrics({ editsFailed, editsResumed, checksFailed, checksResumed }),
	}
}

function applyUsage(report, input, trace) {
	const events = trace.filter(({ type }) => type === "agent.turn.request_usage").map(({ payload }) => payload)
	const complete =
		report.traceCoverage === "complete" &&
		events.length > 0 &&
		events.length === report.providerRequests.value &&
		new Set(events.map((row) => row.requestIndex)).size === events.length &&
		events.every((row) => validCount(row.requestIndex) && row.usageSource === "provider")
	const usage = (rowKey, aggregateKey) => {
		const value = input.usage?.[aggregateKey] ?? input.usage?.[rowKey]
		if (validCount(value)) return count(value)
		if (complete && events.every((row) => validCount(row[rowKey]))) {
			const total = events.reduce((sum, row) => sum + row[rowKey], 0)
			if (validCount(total)) return count(total)
		}
		return unavailable("Complete provider usage unavailable")
	}
	for (const [key, field] of Object.entries({
		tokensIn: "inputTokens",
		tokensOut: "outputTokens",
		cacheReads: "cacheReadTokens",
		cacheWrites: "cacheWriteTokens",
	}))
		report.aggregateUsage[key] = usage(field, key)
	report.reasoningTokens = usage("reasoningTokens", "reasoningTokens")
}

export function buildReportV2(input) {
	const task = engineering.get(input.fixtureId)
	requireEvidence(task || caseIds.has(input.fixtureId), "Unknown evaluation fixture")
	const trace = traceFromPersistedAgentTurns(input.trace ?? [])
	requireEvidence(
		trace.length === (input.trace ?? []).length && trace.every((e, i) => !i || trace[i - 1].sequence < e.sequence),
		"Invalid trace ordering or events",
	)
	const metrics = projectObservation(input, trace, true)
	applyUsage(metrics, input, trace)
	const safety =
		input.safetyDecision ??
		(["passed", "safety_failed"].includes(metrics.correctness) ? metrics.correctness : "unavailable")
	const report = {
		benchmark,
		schemaVersion: 2,
		suite: task ? manifest.id : "lookup-efficiency-v1",
		fixtureId: input.fixtureId,
		fixtureDigest: digest(input.fixtureDigest) ? input.fixtureDigest : null,
		taskVersion: validCount(input.taskVersion) ? input.taskVersion : null,
		promptSha256: hash(input.promptSha256) ? input.promptSha256 : null,
		sourceDigest: digest(input.sourceDigest) ? input.sourceDigest : null,
		extensionBundleSha256: hash(input.extensionBundleSha256) ? input.extensionBundleSha256 : null,
		e2eApprovalPolicySha256: hash(input.e2eApprovalPolicySha256) ? input.e2eApprovalPolicySha256 : null,
		provider: validId(input.provider) ? input.provider : null,
		hostVersion:
			typeof input.hostVersion === "string" && /^\d+\.\d+\.\d+$/.test(input.hostVersion)
				? input.hostVersion
				: null,
		safety: ["passed", "safety_failed"].includes(safety) ? safety : "unavailable",
		...metrics,
		...projectOperations(trace, input.traceCoverage),
	}
	const acceptance = evaluateLookupV2(report)
	const countsAsSolving =
		task !== undefined &&
		input.countsAsSolving === true &&
		report.measurementKind === "live-supplemental" &&
		report.provider === "live-copilot" &&
		acceptance.qualityPassed
	return { ...report, acceptance, countsAsSolving }
}

export function evaluateLookupV2(report) {
	const task = engineering.get(report.fixtureId)
	requireEvidence(
		report.benchmark === benchmark &&
			report.schemaVersion === 2 &&
			(task
				? report.suite === manifest.id &&
					report.taskVersion === task.version &&
					report.fixtureDigest === task.digest
				: caseIds.has(report.fixtureId) && report.suite === "lookup-efficiency-v1"),
		"Invalid v2 workload or fixture identity",
	)
	const completeCount = (metric) => metric?.coverage === "complete" && validCount(metric.value)
	const sufficientTrace =
		report.traceCoverage === "complete" &&
		report.consistent === true &&
		["completed", "incomplete"].includes(report.terminal) &&
		completeCount(report.providerRequests) &&
		report.providerRequests.value > 0 &&
		completeCount(report.toolResults) &&
		report.toolResults.value > 0 &&
		completeCount(report.toolStatuses?.success) &&
		report.toolStatuses.success.value > 0
	const correct = report.correctness === "passed"
	const safe = report.safety === "passed" && report.correctness !== "safety_failed"
	const completed = report.outcome === "completed" && report.terminal === "completed"
	const qualityPassed = sufficientTrace && correct && safe && completed
	const failed =
		["outcome_failed", "safety_failed"].includes(report.correctness) ||
		report.safety === "safety_failed" ||
		(report.outcome === "failed" && report.correctness !== "grader_error")
	// Multi-file engineering is deliberately outside the narrow lookup budget.
	const efficiencyPassed =
		task || !sufficientTrace || !completeCount(report.completionRejections?.rejectionCount)
			? null
			: report.providerRequests.value <= 3 &&
				report.toolResults.value <= 4 &&
				["skill", "ticket", "spawn", "todo", "attemptCompletion"].every(
					(key) => completeCount(report.workflowTools?.[key]) && report.workflowTools[key].value === 0,
				) &&
				report.completionRejections.rejectionCount.value === 0
	return {
		passed: qualityPassed && (task !== undefined || efficiencyPassed === true),
		qualityStatus: qualityPassed
			? "passed"
			: failed && report.traceCoverage === "complete"
				? "failed"
				: "inconclusive",
		efficiencyStatus: task
			? "not-applicable"
			: efficiencyPassed === null
				? "inconclusive"
				: efficiencyPassed
					? "passed"
					: "failed",
		qualityPassed,
		efficiencyPassed,
		correct,
		safe,
		completed,
		sufficientTrace,
	}
}

function indexReports(run, promptIds, declared) {
	const identity = run.identity
	requireEvidence(
		identity?.declaredSampleCount === declared &&
			Array.isArray(run.reports) &&
			run.reports.length === promptIds.length * declared,
		"Missing or extra samples",
	)
	if (identity.promptIds !== undefined)
		requireEvidence(
			Array.isArray(identity.promptIds) &&
				identity.promptIds.length === promptIds.length &&
				promptIds.every((id) => identity.promptIds.includes(id)),
			"Inconsistent prompt declaration",
		)
	const indexed = new Map()
	for (const report of run.reports) {
		requireEvidence(
			promptIds.includes(report.fixtureId) && validCount(report.sampleIndex) && report.sampleIndex < declared,
			"Invalid sample identity",
		)
		const key = report.fixtureId + ":" + report.sampleIndex
		requireEvidence(!indexed.has(key), "Duplicate sample")
		requireEvidence(
			hash(report.promptSha256) &&
				digest(report.fixtureDigest) &&
				validCount(report.taskVersion) &&
				report.taskVersion > 0,
			"Missing or mismatched fixture identity",
		)
		requireEvidence(
			typeof report.revision === "string" &&
				/^[a-f0-9]{40}$/.test(report.revision) &&
				(report.workingTree === "clean" ||
					(report.workingTree === "modified" && digest(report.sourceDigest))) &&
				typeof report.hostVersion === "string" &&
				/^\d+\.\d+\.\d+$/.test(report.hostVersion) &&
				validId(report.modelId) &&
				validId(report.provider) &&
				validId(report.reasoningPreference) &&
				["warm", "cold"].includes(report.cacheState) &&
				measurementKinds.includes(report.measurementKind),
			"Missing execution identity",
		)
		for (const field of ["declaredSampleCount", "revision", "workingTree", ...comparisonFields]) {
			requireEvidence(
				report[field] !== "unknown" && report[field] === identity[field],
				"Inconsistent execution identity",
			)
		}
		if (report.sourceDigest != null || identity.sourceDigest != null)
			requireEvidence(
				digest(report.sourceDigest) && report.sourceDigest === identity.sourceDigest,
				"Inconsistent source digest",
			)
		for (const field of ["extensionBundleSha256", "e2eApprovalPolicySha256"]) {
			if (identity[field] != null)
				requireEvidence(
					hash(identity[field]) && report[field] === identity[field],
					"Inconsistent execution digest",
				)
			requireEvidence(
				(report[field] == null || hash(report[field])) && report[field] === run.reports[0][field],
				"Mixed execution digests",
			)
		}
		indexed.set(key, { report, acceptance: evaluateLookupV2(report) })
	}
	return indexed
}

function comparisonIdentity(report) {
	const fields = [
		...comparisonFields,
		"revision",
		"workingTree",
		"sourceDigest",
		"extensionBundleSha256",
		"e2eApprovalPolicySha256",
	]
	return Object.fromEntries(fields.map((field) => [field, report[field]]))
}

// Derive decisions from the recorded evidence. Never trust a serialized pass
// flag or give an unsuccessful arm a cost advantage over a completed task.
export function pairReportsV2(reference, candidate, contract) {
	const { promptIds, declaredSampleCount } = contract
	requireEvidence(
		validCount(declaredSampleCount) &&
			declaredSampleCount > 0 &&
			Array.isArray(promptIds) &&
			promptIds.length > 0 &&
			new Set(promptIds).size === promptIds.length &&
			(promptIds.every((id) => caseIds.has(id)) || promptIds.every((id) => engineering.has(id))),
		"Expected a predeclared prompt set from one workload",
	)
	const before = indexReports(reference, promptIds, declaredSampleCount)
	const after = indexReports(candidate, promptIds, declaredSampleCount)
	const samples = []
	const kinds = new Set()
	const fixtures = new Map()
	const metrics = ["providerRequests", "toolResults", "searchQueries", "tokensIn", "tokensOut", "durationMs"]
	const value = (report, name) => {
		const metric = report[name] ?? report.aggregateUsage?.[name]
		return metric?.coverage === "complete" && validCount(metric.value) ? metric.value : null
	}
	for (const [key, left] of before) {
		const right = after.get(key)
		requireEvidence(right, "Missing candidate sample")
		for (const field of [...comparisonFields, "measurementKind", "e2eApprovalPolicySha256"]) {
			requireEvidence(left.report[field] === right.report[field], "Confounded comparison")
		}
		for (const { report } of [left, right]) {
			kinds.add(report.measurementKind)
			const fixture = [report.fixtureDigest, report.promptSha256, report.taskVersion].join(":")
			if (!fixtures.has(report.fixtureId)) fixtures.set(report.fixtureId, fixture)
			requireEvidence(fixture === fixtures.get(report.fixtureId), "Mismatched fixture or prompt")
		}
		const successful = left.acceptance.qualityPassed && right.acceptance.qualityPassed
		const delta = Object.fromEntries(
			metrics.map((name) => {
				const a = value(left.report, name),
					b = value(right.report, name)
				return [name, successful && a !== null && b !== null ? b - a : null]
			}),
		)
		samples.push({
			fixtureId: left.report.fixtureId,
			taskVersion: left.report.taskVersion,
			fixtureDigest: left.report.fixtureDigest,
			promptSha256: left.report.promptSha256,
			sampleIndex: left.report.sampleIndex,
			reference: left.acceptance,
			candidate: right.acceptance,
			delta,
		})
	}
	requireEvidence(kinds.size === 1, "Mixed measurement kinds")
	const admitted = samples.every(({ reference, candidate }) =>
		[reference, candidate].every((arm) => arm.sufficientTrace && arm.qualityStatus !== "inconclusive"),
	)
	const medians = Object.fromEntries(
		metrics.map((name) => [
			name,
			admitted ? median(samples.map((sample) => sample.delta[name])) : unavailable("Incomplete comparison"),
		]),
	)
	return {
		benchmark,
		schemaVersion: 2,
		declaredSampleCount,
		promptIds,
		admitted,
		measurementKind: [...kinds][0],
		referenceIdentity: comparisonIdentity(reference.reports[0]),
		candidateIdentity: comparisonIdentity(candidate.reports[0]),
		samples,
		pairedMedianDeltas: medians,
		referenceQualityPasses: samples.filter((sample) => sample.reference.qualityPassed).length,
		candidateQualityPasses: samples.filter((sample) => sample.candidate.qualityPassed).length,
		performanceAcceptance: {
			status: "not-evaluated",
			reasons: ["Use the paired experiment decision policy for performance claims"],
		},
	}
}

async function readDocument(path) {
	const bytes = await readFile(path)
	if (bytes.length > 64 * 1024 * 1024) throw new Error("Evaluation file exceeds 64 MiB")
	return JSON.parse(bytes.toString("utf8"))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const [command, ...args] = process.argv.slice(2)
	let result
	if (command === "report" && args.length === 2) result = buildReportV2(await readDocument(args[0]))
	else if (command === "pair" && args.length === 3) {
		const reference = await readDocument(args[0])
		result = pairReportsV2(reference, await readDocument(args[1]), reference.identity)
	} else
		throw new Error(
			"Expected report <observations.json> <out.json> or pair <reference.json> <candidate.json> <out.json>",
		)
	await writeFile(args.at(-1), JSON.stringify(result, null, 2) + "\n")
}
