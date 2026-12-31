import assert from "node:assert/strict"
import test from "node:test"

import { parseRefresh } from "../src/packages/settings/policy.js"
import { resolveInbox } from "../src/packages/settings/resolve.js"

test("a paused profile resolves to zero seconds", () => {
	assert.equal(parseRefresh(0), 0)
	assert.deepEqual(resolveInbox({ refreshSeconds: 0 }), { badge: true, refreshSeconds: 0 })
})

test("an invalid profile inherits the default", () => {
	assert.deepEqual(resolveInbox({ refreshSeconds: -1, badge: false }), { badge: false, refreshSeconds: 60 })
})
