import { printLabel } from "./labels.js"
import { quoteZone } from "./zones.js"

export function printManifest(rows) {
	return rows.map(printLabel).join("\n")
}

export function zoneTotals(rows) {
	const totals = {}
	for (const row of rows) {
		const zone = quoteZone(row)
		totals[zone] = (totals[zone] ?? 0) + 1
	}
	return totals
}
