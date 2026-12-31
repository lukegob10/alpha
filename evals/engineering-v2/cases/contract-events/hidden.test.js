import assert from "node:assert/strict"
import test from "node:test"

import { completed } from "../src/packages/protocol/event.js"
import { readCompletion } from "../src/packages/protocol/wire.js"
import { timeline } from "../src/packages/console/timeline.js"
import { meanElapsed } from "../src/packages/metrics/latency.js"
import { billableSeconds } from "../src/packages/metrics/billing.js"

const base = { version: 1, type: "completed", id: "z" }
const wire = (elapsedMs) => JSON.stringify({ ...base, elapsedMs })

test("both protocol boundaries recognize a measured zero", () => {
	assert.deepEqual(completed(Object.freeze({ id: "z", elapsedMs: 0 })), { ...base, elapsedMs: 0 })
	assert.deepEqual(readCompletion(wire(0)), { id: "z", elapsedMs: 0 })
	assert.deepEqual(readCompletion(wire(15)), { id: "z", elapsedMs: 15 })
})

test("invalid measurements never reach the wire or the view model", () => {
	assert.deepEqual(completed({ id: "z", elapsedMs: -1 }), base)
	assert.deepEqual(completed({ id: "z", elapsedMs: "14" }), base)
	assert.deepEqual(completed({ id: "z", elapsedMs: 3.5 }), base)
	assert.deepEqual(completed({ id: "z", elapsedMs: Number.MAX_SAFE_INTEGER + 1 }), base)
	assert.deepEqual(readCompletion(wire(null)), { id: "z" })
	assert.deepEqual(readCompletion(wire(-2)), { id: "z" })
	assert.deepEqual(readCompletion(wire(4.5)), { id: "z" })
	assert.deepEqual(readCompletion(wire("31")), { id: "z" })
	assert.deepEqual(readCompletion(wire(Number.MAX_SAFE_INTEGER + 1)), { id: "z" })
})

test("operators can distinguish legacy and instantaneous jobs", () => {
	assert.deepEqual(timeline([wire(), wire(0), wire(18), wire(-2)]), [
		"Finished z",
		"Finished z (0 ms)",
		"Finished z (18 ms)",
		"Finished z",
	])
})

test("missing measurements cannot dilute the mean", () => {
	assert.equal(meanElapsed([wire(0), wire(13), wire(), wire("7")]), 6.5)
	assert.equal(meanElapsed([wire(), wire(null)]), null)
	assert.equal(meanElapsed([]), null)
})

test("version and id validation and billing keep their old behavior", () => {
	assert.throws(() => readCompletion(JSON.stringify({ ...base, version: 2 })), /Unsupported event/)
	assert.throws(() => readCompletion(JSON.stringify({ ...base, id: "" })), /Missing id/)
	assert.equal(billableSeconds(15, 15), 1)
})
