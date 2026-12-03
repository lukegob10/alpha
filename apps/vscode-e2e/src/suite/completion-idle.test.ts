import { strict as assert } from "node:assert"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as vscode from "vscode"
import { agentControlStateSchema, TaskLifecycleState, type AgentLifecycleSnapshot } from "@alpha-code/types"

import { ExtensionWorkflowHost, readBoundedJson } from "../scenarios/extensionWorkflowHost"
import { FeatureScriptedAI } from "../scenarios/featureWorkflowFixture"
import { WorkflowRequestBudget } from "../scenarios/requestBudget"
import { createRepositoryFixture, runFixtureTests, verifyRepositoryFixture } from "../scenarios/repositoryFixture"
import { withBoundedFixtureCleanup } from "./proportional-context-support"
import { waitFor } from "./utils"

suite("Completed task after an implementation thread", function () {
	this.timeout(630_000)
	test("finalizes automatically, stays idle and admits a same-task follow-up", async function () {
		if (process.env.TEST_FILE !== "completion-idle.test") this.skip()
		const workspace = process.env.ALPHA_E2E_WORKSPACE
		const artifacts = process.env.ALPHA_E2E_ARTIFACTS_DIR
		const provider = process.env.ALPHA_E2E_PROVIDER_MODE
		if (!workspace || !artifacts || !["live-copilot", "scripted"].includes(provider ?? "")) this.skip()
		assert.ok(workspace && artifacts && provider)
		assert.equal(await fs.realpath(vscode.workspace.workspaceFolders![0]!.uri.fsPath), await fs.realpath(workspace))
		await createRepositoryFixture(workspace)
		const budget = new WorkflowRequestBudget(70, process.env.ALPHA_E2E_ACTUAL_MODEL_ID)
		const host = new ExtensionWorkflowHost(globalThis.api, workspace, provider, budget, 600_000)
		try {
			const id = await host.start("review")
			await host.complete(id)
			for (const phase of ["enhance", "commit", "followup"] as const) {
				await host.followup(id, phase)
				await host.complete(id)
				await fs.appendFile(
					path.join(artifacts, "completion-idle-progress.jsonl"),
					JSON.stringify({ phase, taskId: id, requests: budget.used }) + "\n",
				)
			}
			assert.equal((await runFixtureTests(workspace)).exitCode, 0)
			for (const check of await verifyRepositoryFixture(workspace, "followup"))
				assert.ok(check.passed, check.name)
			await host.followup(id, "completionIdle")
			await host.complete(id)
			const requestsAtReview = budget.used
			const before = await host.captureCompletedTask(id)
			// This measured quiet window intentionally exceeds the UI's 30-second stall threshold.
			// It is the workload under test, not synchronization for a race assertion.
			const began = Date.now()
			await delay(35_000)
			const after = await host.captureCompletedTask(id)
			const evidence = {
				schemaVersion: 1,
				runId: process.env.ALPHA_E2E_RUN_ID,
				hostVersion: vscode.version,
				provider,
				model: budget.model,
				reasoningEffort: process.env.ALPHA_E2E_ACTUAL_REASONING_EFFORT,
				taskId: id,
				elapsedMs: Date.now() - began,
				requestsAtReview,
				requestsAfterIdle: budget.used,
				states: [before, after],
			}
			await fs.writeFile(path.join(artifacts, "completion-idle.json"), JSON.stringify(evidence, null, 2), {
				flag: "wx",
			})
			assert.equal(budget.used, requestsAtReview, "Idle completion must not make another model request")
			assert.equal(
				after.liveTasksById[id]?.isWaitingForInput,
				false,
				"Completed work must not wait for acknowledgement",
			)
			assert.equal(
				after.agentLifecycleSnapshots[id]?.status,
				"completed",
				"The canonical assistant-text turn must be terminal",
			)
			assert.equal(after.liveTasksById[id]?.lifecycle, TaskLifecycleState.Completed)
			assert.equal(after.liveTasksById[id]?.turnId, after.agentLifecycleSnapshots[id]?.turnId)
			assert.equal(after.liveTasksById[id]?.hasPendingToolCalls, false)
			await host.followup(id, "verify")
			await host.complete(id)
			await host.assertUiTask(id)
			const trace = await host.inspect(id)
			assert.deepEqual(trace.errors, [])
			assert.equal(trace.callCount, trace.resultCount)
			assert.equal(trace.failedTurns, 0)
			assert.ok(trace.completedTurns > 0, "The implementation thread must durably complete")
			assert.ok(budget.used > requestsAtReview, "Follow-up must reach Copilot in the same task")
			await fs.writeFile(
				path.join(artifacts, "completion-idle-followup.json"),
				JSON.stringify({
					taskId: id,
					requestsUsed: budget.used,
					completedTurns: trace.completedTurns,
					callCount: trace.callCount,
					resultCount: trace.resultCount,
					errors: trace.errors,
				}),
				{ flag: "wx" },
			)
		} finally {
			await host.dispose()
		}
	})
})

if (process.env.ALPHA_E2E_PROVIDER_MODE === "scripted") {
	suite("Completion after a settled unknown workspace mutation", function () {
		this.timeout(120_000)
		test("answers two more messages in the same chat while retaining the unverified receipt", async () => {
			const api = globalThis.api
			const configuration = api.getConfiguration()
			const provider = (
				api as unknown as {
					sidebarProvider: {
						getLiveTask(id: string): { waitForTermination(): Promise<void> } | undefined
						getAgentLifecycleSnapshot(id: string): AgentLifecycleSnapshot | undefined
						reservePrimaryMutation(task: object, token: string): Promise<void>
						recordPrimaryMutation(
							task: object,
							files: Record<string, string>,
							scopeUnresolved: boolean,
							token: string,
						): Promise<boolean>
						agentControlStore: { persistence: { filePath: string } }
					}
				}
			).sidebarProvider
			const model = new FeatureScriptedAI(() => undefined)
			await withBoundedFixtureCleanup(async () => {
				const prompts = [
					"Acknowledge the first message.",
					"Acknowledge the second message.",
					"Acknowledge the third message.",
				]
				const id = await api.startNewTask({
					configuration: {
						...configuration,
						apiProvider: "fake-ai",
						fakeAi: model,
						mode: "code",
						enableCheckpoints: false,
						requestDelaySeconds: 0,
					},
					text: prompts[0]!,
				})
				const turnIds = new Set<string>()
				const token = "previous-command-execution"
				for (const [index, prompt] of prompts.entries()) {
					if (index > 0) await api.sendMessage(prompt)
					await waitFor(
						() => {
							const snapshot = provider.getAgentLifecycleSnapshot(id)
							return snapshot?.status === "completed" && !turnIds.has(snapshot.turnId)
						},
						{ description: `completed turn ${index + 1} in the original chat` },
					)
					const completed = provider.getAgentLifecycleSnapshot(id)
					assert.ok(completed)
					turnIds.add(completed.turnId)
					assert.ok(completed.items.some((item) => item.type === "assistant_text" && item.text.trim()))
					const task = provider.getLiveTask(id)
					assert.ok(task)
					await task.waitForTermination()
					model.assertHealthy()
					assert.equal(model.requests.length, index + 1)
					assert.equal(model.requests[index]!.taskId, id)
					assert.ok(JSON.stringify(model.requests[index]!.messages).includes(prompt))
					if (index === 0) {
						// Seed the persisted form of a command whose terminal workspace effects were unobservable.
						await provider.reservePrimaryMutation(task, token)
						assert.ok(
							await provider.recordPrimaryMutation(
								task,
								{ __unobserved_command_scope__: token },
								true,
								token,
							),
						)
					}
				}
				const saved = agentControlStateSchema.parse(
					await readBoundedJson(provider.agentControlStore.persistence.filePath),
				)
				const receipt = saved.verificationObligations.find(
					(item) => item.parentTaskId === id && item.origin === "primary",
				)
				assert.equal(receipt?.scopeUnresolved, true)
				assert.equal(receipt?.fileVersions?.__unobserved_command_scope__, token)
				assert.equal(receipt?.status, "pending")
				assert.equal(receipt?.verification, undefined)
				assert.deepEqual(receipt?.mutationReservations, [])
			}, [() => api.clearCurrentTask(), () => model.dispose(), () => api.setConfiguration(configuration)])
		})
	})
}
