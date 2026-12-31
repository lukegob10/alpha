import assert from "node:assert/strict"
import test from "node:test"

import { printQueue } from "../src/reprint.js"
import { formatCode } from "../src/formats.js"
import { matchIncoming } from "../src/sync.js"
import { scanLabel } from "../src/warehouse.js"

test("reprint and direct formatting preserve slash and internal spaces", () => {
	const rows = [
		{ number: 7, account: " eu / 2 " },
		{ number: 9, account: "eu2" },
	]
	assert.deepEqual(printQueue(rows), [
		{ number: 7, key: "EU / 2" },
		{ number: 9, key: "EU2" },
	])
	assert.equal(formatCode("packing-slip", "ac-1 / b"), "AC-1 / B")
})

test("the scanner, account feed and unknown channels keep their original contracts", () => {
	const accounts = [
		{ id: 9, code: "EN-7" },
		{ id: 4, code: "EN7" },
	]
	assert.deepEqual(matchIncoming(accounts, [{ partner: " en-7 " }, { partner: "en7" }]), [9, 4])
	assert.equal(formatCode("scanner", " en-7 "), "EN7")
	assert.equal(scanLabel("south", " en-7 "), "south:EN7")
	assert.throws(() => formatCode("unknown", "en7"), RangeError)
})
