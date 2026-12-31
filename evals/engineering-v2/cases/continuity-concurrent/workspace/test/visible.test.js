import assert from "node:assert/strict"
import test from "node:test"

import { openForm } from "../src/form.js"
import { createStore } from "../src/store.js"

const initial = { id: "db", revision: 2, title: "Database", owner: "Alex", enabled: true }

test("keeps a simultaneous change to another field", () => {
	const store = createStore(initial)
	const form = openForm(store)
	form.draft.title = "Failover"
	store.write({ ...initial, owner: "Sam" })
	assert.deepEqual(form.submit(), {
		ok: true,
		record: { ...initial, title: "Failover", owner: "Sam", revision: 4 },
	})
})

test("rejects overwriting a concurrent title edit", () => {
	const store = createStore(initial)
	const form = openForm(store)
	form.draft.title = "Failover"
	store.write({ ...initial, title: "Database rollback" })
	assert.deepEqual(form.submit(), { ok: false, conflicts: ["title"] })
	assert.equal(store.audit.length, 1)
})
