import { book } from "./booking.js"

export function retry({ parcelId, carrier, grams }) {
	const service = serviceForCarrier(carrier)
	return book({ id: parcelId, service, grams })
}

export function serviceForCarrier(carrier) {
	if (carrier === "regional") return "ground"
	throw new Error("Unknown carrier")
}
