import assert from "node:assert/strict"
import test from "node:test"

import { openForm } from "../src/form.js"
import { createStore } from "../src/store.js"
import { sync } from "../src/sync.js"

const original = Object.freeze({ id: "api", revision: 9, title: "Restart", owner: "Kai", enabled: true, tag: "v1" })

test("reports every overlapping field atomically without committing a safe toggle", () => {
	const latest = { ...original, owner: "Mo", title: "Deploy", revision: 13 }
	const store = createStore(latest)
	const changes = Object.freeze({ enabled: false, owner: null, title: "Start" })
	assert.deepEqual(sync(store, original, changes), { ok: false, conflicts: ["title", "owner"] })
	assert.deepEqual(store.read(), latest)
	assert.deepEqual(store.audit, [])
})

test("coalesces identical concurrent edits and skips empty form submissions", () => {
	const latest = { ...original, owner: null, enabled: false, revision: 12 }
	const store = createStore(latest)
	assert.deepEqual(sync(store, original, { owner: null, enabled: false }), { ok: true, record: latest })
	assert.deepEqual(openForm(store).submit(), { ok: true, record: latest })
	assert.deepEqual(store.audit, [])
})

test("sync applies explicit clears and preserves the current metadata and revision chain", () => {
	const latest = { ...original, title: "Restore", revision: 15, tag: "v2" }
	const store = createStore(latest)
	const result = sync(store, original, { enabled: false, owner: null, tag: "stale", revision: 2 })
	assert.deepEqual(result, { ok: true, record: { ...latest, owner: null, enabled: false, revision: 16 } })
	assert.deepEqual(store.audit, [{ id: "api", revision: 16 }])
})
