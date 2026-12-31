import { ground } from "./carriers.js"

export function returnCarrier(service) {
	if (service === "ground") return ground
	throw new Error("Unsupported return service")
}
