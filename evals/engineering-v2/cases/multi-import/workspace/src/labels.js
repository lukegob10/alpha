// Shelf labels use condensed names to fit a narrow print head.
export function shelfLabel(name) {
	return name.trim().replaceAll(" ", "").toUpperCase()
}
