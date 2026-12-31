import { acceptedRows } from "./envelope.js"

export function postings(lines) {
	const seen = new Set()
	return acceptedRows(lines).filter((row) => {
		const key = row.receipt
		if (seen.has(key)) return false
		seen.add(key)
		return true
	})
}
