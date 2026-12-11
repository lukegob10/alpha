import React from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type {
	SkillMetadata,
	ScheduledTask,
	ScheduledTaskRun,
	TaskReasoningPreference,
	TaskReasoningState,
	WebviewMessage,
} from "@alpha-code/types"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { vscode } from "@/utils/vscode"
import labels from "@/i18n/locales/en/scheduledTasks.json"
import ScheduledTasksView from "../ScheduledTasksView"

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: vi.fn() }))
vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@/components/reasoning/ReasoningSelector", () => ({
	ReasoningSelector: ({
		state,
		loading,
		error,
		onChange,
	}: {
		state?: { requested: unknown }
		loading?: boolean
		error?: boolean
		onChange: (preference: unknown) => void
	}) => (
		<div data-testid="reasoning-selector" data-loading={loading ? "true" : "false"}>
			<div data-testid="reasoning-requested">{JSON.stringify(state?.requested)}</div>
			{error && <div role="alert">Reasoning unavailable</div>}
			<button type="button" onClick={() => onChange({ kind: "effort", effort: "high" })}>
				Choose high reasoning
			</button>
		</div>
	),
	ReasoningSummary: ({ state }: { state: unknown }) => (
		<div data-testid="reasoning-summary">{JSON.stringify(state)}</div>
	),
}))
vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: Record<string, string | number>) => {
			const path = key.replace("scheduledTasks:", "").split(".")
			const value = path.reduce<unknown>(
				(current, segment) =>
					typeof current === "object" && current !== null
						? (current as Record<string, unknown>)[segment]
						: undefined,
				labels,
			)
			return typeof value === "string"
				? value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? ""))
				: key
		},
		i18n: { resolvedLanguage: "en" },
	}),
}))
vi.mock("@/components/ui", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/components/ui")>()),
	Select: ({
		value,
		onValueChange,
		children,
	}: {
		value: string
		onValueChange: (value: string) => void
		children: React.ReactNode
	}) => (
		<select value={value} onChange={(event) => onValueChange(event.target.value)}>
			<option value="" />
			{children}
		</select>
	),
	SelectTrigger: () => null,
	SelectValue: () => null,
	SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
		<option value={value}>{children}</option>
	),
}))

const apiConfig = { id: "internal", name: "Internal models" }
const skill: SkillMetadata = {
	name: "email-workflow",
	description: "Review the inbox",
	path: "/scheduled/.agents/skills/email-workflow/SKILL.md",
	source: "project",
}
const saved: ScheduledTask = {
	id: "scheduled",
	name: "Morning review",
	prompt: "Summarize changes",
	enabled: true,
	workspace: "/scheduled",
	mode: "architect",
	schedule: { type: "daily", startAt: Date.now() + 60_000, timezone: "UTC", intervalDays: 1 },
	permissions: {
		readFiles: true,
		runCommands: false,
		editFiles: false,
		stageChanges: false,
		commitChanges: false,
		pushBranches: false,
		openPullRequests: false,
		sendNotifications: false,
	},
	notificationPreference: "never",
	createdAt: 1,
	updatedAt: 1,
}

const select = (name: string, value: string) =>
	fireEvent.change(screen.getByRole("combobox", { name: new RegExp(`^${name}`) }), { target: { value } })
const input = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const allMessages = () => vi.mocked(vscode.postMessage).mock.calls.map(([message]) => message as WebviewMessage)
const messages = () => allMessages().filter((message) => message.type !== "getReasoningCapabilities")
const reasoningMessages = () => allMessages().filter((message) => message.type === "getReasoningCapabilities")
const replySkills = (
	skills: SkillMetadata[],
	request = messages()
		.filter((message) => message.type === "requestScheduledTaskSkills")
		.at(-1)!,
) =>
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "scheduledTaskSkills",
					scheduledTaskSkills: { requestId: request.scheduledTaskSkillsRequest?.requestId, skills },
				},
			}),
		)
	})

const reasoningState = (requested: TaskReasoningPreference = { kind: "default" }): TaskReasoningState => ({
	requested,
	effective: requested,
	capabilities: { kind: "effort", efforts: ["low", "medium", "high"], canDisable: true },
})

const replyReasoning = (response: { state?: unknown; error?: string }, request = reasoningMessages().at(-1)!) =>
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "reasoningCapabilities",
					taskReasoningResponse: {
						requestId: request.requestId,
						...response,
					},
				},
			}),
		)
	})

describe("scheduled task setup", () => {
	let state: ReturnType<typeof useExtensionState>
	beforeEach(() => {
		vi.clearAllMocks()
		state = {
			scheduledTasks: [],
			scheduledTaskRuns: [],
			cwd: "/coding",
			mode: "code",
			customModes: [],
			listApiConfigMeta: [
				{ ...apiConfig, apiProvider: "openai" },
				{ id: "coding", name: "Coding", apiProvider: "anthropic" },
			],
		} as unknown as ReturnType<typeof useExtensionState>
		vi.mocked(useExtensionState).mockImplementation(() => state)
	})

	it("opens the exact older run from a Review notification when its history arrives", () => {
		const newerRuns = Array.from(
			{ length: 20 },
			(_, index): ScheduledTaskRun => ({
				id: `recent-${index}`,
				taskId: saved.id,
				status: "succeeded",
				trigger: "schedule",
				scheduledFor: 100 - index,
				prompt: saved.prompt,
				summary: `Recent run ${index + 1}`,
			}),
		)
		const olderRun = {
			...newerRuns[0],
			id: "reviewed-run",
			scheduledFor: 1,
			summary: "Older run requested by Review",
			output: "Original command output",
		}
		state.scheduledTasks = [{ ...saved, apiConfig }]
		state.scheduledTaskRuns = newerRuns
		const onDone = () => {}
		const { rerender } = render(<ScheduledTasksView onDone={onDone} target={{ taskId: saved.id }} />)
		input("Name", "Unsaved schedule edit")
		const target = { taskId: saved.id, runId: olderRun.id }
		rerender(<ScheduledTasksView onDone={onDone} target={target} />)
		expect(screen.queryByText(olderRun.output)).not.toBeInTheDocument()

		state.scheduledTaskRuns = [...newerRuns, olderRun]
		rerender(<ScheduledTasksView onDone={onDone} target={target} />)
		const output = screen.getByText(olderRun.output)
		expect(output.closest("details")).toHaveAttribute("open")
		expect(output).toBeVisible()
		expect(screen.getAllByText("Recent run 1")[0].closest("details")).not.toHaveAttribute("open")
		expect(screen.getByLabelText("Name")).toHaveValue("Unsaved schedule edit")

		rerender(<ScheduledTasksView onDone={onDone} target={{ taskId: saved.id }} />)
		expect(screen.queryByText(olderRun.output)).not.toBeInTheDocument()
	})

	it("saves a prompt without a skill on an explicitly selected profile", () => {
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "Prompt review")
		input("Prompt", "Review the repository")
		expect(screen.getByRole("button", { name: "Create" })).toBeDisabled()
		select("Profile", apiConfig.id)
		select("Mode", "architect")
		fireEvent.click(screen.getByRole("button", { name: "Create" }))
		expect(messages().at(-1)).toMatchObject({
			type: "createScheduledTask",
			scheduledTask: {
				apiConfig,
				prompt: "Review the repository",
				execution: { type: "prompt" },
				mode: "architect",
				workspace: "/coding",
			},
		})
		expect(messages().some((message) => message.type === "requestScheduledTaskSkills")).toBe(false)
	})

	it("submits one correlated creation while repeated click and Enter await acknowledgement", () => {
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "One review")
		input("Prompt", "Review the repository")
		select("Profile", apiConfig.id)
		const create = screen.getByRole("button", { name: "Create" })
		act(() => {
			fireEvent.click(create)
			fireEvent.click(create)
			fireEvent.submit(document.getElementById("scheduled-task-form")!)
		})
		const requests = messages().filter((message) => message.type === "createScheduledTask")
		expect(requests).toHaveLength(1)
		expect(requests[0].scheduledTask).toHaveProperty("creationRequestId", expect.any(String))
		expect(create).toBeDisabled()
	})

	it("retains a failed creation draft, retries the same intent, and selects its acknowledged identity", () => {
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "One review")
		input("Prompt", "Review the repository")
		select("Profile", apiConfig.id)
		fireEvent.click(screen.getByRole("button", { name: "Create" }))
		const first = messages().find((message) => message.type === "createScheduledTask")!
		const requestId = first.scheduledTask?.creationRequestId
		const reply = (result: unknown) =>
			act(() =>
				window.dispatchEvent(
					new MessageEvent("message", {
						data: { type: "scheduledTaskCreationResult", scheduledTaskCreationResult: result },
					}),
				),
			)
		reply({ requestId: "unrelated", status: "success", task: saved })
		expect(screen.getByRole("button", { name: "Create" })).toBeDisabled()
		reply({ requestId, status: "error", error: "save_failed" })
		expect(screen.getByLabelText("Name")).toHaveValue("One review")
		expect(screen.getByRole("alert")).toHaveTextContent(labels.creationErrors.save_failed)
		fireEvent.click(screen.getByRole("button", { name: "Create" }))
		const requests = messages().filter((message) => message.type === "createScheduledTask")
		expect(requests).toHaveLength(2)
		expect(requests[1].scheduledTask?.creationRequestId).toBe(requestId)
		reply({ requestId, status: "success", task: { ...saved, name: "One review", apiConfig } })
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)).toMatchObject({ type: "updateScheduledTask", scheduledTaskId: saved.id })
		expect(messages().filter((message) => message.type === "createScheduledTask")).toHaveLength(2)
	})

	it("clears a created schedule when it is removed from the authoritative list", () => {
		const { rerender } = render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", saved.name)
		input("Prompt", saved.prompt)
		select("Profile", apiConfig.id)
		fireEvent.click(screen.getByRole("button", { name: "Create" }))
		const request = messages().find((message) => message.type === "createScheduledTask")!
		const task = { ...saved, apiConfig }
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "scheduledTaskCreationResult",
						scheduledTaskCreationResult: {
							requestId: request.scheduledTask?.creationRequestId,
							status: "success",
							task,
						},
					},
				}),
			)
		})
		expect(screen.getByRole("button", { name: "Run Now" })).toBeEnabled()

		state = { ...state, scheduledTasks: [task] }
		rerender(<ScheduledTasksView onDone={() => {}} />)
		state = { ...state, scheduledTasks: [] }
		rerender(<ScheduledTasksView onDone={() => {}} />)

		expect(screen.queryByRole("button", { name: "Run Now" })).not.toBeInTheDocument()
		expect(screen.getByLabelText("Name")).toHaveValue("")
		expect(screen.getByRole("button", { name: "Create" })).toBeDisabled()
	})

	it("uses the revision the form was opened with and retains edits after a conflict", () => {
		const task = { ...saved, apiConfig, setupRevision: 3 }
		state.scheduledTasks = [task]
		const onDone = () => {}
		const { rerender } = render(<ScheduledTasksView onDone={onDone} />)
		input("Name", "My unsaved edit")
		const latest = { ...task, name: "Other window's edit", setupRevision: 4 }
		state.scheduledTasks = [latest]
		rerender(<ScheduledTasksView onDone={onDone} />)
		const save = screen.getByRole("button", { name: "Save" })
		fireEvent.click(save)
		const first = messages().at(-1)
		expect(first).toMatchObject({
			type: "updateScheduledTask",
			scheduledTaskId: task.id,
			scheduledTaskEditRequest: { setupRevision: 3 },
			scheduledTaskUpdate: { name: "My unsaved edit" },
		})
		expect(save).toBeDisabled()
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "scheduledTaskEditResult",
						scheduledTaskEditResult: {
							requestId: first?.scheduledTaskEditRequest?.requestId,
							status: "error",
							error: "conflict",
						},
					},
				}),
			)
		})
		expect(screen.getByRole("alert")).toHaveTextContent(labels.editErrors.conflict)
		expect(screen.getByLabelText("Name")).toHaveValue("My unsaved edit")
		fireEvent.click(screen.getByRole("button", { name: /Other window's edit/ }))
		expect(screen.getByLabelText("Name")).toHaveValue(latest.name)
		input("Name", "My reapplied edit")
		fireEvent.click(save)
		expect(messages().at(-1)?.scheduledTaskEditRequest?.setupRevision).toBe(4)
	})

	it("retries the immutable creation after timeout and ignores its late acknowledgement after New Task", () => {
		vi.useFakeTimers()
		try {
			render(<ScheduledTasksView onDone={() => {}} />)
			input("Name", "One review")
			input("Prompt", "Review the repository")
			select("Profile", apiConfig.id)
			fireEvent.click(screen.getByRole("button", { name: "Create" }))
			const first = messages().find((message) => message.type === "createScheduledTask")!
			act(() => vi.advanceTimersByTime(30_000))
			expect(screen.getByRole("alert")).toHaveTextContent(labels.creationTimeout)
			expect(screen.getByLabelText("Name")).toBeDisabled()
			fireEvent.click(screen.getByRole("button", { name: "Create" }))
			expect(
				messages()
					.filter((message) => message.type === "createScheduledTask")
					.at(-1),
			).toEqual(first)
			act(() => vi.advanceTimersByTime(30_000))
			fireEvent.click(screen.getByRole("button", { name: "New" }))
			input("Name", "Another draft")
			act(() =>
				window.dispatchEvent(
					new MessageEvent("message", {
						data: {
							type: "scheduledTaskCreationResult",
							scheduledTaskCreationResult: {
								requestId: first.scheduledTask?.creationRequestId,
								status: "success",
								task: saved,
							},
						},
					}),
				),
			)
			expect(screen.getByLabelText("Name")).toHaveValue("Another draft")
			expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument()
		} finally {
			vi.useRealTimers()
		}
	})

	it("keeps an unassigned legacy schedule idle until it is saved in this workspace", () => {
		state.scheduledTasks = [{ ...saved, apiConfig, workspace: undefined }]
		render(<ScheduledTasksView onDone={() => {}} />)

		expect(screen.getByText(labels.legacyWorkspaceHelp)).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "Run Now" })).toBeDisabled()
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)).toMatchObject({
			type: "updateScheduledTask",
			scheduledTaskUpdate: { workspace: "/coding" },
		})
	})

	it("preserves command denials when saving unrelated schedule edits", () => {
		state.scheduledTasks = [{ ...saved, apiConfig, autoApproval: { approvalMode: "auto", deniedCommands: ["rm"] } }]
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "Renamed review")
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)?.scheduledTaskUpdate?.autoApproval).toEqual({
			approvalMode: "auto",
			deniedCommands: ["rm"],
		})
	})

	it("preserves exact schedule metadata when only its name is edited", () => {
		const schedule = {
			type: "customInterval" as const,
			startAt: 1_900_000_012_345,
			timezone: "Pacific/Auckland",
			intervalMs: 90_000,
			endAt: 1_950_000_000_000,
		}
		state.scheduledTasks = [{ ...saved, apiConfig, schedule }]
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "Renamed review")
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)?.scheduledTaskUpdate?.schedule).toEqual(schedule)
	})

	it("preserves exact command timeout when only its name is edited", () => {
		const execution = { type: "command" as const, command: "pnpm test", timeoutMs: 90_500 }
		state.scheduledTasks = [
			{
				...saved,
				execution,
			},
		]
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "Renamed command")
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)?.scheduledTaskUpdate?.execution).toEqual(execution)
	})

	it("retains a recurring schedule's deadline and timezone when its interval changes", () => {
		const schedule = {
			type: "daily" as const,
			startAt: saved.schedule.startAt,
			intervalDays: 1,
			timezone: "Pacific/Auckland",
			endAt: 1_950_000_000_000,
		}
		state.scheduledTasks = [
			{
				...saved,
				apiConfig,
				schedule,
			},
		]
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Repeat every", "2")
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)?.scheduledTaskUpdate?.schedule).toEqual({
			...schedule,
			intervalDays: 2,
		})
	})

	it("queries reasoning for the selected profile without touching chat preferences", () => {
		render(<ScheduledTasksView onDone={() => {}} />)
		select("Profile", apiConfig.id)

		expect(reasoningMessages()).toHaveLength(1)
		expect(screen.getByTestId("reasoning-selector")).toHaveAttribute("data-loading", "true")
		expect(reasoningMessages().at(-1)).toMatchObject({
			type: "getReasoningCapabilities",
			reasoningProfileId: apiConfig.id,
			reasoningPreference: { kind: "default" },
		})
		expect(messages().some((message) => message.type === "setTaskReasoningPreference")).toBe(false)
	})

	it("loads the stored preference while editing and clears it for a new schedule", () => {
		const preference: TaskReasoningPreference = { kind: "effort", effort: "high" }
		state.scheduledTasks = [{ ...saved, apiConfig, reasoningPreference: preference }]
		render(<ScheduledTasksView onDone={() => {}} />)

		const request = reasoningMessages().at(-1)!
		expect(request).toMatchObject({ reasoningPreference: preference })
		replyReasoning({ state: reasoningState(preference) }, request)
		expect(screen.getByTestId("reasoning-requested")).toHaveTextContent(JSON.stringify(preference))

		fireEvent.click(screen.getByRole("button", { name: "New" }))
		expect(screen.getByTestId("reasoning-requested")).toHaveTextContent("")
		expect(screen.getByTestId("reasoning-selector")).toHaveAttribute("data-loading", "false")
	})

	it("ignores stale capability responses and reports the latest profile error", () => {
		state.listApiConfigMeta = [
			{ ...apiConfig, apiProvider: "openai" },
			{ id: "coding", name: "Coding", apiProvider: "anthropic" },
		]
		render(<ScheduledTasksView onDone={() => {}} />)
		select("Profile", apiConfig.id)
		const firstRequest = reasoningMessages().at(-1)!
		select("Profile", "coding")
		const secondRequest = reasoningMessages().at(-1)!

		replyReasoning({ state: reasoningState({ kind: "effort", effort: "high" }) }, firstRequest)
		expect(screen.getByTestId("reasoning-requested")).toHaveTextContent("")
		replyReasoning({ error: "unavailable" }, secondRequest)
		expect(screen.getByRole("alert")).toHaveTextContent("Reasoning unavailable")
	})

	it("saves the local schedule preference without sending chat or profile writes", () => {
		state.scheduledTasks = [{ ...saved, apiConfig }]
		render(<ScheduledTasksView onDone={() => {}} />)
		const request = reasoningMessages().at(-1)!
		replyReasoning({ state: reasoningState() }, request)
		fireEvent.click(screen.getByRole("button", { name: "Choose high reasoning" }))
		fireEvent.click(screen.getByRole("button", { name: "Save" }))

		expect(messages().at(-1)).toMatchObject({
			type: "updateScheduledTask",
			scheduledTaskUpdate: { reasoningPreference: { kind: "effort", effort: "high" } },
		})
		expect(
			messages().some((message) => ["setTaskReasoningPreference", "saveApiConfiguration"].includes(message.type)),
		).toBe(false)
	})

	it("hides reasoning controls and capability queries for command schedules", () => {
		state.scheduledTasks = [
			{ ...saved, apiConfig: undefined, execution: { type: "command", command: "pnpm test" } },
		]
		render(<ScheduledTasksView onDone={() => {}} />)

		expect(screen.queryByTestId("reasoning-selector")).not.toBeInTheDocument()
		expect(reasoningMessages()).toHaveLength(0)
	})

	it("shows the immutable reasoning snapshot for a persisted run", () => {
		const snapshot = {
			...reasoningState({ kind: "effort", effort: "high" }),
			fallbackReason: "unsupported" as const,
		}
		state.scheduledTasks = [{ ...saved, apiConfig }]
		state.scheduledTaskRuns = [
			{
				id: "run-1",
				taskId: saved.id,
				status: "succeeded",
				trigger: "schedule",
				scheduledFor: Date.now(),
				prompt: saved.prompt,
				reasoningPreference: { kind: "effort", effort: "high" },
				reasoningState: snapshot,
			},
		]
		render(<ScheduledTasksView onDone={() => {}} />)

		expect(screen.getByTestId("reasoning-summary")).toHaveTextContent("high")
		expect(screen.getByTestId("reasoning-summary")).toHaveTextContent("unsupported")
	})

	it("lists imported skills and saves the skill and arguments without requiring a prompt", () => {
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "Morning email")
		select("Profile", apiConfig.id)
		select("Execution", "skill")
		expect(messages().at(-1)).toMatchObject({
			type: "requestScheduledTaskSkills",
			scheduledTaskSkillsRequest: { workspace: "/coding", mode: "code" },
		})
		replySkills([skill])
		select("Skill", skill.name)
		input("Arguments", "unread")
		fireEvent.click(screen.getByRole("button", { name: "Create" }))
		expect(messages().at(-1)).toMatchObject({
			type: "createScheduledTask",
			scheduledTask: {
				apiConfig,
				prompt: "",
				execution: { type: "skill", skillName: skill.name, skillPath: skill.path, arguments: "unread" },
			},
		})
	})

	it("clears skill fields when switching back to Prompt", () => {
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Name", "Review")
		select("Profile", apiConfig.id)
		select("Execution", "skill")
		replySkills([skill])
		select("Skill", skill.name)
		input("Arguments", "unread")
		select("Execution", "prompt")
		input("Prompt", "Review the repository")
		fireEvent.click(screen.getByRole("button", { name: "Create" }))
		expect(messages().at(-1)?.scheduledTask?.execution).toEqual({ type: "prompt" })
	})

	it("edits a legacy schedule without changing its workspace and requires a profile", () => {
		state.scheduledTasks = [saved]
		render(<ScheduledTasksView onDone={() => {}} />)
		expect(screen.getByLabelText("Prompt")).toHaveValue(saved.prompt)
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
		select("Profile", apiConfig.id)
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)).toMatchObject({
			type: "updateScheduledTask",
			scheduledTaskUpdate: { apiConfig, workspace: "/scheduled", mode: "architect", prompt: saved.prompt },
		})
	})

	it("rejects late skill catalogs after changing mode and preserves unavailable selections", () => {
		state.scheduledTasks = [
			{ ...saved, apiConfig, execution: { type: "skill", skillName: skill.name, skillPath: skill.path } },
		]
		render(<ScheduledTasksView onDone={() => {}} />)
		const oldRequest = messages().at(-1)!
		replySkills([skill])
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
		select("Mode", "code")
		replySkills([skill], oldRequest)
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
		replySkills([])
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
	})

	it("keeps local edits and the stable-ID selection when a profile is renamed", () => {
		const reasoningPreference = { kind: "effort", effort: "high" } as const
		const autoApproval = { approvalMode: "auto" as const, deniedCommands: ["rm"] }
		state.scheduledTasks = [{ ...saved, apiConfig, reasoningPreference, autoApproval }]
		const view = render(<ScheduledTasksView onDone={() => {}} />)
		input("Prompt", "Unsaved edits")
		state = { ...state, listApiConfigMeta: [{ ...apiConfig, name: "Renamed", apiProvider: "openai" }] }
		view.rerender(<ScheduledTasksView onDone={() => {}} />)
		expect(screen.getByLabelText("Prompt")).toHaveValue("Unsaved edits")
		expect(screen.getByRole("combobox", { name: /^Profile/ })).toHaveValue(apiConfig.id)
		expect(screen.getByRole("option", { name: "Renamed" })).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)).toMatchObject({
			type: "updateScheduledTask",
			scheduledTaskUpdate: { apiConfig, prompt: "Unsaved edits", reasoningPreference, autoApproval },
		})
	})

	it("keeps a missing profile unavailable when another profile reuses its name", () => {
		state.scheduledTasks = [{ ...saved, apiConfig }]
		state.listApiConfigMeta = [{ ...apiConfig, id: "different-id", apiProvider: "openai" }]
		render(<ScheduledTasksView onDone={() => {}} />)
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
		expect(screen.getByRole("status")).toHaveTextContent(apiConfig.name)
	})

	it("shows interval units and hides repetition for a one-time schedule", () => {
		state.scheduledTasks = [{ ...saved, apiConfig }]
		render(<ScheduledTasksView onDone={() => {}} />)
		select("Schedule", "weekly")
		input("Repeat every", "3")
		expect(screen.getByText("weeks")).toBeVisible()
		select("Schedule", "once")
		expect(screen.queryByRole("spinbutton", { name: "Repeat every" })).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)?.scheduledTaskUpdate?.schedule).toEqual({
			type: "once",
			startAt: expect.any(Number),
			timezone: expect.any(String),
		})
		select("Schedule", "weekly")
		expect(screen.getByRole("spinbutton", { name: "Repeat every" })).toHaveValue(3)
	})

	it("uses the three task approval modes without changing the global setting", async () => {
		const user = userEvent.setup()
		state.scheduledTasks = [{ ...saved, apiConfig }]
		render(<ScheduledTasksView onDone={() => {}} />)
		const approvals = screen.getByRole("button", { name: /Approvals/ })
		expect(approvals).toHaveAttribute("aria-expanded", "false")
		await user.click(approvals)
		for (const name of ["Ask", "Auto", "Full Access"]) {
			expect(screen.getByRole("button", { name })).toBeEnabled()
		}
		await user.click(screen.getByRole("button", { name: "Ask" }))
		await user.click(approvals)
		expect(approvals).toHaveTextContent("Ask")
		await user.click(approvals)
		expect(screen.getByRole("button", { name: "Ask" })).toHaveAttribute("aria-pressed", "true")
		expect(messages()).toEqual([])
		await user.click(screen.getByRole("button", { name: "Save" }))
		expect(messages().at(-1)?.scheduledTaskUpdate?.autoApproval).toEqual({ approvalMode: "ask" })
	})

	it("shows all approval modes for commands and confirms Full Access", async () => {
		const user = userEvent.setup()
		render(<ScheduledTasksView onDone={() => {}} />)
		select("Execution", "command")
		await user.click(screen.getByRole("button", { name: /Approvals/ }))
		await user.click(screen.getByRole("button", { name: "Full Access" }))
		expect(screen.getByRole("alertdialog", { name: "Enable Full Access for this schedule?" })).toBeVisible()
		await user.click(screen.getByRole("button", { name: "Cancel" }))
		expect(screen.getByRole("button", { name: "Auto" })).toHaveAttribute("aria-pressed", "true")
		await user.click(screen.getByRole("button", { name: "Full Access" }))
		await user.click(screen.getByRole("button", { name: "Enable Full Access" }))
		expect(screen.getByRole("button", { name: "Full Access" })).toHaveAttribute("aria-pressed", "true")
	})

	it("opens legacy schedules in Ask without granting command execution", async () => {
		const user = userEvent.setup()
		state.scheduledTasks = [
			{
				...saved,
				autoApproval: { autoApprovalEnabled: true, alwaysAllowReadOnly: true, deniedCommands: ["rm"] },
				execution: { type: "command", command: "pnpm test" },
			},
		]
		render(<ScheduledTasksView onDone={() => {}} />)
		await user.click(screen.getByRole("button", { name: /Approvals/ }))
		expect(screen.getByRole("button", { name: "Ask" })).toHaveAttribute("aria-pressed", "true")
		expect(screen.getByRole("alert")).toHaveTextContent("Prompt runs will fail")
	})

	it("runs the selected schedule without submitting unsaved edits", async () => {
		const user = userEvent.setup()
		state.scheduledTasks = [{ ...saved, apiConfig }]
		render(<ScheduledTasksView onDone={() => {}} />)
		input("Prompt", "Unsaved edits")
		await user.click(screen.getByRole("button", { name: "Run Now" }))
		expect(messages()).toEqual([{ type: "runScheduledTaskNow", scheduledTaskId: saved.id }])
		expect(screen.getByLabelText("Prompt")).toHaveValue("Unsaved edits")
	})

	it("makes secondary actions keyboard accessible and restores focus to the menu trigger", async () => {
		// Shared test setup replaces DOM focus. Observe focus requests and dispatch keys to their targets.
		const focus = vi.fn()
		const originalFocus = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "focus")!
		Object.defineProperty(HTMLElement.prototype, "focus", { configurable: true, get: () => focus })
		try {
			state.scheduledTasks = [{ ...saved, apiConfig }]
			render(<ScheduledTasksView onDone={() => {}} />)
			const trigger = screen.getByRole("button", { name: "More actions" })
			fireEvent.keyDown(trigger, { key: "Enter" })
			const pause = await screen.findByRole("menuitem", { name: "Pause" })
			await waitFor(() => expect(focus.mock.contexts).toContain(screen.getByRole("menu")))
			fireEvent.keyDown(pause, { key: "Enter" })
			expect(messages()).toEqual([{ type: "pauseScheduledTask", scheduledTaskId: saved.id }])
			await waitFor(() => expect(focus.mock.contexts.at(-1)).toBe(trigger))
			fireEvent.keyDown(trigger, { key: "Enter" })
			fireEvent.click(await screen.findByRole("menuitem", { name: "Duplicate" }))
			expect(messages().at(-1)).toEqual({ type: "duplicateScheduledTask", scheduledTaskId: saved.id })
			fireEvent.keyDown(trigger, { key: "Enter" })
			fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }))
			expect(messages().at(-1)).toEqual({ type: "deleteScheduledTask", scheduledTaskId: saved.id })
			expect(screen.getByRole("heading", { name: "New scheduled task" })).toBeVisible()
		} finally {
			Object.defineProperty(HTMLElement.prototype, "focus", originalFocus)
		}
	})
})
