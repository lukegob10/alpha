export function removable(entries, threshold) {
	return entries.filter((entry) => {
		if (entry.starred || entry.held) return false
		const activity = entry.created
		return activity <= threshold
	})
}
