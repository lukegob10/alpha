import assert from "node:assert/strict"
import test from "node:test"

import { buildCatalog } from "../src/catalog.js"
import { validateBatch } from "../src/batch.js"
import { post } from "../src/post.js"
import { preview } from "../src/preview.js"

const catalog = buildCatalog([
	{ sku: "k 2", name: "Kite Box" },
	{ sku: "K2", name: "Kite" },
])

test("catalog readers can distinguish embedded spaces", () => {
	assert.equal(catalog.lookup("  k 2 ").name, "Kite Box")
	assert.equal(catalog.lookup("K2").name, "Kite")
})

test("both upload routes reject equivalent codes before mutation", () => {
	const rows = [
		{ sku: "K2", quantity: 1 },
		{ sku: " k2 ", quantity: 3 },
	]
	const stock = new Map([["K2", 7]])
	assert.throws(() => validateBatch(rows), /Duplicate SKU/)
	assert.throws(() => preview(rows, catalog), /Duplicate SKU/)
	assert.throws(() => post(rows, catalog, stock), /Duplicate SKU/)
	assert.deepEqual([...stock], [["K2", 7]])
})

test("posting increments existing stock without duplicate keys or changed receipt values", () => {
	const stock = new Map([["K2", 3]])
	const first = Object.freeze({ sku: " k2 ", quantity: 2 })
	const rows = [first, { sku: "k 2", quantity: 8 }]
	const receipt = post(rows, catalog, stock)
	assert.deepEqual(
		[...stock],
		[
			["K2", 5],
			["K 2", 8],
		],
	)
	assert.equal(receipt[0].sku, " k2 ")
	assert.equal(receipt[1].label, "KITEBOX")
})

test("unknown items leave prior stock intact", () => {
	const stock = new Map([["K2", 7]])
	assert.throws(
		() =>
			post(
				[
					{ sku: "K2", quantity: 5 },
					{ sku: "gone", quantity: 4 },
				],
				catalog,
				stock,
			),
		/Missing product/,
	)
	assert.deepEqual([...stock], [["K2", 7]])
})
