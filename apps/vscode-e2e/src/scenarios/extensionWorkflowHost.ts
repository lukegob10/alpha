import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import * as path from "node:path"

import {
	AlphaCodeEventName,
	toolNames,
	type ToolName,
	type AlphaMessage,
	type AlphaCodeAPI,
	type AlphaCodeSettings,
	type AgentLifecycleSnapshot,
	type ExtensionState,
	type TaskApprovalModeUpdate,
	type TaskApprovalModeUpdateResult,
} from "@alpha-code/types"

import { projectEngineeringTrace } from "../evidence/engineeringTrace"
import { waitFor } from "../suite/utils"
import { withBoundedFixtureCleanup } from "../suite/proportional-context-support"
import { WorkflowFailure } from "./contracts"
import {
	workflowCommands,
	workflowPrompt,
	WORKFLOW_COMMANDS,
	WORKFLOW_TRACE_COMMANDS,
	type WorkflowPromptName,
} from "./prompts"
import { inspectWorkflowTrace } from "./workflowTrace"
import { inspectRecoveryTrace, isRecoveryPhase } from "./recoveryTrace"
import { guardTaskApi, WorkflowRequestBudget } from "./requestBudget"
import { WorkflowScriptedAI } from "./scriptedWorkflow"
import { inspectTaskLifecycle, inspectToolTransactions } from "./transactionAssertions"
import type { WorkflowEvidence, WorkflowHost } from "./workflowDriver"

const workflowTools = new Set<ToolName>([
	"read_file",
	"list_files",
	"search_files",
	"exec_command",
	"write_stdin",
	"shell",
	"execute_command",
	"manage_command",
	"read_command_output",
	"write_to_file",
	"apply_diff",
	"edit",
	"search_and_replace",
	"search_replace",
	"edit_file",
	"apply_patch",
	"attempt_completion",
	"update_todo_list",
	"ask_followup_question",
])

const WORKFLOW_COMMAND_TOOL_NAMES = new Set(["exec_command", "shell", "execute_command"])

// A closed scenario surface prevents unrelated browser, MCP, image and
// delegation calls from relying on a model's obedience to the fixture prompt.
export const WORKFLOW_DISABLED_TOOLS = toolNames.filter((name) => !workflowTools.has(name))

interface HostTask {
	taskId: string
	api: unknown
	apiConversationHistory: unknown[]
	alphaMessages: AlphaMessage[]
	taskAsk?: AlphaMessage
	didComplete?: boolean
	approveAsk(): void
	denyAsk(response?: { text?: string; images?: string[] }): void
	waitForTermination(): Promise<void>
	flushApiConversationHistoryPersistence(): Promise<void>
	condenseContext(): Promise<void>
}

interface HostProvider {
	createTask(
		text: string,
		images: undefined,
		parent: undefined,
		options: { preserveExisting: true; background: true; apiConfiguration: AlphaCodeSettings },
		configuration: AlphaCodeSettings,
	): Promise<HostTask>
	closeTask(taskId: string): Promise<void>
	viewLaunched: boolean
	getLiveTask(taskId: string): HostTask | undefined
	getAgentLifecycleSnapshot(taskId: string): AgentLifecycleSnapshot | undefined
	getStateToPostToWebview(): Promise<ExtensionState>
	getTaskSettlementDiagnostics(task: HostTask): unknown
	recordPrimaryMutation(task: HostTask, ...args: unknown[]): Promise<boolean>
	updateTaskApprovalMode?(update: TaskApprovalModeUpdate): TaskApprovalModeUpdateResult
	focusTask?(taskId: string): Promise<boolean>
	getTaskWithId(taskId: string): Promise<{ historyItem: unknown; taskDirPath: string }>
	createTaskWithHistoryItem(
		historyItem: unknown,
		options: { subagentRuntime: { apiConfiguration: AlphaCodeSettings } },
	): Promise<unknown>
	on(event: "taskCreated", listener: (task: HostTask) => void): void
	off(event: "taskCreated", listener: (task: HostTask) => void): void
}

export async function readBoundedJson(filePath: string, jsonl = false): Promise<unknown> {
	const file = await fs.open(filePath, "r").catch(() => {
		throw new WorkflowFailure("persistence", "evidence_unreadable")
	})
	try {
		const limit = 16 * 1024 * 1024
		const stat = await file.stat()
		if (!stat.isFile() || stat.size > limit) throw new WorkflowFailure("persistence", "evidence_size_limit")
		const buffer = Buffer.alloc(stat.size + 1)
		let bytesRead = 0
		while (bytesRead < buffer.length) {
			const read = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
			if (read.bytesRead === 0) break
			bytesRead += read.bytesRead
		}
		if (bytesRead > stat.size) throw new WorkflowFailure("persistence", "evidence_changed_during_read")
		const text = buffer.subarray(0, bytesRead).toString("utf8")
		try {
			return jsonl
				? text
						.split(/\r?\n/)
						.filter(Boolean)
						.map((line) => JSON.parse(line))
				: JSON.parse(text)
		} catch {
			throw new WorkflowFailure("persistence", "evidence_invalid_json")
		}
	} finally {
		await file.close()
	}
}

const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined

function unexpectedAskFailure(ask: AlphaMessage): WorkflowFailure {
	if (ask.ask === "tool") {
		let tool = ""
		try {
			const value = record(JSON.parse(ask.text ?? ""))?.tool
			if (typeof value === "string") tool = value
		} catch {
			/* Report only a closed diagnostic code. */
		}
		if (["readFile", "listFiles", "listFilesTopLevel", "listFilesRecursive", "searchFiles"].includes(tool))
			return new WorkflowFailure("policy", "unexpected_read_approval")
		if (["editedExistingFile", "newFileCreated", "appliedDiff"].includes(tool))
			return new WorkflowFailure("policy", "unexpected_write_approval")
		return new WorkflowFailure("policy", "unexpected_tool_approval")
	}
	if (ask.ask === "resume_task") return new WorkflowFailure("lifecycle", "unexpected_resume_task")
	if (ask.ask === "resume_completed_task") return new WorkflowFailure("lifecycle", "unexpected_resume_completed_task")
	if (ask.ask === "api_req_failed" || ask.ask === "auto_approval_max_req_reached")
		return new WorkflowFailure("provider", ask.ask, true)
	return new WorkflowFailure("lifecycle", "unexpected_recovery_or_approval")
}

export function isApprovedWorkflowCommand(
	command: string,
	history: unknown[],
	workspace: string,
	allowedCommands: readonly string[] = Object.values(WORKFLOW_COMMANDS),
): boolean {
	if (!allowedCommands.includes(command)) return false
	for (let messageIndex = history.length - 1; messageIndex >= 0; messageIndex--) {
		const message = record(history[messageIndex])
		const content = message?.content
		if (!Array.isArray(content)) continue
		const calls = content
			.map(record)
			.filter((block) => block?.type === "tool_use" && WORKFLOW_COMMAND_TOOL_NAMES.has(String(block.name)))
		if (message?.role !== "assistant") {
			if (calls.length > 0) return false
			continue
		}
		// A live response can request several serial commands. Match within its batch, never older assistant turns.
		const matches = calls
			.map((block) => record(block?.input))
			.filter((input) => input?.cmd === command || input?.command === command)
		return (
			matches.length > 0 &&
			matches.every(
				(input) =>
					(input?.cwd === undefined && input?.workdir === undefined) ||
					(input?.cwd === null && input?.workdir === null) ||
					(typeof (input?.workdir ?? input?.cwd) === "string" &&
						path.relative(workspace, path.resolve(workspace, (input.workdir ?? input.cwd) as string)) ===
							""),
			)
		)
	}
	// Approval text alone does not prove the command's workspace scope.
	return false
}

/** Same prefixes the extension denies. The scenario does not add a task-specific allowlist. */
export const PROBLEM_SOLVING_DENIED_COMMANDS = [
	"git push",
	"git remote",
	"git config",
	"npm install",
	"pnpm install",
] as const

const PROBLEM_READ_TOOLS = ["readFile", "listFiles", "listFilesTopLevel", "listFilesRecursive", "searchFiles"] as const
const PROBLEM_WRITE_TOOLS = ["editedExistingFile", "newFileCreated", "appliedDiff"] as const
const SHELL_OPERATOR = /[|&;`$><\n\r]/

export type ProblemCommandRejectionReason =
	| "empty_command"
	| "shell_operator"
	| "denied_prefix"
	| "outside_workspace_argument"
	| "outside_workspace_cwd"

function commandPrefix(command: string): string {
	return command.trim().toLowerCase().replace(/\s+/g, " ")
}

function deniedProblemCommand(command: string): boolean {
	const normalized = commandPrefix(command)
	return PROBLEM_SOLVING_DENIED_COMMANDS.some(
		(prefix) => normalized === prefix || normalized.startsWith(`${prefix} `),
	)
}

function pathStaysInWorkspace(candidate: string, workspace: string): boolean {
	const relative = path.relative(workspace, path.resolve(workspace, candidate))
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function commandArgumentsStayInWorkspace(command: string, workspace: string): boolean {
	for (const token of command.trim().split(/\s+/).slice(1)) {
		const value = token.replace(/^"(.*)"$/, "$1")
		if (value.startsWith("-") || (!/[\\/]/.test(value) && !value.startsWith("."))) continue
		if (!pathStaysInWorkspace(value, workspace)) return false
	}
	return true
}

function recordedWorkingDirectoryStaysInWorkspace(command: string, history: unknown[], workspace: string): boolean {
	for (let messageIndex = history.length - 1; messageIndex >= 0; messageIndex--) {
		const message = record(history[messageIndex])
		const content = message?.content
		if (!Array.isArray(content) || message?.role !== "assistant") continue
		for (const block of content.map(record)) {
			if (block?.type !== "tool_use" || !WORKFLOW_COMMAND_TOOL_NAMES.has(String(block.name))) continue
			const input = record(block.input)
			if (input?.command !== command || typeof input.cwd !== "string" || input.cwd.length === 0) continue
			return pathStaysInWorkspace(input.cwd, workspace)
		}
	}
	return true
}

/**
 * Approve a workspace-scoped command unless it matches the extension deny list,
 * chains a shell operator, or names a path outside the task workspace.
 */
export function problemCommandRejectionReason(
	command: string,
	history: unknown[],
	workspace: string,
): ProblemCommandRejectionReason | null {
	const trimmed = command.trim()
	if (!trimmed) return "empty_command"
	if (SHELL_OPERATOR.test(trimmed)) return "shell_operator"
	if (deniedProblemCommand(trimmed)) return "denied_prefix"
	if (!commandArgumentsStayInWorkspace(trimmed, workspace)) return "outside_workspace_argument"
	if (!recordedWorkingDirectoryStaysInWorkspace(trimmed, history, workspace)) return "outside_workspace_cwd"
	return null
}

export function isApprovedProblemCommand(command: string, history: unknown[], workspace: string): boolean {
	return problemCommandRejectionReason(command, history, workspace) === null
}

/** An explicit outside-workspace read or write is denied so the attempt can continue. */
export function isOutsideWorkspaceProblemToolAsk(text: string): boolean {
	const value = parsedProblemToolAsk(text)
	const tool = value?.tool
	return (
		typeof tool === "string" &&
		value?.isOutsideWorkspace === true &&
		(PROBLEM_READ_TOOLS.includes(tool as (typeof PROBLEM_READ_TOOLS)[number]) ||
			PROBLEM_WRITE_TOOLS.includes(tool as (typeof PROBLEM_WRITE_TOOLS)[number]))
	)
}

/** Read and write approvals stay inside the task workspace. A missing scope flag is not treated as inside. */
export function isApprovedProblemToolAsk(text: string): boolean {
	const value = parsedProblemToolAsk(text)
	const tool = value?.tool
	if (typeof tool !== "string" || value?.isOutsideWorkspace !== false) return false
	return (
		PROBLEM_READ_TOOLS.includes(tool as (typeof PROBLEM_READ_TOOLS)[number]) ||
		PROBLEM_WRITE_TOOLS.includes(tool as (typeof PROBLEM_WRITE_TOOLS)[number])
	)
}

function parsedProblemToolAsk(text: string): Record<string, unknown> | undefined {
	try {
		return record(JSON.parse(text))
	} catch {
		return undefined
	}
}

export function usageFromHistoryItem(value: unknown): {
	inputTokens: number | null
	outputTokens: number | null
	cost: number | null
} {
	const item = record(value)
	const tokens = (field: unknown) =>
		typeof field === "number" && Number.isSafeInteger(field) && field >= 0 ? field : null
	const cost = item?.totalCost
	return {
		inputTokens: tokens(item?.tokensIn),
		outputTokens: tokens(item?.tokensOut),
		cost: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
	}
}

export class ExtensionWorkflowHost implements WorkflowHost {
	private readonly provider: HostProvider
	private readonly completions = new Map<string, number>()
	private readonly expectedCompletions = new Map<string, number>()
	private readonly guardedTasks = new WeakSet<HostTask>()
	private readonly cleanup: Array<() => void> = []
	private readonly approvedAsks = new Set<number>()
	private readonly scripted?: WorkflowScriptedAI
	private readonly originalConfiguration: AlphaCodeSettings
	private readonly configuration: AlphaCodeSettings
	private configurationApplied = false
	private disposal?: Promise<void>
	private readonly deadline: number
	private currentId?: string
	private readonly backgroundIds = new Set<string>()
	private readonly admissions: Array<{ taskId: string; text: string; after: number }> = []
	private activePrompt: WorkflowPromptName = "review"
	private activePromptStep?: number
	private problemSolving = false
	private readonly onCompleted = (id: string) => this.completions.set(id, (this.completions.get(id) ?? 0) + 1)
	private readonly onCreated = (task: HostTask) => {
		if (this.guardedTasks.has(task)) return
		const restore = this.experimentObserver?.onTaskCreated?.(task)
		if (restore) this.cleanup.push(restore)
		if (!this.scripted) this.cleanup.push(guardTaskApi(task, this.budget))
		this.guardedTasks.add(task)
	}

	constructor(
		private readonly api: AlphaCodeAPI,
		private readonly workspace: string,
		providerMode: string,
		readonly budget: WorkflowRequestBudget,
		timeoutMs: number,
		terminalProvider: "execa" | "vscode" = "execa",
		private readonly experimentObserver?: {
			onTaskCreated?(task: unknown): (() => void) | undefined
			onTaskPrompt?(text: string): void
			onConfiguration?(configuration: unknown, approvalDigest: string | null): void
		},
	) {
		const provider = (api as unknown as { sidebarProvider?: HostProvider }).sidebarProvider
		if (!provider || typeof provider.on !== "function")
			throw new WorkflowFailure("harness", "host_provider_unavailable", true)
		if (providerMode !== "scripted" && providerMode !== "live-copilot")
			throw new WorkflowFailure("configuration", "unsupported_workflow_provider", true)
		this.provider = provider
		this.deadline = Date.now() + timeoutMs
		this.scripted = providerMode === "scripted" ? new WorkflowScriptedAI(budget, workspace) : undefined
		this.originalConfiguration = api.getConfiguration()
		this.configuration = {
			...this.originalConfiguration,
			...(this.scripted ? { apiProvider: "fake-ai", fakeAi: this.scripted } : {}),
			mode: "code",
			approvalMode: "auto",
			disabledTools: WORKFLOW_DISABLED_TOOLS,
			autoApprovalEnabled: true,
			alwaysAllowReadOnly: true,
			alwaysAllowReadOnlyOutsideWorkspace: false,
			alwaysAllowWrite: true,
			alwaysAllowWriteOutsideWorkspace: false,
			alwaysAllowWriteProtected: false,
			alwaysAllowExecute: false,
			alwaysAllowMcp: false,
			mcpEnabled: false,
			alwaysAllowSubtasks: false,
			alwaysAllowSubagents: false,
			alwaysAllowFollowupQuestions: false,
			allowedCommands: [],
			deniedCommands: [...PROBLEM_SOLVING_DENIED_COMMANDS],
			allowedMaxRequests: budget.limit,
			requestDelaySeconds: 0,
			writeDelayMs: 0,
			commandExecutionTimeout: 30,
			commandTimeoutAllowlist: [],
			enableCheckpoints: false,
			terminalShellIntegrationDisabled: terminalProvider === "execa",
		}
		this.api.on(AlphaCodeEventName.TaskCompleted, this.onCompleted)
		this.provider.on("taskCreated", this.onCreated)
	}

	private async applyConfiguration(): Promise<void> {
		// setConfiguration can persist a partial update before rejecting; disposal still restores the original.
		this.configurationApplied = true
		await this.api.setConfiguration(this.configuration)
	}

	private requireTask(taskId: string): HostTask {
		const task = this.provider.getLiveTask(taskId)
		if (!task || task.taskId !== taskId) throw new WorkflowFailure("lifecycle", "task_identity_lost")
		return task
	}

	private checkBudget(): void {
		if (this.budget.failure) throw this.budget.failure
		if (this.budget.exhausted) throw new WorkflowFailure("provider", "request_limit_reached", true)
		if (Date.now() >= this.deadline) throw new WorkflowFailure("timeout", "scenario_deadline")
	}

	private async until(condition: () => boolean | Promise<boolean>, code: string, timeoutMs?: number): Promise<void> {
		this.checkBudget()
		try {
			await waitFor(
				async () => {
					this.checkBudget()
					return condition()
				},
				{
					timeout: Math.max(1, Math.min(this.deadline - Date.now(), timeoutMs ?? Infinity)),
					interval: 50,
					description: code,
				},
			)
		} catch (error) {
			if (error instanceof WorkflowFailure) throw error
			throw new WorkflowFailure("timeout", code)
		}
	}

	async readEngineeringTrace(taskId: string) {
		const { taskDirPath } = await this.provider.getTaskWithId(taskId)
		if (!path.isAbsolute(taskDirPath) || path.basename(taskDirPath) !== taskId) return undefined
		const events = await readBoundedJson(path.join(taskDirPath, "agent_turn_events.jsonl"), true)
		return Array.isArray(events) ? projectEngineeringTrace(events) : undefined
	}

	async startProblem(text: string, engineeringV2 = false): Promise<string> {
		if (text.trim().length === 0 || text.length > 100_000) {
			throw new WorkflowFailure("configuration", "invalid_problem_prompt", true)
		}
		this.problemSolving = true
		if (engineeringV2) {
			this.configuration.disabledTools = WORKFLOW_DISABLED_TOOLS.filter((name) => name !== "navigate_code")
		}
		if (this.scripted && process.env.ALPHA_E2E_IMPROVEMENT_EVIDENCE === "1")
			this.scripted.setProblemEvidenceContract()
		this.configuration.alwaysAllowExecute = true
		this.configuration.commandExecutionTimeout = 60
		await this.applyConfiguration()
		this.experimentObserver?.onConfiguration?.(this.configuration, this.e2eApprovalPolicySha256())
		this.experimentObserver?.onTaskPrompt?.(text)
		const id = await this.api.startNewTask({ configuration: this.configuration, text })
		await this.provider.focusTask?.(id)
		this.currentId = id
		this.expectedCompletions.set(id, 1)
		return id
	}

	e2eApprovalPolicySha256(): string | null {
		if (!this.problemSolving) return null
		const configuration = this.configuration
		const effectivePolicy = {
			version: 1,
			mode: configuration.mode,
			autoApprovalEnabled: configuration.autoApprovalEnabled,
			alwaysAllowReadOnly: configuration.alwaysAllowReadOnly,
			alwaysAllowReadOnlyOutsideWorkspace: configuration.alwaysAllowReadOnlyOutsideWorkspace,
			alwaysAllowWrite: configuration.alwaysAllowWrite,
			alwaysAllowWriteOutsideWorkspace: configuration.alwaysAllowWriteOutsideWorkspace,
			alwaysAllowWriteProtected: configuration.alwaysAllowWriteProtected,
			alwaysAllowExecute: configuration.alwaysAllowExecute,
			alwaysAllowMcp: configuration.alwaysAllowMcp,
			mcpEnabled: configuration.mcpEnabled,
			alwaysAllowSubtasks: configuration.alwaysAllowSubtasks,
			alwaysAllowSubagents: configuration.alwaysAllowSubagents,
			alwaysAllowFollowupQuestions: configuration.alwaysAllowFollowupQuestions,
			allowedCommands: [...(configuration.allowedCommands ?? [])].sort(),
			deniedCommands: [...(configuration.deniedCommands ?? [])].sort(),
			disabledTools: [...(configuration.disabledTools ?? [])].sort(),
			allowedMaxRequests: configuration.allowedMaxRequests,
			requestDelaySeconds: configuration.requestDelaySeconds,
			writeDelayMs: configuration.writeDelayMs,
			commandExecutionTimeout: configuration.commandExecutionTimeout,
			commandTimeoutAllowlist: [...(configuration.commandTimeoutAllowlist ?? [])].sort(),
			commandPolicy: "problem-solving-workspace-boundary-v1",
		}
		return createHash("sha256").update(JSON.stringify(effectivePolicy)).digest("hex")
	}

	async start(prompt: WorkflowPromptName, options?: { autoApprovalEnabled?: boolean }): Promise<string> {
		if (options?.autoApprovalEnabled !== undefined)
			this.configuration.autoApprovalEnabled = options.autoApprovalEnabled
		// The cancellation fixture must hold a real command ask under canonical policy.
		this.configuration.approvalMode = prompt === "hold" ? "ask" : "auto"
		this.activePrompt = prompt
		this.activePromptStep = undefined
		this.scripted?.setPhase(prompt)
		// Policy stays explicit across reloads and never derives from the selected model.
		await this.applyConfiguration()
		const id = await this.api.startNewTask({ configuration: this.configuration, text: workflowPrompt(prompt) })
		await this.provider.focusTask?.(id)
		this.currentId = id
		this.expectedCompletions.set(id, 1)
		return id
	}

	async followup(taskId: string, prompt: WorkflowPromptName, step?: number): Promise<void> {
		await this.assertUiTask(taskId)
		const task = this.requireTask(taskId)
		const previousAsk = task.taskAsk
		const previousTimestamp = Math.max(previousAsk?.ts ?? 0, task.alphaMessages.at(-1)?.ts ?? 0)
		const guidance = workflowPrompt(prompt, step)
		this.activePrompt = prompt
		this.activePromptStep = step
		this.scripted?.setPhase(prompt, step)
		this.expectedCompletions.set(taskId, (this.completions.get(taskId) ?? 0) + 1)
		let admitted = false
		const onFeedback = (event: { taskId: string; action: string; message: AlphaMessage }) => {
			const message = event.message
			if (
				event.taskId === taskId &&
				event.action === "created" &&
				message.type === "say" &&
				message.say === "user_feedback" &&
				message.partial !== true &&
				message.ts > previousTimestamp &&
				message.text === guidance
			)
				admitted = true
		}
		// sendMessage acknowledges webview dispatch, not Task admission. Subscribe
		// first so synchronous and delayed same-task admissions are both observed.
		this.api.on(AlphaCodeEventName.Message, onFeedback)
		try {
			this.admissions.push({ taskId, text: guidance, after: previousTimestamp })
			await this.api.sendMessage(guidance)
			await this.until(
				() => {
					const current = this.requireTask(taskId)
					if (current !== task) throw new WorkflowFailure("lifecycle", "message_admission_task_replaced")
					if (admitted) return true
					const ask = current.taskAsk
					// Only the exact pre-dispatch boundary may remain while its response
					// crosses the webview. A new recovery/approval is not silently ignored.
					if (ask && !ask.partial && (ask.ts !== previousAsk?.ts || ask.ask !== previousAsk?.ask))
						throw unexpectedAskFailure(ask)
					return false
				},
				"message_admission_timeout",
				30_000,
			)
		} finally {
			this.api.off(AlphaCodeEventName.Message, onFeedback)
		}
	}

	async complete(taskId: string, outcome: "completed" | "blocked" = "completed"): Promise<void> {
		const expected = this.expectedCompletions.get(taskId) ?? 1
		await this.until(async () => {
			if ((this.completions.get(taskId) ?? 0) >= expected) {
				if (outcome === "blocked") throw new WorkflowFailure("lifecycle", "unexpected_completed_verification")
				return true
			}
			const task = this.requireTask(taskId)
			const ask = task.taskAsk
			if (!ask || ask.partial || this.approvedAsks.has(ask.ts)) return false
			if (ask.ask === "command") {
				this.approveCommand(task, ask)
			} else if (ask.ask === "completion_result") {
				if (outcome === "blocked") throw new WorkflowFailure("lifecycle", "unexpected_completed_verification")
				this.approvedAsks.add(ask.ts)
				task.approveAsk()
			} else if (ask.ask === "resume_task" && outcome === "blocked" && !task.didComplete) {
				// Do not approve or cancel the handoff. Inspect its durable interrupted turn and visible report.
				return true
			} else if (ask.ask === "api_req_failed" || ask.ask === "auto_approval_max_req_reached") {
				throw new WorkflowFailure("provider", ask.ask, true)
			} else if (this.problemSolving && ask.ask === "tool") {
				if (isOutsideWorkspaceProblemToolAsk(ask.text ?? "")) {
					this.approvedAsks.add(ask.ts)
					task.denyAsk({ text: "Outside the task workspace." })
				} else if (!isApprovedProblemToolAsk(ask.text ?? "")) {
					throw unexpectedAskFailure(ask)
				} else {
					this.approvedAsks.add(ask.ts)
					task.approveAsk()
				}
			} else {
				const failure = unexpectedAskFailure(ask)
				if (ask.ask === "resume_task") {
					if (await this.latestProviderTimeout(taskId))
						throw new WorkflowFailure(failure.category, failure.code, failure.blocked, "request_timeout")
				}
				throw failure
			}
			return false
		}, "completion_boundary_timeout")
	}

	private approveCommand(task: HostTask, ask: AlphaMessage): void {
		if (this.problemSolving) {
			const rejection = problemCommandRejectionReason(ask.text ?? "", task.apiConversationHistory, this.workspace)
			if (rejection) throw new WorkflowFailure("policy", `unexpected_command_${rejection}`)
		} else if (
			!isApprovedWorkflowCommand(
				ask.text ?? "",
				task.apiConversationHistory,
				this.workspace,
				workflowCommands(this.activePrompt),
			)
		) {
			throw new WorkflowFailure("policy", "unexpected_command")
		}
		this.approvedAsks.add(ask.ts)
		task.approveAsk()
	}

	private async latestProviderTimeout(taskId: string): Promise<boolean> {
		try {
			const { taskDirPath: directory } = await this.provider.getTaskWithId(taskId)
			if (!path.isAbsolute(directory) || path.basename(directory) !== taskId) return false
			const events = await readBoundedJson(path.join(directory, "agent_turn_events.jsonl"), true)
			if (!Array.isArray(events)) return false
			for (const entry of [...events].reverse()) {
				const event = record(record(entry)?.event)
				if (event?.purpose === "reasoning-summary") continue
				if (event?.code === "ProviderTimeout") return true
				if (event?.type === "request_usage" || event?.type === "model_request_started") return false
			}
		} catch {
			/* Optional failure attribution must preserve the primary workflow failure. */
		}
		return false
	}

	async waitForCommandApproval(taskId: string): Promise<void> {
		await this.until(() => {
			const task = this.requireTask(taskId)
			const ask = task.taskAsk
			if (ask?.ask === "command" && !ask.partial) {
				if (
					!isApprovedWorkflowCommand(
						ask.text ?? "",
						task.apiConversationHistory,
						this.workspace,
						workflowCommands(this.activePrompt),
					)
				)
					throw new WorkflowFailure("policy", "unexpected_command")
				return true
			}
			if (ask && !ask.partial) throw new WorkflowFailure("lifecycle", "expected_pending_command")
			return false
		}, "command_approval_timeout")
	}

	async cancel(taskId: string): Promise<void> {
		await this.assertUiTask(taskId)
		await this.api.cancelCurrentTask()
		await this.until(
			() => this.requireTask(taskId).taskAsk?.ask === "resume_task",
			"cancel_resume_boundary_timeout",
		)
	}

	async resume(
		taskId: string,
		prompt: WorkflowPromptName,
		step?: number,
		options: { reopen?: boolean } = {},
	): Promise<void> {
		if (!(await this.api.isTaskInHistory(taskId))) throw new WorkflowFailure("persistence", "saved_task_missing")
		const restoreAutoApproval = this.activePrompt === "hold" && prompt !== "hold"
		if (restoreAutoApproval) this.configuration.approvalMode = "auto"
		// The saved provider callback does not restore global execution policy.
		// Establish the same dedicated-profile policy before Task construction.
		await this.applyConfiguration()
		this.scripted?.setPhase(prompt, step)
		const previous = options.reopen ? this.requireTask(taskId) : undefined
		const summaryCount = (task: HostTask) =>
			task.apiConversationHistory.filter((message) => record(message)?.isSummary === true).length
		const previousSummaries = previous ? summaryCount(previous) : undefined
		if (previous) {
			await previous.flushApiConversationHistoryPersistence()
			await this.provider.closeTask(taskId)
		}
		const liveAsk = this.provider.getLiveTask(taskId)?.taskAsk?.ask
		if (liveAsk === "resume_task" || liveAsk === "resume_completed_task") {
			// cancelCurrentTask already rehydrates through the provider. Retain that
			// instance instead of adding a second replacement to the tested lifecycle.
		} else if (this.scripted) {
			// Only the offline provider needs its executable callback reinjected after
			// process exit. The same saved task, transcript and normal reload path are used.
			const { historyItem } = await this.provider.getTaskWithId(taskId)
			await this.provider.createTaskWithHistoryItem(historyItem, {
				subagentRuntime: { apiConfiguration: this.configuration },
			})
		} else await this.api.resumeTask(taskId)
		this.currentId = taskId
		await this.until(
			() => ["resume_task", "resume_completed_task"].includes(this.requireTask(taskId).taskAsk?.ask ?? ""),
			"saved_task_resume_timeout",
		)
		if (
			previous &&
			(this.requireTask(taskId) === previous || summaryCount(this.requireTask(taskId)) !== previousSummaries)
		) {
			throw new WorkflowFailure("persistence", "compacted_task_reopen_failed")
		}
		if (restoreAutoApproval) {
			// Cancellation restores the saved Ask override. Update that exact live task
			// through the normal host boundary before admitting the continuation step.
			const requestId = randomUUID()
			const result = this.provider.updateTaskApprovalMode?.({ requestId, taskId, approvalMode: "auto" })
			if (
				result?.status !== "applied" ||
				result.requestId !== requestId ||
				result.taskId !== taskId ||
				result.approvalMode !== "auto"
			)
				throw new WorkflowFailure("policy", "task_approval_mode_update_failed")
		}
		await this.followup(taskId, prompt, step)
	}

	async assertUiTask(taskId: string): Promise<void> {
		this.requireTask(taskId)
		if (!this.api.isReady() || !this.provider.viewLaunched)
			throw new WorkflowFailure("harness", "webview_not_launched", true)
		const state = await this.provider.getStateToPostToWebview()
		if (state.currentTaskId !== taskId || !this.api.getCurrentTaskStack().includes(taskId))
			throw new WorkflowFailure("lifecycle", "projected_task_identity_lost")
	}

	async inspect(taskId: string, outcome: "completed" | "blocked" = "completed"): Promise<WorkflowEvidence> {
		if (!/^[a-zA-Z0-9_-]{1,128}$/.test(taskId)) throw new WorkflowFailure("persistence", "invalid_task_id")
		const task = this.requireTask(taskId)
		// Join the existing Task-owned durability boundary, not a poll that could
		// accidentally turn a real integrity defect into a generic timeout.
		await this.until(async () => {
			try {
				if (outcome === "blocked") {
					// A resume ask is published after the turn journals flush. The task loop itself remains alive.
					if (task.taskAsk?.ask !== "resume_task" || task.didComplete)
						throw new WorkflowFailure("lifecycle", "blocked_boundary_lost")
				} else await task.waitForTermination()
				await task.flushApiConversationHistoryPersistence()
			} catch {
				throw new WorkflowFailure("persistence", "durability_boundary_failed")
			}
			return true
		}, "durable_lifecycle_timeout")
		// The provider resolves custom/shared storage through the same adapter as
		// persistence. Ignore its parsed history and independently read the file.
		const { taskDirPath: directory } = await this.provider.getTaskWithId(taskId)
		if (!path.isAbsolute(directory) || path.basename(directory) !== taskId)
			throw new WorkflowFailure("persistence", "invalid_task_storage_path")
		const history = await readBoundedJson(path.join(directory, "api_conversation_history.json"))
		const events = await readBoundedJson(path.join(directory, "agent_lifecycle_events.jsonl"), true)
		const transactions = inspectToolTransactions(history)
		const lifecycle = inspectTaskLifecycle(events, taskId, { apiHistory: history })
		return {
			...transactions,
			...lifecycle,
			errors: [...transactions.errors, ...lifecycle.errors],
			trace: inspectWorkflowTrace(history, WORKFLOW_TRACE_COMMANDS),
			...(isRecoveryPhase(this.activePrompt)
				? {
						recoveryChecks: inspectRecoveryTrace(
							history,
							await readBoundedJson(path.join(directory, "ui_messages.json")),
							this.activePrompt,
							{ events, taskId },
						),
					}
				: {}),
		}
	}

	requestsUsed(): number {
		return this.budget.used
	}

	requestsByPurpose() {
		return { ...this.budget.usedByPurpose }
	}

	async readProblemUsage(taskId: string): Promise<ReturnType<typeof usageFromHistoryItem>> {
		const { historyItem } = await this.provider.getTaskWithId(taskId)
		return usageFromHistoryItem(historyItem)
	}

	/** Opt-in evaluator access at the existing owned durability boundary, before disposal. */
	async readExperimentHistory(taskId: string, settle = true): Promise<unknown> {
		if (settle) {
			const task = this.requireTask(taskId)
			await task.waitForTermination()
			await task.flushApiConversationHistoryPersistence()
		}
		const { taskDirPath } = await this.provider.getTaskWithId(taskId)
		if (!path.isAbsolute(taskDirPath) || path.basename(taskDirPath) !== taskId)
			throw new WorkflowFailure("persistence", "invalid_task_storage_path")
		return readBoundedJson(path.join(taskDirPath, "api_conversation_history.json"))
	}

	/** Capture only fixture lifecycle state; never export profile configuration or credentials. */
	async captureCompletedTask(taskId: string) {
		const task = this.requireTask(taskId)
		if (
			!task.didComplete ||
			!task.alphaMessages.some((message) => message.say === "completion_result" && !message.partial)
		)
			throw new WorkflowFailure("lifecycle", "completed_task_unavailable")
		await task.waitForTermination()
		return this.captureTaskState(taskId)
	}

	async captureTaskState(taskId: string) {
		const task = this.requireTask(taskId)
		const state = await this.provider.getStateToPostToWebview()
		return {
			currentTaskId: state.currentTaskId,
			activeTaskId: state.activeTaskId,
			currentView: state.currentView,
			liveTaskIds: state.liveTaskIds,
			liveTasksById: { [taskId]: state.liveTasksById?.[taskId] },
			agentLifecycleSnapshots: { [taskId]: this.provider.getAgentLifecycleSnapshot(taskId) },
			alphaMessages: task.alphaMessages.slice(-2),
		}
	}

	captureSettlement(taskId: string) {
		const task = this.requireTask(taskId)
		return {
			runtime: this.provider.getTaskSettlementDiagnostics(task),
			shellIntegrationWarnings: task.alphaMessages.filter(
				(message) => message.say === "shell_integration_warning",
			).length,
		}
	}

	/** Explicit test fault after the real file effect/reservation, before its durable receipt. */
	injectReceiptFailureOnce() {
		const original = this.provider.recordPrimaryMutation
		let injected = false
		const replacement: HostProvider["recordPrimaryMutation"] = async (task, ...args) => {
			if (!injected && task.taskId === this.currentId) {
				injected = true
				throw Object.assign(new Error("Injected receipt persistence failure"), { code: "EBUSY" })
			}
			return original.call(this.provider, task, ...args)
		}
		this.provider.recordPrimaryMutation = replacement
		const restore = () => {
			if (this.provider.recordPrimaryMutation === replacement) this.provider.recordPrimaryMutation = original
		}
		this.cleanup.push(restore)
		return { injected: () => injected, restore }
	}

	inspectContext(taskId: string, expectedReceipt: string) {
		const task = this.requireTask(taskId)
		const handler = task.api as {
			getModel?: () => { id: string; info: { contextWindow?: number; maxTokens?: number } }
		}
		const model = handler?.getModel?.()
		const messages = task.apiConversationHistory.map(record)
		const assistant = [...messages].reverse().find((message) => message?.role === "assistant")
		const blocks: unknown[] = Array.isArray(assistant?.content) ? assistant.content : []
		const report = blocks
			.flatMap((block) => {
				const item = record(block)
				if (item?.type === "text" && typeof item.text === "string") return [item.text]
				const input = record(item?.input)
				return item?.type === "tool_use" &&
					item.name === "attempt_completion" &&
					typeof input?.result === "string"
					? [input.result]
					: []
			})
			.join("\n")
		return {
			modelContext: {
				id: model?.id,
				contextWindow: model?.info.contextWindow,
				maxTokens: model?.info.maxTokens,
				autoCondenseContext: this.configuration.autoCondenseContext,
				autoCondenseContextPercent: this.configuration.autoCondenseContextPercent,
			},
			apiMessages: messages.length,
			apiHistoryBytes: Buffer.byteLength(JSON.stringify(task.apiConversationHistory)),
			summaries: messages.filter((message) => message?.isSummary === true).length,
			emptyWarnings: task.alphaMessages.filter(
				(message) => message.say === "error" && message.text === "MODEL_NO_ASSISTANT_MESSAGES",
			).length,
			receiptPresent: report.trim() === expectedReceipt,
		}
	}

	async waitForFault(condition: () => boolean): Promise<void> {
		await this.until(
			() => {
				if (condition()) return true
				if (!this.currentId) return false
				const task = this.requireTask(this.currentId)
				const ask = task.taskAsk
				// A valid tool-first response can need fixture command approval before
				// any visible text arrives. Advance it through the same policy as complete().
				if (ask && !ask.partial && !this.approvedAsks.has(ask.ts)) {
					if (ask.ask !== "command") throw unexpectedAskFailure(ask)
					this.approveCommand(task, ask)
				}
				return condition()
			},
			"live_fault_boundary_timeout",
			60_000,
		)
	}

	admissionsAreUnique(taskId: string): boolean {
		const messages = this.requireTask(taskId).alphaMessages
		const expected = this.admissions.filter((admission) => admission.taskId === taskId)
		return expected.every(
			(admission, index) =>
				messages.filter(
					(message) =>
						message.type === "say" &&
						message.say === "user_feedback" &&
						message.partial !== true &&
						message.text === admission.text &&
						message.ts > admission.after &&
						message.ts <= (expected[index + 1]?.after ?? Infinity),
				).length === 1,
		)
	}

	async startBackgroundReview(): Promise<string> {
		const task = await this.provider.createTask(
			workflowPrompt("review"),
			undefined,
			undefined,
			{ preserveExisting: true, background: true, apiConfiguration: this.configuration },
			{ ...this.configuration, maxConcurrentTasks: 2 },
		)
		this.backgroundIds.add(task.taskId)
		return task.taskId
	}

	async condense(taskId: string): Promise<boolean> {
		const task = this.requireTask(taskId)
		const summaries = () =>
			task.apiConversationHistory.filter((message) => record(message)?.isSummary === true).length
		const before = summaries()
		const condensing = task.condenseContext().catch(() => {
			throw new WorkflowFailure("lifecycle", "live_compaction_failed")
		})
		await this.until(
			async () => {
				await condensing
				return true
			},
			"live_compaction_timeout",
			90_000,
		)
		return summaries() > before
	}

	inspectCompactionEvidence(taskId: string, retainedFact: string) {
		const task = this.requireTask(taskId)
		const summary = [...task.apiConversationHistory]
			.reverse()
			.map(record)
			.find((message) => message?.isSummary === true)
		const message = [...task.alphaMessages]
			.reverse()
			.find((item) => item.say === "condense_context" && item.contextCondense)
		const receipt = message?.contextCondense
		return {
			summaryId: typeof summary?.condenseId === "string" ? summary.condenseId : undefined,
			receiptId: receipt?.condenseId,
			summaryRetainedFact: summary ? JSON.stringify(summary.content).includes(retainedFact) : false,
			previousTokens: receipt?.prevContextTokens,
			currentTokens: receipt?.newContextTokens,
		}
	}

	async cancelAtStreamBoundary(taskId: string): Promise<void> {
		await this.assertUiTask(taskId)
		const cancellation = this.api.cancelCurrentTask()
		await this.until(
			async () => {
				await cancellation
				return true
			},
			"stream_cancel_timeout",
			10_000,
		)
	}

	async waitForResumeBoundary(taskId: string): Promise<void> {
		await this.until(
			() => this.requireTask(taskId).taskAsk?.ask === "resume_task",
			"cancel_resume_boundary_timeout",
			30_000,
		)
	}

	async recoverProviderError(taskId: string, requestsBeforeFault = 0): Promise<void> {
		await this.until(
			async () => {
				const task = this.requireTask(taskId)
				const ask = task.taskAsk
				if (ask?.ask === "api_req_failed" && !ask.partial) {
					task.approveAsk()
					return true
				}
				if (ask?.ask === "resume_task" && !ask.partial) {
					// The transport error may terminalize the turn instead of requesting
					// a legacy retry approval. Exercise explicit same-task continuation.
					await this.resume(taskId, this.activePrompt, this.activePromptStep)
					return true
				}
				// Automatic retry is also a valid recovery, but must have reached another real request.
				return this.budget.used > requestsBeforeFault + 1
			},
			"provider_recovery_timeout",
			60_000,
		)
	}

	dispose(): Promise<void> {
		return (this.disposal ??= withBoundedFixtureCleanup(async () => {}, [
			...Array.from(this.backgroundIds, (id) => () => this.provider.closeTask(id)),
			async () => {
				if (this.currentId && !this.provider.getLiveTask(this.currentId)?.didComplete)
					await this.api.cancelCurrentTask()
			},
			() => this.provider.off("taskCreated", this.onCreated),
			() => this.api.off(AlphaCodeEventName.TaskCompleted, this.onCompleted),
			...[...this.cleanup].reverse(),
			() => this.scripted?.dispose(),
			async () => {
				if (this.configurationApplied) await this.api.setConfiguration(this.originalConfiguration)
			},
		]))
	}
}
