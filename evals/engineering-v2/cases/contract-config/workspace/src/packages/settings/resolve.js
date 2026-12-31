import { defaultRefresh, parseRefresh } from "./policy.js"

export function resolveInbox(profile = {}, workspace = {}) {
	const interval = parseRefresh(workspace.refreshSeconds) || parseRefresh(profile.refreshSeconds)
	return {
		refreshSeconds: interval ?? defaultRefresh,
		badge: workspace.badge ?? profile.badge ?? true,
	}
}
