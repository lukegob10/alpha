export const COMPLETION_STALL_TIMEOUT_MS = 30_000

/** A receipt can age only while that particular operation is awaiting settlement. */
export class SettlementDeadlines {
	private deadlines = new Map<string, number>()

	observe(pending: Iterable<string>): number | undefined {
		const next = new Map<string, number>()
		const newDeadline = Date.now() + COMPLETION_STALL_TIMEOUT_MS
		let earliest: number | undefined
		for (const id of pending) {
			const deadline = this.deadlines.get(id) ?? newDeadline
			next.set(id, deadline)
			earliest = Math.min(earliest ?? deadline, deadline)
		}
		this.deadlines = next
		return earliest
	}
}
