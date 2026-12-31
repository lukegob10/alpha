// Legacy client downloads only the current ordered list for paper reconciliation.
export function exportJobList(queue) {
	return JSON.stringify({ jobs: queue.pending.map((job) => job.id) })
}
