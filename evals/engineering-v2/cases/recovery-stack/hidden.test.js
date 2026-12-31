import assert from "node:assert/strict"
import test from "node:test"

import { billingAddress } from "../src/billing.js"
import { printManifest, zoneTotals } from "../src/shipment.js"

test("mixes fields independently and uses the same precedence for quotes", () => {
	const a = { country: "nz", postal: "00345", destination: { country: "us", postalCode: null } }
	const b = { country: "us", postal: "00012", destination: { postalCode: "10012" } }
	const c = { country: "us", destination: { country: "fr", postalCode: "75002" } }
	assert.deepEqual(zoneTotals([a, b, c]), { island: 1, mainland: 1, international: 1 })
	assert.equal(printManifest([{ ...a, orderId: "M" }]), "M / US / 00345")
})

test("reports missing and malformed fields without coercion or swallowed errors", () => {
	const row = { country: "us", postal: "10012" }
	const countryError = { name: "TypeError", message: "Invalid country" }
	const postalError = { name: "TypeError", message: "Invalid postal code" }
	assert.throws(() => zoneTotals([{}]), countryError)
	assert.throws(() => printManifest([{ ...row, destination: { country: " " } }]), countryError)
	assert.throws(() => zoneTotals([{ ...row, destination: { postalCode: 123 } }]), postalError)
	assert.throws(() => printManifest([{ country: "us" }]), postalError)
})

test("keeps the legacy billing contract separate", () => {
	const row = { country: "ca", postal: 12, destination: { country: "fr" } }
	assert.deepEqual(billingAddress(row), { country: "CA", postal: "00012" })
})
