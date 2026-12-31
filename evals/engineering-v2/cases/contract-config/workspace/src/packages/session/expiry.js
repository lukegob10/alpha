const defaultRefresh = 300

export function expiresAt(lastSeenMs, refreshSeconds) {
	const seconds = refreshSeconds > 0 ? refreshSeconds : defaultRefresh
	return lastSeenMs + seconds * 1000
}
