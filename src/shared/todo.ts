import { type AlphaMessage, type TodoItem, todoItemSchema } from "@alpha-code/types"

const checklistSchema = todoItemSchema.array()

export function getLatestTodo(alphaMessages: readonly AlphaMessage[]): TodoItem[] {
	for (let index = alphaMessages.length - 1; index >= 0; index--) {
		const msg = alphaMessages[index]
		const isCandidate =
			(msg.type === "ask" && msg.ask === "tool") || (msg.type === "say" && msg.say === "user_edit_todos")
		if (!msg.text || !isCandidate) continue

		let payload: unknown
		try {
			payload = JSON.parse(msg.text)
		} catch {
			continue
		}
		if (!payload || typeof payload !== "object" || !("tool" in payload) || payload.tool !== "updateTodoList")
			continue
		if ("todos" in payload) {
			const parsed = checklistSchema.safeParse(payload.todos)
			if (parsed.success) return parsed.data
		}
	}
	return []
}
