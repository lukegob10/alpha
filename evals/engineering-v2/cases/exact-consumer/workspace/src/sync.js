import { partnerIndex } from "./partner.js"
import { formatCode } from "./formats.js"

export function matchIncoming(accounts, feed) {
	const index = partnerIndex(accounts)
	return feed.map((entry) => index.get(formatCode("partner-feed", entry.partner)) ?? null)
}
