import fs from "fs/promises"
import os from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { checkAutoApproval } from "../../auto-approval"
import type { Task } from "../../task/Task"
import { getNativeTools } from "../../prompts/tools/native-tools"
import { ToolRegistry } from "../../tools/ToolRegistry"
import { applyPatchTool } from "../../tools/ApplyPatchTool"
import { createToolPolicySnapshot } from "../ToolPolicy"
import { ToolScheduler, type ToolExecutionHost } from "../ToolScheduler"

describe("outside workspace execution", () => {
	let directory: string
	let cwd: string
	let outside: string
	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-outside-access-"))
		cwd = path.join(directory, "workspace")
		outside = path.join(directory, "outside")
		await fs.mkdir(cwd)
		await fs.mkdir(outside)
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(directory, { recursive: true, force: true })
	})

	function harness(
		name: string,
		args: Record<string, unknown>,
		allowOutside = true,
		humanApproves = true,
		approvalMode?: "ask" | "auto" | "bypass",
	) {
		const prompt = vi.fn(async () => humanApproves)
		const provider = {
			getState: async () => ({}),
			runWorkspaceMutation: async (_task: unknown, _label: string, run: () => Promise<void>) => run(),
			reservePrimaryMutation: vi.fn(),
			releasePrimaryMutation: vi.fn(),
			recordPrimaryMutation: vi.fn(async () => true),
		}
		const host: ToolExecutionHost = {
			taskId: "outside-access",
			cwd,
			userMessageContent: [],
			say: vi.fn(),
			recordToolUsage: vi.fn(),
			askApproval: vi.fn<NonNullable<ToolExecutionHost["askApproval"]>>(
				async (ask, text, _progress, isProtected, requiresExplicitApproval) => {
					const result = await checkAutoApproval({
						ask,
						text,
						isProtected,
						requiresExplicitApproval,
						state: approvalMode
							? { approvalMode }
							: {
									autoApprovalEnabled: true,
									alwaysAllowReadOnly: true,
									alwaysAllowReadOnlyOutsideWorkspace: true,
									alwaysAllowWrite: true,
									alwaysAllowWriteOutsideWorkspace: true,
									alwaysAllowExecute: true,
									allowedCommands: ["*"],
								},
					})
					return {
						response:
							result.decision === "approve" || (result.decision === "ask" && (await prompt()))
								? "yesButtonClicked"
								: "noButtonClicked",
					}
				},
			),
			pushToolResultToUserContent(result) {
				this.userMessageContent.push(result)
				return true
			},
		}
		host.taskFacade = Object.assign({}, host, {
			taskKind: "primary",
			providerRef: { deref: () => provider },
			checkpointSave: vi.fn(),
		}) as unknown as Task
		const policy = createToolPolicySnapshot({
			visibleTools: [name],
			execution: {
				workspaceRoots: [cwd],
				...(allowOutside ? { outsideWorkspace: "approval" as const } : {}),
			},
		})
		const call = { type: "tool_call" as const, id: "call", name, arguments: args }
		const run = (registry: ToolRegistry) =>
			new ToolScheduler({
				executionHost: host,
				registry,
				policy: createToolPolicySnapshot({
					...policy,
					autoApprovalEnabled: true,
					...(registry.resolve(name)
						? { capabilities: { [name]: registry.resolve(name)!.capabilities } }
						: {}),
				}),
				mode: "code",
				validateCall: () => {},
				readGrant: { enabled: true, workspaceRoot: cwd, showIgnoredFiles: false },
			}).run({
				items: [call],
				toolCalls: [call],
				text: "",
				reasoning: "",
			})
		return { host, prompt, provider, run }
	}

	it("denies navigation previews outside the workspace before approval", async () => {
		const fixture = harness("navigate_code", {
			operation: "document_symbols",
			path: "../outside/code.ts",
			preview: true,
		})
		const outcome = await fixture.run(new ToolRegistry())
		expect(outcome.results).toMatchObject([{ callId: "call", status: "denied" }])
		expect(fixture.host.askApproval).not.toHaveBeenCalled()
		expect(fixture.prompt).not.toHaveBeenCalled()
	})

	it.each([
		{ path: "../outside", regex: "code" },
		{
			queries: [
				{ path: ".", regex: "safe" },
				{ path: "../outside", regex: "code" },
			],
		},
	])("denies workspace-escaping search even with outside approval enabled (%j)", async (args) => {
		const fixture = harness("search_files", args)
		const outcome = await fixture.run(new ToolRegistry())
		expect(outcome.results).toMatchObject([{ callId: "call", status: "denied" }])
		expect(String(outcome.results[0].content)).toContain("outside the allowed workspace roots")
		expect(fixture.host.askApproval).not.toHaveBeenCalled()
		expect(fixture.prompt).not.toHaveBeenCalled()
	})

	it.each([
		["read_file", { files: [{ path: "../outside/code.ts" }] }],
		["list_files", { path: "../outside" }],
	] as const)("returns an unknown-tool receipt for retired saved %s calls without approval", async (name, args) => {
		const fixture = harness(name, args)
		const outcome = await fixture.run(new ToolRegistry())
		expect(outcome.results).toEqual([
			expect.objectContaining({
				callId: "call",
				status: "error",
				failure: expect.objectContaining({ reason: "capability_unavailable", effectsStarted: "no" }),
			}),
		])
		expect(JSON.parse(String(outcome.results[0].content))).toMatchObject({
			status: "error",
			message: "The tool execution failed",
			error: expect.stringContaining(`Unknown tool "${name}"`),
		})
		expect(fixture.host.askApproval).not.toHaveBeenCalled()
		expect(fixture.prompt).not.toHaveBeenCalled()
		expect(fixture.host.recordToolUsage).not.toHaveBeenCalled()
		expect(fixture.provider.recordPrimaryMutation).not.toHaveBeenCalled()
	})

	function inspection(name: string, execute: () => Promise<void> = async () => {}) {
		const registry = new ToolRegistry({ includeBuiltIns: false })
		registry.register({
			name,
			aliases: [],
			schema: { type: "function", function: { name, parameters: { type: "object" } } },
			capabilities: { concurrency: "serial", sideEffects: "none", requiresApproval: true, controlFlow: false },
			execute: async ({ callbacks }) => {
				if (
					await callbacks.askApproval(
						name === "exec_command" ? "command" : "tool",
						name === "exec_command"
							? "node script.js"
							: JSON.stringify({ tool: "readFile", isOutsideWorkspace: true }),
					)
				) {
					await execute()
					callbacks.pushToolResult("inspected")
				}
			},
		})
		return registry
	}

	it.each([undefined, "."])("uses global command auto-approval inside cwd %s", async (commandCwd) => {
		const fixture = harness("exec_command", { cmd: "node script.js", workdir: commandCwd }, true, false)
		const effect = vi.fn()
		expect((await fixture.run(inspection("exec_command", effect))).results[0].status).toBe("success")
		expect(fixture.prompt).not.toHaveBeenCalled()
		expect(effect).toHaveBeenCalledOnce()
	})

	it.each([
		{ cmd: "echo changed > ../outside/file.txt" },
		{ cmd: "Remove-Item -LiteralPath ../outside/file.txt" },
		{ cmd: "git status --short", workdir: "../outside" },
	])("requires a decision for a detected outside command path: %j", async (args) => {
		const fixture = harness("exec_command", args, true, false)
		const effect = vi.fn()
		expect((await fixture.run(inspection("exec_command", effect))).results[0].status).toBe("denied")
		expect(fixture.prompt).toHaveBeenCalledOnce()
		expect(effect).not.toHaveBeenCalled()
	})

	it.each([true, false])("honors the one-run decision %s for command mutations", async (approve) => {
		const file = path.join(outside, "command.txt")
		await fs.writeFile(file, "original")
		const fixture = harness("exec_command", { cmd: `echo changed > "${file}"` }, true, approve)
		await fixture.run(inspection("exec_command", () => fs.writeFile(file, "changed")))
		expect(fixture.prompt).toHaveBeenCalledOnce()
		expect(await fs.readFile(file, "utf8")).toBe(approve ? "changed" : "original")
		expect(fixture.host.askApproval).toHaveBeenCalledWith(
			"command",
			"node script.js",
			expect.objectContaining({ commandPathApproval: { outsidePaths: [file], unresolved: false } }),
			false,
			true,
		)
	})

	it("asks for a true-outside mutating command in Auto and can approve it in Bypass", async () => {
		const auto = harness("exec_command", { cmd: "echo changed > ../outside/file.txt" }, true, false, "auto")
		const autoEffect = vi.fn()
		expect((await auto.run(inspection("exec_command", autoEffect))).results[0].status).toBe("denied")
		expect(auto.prompt).toHaveBeenCalledOnce()
		expect(autoEffect).not.toHaveBeenCalled()

		const bypass = harness("exec_command", { cmd: "echo changed > ../outside/file.txt" }, true, false, "bypass")
		const bypassEffect = vi.fn()
		expect((await bypass.run(inspection("exec_command", bypassEffect))).results[0].status).toBe("success")
		expect(bypass.prompt).not.toHaveBeenCalled()
		expect(bypassEffect).toHaveBeenCalledOnce()
	})

	it("does not offer outside-command approval when inherited policy forbids it", async () => {
		const fixture = harness("exec_command", { cmd: "rm ../outside/file.txt" }, false)
		const effect = vi.fn()
		expect((await fixture.run(inspection("exec_command", effect))).results[0].content).toContain(
			"exceed the task scope",
		)
		expect(fixture.prompt).not.toHaveBeenCalled()
		expect(effect).not.toHaveBeenCalled()
	})

	it("rechecks a command destination junction after path approval", async () => {
		const link = path.join(cwd, "linked")
		await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
		const fixture = harness("exec_command", { cmd: "echo changed > linked/file.txt" })
		const effect = vi.fn()
		fixture.prompt.mockImplementation(async () => {
			await fs.unlink(link)
			await fs.symlink(cwd, link, process.platform === "win32" ? "junction" : "dir")
			return true
		})
		expect((await fixture.run(inspection("exec_command", effect))).results[0].status).toBe("denied")
		expect(effect).not.toHaveBeenCalled()
	})

	it.each([true, false])(
		"runs an external write only after the human decision %s and excludes it from workspace receipts",
		async (approve) => {
			const target = path.join(outside, "file.txt")
			await fs.writeFile(target, "original")
			const fixture = harness(
				"apply_patch",
				{
					patch: "*** Begin Patch\n*** Update File: ../outside/file.txt\n@@\n-original\n+changed\n*** End Patch",
				},
				true,
				approve,
			)
			vi.spyOn(applyPatchTool, "handle").mockImplementation(async (_task, _call, callbacks) => {
				// The scheduler must enforce the boundary even if a tool omits its presentation flag.
				if (await callbacks.askApproval("tool", JSON.stringify({ tool: "appliedDiff" }))) {
					await fs.writeFile(target, "changed")
					callbacks.pushToolResult("written")
				}
			})
			expect((await fixture.run(new ToolRegistry())).results[0].status).toBe(approve ? "success" : "denied")
			expect(fixture.prompt).toHaveBeenCalledOnce()
			expect(await fs.readFile(target, "utf8")).toBe(approve ? "changed" : "original")
			expect(fixture.provider.reservePrimaryMutation).not.toHaveBeenCalled()
			expect(fixture.provider.recordPrimaryMutation).not.toHaveBeenCalled()
		},
	)

	it("keeps workspace mutation receipts for the in-workspace portion of a mixed patch", async () => {
		const fixture = harness("apply_patch", {
			patch: "*** Begin Patch\n*** Add File: local.txt\n+local\n*** Add File: ../outside/other.txt\n+other\n*** End Patch",
		})
		vi.spyOn(applyPatchTool, "handle").mockImplementation(async (_task, _call, callbacks) => {
			if (await callbacks.askApproval("tool", JSON.stringify({ tool: "appliedDiff" }))) {
				await fs.writeFile(path.join(cwd, "local.txt"), "local")
				await fs.writeFile(path.join(outside, "other.txt"), "other")
				callbacks.pushToolResult("written")
			}
		})
		expect((await fixture.run(new ToolRegistry({ nativeTools: getNativeTools() }))).results[0].status).toBe(
			"success",
		)
		expect(fixture.prompt).toHaveBeenCalledOnce()
		expect(fixture.provider.recordPrimaryMutation).toHaveBeenCalledWith(
			expect.anything(),
			{ "local.txt": expect.stringMatching(/^[a-f0-9]{64}$/) },
			false,
			"call",
		)
	})

	it("rejects patch move destinations outside a restricted root before execution", async () => {
		const fixture = harness(
			"apply_patch",
			{
				patch: "*** Begin Patch\n*** Update File: local.txt\n*** Move to: ../outside/moved.txt\n@@\n-old\n+new\n*** End Patch",
			},
			false,
		)
		const effect = vi.fn(async () => {})
		const result = await fixture.run(inspection("apply_patch", effect))
		expect(result.results[0]).toMatchObject({
			status: "denied",
			failure: { reason: "policy_denied", affectedScope: { kind: "workspace" }, effectsStarted: "no" },
		})
		expect(result.results[0].content).toContain("outside the allowed workspace roots")
		expect(fixture.host.askApproval).not.toHaveBeenCalled()
		expect(effect).not.toHaveBeenCalled()
		expect(fixture.provider.recordPrimaryMutation).not.toHaveBeenCalled()
	})

	it("requires approval for an outward junction and rejects a retargeted junction during approval", async () => {
		const link = path.join(cwd, "linked")
		await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
		const fixture = harness("apply_patch", {
			patch: "*** Begin Patch\n*** Add File: linked/file.txt\n+changed\n*** End Patch",
		})
		const effect = vi.fn()
		vi.spyOn(applyPatchTool, "handle").mockImplementation(async (_task, _call, callbacks) => {
			if (await callbacks.askApproval("tool", JSON.stringify({ tool: "appliedDiff" }))) effect()
		})
		fixture.prompt.mockImplementation(async () => {
			await fs.unlink(link)
			await fs.symlink(cwd, link, process.platform === "win32" ? "junction" : "dir")
			return true
		})
		expect((await fixture.run(new ToolRegistry())).results[0].status).toBe("denied")
		expect(fixture.prompt).toHaveBeenCalledOnce()
		expect(effect).not.toHaveBeenCalled()
	})
})
