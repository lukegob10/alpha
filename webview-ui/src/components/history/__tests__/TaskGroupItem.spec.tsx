import { render, screen, fireEvent, within } from "@/utils/test-utils"

import TaskGroupItem from "../TaskGroupItem"
import type { TaskGroup, DisplayHistoryItem, SubtaskTreeNode } from "../types"

vi.mock("@src/utils/vscode")
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) => {
			if (key === "history:subtasks" && options?.count !== undefined) {
				return `${options.count} Subtask${options.count === 1 ? "" : "s"}`
			}
			if (key === "history:subtaskTag") return "Subtask: "
			return key
		},
	}),
}))

vi.mock("@/utils/format", () => ({
	formatTimeAgo: vi.fn(() => "2 hours ago"),
	formatDate: vi.fn(() => "January 15 at 2:30 PM"),
	formatLargeNumber: vi.fn((num: number) => num.toString()),
}))

const createMockDisplayHistoryItem = (overrides: Partial<DisplayHistoryItem> = {}): DisplayHistoryItem => ({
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

const createMockSubtaskNode = (
	itemOverrides: Partial<DisplayHistoryItem> = {},
	children: SubtaskTreeNode[] = [],
	isExpanded = false,
): SubtaskTreeNode => ({
	item: createMockDisplayHistoryItem(itemOverrides),
	children,
	isExpanded,
})

const createMockGroup = (overrides: Partial<TaskGroup> = {}): TaskGroup => ({
	parent: createMockDisplayHistoryItem({ id: "parent-1", task: "Parent task" }),
	subtasks: [],
	isExpanded: false,
	...overrides,
})

describe("TaskGroupItem", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	describe("parent task rendering", () => {
		it("renders parent task content", () => {
			const group = createMockGroup({
				parent: createMockDisplayHistoryItem({
					id: "parent-1",
					task: "Test parent task content",
				}),
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			expect(screen.getByText("Test parent task content")).toBeInTheDocument()
		})

		it("renders group container with correct test id", () => {
			const group = createMockGroup({
				parent: createMockDisplayHistoryItem({ id: "my-parent-id" }),
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			expect(screen.getByTestId("task-group-my-parent-id")).toBeInTheDocument()
		})

		it("renders a compact row without a card surface and includes its age", () => {
			const group = createMockGroup()

			render(
				<TaskGroupItem
					group={group}
					variant="compact"
					onToggleExpand={vi.fn()}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			expect(screen.getByTestId("task-group-parent-1")).not.toHaveClass("surface-raised")
			expect(screen.getByTestId("task-item-parent-1")).toHaveAttribute("data-contained", "true")
			expect(screen.getByTestId("task-item-parent-1")).not.toHaveClass("surface-raised")
			expect(screen.getByTestId("task-time-ago")).toHaveTextContent("history:age.now")
			expect(screen.getByTestId("task-time-ago")).toHaveAttribute("aria-label", "2 hours ago")
		})
	})

	describe("subtask count display", () => {
		it("shows correct subtask count", () => {
			const group = createMockGroup({
				subtasks: [
					createMockSubtaskNode({ id: "child-1", task: "Child 1" }),
					createMockSubtaskNode({ id: "child-2", task: "Child 2" }),
					createMockSubtaskNode({ id: "child-3", task: "Child 3" }),
				],
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			expect(screen.getByText("3 Subtasks")).toBeInTheDocument()
		})

		it("shows singular subtask text for single subtask", () => {
			const group = createMockGroup({
				subtasks: [createMockSubtaskNode({ id: "child-1", task: "Child 1" })],
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			expect(screen.getByText("1 Subtask")).toBeInTheDocument()
		})

		it("does not show subtask row when no subtasks", () => {
			const group = createMockGroup({ subtasks: [] })

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			expect(screen.queryByTestId("subtask-collapsible-row")).not.toBeInTheDocument()
		})

		it("renders correct total subtask count with nested children", () => {
			const group = createMockGroup({
				subtasks: [
					createMockSubtaskNode({ id: "child-1", task: "Child 1" }, [
						createMockSubtaskNode({ id: "grandchild-1", task: "Grandchild 1" }),
						createMockSubtaskNode({ id: "grandchild-2", task: "Grandchild 2" }),
					]),
					createMockSubtaskNode({ id: "child-2", task: "Child 2" }),
				],
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			// 2 direct children + 2 grandchildren = 4 total
			expect(screen.getByText("4 Subtasks")).toBeInTheDocument()
		})
	})

	describe("expand/collapse behavior", () => {
		it("mounts only expanded branches of a 420-descendant history tree", () => {
			const subtasks = Array.from({ length: 20 }, (_, branch) =>
				createMockSubtaskNode(
					{ id: `branch-${branch}`, task: `Branch ${branch}` },
					Array.from({ length: 20 }, (_, leaf) =>
						createMockSubtaskNode({ id: `leaf-${branch}-${leaf}`, task: `Leaf ${branch}-${leaf}` }),
					),
				),
			)
			const group = createMockGroup({ subtasks })
			const expandedGroup = {
				...group,
				isExpanded: true,
				subtasks: subtasks.map((node, index) => (index === 0 ? { ...node, isExpanded: true } : node)),
			}
			const onOpenTask = vi.fn()
			const onToggleExpand = vi.fn()
			const onToggleSubtaskExpand = vi.fn()
			const selectedTaskIds = new Set(["leaf-0-0"])
			const view = (nextGroup: TaskGroup, isSelectionMode = true) => (
				<TaskGroupItem
					group={nextGroup}
					variant="compact"
					isSelectionMode={isSelectionMode}
					selectedTaskIds={selectedTaskIds}
					onOpenTask={onOpenTask}
					onToggleExpand={onToggleExpand}
					onToggleSubtaskExpand={onToggleSubtaskExpand}
				/>
			)
			const { rerender } = render(view(group))
			const mountedSubtasks = () => screen.queryAllByTestId(/^subtask-row-/).length

			expect(mountedSubtasks()).toBe(0)
			expect(screen.getByTestId("subtask-list")).toHaveAttribute("hidden")
			expect(screen.getByText("420 Subtasks")).toBeInTheDocument()

			rerender(view({ ...group, isExpanded: true }))
			expect(mountedSubtasks()).toBe(20)
			rerender(view(expandedGroup))
			expect(mountedSubtasks()).toBe(40)

			rerender(view({ ...expandedGroup, isExpanded: false }))
			expect(mountedSubtasks()).toBe(0)
			rerender(view(expandedGroup))
			expect(mountedSubtasks()).toBe(40)
			expect(screen.getByTestId("subtask-item-row-leaf-0-0")).toHaveAttribute("data-selected", "true")

			rerender(view(expandedGroup, false))
			fireEvent.click(
				within(screen.getByTestId("subtask-item-row-leaf-0-0")).getByRole("button", {
					name: "history:openChat",
				}),
			)
			expect(onOpenTask).toHaveBeenCalledTimes(1)
			expect(onOpenTask).toHaveBeenCalledWith("leaf-0-0", expect.any(String))
		})

		it("keeps compact child history expandable", () => {
			const onToggleExpand = vi.fn()
			const group = createMockGroup({
				subtasks: [createMockSubtaskNode({ id: "child-1", task: "Compact child" })],
			})

			render(
				<TaskGroupItem
					group={group}
					variant="compact"
					onToggleExpand={onToggleExpand}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			fireEvent.click(screen.getByRole("button", { name: "history:expandSubtasks" }))

			expect(onToggleExpand).toHaveBeenCalledTimes(1)
		})

		it("calls onToggleExpand when chevron row is clicked", () => {
			const onToggleExpand = vi.fn()
			const group = createMockGroup({
				subtasks: [createMockSubtaskNode({ id: "child-1", task: "Child 1" })],
			})

			render(
				<TaskGroupItem
					group={group}
					variant="full"
					onToggleExpand={onToggleExpand}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			const collapsibleRow = screen.getByTestId("subtask-collapsible-row")
			fireEvent.click(collapsibleRow)

			expect(onToggleExpand).toHaveBeenCalledTimes(1)
		})

		it("shows subtasks when expanded", () => {
			const group = createMockGroup({
				isExpanded: true,
				subtasks: [
					createMockSubtaskNode({ id: "child-1", task: "Subtask content 1" }),
					createMockSubtaskNode({ id: "child-2", task: "Subtask content 2" }),
				],
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			expect(screen.getByTestId("subtask-list")).toBeInTheDocument()
			expect(screen.getByText("Subtask content 1")).toBeInTheDocument()
			expect(screen.getByText("Subtask content 2")).toBeInTheDocument()
		})

		it("keeps collapsed subtasks out of the interaction tree", () => {
			const group = createMockGroup({
				isExpanded: false,
				subtasks: [createMockSubtaskNode({ id: "child-1", task: "Subtask content" })],
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			const subtaskList = screen.getByTestId("subtask-list")
			expect(subtaskList).toBeInTheDocument()
			expect(subtaskList).toHaveAttribute("hidden")
			expect(screen.queryByRole("button", { name: "Open task: Subtask content" })).not.toBeInTheDocument()
		})

		it("connects the disclosure control to the subtask region", () => {
			const group = createMockGroup({
				parent: createMockDisplayHistoryItem({ id: "parent-42" }),
				subtasks: [createMockSubtaskNode({ id: "child-1", task: "Child 1" })],
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			const disclosure = screen.getByTestId("subtask-collapsible-row")
			expect(disclosure).toHaveAttribute("aria-controls", "task-group-parent-42-subtasks")
			expect(disclosure).toHaveAttribute("aria-expanded", "false")
		})

		it("renders nested subtask when a node has children and is expanded", () => {
			const group = createMockGroup({
				isExpanded: true,
				subtasks: [
					createMockSubtaskNode(
						{ id: "child-1", task: "Parent subtask" },
						[createMockSubtaskNode({ id: "grandchild-1", task: "Nested subtask" })],
						true, // child-1 is expanded
					),
				],
			})

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			expect(screen.getByText("Parent subtask")).toBeInTheDocument()
			expect(screen.getByText("Nested subtask")).toBeInTheDocument()
			expect(screen.getByTestId("subtask-row-grandchild-1")).toBeInTheDocument()
		})
	})

	describe("selection mode", () => {
		it("handles selection mode correctly", () => {
			const onToggleSelection = vi.fn()
			const group = createMockGroup({
				parent: createMockDisplayHistoryItem({ id: "parent-1" }),
			})

			render(
				<TaskGroupItem
					group={group}
					variant="full"
					isSelectionMode={true}
					isSelected={false}
					onToggleSelection={onToggleSelection}
					onToggleExpand={vi.fn()}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			const checkbox = screen.getByRole("checkbox")
			fireEvent.click(checkbox)

			expect(onToggleSelection).toHaveBeenCalledWith("parent-1", true)
		})

		it("shows selected state when isSelected is true", () => {
			const group = createMockGroup({
				parent: createMockDisplayHistoryItem({ id: "parent-1" }),
			})

			render(
				<TaskGroupItem
					group={group}
					variant="full"
					isSelectionMode={true}
					isSelected={true}
					onToggleSelection={vi.fn()}
					onToggleExpand={vi.fn()}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			const checkbox = screen.getByRole("checkbox")
			// Radix checkbox uses data-state instead of checked attribute
			expect(checkbox).toHaveAttribute("data-state", "checked")
		})
	})

	describe("variant handling", () => {
		it("passes compact variant to TaskItem", () => {
			const group = createMockGroup()

			render(
				<TaskGroupItem
					group={group}
					variant="compact"
					onToggleExpand={vi.fn()}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			// TaskItem should be rendered with compact styling
			const taskItem = screen.getByTestId("task-item-parent-1")
			expect(taskItem).toBeInTheDocument()
		})

		it("passes full variant to TaskItem", () => {
			const group = createMockGroup()

			render(
				<TaskGroupItem group={group} variant="full" onToggleExpand={vi.fn()} onToggleSubtaskExpand={vi.fn()} />,
			)

			const taskItem = screen.getByTestId("task-item-parent-1")
			expect(taskItem).toBeInTheDocument()
		})
	})

	describe("delete handling", () => {
		it("passes onDelete to TaskItem", () => {
			const onDelete = vi.fn()
			const group = createMockGroup({
				parent: createMockDisplayHistoryItem({ id: "parent-1", task: "Parent task" }),
			})

			render(
				<TaskGroupItem
					group={group}
					variant="full"
					onDelete={onDelete}
					onToggleExpand={vi.fn()}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			// Delete button uses "delete-task-button" as testid
			const deleteButton = screen.getByTestId("delete-task-button")
			fireEvent.click(deleteButton)

			expect(onDelete).toHaveBeenCalledWith("parent-1")
		})
	})

	describe("workspace display", () => {
		it("passes showWorkspace to TaskItem", () => {
			const group = createMockGroup({
				parent: createMockDisplayHistoryItem({
					id: "parent-1",
					workspace: "/test/workspace/path",
				}),
			})

			render(
				<TaskGroupItem
					group={group}
					variant="full"
					showWorkspace={true}
					onToggleExpand={vi.fn()}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			// Workspace should be displayed in TaskItem
			const taskItem = screen.getByTestId("task-item-parent-1")
			expect(taskItem).toBeInTheDocument()
			// Check that workspace folder is shown
			expect(screen.getByText("/test/workspace/path")).toBeInTheDocument()
		})
	})

	describe("custom className", () => {
		it("applies custom className to container", () => {
			const group = createMockGroup()

			render(
				<TaskGroupItem
					group={group}
					variant="full"
					className="custom-class"
					onToggleExpand={vi.fn()}
					onToggleSubtaskExpand={vi.fn()}
				/>,
			)

			const container = screen.getByTestId("task-group-parent-1")
			expect(container).toHaveClass("custom-class")
		})
	})
})
