import { isDeepStrictEqual } from "node:util"
import * as vscode from "vscode"

import {
	DEFAULT_MAX_CONCURRENT_TASKS,
	globalSettingsSchema,
	RETIRED_SUBAGENT_SETTING_KEYS,
	settingsSaveRequestSchema,
	type AlphaCodeSettings,
	type GlobalSettings,
	type SettingsSaveRequest,
	type SettingsSaveResult,
	type WebviewMessage,
} from "@alpha-code/types"

import type { ContextProxy } from "../config/ContextProxy"
import type { Task } from "../task/Task"
import type { AlphaProvider } from "./AlphaProvider"
import { Terminal } from "../../integrations/terminal/Terminal"
import { changeLanguage } from "../../i18n"
import { McpServerManager } from "../../services/mcp/McpServerManager"
import { experimentDefault } from "../../shared/experiments"

type SettingKey = keyof GlobalSettings

class SettingsConflictError extends Error {
	constructor(readonly keys: string[]) {
		super("Settings changed in another view")
	}
}

function normalizeSetting(key: SettingKey, value: unknown): unknown {
	if (key === "allowedCommands" || key === "deniedCommands") {
		return Array.isArray(value)
			? [
					...new Set(
						value
							.filter((item): item is string => typeof item === "string" && item.trim() !== "")
							.map((item) => item.trim()),
					),
				]
			: []
	}
	if (key === "subagentDefaultModel") return typeof value === "string" ? value.trim() || undefined : value
	if (key === "subagentDefaultReasoningEffort" && (value === "" || value === null)) return undefined
	if ((key === "allowedMaxRequests" || key === "allowedMaxCost") && value === null) return undefined
	return value
}

function omitRetiredSettings<T extends object>(settings: T): T {
	const retained = { ...settings } as T & { telemetrySetting?: unknown; terminalOutputPreviewSize?: unknown }
	delete retained.telemetrySetting
	delete retained.terminalOutputPreviewSize
	return retained
}

function normalizeLegacySettings(settings: unknown): unknown {
	if (!settings || typeof settings !== "object" || Array.isArray(settings)) return settings
	const entries = Object.entries(omitRetiredSettings(settings)) as [SettingKey, unknown][]
	return Object.fromEntries(
		entries
			.filter(([key]) => !RETIRED_SUBAGENT_SETTING_KEYS.includes(key))
			.map(([key, value]) => {
				if (
					value === null &&
					(key === "mcpEnabled" ||
						key === "maxConcurrentTasks" ||
						key === "subagentAgentTypes" ||
						key === "experiments" ||
						key === "customSupportPrompts")
				) {
					return [key, undefined]
				}
				if (
					key === "allowedCommands" ||
					key === "deniedCommands" ||
					key === "subagentDefaultModel" ||
					key === "subagentDefaultReasoningEffort"
				) {
					return [key, normalizeSetting(key, value)]
				}
				return [key, value]
			}),
	)
}

type RuntimeSettingEffect = (settings: GlobalSettings, provider: AlphaProvider) => void | Promise<void>

const terminalSettingEffects = {
	execaShellPath: ({ execaShellPath }) => Terminal.setExecaShellPath(execaShellPath),
	terminalShellIntegrationTimeout: ({ terminalShellIntegrationTimeout }) =>
		Terminal.setShellIntegrationTimeout(terminalShellIntegrationTimeout ?? Terminal.defaultShellIntegrationTimeout),
	terminalShellIntegrationDisabled: ({ terminalShellIntegrationDisabled }) =>
		Terminal.setShellIntegrationDisabled(terminalShellIntegrationDisabled ?? true),
	terminalZshClearEolMark: ({ terminalZshClearEolMark }) =>
		Terminal.setTerminalZshClearEolMark(terminalZshClearEolMark ?? true),
	terminalZshOhMy: ({ terminalZshOhMy }) => Terminal.setTerminalZshOhMy(terminalZshOhMy ?? false),
	terminalZshP10k: ({ terminalZshP10k }) => Terminal.setTerminalZshP10k(terminalZshP10k ?? false),
	terminalZdotdir: ({ terminalZdotdir }) => Terminal.setTerminalZdotdir(terminalZdotdir ?? false),
} satisfies Partial<Record<SettingKey, RuntimeSettingEffect>>

const runtimeSettingEffects = {
	...terminalSettingEffects,
	language: ({ language }) => changeLanguage(language ?? "en"),
	mcpEnabled: ({ mcpEnabled }, provider) => {
		const enabled = mcpEnabled ?? true
		return provider.getMcpHub()?.handleMcpEnabledChange(enabled) ?? McpServerManager.handleMcpEnabledChange(enabled)
	},
	maxConcurrentTasks: ({ maxConcurrentTasks }, provider) =>
		provider.setMaxConcurrentTasks(maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS),
} satisfies Partial<Record<SettingKey, RuntimeSettingEffect>>

type RuntimeSettingKey = keyof typeof runtimeSettingEffects

function isRuntimeSetting(key: string): key is RuntimeSettingKey {
	return Object.hasOwn(runtimeSettingEffects, key)
}

export function applyStoredTerminalSettings(contextProxy: ContextProxy): void {
	for (const key of Object.keys(terminalSettingEffects) as (keyof typeof terminalSettingEffects)[]) {
		const stored = globalSettingsSchema.shape[key].safeParse(contextProxy.getCommittedGlobalState(key))
		terminalSettingEffects[key]({ [key]: stored.success ? stored.data : undefined })
	}
}

function followupTimeoutChanged(provider: AlphaProvider, settings: GlobalSettings): boolean {
	return (
		Object.hasOwn(settings, "followupAutoApproveTimeoutMs") &&
		settings.followupAutoApproveTimeoutMs !== provider.contextProxy.getValue("followupAutoApproveTimeoutMs")
	)
}

function revokeFollowupAutoApproval(provider: AlphaProvider): void {
	// Publish revocation before unrelated persistence can stall the save.
	for (const taskId of provider.getLiveTaskIds()) provider.getLiveTask(taskId)?.cancelAutoApprovalTimeout(true)
}

export async function applyConfigurationRuntimeSettings(
	provider: AlphaProvider,
	settings: AlphaCodeSettings,
	memoryTask?: Task | null,
) {
	const remaining = { ...settings }
	const writes: Promise<void>[] = []
	if (followupTimeoutChanged(provider, settings)) {
		revokeFollowupAutoApproval(provider)
		writes.push(
			provider.contextProxy.setValue("followupAutoApproveTimeoutMs", settings.followupAutoApproveTimeoutMs, true),
		)
		delete remaining.followupAutoApproveTimeoutMs
	}
	for (const key of Object.keys(settings)) {
		if (!isRuntimeSetting(key)) continue
		writes.push(
			provider.contextProxy
				.setValue(key, settings[key], true)
				.then(() => runtimeSettingEffects[key](settings, provider)),
		)
		delete remaining[key]
	}
	// Each persisted setting owns its effect, even if a different setting in the patch fails.
	writes.push(provider.setValues(remaining, memoryTask))
	const outcomes = await Promise.allSettled(writes)
	const failure = outcomes.find((outcome) => outcome.status === "rejected")
	if (failure?.status === "rejected") throw failure.reason
}

async function applySettings(
	provider: AlphaProvider,
	settings: AlphaCodeSettings,
	memoryTask: Task | null | undefined,
	assertCurrent: (key: SettingKey, value: unknown) => void = () => {},
	rollbackOnFailure = false,
	onApplied: (key: SettingKey) => void = () => {},
) {
	const timeoutChanged = followupTimeoutChanged(provider, settings)
	if (timeoutChanged) {
		assertCurrent("followupAutoApproveTimeoutMs", settings.followupAutoApproveTimeoutMs)
		revokeFollowupAutoApproval(provider)
		if (rollbackOnFailure)
			await provider.contextProxy.setValue(
				"followupAutoApproveTimeoutMs",
				settings.followupAutoApproveTimeoutMs,
				true,
			)
		else await provider.contextProxy.setValue("followupAutoApproveTimeoutMs", settings.followupAutoApproveTimeoutMs)
		onApplied("followupAutoApproveTimeoutMs")
	}
	for (const [key, original] of Object.entries(settings) as [SettingKey, GlobalSettings[SettingKey]][]) {
		if (RETIRED_SUBAGENT_SETTING_KEYS.includes(key) || (timeoutChanged && key === "followupAutoApproveTimeoutMs"))
			continue
		assertCurrent(key, original)
		let value = original
		if (
			key === "allowedCommands" ||
			key === "deniedCommands" ||
			key === "subagentDefaultModel" ||
			key === "subagentDefaultReasoningEffort"
		) {
			value = normalizeSetting(key, original) as GlobalSettings[SettingKey]
		} else if (key === "mcpEnabled") {
			value = original ?? true
		} else if (key === "maxConcurrentTasks") {
			value = original ?? DEFAULT_MAX_CONCURRENT_TASKS
		} else if (key === "experiments") {
			if (!original) continue
			value = {
				...(provider.contextProxy.getValue("experiments") ?? experimentDefault),
				...(original as GlobalSettings["experiments"]),
			}
		} else if (key === "customSupportPrompts" && !original) {
			continue
		}
		if (rollbackOnFailure || isRuntimeSetting(key)) await provider.contextProxy.setValue(key, value, true)
		else await provider.contextProxy.setValue(key, value)
		onApplied(key)
		if (isRuntimeSetting(key)) await runtimeSettingEffects[key]({ [key]: value }, provider)
	}
	if (Object.hasOwn(settings, "memorySettings")) await provider.refreshMemorySettings(memoryTask)
}

async function validateExpectedSettings(provider: AlphaProvider, patch: GlobalSettings, request: SettingsSaveRequest) {
	const before = provider.contextProxy.getValues()
	const projected = await provider.getState({ includeTaskHistory: false, includeScheduledTasks: false })
	const snapshot = provider.contextProxy.getValues()
	const conflicts: string[] = []
	for (const key of Object.keys(patch) as SettingKey[]) {
		const raw = snapshot[key]
		const current =
			key === "allowedCommands" || key === "deniedCommands"
				? (raw ?? [])
				: key in projected
					? projected[key as keyof typeof projected]
					: raw
		const desired = normalizeSetting(key, patch[key])
		const unchangedDuringProjection = isDeepStrictEqual(before[key], raw)
		if (
			(!unchangedDuringProjection ||
				!isDeepStrictEqual(
					normalizeSetting(key, current),
					normalizeSetting(key, request.expectedSettings[key]),
				)) &&
			!isDeepStrictEqual(normalizeSetting(key, current), desired)
		)
			conflicts.push(key)
	}
	const terminalInheritEnv = request.terminalInheritEnv
	if (terminalInheritEnv) {
		const current = vscode.workspace.getConfiguration().get<boolean>("terminal.integrated.inheritEnv", true)
		if (current !== terminalInheritEnv.expected && current !== terminalInheritEnv.value) {
			conflicts.push("terminalInheritEnv")
		}
	}
	if (conflicts.length) throw new SettingsConflictError(conflicts)
	return (key: SettingKey, value: unknown) => {
		const current = provider.contextProxy.getValue(key)
		// A task or another panel may commit while an earlier preference is awaiting storage.
		if (
			!isDeepStrictEqual(current, snapshot[key]) &&
			!isDeepStrictEqual(normalizeSetting(key, current), normalizeSetting(key, value))
		) {
			throw new SettingsConflictError([key])
		}
	}
}

export async function handleSettingsUpdate(provider: AlphaProvider, message: WebviewMessage, memoryTask?: Task | null) {
	const captureMemoryTask = (settings: GlobalSettings) =>
		Object.hasOwn(settings, "memorySettings") && memoryTask === undefined ? provider.getCurrentTask() : memoryTask
	if (message.settingsSave === undefined) {
		if (message.updatedSettings === undefined) return
		const patch = globalSettingsSchema.safeParse(normalizeLegacySettings(message.updatedSettings))
		if (!patch.success) {
			provider.log("[SettingsSave] invalid_legacy_settings")
			return
		}
		await applySettings(provider, patch.data, captureMemoryTask(patch.data))
		await provider.postStateToWebview()
		return
	}
	const rawRequestId: unknown = message.settingsSave?.requestId
	if (typeof rawRequestId !== "string" || rawRequestId.length === 0 || rawRequestId.length > 128) return
	let result: SettingsSaveResult
	const request = settingsSaveRequestSchema.safeParse(message.settingsSave)
	const patch = globalSettingsSchema
		.strict()
		.safeParse(message.updatedSettings && omitRetiredSettings(message.updatedSettings))
	if (!request.success || !patch.success) {
		result = { requestId: rawRequestId, status: "error", error: "invalid" }
	} else {
		const appliedKeys: SettingKey[] = []
		const capturedMemoryTask = captureMemoryTask(patch.data)
		let terminalInheritEnvApplied = false
		try {
			const assertCurrent = await validateExpectedSettings(provider, patch.data, request.data)
			await applySettings(provider, patch.data, capturedMemoryTask, assertCurrent, true, (key) =>
				appliedKeys.push(key),
			)
			if (request.data.terminalInheritEnv) {
				await vscode.workspace
					.getConfiguration()
					.update(
						"terminal.integrated.inheritEnv",
						request.data.terminalInheritEnv.value,
						vscode.ConfigurationTarget.Global,
					)
				terminalInheritEnvApplied = true
			}
			await provider.postStateToWebview()
			result = { requestId: rawRequestId, status: "success" }
		} catch (error) {
			result =
				error instanceof SettingsConflictError
					? { requestId: rawRequestId, status: "error", error: "conflict", conflictingKeys: error.keys }
					: { requestId: rawRequestId, status: "error", error: "saveFailed" }
			if (appliedKeys.length) result.appliedKeys = appliedKeys
			if (terminalInheritEnvApplied) result.terminalInheritEnvApplied = true
		}
	}
	if (result.status === "error") {
		try {
			await provider.postStateToWebview()
		} catch {
			// State publication cannot suppress the correlated failure or its committed portions.
		}
	}
	try {
		await provider.postMessageToWebview({ type: "settingsSaved", settingsSaveResult: result })
	} catch {
		provider.log("[SettingsSave] acknowledgement_failed")
	}
}
