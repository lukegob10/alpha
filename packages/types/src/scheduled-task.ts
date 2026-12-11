import { z } from "zod"

import type { SkillMetadata } from "./skills.js"
import { approvalModeSchema } from "./approval-mode.js"
import { taskReasoningPreferenceSchema, taskReasoningStateSchema } from "./task-reasoning.js"
import type { TaskReasoningPreference } from "./task-reasoning.js"

export const scheduledTaskProfileSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
})

export const scheduledTaskSkillsRequestSchema = z.object({
	requestId: z.string().min(1),
	workspace: z.string().optional(),
	mode: z.string().min(1),
})

export type ScheduledTaskSkillsRequest = z.infer<typeof scheduledTaskSkillsRequestSchema>
export type ScheduledTaskSkillsResponse = { requestId: string; skills: SkillMetadata[] }

export const scheduledTaskRunStatusSchema = z.enum([
	"pending",
	"queued",
	"running",
	"waiting_for_approval",
	"succeeded",
	"failed",
	"skipped",
	"canceled",
])

export type ScheduledTaskRunStatus = z.infer<typeof scheduledTaskRunStatusSchema>

export const scheduledTaskScheduleSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("once"),
		startAt: z.number(),
		timezone: z.string(),
	}),
	z.object({
		type: z.literal("hourly"),
		startAt: z.number(),
		timezone: z.string(),
		intervalHours: z.number().int().positive().default(1),
		endAt: z.number().optional(),
	}),
	z.object({
		type: z.literal("daily"),
		startAt: z.number(),
		timezone: z.string(),
		intervalDays: z.number().int().positive().default(1),
		endAt: z.number().optional(),
	}),
	z.object({
		type: z.literal("weekly"),
		startAt: z.number(),
		timezone: z.string(),
		intervalWeeks: z.number().int().positive().default(1),
		endAt: z.number().optional(),
	}),
	z.object({
		type: z.literal("monthly"),
		startAt: z.number(),
		timezone: z.string(),
		intervalMonths: z.number().int().positive().default(1),
		endAt: z.number().optional(),
	}),
	z.object({
		type: z.literal("customInterval"),
		startAt: z.number(),
		timezone: z.string(),
		intervalMs: z.number().int().positive(),
		endAt: z.number().optional(),
	}),
])

export type ScheduledTaskSchedule = z.infer<typeof scheduledTaskScheduleSchema>

export const scheduledTaskPermissionSetSchema = z.object({
	readFiles: z.boolean().default(true),
	runCommands: z.boolean().default(false),
	editFiles: z.boolean().default(false),
	stageChanges: z.boolean().default(false),
	commitChanges: z.boolean().default(false),
	pushBranches: z.boolean().default(false),
	openPullRequests: z.boolean().default(false),
	sendNotifications: z.boolean().default(false),
})

export type ScheduledTaskPermissionSet = z.infer<typeof scheduledTaskPermissionSetSchema>

export const scheduledTaskNotificationPreferenceSchema = z.enum([
	"before_run",
	"on_completion",
	"on_failure",
	"approval_required",
	"never",
])

export type ScheduledTaskNotificationPreference = z.infer<typeof scheduledTaskNotificationPreferenceSchema>

export const scheduledTaskExecutionSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("prompt"),
	}),
	z.object({
		type: z.literal("command"),
		command: z.string(),
		timeoutMs: z.number().int().positive().optional(),
	}),
	z.object({
		type: z.literal("skill"),
		skillName: z.string(),
		skillPath: z.string().optional(),
		arguments: z.string().optional(),
	}),
	z.object({
		type: z.literal("plugin"),
		pluginName: z.string(),
		arguments: z.string().optional(),
	}),
])

export type ScheduledTaskExecution = z.infer<typeof scheduledTaskExecutionSchema>

export const scheduledTaskAutoApprovalSchema = z.object({
	approvalMode: approvalModeSchema.optional(),
	// Legacy fields remain readable. New schedules persist only the approval mode.
	autoApprovalEnabled: z.boolean().optional(),
	alwaysAllowReadOnly: z.boolean().optional(),
	alwaysAllowReadOnlyOutsideWorkspace: z.boolean().optional(),
	alwaysAllowWrite: z.boolean().optional(),
	alwaysAllowWriteOutsideWorkspace: z.boolean().optional(),
	alwaysAllowWriteProtected: z.boolean().optional(),
	alwaysAllowExecute: z.boolean().optional(),
	alwaysAllowMcp: z.boolean().optional(),
	alwaysAllowModeSwitch: z.boolean().optional(),
	alwaysAllowSubtasks: z.boolean().optional(),
	allowedCommands: z.array(z.string()).optional(),
	deniedCommands: z.array(z.string()).optional(),
})

export type ScheduledTaskAutoApproval = z.infer<typeof scheduledTaskAutoApprovalSchema>

// Existing correlation IDs retain their pre-Zod-4 UUID-like syntax across reloads.
export const scheduledTaskCreationRequestIdSchema = z.guid()

export const scheduledTaskSchema = z.object({
	id: z.string(),
	// Persist the creation intent so retries remain idempotent across extension reloads.
	creationRequestId: scheduledTaskCreationRequestIdSchema.optional(),
	// Only setup edits advance this revision. Run status and enablement can change independently.
	setupRevision: z.number().int().nonnegative().optional(),
	name: z.string(),
	prompt: z.string(),
	// Optional for legacy schedules. Model runs must explicitly select a saved profile.
	apiConfig: scheduledTaskProfileSchema.optional(),
	// Optional for legacy schedules; an absent value means the provider/model default.
	reasoningPreference: taskReasoningPreferenceSchema.optional(),
	execution: scheduledTaskExecutionSchema.optional(),
	mode: z.string().optional(),
	autoApproval: scheduledTaskAutoApprovalSchema.optional(),
	workspace: z.string().optional(),
	enabled: z.boolean(),
	schedule: scheduledTaskScheduleSchema,
	permissions: scheduledTaskPermissionSetSchema,
	notificationPreference: scheduledTaskNotificationPreferenceSchema,
	createdAt: z.number(),
	updatedAt: z.number(),
	nextRunAt: z.number().optional(),
	lastRunId: z.string().optional(),
	lastRunStatus: scheduledTaskRunStatusSchema.optional(),
	lastRunSummary: z.string().optional(),
})

export type ScheduledTask = z.infer<typeof scheduledTaskSchema>

export const scheduledTaskCreationResultSchema = z.discriminatedUnion("status", [
	z.object({
		requestId: scheduledTaskCreationRequestIdSchema,
		status: z.literal("success"),
		task: scheduledTaskSchema,
	}),
	z.object({
		requestId: scheduledTaskCreationRequestIdSchema,
		status: z.literal("error"),
		error: z.enum(["invalid_request", "unavailable", "save_failed"]),
	}),
])

export type ScheduledTaskCreationResult = z.infer<typeof scheduledTaskCreationResultSchema>

export const scheduledTaskEditRequestSchema = z.object({
	requestId: z.guid(),
	setupRevision: z.number().int().nonnegative(),
})

export const scheduledTaskEditResultSchema = z.discriminatedUnion("status", [
	z.object({ requestId: z.guid(), status: z.literal("success"), task: scheduledTaskSchema }),
	z.object({ requestId: z.guid(), status: z.literal("error"), error: z.enum(["conflict", "save_failed"]) }),
])

export type ScheduledTaskEditRequest = z.infer<typeof scheduledTaskEditRequestSchema>
export type ScheduledTaskEditResult = z.infer<typeof scheduledTaskEditResultSchema>

export const scheduledTaskRunSchema = z.object({
	id: z.string(),
	taskId: z.string(),
	// The extension host that owns an active run. Absent on historical records.
	ownerId: z.guid().optional(),
	alphaTaskId: z.string().optional(),
	apiConfig: scheduledTaskProfileSchema.optional(),
	resolvedApiConfig: scheduledTaskProfileSchema.optional(),
	// Captured when the run is queued so later schedule edits cannot change it.
	reasoningPreference: taskReasoningPreferenceSchema.optional(),
	// Resolved against the actual profile/model when the run is admitted.
	reasoningState: taskReasoningStateSchema.optional(),
	status: scheduledTaskRunStatusSchema,
	trigger: z.enum(["schedule", "manual", "missed", "system"]),
	scheduledFor: z.number(),
	queuedAt: z.number().optional(),
	startedAt: z.number().optional(),
	finishedAt: z.number().optional(),
	summary: z.string().optional(),
	error: z.string().optional(),
	skipReason: z.string().optional(),
	execution: scheduledTaskExecutionSchema.optional(),
	mode: z.string().optional(),
	autoApproval: scheduledTaskAutoApprovalSchema.optional(),
	output: z.string().optional(),
	exitCode: z.number().optional(),
	workspace: z.string().optional(),
	prompt: z.string(),
})

export type ScheduledTaskRun = z.infer<typeof scheduledTaskRunSchema>

export const scheduledTaskStateSchema = z.object({
	tasks: z.array(scheduledTaskSchema),
	runs: z.array(scheduledTaskRunSchema),
})

export type ScheduledTaskState = z.infer<typeof scheduledTaskStateSchema>

export type CreateScheduledTaskPayload = {
	creationRequestId?: string
	name: string
	prompt: string
	apiConfig?: z.infer<typeof scheduledTaskProfileSchema>
	reasoningPreference?: TaskReasoningPreference
	execution?: ScheduledTaskExecution
	mode?: string
	autoApproval?: ScheduledTaskAutoApproval
	schedule: ScheduledTaskSchedule
	workspace?: string
	notificationPreference?: ScheduledTaskNotificationPreference
}

export const updateScheduledTaskPayloadSchema = scheduledTaskSchema
	.pick({
		name: true,
		prompt: true,
		apiConfig: true,
		reasoningPreference: true,
		execution: true,
		mode: true,
		autoApproval: true,
		schedule: true,
		workspace: true,
		notificationPreference: true,
		enabled: true,
		permissions: true,
	})
	.partial()

export type UpdateScheduledTaskPayload = z.infer<typeof updateScheduledTaskPayloadSchema>
