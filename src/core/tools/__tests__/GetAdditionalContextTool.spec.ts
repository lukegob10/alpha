import { additionalContextKeys, getAdditionalContextParamsSchema } from "@alpha-code/types"

import { NativeToolCallParser } from "../../assistant-message/NativeToolCallParser"
import getAdditionalContext from "../../prompts/tools/native-tools/get_additional_context"
import type { Task } from "../../task/Task"
import { executeGetAdditionalContext } from "../GetAdditionalContextTool"
import type { ToolExecutionContext } from "../ToolRegistry"

const snapshot = Object.freeze({
	taskId: "task",
	instanceId: "instance",
	workspace_files: "src/app.ts",
	visible_files: "error: untrusted file name",
	open_tabs: "(none)",
})

function invocation(key: (typeof additionalContextKeys)[number]) {
	const callbacks = {
		pushToolResult: vi.fn(),
		setResultMetadata: vi.fn(),
		handleError: vi.fn(),
		askApproval: vi.fn(),
	}
	const task = {
		taskId: snapshot.taskId,
		instanceId: snapshot.instanceId,
		taskKind: "primary",
		markMemoryExternalContext: vi.fn(async () => undefined),
	} as unknown as Task
	const controller = new AbortController()
	const call = NativeToolCallParser.parseToolCall({
		name: "get_additional_context",
		id: "call",
		arguments: JSON.stringify({ key }),
	})
	if (!call || call.type !== "tool_use") throw new Error("Missing context tool call")
	const context: ToolExecutionContext = { task, callbacks, call, signal: controller.signal }
	return { context, callbacks, controller }
}

describe("get_additional_context", () => {
	it.each(additionalContextKeys)("returns only the captured value for %s", async (key) => {
		const { context, callbacks } = invocation(key)
		expect(getAdditionalContext.function.parameters.properties.key.enum).toContain(key)
		await executeGetAdditionalContext(context, snapshot)
		expect(context.task.markMemoryExternalContext).toHaveBeenCalledOnce()
		expect(callbacks.pushToolResult).toHaveBeenCalledExactlyOnceWith(`value\n${snapshot[key]}`)
		expect(callbacks.setResultMetadata).toHaveBeenCalledExactlyOnceWith({ status: "success" })
	})

	it.each([{ key: "taskId" }, { key: "__proto__" }, { key: "open_tabs", path: "secret" }, { key: 1 }])(
		"rejects non-public fields and unexpected arguments %j",
		(args) => {
			expect(getAdditionalContextParamsSchema.safeParse(args).success).toBe(false)
			expect(
				NativeToolCallParser.parseToolCall({
					name: "get_additional_context",
					id: "invalid",
					arguments: JSON.stringify(args),
				}),
			).toBeNull()
		},
	)

	it("rejects missing and foreign captures without exposing any value", async () => {
		const { context, callbacks } = invocation("workspace_files")
		for (const foreign of [undefined, { ...snapshot, taskId: "other" }, { ...snapshot, instanceId: "replaced" }]) {
			await expect(executeGetAdditionalContext(context, foreign)).rejects.toThrow("unavailable")
		}
		expect(context.task.markMemoryExternalContext).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
	})

	it("checks cancellation after persisting the memory boundary", async () => {
		const { context, callbacks, controller } = invocation("workspace_files")
		vi.mocked(context.task.markMemoryExternalContext).mockImplementation(async () =>
			controller.abort(new Error("Stop")),
		)
		await expect(executeGetAdditionalContext(context, snapshot)).rejects.toThrow("Stop")
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
		expect(callbacks.setResultMetadata).not.toHaveBeenCalled()
	})

	it("withholds external values when the memory boundary could not be recorded", async () => {
		const { context, callbacks } = invocation("open_tabs")
		vi.mocked(context.task.markMemoryExternalContext).mockRejectedValue(new Error("Save failed"))
		await expect(executeGetAdditionalContext(context, snapshot)).rejects.toThrow("Save failed")
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
		expect(callbacks.setResultMetadata).not.toHaveBeenCalled()
	})
})
