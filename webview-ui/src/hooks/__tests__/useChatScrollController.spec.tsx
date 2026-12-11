import React from "react"
import { act, render, renderHook } from "@/utils/test-utils"

import { useChatScrollController, type UseChatScrollControllerOptions } from "../useChatScrollController"
import { readChatReadingPosition, saveChatReadingPosition } from "../chatReadingPosition"
import { vscode } from "@src/utils/vscode"

let nextFrameId = 1
let frameCallbacks = new Map<number, FrameRequestCallback>()
let resizeObserverCallback: ResizeObserverCallback | undefined

const flushFrame = () => {
	const callbacks = [...frameCallbacks.values()]
	frameCallbacks.clear()
	act(() => callbacks.forEach((callback) => callback(performance.now())))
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

const createReadingAnchor = (
	scroller: HTMLElement,
	attribute: "data-chat-message-ts" | "data-activity-trace-id",
	identity: string,
	position: { top: number; height: number },
) => {
	const element = document.createElement("div")
	element.setAttribute(attribute, identity)
	vi.spyOn(element, "getBoundingClientRect").mockImplementation(
		() =>
			new DOMRect(
				0,
				scroller.getBoundingClientRect().top + position.top - scroller.scrollTop,
				300,
				position.height,
			),
	)
	scroller.append(element)
	return element
}

const emitScroll = (result: { current: ReturnType<typeof useChatScrollController> }, scroller: HTMLElement) => {
	act(() => {
		result.current.handleScrollerScroll({
			target: scroller,
			currentTarget: scroller,
		} as unknown as React.UIEvent<HTMLElement>)
	})
}

const createHarness = (overrides: Partial<UseChatScrollControllerOptions> = {}) => {
	const initialProps: UseChatScrollControllerOptions = {
		taskTs: 100,
		itemCount: 3,
		...overrides,
	}
	const hook = renderHook((props: UseChatScrollControllerOptions) => useChatScrollController(props), {
		initialProps,
	})
	const scroller = document.createElement("div")
	const content = document.createElement("div")
	setScrollGeometry(scroller, { scrollHeight: 1_000, clientHeight: 400, scrollTop: 600 })
	act(() => {
		hook.result.current.setScrollerRef(scroller)
		hook.result.current.setContentRef(content)
	})

	return { ...hook, initialProps, scroller, content }
}

describe("useChatScrollController", () => {
	beforeEach(() => {
		nextFrameId = 1
		frameCallbacks = new Map()
		resizeObserverCallback = undefined
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			const id = nextFrameId++
			frameCallbacks.set(id, callback)
			return id
		})
		vi.stubGlobal("cancelAnimationFrame", (id: number) => {
			frameCallbacks.delete(id)
		})
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(private callback: ResizeObserverCallback) {
					resizeObserverCallback = callback
				}
				observe() {}
				disconnect() {
					if (resizeObserverCallback === this.callback) resizeObserverCallback = undefined
				}
			},
		)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("coalesces automatic bottom triggers through one frame and pins the exact native bottom", () => {
		const { result, scroller } = createHarness()
		scroller.scrollTop = 450

		act(() => {
			result.current.handleContentLoad()
			resizeObserverCallback?.([], {} as ResizeObserver)
			resizeObserverCallback?.([], {} as ResizeObserver)
		})

		expect(frameCallbacks).toHaveLength(1)
		flushFrame()
		expect(scroller.scrollTop).toBe(600)
	})

	it("keeps the final line in view before painting a delayed diagram resize", () => {
		const { scroller } = createHarness()
		flushFrame()

		// ResizeObserver delivers after this frame's animation callbacks and before its paint.
		for (const scrollHeight of [1_360, 1_240, 1_600]) {
			const scrollTop = Math.min(scroller.scrollTop, scrollHeight - scroller.clientHeight)
			setScrollGeometry(scroller, { scrollHeight, clientHeight: 400, scrollTop })
			act(() => resizeObserverCallback?.([], {} as ResizeObserver))

			expect(scroller.scrollTop + scroller.clientHeight).toBe(scrollHeight)
		}
	})

	it("positions the first populated commit of a restored task at the bottom", () => {
		const { rerender, initialProps, scroller } = createHarness({ taskKey: "saved", itemCount: 0 })
		setScrollGeometry(scroller, { scrollHeight: 1_850, clientHeight: 400, scrollTop: 0 })
		rerender({ ...initialProps, itemCount: 4 })

		expect(scroller.scrollTop).toBe(1_450)
	})

	it("saves a browsing anchor on departure and restores it after a remount and transcript hydration", () => {
		const taskId = "reading-a"
		const existingState = { alphaEditorChat: { version: 1 } }
		vscode.setState(existingState)
		const first = createHarness({ taskKey: taskId, readingTaskId: taskId })
		flushFrame()
		createReadingAnchor(first.scroller, "data-chat-message-ts", "321", { top: 430, height: 200 })
		act(() => first.result.current.releaseFollow("user-scroll"))
		first.scroller.scrollTop = 475
		emitScroll(first.result, first.scroller)
		act(() => first.result.current.setScrollerRef(null))
		first.unmount()
		expect(readChatReadingPosition(taskId)).toEqual({ taskId, messageTs: 321, viewportOffset: -45 })
		expect(vscode.getState()).toMatchObject(existingState)

		const next = createHarness({
			taskKey: taskId,
			readingTaskId: taskId,
			preview: true,
			resolveReadingRow: (messageTs) => (messageTs === 321 ? { index: 2, messageTs } : undefined),
		})
		expect(next.result.current.scrollMode).toBe("BROWSING")
		expect(next.result.current.readingIndex).toBe(2)
		setScrollGeometry(next.scroller, { scrollHeight: 1800, clientHeight: 400, scrollTop: 0 })
		const rowGeometry = { top: 670, height: 200 }
		createReadingAnchor(next.scroller, "data-chat-message-ts", "321", rowGeometry)
		next.rerender({ ...next.initialProps, itemCount: 400, preview: false })
		expect(next.scroller.scrollTop).toBe(715)
		// A diagram above the restored row finishes laying out after the first paint.
		rowGeometry.top += 320
		act(() => resizeObserverCallback?.([], {} as ResizeObserver))
		expect(next.scroller.scrollTop).toBe(1035)

		act(() => next.result.current.handleScrollToBottomClick())
		expect(readChatReadingPosition(taskId)).toBeUndefined()
		next.rerender({ ...next.initialProps, taskKey: "reading-b", readingTaskId: "reading-b" })
		expect(next.result.current.scrollMode).toBe("FOLLOWING")
	})

	it("bounds persisted positions and ignores malformed input", () => {
		vscode.setState({ alphaChatReadingPositions: [null, {}, { taskId: "x", messageTs: "1" }] })
		expect(readChatReadingPosition("x")).toBeUndefined()
		for (let i = 0; i < 14; i++) {
			saveChatReadingPosition(String(i), { taskId: String(i), messageTs: i + 100, viewportOffset: -i })
		}
		expect(readChatReadingPosition("3")).toBeUndefined()
		expect(readChatReadingPosition("4")?.messageTs).toBe(104)
		expect(readChatReadingPosition("13")?.viewportOffset).toBe(-13)
	})

	it("coalesces native scroll events into a single durable reading-position update", () => {
		vi.useFakeTimers()
		const taskId = "scroll-burst"
		const { result, scroller, unmount } = createHarness({ taskKey: taskId, readingTaskId: taskId })
		const spy = vi.spyOn(vscode, "setState")
		try {
			flushFrame()
			createReadingAnchor(scroller, "data-chat-message-ts", "350", { top: 430, height: 200 })
			act(() => result.current.releaseFollow("user-scroll"))
			for (let i = 0; i < 25; i++) {
				scroller.scrollTop = 470 + i
				emitScroll(result, scroller)
			}
			expect(spy).not.toHaveBeenCalled()
			act(() => vi.advanceTimersByTime(200))
			expect(spy).toHaveBeenCalledTimes(1)
			expect(readChatReadingPosition(taskId)?.viewportOffset).toBe(-64)
		} finally {
			unmount()
			spy.mockRestore()
			vi.useRealTimers()
		}
	})

	it("returns to the latest output when the full restored transcript no longer contains the saved row", () => {
		const taskId = "rewound"
		saveChatReadingPosition(taskId, { taskId, messageTs: 99, viewportOffset: -35 })
		const { result, scroller, rerender, initialProps } = createHarness({
			taskKey: taskId,
			readingTaskId: taskId,
			preview: true,
		})
		createReadingAnchor(scroller, "data-chat-message-ts", "110", { top: 600, height: 100 })
		rerender({ ...initialProps, preview: false })
		flushFrame()
		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(scroller.scrollTop).toBe(600)
		expect(readChatReadingPosition(taskId)).toBeUndefined()
	})

	it("cancels a pending bottom pin while the selected task has no transcript", () => {
		const { result, rerender, initialProps, scroller } = createHarness({ taskKey: "saved" })
		flushFrame()
		act(() => result.current.handleContentLoad())
		scroller.scrollTop = 420
		rerender({ ...initialProps, taskTs: undefined })
		act(() => resizeObserverCallback?.([], {} as ResizeObserver))
		flushFrame()

		expect(scroller.scrollTop).toBe(420)
		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it("continues to observe layout after StrictMode replays effects and disconnects on unmount", () => {
		function Transcript() {
			const { setScrollerRef, setContentRef } = useChatScrollController({ taskTs: 100, itemCount: 3 })
			return (
				<div ref={setScrollerRef} data-testid="scroller">
					<div ref={setContentRef} />
				</div>
			)
		}
		const { getByTestId, unmount } = render(
			<React.StrictMode>
				<Transcript />
			</React.StrictMode>,
		)
		const scroller = getByTestId("scroller")
		flushFrame()
		setScrollGeometry(scroller, { scrollHeight: 1_250, clientHeight: 400, scrollTop: 600 })
		act(() => resizeObserverCallback?.([], {} as ResizeObserver))
		flushFrame()
		expect(scroller.scrollTop).toBe(850)

		unmount()
		expect(resizeObserverCallback).toBeUndefined()
	})

	it("preserves browsing when a saved task's opening message replaces its metadata timestamp", () => {
		const { result, rerender, initialProps, scroller } = createHarness({ taskKey: "saved" })
		flushFrame()
		act(() => result.current.handleScrollerWheel({ deltaY: -80 } as React.WheelEvent<HTMLElement>))
		scroller.scrollTop = 500
		emitScroll(result, scroller)

		rerender({ ...initialProps, taskTs: 10, itemCount: 4 })
		act(() => resizeObserverCallback?.([], {} as ResizeObserver))
		flushFrame()

		expect(scroller.scrollTop).toBe(500)
		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it("releases follow immediately for an upward wheel gesture", () => {
		const { result } = createHarness()
		flushFrame()

		act(() => {
			result.current.handleScrollerWheel({ deltaY: -1 } as React.WheelEvent<HTMLElement>)
		})

		expect(result.current.scrollMode).toBe("BROWSING")
		expect(result.current.showScrollToBottom).toBe(true)
	})

	it("releases follow when a native scrollbar drag moves upward", () => {
		const { result, scroller } = createHarness()
		flushFrame()

		act(() => result.current.handleScrollerPointerDown())
		scroller.scrollTop = 550
		emitScroll(result, scroller)
		act(() => result.current.handleScrollerPointerUp())

		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it("does not misclassify viewport or content resizing as user escape", () => {
		const { result, scroller } = createHarness()
		flushFrame()

		setScrollGeometry(scroller, { scrollHeight: 1_250, clientHeight: 250, scrollTop: 450 })
		emitScroll(result, scroller)
		flushFrame()

		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(scroller.scrollTop).toBe(1_000)
	})

	it("reattaches at the real bottom even if row geometry changed during the scroll", () => {
		const { result, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("row-expansion"))

		scroller.scrollTop = 450
		emitScroll(result, scroller)
		setScrollGeometry(scroller, { scrollHeight: 1_100, clientHeight: 400, scrollTop: 700 })
		emitScroll(result, scroller)
		flushFrame()

		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(result.current.showScrollToBottom).toBe(false)
		expect(scroller.scrollTop).toBe(700)
	})

	it("stays in browsing mode when a collapsing row clamps the scrollbar to the bottom", () => {
		const { result, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("user-scroll"))
		scroller.scrollTop = 450
		emitScroll(result, scroller)
		setScrollGeometry(scroller, { scrollHeight: 700, clientHeight: 400, scrollTop: 300 })
		emitScroll(result, scroller)
		act(() => resizeObserverCallback?.([], {} as ResizeObserver))
		flushFrame()
		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it.each([1.01, 9, 12])("preserves a reading position %spx above the native bottom", (remaining) => {
		const { result, rerender, initialProps, scroller } = createHarness()
		// Match the narrow question fixture: its aligned header leaves 9px below the viewport.
		setScrollGeometry(scroller, { scrollHeight: 825, clientHeight: 551, scrollTop: 274 })
		flushFrame()
		act(() => result.current.handleScrollerWheel({ deltaY: -80 } as React.WheelEvent<HTMLElement>))
		scroller.scrollTop = 194
		emitScroll(result, scroller)

		// Native scrollIntoView, focus, or downward browsing can stop short of the actual bottom.
		const readingPosition = 274 - remaining
		scroller.scrollTop = readingPosition
		emitScroll(result, scroller)
		flushFrame()
		expect(scroller.scrollTop).toBe(readingPosition)
		expect(result.current.scrollMode).toBe("BROWSING")
		expect(result.current.showScrollToBottom).toBe(true)

		setScrollGeometry(scroller, { scrollHeight: 925, clientHeight: 551, scrollTop: readingPosition })
		rerender({ ...initialProps, itemCount: 4 })
		act(() => {
			result.current.handleContentLoad()
			resizeObserverCallback?.([], {} as ResizeObserver)
		})
		flushFrame()
		expect(scroller.scrollTop).toBe(readingPosition)
		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it.each([0, 0.5, 1])("reattaches within the native bottom rounding tolerance of %spx", (remaining) => {
		const { result, scroller } = createHarness()
		flushFrame()
		act(() => result.current.handleScrollerWheel({ deltaY: -80 } as React.WheelEvent<HTMLElement>))
		scroller.scrollTop = 520
		emitScroll(result, scroller)
		scroller.scrollTop = 600 - remaining
		emitScroll(result, scroller)
		flushFrame()

		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(result.current.showScrollToBottom).toBe(false)
		expect(scroller.scrollTop).toBe(600 - remaining)
	})

	it("never follows content growth while the user is browsing", () => {
		const { result, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("checkpoint-navigation"))
		scroller.scrollTop = 450

		setScrollGeometry(scroller, { scrollHeight: 1_500, clientHeight: 400, scrollTop: 450 })
		act(() => {
			result.current.handleContentLoad()
			resizeObserverCallback?.([], {} as ResizeObserver)
		})
		flushFrame()

		expect(scroller.scrollTop).toBe(450)
		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it("cancels a pending pin as soon as browsing takes ownership", () => {
		const { result, scroller } = createHarness()
		scroller.scrollTop = 450
		act(() => result.current.releaseFollow("task-header-toggle"))
		flushFrame()

		expect(scroller.scrollTop).toBe(450)
	})

	it("re-enters follow mode and pins for the explicit bottom action", () => {
		const { result, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("row-expansion"))
		scroller.scrollTop = 450

		act(() => result.current.handleScrollToBottomClick())
		flushFrame()

		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(scroller.scrollTop).toBe(600)
	})

	it("resets a switched task to follow mode without reviving follow on append", () => {
		const { result, rerender, initialProps, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("row-expansion"))
		scroller.scrollTop = 450

		rerender({ ...initialProps, itemCount: 4 })
		flushFrame()
		expect(result.current.scrollMode).toBe("BROWSING")
		expect(scroller.scrollTop).toBe(450)

		rerender({ ...initialProps, taskTs: 200, itemCount: 4 })
		flushFrame()
		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(scroller.scrollTop).toBe(600)
	})

	it("preserves the visible message offset when history prepends and output appends in one commit", () => {
		const { result, rerender, initialProps, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("load-older"))
		scroller.scrollTop = 450
		vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 40, 300, 400))
		createReadingAnchor(scroller, "data-chat-message-ts", "200", { top: 200, height: 100 })
		const position = { top: 430, height: 120 }
		const message = createReadingAnchor(scroller, "data-chat-message-ts", "400", position)
		message.setAttribute("data-chat-message-index", "1")
		const viewportOffset = message.getBoundingClientRect().top - scroller.getBoundingClientRect().top

		act(() => {
			result.current.preserveReadingAnchor(() => {
				// Prepending moves this row by 300px; independently appended output adds another 600px.
				position.top += 300
				message.setAttribute("data-chat-message-index", "20")
				setScrollGeometry(scroller, { scrollHeight: 1_900, clientHeight: 400, scrollTop: 450 })
				rerender(initialProps)
			})
		})

		expect(scroller.scrollTop).toBe(750)
		expect(message.getBoundingClientRect().top - scroller.getBoundingClientRect().top).toBe(viewportOffset)
		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it("tracks a trace control when loading history moves its header into another row", () => {
		const { result, rerender, initialProps, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("load-older"))
		scroller.scrollTop = 450
		const traceId = 'turn:run"id]:turn\\id'
		const previousPosition = { top: 500, height: 80 }
		const previousRow = createReadingAnchor(scroller, "data-chat-message-ts", "500", previousPosition)
		const previousControl = createReadingAnchor(scroller, "data-activity-trace-id", traceId, {
			top: 500,
			height: 30,
		})
		previousRow.append(previousControl)
		const viewportOffset = previousControl.getBoundingClientRect().top
		let nextControl: HTMLElement | undefined

		act(() => {
			result.current.preserveReadingAnchor(() => {
				previousPosition.height = 0
				previousControl.remove()
				const nextRow = createReadingAnchor(scroller, "data-chat-message-ts", "300", { top: 730, height: 80 })
				nextControl = createReadingAnchor(scroller, "data-activity-trace-id", traceId, { top: 730, height: 30 })
				nextRow.append(nextControl)
				setScrollGeometry(scroller, { scrollHeight: 1_300, clientHeight: 400, scrollTop: 450 })
				rerender(initialProps)
			})
		})

		expect(scroller.scrollTop).toBe(680)
		expect(nextControl?.getBoundingClientRect().top).toBe(viewportOffset)
		expect(result.current.scrollMode).toBe("BROWSING")
	})

	it("lets explicit checkpoint navigation supersede a pending history anchor", () => {
		const { result, rerender, initialProps, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("load-older"))
		scroller.scrollTop = 450
		const position = { top: 500, height: 80 }
		createReadingAnchor(scroller, "data-chat-message-ts", "500", position)

		act(() => {
			result.current.preserveReadingAnchor(() => {
				position.top += 300
			})
			result.current.releaseFollow("checkpoint-navigation")
			rerender(initialProps)
		})

		expect(scroller.scrollTop).toBe(450)
	})

	it("does not carry a pending history anchor into a task with the same transcript timestamps", () => {
		const { result, rerender, initialProps, scroller } = createHarness({ taskKey: "task-one" })
		flushFrame()
		act(() => result.current.releaseFollow("load-older"))
		scroller.scrollTop = 450
		const position = { top: 500, height: 80 }
		createReadingAnchor(scroller, "data-chat-message-ts", "500", position)

		act(() => {
			result.current.preserveReadingAnchor(() => {
				position.top += 300
				rerender({ ...initialProps, taskKey: "task-two" })
			})
		})

		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(scroller.scrollTop).toBe(600)
	})

	it("does not restore a history anchor onto a replacement scroller", () => {
		const { result, rerender, initialProps, scroller } = createHarness()
		flushFrame()
		act(() => result.current.releaseFollow("load-older"))
		scroller.scrollTop = 450
		const position = { top: 500, height: 80 }
		createReadingAnchor(scroller, "data-chat-message-ts", "500", position)
		const replacement = document.createElement("div")
		setScrollGeometry(replacement, { scrollHeight: 1_300, clientHeight: 400, scrollTop: 100 })
		createReadingAnchor(replacement, "data-chat-message-ts", "500", { top: 800, height: 80 })

		act(() => {
			result.current.preserveReadingAnchor(() => {
				position.top += 300
				result.current.setScrollerRef(replacement)
				rerender(initialProps)
			})
		})

		expect(scroller.scrollTop).toBe(450)
		expect(replacement.scrollTop).toBe(100)
	})

	it("keeps following output when a preserving update runs without browsing ownership", () => {
		const { result, rerender, initialProps, scroller } = createHarness()
		flushFrame()
		const position = { top: 650, height: 80 }
		createReadingAnchor(scroller, "data-chat-message-ts", "650", position)

		act(() => {
			result.current.preserveReadingAnchor(() => {
				position.top += 300
				setScrollGeometry(scroller, { scrollHeight: 1_300, clientHeight: 400, scrollTop: 600 })
				rerender({ ...initialProps, itemCount: 4 })
			})
		})
		flushFrame()

		expect(result.current.scrollMode).toBe("FOLLOWING")
		expect(scroller.scrollTop).toBe(900)
	})
})
