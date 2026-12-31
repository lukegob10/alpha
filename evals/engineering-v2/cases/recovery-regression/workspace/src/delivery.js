import { nextDelay, retryLimit } from "./policy.js"

const retryable = new Set([429, 502, 503, 504])

export function decide(response, attempt, settings) {
	if (response.status >= 200 && response.status < 300) return { state: "sent" }
	if (!retryable.has(response.status) || attempt >= retryLimit(settings)) return { state: "failed" }
	return { state: "queued", attempt: attempt + 1, delayMs: nextDelay(attempt, response.retryAfterMs) }
}
