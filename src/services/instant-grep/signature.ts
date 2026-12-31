// Local Bloom filter for rejection only. Every candidate still needs an exact content check.
// Add five-byte windows to distinguish identifiers that share common trigrams.
function trigram(bytes: Buffer, i: number): number {
	return Math.imul((bytes[i - 2] << 16) | (bytes[i - 1] << 8) | bytes[i], 0x9e3779b1) >>> 17
}

function fiveGram(bytes: Buffer, i: number): number {
	const window = (bytes[i - 3] << 24) | (bytes[i - 2] << 16) | (bytes[i - 1] << 8) | bytes[i]
	return Math.imul(window ^ (bytes[i - 4] << 12), 0x9e3779b1) >>> 17
}

export function buildSignature(content: Buffer): Uint32Array | undefined {
	// ripgrep transcodes UTF-16 BOM files before matching. Raw byte windows cannot rule them out.
	if (content.length >= 2 && (content.readUInt16LE(0) === 0xfeff || content.readUInt16LE(0) === 0xfffe)) {
		return undefined
	}
	// Power-of-two word count lets each signature fold the same 15-bit hashes into 128 B to 4 KiB.
	const words = 1 << Math.min(10, Math.ceil(Math.log2(Math.max(32, content.length / 8))))
	const signature = new Uint32Array(words)
	for (let i = 2; i < content.length; i++) {
		const short = trigram(content, i)
		signature[(short >>> 5) & (words - 1)] |= 1 << (short & 31)
		if (i >= 4) {
			const long = fiveGram(content, i)
			signature[(long >>> 5) & (words - 1)] |= 1 << (long & 31)
		}
	}
	return signature
}

// Accept only a small, known-valid subset of Rust regex. Every alternative must contain
// a mandatory literal run. Leave flags, groups, character classes and syntax errors to rg.
function requiredRuns(pattern: string): string[] | undefined {
	if (pattern.length > 512) return undefined
	const runs: string[] = []
	let longest = ""
	let run = ""
	let operators = 0
	for (let i = 0; i < pattern.length; i++) {
		const token = pattern[i]
		if (token === "\\") {
			const escaped = pattern[++i]
			if (!escaped) return undefined
			if ("\\.*+?()[]{}|^$".includes(escaped)) {
				run += escaped
				continue
			}
			if (!"bBsdnrt".includes(escaped)) return undefined
			if ("sd".includes(escaped) && "*+?".includes(pattern[i + 1])) i++
		} else if (token === ".") {
			if ("*+?".includes(pattern[i + 1])) i++
		} else if ("*+?()[]{}".includes(token)) {
			return undefined
		} else if (!"^$|".includes(token)) {
			run += token
			continue
		}
		if (++operators > 32) return undefined
		if (run.length > longest.length) longest = run
		run = ""
		if (token === "|") {
			runs.push(longest)
			longest = ""
		}
	}
	runs.push(run.length > longest.length ? run : longest)
	return runs
}

export function compileFilter(regex: string, literal: boolean): ((signature: Uint32Array) => boolean) | undefined {
	// Malformed input and decoding replacements need the matcher's own encoding semantics.
	if (/[\0\uFFFD\uD800-\uDFFF]/u.test(regex)) return undefined
	const runs = literal ? [regex] : requiredRuns(regex)
	if (!runs) return undefined

	const alternatives: number[][] = []
	for (const run of runs) {
		const bytes = Buffer.from(run)
		if (bytes.length < 3) return undefined
		const bits: number[] = []
		// Bound lookup work even for long or highly repetitive needles.
		for (let i = 2; i < Math.min(32, bytes.length); i++) {
			bits.push(trigram(bytes, i))
			if (i >= 4) bits.push(fiveGram(bytes, i))
		}
		alternatives.push(bits)
	}
	return (signature) => {
		for (const bits of alternatives) {
			let possible = true
			for (const bit of bits) {
				if ((signature[(bit >>> 5) & (signature.length - 1)] & (1 << (bit & 31))) === 0) {
					possible = false
					break
				}
			}
			if (possible) return true
		}
		return false
	}
}
