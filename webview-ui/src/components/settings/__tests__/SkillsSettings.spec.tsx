import { expect } from "vitest"
import { render, screen, fireEvent, waitFor } from "@/utils/test-utils"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ComponentProps } from "react"

import type { SkillMetadata } from "@alpha-code/types"

import { ExtensionStateContextProvider } from "@/context/ExtensionStateContext"
import { vscode } from "@/utils/vscode"

import { SkillsSettings } from "../SkillsSettings"

// Mock vscode
vi.mock("@/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

// Mock the translation hook
vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, params?: any) => {
			if (params?.name) {
				return `${key} ${params.name}`
			}
			if (params?.modes) {
				return `${key} ${params.modes}`
			}
			return key
		},
	}),
}))

// Mock the doc links utility
vi.mock("@/utils/docLinks", () => ({
	buildDocLink: (path: string, anchor?: string) => `https://docs.example.com/${path}${anchor ? `#${anchor}` : ""}`,
}))

// Mock modes
vi.mock("@alpha/modes", () => ({
	codeModeSlug: "code",
	planModeSlug: "architect",
	planMode: { slug: "architect", name: "Plan" },
	getAllModes: () => [
		{ slug: "architect", name: "Architect" },
		{ slug: "code", name: "Code" },
		{ slug: "ask", name: "Ask" },
		{ slug: "debug", name: "Debug" },
		{ slug: "orchestrator", name: "Orchestrator" },
	],
}))

// Mock UI components
vi.mock("@/components/ui", () => ({
	AlertDialog: ({ children, open }: any) => (
		<div data-testid="alert-dialog" data-open={open}>
			{open && children}
		</div>
	),
	AlertDialogContent: ({ children }: any) => <div data-testid="alert-dialog-content">{children}</div>,
	AlertDialogHeader: ({ children }: any) => <div data-testid="alert-dialog-header">{children}</div>,
	AlertDialogTitle: ({ children }: any) => <div data-testid="alert-dialog-title">{children}</div>,
	AlertDialogDescription: ({ children }: any) => <div data-testid="alert-dialog-description">{children}</div>,
	AlertDialogFooter: ({ children }: any) => <div data-testid="alert-dialog-footer">{children}</div>,
	AlertDialogAction: ({ children, onClick }: any) => (
		<button data-testid="alert-dialog-action" onClick={onClick}>
			{children}
		</button>
	),
	AlertDialogCancel: ({ children, onClick }: any) => (
		<button data-testid="alert-dialog-cancel" onClick={onClick}>
			{children}
		</button>
	),
	Button: ({ children, onClick, disabled, className, variant, size, ...props }: any) => (
		<button
			{...props}
			onClick={onClick}
			disabled={disabled}
			className={className}
			data-variant={variant}
			data-size={size}
			data-testid="button">
			{children}
		</button>
	),
	StandardTooltip: ({ children }: any) => <>{children}</>,
	Dialog: ({ children, open, _onOpenChange }: any) => (
		<div data-testid="mode-dialog" data-open={open}>
			{open && children}
		</div>
	),
	DialogContent: ({ children }: any) => <div data-testid="dialog-content">{children}</div>,
	DialogHeader: ({ children }: any) => <div data-testid="dialog-header">{children}</div>,
	DialogTitle: ({ children }: any) => <div data-testid="dialog-title">{children}</div>,
	DialogDescription: ({ children }: any) => <div data-testid="dialog-description">{children}</div>,
	DialogFooter: ({ children }: any) => <div data-testid="dialog-footer">{children}</div>,
	Checkbox: ({ id, checked, onCheckedChange }: any) => (
		<input
			type="checkbox"
			id={id}
			checked={checked}
			onChange={(e) => onCheckedChange?.(e.target.checked)}
			data-testid={`checkbox-${id}`}
		/>
	),
	Select: ({ children, value, _onValueChange }: any) => (
		<div data-testid="select" data-value={value}>
			{children}
		</div>
	),
	SelectTrigger: ({ children, className }: any) => (
		<button data-testid="select-trigger" className={className}>
			{children}
		</button>
	),
	SelectContent: ({ children }: any) => <div data-testid="select-content">{children}</div>,
	SelectItem: ({ children, value }: any) => (
		<div data-testid={`select-item-${value}`} data-value={value}>
			{children}
		</div>
	),
	SelectValue: () => <span data-testid="select-value" />,
}))

// Mock CreateSkillDialog component
vi.mock("../CreateSkillDialog", () => ({
	CreateSkillDialog: ({ open, onOpenChange, onSkillCreated }: any) => (
		<div data-testid="create-skill-dialog" data-open={open}>
			{open && (
				<>
					<button onClick={() => onOpenChange(false)} data-testid="close-dialog">
						Close
					</button>
					<button onClick={onSkillCreated} data-testid="create-skill-button">
						Create
					</button>
				</>
			)}
		</div>
	),
}))

// Mock SectionHeader component
vi.mock("../SectionHeader", () => ({
	SectionHeader: ({ children }: any) => <div data-testid="section-header">{children}</div>,
}))

const mockSkills: SkillMetadata[] = [
	{
		name: "project-skill",
		description: "A project skill",
		path: "/workspace/.alpha/skills/project-skill/SKILL.md",
		source: "project",
	},
	{
		name: "project-mode-skill",
		description: "A project mode-specific skill",
		path: "/workspace/.alpha/skills/project-mode-skill/SKILL.md",
		source: "project",
		modeSlugs: ["architect"],
	},
	{
		name: "global-skill",
		description: "A global skill",
		path: "/home/.alpha/skills/global-skill/SKILL.md",
		source: "global",
	},
]

// Create a variable to hold the mock state
let mockExtensionState: any = {}

// Mock the useExtensionState hook
vi.mock("@/context/ExtensionStateContext", () => ({
	ExtensionStateContextProvider: ({ children }: any) => children,
	useExtensionState: () => mockExtensionState,
}))

const renderSkillsSettings = (
	skills: SkillMetadata[] = mockSkills,
	cwd?: string,
	props: ComponentProps<typeof SkillsSettings> = {},
	state: { skillsError?: string } = {},
) => {
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	})

	// Update the mock state before rendering
	mockExtensionState = {
		skills,
		cwd: cwd !== undefined ? cwd : "/workspace",
		customModes: [],
		...state,
	}

	return render(
		<QueryClientProvider client={queryClient}>
			<ExtensionStateContextProvider>
				<SkillsSettings {...props} />
			</ExtensionStateContextProvider>
		</QueryClientProvider>,
	)
}

describe("SkillsSettings", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	const builtinSkill: SkillMetadata = {
		name: "rich-documents",
		description: "Create substantial HTML documents",
		path: "/extension/assets/skills/rich-documents/SKILL.md",
		source: "builtin",
	}

	it("offers inspection and enablement for bundled skills without edit, delete, or mode controls", () => {
		renderSkillsSettings([builtinSkill], "")
		expect(screen.getByText("settings:skills.builtinSkills")).toBeInTheDocument()
		expect(screen.getByTestId("checkbox-builtin-rich-documents")).toBeChecked()
		const buttons = screen.getAllByTestId("button")
		expect(
			buttons.some((button) => button.querySelector(".lucide-square-pen, .lucide-trash-2, .lucide-settings")),
		).toBe(false)
		fireEvent.click(screen.getByRole("button", { name: "settings:skills.inspectSkill" }))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "openSkillFile",
			skillName: "rich-documents",
			source: "builtin",
			skillPath: builtinSkill.path,
			skillModeSlugs: undefined,
		})
	})

	it("reports disablement only through the buffered prop callback", () => {
		const onChange = vi.fn()
		renderSkillsSettings([builtinSkill], undefined, {
			disabledBuiltinSkills: ["other-default"],
			onDisabledBuiltinSkillsChange: onChange,
		})
		vi.mocked(vscode.postMessage).mockClear()
		fireEvent.click(screen.getByTestId("checkbox-builtin-rich-documents"))
		expect(onChange).toHaveBeenCalledWith(["other-default", "rich-documents"])
		expect(vscode.postMessage).not.toHaveBeenCalled()
		// The owner must supply the edited prop; the checkbox has no independent saved state.
		expect(screen.getByTestId("checkbox-builtin-rich-documents")).toBeChecked()
	})

	it("re-enables only the selected bundled default", () => {
		const onChange = vi.fn()
		renderSkillsSettings([builtinSkill], undefined, {
			disabledBuiltinSkills: ["other-default", "rich-documents"],
			onDisabledBuiltinSkillsChange: onChange,
		})
		expect(screen.getByTestId("checkbox-builtin-rich-documents")).not.toBeChecked()
		fireEvent.click(screen.getByTestId("checkbox-builtin-rich-documents"))
		expect(onChange).toHaveBeenCalledWith(["other-default"])
	})

	it("renders section header", () => {
		renderSkillsSettings()

		expect(screen.getByTestId("section-header")).toBeInTheDocument()
		expect(screen.getByText("settings:sections.skills")).toBeInTheDocument()
	})

	it("requests skills on mount", () => {
		renderSkillsSettings()

		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "requestSkills" })
	})

	it("embeds a searchable skill manager without a nested sticky section header", () => {
		const { container } = renderSkillsSettings(mockSkills, undefined, { embedded: true, searchSectionId: "tools" })

		expect(screen.queryByTestId("section-header")).not.toBeInTheDocument()
		expect(screen.getByRole("heading", { name: "settings:sections.skills" })).toBeInTheDocument()
		expect(container.querySelector('[data-setting-id="skills-management"]')).toHaveAttribute(
			"data-setting-section",
			"tools",
		)
		expect(screen.queryByText("settings:skills.appliesImmediately")).not.toBeInTheDocument()
	})

	it("keeps paths, descriptions, and mode details out of default skill rows", () => {
		renderSkillsSettings(mockSkills)

		for (const skill of mockSkills) {
			expect(screen.queryByText(skill.path)).not.toBeInTheDocument()
			expect(screen.queryByText(skill.description)).not.toBeInTheDocument()
		}
		expect(screen.queryByText("settings:skills.availableIn Plan")).not.toBeInTheDocument()
		expect(screen.queryByText("settings:skills.modeDialog.anyMode")).not.toBeInTheDocument()
	})

	it("shows discovery failure with retry while keeping the last loaded skill list", () => {
		renderSkillsSettings(mockSkills, undefined, {}, { skillsError: "unavailable" })

		expect(screen.getByRole("alert")).toHaveTextContent("settings:skills.catalogError")
		expect(screen.getByText(mockSkills[0].name)).toBeVisible()
		for (const action of ["deleteSkill", "configureModes", "editSkill"]) {
			for (const button of screen.getAllByRole("button", { name: `settings:skills.${action}` }))
				expect(button).toBeDisabled()
		}
		vi.mocked(vscode.postMessage).mockClear()

		fireEvent.click(screen.getByRole("button", { name: "settings:skills.retry" }))

		expect(vscode.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "requestSkills" })
	})

	it("does not describe unavailable discovery as an empty workspace or personal catalog", () => {
		renderSkillsSettings([], undefined, {}, { skillsError: "unavailable" })

		expect(screen.getByRole("alert")).toBeVisible()
		expect(screen.queryByText("settings:skills.noWorkspaceSkills")).not.toBeInTheDocument()
		expect(screen.queryByText("settings:skills.noGlobalSkills")).not.toBeInTheDocument()
	})

	it("displays project skills section when in a workspace", () => {
		renderSkillsSettings()

		expect(screen.getByText("settings:skills.workspaceSkills")).toBeInTheDocument()
		expect(screen.getByText("project-skill")).toBeInTheDocument()
	})

	it("displays global skills section", () => {
		renderSkillsSettings()

		expect(screen.getByText("settings:skills.globalSkills")).toBeInTheDocument()
		expect(screen.getByText("global-skill")).toBeInTheDocument()
	})

	it("does not display project skills section when not in a workspace", () => {
		const globalOnlySkills = mockSkills.filter((s) => s.source === "global")
		renderSkillsSettings(globalOnlySkills, "")

		expect(screen.queryByText("settings:skills.workspaceSkills")).not.toBeInTheDocument()
	})

	it("shows empty state for project skills when none exist", () => {
		const globalOnlySkills = mockSkills.filter((s) => s.source === "global")
		renderSkillsSettings(globalOnlySkills)

		expect(screen.getByText("settings:skills.noWorkspaceSkills")).toBeInTheDocument()
	})

	it("shows empty state for global skills when none exist", () => {
		const projectOnlySkills = mockSkills.filter((s) => s.source === "project")
		renderSkillsSettings(projectOnlySkills)

		expect(screen.getByText("settings:skills.noGlobalSkills")).toBeInTheDocument()
	})

	it("groups skills by source correctly", () => {
		renderSkillsSettings()

		// Project skills
		expect(screen.getByText("project-skill")).toBeInTheDocument()
		expect(screen.getByText("project-mode-skill")).toBeInTheDocument()

		// Global skills
		expect(screen.getByText("global-skill")).toBeInTheDocument()
	})

	it("keeps skill descriptions off the default settings surface", () => {
		renderSkillsSettings()

		expect(screen.queryByText("A project skill")).not.toBeInTheDocument()
		expect(screen.queryByText("A global skill")).not.toBeInTheDocument()
	})

	it("opens create skill dialog when add button is clicked", () => {
		renderSkillsSettings()

		// There's now a single "Add Skill" button at the top
		const addButton = screen
			.getAllByTestId("button")
			.find((btn) => btn.textContent?.includes("settings:skills.addSkill"))
		expect(addButton).toBeInTheDocument()
		fireEvent.click(addButton!)

		expect(screen.getByTestId("create-skill-dialog")).toHaveAttribute("data-open", "true")
	})

	it.each(["ask", "retired-custom"])("keeps saved %s bindings visible and removable", (savedMode) => {
		const legacySkills: SkillMetadata[] = [
			{
				name: "legacy-bound-skill",
				description: "Uses saved legacy modes",
				path: "/workspace/.alpha/skills/legacy-bound-skill/SKILL.md",
				source: "project",
				modeSlugs: [savedMode, "debug"],
			},
		]
		renderSkillsSettings(legacySkills)

		const configureButton = screen
			.getAllByTestId("button")
			.find((button) => button.querySelector(".lucide-settings"))
		fireEvent.click(configureButton!)

		expect(screen.getByTestId("checkbox-mode-architect")).toBeInTheDocument()
		expect(screen.getByText("Plan")).toBeInTheDocument()
		expect(screen.getByTestId("checkbox-mode-code")).toBeInTheDocument()
		expect(screen.getByTestId(`checkbox-mode-${savedMode}`)).toBeChecked()
		expect(screen.getByTestId("checkbox-mode-debug")).toBeChecked()
		expect(screen.queryByTestId("checkbox-mode-orchestrator")).not.toBeInTheDocument()

		fireEvent.click(screen.getByText("settings:skills.modeDialog.save"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSkillModes",
			skillName: "legacy-bound-skill",
			source: "project",
			skillPath: legacySkills[0].path,
			newSkillModeSlugs: [savedMode, "debug"],
		})

		fireEvent.click(configureButton!)
		fireEvent.click(screen.getByTestId(`checkbox-mode-${savedMode}`))
		expect(screen.getByTestId(`checkbox-mode-${savedMode}`)).not.toBeChecked()
		expect(screen.getByTestId("checkbox-mode-debug")).toBeChecked()
		fireEvent.click(screen.getByText("settings:skills.modeDialog.save"))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({
			type: "updateSkillModes",
			skillName: "legacy-bound-skill",
			source: "project",
			skillPath: legacySkills[0].path,
			newSkillModeSlugs: ["debug"],
		})
	})

	it("opens delete confirmation dialog when delete button is clicked", () => {
		renderSkillsSettings()

		// Find all delete buttons (buttons with Trash icon)
		const buttons = screen.getAllByTestId("button")
		// The delete button should be after the edit button for each skill
		// Find the first delete button (for project-skill)
		const deleteButtons = buttons.filter((btn) => btn.querySelector('[class*="text-destructive"]'))
		expect(deleteButtons.length).toBeGreaterThan(0)
		fireEvent.click(deleteButtons[0])

		expect(screen.getByTestId("alert-dialog")).toHaveAttribute("data-open", "true")
		expect(screen.getByText("settings:skills.deleteDialog.title")).toBeInTheDocument()
	})

	it("deletes skill when confirmation is clicked", async () => {
		renderSkillsSettings()

		// Find and click delete button
		const buttons = screen.getAllByTestId("button")
		const deleteButtons = buttons.filter((btn) => btn.querySelector('[class*="text-destructive"]'))
		fireEvent.click(deleteButtons[0])

		const confirmButton = screen.getByTestId("alert-dialog-action")
		fireEvent.click(confirmButton)

		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "deleteSkill",
				skillName: "project-skill",
				source: "project",
				skillPath: mockSkills[0].path,
				skillModeSlugs: undefined,
			})
		})
	})

	it("cancels deletion when cancel is clicked", () => {
		renderSkillsSettings()

		// Find and click delete button
		const buttons = screen.getAllByTestId("button")
		const deleteButtons = buttons.filter((btn) => btn.querySelector('[class*="text-destructive"]'))
		fireEvent.click(deleteButtons[0])

		const cancelButton = screen.getByTestId("alert-dialog-cancel")
		fireEvent.click(cancelButton)

		expect(screen.getByTestId("alert-dialog")).toHaveAttribute("data-open", "false")
	})

	it("opens skill file when edit button is clicked", () => {
		renderSkillsSettings()

		// Find edit buttons (buttons without destructive class that are icon size)
		const buttons = screen.getAllByTestId("button")
		// Filter to find edit buttons (the ones with Edit icon, not Add, Delete, or Settings/Gear)
		// Edit button uses lucide-square-pen icon, Settings uses lucide-settings
		const editButtons = buttons.filter(
			(btn) =>
				btn.getAttribute("data-size") === "icon" &&
				!btn.querySelector('[class*="text-destructive"]') &&
				!btn.querySelector('[class*="lucide-settings"]') &&
				btn.querySelector('[class*="lucide-square-pen"]'),
		)
		// Click the first edit button (for project-skill)
		fireEvent.click(editButtons[0])

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "openSkillFile",
			skillName: "project-skill",
			source: "project",
			skillPath: mockSkills[0].path,
			skillModeSlugs: undefined,
		})
	})

	it.each([{ modeSlugs: undefined }, { modeSlugs: ["code"] }])(
		"carries the selected path for duplicate names with $modeSlugs mode bindings",
		({ modeSlugs }) => {
			const selected: SkillMetadata = {
				name: "duplicate-review",
				description: "Selected review variant",
				path: "/workspace/.agents/skills-code/duplicate-review/SKILL.md",
				source: "project",
				modeSlugs,
			}
			const sibling: SkillMetadata = {
				...selected,
				description: "Sibling review variant",
				path: "/workspace/.alpha/skills/duplicate-review/SKILL.md",
			}
			renderSkillsSettings([sibling, selected])
			const selectedRow = screen.getAllByText(selected.name)[1].closest(".border-transparent")!
			const [configureButton, editButton, deleteButton] = selectedRow.querySelectorAll("button")
			fireEvent.click(editButton)
			expect(vscode.postMessage).toHaveBeenLastCalledWith({
				type: "openSkillFile",
				skillName: selected.name,
				source: selected.source,
				skillPath: selected.path,
				skillModeSlugs: modeSlugs,
			})
			fireEvent.click(configureButton)
			fireEvent.click(screen.getByTestId("checkbox-mode-architect"))
			fireEvent.click(screen.getByText("settings:skills.modeDialog.save"))
			expect(vscode.postMessage).toHaveBeenLastCalledWith({
				type: "updateSkillModes",
				skillName: selected.name,
				source: selected.source,
				skillPath: selected.path,
				newSkillModeSlugs: [...(modeSlugs ?? []), "architect"],
			})
			fireEvent.click(deleteButton)
			fireEvent.click(screen.getByTestId("alert-dialog-action"))
			expect(vscode.postMessage).toHaveBeenLastCalledWith({
				type: "deleteSkill",
				skillName: selected.name,
				source: selected.source,
				skillPath: selected.path,
				skillModeSlugs: modeSlugs,
			})
		},
	)

	it("emits the selected directory skill identity and explicit Any mode when saving", () => {
		const skill: SkillMetadata = { ...mockSkills[1], modeSlugs: ["code"] }
		renderSkillsSettings([skill])
		const configureButton = screen
			.getAllByTestId("button")
			.find((button) => button.querySelector(".lucide-settings"))
		fireEvent.click(configureButton!)
		const anyMode = screen.getByLabelText("settings:skills.modeDialog.anyMode")
		fireEvent.click(anyMode)
		expect(screen.getByTestId("checkbox-mode-code")).not.toBeChecked()
		fireEvent.click(anyMode)
		expect(anyMode).toBeChecked()
		fireEvent.click(screen.getByText("settings:skills.modeDialog.save"))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({
			type: "updateSkillModes",
			skillName: skill.name,
			source: skill.source,
			skillPath: skill.path,
			newSkillModeSlugs: [],
		})
	})

	it("does not manually refresh after deletion (backend sends updated skills via context)", async () => {
		renderSkillsSettings()

		// Clear mock calls after initial mount
		;(vscode.postMessage as any).mockClear()

		// Find and click delete button
		const buttons = screen.getAllByTestId("button")
		const deleteButtons = buttons.filter((btn) => btn.querySelector('[class*="text-destructive"]'))
		fireEvent.click(deleteButtons[0])

		const confirmButton = screen.getByTestId("alert-dialog-action")
		fireEvent.click(confirmButton)

		// Verify deleteSkill message was sent
		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "deleteSkill",
				skillName: "project-skill",
				source: "project",
				skillPath: mockSkills[0].path,
				skillModeSlugs: undefined,
			})
		})

		// Verify that requestSkills was NOT called after deletion
		// (the backend sends updated skills via ExtensionStateContext automatically)
		const calls = (vscode.postMessage as any).mock.calls
		const refreshCalls = calls.filter((call: any[]) => call[0].type === "requestSkills")
		expect(refreshCalls.length).toBe(0)
	})

	it("does not manually refresh after creating new skill (backend sends updated skills via context)", async () => {
		renderSkillsSettings()

		// Clear mock calls after initial mount
		;(vscode.postMessage as any).mockClear()

		// Open create dialog
		const addButton = screen
			.getAllByTestId("button")
			.find((btn) => btn.textContent?.includes("settings:skills.addSkill"))
		fireEvent.click(addButton!)

		// Simulate skill creation
		const createButton = screen.getByTestId("create-skill-button")
		fireEvent.click(createButton)

		// Verify that requestSkills was NOT called after creation
		// (the backend sends updated skills via ExtensionStateContext automatically)
		const calls = (vscode.postMessage as any).mock.calls
		const refreshCalls = calls.filter((call: any[]) => call[0].type === "requestSkills")
		expect(refreshCalls.length).toBe(0)
	})

	it("renders empty state when no skills exist", () => {
		renderSkillsSettings([])

		expect(screen.getByText("settings:skills.noWorkspaceSkills")).toBeInTheDocument()
		expect(screen.getByText("settings:skills.noGlobalSkills")).toBeInTheDocument()
	})

	it("handles multiple skills of the same source", () => {
		const multipleSkills: SkillMetadata[] = [
			{
				name: "skill-1",
				description: "First skill",
				path: "/path/1",
				source: "global",
			},
			{
				name: "skill-2",
				description: "Second skill",
				path: "/path/2",
				source: "global",
			},
			{
				name: "skill-3",
				description: "Third skill",
				path: "/path/3",
				source: "global",
			},
		]

		renderSkillsSettings(multipleSkills)

		expect(screen.getByText("skill-1")).toBeInTheDocument()
		expect(screen.getByText("skill-2")).toBeInTheDocument()
		expect(screen.getByText("skill-3")).toBeInTheDocument()
	})

	it("renders a single add skill button", () => {
		renderSkillsSettings()

		// Should have one "Add Skill" button at the top
		const buttons = screen.getAllByTestId("button")
		const addButtons = buttons.filter((btn) => btn.textContent?.includes("settings:skills.addSkill"))
		expect(addButtons.length).toBe(1)
	})
})
