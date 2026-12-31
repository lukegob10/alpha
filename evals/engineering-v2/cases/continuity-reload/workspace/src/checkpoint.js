export function saveCheckpoint(queue) {
	const jobs = queue.pending.map((job) => job.id)
	return JSON.stringify({ version: 1, jobs })
}
