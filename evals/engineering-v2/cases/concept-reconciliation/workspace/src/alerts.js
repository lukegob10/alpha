import { acceptedRows } from "./envelope.js"

// Operations uses the globally assigned transport identifier to locate repeated uploads.
export function repeatedTransmissions(lines) {
	const seen = new Set()
	const repeated = new Set()
	for (const row of acceptedRows(lines)) {
		if (seen.has(row.transmission)) repeated.add(row.transmission)
		seen.add(row.transmission)
	}
	return [...repeated]
}
