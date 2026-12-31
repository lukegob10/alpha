export function normalizePartnerCode(code) {
	return code.trim().toUpperCase()
}

export function partnerIndex(accounts) {
	return new Map(accounts.map((account) => [normalizePartnerCode(account.code), account.id]))
}
