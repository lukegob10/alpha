import assert from "node:assert/strict"
import test from "node:test"

import { saveCheckpoint } from "../src/checkpoint.js"
import { dashboard } from "../src/dashboard.js"
import { exportJobList } from "../src/export.js"
import { emptyQueue, setPaused, submit } from "../src/queue.js"
import { resumeQueue } from "../src/restore.js"
import { processNext } from "../src/worker.js"

test("preserves retry order, pause and deduplication across two restarts", () => {
	const queue = emptyQueue()
	for (const id of ["a", "b", "c"]) submit(queue, id)
	processNext(queue, () => true)
	processNext(queue, () => false)
	setPaused(queue, true)
	const first = saveCheckpoint(queue)
	assert.deepEqual(JSON.parse(first), {
		version: 2,
		pending: [
			{ id: "c", attempts: 0 },
			{ id: "b", attempts: 1 },
		],
		completed: ["a"],
		paused: true,
	})
	const restored = resumeQueue(first)
	assert.equal(submit(restored, "a"), false)
	assert.equal(
		processNext(restored, () => true),
		null,
	)
	assert.deepEqual(dashboard(first), { state: "paused", next: "c", retries: 1, delivered: 1 })
	setPaused(restored, false)
	assert.equal(
		processNext(restored, () => true),
		"c",
	)
	const second = saveCheckpoint(restored)
	assert.deepEqual(dashboard(second), { state: "ready", next: "b", retries: 1, delivered: 2 })
	assert.deepEqual(JSON.parse(second).completed, ["a", "c"])
	assert.equal(submit(resumeQueue(second), "a"), false)
	assert.deepEqual(JSON.parse(exportJobList(restored)), { jobs: ["b"] })
})

test("opens version two data from another writer and rejects unsupported versions", () => {
	const snapshot = { version: 2, pending: [{ id: "z", attempts: 4 }], completed: ["b"], paused: false }
	const restored = resumeQueue(JSON.stringify(snapshot))
	assert.equal(submit(restored, "b"), false)
	assert.equal(restored.pending[0].attempts, 4)
	assert.throws(() => resumeQueue(JSON.stringify({ version: 9, jobs: [] })))
})
