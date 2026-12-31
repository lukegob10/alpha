export function dispatchDay(date, sameDay) {
	const result = new Date(date)
	if (!sameDay) result.setUTCDate(result.getUTCDate() + 1)
	while (result.getUTCDay() === 6 || result.getUTCDay() === 0) {
		result.setUTCDate(result.getUTCDate() + 1)
	}
	return result.toISOString().slice(0, 10)
}
