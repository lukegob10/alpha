export const defaultRefresh = 60

export function parseRefresh(value) {
	if (!Number.isInteger(value) || value < 1 || value > 3600) return undefined
	return value
}
