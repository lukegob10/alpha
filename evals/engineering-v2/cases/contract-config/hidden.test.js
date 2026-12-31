import assert from "node:assert/strict"
import test from "node:test"

import { parseRefresh } from "../src/packages/settings/policy.js"
import { resolveInbox } from "../src/packages/settings/resolve.js"
import { exportProfile, importProfile } from "../src/packages/settings/store.js"
import { startSync } from "../src/packages/inbox/sync.js"
import { summary } from "../src/packages/console/summary.js"
import { expiresAt } from "../src/packages/session/expiry.js"

test("explicit workspace pause wins and invalid overrides do not erase profile values", () => {
	const profile = Object.freeze({ refreshSeconds: 12, badge: false })
	assert.deepEqual(resolveInbox(profile, { refreshSeconds: 0 }), { refreshSeconds: 0, badge: false })
	assert.equal(resolveInbox(profile, { refreshSeconds: "0" }).refreshSeconds, 12)
	assert.equal(resolveInbox({ refreshSeconds: 0 }, { refreshSeconds: 3600 }).refreshSeconds, 3600)
	assert.equal(resolveInbox({ refreshSeconds: 0 }, { refreshSeconds: 3601 }).refreshSeconds, 0)
	assert.equal(parseRefresh(false), undefined)
	assert.equal(parseRefresh(0.5), undefined)
	assert.equal(parseRefresh(null), undefined)
})

test("profile storage distinguishes the default from a pause", () => {
	const paused = { refreshSeconds: 0, badge: false }
	assert.deepEqual(JSON.parse(exportProfile(paused)), paused)
	assert.deepEqual(importProfile(exportProfile(paused)), paused)
	assert.deepEqual(JSON.parse(exportProfile({ refreshSeconds: 60 })), { badge: true })
	assert.equal(importProfile("{}").refreshSeconds, 60)
})

test("paused startup and repeated cleanup leave the clock untouched", () => {
	const calls = []
	const clock = {
		repeat: () => calls.push("repeat"),
		cancel: () => calls.push("cancel"),
	}
	const stop = startSync(clock, () => {}, { refreshSeconds: 0 })
	assert.equal(typeof stop, "function")
	stop()
	stop()
	assert.deepEqual(calls, [])
})

test("active sync registers the supplied callback with milliseconds and cancels the same handle", () => {
	const calls = []
	const tick = () => {}
	const clock = {
		repeat(callback, delay) {
			calls.push([callback, delay])
			return "timer7"
		},
		cancel: (id) => calls.push(id),
	}
	const stop = startSync(clock, tick, { refreshSeconds: 0 }, { refreshSeconds: 17 })
	stop()
	assert.deepEqual(calls, [[tick, 17000], "timer7"])
})

test("the inbox summary reflects pause independently from expiry", () => {
	assert.deepEqual(summary({ refreshSeconds: 0, badge: false }), { refresh: "Paused", badge: false })
	assert.deepEqual(summary({}), { refresh: "Every 60s", badge: true })
	assert.equal(expiresAt(12, 0), 300012)
})
