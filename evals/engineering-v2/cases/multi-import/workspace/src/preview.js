import { validateBatch } from "./batch.js"
import { shelfLabel } from "./labels.js"

export function preview(rows, catalog) {
	validateBatch(rows)

	return rows.map(({ sku, quantity }) => {
		const product = catalog.lookup(sku)
		return { sku, quantity, label: product ? shelfLabel(product.name) : null }
	})
}
