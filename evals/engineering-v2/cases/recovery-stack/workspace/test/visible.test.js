import assert from "node:assert/strict"
import test from "node:test"

import { printManifest } from "../src/shipment.js"

test("prints labels from both carrier generations in the input order", () => {
	const old = { orderId: "B1", country: "uk", postal: " WR4 1QS " }
	const next = { orderId: "B2", destination: { country: " us ", postalCode: "00142" } }
	assert.equal(printManifest([old, next]), "B1 / UK / WR4 1QS\nB2 / US / 00142")
})

test("refuses a blank postal field", () => {
	assert.throws(() => printManifest([{ country: "us", postal: " " }]), {
		name: "TypeError",
		message: "Invalid postal code",
	})
})
