import { t } from "i18next"
import { ArrowRight, Check, ListChecks, SquareDashed } from "lucide-react"
import { useState } from "react"
import { ActivityStep } from "./ActivityStep"
import type { TranscriptTodo } from "./utils/toolPresentation"

interface TodoChangeDisplayProps {
	previousTodos: TranscriptTodo[]
	newTodos: TranscriptTodo[]
}

function getTodoIcon(status?: string) {
	switch (status) {
		case "completed":
			return <Check className="size-3 mt-1 shrink-0" />
		case "in_progress":
			return <ArrowRight className="size-3 mt-1 shrink-0" />
		default:
			return <SquareDashed className="size-3 mt-1 shrink-0" />
	}
}

function getVisibleChanges(previousTodos: TranscriptTodo[], newTodos: TranscriptTodo[]): TranscriptTodo[] {
	if (!previousTodos.length) return newTodos

	// Reserve exact IDs first. Saved steps can lack IDs, and the checklist parser changes a step's ID with its status.
	const currentIds = new Set(newTodos.map((todo) => todo.id))
	const previousById = new Map<string, TranscriptTodo>()
	const previousCounts = { completed: new Map<string, number>(), in_progress: new Map<string, number>() }
	for (const todo of previousTodos) {
		const { id, status, content } = todo
		if (id && currentIds.has(id) && !previousById.has(id)) {
			previousById.set(id, todo)
		} else if (status === "completed" || status === "in_progress") {
			const counts = previousCounts[status]
			counts.set(content, (counts.get(content) ?? 0) + 1)
		}
	}

	return newTodos.filter(({ id, content, status }) => {
		const previous = id ? previousById.get(id) : undefined
		if (id) previousById.delete(id)
		if (status !== "completed" && status !== "in_progress") return false
		if (previous) return previous.status !== status
		const counts = previousCounts[status]
		const matches = counts.get(content) ?? 0
		if (!matches) return true
		counts.set(content, matches - 1)
		return false
	})
}

export function TodoChangeDisplay({ previousTodos, newTodos }: TodoChangeDisplayProps) {
	const [isExpanded, setIsExpanded] = useState(false)
	const todosToDisplay = getVisibleChanges(previousTodos, newTodos)

	// If no todos to display, don't render anything
	if (todosToDisplay.length === 0) {
		return null
	}

	return (
		<div data-todo-changes className="overflow-hidden">
			<ActivityStep
				isExpanded={isExpanded}
				onToggleExpand={() => setIsExpanded((value) => !value)}
				summary={
					<>
						<ListChecks className="size-4 shrink-0" />
						<span>{t("chat:todo.updated")}</span>
					</>
				}>
				<div className="pl-1 pr-1 pt-1 font-light leading-normal">
					<ul className="list-none space-y-1 my-1">
						{todosToDisplay.map((todo, index) => {
							const status = todo.status
							const icon = getTodoIcon(status)
							return (
								<li
									key={`${index}-${todo.id || todo.content}`}
									className={`flex flex-row gap-2 items-start ${
										status === "in_progress" ? "text-vscode-charts-yellow" : ""
									}`}>
									{icon}
									<span>{todo.content}</span>
								</li>
							)
						})}
					</ul>
				</div>
			</ActivityStep>
		</div>
	)
}
