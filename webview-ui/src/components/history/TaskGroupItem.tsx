import { memo } from "react"
import { cn } from "@/lib/utils"
import { useAppTranslation } from "@/i18n/TranslationContext"
import type { TaskGroup } from "./types"
import { countAllSubtasks } from "./types"
import TaskItem from "./TaskItem"
import SubtaskCollapsibleRow from "./SubtaskCollapsibleRow"
import SubtaskRow from "./SubtaskRow"
import type { OpenHistoryTask } from "./useTaskOpeningFeedback"

interface TaskGroupItemProps {
	/** The task group to render */
	group: TaskGroup
	/** Display variant - compact (preview) or full (history view) */
	variant: "compact" | "full"
	/** Whether to show workspace info */
	showWorkspace?: boolean
	/** Whether selection mode is active */
	isSelectionMode?: boolean
	/** Whether this group's parent is selected */
	isSelected?: boolean
	selectedTaskIds?: ReadonlySet<string>
	/** Callback when selection state changes */
	onToggleSelection?: (taskId: string, isSelected: boolean) => void
	/** Callback when delete is requested */
	onDelete?: (taskId: string) => void
	onOpenTask?: OpenHistoryTask
	/** Callback when the parent group expand/collapse is toggled */
	onToggleExpand: () => void
	/** Callback when a nested subtask node expand/collapse is toggled */
	onToggleSubtaskExpand: (taskId: string) => void
	/** Optional className for styling */
	className?: string
}

/**
 * Renders a task group consisting of a parent task and its collapsible subtask tree.
 * When expanded, shows recursively nested subtask rows.
 */
const TaskGroupItem = ({
	group,
	variant,
	showWorkspace = false,
	isSelectionMode = false,
	isSelected = false,
	selectedTaskIds,
	onToggleSelection,
	onDelete,
	onOpenTask,
	onToggleExpand,
	onToggleSubtaskExpand,
	className,
}: TaskGroupItemProps) => {
	const { t } = useAppTranslation()
	const { parent, subtasks, isExpanded } = group
	const hasSubtasks = subtasks.length > 0
	const totalSubtaskCount = hasSubtasks ? countAllSubtasks(subtasks) : 0
	const subtaskListId = `task-group-${parent.id}-subtasks`

	return (
		<div
			data-testid={`task-group-${parent.id}`}
			data-state={hasSubtasks && isExpanded ? "expanded" : "collapsed"}
			className={cn(
				variant === "compact"
					? "min-w-0"
					: "surface-raised overflow-hidden rounded-2xl transition-[border-color,box-shadow] duration-150 hover:border-[var(--border-accent)]",
				variant === "full" && hasSubtasks && isExpanded && "border-[var(--border-accent)]",
				className,
			)}>
			{/* Parent task */}
			<TaskItem
				item={parent}
				variant={variant}
				showWorkspace={showWorkspace}
				isSelectionMode={isSelectionMode}
				isSelected={isSelected}
				onToggleSelection={onToggleSelection}
				onDelete={onDelete}
				onOpenTask={onOpenTask}
				hasSubtasks={hasSubtasks}
				contained
			/>

			{/* Subtask collapsible row — shows total recursive count */}
			{hasSubtasks && (
				<SubtaskCollapsibleRow
					count={totalSubtaskCount}
					isExpanded={isExpanded}
					onToggle={onToggleExpand}
					controlsId={subtaskListId}
					compact={variant === "compact"}
				/>
			)}

			{/* Expanded subtask tree */}
			{hasSubtasks && (
				<div
					id={subtaskListId}
					data-testid="subtask-list"
					role="group"
					aria-label={t("history:subtasks", { count: totalSubtaskCount })}
					hidden={!isExpanded}
					className="overflow-hidden border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--surface-sunken)_88%,transparent)] py-1.5">
					{isExpanded &&
						subtasks.map((node) => (
							<SubtaskRow
								key={node.item.id}
								node={node}
								depth={1}
								onToggleExpand={onToggleSubtaskExpand}
								isSelectionMode={isSelectionMode}
								selectedTaskIds={selectedTaskIds}
								onToggleSelection={onToggleSelection}
								onDelete={onDelete}
								onOpenTask={onOpenTask}
							/>
						))}
				</div>
			)}
		</div>
	)
}

export default memo(TaskGroupItem)
