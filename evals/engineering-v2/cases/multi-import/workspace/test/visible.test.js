import assert from "node:assert/strict"
import test from "node:test"

import { buildCatalog } from "../src/catalog.js"
import { preview } from "../src/preview.js"

const catalog = buildCatalog([{ sku: "OR-9", name: "Small Orange" }])

test("finds mixed-case supplier codes without changing the preview", () => {
	const rows = [{ sku: " or-9 ", quantity: 2 }]
	assert.deepEqual(preview(rows, catalog), [{ sku: " or-9 ", quantity: 2, label: "SMALLORANGE" }])
})

test("rejects fractional item counts", () => {
	assert.throws(() => preview([{ sku: "OR-9", quantity: 1.5 }], catalog), /Invalid quantity/)
})
