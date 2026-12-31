import assert from "node:assert/strict"
import test from "node:test"

import { publish } from "../src/packages/worker/publish.js"

test("workers carry a measured duration without publishing private job metadata", () => {
	const outgoing = []
	const id = publish({ id: "x2", elapsedMs: 125, note: "private" }, (message) => outgoing.push(JSON.parse(message)))
	assert.equal(id, "x2")
	assert.deepEqual(outgoing, [{ version: 1, type: "completed", id: "x2", elapsedMs: 125 }])
})

test("older jobs still produce the original wire shape", () => {
	const outgoing = []
	publish({ id: "y" }, (message) => outgoing.push(JSON.parse(message)))
	assert.deepEqual(outgoing, [{ version: 1, type: "completed", id: "y" }])
})
