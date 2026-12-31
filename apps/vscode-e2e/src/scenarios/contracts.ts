import { DEVELOPMENT_SCENARIO_IDS } from "./developmentCatalog"
import { RELIABILITY_SCENARIO_IDS } from "./reliabilityCatalog"
import { isLongContextScenario, MAX_CONTEXT_PROBE_TURNS } from "./longContextProbe"

export const WORKFLOW_SCENARIO_IDS = [
	"review-edit-test-commit-followup",
	"cancel-resume",
	"long-thread",
	"reload-continuation",
	"problem-solving-attempt",
	...DEVELOPMENT_SCENARIO_IDS,
	...RELIABILITY_SCENARIO_IDS,
] as const

export type WorkflowScenarioId = (typeof WORKFLOW_SCENARIO_IDS)[number]
export const MAX_WORKFLOW_TURNS = 12
/** Resource budgets, not counts derived from today's fixture assertions. */
export const MAX_WORKFLOW_CHECKS = 1024
export const MAX_WORKFLOW_CHECK_NAME_LENGTH = 128
export const MAX_WORKFLOW_RESULT_BYTES = 1024 * 1024
export type WorkflowPhase = "run" | "prepare" | "continue"
export type WorkflowFailureCategory =
	| "configuration"
	| "provider"
	| "policy"
	| "tool"
	| "persistence"
	| "lifecycle"
	| "assertion"
	| "timeout"
	| "harness"

export interface WorkflowCheck {
	name: string
	passed: boolean
}

export interface WorkflowResult {
	engineeringTrace?: ReturnType<typeof import("../evidence/engineeringTrace").projectEngineeringTrace>
	schemaVersion: 1
	runId: string
	scenarioId: WorkflowScenarioId
	phase: WorkflowPhase
	status: "passed" | "failed" | "blocked" | "checkpointed"
	checks: WorkflowCheck[]
	taskIds: string[]
	hostVersion: string
	providerMode: string
	model: { id?: string; family?: string; vendor?: string; reasoningEffort?: string }
	requestsUsed: number | null
	requestsByPurpose?: { task: number; "reasoning-summary": number }
	/** Stable hash of effective E2E approval settings; excludes the task workspace path. */
	e2eApprovalPolicySha256?: string
	usage?: {
		inputTokens: number | null
		outputTokens: number | null
		cost: number | null
	}
	failure?: { category: WorkflowFailureCategory; code: string; providerCode?: "request_timeout" }
}

export class WorkflowFailure extends Error {
	constructor(
		readonly category: WorkflowFailureCategory,
		readonly code: string,
		readonly blocked = false,
		readonly providerCode?: "request_timeout",
	) {
		super(`Workflow ${category}: ${code}`)
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
const boundedText = (value: unknown, maximum = 128): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= maximum
const validModel = (value: unknown): boolean =>
	isRecord(value) &&
	["id", "family", "vendor", "reasoningEffort"].every((key) => value[key] === undefined || boundedText(value[key]))

export function isWorkflowCheck(value: unknown): value is WorkflowCheck {
	return (
		isRecord(value) && boundedText(value.name, MAX_WORKFLOW_CHECK_NAME_LENGTH) && typeof value.passed === "boolean"
	)
}

/** Shared producer/consumer envelope validation; outcome assertions remain independent. */
export function assertWorkflowResult(value: unknown): asserts value is WorkflowResult {
	if (isRecord(value) && value.requestsByPurpose !== undefined) {
		const counts = value.requestsByPurpose
		if (
			!isRecord(counts) ||
			![counts.task, counts["reasoning-summary"]].every(
				(count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0,
			) ||
			(counts.task as number) + (counts["reasoning-summary"] as number) !== value.requestsUsed
		)
			throw new WorkflowFailure("harness", "invalid_workflow_request_purposes")
	}
	if (
		!isRecord(value) ||
		value.schemaVersion !== 1 ||
		!boundedText(value.runId) ||
		!WORKFLOW_SCENARIO_IDS.includes(value.scenarioId as WorkflowScenarioId) ||
		typeof value.phase !== "string" ||
		!["run", "prepare", "continue"].includes(value.phase) ||
		typeof value.status !== "string" ||
		!["passed", "failed", "blocked", "checkpointed"].includes(value.status) ||
		!boundedText(value.hostVersion) ||
		!boundedText(value.providerMode) ||
		!validModel(value.model) ||
		!Array.isArray(value.taskIds) ||
		value.taskIds.length > 100 ||
		!value.taskIds.every((id) => boundedText(id) && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)) ||
		(value.requestsUsed !== null &&
			(typeof value.requestsUsed !== "number" ||
				!Number.isSafeInteger(value.requestsUsed) ||
				value.requestsUsed < 0))
	)
		throw new WorkflowFailure("harness", "invalid_workflow_result")
	if (
		value.e2eApprovalPolicySha256 !== undefined &&
		(typeof value.e2eApprovalPolicySha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.e2eApprovalPolicySha256))
	)
		throw new WorkflowFailure("harness", "invalid_workflow_approval_policy")
	if (!Array.isArray(value.checks)) throw new WorkflowFailure("harness", "invalid_workflow_checks")
	if (value.checks.length > MAX_WORKFLOW_CHECKS) throw new WorkflowFailure("harness", "workflow_check_limit_exceeded")
	if (!value.checks.every(isWorkflowCheck)) throw new WorkflowFailure("harness", "invalid_workflow_check")
	if (value.usage !== undefined) {
		if (!isRecord(value.usage)) throw new WorkflowFailure("harness", "invalid_workflow_usage")
		for (const key of ["inputTokens", "outputTokens"] as const) {
			const field = value.usage[key]
			if (field !== null && (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0)) {
				throw new WorkflowFailure("harness", "invalid_workflow_usage")
			}
		}
		const cost = value.usage.cost
		if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) {
			throw new WorkflowFailure("harness", "invalid_workflow_usage")
		}
	}
	if (value.failure !== undefined || value.status === "failed" || value.status === "blocked") {
		if (
			!isRecord(value.failure) ||
			typeof value.failure.category !== "string" ||
			![
				"configuration",
				"provider",
				"policy",
				"tool",
				"persistence",
				"lifecycle",
				"assertion",
				"timeout",
				"harness",
			].includes(value.failure.category) ||
			!boundedText(value.failure.code) ||
			(value.failure.providerCode !== undefined && value.failure.providerCode !== "request_timeout")
		)
			throw new WorkflowFailure("harness", "invalid_workflow_failure")
	}
}

export function readWorkflowSelection(env: NodeJS.ProcessEnv): {
	scenarioId: WorkflowScenarioId
	phase: WorkflowPhase
	turns: number
	requestCap: number
	timeoutMs: number
} {
	const scenarioId = env.ALPHA_E2E_SCENARIO_ID
	if (!WORKFLOW_SCENARIO_IDS.includes(scenarioId as WorkflowScenarioId)) {
		throw new WorkflowFailure("configuration", "unknown_scenario", true)
	}
	const phase = env.ALPHA_E2E_SCENARIO_PHASE ?? (scenarioId === "reload-continuation" ? "prepare" : "run")
	if (
		(scenarioId === "reload-continuation" && phase !== "prepare" && phase !== "continue") ||
		(scenarioId !== "reload-continuation" && phase !== "run")
	) {
		throw new WorkflowFailure("configuration", "invalid_phase", true)
	}
	const boundedInteger = (value: string | undefined, fallback: number, min: number, max: number): number => {
		if (value === undefined) return fallback
		if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
			throw new WorkflowFailure("configuration", "invalid_budget", true)
		}
		return Number(value)
	}
	return {
		scenarioId: scenarioId as WorkflowScenarioId,
		phase: phase as WorkflowPhase,
		turns: boundedInteger(
			env.ALPHA_E2E_SCENARIO_TURNS,
			scenarioId === "long-context-recovery" ? 32 : scenarioId === "long-context-empty-exhaustion" ? 12 : 6,
			4,
			isLongContextScenario(scenarioId!) ? MAX_CONTEXT_PROBE_TURNS : MAX_WORKFLOW_TURNS,
		),
		requestCap: boundedInteger(env.ALPHA_E2E_REQUEST_LIMIT, 60, 1, 200),
		timeoutMs: boundedInteger(env.ALPHA_E2E_SCENARIO_TIMEOUT_MS, 300_000, 1_000, 1_200_000),
	}
}
