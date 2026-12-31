import assert from "node:assert/strict"
import test from "node:test"

import { renderSlip } from "../src/renderer.js"

test("a partner can distinguish two accounts differing by a dash", () => {
	assert.equal(renderSlip({ number: 58, account: " nw-3 " }), "Order 58\nAccount NW-3")
})

test("stock bins keep their scanner format", () => {
	assert.equal(renderSlip({ number: 1, account: "abc", pickupBin: "F / 9" }), "Order 1\nAccount ABC\nBin F9")
})
