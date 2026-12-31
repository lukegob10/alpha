import * as carriers from "./carriers.js"

const routes = new Map([["ground", carriers.ground]])

export function outboundCarrier(service) {
	const route = routes.get(service)
	if (!route) throw new Error("Unknown service")
	return route
}
