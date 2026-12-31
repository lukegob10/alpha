import { defaultRefresh } from "./policy.js"
import { resolveInbox } from "./resolve.js"

export function exportProfile(profile) {
	const { badge, refreshSeconds } = resolveInbox(profile)
	const values = { badge }
	if (refreshSeconds && refreshSeconds !== defaultRefresh) values.refreshSeconds = refreshSeconds
	return JSON.stringify(values)
}

export function importProfile(source) {
	return resolveInbox(JSON.parse(source))
}
