import { oldestAllowed } from "./clock.js"
import { removable } from "./storage.js"

export function preview(entries, now, days) {
	const selected = removable(entries, oldestAllowed(now, days))
	return {
		count: selected.length,
		bytes: selected.reduce((sum, entry) => sum + entry.bytes, 0),
	}
}
