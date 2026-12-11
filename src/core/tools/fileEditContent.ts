export function normalizeToLF(content: string): string {
	return content.replace(/\r\n?/g, "\n")
}

/** Match against LF text while retaining the file's byte-level framing for the save path. */
export function fileEditContent(original: string): { content: string; restore: (contentLF: string) => string } {
	const lineEnding = original.match(/\r\n?|\n/)?.[0] ?? "\n"
	const hasMixedEndings =
		lineEnding === "\r\n"
			? /\r(?!\n)|(?<!\r)\n/.test(original)
			: lineEnding === "\r"
				? original.includes("\n")
				: original.includes("\r")
	if (hasMixedEndings) {
		throw new Error("Cannot edit a file with mixed line endings. Normalize its line endings explicitly first.")
	}
	const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
	return {
		content: normalizeToLF(original.slice(bom.length)),
		restore: (contentLF) => bom + (lineEnding === "\n" ? contentLF : contentLF.replace(/\n/g, lineEnding)),
	}
}
