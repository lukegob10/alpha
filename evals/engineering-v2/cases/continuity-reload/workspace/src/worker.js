export function processNext(queue, send) {
	if (queue.paused || queue.pending.length === 0) return null
	const job = queue.pending.shift()
	const success = send(job.id, job.attempts + 1)
	if (success) queue.completed.add(job.id)
	else queue.pending.push({ id: job.id, attempts: job.attempts + 1 })
	return job.id
}
