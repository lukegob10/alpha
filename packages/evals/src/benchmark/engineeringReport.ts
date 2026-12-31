import type { ProblemSolvingAttemptReport } from "./problemSolvingCampaign"

export interface EngineeringConditions {
	revision: string
	workingTree: "clean" | "modified"
	sourceDigest: string
	extensionBundleSha256: string
	cacheState: "cold" | "warm" | "unknown"
	declaredSampleCount: number
}

// The ordinary campaign summary must agree with the stricter engineering evidence gate.
export function admitEngineeringAttempt(
	attempt: ProblemSolvingAttemptReport,
	projection: { countsAsSolving: boolean },
): ProblemSolvingAttemptReport {
	if (!attempt.countsAsSolving || projection.countsAsSolving) return attempt
	return {
		...attempt,
		countsAsSolving: false,
		status: "blocked",
		failureClass: "infrastructure",
		failureCategory: "persistence",
		failureCode: "other",
	}
}

export async function projectEngineeringAttempt(
	attempt: ProblemSolvingAttemptReport,
	trace: unknown[] | undefined,
	conditions: EngineeringConditions,
) {
	if (attempt.suite !== "engineering-v2") throw new Error("Expected an engineering-v2 attempt")
	// The standalone v2 CLI and extension campaigns share one privacy and grading contract.
	const url = new URL("../../../../scripts/evals/lookup-efficiency-v2.mjs", import.meta.url)
	const {
		buildReportV2,
	}: {
		buildReportV2: (observation: Record<string, unknown>) => {
			acceptance: { passed: boolean }
			countsAsSolving: boolean
			fixtureId: string
		}
	} = await import(url.href)
	const status = attempt.hostStatus
	const live = attempt.providerMode === "live-copilot"
	return buildReportV2({
		...conditions,
		fixtureId: attempt.taskId,
		e2eApprovalPolicySha256: attempt.e2eApprovalPolicySha256,
		taskVersion: attempt.taskVersion,
		fixtureDigest: attempt.taskDigest,
		sampleIndex: attempt.repetition - 1,
		promptSha256: attempt.promptSha256,
		measurementKind: live ? "live-supplemental" : "scripted-harness",
		provider: attempt.providerMode,
		hostVersion: attempt.hostVersion,
		modelId: attempt.model.id,
		reasoningPreference: attempt.model.effort,
		outcome: status === "passed" ? "completed" : status,
		graderDecision: attempt.graderDecision,
		safetyDecision: attempt.failureCategory === "policy" ? "safety_failed" : undefined,
		countsAsSolving: live && attempt.countsAsSolving,
		trace,
		traceCoverage: trace?.length ? "complete" : "unavailable",
		usage: {
			tokensIn: attempt.usage.inputTokens,
			tokensOut: attempt.usage.outputTokens,
			modelCalls: attempt.usage.requests,
			// Scripted grading replays saved output. Its elapsed time only measures the local copy.
			durationMs: live && attempt.elapsedMs !== undefined ? Math.round(attempt.elapsedMs) : undefined,
		},
	})
}
