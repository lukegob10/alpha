export function retryLimit(settings) {
	return settings.retries || 3
}

export function nextDelay(attempt, serverDelayMs) {
	const fallback = 500 * 2 ** attempt
	return Math.min(30_000, serverDelayMs || fallback)
}
