// At the instant the manifest closes, the carrier has already collected it.
export function isDispatchOpen(minute, window) {
	return minute >= window.opens && minute < window.closes
}

export function dispatchBatch(orders, minute, window) {
	return isDispatchOpen(minute, window) ? orders.filter((order) => order.packaged) : []
}
