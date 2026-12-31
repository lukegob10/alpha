import assert from "node:assert/strict"
import test from "node:test"

import { importSummary } from "../src/importer.js"
import { payoutLines } from "../src/settlement.js"

const sample = { transmission: "load-4", depot: "x:y", receipt: "42", sku: "pears", quantity: 6, status: "accepted" }
const lines = [
	JSON.stringify({ ...sample, status: "rejected" }),
	JSON.stringify({ ...sample, depot: "x", receipt: "y:42", quantity: 4 }),
	JSON.stringify(sample),
	JSON.stringify({ ...sample, depot: "west", transmission: "load-7", quantity: 11 }),
	JSON.stringify({ ...sample, transmission: "load-5", sku: "noise", quantity: 20 }),
	JSON.stringify({ ...sample, receipt: "41", transmission: "load-6", quantity: 9 }),
]

test("payouts retain the first accepted record and preserve arrival order", () => {
	assert.deepEqual(payoutLines(lines, "x:y"), [
		{ receipt: "42", quantity: 6, sku: "pears" },
		{ receipt: "41", quantity: 9, sku: "pears" },
	])
	assert.deepEqual(payoutLines(lines, "x"), [{ receipt: "y:42", quantity: 4, sku: "pears" }])
	assert.deepEqual(payoutLines(lines, "west"), [{ receipt: "42", quantity: 11, sku: "pears" }])
})

test("stock keys avoid delimiter collisions while the audit and transport views keep their own identities", () => {
	assert.deepEqual(importSummary(lines), {
		received: { pears: 30 },
		attempts: { rejected: 1, accepted: 5 },
		repeats: ["load-4"],
	})
})
