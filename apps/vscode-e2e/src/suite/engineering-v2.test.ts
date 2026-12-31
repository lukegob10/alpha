import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import * as vscode from "vscode"

import { projectEngineeringTrace } from "../evidence/engineeringTrace"
import { assertSafeRoot, isWithin, rejectSymlinkComponents } from "../evidence/paths"
import { readBoundedJson } from "../scenarios/extensionWorkflowHost"
import {
	FeatureScriptedAI,
	assertFeatureCommandResult,
	assertFeatureToolResult,
} from "../scenarios/featureWorkflowFixture"
import { updateFilePatch } from "../scenarios/scriptedPatch"
import { assertOwnedTestWorkspace } from "../testProfile"
import { withBoundedFixtureCleanup } from "./proportional-context-support"
import { waitFor } from "./utils"

const fixtures = resolve(__dirname, "../../../../evals/engineering-v2")

async function copyWorkspace(source: string, destination: string) {
	await rejectSymlinkComponents(source)
	await cp(source, destination, {
		recursive: true,
		force: false,
		filter: async (file) => {
			await rejectSymlinkComponents(file)
			assert.ok(!["reference.json", "hidden.test.js"].includes(basename(file)))
			return true
		},
	})
}

async function authorScript(directory: string, reference: unknown) {
	assert.ok(Array.isArray(reference) && reference.length > 0 && reference.length <= 32)
	const files = new Map<string, { original: string; edited: string; needle: string }>()
	for (const edit of reference) {
		assert.ok(typeof edit.path === "string" && /^src\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(edit.path))
		assert.ok(typeof edit.before === "string" && edit.before.trim() && typeof edit.after === "string")
		let file = files.get(edit.path)
		if (!file) {
			const original = (await readFile(join(directory, edit.path), "utf8")).replace(/\r\n/g, "\n")
			file = { original, edited: original, needle: edit.before.trim().split("\n")[0] }
			files.set(edit.path, file)
		}
		assert.equal(file.edited.split(edit.before).length, 2, "Reference must match exactly once")
		file.edited = file.edited.replace(edit.before, () => edit.after)
	}
	assert.ok(files.size <= 8, "The reference exceeds the native search batch limit")
	const folder = basename(directory)
	const queries = [...files].map(([path, { needle }]) => ({
		path: folder,
		regex: needle,
		literal: true,
		output_mode: "files",
		file_pattern: path,
	}))
	const hunks = [...files].flatMap(([path, file]) =>
		updateFilePatch(folder + "/" + path, file.original, file.edited)
			.split("\n")
			.slice(1, -1),
	)
	return { files, queries, patch: ["*** Begin Patch", ...hunks, "*** End Patch"].join("\n") }
}

async function runCase(id: string, root: string, output: string) {
	const api = globalThis.api
	const configuration = api.getConfiguration()
	const provider = (
		api as unknown as {
			sidebarProvider: {
				getTaskWithId(taskId: string): Promise<{ taskDirPath: string }>
				getLiveTask(taskId: string): { didComplete: boolean } | undefined
			}
		}
	).sidebarProvider
	const fixture = join(fixtures, "cases", id)
	const directory = await mkdtemp(join(root, id + "-"))
	let model: FeatureScriptedAI | undefined
	await withBoundedFixtureCleanup(async () => {
		await copyWorkspace(join(fixture, "workspace"), directory)
		const { files, queries, patch } = await authorScript(
			directory,
			await readBoundedJson(join(fixture, "reference.json")),
		)
		const verify = {
			name: "exec_command",
			arguments: { cmd: "node --test test/visible.test.js", workdir: basename(directory), yield_time_ms: 10_000 },
		}
		const recovery = id.startsWith("recovery-")
		const scripted: FeatureScriptedAI = new FeatureScriptedAI(({ ordinal, messages }) => {
			const callId = scripted.id + "-" + (ordinal - 1)
			if (ordinal === 1) return { name: "search_files", arguments: { queries } }
			if (ordinal === 2) {
				const receipt = assertFeatureToolResult(messages, callId, { error: false })
				assert.ok(typeof receipt.content === "string")
				for (const file of files.keys()) assert.ok(receipt.content.includes(file), "Search must find " + file)
				if (recovery) return verify
			}
			const patchStep = recovery ? 3 : 2
			if (ordinal === patchStep) {
				if (recovery) assertFeatureCommandResult(messages, callId, { exitCode: 1 })
				return { name: "apply_patch", arguments: { patch } }
			}
			if (ordinal === patchStep + 1) {
				assertFeatureToolResult(messages, callId, { error: false })
				return verify
			}
			assert.equal(ordinal, patchStep + 2)
			assertFeatureCommandResult(messages, callId, { exitCode: 0 })
			return undefined
		})
		model = scripted
		const taskId = await api.startNewTask({
			text: await readFile(join(directory, "prompt.md"), "utf8"),
			presentationModelCalls: false,
			configuration: {
				...configuration,
				mode: "code",
				apiProvider: "fake-ai",
				fakeAi: scripted,
				approvalMode: "bypass",
				enableCheckpoints: false,
				requestDelaySeconds: 0,
				terminalShellIntegrationDisabled: true,
			},
		})
		await waitFor(
			() => {
				scripted.assertHealthy()
				return provider.getLiveTask(taskId)?.didComplete === true
			},
			{ timeout: 55_000, description: id + " scripted engineering workflow" },
		)
		assert.equal(scripted.requests.length, recovery ? 5 : 4)
		const { taskDirPath } = await provider.getTaskWithId(taskId)
		let trace: ReturnType<typeof projectEngineeringTrace> = []
		// Task completion can be visible just before the terminal journal append is flushed.
		await waitFor(
			async () => {
				const rows = await readBoundedJson(join(taskDirPath, "agent_turn_events.jsonl"), true)
				assert.ok(Array.isArray(rows))
				trace = projectEngineeringTrace(rows)
				return trace.some(
					({ type, payload }) => type === "agent.turn.task_completed" && payload.status === "completed",
				)
			},
			{ timeout: 5_000, description: id + " persisted task completion" },
		)

		const results = trace.filter(({ type }) => type === "agent.turn.tool_result")
		assert.equal(results.length, scripted.requests.length - 1)
		assert.equal(results[0]?.payload.searchQueryCount, queries.length)
		const destination = join(output, id)
		await mkdir(destination)
		await copyWorkspace(directory, join(destination, "workspace"))
		await writeFile(join(destination, "trace.json"), JSON.stringify(trace), { flag: "wx", mode: 0o600 })
	}, [
		() => api.clearCurrentTask(),
		() => model?.dispose(),
		() => api.setConfiguration(configuration),
		() => rm(directory, { recursive: true, force: true }),
	])
}

// Opt in explicitly. Reference edits test the host and grader, never a model's independent ability to solve a task.
if (["engineering-v2.test", "engineering-v2.test.js"].includes(process.env.TEST_FILE ?? "")) {
	suite("Engineering v2 scripted author checks", function () {
		this.timeout(75_000)
		assert.equal(process.env.ALPHA_E2E_PROVIDER_MODE, "scripted")
		const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspace)
		const output = assertSafeRoot(process.env.ALPHA_ENGINEERING_V2_OUTPUT ?? "")
		assert.ok(!isWithin(workspace, output) && !isWithin(fixtures, output))
		const manifest = JSON.parse(readFileSync(join(fixtures, "manifest.json"), "utf8"))
		assert.equal(manifest.id, "engineering-v2")
		assert.ok(Array.isArray(manifest.tasks) && manifest.tasks.length === 12)
		const ids = new Set<string>()
		suiteSetup(async () => {
			await assertOwnedTestWorkspace(workspace, process.env.ALPHA_E2E_PROFILE_DIR)
			await rejectSymlinkComponents(output)
			await mkdir(output, { mode: 0o700 })
		})
		for (const { id } of manifest.tasks) {
			assert.ok(typeof id === "string" && /^[a-z][a-z0-9-]{1,60}$/.test(id) && !ids.has(id))
			ids.add(id)
			test(id, () => runCase(id, workspace, output))
		}
	})
}
