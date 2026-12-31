import { describe, expect, it } from "vitest"

import { NAVIGATION_POSITION_OPERATIONS, navigateCodeParamsSchema } from "../tool-params.js"

describe("navigate_code arguments", () => {
	const position = { path: "src/a.ts", line: 4, column: 5 }
	const workspace = { operation: "workspace_symbols", path: ".", query: "Client" }
	const document = { operation: "document_symbols", path: "src/a.ts" }

	it.each(NAVIGATION_POSITION_OPERATIONS)("accepts %s positions with optional text guards", (operation) => {
		const args = { operation, ...position }
		expect(navigateCodeParamsSchema.parse(args)).toEqual(args)
		const guarded = { ...args, expected_text: "label", preview: false }
		expect(navigateCodeParamsSchema.parse({ ...guarded, query: null })).toEqual(guarded)
	})

	it("allows file symbol enumeration but requires a workspace query", () => {
		expect(navigateCodeParamsSchema.parse(document)).toEqual(document)
		expect(navigateCodeParamsSchema.parse({ ...document, query: "Client", preview: true })).toMatchObject({
			query: "Client",
			preview: true,
		})
		expect(
			navigateCodeParamsSchema.parse({
				...workspace,
				line: null,
				column: null,
				expected_text: null,
				preview: null,
			}),
		).toEqual(workspace)
	})

	it.each([
		{ ...workspace, query: null },
		{ ...workspace, query: " " },
		{ ...workspace, query: "x".repeat(257) },
		{ ...workspace, query: "a\nb" },
		{ ...workspace, path: "src" },
		{ ...workspace, line: 1 },
		{ ...workspace, extra: null },
		{ ...document, path: "\0" },
		{ ...document, path: "x".repeat(4097) },
		{ ...document, expected_text: "name" },
		{ ...document, preview: "true" },
		{ ...position, operation: "references", query: "name" },
		{ ...position, operation: "definition", line: null },
		{ ...position, operation: "implementation", column: 0 },
		{ ...position, operation: "incoming_calls", expected_text: "a\rb" },
		{ ...position, operation: "definition", expected_text: "x".repeat(257) },
	])("rejects ambiguous or invalid operations (#$#)", (args) => {
		expect(navigateCodeParamsSchema.safeParse(args).success).toBe(false)
	})
})
