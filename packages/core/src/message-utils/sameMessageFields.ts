export function sameMessageFields(
	message: Readonly<Record<string, unknown>>,
	snapshot: Readonly<Record<string, unknown>>,
): boolean {
	const fields = Object.keys(message)
	return (
		fields.length === Object.keys(snapshot).length &&
		fields.every((field) => Object.hasOwn(snapshot, field) && message[field] === snapshot[field])
	)
}
