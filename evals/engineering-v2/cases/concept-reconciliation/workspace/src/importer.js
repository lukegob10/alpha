import { receivedBySku } from "./dashboard.js"
import { auditCounts } from "./envelope.js"
import { repeatedTransmissions } from "./alerts.js"

export function importSummary(lines) {
	return { received: receivedBySku(lines), attempts: auditCounts(lines), repeats: repeatedTransmissions(lines) }
}
