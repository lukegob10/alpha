import { parseJSON } from "partial-json"

import {
	AGENT_CANONICAL_PATH_PATTERN,
	AGENT_TARGET_REFERENCE_PATTERN,
	AGENT_MESSAGE_MAX_CHARACTERS,
	browserToolNames,
	isSubagentForkTurns,
	type BrowserToolName,
	type ToolName,
	toolNames,
	type FileEntry,
	type SearchFilesQuery,
	discoverToolsParamsSchema,
	navigateCodeParamsSchema,
	toolSearchParamsSchema,
	subagentSpawnAgentArgsSchema,
	listProviderProfilesParamsSchema,
	threadToolParamsSchemas,
} from "@alpha-code/types"
import { customToolRegistry } from "@alpha-code/core"

import { isCommandArtifactRead, type ToolUse, type McpToolUse, type NativeToolArgs } from "../../shared/tools"
import { resolveToolAlias } from "../prompts/tools/filter-tools-for-mode"
import type {
	ApiStreamToolCallStartChunk,
	ApiStreamToolCallDeltaChunk,
	ApiStreamToolCallEndChunk,
} from "../../api/transform/stream"
import { MCP_TOOL_PREFIX, MCP_TOOL_SEPARATOR, parseMcpToolName, normalizeMcpToolName } from "../../utils/mcp-name"

/**
 * Helper type to extract properly typed native arguments for a given tool.
 * Returns the type from NativeToolArgs if the tool is defined there, otherwise never.
 */
type NativeArgsFor<TName extends ToolName> = TName extends keyof NativeToolArgs ? NativeToolArgs[TName] : never

/**
 * Parser for native tool calls (OpenAI-style function calling).
 * Converts native tool call format to ToolUse format for compatibility
 * with existing tool execution infrastructure.
 *
 * For tools with refactored parsers (e.g., read_file), this parser provides
 * typed arguments via nativeArgs. Tool-specific handlers should consume
 * nativeArgs directly rather than relying on synthesized legacy params.
 */
/**
 * Event types returned from raw chunk processing.
 */
export type ToolCallStreamEvent = ApiStreamToolCallStartChunk | ApiStreamToolCallDeltaChunk | ApiStreamToolCallEndChunk

/**
 * Parser for native tool calls (OpenAI-style function calling).
 * Converts native tool call format to ToolUse format for compatibility
 * with existing tool execution infrastructure.
 *
 * For tools with refactored parsers (e.g., read_file), this parser provides
 * typed arguments via nativeArgs. Tool-specific handlers should consume
 * nativeArgs directly rather than relying on synthesized legacy params.
 *
 * This class also handles raw tool call chunk processing, converting
 * provider-level raw chunks into start/delta/end events.
 */
export class NativeToolCallParser {
	private static isAttemptCompletionOutcome(value: unknown): value is "completed" | "blocked" | null | undefined {
		return value === undefined || value === null || value === "completed" || value === "blocked"
	}

	private static readonly defaultScope = "__default__"
	private static readonly vscodeBrowserToolNameSet = new Set<string>(browserToolNames)

	private static isVSCodeBrowserToolName(name: string): name is BrowserToolName {
		return this.vscodeBrowserToolNameSet.has(name)
	}

	private static isArgumentObject(value: unknown): value is Record<string, unknown> {
		return typeof value === "object" && value !== null && !Array.isArray(value)
	}

	private static projectDisplayParams(args: Record<string, unknown>): Record<string, string | undefined> {
		// Display projection is not a parameter-validation boundary. The tool's
		// nativeArgs/schema owns validation; a global name list drifts as tools evolve.
		// fromEntries also keeps untrusted __proto__ keys as ordinary own properties.
		return Object.fromEntries(
			Object.entries(args).map(([key, value]) => [
				key,
				typeof value === "string" ? value : JSON.stringify(value),
			]),
		)
	}

	private static isExecCommandArgs(value: unknown): value is NativeToolArgs["exec_command"] {
		if (
			!this.isArgumentObject(value) ||
			!this.hasOnlyKeys(value, [
				"cmd",
				"workdir",
				"tty",
				"shell",
				"login",
				"yield_time_ms",
				"max_output_tokens",
				"verification",
			])
		) {
			return false
		}
		return (
			typeof value.cmd === "string" &&
			(value.verification === undefined ||
				value.verification === null ||
				this.parseCommandVerificationScope(value.verification) !== undefined) &&
			(value.workdir === undefined || value.workdir === null || typeof value.workdir === "string") &&
			(value.tty === undefined || value.tty === null || typeof value.tty === "boolean") &&
			(value.shell === undefined || value.shell === null || typeof value.shell === "string") &&
			(value.login === undefined || value.login === null || typeof value.login === "boolean") &&
			(value.yield_time_ms === undefined ||
				value.yield_time_ms === null ||
				(typeof value.yield_time_ms === "number" && Number.isInteger(value.yield_time_ms))) &&
			(value.max_output_tokens === undefined ||
				value.max_output_tokens === null ||
				(typeof value.max_output_tokens === "number" && Number.isInteger(value.max_output_tokens)))
		)
	}

	private static isWriteStdinArgs(value: unknown): value is NativeToolArgs["write_stdin"] {
		if (!this.isArgumentObject(value)) return false
		if (isCommandArtifactRead(value)) return true
		// Strict-schema providers use null for inactive fields in either branch.
		// Artifact paths and ranges remain subject to the canonical reader's validation.
		if (
			!this.hasOnlyKeys(value, [
				"session_id",
				"chars",
				"yield_time_ms",
				"max_output_tokens",
				"artifact_id",
				"search",
				"offset",
				"limit",
			]) ||
			value.artifact_id != null ||
			value.search != null ||
			value.offset != null ||
			value.limit != null
		) {
			return false
		}
		return (
			typeof value.session_id === "number" &&
			Number.isSafeInteger(value.session_id) &&
			value.session_id >= 1 &&
			(value.chars == null || (typeof value.chars === "string" && value.chars.length <= 16_384)) &&
			(value.yield_time_ms == null ||
				(typeof value.yield_time_ms === "number" &&
					Number.isInteger(value.yield_time_ms) &&
					value.yield_time_ms >= 0 &&
					value.yield_time_ms <= 300_000)) &&
			(value.max_output_tokens == null ||
				(typeof value.max_output_tokens === "number" &&
					Number.isInteger(value.max_output_tokens) &&
					value.max_output_tokens >= 0 &&
					value.max_output_tokens <= 100_000))
		)
	}

	private static isUpdatePlanArgs(value: unknown): value is NativeToolArgs["update_plan"] {
		if (!this.isArgumentObject(value) || !this.hasOnlyKeys(value, ["explanation", "plan"])) return false
		if (value.explanation !== undefined && value.explanation !== null && typeof value.explanation !== "string") {
			return false
		}
		return (
			Array.isArray(value.plan) &&
			value.plan.every(
				(step: unknown) =>
					this.isArgumentObject(step) &&
					this.hasOnlyKeys(step, ["step", "status"]) &&
					typeof step.step === "string" &&
					(step.status === "pending" || step.status === "in_progress" || step.status === "completed"),
			)
		)
	}

	private static isRequestUserInputArgs(value: unknown): value is NativeToolArgs["request_user_input"] {
		if (!this.isArgumentObject(value) || !this.hasOnlyKeys(value, ["questions"])) return false
		return (
			Array.isArray(value.questions) &&
			value.questions.length >= 1 &&
			value.questions.length <= 3 &&
			value.questions.every((question: unknown) => {
				if (
					!this.isArgumentObject(question) ||
					!this.hasOnlyKeys(question, ["id", "header", "question", "options"]) ||
					typeof question.id !== "string" ||
					typeof question.header !== "string" ||
					typeof question.question !== "string" ||
					!Array.isArray(question.options) ||
					question.options.length < 2 ||
					question.options.length > 3
				) {
					return false
				}
				return question.options.every(
					(option: unknown) =>
						this.isArgumentObject(option) &&
						this.hasOnlyKeys(option, ["label", "description"]) &&
						typeof option.label === "string" &&
						typeof option.description === "string",
				)
			})
		)
	}

	private static isRequestUserInputAsyncArgs(value: unknown): value is NativeToolArgs["request_user_input_async"] {
		if (!this.isArgumentObject(value) || !this.hasOnlyKeys(value, ["questions"])) return false
		return (
			Array.isArray(value.questions) &&
			value.questions.length >= 1 &&
			value.questions.every((question: unknown) => {
				if (
					!this.isArgumentObject(question) ||
					!this.hasOnlyKeys(question, ["title", "options"]) ||
					typeof question.title !== "string" ||
					(question.options !== undefined &&
						(!Array.isArray(question.options) ||
							question.options.length < 1 ||
							!question.options.every((option: unknown) => typeof option === "string")))
				) {
					return false
				}
				return true
			})
		)
	}

	// Streaming state management for argument accumulation (keyed by scope + tool call id)
	// Note: name is string to accommodate dynamic MCP tools (mcp--serverName--toolName)
	private static streamingToolCalls = new Map<
		string,
		{
			id: string
			name: string
			argumentsAccumulator: string
		}
	>()

	// Raw chunk tracking state (keyed by scope + tool call id/index from API stream)
	private static rawChunkTracker = new Map<
		string,
		{
			id: string
			name: string
			hasStarted: boolean
			deltaBuffer: string[]
		}
	>()

	private static scopedKey(scope: string | undefined, id: string): string {
		return `${scope ?? this.defaultScope}:${id}`
	}

	private static rawChunkKey(scope: string | undefined, index: number): string {
		// Tool-call streams often send the id only on the start chunk; argument deltas
		// are correlated by the provider's stable per-message chunk index.
		return this.scopedKey(scope, `index:${index}`)
	}

	private static coerceOptionalBoolean(value: unknown): boolean | undefined {
		if (typeof value === "boolean") {
			return value
		}
		if (typeof value === "string") {
			const lower = value.trim().toLowerCase()
			if (lower === "true") {
				return true
			}
			if (lower === "false") {
				return false
			}
		}
		return undefined
	}

	private static isSearchFilesQuery(value: unknown): value is SearchFilesQuery {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return false
		const query = value as Record<string, unknown>
		return (
			typeof query.path === "string" &&
			typeof query.regex === "string" &&
			(query.file_pattern === undefined ||
				query.file_pattern === null ||
				typeof query.file_pattern === "string") &&
			(query.output_mode === undefined ||
				query.output_mode === null ||
				query.output_mode === "content" ||
				query.output_mode === "files" ||
				query.output_mode === "count") &&
			(query.literal === undefined || query.literal === null || typeof query.literal === "boolean")
		)
	}

	private static isBoundedNonEmptyStringArray(value: unknown, minItems: number, maxItems: number): value is string[] {
		return (
			Array.isArray(value) &&
			value.length >= minItems &&
			value.length <= maxItems &&
			value.every((item) => typeof item === "string" && item.length >= 1)
		)
	}

	private static hasOnlyKeys(value: Record<string, unknown>, allowedKeys: readonly string[]): boolean {
		const allowed = new Set(allowedKeys)
		return Object.keys(value).every((key) => allowed.has(key))
	}

	private static isNonEmptyString(value: unknown, maximum = AGENT_MESSAGE_MAX_CHARACTERS): value is string {
		return typeof value === "string" && value.trim().length > 0 && value.length <= maximum
	}

	private static isCanonicalAgentPath(value: unknown): value is string {
		return typeof value === "string" && new RegExp(AGENT_CANONICAL_PATH_PATTERN).test(value)
	}

	private static isAgentTarget(value: unknown): value is string {
		return typeof value === "string" && new RegExp(AGENT_TARGET_REFERENCE_PATTERN).test(value)
	}

	private static isCrossTaskId(value: unknown): value is string {
		return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value)
	}

	private static isCrossTaskWaitTimeout(value: unknown): value is number {
		return typeof value === "number" && Number.isInteger(value) && value >= 1_000 && value <= 300_000
	}

	private static isWaitTimeout(value: unknown): value is number {
		return typeof value === "number" && Number.isInteger(value) && value >= 10_000 && value <= 300_000
	}

	private static isSpawnAgentArgs(value: unknown): value is NativeToolArgs["spawn_agent"] {
		const parsed = subagentSpawnAgentArgsSchema.safeParse(value)
		if (!parsed.success) return false

		if ("objective" in parsed.data) {
			const legacyArgs = value as Record<string, unknown>
			return (
				typeof legacyArgs.task_name === "string" &&
				typeof legacyArgs.fork_turns === "string" &&
				legacyArgs.write_scope !== undefined &&
				legacyArgs.expected_output !== undefined
			)
		}

		return true
	}

	private static isDelegateTaskArgs(value: unknown): value is NativeToolArgs["delegate_task"] {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return false
		const args = value as Record<string, unknown>
		if (!this.hasOnlyKeys(args, ["tasks"]) || !Array.isArray(args.tasks)) return false
		if (args.tasks.length < 1 || args.tasks.length > 2) return false

		return args.tasks.every((value) => {
			if (typeof value !== "object" || value === null || Array.isArray(value)) return false
			const task = value as Record<string, unknown>
			if (
				!this.hasOnlyKeys(task, ["objective", "fork_turns", "agent_kind", "write_scope", "expected_output"]) ||
				typeof task.objective !== "string" ||
				task.objective.length < 1 ||
				!isSubagentForkTurns(task.fork_turns) ||
				(task.expected_output !== undefined &&
					task.expected_output !== null &&
					!this.isBoundedNonEmptyStringArray(task.expected_output, 0, 12))
			) {
				return false
			}

			if (task.agent_kind === "worker") {
				return this.isBoundedNonEmptyStringArray(task.write_scope, 1, 12)
			}

			return (
				(task.agent_kind === "explore" || task.agent_kind === "review") &&
				(task.write_scope === undefined ||
					task.write_scope === null ||
					this.isBoundedNonEmptyStringArray(task.write_scope, 1, 12))
			)
		})
	}

	/**
	 * Recover a common model formatting error where multiple argument objects for the
	 * same search_files call are emitted back-to-back instead of inside `queries`.
	 * This is intentionally scoped to search_files; arbitrary tools must not gain
	 * implicit multi-operation semantics.
	 */
	private static parseConcatenatedSearchQueries(raw: string): SearchFilesQuery[] | null {
		const queries: SearchFilesQuery[] = []
		let objectStart = -1
		let depth = 0
		let inString = false
		let escaped = false

		for (let index = 0; index < raw.length; index++) {
			const char = raw[index]

			if (objectStart === -1) {
				if (/\s/.test(char)) continue
				if (char !== "{") return null
				objectStart = index
				depth = 1
				continue
			}

			if (inString) {
				if (escaped) {
					escaped = false
				} else if (char === "\\") {
					escaped = true
				} else if (char === '"') {
					inString = false
				}
				continue
			}

			if (char === '"') {
				inString = true
			} else if (char === "{") {
				depth++
			} else if (char === "}") {
				depth--
				if (depth < 0) return null
				if (depth === 0) {
					let parsed: unknown
					try {
						parsed = JSON.parse(raw.slice(objectStart, index + 1))
					} catch {
						return null
					}
					if (!this.isSearchFilesQuery(parsed)) return null
					queries.push(parsed)
					objectStart = -1
				}
			}
		}

		return objectStart === -1 && !inString && queries.length > 1 && queries.length <= 8 ? queries : null
	}

	/**
	 * Process a raw tool call chunk from the API stream.
	 * Handles tracking, buffering, and emits start/delta/end events.
	 *
	 * This is the entry point for providers that emit tool_call_partial chunks.
	 * Returns an array of events to be processed by the consumer.
	 */
	public static processRawChunk(
		chunk: {
			index: number
			id?: string
			name?: string
			arguments?: string
		},
		scope?: string,
	): ToolCallStreamEvent[] {
		const events: ToolCallStreamEvent[] = []
		const { index, id, name, arguments: args } = chunk
		const key = this.rawChunkKey(scope, index)

		let tracked = this.rawChunkTracker.get(key)

		// Initialize new tool call tracking when we receive an id
		if (id && !tracked) {
			tracked = {
				id,
				name: name || "",
				hasStarted: false,
				deltaBuffer: [],
			}
			this.rawChunkTracker.set(key, tracked)
		}

		if (!tracked) {
			return events
		}

		// Update name if present in chunk and not yet set
		if (name) {
			tracked.name = name
		}

		// Emit start event when we have the name
		if (!tracked.hasStarted && tracked.name) {
			events.push({
				type: "tool_call_start",
				id: tracked.id,
				name: tracked.name,
			})
			tracked.hasStarted = true

			// Flush buffered deltas
			for (const bufferedDelta of tracked.deltaBuffer) {
				events.push({
					type: "tool_call_delta",
					id: tracked.id,
					delta: bufferedDelta,
				})
			}
			tracked.deltaBuffer = []
		}

		// Emit delta event for argument chunks
		if (args) {
			if (tracked.hasStarted) {
				events.push({
					type: "tool_call_delta",
					id: tracked.id,
					delta: args,
				})
			} else {
				tracked.deltaBuffer.push(args)
			}
		}

		return events
	}

	/**
	 * Finalize any remaining tool calls that weren't explicitly ended.
	 * Should be called at the end of stream processing.
	 */
	public static finalizeRawChunks(scope?: string): ToolCallStreamEvent[] {
		const events: ToolCallStreamEvent[] = []
		const prefix = `${scope ?? this.defaultScope}:`

		if (this.rawChunkTracker.size > 0) {
			for (const [key, tracked] of this.rawChunkTracker.entries()) {
				if (!key.startsWith(prefix)) {
					continue
				}
				if (tracked.hasStarted) {
					events.push({
						type: "tool_call_end",
						id: tracked.id,
					})
				}
				this.rawChunkTracker.delete(key)
			}
		}

		return events
	}

	/**
	 * Clear all raw chunk tracking state.
	 * Should be called when a new API request starts.
	 */
	public static clearRawChunkState(scope?: string): void {
		if (!scope) {
			this.rawChunkTracker.clear()
			return
		}

		const prefix = `${scope}:`
		for (const key of this.rawChunkTracker.keys()) {
			if (key.startsWith(prefix)) {
				this.rawChunkTracker.delete(key)
			}
		}
	}

	/**
	 * Start streaming a new tool call.
	 * Initializes tracking for incremental argument parsing.
	 * Accepts string to support both ToolName and dynamic MCP tools (mcp--serverName--toolName).
	 */
	public static startStreamingToolCall(id: string, name: string, scope?: string): void {
		this.streamingToolCalls.set(this.scopedKey(scope, id), {
			id,
			name,
			argumentsAccumulator: "",
		})
	}

	/**
	 * Clear all streaming tool call state.
	 * Should be called when a new API request starts to prevent memory leaks
	 * from interrupted streams.
	 */
	public static clearAllStreamingToolCalls(scope?: string): void {
		if (!scope) {
			this.streamingToolCalls.clear()
			return
		}

		const prefix = `${scope}:`
		for (const key of this.streamingToolCalls.keys()) {
			if (key.startsWith(prefix)) {
				this.streamingToolCalls.delete(key)
			}
		}
	}

	/**
	 * Check if there are any active streaming tool calls.
	 * Useful for debugging and testing.
	 */
	public static hasActiveStreamingToolCalls(scope?: string): boolean {
		if (!scope) {
			return this.streamingToolCalls.size > 0
		}

		const prefix = `${scope}:`
		return Array.from(this.streamingToolCalls.keys()).some((key) => key.startsWith(prefix))
	}

	/**
	 * Process a chunk of JSON arguments for a streaming tool call.
	 * Uses partial-json-parser to extract values from incomplete JSON immediately.
	 * Returns a partial ToolUse with currently parsed parameters.
	 */
	public static processStreamingChunk(id: string, chunk: string, scope?: string): ToolUse | null {
		const toolCall = this.streamingToolCalls.get(this.scopedKey(scope, id))
		if (!toolCall) {
			return null
		}

		// Accumulate the JSON string
		toolCall.argumentsAccumulator += chunk

		// For dynamic MCP tools, we don't return partial updates - wait for final
		const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR
		if (toolCall.name.startsWith(mcpPrefix)) {
			return null
		}

		// Parse whatever we can from the incomplete JSON!
		// partial-json-parser extracts partial values (strings, arrays, objects) immediately
		try {
			const partialArgs = parseJSON(toolCall.argumentsAccumulator)
			if (!this.isArgumentObject(partialArgs)) return null

			// Resolve tool alias to canonical name
			const resolvedName = resolveToolAlias(toolCall.name) as ToolName
			// Preserve original name if it differs from resolved (i.e., it was an alias)
			const originalName = toolCall.name !== resolvedName ? toolCall.name : undefined

			// Create partial ToolUse with extracted values
			return this.createPartialToolUse(
				toolCall.id,
				resolvedName,
				partialArgs,
				true, // partial
				originalName,
			)
		} catch {
			// Even partial-json-parser can fail on severely malformed JSON
			// Return null and wait for next chunk
			return null
		}
	}

	/**
	 * Finalize a streaming tool call.
	 * Parses the complete JSON and returns the final ToolUse or McpToolUse.
	 */
	public static finalizeStreamingToolCall(id: string, scope?: string): ToolUse | McpToolUse | null {
		const key = this.scopedKey(scope, id)
		const toolCall = this.streamingToolCalls.get(key)
		if (!toolCall) {
			return null
		}

		// Parse the complete accumulated JSON
		// Cast to any for the name since parseToolCall handles both ToolName and dynamic MCP tools
		const finalToolUse = this.parseToolCall({
			id: toolCall.id,
			name: toolCall.name as ToolName,
			arguments: toolCall.argumentsAccumulator,
		})

		// Clean up streaming state
		this.streamingToolCalls.delete(key)

		return finalToolUse
	}

	private static coerceOptionalNumber(value: unknown): number | undefined {
		if (typeof value === "number" && Number.isFinite(value)) {
			return value
		}
		if (typeof value === "string") {
			const n = Number(value)
			if (Number.isFinite(n)) {
				return n
			}
		}
		return undefined
	}

	private static parseCommandVerificationScope(value: unknown): { change_set_ids: string[] } | null | undefined {
		if (value === null) return null
		if (typeof value !== "object" || value === undefined) return undefined
		const ids = (value as { change_set_ids?: unknown }).change_set_ids
		if (!Array.isArray(ids) || ids.length === 0) return undefined
		const normalized = ids.map((id) => (typeof id === "string" ? id.trim() : ""))
		if (normalized.some((id) => id.length === 0)) return undefined
		return { change_set_ids: [...new Set(normalized)] }
	}

	/**
	 * Convert raw file entries from API (with line_ranges) to FileEntry objects
	 * (with lineRanges). Handles multiple formats for backward compatibility:
	 *
	 * New tuple format: { path: string, line_ranges: [[1, 50], [100, 150]] }
	 * Object format: { path: string, line_ranges: [{ start: 1, end: 50 }] }
	 * Legacy string format: { path: string, line_ranges: ["1-50"] }
	 *
	 * Returns: { path: string, lineRanges: [{ start: 1, end: 50 }] }
	 */
	private static convertFileEntries(files: unknown[]): FileEntry[] {
		return files.map((file: unknown) => {
			const f = file as Record<string, unknown>
			const entry: FileEntry = { ...f, path: f.path as string }
			if (f.line_ranges && Array.isArray(f.line_ranges)) {
				entry.lineRanges = (f.line_ranges as unknown[])
					.map((range: unknown) => {
						// Handle tuple format: [start, end]
						if (Array.isArray(range) && range.length >= 2) {
							return { start: Number(range[0]), end: Number(range[1]) }
						}
						// Handle object format: { start: number, end: number }
						if (typeof range === "object" && range !== null && "start" in range && "end" in range) {
							const r = range as { start: unknown; end: unknown }
							return { start: Number(r.start), end: Number(r.end) }
						}
						// Handle legacy string format: "1-50"
						if (typeof range === "string") {
							const match = range.match(/^(\d+)-(\d+)$/)
							if (match) {
								return { start: parseInt(match[1], 10), end: parseInt(match[2], 10) }
							}
						}
						return null
					})
					.filter((r): r is { start: number; end: number } => r !== null)
			}
			return entry
		})
	}

	/**
	 * Create a partial ToolUse from currently parsed arguments.
	 * Used during streaming to show progress.
	 * @param originalName - The original tool name as called by the model (if different from canonical name)
	 */
	private static createPartialToolUse(
		id: string,
		name: ToolName,
		partialArgs: Record<string, any>,
		partial: boolean,
		originalName?: string,
	): ToolUse | null {
		// Build stringified params for display/partial-progress UI.
		// NOTE: For streaming partial updates, we MUST populate params even for complex types
		// because tool.handlePartial() methods rely on params to show UI updates.
		const params = this.projectDisplayParams(partialArgs)

		// Build partial nativeArgs based on what we have so far
		// Browser tools are a transparent bridge to tools registered by VS Code. Keep
		// the streamed object intact so status rendering sees the same arguments that
		// will be passed to vscode.lm.invokeTool; VS Code remains the validation owner.
		let nativeArgs: any =
			this.isVSCodeBrowserToolName(name) && this.isArgumentObject(partialArgs) ? partialArgs : undefined

		switch (name) {
			case "read_file":
				// Check for legacy format first: { files: [...] }
				// Handle both array and stringified array (some models double-stringify)
				if (partialArgs.files !== undefined) {
					let filesArray: unknown[] | null = null

					if (Array.isArray(partialArgs.files)) {
						filesArray = partialArgs.files
					} else if (typeof partialArgs.files === "string") {
						// Handle double-stringified case: files is a string containing JSON array
						try {
							const parsed = JSON.parse(partialArgs.files)
							if (Array.isArray(parsed)) {
								filesArray = parsed
							}
						} catch {
							// Not valid JSON, ignore
						}
					}

					if (filesArray && filesArray.length > 0) {
						nativeArgs = {
							files: this.convertFileEntries(filesArray),
							_legacyFormat: true as const,
						}
					}
				}
				// New format: { path: "...", mode: "..." }
				if (!nativeArgs && partialArgs.path !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						mode: partialArgs.mode,
						offset: this.coerceOptionalNumber(partialArgs.offset),
						limit: this.coerceOptionalNumber(partialArgs.limit),
						indentation:
							partialArgs.indentation && typeof partialArgs.indentation === "object"
								? {
										anchor_line: this.coerceOptionalNumber(partialArgs.indentation.anchor_line),
										max_levels: this.coerceOptionalNumber(partialArgs.indentation.max_levels),
										max_lines: this.coerceOptionalNumber(partialArgs.indentation.max_lines),
										include_siblings: this.coerceOptionalBoolean(
											partialArgs.indentation.include_siblings,
										),
										include_header: this.coerceOptionalBoolean(
											partialArgs.indentation.include_header,
										),
									}
								: undefined,
					}
				}
				break

			case "view_image":
				if (typeof partialArgs.path === "string") {
					nativeArgs = { path: partialArgs.path }
				}
				break

			case "navigate_code": {
				const parsed = navigateCodeParamsSchema.safeParse(partialArgs)
				if (parsed.success) nativeArgs = parsed.data
				break
			}

			case "attempt_completion":
				if (partialArgs.result && this.isAttemptCompletionOutcome(partialArgs.outcome)) {
					nativeArgs = {
						result: partialArgs.result,
						...(partialArgs.outcome === "completed" || partialArgs.outcome === "blocked"
							? { outcome: partialArgs.outcome }
							: {}),
					}
				}
				break

			case "exec_command":
			case "shell":
			case "execute_command":
				if (name === "exec_command" && (originalName === undefined || originalName === "exec_command")) {
					if (this.isExecCommandArgs(partialArgs)) {
						nativeArgs = partialArgs
					}
				} else if (partialArgs.command) {
					nativeArgs = {
						command: partialArgs.command,
						shell: partialArgs.shell,
						login: partialArgs.login,
						cwd: partialArgs.cwd,
						timeout: partialArgs.timeout,
						verification: this.parseCommandVerificationScope(partialArgs.verification),
					}
				}
				break

			case "write_to_file":
				if (partialArgs.path || partialArgs.content) {
					nativeArgs = {
						path: partialArgs.path,
						content: partialArgs.content,
					}
				}
				break

			case "ask_followup_question":
				if (partialArgs.question !== undefined || partialArgs.follow_up !== undefined) {
					nativeArgs = {
						question: partialArgs.question,
						follow_up: Array.isArray(partialArgs.follow_up) ? partialArgs.follow_up : undefined,
					}
				}
				break

			case "apply_diff":
				if (partialArgs.path !== undefined || partialArgs.diff !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						diff: partialArgs.diff,
					}
				}
				break

			case "codebase_search":
				if (partialArgs.query !== undefined) {
					nativeArgs = {
						query: partialArgs.query,
						path: partialArgs.path,
					}
				}
				break

			case "generate_image":
				if (partialArgs.prompt !== undefined || partialArgs.path !== undefined) {
					nativeArgs = {
						prompt: partialArgs.prompt,
						path: partialArgs.path,
						image: partialArgs.image,
					}
				}
				break

			case "run_slash_command":
				if (partialArgs.command !== undefined) {
					nativeArgs = {
						command: partialArgs.command,
						args: partialArgs.args,
					}
				}
				break

			case "list_provider_profiles": {
				const parsed = listProviderProfilesParamsSchema.safeParse(partialArgs)
				if (parsed.success) nativeArgs = parsed.data
				break
			}
			case "skill":
				if (partialArgs.skill !== undefined || partialArgs.action === "list") {
					nativeArgs = {
						skill: partialArgs.skill,
						args: partialArgs.args,
						...(partialArgs.action === undefined ? {} : { action: partialArgs.action }),
						...(partialArgs.cursor === undefined ? {} : { cursor: partialArgs.cursor }),
					}
				}
				break

			case "search_files":
				if (Array.isArray(partialArgs.queries) && partialArgs.queries.length > 0) {
					nativeArgs = {
						queries: partialArgs.queries.filter((query: unknown) => this.isSearchFilesQuery(query)),
					}
				} else if (partialArgs.path !== undefined || partialArgs.regex !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						regex: partialArgs.regex,
						file_pattern: partialArgs.file_pattern,
						output_mode: partialArgs.output_mode,
						literal: partialArgs.literal,
					}
				}
				break

			case "update_plan":
				if (originalName !== "update_todo_list") {
					if (
						this.isArgumentObject(partialArgs) &&
						this.hasOnlyKeys(partialArgs, ["explanation", "plan"]) &&
						Array.isArray(partialArgs.plan)
					) {
						nativeArgs = partialArgs
					}
				} else if (partialArgs.todos !== undefined) {
					nativeArgs = {
						todos: partialArgs.todos,
						...(partialArgs.work_plan !== undefined ? { work_plan: partialArgs.work_plan } : {}),
					}
				}
				break

			case "write_stdin":
				if (this.isWriteStdinArgs(partialArgs)) {
					nativeArgs = partialArgs
				}
				break

			case "request_user_input":
				if (this.isArgumentObject(partialArgs) && Array.isArray(partialArgs.questions)) {
					nativeArgs = partialArgs
				}
				break

			case "request_user_input_async":
				if (this.isRequestUserInputAsyncArgs(partialArgs)) {
					nativeArgs = partialArgs
				}
				break

			case "manage_command":
				if (originalName === "read_command_output" || partialArgs.action === "read") {
					if (partialArgs.artifact_id !== undefined) {
						nativeArgs = {
							action: "read",
							artifact_id: partialArgs.artifact_id,
							search: partialArgs.search,
							offset: partialArgs.offset,
							limit: partialArgs.limit,
						}
					}
				} else {
					nativeArgs = partialArgs
				}
				break

			case "use_mcp_tool":
				if (partialArgs.server_name !== undefined || partialArgs.tool_name !== undefined) {
					nativeArgs = {
						server_name: partialArgs.server_name,
						tool_name: partialArgs.tool_name,
						arguments: partialArgs.arguments,
					}
				}
				break

			case "apply_patch":
				if (partialArgs.patch !== undefined) {
					nativeArgs = {
						patch: partialArgs.patch,
					}
				}
				break

			case "search_replace":
				if (
					partialArgs.file_path !== undefined ||
					partialArgs.old_string !== undefined ||
					partialArgs.new_string !== undefined
				) {
					nativeArgs = {
						file_path: partialArgs.file_path,
						old_string: partialArgs.old_string,
						new_string: partialArgs.new_string,
					}
				}
				break

			case "edit":
			case "search_and_replace":
				if (
					partialArgs.file_path !== undefined ||
					partialArgs.old_string !== undefined ||
					partialArgs.new_string !== undefined
				) {
					nativeArgs = {
						file_path: partialArgs.file_path,
						old_string: partialArgs.old_string,
						new_string: partialArgs.new_string,
						replace_all: this.coerceOptionalBoolean(partialArgs.replace_all),
					}
				}
				break

			case "edit_file":
				if (
					partialArgs.file_path !== undefined ||
					partialArgs.old_string !== undefined ||
					partialArgs.new_string !== undefined
				) {
					nativeArgs = {
						file_path: partialArgs.file_path,
						old_string: partialArgs.old_string,
						new_string: partialArgs.new_string,
						expected_replacements: partialArgs.expected_replacements,
					}
				}
				break

			case "list_files":
				if (partialArgs.path !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						recursive: this.coerceOptionalBoolean(partialArgs.recursive),
					}
				}
				break

			case "new_task":
				if (partialArgs.mode !== undefined || partialArgs.message !== undefined) {
					nativeArgs = {
						mode: partialArgs.mode,
						message: partialArgs.message,
						todos: partialArgs.todos,
					}
				}
				break

			case "list_threads":
			case "list_archived_threads":
			case "read_thread":
			case "wait_threads":
			case "create_thread":
			case "fork_thread":
			case "send_message_to_thread":
			case "set_thread_title":
			case "set_thread_archived": {
				const parsed = threadToolParamsSchemas[name].safeParse(partialArgs)
				if (parsed.success) nativeArgs = parsed.data
				break
			}

			case "create_task":
				if (
					this.hasOnlyKeys(partialArgs, ["objective", "workspace_mode"]) &&
					typeof partialArgs.objective === "string" &&
					partialArgs.objective.length >= 1 &&
					partialArgs.objective.length <= 12_000 &&
					(partialArgs.workspace_mode === "shared" || partialArgs.workspace_mode === "worktree")
				) {
					nativeArgs = {
						objective: partialArgs.objective,
						workspace_mode: partialArgs.workspace_mode,
					}
				}
				break

			case "read_diagnostic_evidence":
			case "list_tasks":
				if (this.hasOnlyKeys(partialArgs, [])) nativeArgs = {}
				break

			case "wait_task":
				if (
					this.hasOnlyKeys(partialArgs, ["task_id", "timeout_ms"]) &&
					this.isCrossTaskId(partialArgs.task_id) &&
					(partialArgs.timeout_ms === null || this.isCrossTaskWaitTimeout(partialArgs.timeout_ms))
				) {
					nativeArgs = {
						task_id: partialArgs.task_id,
						timeout_ms: partialArgs.timeout_ms === null ? undefined : partialArgs.timeout_ms,
					}
				}
				break

			case "send_task_message":
			case "steer_task":
				if (
					this.hasOnlyKeys(partialArgs, ["task_id", "message"]) &&
					this.isCrossTaskId(partialArgs.task_id) &&
					typeof partialArgs.message === "string" &&
					partialArgs.message.trim().length >= 1 &&
					partialArgs.message.length <= 12_000
				) {
					nativeArgs = {
						task_id: partialArgs.task_id,
						message: partialArgs.message,
					}
				}
				break

			case "stop_task":
				if (
					this.hasOnlyKeys(partialArgs, ["task_id", "reason"]) &&
					this.isCrossTaskId(partialArgs.task_id) &&
					(partialArgs.reason === null ||
						partialArgs.reason === undefined ||
						(typeof partialArgs.reason === "string" && partialArgs.reason.length <= 500))
				) {
					nativeArgs = {
						task_id: partialArgs.task_id,
						reason: partialArgs.reason === null ? undefined : partialArgs.reason,
					}
				}
				break

			case "spawn_agent":
				if (this.isSpawnAgentArgs(partialArgs)) {
					nativeArgs = partialArgs
				}
				break

			case "list_agents":
				if (
					this.hasOnlyKeys(partialArgs, ["path_prefix"]) &&
					(partialArgs.path_prefix === undefined ||
						partialArgs.path_prefix === null ||
						this.isCanonicalAgentPath(partialArgs.path_prefix))
				) {
					nativeArgs = {
						path_prefix: partialArgs.path_prefix === null ? undefined : partialArgs.path_prefix,
					}
				}
				break

			case "wait_agent":
				if (
					this.hasOnlyKeys(partialArgs, ["timeout_ms", "target", "until_terminal"]) &&
					(partialArgs.timeout_ms === undefined ||
						partialArgs.timeout_ms === null ||
						this.isWaitTimeout(partialArgs.timeout_ms)) &&
					(partialArgs.target === undefined ||
						partialArgs.target === null ||
						this.isAgentTarget(partialArgs.target)) &&
					(partialArgs.until_terminal === undefined ||
						partialArgs.until_terminal === null ||
						typeof partialArgs.until_terminal === "boolean")
				) {
					nativeArgs = {
						timeout_ms: partialArgs.timeout_ms === null ? undefined : partialArgs.timeout_ms,
						...(Object.hasOwn(partialArgs, "target")
							? { target: partialArgs.target === null ? undefined : partialArgs.target }
							: {}),
						...(Object.hasOwn(partialArgs, "until_terminal")
							? {
									until_terminal:
										partialArgs.until_terminal === null ? undefined : partialArgs.until_terminal,
								}
							: {}),
					}
				}
				break

			case "send_message":
			case "followup_task":
				if (this.hasOnlyKeys(partialArgs, ["target", "message"])) {
					nativeArgs = {
						target: partialArgs.target,
						message: partialArgs.message,
					}
				}
				break

			case "report_progress":
				if (this.hasOnlyKeys(partialArgs, ["message"])) {
					nativeArgs = { message: partialArgs.message }
				}
				break

			case "interrupt_agent":
			case "close_agent":
				if (this.hasOnlyKeys(partialArgs, ["target"])) {
					nativeArgs = { target: partialArgs.target }
				}
				break

			case "cancel_agent":
				if (this.hasOnlyKeys(partialArgs, ["target", "reason"])) {
					nativeArgs = {
						target: partialArgs.target,
						reason: partialArgs.reason === null ? undefined : partialArgs.reason,
					}
				}
				break

			case "delegate_task":
				if (this.isDelegateTaskArgs(partialArgs)) {
					nativeArgs = { tasks: partialArgs.tasks }
				}
				break

			default:
				break
		}

		const result: ToolUse = {
			type: "tool_use" as const,
			id,
			name,
			params,
			partial,
			nativeArgs,
		}

		// Preserve original name for API history when an alias was used
		if (originalName) {
			result.originalName = originalName
		}

		return result
	}

	/**
	 * Convert a native tool call chunk to a ToolUse object.
	 *
	 * @param toolCall - The native tool call from the API stream
	 * @returns A properly typed ToolUse object
	 */
	public static parseToolCall<TName extends ToolName>(toolCall: {
		id: string
		name: TName
		arguments: string
	}): ToolUse<TName> | McpToolUse | null {
		// Check if this is a dynamic MCP tool (mcp--serverName--toolName)
		// Also handle models that output underscores instead of hyphens (mcp__serverName__toolName)
		const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR

		if (typeof toolCall.name === "string") {
			// Normalize the tool name to handle models that output underscores instead of hyphens
			const normalizedName = normalizeMcpToolName(toolCall.name)
			if (normalizedName.startsWith(mcpPrefix)) {
				// Pass the original tool call but with normalized name for parsing
				return this.parseDynamicMcpTool({ ...toolCall, name: normalizedName })
			}
		}

		// Resolve tool alias to canonical name
		const resolvedName = resolveToolAlias(toolCall.name as string) as TName

		// Validate tool name (after alias resolution).
		if (!toolNames.includes(resolvedName as ToolName) && !customToolRegistry.has(resolvedName)) {
			console.error(`Invalid tool name: ${toolCall.name} (resolved: ${resolvedName})`)
			console.error(`Valid tool names:`, toolNames)
			return null
		}

		try {
			// Parse the arguments JSON string
			let parsedArguments: unknown
			try {
				parsedArguments = toolCall.arguments === "" ? {} : JSON.parse(toolCall.arguments)
			} catch (error) {
				const recoveredQueries =
					resolvedName === "search_files" ? this.parseConcatenatedSearchQueries(toolCall.arguments) : null
				if (!recoveredQueries) throw error
				parsedArguments = { queries: recoveredQueries }
			}
			// Match the canonical response accumulator's object-root contract. Arrays
			// and scalars otherwise satisfy zero-field checks and appear to be valid calls.
			if (!this.isArgumentObject(parsedArguments)) throw new Error("Tool arguments must be a JSON object")
			const args: Record<string, any> = parsedArguments

			// Build stringified params for display/logging.
			// Tool execution MUST use nativeArgs (typed) and does not support legacy fallbacks.
			const params = this.projectDisplayParams(args)

			// Build typed nativeArgs for tool execution.
			// Each case validates the minimum required parameters and constructs a properly typed
			// nativeArgs object. If validation fails, we treat the tool call as invalid and fail fast.
			// VS Code owns the browser-tool schemas and validates them again when the
			// extension calls vscode.lm.invokeTool. The native parser must preserve the
			// provider payload instead of dropping it merely because these tools are
			// implemented outside Alpha's per-tool validation switch.
			let nativeArgs: NativeArgsFor<TName> | undefined =
				this.isVSCodeBrowserToolName(resolvedName) && this.isArgumentObject(args)
					? (args as NativeArgsFor<TName>)
					: undefined

			switch (resolvedName) {
				case "read_file":
					// Check for legacy format first: { files: [...] }
					// Handle both array and stringified array (some models double-stringify)
					if (args.files !== undefined) {
						let filesArray: unknown[] | null = null

						if (Array.isArray(args.files)) {
							filesArray = args.files
						} else if (typeof args.files === "string") {
							// Handle double-stringified case: files is a string containing JSON array
							try {
								const parsed = JSON.parse(args.files)
								if (Array.isArray(parsed)) {
									filesArray = parsed
								}
							} catch {
								// Not valid JSON, ignore
							}
						}

						if (filesArray && filesArray.length > 0) {
							nativeArgs = {
								files: this.convertFileEntries(filesArray),
								mode: args.mode,
								offset: this.coerceOptionalNumber(args.offset),
								limit: this.coerceOptionalNumber(args.limit),
								indentation: args.indentation,
								continuation: args.continuation,
								_legacyFormat: true as const,
							} as NativeArgsFor<TName>
						}
					}
					// New format: { path: "...", mode: "..." }
					if (!nativeArgs && args.path !== undefined) {
						nativeArgs = {
							path: args.path,
							mode: args.mode,
							continuation: args.continuation,
							offset: this.coerceOptionalNumber(args.offset),
							limit: this.coerceOptionalNumber(args.limit),
							indentation:
								args.indentation && typeof args.indentation === "object"
									? {
											anchor_line: this.coerceOptionalNumber(args.indentation.anchor_line),
											max_levels: this.coerceOptionalNumber(args.indentation.max_levels),
											max_lines: this.coerceOptionalNumber(args.indentation.max_lines),
											include_siblings: this.coerceOptionalBoolean(
												args.indentation.include_siblings,
											),
											include_header: this.coerceOptionalBoolean(args.indentation.include_header),
										}
									: undefined,
						} as NativeArgsFor<TName>
					}
					break

				case "view_image":
					if (typeof args.path === "string" && args.path.trim()) {
						nativeArgs = { path: args.path } as NativeArgsFor<TName>
					}
					break

				case "navigate_code": {
					const parsed = navigateCodeParamsSchema.safeParse(args)
					if (parsed.success) nativeArgs = parsed.data as NativeArgsFor<TName>
					break
				}

				case "attempt_completion":
					if (args.result && this.isAttemptCompletionOutcome(args.outcome)) {
						nativeArgs = {
							result: args.result,
							...(args.outcome === "completed" || args.outcome === "blocked"
								? { outcome: args.outcome }
								: {}),
						} as NativeArgsFor<TName>
					}
					break

				case "exec_command":
				case "shell":
				case "execute_command":
					if (toolCall.name === "exec_command") {
						if (this.isExecCommandArgs(args)) {
							// Keep the provider's Codex-shaped fields intact for the registry adapter.
							nativeArgs = args as NativeArgsFor<TName>
						}
					} else if (args.command) {
						nativeArgs = {
							command: args.command,
							shell: args.shell,
							login: args.login,
							cwd: args.cwd,
							timeout: args.timeout,
							verification: this.parseCommandVerificationScope(args.verification),
						} as NativeArgsFor<TName>
					}
					break

				case "apply_diff":
					if (args.path !== undefined && args.diff !== undefined) {
						nativeArgs = {
							path: args.path,
							diff: args.diff,
						} as NativeArgsFor<TName>
					}
					break

				case "edit":
				case "search_and_replace": {
					const replaceAll = this.coerceOptionalBoolean(args.replace_all)
					if (
						typeof args.file_path === "string" &&
						typeof args.old_string === "string" &&
						typeof args.new_string === "string" &&
						(args.replace_all === undefined || replaceAll !== undefined)
					) {
						nativeArgs = {
							file_path: args.file_path,
							old_string: args.old_string,
							new_string: args.new_string,
							replace_all: replaceAll,
						} as NativeArgsFor<TName>
					}
					break
				}

				case "ask_followup_question":
					if (args.question !== undefined && args.follow_up !== undefined) {
						nativeArgs = {
							question: args.question,
							follow_up: args.follow_up,
						} as NativeArgsFor<TName>
					}
					break

				case "codebase_search":
					if (args.query !== undefined) {
						nativeArgs = {
							query: args.query,
							path: args.path,
						} as NativeArgsFor<TName>
					}
					break

				case "generate_image":
					if (args.prompt !== undefined && args.path !== undefined) {
						nativeArgs = {
							prompt: args.prompt,
							path: args.path,
							image: args.image,
						} as NativeArgsFor<TName>
					}
					break

				case "run_slash_command":
					if (args.command !== undefined) {
						nativeArgs = {
							command: args.command,
							args: args.args,
						} as NativeArgsFor<TName>
					}
					break

				case "list_provider_profiles": {
					const parsed = listProviderProfilesParamsSchema.safeParse(args)
					if (!parsed.success) throw new Error("Invalid saved provider profile query")
					nativeArgs = parsed.data as NativeArgsFor<TName>
					break
				}
				case "skill":
					if (args.skill !== undefined || args.action === "list") {
						nativeArgs = {
							skill: args.skill,
							args: args.args,
							...(args.action === undefined ? {} : { action: args.action }),
							...(args.cursor === undefined ? {} : { cursor: args.cursor }),
						} as NativeArgsFor<TName>
					}
					break

				case "search_files":
					if (
						Array.isArray(args.queries) &&
						args.queries.length >= 1 &&
						args.queries.length <= 8 &&
						args.queries.every((query: unknown) => this.isSearchFilesQuery(query))
					) {
						nativeArgs = { queries: args.queries } as NativeArgsFor<TName>
					} else if (this.isSearchFilesQuery(args)) {
						nativeArgs = {
							path: args.path,
							regex: args.regex,
							file_pattern: args.file_pattern,
							output_mode: args.output_mode,
							literal: args.literal,
						} as NativeArgsFor<TName>
					}
					break

				case "create_goal":
				case "get_goal":
				case "update_goal":
				case "memories_list":
				case "memories_read":
				case "memories_search":
				case "memories_add_ad_hoc_note":
					// Keep all fields for the goal handler's strict argument validation.
					if (this.isArgumentObject(args)) nativeArgs = args as NativeArgsFor<TName>
					break

				case "list_tickets":
				case "read_ticket":
				case "create_ticket":
				case "update_ticket":
				case "delete_ticket":
				case "delete_tickets":
					nativeArgs = args as NativeArgsFor<TName>
					break

				case "update_plan":
					if (toolCall.name !== "update_todo_list") {
						if (this.isUpdatePlanArgs(args)) {
							// The checklist handler also accepts the canonical native plan contract.
							nativeArgs = args as NativeArgsFor<TName>
						}
					} else if (args.todos !== undefined) {
						nativeArgs = {
							todos: args.todos,
							...(args.work_plan !== undefined ? { work_plan: args.work_plan } : {}),
						} as NativeArgsFor<TName>
					}
					break

				case "write_stdin":
					if (this.isWriteStdinArgs(args)) {
						nativeArgs = args as NativeArgsFor<TName>
					}
					break

				case "request_user_input":
					if (this.isRequestUserInputArgs(args)) {
						nativeArgs = args as NativeArgsFor<TName>
					}
					break

				case "request_user_input_async":
					if (this.isRequestUserInputAsyncArgs(args)) {
						nativeArgs = args as NativeArgsFor<TName>
					}
					break

				case "manage_command":
					if (toolCall.name === "read_command_output" || args.action === "read") {
						if (args.artifact_id !== undefined) {
							nativeArgs = {
								action: "read",
								artifact_id: args.artifact_id,
								search: args.search,
								offset: args.offset,
								limit: args.limit,
							} as NativeArgsFor<TName>
						}
					} else {
						nativeArgs = args as NativeArgsFor<TName>
					}
					break

				case "read_command_output":
					if (args.artifact_id !== undefined) {
						nativeArgs = {
							artifact_id: args.artifact_id,
							search: args.search,
							offset: args.offset,
							limit: args.limit,
						} as NativeArgsFor<TName>
					}
					break

				case "write_to_file":
					if (args.path !== undefined && args.content !== undefined) {
						nativeArgs = {
							path: args.path,
							content: args.content,
						} as NativeArgsFor<TName>
					}
					break

				case "use_mcp_tool":
					if (args.server_name !== undefined && args.tool_name !== undefined) {
						nativeArgs = {
							server_name: args.server_name,
							tool_name: args.tool_name,
							arguments: args.arguments,
						} as NativeArgsFor<TName>
					}
					break

				case "access_mcp_resource":
					if (args.server_name !== undefined && args.uri !== undefined) {
						nativeArgs = {
							server_name: args.server_name,
							uri: args.uri,
						} as NativeArgsFor<TName>
					}
					break

				case "list_mcp_resources":
				case "list_mcp_resource_templates":
					if (
						(args.server === undefined || typeof args.server === "string") &&
						(args.cursor === undefined || typeof args.cursor === "string")
					) {
						nativeArgs = { server: args.server, cursor: args.cursor } as NativeArgsFor<TName>
					}
					break

				case "read_mcp_resource":
					if (typeof args.server === "string" && typeof args.uri === "string") {
						nativeArgs = { server: args.server, uri: args.uri } as NativeArgsFor<TName>
					}
					break

				case "tool_search": {
					const parsed =
						toolCall.name === "discover_tools"
							? discoverToolsParamsSchema.safeParse(args)
							: toolSearchParamsSchema.safeParse(args)
					if (parsed.success) {
						nativeArgs = parsed.data as NativeArgsFor<TName>
					}
					break
				}

				case "apply_patch":
					if (args.patch !== undefined) {
						nativeArgs = {
							patch: args.patch,
						} as NativeArgsFor<TName>
					}
					break

				case "search_replace":
					if (
						args.file_path !== undefined &&
						args.old_string !== undefined &&
						args.new_string !== undefined
					) {
						nativeArgs = {
							file_path: args.file_path,
							old_string: args.old_string,
							new_string: args.new_string,
						} as NativeArgsFor<TName>
					}
					break

				case "edit_file":
					if (
						args.file_path !== undefined &&
						args.old_string !== undefined &&
						args.new_string !== undefined
					) {
						nativeArgs = {
							file_path: args.file_path,
							old_string: args.old_string,
							new_string: args.new_string,
							expected_replacements: args.expected_replacements,
						} as NativeArgsFor<TName>
					}
					break

				case "list_files":
					if (args.path !== undefined) {
						nativeArgs = {
							path: args.path,
							recursive: this.coerceOptionalBoolean(args.recursive),
						} as NativeArgsFor<TName>
					}
					break

				case "new_task":
					if (args.mode !== undefined && args.message !== undefined) {
						nativeArgs = {
							mode: args.mode,
							message: args.message,
							todos: args.todos,
						} as NativeArgsFor<TName>
					}
					break

				case "list_threads":
				case "list_archived_threads":
				case "read_thread":
				case "wait_threads":
				case "create_thread":
				case "fork_thread":
				case "send_message_to_thread":
				case "set_thread_title":
				case "set_thread_archived": {
					const parsed =
						threadToolParamsSchemas[resolvedName as keyof typeof threadToolParamsSchemas].safeParse(args)
					if (parsed.success) nativeArgs = parsed.data as NativeArgsFor<TName>
					break
				}

				case "create_task":
					if (
						this.hasOnlyKeys(args, ["objective", "workspace_mode"]) &&
						typeof args.objective === "string" &&
						args.objective.length >= 1 &&
						args.objective.length <= 12_000 &&
						(args.workspace_mode === "shared" || args.workspace_mode === "worktree")
					) {
						nativeArgs = {
							objective: args.objective,
							workspace_mode: args.workspace_mode,
						} as NativeArgsFor<TName>
					}
					break

				case "read_diagnostic_evidence":
					if (!this.hasOnlyKeys(args, [])) return null
					nativeArgs = {} as NativeArgsFor<TName>
					break
				case "list_tasks":
					if (this.hasOnlyKeys(args, [])) nativeArgs = {} as NativeArgsFor<TName>
					break

				case "wait_task":
					if (
						this.hasOnlyKeys(args, ["task_id", "timeout_ms"]) &&
						this.isCrossTaskId(args.task_id) &&
						(args.timeout_ms === null || this.isCrossTaskWaitTimeout(args.timeout_ms))
					) {
						nativeArgs = {
							task_id: args.task_id,
							timeout_ms: args.timeout_ms === null ? undefined : args.timeout_ms,
						} as NativeArgsFor<TName>
					}
					break

				case "send_task_message":
				case "steer_task":
					if (
						this.hasOnlyKeys(args, ["task_id", "message"]) &&
						this.isCrossTaskId(args.task_id) &&
						typeof args.message === "string" &&
						args.message.trim().length >= 1 &&
						args.message.length <= 12_000
					) {
						nativeArgs = { task_id: args.task_id, message: args.message } as NativeArgsFor<TName>
					}
					break

				case "stop_task":
					if (
						this.hasOnlyKeys(args, ["task_id", "reason"]) &&
						this.isCrossTaskId(args.task_id) &&
						(args.reason === null ||
							args.reason === undefined ||
							(typeof args.reason === "string" && args.reason.length <= 500))
					) {
						nativeArgs = {
							task_id: args.task_id,
							reason: args.reason === null ? undefined : args.reason,
						} as NativeArgsFor<TName>
					}
					break

				case "spawn_agent":
					if (this.isSpawnAgentArgs(args)) {
						nativeArgs = args as NativeArgsFor<TName>
					}
					break

				case "list_agents":
					if (
						this.hasOnlyKeys(args, ["path_prefix"]) &&
						(args.path_prefix === undefined ||
							args.path_prefix === null ||
							this.isCanonicalAgentPath(args.path_prefix))
					) {
						nativeArgs = {
							path_prefix: args.path_prefix === null ? undefined : args.path_prefix,
						} as NativeArgsFor<TName>
					}
					break

				case "wait_agent":
					if (
						this.hasOnlyKeys(args, ["timeout_ms", "target", "until_terminal"]) &&
						(args.timeout_ms === undefined ||
							args.timeout_ms === null ||
							this.isWaitTimeout(args.timeout_ms)) &&
						(args.target === undefined || args.target === null || this.isAgentTarget(args.target)) &&
						(args.until_terminal === undefined ||
							args.until_terminal === null ||
							typeof args.until_terminal === "boolean")
					) {
						nativeArgs = {
							timeout_ms: args.timeout_ms === null ? undefined : args.timeout_ms,
							...(Object.hasOwn(args, "target")
								? { target: args.target === null ? undefined : args.target }
								: {}),
							...(Object.hasOwn(args, "until_terminal")
								? {
										until_terminal: args.until_terminal === null ? undefined : args.until_terminal,
									}
								: {}),
						} as NativeArgsFor<TName>
					}
					break

				case "send_message":
				case "followup_task":
					if (
						this.hasOnlyKeys(args, ["target", "message"]) &&
						this.isAgentTarget(args.target) &&
						this.isNonEmptyString(args.message)
					) {
						nativeArgs = { target: args.target, message: args.message } as NativeArgsFor<TName>
					}
					break

				case "report_progress":
					if (this.hasOnlyKeys(args, ["message"]) && this.isNonEmptyString(args.message)) {
						nativeArgs = { message: args.message } as NativeArgsFor<TName>
					}
					break

				case "interrupt_agent":
				case "close_agent":
					if (this.hasOnlyKeys(args, ["target"]) && this.isAgentTarget(args.target)) {
						nativeArgs = { target: args.target } as NativeArgsFor<TName>
					}
					break

				case "cancel_agent":
					if (
						this.hasOnlyKeys(args, ["target", "reason"]) &&
						this.isAgentTarget(args.target) &&
						(args.reason === undefined || args.reason === null || this.isNonEmptyString(args.reason, 2_000))
					) {
						nativeArgs = {
							target: args.target,
							reason: args.reason === null ? undefined : args.reason,
						} as NativeArgsFor<TName>
					}
					break

				case "delegate_task":
					if (this.isDelegateTaskArgs(args)) {
						nativeArgs = { tasks: args.tasks } as NativeArgsFor<TName>
					}
					break

				default:
					if (customToolRegistry.has(resolvedName)) {
						nativeArgs = args as NativeArgsFor<TName>
					}

					break
			}

			// Native-only: core tools must always have typed nativeArgs.
			// If we couldn't construct it, the model produced an invalid tool call payload.
			if (!nativeArgs && !customToolRegistry.has(resolvedName)) {
				throw new Error(
					`[NativeToolCallParser] Invalid arguments for tool '${resolvedName}'. ` +
						`Native tool calls require a valid JSON payload matching the tool schema.`,
				)
			}

			const result: ToolUse<TName> = {
				type: "tool_use" as const,
				id: toolCall.id,
				name: resolvedName,
				params,
				partial: false, // Native tool calls are always complete when yielded
				nativeArgs,
			}

			// Preserve original name for API history when an alias was used
			if (toolCall.name !== resolvedName) {
				result.originalName = toolCall.name
			}

			return result
		} catch {
			// Parser errors can quote input fragments; arguments may contain private file contents or credentials.
			console.error(`Failed to parse arguments for tool '${resolvedName}' (call ${toolCall.id}).`)
			return null
		}
	}

	/**
	 * Parse dynamic MCP tools (named mcp--serverName--toolName).
	 * These are generated dynamically by getMcpServerTools() and are returned
	 * as McpToolUse objects that preserve the original tool name.
	 */
	public static parseDynamicMcpTool(toolCall: { id: string; name: string; arguments: string }): McpToolUse | null {
		try {
			// Parse the arguments - these are the actual tool arguments passed directly
			const args: unknown = JSON.parse(toolCall.arguments || "{}")
			if (!this.isArgumentObject(args)) throw new Error("MCP tool arguments must be a JSON object")

			// Normalize the tool name to handle models that output underscores instead of hyphens
			// e.g., mcp__serverName__toolName -> mcp--serverName--toolName
			const normalizedName = normalizeMcpToolName(toolCall.name)

			// Extract server_name and tool_name from the tool name itself
			// Format: mcp--serverName--toolName (using -- separator)
			const parsed = parseMcpToolName(normalizedName)
			if (!parsed) {
				console.error(`Invalid dynamic MCP tool name format: ${toolCall.name} (normalized: ${normalizedName})`)
				return null
			}

			const { serverName, toolName } = parsed

			const result: McpToolUse = {
				type: "mcp_tool_use" as const,
				id: toolCall.id,
				// Keep the original tool name (e.g., "mcp--serverName--toolName") for API history
				name: toolCall.name,
				serverName,
				toolName,
				arguments: args,
				partial: false,
			}

			return result
		} catch {
			console.error(`Failed to parse arguments for dynamic MCP tool '${toolCall.name}' (call ${toolCall.id}).`)
			return null
		}
	}
}
