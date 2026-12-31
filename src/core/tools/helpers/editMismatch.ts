import type { ToolCallbacks } from "../BaseTool"
import { createToolFailure } from "../ToolFailure"

// Codex cfbdbdcc rejects mismatched context before applying changes. Alpha
// can additionally show bounded evidence under a separately captured read grant.
export async function editMismatch(
	tool: "apply_patch" | "edit",
	file: string,
	expected: readonly string[],
	callbacks: ToolCallbacks,
) {
	const snippet = await callbacks.readRecoverySource?.(file, expected)
	const guidance = "Verify the current source and choose unique context before submitting a new edit."
	return {
		hint: snippet ? guidance + "\n" + snippet : guidance,
		failure: createToolFailure({
			reason: "execution_failed",
			scopeKind: "operation",
			scopeIdentity: [tool, file, expected.slice(0, 12).map((line) => line.slice(0, 240))],
			effectsStarted: "no",
			outcome: "known",
			recovery: { kind: "repair" },
		}),
	}
}
