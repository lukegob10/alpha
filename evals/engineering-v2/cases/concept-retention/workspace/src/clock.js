export function oldestAllowed(now, days) {
	if (!Number.isSafeInteger(days) || days < 0) throw new RangeError("Invalid day limit")
	return now - days * 86_400_000
}
