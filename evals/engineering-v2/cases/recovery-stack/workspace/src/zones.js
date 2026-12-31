import { shippingAddress } from "./address.js"

export function quoteZone(row) {
	const { country, postal } = shippingAddress(row)
	if (country !== "US") return "international"
	if (postal.startsWith("00")) return "island"
	return "mainland"
}
