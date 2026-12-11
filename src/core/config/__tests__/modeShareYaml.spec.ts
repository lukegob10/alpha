import type { EventEmitter } from "node:events"
import type { Mock } from "vitest"
import { parse, stringify } from "yaml"

import { parseModeShareYaml, stringifyModeShareYaml } from "../modeShareYaml"
import { runModeShareYamlCodec, type ModeShareYamlRequest } from "../modeShareYamlCodec"

interface FakeWorker extends EventEmitter {
	request: ModeShareYamlRequest
	terminate: Mock<() => Promise<number>>
}

const workerCreated = vi.hoisted(() => vi.fn<(worker: FakeWorker) => void>())

vi.mock("node:worker_threads", async () => {
	const { EventEmitter } = await import("node:events")
	return {
		Worker: class extends EventEmitter {
			terminate = vi.fn(async () => 0)
			readonly request: ModeShareYamlRequest

			constructor(filename: string, { workerData }: { workerData: ModeShareYamlRequest }) {
				super()
				expect(filename).toMatch(/[\\/]workers[\\/]modeShareYaml\.js$/)
				this.request = workerData
				workerCreated(this)
			}
		},
	}
})

vi.mock("../../../i18n", () => ({ t: (key: string) => key }))

function nextWorker(): Promise<FakeWorker> {
	return new Promise((resolve) => workerCreated.mockImplementationOnce(resolve))
}

function reply(worker: FakeWorker) {
	worker.emit("message", runModeShareYamlCodec(worker.request))
}

const document = {
	customModes: [
		{
			slug: "review",
			name: "Review",
			roleDefinition: "Review changes.",
			groups: ["read"],
			rulesFiles: [{ relativePath: "review.md", content: "- Review café and 😀 changes.\n".repeat(6_000) }],
		},
	],
}
const encoded = stringify(document)

describe("shared mode YAML codec", () => {
	beforeEach(() => workerCreated.mockReset())

	it("uses the default YAML format for small documents without starting a worker", async () => {
		const small = { customModes: [{ slug: "review", roleDefinition: "Review changes.\n" }] }
		await expect(stringifyModeShareYaml(small)).resolves.toBe(stringify(small))
		await expect(parseModeShareYaml(stringify(small))).resolves.toEqual({ success: true, document: small })
		expect(workerCreated).not.toHaveBeenCalled()
	})

	it("round-trips large documents with byte parity and releases both workers", async () => {
		const encodingWorker = nextWorker()
		const exporting = stringifyModeShareYaml(document)
		const encoder = await encodingWorker
		expect(encoder.request).toEqual({ kind: "stringify", document })
		reply(encoder)
		await expect(exporting).resolves.toBe(encoded)
		expect(encoder.terminate).toHaveBeenCalledOnce()
		expect(encoder.eventNames()).toEqual([])

		const decodingWorker = nextWorker()
		const importing = parseModeShareYaml(encoded)
		const decoder = await decodingWorker
		expect(decoder.request).toEqual({ kind: "parse", yaml: encoded })
		reply(decoder)
		await expect(importing).resolves.toEqual({ success: true, document })
		expect(decoder.terminate).toHaveBeenCalledOnce()
		expect(decoder.eventNames()).toEqual([])
	})

	it("preserves YAML syntax diagnostics from the worker", async () => {
		const invalidYaml = `${"# spacer\n".repeat(16_000)}customModes: [}`
		let expectedMessage: string | undefined
		try {
			parse(invalidYaml)
		} catch (error: unknown) {
			expectedMessage = error instanceof Error ? error.message : String(error)
		}
		expect(expectedMessage).toContain("16001")
		const decodingWorker = nextWorker()
		const importing = parseModeShareYaml(invalidYaml)
		reply(await decodingWorker)
		await expect(importing).resolves.toEqual({ success: false, message: expectedMessage })
	})

	it("bounds the queue and starts the next job only after its predecessor releases the worker", async () => {
		const firstCreated = nextWorker()
		const requests = Array.from({ length: 9 }, () => parseModeShareYaml(encoded))
		const first = await firstCreated
		await expect(parseModeShareYaml(encoded)).rejects.toThrow("shareCodecBusy")
		expect(workerCreated).toHaveBeenCalledTimes(1)

		let finishTermination!: (code: number) => void
		first.terminate.mockReturnValueOnce(new Promise((resolve) => (finishTermination = resolve)))
		reply(first)
		await Promise.resolve()
		expect(first.terminate).toHaveBeenCalledOnce()
		expect(workerCreated).toHaveBeenCalledTimes(1)
		let created = nextWorker()
		finishTermination(0)
		for (let index = 1; index < requests.length; index++) {
			const worker = await created
			if (index < requests.length - 1) created = nextWorker()
			reply(worker)
		}
		await expect(Promise.all(requests)).resolves.toEqual(requests.map(() => ({ success: true, document })))
	})

	it("times out an unresponsive worker and releases its listeners and slot", async () => {
		vi.useFakeTimers()
		try {
			const created = nextWorker()
			const operation = parseModeShareYaml(encoded)
			const failed = expect(operation).rejects.toThrow("shareCodecTimeout")
			const worker = await created
			await vi.runAllTimersAsync()
			await failed
			expect(worker.terminate).toHaveBeenCalledOnce()
			expect(worker.eventNames()).toEqual([])
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})
})
