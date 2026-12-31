import { mergeDraft } from "./merge.js"

export function save(store, base, draft) {
	const latest = store.read()
	const merged = mergeDraft(base, draft, latest)
	if (!merged.ok) return merged
	return { ok: true, record: store.write(merged.record) }
}
