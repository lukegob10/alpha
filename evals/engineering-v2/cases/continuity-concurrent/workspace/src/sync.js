import { draftOf } from "./fields.js"
import { save } from "./save.js"

export function sync(store, snapshot, changes) {
	const draft = { ...draftOf(snapshot), ...changes }
	return save(store, snapshot, draft)
}
