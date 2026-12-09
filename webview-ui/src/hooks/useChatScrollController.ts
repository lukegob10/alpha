/**
 * Native chat transcript scroll controller.
 *
 * The transcript deliberately uses the browser's real scroll container instead
 * of a virtualizer. Chat rows have highly variable, asynchronous heights; a
 * virtualizer must estimate the total height and those corrections make the
 * scrollbar thumb jump even when the view remains pinned to the bottom.
 *
 * This controller is the sole owner of automatic scrolling. It follows live
 * output while attached, releases when the user deliberately scrolls upward,
 * and reattaches when native scrolling reaches the real bottom.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { readChatReadingPosition, saveChatReadingPosition, type ChatReadingPosition } from "./chatReadingPosition"

export const CHAT_BOTTOM_EPSILON_PX = 1
export const CHAT_USER_RELEASE_DISTANCE_PX = 24

const GEOMETRY_EPSILON_PX = 0.5

export type ChatScrollMode = "FOLLOWING" | "BROWSING"

export type ChatScrollReleaseReason =
	| "user-scroll"
	| "row-expansion"
	| "task-header-toggle"
	| "checkpoint-navigation"
	| "load-older"

interface ScrollGeometry {
	scrollTop: number
	clientHeight: number
	scrollHeight: number
}

interface ReadingAnchor {
	attribute: "data-chat-message-ts" | "data-chat-prompt-ts" | "data-activity-trace-id"
	identity: string
	viewportOffset: number
}

interface PendingReadingAnchor {
	taskIdentity: string | number
	scroller: HTMLElement
	anchors: ReadingAnchor[]
}

const readingRowSelector = (ts: number) => `[data-chat-message-ts="${ts}"], [data-chat-prompt-ts="${ts}"]`

const captureReadingAnchors = (scroller: HTMLElement): ReadingAnchor[] => {
	const viewport = scroller.getBoundingClientRect()
	const viewportTop = viewport.top
	const atTop = document.elementFromPoint?.(viewport.left + viewport.width / 2, viewport.top + 1)
	let nearest = atTop?.closest<HTMLElement>("[data-chat-message-ts], [data-chat-prompt-ts]") ?? undefined
	if (!nearest || !scroller.contains(nearest)) {
		nearest = undefined
		for (const element of scroller.querySelectorAll<HTMLElement>(
			"[data-chat-message-ts], [data-chat-prompt-ts], [data-activity-trace-id]",
		)) {
			const bounds = element.getBoundingClientRect()
			if (bounds.height <= 0) continue
			nearest = element
			if (bounds.bottom > viewportTop) break
		}
	}
	if (!nearest) return []

	const trace = nearest.querySelector<HTMLElement>("[data-activity-trace-id]")
	const traceBounds = trace?.getBoundingClientRect()
	// A partial render window can move its trace header into a newly mounted older row.
	const elements =
		trace && traceBounds && traceBounds.height > 0 && traceBounds.bottom > viewportTop
			? [trace, nearest]
			: [nearest]
	return elements.map((element) => {
		const attribute = element.hasAttribute("data-chat-message-ts")
			? "data-chat-message-ts"
			: element.hasAttribute("data-chat-prompt-ts")
				? "data-chat-prompt-ts"
				: "data-activity-trace-id"
		return {
			attribute,
			identity: element.getAttribute(attribute)!,
			viewportOffset: element.getBoundingClientRect().top - viewportTop,
		}
	})
}

const readGeometry = (element: HTMLElement): ScrollGeometry => ({
	scrollTop: element.scrollTop,
	clientHeight: element.clientHeight,
	scrollHeight: element.scrollHeight,
})

const distanceFromBottom = ({ scrollTop, clientHeight, scrollHeight }: ScrollGeometry): number =>
	Math.max(0, scrollHeight - clientHeight - scrollTop)

const dimensionsChanged = (previous: ScrollGeometry, current: ScrollGeometry): boolean =>
	Math.abs(previous.clientHeight - current.clientHeight) > GEOMETRY_EPSILON_PX ||
	Math.abs(previous.scrollHeight - current.scrollHeight) > GEOMETRY_EPSILON_PX

export interface UseChatScrollControllerOptions {
	taskKey?: string
	readingTaskId?: string
	resolveReadingRow?: (messageTs: number, previousIndex?: number) => { index: number; messageTs: number } | undefined
	preview?: boolean
	taskTs: number | undefined
	itemCount: number
}

export interface UseChatScrollControllerReturn {
	scrollMode: ChatScrollMode
	readingIndex: number
	showScrollToBottom: boolean
	handleScrollToBottomClick: () => void
	releaseFollow: (reason: ChatScrollReleaseReason) => void
	preserveReadingAnchor: (update: () => void) => void
	setScrollerRef: (element: HTMLElement | null) => void
	setContentRef: (element: HTMLElement | null) => void
	handleScrollerScroll: (event: React.UIEvent<HTMLElement>, loadNewer?: () => void) => void
	handleScrollerWheel: (event: React.WheelEvent<HTMLElement>) => void
	handleScrollerPointerDown: () => void
	handleScrollerPointerUp: () => void
	handleContentLoad: () => void
}

export function useChatScrollController({
	taskKey,
	readingTaskId,
	resolveReadingRow,
	preview = false,
	taskTs,
	itemCount,
}: UseChatScrollControllerOptions): UseChatScrollControllerReturn {
	const hasTask = taskTs !== undefined
	const taskIdentity = hasTask ? (taskKey ?? taskTs) : undefined
	const previewReading = useRef<ChatReadingPosition | undefined>(undefined)
	// Include the preview boundary: a user can scroll or return to the bottom while
	// the full transcript is loading. Read their latest intent before the full commit.
	const openingPosition = useMemo(() => {
		if (!readingTaskId || !hasTask) return undefined
		if (!preview && previewReading.current?.taskId === readingTaskId) return previewReading.current
		const saved = readChatReadingPosition(readingTaskId)
		// VS Code may return the same state object between the preview and full
		// transcript commits. Each newly mounted row window must apply its anchor.
		return saved ? { ...saved } : undefined
	}, [readingTaskId, hasTask, preview])
	const openingPositionRef = useRef<ChatReadingPosition | undefined>(undefined)
	const appliedPositionRef = useRef<{ position: ChatReadingPosition; messageTs: number; index?: number }>()
	const applied = appliedPositionRef.current
	const restored = applied && applied.position === openingPosition ? applied : undefined
	// A still-open bookmark can fold when a later snapshot delivers its turn result.
	// Once the reader moves, subsequent updates must leave their new position alone.
	const trackSavedRow =
		!restored ||
		(openingPositionRef.current === openingPosition && restored.messageTs === openingPosition?.messageTs)
	const pendingMessageTs = trackSavedRow ? openingPosition?.messageTs : undefined
	const previousIndex = restored?.index
	const openingRow = useMemo(
		() => (pendingMessageTs === undefined ? undefined : resolveReadingRow?.(pendingMessageTs, previousIndex)),
		[pendingMessageTs, previousIndex, resolveReadingRow],
	)
	const openingMessageTs = openingRow?.messageTs ?? restored?.messageTs ?? pendingMessageTs
	const openingIndex = openingRow?.index ?? previousIndex
	const [scrollMode, setScrollMode] = useState<ChatScrollMode>(hasTask ? "FOLLOWING" : "BROWSING")
	const scrollModeRef = useRef<ChatScrollMode>(hasTask ? "FOLLOWING" : "BROWSING")
	const transcriptRef = useRef<{ taskIdentity: typeof taskIdentity; itemCount: number }>({
		taskIdentity: undefined,
		itemCount: 0,
	})
	const scrollerRef = useRef<HTMLElement | null>(null)
	const contentRef = useRef<HTMLElement | null>(null)
	const previousGeometryRef = useRef<ScrollGeometry | null>(null)
	const pointerScrollingRef = useRef(false)
	const resizeObserverRef = useRef<ResizeObserver | null>(null)
	const bottomPinFrameRef = useRef<number | null>(null)
	const pendingReadingAnchorRef = useRef<PendingReadingAnchor | null>(null)
	const readingOwnerRef = useRef<string | undefined>(undefined)
	const saveTimer = useRef<number | undefined>(undefined)
	const capturePosition = useCallback((): ChatReadingPosition | undefined => {
		const taskId = readingOwnerRef.current
		const scroller = scrollerRef.current
		if (!taskId || !scroller || scrollModeRef.current !== "BROWSING" || openingPositionRef.current) return
		const row = captureReadingAnchors(scroller).find((anchor) => anchor.attribute !== "data-activity-trace-id")
		if (!row) return
		const messageTs = Number(row.identity)
		if (Number.isFinite(messageTs)) return { taskId, messageTs, viewportOffset: row.viewportOffset }
	}, [])
	const flushReadingPosition = useCallback(() => {
		window.clearTimeout(saveTimer.current)
		saveTimer.current = undefined
		const position = previewReading.current ?? capturePosition()
		if (position && position.taskId === readingOwnerRef.current) saveChatReadingPosition(position.taskId, position)
	}, [capturePosition])
	const scheduleSave = useCallback(() => {
		if (readingOwnerRef.current && saveTimer.current === undefined) {
			saveTimer.current = window.setTimeout(flushReadingPosition, 200)
		}
	}, [flushReadingPosition])

	const cancelBottomPin = useCallback(() => {
		if (bottomPinFrameRef.current === null) {
			return
		}
		window.cancelAnimationFrame(bottomPinFrameRef.current)
		bottomPinFrameRef.current = null
	}, [])

	const transitionTo = useCallback((nextMode: ChatScrollMode) => {
		if (scrollModeRef.current === nextMode) {
			return
		}
		scrollModeRef.current = nextMode
		setScrollMode(nextMode)
	}, [])

	// Bottom following targets the browser's exact maximum instead of an estimated list position.
	const pinToBottom = useCallback(() => {
		const scroller = scrollerRef.current
		const { taskIdentity, itemCount } = transcriptRef.current
		if (!scroller || scrollModeRef.current !== "FOLLOWING" || taskIdentity === undefined || itemCount === 0) {
			return
		}
		const geometry = readGeometry(scroller)
		const bottom = Math.max(0, geometry.scrollHeight - geometry.clientHeight)
		if (Math.abs(geometry.scrollTop - bottom) > CHAT_BOTTOM_EPSILON_PX) {
			scroller.scrollTop = bottom
			geometry.scrollTop = scroller.scrollTop
		}
		previousGeometryRef.current = geometry
	}, [])
	const restoreOpeningPosition = useCallback(() => {
		const opening = openingPositionRef.current
		const scroller = scrollerRef.current
		if (!opening || !scroller || openingMessageTs === undefined || opening.taskId !== readingOwnerRef.current)
			return
		const element = scroller.querySelector<HTMLElement>(readingRowSelector(openingMessageTs))
		if (!element) return
		let bounds = element.getBoundingClientRect()
		let offset = openingMessageTs === opening.messageTs ? opening.viewportOffset : 0
		if (bounds.height <= 0) {
			// A details group can reopen collapsed. Show its disclosure in the same
			// reading window instead of expanding old activity or losing the reader.
			const hidden = element.querySelector<HTMLElement>("[hidden][id]")
			if (!hidden) return
			const control = Array.from(
				scroller.querySelectorAll<HTMLElement>('[aria-expanded="false"][aria-controls]'),
			).find((button) => button.getAttribute("aria-controls")?.split(" ").includes(hidden.id))
			if (!control) return
			bounds = control.getBoundingClientRect()
			if (bounds.height <= 0) return
			offset = 0
		}
		const delta = bounds.top - scroller.getBoundingClientRect().top - offset
		if (Math.abs(delta) > GEOMETRY_EPSILON_PX) scroller.scrollTop = Math.max(0, scroller.scrollTop + delta)
		previousGeometryRef.current = readGeometry(scroller)
		appliedPositionRef.current = { position: opening, messageTs: openingMessageTs, index: openingIndex }
	}, [openingMessageTs, openingIndex])

	const scheduleBottomPin = useCallback(() => {
		const { taskIdentity, itemCount } = transcriptRef.current
		if (
			scrollModeRef.current !== "FOLLOWING" ||
			taskIdentity === undefined ||
			itemCount === 0 ||
			bottomPinFrameRef.current !== null
		) {
			return
		}

		bottomPinFrameRef.current = window.requestAnimationFrame(() => {
			bottomPinFrameRef.current = null
			pinToBottom()
		})
	}, [pinToBottom])

	const reconnectResizeObserver = useCallback(() => {
		resizeObserverRef.current?.disconnect()
		resizeObserverRef.current = null

		if (typeof ResizeObserver === "undefined") {
			return
		}

		const scroller = scrollerRef.current
		const content = contentRef.current
		if (!scroller && !content) {
			return
		}

		// Resize delivery follows animation callbacks. Pin here so a resized final row
		// cannot paint at the previous scroll position for a frame.
		const observer = new ResizeObserver(() => {
			if (openingPositionRef.current) restoreOpeningPosition()
			else pinToBottom()
		})
		if (scroller) {
			observer.observe(scroller)
		}
		if (content) {
			observer.observe(content)
		}
		resizeObserverRef.current = observer
	}, [pinToBottom, restoreOpeningPosition])

	const releaseFollow = useCallback(
		(_reason: ChatScrollReleaseReason) => {
			openingPositionRef.current = undefined
			pendingReadingAnchorRef.current = null
			cancelBottomPin()
			transitionTo("BROWSING")
		},
		[cancelBottomPin, transitionTo],
	)

	const preserveReadingAnchor = useCallback((update: () => void) => {
		const scroller = scrollerRef.current
		const { taskIdentity } = transcriptRef.current
		const anchors =
			scrollModeRef.current === "BROWSING" && scroller && taskIdentity !== undefined
				? captureReadingAnchors(scroller)
				: []
		pendingReadingAnchorRef.current =
			scroller && taskIdentity !== undefined && anchors.length > 0 ? { taskIdentity, scroller, anchors } : null
		try {
			update()
		} catch (error) {
			pendingReadingAnchorRef.current = null
			throw error
		}
	}, [])

	const enterFollowMode = useCallback(() => {
		pendingReadingAnchorRef.current = null
		openingPositionRef.current = undefined
		previewReading.current = undefined
		if (readingOwnerRef.current) saveChatReadingPosition(readingOwnerRef.current)
		transitionTo("FOLLOWING")
		scheduleBottomPin()
	}, [scheduleBottomPin, transitionTo])

	const setScrollerRef = useCallback(
		(element: HTMLElement | null) => {
			if (scrollerRef.current !== element) {
				if (scrollerRef.current && saveTimer.current !== undefined) flushReadingPosition()
				pendingReadingAnchorRef.current = null
			}
			scrollerRef.current = element
			previousGeometryRef.current = element ? readGeometry(element) : null
			reconnectResizeObserver()
			scheduleBottomPin()
		},
		[reconnectResizeObserver, scheduleBottomPin, flushReadingPosition],
	)

	const setContentRef = useCallback(
		(element: HTMLElement | null) => {
			contentRef.current = element
			reconnectResizeObserver()
			scheduleBottomPin()
		},
		[reconnectResizeObserver, scheduleBottomPin],
	)

	useEffect(() => {
		if (!resizeObserverRef.current) reconnectResizeObserver()
		const flushPending = () => {
			if (saveTimer.current !== undefined) flushReadingPosition()
		}
		window.addEventListener("pagehide", flushPending)
		return () => {
			window.removeEventListener("pagehide", flushPending)
			flushPending()
			pendingReadingAnchorRef.current = null
			cancelBottomPin()
			resizeObserverRef.current?.disconnect()
			resizeObserverRef.current = null
		}
	}, [cancelBottomPin, reconnectResizeObserver, flushReadingPosition])

	// A new task starts attached to its output. Appending to the same task never
	// overrides an explicit browsing decision.
	useLayoutEffect(() => {
		if (previewReading.current) saveChatReadingPosition(previewReading.current.taskId, previewReading.current)
		readingOwnerRef.current = hasTask ? readingTaskId : undefined
		openingPositionRef.current = openingPosition
		previewReading.current = undefined
	}, [taskIdentity, readingTaskId, openingPosition, hasTask])

	useLayoutEffect(() => {
		const previous = transcriptRef.current
		const taskChanged = previous.taskIdentity !== taskIdentity
		transcriptRef.current = { taskIdentity, itemCount }
		if (taskChanged) {
			pendingReadingAnchorRef.current = null
			pointerScrollingRef.current = false
			previousGeometryRef.current = null
			transitionTo(taskIdentity === undefined || openingPositionRef.current ? "BROWSING" : "FOLLOWING")
		}
		if (taskChanged || previous.itemCount === 0) {
			cancelBottomPin()
			pinToBottom()
		} else {
			scheduleBottomPin()
		}
	}, [taskIdentity, itemCount, cancelBottomPin, pinToBottom, scheduleBottomPin, transitionTo])

	useLayoutEffect(() => {
		restoreOpeningPosition()
		const scroller = scrollerRef.current
		// A rewind can remove a saved row. Only fall back after authoritative rows mount;
		// the preview can legitimately omit the saved position.
		if (
			!preview &&
			openingPositionRef.current &&
			openingMessageTs !== undefined &&
			scroller?.clientHeight &&
			scroller.querySelector("[data-chat-message-ts]") &&
			!scroller.querySelector(readingRowSelector(openingMessageTs))
		) {
			enterFollowMode()
			pinToBottom()
		}
	}, [openingPosition, openingMessageTs, itemCount, preview, restoreOpeningPosition, enterFollowMode, pinToBottom])

	// History prepends may leave itemCount unchanged. Restore once after their commit,
	// using a surviving row rather than total height, which can also include new output.
	useLayoutEffect(() => {
		const pending = pendingReadingAnchorRef.current
		pendingReadingAnchorRef.current = null
		if (
			!pending ||
			scrollModeRef.current !== "BROWSING" ||
			pending.taskIdentity !== taskIdentity ||
			pending.scroller !== scrollerRef.current
		) {
			return
		}

		const scroller = pending.scroller
		const viewportTop = scroller.getBoundingClientRect().top
		for (const anchor of pending.anchors) {
			// Canonical trace IDs may contain punctuation; compare values without building a CSS selector from them.
			const element = Array.from(scroller.querySelectorAll<HTMLElement>(`[${anchor.attribute}]`)).find(
				(candidate) => candidate.getAttribute(anchor.attribute) === anchor.identity,
			)
			const bounds = element?.getBoundingClientRect()
			if (!bounds || bounds.height <= 0) continue
			const displacement = bounds.top - viewportTop - anchor.viewportOffset
			if (Math.abs(displacement) > GEOMETRY_EPSILON_PX) {
				scroller.scrollTop = Math.max(0, scroller.scrollTop + displacement)
			}
			previousGeometryRef.current = readGeometry(scroller)
			break
		}
	})

	const handleScrollerScroll = useCallback(
		(event: React.UIEvent<HTMLElement>, loadNewer?: () => void) => {
			if (event.target !== event.currentTarget) {
				return
			}

			const current = readGeometry(event.currentTarget)
			const previous = previousGeometryRef.current
			previousGeometryRef.current = current

			if (!previous || transcriptRef.current.taskIdentity === undefined) {
				return
			}

			const remaining = distanceFromBottom(current)
			const movedUp = current.scrollTop < previous.scrollTop - GEOMETRY_EPSILON_PX
			const layoutChanged = dimensionsChanged(previous, current)

			if (scrollModeRef.current === "BROWSING") {
				if (current.scrollTop !== previous.scrollTop && !layoutChanged) openingPositionRef.current = undefined
				// A nearby scrollIntoView position can still be a deliberate reading anchor.
				// Reattach only at the real bottom, allowing fractional scrollTop rounding;
				// a simultaneous row resize cannot veto reaching that boundary.
				const hasNewer = event.currentTarget.hasAttribute("data-chat-has-newer")
				if (!openingPositionRef.current) {
					if (!hasNewer && remaining <= CHAT_BOTTOM_EPSILON_PX) {
						enterFollowMode()
						return
					}
					// Start the next page during downward scrolling, while the current one is still visible.
					if (hasNewer && current.scrollTop > previous.scrollTop && remaining <= current.clientHeight / 2) {
						loadNewer?.()
					}
				}
				// A preview can be replaced on the next event. Keep its small anchor
				// available for that commit without writing VS Code state on every scroll.
				if (preview) previewReading.current = capturePosition() ?? previewReading.current
				scheduleSave()
				return
			}

			if (
				movedUp &&
				!layoutChanged &&
				(pointerScrollingRef.current || remaining >= CHAT_USER_RELEASE_DISTANCE_PX)
			) {
				releaseFollow("user-scroll")
				if (preview) previewReading.current = capturePosition()
				scheduleSave()
				return
			}

			if (remaining > CHAT_BOTTOM_EPSILON_PX) {
				scheduleBottomPin()
			}
		},
		[enterFollowMode, releaseFollow, scheduleBottomPin, scheduleSave, preview, capturePosition],
	)

	const handleScrollerWheel = useCallback(
		(event: React.WheelEvent<HTMLElement>) => {
			pendingReadingAnchorRef.current = null
			openingPositionRef.current = undefined
			if (event.deltaY < 0 && scrollModeRef.current === "FOLLOWING") {
				releaseFollow("user-scroll")
			}
		},
		[releaseFollow],
	)

	const handleScrollerPointerDown = useCallback(() => {
		pendingReadingAnchorRef.current = null
		openingPositionRef.current = undefined
		pointerScrollingRef.current = true
	}, [])

	const handleScrollerPointerUp = useCallback(() => {
		pointerScrollingRef.current = false
	}, [])

	const handleContentLoad = useCallback(() => {
		scheduleBottomPin()
	}, [scheduleBottomPin])

	const handleScrollToBottomClick = useCallback(() => {
		if (transcriptRef.current.itemCount === 0) {
			return
		}
		enterFollowMode()
	}, [enterFollowMode])

	return {
		scrollMode,
		readingIndex:
			restored && restored.messageTs === openingMessageTs && restored.index === openingIndex
				? -1
				: (openingRow?.index ?? -1),
		showScrollToBottom: hasTask && itemCount > 0 && scrollMode === "BROWSING",
		handleScrollToBottomClick,
		releaseFollow,
		preserveReadingAnchor,
		setScrollerRef,
		setContentRef,
		handleScrollerScroll,
		handleScrollerWheel,
		handleScrollerPointerDown,
		handleScrollerPointerUp,
		handleContentLoad,
	}
}
