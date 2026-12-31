export function readCompletion(message) {
	const value = JSON.parse(message)
	if (value.version !== 1 || value.type !== "completed") throw new Error("Unsupported event")
	if (typeof value.id !== "string" || !value.id) throw new Error("Missing id")
	return { id: value.id }
}
