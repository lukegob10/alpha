import assert from "node:assert/strict"
import test from "node:test"

import { importSummary } from "../src/importer.js"

test("independent depots both contribute to available stock", () => {
	const row = { transmission: "alpha", receipt: "014", sku: "rye", quantity: 5, status: "accepted" }
	const lines = [
		JSON.stringify({ ...row, depot: "east" }),
		JSON.stringify({ ...row, transmission: "beta", depot: "west", quantity: 3 }),
	]
	assert.deepEqual(importSummary(lines).received, { rye: 8 })
})

test("an accepted upload retried at the same depot is counted once", () => {
	const line = JSON.stringify({
		transmission: "a",
		depot: "north",
		receipt: "7",
		sku: "tea",
		quantity: 4,
		status: "accepted",
	})
	assert.deepEqual(importSummary([line, line]).received, { tea: 4 })
})
