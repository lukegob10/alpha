import assert from "node:assert/strict"
import test from "node:test"

import { quote } from "../src/pricing.js"
import { book } from "../src/booking.js"

test("quotes express parcels in cents", () => {
	assert.equal(quote("express", 750), 850)
})

test("books regional delivery for ground orders", () => {
	assert.deepEqual(book({ id: "12", service: "ground", grams: 200 }), {
		parcelId: "12",
		carrier: "regional",
		label: "RG-12",
		priceCents: 350,
	})
})
