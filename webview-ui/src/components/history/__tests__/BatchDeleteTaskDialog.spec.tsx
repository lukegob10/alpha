import { render, screen, fireEvent } from "@/utils/test-utils"

import { vscode } from "@/utils/vscode"

import { BatchDeleteTaskDialog } from "../BatchDeleteTaskDialog"

vi.mock("@/utils/vscode")

describe("BatchDeleteTaskDialog", () => {
	const mockTaskIds = ["task-1", "task-2", "task-3"]
	const mockOnOpenChange = vi.fn()

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("renders dialog with correct content", () => {
		render(<BatchDeleteTaskDialog taskIds={mockTaskIds} open={true} onOpenChange={mockOnOpenChange} />)

		expect(screen.getByText("Delete Tasks")).toBeInTheDocument()
		expect(screen.getByText("Permanently delete the 3 selected tasks?")).toBeInTheDocument()
		expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
			/permanently removes it and all its subtasks/,
		)
		expect(screen.getByText("Cancel")).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument()
	})

	it("calls vscode.postMessage when delete is confirmed", () => {
		render(<BatchDeleteTaskDialog taskIds={mockTaskIds} open={true} onOpenChange={mockOnOpenChange} />)

		const deleteButton = screen.getByRole("button", { name: "Delete" })
		fireEvent.click(deleteButton)

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "deleteMultipleTasksWithIds",
			ids: mockTaskIds,
		})
		expect(mockOnOpenChange).toHaveBeenCalledWith(false)
	})

	it("calls onOpenChange when cancel is clicked", () => {
		render(<BatchDeleteTaskDialog taskIds={mockTaskIds} open={true} onOpenChange={mockOnOpenChange} />)

		const cancelButton = screen.getByText("Cancel")
		fireEvent.click(cancelButton)

		expect(vscode.postMessage).not.toHaveBeenCalled()
		expect(mockOnOpenChange).toHaveBeenCalledWith(false)
	})

	it("does not call vscode.postMessage when taskIds is empty", () => {
		render(<BatchDeleteTaskDialog taskIds={[]} open={true} onOpenChange={mockOnOpenChange} />)

		const deleteButton = screen.getByRole("button", { name: "Delete" })
		fireEvent.click(deleteButton)

		expect(vscode.postMessage).not.toHaveBeenCalled()
		expect(mockOnOpenChange).toHaveBeenCalledWith(false)
	})

	it("renders with correct task count in messages", () => {
		const singleTaskId = ["task-1"]
		render(<BatchDeleteTaskDialog taskIds={singleTaskId} open={true} onOpenChange={mockOnOpenChange} />)

		expect(screen.getByText("Permanently delete the selected task?")).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument()
	})

	it("renders trash icon in delete button", () => {
		render(<BatchDeleteTaskDialog taskIds={mockTaskIds} open={true} onOpenChange={mockOnOpenChange} />)

		const deleteButton = screen.getByRole("button", { name: "Delete" })
		const trashIcon = deleteButton.querySelector(".codicon-trash")
		expect(trashIcon).toBeInTheDocument()
	})
})
