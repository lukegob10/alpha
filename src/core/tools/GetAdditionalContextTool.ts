import { getAdditionalContextParamsSchema } from "@alpha-code/types"

import type { AdditionalContextSnapshot } from "../environment/EnvironmentContext"
import type { ToolExecutionContext } from "./ToolRegistry"

/** Codex 751c474b treats deferred values as external data. Alpha binds them to the captured task and step. */
export async function executeGetAdditionalContext(
	{ task, call, callbacks, signal }: ToolExecutionContext,
	snapshot: AdditionalContextSnapshot | undefined,
): Promise<void> {
	signal?.throwIfAborted()
	const parsed = getAdditionalContextParamsSchema.safeParse(call.nativeArgs)
	if (
		!parsed.success ||
		!snapshot ||
		task.taskKind !== "primary" ||
		task.taskId !== snapshot.taskId ||
		task.instanceId !== snapshot.instanceId
	) {
		throw new Error("Additional context key is unavailable.")
	}
	await task.markMemoryExternalContext()
	signal?.throwIfAborted()
	callbacks.setResultMetadata?.({ status: "success" })
	callbacks.pushToolResult(`value\n${snapshot[parsed.data.key]}`)
}
