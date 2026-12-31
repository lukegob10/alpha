import { resumeQueue } from "./restore.js"

export function dashboard(serialized) {
	const { pending, completed, paused } = resumeQueue(serialized)
	return {
		state: paused ? "paused" : "ready",
		next: pending[0]?.id ?? null,
		retries: pending.reduce((sum, job) => sum + job.attempts, 0),
		delivered: completed.size,
	}
}
