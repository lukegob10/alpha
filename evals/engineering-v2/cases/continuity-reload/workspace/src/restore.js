import { emptyQueue, submit } from "./queue.js"

export function resumeQueue(serialized) {
	const checkpoint = JSON.parse(serialized)
	const queue = emptyQueue()
	if (checkpoint.version !== 1) throw new Error("Unknown checkpoint version")
	for (const id of checkpoint.jobs) submit(queue, id)
	return queue
}
