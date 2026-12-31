import { decide } from "./delivery.js"

export function settle(job, response, now, settings = {}) {
	const outcome = decide(response, job.attempt, settings)
	if (outcome.state !== "queued") return { id: job.id, state: outcome.state }
	return { id: job.id, state: "queued", attempt: outcome.attempt, readyAt: now + outcome.delayMs }
}
