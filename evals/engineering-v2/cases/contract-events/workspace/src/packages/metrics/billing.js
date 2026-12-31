export function billableSeconds(startedAt, finishedAt) {
	const elapsedMs = finishedAt - startedAt
	return Math.max(1, Math.ceil(elapsedMs / 1000))
}
