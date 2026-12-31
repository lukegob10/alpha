export function openEntry(entry, now) {
	return { ...entry, opened: now }
}

export function recent(entries, count) {
	return entries
		.filter((entry) => entry.opened != null)
		.sort((left, right) => right.opened - left.opened)
		.slice(0, count)
}
