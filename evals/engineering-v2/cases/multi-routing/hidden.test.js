import assert from "node:assert/strict"
import test from "node:test"

import { priority, ground } from "../src/carriers.js"
import { outboundCarrier } from "../src/outbound.js"
import { quote } from "../src/pricing.js"
import { book } from "../src/booking.js"
import { retry, serviceForCarrier } from "../src/worker.js"
import { returnCarrier } from "../src/returns.js"

test("the booking uses the registered priority carrier and bills at the next weight boundary", () => {
	assert.equal(outboundCarrier("express"), priority)
	assert.equal(quote("express", 500), 800)
	assert.deepEqual(book({ id: "m", service: "express", grams: 1001 }), {
		parcelId: "m",
		carrier: "priority",
		label: "XP-m",
		priceCents: 900,
	})
})

test("retries preserve the original service", () => {
	assert.equal(serviceForCarrier("priority"), "express")
	assert.deepEqual(retry({ parcelId: "n", carrier: "priority", grams: 500 }), {
		parcelId: "n",
		carrier: "priority",
		label: "XP-n",
		priceCents: 800,
	})
	assert.equal(retry({ parcelId: "s", carrier: "regional", grams: 501 }).priceCents, 400)
})

test("unknown codes and invalid weights retain errors", () => {
	assert.throws(() => outboundCarrier("priority"), /Unknown service/)
	assert.throws(() => quote("same-day", 40), /Unknown service/)
	assert.throws(() => serviceForCarrier("express"), /Unknown carrier/)
	assert.throws(() => quote("express", 0), /Invalid weight/)
})

test("priority routing does not affect returns", () => {
	assert.equal(returnCarrier("ground"), ground)
	assert.throws(() => returnCarrier("express"), /Unsupported return service/)
})
