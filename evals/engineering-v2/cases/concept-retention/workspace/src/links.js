import { oldestAllowed } from "./clock.js"

// Public URLs expire on schedule even if their destination remains available internally.
export function expiredLinks(links, now, days) {
	const threshold = oldestAllowed(now, days)
	return links.filter((link) => link.created <= threshold).map((link) => link.url)
}
