import { resolveInbox } from "../settings/resolve.js"

export function summary(profile, workspace) {
	const { refreshSeconds, badge } = resolveInbox(profile, workspace)
	const refresh = "Every " + refreshSeconds + "s"
	return { refresh, badge }
}
