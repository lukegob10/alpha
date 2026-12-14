import { z } from "zod"

import { taskWorkPlanSchema } from "@alpha-code/types"
import { isCommandArtifactRead, type NativeToolArgs } from "../../shared/tools"
import { MANAGE_COMMAND_MAX_TIMEOUT_MS } from "./commandTimeouts"

// Codex 15ceac7a requires a plan array and string stdin before dispatch. Alpha also accepts
// saved checklist calls, artifact reads and null placeholders from strict-schema providers.
const planArgs = z.strictObject({
	explanation: z.string().nullish(),
	plan: z.array(
		z.strictObject({
			step: z.string().trim().min(1),
			status: z.enum(["pending", "in_progress", "completed"]),
		}),
	),
})
const savedTodoArgs = z.strictObject({ todos: z.string(), work_plan: taskWorkPlanSchema.nullish() })

export function isUpdatePlanArgs(
	value: object,
	requestedName: string,
): value is NativeToolArgs["update_plan"] | NativeToolArgs["update_todo_list"] {
	return (requestedName === "update_todo_list" ? savedTodoArgs : planArgs).safeParse(value).success
}

const sessionArgs = z.strictObject({
	session_id: z.int().positive(),
	chars: z.string().max(16_384).nullish(),
	yield_time_ms: z.int().min(0).max(MANAGE_COMMAND_MAX_TIMEOUT_MS).nullish(),
	max_output_tokens: z.int().min(0).max(100_000).nullish(),
	artifact_id: z.null().optional(),
	search: z.null().optional(),
	offset: z.null().optional(),
	limit: z.null().optional(),
})

export function isWriteStdinArgs(value: object): value is NativeToolArgs["write_stdin"] {
	return ("artifact_id" in value && isCommandArtifactRead(value)) || sessionArgs.safeParse(value).success
}

export const WRITE_STDIN_ARGUMENT_ERROR =
	"Supply either session_id with session controls, or artifact_id with optional search, offset, and limit"

export function writeStdinArgumentError(args: object): string | undefined {
	return isWriteStdinArgs(args) ? undefined : WRITE_STDIN_ARGUMENT_ERROR
}

export function updatePlanArgumentError(args: object, requestedName: string): string | undefined {
	return isUpdatePlanArgs(args, requestedName) ? undefined : `Invalid arguments for tool "${requestedName}".`
}
