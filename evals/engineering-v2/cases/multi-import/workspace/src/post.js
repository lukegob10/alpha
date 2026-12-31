import { preview } from "./preview.js"
import { skuKey } from "./sku.js"

export function post(rows, catalog, stock) {
	const receipt = preview(rows, catalog)
	const missing = receipt.find((line) => line.label === null)
	if (missing) throw new Error("Missing product " + skuKey(missing.sku))

	for (const { sku, quantity } of receipt) {
		const key = sku.trim()
		stock.set(key, (stock.get(key) ?? 0) + quantity)
	}
	return receipt
}
