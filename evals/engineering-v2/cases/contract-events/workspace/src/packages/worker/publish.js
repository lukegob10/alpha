import { completed } from "../protocol/event.js"

export function publish(job, send) {
	const payload = completed(job)
	send(JSON.stringify(payload))
	return payload.id
}
