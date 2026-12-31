import { draftOf } from "./fields.js"
import { save } from "./save.js"

export function openForm(store) {
	const base = store.read()
	const draft = draftOf(base)
	return { draft, submit: () => save(store, base, draft) }
}
