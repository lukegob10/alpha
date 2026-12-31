import { dispatchDay, isDispatchOpen } from "./deadlines.js"

export function shippingLabel(date, minute, window) {
	const sameDay = isDispatchOpen(minute, window)
	return { dispatch: dispatchDay(date, sameDay), service: sameDay ? "today" : "next" }
}
