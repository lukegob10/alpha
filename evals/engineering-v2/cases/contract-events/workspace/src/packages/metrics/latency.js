import { readCompletion } from "../protocol/wire.js"

export function meanElapsed(messages) {
	const events = messages.map(readCompletion)
	if (!events.length) return null
	const total = events.reduce((sum, event) => sum + (event.elapsedMs ?? 0), 0)
	return total / events.length
}
