import path from "node:path"
import { Worker } from "node:worker_threads"
import pLimit from "p-limit"

import { t } from "../../i18n"
import { runModeShareYamlCodec, type ModeShareYamlRequest, type ModeShareYamlResult } from "./modeShareYamlCodec"

const MAX_INLINE_CHARS = 128 * 1024
const MAX_ADMITTED_JOBS = 9
const WORKER_TIMEOUT_MS = 30_000
const limit = pLimit(1)

function shouldOffloadExport(document: unknown): boolean {
	// Count structure as well as text so many small rule files also leave the host.
	let remaining = MAX_INLINE_CHARS
	const seen = new WeakSet<object>()
	const visit = (value: unknown, depth: number): boolean => {
		remaining -= 16 + (typeof value === "string" ? value.length : 0)
		if (remaining <= 0 || depth >= 16) return true
		if (typeof value !== "object" || value === null || seen.has(value)) return false
		seen.add(value)
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue
			remaining -= key.length
			if (visit((value as Record<string, unknown>)[key], depth + 1)) return true
		}
		return false
	}
	return visit(document, 0)
}

export async function parseModeShareYaml(yaml: string) {
	const request: ModeShareYamlRequest = { kind: "parse", yaml }
	const result = yaml.length >= MAX_INLINE_CHARS ? await runInWorker(request) : runModeShareYamlCodec(request)
	if (result.kind === "parse") return { success: true, document: result.document } as const
	if (result.kind === "error") return { success: false, message: result.message } as const
	throw unavailable()
}

export async function stringifyModeShareYaml(document: unknown): Promise<string> {
	const request: ModeShareYamlRequest = { kind: "stringify", document }
	const result = shouldOffloadExport(document) ? await runInWorker(request) : runModeShareYamlCodec(request)
	if (result.kind === "stringify") return result.yaml
	if (result.kind === "error") throw new Error(result.message)
	throw unavailable()
}

function isCodecResult(value: unknown): value is ModeShareYamlResult {
	if (typeof value !== "object" || value === null || !("kind" in value)) return false
	if (value.kind === "parse") return "document" in value
	if (value.kind === "stringify") return "yaml" in value && typeof value.yaml === "string"
	return value.kind === "error" && "message" in value && typeof value.message === "string"
}

function unavailable(): Error {
	return new Error(t("common:customModes.errors.shareCodecUnavailable"))
}

async function runInWorker(request: ModeShareYamlRequest): Promise<ModeShareYamlResult> {
	if (limit.activeCount + limit.pendingCount >= MAX_ADMITTED_JOBS) {
		throw new Error(t("common:customModes.errors.shareCodecBusy"))
	}
	return limit(async () => {
		let worker: Worker
		try {
			worker = new Worker(path.join(__dirname, "workers", "modeShareYaml.js"), { workerData: request })
		} catch {
			throw unavailable()
		}
		let timer: NodeJS.Timeout | undefined
		try {
			return await new Promise<ModeShareYamlResult>((resolve, reject) => {
				worker.once("message", (value: unknown) => {
					if (isCodecResult(value)) resolve(value)
					else reject(unavailable())
				})
				worker.on("error", () => reject(unavailable()))
				worker.once("exit", () => reject(unavailable()))
				timer = setTimeout(
					() => reject(new Error(t("common:customModes.errors.shareCodecTimeout"))),
					WORKER_TIMEOUT_MS,
				)
			})
		} finally {
			clearTimeout(timer)
			await worker
				.terminate()
				.catch(() => {
					throw unavailable()
				})
				.finally(() => {
					// Keep the error guard attached until termination drains worker events.
					worker.removeAllListeners()
				})
		}
	})
}
