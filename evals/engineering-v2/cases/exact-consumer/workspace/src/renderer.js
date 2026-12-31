import { formatCode } from "./formats.js"

export function renderSlip(order) {
	const lines = ["Order " + order.number, "Account " + formatCode("packing-slip", order.account)]
	if (order.pickupBin) lines.push("Bin " + formatCode("stock-bin", order.pickupBin))
	return lines.join("\n")
}
