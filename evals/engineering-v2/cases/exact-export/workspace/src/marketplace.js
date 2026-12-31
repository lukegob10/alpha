import { isCounterOpen, isDispatchOpen } from "./deadlines.js"

export function offers(minute, window) {
	const options = []
	if (isDispatchOpen(minute, window)) options.push("courier")
	if (isCounterOpen(minute, window)) options.push("pickup")
	return options
}
