// The scanner emits arbitrary runs of spaces, dashes and slashes as separators.
export function normalizePartnerCode(code) {
	return code.replace(/[\s/-]+/g, "").toUpperCase()
}

export function scanLabel(site, code) {
	return site + ":" + normalizePartnerCode(code)
}
