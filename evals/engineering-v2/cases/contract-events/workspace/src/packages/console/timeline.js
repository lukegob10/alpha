import { readCompletion } from "../protocol/wire.js"

export function timeline(messages) {
	return messages.map((message) => {
		const event = readCompletion(message)
		return "Finished " + event.id
	})
}
