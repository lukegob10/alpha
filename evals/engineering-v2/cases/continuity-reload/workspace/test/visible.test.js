import assert from "node:assert/strict"
import test from "node:test"

import { saveCheckpoint } from "../src/checkpoint.js"
import { emptyQueue, submit } from "../src/queue.js"
import { resumeQueue } from "../src/restore.js"
import { processNext } from "../src/worker.js"

test("resumes delivery on the next attempt after a restart", () => {
	const queue = emptyQueue()
	submit(queue, "invoice")
	processNext(queue, () => false)
	const restored = resumeQueue(saveCheckpoint(queue))
	const calls = []
	processNext(restored, (id, attempt) => calls.push([id, attempt]))
	assert.deepEqual(calls, [["invoice", 2]])
})

test("continues to open a legacy queue", () => {
	const restored = resumeQueue(JSON.stringify({ version: 1, jobs: ["receipt"] }))
	assert.deepEqual(restored.pending, [{ id: "receipt", attempts: 0 }])
	assert.equal(restored.paused, false)
})
