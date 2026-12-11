import type { McpServer, ModelInfo, ModeConfig, CustomToolDefinition, ProviderSettingsEntry } from "@alpha-code/types"
import { parametersSchema as z } from "@alpha-code/types"
import { customToolRegistry } from "@alpha-code/core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const testState = vi.hoisted(() => ({
	browserToolNames: [] as string[],
	codeIndex: {
		isFeatureEnabled: false,
		isFeatureConfigured: false,
		isInitialized: false,
		isWorkspaceEnabled: true,
		isSearchReady: true,
	},
}))

vi.mock("../../../services/browser/VSCodeBrowserTools", () => ({
	getAvailableVSCodeBrowserToolNames: () => [...testState.browserToolNames],
}))

vi.mock("../../../services/code-index/manager", () => ({
	CodeIndexManager: {
		getInstance: () => ({
			isSearchAvailable: Object.values(testState.codeIndex).every(Boolean),
		}),
	},
}))

import type { ToolCallbacks } from "../../tools/BaseTool"
import type { TaskReadGrant, ToolDescriptor, ToolExecutionContext } from "../../tools/ToolRegistry"
import type { AlphaProvider } from "../../webview/AlphaProvider"
import type { Task } from "../Task"
import * as path from "path"
import { buildNativeToolsArrayWithRestrictions, type BuildToolsOptions } from "../build-tools"
import { TaskToolCatalogCache } from "../TaskToolCatalogCache"

function createServer(): McpServer {
	return {
		name: "calendar",
		config: "{}",
		status: "connected",
		source: "global",
		tools: [
			{
				name: "lookup",
				description: "Look up a calendar entry.",
				inputSchema: {
					type: "object",
					properties: { query: { type: "string" } },
					required: ["query"],
					additionalProperties: false,
				},
			},
			{
				name: "list",
				description: "List calendar entries.",
				inputSchema: { type: "object", additionalProperties: false },
			},
		],
	}
}

function createFixture() {
	const servers = [createServer()]
	const hub = {
		connections: [],
		getServers: () => servers,
	}
	const provider = {
		context: {},
		getMcpHub: () => hub,
	}
	const modelInfo: ModelInfo = {
		contextWindow: 128_000,
		supportsPromptCache: false,
		supportsImages: false,
	}
	const options: BuildToolsOptions = {
		provider: provider as unknown as AlphaProvider,
		cwd: "C:\\nor28-cache-fixture",
		mode: "code",
		customModes: undefined,
		experiments: {},
		apiConfiguration: { apiProvider: "vertex" },
		modelInfo,
		catalogCache: new TaskToolCatalogCache(),
	}
	return { servers, hub, options }
}

async function capture(options: BuildToolsOptions) {
	const result = await buildNativeToolsArrayWithRestrictions(options)
	expect(result.surface).toBeDefined()
	return result.surface!
}

function functionNames(surface: Awaited<ReturnType<typeof capture>>): string[] {
	return surface.schemas
		.filter(
			(schema): schema is Extract<(typeof surface.schemas)[number], { type: "function" }> =>
				schema.type === "function",
		)
		.map((schema) => schema.function.name)
}

function customMode(groups: ModeConfig["groups"]): ModeConfig {
	return {
		slug: "limited",
		name: "Limited",
		roleDefinition: "A limited fixture mode.",
		groups,
	}
}

async function invokeDescriptor(descriptor: ToolDescriptor, value: unknown = "fixture") {
	const result: unknown[] = []
	const callbacks = {
		askApproval: async () => true,
		handleError: vi.fn(),
		pushToolResult: (value: unknown) => {
			result.push(value)
		},
	} as ToolCallbacks
	const context = {
		task: { getTaskMode: async () => "code" } as unknown as Task,
		mode: "code",
		call: { id: "custom-call", nativeArgs: { value } },
		callbacks,
	} as unknown as ToolExecutionContext
	await descriptor.execute(context)
	return result
}

let initialCustomTools: CustomToolDefinition[]

beforeEach(() => {
	initialCustomTools = customToolRegistry.getAll()
	vi.spyOn(customToolRegistry, "loadFromDirectoriesIfStale").mockImplementation(async () => ({
		loaded: [],
		failed: [],
		catalog: customToolRegistry.getAll(),
	}))
	testState.browserToolNames = []
	testState.codeIndex = {
		isFeatureEnabled: false,
		isFeatureConfigured: false,
		isInitialized: false,
		isWorkspaceEnabled: true,
		isSearchReady: true,
	}
})

afterEach(() => {
	customToolRegistry.clear()
	for (const definition of initialCustomTools) customToolRegistry.register(definition)
	vi.restoreAllMocks()
})

describe("TaskToolCatalogCache effective input invalidation", () => {
	it("keeps discovery eager without embedding mutable saved profiles in cached tool definitions", async () => {
		const { options } = createFixture()
		const profiles: ProviderSettingsEntry[] = [
			{ id: "haiku", name: "Haiku 5.5", apiProvider: "vscode-lm", modelId: "claude-haiku-5.5" },
		]
		options.provider.getProviderProfileEntries = () => profiles
		const first = await capture(options)
		const firstSchemas = JSON.stringify(first.schemas)
		expect(firstSchemas).toContain("list_provider_profiles")
		expect(firstSchemas).not.toContain("Haiku 5.5")
		expect(await capture(options)).toBe(first)

		profiles[0] = { ...profiles[0], name: "Haiku Direct", apiProvider: "anthropic", modelId: "claude-haiku-5-5" }
		const changed = await capture(options)
		expect(changed).toBe(first)
		expect(JSON.stringify(changed.schemas)).not.toContain("Haiku Direct")
		expect(JSON.stringify(first.schemas)).toBe(firstSchemas)
		profiles[0] = { ...profiles[0], availability: "invalid" }
		expect(JSON.stringify((await capture(options)).schemas)).not.toContain("Haiku Direct")
	})

	it("reuses one capture for equivalent object keys and MCP tool order", async () => {
		const { servers, options } = createFixture()
		options.experiments = { preventFocusDisruption: false, customTools: false }
		const first = await capture(options)

		servers[0].tools!.reverse()
		const second = await capture({
			...options,
			experiments: { customTools: false, preventFocusDisruption: false },
		})

		expect(second).toBe(first)
		expect(second.digest).toBe(first.digest)
	})

	it("invalidates for auto approval and policy changes", async () => {
		const { options } = createFixture()
		const first = await capture(options)

		const autoApproved = await capture({ ...options, autoApprovalEnabled: true })
		expect(autoApproved).not.toBe(first)
		expect(autoApproved.policy.approval.autoApprovalEnabled).toBe(true)

		const policyLimited = await capture({
			...options,
			policy: {
				...first.policy,
				visibleTools: ["exec_command"],
				allowedTools: ["exec_command"],
			},
		})
		expect(policyLimited).not.toBe(autoApproved)
		expect(policyLimited.isCallable("exec_command")).toBe(true)
		expect(policyLimited.isCallable("read_file")).toBe(false)
		expect(functionNames(policyLimited)).toEqual(["exec_command"])
	})

	it("invalidates model image capability, surgical preferences, and excluded tools", async () => {
		const { options } = createFixture()
		const baseModel = options.modelInfo!
		const first = await capture(options)
		const firstViewImage = first.schemas.find(
			(schema) => schema.type === "function" && schema.function.name === "view_image",
		)

		const imageCapable = await capture({
			...options,
			modelInfo: { ...baseModel, supportsImages: true },
		})
		const imageViewImage = imageCapable.schemas.find(
			(schema) => schema.type === "function" && schema.function.name === "view_image",
		)
		expect(imageCapable).not.toBe(first)
		expect(firstViewImage).toBeUndefined()
		expect(imageViewImage).toBeDefined()
		expect(imageCapable.isCallable("view_image")).toBe(true)

		const editorMode = customMode(["edit"])
		const editorOptions = {
			...options,
			mode: editorMode.slug,
			customModes: [editorMode],
			modelIdentity: { provider: "vertex" },
		}
		const withoutPatch = await capture(editorOptions)
		const included = await capture({
			...editorOptions,
			modelInfo: { ...baseModel, includedTools: ["apply_patch"] },
		})
		expect(included).not.toBe(withoutPatch)
		expect(included.isCallable("apply_patch")).toBe(false)
		expect(withoutPatch.isCallable("apply_patch")).toBe(false)

		const excluded = await capture({
			...options,
			modelInfo: { ...baseModel, excludedTools: ["exec_command"] },
		})
		expect(excluded).not.toBe(first)
		expect(excluded.isCallable("exec_command")).toBe(false)
	})

	it("invalidates mode, retired-mode definitions, and child authority", async () => {
		const { options } = createFixture()
		const first = await capture(options)

		const plan = await capture({ ...options, mode: "architect" })
		expect(plan).not.toBe(first)
		expect(plan.isCallable("apply_patch")).toBe(false)

		const limited = customMode(["read"])
		const custom = await capture({ ...options, mode: limited.slug, customModes: [limited] })
		expect(custom).not.toBe(plan)
		// Non-primary saved modes restore to Plan. Plan exposes exec_command, with
		// its command allowlist enforced at dispatch rather than catalog filtering.
		expect(custom.isCallable("exec_command")).toBe(true)
		expect(custom.isCallable("read_file")).toBe(false)
		expect(custom.isCallable("apply_patch")).toBe(false)

		const changedMode = await capture({
			...options,
			mode: limited.slug,
			customModes: [{ ...limited, groups: ["command"] }],
		})
		expect(changedMode).not.toBe(custom)
		expect(changedMode.isCallable("exec_command")).toBe(true)

		const child = await capture({
			...options,
			taskKind: "subagent",
			allowedToolNames: ["exec_command"],
		})
		expect(child).not.toBe(changedMode)
		expect(child.allowedFunctionNames).toEqual(["exec_command"])
		expect(child.isCallable("exec_command")).toBe(true)
		expect(child.isCallable("apply_patch")).toBe(false)
	})

	it("invalidates browser and code index availability while reusing equivalent browser order", async () => {
		const { options } = createFixture()
		testState.browserToolNames = ["open_browser_page", "read_page"]
		const first = await capture(options)
		expect(first.isCallable("open_browser_page")).toBe(true)
		expect(first.isCallable("read_page")).toBe(true)
		expect(first.isCallable("codebase_search")).toBe(false)

		testState.browserToolNames = ["read_page", "open_browser_page"]
		const reordered = await capture(options)
		expect(reordered).toBe(first)

		testState.browserToolNames = ["open_browser_page", "read_page"]
		testState.codeIndex = {
			isFeatureEnabled: true,
			isFeatureConfigured: true,
			isInitialized: true,
			isWorkspaceEnabled: true,
			isSearchReady: true,
		}
		const available = await capture(options)
		expect(available).not.toBe(first)
		expect(available.isCallable("read_page")).toBe(true)
		expect(available.isCallable("codebase_search")).toBe(true)
		expect(available.isCallable("exec_command")).toBe(true)

		testState.browserToolNames = ["open_browser_page"]
		const browserRemoved = await capture(options)
		expect(browserRemoved).not.toBe(available)
		expect(browserRemoved.isCallable("read_page")).toBe(false)
	})

	it("offers shared browser page listing for browser work and drops it on an ordinary follow-up", async () => {
		const { options } = createFixture()
		options.apiConfiguration = { apiProvider: "vscode-lm" }
		testState.browserToolNames = ["open_browser_page", "read_page", "list_browser_pages"]

		const ordinaryQuestion = { ...options, userRequestText: "Does this work the same way on Linux?" }
		const initial = await capture(ordinaryQuestion)
		expect(initial.isCallable("open_browser_page")).toBe(true)
		expect(functionNames(initial)).not.toContain("list_browser_pages")
		expect(initial.isCallable("list_browser_pages")).toBe(false)

		for (const userRequestText of [
			"List my shared browser tabs.",
			"Inspect the website in the integrated browser.",
		]) {
			const browserWork = await capture({ ...options, userRequestText })
			expect(functionNames(browserWork)).toContain("list_browser_pages")
			expect(browserWork.isCallable("list_browser_pages")).toBe(true)
		}
		const followUp = await capture(ordinaryQuestion)
		expect(followUp.digest).toBe(initial.digest)
		expect(followUp.isCallable("list_browser_pages")).toBe(false)
	})

	it("retains a historical browser listing schema for replay without offering another call", async () => {
		const { options } = createFixture()
		testState.browserToolNames = ["list_browser_pages"]
		const result = await capture({
			...options,
			includeAllToolsWithRestrictions: true,
			userRequestText: "What did we decide?",
			discoveryHistory: [
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "prior-list", name: "list_browser_pages", input: {} }],
				},
			],
		})
		expect(functionNames(result)).toContain("list_browser_pages")
		expect(result.isCallable("list_browser_pages")).toBe(false)
	})

	it.each(["openai", "vertex", "vscode-lm"] as const)(
		"exposes configured hybrid search on Code and Plan for %s without hiding command inspection",
		async (apiProvider) => {
			const { options } = createFixture()
			Object.assign(testState.codeIndex, { isFeatureEnabled: true, isFeatureConfigured: true, isInitialized: true })
			for (const mode of ["code", "architect"]) {
				const surface = await capture({
					...options,
					mode,
					apiConfiguration: { apiProvider },
					includeAllToolsWithRestrictions: apiProvider === "vertex",
				})
				expect(surface.schemas).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ function: expect.objectContaining({ name: "codebase_search" }) }),
					]),
				)
				expect(surface.isCallable("codebase_search")).toBe(true)
				expect(surface.resolve("codebase_search")?.capabilities).toMatchObject({
					concurrency: "serial",
					sideEffects: "none",
					requiresApproval: true,
				})
				expect(surface.isCallable("exec_command")).toBe(true)
			}
		},
	)

	it.each(["isFeatureEnabled", "isFeatureConfigured", "isInitialized", "isWorkspaceEnabled", "isSearchReady"] as const)(
		"removes hybrid search when %s changes without mutating the captured step",
		async (flag) => {
			const { options } = createFixture()
			Object.assign(testState.codeIndex, { isFeatureEnabled: true, isFeatureConfigured: true, isInitialized: true })
			const ready = await capture(options)
			expect(ready.isCallable("codebase_search")).toBe(true)
			testState.codeIndex[flag] = false
			const unavailable = await capture(options)
			expect(unavailable).not.toBe(ready)
			expect(unavailable.isCallable("codebase_search")).toBe(false)
			expect(unavailable.isCallable("exec_command")).toBe(true)
			expect(ready.isCallable("codebase_search")).toBe(true)
		},
	)

	it.each(["disabled", "child-scope"] as const)(
		"retains hybrid-search policy restrictions in a provider superset (%s)",
		async (restriction) => {
			const { options } = createFixture()
			Object.assign(testState.codeIndex, { isFeatureEnabled: true, isFeatureConfigured: true, isInitialized: true })
			const surface = await capture({
				...options,
				includeAllToolsWithRestrictions: true,
				...(restriction === "disabled"
					? { disabledTools: ["codebase_search"] }
					: { taskKind: "subagent", allowedToolNames: ["exec_command"] }),
			})
			expect(surface.registry.getSchema("codebase_search")).toBeDefined()
			expect(surface.isCallable("codebase_search")).toBe(false)
			expect(surface.allowedFunctionNames).not.toContain("codebase_search")
			expect(surface.isCallable("exec_command")).toBe(true)
		},
	)

	it("replaces custom schemas and executables without mutating the old registry descriptor", async () => {
		const name = "fixture_custom_tool"
		const oldExecute = vi.fn(async () => "old-result")
		const newExecute = vi.fn(async () => "new-result")
		const oldDefinition: CustomToolDefinition = {
			name,
			description: "Old custom tool contract.",
			parameters: z.object({ value: z.string() }),
			execute: oldExecute,
		}
		customToolRegistry.register(oldDefinition)

		const { options } = createFixture()
		const customOptions = { ...options, experiments: { customTools: true } }
		const first = await capture(customOptions)
		expect(customToolRegistry.loadFromDirectoriesIfStale).toHaveBeenCalledWith(
			expect.arrayContaining([path.join(customOptions.cwd, ".alpha", "tools")]),
		)
		const oldDescriptor = first.resolve(name)
		expect(oldDescriptor).toBeDefined()
		expect(await invokeDescriptor(oldDescriptor!)).toEqual(["old-result"])

		const newDefinition: CustomToolDefinition = {
			name,
			description: "New custom tool contract.",
			parameters: z.object({ value: z.number() }),
			execute: newExecute,
		}
		customToolRegistry.register(newDefinition)
		const second = await capture(customOptions)
		const newDescriptor = second.resolve(name)

		expect(second).not.toBe(first)
		expect(newDescriptor).toBeDefined()
		expect(newDescriptor).not.toBe(oldDescriptor)
		expect(newDescriptor!.schema).not.toEqual(oldDescriptor!.schema)
		expect(await invokeDescriptor(newDescriptor!, 7)).toEqual(["new-result"])
		expect(await invokeDescriptor(oldDescriptor!)).toEqual(["old-result"])
		expect(oldExecute).toHaveBeenCalledTimes(2)
		expect(newExecute).toHaveBeenCalledOnce()
	})

	it("keeps the effective surface digest tied to schema and policy content", async () => {
		const { options } = createFixture()
		const first = await capture(options)
		const second = await capture({
			...options,
			disabledTools: ["write_to_file"],
		})
		expect(second).not.toBe(first)
		expect(second.digest).not.toBe(first.digest)
		expect(functionNames(second)).not.toContain("write_to_file")
	})
})

describe("TaskReadGrant cache identity", () => {
	function grant(overrides: Partial<TaskReadGrant> = {}): TaskReadGrant {
		return {
			enabled: true,
			workspaceRoot: "C:\\nor28-cache-fixture",
			showIgnoredFiles: false,
			...overrides,
		}
	}

	it.each([
		["enabled", grant({ enabled: false }), grant({ enabled: true })],
		[
			"workspaceRoot",
			grant({ workspaceRoot: "C:\\nor28-cache-fixture-a" }),
			grant({ workspaceRoot: "C:\\nor28-cache-fixture-b" }),
		],
		["showIgnoredFiles", grant({ showIgnoredFiles: false }), grant({ showIgnoredFiles: true })],
	] as const)(
		"invalidates the captured surface when read grant %s changes",
		async (_field, firstGrant, nextGrant) => {
			const { options } = createFixture()
			const first = await capture({ ...options, autoApprovalEnabled: true, readGrant: firstGrant })
			const next = await capture({ ...options, autoApprovalEnabled: true, readGrant: nextGrant })

			expect(next).not.toBe(first)
			expect(next.digest).not.toBe(first.digest)
			expect(first.readGrant).toEqual(firstGrant)
			expect(next.readGrant).toEqual(nextGrant)
		},
	)
})
