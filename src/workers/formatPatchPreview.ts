import { parentPort, workerData } from "node:worker_threads"

import { createPatchPreview, type PatchPreviewRequest } from "../core/diff/stats"

const request: PatchPreviewRequest = workerData
parentPort?.postMessage(createPatchPreview(request))
