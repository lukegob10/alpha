import React, { useState } from "react"
import { act, fireEvent, render, screen, within } from "@/utils/test-utils"
import type { AlphaMessage } from "@alpha-code/types"
import { ExtensionStateContextProvider } from "@src/context/ExtensionStateContext"
import { ChatRowContent, type ChatRowDisclosureFacet, type ChatRowDisclosureState } from "../ChatRow"

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }),
	Trans: ({ i18nKey }: { i18nKey: string }) => <span>{i18nKey}</span>,
	initReactI18next: { type: "3rdParty", init: () => undefined },
}))

const toolMessage = (tool: Record<string, unknown>, ts = 1): AlphaMessage => ({
	ts,
	type: "ask",
	ask: "tool",
	text: JSON.stringify(tool),
})

function Row({ message }: { message: AlphaMessage }) {
	const [expanded, setExpanded] = useState(false)
	return (
		<ChatRowContent
			message={message}
			isExpanded={expanded}
			isLast={false}
			isStreaming={false}
			onToggleExpand={() => setExpanded((value) => !value)}
		/>
	)
}

function renderRows(messages: AlphaMessage[]) {
	return render(
		<ExtensionStateContextProvider>
			{messages.map((message) => (
				<Row key={message.ts} message={message} />
			))}
		</ExtensionStateContextProvider>,
	)
}

describe("compact activity steps", () => {
	it("keeps a saved image with an invalid path and skips an invalid image URI", () => {
		const imageUri = "data:image/png;base64,AA=="
		renderRows([
			{ ts: 1, type: "say", say: "image", text: JSON.stringify({ imageUri, imagePath: 42 }) },
			{ ts: 2, type: "say", say: "image", text: JSON.stringify({ imageUri: {}, imagePath: "bad.png" }) },
			{ ts: 3, type: "say", say: "text", text: "After the images" },
		])
		expect(screen.getByRole("img", { name: "AI Generated Image" })).toHaveAttribute("src", imageUri)
		expect(screen.queryByText("bad.png")).not.toBeInTheDocument()
		expect(screen.getByText("After the images")).toBeVisible()
	})

	it("renders a saved user plan edit as a read-only notice without scheduling repeated updates", () => {
		let commits = 0
		render(
			<ExtensionStateContextProvider>
				<React.Profiler
					id="saved-plan-edit"
					onRender={() => {
						if (++commits > 4) throw new Error("Saved plan edit committed five times without new input")
					}}>
					<Row
						message={{
							ts: 1,
							type: "say",
							say: "user_edit_todos",
							text: JSON.stringify({ tool: "updateTodoList", todos: [] }),
						}}
					/>
				</React.Profiler>
			</ExtensionStateContextProvider>,
		)
		expect(screen.getByText("chat:todo.userEditTitle")).toBeVisible()
		expect(screen.getByText("chat:todo.userEditLabel")).toBeVisible()
		expect(screen.queryByRole("button")).toBeNull()
		expect(commits).toBe(1)
	})

	it.each([
		{ tool: "appliedDiff", path: "src/app.ts", content: 123 },
		{ tool: "appliedDiff", batchDiffs: [{ path: "src/app.ts", content: 123 }] },
		{ tool: "listFilesTopLevel", batchDirs: "src" },
		{ tool: "readFile", batchFiles: [null] },
		{ tool: "updateTodoList", todos: {} },
		{ tool: "updateTodoList", todos: [null] },
	])("keeps the transcript usable with invalid $tool presentation data", (payload) => {
		renderRows([
			{ ts: 1, type: "say", say: "text", text: "Message before the tool row." },
			toolMessage(payload, 2),
			{ ts: 3, type: "say", say: "text", text: "Message after the tool row." },
		])

		expect(screen.getByText("Message before the tool row.")).toBeVisible()
		expect(screen.getByText("Message after the tool row.")).toBeVisible()
	})

	it("displays a historical todo with optional metadata after a malformed todo update", () => {
		const malformed = toolMessage({ tool: "updateTodoList", todos: [null] }, 1)
		const current = toolMessage({ tool: "updateTodoList", todos: [{ content: "Review the patch" }] }, 2)
		const { container } = renderRows([current])
		act(() =>
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "state", state: { alphaMessages: [malformed, current] } },
				}),
			),
		)
		const todo = container.querySelector<HTMLElement>("[data-todo-changes]")
		expect(todo).not.toBeNull()
		fireEvent.click(screen.getByRole("button", { expanded: false }))
		expect(screen.getByText("Review the patch")).toBeVisible()
	})

	it.each<{
		message: AlphaMessage
		facet: ChatRowDisclosureFacet
		disclosureState: ChatRowDisclosureState
	}>([
		{
			message: { ts: 10, type: "say", say: "reasoning", text: "Retained reasoning" },
			facet: "reasoning",
			disclosureState: { reasoning: true },
		},
		{
			message: { ts: 11, type: "ask", ask: "command", text: "pnpm test\nOutput:\nRetained command output" },
			facet: "commandOutput",
			disclosureState: { commandOutput: true },
		},
	])("routes the $facet disclosure through its reader-owned state", ({ message, facet, disclosureState }) => {
		const onDisclosureChange = vi.fn()
		const onToggleExpand = vi.fn()
		render(
			<ExtensionStateContextProvider>
				<ChatRowContent
					message={message}
					isExpanded={false}
					disclosureState={disclosureState}
					onDisclosureChange={onDisclosureChange}
					isLast={false}
					isStreaming={false}
					onToggleExpand={onToggleExpand}
				/>
			</ExtensionStateContextProvider>,
		)
		fireEvent.click(screen.getByRole("button", { expanded: true }))
		expect(onDisclosureChange).toHaveBeenCalledWith(message.ts, facet, false)
		expect(onToggleExpand).not.toHaveBeenCalled()
	})

	it("keeps MCP row and response disclosure choices independent", () => {
		const onDisclosureChange = vi.fn()
		const onToggleExpand = vi.fn()
		render(
			<ExtensionStateContextProvider>
				<ChatRowContent
					message={{
						ts: 12,
						type: "ask",
						ask: "use_mcp_server",
						text: JSON.stringify({
							type: "use_mcp_tool",
							serverName: "search-server",
							toolName: "search",
							arguments: "{}",
							response: "Retained response",
						}),
					}}
					isExpanded={true}
					disclosureState={{ mcpResponse: true }}
					onDisclosureChange={onDisclosureChange}
					isLast={false}
					isStreaming={false}
					onToggleExpand={onToggleExpand}
				/>
			</ExtensionStateContextProvider>,
		)
		fireEvent.click(screen.getByRole("button", { name: "execution.collapseResponse", expanded: true }))
		expect(onDisclosureChange).toHaveBeenCalledWith(12, "mcpResponse", false)
		expect(onToggleExpand).not.toHaveBeenCalled()
	})

	it("shows the full multiline progress message in the transcript", () => {
		renderRows([
			{ ts: 1, type: "say", say: "text", text: "Checking the code.\n\nThe command path needs an update." },
		])
		expect(screen.getByText("Checking the code.")).toBeVisible()
		expect(screen.getByText("The command path needs an update.")).toBeVisible()
	})

	it("starts reasoning collapsed and preserves user expansion and collapse", () => {
		renderRows([{ ts: 1, type: "say", say: "reasoning", text: "I found the execution path." }])
		const toggle = screen.getByRole("button", { expanded: false })
		expect(screen.queryByText("I found the execution path.")).not.toBeInTheDocument()
		fireEvent.click(toggle)
		expect(screen.getByText("I found the execution path.")).toBeVisible()
		expect(toggle).toHaveAttribute("aria-expanded", "true")
		fireEvent.click(toggle)
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		expect(screen.queryByText("I found the execution path.")).not.toBeInTheDocument()
	})

	it("shows reasoning when the host explicitly selects the expanded preference", () => {
		renderRows([{ ts: 1, type: "say", say: "reasoning", text: "I found the execution path." }])
		act(() =>
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "state", state: { reasoningBlockCollapsed: false } },
				}),
			),
		)
		expect(screen.getByRole("button", { expanded: true })).toBeVisible()
		expect(screen.getByText("I found the execution path.")).toBeVisible()
	})

	it("shows outside write paths from a typed command approval", () => {
		renderRows([
			{
				ts: 1,
				type: "ask",
				ask: "command",
				text: "echo ready > outside.txt",
				toolApprovalRequest: {
					requestId: "task-1:outside-write",
					taskId: "task-1",
					toolName: "exec_command",
					availableDecisions: ["approve_once", "deny", "abort"],
					commandPathApproval: { outsidePaths: ["/other/outside.txt"], unresolved: false },
				},
			},
		])
		expect(screen.getByText("/other/outside.txt")).toBeVisible()
	})

	it("keeps a long code search query out of the activity heading and reveals it on demand", () => {
		const query =
			"How the backend application connects to the database, configures Oracle, and handles pooled connections"
		renderRows([toolMessage({ tool: "codebaseSearch", query, path: "backend/app" })])
		const toggle = screen.getByRole("button", { name: "codebaseSearch.title", expanded: false })
		expect(toggle).not.toHaveTextContent(query)
		expect(screen.getByText(query)).not.toBeVisible()
		fireEvent.click(toggle)
		expect(screen.getByText(query)).toBeVisible()
		expect(screen.getByText("backend/app")).toBeVisible()
	})

	it("passes search context and previews through persisted result messages", () => {
		renderRows([
			{
				ts: 1,
				type: "say",
				say: "codebase_search_result",
				text: JSON.stringify({
					tool: "codebaseSearch",
					content: {
						query: "database pooling",
						results: [
							{
								filePath: "backend/app/database.py",
								startLine: 12,
								endLine: 20,
								score: 0.87,
								context: "Database.connect",
								codeChunk: "return pool.acquire()",
							},
						],
					},
				}),
			},
		])
		fireEvent.click(screen.getByRole("button", { name: "codebaseSearch.didSearch", expanded: false }))
		expect(screen.getByText("Database.connect")).toBeVisible()
		expect(screen.getByText("return pool.acquire()")).toBeVisible()
	})

	it("keeps errors identifiable while their details are collapsed", () => {
		renderRows([{ ts: 1, type: "say", say: "error", text: "The search request failed" }])
		const toggle = screen.getByRole("button", { name: "chat:error", expanded: false })
		expect(screen.getByText("The search request failed")).not.toBeVisible()
		fireEvent.click(toggle)
		expect(screen.getByText("The search request failed")).toBeVisible()
	})

	it("keeps pending subtask reviews visible in the collapsed summary", () => {
		renderRows([
			{
				ts: 1,
				type: "say",
				say: "subagent_group",
				subagentGroup: {
					groupId: "group",
					parentTaskId: "parent",
					status: "completed",
					createdAt: 1,
					agents: [
						{
							taskId: "child",
							nickname: "Maple",
							role: "worker",
							objective: "Review timer changes",
							status: "completed",
							usage: { durationMs: 100 },
							changeSet: {
								id: "change",
								status: "pending_review",
								changedFiles: ["src/timer.ts"],
								createdAt: 1,
								updatedAt: 2,
							},
						},
					],
				},
			},
		])
		const toggle = screen.getByRole("button", { name: /chat:activityTrace.needsAttention/, expanded: false })
		expect(toggle).toBeVisible()
		const details = document.getElementById(toggle.getAttribute("aria-controls")!)!
		expect(details).not.toBeVisible()
		fireEvent.click(toggle)
		expect(details).toBeVisible()
		expect(within(details).getByText("Maple")).toBeVisible()
	})

	it("shows full commentary beside the user message and final answer", () => {
		renderRows([
			{ ts: 1, type: "say", say: "user_feedback", text: "Change the timer" },
			{ ts: 2, type: "say", say: "text", text: "Inspecting the timer\nChecking cancellation too", partial: true },
			{ ts: 3, type: "say", say: "completion_result", text: "The timer now waits 60 seconds" },
		])
		expect(screen.getByText("Change the timer")).toBeVisible()
		expect(screen.getByText("The timer now waits 60 seconds")).toBeVisible()
		expect(screen.getByText(/Checking cancellation too/)).toBeVisible()
	})

	it.each([
		["read", { tool: "readFile", path: "src/app.ts", content: "src/app.ts" }, "src/app.ts"],
		[
			"batch read",
			{
				tool: "readFile",
				batchFiles: [
					{ path: "src/app.ts", key: "a" },
					{ path: "src/test.ts", key: "b" },
				],
			},
			"src/test.ts",
		],
		["directory listing", { tool: "listFilesRecursive", path: "src", content: "app.ts" }, "src"],
		[
			"directory batch",
			{
				tool: "listFilesTopLevel",
				batchDirs: [
					{ path: "src", key: "a" },
					{ path: "tests", key: "b" },
				],
			},
			"tests",
		],
		["edit", { tool: "appliedDiff", path: "src/app.ts", content: "" }, "src/app.ts"],
		["codebase search", { tool: "codebaseSearch", query: "timer cancellation", path: "src" }, "timer cancellation"],
		["mode switch", { tool: "switchMode", mode: "code", reason: "Implement the delay" }, "Implement the delay"],
		["skill", { tool: "skill", skill: "review", description: "Check the change" }, "Check the change"],
		[
			"slash command",
			{ tool: "runSlashCommand", command: "test", description: "Run the checks" },
			"Run the checks",
		],
		[
			"plan update",
			{ tool: "updateTodoList", todos: [{ id: "a", content: "Inspect the code", status: "pending" }] },
			"Inspect the code",
		],
	] as const)("keeps %s details hidden until its own toggle is activated", (_name, tool, detail) => {
		renderRows([toolMessage(tool)])
		const toggle = screen.getByRole("button", { expanded: false })
		const details = document.getElementById(toggle.getAttribute("aria-controls")!)!
		expect(details).not.toBeVisible()
		fireEvent.click(toggle)
		expect(toggle).toHaveAttribute("aria-expanded", "true")
		expect(screen.getByText(detail, { exact: false })).toBeVisible()
		fireEvent.click(toggle)
		expect(details).not.toBeVisible()
	})

	it("expands file steps independently", () => {
		renderRows([
			toolMessage({ tool: "readFile", path: "first.ts" }, 1),
			toolMessage({ tool: "readFile", path: "second.ts" }, 2),
		])
		const toggles = screen.getAllByRole("button", { expanded: false })
		fireEvent.click(toggles[0])
		expect(screen.getByText(/first.ts/)).toBeVisible()
		expect(screen.getByText(/second.ts/)).not.toBeVisible()
		fireEvent.click(toggles[1])
		expect(screen.getByText(/second.ts/)).toBeVisible()
		fireEvent.click(toggles[0])
		expect(screen.getByText(/first.ts/)).not.toBeVisible()
		expect(screen.getByText(/second.ts/)).toBeVisible()
	})

	it("retains MCP status updates received while details are collapsed", () => {
		renderRows([
			{
				ts: 10,
				type: "ask",
				ask: "use_mcp_server",
				text: JSON.stringify({
					type: "use_mcp_tool",
					serverName: "search-server",
					toolName: "search",
					arguments: '{"query":"alpha"}',
				}),
			},
		])
		const toggle = screen.getByRole("button", { expanded: false })
		const details = document.getElementById(toggle.getAttribute("aria-controls")!)!
		expect(details).not.toBeVisible()
		act(() =>
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "mcpExecutionStatus",
						text: JSON.stringify({
							executionId: "10",
							status: "completed",
							response: "Retained response",
						}),
					},
				}),
			),
		)
		fireEvent.click(toggle)
		expect(details).toBeVisible()
		expect(within(details).getByText("execution.completed")).toBeVisible()
	})
})
