import * as fs from "fs/promises"
import * as path from "path"

import { z } from "zod"

import type { CampaignConfig, CampaignState } from "./types"

const commandSchema = z.object({
	id: z
		.string()
		.min(1)
		.regex(/^[a-z0-9][a-z0-9-]*$/),
	command: z
		.string()
		.min(1)
		.refine((value) => !/[;&|`\r\n]/.test(value), "command must be a single executable"),
	args: z.array(z.string()).default([]),
	cwd: z.string().min(1).default("."),
})

export const campaignConfigSchema = z.object({
	version: z.literal(1),
	id: z
		.string()
		.min(1)
		.regex(/^[a-z0-9][a-z0-9-]*$/),
	target: z.string().min(1),
	suite: z.string().min(1).optional(),
	artifactRoot: z.string().min(1).default("packages/evals/artifacts/campaigns"),
	budgets: z.object({
		maxCampaignWallMs: z
			.number()
			.int()
			.positive()
			.max(24 * 60 * 60 * 1_000),
		maxCommandWallMs: z
			.number()
			.int()
			.positive()
			.max(60 * 60 * 1_000),
		maxCommands: z.number().int().positive().max(100),
		maxOutputBytesPerCommand: z
			.number()
			.int()
			.positive()
			.max(50 * 1024 * 1024),
	}),
	allowedCommandPrefixes: z.array(z.array(z.string().min(1)).min(1)).min(1),
	validationCommands: z.array(commandSchema).min(1),
	model: z.object({ enabled: z.literal(false) }),
})

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const timestamp = z.iso.datetime({ offset: true })
const commandArtifactSchema = z.looseObject({
	id: commandSchema.shape.id,
	command: commandSchema.shape.command,
	args: z.array(z.string()),
	cwd: z.string().min(1),
	startedAt: timestamp,
	finishedAt: timestamp,
	durationMs: z.number().nonnegative(),
	exitCode: z.int().nullable(),
	status: z.enum(["passed", "failed", "timed_out", "infrastructure_error"]),
	stdoutArtifact: z.string().min(1),
	stderrArtifact: z.string().min(1),
	stdoutDigest: digest,
	stderrDigest: digest,
	stdoutBytes: z.int().nonnegative(),
	stderrBytes: z.int().nonnegative(),
	outputTruncated: z.boolean(),
	error: z.string().optional(),
})

export const campaignStateSchema = z.looseObject({
	version: z.literal(1),
	id: campaignConfigSchema.shape.id,
	configDigest: digest,
	status: z.enum(["created", "running", "paused", "completed", "budget_exhausted", "failed", "cancelled"]),
	createdAt: timestamp,
	updatedAt: timestamp,
	attempts: z.array(
		z.looseObject({
			id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
			status: z.enum([
				"running",
				"passed",
				"validation_failed",
				"budget_exhausted",
				"infrastructure_error",
				"cancelled",
			]),
			startedAt: timestamp,
			finishedAt: timestamp.optional(),
			durationMs: z.number().nonnegative().optional(),
			commands: z.array(commandArtifactSchema),
			reason: z.string().optional(),
		}),
	),
}) satisfies z.ZodType<CampaignState>

export async function loadCampaignConfig(configPath: string): Promise<CampaignConfig> {
	const raw = await fs.readFile(configPath, "utf8")
	return campaignConfigSchema.parse(JSON.parse(raw))
}

export function resolveContainedPath(root: string, candidate: string): string {
	const resolvedRoot = path.resolve(root)
	const resolved = path.resolve(resolvedRoot, candidate)
	const relative = path.relative(resolvedRoot, resolved)
	if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
		return resolved
	}
	throw new Error(`Path escapes repository root: ${candidate}`)
}

export function assertCommandAllowed(command: CampaignCommand, allowedPrefixes: string[][]): void {
	const tokens = [command.command, ...command.args]
	const allowed = allowedPrefixes.some(
		(prefix) => prefix.length <= tokens.length && prefix.every((token, index) => tokens[index] === token),
	)
	if (!allowed) {
		throw new Error(`Command is not allowlisted: ${tokens.join(" ")}`)
	}
}

type CampaignCommand = CampaignConfig["validationCommands"][number]
