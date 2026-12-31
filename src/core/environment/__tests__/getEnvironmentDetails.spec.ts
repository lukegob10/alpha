// npx vitest core/environment/__tests__/getEnvironmentDetails.spec.ts

import { EventEmitter } from "node:events"
import path from "path"

import pWaitFor from "p-wait-for"
import delay from "delay"
import type { Mock } from "vitest"
import * as vscode from "vscode"

import { getEnvironmentDetails, captureEnvironmentDetails } from "../getEnvironmentDetails"
import { EnvironmentContext } from "../EnvironmentContext"
import { isToolAllowedForMode } from "../../tools/validateToolUse"
import { getApiMetrics } from "../../../shared/getApiMetrics"
import { listFiles } from "../../../services/glob/list-files"
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry"
import { commandSessionRegistry } from "../../tools/CommandSessionRegistry"
import { Terminal } from "../../../integrations/terminal/Terminal"
import { ExecaTerminal } from "../../../integrations/terminal/ExecaTerminal"
import { ExecaTerminalProcess } from "../../../integrations/terminal/ExecaTerminalProcess"
import type { AlphaTerminalProcess } from "../../../integrations/terminal/types"
import { arePathsEqual } from "../../../utils/path"
import { FileContextTracker } from "../../context-tracking/FileContextTracker"
import { ApiHandler } from "../../../api/index"
import { AlphaProvider } from "../../webview/AlphaProvider"
import { AlphaIgnoreController } from "../../ignore/AlphaIgnoreController"
import { formatResponse } from "../../prompts/responses"
import { getGitStatus } from "../../../utils/git"
import { Task } from "../../task/Task"

vi.mock("vscode", () => ({
	TabInputText: class TabInputText {
		constructor(readonly uri: { fsPath: string }) {}
	},
	window: {
		tabGroups: { all: [], onDidChangeTabs: vi.fn() },
		visibleTextEditors: [],
	},
	env: {
		language: "en-US",
	},
	workspace: { workspaceFolders: [] },
}))

vi.mock("p-wait-for", () => ({
	default: vi.fn(),
}))

vi.mock("delay", () => ({
	default: vi.fn(),
}))

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

vi.mock("../../../shared/getApiMetrics")
vi.mock("../../../services/glob/list-files")
vi.mock("../../../integrations/terminal/TerminalRegistry")
vi.mock("../../../integrations/terminal/Terminal")
vi.mock("../../../utils/path")
vi.mock("../../../utils/git")
vi.mock("../../prompts/responses")
vi.mock("../../tools/validateToolUse")

function withSharedProcessOrigin<T extends { getCurrentWorkingDirectory(): string }>(terminal: T) {
	return Object.assign(terminal, {
		getProcessOrigin: () => ({ taskId: undefined, cwd: terminal.getCurrentWorkingDirectory() }),
	})
}

describe("getEnvironmentDetails", () => {
	const mockCwd = "/test/path"
	const mockTaskId = "test-task-id"

	type MockTerminal = {
		id: string
		busy?: boolean
		process?: unknown
		getLastCommand: Mock
		getProcessesWithOutput: Mock
		cleanCompletedProcessQueue?: Mock
		getCurrentWorkingDirectory: Mock
	}

	let mockAlphaTask: Partial<Task>
	let mockProvider: any
	let mockState: any

	beforeEach(() => {
		vi.clearAllMocks()
		;(vscode.window.visibleTextEditors as unknown as unknown[]).splice(0)
		;(vscode.window.tabGroups.all as unknown as unknown[]).splice(0)

		mockState = {
			terminalOutputLineLimit: 100,
			maxWorkspaceFiles: 50,
			maxOpenTabsContext: 10,
			mode: "code",
			customModes: [],
			experiments: {},
			customInstructions: "test instructions",
			language: "en",
			showAlphaIgnoredFiles: false,
		}

		mockProvider = {
			getState: vi.fn().mockResolvedValue(mockState),
		}

		mockAlphaTask = {
			cwd: mockCwd,
			taskId: mockTaskId,
			getTaskMode: vi.fn().mockResolvedValue("code"),
			didEditFile: false,
			fileContextTracker: {
				captureRecentlyModifiedFiles: vi.fn().mockReturnValue({ files: [], commit: vi.fn() }),
			} as unknown as FileContextTracker,
			alphaIgnoreController: {
				filterPaths: vi.fn((paths: string[]) => paths.join("\n")),
				cwd: mockCwd,
				ignoreInstance: {},
				disposables: [],
				alphaIgnoreContent: "",
				isPathIgnored: vi.fn(),
				getIgnoreContent: vi.fn(),
				updateIgnoreContent: vi.fn(),
				addToIgnore: vi.fn(),
				removeFromIgnore: vi.fn(),
				dispose: vi.fn(),
			} as unknown as AlphaIgnoreController,
			alphaMessages: [],
			api: {
				getModel: vi.fn().mockReturnValue({ id: "test-model", info: { contextWindow: 100000 } }),
				createMessage: vi.fn(),
				countTokens: vi.fn(),
			} as unknown as ApiHandler,
			providerRef: {
				deref: vi.fn().mockReturnValue(mockProvider),
				[Symbol.toStringTag]: "WeakRef",
			} as unknown as WeakRef<AlphaProvider>,
		}

		// Mock other dependencies.
		;(getApiMetrics as Mock).mockReturnValue({ contextTokens: 50000, totalCost: 0.25 })
		;(isToolAllowedForMode as Mock).mockReturnValue(true)
		;(listFiles as Mock).mockResolvedValue([["file1.ts", "file2.ts"], false])
		;(formatResponse.formatFilesList as Mock).mockReturnValue("file1.ts\nfile2.ts")
		;(arePathsEqual as Mock).mockReturnValue(false)
		;(Terminal.compressTerminalOutput as Mock).mockImplementation((output: string) => output)
		;(TerminalRegistry.getTerminals as Mock).mockReturnValue([])
		;(TerminalRegistry.getUnretrievedOutput as Mock).mockReturnValue("")
		;(getGitStatus as Mock).mockResolvedValue("## main")
		vi.mocked(pWaitFor).mockResolvedValue(undefined)
		vi.mocked(delay).mockResolvedValue(undefined)
	})

	it("should return basic environment details", async () => {
		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("<environment_details>")
		expect(result).toContain("</environment_details>")
		// Visible Files and Open Tabs headers only appear when there's content
		expect(result).toContain("# Current Time")
		expect(result).not.toContain("# Git Status") // Git status is disabled by default (maxGitStatusFiles = 0)
		expect(result).toContain("# Current Cost")
		expect(result).toContain("# Current Mode")
		expect(result).toContain("<model>test-model</model>")

		expect(mockProvider.getState).toHaveBeenCalled()

		expect(result).toContain("<name>Code</name>")

		expect(getApiMetrics).toHaveBeenCalledWith(mockAlphaTask.alphaMessages)
	})

	it("reuses the request state snapshot instead of re-reading provider state", async () => {
		const result = await getEnvironmentDetails(mockAlphaTask as Task, false, mockState)

		expect(result).toContain("<name>Code</name>")
		expect(mockProvider.getState).not.toHaveBeenCalled()
	})

	it("reports configured request pacing as performance data rather than an API error", async () => {
		mockAlphaTask.getRequestPacingMetrics = vi.fn().mockReturnValue({
			configuredIntervalSeconds: 10,
			waitCount: 3,
			totalWaitMs: 30_000,
			scope: "provider_profile",
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("# Configured Request Pacing")
		expect(result).toContain("Provider-profile interval: 10s")
		expect(result).toContain("had waited 3 times for 30s total")
		expect(result).toContain("configured pacing waits, not provider errors")
	})

	it("omits configured request pacing when the provider-profile interval is zero", async () => {
		mockAlphaTask.getRequestPacingMetrics = vi.fn().mockReturnValue({
			configuredIntervalSeconds: 0,
			waitCount: 0,
			totalWaitMs: 0,
			scope: "provider_profile",
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).not.toContain("# Configured Request Pacing")
		expect(result).not.toContain("Provider-profile interval:")
	})

	it("includes an initial file snapshot without retired tool guidance", async () => {
		const result = await getEnvironmentDetails(mockAlphaTask as Task, true)
		expect(result).toContain("# Current Workspace Directory")
		expect(result).toContain("# Workspace Files (initial snapshot)\nfile1.ts\nfile2.ts")
		expect(result).not.toMatch(/\b(?:list_files|read_file|search_files)\b/)
		expect(result.indexOf("# Workspace Files")).toBeGreaterThan(result.indexOf("# Terminals"))

		expect(listFiles).toHaveBeenCalledWith(mockCwd, true, 50, undefined)

		expect(formatResponse.formatFilesList).toHaveBeenCalledWith(
			mockCwd,
			["file1.ts", "file2.ts"],
			false,
			mockAlphaTask.alphaIgnoreController,
			false,
		)
	})

	it("should keep sub-agent environment context compact", async () => {
		;(mockAlphaTask as { taskKind?: "primary" | "subagent" }).taskKind = "subagent"
		mockAlphaTask.getTaskMode = vi.fn().mockResolvedValue("code")

		const result = await getEnvironmentDetails(mockAlphaTask as Task, true)

		expect(result).toContain("# Sub-agent Context")
		expect(result).toContain("# Current Workspace Directory\n.")
		expect(result).toContain("adapting discovery to named and unnamed targets")
		expect(result).toContain("Tool results may be bounded, missing, or truncated")
		expect(result).toContain("do not infer absence from incomplete output")
		expect(result).not.toContain("Paths explicitly named by the objective are already located")
		expect(result).not.toContain("only for unnamed or unresolved candidates")
		expect(result).not.toContain(mockCwd)
		expect(result).not.toContain("# Current Cost")
		expect(result).not.toContain("# Current Time")
		expect(listFiles).not.toHaveBeenCalled()
	})

	it("includes task-local pacing observations in compact sub-agent context", async () => {
		;(mockAlphaTask as { taskKind?: "primary" | "subagent" }).taskKind = "subagent"
		mockAlphaTask.getTaskMode = vi.fn().mockResolvedValue("code")
		mockAlphaTask.getRequestPacingMetrics = vi.fn().mockReturnValue({
			configuredIntervalSeconds: 10,
			waitCount: 2,
			totalWaitMs: 20_000,
			scope: "provider_profile",
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("# Configured Request Pacing")
		expect(result).toContain("had waited 2 times for 20s total")
	})

	it("does not re-list unchanged workspace facts after committing a baseline", async () => {
		const context = new EnvironmentContext()
		const first = await captureEnvironmentDetails(mockAlphaTask as Task, true, mockState, { context })
		first.commit()
		vi.mocked(listFiles).mockClear()
		vi.mocked(formatResponse.formatFilesList).mockClear()
		const next = await captureEnvironmentDetails(mockAlphaTask as Task, false, mockState, { context })
		expect(next.details).toBe("")
		next.release()
		expect(listFiles).not.toHaveBeenCalled()
		expect(formatResponse.formatFilesList).not.toHaveBeenCalled()
	})
	it("restores the working record after compaction without repeating it on unchanged steps", async () => {
		const context = new EnvironmentContext()
		mockAlphaTask.getWorkContext = vi.fn(
			async () => "Preserve source inputs; loaded workflow skill; behavior: passed",
		)
		const first = await captureEnvironmentDetails(mockAlphaTask as Task, false, mockState, { context })
		expect(first.details).toContain("Preserve source inputs")
		first.commit()
		const unchanged = await captureEnvironmentDetails(mockAlphaTask as Task, false, mockState, { context })
		expect(unchanged.details).not.toContain("Preserve source inputs")
		unchanged.commit()
		context.reset()
		const compacted = await captureEnvironmentDetails(mockAlphaTask as Task, false, mockState, { context })
		expect(compacted.details).toContain("Preserve source inputs")
		compacted.release()
	})

	it("omits Desktop contents without retired tool guidance", async () => {
		;(arePathsEqual as Mock).mockReturnValue(true)
		const result = await getEnvironmentDetails(mockAlphaTask as Task, true)
		expect(result).toContain("Desktop files not shown automatically")
		expect(result).not.toMatch(/\b(?:list_files|read_file|search_files)\b/)
		expect(listFiles).not.toHaveBeenCalled()
	})

	it("omits disabled workspace contents without retired tool guidance", async () => {
		mockProvider.getState.mockResolvedValue({
			...mockState,
			maxWorkspaceFiles: 0,
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task, true)

		expect(listFiles).not.toHaveBeenCalled()
		expect(result).toContain("Workspace files context disabled")
		expect(result).not.toMatch(/\b(?:list_files|read_file|search_files)\b/)
		expect(formatResponse.formatFilesList).not.toHaveBeenCalled()
	})

	it("should include recently modified files if any", async () => {
		;(mockAlphaTask.fileContextTracker!.captureRecentlyModifiedFiles as Mock).mockReturnValue({
			files: ["modified1.ts", "modified2.ts"],
			commit: vi.fn(),
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("# Recently Modified Files")
		expect(result).toContain("modified1.ts")
		expect(result).toContain("modified2.ts")
	})

	it.each(["artifact-123", "..artifact-123"])(
		"excludes extension-private sub-agent paths under %s from every parent environment surface",
		async (artifactId) => {
			const storagePath = path.join(mockCwd, ".alpha-storage")
			const privateWorktree = path.join(storagePath, "subagent-worktrees", artifactId, "docs", "secret.md")
			const privateChangeSet = path.join(storagePath, "subagent-change-sets", artifactId, "0-after")
			const publicFile = path.join(mockCwd, "src", "app.ts")
			mockProvider.context = { globalStorageUri: { fsPath: storagePath } }
			;(vscode.window.visibleTextEditors as unknown as Array<{ document: { uri: { fsPath: string } } }>).push(
				{ document: { uri: { fsPath: publicFile } } },
				{ document: { uri: { fsPath: privateWorktree } } },
			)
			;(vscode.window.tabGroups.all as unknown as Array<{ tabs: Array<{ input: unknown }> }>).push({
				tabs: [
					{ input: new (vscode.TabInputText as any)({ fsPath: publicFile }) },
					{ input: new (vscode.TabInputText as any)({ fsPath: privateChangeSet }) },
				],
			})
			;(mockAlphaTask.fileContextTracker!.captureRecentlyModifiedFiles as Mock).mockReturnValue({
				files: [privateChangeSet, "src/recent.ts"],
				commit: vi.fn(),
			})

			const privateActiveTerminal = {
				id: "private-active",
				getCurrentWorkingDirectory: vi.fn().mockReturnValue(path.dirname(privateWorktree)),
				getLastCommand: vi.fn().mockReturnValue("SECRET_COMMAND_SHOULD_NOT_APPEAR"),
				getProcessesWithOutput: vi.fn().mockReturnValue([]),
			} as MockTerminal
			const privateInactiveTerminal = {
				id: "private-inactive",
				getCurrentWorkingDirectory: vi.fn().mockReturnValue(path.dirname(privateChangeSet)),
				getLastCommand: vi.fn(),
				getProcessesWithOutput: vi.fn().mockReturnValue([
					{
						command: "SECRET_COMMAND_SHOULD_NOT_APPEAR",
						hasUnretrievedOutput: vi.fn(() => true),
						captureUnretrievedOutput: vi.fn(() => ({
							output: "secret output",
							commit: vi.fn(),
							release: vi.fn(),
						})),
					},
				]),
				cleanCompletedProcessQueue: vi.fn(),
			} as MockTerminal
			;(TerminalRegistry.getTerminals as Mock).mockImplementation((active: boolean) =>
				[active ? privateActiveTerminal : privateInactiveTerminal].map(withSharedProcessOrigin),
			)

			const result = await getEnvironmentDetails(mockAlphaTask as Task)

			expect(result).toContain("src/app.ts")
			expect(result).toContain("src/recent.ts")
			expect(result).not.toContain("artifact-123")
			expect(result).not.toContain("subagent-worktrees")
			expect(result).not.toContain("subagent-change-sets")
			expect(result).not.toContain("SECRET_COMMAND_SHOULD_NOT_APPEAR")
			expect(privateInactiveTerminal.cleanCompletedProcessQueue).not.toHaveBeenCalled()
		},
	)

	it("keeps paths in similarly named siblings of private storage visible", async () => {
		const storagePath = path.join(mockCwd, ".alpha-storage")
		mockProvider.context = { globalStorageUri: { fsPath: storagePath } }
		const publicFile = path.join(storagePath, "subagent-worktrees-public", "src", "app.ts")
		;(vscode.window.visibleTextEditors as unknown as Array<{ document: { uri: { fsPath: string } } }>).push({
			document: { uri: { fsPath: publicFile } },
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("subagent-worktrees-public/src/app.ts")
	})

	it("should include active terminal information", async () => {
		const mockActiveTerminal = {
			id: "terminal-1",
			busy: true,
			process: {
				command: "npm test",
				hasUnretrievedOutput: () => true,
				captureUnretrievedOutput: () => ({ output: "Test output", commit: vi.fn(), release: vi.fn() }),
			},
			getLastCommand: vi.fn().mockReturnValue("npm test"),
			getProcessesWithOutput: vi.fn().mockReturnValue([]),
			getCurrentWorkingDirectory: vi.fn().mockReturnValue("/test/path/src"),
		} as MockTerminal

		;(TerminalRegistry.getTerminals as Mock).mockReturnValue([withSharedProcessOrigin(mockActiveTerminal)])
		;(TerminalRegistry.getUnretrievedOutput as Mock).mockReturnValue("Test output")

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("# Terminals")
		expect(result).toContain("Terminal terminal-1 (Active)")
		expect(result).toContain("Working Directory: `/test/path/src`")
		expect(result).toContain("Original command: `npm test`")
		expect(result).toContain("Test output")

		mockAlphaTask.didEditFile = true
		await getEnvironmentDetails(mockAlphaTask as Task)
		expect(vi.mocked(delay)).not.toHaveBeenCalled()

		expect(vi.mocked(pWaitFor)).not.toHaveBeenCalled()
	})

	it("should include inactive terminals with output", async () => {
		const mockProcess = {
			command: "npm build",
			captureUnretrievedOutput: vi
				.fn()
				.mockReturnValue({ output: "Build output", commit: vi.fn(), release: vi.fn() }),
			hasUnretrievedOutput: () => true,
		}

		const mockInactiveTerminal = {
			id: "terminal-2",
			getLastCommand: vi.fn().mockReturnValue("npm build"),
			getProcessesWithOutput: vi.fn().mockReturnValue([mockProcess]),
			cleanCompletedProcessQueue: vi.fn(),
			getCurrentWorkingDirectory: vi.fn().mockReturnValue("/test/path/build"),
		} as MockTerminal

		;(TerminalRegistry.getTerminals as Mock).mockImplementation((active: boolean) =>
			active ? [] : [withSharedProcessOrigin(mockInactiveTerminal)],
		)

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("# Terminal terminal-2 New Output")
		expect(result).toContain("Terminal terminal-2 (Inactive)")
		expect(result).toContain("Working Directory: `/test/path/build`")
		expect(result).toContain("Command: `npm build`")
		expect(result).toContain("Build output")

		expect(mockInactiveTerminal.cleanCompletedProcessQueue).not.toHaveBeenCalled()
	})

	it("should include working directory for terminals", async () => {
		const mockActiveTerminal = {
			id: "terminal-1",
			busy: true,
			getLastCommand: vi.fn().mockReturnValue("cd /some/path && npm start"),
			getProcessesWithOutput: vi.fn().mockReturnValue([]),
			getCurrentWorkingDirectory: vi.fn().mockReturnValue("/some/path"),
		} as MockTerminal

		const mockProcess = {
			command: "npm test",
			captureUnretrievedOutput: vi
				.fn()
				.mockReturnValue({ output: "Test completed", commit: vi.fn(), release: vi.fn() }),
			hasUnretrievedOutput: () => true,
		}

		const mockInactiveTerminal = {
			id: "terminal-2",
			getLastCommand: vi.fn().mockReturnValue("npm test"),
			getProcessesWithOutput: vi.fn().mockReturnValue([mockProcess]),
			cleanCompletedProcessQueue: vi.fn(),
			getCurrentWorkingDirectory: vi.fn().mockReturnValue("/another/path"),
		} as MockTerminal

		;(TerminalRegistry.getTerminals as Mock).mockImplementation((active: boolean) =>
			[active ? mockActiveTerminal : mockInactiveTerminal].map(withSharedProcessOrigin),
		)
		;(TerminalRegistry.getUnretrievedOutput as Mock).mockReturnValue("Server started")

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		// Check active terminal working directory
		expect(result).toContain("Terminal terminal-1 (Active)")
		expect(result).toContain("Working Directory: `/some/path`")
		expect(result).toContain("Original command: `cd /some/path && npm start`")

		// Check inactive terminal working directory
		expect(result).toContain("Terminal terminal-2 (Inactive)")
		expect(result).toContain("Working Directory: `/another/path`")

		// Verify the methods were called
		expect(mockActiveTerminal.getCurrentWorkingDirectory).toHaveBeenCalled()
		expect(mockInactiveTerminal.getCurrentWorkingDirectory).toHaveBeenCalled()
	})

	it("should handle missing provider or state", async () => {
		// Mock provider to return null.
		mockAlphaTask.providerRef!.deref = vi.fn().mockReturnValue(null)

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		// Verify the function still returns a result.
		expect(result).toContain("<environment_details>")
		expect(result).toContain("</environment_details>")

		// Mock provider to return null state.
		mockAlphaTask.providerRef!.deref = vi.fn().mockReturnValue({
			getState: vi.fn().mockResolvedValue(null),
		})

		const result2 = await getEnvironmentDetails(mockAlphaTask as Task)

		// Verify the function still returns a result.
		expect(result2).toContain("<environment_details>")
		expect(result2).toContain("</environment_details>")
	})

	it("should handle errors gracefully", async () => {
		vi.mocked(pWaitFor).mockRejectedValue(new Error("Test error"))

		const mockErrorTerminal = {
			id: "terminal-1",
			getLastCommand: vi.fn().mockReturnValue("npm test"),
			getProcessesWithOutput: vi.fn().mockReturnValue([]),
			getCurrentWorkingDirectory: vi.fn().mockReturnValue("/test/path"),
		} as MockTerminal

		;(TerminalRegistry.getTerminals as Mock).mockReturnValue([mockErrorTerminal])
		;(mockAlphaTask.fileContextTracker!.captureRecentlyModifiedFiles as Mock).mockReturnValue({
			files: [],
			commit: vi.fn(),
		})

		await expect(getEnvironmentDetails(mockAlphaTask as Task)).resolves.not.toThrow()
	})
	it.each([undefined, []])("omits planning reminders when there is no checklist", async (todoList) => {
		const result = await getEnvironmentDetails({ ...mockAlphaTask, todoList } as Task)
		expect(result).not.toContain("# Reminders")
		expect(result).not.toContain("update_todo_list")
	})

	it("retracts a cleared checklist from incremental context without asking to recreate it", async () => {
		const context = new EnvironmentContext()
		const alphaTask = {
			...mockAlphaTask,
			todoList: [{ id: "1", content: "Check behavior", status: "pending" }],
		} as Task
		const first = await captureEnvironmentDetails(alphaTask, false, mockState, { context })
		expect(first.details).toContain("Check behavior")
		first.commit()
		alphaTask.todoList = []
		const cleared = await captureEnvironmentDetails(alphaTask, false, mockState, { context })
		expect(cleared.details).toContain("# Reminders\n(none; previous value no longer applies)")
		expect(cleared.details).not.toContain("update_todo_list")
		cleared.commit()
		const next = await captureEnvironmentDetails(alphaTask, false, mockState, { context })
		expect(next.details).not.toContain("# Reminders")
	})

	it("should include REMINDERS section when todoListEnabled is true", async () => {
		mockProvider.getState.mockResolvedValue({
			...mockState,
			apiConfiguration: { todoListEnabled: true },
		})
		const alphaTask = { ...mockAlphaTask, todoList: [{ content: "test", status: "pending" }] }
		const result = await getEnvironmentDetails(alphaTask as Task)
		expect(result).toContain("REMINDERS")
	})

	it("should NOT include REMINDERS section when todoListEnabled is false", async () => {
		mockProvider.getState.mockResolvedValue({
			...mockState,
			apiConfiguration: { todoListEnabled: false },
		})
		const alphaTask = { ...mockAlphaTask, todoList: [{ content: "test", status: "pending" }] }
		const result = await getEnvironmentDetails(alphaTask as Task)
		expect(result).not.toContain("REMINDERS")
	})

	it("should include REMINDERS section when todoListEnabled is undefined", async () => {
		mockProvider.getState.mockResolvedValue({
			...mockState,
			apiConfiguration: {},
		})
		const alphaTask = { ...mockAlphaTask, todoList: [{ content: "test", status: "pending" }] }
		const result = await getEnvironmentDetails(alphaTask as Task)
		expect(result).toContain("REMINDERS")
	})
	it("should include git status when maxGitStatusFiles > 0", async () => {
		;(getGitStatus as Mock).mockResolvedValue("## main\nM  file1.ts")
		mockProvider.getState.mockResolvedValue({
			...mockState,
			maxGitStatusFiles: 10,
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).toContain("# Git Status")
		expect(result).toContain("## main")
		expect(getGitStatus).toHaveBeenCalledWith(mockCwd, 10, undefined)
	})

	it("should NOT include git status when maxGitStatusFiles is 0", async () => {
		mockProvider.getState.mockResolvedValue({
			...mockState,
			maxGitStatusFiles: 0,
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).not.toContain("# Git Status")
		expect(getGitStatus).not.toHaveBeenCalled()
	})

	it("should NOT include git status when maxGitStatusFiles is undefined (defaults to 0)", async () => {
		mockProvider.getState.mockResolvedValue({
			...mockState,
			maxGitStatusFiles: undefined,
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).not.toContain("# Git Status")
		expect(getGitStatus).not.toHaveBeenCalled()
	})

	it("should handle git status returning null gracefully when enabled", async () => {
		;(getGitStatus as Mock).mockResolvedValue(null)
		mockProvider.getState.mockResolvedValue({
			...mockState,
			maxGitStatusFiles: 10,
		})

		const result = await getEnvironmentDetails(mockAlphaTask as Task)

		expect(result).not.toContain("# Git Status")
		expect(getGitStatus).toHaveBeenCalledWith(mockCwd, 10, undefined)
	})

	it("should pass maxFiles parameter to getGitStatus", async () => {
		;(getGitStatus as Mock).mockResolvedValue("## main")
		mockProvider.getState.mockResolvedValue({
			...mockState,
			maxGitStatusFiles: 5,
		})

		await getEnvironmentDetails(mockAlphaTask as Task)

		expect(getGitStatus).toHaveBeenCalledWith(mockCwd, 5, undefined)
	})

	it("uses the owning task mode even while another task is foreground", async () => {
		mockState.mode = "architect"
		const result = await getEnvironmentDetails(mockAlphaTask as Task, true, mockState)
		expect(result).toContain("<slug>code</slug>")
		expect(result).not.toContain("<slug>architect</slug>")
	})

	it("emits editor removals, setting removals, mode changes and a full baseline for changed roots", async () => {
		const context = new EnvironmentContext()
		const editors = vscode.window.visibleTextEditors as unknown as Array<{ document: { uri: { fsPath: string } } }>
		editors.push({ document: { uri: { fsPath: path.join(mockCwd, "active.ts") } } })
		;(await captureEnvironmentDetails(mockAlphaTask as Task, true, mockState, { context })).commit()
		editors.splice(0)
		mockState.includeCurrentCost = false
		vi.mocked(mockAlphaTask.getTaskMode!).mockResolvedValue("architect")
		const changed = await captureEnvironmentDetails(mockAlphaTask as Task, false, mockState, { context })
		expect(changed.details).toContain("Environment Changes")
		expect(changed.details).toContain("# VSCode Visible Files\n(none)")
		expect(changed.details).toContain("# Current Cost\n(none; previous value no longer applies)")
		expect(changed.details).toContain("<slug>architect</slug>")
		expect(changed.details).not.toContain("Workspace Files")
		changed.commit()
		const movedTask = { ...mockAlphaTask, cwd: "/different/workspace" } as Task
		const reset = await captureEnvironmentDetails(movedTask, false, mockState, { context })
		expect(reset.details).toContain("Environment Snapshot")
		expect(reset.details).toContain("Workspace Files")
		reset.release()
	})

	it("defers only filtered supplemental facts, changing snapshots only on commit", async () => {
		const context = new EnvironmentContext()
		const task = { ...mockAlphaTask, taskKind: "primary", instanceId: "owner" } as Task
		const options = { context, deferAdditionalContext: true }
		mockProvider.getParentVerificationContext = vi.fn().mockResolvedValue("Check still failing")
		mockProvider.context = { globalStorageUri: { fsPath: path.join(mockCwd, ".storage") } }
		const editors = vscode.window.visibleTextEditors as unknown as Array<{ document: { uri: { fsPath: string } } }>
		for (const file of ["src/a.ts", "hidden.ts", ".storage/subagent-worktrees/private/b.ts", "../outside.ts"]) {
			editors.push({ document: { uri: { fsPath: path.join(mockCwd, file) } } })
		}
		const groups = vscode.window.tabGroups.all as unknown as Array<{ tabs: Array<{ input: vscode.TabInputText }> }>
		groups.push({
			tabs: ["src/b.ts", "../other.ts", "hidden.ts"].map((file) => ({
				input: new vscode.TabInputText({ fsPath: path.join(mockCwd, file) } as vscode.Uri),
			})),
		})
		vi.mocked(listFiles).mockResolvedValue([["file1.ts", "file2.ts", "../outside.ts"], false])
		vi.mocked(task.alphaIgnoreController!.filterPaths).mockImplementation((paths) =>
			paths.filter((file) => file !== "hidden.ts"),
		)
		const first = await captureEnvironmentDetails(task, false, mockState, options)
		expect(first.details).toContain("workspace_files, visible_files, open_tabs")
		expect(first.details).toContain("Check still failing")
		expect(first.details).toContain("Current Mode")
		expect(first.details).not.toContain("file1.ts")
		expect(first.details).not.toContain("src/a.ts")
		expect(first.details).not.toContain("src/b.ts")
		expect(vi.mocked(formatResponse.formatFilesList).mock.calls[0][1]).toEqual(["file1.ts", "file2.ts"])
		expect(context.additionalContext).toBeUndefined()
		first.commit()
		const initial = context.additionalContext
		expect(initial).toEqual({
			taskId: task.taskId,
			instanceId: "owner",
			visible_files: "src/a.ts",
			open_tabs: "src/b.ts",
			workspace_files: "file1.ts\nfile2.ts",
		})
		expect(Object.isFrozen(initial)).toBe(true)
		const next = await captureEnvironmentDetails(task, false, mockState, options)
		expect(next.details).toBe("")
		next.commit()
		expect(context.additionalContext).toBe(initial)
		editors.splice(0)
		const abandoned = await captureEnvironmentDetails(task, false, mockState, options)
		abandoned.release()
		expect(context.additionalContext).toBe(initial)
		const changed = await captureEnvironmentDetails(task, false, mockState, options)
		expect(changed.details).toContain("get_additional_context")
		expect(changed.details).toContain("Updated visible_files")
		changed.commit()
		expect(context.additionalContext?.visible_files).toBe("(none)")
		expect(context.additionalContext?.workspace_files).toBe("file1.ts\nfile2.ts")
		expect(initial?.visible_files).toBe("src/a.ts")
		expect(listFiles).toHaveBeenCalledTimes(1)
		const stale = await captureEnvironmentDetails(task, false, mockState, options)
		context.reset()
		stale.commit()
		expect(context.additionalContext).toBeUndefined()
		vi.mocked(formatResponse.formatFilesList).mockReturnValue("updated.ts")
		;(await captureEnvironmentDetails(task, false, mockState, options)).commit()
		expect(context.additionalContext?.workspace_files).toBe("updated.ts")
		const eager = await captureEnvironmentDetails(task, false, mockState, { context })
		expect(eager.details).toContain("updated.ts")
		eager.commit()
		expect(context.additionalContext).toBeUndefined()
	})

	it("keeps the listing eager when the current mode cannot call the getter", async () => {
		const context = new EnvironmentContext()
		const task = { ...mockAlphaTask, taskKind: "primary" } as Task
		vi.mocked(isToolAllowedForMode).mockReturnValueOnce(false)
		const capture = await captureEnvironmentDetails(task, true, mockState, {
			context,
			deferAdditionalContext: true,
		})
		capture.commit()
		expect(isToolAllowedForMode).toHaveBeenCalledWith("get_additional_context", "code", mockState.customModes)
		expect(capture.details).not.toContain("get_additional_context")
		expect(capture.details).toContain("file1.ts")
		expect(context.additionalContext).toBeUndefined()
	})

	it("never defers primary workspace details to a managed child", async () => {
		const context = new EnvironmentContext()
		const child = { ...mockAlphaTask, taskKind: "subagent" } as Task
		const capture = await captureEnvironmentDetails(child, true, mockState, {
			context,
			deferAdditionalContext: true,
		})
		capture.commit()
		expect(capture.details).not.toContain("get_additional_context")
		expect(context.additionalContext).toBeUndefined()
		expect(listFiles).not.toHaveBeenCalled()
	})

	it("summary snapshots never reserve or acknowledge transient events", async () => {
		const process = { command: "build", captureUnretrievedOutput: vi.fn() }
		const terminal = {
			id: 1,
			busy: false,
			process,
			getCurrentWorkingDirectory: () => mockCwd,
			getLastCommand: () => "build",
			getProcessesWithOutput: vi.fn(() => [process]),
			cleanCompletedProcessQueue: vi.fn(),
		}
		vi.mocked(TerminalRegistry.getTerminals).mockReturnValue([withSharedProcessOrigin(terminal) as never])
		const result = await getEnvironmentDetails(mockAlphaTask as Task, true, mockState, { includeTransient: false })
		expect(result).toContain("build")
		expect(process.captureUnretrievedOutput).not.toHaveBeenCalled()
		expect(terminal.getProcessesWithOutput).not.toHaveBeenCalled()
		expect(mockAlphaTask.fileContextTracker!.captureRecentlyModifiedFiles).not.toHaveBeenCalled()
	})

	it.each([false, true])("preserves explicit command-session output when settled=%s", async (isSettled) => {
		let unread = "SERVER_STOPPED\n"
		const process = Object.assign(new EventEmitter(), {
			executionId: "server-execution",
			command: "node server.cjs",
			isSettled,
			hasUnretrievedOutput: () => unread.length > 0,
			captureUnretrievedOutput: vi.fn(() => ({
				output: unread,
				commit: () => {
					unread = ""
				},
				release: () => {},
			})),
		}) as unknown as AlphaTerminalProcess
		const terminal = {
			id: 1,
			busy: !isSettled,
			process: isSettled ? undefined : process,
			getCurrentWorkingDirectory: () => mockCwd,
			getLastCommand: () => process.command,
			getProcessesWithOutput: () => (isSettled ? [process] : []),
			cleanCompletedProcessQueue: vi.fn(),
		}
		vi.mocked(TerminalRegistry.getTerminals).mockReturnValue([withSharedProcessOrigin(terminal) as never])
		const sessionId = commandSessionRegistry.register(mockAlphaTask as Task, process)
		try {
			const environment = await getEnvironmentDetails(mockAlphaTask as Task)
			expect(environment).not.toContain("SERVER_STOPPED")
			expect(process.captureUnretrievedOutput).not.toHaveBeenCalled()
			const poll = process.captureUnretrievedOutput()
			expect(poll.output).toBe("SERVER_STOPPED\n")
			poll.commit()
			poll.release()
			expect(process.hasUnretrievedOutput()).toBe(false)
		} finally {
			commandSessionRegistry.release(mockAlphaTask as Task, sessionId)
		}
	})

	it.each(["released", "reassigned"])(
		"keeps prior command context task-owned after a terminal is %s",
		async (state) => {
			class BufferedProcess extends ExecaTerminalProcess {
				constructor(terminal: ExecaTerminal, command: string, output: string) {
					super(terminal)
					this.command = command
					this.fullOutput = output
				}
			}

			const originalTask = mockAlphaTask as Task
			const nextTask = { ...mockAlphaTask, taskId: "next-task" } as Task
			const terminal = new ExecaTerminal(1, mockCwd)
			vi.mocked(TerminalRegistry.getTerminals).mockImplementation((busy) =>
				busy === terminal.busy ? [terminal] : [],
			)

			terminal.taskId = originalTask.taskId
			const original = new BufferedProcess(terminal, "echo original-command", "original unread output")
			terminal.process = original
			original.executionId = "original-execution"
			const sessionId = commandSessionRegistry.register(originalTask, original)
			terminal.shellExecutionComplete({ exitCode: 0 })
			original.emit("completed")
			await original.finalizeOutput()
			expect(commandSessionRegistry.resolve(originalTask, sessionId)?.process).toBe(original)
			expect(await getEnvironmentDetails(originalTask)).not.toContain("original unread output")

			commandSessionRegistry.releaseForTask(originalTask)
			terminal.taskId = undefined
			if (state === "reassigned") {
				terminal.taskId = nextTask.taskId
				vi.spyOn(terminal, "getCurrentWorkingDirectory").mockReturnValue("/next-workspace")
				terminal.process = new BufferedProcess(terminal, "echo next-command", "next unread output")
				terminal.busy = true
			}

			const next = await captureEnvironmentDetails(nextTask)
			expect(next.details).not.toContain("original-command")
			expect(next.details).not.toContain("original unread output")
			if (state === "reassigned") {
				expect(next.details).toContain("next-command")
				expect(next.details).toContain("next unread output")
			}
			next.commit()
			expect(original.hasUnretrievedOutput()).toBe(true)

			const recovered = await getEnvironmentDetails(originalTask)
			expect(recovered).toContain(`Working Directory: \`${mockCwd}\`\nCommand: \`echo original-command\``)
			expect(recovered).toContain("original unread output")
			expect(recovered).not.toContain("next-command")
			expect(recovered).not.toContain("next unread output")
		},
	)

	it("releases reserved output when a later synchronous capture fails", async () => {
		const receipt = { output: "A", commit: vi.fn(), release: vi.fn() }
		const terminal = {
			id: 1,
			busy: true,
			process: { command: "build", hasUnretrievedOutput: () => true, captureUnretrievedOutput: () => receipt },
			getCurrentWorkingDirectory: () => mockCwd,
			getLastCommand: () => "build",
			getProcessesWithOutput: () => [],
			cleanCompletedProcessQueue: vi.fn(),
		}
		vi.mocked(TerminalRegistry.getTerminals).mockReturnValue([withSharedProcessOrigin(terminal) as never])
		vi.mocked(mockAlphaTask.fileContextTracker!.captureRecentlyModifiedFiles).mockImplementation(() => {
			throw new Error("capture failed")
		})
		await expect(captureEnvironmentDetails(mockAlphaTask as Task)).rejects.toThrow("capture failed")
		expect(receipt.commit).not.toHaveBeenCalled()
		expect(receipt.release).toHaveBeenCalledOnce()
	})

	it.each([
		{ continuing: false, resetEvery: 0 },
		{ continuing: true, resetEvery: 0 },
		{ continuing: true, resetEvery: 8 },
		{ continuing: true, resetEvery: 1 },
	])(
		"delivers beyond the metadata cap without starvation (continuing=$continuing, resetEvery=$resetEvery)",
		async ({ continuing, resetEvery }) => {
			const context = new EnvironmentContext()
			const terminals = Array.from({ length: 33 }, (_, index) => {
				const terminal = {
					id: index + 1,
					busy: false,
					process: undefined as AlphaTerminalProcess | undefined,
					getCurrentWorkingDirectory: () => (index === 32 ? "/other-project" : mockCwd),
					getLastCommand: () => "build",
					getProcessesWithOutput: () => [],
					cleanCompletedProcessQueue: vi.fn(),
				}
				const process = new ExecaTerminalProcess(terminal as never)
				process.command = "build"
				process.emit("completed")
				;(process as any).fullOutput =
					index === 32 ? "important build failure\n" : continuing ? "n".repeat(32_000) : ""
				terminal.process = process
				return terminal
			})
			vi.mocked(TerminalRegistry.getTerminals).mockReturnValue(terminals.map(withSharedProcessOrigin) as never)
			let delivered = false
			for (let step = 0; step < (continuing ? 33 : 1); step++) {
				if (resetEvery > 0 && step % resetEvery === 0) context.reset()
				const capture = await captureEnvironmentDetails(mockAlphaTask as Task, false, mockState, { context })
				if (capture.details.includes("important build failure")) {
					expect(capture.details).toContain("# Terminal 33 New Output\nWorking Directory: `/other-project`")
				}
				delivered ||= capture.details.includes("important build failure")
				capture.commit()
				if (continuing) {
					for (const terminal of terminals.slice(0, 32))
						(terminal.process as any).fullOutput += "n".repeat(32_000)
				}
			}
			expect(delivered).toBe(true)
			expect(terminals[32].process!.hasUnretrievedOutput()).toBe(false)
		},
	)

	it("keeps essential identity and time meaningful when bulk fields exhaust their budgets", async () => {
		mockState.maxWorkspaceFiles = 200
		const editors = vscode.window.visibleTextEditors as unknown as Array<{ document: { uri: { fsPath: string } } }>
		editors.push(
			...Array.from({ length: 200 }, (_, i) => ({
				document: { uri: { fsPath: path.join(mockCwd, `${i}-${"long".repeat(200)}.ts`) } },
			})),
		)
		vi.mocked(formatResponse.formatFilesList).mockReturnValue("entry.ts\n".repeat(10000))
		const result = await getEnvironmentDetails(mockAlphaTask as Task, true, mockState)
		expect(result).toContain(`<slug>code</slug>`)
		expect(result).toContain(`<model>test-model</model>`)
		expect(result).toContain(`# Current Workspace Directory\n${mockCwd}`)
		expect(result).toContain("Current time in ISO 8601 UTC format:")
		expect(result.length).toBeLessThan(50_000)
	})
})
