// Staff finish handover for anyone already at the counter at closing time.
export function isDispatchOpen(minute, window) {
	return minute >= window.opens && minute <= window.closes
}

export function counterQueue(tickets, minute, window) {
	return isDispatchOpen(minute, window) ? tickets.filter((ticket) => ticket.paid) : []
}
