import { buildSignature, compileFilter } from "../signature"

describe("instant grep signatures", () => {
	it("prunes absent identifiers and keeps every alternative, including literal punctuation", () => {
		const one = buildSignature(Buffer.from("class SearchFilesTool {"))!
		const two = buildSignature(Buffer.from("task.find("))!
		const other = buildSignature(Buffer.from("export const state = {}"))!
		const filter = compileFilter(String.raw`^class\s+SearchFilesTool\b|task\.find\(`, false)!
		expect(filter(one)).toBe(true)
		expect(filter(two)).toBe(true)
		expect(filter(other)).toBe(false)
		expect(compileFilter("task.find(", true)!(two)).toBe(true)
	})

	it.each([
		[String.raw`\bgetSessionId\b`, "return getSessionId()"],
		[String.raw`^foo.*bar$`, "foo + bar"],
		[String.raw`error\d+: .+detail`, "error123: the detail"],
		[String.raw`left\|right`, "left|right"],
		[String.raw`first\r\nsecond`, "first\r\nsecond"],
		["const 🦊 = ", "const 🦊 = true"],
		["東京", "東京都"],
	])("retains possible matches for %s", (pattern, text) => {
		expect(compileFilter(pattern, false)!(buildSignature(Buffer.from(text))!)).toBe(true)
	})

	it("never rules out substrings at any offset or signature size", () => {
		const source = "function convert(foo: string) { return '🦊' + foo }\r\n".repeat(3)
		for (const length of [0, 256, 512, 1024, 2048, 4096, 8192, 262144]) {
			const signature = buildSignature(Buffer.from(" ".repeat(length) + source))!
			expect(signature.byteLength).toBeLessThanOrEqual(4096)
			const chars = Array.from(source)
			for (let i = 0; i <= chars.length - 3; i++) {
				for (const size of [3, 4, 5, 16, 48]) {
					const needle = chars.slice(i, i + size).join("")
					if (!compileFilter(needle, true)!(signature)) throw new Error("Excluded substring " + needle)
				}
			}
		}
	})

	it("defers transcoded content to ripgrep", () => {
		expect(buildSignature(Buffer.from("\ufefffoo", "utf16le"))).toBeUndefined()
		expect(buildSignature(Buffer.from("\ufefffoo", "utf16le").swap16())).toBeUndefined()
	})

	it.each([
		"",
		"ab",
		"foo|a",
		"foo|",
		"foo?",
		"foo*",
		"(?i)foo",
		"foo[bar]",
		"foo(",
		"foo\\",
		"foo\\x",
		"foo\\b{start}",
		"foo\0",
		"foo\ud800",
		"foo\ufffd",
	])("leaves unsupported or ambiguous syntax to ripgrep for %j", (pattern) => {
		expect(compileFilter(pattern, false)).toBeUndefined()
	})
})
