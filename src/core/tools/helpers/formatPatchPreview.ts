import path from "node:path"
import { Worker } from "node:worker_threads"

import { t } from "../../../i18n"
import { createPatchPreview, type PatchPreview, type PatchPreviewRequest } from "../../diff/stats"

const MAX_INLINE_PREVIEW_CHARS = 16 * 1024
// jsdiff works on lines, so a short snapshot with many line breaks still goes to the worker.
const MAX_INLINE_PREVIEW_LINE_BREAKS = 64
const MAX_ACTIVE_PREVIEWS = 2
const MAX_PENDING_PREVIEWS = 8
const PREVIEW_QUEUE_TIMEOUT_MS = 5_000
const PREVIEW_TIMEOUT_MS = 30_000

let activePreviews = 0
const pendingPreviews: Array<() => void> = []

export async function formatPatchPreview(request: PatchPreviewRequest, signal: AbortSignal): Promise<PatchPreview> {
	signal.throwIfAborted()
	const { filename, originalContent, finalContent } = request
	const normalized = { ...request, filename: filename.toPosix() }
	if (
		filename.length + originalContent.length + finalContent.length <= MAX_INLINE_PREVIEW_CHARS &&
		(originalContent.match(/\n/g)?.length ?? 0) + (finalContent.match(/\n/g)?.length ?? 0) <=
			MAX_INLINE_PREVIEW_LINE_BREAKS
	) {
		return createPatchPreview(normalized)
	}
	if (activePreviews >= MAX_ACTIVE_PREVIEWS && pendingPreviews.length >= MAX_PENDING_PREVIEWS) {
		throw new Error(t("tools:applyPatch.previewBusy"))
	}

	return new Promise((resolve, reject) => {
		let queueTimer: NodeJS.Timeout | undefined
		const removeQueued = (error: unknown) => {
			const index = pendingPreviews.indexOf(start)
			if (index < 0) return
			pendingPreviews.splice(index, 1)
			clearTimeout(queueTimer)
			signal.removeEventListener("abort", onAbort)
			reject(error)
		}
		const onAbort = () => removeQueued(signal.reason)
		const start = () => {
			clearTimeout(queueTimer)
			signal.removeEventListener("abort", onAbort)
			activePreviews++
			void formatInWorker(normalized, signal)
				.then(resolve, reject)
				.finally(() => {
					activePreviews--
					pendingPreviews.shift()?.()
				})
		}
		if (activePreviews < MAX_ACTIVE_PREVIEWS) {
			start()
		} else {
			pendingPreviews.push(start)
			queueTimer = setTimeout(
				() => removeQueued(new Error(t("tools:applyPatch.previewBusy"))),
				PREVIEW_QUEUE_TIMEOUT_MS,
			)
			signal.addEventListener("abort", onAbort, { once: true })
			if (signal.aborted) onAbort()
		}
	})
}

function isPatchPreview(value: unknown): value is PatchPreview {
	if (
		typeof value !== "object" ||
		!value ||
		!("diff" in value) ||
		typeof value.diff !== "string" ||
		!("diffStats" in value)
	) {
		return false
	}
	const stats = value.diffStats
	return (
		stats === null ||
		(typeof stats === "object" &&
			!!stats &&
			"added" in stats &&
			Number.isSafeInteger(stats.added) &&
			"removed" in stats &&
			Number.isSafeInteger(stats.removed))
	)
}

function formatInWorker(request: PatchPreviewRequest, signal: AbortSignal): Promise<PatchPreview> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted()
		const unavailable = () => new Error(t("tools:applyPatch.previewUnavailable"))
		let worker: Worker
		try {
			worker = new Worker(path.join(__dirname, "workers", "formatPatchPreview.js"), {
				workerData: request,
				resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 2 },
			})
		} catch {
			reject(unavailable())
			return
		}
		let settled = false
		const finish = async (result: PatchPreview | Error) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			signal.removeEventListener("abort", onAbort)
			try {
				await worker.terminate()
			} catch {
				result = unavailable()
			}
			// Keep the error handler attached until Node drains termination events.
			worker.removeListener("message", onMessage)
			worker.removeListener("error", onFailure)
			worker.removeListener("exit", onFailure)
			if (signal.aborted) reject(signal.reason)
			else if (result instanceof Error) reject(result)
			else resolve(result)
		}
		const onAbort = () => void finish(unavailable())
		const onMessage = (value: unknown) => void finish(isPatchPreview(value) ? value : unavailable())
		const onFailure = () => void finish(unavailable())
		const timer = setTimeout(() => void finish(new Error(t("tools:applyPatch.previewTimeout"))), PREVIEW_TIMEOUT_MS)
		worker.on("message", onMessage)
		worker.on("error", onFailure)
		worker.once("exit", onFailure)
		signal.addEventListener("abort", onAbort, { once: true })
		if (signal.aborted) onAbort()
	})
}
