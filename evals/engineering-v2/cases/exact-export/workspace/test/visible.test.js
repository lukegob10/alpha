import assert from "node:assert/strict"
import test from "node:test"

import { shippingLabel } from "../src/checkout.js"

const window = { opens: 540, closes: 960 }

test("Friday checkout at collection time promises Monday dispatch", () => {
	assert.deepEqual(shippingLabel("2026-01-09", 960, window), { dispatch: "2026-01-12", service: "next" })
})

test("checkout accepts orders at opening", () => {
	assert.deepEqual(shippingLabel("2026-01-09", 540, window), { dispatch: "2026-01-09", service: "today" })
})
