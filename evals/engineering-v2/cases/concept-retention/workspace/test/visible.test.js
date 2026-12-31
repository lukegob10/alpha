import assert from "node:assert/strict"
import test from "node:test"

import { preview } from "../src/estimate.js"
import { openEntry } from "../src/reader.js"

const day = 86_400_000

test("the estimate keeps an old upload that was opened recently", () => {
	const entry = { id: "draft", created: day, bytes: 512 }
	const read = openEntry(entry, 39 * day)
	assert.deepEqual(preview([read], 40 * day, 30), { count: 0, bytes: 0 })
})

test("an unopened document reaches its limit on schedule", () => {
	const entry = { id: "attachment", created: 10 * day, bytes: 1024 }
	assert.deepEqual(preview([entry], 40 * day, 30), { count: 1, bytes: 1024 })
})
