import { createHash, randomUUID } from "node:crypto"
import { execFileSync, execSync } from "node:child_process"
import { createRequire } from "node:module"
import * as fsSync from "node:fs"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { parseArgs } from "node:util"
import { admitEngineeringAttempt, projectEngineeringAttempt } from "./engineeringReport"
import type { ExecutedExperimentCapture } from "@alpha-code/types"

import { ExecaHarnessProcessRunner } from "../orchestration/index"
import { parseExecutedExperimentCapture } from "../evidence/executedExperimentCapture"
import { selectLiveMeasurementTasks } from "./problemSolving"
import { loadCampaignSet, type ProblemSolvingSuite } from "./engineering"
import {
	defaultExtensionRunnerPath,
	existingExtensionRunnerArguments,
	problemSolvingHostFromReceipts,
	problemSolvingPromptVariants,
	runProblemSolvingAttempt,
	workspaceMarker,
	type ProblemSolvingAttemptReport,
	type ProblemSolvingExtensionRequest,
	type ProblemSolvingPromptVariant,
} from "./problemSolvingCampaign"

const DEFAULT_HOST_VERSION = "1.141.0"
const DEFAULT_MODEL_ID = "gpt-5.6-luna"
const DEFAULT_EFFORT = "high"
const DEFAULT_REQUEST_LIMIT = 40
const ATTEMPT_TIMEOUT_MS = 1_100_000
const SCENARIO_TIMEOUT_MS = 900_000

type NativeRunner = {
	readRunOptions(args: string[], environment: NodeJS.ProcessEnv): Record<string, unknown>
	runExtensionTests(
		options: Record<string, unknown>,
		dependencies: { launchKind: "development-sidecar" },
	): Promise<{ failure?: string; hostCleanupVerified?: boolean; execution?: string }>
}

function loadNativeRunner(file: string): NativeRunner {
	// A namespaced tsImport URL can leak its hooks into compiled CJS, including bare Node builtins.
	const nativePath = path.resolve(file)
	const value = createRequire(nativePath)(nativePath) as Partial<NativeRunner> | null
	if (!value || typeof value.readRunOptions !== "function" || typeof value.runExtensionTests !== "function")
		throw new Error("The compiled native runner does not expose its supported programmatic API")
	return value as NativeRunner
}

const BUILD_INPUT_PATHS = [
	"src",
	"webview-ui",
	"packages/types",
	"packages/core",
	"packages/ipc",
	"packages/evals",
	"apps/vscode-e2e",
	"evals/problem-solving",
	"evals/problem-solving/prompt-variants/single-command.md",
	"scripts/evals",
	"package.json",
	"pnpm-lock.yaml",
]

export function workingTreeIdentity(
	repositoryRoot: string,
	suite: ProblemSolvingSuite,
): { clean: boolean; digest: string } {
	const inputs = suite === "engineering-v2" ? [...BUILD_INPUT_PATHS, "evals/engineering-v2"] : BUILD_INPUT_PATHS
	const fullStatus = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
		cwd: repositoryRoot,
		maxBuffer: 8 * 1_024 * 1_024,
	})
	const inputStatus = execFileSync(
		"git",
		["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...inputs],
		{ cwd: repositoryRoot, maxBuffer: 8 * 1_024 * 1_024 },
	)
	const trackedDiff = execFileSync("git", ["diff", "--binary", "HEAD", "--", ...inputs], {
		cwd: repositoryRoot,
		maxBuffer: 64 * 1_024 * 1_024,
	})
	const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ...inputs], {
		cwd: repositoryRoot,
		maxBuffer: 8 * 1_024 * 1_024,
	})
	const hash = createHash("sha256").update(inputStatus).update(trackedDiff)
	for (const relativePath of untracked.toString("utf8").split("\0").filter(Boolean)) {
		const filePath = path.join(repositoryRoot, relativePath)
		hash.update(relativePath)
		try {
			const stat = fsSync.lstatSync(filePath)
			if (stat.isFile()) hash.update(fsSync.readFileSync(filePath))
			else hash.update("non-file")
		} catch {
			hash.update("unreadable")
		}
	}
	return { clean: fullStatus.length === 0, digest: hash.digest("hex") }
}

export function orderProblemSolvingPromptVariants(
	variants: ProblemSolvingPromptVariant[],
	repetition: number,
): ProblemSolvingPromptVariant[] {
	if (variants.length === 2 && variants.includes("baseline") && variants.includes("single-command")) {
		return repetition % 2 === 0 ? ["single-command", "baseline"] : ["baseline", "single-command"]
	}
	return [...variants]
}

function parsePromptVariants(value: string | undefined): ProblemSolvingPromptVariant[] | undefined {
	if (value === undefined) return undefined
	const parsed = value.split(",").map((variant) => variant.trim())
	if (
		parsed.length === 0 ||
		parsed.some((variant) => !problemSolvingPromptVariants.includes(variant as ProblemSolvingPromptVariant)) ||
		new Set(parsed).size !== parsed.length
	) {
		throw new Error(
			`Problem-solving prompt variants must be unique values from: ${problemSolvingPromptVariants.join(", ")}`,
		)
	}
	return parsed as ProblemSolvingPromptVariant[]
}

export function readProblemSolvingRunPaths(env: NodeJS.ProcessEnv): { attemptRoot: string; profileDir: string } {
	const requiredPath = (key: string): string => {
		const value = env[key]
		if (!value || value.includes("\0") || !path.isAbsolute(value)) {
			throw new Error(`${key} must name an explicit absolute path`)
		}
		return value
	}
	return {
		attemptRoot: requiredPath("PROBLEM_SOLVING_ATTEMPT_ROOT"),
		profileDir: requiredPath("PROBLEM_SOLVING_PROFILE_DIR"),
	}
}

export async function extensionBundleDigest(repositoryRoot: string): Promise<string> {
	const bundlePath = path.join(repositoryRoot, "src", "dist", "extension.js")
	const before = await fs.lstat(bundlePath)
	if (!before.isFile() || before.size <= 0 || before.size > 512 * 1_024 * 1_024) {
		throw new Error("Built VS Code extension bundle is unavailable for live evaluation")
	}
	const hash = createHash("sha256")
	for await (const chunk of fsSync.createReadStream(bundlePath)) hash.update(chunk)
	const after = await fs.lstat(bundlePath)
	if (
		!after.isFile() ||
		before.dev !== after.dev ||
		before.ino !== after.ino ||
		before.size !== after.size ||
		before.mtimeMs !== after.mtimeMs
	) {
		throw new Error("Built VS Code extension bundle changed while fingerprinting")
	}
	return hash.digest("hex")
}

async function readRecord(file: string): Promise<Record<string, unknown> | null> {
	try {
		const value = JSON.parse(await fs.readFile(file, "utf8")) as unknown
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
	} catch {
		return null
	}
}

export async function launchExtension(
	request: ProblemSolvingExtensionRequest,
	repositoryRoot: string,
	buildIdentity: string,
	limits: { timeoutMs?: number; scenarioTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ReturnType<typeof problemSolvingHostFromReceipts>> {
	limits.signal?.throwIfAborted()
	const timeoutMs = limits.timeoutMs ?? ATTEMPT_TIMEOUT_MS
	const scenarioTimeoutMs = limits.scenarioTimeoutMs ?? Math.min(SCENARIO_TIMEOUT_MS, timeoutMs)
	if (
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > ATTEMPT_TIMEOUT_MS ||
		!Number.isSafeInteger(scenarioTimeoutMs) ||
		scenarioTimeoutMs < 1 ||
		scenarioTimeoutMs > SCENARIO_TIMEOUT_MS ||
		scenarioTimeoutMs > timeoutMs
	)
		throw new Error("Native experiment launch requires bounded positive attempt and scenario deadlines")
	const runnerPath = defaultExtensionRunnerPath(repositoryRoot)
	const args = existingExtensionRunnerArguments(request, runnerPath)
	if (limits.timeoutMs !== undefined) args.push("--execution-timeout-ms", String(timeoutMs))
	await fs.writeFile(path.join(request.workspace, ".alpha-e2e-owned.json"), workspaceMarker, { flag: "wx" })
	const experimentEnvironment = {
		ALPHA_E2E_SCENARIO_TIMEOUT_MS: String(scenarioTimeoutMs),
		...(request.experimentAssignmentDigest
			? { ALPHA_E2E_EXPERIMENT_ASSIGNMENT_DIGEST: request.experimentAssignmentDigest }
			: {}),
		...(request.experimentTask ? { ALPHA_E2E_EXPERIMENT_TASK_JSON: JSON.stringify(request.experimentTask) } : {}),
		...(request.experimentWorkspaceDigest
			? { ALPHA_E2E_EXPERIMENT_WORKSPACE_DIGEST: request.experimentWorkspaceDigest }
			: {}),
		...(request.experimentContext
			? { ALPHA_E2E_EXPERIMENT_CONTEXT_JSON: JSON.stringify(request.experimentContext) }
			: {}),
	}
	let runnerFailureFromApi: string | undefined
	let cancelled = false
	let timedOut = false
	if (request.experimentEvidence || limits.signal) {
		const native = loadNativeRunner(runnerPath)
		const deadline = AbortSignal.timeout(timeoutMs)
		const signal = limits.signal ? AbortSignal.any([limits.signal, deadline]) : deadline
		const options = native.readRunOptions(args.slice(1), { ...process.env, ...experimentEnvironment })
		// Await the owning runner's cancellation/cleanup path; killing its outer CLI can leave a detached host alive.
		const result = await native.runExtensionTests(
			{
				...options,
				signal,
				executionTimeoutMs: timeoutMs,
				extensionTestsEnv: experimentEnvironment,
			},
			{ launchKind: "development-sidecar" },
		)
		runnerFailureFromApi =
			result.hostCleanupVerified === false
				? "host-cleanup-unverified"
				: result.execution === "test-seam"
					? "non-native-execution"
					: result.failure
		cancelled = signal.aborted && !deadline.aborted
		timedOut = deadline.aborted
	} else {
		const result = await new ExecaHarnessProcessRunner().run({
			command: process.execPath,
			args,
			cwd: repositoryRoot,
			env: {
				...Object.fromEntries(
					Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
				),
				...experimentEnvironment,
			},
			timeoutMs,
			maxOutputBytes: 256_000,
		})
		timedOut = result.timedOut
	}
	const receiptDir = path.join(request.artifactsDir, request.runId)
	const workflow = await readRecord(path.join(receiptDir, "workflow-result.json"))
	const runner = await readRecord(path.join(receiptDir, "run-result.json"))
	let experimentIdentity: ExecutedExperimentCapture | null | undefined
	let experimentIdentityFailure: "unavailable" | "invalid" | undefined
	if (request.experimentEvidence) {
		const capture = await readRecord(path.join(receiptDir, "experiment-capture.json"))
		experimentIdentity = null
		if (!capture) experimentIdentityFailure = "unavailable"
		else {
			try {
				experimentIdentity = parseExecutedExperimentCapture(capture)
				if (
					experimentIdentity.attemptId !== request.runId ||
					experimentIdentity.assignmentDigest !== request.experimentAssignmentDigest
				)
					throw new Error("Experiment capture does not match the dispatched attempt")
			} catch {
				experimentIdentity = null
				experimentIdentityFailure = "invalid"
			}
		}
	}
	const failure = workflow?.failure
	const purposes = workflow?.requestsByPurpose
	const taskRequests = purposes && typeof purposes === "object" && "task" in purposes ? purposes.task : undefined
	const summaryRequests =
		purposes && typeof purposes === "object" && "reasoning-summary" in purposes
			? purposes["reasoning-summary"]
			: undefined
	const observed = problemSolvingHostFromReceipts({
		buildIdentity,
		tracePath: workflow ? path.join(receiptDir, "workflow-result.json") : null,
		...(experimentIdentity !== undefined ? { experimentIdentity } : {}),
		...(experimentIdentityFailure ? { experimentIdentityFailure } : {}),
		workflow: workflow
			? {
					status: typeof workflow.status === "string" ? workflow.status : undefined,
					requestsUsed: typeof workflow.requestsUsed === "number" ? workflow.requestsUsed : null,
					requestsByPurpose:
						typeof taskRequests === "number" && typeof summaryRequests === "number"
							? { task: taskRequests, "reasoning-summary": summaryRequests }
							: undefined,
					usage:
						workflow.usage && typeof workflow.usage === "object" && !Array.isArray(workflow.usage)
							? {
									inputTokens:
										typeof (workflow.usage as { inputTokens?: unknown }).inputTokens === "number"
											? (workflow.usage as { inputTokens: number }).inputTokens
											: null,
									outputTokens:
										typeof (workflow.usage as { outputTokens?: unknown }).outputTokens === "number"
											? (workflow.usage as { outputTokens: number }).outputTokens
											: null,
									cost:
										typeof (workflow.usage as { cost?: unknown }).cost === "number"
											? (workflow.usage as { cost: number }).cost
											: null,
								}
							: undefined,
					failure:
						failure && typeof failure === "object" && !Array.isArray(failure)
							? {
									category:
										typeof (failure as { category?: unknown }).category === "string"
											? (failure as { category: string }).category
											: undefined,
									code:
										typeof (failure as { code?: unknown }).code === "string"
											? (failure as { code: string }).code
											: undefined,
									providerCode:
										(failure as { providerCode?: unknown }).providerCode === "request_timeout"
											? "request_timeout"
											: undefined,
								}
							: undefined,
					model:
						workflow.model && typeof workflow.model === "object" && !Array.isArray(workflow.model)
							? {
									id:
										typeof (workflow.model as { id?: unknown }).id === "string"
											? (workflow.model as { id: string }).id
											: undefined,
									reasoningEffort:
										typeof (workflow.model as { reasoningEffort?: unknown }).reasoningEffort ===
										"string"
											? (workflow.model as { reasoningEffort: string }).reasoningEffort
											: undefined,
								}
							: undefined,
					e2eApprovalPolicySha256:
						typeof workflow.e2eApprovalPolicySha256 === "string"
							? workflow.e2eApprovalPolicySha256
							: undefined,
				}
			: null,
		runnerFailure:
			runnerFailureFromApi ??
			(typeof runner?.failure === "string" ? runner.failure : timedOut ? "scenario_deadline" : null),
	})
	// Input to the privacy-safe v2 projection only. Never persist raw events on an attempt.
	if (request.engineeringV2 && Array.isArray(workflow?.engineeringTrace))
		observed.engineeringTrace = workflow.engineeringTrace
	return cancelled || limits.signal?.aborted
		? {
				...observed,
				status: "cancelled",
				failureClass: "cancellation",
				failureCategory: "lifecycle",
				failureCode: "other",
			}
		: timedOut
			? {
					...observed,
					status: "failed",
					failureClass: "budget",
					failureCategory: "timeout",
					failureCode: "scenario_deadline",
				}
			: observed
}

export async function runLiveProblemSolvingCore(options: {
	cacheState?: "cold" | "warm"
	suite?: ProblemSolvingSuite
	evalRoot: string
	repositoryRoot: string
	attemptRoot: string
	profileDir: string
	runId?: string
	hostVersion?: string
	modelId?: string
	effort?: string
	requestLimit?: number
	taskIds?: string[]
	repetitions?: number
	promptVariants?: ProblemSolvingPromptVariant[]
	experimentEvidence?: boolean
}): Promise<{
	suite?: ProblemSolvingSuite
	runId: string
	hostVersion: string
	modelId: string
	effort: string
	buildIdentity: string
	extensionBundleSha256: string
	taskSetSha256: string
	promptVariants: ProblemSolvingPromptVariant[]
	promptVariantInstructionSha256: string | null
	attempts: ProblemSolvingAttemptReport[]
}> {
	const manifest = await loadCampaignSet(options.evalRoot, options.suite)
	const labels = manifest.id === "engineering-v2" ? { suite: manifest.id } : {}
	const availableTasks = selectLiveMeasurementTasks(manifest.tasks)
	const requestedIds = options.taskIds
	if (requestedIds && (new Set(requestedIds).size !== requestedIds.length || requestedIds.length === 0)) {
		throw new Error("Live problem-solving task selection must contain unique task IDs")
	}
	const tasks = requestedIds
		? requestedIds.map((taskId) => {
				const task = availableTasks.find((candidate) => candidate.id === taskId)
				if (!task) throw new Error(`Task is not eligible for live local grading: ${taskId}`)
				return task
			})
		: availableTasks
	const repetitions = options.repetitions ?? 1
	if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 3)
		throw new Error("Live problem-solving repetitions must be from 1 to 3")
	const requestLimit = options.requestLimit ?? DEFAULT_REQUEST_LIMIT
	if (!Number.isSafeInteger(requestLimit) || requestLimit < 1 || requestLimit > 200)
		throw new Error("Live problem-solving request limit must be from 1 to 200")
	const promptVariants = options.promptVariants ?? ["baseline"]
	if (
		promptVariants.length === 0 ||
		promptVariants.some((variant) => !problemSolvingPromptVariants.includes(variant)) ||
		new Set(promptVariants).size !== promptVariants.length
	) {
		throw new Error(
			`Live problem-solving prompt variants must be unique values from: ${problemSolvingPromptVariants.join(", ")}`,
		)
	}
	const promptVariantInstruction = promptVariants.includes("single-command")
		? await fs.readFile(
				path.join(options.evalRoot, "problem-solving", "prompt-variants", "single-command.md"),
				"utf8",
			)
		: null
	const promptVariantInstructionSha256 = promptVariantInstruction
		? createHash("sha256").update(promptVariantInstruction).digest("hex")
		: null
	const hostVersion = options.hostVersion ?? DEFAULT_HOST_VERSION
	const modelId = options.modelId ?? DEFAULT_MODEL_ID
	const effort = options.effort ?? DEFAULT_EFFORT
	if (!hostVersion || !modelId || !effort)
		throw new Error("Live problem-solving host, model, and effort are required")
	const runId =
		options.runId ??
		`problem-solving-live-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId)) throw new Error("Invalid live problem-solving run ID")
	const startedAt = new Date().toISOString()
	const selection = {
		requested: requestedIds?.length ?? availableTasks.length,
		selected: tasks.length,
		repetitions,
		promptVariants,
		promptVariantInstructionSha256,
		taskIds: tasks.map(({ id }) => id),
		sources: [...new Set(tasks.map((task) => task.source))],
		lanes: [...new Set(tasks.map((task) => task.lane))],
		excluded: ["holdout", "terminal-bench"],
	}
	const taskSetSha256 = createHash("sha256").update(JSON.stringify(manifest)).digest("hex")
	try {
		await fs.lstat(options.attemptRoot)
		const error = new Error("Live problem-solving run directory already exists") as NodeJS.ErrnoException
		error.code = "EEXIST"
		throw error
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
	}
	const buildIdentity = execSync("git rev-parse HEAD", { cwd: options.repositoryRoot, encoding: "utf8" }).trim()
	const workingTree = workingTreeIdentity(options.repositoryRoot, manifest.id)
	const extensionBundleSha256 = await extensionBundleDigest(options.repositoryRoot)
	await fs.mkdir(path.dirname(options.attemptRoot), { recursive: true })
	await fs.mkdir(options.attemptRoot, { recursive: false })
	const attempts: ProblemSolvingAttemptReport[] = []
	const diagnostics = new Map<ProblemSolvingPromptVariant, Awaited<ReturnType<typeof projectEngineeringAttempt>>[]>()
	for (const task of tasks) {
		for (let repetition = 1; repetition <= repetitions; repetition++) {
			for (const promptVariant of orderProblemSolvingPromptVariants(promptVariants, repetition)) {
				let trace: unknown[] | undefined
				let report = await runProblemSolvingAttempt({
					...labels,
					evalRoot: options.evalRoot,
					repositoryRoot: options.repositoryRoot,
					taskId: task.id,
					...(manifest.id === "engineering-v2" ? { predeclaredDigest: task.digest } : {}),
					attemptRoot: options.attemptRoot,
					attemptId: `ps-${task.id}-r${repetition}-${promptVariant}`,
					repetition,
					promptVariant,
					experimentEvidence: options.experimentEvidence,
					promptVariantInstruction:
						promptVariant === "single-command" && promptVariantInstruction !== null
							? promptVariantInstruction
							: undefined,
					hostVersion,
					provider: "live-copilot",
					modelId,
					effort,
					profileDir: options.profileDir,
					requestLimit,
					runExtension: async (request) => {
						const host = await launchExtension(request, options.repositoryRoot, buildIdentity)
						trace = host.engineeringTrace
						return host
					},
				})
				if (manifest.id === "engineering-v2") {
					const identity = {
						revision: buildIdentity,
						workingTree: workingTree.clean ? ("clean" as const) : ("modified" as const),
						sourceDigest: "sha256:" + workingTree.digest,
						cacheState: options.cacheState ?? ("unknown" as const),
						declaredSampleCount: repetitions,
						promptIds: selection.taskIds,
						provider: "live-copilot",
						hostVersion,
						modelId,
						reasoningPreference: effort,
						extensionBundleSha256,
					}
					const reports = diagnostics.get(promptVariant) ?? []
					const projected = await projectEngineeringAttempt(report, trace, identity)
					report = admitEngineeringAttempt(report, projected)
					reports.push(projected)
					diagnostics.set(promptVariant, reports)
					await fs.writeFile(
						path.join(options.attemptRoot, `engineering-${promptVariant}.json`),
						JSON.stringify({ identity, reports }, null, 2) + "\n",
					)
				}
				attempts.push(report)
				await fs.writeFile(
					path.join(options.attemptRoot, "report.json"),
					JSON.stringify(
						{
							schemaVersion: 1,
							...labels,
							runId,
							startedAt,
							generatedAt: new Date().toISOString(),
							hostVersion,
							modelId,
							effort,
							requestLimit,
							buildIdentity,
							extensionBundleSha256,
							taskSetSha256,
							workingTreeClean: workingTree.clean,
							workingTreeDigest: workingTree.digest,
							selection,
							attempts,
						},
						null,
						2,
					) + "\n",
				)
				// Retained evidence does not repair provider/profile admission for the next automatic dispatch.
				if (
					report.failureClass === "authentication" ||
					report.failureClass === "profile_busy" ||
					report.failureClass === "provider" ||
					report.failureClass === "infrastructure" ||
					report.failureClass === "cancellation" ||
					report.graderDecision === "grader_error" ||
					Boolean(report.providerFailureCode)
				) {
					return {
						...labels,
						runId,
						hostVersion,
						modelId,
						effort,
						buildIdentity,
						extensionBundleSha256,
						taskSetSha256,
						promptVariants,
						promptVariantInstructionSha256,
						attempts,
					}
				}
			}
		}
	}
	return {
		...labels,
		runId,
		hostVersion,
		modelId,
		effort,
		buildIdentity,
		extensionBundleSha256,
		taskSetSha256,
		promptVariants,
		promptVariantInstructionSha256,
		attempts,
	}
}

const isDirectRun = process.argv[1]?.replaceAll("\\", "/").endsWith("problemSolvingLive.ts")
if (isDirectRun) {
	const {
		values: { suite, cacheState },
	} = parseArgs({ options: { suite: { type: "string" }, cacheState: { type: "string" } } })
	if (cacheState !== undefined && (suite !== "engineering-v2" || (cacheState !== "cold" && cacheState !== "warm")))
		throw new Error("engineering-v2 cacheState must be cold or warm")
	if (suite !== undefined && suite !== "engineering-v2" && suite !== "problem-solving-v1") {
		throw new Error("Unknown problem-solving suite")
	}
	const repositoryRoot = path.resolve(import.meta.dirname, "../../../..")
	const evalRoot = path.join(repositoryRoot, "evals")
	const runId =
		process.env.PROBLEM_SOLVING_RUN_ID ??
		`problem-solving-live-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`
	const { attemptRoot, profileDir } = readProblemSolvingRunPaths(process.env)
	const taskIds = process.env.PROBLEM_SOLVING_TASK_IDS?.split(",")
		.map((value) => value.trim())
		.filter(Boolean)
	const repetitions = Number(process.env.PROBLEM_SOLVING_REPETITIONS ?? "1")
	const promptVariants = parsePromptVariants(process.env.PROBLEM_SOLVING_PROMPT_VARIANTS)
	const requestLimit = Number(process.env.PROBLEM_SOLVING_REQUEST_LIMIT ?? String(DEFAULT_REQUEST_LIMIT))
	const report = await runLiveProblemSolvingCore({
		suite,
		cacheState,
		evalRoot,
		repositoryRoot,
		attemptRoot,
		profileDir,
		runId,
		hostVersion: process.env.PROBLEM_SOLVING_HOST_VERSION ?? DEFAULT_HOST_VERSION,
		modelId: process.env.PROBLEM_SOLVING_MODEL_ID ?? DEFAULT_MODEL_ID,
		effort: process.env.PROBLEM_SOLVING_EFFORT ?? DEFAULT_EFFORT,
		requestLimit,
		taskIds,
		repetitions,
		promptVariants,
		experimentEvidence: process.env.PROBLEM_SOLVING_EXPERIMENT_EVIDENCE === "1",
	})
	console.log(
		JSON.stringify(
			{
				runId: report.runId,
				suite: report.suite,
				attempts: report.attempts.length,
				promptVariants: report.promptVariants,
				solved: report.attempts.filter((attempt) => attempt.countsAsSolving).length,
			},
			null,
			2,
		),
	)
}
