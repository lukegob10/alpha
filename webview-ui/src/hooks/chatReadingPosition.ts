import { vscode } from "@src/utils/vscode"

export interface ChatReadingPosition {
	taskId: string
	messageTs: number
	viewportOffset: number
}

// The host persists this small webview state with the sidebar or editor panel.
// Store no message content. Absence means the reader follows the latest output.
const MAX_POSITIONS = 10

function positionsIn(state: unknown): ChatReadingPosition[] {
	if (!state || typeof state !== "object" || !("alphaChatReadingPositions" in state)) return []
	const entries = state.alphaChatReadingPositions
	if (!Array.isArray(entries)) return []
	return entries
		.slice(0, MAX_POSITIONS)
		.filter(
			(entry): entry is ChatReadingPosition =>
				entry !== null &&
				typeof entry === "object" &&
				typeof entry.taskId === "string" &&
				Number.isFinite(entry.messageTs) &&
				Number.isFinite(entry.viewportOffset),
		)
}

export function readChatReadingPosition(taskId: string) {
	return positionsIn(vscode.getState?.()).find((entry) => entry.taskId === taskId)
}

export function saveChatReadingPosition(taskId: string, position?: ChatReadingPosition) {
	const state = vscode.getState?.()
	const entries = positionsIn(state)
	const previous = entries.find((entry) => entry.taskId === taskId)
	if (previous?.messageTs === position?.messageTs && previous?.viewportOffset === position?.viewportOffset) return
	const retained = entries.filter((entry) => entry.taskId !== taskId)
	if (position) retained.unshift(position)
	vscode.setState?.({
		...(state && typeof state === "object" && !Array.isArray(state) ? state : {}),
		alphaChatReadingPositions: retained.slice(0, MAX_POSITIONS),
	})
}
