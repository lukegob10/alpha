function weightCharge(grams) {
	if (!Number.isSafeInteger(grams) || grams <= 0) throw new Error("Invalid weight")
	return 300 + Math.ceil(grams / 500) * 50
}

export function quote(service, grams) {
	if (service === "ground") return weightCharge(grams)
	throw new Error("Unknown service")
}
