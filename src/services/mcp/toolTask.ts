import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import {
	CallToolResultSchema,
	CancelTaskResultSchema,
	CreateTaskResultSchema,
	GetTaskResultSchema,
	RELATED_TASK_META_KEY,
	type CallToolResult,
	type Task,
} from "@modelcontextprotocol/sdk/types.js"
import { t } from "../../i18n"
import { requestWithAbort } from "./requestWithAbort"

class InvalidTaskResponse extends Error {
	constructor() {
		super(t("mcp:errors.taskInvalid"))
	}
}

// The SDK defaults absent content to []. A task receipt must never become an empty success.
export function assertToolResult(result: CallToolResult, taskId?: string): void {
	const related = result._meta?.[RELATED_TASK_META_KEY]?.taskId
	if ("task" in result || (related !== undefined && related !== taskId)) throw new InvalidTaskResponse()
}

export class McpTaskCancelledError extends Error {
	constructor() {
		super(t("mcp:errors.taskCancelled"))
		this.name = "McpTaskCancelledError"
	}
}

export type McpTaskProgress = (message: string) => Promise<void>

interface CallOptions {
	timeout: number
	signal: AbortSignal
	connectionSignal: AbortSignal
	onProgress?: McpTaskProgress
	bindInput?: (taskId: string) => void
}

const activeTasks = new WeakMap<Client, Set<string>>()
const pollBackoff = [250, 1000]

function transientPollError(error: unknown): boolean {
	if (error instanceof StreamableHTTPError) return [408, 429, 500, 502, 503, 504].includes(error.code ?? 0)
	const cause = error instanceof TypeError && error.cause ? error.cause : error
	return (
		cause instanceof Error &&
		"code" in cause &&
		["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"].includes(String(cause.code))
	)
}

function waitForPoll(delay: number, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted()
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", cancel)
			resolve()
		}, delay)
		const cancel = () => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		signal.addEventListener("abort", cancel, { once: true })
	})
}

/**
 * Codex b2dc2010 follows the accepting peer without replaying tools/call.
 * Alpha's SDK negotiates MCP 2025-11-25, where tasks/result delivers queued
 * elicitation and the final payload instead of SEP-2663 tasks/update.
 */
export async function callToolTask(
	client: Client,
	params: { name: string; arguments?: Record<string, unknown> },
	options: CallOptions,
): Promise<CallToolResult> {
	const canCancel = !!client.getServerCapabilities()?.tasks?.cancel
	const deadline = new AbortController()
	const signal = AbortSignal.any([options.signal, deadline.signal])
	const timer = setTimeout(() => deadline.abort(new Error(t("mcp:errors.taskTimedOut"))), options.timeout)
	const owned = activeTasks.get(client) ?? new Set<string>()
	activeTasks.set(client, owned)
	let taskId: string | undefined
	let terminal = false
	// Each SDK request retains its abort listener. Detach the relay on settlement
	// so a later Stop cannot send cancellations for every previous poll.
	const send = async <T>(request: (control: { timeout: number; signal: AbortSignal }) => Promise<T>) => {
		const controller = new AbortController()
		const cancel = () => controller.abort(signal.reason)
		signal.addEventListener("abort", cancel, { once: true })
		try {
			return await requestWithAbort(
				() => request({ timeout: options.timeout, signal: controller.signal }),
				signal,
			)
		} finally {
			signal.removeEventListener("abort", cancel)
		}
	}
	try {
		const receipt = await send((control) =>
			client.request({ method: "tools/call", params: { ...params, task: {} } }, CreateTaskResultSchema, control),
		)
		let task: Task = receipt.task
		if (!task.taskId.trim() || owned.has(task.taskId)) throw new InvalidTaskResponse()
		taskId = task.taskId
		owned.add(taskId)
		options.bindInput?.(taskId)
		const target = { taskId }
		let previous: { status: Task["status"]; message: string } | undefined
		let interval: number | undefined
		let fallback = 1000
		for (;;) {
			if (task.taskId !== taskId) throw new InvalidTaskResponse()
			terminal = task.status !== "working" && task.status !== "input_required"
			signal.throwIfAborted()
			if (task.status === "cancelled") throw new McpTaskCancelledError()
			const { onProgress } = options
			if (!terminal && onProgress) {
				const message = task.statusMessage?.slice(0, 512).trim()
				if (previous?.status !== task.status || (message && previous.message !== message)) {
					previous = {
						status: task.status,
						message:
							message || t(task.status === "working" ? "mcp:info.taskWorking" : "mcp:info.taskInput"),
					}
					const progress = previous.message
					// Presentation failure must not cancel an accepted operation.
					await requestWithAbort(async () => onProgress(progress), signal).catch(() =>
						signal.throwIfAborted(),
					)
				}
			}
			if (task.status !== "working") {
				const result = await send((control) =>
					client.request({ method: "tasks/result", params: target }, CallToolResultSchema, control),
				)
				terminal = true
				signal.throwIfAborted()
				assertToolResult(result, taskId)
				return task.status === "failed" ? { ...result, isError: true } : result
			}
			if (task.pollInterval !== undefined) {
				if (!Number.isSafeInteger(task.pollInterval) || task.pollInterval < 0) throw new InvalidTaskResponse()
				interval = Math.min(task.pollInterval || 100, options.timeout)
			}
			const delay = interval ?? fallback
			fallback = Math.min(30000, fallback * 2)
			await waitForPoll(delay, signal)
			for (let attempt = 0; ; attempt++) {
				try {
					task = await send((control) =>
						client.request({ method: "tasks/get", params: target }, GetTaskResultSchema, control),
					)
					break
				} catch (error) {
					const retry = pollBackoff[attempt]
					if (retry === undefined || !transientPollError(error)) throw error
					await waitForPoll(Math.max(delay, retry), signal)
				}
			}
		}
	} catch (error) {
		signal.throwIfAborted()
		if (error instanceof McpTaskCancelledError || error instanceof InvalidTaskResponse) throw error
		// Transport errors may contain a response body or authentication challenge.
		throw new Error(t("mcp:errors.taskFailed"))
	} finally {
		clearTimeout(timer)
		if (taskId) {
			owned.delete(taskId)
			if (!terminal && canCancel && !options.connectionSignal.aborted) {
				// A stopped caller must not wait for an unresponsive peer. Only the
				// accepting client's SDK owns this bounded, best-effort cancellation.
				void client
					.request({ method: "tasks/cancel", params: { taskId } }, CancelTaskResultSchema, { timeout: 1000 })
					.catch(() => undefined)
			}
		}
	}
}
