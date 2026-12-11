import React from "react"
import { expect } from "vitest"
import { render, screen, fireEvent, within } from "@/utils/test-utils"
import { OpenAICompatible } from "../OpenAICompatible"
import { ProviderSettings, ProviderSettingsWithId, openAiModelInfoSaneDefaults } from "@alpha-code/types"

const { thinkingBudgetProps } = vi.hoisted(() => ({ thinkingBudgetProps: [] as any[] }))

// Mock the vscrui Checkbox component
vi.mock("vscrui", () => ({
	Checkbox: ({ children, checked, onChange }: any) => (
		<label data-testid={`checkbox-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}>
			<input
				type="checkbox"
				checked={checked}
				onChange={() => onChange(!checked)} // Toggle the checked state
				data-testid={`checkbox-input-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}
			/>
			{children}
		</label>
	),
}))

// Mock the VSCodeTextField and VSCodeButton components
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeTextField: ({
		children,
		value,
		onInput,
		placeholder,
		className,
		style,
		"data-testid": dataTestId,
		...rest
	}: any) => {
		return (
			<div
				data-testid={dataTestId ? `${dataTestId}-text-field` : "vscode-text-field"}
				className={className}
				style={style}>
				{children}
				<input
					type="text"
					value={value}
					onChange={(e) => onInput && onInput(e)}
					placeholder={placeholder}
					data-testid={dataTestId}
					{...rest}
				/>
			</div>
		)
	},
	VSCodeButton: ({ children, onClick, appearance, title }: any) => (
		<button onClick={onClick} title={title} data-testid={`vscode-button-${appearance}`}>
			{children}
		</button>
	),
}))

// Mock the translation hook
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: { label?: string }) =>
			key === "settings:helpFor" ? `Help for ${options?.label}` : key,
	}),
}))

// Mock the UI components
vi.mock("@src/components/ui", () => ({
	Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button>,
	StandardTooltip: ({ children, content }: any) => <div title={content}>{children}</div>,
	Collapsible: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	CollapsibleTrigger: ({ children }: React.PropsWithChildren) => <button>{children}</button>,
	CollapsibleContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))

// Mock other components
vi.mock("../../ModelPicker", () => ({
	ModelPicker: () => <div data-testid="model-picker">Model Picker</div>,
}))

vi.mock("../../R1FormatSetting", () => ({
	R1FormatSetting: () => <div data-testid="r1-format-setting">R1 Format Setting</div>,
}))

vi.mock("../../ThinkingBudget", () => ({
	ThinkingBudget: (props: any) => {
		thinkingBudgetProps.push(props)
		return <div data-testid="thinking-budget">Thinking Budget</div>
	},
}))

// Mock react-use
vi.mock("react-use", () => ({
	useEvent: vi.fn(),
}))

describe("OpenAICompatible Component - includeMaxTokens checkbox", () => {
	const mockSetApiConfigurationField = vi.fn()
	const mockOrganizationAllowList = {
		allowAll: true,
		providers: {},
	}

	beforeEach(() => {
		vi.clearAllMocks()
		thinkingBudgetProps.length = 0
	})

	const ControlledHeaderSettings = () => {
		const [configuration, setConfiguration] = React.useState<ProviderSettingsWithId>({
			id: "profile-a",
			openAiHeaders: {},
		})

		return (
			<>
				<OpenAICompatible
					apiConfiguration={configuration}
					setApiConfigurationField={(field, value) => {
						mockSetApiConfigurationField(field, value)
						setConfiguration((previous) => ({ ...previous, [field]: value }))
					}}
					organizationAllowList={mockOrganizationAllowList}
				/>
				<button onClick={() => setConfiguration((previous) => ({ ...previous, azureApiVersion: "test" }))}>
					Update Azure version
				</button>
				<button onClick={() => setConfiguration((previous) => ({ ...previous, id: "profile-b" }))}>
					Switch profile
				</button>
				<button
					onClick={() =>
						setConfiguration((previous) => ({ ...previous, openAiHeaders: { "X-External": "updated" } }))
					}>
					Replace headers externally
				</button>
			</>
		)
	}

	it("keeps the Azure API version field open while replacing its saved value", () => {
		render(<ControlledHeaderSettings />)
		fireEvent.click(screen.getByRole("button", { name: "Update Azure version" }))
		const checkbox = screen.getByRole("checkbox", { name: "settings:modelInfo.azureApiVersion" })
		const field = screen.getByDisplayValue("test")
		fireEvent.change(field, { target: { value: "" } })

		expect(checkbox).toBeChecked()
		expect(field).toBeInTheDocument()
		fireEvent.change(field, { target: { value: "2025-01-01-preview" } })
		expect(mockSetApiConfigurationField).toHaveBeenLastCalledWith("azureApiVersion", "2025-01-01-preview")
		fireEvent.click(checkbox)
		expect(checkbox).not.toBeChecked()
		expect(field).not.toBeInTheDocument()
	})

	it("keeps the custom model effort editor as the profile default and capability declaration", () => {
		render(
			<OpenAICompatible
				apiConfiguration={{ apiProvider: "openai", enableReasoningEffort: true }}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={mockOrganizationAllowList}
			/>,
		)

		expect(thinkingBudgetProps.at(-1)).toMatchObject({ showReasoningEffort: true })
	})

	it("persists declared reasoning capabilities in the settings edit buffer when enabled", () => {
		render(
			<OpenAICompatible
				apiConfiguration={{ apiProvider: "openai", enableReasoningEffort: false }}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={mockOrganizationAllowList}
			/>,
		)
		fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.setreasoninglevel"))
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
			"openAiCustomModelInfo",
			expect.objectContaining({
				supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
			}),
		)
	})

	describe("Checkbox Rendering", () => {
		it("should render the includeMaxTokens checkbox", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Check that the checkbox is rendered
			const checkbox = screen.getByTestId("checkbox-settings:includemaxoutputtokens")
			expect(checkbox).toBeInTheDocument()

			expect(screen.queryByText("settings:includeMaxOutputTokensDescription")).not.toBeInTheDocument()
		})

		it("should render the checkbox with correct translation keys", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Check that the correct translation key is used for the label
			expect(screen.getByText("settings:includeMaxOutputTokens")).toBeInTheDocument()

			fireEvent.click(screen.getByRole("button", { name: "Help for settings:includeMaxOutputTokens" }))
			expect(screen.getByRole("dialog")).toHaveTextContent("settings:includeMaxOutputTokensDescription")
		})
	})

	describe("Initial State", () => {
		it("should show checkbox as checked when includeMaxTokens is true", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).toBeChecked()
		})

		it("should show checkbox as unchecked when includeMaxTokens is false", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: false,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
		})

		it("leaves the optional output cap unchecked when includeMaxTokens is undefined", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				// includeMaxTokens is not defined
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
			expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
		})

		it("leaves malformed null inclusion data unchecked without rewriting it", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: null as any,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
			expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
		})
	})

	it("lets custom endpoints declare temperature support without changing saved parameter values", () => {
		const configuration: ProviderSettings = {
			apiProvider: "openai",
			modelTemperature: 0.6,
			verbosity: "high",
			openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, supportedParameters: [] },
		}
		render(
			<OpenAICompatible
				apiConfiguration={configuration}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={mockOrganizationAllowList}
			/>,
		)
		const declaration = screen.getByRole("checkbox", {
			name: "settings:providers.customModel.temperatureSupport.label",
		})
		expect(declaration).not.toBeChecked()
		expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
		fireEvent.click(declaration)
		expect(mockSetApiConfigurationField).toHaveBeenCalledExactlyOnceWith(
			"openAiCustomModelInfo",
			expect.objectContaining({ supportsTemperature: true }),
		)
		expect(configuration).toMatchObject({ modelTemperature: 0.6, verbosity: "high" })
	})

	it("projects imported temperature parameter support and allows an explicit capability opt-out", () => {
		render(
			<OpenAICompatible
				apiConfiguration={{
					openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, supportedParameters: ["temperature"] },
				}}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={mockOrganizationAllowList}
			/>,
		)
		const declaration = screen.getByRole("checkbox", {
			name: "settings:providers.customModel.temperatureSupport.label",
		})
		expect(declaration).toBeChecked()
		fireEvent.click(declaration)
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
			"openAiCustomModelInfo",
			expect.objectContaining({ supportsTemperature: false, supportedParameters: ["temperature"] }),
		)
	})

	describe("output token limit validation", () => {
		const onOutputTokenLimitError = vi.fn()
		const editor = (maxTokens: number | undefined = 1024) => (
			<OpenAICompatible
				apiConfiguration={{
					includeMaxTokens: true,
					openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, maxTokens },
				}}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={mockOrganizationAllowList}
				onOutputTokenLimitError={onOutputTokenLimitError}
			/>
		)

		it("accepts -1 as the server-default sentinel without flagging or rewriting it", () => {
			render(editor(-1))
			expect(screen.getByTestId("max-output-tokens")).toHaveValue("-1")
			expect(screen.getByTestId("max-output-tokens")).toHaveAttribute("aria-invalid", "false")
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
			expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
		})

		it("clears an invalid draft when Reset to Defaults keeps the same output cap", () => {
			const { rerender } = render(editor(-1))
			const limit = screen.getByTestId("max-output-tokens")
			fireEvent.change(limit, { target: { value: "1.5" } })
			expect(onOutputTokenLimitError).toHaveBeenLastCalledWith("settings:validation.outputTokenLimit")

			fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.resetDefaults" }))
			expect(mockSetApiConfigurationField).toHaveBeenLastCalledWith(
				"openAiCustomModelInfo",
				openAiModelInfoSaneDefaults,
			)
			rerender(editor(-1))
			expect(limit).toHaveValue("-1")
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
			expect(onOutputTokenLimitError).toHaveBeenLastCalledWith(undefined)
		})

		it.each(["1.5", "-1x", "0", "-2", "Infinity"])(
			"rejects %s without truncating or replacing the saved cap",
			(input) => {
				render(editor())
				fireEvent.change(screen.getByTestId("max-output-tokens"), { target: { value: input } })
				expect(screen.getByTestId("max-output-tokens")).toHaveValue(input)
				expect(screen.getByTestId("max-output-tokens")).toHaveAttribute("aria-invalid", "true")
				expect(screen.getByTestId("max-output-tokens")).toHaveAttribute(
					"aria-describedby",
					"openai-output-token-limit-error",
				)
				expect(screen.getByRole("alert")).toHaveTextContent("settings:validation.outputTokenLimit")
				expect(onOutputTokenLimitError).toHaveBeenLastCalledWith("settings:validation.outputTokenLimit")
				expect(mockSetApiConfigurationField).toHaveBeenCalledExactlyOnceWith("openAiCustomModelInfo", {
					...openAiModelInfoSaneDefaults,
					maxTokens: 1024,
				})
				mockSetApiConfigurationField.mockClear()

				fireEvent.change(screen.getByTestId("max-output-tokens"), { target: { value: "512" } })
				expect(mockSetApiConfigurationField).toHaveBeenCalledExactlyOnceWith(
					"openAiCustomModelInfo",
					expect.objectContaining({ maxTokens: 512 }),
				)
				expect(screen.queryByRole("alert")).not.toBeInTheDocument()
				expect(onOutputTokenLimitError).toHaveBeenLastCalledWith(undefined)
			},
		)

		it("surfaces an imported zero and resyncs validation after a profile change", () => {
			const { rerender, unmount } = render(editor(0))
			expect(screen.getByTestId("max-output-tokens")).toHaveValue("0")
			expect(screen.getByRole("alert")).toBeInTheDocument()
			expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
			rerender(editor(256))
			expect(screen.getByTestId("max-output-tokens")).toHaveValue("256")
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
			unmount()
			expect(onOutputTokenLimitError).toHaveBeenLastCalledWith(undefined)
		})

		it("keeps an invalid output draft and its Save blocker active while help is open", () => {
			render(editor())
			fireEvent.change(screen.getByTestId("max-output-tokens"), { target: { value: "1.5" } })
			expect(onOutputTokenLimitError).toHaveBeenLastCalledWith("settings:validation.outputTokenLimit")
			fireEvent.click(
				screen.getByRole("button", { name: "Help for settings:providers.customModel.maxTokens.label" }),
			)
			expect(screen.getByRole("dialog")).toHaveTextContent("settings:providers.customModel.maxTokens.description")
			expect(screen.getByTestId("max-output-tokens")).toHaveValue("1.5")
			expect(screen.getByRole("alert")).toHaveTextContent("settings:validation.outputTokenLimit")
			expect(onOutputTokenLimitError).toHaveBeenLastCalledWith("settings:validation.outputTokenLimit")
		})

		it("resets an invalid local draft on a profile identity change with the same saved cap", () => {
			const configuration = {
				id: "profile-a",
				openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, maxTokens: 1024 },
			}
			const props = {
				setApiConfigurationField: mockSetApiConfigurationField,
				organizationAllowList: mockOrganizationAllowList,
				onOutputTokenLimitError,
			}
			const { rerender } = render(<OpenAICompatible apiConfiguration={configuration} {...props} />)
			fireEvent.change(screen.getByTestId("max-output-tokens"), { target: { value: "1.5" } })
			expect(screen.getByRole("alert")).toBeInTheDocument()
			mockSetApiConfigurationField.mockClear()
			rerender(<OpenAICompatible apiConfiguration={{ ...configuration, id: "profile-b" }} {...props} />)
			expect(screen.getByTestId("max-output-tokens")).toHaveValue("1024")
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
			expect(onOutputTokenLimitError).toHaveBeenLastCalledWith(undefined)
			expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
		})
	})

	describe("User Interaction", () => {
		it("should call handleInputChange with correct parameters when checkbox is clicked from checked to unchecked", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			fireEvent.click(checkboxInput)

			// Verify setApiConfigurationField was called with correct parameters
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("includeMaxTokens", false)
		})

		it("should call handleInputChange with correct parameters when checkbox is clicked from unchecked to checked", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: false,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			fireEvent.click(checkboxInput)

			// Verify setApiConfigurationField was called with correct parameters
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("includeMaxTokens", true)
		})
	})

	describe("Component Updates", () => {
		it("should update checkbox state when apiConfiguration changes", () => {
			const apiConfigurationInitial: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			const { rerender } = render(
				<OpenAICompatible
					apiConfiguration={apiConfigurationInitial as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Verify initial state
			let checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).toBeChecked()

			// Update with new configuration
			const apiConfigurationUpdated: Partial<ProviderSettings> = {
				includeMaxTokens: false,
			}

			rerender(
				<OpenAICompatible
					apiConfiguration={apiConfigurationUpdated as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Verify updated state
			checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
		})

		it("replaces custom header rows when the active profile changes", () => {
			const { rerender } = render(
				<OpenAICompatible
					apiConfiguration={{ openAiHeaders: { Authorization: "Bearer profile-a" } } as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			expect(screen.getByPlaceholderText("settings:providers.headerName")).toHaveValue("Authorization")
			expect(screen.getByPlaceholderText("settings:providers.headerValue")).toHaveValue("Bearer profile-a")

			rerender(
				<OpenAICompatible
					apiConfiguration={{ openAiHeaders: { "X-Profile": "profile-b" } } as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			expect(screen.getByPlaceholderText("settings:providers.headerName")).toHaveValue("X-Profile")
			expect(screen.getByPlaceholderText("settings:providers.headerValue")).toHaveValue("profile-b")
		})

		it("commits custom header edits immediately as user actions", () => {
			render(
				<OpenAICompatible
					apiConfiguration={{ openAiHeaders: { Authorization: "old" } } as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			fireEvent.change(screen.getByPlaceholderText("settings:providers.headerValue"), {
				target: { value: "Bearer new" },
			})

			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("openAiHeaders", {
				Authorization: "Bearer new",
			})
		})

		it("preserves a new header value until its name is entered through the settings edit buffer", () => {
			render(<ControlledHeaderSettings />)
			fireEvent.click(within(screen.getByTitle("settings:common.add")).getByRole("button"))
			fireEvent.change(screen.getByPlaceholderText("settings:providers.headerValue"), {
				target: { value: "Bearer new" },
			})

			expect(screen.getByPlaceholderText("settings:providers.headerValue")).toHaveValue("Bearer new")
			fireEvent.change(screen.getByPlaceholderText("settings:providers.headerName"), {
				target: { value: "Authorization" },
			})

			expect(mockSetApiConfigurationField).toHaveBeenLastCalledWith("openAiHeaders", {
				Authorization: "Bearer new",
			})
		})

		it("keeps unfinished header rows when another provider field changes", () => {
			render(<ControlledHeaderSettings />)
			fireEvent.click(within(screen.getByTitle("settings:common.add")).getByRole("button"))
			fireEvent.click(screen.getByRole("button", { name: "Update Azure version" }))

			expect(screen.getByPlaceholderText("settings:providers.headerName")).toHaveValue("")
		})

		it("discards unfinished header rows when a profile with the same headers is selected", () => {
			render(<ControlledHeaderSettings />)
			fireEvent.click(within(screen.getByTitle("settings:common.add")).getByRole("button"))
			fireEvent.click(screen.getByRole("button", { name: "Switch profile" }))

			expect(screen.queryByPlaceholderText("settings:providers.headerName")).not.toBeInTheDocument()
		})

		it("replaces unfinished header rows when headers are updated externally", () => {
			render(<ControlledHeaderSettings />)
			fireEvent.click(within(screen.getByTitle("settings:common.add")).getByRole("button"))
			fireEvent.click(screen.getByRole("button", { name: "Replace headers externally" }))

			expect(screen.getByPlaceholderText("settings:providers.headerName")).toHaveValue("X-External")
			expect(screen.getByPlaceholderText("settings:providers.headerValue")).toHaveValue("updated")
		})
	})

	describe("UI Structure", () => {
		it("opens explanatory help without toggling the neighboring checkbox", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Check that the checkbox and description are in a div container
			const checkbox = screen.getByTestId("checkbox-settings:includemaxoutputtokens")
			const parentDiv = checkbox.closest("div")
			expect(parentDiv).toBeInTheDocument()

			const help = screen.getByRole("button", { name: "Help for settings:includeMaxOutputTokens" })
			expect(checkbox).not.toContainElement(help)
			fireEvent.click(help)
			expect(screen.getByRole("dialog")).toHaveTextContent("settings:includeMaxOutputTokensDescription")
			expect(screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")).toBeChecked()
			expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
		})
	})

	it.each([
		["settings:providers.advancedConnection", "settings:providers.customModel.capabilities"],
		["settings:providers.customModel.maxTokens.label", "settings:providers.customModel.maxTokens.description"],
		[
			"settings:providers.customModel.contextWindow.label",
			"settings:providers.customModel.contextWindow.description",
		],
		[
			"settings:providers.customModel.temperatureSupport.label",
			"settings:providers.customModel.temperatureSupport.description",
		],
		[
			"settings:providers.customModel.imageSupport.label",
			"settings:providers.customModel.imageSupport.description",
		],
		["settings:providers.customModel.promptCache.label", "settings:providers.customModel.promptCache.description"],
		[
			"settings:providers.customModel.pricing.input.label",
			"settings:providers.customModel.pricing.input.description",
		],
		[
			"settings:providers.customModel.pricing.output.label",
			"settings:providers.customModel.pricing.output.description",
		],
		[
			"settings:providers.customModel.pricing.cacheReads.label",
			"settings:providers.customModel.pricing.cacheReads.description",
		],
		[
			"settings:providers.customModel.pricing.cacheWrites.label",
			"settings:providers.customModel.pricing.cacheWrites.description",
		],
	])("keeps %s guidance hidden until its help action is requested", (label, description) => {
		render(
			<OpenAICompatible
				apiConfiguration={{
					openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, supportsPromptCache: true },
				}}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={mockOrganizationAllowList}
			/>,
		)
		expect(screen.queryByText(description)).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: `Help for ${label}` }))
		expect(screen.getByRole("dialog")).toHaveTextContent(description)
		expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
	})
})
