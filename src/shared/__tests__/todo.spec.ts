import type { AlphaMessage } from "@alpha-code/types"

import { getLatestTodo } from "../todo"

describe("getLatestTodo", () => {
	const todos = [{ id: "1", content: "Read the checklist", status: "pending" }]
	const saved: AlphaMessage = {
		ts: 1,
		type: "ask",
		ask: "tool",
		text: JSON.stringify({ tool: "updateTodoList", todos }),
	}

	function edit(todos: unknown): AlphaMessage {
		return { ts: 2, type: "say", say: "user_edit_todos", text: JSON.stringify({ tool: "updateTodoList", todos }) }
	}

	it("falls back to the last valid checklist when a newer edit contains a malformed item", () => {
		expect(getLatestTodo([saved, edit([{ ...todos[0], content: "Incomplete edit" }, null])])).toEqual(todos)
	})

	it("preserves an explicitly cleared checklist", () => {
		expect(getLatestTodo([saved, edit([])])).toEqual([])
	})

	it("returns an empty checklist when none of the saved entries is valid", () => {
		expect(getLatestTodo([edit([{ ...todos[0], status: "unknown" }]), { ...saved, text: "{" }])).toEqual([])
	})
})
