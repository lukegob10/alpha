import { editable } from "./fields.js"

export function mergeDraft(base, draft, latest) {
	const record = { ...latest }
	for (const field of editable) {
		record[field] = draft[field]
	}
	return { ok: true, record }
}
