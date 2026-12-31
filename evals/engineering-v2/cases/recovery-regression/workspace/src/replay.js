import { decide } from "./delivery.js"

export function replayFailures(records, settings = {}) {
	const pending = []
	for (const record of records) {
		const outcome = decide(record.response, record.attempt, settings)
		if (outcome.state !== "queued") continue
		pending.push({ id: record.id, retryAt: record.failedAt + outcome.delayMs })
	}
	return pending
}
