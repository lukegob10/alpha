export function acceptedRows(lines) {
	return lines.map((line) => JSON.parse(line)).filter((row) => row.status === "accepted")
}

export function auditCounts(lines) {
	const counts = new Map()
	for (const line of lines) {
		const { status } = JSON.parse(line)
		counts.set(status, (counts.get(status) ?? 0) + 1)
	}
	return Object.fromEntries(counts)
}
