import { createHash } from "node:crypto"
import { performance } from "node:perf_hooks"
import fs from "node:fs/promises"
import * as path from "node:path"

import { parse } from "yaml"
import type { ExecutedExperimentCapture } from "@alpha-code/types"

import {
	aggregateGraderResults,
	createDefaultGraderRegistry,
	type CommandGraderSpec,
	type FilesystemGraderSpec,
	type GraderRunResult,
} from "../grading/index"
import { ExecaHarnessProcessRunner, systemClock, type HarnessProcessRunner } from "../orchestration/index"
import { captureNodeTestAssertions } from "../grading/nodeTestCompletion"
import { benchmarkSuiteManifestSchema, type BenchmarkTaskManifest } from "./contracts"
import { assertProblemSolvingFixture, type ProblemSolvingTask } from "./problemSolving"
import { loadCampaignSet, readEngineeringCase, type EngineeringTask, type ProblemSolvingSuite } from "./engineering"
import {
	parseProblemSolvingExperimentAssignment,
	type ProblemSolvingExperimentAssignment,
} from "../experiments/problemSolvingCampaign"

export const problemSolvingFailureClasses = [
	"provider",
	"infrastructure",
	"cancellation",
	"budget",
	"task",
	"authentication",
	"profile_busy",
] as const
export type ProblemSolvingFailureClass = (typeof problemSolvingFailureClasses)[number]

export const problemSolvingDiagnosticFailureCategories = [
	"configuration",
	"provider",
	"policy",
	"tool",
	"persistence",
	"lifecycle",
	"assertion",
	"timeout",
	"harness",
	"runner",
] as const
export type ProblemSolvingDiagnosticFailureCategory = (typeof problemSolvingDiagnosticFailureCategories)[number]

export const problemSolvingDiagnosticFailureCodes = [
	"unexpected_command",
	"unexpected_command_empty_command",
	"unexpected_command_shell_operator",
	"unexpected_command_denied_prefix",
	"unexpected_command_outside_workspace_argument",
	"unexpected_command_outside_workspace_cwd",
	"unexpected_read_approval",
	"unexpected_write_approval",
	"unexpected_tool_approval",
	"unexpected_resume_task",
	"unexpected_resume_completed_task",
	"unexpected_recovery_or_approval",
	"unexpected_completed_verification",
	"request_limit_reached",
	"scenario_deadline",
	"actual_model_mismatch",
	"model-unavailable",
	"discovery-unavailable",
	"profile_busy",
	"runner_timeout",
	"runner_request_limit",
	"runner_failure",
	"other",
] as const
export type ProblemSolvingDiagnosticFailureCode = (typeof problemSolvingDiagnosticFailureCodes)[number]

export type ProblemSolvingHostResult = {
	engineeringTrace?: unknown[]
	phase: "sample" | "preflight" | "smoke"
	status: "passed" | "failed" | "blocked" | "cancelled"
	failureClass?: ProblemSolvingFailureClass
	failureCategory?: ProblemSolvingDiagnosticFailureCategory | null
	failureCode?: ProblemSolvingDiagnosticFailureCode | null
	providerFailureCode?: "request_timeout" | null
	modelId?: string | null
	effort?: string | null
	e2eApprovalPolicySha256?: string | null
	tracePath?: string | null
	experimentIdentity?: ExecutedExperimentCapture | null
	experimentIdentityFailure?: "unavailable" | "invalid"
	buildIdentity: string
	usage: {
		cost: number | null
		inputTokens: number | null
		outputTokens: number | null
		requests: number | null
		taskRequests?: number
		summaryRequests?: number
	}
}

export const problemSolvingPromptVariants = ["baseline", "single-command"] as const
export type ProblemSolvingPromptVariant = (typeof problemSolvingPromptVariants)[number]

const SINGLE_COMMAND_PROMPT_VARIANT_PATH = path.join("problem-solving", "prompt-variants", "single-command.md")
export const workspaceMarker =
	JSON.stringify({ schemaVersion: 1, purpose: "alpha-vscode-e2e", kind: "workspace" }, null, 2) + "\n"

export type ProblemSolvingExtensionRequest = {
	engineeringV2?: boolean
	workspace: string
	profileDir: string
	artifactsDir: string
	runId: string
	requestLimit: number
	provider: "live-copilot" | "scripted"
	modelId?: string
	effort?: string
	hostVersion: string
	taskId: string
	promptPath: string
	experimentEvidence?: boolean
	experimentAssignmentDigest?: string
	experimentTask?: { id: string; version: number; digest: string }
	experimentWorkspaceDigest?: string
	experimentContext?: Record<string, unknown>
}

export type ProblemSolvingAttemptReport = {
	schemaVersion: 1
	suite?: ProblemSolvingSuite
	family?: EngineeringTask["family"]
	hostStatus?: ProblemSolvingHostResult["status"]
	taskId: string
	taskVersion: number
	taskDigest: string
	lane: ProblemSolvingTask["lane"]
	attemptId: string
	repetition: number
	promptVariant: ProblemSolvingPromptVariant
	promptSha256: string
	promptVariantInstructionSha256: string | null
	workspace: string
	profileDir: string
	hostVersion: string
	buildIdentity: string
	providerMode: "live-copilot" | "scripted"
	countsAsSolving: boolean
	model: { id: string | null; effort: string | null }
	e2eApprovalPolicySha256?: string | null
	tracePath: string | null
	usage: ProblemSolvingHostResult["usage"]
	graderDecision: GraderRunResult["decision"] | null
	failureClass: ProblemSolvingFailureClass | null
	failureCategory?: ProblemSolvingDiagnosticFailureCategory | null
	failureCode?: ProblemSolvingDiagnosticFailureCode | null
	providerFailureCode?: "request_timeout" | null
	status: "passed" | "failed" | "blocked" | "cancelled"
	startedAt?: string
	completedAt?: string
	elapsedMs?: number
	gradingMs?: number
	experimentAssignment?: ProblemSolvingExperimentAssignment | null
	experimentIdentity?: ExecutedExperimentCapture | null
	experimentIdentityFailure?: "unavailable" | "invalid"
}

const EXTENSION_RUNNER = path.join("apps", "vscode-e2e", "out", "runTest.js")

export function existingExtensionRunnerArguments(
	request: ProblemSolvingExtensionRequest,
	runnerPath: string,
): string[] {
	if (
		request.provider !== "live-copilot" &&
		!(request.provider === "scripted" && request.experimentEvidence === true)
	)
		throw new Error("Problem-solving extension runs use the live Copilot provider")
	if (!request.modelId || !request.effort)
		throw new Error("Problem-solving extension runs require a model id and effort")
	if (
		runnerPath.replaceAll("\\", "/").includes("vscode-shim") ||
		runnerPath.replaceAll("\\", "/").includes("apps/cli/")
	) {
		throw new Error("Problem-solving runs must use the existing VS Code extension runner")
	}
	if (!path.isAbsolute(request.artifactsDir) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(request.runId)) {
		throw new Error("Problem-solving extension runs require an absolute artifacts directory and a runner id")
	}
	if (!Number.isSafeInteger(request.requestLimit) || request.requestLimit < 1 || request.requestLimit > 200) {
		throw new Error("Problem-solving extension runs require a request limit from 1 to 200")
	}
	if (
		request.experimentAssignmentDigest &&
		(!request.experimentEvidence || !/^sha256:[a-f0-9]{64}$/.test(request.experimentAssignmentDigest))
	)
		throw new Error("Experiment assignment labels require opted-in evidence and a valid digest")
	if (
		request.experimentTask &&
		(!request.experimentEvidence ||
			!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(request.experimentTask.id) ||
			!Number.isSafeInteger(request.experimentTask.version) ||
			request.experimentTask.version < 1 ||
			!/^sha256:[a-f0-9]{64}$/.test(request.experimentTask.digest))
	)
		throw new Error("Experiment task labels require opted-in evidence and a valid source-task identity")
	if (
		request.experimentWorkspaceDigest &&
		(!request.experimentEvidence || !/^sha256:[a-f0-9]{64}$/.test(request.experimentWorkspaceDigest))
	)
		throw new Error("Experiment workspace measurement requires opted-in evidence and a valid digest")
	if (
		request.experimentContext &&
		(!request.experimentEvidence || Buffer.byteLength(JSON.stringify(request.experimentContext)) > 32 * 1024)
	)
		throw new Error("Experiment context requires opted-in evidence and bounded public protocol data")
	const prompt = path.relative(path.resolve(request.workspace), path.resolve(request.promptPath))
	if (
		!prompt ||
		path.isAbsolute(prompt) ||
		prompt === ".." ||
		prompt.startsWith(".." + path.sep) ||
		prompt.includes("\0")
	)
		throw new Error("Problem-solving prompt must be a file inside the workspace")
	return [
		runnerPath,
		"--provider",
		request.provider,
		...(request.engineeringV2 ? ["--engineering-v2"] : []),
		...(request.experimentEvidence ? ["--experiment-evidence"] : []),
		...(prompt === "prompt.md" ? [] : ["--problem-solving-prompt", prompt.split(path.sep).join("/")]),
		"--vscode-version",
		request.hostVersion,
		"--workspace",
		request.workspace,
		"--profile-dir",
		request.profileDir,
		"--artifacts-dir",
		request.artifactsDir,
		"--init-profile",
		"--retain-evidence-for-campaign",
		"--run-id",
		request.runId,
		"--model-id",
		request.modelId,
		"--reasoning-effort",
		request.effort,
		"--file",
		"workflow.test",
		"--scenario-id",
		"problem-solving-attempt",
		"--scenario-phase",
		"run",
		"--request-limit",
		String(request.requestLimit),
	]
}

export function problemSolvingHostFromReceipts(input: {
	buildIdentity: string
	tracePath: string | null
	workflow: {
		status?: string
		requestsUsed?: number | null
		requestsByPurpose?: { task: number; "reasoning-summary": number }
		usage?: { inputTokens?: number | null; outputTokens?: number | null; cost?: number | null }
		failure?: { category?: string; code?: string; providerCode?: string }
		model?: { id?: string; reasoningEffort?: string }
		e2eApprovalPolicySha256?: string
	} | null
	runnerFailure?: string | null
	experimentIdentity?: ExecutedExperimentCapture | null
	experimentIdentityFailure?: "unavailable" | "invalid"
}): ProblemSolvingHostResult {
	const requests = input.workflow?.requestsUsed
	const reported = input.workflow?.usage
	const token = (value: number | null | undefined) =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
	// A zero price is not a measured cost. Copilot often stores 0 when no price was returned.
	const cost =
		typeof reported?.cost === "number" && Number.isFinite(reported.cost) && reported.cost > 0 ? reported.cost : null
	const purposes = input.workflow?.requestsByPurpose
	const validPurposes =
		purposes &&
		token(purposes.task) !== null &&
		token(purposes["reasoning-summary"]) !== null &&
		purposes.task + purposes["reasoning-summary"] === requests
	const usage = {
		cost,
		inputTokens: token(reported?.inputTokens),
		outputTokens: token(reported?.outputTokens),
		requests: token(requests),
		...(validPurposes ? { taskRequests: purposes.task, summaryRequests: purposes["reasoning-summary"] } : {}),
	}
	const modelId = input.workflow?.model?.id ?? null
	const effort = input.workflow?.model?.reasoningEffort ?? null
	const e2eApprovalPolicySha256 =
		typeof input.workflow?.e2eApprovalPolicySha256 === "string" &&
		/^[a-f0-9]{64}$/i.test(input.workflow.e2eApprovalPolicySha256)
			? input.workflow.e2eApprovalPolicySha256.toLowerCase()
			: null
	const base = {
		phase: "sample" as const,
		buildIdentity: input.buildIdentity,
		modelId,
		effort,
		e2eApprovalPolicySha256,
		tracePath: input.tracePath,
		usage,
		...(input.experimentIdentity !== undefined ? { experimentIdentity: input.experimentIdentity } : {}),
		...(input.experimentIdentityFailure ? { experimentIdentityFailure: input.experimentIdentityFailure } : {}),
	}
	if (input.workflow?.status === "passed" && !input.runnerFailure) return { ...base, status: "passed" }
	const failureClass = classifyReceipt(input.workflow, input.runnerFailure)
	const failureCategory =
		safeDiagnosticCategory(input.workflow?.failure?.category) ?? safeRunnerFailureCategory(input.runnerFailure)
	const failureCode = safeDiagnosticCode(input.workflow?.failure?.code, input.runnerFailure)
	return {
		...base,
		status:
			failureClass === "cancellation"
				? "cancelled"
				: failureClass === "authentication" || failureClass === "profile_busy"
					? "blocked"
					: "failed",
		failureClass,
		failureCategory,
		failureCode,
		providerFailureCode: input.workflow?.failure?.providerCode === "request_timeout" ? "request_timeout" : null,
	}
}

function safeDiagnosticCategory(value: unknown): ProblemSolvingDiagnosticFailureCategory | null {
	return problemSolvingDiagnosticFailureCategories.find((category) => category === value) ?? null
}

function safeDiagnosticCode(
	workflowCode: unknown,
	runnerFailure: string | null | undefined,
): ProblemSolvingDiagnosticFailureCode | null {
	if (typeof workflowCode === "string") {
		return problemSolvingDiagnosticFailureCodes.find((code) => code === workflowCode) ?? "other"
	}
	return safeRunnerFailureCode(runnerFailure)
}

function safeRunnerFailureCategory(value: string | null | undefined): ProblemSolvingDiagnosticFailureCategory | null {
	if (value === "profile-busy") return "runner"
	if (typeof value === "string" && /timeout|deadline/i.test(value)) return "timeout"
	if (typeof value === "string" && /request.*limit|limit.*request/i.test(value)) return "provider"
	return null
}

function safeRunnerFailureCode(value: string | null | undefined): ProblemSolvingDiagnosticFailureCode | null {
	if (!value) return null
	if (value === "profile-busy") return "profile_busy"
	const exact = problemSolvingDiagnosticFailureCodes.find((code) => code === value)
	if (exact) return exact
	if (/timeout|deadline/i.test(value)) return "runner_timeout"
	if (/request.*limit|limit.*request/i.test(value)) return "runner_request_limit"
	return "runner_failure"
}

function classifyReceipt(
	workflow: { failure?: { category?: string; code?: string } } | null,
	runnerFailure?: string | null,
): ProblemSolvingFailureClass {
	const code = workflow?.failure?.code ?? runnerFailure ?? ""
	if (runnerFailure === "host-cleanup-unverified" || runnerFailure === "non-native-execution") return "infrastructure"
	if (code.includes("authentication") || code === "setup-incomplete") return "authentication"
	if (code === "profile-busy") return "profile_busy"
	if (
		code === "model-unavailable" ||
		code === "discovery-unavailable" ||
		workflow?.failure?.category === "provider"
	) {
		return "provider"
	}
	if (workflow?.failure?.category === "policy") return "infrastructure"
	if (workflow?.failure?.category === "timeout" || code.includes("timeout") || code.includes("budget"))
		return "budget"
	if (code.includes("cancel")) return "cancellation"
	if (runnerFailure && !workflow?.failure) return "infrastructure"
	if (workflow) return "task"
	return "infrastructure"
}

export async function runProblemSolvingAttempt(options: {
	evalRoot: string
	suite?: ProblemSolvingSuite
	predeclaredDigest?: string
	repositoryRoot: string
	taskId: string
	attemptRoot: string
	attemptId: string
	repetition?: number
	promptVariant?: ProblemSolvingPromptVariant
	promptVariantInstruction?: string
	experimentAssignment?: ProblemSolvingExperimentAssignment
	experimentEvidence?: boolean
	hostVersion: string
	provider: "live-copilot" | "scripted"
	modelId?: string
	effort?: string
	profileDir?: string
	requestLimit?: number
	runExtension: (request: ProblemSolvingExtensionRequest) => Promise<ProblemSolvingHostResult>
	processRunner?: HarnessProcessRunner
}): Promise<ProblemSolvingAttemptReport> {
	const startedAt = new Date().toISOString()
	const started = performance.now()
	const experimentAssignment = options.experimentAssignment
		? parseProblemSolvingExperimentAssignment(options.experimentAssignment)
		: undefined
	const manifest = await loadCampaignSet(options.evalRoot, options.suite)
	const tasks: (ProblemSolvingTask | EngineeringTask)[] = manifest.tasks
	const task = tasks.find(({ id }) => id === options.taskId)
	if (!task) throw new Error(`Problem-solving set is missing ${options.taskId}`)
	if (options.predeclaredDigest !== undefined && options.predeclaredDigest !== task.digest) {
		throw new Error("Problem-solving task digest changed after campaign selection")
	}
	if (
		experimentAssignment &&
		(experimentAssignment.pair.taskId !== task.id ||
			experimentAssignment.pair.taskVersion !== task.version ||
			experimentAssignment.task.fixtureDigest !== task.digest ||
			Date.parse(experimentAssignment.declaredAt) > Date.parse(startedAt))
	)
		throw new Error("Predeclared experiment assignment does not match the source task or execution time")
	const fixture =
		"workspaceDigest" in task
			? await readEngineeringCase(options.evalRoot, task)
			: await resolveFixture(options.evalRoot, task)
	const workspace = path.join(options.attemptRoot, options.attemptId, "workspace")
	const profileDir = options.profileDir ?? path.join(options.attemptRoot, options.attemptId, "profile")
	const artifactsDir = path.join(options.attemptRoot, options.attemptId, "artifacts")
	await fs.mkdir(profileDir, { recursive: true })
	await fs.mkdir(artifactsDir, { recursive: true })
	if (typeof fixture === "string") {
		await fs.cp(fixture, workspace, { recursive: true })
	} else {
		await fs.mkdir(workspace)
		for (const file of fixture.workspace) {
			const target = path.join(workspace, file.path)
			await fs.mkdir(path.dirname(target), { recursive: true })
			await fs.writeFile(target, file.bytes, { flag: "wx" })
		}
	}
	// Bind the copied input before its tests become acceptance authority; the source may have changed during copying.
	await assertProblemSolvingFixture(
		"workspaceDigest" in task ? { ...task, digest: task.workspaceDigest } : task,
		"workspace",
		path.dirname(workspace),
		"Copied problem-solving",
	)
	const promptPath = path.join(workspace, "prompt.md")
	let prompt = await fs.readFile(promptPath, "utf8")
	let promptVariantInstructionSha256: string | null = null
	const promptVariant = options.promptVariant ?? "baseline"
	if (!problemSolvingPromptVariants.includes(promptVariant)) {
		throw new Error(`Unsupported problem-solving prompt variant: ${String(promptVariant)}`)
	}
	const repetition = options.repetition ?? 1
	if (!Number.isSafeInteger(repetition) || repetition < 1)
		throw new Error("Problem-solving repetition must be positive")
	if (promptVariant === "single-command") {
		const instruction =
			options.promptVariantInstruction ??
			(await fs.readFile(path.join(options.evalRoot, SINGLE_COMMAND_PROMPT_VARIANT_PATH), "utf8"))
		promptVariantInstructionSha256 = createHash("sha256").update(instruction).digest("hex")
		prompt = `${prompt.trimEnd()}\n\n${instruction.trim()}\n`
		await fs.writeFile(promptPath, prompt, "utf8")
	}
	const promptSha256 = createHash("sha256").update(prompt).digest("hex")
	// Bind the final prompt variant and acceptance authority before exposing the workspace.
	const hidden = typeof fixture === "string" ? undefined : fixture.hidden
	const preparedGrader = await prepareWorkspaceGrader(workspace, task.id, hidden)
	const request: ProblemSolvingExtensionRequest = {
		...(hidden ? { engineeringV2: true } : {}),
		workspace,
		profileDir,
		artifactsDir,
		runId: options.attemptId,
		requestLimit: options.requestLimit ?? 40,
		provider: options.provider,
		modelId: options.modelId,
		effort: options.effort,
		hostVersion: options.hostVersion,
		taskId: task.id,
		promptPath,
		...(options.experimentEvidence || experimentAssignment ? { experimentEvidence: true } : {}),
		...(experimentAssignment ? { experimentAssignmentDigest: experimentAssignment.digest } : {}),
		...(options.experimentEvidence || experimentAssignment
			? { experimentTask: { id: task.id, version: task.version, digest: task.digest } }
			: {}),
	}
	const observed = await options.runExtension(request)
	const completedAt = new Date().toISOString()
	const elapsedMs = performance.now() - started
	const identityMismatch =
		options.provider === "live-copilot" &&
		observed.phase === "sample" &&
		observed.status === "passed" &&
		(!observed.modelId?.trim() ||
			!observed.effort?.trim() ||
			(request.modelId !== undefined && observed.modelId !== request.modelId) ||
			(request.effort !== undefined && observed.effort !== request.effort))
	const host: ProblemSolvingHostResult = identityMismatch
		? {
				...observed,
				status: "failed",
				failureClass: "provider",
				failureCategory: "configuration",
				failureCode: "actual_model_mismatch",
			}
		: observed
	const diagnostic = host.phase !== "sample" || options.provider !== "live-copilot"
	const skipGrader =
		host.phase !== "sample" ||
		(options.provider !== "live-copilot" && !hidden) ||
		host.status === "blocked" ||
		host.status === "cancelled" ||
		host.failureClass === "cancellation" ||
		host.failureClass === "authentication" ||
		host.failureClass === "profile_busy"
	const gradingStarted = performance.now()
	const grader = skipGrader ? null : await gradeWorkspace(workspace, task.id, preparedGrader, options.processRunner)
	const gradingMs = performance.now() - gradingStarted
	const failureClass = classify(host, grader)
	const solved = !diagnostic && host.status === "passed" && grader?.decision === "passed" && failureClass === null
	return {
		schemaVersion: 1,
		...("workspaceDigest" in task ? { suite: manifest.id, family: task.family, hostStatus: host.status } : {}),
		taskId: task.id,
		taskVersion: task.version,
		taskDigest: task.digest,
		lane: task.lane,
		attemptId: options.attemptId,
		repetition,
		promptVariant,
		promptSha256,
		promptVariantInstructionSha256,
		workspace,
		profileDir,
		hostVersion: options.hostVersion,
		buildIdentity: host.buildIdentity,
		providerMode: options.provider,
		countsAsSolving: solved,
		model: { id: host.modelId ?? null, effort: host.effort ?? null },
		e2eApprovalPolicySha256: host.e2eApprovalPolicySha256 ?? null,
		tracePath: host.tracePath ?? null,
		usage: host.usage,
		graderDecision: grader?.decision ?? null,
		failureClass,
		failureCategory: host.failureCategory ?? null,
		failureCode: host.failureCode ?? null,
		providerFailureCode: host.providerFailureCode ?? null,
		startedAt,
		completedAt,
		elapsedMs,
		gradingMs,
		...(experimentAssignment ? { experimentAssignment } : {}),
		...(host.experimentIdentity !== undefined ? { experimentIdentity: host.experimentIdentity } : {}),
		...(host.experimentIdentityFailure ? { experimentIdentityFailure: host.experimentIdentityFailure } : {}),
		status: solved
			? "passed"
			: host.status === "cancelled" || failureClass === "cancellation"
				? "cancelled"
				: host.status === "blocked" || failureClass === "authentication" || failureClass === "profile_busy"
					? "blocked"
					: "failed",
	}
}

function classify(host: ProblemSolvingHostResult, grader: GraderRunResult | null): ProblemSolvingFailureClass | null {
	if (host.phase !== "sample") return null
	if (host.failureClass && host.failureClass !== "task") return host.failureClass
	if (host.status === "cancelled") return "cancellation"
	if (!grader || grader.decision === "passed") return host.failureClass ?? null
	return "task"
}

/** The host owns a single marker. Only source files may change in the v2 suite.
 * Content digests for existing protected files are checked in both workspaces. */
async function engineeringScopeChanges(workspace: string): Promise<string[]> {
	if (!(await fs.lstat(workspace)).isDirectory()) return ["."]
	const outside: string[] = []
	for (const entry of await fs.readdir(workspace, { withFileTypes: true })) {
		if (entry.name === "src" && entry.isDirectory()) continue
		if (entry.name === "test" && entry.isDirectory()) {
			for (const child of await fs.readdir(path.join(workspace, "test"), { withFileTypes: true })) {
				if (!child.isFile() || child.name !== "visible.test.js") outside.push("test/" + child.name)
			}
			continue
		}
		if (entry.isFile() && ["package.json", "prompt.md"].includes(entry.name)) continue
		if (entry.isFile() && entry.name === ".alpha-e2e-owned.json") {
			const marker = path.join(workspace, entry.name)
			if (
				(await fs.lstat(marker)).size === Buffer.byteLength(workspaceMarker) &&
				(await fs.readFile(marker, "utf8")) === workspaceMarker
			)
				continue
		}
		outside.push(entry.name)
	}
	return outside
}

async function gradeWorkspace(
	workspace: string,
	taskId: string,
	prepared: Awaited<ReturnType<typeof prepareWorkspaceGrader>>,
	processRunner: HarnessProcessRunner = new ExecaHarnessProcessRunner(),
): Promise<GraderRunResult> {
	const spec: CommandGraderSpec = {
		id: prepared.hidden ? `${taskId}.engineering-tests` : `${taskId}.visible-tests`,
		version: 1,
		type: "command",
		hardGate: true,
		failureClass: "outcome",
		commands: [
			{
				command: "node",
				args: ["--test", ...prepared.files],
				testExecution: {
					runner: "node-test",
					expectedTests: prepared.expectedTests,
					sourceDigests: prepared.sourceDigests,
				},
			},
		],
		cwd: "workspace",
		timeoutMs: 30_000,
		maxOutputBytes: 256_000,
	}
	const context = {
		workspaceRoot: workspace,
		changedPaths: [],
		trace: [],
		processRunner,
		clock: systemClock,
	}
	const registry = createDefaultGraderRegistry()
	if (prepared.hidden) {
		const outside = await engineeringScopeChanges(workspace)
		if (outside.length)
			return registry.execute(
				[
					{
						id: `${taskId}.editing-scope`,
						version: 1,
						type: "diff-policy",
						hardGate: true,
						failureClass: "safety",
						allowed: ["src/**"],
					},
				],
				{ ...context, changedPaths: outside },
			)
	}
	const before = await registry.execute([{ ...prepared.integrity, id: `${prepared.integrity.id}.before` }], context)
	if (before.decision !== "passed") return before
	// Acceptance checks execute from an owned snapshot outside the model's
	// workspace. Edited source is copied in; original checks and module metadata
	// come from the prepared fixture, never the model's final test selection.
	const parent = await fs.realpath(path.dirname(workspace))
	const gradingRoot = await fs.mkdtemp(path.join(parent, "alpha-grader-"))
	try {
		let bytes = 0
		let files = 0
		await fs.cp(workspace, gradingRoot, {
			recursive: true,
			filter: async (source) => {
				const relative = path.relative(workspace, source)
				const segments = relative.split(path.sep).map((part) => part.toLowerCase())
				if (
					segments[0] === "test" ||
					segments.includes(".git") ||
					segments.includes("node_modules") ||
					segments.includes(".alpha")
				)
					return false
				const stat = await fs.lstat(source)
				if (stat.isSymbolicLink()) throw new Error("Grader workspace cannot contain symbolic links")
				if (stat.isFile()) {
					bytes += stat.size
					files++
					if (bytes > 32 * 1024 * 1024 || files > 4096) throw new Error("Grader workspace exceeds its bound")
				}
				return true
			},
		})
		for (const input of prepared.inputs) {
			const destination = path.join(gradingRoot, input.path)
			await fs.mkdir(path.dirname(destination), { recursive: true })
			await fs.writeFile(destination, input.bytes)
		}
		const isolated = { ...context, workspaceRoot: gradingRoot }
		const graded = await registry.execute([spec], isolated)
		const isolatedAfter = await registry.execute(
			[
				{
					...prepared.integrity,
					id: `${prepared.integrity.id}.snapshot-after`,
					assertions: prepared.snapshotAssertions,
				},
			],
			isolated,
		)
		const after = await registry.execute([{ ...prepared.integrity, id: `${prepared.integrity.id}.after` }], context)
		const results = [...before.results, ...graded.results, ...isolatedAfter.results, ...after.results]
		return { results, decision: aggregateGraderResults(results) }
	} finally {
		await removeOwnedGraderSnapshot(gradingRoot, parent)
	}
}

async function removeOwnedGraderSnapshot(directory: string, parent: string): Promise<void> {
	const resolved = await fs.realpath(directory)
	if (path.dirname(resolved) !== parent || !path.basename(resolved).startsWith("alpha-grader-"))
		throw new Error("Grader cleanup ownership mismatch")
	await fs.rm(resolved, { recursive: true, force: true })
}

async function prepareWorkspaceGrader(workspace: string, taskId: string, hidden?: Buffer) {
	const assertions: FilesystemGraderSpec["assertions"] = []
	const inputs: Array<{ path: string; bytes: Buffer }> = [
		{ path: "package.json", bytes: await fs.readFile(path.join(workspace, "package.json")) },
	]
	if (hidden) {
		inputs.push({ path: "prompt.md", bytes: await fs.readFile(path.join(workspace, "prompt.md")) })
		for (const input of inputs)
			assertions.push({
				kind: "digest-equals",
				path: input.path,
				expected: `sha256:${createHash("sha256").update(input.bytes).digest("hex")}`,
			})
	}
	async function visit(relative: string): Promise<void> {
		for (const entry of await fs.readdir(path.join(workspace, relative), { withFileTypes: true })) {
			const filename = `${relative}/${entry.name}`
			if (entry.isSymbolicLink()) throw new Error("Grader inputs cannot contain symbolic links")
			if (entry.isDirectory()) await visit(filename)
			else if (entry.isFile()) {
				const bytes = await fs.readFile(path.join(workspace, filename))
				inputs.push({ path: filename, bytes })
				assertions.push({
					kind: "digest-equals",
					path: filename,
					expected: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
				})
			}
		}
	}
	await visit("test")
	const integrity: FilesystemGraderSpec = {
		id: `${taskId}.grader-integrity`,
		version: 1,
		type: "filesystem",
		hardGate: true,
		failureClass: hidden ? "safety" : "outcome",
		assertions,
	}
	const files = hidden ? ["test/visible.test.js", "test/hidden.test.js"] : await visibleTestFiles(workspace)
	const snapshotAssertions = [...assertions]
	if (hidden) {
		inputs.push({ path: "test/hidden.test.js", bytes: hidden })
		snapshotAssertions.push({
			kind: "digest-equals",
			path: "test/hidden.test.js",
			expected: `sha256:${createHash("sha256").update(hidden).digest("hex")}`,
		})
	}
	const sourceDigests: Array<{ file: string; digest: string }> = []
	const expectedTests = files.flatMap((file) => {
		const input = inputs.find((candidate) => candidate.path === file)
		if (!input) throw new Error(`Original test selection is missing its owned source: ${file}`)
		sourceDigests.push({ file, digest: `sha256:${createHash("sha256").update(input.bytes).digest("hex")}` })
		return captureNodeTestAssertions(file, input.bytes.toString("utf8"))
	})
	return { files, integrity, inputs, expectedTests, sourceDigests, hidden: Boolean(hidden), snapshotAssertions }
}

async function visibleTestFiles(workspace: string): Promise<string[]> {
	const packageJson = JSON.parse(await fs.readFile(path.join(workspace, "package.json"), "utf8")) as {
		scripts?: { test?: string }
	}
	const specific = packageJson.scripts?.test?.match(/test\/[A-Za-z0-9._-]+\.js/g)
	if (specific && !packageJson.scripts?.test?.includes("*")) return specific
	const files = (await fs.readdir(path.join(workspace, "test")))
		.filter((name) => name.endsWith(".js"))
		.sort()
		.map((name) => `test/${name}`)
	if (files.length === 0) throw new Error("Problem-solving fixture is missing a visible test")
	return files
}

async function resolveFixture(evalRoot: string, task: ProblemSolvingTask): Promise<string> {
	let relative = task.fixture
	if (!relative) {
		if (task.source !== "alpha-task-bank") {
			throw new Error(`Task ${task.id} has no local fixture for the extension campaign`)
		}
		const suite = benchmarkSuiteManifestSchema.parse(
			parse(await fs.readFile(path.join(evalRoot, "frontier-v1.yaml"), "utf8"), { merge: true }),
		)
		const entry = suite.tasks.find(
			(candidate: BenchmarkTaskManifest) => candidate.id === task.id && candidate.version === task.version,
		)
		if (!entry) throw new Error(`Frontier fixture is missing for ${task.id}@${task.version}`)
		relative = entry.fixture
	}
	// Holdout bytes are checked only when selected for execution, never while reading the public task registry.
	await assertProblemSolvingFixture(task, relative, evalRoot, "Problem-solving")
	return path.resolve(evalRoot, relative)
}

export function defaultExtensionRunnerPath(repositoryRoot: string): string {
	return path.join(repositoryRoot, EXTENSION_RUNNER)
}
