import { oldestAllowed } from "./clock.js"
import { removable } from "./storage.js"

export function prune(entries, now, days, remove) {
	const selection = removable(entries, oldestAllowed(now, days))
	for (const entry of selection) remove(entry.id)
	return selection.length
}
