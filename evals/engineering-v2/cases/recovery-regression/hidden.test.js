import assert from "node:assert/strict"
import test from "node:test"

import { settle } from "../src/outbox.js"
import { replayFailures } from "../src/replay.js"

const failure = { id: "evt", attempt: 0, failedAt: 70, response: { status: 502, retryAfterMs: 0 } }

test("disabled retries apply both live and after replay", () => {
	assert.deepEqual(replayFailures([failure], { retries: 0 }), [])
	assert.deepEqual(settle(failure, failure.response, 70, { retries: 0 }), { id: "evt", state: "failed" })
	assert.deepEqual(replayFailures([failure]), [{ id: "evt", retryAt: 70 }])
})

test("invalid hints fall back and large delays are capped", () => {
	assert.equal(settle(failure, { status: 504, retryAfterMs: -1 }, 10).readyAt, 510)
	assert.equal(settle(failure, { status: 429, retryAfterMs: "0" }, 10).readyAt, 510)
	assert.equal(settle(failure, { status: 503, retryAfterMs: 90000 }, 10).readyAt, 30010)
})

test("rejects invalid limits and retains exhaustion and terminal decisions", () => {
	const exhausted = { ...failure, attempt: 3 }
	assert.deepEqual(replayFailures([exhausted], { retries: 5.5 }), [])
	assert.deepEqual(replayFailures([exhausted], { retries: Number.MAX_VALUE }), [])
	assert.deepEqual(replayFailures([exhausted], { retries: 4 }), [{ id: "evt", retryAt: 70 }])
	assert.equal(settle(failure, { status: 400 }, 70).state, "failed")
	assert.equal(settle(failure, { status: 204 }, 70, { retries: 0 }).state, "sent")
})
