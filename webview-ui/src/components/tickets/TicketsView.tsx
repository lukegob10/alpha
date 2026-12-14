import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react"
import { ChevronRight } from "lucide-react"
import { useTranslation } from "react-i18next"
import {
	ticketSchema,
	ticketIdSchema,
	ticketTargetSchema,
	ticketStatusOrder,
	ticketTypeSchema,
	ticketPrioritySchema,
	ticketOverviewSchema,
	ticketTransferResultSchema,
	type TicketOverview as TicketOverviewData,
	type TicketImportPreview,
	type TicketRelations,
	type TicketType,
	type TicketTarget,
	type Ticket,
	type TicketFields,
	type TicketList,
	type TicketRequest,
	type TicketResponse,
	type TicketStatus,
	type TicketSummary,
} from "@alpha-code/types"
import { vscode } from "../../utils/vscode"
import i18n from "../../i18n/setup"
import { TicketReader } from "./TicketReader"
import { TicketListView } from "./TicketListView"
import { TicketOverview } from "./TicketOverview"
import { TicketExportDialog, TicketImportDialog, type TicketExportScope } from "./TicketTransfer"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "../ui/alert-dialog"
import "./tickets.css"
import "./ticket-types.css"
import "./ticket-list.css"
import "./ticket-detail.css"

const empty: TicketFields = { name: "", description: "", context: "", successCriteria: "", implementationSummary: "" }
const statuses: TicketStatus[] = ticketStatusOrder
type Draft = TicketFields & { status: TicketStatus; parentId?: string; creationId?: string }
type StoredState = {
	project: string
	ticket?: Ticket
	draft?: Draft
	editing?: boolean
	query?: string
	typeFilter?: TicketType | "untagged"
	offset?: number
	view?: "overview" | "tickets"
}
type Result = Extract<TicketResponse, { type: "ticketResponse" }>["result"]

const ticketDraft = (ticket: Ticket): Draft => ({
	name: ticket.name,
	type: ticket.type,
	priority: ticket.priority,
	description: ticket.description,
	context: ticket.context,
	successCriteria: ticket.successCriteria,
	implementationSummary: ticket.implementationSummary,
	status: ticket.status,
	parentId: ticket.parentId,
})

export default function TicketsView() {
	const { t } = useTranslation("tickets")
	const initial = useRef(vscode.getState() as StoredState | undefined).current
	const [projects, setProjects] = useState<{ id: string; name: string }[]>([])
	const [projectsLoaded, setProjectsLoaded] = useState(false)
	const [project, setProject] = useState(initial?.project ?? "")
	// Existing saved views keep their list-first navigation until explicitly changed.
	const [view, setView] = useState<"overview" | "tickets">(initial?.view ?? (initial ? "tickets" : "overview"))
	const [overview, setOverview] = useState<TicketOverviewData>()
	const [overviewLoading, setOverviewLoading] = useState(false)
	const [overviewError, setOverviewError] = useState("")
	const [selectedIds, setSelectedIds] = useState<string[]>([])
	const [exportOpen, setExportOpen] = useState(false)
	const [importPreview, setImportPreview] = useState<TicketImportPreview>()
	const importProject = useRef("")
	// Renew the timer even when consecutive transfers produce identical notice text.
	const [transferMessage, setTransferMessage] = useState<{ text: string }>()
	const [importRecovery, setImportRecovery] = useState(false)
	const importNeedsReload = useRef(false)
	const [ticket, setTicket] = useState<Ticket | undefined>(initial?.ticket)
	const [draft, setDraft] = useState<Draft | undefined>(() => {
		if (initial?.ticket) return initial.draft ?? ticketDraft(initial.ticket)
		if (!initial?.draft) return undefined
		const creationId = ticketIdSchema.safeParse(initial.draft.creationId).data ?? crypto.randomUUID()
		return { ...initial.draft, creationId }
	})
	const [editing, setEditing] = useState(
		initial?.editing ??
			(!!initial?.draft &&
				(!initial.ticket ||
					Object.entries(initial.draft).some(
						([key, value]) => initial.ticket?.[key as keyof Ticket] !== value,
					))),
	)
	const [list, setList] = useState<TicketList>({ tickets: [], total: 0, invalidFiles: [] })
	const [listLoading, setListLoading] = useState(true)
	const [listError, setListError] = useState("")
	const [projectLoadError, setProjectLoadError] = useState("")
	const loadError = [projectLoadError, listError].filter(Boolean).join(" ")
	const [relations, setRelations] = useState<TicketRelations>({ children: [] })
	const [relationsLoading, setRelationsLoading] = useState(true)
	const [relationsError, setRelationsError] = useState("")
	const projectAvailable = projects.some((item) => item.id === project)
	const [query, setQuery] = useState(initial?.query ?? "")
	const [typeFilter, setTypeFilter] = useState<StoredState["typeFilter"]>(initial?.typeFilter)
	const [offset, setOffset] = useState(initial?.offset ?? 0)
	const [collapsedStatuses, setCollapsedStatuses] = useState<TicketStatus[]>([])
	const [error, setError] = useState("")
	const [busy, setBusy] = useState(false)
	const [pendingStatusId, setPendingStatusId] = useState<string>()
	const pendingStatusRef = useRef<string>()
	const [statusError, setStatusError] = useState<{ id: string; message: string }>()
	const [parentQuery, setParentQuery] = useState("")
	const running = useRef(false)
	const mounted = useRef(true)
	const [deleteTarget, setDeleteTarget] = useState<{ project: string; ticket: Ticket }>()
	const deleteTrigger = useRef<HTMLButtonElement>()
	const [navigation, setNavigation] = useState<TicketTarget>()
	const navigate = useRef<(target: TicketTarget) => void>(() => {})
	const [refresh, setRefresh] = useState(0)
	const [changed, setChanged] = useState(false)
	const [discard, setDiscard] = useState<(() => void) | undefined>()
	const sequence = useRef(0)
	const ticketChangeSequence = useRef(0)
	const listSequence = useRef(0)
	const page = useRef<HTMLDivElement>(null)
	const listScroll = useRef(0)
	const returnToTicket = useRef(initial?.ticket?.id)
	const showingDetail = !!(ticket || draft)
	const pending = useRef(
		new Map<
			string,
			{ resolve: (result: Result) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
		>(),
	)
	const baseline = ticket && ticketDraft(ticket)
	const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(baseline)
	const latest = useRef({ project, dirty, id: ticket?.id, revision: ticket?.revision, list })
	latest.current = { project, dirty, id: ticket?.id, revision: ticket?.revision, list }

	const request = useCallback(
		(operation: TicketRequest["operation"], targetProject = latest.current.project) =>
			new Promise<Result>((resolve, reject) => {
				const requestId = operation.action === "create" ? crypto.randomUUID() : String(++sequence.current)
				const timer = setTimeout(
					() => {
						pending.current.delete(requestId)
						reject(new Error(i18n.t("tickets:timeout")))
					},
					operation.action === "previewImport" || operation.action === "export" ? 600000 : 60000,
				)
				pending.current.set(requestId, { resolve, reject, timer })
				vscode.postTicketMessage({ type: "ticketRequest", requestId, project: targetProject, operation })
			}),
		[],
	)
	const reconcileTicketChange = useCallback(
		(targetProject: string, ticketId: string, expectedRevision?: string) => {
			const currentSequence = ++ticketChangeSequence.current
			const isCurrent = () =>
				mounted.current &&
				currentSequence === ticketChangeSequence.current &&
				latest.current.project === targetProject &&
				latest.current.id === ticketId

			void request({ action: "read", id: ticketId }, targetProject)
				.then((result) => {
					if (!isCurrent()) return
					const parsed = ticketSchema.safeParse(result)
					if (!parsed.success || parsed.data.id !== ticketId) {
						setChanged(true)
						return
					}
					const knownRevision = expectedRevision ?? latest.current.revision
					setChanged(!knownRevision || parsed.data.revision !== knownRevision)
				})
				.catch(() => {
					if (isCurrent()) setChanged(true)
				})
		},
		[request],
	)

	useEffect(() => {
		mounted.current = true
		const receive = (event: MessageEvent<TicketResponse>) => {
			const message = event.data
			if (message.type === "ticketOpen") {
				const target = ticketTargetSchema.safeParse(message.target)
				if (target.success) {
					setNavigation(target.data)
					vscode.postTicketMessage({ type: "ticketOpenAccepted", requestId: message.requestId })
				}
			} else if (message.type === "ticketProjects") {
				setProjects(message.projects)
				setProjectsLoaded(true)
				setProjectLoadError(message.error ?? "")
				if (message.error && !message.projects.length) {
					setListLoading(false)
				} else {
					setRefresh((value) => value + 1)
					if (importNeedsReload.current) {
						importNeedsReload.current = false
						setImportRecovery(false)
						setError("")
					}
				}
				void i18n.changeLanguage(message.language)
				// Preserve a detached draft's identity until the user explicitly switches projects.
				setProject((current) => current || message.projects[0]?.id || "")
			} else if (message.type === "ticketChanged" && message.project === latest.current.project) {
				setRefresh((value) => value + 1)
				if (latest.current.id) reconcileTicketChange(message.project, latest.current.id)
			} else if (message.type === "ticketResponse") {
				const callback = pending.current.get(message.requestId)
				if (!callback) return
				clearTimeout(callback.timer)
				pending.current.delete(message.requestId)
				if (message.error) callback.reject(new Error(message.error))
				else callback.resolve(message.result)
			}
		}
		window.addEventListener("message", receive)
		vscode.postTicketMessage({ type: "ticketsReady" })
		const callbacks = pending.current
		return () => {
			mounted.current = false
			window.removeEventListener("message", receive)
			for (const callback of callbacks.values()) {
				clearTimeout(callback.timer)
				callback.reject(new Error("Ticket view closed"))
			}
			callbacks.clear()
		}
	}, [reconcileTicketChange])

	useEffect(() => {
		vscode.setState({ project, ticket, draft, editing, query, typeFilter, offset, view })
	}, [project, ticket, draft, editing, query, typeFilter, offset, view])
	useEffect(() => {
		if (!transferMessage) return
		const timer = setTimeout(
			() => setTransferMessage((current) => (current === transferMessage ? undefined : current)),
			5_000,
		)
		return () => clearTimeout(timer)
	}, [transferMessage])
	useEffect(() => {
		setSelectedIds([])
		setTransferMessage(undefined)
		setOverview(undefined)
		setOverviewError("")
		setImportPreview(undefined)
		setExportOpen(false)
		importNeedsReload.current = false
		setImportRecovery(false)
	}, [project])
	useEffect(() => {
		if (!importPreview) return
		const token = importPreview.token
		const targetProject = importProject.current
		const discardRequestId = String(++sequence.current)
		return () => {
			// The host owns preview files; release them even when this view unmounts.
			vscode.postTicketMessage({
				type: "ticketRequest",
				requestId: discardRequestId,
				project: targetProject,
				operation: { action: "discardImport", token },
			})
		}
	}, [importPreview])
	useEffect(() => {
		if (!projectAvailable || view !== "overview" || showingDetail) return
		let active = true
		setOverviewLoading(true)
		void request({ action: "overview" }, project)
			.then((result) => {
				if (!active) return
				const parsed = ticketOverviewSchema.safeParse(result)
				if (!parsed.success) throw new Error(i18n.t("tickets:transfer.invalidResponse"))
				setOverview(parsed.data)
				setOverviewError("")
			})
			.catch((cause: Error) => {
				if (active) setOverviewError(cause.message)
			})
			.finally(() => {
				if (active) setOverviewLoading(false)
			})
		return () => {
			active = false
		}
	}, [projectAvailable, project, view, showingDetail, refresh, request])
	useLayoutEffect(() => {
		if (page.current) page.current.scrollTop = showingDetail ? 0 : listScroll.current
	}, [showingDetail])
	useEffect(() => {
		if (!projectAvailable) return
		let active = true
		const currentSequence = ++listSequence.current
		setListLoading(true)
		const timer = setTimeout(() => {
			void request(
				{
					action: "list",
					input: { query, type: typeFilter === "untagged" ? null : typeFilter, offset, limit: 50 },
				},
				project,
			)
				.then((result) => {
					if (
						active &&
						currentSequence === listSequence.current &&
						result &&
						"tickets" in result &&
						"total" in result
					) {
						setList(result)
						setListError("")
						if (offset > 0 && offset >= result.total) {
							setOffset(Math.max(0, Math.floor((result.total - 1) / 50) * 50))
						}
					}
				})
				.catch((cause: Error) => {
					if (active && currentSequence === listSequence.current) setListError(cause.message)
				})
				.finally(() => {
					if (active && currentSequence === listSequence.current) setListLoading(false)
				})
		}, 150)
		return () => {
			active = false
			clearTimeout(timer)
		}
	}, [projectAvailable, project, query, typeFilter, offset, refresh, request])
	const searchingParents = editing && draft !== undefined
	const relationTicketId = ticket?.id
	useEffect(() => {
		setRelations({ children: [] })
		setRelationsError("")
		setRelationsLoading(true)
		if (!projectAvailable || !relationTicketId || editing) return
		let active = true
		void request({ action: "relations", id: relationTicketId }, project)
			.then((result) => {
				if (!active) return
				if (!result || !("children" in result) || !Array.isArray(result.children))
					throw new Error(i18n.t("tickets:relationsError"))
				setRelations(result)
			})
			.catch((cause: Error) => {
				if (active) setRelationsError(cause.message)
			})
			.finally(() => {
				if (active) setRelationsLoading(false)
			})
		return () => {
			active = false
		}
	}, [projectAvailable, project, relationTicketId, editing, refresh, request])
	const parentSearch = useMemo(
		() =>
			projectAvailable && searchingParents
				? { project, query: parentQuery, refresh, ticketId: relationTicketId }
				: undefined,
		[projectAvailable, searchingParents, project, parentQuery, refresh, relationTicketId],
	)
	const [parentResult, setParentResult] = useState<{
		search: NonNullable<typeof parentSearch>
		tickets?: TicketSummary[]
		error?: string
	}>()
	const currentParentResult = parentResult?.search === parentSearch ? parentResult : undefined
	const parentCandidates = currentParentResult?.tickets ?? []
	const parentSearchError = currentParentResult?.error
	useEffect(() => {
		if (!parentSearch) return
		let active = true
		const timer = setTimeout(() => {
			void request(
				{ action: "list", input: { query: parentSearch.query, offset: 0, limit: 100 } },
				parentSearch.project,
			)
				.then((result) => {
					if (active && result && "tickets" in result && "total" in result) {
						setParentResult({ search: parentSearch, tickets: result.tickets })
					}
				})
				.catch((cause: Error) => {
					if (active) setParentResult({ search: parentSearch, error: cause.message })
				})
		}, 150)
		return () => {
			active = false
			clearTimeout(timer)
		}
	}, [parentSearch, request])

	const accept = (value: Result) => {
		if (!mounted.current) return
		const parsed = ticketSchema.safeParse(value)
		if (!parsed.success) return
		const valueTicket = parsed.data
		ticketChangeSequence.current++
		latest.current = { ...latest.current, id: valueTicket.id, revision: valueTicket.revision, dirty: false }
		returnToTicket.current = valueTicket.id
		setTicket(valueTicket)
		setDraft(ticketDraft(valueTicket))
		setChanged(false)
		setEditing(false)
	}
	const run = async (action: () => Promise<void>) => {
		if (running.current) return
		running.current = true
		setBusy(true)
		setError("")
		try {
			await action()
		} catch (cause) {
			if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
		} finally {
			running.current = false
			if (mounted.current) setBusy(false)
		}
	}
	const guard = (action: () => void) => {
		if (dirty) setDiscard(() => action)
		else action()
	}
	const transferResult = (result: Result) => {
		const parsed = ticketTransferResultSchema.safeParse(result)
		if (!parsed.success) throw new Error(t("transfer.invalidResponse"))
		return parsed.data
	}
	const exportTickets = (scope: TicketExportScope, includeDescendants: boolean) => {
		const targetProject = project
		void run(async () => {
			const result = transferResult(
				await request(
					{
						action: "export",
						input: {
							includeDescendants,
							...(scope === "selected"
								? { ids: selectedIds }
								: scope === "filtered"
									? {
											filter: {
												query,
												type: typeFilter === "untagged" ? null : typeFilter,
												offset: 0,
												limit: 100,
											},
										}
									: {}),
						},
					},
					targetProject,
				),
			)
			if (!mounted.current || latest.current.project !== targetProject) return
			if (result.kind === "exported") {
				setTransferMessage({ text: t("transfer.exported", { count: result.count, file: result.fileName }) })
				setExportOpen(false)
			}
		})
	}
	const previewImport = () => {
		const targetProject = project
		void run(async () => {
			const result = transferResult(await request({ action: "previewImport" }, targetProject))
			if (!mounted.current || latest.current.project !== targetProject) {
				if (result.kind === "importPreview")
					vscode.postTicketMessage({
						type: "ticketRequest",
						requestId: String(++sequence.current),
						project: targetProject,
						operation: { action: "discardImport", token: result.token },
					})
				return
			}
			if (result.kind === "importPreview") {
				importProject.current = targetProject
				setImportPreview(result)
			}
		})
	}
	const importTickets = (mode: "copy" | "update", resetStatus: boolean) => {
		if (!importPreview) return
		const targetProject = importProject.current
		const token = importPreview.token
		void run(async () => {
			try {
				const result = transferResult(
					await request({ action: "import", token, mode, resetStatus }, targetProject),
				)
				if (!mounted.current || latest.current.project !== targetProject) return
				if (result.kind !== "imported") throw new Error(t("transfer.invalidResponse"))
				setTransferMessage({
					text: t("transfer.imported", { count: result.imported, skipped: result.skipped }),
				})
				setImportPreview(undefined)
				setSelectedIds([])
				setRefresh((value) => value + 1)
			} catch (cause) {
				if (!mounted.current || latest.current.project !== targetProject) return
				// Commit consumes the preview even on failure. Recover durable work before selecting files again.
				setImportPreview(undefined)
				setTransferMessage(undefined)
				importNeedsReload.current = true
				setImportRecovery(true)
				setError(cause instanceof Error ? cause.message : String(cause))
			}
		})
	}
	const backToList = () =>
		guard(() => {
			ticketChangeSequence.current++
			latest.current = { ...latest.current, id: undefined, revision: undefined, dirty: false }
			setTicket(undefined)
			setDraft(undefined)
			setEditing(false)
			setChanged(false)
			setError("")
		})
	const open = (id: string) =>
		guard(() => {
			void run(async () => accept(await request({ action: "read", id })))
		})
	navigate.current = (target) =>
		guard(() => {
			void run(async () => {
				const result = await request({ action: "read", id: target.id }, target.project)
				if (ticketSchema.safeParse(result).success) {
					if (target.project !== project) {
						ticketChangeSequence.current++
						latest.current = { ...latest.current, project: target.project }
						setProject(target.project)
						setQuery("")
						setTypeFilter(undefined)
						setOffset(0)
						setList({ tickets: [], total: 0, invalidFiles: [] })
						listScroll.current = 0
					}
					accept(result)
				}
			})
		})
	useEffect(() => {
		if (!navigation || busy || deleteTarget) return
		setNavigation(undefined)
		navigate.current(navigation)
	}, [navigation, busy, deleteTarget])
	const confirmDelete = (event: MouseEvent<HTMLButtonElement>) => {
		if (!ticket || running.current) return
		deleteTrigger.current = event.currentTarget
		setError("")
		setDeleteTarget({ project, ticket })
	}
	const deleteTicket = () => {
		if (!deleteTarget) return
		const target = deleteTarget
		void run(async () => {
			await request(
				{ action: "delete", input: { id: target.ticket.id, expectedRevision: target.ticket.revision } },
				target.project,
			)
			if (!mounted.current) return
			setDeleteTarget(undefined)
			if (latest.current.project !== target.project) return
			// Discard collection reads started before the deletion and any queued navigation back to it.
			listSequence.current++
			setNavigation((current) =>
				current?.project === target.project && current.id === target.ticket.id ? undefined : current,
			)
			setList((current) => {
				const tickets = current.tickets.filter((item) => item.id !== target.ticket.id)
				return tickets.length === current.tickets.length
					? current
					: { ...current, tickets, total: Math.max(0, current.total - 1) }
			})
			if (latest.current.id === target.ticket.id) {
				ticketChangeSequence.current++
				latest.current = { ...latest.current, id: undefined, revision: undefined, dirty: false }
				returnToTicket.current = latest.current.list.tickets.find((item) => item.id !== target.ticket.id)?.id
				setTicket(undefined)
				setDraft(undefined)
				setEditing(false)
				setChanged(false)
			}
			setListLoading(true)
			setRefresh((value) => value + 1)
		})
	}
	const save = async (): Promise<Ticket | undefined> => {
		if (!draft) return ticket
		const { status, parentId, creationId, ...fields } = draft
		const result = ticket
			? await request({
					action: "update",
					input: {
						id: ticket.id,
						expectedRevision: ticket.revision,
						...fields,
						status,
						parentId: parentId ?? null,
					},
				})
			: await request({ action: "create", input: { ...fields, parentId }, initialStatus: status, creationId })
		accept(result)
		setRefresh((value) => value + 1)
		return ticketSchema.parse(result)
	}
	const updateReaderProperty = (item: Ticket, patch: Partial<Pick<Ticket, "status" | "type" | "priority">>) => {
		if (running.current || pendingStatusRef.current) return
		const targetProject = project
		const notificationSequence = ticketChangeSequence.current
		pendingStatusRef.current = item.id
		setPendingStatusId(item.id)
		setStatusError(undefined)
		void request({ action: "update", input: { id: item.id, expectedRevision: item.revision, ...patch } })
			.then((result) => {
				if (!mounted.current || latest.current.project !== targetProject) return
				const parsed = ticketSchema.safeParse(result)
				if (!parsed.success || parsed.data.id !== item.id) throw new Error(t("invalidStatusResponse"))
				const notificationOccurred = ticketChangeSequence.current !== notificationSequence
				if (latest.current.id === item.id) {
					latest.current = { ...latest.current, revision: parsed.data.revision }
					// Ignore reads started before this accepted write, then verify any concurrent notification.
					ticketChangeSequence.current++
					setChanged(false)
				}
				setTicket((current) => (current?.id === item.id ? parsed.data : current))
				setDraft((current) =>
					current && latest.current.id === item.id && !latest.current.dirty
						? ticketDraft(parsed.data)
						: current,
				)
				setRefresh((value) => value + 1)
				if (latest.current.id === item.id && notificationOccurred) {
					reconcileTicketChange(targetProject, item.id, parsed.data.revision)
				}
			})
			.catch((cause: Error) => {
				if (mounted.current) setStatusError({ id: item.id, message: cause.message })
			})
			.finally(() => {
				pendingStatusRef.current = undefined
				if (mounted.current) setPendingStatusId(undefined)
			})
	}

	const startWork = () => {
		void run(async () => {
			const saved = dirty ? await save() : ticket
			if (saved) {
				accept(await request({ action: "work", id: saved.id, expectedRevision: saved.revision }))
				setRefresh((value) => value + 1)
			}
		})
	}

	return (
		<main className="tickets-app">
			{exportOpen && (
				<TicketExportDialog
					selectedCount={selectedIds.length}
					filteredCount={list.total}
					busy={busy}
					error={error || undefined}
					onCancel={() => {
						setExportOpen(false)
						setError("")
					}}
					onExport={exportTickets}
				/>
			)}
			{importPreview && (
				<TicketImportDialog
					key={importPreview.token}
					preview={importPreview}
					busy={busy}
					error={error || undefined}
					onCancel={() => {
						setImportPreview(undefined)
						setError("")
					}}
					onImport={importTickets}
				/>
			)}
			<AlertDialog
				open={!!deleteTarget}
				onOpenChange={(open) => {
					if (!open && !running.current) setDeleteTarget(undefined)
				}}>
				<AlertDialogContent
					onEscapeKeyDown={(event) => {
						if (running.current) event.preventDefault()
					}}
					onCloseAutoFocus={(event) => {
						event.preventDefault()
						if (deleteTrigger.current?.isConnected) deleteTrigger.current.focus()
					}}>
					<AlertDialogHeader>
						<AlertDialogTitle>{t("deleteTitle")}</AlertDialogTitle>
						<AlertDialogDescription>
							{t("deleteDescription", {
								ticket: deleteTarget?.ticket.reference
									? `${deleteTarget.ticket.reference} · ${deleteTarget.ticket.name}`
									: deleteTarget?.ticket.name,
							})}
						</AlertDialogDescription>
					</AlertDialogHeader>
					{error && <p role="alert">{error}</p>}
					<AlertDialogFooter>
						<AlertDialogCancel disabled={busy}>{t("cancel")}</AlertDialogCancel>
						<AlertDialogAction
							disabled={busy}
							onClick={(event) => {
								event.preventDefault()
								deleteTicket()
							}}>
							{t("deleteAction")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			<header className="tickets-header">
				<nav className="tickets-breadcrumbs" aria-label={t("navigation")}>
					<ol>
						<li className="tickets-project-crumb">
							<select
								aria-label={t("project")}
								value={project}
								disabled={busy}
								onChange={(event) => {
									const next = event.target.value
									guard(() => {
										ticketChangeSequence.current++
										latest.current = {
											...latest.current,
											project: next,
											id: undefined,
											revision: undefined,
											dirty: false,
										}
										setProject(next)
										setTicket(undefined)
										setDraft(undefined)
										setEditing(false)
										setOffset(0)
										setQuery("")
										setTypeFilter(undefined)
										setChanged(false)
										setError("")
										setList({ tickets: [], total: 0, invalidFiles: [] })
										listScroll.current = 0
										returnToTicket.current = undefined
									})
								}}>
								{project && !projectAvailable && (
									<option value={project} disabled>
										{t("projectUnavailable")}
									</option>
								)}
								{projects.map((p) => (
									<option key={p.id} value={p.id}>
										{p.name}
										{projects.filter((item) => item.name === p.name).length > 1
											? ` · ${p.id.slice(-6)}`
											: ""}
									</option>
								))}
							</select>
						</li>
						<li>
							<ChevronRight size={14} aria-hidden="true" />
							{showingDetail ? (
								<button disabled={busy} onClick={backToList}>
									{t("title")}
								</button>
							) : (
								<span aria-current="page">{t("title")}</span>
							)}
						</li>
						{ticket && (
							<li className="tickets-ticket-crumb">
								<ChevronRight size={14} aria-hidden="true" />
								{editing ? (
									<button
										disabled={busy}
										title={ticket.name}
										onClick={() => guard(() => accept(ticket))}>
										{ticket.reference ?? ticket.name}
									</button>
								) : (
									<span aria-current="page" title={ticket.name}>
										{ticket.reference ?? ticket.name}
									</span>
								)}
							</li>
						)}
						{editing && (
							<li>
								<ChevronRight size={14} aria-hidden="true" />
								<span aria-current="page">{ticket ? t("edit") : t("new")}</span>
							</li>
						)}
					</ol>
				</nav>
				{!showingDetail && (
					<div className="tickets-toolbar">
						<button
							type="button"
							disabled={!projectAvailable || busy || importRecovery}
							onClick={previewImport}>
							{t("transfer.import")}
						</button>
						<button
							type="button"
							disabled={!projectAvailable || busy}
							onClick={() => {
								setError("")
								setExportOpen(true)
							}}>
							{t("transfer.export")}
						</button>
					</div>
				)}
				<button
					className={showingDetail ? "tickets-header-new" : "tickets-new-button"}
					disabled={!project || busy}
					onClick={() =>
						guard(() => {
							ticketChangeSequence.current++
							latest.current = { ...latest.current, id: undefined, revision: undefined, dirty: false }
							if (!showingDetail) listScroll.current = page.current?.scrollTop ?? 0
							setTicket(undefined)
							setDraft({ ...empty, status: "backlog", creationId: crypto.randomUUID() })
							setEditing(true)
							setChanged(false)
						})
					}>
					{t("new")}
				</button>
			</header>
			{!showingDetail && (
				<nav className="tickets-view-tabs" aria-label={t("overview.navigation")}>
					{(["overview", "tickets"] as const).map((nextView) => (
						<button
							key={nextView}
							type="button"
							aria-pressed={view === nextView && !showingDetail}
							disabled={busy}
							onClick={() =>
								guard(() => {
									ticketChangeSequence.current++
									latest.current = {
										...latest.current,
										id: undefined,
										revision: undefined,
										dirty: false,
									}
									setTicket(undefined)
									setDraft(undefined)
									setEditing(false)
									setChanged(false)
									setView(nextView)
								})
							}>
							{t(nextView === "overview" ? "overview.tab" : "title")}
						</button>
					))}
				</nav>
			)}
			{projectsLoaded && !projectAvailable && !loadError && <p>{t("noProject")}</p>}
			{loadError && (
				<p role="alert" className="tickets-notice">
					{loadError}{" "}
					<button
						disabled={busy || (projectAvailable && listLoading)}
						onClick={() => vscode.postTicketMessage({ type: "ticketsReady" })}>
						{t("reload")}
					</button>
				</p>
			)}
			{transferMessage && (
				<p className="tickets-notice" role="status">
					{transferMessage.text}
				</p>
			)}
			{(error || importRecovery) && !exportOpen && !importPreview && (
				<p role="alert" className="tickets-notice">
					{error}
					{importRecovery && (
						<>
							{" "}
							{t("transfer.importRecovery")}{" "}
							<button
								type="button"
								disabled={busy || !projectsLoaded}
								onClick={() => {
									setProjectsLoaded(false)
									vscode.postTicketMessage({ type: "ticketsReady" })
								}}>
								{t("reload")}
							</button>
						</>
					)}
				</p>
			)}
			{discard && (
				<div role="alertdialog" aria-label={t("discard")} className="tickets-notice">
					<p>{t("discard")}</p>
					<button
						onClick={() => {
							discard()
							setDiscard(undefined)
						}}>
						{t("discardAction")}
					</button>
					<button onClick={() => setDiscard(undefined)}>{t("cancel")}</button>
				</div>
			)}
			<div className="tickets-page" ref={page}>
				{!showingDetail && view === "overview" && projectAvailable && (
					<TicketOverview
						overview={overview}
						loading={overviewLoading}
						error={overviewError || undefined}
						onRetry={() => setRefresh((value) => value + 1)}
					/>
				)}
				{!showingDetail && view === "tickets" && (
					<TicketListView
						selectedIds={selectedIds}
						onSelectionChange={setSelectedIds}
						collapsedStatuses={collapsedStatuses}
						onToggleStatus={(status) =>
							setCollapsedStatuses((current) =>
								current.includes(status)
									? current.filter((item) => item !== status)
									: [...current, status],
							)
						}
						list={list}
						loading={!projectsLoaded || (projectAvailable && listLoading)}
						showEmpty={projectAvailable && !listLoading && !listError}
						query={query}
						typeFilter={typeFilter}
						onTypeFilterChange={(value) => {
							setTypeFilter(value)
							setOffset(0)
							listScroll.current = 0
							if (page.current) page.current.scrollTop = 0
						}}
						offset={offset}
						busy={busy}
						returnToTicket={returnToTicket.current}
						onQueryChange={(value) => {
							setQuery(value)
							setOffset(0)
						}}
						onPageChange={(value) => {
							setOffset(value)
							if (page.current) page.current.scrollTop = 0
						}}
						onOpen={(id) => {
							listScroll.current = page.current?.scrollTop ?? 0
							returnToTicket.current = id
							open(id)
						}}
					/>
				)}
				{ticket && !editing ? (
					<TicketReader
						ticket={ticket}
						busy={busy || !!pendingStatusId}
						changed={changed}
						onOpenRelated={open}
						onAddChild={() =>
							guard(() => {
								ticketChangeSequence.current++
								latest.current = { ...latest.current, id: undefined, revision: undefined, dirty: false }
								returnToTicket.current = ticket.id
								setTicket(undefined)
								setDraft({
									...empty,
									status: "backlog",
									parentId: ticket.id,
									creationId: crypto.randomUUID(),
								})
								setParentQuery("")
								setEditing(true)
								setChanged(false)
								setError("")
							})
						}
						parent={relations.parent}
						childTickets={relations.children}
						relationsLoading={relationsLoading}
						relationsError={relationsError || undefined}
						onStatusChange={(status) => updateReaderProperty(ticket, { status })}
						onPriorityChange={(priority) => updateReaderProperty(ticket, { priority })}
						onTypeChange={(type) => updateReaderProperty(ticket, { type })}
						onOpenLinkedTask={(taskId) => {
							void run(async () => {
								await request({ action: "openLinkedTask", id: ticket.id, taskId })
							})
						}}
						statusPending={!!pendingStatusId}
						statusError={statusError?.id === ticket.id ? statusError.message : undefined}
						onEdit={() => setEditing(true)}
						onReload={() => open(ticket.id)}
						onWork={startWork}
						onDelete={confirmDelete}
					/>
				) : draft ? (
					<form
						className="ticket-detail"
						onSubmit={(event) => {
							event.preventDefault()
							void run(async () => {
								await save()
							})
						}}>
						{changed && (
							<p className="tickets-notice">
								{t("changed")}{" "}
								<button type="button" disabled={busy} onClick={() => ticket && open(ticket.id)}>
									{t("reload")}
								</button>
							</p>
						)}
						<h1 className="ticket-editor-heading">{ticket ? t("edit") : t("new")}</h1>
						{ticket?.reference && <p className="ticket-reference">{ticket.reference}</p>}
						<fieldset disabled={busy || !project}>
							<label>
								{t("name")}
								<input
									autoFocus
									required
									maxLength={200}
									value={draft.name}
									onChange={(event) => setDraft({ ...draft, name: event.target.value })}
								/>
							</label>
							<div className="ticket-editor-properties">
								<label>
									{t("priority")}
									<select
										value={draft.priority ?? ""}
										onChange={(event) =>
											setDraft({
												...draft,
												priority:
													ticketPrioritySchema.safeParse(event.target.value).data ?? null,
											})
										}>
										<option value="">{t("noPriority")}</option>
										{ticketPrioritySchema.options.map((priority) => (
											<option key={priority} value={priority}>
												{t(`priorities.${priority}`)}
											</option>
										))}
									</select>
								</label>
								<label>
									{t("status")}
									<select
										value={draft.status}
										onChange={(event) =>
											setDraft({ ...draft, status: event.target.value as TicketStatus })
										}>
										{statuses.map((status) => (
											<option key={status} value={status}>
												{t(status)}
											</option>
										))}
									</select>
								</label>
								<label>
									{t("type")}
									<select
										value={draft.type ?? ""}
										onChange={(event) =>
											setDraft({
												...draft,
												type: ticketTypeSchema.safeParse(event.target.value).data ?? null,
											})
										}>
										<option value="">{t("noType")}</option>
										{ticketTypeSchema.options.map((type) => (
											<option key={type} value={type}>
												{t(`types.${type}`)}
											</option>
										))}
									</select>
								</label>
							</div>
							<div className="ticket-editor-parent">
								<label>
									{t("findParent")}
									<input
										value={parentQuery}
										onChange={(event) => setParentQuery(event.target.value)}
										placeholder={t("searchParents")}
									/>
								</label>
								<label>
									{t("parentTicket")}
									<select
										value={draft.parentId ?? ""}
										onChange={(event) =>
											setDraft({ ...draft, parentId: event.target.value || undefined })
										}>
										<option value="">{t("noParent")}</option>
										{draft.parentId &&
											!parentCandidates.some((candidate) => candidate.id === draft.parentId) && (
												<option value={draft.parentId}>{t("currentParent")}</option>
											)}
										{parentCandidates
											.filter((candidate) => candidate.id !== ticket?.id)
											.map((candidate) => (
												<option key={candidate.id} value={candidate.id}>
													{candidate.reference ? `${candidate.reference} · ` : ""}
													{candidate.name}
												</option>
											))}
									</select>
								</label>
								{parentSearchError && <p role="alert">{parentSearchError}</p>}
							</div>
							{ticket && (
								<div className="ticket-dates">
									<span>
										{t("created")} {new Date(ticket.createdAt).toLocaleString()}
									</span>
									<span>
										{t("updated")} {new Date(ticket.updatedAt).toLocaleString()}
									</span>
									{ticket.completedAt && (
										<span>
											{t("completed")} {new Date(ticket.completedAt).toLocaleString()}
										</span>
									)}
								</div>
							)}
							{(["description", "context", "successCriteria", "implementationSummary"] as const).map(
								(field) => (
									<label key={field}>
										{t(field)}
										<textarea
											rows={field === "context" ? 6 : 4}
											maxLength={16000}
											value={draft[field]}
											onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}
										/>
									</label>
								),
							)}
							<footer className="tickets-toolbar">
								<button type="submit" disabled={!dirty}>
									{t("save")}
								</button>
								<button
									type="button"
									onClick={() =>
										guard(() => {
											if (ticket) accept(ticket)
											else {
												setDraft(undefined)
												setEditing(false)
											}
										})
									}>
									{t("cancel")}
								</button>
								{ticket && (
									<button
										type="button"
										onClick={() => {
											void run(async () => {
												await request({ action: "openMarkdown", id: ticket.id })
											})
										}}>
										{t("markdown")}
									</button>
								)}
								{ticket && (
									<button type="button" onClick={confirmDelete}>
										{t("delete")}
									</button>
								)}
								<button
									type="button"
									disabled={
										!draft.name.trim() || draft.status === "complete" || draft.status === "canceled"
									}
									onClick={startWork}>
									{t("work")}
								</button>
							</footer>
						</fieldset>
					</form>
				) : null}
			</div>
		</main>
	)
}
