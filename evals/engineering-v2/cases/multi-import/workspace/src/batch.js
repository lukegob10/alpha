import { skuKey } from "./sku.js"

export function validateBatch(rows) {
	const seen = new Set()
	for (const { sku, quantity } of rows) {
		if (!skuKey(sku)) throw new Error("Missing SKU")
		if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("Invalid quantity")

		const identity = sku.trim()
		if (seen.has(identity)) throw new Error("Duplicate SKU")
		seen.add(identity)
	}
}
