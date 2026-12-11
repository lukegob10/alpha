import { parentPort, workerData } from "node:worker_threads"

import { runModeShareYamlCodec, type ModeShareYamlRequest } from "../core/config/modeShareYamlCodec"

const request: ModeShareYamlRequest = workerData
parentPort?.postMessage(runModeShareYamlCodec(request))
