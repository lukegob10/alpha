import { render, screen, fireEvent } from "@/utils/test-utils"

import { vscode } from "@src/utils/vscode"

import SubtaskRow from "../SubtaskRow"
import type { SubtaskTreeNode, DisplayHistoryItem } from "../types"

vi.mock("@src/utils/vscode")
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) => {
			if (key === "history:subtasks" && options?.count !== undefined) {
				return `${options.count} Subtask${options.count === 1 ? "" : "s"}`
			}
			if (key === "history:collapseSubtasks") return "Collapse subtasks"
			if (key === "history:expandSubtasks") return "Expand subtasks"
			if (key === "history:openChat") return `Open chat: ${options?.task}`
			return key
		},
	}),
}))

const createMockDisplayItem = (overrides: Partial<DisplayHistoryItem> = {}): DisplayHistoryItem => ({
	id: "task-1",
	number: 1,
	task: "Test task",
	ts: Date.now(),
	tokensIn: 100,
	tokensOut: 50,
	totalCost: 0.01,
	workspace: "/workspace/project",
	...overrides,
})

const createMockNode = (
	itemOverrides: Partial<DisplayHistoryItem> = {},
	children: SubtaskTreeNode[] = [],
	isExpanded = false,
): SubtaskTreeNode => ({
	item: createMockDisplayItem(itemOverrides),
	children,
	isExpanded,
})

describe("SubtaskRow", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	describe("leaf node rendering", () => {
		it("renders leaf node with correct text", () => {
			const node = createMockNode({ id: "leaf-1", task: "Leaf task content" })

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			expect(screen.getByText("Leaf task content")).toBeInTheDocument()
		})

		it("renders with correct depth indentation", () => {
			const node = createMockNode({ id: "leaf-1", task: "Indented task" })

			render(<SubtaskRow node={node} depth={2} onToggleExpand={vi.fn()} />)

			const row = screen.getByTestId("subtask-item-row-leaf-1")
			expect(row).toHaveStyle({ paddingLeft: "28px" })
		})

		it("does not render collapsible row for leaf node", () => {
			const node = createMockNode({ id: "leaf-1", task: "Leaf only" })

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			expect(screen.queryByTestId("subtask-collapsible-row")).not.toBeInTheDocument()
		})
	})

	describe("node with children", () => {
		it("renders collapsible row with correct child count", () => {
			const node = createMockNode(
				{ id: "parent-1", task: "Parent task" },
				[
					createMockNode({ id: "child-1", task: "Child 1" }),
					createMockNode({ id: "child-2", task: "Child 2" }),
				],
				false,
			)

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			expect(screen.getByText("2 Subtasks")).toBeInTheDocument()
			expect(screen.getByTestId("subtask-collapsible-row")).toBeInTheDocument()
		})

		it("renders nested children count including grandchildren", () => {
			const node = createMockNode(
				{ id: "parent-1", task: "Parent task" },
				[
					createMockNode({ id: "child-1", task: "Child 1" }, [
						createMockNode({ id: "grandchild-1", task: "Grandchild 1" }),
					]),
				],
				false,
			)

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			// countAllSubtasks counts child-1 (1) + grandchild-1 (1) = 2
			expect(screen.getByText("2 Subtasks")).toBeInTheDocument()
		})
	})

	describe("click behavior", () => {
		it("sends showTaskWithId message when task row is clicked", () => {
			const node = createMockNode({ id: "task-42", task: "Clickable task" })

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			const row = screen.getByRole("button", { name: "Open chat: Clickable task" })
			fireEvent.click(row)
			fireEvent.click(row)

			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "showTaskWithId",
				text: "task-42",
				requestId: expect.any(String),
			})
			expect(vscode.postMessage).toHaveBeenCalledTimes(1)
			expect(row).toHaveAttribute("aria-busy", "true")
			expect(screen.getByTestId("subtask-opening-indicator")).toBeInTheDocument()
		})

		it("calls onToggleExpand with correct task ID when collapsible row is clicked", () => {
			const onToggleExpand = vi.fn()
			const node = createMockNode(
				{ id: "expandable-1", task: "Expandable task" },
				[createMockNode({ id: "child-1", task: "Child" })],
				false,
			)

			render(<SubtaskRow node={node} depth={1} onToggleExpand={onToggleExpand} />)

			const collapsibleRow = screen.getByTestId("subtask-collapsible-row")
			fireEvent.click(collapsibleRow)

			expect(onToggleExpand).toHaveBeenCalledWith("expandable-1")
		})
	})

	describe("expand/collapse behavior", () => {
		it("renders child SubtaskRow components when expanded", () => {
			const node = createMockNode(
				{ id: "parent-1", task: "Parent" },
				[
					createMockNode({ id: "child-1", task: "Child 1" }),
					createMockNode({ id: "child-2", task: "Child 2" }),
				],
				true, // expanded
			)

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			expect(screen.getByTestId("subtask-row-child-1")).toBeInTheDocument()
			expect(screen.getByTestId("subtask-row-child-2")).toBeInTheDocument()
			expect(screen.getByText("Child 1")).toBeInTheDocument()
			expect(screen.getByText("Child 2")).toBeInTheDocument()
		})

		it("keeps collapsed descendants out of the interaction tree", () => {
			const node = createMockNode(
				{ id: "parent-1", task: "Parent" },
				[createMockNode({ id: "child-1", task: "Child 1" })],
				false, // collapsed
			)

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			expect(screen.getByTestId("nested-subtask-list")).toHaveAttribute("hidden")
			expect(screen.queryByTestId("subtask-row-child-1")).not.toBeInTheDocument()
			expect(screen.queryByRole("button", { name: "Open chat: Child 1" })).not.toBeInTheDocument()
		})

		it("exposes descendants when the node is expanded", () => {
			const node = createMockNode(
				{ id: "parent-1", task: "Parent" },
				[createMockNode({ id: "child-1", task: "Child 1" })],
				true, // expanded
			)

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			expect(screen.getByTestId("nested-subtask-list")).not.toHaveAttribute("hidden")
			expect(screen.getByRole("button", { name: "Open chat: Child 1" })).toBeInTheDocument()
		})

		it("renders deeply nested recursive structure when all levels expanded", () => {
			const node = createMockNode(
				{ id: "root", task: "Root" },
				[
					createMockNode(
						{ id: "child", task: "Child" },
						[createMockNode({ id: "grandchild", task: "Grandchild" })],
						true, // child expanded
					),
				],
				true, // root expanded
			)

			render(<SubtaskRow node={node} depth={1} onToggleExpand={vi.fn()} />)

			expect(screen.getByTestId("subtask-row-root")).toBeInTheDocument()
			expect(screen.getByTestId("subtask-row-child")).toBeInTheDocument()
			expect(screen.getByTestId("subtask-row-grandchild")).toBeInTheDocument()
			expect(screen.getByText("Grandchild")).toBeInTheDocument()
		})
	})
})
