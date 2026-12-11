import { LRUCache } from "lru-cache"

// LRU cache for escapeHtml with reasonable size limit
const escapeHtmlCache = new LRUCache<string, string>({ max: 500 })

function escapeHtml(text: string): string {
	// Check cache first
	const cached = escapeHtmlCache.get(text)
	if (cached !== undefined) {
		return cached
	}

	// Compute escaped text
	const escaped = text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;")

	// Cache the result
	escapeHtmlCache.set(text, escaped)

	return escaped
}

export function highlightFzfMatch(
	text: string,
	positions: readonly number[],
	highlightClassName: string = "history-item-highlight",
) {
	if (!positions.length) return escapeHtml(text)

	const ranges: { start: number; end: number }[] = []
	for (const position of [...positions].sort((a, b) => a - b)) {
		// Fzf can match either UTF-16 unit of a supplementary character.
		const start = (text.codePointAt(position - 1) ?? 0) > 0xffff ? position - 1 : position
		const end = position + ((text.codePointAt(position) ?? 0) > 0xffff ? 2 : 1)
		const previous = ranges.at(-1)
		if (previous && start <= previous.end) previous.end = Math.max(previous.end, end)
		else ranges.push({ start, end })
	}

	const parts: string[] = []
	let offset = 0
	for (const { start, end } of ranges) {
		parts.push(escapeHtml(text.slice(offset, start)))
		parts.push(`<span class="${highlightClassName}">${escapeHtml(text.slice(start, end))}</span>`)
		offset = end
	}
	parts.push(escapeHtml(text.slice(offset)))
	return parts.join("")
}
