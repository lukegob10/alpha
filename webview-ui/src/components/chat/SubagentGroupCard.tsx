import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
	ExternalLink,
	FileDiff,
	LoaderCircle,
	MessageSquareText,
	MoreHorizontal,
	ShieldAlert,
	Square,
	Trash2,
} from "lucide-react"

import type {
	ExtensionMessage,
	SubagentChangeSetAction,
	SubagentChangeSetActionCapability,
	SubagentChangeSetActionResult,
	SubagentGroupState,
	SubagentRunState,
} from "@alpha-code/types"

import {
	getSubagentAttentionKey,
	hasPendingSubagentApproval,
	SubagentTaskLink,
} from "@/components/agents/SubagentTaskLink"
import { cn } from "@src/lib/utils"
import { vscode } from "@src/utils/vscode"
import { ShellStateContext } from "@src/context/ExtensionStateContextStore"

import {
	Button,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Textarea,
} from "../ui"

const activeStatuses = new Set(["pending", "running", "cancelling"])
const MAX_STEERING_MESSAGE_LENGTH = 2_000
let changeSetRequestSequence = 0
const capabilityRefreshMessageTypes = new Set<ExtensionMessage["type"]>([
	"state",
	"messageUpdated",
	"taskMetadataUpdated",
	"taskHistoryItemUpdated",
	"interactionRequired",
])
const getChangeSetActionCapability = (
	capability: SubagentChangeSetActionCapability | undefined,
	action: SubagentChangeSetAction,
) => capability?.actions?.[action] ?? capability

const agentDetail = (agent: SubagentRunState): string => {
	return [agent.role, agent.objective, agent.parentVerification?.message].filter(Boolean).join(" · ")
}

export interface SubagentGroupCardProps {
	group: SubagentGroupState
	parentTaskId?: string
	inputTaskIds?: ReadonlySet<string>
	approvalTaskIds?: ReadonlySet<string>
	onShowTask?: (taskId: string) => void
	presentation?: "transcript" | "dock"
	isVisible?: boolean
}

export const SubagentGroupCard = memo((props: SubagentGroupCardProps) => {
	const {
		group,
		parentTaskId,
		inputTaskIds,
		approvalTaskIds,
		onShowTask,
		presentation: cardPresentation = "transcript",
		isVisible = true,
	} = props
	const { t } = useTranslation("chat")
	const descriptionId = useId()
	const presentation = useContext(ShellStateContext)
	const managedSteeringDrafts = presentation?.managedSteeringDrafts
	const updateManagedSteeringDraft = presentation?.updateManagedSteeringDraft
	const resolvedParentTaskId = parentTaskId ?? group.parentTaskId
	const savedDraft = Object.values(managedSteeringDrafts ?? {}).find(
		(draft) => draft.parentTaskId === resolvedParentTaskId && draft.groupId === group.groupId,
	)
	const isActive = activeStatuses.has(group.status)
	const [steeringTaskId, setSteeringTaskId] = useState<string | undefined>(savedDraft?.taskId)
	const [steeringText, setSteeringText] = useState(savedDraft?.text ?? "")
	const [pendingSteeringRequest, setPendingSteeringRequest] = useState(savedDraft?.pendingRequestId)
	const pendingSteeringRequestRef = useRef(savedDraft?.pendingRequestId)
	const [steeringError, setSteeringError] = useState<string | undefined>(
		savedDraft?.rejected ? t("managedSteering.failed") : undefined,
	)
	const [approvalTaskId, setApprovalTaskId] = useState<string>()
	const [cancelRequestedTaskIds, setCancelRequestedTaskIds] = useState<Set<string>>(() => new Set())
	const [changeSetCapabilities, setChangeSetCapabilities] = useState<
		Record<string, SubagentChangeSetActionCapability>
	>({})
	const [pendingChangeSetActions, setPendingChangeSetActions] = useState<
		Record<string, { action: SubagentChangeSetAction; requestId: string }>
	>({})
	const pendingChangeSetActionsRef = useRef(pendingChangeSetActions)
	const [changeSetActionResults, setChangeSetActionResults] = useState<Record<string, SubagentChangeSetActionResult>>(
		{},
	)
	const [changeSetConfirmation, setChangeSetConfirmation] = useState<{
		action: SubagentChangeSetAction
		changeSetId: string
	}>()
	const actionTriggerRef = useRef<HTMLButtonElement | null>(null)
	const steeringAgent = steeringTaskId ? group.agents.find((agent) => agent.taskId === steeringTaskId) : undefined
	const approvalAgent = approvalTaskId
		? group.agents.find((agent) => agent.taskId === approvalTaskId && hasPendingSubagentApproval(agent))
		: undefined
	const actionableChangeSetIdsKey = useMemo(
		() =>
			JSON.stringify(
				group.agents
					.flatMap((agent) =>
						agent.changeSet && ["pending_review", "conflicted"].includes(agent.changeSet.status)
							? [agent.changeSet.id]
							: [],
					)
					.sort(),
			),
		[group.agents],
	)

	useEffect(() => {
		if (!steeringTaskId) return
		updateManagedSteeringDraft?.(`${resolvedParentTaskId}:${group.groupId}:${steeringTaskId}`, {
			parentTaskId: resolvedParentTaskId,
			groupId: group.groupId,
			taskId: steeringTaskId,
			text: steeringText,
			pendingRequestId: pendingSteeringRequest,
			rejected: Boolean(steeringError),
		})
	}, [
		resolvedParentTaskId,
		group.groupId,
		steeringTaskId,
		steeringText,
		pendingSteeringRequest,
		steeringError,
		updateManagedSteeringDraft,
	])

	useEffect(() => {
		if (steeringTaskId && steeringAgent?.status !== "running") setSteeringError(t("managedSteering.unavailable"))
	}, [steeringAgent?.status, steeringTaskId, t])

	useEffect(() => {
		const handleSteeringResult = (event: MessageEvent<ExtensionMessage>) => {
			const result = event.data?.chatCommandResult
			if (
				event.data?.type !== "chatCommandResult" ||
				result?.command !== "steerSubagent" ||
				result.taskId !== resolvedParentTaskId ||
				result.requestId !== pendingSteeringRequestRef.current
			)
				return
			pendingSteeringRequestRef.current = undefined
			setPendingSteeringRequest(undefined)
			if (result.status === "accepted") {
				const draft = Object.entries(managedSteeringDrafts ?? {}).find(
					([, draft]) =>
						draft.pendingRequestId === result.requestId && draft.parentTaskId === resolvedParentTaskId,
				)
				if (draft) updateManagedSteeringDraft?.(draft[0])
				setSteeringTaskId(undefined)
				setSteeringText("")
				setSteeringError(undefined)
			} else setSteeringError(t("managedSteering.failed"))
		}
		window.addEventListener("message", handleSteeringResult)
		return () => window.removeEventListener("message", handleSteeringResult)
	}, [resolvedParentTaskId, t, managedSteeringDrafts, updateManagedSteeringDraft])

	useEffect(() => {
		if (approvalTaskId && !approvalAgent) setApprovalTaskId(undefined)
	}, [approvalAgent, approvalTaskId])

	useEffect(() => {
		setCancelRequestedTaskIds((current) => {
			const activeTaskIds = new Set(
				group.agents.filter((agent) => activeStatuses.has(agent.status)).map((agent) => agent.taskId),
			)
			const next = new Set([...current].filter((taskId) => activeTaskIds.has(taskId)))
			return next.size === current.size ? current : next
		})
	}, [group.agents])

	const requestChangeSetCapability = useCallback(
		(changeSetId: string) => {
			if (!resolvedParentTaskId) return
			vscode.postMessage({
				type: "requestSubagentChangeSetActionCapability",
				taskId: resolvedParentTaskId,
				groupId: group.groupId,
				changeSetId,
				requestId: `capability:${changeSetId}:${++changeSetRequestSequence}`,
			})
		},
		[group.groupId, resolvedParentTaskId],
	)

	useEffect(() => {
		// Snapshot refreshes may replace every agent without changing this subscription's artifacts.
		const actionableChangeSetIds = new Set<string>(JSON.parse(actionableChangeSetIdsKey))
		if (!resolvedParentTaskId || actionableChangeSetIds.size === 0) return

		const requestAll = () => actionableChangeSetIds.forEach(requestChangeSetCapability)
		if (isVisible) requestAll()
		let refreshTimer: number | undefined
		const handleMessage = (event: MessageEvent) => {
			if (typeof event.data !== "object" || event.data === null) return
			const message = event.data as ExtensionMessage
			if (message.type === "subagentChangeSetActionCapability") {
				const capability = message.subagentChangeSetActionCapability
				if (
					capability?.taskId === resolvedParentTaskId &&
					capability.groupId === group.groupId &&
					actionableChangeSetIds.has(capability.changeSetId)
				) {
					setChangeSetCapabilities((current) => ({
						...current,
						[capability.changeSetId]: capability,
					}))
				}
				return
			}

			if (message.type === "subagentChangeSetActionResult") {
				const result = message.subagentChangeSetActionResult
				if (
					result?.taskId !== resolvedParentTaskId ||
					result.groupId !== group.groupId ||
					!actionableChangeSetIds.has(result.changeSetId)
				) {
					return
				}
				const pending = pendingChangeSetActionsRef.current[result.changeSetId]
				if (message.requestId && pending?.requestId !== message.requestId) return
				const nextPending = { ...pendingChangeSetActionsRef.current }
				delete nextPending[result.changeSetId]
				pendingChangeSetActionsRef.current = nextPending
				setPendingChangeSetActions(nextPending)
				setChangeSetActionResults((current) => ({ ...current, [result.changeSetId]: result }))
				const resultCapability = result.capability
				if (resultCapability) {
					setChangeSetCapabilities((current) => ({
						...current,
						[result.changeSetId]: resultCapability,
					}))
				}
				return
			}

			if (isVisible && capabilityRefreshMessageTypes.has(message.type) && refreshTimer === undefined) {
				// Streaming broadcasts must not postpone a capability refresh indefinitely.
				refreshTimer = window.setTimeout(() => {
					refreshTimer = undefined
					requestAll()
				}, 75)
			}
		}

		window.addEventListener("message", handleMessage)
		return () => {
			window.removeEventListener("message", handleMessage)
			if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
		}
	}, [actionableChangeSetIdsKey, group.groupId, requestChangeSetCapability, resolvedParentTaskId, isVisible])

	const openTask = (agent: SubagentRunState) => {
		if (onShowTask) onShowTask(agent.taskId)
		else vscode.postMessage({ type: "showTaskWithId", text: agent.taskId })
	}
	const openChangeSet = (changeSetId: string) =>
		vscode.postMessage({
			type: "openSubagentChangeSet",
			taskId: resolvedParentTaskId,
			groupId: group.groupId,
			changeSetId,
		})
	const submitChangeSetAction = (action: SubagentChangeSetAction, changeSetId: string) => {
		const capability = getChangeSetActionCapability(changeSetCapabilities[changeSetId], action)
		if (!resolvedParentTaskId || !capability?.allowed || pendingChangeSetActions[changeSetId]) return
		setChangeSetConfirmation({ action, changeSetId })
	}
	const confirmChangeSetAction = () => {
		if (!resolvedParentTaskId || !changeSetConfirmation) return
		const { action, changeSetId } = changeSetConfirmation
		const capability = getChangeSetActionCapability(changeSetCapabilities[changeSetId], action)
		const agent = group.agents.find(
			(candidate) =>
				candidate.changeSet?.id === changeSetId &&
				["pending_review", "conflicted"].includes(candidate.changeSet.status),
		)
		if (!agent || !capability?.allowed || pendingChangeSetActionsRef.current[changeSetId]) return

		const requestId = `${action}:${changeSetId}:${++changeSetRequestSequence}`
		const nextPending = {
			...pendingChangeSetActionsRef.current,
			[changeSetId]: { action, requestId },
		}
		pendingChangeSetActionsRef.current = nextPending
		setPendingChangeSetActions(nextPending)
		setChangeSetActionResults((current) => {
			const next = { ...current }
			delete next[changeSetId]
			return next
		})
		vscode.postMessage({
			type: action === "apply" ? "applySubagentChangeSet" : "discardSubagentChangeSet",
			taskId: resolvedParentTaskId,
			groupId: group.groupId,
			changeSetId,
			requestId,
		})
		setChangeSetConfirmation(undefined)
	}
	const closeSteeringDialog = () => {
		if (pendingSteeringRequestRef.current) return
		if (steeringTaskId) updateManagedSteeringDraft?.(`${resolvedParentTaskId}:${group.groupId}:${steeringTaskId}`)
		setSteeringTaskId(undefined)
		setSteeringText("")
		setSteeringError(undefined)
	}
	const submitSteering = () => {
		const text = steeringText.trim()
		if (
			!steeringAgent ||
			steeringAgent.status !== "running" ||
			!text ||
			text.length > MAX_STEERING_MESSAGE_LENGTH ||
			pendingSteeringRequestRef.current
		)
			return
		const requestId = crypto.randomUUID()
		pendingSteeringRequestRef.current = requestId
		setPendingSteeringRequest(requestId)
		setSteeringError(undefined)
		updateManagedSteeringDraft?.(`${resolvedParentTaskId}:${group.groupId}:${steeringAgent.taskId}`, {
			parentTaskId: resolvedParentTaskId,
			groupId: group.groupId,
			taskId: steeringAgent.taskId,
			text: steeringText,
			pendingRequestId: requestId,
		})
		vscode.postMessage({
			type: "steerSubagent",
			taskId: resolvedParentTaskId,
			groupId: group.groupId,
			subagentTaskId: steeringAgent.taskId,
			text,
			requestId,
		})
	}
	const cancelAgent = (agent: SubagentRunState) => {
		if (!activeStatuses.has(agent.status) || cancelRequestedTaskIds.has(agent.taskId)) return
		setCancelRequestedTaskIds((current) => new Set(current).add(agent.taskId))
		vscode.postMessage({
			type: "cancelSubagent",
			taskId: resolvedParentTaskId,
			groupId: group.groupId,
			subagentTaskId: agent.taskId,
		})
	}
	const respondToApproval = (approved: boolean) => {
		if (!approvalAgent?.pendingApproval) return
		vscode.postMessage({
			type: "respondToSubagentApproval",
			taskId: resolvedParentTaskId,
			groupId: group.groupId,
			subagentTaskId: approvalAgent.taskId,
			approvalId: approvalAgent.pendingApproval.id,
			approved,
		})
		setApprovalTaskId(undefined)
	}
	const changeSetConfirmationAgent = changeSetConfirmation
		? group.agents.find(
				(agent) =>
					agent.changeSet?.id === changeSetConfirmation.changeSetId &&
					["pending_review", "conflicted"].includes(agent.changeSet.status),
			)
		: undefined
	const changeSetConfirmationCapability = changeSetConfirmation
		? getChangeSetActionCapability(
				changeSetCapabilities[changeSetConfirmation.changeSetId],
				changeSetConfirmation.action,
			)
		: undefined
	const canConfirmChangeSetAction = Boolean(
		changeSetConfirmationAgent &&
			changeSetConfirmationCapability?.allowed &&
			changeSetConfirmation &&
			!pendingChangeSetActions[changeSetConfirmation.changeSetId],
	)
	const isApplyConfirmation = changeSetConfirmation?.action === "apply"

	return (
		<>
			<section
				aria-label={`${group.agents.length} sub-agent task${group.agents.length === 1 ? "" : "s"}`}
				className={cn(
					cardPresentation === "dock"
						? "subagent-dock-group min-w-0 break-words rounded-lg"
						: "rounded-lg border border-[var(--border-subtle)] bg-vscode-editor-background/40 p-1",
				)}>
				<div className="flex min-w-0 items-start gap-1">
					<div className="min-w-0 flex-1 space-y-0.5">
						{group.agents.map((agent, agentIndex) => {
							const attentionKey =
								activeStatuses.has(agent.status) && approvalTaskIds?.has(agent.taskId)
									? "subagentRow.attention.approval"
									: getSubagentAttentionKey(agent)
							const terminalReason = activeStatuses.has(agent.status)
								? undefined
								: agent.error ||
									(agent.stopReason && agent.stopReason !== "completed"
										? t(`subagentRow.stopReason.${agent.stopReason}`)
										: undefined)
							const reasonId = terminalReason ? `${descriptionId}-${agentIndex}` : undefined
							const cancelRequested =
								agent.status === "cancelling" || cancelRequestedTaskIds.has(agent.taskId)
							const canMutateChangeSet =
								agent.changeSet && ["pending_review", "conflicted"].includes(agent.changeSet.status)
							const capability = agent.changeSet ? changeSetCapabilities[agent.changeSet.id] : undefined
							const applyCapability = getChangeSetActionCapability(capability, "apply")
							const discardCapability = getChangeSetActionCapability(capability, "discard")
							const capabilityMessage = !applyCapability?.allowed
								? `${discardCapability?.allowed ? "Apply unavailable: " : ""}${applyCapability?.reason ?? "Checking whether the parent is paused…"}`
								: !discardCapability?.allowed
									? `Discard unavailable: ${discardCapability?.reason ?? "Checking whether the parent is paused…"}`
									: undefined
							const pendingAction = agent.changeSet
								? pendingChangeSetActions[agent.changeSet.id]
								: undefined
							const reviewRequired =
								agent.parentVerification?.blocking || agent.parentVerification?.status === "required"
							const taskUnavailable = agent.stopReason === "never_launched"
							const hasChangeSetActions =
								agent.changeSet && !["unavailable", "scope_violation"].includes(agent.changeSet.status)
							const hasGroupStopAction = isActive && group.agents.length > 1 && agentIndex === 0
							const hasOverflowActions =
								!taskUnavailable ||
								hasPendingSubagentApproval(agent) ||
								agent.status === "running" ||
								activeStatuses.has(agent.status) ||
								Boolean(hasChangeSetActions) ||
								reviewRequired ||
								hasGroupStopAction

							return (
								<div key={agent.taskId} className="min-w-0">
									<div className="flex min-w-0 items-center gap-0.5">
										<SubagentTaskLink
											name={agent.nickname}
											status={agent.status}
											modelRoute={agent.modelRoute}
											attention={
												attentionKey
													? t(attentionKey)
													: inputTaskIds?.has(agent.taskId)
														? t("subagentDock.input", { count: 1 })
														: undefined
											}
											detail={taskUnavailable ? agent.error : agentDetail(agent)}
											descriptionId={reasonId}
											disabled={taskUnavailable}
											onOpen={() => openTask(agent)}
											variant={cardPresentation === "dock" ? "dock" : "row"}
										/>
										{hasOverflowActions && (
											<DropdownMenu>
												<DropdownMenuTrigger asChild>
													<button
														type="button"
														aria-label={`Actions for ${agent.nickname}`}
														onPointerDownCapture={(event) => {
															// Radix opens on pointerdown/keydown and can prevent the later click.
															if (event.button === 0 && !event.ctrlKey)
																actionTriggerRef.current = event.currentTarget
														}}
														onKeyDownCapture={(event) => {
															if (["Enter", " ", "ArrowDown"].includes(event.key))
																actionTriggerRef.current = event.currentTarget
														}}
														onClick={(event) => {
															actionTriggerRef.current = event.currentTarget
														}}
														className={cn(
															"inline-flex shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-[var(--alpha-accent-soft)] hover:text-vscode-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder",
															cardPresentation === "dock" ? "size-6" : "size-8",
														)}>
														<MoreHorizontal className="size-4" aria-hidden="true" />
													</button>
												</DropdownMenuTrigger>
												<DropdownMenuContent
													align="end"
													className={cn(
														"w-64",
														cardPresentation === "dock" && "max-w-[calc(100vw-16px)]",
													)}>
													{!taskUnavailable && (
														<DropdownMenuItem onSelect={() => openTask(agent)}>
															<ExternalLink aria-hidden="true" /> Open task
														</DropdownMenuItem>
													)}
													{hasPendingSubagentApproval(agent) && (
														<DropdownMenuItem
															onSelect={() => setApprovalTaskId(agent.taskId)}>
															<ShieldAlert aria-hidden="true" /> Review request
														</DropdownMenuItem>
													)}
													{agent.status === "running" && (
														<DropdownMenuItem
															onSelect={() => {
																setSteeringText("")
																setSteeringTaskId(agent.taskId)
															}}>
															<MessageSquareText aria-hidden="true" /> Steer
														</DropdownMenuItem>
													)}
													{activeStatuses.has(agent.status) && (
														<DropdownMenuItem
															disabled={cancelRequested}
															onSelect={() => cancelAgent(agent)}>
															{cancelRequested ? (
																<LoaderCircle
																	className="animate-spin"
																	aria-hidden="true"
																/>
															) : (
																<Square aria-hidden="true" />
															)}
															{cancelRequested ? "Stopping…" : "Stop"}
														</DropdownMenuItem>
													)}
													{agent.changeSet &&
														!["unavailable", "scope_violation"].includes(
															agent.changeSet.status,
														) && (
															<>
																<DropdownMenuSeparator />
																<DropdownMenuItem
																	onSelect={() => openChangeSet(agent.changeSet!.id)}>
																	<FileDiff aria-hidden="true" /> Open diff
																</DropdownMenuItem>
																{canMutateChangeSet && (
																	<>
																		<DropdownMenuItem
																			disabled={
																				!applyCapability?.allowed ||
																				Boolean(pendingAction)
																			}
																			title={
																				applyCapability?.allowed
																					? undefined
																					: applyCapability?.reason
																			}
																			onSelect={() =>
																				submitChangeSetAction(
																					"apply",
																					agent.changeSet!.id,
																				)
																			}>
																			<FileDiff aria-hidden="true" />
																			{pendingAction?.action === "apply"
																				? "Applying…"
																				: "Apply changes"}
																		</DropdownMenuItem>
																		<DropdownMenuItem
																			disabled={
																				!discardCapability?.allowed ||
																				Boolean(pendingAction)
																			}
																			title={
																				discardCapability?.allowed
																					? undefined
																					: discardCapability?.reason
																			}
																			onSelect={() =>
																				submitChangeSetAction(
																					"discard",
																					agent.changeSet!.id,
																				)
																			}
																			className="text-vscode-errorForeground">
																			<Trash2 aria-hidden="true" />
																			{pendingAction?.action === "discard"
																				? "Discarding…"
																				: "Discard"}
																		</DropdownMenuItem>
																	</>
																)}
																{canMutateChangeSet && capabilityMessage && (
																	<DropdownMenuLabel className="whitespace-normal text-xs font-normal text-vscode-descriptionForeground">
																		{capabilityMessage}
																	</DropdownMenuLabel>
																)}
															</>
														)}
													{reviewRequired && (
														<>
															<DropdownMenuSeparator />
															<DropdownMenuLabel className="whitespace-normal text-xs font-normal text-vscode-descriptionForeground">
																<span className="font-medium text-vscode-foreground">
																	{t(
																		agent.parentVerification?.blocking
																			? "subagentRow.attention.parentAction"
																			: "subagentRow.attention.changes",
																	)}
																</span>
																<br />
																{agent.parentVerification?.message}
															</DropdownMenuLabel>
														</>
													)}
													{isActive && group.agents.length > 1 && agentIndex === 0 && (
														<>
															<DropdownMenuSeparator />
															<DropdownMenuItem
																onSelect={() =>
																	vscode.postMessage({
																		type: "cancelSubagentGroup",
																		taskId: resolvedParentTaskId,
																		groupId: group.groupId,
																	})
																}>
																<Square aria-hidden="true" /> Stop all
															</DropdownMenuItem>
														</>
													)}
												</DropdownMenuContent>
											</DropdownMenu>
										)}
									</div>
									{terminalReason && (
										<p
											id={reasonId}
											className="px-2 pb-1 text-[11px] leading-4 text-vscode-descriptionForeground"
											role="status">
											{terminalReason}
										</p>
									)}
								</div>
							)
						})}
					</div>
				</div>
				{Object.values(changeSetActionResults).map((result) => (
					<div
						key={result.changeSetId}
						className={cn(
							"px-2 py-1 text-[11px]",
							result.success ? "text-vscode-descriptionForeground" : "text-vscode-errorForeground",
						)}
						role={result.success ? "status" : "alert"}>
						{result.message}
					</div>
				))}
			</section>

			<Dialog
				open={isVisible && Boolean(changeSetConfirmation)}
				onOpenChange={(open) => {
					if (!open) setChangeSetConfirmation(undefined)
				}}>
				<DialogContent
					className="max-w-md gap-4 p-5"
					onCloseAutoFocus={(event) => {
						event.preventDefault()
						if (isVisible) actionTriggerRef.current?.focus()
					}}>
					<DialogHeader>
						<DialogTitle>
							{isApplyConfirmation ? "Apply Worker changes?" : "Discard Worker changes?"}
						</DialogTitle>
						<DialogDescription>
							{isApplyConfirmation
								? `Apply ${changeSetConfirmationAgent?.nickname ?? "this Worker"}'s reviewed changes to the parent working tree. This will not stage or commit anything.`
								: `Permanently discard ${changeSetConfirmationAgent?.nickname ?? "this Worker"}'s quarantined proposal without changing the parent working tree.`}
							{changeSetConfirmation && !canConfirmChangeSetAction && (
								<span className="mt-2 block text-vscode-editorWarning-foreground" role="status">
									{changeSetConfirmationAgent
										? (changeSetConfirmationCapability?.reason ??
											"Checking whether the parent is paused…")
										: "This change set is no longer available for review."}
								</span>
							)}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="secondary">
								Cancel
							</Button>
						</DialogClose>
						<Button
							type="button"
							variant="primary"
							disabled={!canConfirmChangeSetAction}
							onClick={confirmChangeSetAction}>
							{isApplyConfirmation ? "Confirm apply" : "Confirm discard"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={isVisible && Boolean(approvalAgent)}
				onOpenChange={(open) => {
					if (!open) setApprovalTaskId(undefined)
				}}>
				<DialogContent
					className="max-w-md gap-4 p-5"
					onCloseAutoFocus={(event) => {
						event.preventDefault()
						if (isVisible) actionTriggerRef.current?.focus()
					}}>
					<DialogHeader>
						<DialogTitle>Review {approvalAgent?.nickname}&apos;s request</DialogTitle>
						<DialogDescription>
							The sub-agent is paused until this operation is approved or denied.
						</DialogDescription>
					</DialogHeader>
					<div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-sunken)] p-3 text-sm">
						<div className="break-words font-medium">{approvalAgent?.pendingApproval?.operation}</div>
						{approvalAgent?.pendingApproval?.scope && (
							<div className="mt-1 break-words text-xs text-vscode-descriptionForeground">
								Scope: {approvalAgent.pendingApproval.scope}
							</div>
						)}
					</div>
					<DialogFooter>
						<Button type="button" variant="secondary" onClick={() => respondToApproval(false)}>
							Deny
						</Button>
						<Button type="button" variant="primary" onClick={() => respondToApproval(true)}>
							Approve
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={isVisible && Boolean(steeringTaskId)}
				onOpenChange={(open) => {
					if (!open) closeSteeringDialog()
				}}>
				<DialogContent
					className="max-w-md gap-4 p-5"
					onCloseAutoFocus={(event) => {
						event.preventDefault()
						if (isVisible) actionTriggerRef.current?.focus()
					}}>
					<DialogHeader>
						<DialogTitle>Steer {steeringAgent?.nickname}</DialogTitle>
						<DialogDescription>
							Send a concise correction or additional context. Authority and write scope do not change.
						</DialogDescription>
					</DialogHeader>
					<form
						className="space-y-4"
						onSubmit={(event) => {
							event.preventDefault()
							submitSteering()
						}}>
						<label htmlFor={`subagent-steering-${steeringAgent?.taskId}`} className="sr-only">
							Steering instruction for {steeringAgent?.nickname}
						</label>
						<Textarea
							id={`subagent-steering-${steeringAgent?.taskId}`}
							autoFocus
							maxLength={MAX_STEERING_MESSAGE_LENGTH}
							rows={5}
							value={steeringText}
							disabled={Boolean(pendingSteeringRequest)}
							onChange={(event) => setSteeringText(event.target.value)}
							placeholder="What should this sub-agent adjust?"
						/>
						<div className="text-right text-xs text-vscode-descriptionForeground" aria-live="off">
							{steeringText.length}/{MAX_STEERING_MESSAGE_LENGTH}
						</div>
						{steeringError && (
							<p role="alert" className="text-xs text-vscode-errorForeground">
								{steeringError}
							</p>
						)}
						<DialogFooter>
							<DialogClose asChild>
								<Button type="button" variant="secondary" disabled={Boolean(pendingSteeringRequest)}>
									Cancel
								</Button>
							</DialogClose>
							<Button
								type="submit"
								variant="primary"
								disabled={
									!steeringText.trim() ||
									steeringAgent?.status !== "running" ||
									Boolean(pendingSteeringRequest)
								}>
								{pendingSteeringRequest ? t("managedSteering.sending") : "Send steering"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</>
	)
})

SubagentGroupCard.displayName = "SubagentGroupCard"
