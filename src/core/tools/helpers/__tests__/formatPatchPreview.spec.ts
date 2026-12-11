import type { EventEmitter } from "node:events"
import type { WorkerOptions } from "node:worker_threads"
import type { Mock } from "vitest"

import { createPatchPreview } from "../../../diff/stats"

interface FakeWorker extends EventEmitter {
	options: WorkerOptions
	terminate: Mock<() => Promise<number>>
}

const workers = vi.hoisted(() => ({ instances: [] as FakeWorker[] }))

vi.mock("node:worker_threads", async () => {
	const { EventEmitter } = await import("node:events")
	return {
		Worker: class extends EventEmitter {
			terminate = vi.fn(async () => 0)

			constructor(
				_filename: string,
				readonly options: WorkerOptions,
			) {
				super()
				workers.instances.push(this)
			}
		},
	}
})

vi.mock("../../../../i18n", () => ({ t: (key: string) => key }))

const request = {
	filename: "generated\\data.txt",
	originalContent: "old example\r\n".repeat(100),
	finalContent: "new example\n".repeat(100),
}
const expected = createPatchPreview({ ...request, filename: "generated/data.txt" })

describe("patch preview workers", () => {
	beforeEach(() => {
		vi.resetModules()
		vi.useFakeTimers()
		workers.instances.length = 0
	})

	afterEach(() => vi.useRealTimers())

	it("passes normalized input and returns the same patch and counts as the inline formatter", async () => {
		const { formatPatchPreview } = await import("../formatPatchPreview")
		const result = formatPatchPreview(request, new AbortController().signal)
		const [worker] = workers.instances
		expect(worker.options.workerData).toEqual({ ...request, filename: "generated/data.txt" })
		worker.emit("message", createPatchPreview(worker.options.workerData))
		await expect(result).resolves.toEqual(expected)
		await expect(result).resolves.toMatchObject({ diffStats: { added: 100, removed: 100 } })
		expect(worker.terminate).toHaveBeenCalledOnce()
		expect(worker.eventNames()).toEqual([])
		expect(vi.getTimerCount()).toBe(0)
	})

	it("removes a cancelled queued preview and discards an active worker's late reply", async () => {
		const { formatPatchPreview } = await import("../formatPatchPreview")
		const active = new AbortController()
		const queued = new AbortController()
		const first = formatPatchPreview(request, active.signal)
		const second = formatPatchPreview(request, new AbortController().signal)
		const third = formatPatchPreview(request, queued.signal)
		const firstCancelled = expect(first).rejects.toBe("active cancelled")
		const thirdCancelled = expect(third).rejects.toBe("queued cancelled")
		expect(workers.instances).toHaveLength(2)
		const [firstWorker, secondWorker] = workers.instances

		let finishTermination!: (code: number) => void
		const termination = new Promise<number>((resolve) => {
			finishTermination = resolve
		})
		firstWorker.terminate.mockReturnValueOnce(termination)
		queued.abort("queued cancelled")
		active.abort("active cancelled")
		await thirdCancelled
		expect(firstWorker.terminate).toHaveBeenCalledOnce()
		firstWorker.emit("message", expected)
		finishTermination(0)
		await firstCancelled
		secondWorker.emit("message", expected)
		await expect(second).resolves.toEqual(expected)
		expect(workers.instances).toHaveLength(2)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("times out and releases a worker that never returns a preview", async () => {
		const { formatPatchPreview } = await import("../formatPatchPreview")
		const result = formatPatchPreview(request, new AbortController().signal)
		const failed = expect(result).rejects.toThrow("previewTimeout")
		await vi.runAllTimersAsync()
		await failed
		expect(workers.instances[0].terminate).toHaveBeenCalledOnce()
		expect(vi.getTimerCount()).toBe(0)
	})
})
