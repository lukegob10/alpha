export function completed(job) {
	return { version: 1, type: "completed", id: job.id }
}
