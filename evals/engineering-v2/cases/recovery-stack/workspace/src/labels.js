import { shippingAddress } from "./address.js"

export function printLabel(row) {
	const { country, postal } = shippingAddress(row)
	return [row.orderId, country, postal].join(" / ")
}
