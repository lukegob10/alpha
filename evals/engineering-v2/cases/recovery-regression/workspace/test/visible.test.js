import assert from "node:assert/strict"
import test from "node:test"

import { settle } from "../src/outbox.js"
import { nextPoll } from "../src/polling.js"

test("accepts an immediate retry requested by the gateway", () => {
	const response = { status: 429, retryAfterMs: 0 }
	const outcome = settle({ id: "msg-5", attempt: 1 }, response, 2150)
	assert.deepEqual(outcome, { id: "msg-5", state: "queued", attempt: 2, readyAt: 2150 })
})

test("keeps exponential backoff when the gateway sends no hint", () => {
	const outcome = settle({ id: "msg-1", attempt: 2 }, { status: 503 }, 100)
	assert.equal(outcome.readyAt, 2100)
	assert.equal(nextPoll(100, 100), 1100)
})
