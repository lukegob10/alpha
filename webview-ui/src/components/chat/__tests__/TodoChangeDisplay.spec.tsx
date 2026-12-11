import { fireEvent, render, screen } from "@/utils/test-utils"
import { TodoChangeDisplay } from "../TodoChangeDisplay"

describe("TodoChangeDisplay", () => {
	it("shows a newly completed historical step when the steps have no IDs", () => {
		render(
			<TodoChangeDisplay
				previousTodos={[
					{ content: "Build", status: "completed" },
					{ content: "Test", status: "pending" },
				]}
				newTodos={[
					{ content: "Build", status: "completed" },
					{ content: "Test", status: "completed" },
				]}
			/>,
		)
		fireEvent.click(screen.getByRole("button", { expanded: false }))
		expect(screen.getByText("Test")).toBeVisible()
		expect(screen.queryByText("Build")).toBeNull()
	})

	it("shows the next completed occurrence of a repeated step exactly once", () => {
		render(
			<TodoChangeDisplay
				previousTodos={[
					{ id: "completed-hash", content: "Run tests", status: "completed" },
					{ id: "pending-hash", content: "Run tests", status: "pending" },
				]}
				newTodos={[
					{ id: "completed-hash", content: "Run tests", status: "completed" },
					{ id: "completed-hash-2", content: "Run tests", status: "completed" },
				]}
			/>,
		)
		fireEvent.click(screen.getByRole("button", { expanded: false }))
		expect(screen.getAllByText("Run tests")).toHaveLength(1)
	})

	it("scans a long unchanged plan a bounded number of times", () => {
		const newTodos = Array.from({ length: 1_000 }, (_, index) => ({
			id: `id-${index}`,
			content: `Step ${index}`,
			status: "completed",
		}))
		let idReads = 0
		const previousTodos = newTodos.map((todo) => ({
			...todo,
			get id() {
				idReads++
				return todo.id
			},
		}))
		render(<TodoChangeDisplay previousTodos={previousTodos} newTodos={newTodos} />)
		expect(screen.queryByRole("button")).toBeNull()
		expect(idReads).toBeLessThanOrEqual(8 * previousTodos.length)
	})
})
