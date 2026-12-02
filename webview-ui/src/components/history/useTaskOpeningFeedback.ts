import { useCallback, useEffect, useRef, useState } from "react"

import type { ExtensionMessage } from "@alpha-code/types"

import { useCachedTranscriptRevisionReader } from "@/context/ExtensionStateContext"
import { vscode } from "@/utils/vscode"

export const TASK_OPENING_FEEDBACK_TIMEOUT_MS = 30_000

export type OpenHistoryTask = (taskId: string, requestId: string) => void

/**
 * Provides immediate selection feedback while the extension restores a task.
 * The host acknowledges with taskOpenResult; the timeout is only a failure escape.
 */
export function useTaskOpeningFeedback(taskId: string, onOpenTask?: OpenHistoryTask) {
	const getCachedTranscriptRevision = useCachedTranscriptRevisionReader()
	const [isOpening, setIsOpening] = useState(false)
	const requestIdRef = useRef<string>()
	const resetTimeoutRef = useRef<number | undefined>(undefined)

	const clearOpening = useCallback(() => {
		if (resetTimeoutRef.current !== undefined) {
			window.clearTimeout(resetTimeoutRef.current)
			resetTimeoutRef.current = undefined
		}
		requestIdRef.current = undefined
		setIsOpening(false)
	}, [])

	useEffect(
		() => () => {
			if (resetTimeoutRef.current !== undefined) {
				window.clearTimeout(resetTimeoutRef.current)
			}
		},
		[],
	)

	useEffect(() => {
		const onMessage = (event: MessageEvent<ExtensionMessage>) => {
			const message = event.data
			const requestId = requestIdRef.current
			if (
				!requestId ||
				message?.type !== "taskOpenResult" ||
				message.taskId !== taskId ||
				message.requestId !== requestId ||
				typeof message.success !== "boolean"
			) {
				return
			}
			clearOpening()
		}
		window.addEventListener("message", onMessage)
		return () => window.removeEventListener("message", onMessage)
	}, [clearOpening, taskId])

	const openTask = useCallback(() => {
		if (requestIdRef.current) {
			return
		}

		const requestId = crypto.randomUUID()
		requestIdRef.current = requestId
		setIsOpening(true)
		if (onOpenTask) onOpenTask(taskId, requestId)
		else {
			const cachedTranscriptRevision = getCachedTranscriptRevision?.(taskId)
			vscode.postMessage({
				type: "showTaskWithId",
				text: taskId,
				requestId,
				...(cachedTranscriptRevision === undefined ? {} : { values: { cachedTranscriptRevision } }),
			})
		}
		resetTimeoutRef.current = window.setTimeout(() => {
			resetTimeoutRef.current = undefined
			requestIdRef.current = undefined
			setIsOpening(false)
		}, TASK_OPENING_FEEDBACK_TIMEOUT_MS)
	}, [getCachedTranscriptRevision, onOpenTask, taskId])

	return { isOpening, openTask }
}
