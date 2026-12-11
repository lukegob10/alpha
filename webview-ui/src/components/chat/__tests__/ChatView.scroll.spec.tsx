import React, { useImperativeHandle } from "react"
import { installNativeTestFocus } from "@/utils/test-native-focus"
import { act, fireEvent, render, waitFor } from "@/utils/test-utils"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import type { AlphaMessage } from "@alpha-code/types"

import { ExtensionStateContextProvider } from "@src/context/ExtensionStateContext"
import { vscode } from "@src/utils/vscode"

import ChatView, { type ChatViewProps } from "../ChatView"

vi.mock("@/i18n/TranslationContext", async () => {
	const { default: i18n } = await import("@/i18n/setup")
	return {
		useAppTranslation: () => ({
			t: (key: string) => (key.startsWith("chat:transcript.") ? i18n.t(key, { lng: "en" }) : key),
			i18n,
		}),
	}
})

interface ExtensionStateMessage {
	type: "state"
	state: {
		version: string
		alphaMessages: AlphaMessage[]
		currentTaskId?: string
		currentTaskItem?: { id: string; number: number; task: string; ts: number }
		taskHistory: unknown[]
		shouldShowAnnouncement: boolean
		allowedCommands: string[]
		alwaysAllowExecute: boolean
	}
}

function nullDefaultModule() {
	return { default: () => null }
}

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() } }))
vi.mock("use-sound", () => ({ default: vi.fn().mockImplementation(() => [vi.fn()]) }))
vi.mock("@src/components/cloud/CloudUpsellDialog", () => ({ CloudUpsellDialog: () => null }))
vi.mock("@src/hooks/useCloudUpsell", () => ({
	useCloudUpsell: () => ({
		isOpen: false,
		openUpsell: vi.fn(),
		closeUpsell: vi.fn(),
		handleConnect: vi.fn(),
	}),
}))

vi.mock("../common/VersionIndicator", nullDefaultModule)
vi.mock("../history/HistoryPreview", nullDefaultModule)
vi.mock("@src/components/welcome/AlphaHero", nullDefaultModule)
vi.mock("../Announcement", nullDefaultModule)
vi.mock("@src/components/agents/ManagedAgentTree", () => ({ ManagedAgentTree: () => null }))
vi.mock("../TaskHeader", () => ({
	default: ({ onExpandedChange }: { onExpandedChange?: () => void }) => (
		<button data-testid="task-header" onClick={onExpandedChange}>
			Toggle task header
		</button>
	),
}))
vi.mock("../CheckpointWarning", () => ({ CheckpointWarning: () => null }))
vi.mock("../QueuedMessages", () => ({ QueuedMessages: () => null }))
vi.mock("../WorktreeSelector", () => ({ WorktreeSelector: () => null }))
vi.mock("../FileChangesPanel", () => ({ default: () => <div data-testid="file-changes-panel" /> }))

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeLink: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/ui", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/components/ui")>()
	return {
		...actual,
		StandardTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	}
})

vi.mock("../ChatTextArea", () => {
	const MockTextArea = React.forwardRef(function MockTextArea(
		props: {
			contextControl?: React.ReactNode
			inputValue?: string
			setInputValue?: (value: string) => void
			onSend: () => void
			sendingDisabled?: boolean
		},
		ref: React.ForwardedRef<{ focus: () => void }>,
	) {
		useImperativeHandle(ref, () => ({ focus: () => {} }))
		return (
			<>
				{props.contextControl}
				<input
					data-testid="chat-input"
					value={props.inputValue ?? ""}
					onChange={(event) => props.setInputValue?.(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !props.sendingDisabled) {
							props.onSend()
						}
					}}
				/>
			</>
		)
	})

	return { default: MockTextArea, ChatTextArea: MockTextArea }
})

vi.mock("../ChatRow", () => ({
	default: ({
		message,
		isTaskPrompt,
		isExpanded,
		onToggleExpand,
	}: {
		message: AlphaMessage
		isTaskPrompt?: boolean
		isExpanded: boolean
		onToggleExpand: (ts: number) => void
	}) => (
		<div data-testid="chat-row" data-task-prompt={isTaskPrompt} data-expanded={isExpanded}>
			{message.ts}
			{isTaskPrompt && <button onClick={() => onToggleExpand(message.ts)}>Toggle opening prompt</button>}
		</div>
	),
}))

const props: ChatViewProps = {
	isHidden: false,
	showAnnouncement: false,
	hideAnnouncement: () => {},
}

const buildMessages = (baseTs: number): AlphaMessage[] => [
	{ type: "say", say: "text", ts: baseTs, text: "task" },
	{ type: "say", say: "text", ts: baseTs + 1, text: "row-1" },
	{ type: "say", say: "text", ts: baseTs + 2, text: "row-2" },
]

const buildMessagesWithCheckpoint = (baseTs: number): AlphaMessage[] => [
	{ type: "say", say: "text", ts: baseTs, text: "task" },
	{ type: "say", say: "text", ts: baseTs + 1, text: "row-1" },
	{ type: "say", say: "checkpoint_saved", ts: baseTs + 2, text: "checkpoint-1" },
	{ type: "say", say: "text", ts: baseTs + 3, text: "row-2" },
]

const postState = (alphaMessages: AlphaMessage[], taskId?: string) => {
	const message: ExtensionStateMessage = {
		type: "state",
		state: {
			version: "1.0.0",
			alphaMessages,
			...(taskId
				? {
						currentTaskId: taskId,
						currentTaskItem: {
							id: taskId,
							number: 1,
							task: "Long persisted task",
							ts: 1,
						},
					}
				: {}),
			taskHistory: [],
			shouldShowAnnouncement: false,
			allowedCommands: [],
			alwaysAllowExecute: false,
		},
	}

	window.dispatchEvent(new MessageEvent("message", { data: message }))
}

const renderView = () =>
	render(
		<ExtensionStateContextProvider>
			<QueryClientProvider client={new QueryClient()}>
				<ChatView {...props} />
			</QueryClientProvider>
		</ExtensionStateContextProvider>,
	)

const hydrate = async (alphaMessages = buildMessages(Date.now() - 3_000)) => {
	renderView()
	await act(async () => postState(alphaMessages))
	await waitFor(() => {
		const content = document.querySelector("[data-testid='chat-transcript-content']")
		expect(content).toBeTruthy()
		expect(content?.getAttribute("data-count")).toBe(String(Math.max(0, alphaMessages.length - 1)))
	})
}

const getScrollable = (): HTMLElement => {
	const element = document.querySelector("[data-testid='chat-transcript-scroller']")
	if (!(element instanceof HTMLElement)) {
		throw new Error("Expected native chat transcript scroller")
	}
	return element
}

const setScrollGeometry = (
	element: HTMLElement,
	{ scrollHeight, clientHeight, scrollTop }: { scrollHeight: number; clientHeight: number; scrollTop: number },
) => {
	Object.defineProperties(element, {
		scrollHeight: { configurable: true, value: scrollHeight },
		clientHeight: { configurable: true, value: clientHeight },
		scrollTop: { configurable: true, writable: true, value: scrollTop },
	})
}

const seedBottomGeometry = (element: HTMLElement) => {
	setScrollGeometry(element, { scrollHeight: 1_000, clientHeight: 400, scrollTop: 600 })
	fireEvent.scroll(element)
}

const beginBrowsing = async (element: HTMLElement) => {
	fireEvent.wheel(element, { deltaY: -120 })
	element.scrollTop = 450
	fireEvent.scroll(element)
	await waitFor(() => expect(getScrollToBottomButton()).toBeVisible())
}

const getScrollToBottomButton = (): HTMLButtonElement => {
	const button = document.querySelector("button[aria-label='chat:scrollToBottom']")
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error("Expected scroll-to-bottom button")
	}
	return button
}

function readForwardFromBookmark(scroller: HTMLElement, selector: string, navigation: "scrollbar" | "wheel" | "touch") {
	const mounted = () => scroller.querySelectorAll("[data-chat-message-ts]").length
	// Folded rows can fit in one viewport. Wheel and touch gestures there have no native scroll event.
	const initialHeight = navigation === "scrollbar" ? 1_200 : scroller.clientHeight
	Object.defineProperty(scroller, "scrollHeight", {
		configurable: true,
		get: () => initialHeight + (mounted() - 80) * 10,
	})
	const readingOffset = scroller.scrollHeight - scroller.clientHeight - (navigation === "scrollbar" ? 80 : 0)
	scroller.scrollTop = readingOffset
	if (navigation === "scrollbar") {
		fireEvent.pointerDown(scroller)
		fireEvent.scroll(scroller)
		fireEvent.pointerUp(scroller)
	} else if (navigation === "wheel") {
		const nested = scroller.querySelector<HTMLElement>(selector)!
		nested.style.overflowY = "auto"
		setScrollGeometry(nested, { scrollHeight: 400, clientHeight: 120, scrollTop: 20 })
		fireEvent.wheel(nested, { deltaY: 80 })
		fireEvent.keyDown(nested, { key: "PageDown" })
		fireEvent.wheel(scroller, { deltaX: 90, deltaY: 5 })
		fireEvent.wheel(scroller, { ctrlKey: true, deltaY: 80 })
		fireEvent.scroll(scroller)
		expect(mounted()).toBe(80)
		// Clipped message content can extend below its box without being scrollable.
		nested.style.overflowY = "hidden"
		fireEvent.wheel(nested, { deltaY: 80 })
	} else {
		const finger = { identifier: 1, clientX: 60, clientY: 140 }
		fireEvent.touchStart(scroller, { touches: [finger] })
		fireEvent.touchEnd(scroller, { changedTouches: [finger] })
		expect(mounted()).toBe(80)
		fireEvent.touchStart(scroller, { touches: [finger] })
		fireEvent.touchEnd(scroller, { changedTouches: [{ ...finger, clientY: 20 }] })
	}
	expect(mounted()).toBe(180)
	fireEvent.scroll(scroller)
	expect(mounted()).toBe(180)
	expect(scroller.scrollTop).toBe(readingOffset)
	expect(scroller.querySelector(selector)).toBeInTheDocument()
}

describe("ChatView native scroll behavior", () => {
	it("keeps following when an inner scroll area consumes an upward wheel gesture", async () => {
		await hydrate()
		const scroller = getScrollable()
		const inner = scroller.querySelector<HTMLElement>("[data-chat-message-ts]")!
		inner.style.overflowY = "auto"
		setScrollGeometry(inner, { scrollTop: 30, clientHeight: 60, scrollHeight: 200 })
		fireEvent.wheel(inner, { deltaY: -20 })
		expect(scroller).toHaveStyle({ overflowAnchor: "none" })
		expect(document.querySelector("button[aria-label='chat:scrollToBottom']")).toBeNull()
	})

	it("releases follow for an upward key on the transcript and enables native reading-position anchoring", async () => {
		await hydrate()
		const scroller = getScrollable()
		expect(scroller).toHaveStyle({ overflowAnchor: "none" })
		fireEvent.keyDown(scroller, { key: "ArrowUp" })
		expect(getScrollToBottomButton()).toBeVisible()
		expect(scroller).toHaveStyle({ overflowAnchor: "auto" })
	})

	it("streams transcript updates without scheduling periodic cache cleanup", async () => {
		const schedule = vi.spyOn(globalThis, "setInterval")
		const messages = buildMessages(1000)
		try {
			await hydrate(messages)
			for (let index = 0; index < 10; index++) {
				await act(async () =>
					postState([
						...messages,
						{ type: "say", say: "text", ts: 1003, text: `Update ${index}`, partial: true },
					]),
				)
			}
			expect(document.querySelector("[data-testid='chat-transcript-content']")).toHaveAttribute("data-count", "3")
			expect(schedule.mock.calls.filter(([, delay]) => delay === 60_000)).toHaveLength(0)
		} finally {
			schedule.mockRestore()
		}
	})

	it("keeps an expanded opening prompt open during updates and releases automatic bottom following", async () => {
		const messages = buildMessages(1000)
		await hydrate(messages)
		seedBottomGeometry(getScrollable())
		const prompt = document.querySelector<HTMLElement>("[data-task-prompt='true']")!
		fireEvent.click(prompt.querySelector("button")!)
		expect(prompt).toHaveAttribute("data-expanded", "true")
		await waitFor(() => expect(getScrollToBottomButton()).toBeVisible())
		await act(async () => postState([...messages, { type: "say", say: "text", ts: 1003, text: "Next response" }]))
		expect(prompt).toHaveAttribute("data-expanded", "true")
		fireEvent.click(getScrollToBottomButton())
		await waitFor(() => expect(document.querySelector("button[aria-label='chat:scrollToBottom']")).toBeNull())
		fireEvent.click(prompt.querySelector("button")!)
		expect(prompt).toHaveAttribute("data-expanded", "false")
		await waitFor(() => expect(getScrollToBottomButton()).toBeVisible())
	})

	it("pins metadata outside the scroller and renders the opening prompt once inside it", async () => {
		const messages = buildMessages(1000)
		await hydrate(messages)
		const header = document.querySelector<HTMLElement>("[data-testid='task-header']")
		const prompts = document.querySelectorAll("[data-task-prompt='true']")
		expect(getScrollable()).not.toContainElement(header)
		expect(prompts).toHaveLength(1)
		expect(getScrollable()).toContainElement(prompts[0] as HTMLElement)
		expect(prompts[0]).toHaveTextContent("1000")
		fireEvent.click(header as HTMLElement)
		await act(async () => postState([...messages, { type: "say", say: "text", ts: 1003, text: "next reply" }]))
		expect(document.querySelectorAll("[data-task-prompt='true']")).toHaveLength(1)
		expect(messages[0].say).toBe("text")
	})

	it("centers the transcript and dock with symmetric scrollbar space", async () => {
		await hydrate()
		expect(document.querySelector("[data-testid='chat-transcript-content']")).toHaveClass("chat-column")
		expect(document.querySelector("[data-testid='chat-bottom-dock']")).toHaveClass("chat-column")
		expect(getScrollable()).toHaveStyle({ scrollbarGutter: "stable both-edges" })
	})

	it("bounds the synchronous row mount cost for a long transcript", async () => {
		const baseTs = Date.now() - 10_000
		const messages: AlphaMessage[] = Array.from({ length: 1_001 }, (_, index) => ({
			type: "say",
			say: "text",
			ts: baseTs + index,
			text: index === 0 ? "task" : `row-${index}`,
		}))

		renderView()
		await act(async () => postState(messages))

		expect(document.querySelectorAll("[data-testid='chat-row']")).toHaveLength(80)
		expect(document.querySelector("[data-testid='chat-load-older']")).toBeTruthy()
		expect(document.querySelector("[data-testid='chat-transcript-content']")).toHaveAttribute("data-count", "1000")
		expect(document.querySelector("[data-task-prompt='true']")).toBeNull()

		fireEvent.click(document.querySelector("[data-testid='chat-load-older']") as HTMLElement)
		expect(document.querySelectorAll("[data-testid='chat-row']")).toHaveLength(180)
		expect(document.querySelector("[data-task-prompt='true']")).toBeNull()

		fireEvent.click(document.querySelector("[data-testid='chat-load-all']") as HTMLElement)
		expect(document.querySelectorAll("[data-testid='chat-row']")).toHaveLength(1001)
		expect(document.querySelectorAll("[data-task-prompt='true']")).toHaveLength(1)
	})

	it("resets the render window when a pending task receives its persisted transcript", async () => {
		const baseTs = Date.now() - 10_000
		const messages: AlphaMessage[] = Array.from({ length: 1_001 }, (_, index) => ({
			type: "say",
			say: "text",
			ts: baseTs + index,
			text: index === 0 ? "task" : `row-${index}`,
		}))

		renderView()
		await act(async () => postState([], "long-task"))
		const pendingScroller = getScrollable()
		const restoreFocus = installNativeTestFocus()
		try {
			pendingScroller.focus()
			await act(async () => postState(messages, "long-task"))
			expect(getScrollable()).toBe(pendingScroller)
			expect(pendingScroller).toHaveFocus()
		} finally {
			restoreFocus()
		}
		expect(document.querySelectorAll("[data-testid='chat-row']")).toHaveLength(80)
		expect(document.querySelector("[data-testid='chat-load-older']")).toBeTruthy()
	})

	it.each([
		{ messageTs: 2345, selector: '[data-chat-message-ts="2345"]', navigation: "scrollbar" },
		{ messageTs: 2000, selector: '[data-chat-prompt-ts="2000"]', navigation: "wheel" },
		{ messageTs: 2346, selector: '[data-chat-message-ts="2346"]', navigation: "touch" },
		{ messageTs: 2994, selector: '[data-chat-message-ts="2994"]', navigation: "latest page" },
	] as const)(
		"restores saved row $messageTs through the preview and full transcript ($navigation)",
		async ({ messageTs, selector, navigation }) => {
			const id = "restore-position"
			const bookmark = { taskId: id, messageTs, viewportOffset: -25 }
			let state: unknown = { alphaChatReadingPositions: [bookmark] }
			vi.mocked(vscode.getState).mockImplementation(() => state)
			vi.mocked(vscode.setState).mockImplementation((next) => {
				state = next
				return next
			})
			try {
				renderView()
				await act(async () => postState([], id))
				const scroller = getScrollable()
				setScrollGeometry(scroller, { scrollHeight: 1_200, clientHeight: 400, scrollTop: 0 })
				const rowBounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
					this: HTMLElement,
				) {
					return this.matches(selector)
						? new DOMRect(0, 430 - scroller.scrollTop, 300, 60)
						: new DOMRect(0, 0, 300, 40)
				})
				try {
					// Match the host reproduction, including a saved row already in the 23-row
					// preview and all 1,001 display groups in the authoritative transcript.
					const rows: AlphaMessage[] = [
						{ type: "say", say: "text", ts: 2000, text: "Opening prompt" },
						...Array.from(
							{ length: 1_000 },
							(_, i): AlphaMessage => ({
								type: "say",
								say: i % 2 ? "text" : "user_feedback",
								text: `Evidence ${i}`,
								ts: 2001 + i,
							}),
						),
						{ type: "say", say: "completion_result", ts: 3001, text: "Completed review" },
						{ type: "ask", ask: "resume_completed_task", ts: 3002 },
					]
					const publish = (alphaMessages: AlphaMessage[], seq: number, isPreview = false) =>
						act(async () =>
							window.dispatchEvent(
								new MessageEvent("message", {
									data: {
										type: "state",
										state: {
											currentTaskId: id,
											currentView: { type: "task", taskId: id },
											alphaMessages,
											alphaMessagesSeq: seq,
											taskStateSeq: seq,
											...(isPreview ? { alphaMessagesPreview: true } : {}),
										},
									},
								}),
							),
						)
					await publish([rows[0], ...rows.slice(-24, -1)], 10, true)
					expect(document.querySelector('[data-chat-message-ts="3001"]')).toBeInTheDocument()
					expect(state).toMatchObject({ alphaChatReadingPositions: [bookmark] })
					await publish(rows, 11)
					expect(getScrollable()).toBe(scroller)
					expect(scroller.querySelector("[data-count]")).toHaveAttribute("data-count", "1001")
					expect(scroller.querySelectorAll("[data-chat-message-ts]")).toHaveLength(80)
					expect(scroller.querySelector(selector)?.getBoundingClientRect().top).toBe(-25)
					if (navigation === "latest page") {
						expect(scroller).not.toHaveAttribute("data-chat-has-newer")
						expect(scroller.querySelector("[data-chat-message-index]")).toHaveAttribute(
							"data-chat-message-index",
							"921",
						)
					} else {
						expect(scroller).toHaveAttribute("data-chat-has-newer")
						readForwardFromBookmark(scroller, selector, navigation)
						scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight
						fireEvent.keyDown(scroller, { key: "PageDown" })
						expect(scroller.querySelectorAll("[data-chat-message-ts]")).toHaveLength(280)
						expect(scroller).not.toHaveTextContent(/Load newer messages|transcript\.loadNewer/)
						expect(scroller.querySelector('[data-chat-message-ts="3001"]')).toBeNull()
						if (navigation === "scrollbar") {
							scroller.focus()
							fireEvent.keyDown(scroller, { key: "End" })
						} else {
							fireEvent.click(getScrollToBottomButton())
						}
						expect(scroller).not.toHaveAttribute("data-chat-has-newer")
						expect(scroller.querySelector('[data-chat-message-ts="3001"]')).toBeInTheDocument()
						expect(scroller.querySelectorAll("[data-chat-message-ts]")).toHaveLength(80)
						await waitFor(() =>
							expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight),
						)
					}
				} finally {
					rowBounds.mockRestore()
				}
			} finally {
				vi.mocked(vscode.getState).mockReset()
				vi.mocked(vscode.setState).mockReset()
			}
		},
	)

	it.each([
		{ scenario: "the last turn", laterTurn: false, separateCompletion: false },
		{ scenario: "a turn followed by more work", laterTurn: true, separateCompletion: false },
		{ scenario: "a completion delivered after the initial rows", laterTurn: false, separateCompletion: true },
	])(
		"opens a saved position in folded work at its own answer for $scenario",
		async ({ laterTurn, separateCompletion }) => {
			const taskId = "long-completed-run"
			const completedTs = 1 + 80 * 60_000
			vi.mocked(vscode.getState).mockReturnValue({
				alphaChatReadingPositions: [{ taskId, messageTs: 160, viewportOffset: -25 }],
			})
			try {
				const messages: AlphaMessage[] = [
					{ type: "say", say: "text", ts: 1, text: "Opening prompt" },
					...Array.from(
						{ length: 300 },
						(_, i): AlphaMessage => ({
							type: "say",
							say: "text",
							ts: i + 2,
							text: `Progress update ${i}`,
						}),
					),
					{ type: "say", say: "completion_result", ts: completedTs, text: "Finished the original request" },
				]
				if (laterTurn) {
					messages.push(
						{ type: "say", say: "user_feedback", ts: completedTs + 1, text: "Another request" },
						...Array.from(
							{ length: 150 },
							(_, i): AlphaMessage => ({
								type: "say",
								say: "text",
								ts: completedTs + i + 2,
								text: "Later work",
							}),
						),
						{
							type: "say",
							say: "completion_result",
							ts: completedTs + 152,
							text: "Finished the later request",
						},
					)
				}
				renderView()
				await act(async () => postState([], taskId))
				const scroller = getScrollable()
				setScrollGeometry(scroller, { scrollHeight: 1_200, clientHeight: 400, scrollTop: 0 })
				const resultSelector = `[data-chat-message-ts="${completedTs}"]`
				const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
					this: HTMLElement,
				) {
					return this.matches(resultSelector)
						? new DOMRect(0, 430 - scroller.scrollTop, 300, 120)
						: new DOMRect(0, 0, 300, 40)
				})
				try {
					if (separateCompletion) {
						await act(async () => postState(messages.slice(0, -1), taskId))
						expect(
							scroller.querySelector('[data-chat-message-ts="160"] [data-testid="chat-row"]'),
						).toBeVisible()
					}
					await act(async () => postState(messages, taskId))
					expect(scroller.querySelector(`${resultSelector} [data-testid="chat-row"]`)).toBeVisible()
					expect(scroller.querySelector(resultSelector)?.getBoundingClientRect().top).toBe(0)
					expect(scroller.querySelectorAll("[data-chat-message-ts]")).toHaveLength(80)
					expect(scroller.hasAttribute("data-chat-has-newer")).toBe(laterTurn)
					expect(
						scroller.querySelector('[data-activity-trace-id][aria-expanded="false"]'),
					).toBeInTheDocument()
				} finally {
					bounds.mockRestore()
				}
			} finally {
				vi.mocked(vscode.getState).mockReset()
			}
		},
	)

	it("gives different saved chats their own scroller when their opening timestamps coincide", async () => {
		const first = buildMessages(1000)
		const second = [...first.slice(0, 1), { ...first[1], text: "A separate saved reply" }]
		renderView()
		await act(async () => postState(first, "first-chat"))
		const firstScroller = getScrollable()
		await act(async () => postState(second, "second-chat"))
		expect(getScrollable()).not.toBe(firstScroller)
	})

	it("keeps a reopened final reply at the bottom through late layout until the reader scrolls away", async () => {
		let notifyContentResize: (() => void) | undefined
		vi.stubGlobal(
			"ResizeObserver",
			class implements ResizeObserver {
				constructor(private readonly notify: ResizeObserverCallback) {}
				observe(element: Element) {
					if (element.matches("[data-testid='chat-transcript-content']")) {
						notifyContentResize = () => this.notify([], this)
					}
				}
				unobserve() {}
				disconnect() {}
			},
		)
		try {
			renderView()
			await act(async () => postState(buildMessages(1000), "previous-chat"))
			seedBottomGeometry(getScrollable())
			await beginBrowsing(getScrollable())

			await act(async () =>
				postState(
					[
						...buildMessages(2000),
						{ type: "say", say: "completion_result", ts: 2003, text: "Saved final reply", partial: false },
					],
					"completed-chat",
				),
			)
			const scroller = getScrollable()
			setScrollGeometry(scroller, { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 })
			expect(notifyContentResize).toBeTypeOf("function")
			act(() => notifyContentResize!())
			await waitFor(() => expect(scroller.scrollTop).toBe(600))

			// A late diagram layout is observed after animation callbacks and before the browser paints.
			Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1350 })
			act(() => notifyContentResize!())
			expect(scroller.scrollTop).toBe(950)

			await beginBrowsing(scroller)
			Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1600 })
			act(() => notifyContentResize!())
			expect(scroller.scrollTop).toBe(450)
			expect(getScrollToBottomButton()).toBeVisible()
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("keeps a visible history row at its viewport offset when Load older prepends messages", async () => {
		const baseTs = Date.now() - 10_000
		const messages: AlphaMessage[] = Array.from({ length: 1_001 }, (_, index) => ({
			type: "say",
			say: "text",
			ts: baseTs + index,
			text: index === 0 ? "task" : `row-${index}`,
		}))
		await hydrate(messages)
		const scroller = getScrollable()
		setScrollGeometry(scroller, { scrollHeight: 1_000, clientHeight: 400, scrollTop: 50 })
		const row = document.querySelector<HTMLElement>(`[data-chat-message-ts="${baseTs + 921}"]`)!
		vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
			const renderedCount = document.querySelectorAll("[data-chat-message-ts]").length
			return new DOMRect(0, 120 + (renderedCount - 80) * 3 - scroller.scrollTop, 300, 40)
		})
		const viewportOffset = row.getBoundingClientRect().top

		fireEvent.click(document.querySelector("[data-testid='chat-load-older']") as HTMLElement)

		expect(document.querySelectorAll("[data-chat-message-ts]")).toHaveLength(180)
		expect(scroller.scrollTop).toBe(350)
		expect(row.getBoundingClientRect().top).toBe(viewportOffset)
		expect(getScrollToBottomButton()).toBeVisible()
	})

	it("uses a real bounded scroller with exact non-virtualized content", async () => {
		await hydrate()
		const scroller = getScrollable()
		const content = document.querySelector("[data-testid='chat-transcript-content']")

		expect(scroller).toHaveStyle({ overflowAnchor: "none" })
		expect(scroller).toHaveClass("overflow-y-auto", "overscroll-contain")
		expect(scroller).toHaveAttribute("data-chat-transcript-scroller", "true")
		expect(content).toContainElement(document.querySelector("[data-testid='chat-message-0']"))
		expect(document.querySelector("[data-testid='virtuoso-scroller']")).toBeNull()
	})

	it("loads one earlier page only on deliberate upward input at the history boundary", async () => {
		const rows: AlphaMessage[] = Array.from({ length: 1001 }, (_, i) => ({
			type: "say",
			say: "text",
			text: String(i),
			ts: i + 1,
		}))
		await hydrate(rows)
		const scroller = getScrollable()
		const rendered = () => scroller.querySelectorAll("[data-chat-message-ts]").length
		setScrollGeometry(scroller, { scrollHeight: 1200, clientHeight: 400, scrollTop: 0 })
		fireEvent.scroll(scroller)
		fireEvent.wheel(scroller, { deltaY: 50 })
		fireEvent.wheel(scroller, { deltaY: -50, ctrlKey: true })
		fireEvent.wheel(scroller, { deltaY: -5, deltaX: 100 })
		const nested = scroller.querySelector<HTMLElement>("[data-chat-message-ts]")!
		nested.scrollTop = 20
		fireEvent.wheel(nested, { deltaY: -50 })
		expect(rendered()).toBe(80)
		fireEvent.wheel(scroller, { deltaY: -60 })
		expect(rendered()).toBe(180)
		scroller.scrollTop = 200
		fireEvent.keyDown(scroller, { key: "PageUp" })
		expect(rendered()).toBe(180)
		scroller.scrollTop = 0
		fireEvent.keyDown(scroller, { key: "ArrowUp" })
		expect(rendered()).toBe(280)
	})

	it("keeps the input dock outside the bounded transcript scroller", async () => {
		const baseTs = Date.now() - 3_000
		await hydrate([
			...buildMessages(baseTs),
			{
				type: "say",
				say: "tool",
				ts: baseTs + 3,
				text: JSON.stringify({ tool: "appliedDiff", path: "src/file.ts", diff: "+line" }),
			},
		])
		const scrollable = getScrollable()
		const viewport = scrollable.parentElement
		const dock = document.querySelector("[data-testid='chat-bottom-dock']")

		expect(viewport).toHaveAttribute("data-testid", "chat-transcript-viewport")
		expect(viewport).toHaveClass("min-h-0", "flex-1", "overflow-hidden")
		expect(dock).toHaveClass("flex", "shrink-0", "flex-col")
		expect(viewport?.nextElementSibling).toBe(dock)
		expect(dock).not.toContainElement(scrollable)
		expect(scrollable).toContainElement(document.querySelector("[data-testid='file-changes-panel']"))
		expect(dock).toContainElement(document.querySelector("[data-testid='chat-input']"))
	})

	it("restores the exact bottom after composer-driven viewport changes", async () => {
		await hydrate()
		const scrollable = getScrollable()
		seedBottomGeometry(scrollable)

		setScrollGeometry(scrollable, { scrollHeight: 1_000, clientHeight: 250, scrollTop: 600 })
		fireEvent.scroll(scrollable)

		await waitFor(() => expect(scrollable.scrollTop).toBe(750))
		expect(scrollable.scrollHeight - scrollable.clientHeight - scrollable.scrollTop).toBe(0)
		expect(document.querySelector("button[aria-label='chat:scrollToBottom']")).toBeNull()
	})

	it("does not let streamed output steal a deliberate history position", async () => {
		await hydrate()
		const scrollable = getScrollable()
		seedBottomGeometry(scrollable)
		await beginBrowsing(scrollable)

		setScrollGeometry(scrollable, { scrollHeight: 1_400, clientHeight: 400, scrollTop: 450 })
		fireEvent.load(scrollable)
		await new Promise((resolve) => window.setTimeout(resolve, 30))

		expect(scrollable.scrollTop).toBe(450)
		expect(getScrollToBottomButton()).toBeVisible()
	})

	it("reattaches when native scrolling reaches the true bottom during a row resize", async () => {
		await hydrate()
		const scrollable = getScrollable()
		seedBottomGeometry(scrollable)
		await beginBrowsing(scrollable)

		setScrollGeometry(scrollable, { scrollHeight: 1_100, clientHeight: 400, scrollTop: 700 })
		fireEvent.scroll(scrollable)

		await waitFor(() => expect(document.querySelector("button[aria-label='chat:scrollToBottom']")).toBeNull())
		expect(scrollable.scrollHeight - scrollable.clientHeight - scrollable.scrollTop).toBe(0)
	})

	it("re-anchors the explicit bottom action to the exact native maximum", async () => {
		await hydrate()
		const scrollable = getScrollable()
		seedBottomGeometry(scrollable)
		await beginBrowsing(scrollable)

		fireEvent.click(getScrollToBottomButton())

		await waitFor(() => expect(scrollable.scrollTop).toBe(600))
		expect(document.querySelector("button[aria-label='chat:scrollToBottom']")).toBeNull()
	})

	it("uses stable message keys and native checkpoint navigation", async () => {
		const scrollIntoView = vi.fn()
		const messages = buildMessagesWithCheckpoint(Date.now() - 3_000)
		await hydrate(messages)
		const checkpoint = document.querySelector<HTMLElement>("[data-chat-message-index='1']")
		expect(checkpoint).toBeTruthy()
		Object.defineProperty(checkpoint!, "scrollIntoView", { configurable: true, value: scrollIntoView })

		fireEvent.click(document.querySelector("[data-testid='task-header']") as HTMLElement)
		const checkpointButton = await waitFor(() => {
			const button = document.querySelector("button[aria-label='chat:scrollToLatestCheckpoint']")
			expect(button).toBeInstanceOf(HTMLButtonElement)
			return button as HTMLButtonElement
		})
		fireEvent.click(checkpointButton)

		expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" })
	})

	it("opens a collapsed trace before navigating to a checkpoint inside it", async () => {
		const messages = buildMessagesWithCheckpoint(Date.now() - 3_000)
		messages.push({ ts: Date.now(), type: "say", say: "completion_result", text: "Done", partial: false })
		await hydrate(messages)
		const checkpoint = document.querySelector<HTMLElement>("[data-chat-message-index='1']")!
		expect(checkpoint).not.toBeVisible()
		const scrollIntoView = vi.fn()
		Object.defineProperty(checkpoint, "scrollIntoView", { configurable: true, value: scrollIntoView })
		fireEvent.click(document.querySelector("[data-testid='task-header']") as HTMLElement)
		const checkpointButton = await waitFor(() => {
			const button = document.querySelector("button[aria-label='chat:scrollToLatestCheckpoint']")
			expect(button).toBeInstanceOf(HTMLButtonElement)
			return button as HTMLButtonElement
		})
		fireEvent.click(checkpointButton)
		await waitFor(() => expect(checkpoint).toBeVisible())
		expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" })
	})

	it("keeps previous-checkpoint navigation through unrelated stream updates", async () => {
		const messages: AlphaMessage[] = [
			...buildMessagesWithCheckpoint(1000),
			{ type: "say", say: "checkpoint_saved", ts: 1004, text: "checkpoint-2" },
			{ type: "say", say: "text", ts: 1005, text: "Streaming", partial: true },
		]
		await hydrate(messages)
		const olderScroll = vi.fn()
		const latestScroll = vi.fn()
		Object.defineProperty(document.querySelector("[data-chat-message-index='1']"), "scrollIntoView", {
			configurable: true,
			value: olderScroll,
		})
		Object.defineProperty(document.querySelector("[data-chat-message-index='3']"), "scrollIntoView", {
			configurable: true,
			value: latestScroll,
		})
		fireEvent.click(document.querySelector("[data-testid='task-header']") as HTMLElement)
		const checkpointButton = document.querySelector("button[aria-label='chat:scrollToLatestCheckpoint']")!
		fireEvent.click(checkpointButton)
		await waitFor(() => expect(latestScroll).toHaveBeenCalledTimes(1))

		await act(async () => postState([...messages.slice(0, -1), { ...messages.at(-1)!, text: "Streaming more" }]))
		fireEvent.click(checkpointButton)

		await waitFor(() => expect(olderScroll).toHaveBeenCalledTimes(1))
		expect(latestScroll).toHaveBeenCalledTimes(1)
	})

	it("keeps wheel scrolling active over the floating controls", async () => {
		await hydrate()
		const scrollable = getScrollable()
		const scrollBy = vi.fn()
		Object.defineProperty(scrollable, "scrollBy", { configurable: true, value: scrollBy })
		seedBottomGeometry(scrollable)
		await beginBrowsing(scrollable)

		fireEvent.wheel(getScrollToBottomButton(), { deltaY: 120 })
		expect(scrollBy).toHaveBeenCalledWith({ top: 120, behavior: "auto" })
	})
})
