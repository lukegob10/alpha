import assert from "node:assert/strict"
import test from "node:test"

import { preview } from "../src/estimate.js"
import { prune } from "../src/maintenance.js"
import { expiredLinks } from "../src/links.js"

const day = 86_400_000
const entries = Object.freeze([
	Object.freeze({ id: "kept", created: 0, opened: 6 * day, bytes: 100 }),
	Object.freeze({ id: "held", created: 0, held: true, bytes: 200 }),
	Object.freeze({ id: "boundary", created: 0, opened: 5 * day, bytes: 32 }),
	Object.freeze({ id: "star", created: 0, starred: true, bytes: 400 }),
	Object.freeze({ id: "older", created: 2 * day, opened: null, bytes: 8 }),
])

test("scheduled removal follows the estimate, in original order, without mutating frozen records", () => {
	const removed = []
	assert.deepEqual(preview(entries, 12 * day, 7), { count: 2, bytes: 40 })
	assert.equal(
		prune(entries, 12 * day, 7, (id) => removed.push(id)),
		2,
	)
	assert.deepEqual(removed, ["boundary", "older"])
})

test("epoch zero is an opening time and public links age independently", () => {
	const record = { id: "archive", created: -day, opened: 0, bytes: 7 }
	assert.deepEqual(preview([record], 6 * day, 7), { count: 0, bytes: 0 })
	assert.deepEqual(expiredLinks([{ ...record, url: "/share" }], 6 * day, 7), ["/share"])
})
