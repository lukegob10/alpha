import { realpath, stat } from "node:fs/promises"
import path from "node:path"

import {
	searchFilesParamsSchema,
	type AlphaSayTool,
	type SearchFilesParams,
	type SearchFilesQuery,
} from "@alpha-code/types"
import { t } from "../../i18n"
import { searchFiles } from "../../services/instant-grep"
import { RipgrepError } from "../../services/instant-grep/ripgrep"
import type { GrepHit, GrepResult } from "../../services/instant-grep/types"
import { executeWithRipgrepFallback, getBinPath } from "../../services/ripgrep"
import { formatResponse } from "../prompts/responses"
import type { Task } from "../task/Task"
import { BaseTool, truncateToolOutputText, type ToolCallbacks } from "./BaseTool"
import { createToolFailure } from "./ToolFailure"
import { getPathRelativeToRoot } from "./pathSafety"

interface SearchScope {
	query: SearchFilesQuery
	root: string
	relative: string
}

async function prepareScope(task: Task, workspace: string, query: SearchFilesQuery): Promise<SearchScope | undefined> {
	const requested = path.resolve(task.cwd, query.path)
	const relative = getPathRelativeToRoot(task.cwd, requested)
	if (relative === undefined || relative.split("/").some((part) => part.startsWith("."))) return
	const policy = task.alphaIgnoreController
	if (relative && (!policy?.validateDiscoveredPath(relative, true) || !policy.validateAccess(relative))) return
	const root = await realpath(requested).catch(() => undefined)
	// The opened workspace itself can be a junction. Nested aliases could
	// otherwise expose a tree under a different set of directory ignore rules.
	if (!root || getPathRelativeToRoot(workspace, root) !== relative) return
	if (!(await stat(root).catch(() => undefined))?.isDirectory()) return
	return { query, root, relative }
}

function reviewSearch({ relative, query }: SearchScope) {
	return {
		path: relative || ".",
		regex: query.regex,
		filePattern: query.file_pattern ?? undefined,
		outputMode: query.output_mode ?? "content",
		literal: query.literal ?? false,
		isOutsideWorkspace: false,
		content: "",
	}
}

async function verifyHits(task: Task, scope: SearchScope, hits: GrepHit[], signal?: AbortSignal) {
	const files = new Set(hits.map((hit) => hit.path))
	for (const file of files) {
		signal?.throwIfAborted()
		const absolute = path.resolve(scope.root, file)
		if (!file || getPathRelativeToRoot(scope.root, absolute) !== file) return false
		const target = await realpath(absolute).catch(() => undefined)
		if (target !== absolute || !task.alphaIgnoreController?.validateAccess(path.join(scope.relative, file))) {
			return false
		}
	}
	return true
}

function formatHits(scope: SearchScope, result: GrepResult, budget: number): string {
	const lines = result.hits.map((hit) => {
		const file = scope.relative ? `${scope.relative}/${hit.path}` : hit.path
		const name = /[\r\n\t]/.test(file) ? JSON.stringify(file) : file
		if (scope.query.output_mode === "files") return name
		if (scope.query.output_mode === "count") return `${name}:${hit.count}`
		return hit.context ? `${name}-${hit.line}- ${hit.text}` : `${name}:${hit.line}:${hit.column}: ${hit.text}`
	})
	if (!lines.length && !result.truncated) return t("tools:searchFiles.noMatches")
	const text = lines.join("\n")
	// Keep match coordinates ahead of neighboring context in small output windows.
	return text.length > budget ? lines.filter((_, index) => !result.hits[index].context).join("\n") : text
}

export class SearchFilesTool extends BaseTool<"search_files"> {
	readonly name = "search_files" as const

	async execute(params: SearchFilesParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { signal, pushToolResult, setResultMetadata } = callbacks
		signal?.throwIfAborted()
		const parsed = searchFilesParamsSchema.safeParse(params)
		if (!parsed.success) {
			setResultMetadata?.({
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
			pushToolResult(formatResponse.toolError(t("tools:searchFiles.invalidArguments")))
			return
		}

		const denied = () => {
			setResultMetadata?.({ status: "denied" })
			pushToolResult(formatResponse.toolDeniedWithFeedback(t("tools:searchFiles.denied")))
		}
		const policy = task.alphaIgnoreController
		if (!policy) return denied()
		await policy.waitForPolicy()
		const rules = policy.alphaIgnoreContent
		const policyUnchanged = () => task.alphaIgnoreController === policy && policy.alphaIgnoreContent === rules
		const workspace = await realpath(task.cwd)
		const queries = "queries" in parsed.data ? parsed.data.queries : [parsed.data]
		const scopes = await Promise.all(queries.map((query) => prepareScope(task, workspace, query)))
		const reviews = scopes.flatMap((scope) => (scope ? [reviewSearch(scope)] : []))
		signal?.throwIfAborted()
		if (!reviews.length) return denied()
		const review: AlphaSayTool = {
			tool: "searchFiles",
			...(queries.length === 1 ? reviews[0] : { batchSearches: reviews, isOutsideWorkspace: false }),
		}
		// The scheduler records the user's denial or cancellation, including feedback.
		const approved = await callbacks.askApproval("tool", JSON.stringify(review))
		signal?.throwIfAborted()
		if (!approved) return

		await policy.waitForPolicy()
		if (!policyUnchanged()) return denied()
		const binary = await getBinPath()
		signal?.throwIfAborted()
		if (!binary) {
			setResultMetadata?.({ status: "error" })
			pushToolResult(formatResponse.toolError(t("tools:searchFiles.unavailable")))
			return
		}
		const budget = Math.min(16_000, callbacks.getRemainingOutputChars?.() ?? Infinity)
		const batch = queries.length > 1 ? {} : undefined
		const runSearch = ({ root, relative, query }: SearchScope) => {
			const allow = (file: string) => {
				const candidate = getPathRelativeToRoot(root, file)
				return policyUnchanged() && !!candidate && policy.validateDiscoveredPath(path.join(relative, candidate))
			}
			return executeWithRipgrepFallback(
				binary,
				(binary) =>
					searchFiles({
						binary,
						root,
						batch,
						regex: query.regex,
						mode: query.output_mode ?? "content",
						literal: query.literal ?? false,
						glob: query.file_pattern ?? undefined,
						signal,
						canPopulate: policyUnchanged,
						allow: rules === undefined ? undefined : allow,
					}),
				getBinPath,
				signal,
			)
		}
		// Reserve space for each independent result, even when the first query is broad.
		const share = Math.max(0, Math.floor((budget + 1) / scopes.length) - 1)
		const sections: string[] = []
		let truncated = false
		let status: "success" | "error" | "denied" = "success"
		for (const [index, scope] of scopes.entries()) {
			signal?.throwIfAborted()
			if (!policyUnchanged()) return denied()
			const prefix = scopes.length > 1 ? `[${index + 1}] ` : ""
			let text: string
			let partial = false
			if (!scope || (await prepareScope(task, workspace, scope.query))?.root !== scope.root) {
				status = "denied"
				text = formatResponse.toolDeniedWithFeedback(t("tools:searchFiles.denied"))
			} else {
				try {
					const result = await runSearch(scope)
					if (!(await verifyHits(task, scope, result.hits, signal))) return denied()
					text = formatHits(scope, result, share - prefix.length)
					partial = result.truncated
				} catch (error) {
					signal?.throwIfAborted()
					if (status !== "denied") status = "error"
					text = formatResponse.toolError(
						error instanceof RipgrepError ? error.message : t("tools:searchFiles.failed"),
					)
				}
			}
			text = prefix + text
			if (partial || text.length > share) {
				truncated = true
				const suffix = `\n${t("tools:searchFiles.truncated")}`
				text =
					share > suffix.length
						? truncateToolOutputText(text, share - suffix.length) + suffix
						: truncateToolOutputText(text, share - 1) + "…"
			}
			sections.push(text)
		}
		await policy.waitForPolicy()
		signal?.throwIfAborted()
		if (!policyUnchanged()) return denied()
		setResultMetadata?.({ status, truncated })
		pushToolResult(truncateToolOutputText(sections.join("\n"), budget))
	}
}

export const searchFilesTool = new SearchFilesTool()
