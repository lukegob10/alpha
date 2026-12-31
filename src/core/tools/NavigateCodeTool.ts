import { realpath } from "node:fs/promises"
import path from "node:path"
import type * as vscode from "vscode"

import { navigateCodeParamsSchema, type AlphaSayTool, type NavigateCodeParams } from "@alpha-code/types"
import { t } from "../../i18n"
import { formatResponse } from "../prompts/responses"
import type { Task } from "../task/Task"
import { BaseTool, type ToolCallbacks } from "./BaseTool"
import { createToolFailure } from "./ToolFailure"
import { NavigationDocuments, type NavigationLocation } from "./helpers/navigationDocuments"
import type { NavigationMatches } from "./helpers/navigationProviders"
import { getPathRelativeToRoot } from "./pathSafety"
import { getTaskDisplayPath, getTaskReadablePath } from "./taskPathPresentation"

const MAX_LOCATIONS = 50
const NAVIGATION_TIMEOUT_MS = 30_000

/** Both the requested name and its real target must belong to this task's workspace. */
async function allowedFile(task: Task, realRoot: string, file: string): Promise<string | undefined> {
	const relative = getPathRelativeToRoot(task.cwd, file) ?? getPathRelativeToRoot(realRoot, file)
	if (!relative || !task.alphaIgnoreController?.validateAccess(relative)) return undefined
	const target = await realpath(file).catch(() => undefined)
	const realRelative = target && getPathRelativeToRoot(realRoot, target)
	return realRelative && (realRelative === relative || task.alphaIgnoreController.validateAccess(realRelative))
		? target
		: undefined
}

export class NavigateCodeTool extends BaseTool<"navigate_code"> {
	readonly name = "navigate_code" as const

	async execute(params: NavigateCodeParams, task: Task, callbacks: ToolCallbacks) {
		const { signal, pushToolResult } = callbacks
		signal?.throwIfAborted()
		const parsed = navigateCodeParamsSchema.safeParse(params)
		if (!parsed.success) {
			callbacks.setResultMetadata?.({
				status: "error",
				failure: createToolFailure({
					reason: "invalid_arguments",
					scopeKind: "operation",
					scopeIdentity: [this.name, params],
					effectsStarted: "no",
					outcome: "known",
					recovery: { kind: "repair" },
				}),
			})
			pushToolResult(formatResponse.toolError(t("tools:navigateCode.invalidArguments")))
			return
		}
		const request = parsed.data
		const { operation, path: requestedPath, preview } = request
		const file = path.resolve(task.cwd, requestedPath)
		const policy = task.alphaIgnoreController
		const denied = (reason?: string) => {
			signal?.throwIfAborted()
			callbacks.setResultMetadata?.({ status: "denied" })
			pushToolResult(reason ? formatResponse.toolDeniedWithFeedback(reason) : formatResponse.toolDenied())
		}
		const error = (reason: string, timedOut = false) => {
			signal?.throwIfAborted()
			callbacks.setResultMetadata?.({ status: "error", ...(timedOut ? { timedOut: true } : {}) })
			pushToolResult(formatResponse.toolError(reason))
		}
		const inaccessible = t("tools:navigateCode.inaccessible")
		if (!policy) return denied(inaccessible)
		await policy.waitForPolicy()
		const rules = policy.alphaIgnoreContent
		const root = await realpath(task.cwd)
		const validateSource = () =>
			operation === "workspace_symbols"
				? realpath(task.cwd).catch(() => undefined)
				: allowedFile(task, root, file)
		const source = await validateSource()
		signal?.throwIfAborted()
		if (!source) return denied(inaccessible)

		const review: AlphaSayTool = {
			tool: "readFile",
			path: getTaskReadablePath(task, requestedPath),
			content: getTaskDisplayPath(task, file),
			reason: [
				t(`tools:navigateCode.${operation}`),
				"query" in request ? request.query : undefined,
				preview ? t("tools:navigateCode.preview") : undefined,
			]
				.filter(Boolean)
				.join(" "),
			startLine: "line" in request ? request.line : undefined,
			isOutsideWorkspace: false,
		}
		const approved = await callbacks.askApproval("tool", JSON.stringify(review))
		signal?.throwIfAborted()
		if (!approved) return denied()

		const current = async () => {
			await policy.waitForPolicy()
			signal?.throwIfAborted()
			return (
				task.alphaIgnoreController === policy &&
				policy.alphaIgnoreContent === rules &&
				(await validateSource()) === source
			)
		}
		if (!(await current())) return denied(inaccessible)
		const files = new Map<string, string | undefined>()
		const allowed = async (uri: vscode.Uri) => {
			signal?.throwIfAborted()
			if (uri.scheme !== "file" || uri.query || uri.fragment || !path.isAbsolute(uri.fsPath)) return
			if (!files.has(uri.fsPath)) files.set(uri.fsPath, await allowedFile(task, root, uri.fsPath))
			return files.get(uri.fsPath)
		}
		const deadline = new AbortController()
		const workSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
		const documents = new NavigationDocuments(workSignal)
		const budget = Math.min(16_000, callbacks.getRemainingOutputChars?.() ?? Infinity)
		const locations: NavigationLocation[] = []
		const seen = new Set<string>()
		const published = new Set<string>()
		let length = JSON.stringify({ locations: [], truncated: false }).length
		let matches: NavigationMatches
		let truncated = false
		// VS Code command providers offer no cancellation token to callers.
		// Bound the whole lookup including follow-up previews, and drop late results.
		const timer = setTimeout(() => deadline.abort(), NAVIGATION_TIMEOUT_MS)
		try {
			const lookup = await documents.lookup(request, source, allowed)
			if (typeof lookup === "string") return error(t(`tools:navigateCode.${lookup}`))
			matches = lookup
			for (const { uri, start, name } of matches.items) {
				workSignal.throwIfAborted()
				const canonical = await allowed(uri)
				if (!canonical) continue
				if (
					!Number.isSafeInteger(start.line) ||
					start.line < 0 ||
					!Number.isSafeInteger(start.character) ||
					start.character < 0
				)
					continue
				const location: NavigationLocation = {
					path: getPathRelativeToRoot(root, canonical)!,
					line: start.line + 1,
					column: start.character + 1,
					...(name ? { name: name.slice(0, 128) } : {}),
				}
				const key = JSON.stringify(location)
				if (seen.has(key)) continue
				seen.add(key)
				if (locations.length >= MAX_LOCATIONS || length + key.length + 1 > budget) {
					truncated = true
					break
				}
				if (preview) {
					const result = await documents.addPreview(canonical, location, start)
					if (result === "stale") return error(t("tools:navigateCode.stale"))
					if (result === "omitted") truncated = true
				}
				length += JSON.stringify(location).length + 1
				if (length > budget) {
					truncated = true
					break
				}
				published.add(uri.fsPath)
				locations.push(location)
			}
			workSignal.throwIfAborted()
		} catch {
			// Host errors may include source text or paths outside this workspace.
			return deadline.signal.aborted
				? error(t("tools:navigateCode.timeout"), true)
				: error(t("tools:navigateCode.providerFailed"))
		} finally {
			clearTimeout(timer)
		}

		for (const target of published) {
			signal?.throwIfAborted()
			if ((await allowedFile(task, root, target)) !== files.get(target)) return denied(inaccessible)
		}
		if (!(await current())) return denied(inaccessible)
		signal?.throwIfAborted()
		if (!documents.isCurrent()) return error(t("tools:navigateCode.stale"))
		truncated ||= matches.truncated
		// Preserve existing location order for legacy definition/reference calls.
		// Group expanded previews by file while keeping provider rank within a file.
		if (preview) {
			const order = new Map<string, number>()
			for (const location of locations) if (!order.has(location.path)) order.set(location.path, order.size)
			locations.sort((a, b) => order.get(a.path)! - order.get(b.path)!)
		}
		const status = matches.unavailable ? "unavailable" : !locations.length && !truncated ? "empty" : undefined
		callbacks.setResultMetadata?.({ status: "success", truncated, outputFormat: "json" })
		pushToolResult(JSON.stringify({ locations, truncated, status }))
	}
}

export const navigateCodeTool = new NavigateCodeTool()
