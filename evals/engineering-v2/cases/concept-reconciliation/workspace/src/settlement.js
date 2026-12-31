import { postings } from "./ledger.js"

export function payoutLines(lines, depot) {
	return postings(lines)
		.filter((row) => row.depot === depot)
		.map(({ receipt, quantity, sku }) => ({ receipt, quantity, sku }))
}
