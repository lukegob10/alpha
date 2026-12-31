import { postings } from "./ledger.js"

export function receivedBySku(lines) {
	const totals = new Map()
	for (const row of postings(lines)) {
		totals.set(row.sku, (totals.get(row.sku) ?? 0) + row.quantity)
	}
	return Object.fromEntries(totals)
}
