export function emptyQueue() {
	return { pending: [], completed: new Set(), paused: false }
}

export function submit(queue, id) {
	if (queue.completed.has(id) || queue.pending.some((job) => job.id === id)) return false
	queue.pending.push({ id, attempts: 0 })
	return true
}

export function setPaused(queue, paused) {
	queue.paused = paused
}
