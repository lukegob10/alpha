import { z } from "zod"

import { browserToolNames } from "./browser.js"

/**
 * ToolGroup
 */

export const toolGroups = ["read", "edit", "command", "mcp", "modes", "agents", "browser"] as const

export const toolGroupsSchema = z.enum(toolGroups)

export type ToolGroup = z.infer<typeof toolGroupsSchema>

/**
 * ToolName
 */

export const toolNames = [
	"create_goal",
	"get_goal",
	"update_goal",
	"list_tickets",
	"read_ticket",
	"memories_list",
	"memories_read",
	"memories_search",
	"memories_add_ad_hoc_note",
	"create_ticket",
	"update_ticket",
	"delete_ticket",
	"delete_tickets",
	"shell",
	"exec_command",
	"execute_command",
	"manage_command",
	"write_stdin",
	"read_file",
	"view_image",
	"navigate_code",
	"read_command_output",
	"write_to_file",
	"apply_diff",
	"edit",
	"search_and_replace",
	"search_replace",
	"edit_file",
	"apply_patch",
	"search_files",
	"list_files",
	"get_additional_context",
	"use_mcp_tool",
	"access_mcp_resource",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
	"read_diagnostic_evidence",
	"discover_tools",
	"tool_search",
	"ask_followup_question",
	"request_user_input",
	"request_user_input_async",
	"attempt_completion",
	"new_task",
	"delegate_task",
	"spawn_agent",
	"list_provider_profiles",
	"list_threads",
	"list_archived_threads",
	"read_thread",
	"wait_threads",
	"create_thread",
	"fork_thread",
	"send_message_to_thread",
	"set_thread_title",
	"set_thread_archived",
	"create_task",
	"list_tasks",
	"wait_task",
	"send_task_message",
	"steer_task",
	"stop_task",
	"list_agents",
	"wait_agent",
	"send_message",
	"report_progress",
	"followup_task",
	"interrupt_agent",
	"cancel_agent",
	"close_agent",
	"update_todo_list",
	"update_plan",
	"run_slash_command", // Historical transcripts/settings only; never exposed or executed.
	"skill",
	"generate_image",
	...browserToolNames,
	"custom_tool",
] as const

export const toolNamesSchema = z.enum(toolNames)

export type ToolName = z.infer<typeof toolNamesSchema>

export const additionalContextKeys = ["workspace_files", "visible_files", "open_tabs"] as const
export const getAdditionalContextParamsSchema = z.object({ key: z.enum(additionalContextKeys) }).strict()
export type GetAdditionalContextParams = z.infer<typeof getAdditionalContextParamsSchema>

/** Canonical sidecar for results from the newer command tools. */
export interface CommandToolResult {
	wall_time_seconds: number
	output: string
	exit_code?: number
	session_id?: number
	/** The launcher exited while its output session still owns open pipes and pending effects. */
	leader_exit?: { exit_code: number } | { signal: string }
	/** The session retains unread output beyond this bounded receipt, even after process exit. */
	has_more_output?: boolean
	original_token_count?: number
	/** Preserves the read handle when large command output was spilled to an artifact. */
	artifact_id?: string
	/** The terminal could not finish its command-output artifact. */
	output_archive_interrupted?: boolean
}

/**
 * ToolUsage
 */

// Historical usage remains readable after a tool is retired; it does not register executable tools.
export const toolUsageSchema = z.partialRecord(
	z.enum([...toolNames, "switch_mode"]),
	z.object({
		attempts: z.number(),
		failures: z.number(),
	}),
)

export type ToolUsage = z.infer<typeof toolUsageSchema>
