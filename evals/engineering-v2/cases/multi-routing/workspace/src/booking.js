import { outboundCarrier } from "./outbound.js"
import { quote } from "./pricing.js"

export function book({ id, service, grams }) {
	const carrier = outboundCarrier(service)
	const priceCents = quote(service, grams)
	return { ...carrier.reserve(id), priceCents }
}
