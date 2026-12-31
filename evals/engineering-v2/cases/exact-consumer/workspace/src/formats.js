import { normalizePartnerCode as accountCode } from "./partner.js"
import { normalizePartnerCode as scannerCode } from "./warehouse.js"

const formatters = new Map([
	["partner-feed", accountCode],
	["scanner", scannerCode],
	["packing-slip", scannerCode],
	["stock-bin", scannerCode],
])

export function formatCode(channel, raw) {
	const format = formatters.get(channel)
	if (!format) throw new RangeError("Unknown channel")
	return format(raw)
}
