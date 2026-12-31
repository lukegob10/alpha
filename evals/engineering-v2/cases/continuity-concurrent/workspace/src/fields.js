export const editable = ["title", "owner", "enabled"]

export function draftOf(record) {
	return Object.fromEntries(editable.map((field) => [field, record[field]]))
}
