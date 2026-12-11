// pnpm --filter @alpha-code/vscode-webview test src/components/chat/__tests__/CommandExecution.spec.tsx

import React, { useState } from "react"
import { render, screen, fireEvent, act } from "@testing-library/react"
import { useEvent } from "react-use"
import { commandExecutionStatusSchema, type CommandExecutionStatus } from "@alpha-code/types"

import { CommandExecution } from "../CommandExecution"
import { ShellStateContext } from "../../../context/ExtensionStateContext"
import { TooltipProvider } from "../../ui"

// Mock dependencies
vi.mock("react-use", () => ({
	useEvent: vi.fn(),
}))

vi.mock("i18next", () => ({ t: (key: string) => key }))

import { vscode } from "../../../utils/vscode"

vi.mock("../../../utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

vi.mock("../../common/CodeBlock", () => ({
	default: ({ source }: { source: string }) => <div data-testid="code-block">{source}</div>,
}))

// Mock TerminalOutput
vi.mock("../TerminalOutput", () => ({
	TerminalOutput: ({ content }: { content: string }) => <div data-testid="terminal-output">{content}</div>,
}))

vi.mock("../CommandPatternSelector", () => ({
	CommandPatternSelector: ({ patterns, onAllowPatternChange, onDenyPatternChange }: any) => (
		<div data-testid="command-pattern-selector">
			{patterns.map((pattern: any, index: number) => (
				<span key={index}>{pattern.pattern}</span>
			))}
			<button onClick={() => onAllowPatternChange(patterns[0]?.pattern)}>Allow</button>
			<button onClick={() => onDenyPatternChange(patterns[0]?.pattern)}>Deny</button>
		</div>
	),
}))

// Mock ExtensionStateContext
const mockExtensionState = {
	terminalShellIntegrationDisabled: false,
	allowedCommands: ["npm"],
	deniedCommands: ["rm"],
	setAllowedCommands: vi.fn(),
	setDeniedCommands: vi.fn(),
}

const ExtensionStateWrapper = ({ children }: { children: React.ReactNode }) => (
	<ShellStateContext.Provider value={mockExtensionState as any}>
		<TooltipProvider>{children}</TooltipProvider>
	</ShellStateContext.Provider>
)

// Existing parsing and pattern-management cases exercise the opened terminal.
const renderExpanded = (ui: React.ReactElement) => {
	const result = render(ui)
	fireEvent.click(result.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!)
	return result
}

const publishStatus = (status: CommandExecutionStatus) => {
	const listener = vi.mocked(useEvent).mock.calls.at(-1)?.[1] as (event: MessageEvent) => void
	act(() =>
		listener(
			new MessageEvent("message", { data: { type: "commandExecutionStatus", text: JSON.stringify(status) } }),
		),
	)
}

describe("CommandExecution", () => {
	it("restores running status, abort and output from the transcript after remount", () => {
		const card = (
			<ExtensionStateWrapper>
				<CommandExecution
					taskId="retained-task"
					executionId="retained-status"
					text="pnpm test"
					executionStatus={{
						executionId: "retained-status",
						processExecutionId: "retained-status:physical-attempt",
						taskId: "retained-task",
						status: "started",
						command: "pnpm test",
						pid: 42,
					}}
					executionOutput="Still running"
					isExpanded
				/>
			</ExtensionStateWrapper>
		)
		const first = render(card)
		first.unmount()
		render(card)
		fireEvent.click(screen.getByRole("button", { name: "chat:commandExecution.abortCommand" }))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "terminalOperation",
			terminalOperation: "abort",
			taskId: "retained-task",
			terminalOperationExecutionId: "retained-status:physical-attempt",
		})
		expect(screen.getByTestId("terminal-output")).toHaveTextContent("Still running")
	})

	it("does not invent a successful exit for legacy command transcripts", () => {
		render(
			<ExtensionStateWrapper>
				<CommandExecution executionId="legacy" text="pnpm test\nOutput:\nDone" />
			</ExtensionStateWrapper>,
		)
		expect(screen.queryByRole("button", { name: "chat:commandExecution.abortCommand" })).not.toBeInTheDocument()
		expect(screen.queryByText(/Exit status/)).not.toBeInTheDocument()
	})

	it("shows the requested working directory before expanding the command", () => {
		render(
			<ExtensionStateWrapper>
				<CommandExecution executionId="outside" text="node script.js" workingDirectory="/other/project" />
			</ExtensionStateWrapper>,
		)
		expect(screen.getByText("/other/project")).toBeVisible()
	})
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("decodes one output event once across mounted command rows", () => {
		const parse = vi.spyOn(commandExecutionStatusSchema, "safeParse")
		try {
			render(
				<ExtensionStateWrapper>
					<CommandExecution executionId="first" text="pnpm lint" isExpanded />
					<CommandExecution executionId="second" text="pnpm test" isExpanded />
				</ExtensionStateWrapper>,
			)
			const event = new MessageEvent("message", {
				data: {
					type: "commandExecutionStatus",
					text: JSON.stringify({ executionId: "second", status: "output", output: "Second command output" }),
				},
			})
			const listeners = vi.mocked(useEvent).mock.calls.filter(([type]) => type === "message")
			expect(listeners).toHaveLength(2)

			act(() => {
				for (const [, listener] of listeners) (listener as (event: MessageEvent) => void)(event)
			})

			expect(screen.getByTestId("terminal-output")).toHaveTextContent("Second command output")
			expect(parse).toHaveBeenCalledOnce()
		} finally {
			parse.mockRestore()
		}
	})

	it("keeps command details collapsed through start, output, and exit until the user opens them", () => {
		const { container } = render(
			<ExtensionStateWrapper>
				<CommandExecution executionId="live" text="pnpm test" />
			</ExtensionStateWrapper>,
		)
		const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		expect(screen.getByTestId("code-block")).not.toBeVisible()
		publishStatus({ executionId: "live", status: "started", command: "pnpm test", pid: 123 })
		publishStatus({ executionId: "live", status: "output", output: "First test passed" })
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		expect(screen.queryByTestId("terminal-output")).not.toBeInTheDocument()
		fireEvent.click(toggle)
		expect(screen.getByTestId("terminal-output")).toHaveTextContent("First test passed")
		publishStatus({ executionId: "live", status: "output", output: "All tests passed" })
		expect(screen.getByTestId("terminal-output")).toHaveTextContent("All tests passed")
		publishStatus({ executionId: "live", status: "exited", exitCode: 0 })
		expect(toggle).toHaveAttribute("aria-expanded", "true")
		fireEvent.click(toggle)
		publishStatus({ executionId: "other-task-command", status: "output", output: "Unrelated" })
		fireEvent.click(toggle)
		expect(screen.getByTestId("terminal-output")).toHaveTextContent("All tests passed")
	})

	it("restores command output disclosure after the parent turn unmounts its body", () => {
		function FoldableTurn() {
			const [visible, setVisible] = useState(true)
			const [expanded, setExpanded] = useState<boolean>()
			return (
				<ExtensionStateWrapper>
					<button onClick={() => setVisible((value) => !value)}>Toggle turn</button>
					{visible && (
						<CommandExecution
							executionId="retained"
							text={"pnpm test\nOutput:\nComplete output"}
							isExpanded={expanded}
							onExpandedChange={setExpanded}
						/>
					)}
				</ExtensionStateWrapper>
			)
		}
		render(<FoldableTurn />)
		fireEvent.click(screen.getByRole("button", { expanded: false }))
		expect(screen.getByTestId("terminal-output")).toHaveTextContent("Complete output")
		fireEvent.click(screen.getByRole("button", { name: "Toggle turn" }))
		expect(screen.queryByTestId("terminal-output")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Toggle turn" }))
		expect(screen.getByRole("button", { expanded: true })).toBeInTheDocument()
		expect(screen.getByTestId("terminal-output")).toHaveTextContent("Complete output")
		fireEvent.click(screen.getByRole("button", { expanded: true }))
		fireEvent.click(screen.getByRole("button", { name: "Toggle turn" }))
		fireEvent.click(screen.getByRole("button", { name: "Toggle turn" }))
		expect(screen.getByRole("button", { expanded: false })).toBeInTheDocument()
		expect(screen.queryByTestId("terminal-output")).not.toBeInTheDocument()
	})

	it("shows path review while collapsed and does not offer command rules as a path bypass", () => {
		const { container } = render(
			<ExtensionStateWrapper>
				<CommandExecution
					executionId="review"
					text="rm ../other/file"
					pathApproval={{ outsidePaths: ["/other/file"], unresolved: true }}
				/>
			</ExtensionStateWrapper>,
		)
		expect(screen.getByText("/other/file")).toBeVisible()
		expect(screen.getByRole("note")).toBeVisible()
		fireEvent.click(container.querySelector<HTMLButtonElement>("button[aria-expanded]")!)
		expect(screen.queryByTestId("command-pattern-selector")).not.toBeInTheDocument()
	})

	it("uses persisted final output instead of a stale stream snapshot", () => {
		const { container, rerender } = render(
			<ExtensionStateWrapper>
				<CommandExecution executionId="live" text="pnpm test" />
			</ExtensionStateWrapper>,
		)
		publishStatus({ executionId: "live", status: "started", command: "pnpm test" })
		publishStatus({ executionId: "live", status: "output", output: "Partial output" })
		publishStatus({ executionId: "live", status: "exited", exitCode: 0 })
		rerender(
			<ExtensionStateWrapper>
				<CommandExecution executionId="live" text={"pnpm test\nOutput:\nComplete output"} />
			</ExtensionStateWrapper>,
		)
		fireEvent.click(container.querySelector<HTMLButtonElement>("button[aria-expanded]")!)
		expect(screen.getByTestId("terminal-output")).toHaveTextContent("Complete output")
	})

	it("should render command without output", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="npm install" />
			</ExtensionStateWrapper>,
		)

		expect(screen.getByTestId("code-block")).toHaveTextContent("npm install")
	})

	it("should render command with output", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="npm install\nOutput:\nInstalling packages..." />
			</ExtensionStateWrapper>,
		)

		const codeBlocks = screen.getAllByTestId("code-block")
		expect(codeBlocks[0]).toHaveTextContent("npm install")

		const terminalOutput = screen.getByTestId("terminal-output")
		expect(terminalOutput).toHaveTextContent("Installing packages...")
	})

	it("should render with custom icon and title", () => {
		const icon = <span data-testid="custom-icon">📦</span>
		const title = <span data-testid="custom-title">Installing Dependencies</span>

		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="npm install" icon={icon} title={title} />
			</ExtensionStateWrapper>,
		)

		expect(screen.getByTestId("custom-icon")).toBeInTheDocument()
		expect(screen.getByTestId("custom-title")).toBeInTheDocument()
	})

	it("should show command pattern selector for commands", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="npm install express" />
			</ExtensionStateWrapper>,
		)

		expect(screen.getByTestId("command-pattern-selector")).toBeInTheDocument()
		// Check that the command is shown in the pattern selector
		const selector = screen.getByTestId("command-pattern-selector")
		expect(selector).toHaveTextContent("npm install express")
	})

	it("should handle allow command change", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="git push" />
			</ExtensionStateWrapper>,
		)

		const allowButton = screen.getByText("Allow")
		fireEvent.click(allowButton)

		expect(mockExtensionState.setAllowedCommands).toHaveBeenCalledWith(["npm", "git push"])
		expect(mockExtensionState.setDeniedCommands).toHaveBeenCalledWith(["rm"])
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: {
				allowedCommands: ["npm", "git push"],
				deniedCommands: ["rm"],
			},
		})
	})

	it("should handle deny command change", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="docker run" />
			</ExtensionStateWrapper>,
		)

		const denyButton = screen.getByText("Deny")
		fireEvent.click(denyButton)

		expect(mockExtensionState.setAllowedCommands).toHaveBeenCalledWith(["npm"])
		expect(mockExtensionState.setDeniedCommands).toHaveBeenCalledWith(["rm", "docker run"])
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: {
				allowedCommands: ["npm"],
				deniedCommands: ["rm", "docker run"],
			},
		})
	})

	it("should toggle allowed command", () => {
		// Update the mock state to have "npm test" in allowedCommands
		const stateWithNpmTest = {
			...mockExtensionState,
			allowedCommands: ["npm test"],
			deniedCommands: ["rm"],
		}

		renderExpanded(
			<ShellStateContext.Provider value={stateWithNpmTest as any}>
				<CommandExecution executionId="test-1" text="npm test" />
			</ShellStateContext.Provider>,
		)

		const allowButton = screen.getByText("Allow")
		fireEvent.click(allowButton)

		// "npm test" is already in allowedCommands, so it should be removed
		expect(stateWithNpmTest.setAllowedCommands).toHaveBeenCalledWith([])
		expect(stateWithNpmTest.setDeniedCommands).toHaveBeenCalledWith(["rm"])
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: {
				allowedCommands: [],
				deniedCommands: ["rm"],
			},
		})
	})

	it("should toggle denied command", () => {
		// Update the mock state to have "rm -rf" in deniedCommands
		const stateWithRmRf = {
			...mockExtensionState,
			allowedCommands: ["npm"],
			deniedCommands: ["rm -rf"],
		}

		renderExpanded(
			<ShellStateContext.Provider value={stateWithRmRf as any}>
				<CommandExecution executionId="test-1" text="rm -rf" />
			</ShellStateContext.Provider>,
		)

		const denyButton = screen.getByText("Deny")
		fireEvent.click(denyButton)

		// "rm -rf" is already in deniedCommands, so it should be removed
		expect(stateWithRmRf.setAllowedCommands).toHaveBeenCalledWith(["npm"])
		expect(stateWithRmRf.setDeniedCommands).toHaveBeenCalledWith([])
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: {
				allowedCommands: ["npm"],
				deniedCommands: [],
			},
		})
	})

	it("should parse command with Output: separator", () => {
		const commandText = `npm install
Output:
Installing...`

		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text={commandText} />
			</ExtensionStateWrapper>,
		)

		const codeBlocks = screen.getAllByTestId("code-block")
		expect(codeBlocks[0]).toHaveTextContent("npm install")
	})

	it("should parse command with output", () => {
		const commandText = `npm install
Output:
Suggested patterns: npm, npm install, npm run`

		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text={commandText} />
			</ExtensionStateWrapper>,
		)

		// First check that the command was parsed correctly
		const codeBlocks = screen.getAllByTestId("code-block")
		expect(codeBlocks[0]).toHaveTextContent("npm install")

		const terminalOutput = screen.getByTestId("terminal-output")
		expect(terminalOutput).toHaveTextContent("Suggested patterns: npm, npm install, npm run")

		const selector = screen.getByTestId("command-pattern-selector")
		expect(selector).toBeInTheDocument()
		// Should show the full command in the selector
		expect(selector).toHaveTextContent("npm install")
	})

	it("should handle commands with pipes", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="ls -la | grep test" />
			</ExtensionStateWrapper>,
		)

		const selector = screen.getByTestId("command-pattern-selector")
		expect(selector).toBeInTheDocument()
		// Should show one of the individual commands from the pipe
		expect(selector.textContent).toMatch(/ls -la|grep test/)
	})

	it("should handle commands with && operator", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="npm install && npm test" />
			</ExtensionStateWrapper>,
		)

		const selector = screen.getByTestId("command-pattern-selector")
		expect(selector).toBeInTheDocument()
		// Should show one of the individual commands from the && chain
		expect(selector.textContent).toMatch(/npm install|npm test|npm/)
	})

	it("should not show pattern selector for empty commands", () => {
		renderExpanded(
			<ExtensionStateWrapper>
				<CommandExecution executionId="test-1" text="" />
			</ExtensionStateWrapper>,
		)

		expect(screen.queryByTestId("command-pattern-selector")).not.toBeInTheDocument()
	})

	it("should keep completed output collapsed by default", () => {
		const disabledState = {
			...mockExtensionState,
			terminalShellIntegrationDisabled: true,
		}

		const commandText = `npm install
Output:
Output here`

		renderExpanded(
			<ShellStateContext.Provider value={disabledState as any}>
				<CommandExecution executionId="test-1" text={commandText} />
			</ShellStateContext.Provider>,
		)

		// Completed command output is available for expansion, but starts collapsed.
		const codeBlocks = screen.getAllByTestId("code-block")
		expect(codeBlocks).toHaveLength(1) // Only command block

		const terminalOutput = screen.getByTestId("terminal-output")
		expect(terminalOutput).toHaveTextContent("Output here")
	})

	it("should handle undefined allowedCommands and deniedCommands", () => {
		const stateWithUndefined = {
			...mockExtensionState,
			allowedCommands: undefined,
			deniedCommands: undefined,
		}

		renderExpanded(
			<ShellStateContext.Provider value={stateWithUndefined as any}>
				<CommandExecution executionId="test-1" text="npm install" />
			</ShellStateContext.Provider>,
		)

		// Should show pattern selector when patterns are available
		expect(screen.getByTestId("command-pattern-selector")).toBeInTheDocument()
	})

	it("should handle command change when moving from denied to allowed", () => {
		// Update the mock state to have "rm file.txt" in deniedCommands
		const stateWithRmInDenied = {
			...mockExtensionState,
			allowedCommands: ["npm"],
			deniedCommands: ["rm file.txt"],
		}

		renderExpanded(
			<ShellStateContext.Provider value={stateWithRmInDenied as any}>
				<CommandExecution executionId="test-1" text="rm file.txt" />
			</ShellStateContext.Provider>,
		)

		const allowButton = screen.getByText("Allow")
		fireEvent.click(allowButton)

		// "rm file.txt" should be removed from denied and added to allowed
		expect(stateWithRmInDenied.setAllowedCommands).toHaveBeenCalledWith(["npm", "rm file.txt"])
		expect(stateWithRmInDenied.setDeniedCommands).toHaveBeenCalledWith([])
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: {
				allowedCommands: ["npm", "rm file.txt"],
				deniedCommands: [],
			},
		})
	})

	describe("integration with CommandPatternSelector", () => {
		it("should show complex commands with multiple operators", () => {
			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-6" text="npm install && npm test || echo 'failed'" />
				</ExtensionStateWrapper>,
			)

			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			// Should show one of the individual commands from the complex chain
			expect(selector.textContent).toMatch(/npm install|npm test|echo|npm/)
		})

		it("should handle commands with output", () => {
			const commandWithOutput = `npm install
Output:
Installing packages...
Other output here`

			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution
						executionId="test-6"
						text={commandWithOutput}
						icon={<span>icon</span>}
						title={<span>Run Command</span>}
					/>
				</ExtensionStateWrapper>,
			)

			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			// Should show the command in the selector
			expect(selector).toHaveTextContent("npm install")
		})

		it("should handle commands with subshells", () => {
			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-7" text="echo $(whoami) && git status" />
				</ExtensionStateWrapper>,
			)

			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			// Should show one of the individual commands
			expect(selector.textContent).toMatch(/echo|whoami|git status|git/)
		})

		it("should handle commands with backtick subshells", () => {
			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-8" text="git commit -m `date`" />
				</ExtensionStateWrapper>,
			)

			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			// Should show one of the individual commands
			expect(selector.textContent).toMatch(/git commit|date|git/)
		})

		it("should handle commands with special characters", () => {
			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-9" text="cd ~/projects && npm start" />
				</ExtensionStateWrapper>,
			)

			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			// Should show one of the individual commands
			expect(selector.textContent).toMatch(/cd ~\/projects|npm start|cd|npm/)
		})

		it("should handle commands with mixed content including output", () => {
			const commandWithMixedContent = `npm test
Output:
Running tests...
✓ Test 1 passed
✓ Test 2 passed`

			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution
						executionId="test-10"
						text={commandWithMixedContent}
						icon={<span>icon</span>}
						title={<span>Run Command</span>}
					/>
				</ExtensionStateWrapper>,
			)

			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			// Should show the command in the selector
			expect(selector).toHaveTextContent("npm test")
		})

		it("should update both allowed and denied lists when commands conflict", () => {
			const conflictState = {
				...mockExtensionState,
				allowedCommands: ["git"],
				deniedCommands: ["git push origin main"],
			}

			renderExpanded(
				<ShellStateContext.Provider value={conflictState as any}>
					<CommandExecution executionId="test-11" text="git push origin main" />
				</ShellStateContext.Provider>,
			)

			// Click to allow "git push origin main"
			const allowButton = screen.getByText("Allow")
			fireEvent.click(allowButton)

			// Should add to allowed and remove from denied
			expect(conflictState.setAllowedCommands).toHaveBeenCalledWith(["git", "git push origin main"])
			expect(conflictState.setDeniedCommands).toHaveBeenCalledWith([])
		})

		it("should handle commands with special quotes", () => {
			// Test with a command that has quotes
			const commandWithQuotes = "echo 'test with unclosed quote"

			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-12" text={commandWithQuotes} />
				</ExtensionStateWrapper>,
			)

			// Should still render the command
			expect(screen.getByTestId("code-block")).toHaveTextContent("echo 'test with unclosed quote")

			// Should show pattern selector with a command pattern
			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			expect(selector.textContent).toMatch(/echo/)
		})

		it("should handle empty or whitespace-only commands", () => {
			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-13" text="   " />
				</ExtensionStateWrapper>,
			)

			// Should render without errors
			expect(screen.getByTestId("code-block")).toBeInTheDocument()

			// Should not show pattern selector for empty commands
			expect(screen.queryByTestId("command-pattern-selector")).not.toBeInTheDocument()
		})

		it("should handle commands with only output and no command prefix", () => {
			const outputOnly = `Some output without a command
Multiple lines of output
Without any command prefix`

			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-14" text={outputOnly} />
				</ExtensionStateWrapper>,
			)

			// Should treat the entire text as command when no prefix is found
			const codeBlock = screen.getByTestId("code-block")
			// The mock CodeBlock component renders text content without preserving newlines
			expect(codeBlock.textContent).toContain("Some output without a command")
			expect(codeBlock.textContent).toContain("Multiple lines of output")
			expect(codeBlock.textContent).toContain("Without any command prefix")
		})

		it("should handle simple commands", () => {
			const plainCommand = "docker build ."

			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-15" text={plainCommand} />
				</ExtensionStateWrapper>,
			)

			// Should render the command
			expect(screen.getByTestId("code-block")).toHaveTextContent("docker build .")

			// Should show pattern selector with the full command
			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()
			expect(selector).toHaveTextContent("docker build .")

			// Verify no output is shown (since there's no Output: separator)
			const codeBlocks = screen.getAllByTestId("code-block")
			expect(codeBlocks).toHaveLength(1) // Only the command block, no output block
		})

		it("should handle commands with numeric output", () => {
			const commandWithNumericOutput = `wc -l *.go *.java
Output:
			   10 file1.go
			   20 file2.go
			   15 Main.java
			   45 total`

			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-16" text={commandWithNumericOutput} />
				</ExtensionStateWrapper>,
			)

			// Should render the command and output
			const codeBlocks = screen.getAllByTestId("code-block")
			expect(codeBlocks[0]).toHaveTextContent("wc -l *.go *.java")

			// Should show pattern selector
			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()

			// Should show a command pattern
			expect(selector.textContent).toMatch(/wc/)

			// The output should still be displayed
			const terminalOutput = screen.getByTestId("terminal-output")
			expect(terminalOutput).toBeInTheDocument()
			expect(terminalOutput.textContent).toContain("45 total")
		})

		it("should handle commands with zero output", () => {
			const commandWithZeroTotal = `wc -l *.go *.java
Output:
		     0 total`

			renderExpanded(
				<ExtensionStateWrapper>
					<CommandExecution executionId="test-17" text={commandWithZeroTotal} />
				</ExtensionStateWrapper>,
			)

			// Should show pattern selector
			const selector = screen.getByTestId("command-pattern-selector")
			expect(selector).toBeInTheDocument()

			// Should show a command pattern
			expect(selector.textContent).toMatch(/wc/)

			// The output should still be displayed
			const terminalOutput = screen.getByTestId("terminal-output")
			expect(terminalOutput).toBeInTheDocument()
			expect(terminalOutput).toHaveTextContent("0 total")
		})
	})
})
