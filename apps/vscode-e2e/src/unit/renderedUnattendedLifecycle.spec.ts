import * as assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { createContext, runInContext } from "node:vm"

import type { CdpConnection } from "../ui/cdp"
import { exerciseUnattendedLifecycle } from "../ui/renderedUnattendedLifecycle"

async function fixture(queueApplicationFrames: boolean, deferApplicationFrame = false) {
	const temporaryRoot = await fs.realpath(os.tmpdir())
	const directory = await fs.mkdtemp(path.join(temporaryRoot, "alpha-unattended-unit-"))
	assert.equal(path.dirname(await fs.realpath(directory)), temporaryRoot)
	const nativeFrames = new Map<number, FrameRequestCallback>()
	let nextFrame = 0
	let round = 0
	const streamingAcknowledged = new Set<number>()
	let streamingPending = false
	let applicationFrame: number | undefined
	const selection = {
		rangeCount: 0,
		isCollapsed: true,
		removeAllRanges() {
			this.rangeCount = 0
			this.isCollapsed = true
		},
		addRange() {
			this.rangeCount = 1
			this.isCollapsed = false
		},
	}
	const view = {
		requestAnimationFrame(callback: FrameRequestCallback) {
			nativeFrames.set(++nextFrame, callback)
			return nextFrame
		},
		cancelAnimationFrame(id: number) {
			nativeFrames.delete(id)
		},
	}
	const paragraph = (textContent: string, hidden = false) => ({ textContent, closest: () => (hidden ? {} : null) })
	const retainedParagraph = paragraph("Lifecycle fixture row 2.")
	const paragraphs = [
		paragraph("Lifecycle fixture row 1."),
		retainedParagraph,
		paragraph("Lifecycle fixture row 3.", true),
		paragraph("Streaming output"),
	]
	const document = {
		defaultView: view,
		visibilityState: "visible",
		getSelection: () => selection,
		createRange: () => ({
			selectNodeContents(element: unknown) {
				assert.equal(element, retainedParagraph, "Selection needs a recent visible completed paragraph")
			},
		}),
		addEventListener() {},
		removeEventListener() {},
		querySelectorAll: (selector: string) => (selector === "[data-chat-message-index] p" ? paragraphs : []),
		querySelector: () => ({
			getBoundingClientRect: () => ({ width: 100, height: 100 }),
			getAttribute: () => "80",
			disabled: false,
			textContent: Array.from({ length: 6 }, (_, index) => `UNATTENDED_FINAL_${index}`).join(" "),
		}),
	}
	const context = createContext({ d: document })
	const queueApplicationFrame = () => {
		applicationFrame = runInContext("d.defaultView.requestAnimationFrame(()=>{})", context)
		streamingPending = false
	}
	const evaluate = async <T>(expression: string): Promise<T> => {
		const result = runInContext(expression, context)
		if (
			streamingPending &&
			queueApplicationFrames &&
			deferApplicationFrame &&
			result?.documentRetained &&
			runInContext("d.defaultView.__alphaUnattended?.held===true", context)
		) {
			// Deliver application work after the first renderer sample, before the next controlled observation.
			queueApplicationFrame()
		}
		// Advance only native frames. The injected scheduler owns and holds its own callbacks.
		for (let tick = 0; tick < 2; tick++) {
			const callbacks = [...nativeFrames.values()]
			nativeFrames.clear()
			for (const callback of callbacks) callback(tick)
		}
		return await result
	}
	const cdp = {
		request: async () => ({ result: { value: round !== 1 && round !== 4 } }),
	} as unknown as CdpConnection
	return {
		directory,
		run: () =>
			exerciseUnattendedLifecycle(cdp, "workbench", directory, "unit-nonce", {
				evaluate,
				ready: async (stage) => {
					round = stage.charCodeAt(stage.length - 1) - "a".charCodeAt(0)
					if (stage.startsWith("unattended-complete-")) {
						assert.ok(
							streamingAcknowledged.has(round),
							"Completion must wait for the renderer's streaming acknowledgement",
						)
						streamingPending = false
						if (applicationFrame !== undefined) {
							// Completion snapshots flush partial state and cancel its scheduled callback.
							runInContext(`d.defaultView.cancelAnimationFrame(${applicationFrame})`, context)
							applicationFrame = undefined
						}
					}
					if (stage.startsWith("unattended-streaming-")) {
						streamingPending = true
						if (queueApplicationFrames && !deferApplicationFrame) queueApplicationFrame()
					}
				},
				acknowledge: async (stage) => {
					if (stage.startsWith("unattended-streaming-")) {
						if (runInContext("d.defaultView.__alphaUnattended?.held===true", context))
							assert.notEqual(
								applicationFrame,
								undefined,
								"Completion cannot resume before application work arrives",
							)
						streamingAcknowledged.add(round)
					}
				},
			}),
		cleanup: () => fs.rm(directory, { recursive: true, force: true }),
	}
}

test("held-frame acceptance records application work even when completion cancels its callback", async (t) => {
	const probe = await fixture(true)
	t.after(probe.cleanup)
	await probe.run()
	const evidence = JSON.parse(await fs.readFile(path.join(probe.directory, "ui-unattended-lifecycle.json"), "utf8"))
	assert.equal(evidence.observations.length, 6)
	for (const observation of evidence.observations.filter((entry: { mode: string }) => entry.mode === "held-frames")) {
		assert.equal(observation.completed.pendingFrames, observation.before.pendingFrames)
		assert.ok(observation.completed.heldFrameRequests > observation.before.heldFrameRequests)
		assert.equal(observation.completed.frameTicks, observation.before.frameTicks)
	}
})

test("held-frame acceptance rejects a probe heartbeat without application frame work", async (t) => {
	const probe = await fixture(false)
	t.after(probe.cleanup)
	await assert.rejects(probe.run(), /Actual application frame work must be queued/)
})

test("held-frame acceptance waits for delayed renderer work before releasing completion", async (t) => {
	const probe = await fixture(true, true)
	t.after(probe.cleanup)
	await probe.run()
	const evidence = JSON.parse(await fs.readFile(path.join(probe.directory, "ui-unattended-lifecycle.json"), "utf8"))
	assert.equal(evidence.observations.length, 6)
})
