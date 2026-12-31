// Polling is rate limited even when a delivery can be retried immediately.
export function nextPoll(readyAt, now, interval = 1000) {
	const delay = Math.max(0, readyAt - now)
	return now + Math.max(interval, delay)
}
