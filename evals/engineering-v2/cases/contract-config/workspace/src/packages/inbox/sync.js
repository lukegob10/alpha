import { resolveInbox } from "../settings/resolve.js"

export function startSync(clock, tick, profile, workspace) {
	const { refreshSeconds } = resolveInbox(profile, workspace)
	const handle = clock.repeat(tick, refreshSeconds * 1000)
	return () => clock.cancel(handle)
}
