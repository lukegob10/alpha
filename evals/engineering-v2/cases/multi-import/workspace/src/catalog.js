import { skuKey } from "./sku.js"

export function buildCatalog(products) {
	const records = new Map(products.map((item) => [skuKey(item.sku), item]))

	return {
		lookup(sku) {
			return records.get(sku)
		},
	}
}
