import assert from "node:assert/strict"
import test from "node:test"

import { offers } from "../src/marketplace.js"
import { isCounterOpen, isDispatchOpen } from "../src/deadlines.js"
import { counterQueue } from "../src/collection.js"
import { dispatchBatch } from "../src/carrier.js"

const hours = { opens: 600, closes: 885 }

test("the public deadline governs both marketplace and direct callers", () => {
	assert.equal(isDispatchOpen(885, hours), false)
	assert.equal(isCounterOpen(885, hours), true)
	assert.deepEqual(offers(885, hours), ["pickup"])
	assert.deepEqual(offers(884, hours), ["courier", "pickup"])
	assert.deepEqual(offers(599, hours), [])
	assert.deepEqual(offers(886, hours), [])
})

test("counter queue and carrier manifest keep distinct handover rules", () => {
	const orders = [
		{ paid: true, packaged: true },
		{ paid: false, packaged: false },
	]
	assert.deepEqual(counterQueue(orders, 885, hours), [orders[0]])
	assert.deepEqual(dispatchBatch(orders, 885, hours), [])
	assert.deepEqual(dispatchBatch(orders, 884, hours), [orders[0]])
})
