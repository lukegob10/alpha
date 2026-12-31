import { describe, expect, it } from "vitest"

import { searchFilesParamsSchema } from "../tool-params.js"

describe("search_files arguments", () => {
	const query = { path: "src", regex: "  ", literal: true, output_mode: "files", file_pattern: "*.ts" }

	it("accepts whitespace searches and only strips null placeholders from inactive fields", () => {
		expect(searchFilesParamsSchema.parse({ ...query, queries: null })).toEqual(query)
		const queries = Array.from({ length: 8 }, () => query)
		expect(
			searchFilesParamsSchema.parse({
				queries,
				path: null,
				regex: null,
				literal: null,
				output_mode: null,
				file_pattern: null,
			}),
		).toEqual({ queries })
	})

	it("rejects empty, oversized and ambiguous batches", () => {
		for (const args of [
			{ queries: [] },
			{ queries: Array.from({ length: 9 }, () => query) },
			{ ...query, queries: [query] },
			{ queries: [query], literal: false },
			{ queries: [query], extra: true },
		]) {
			expect(searchFilesParamsSchema.safeParse(args).success).toBe(false)
		}
	})

	it.each([
		{ path: " " },
		{ path: "x".repeat(4_097) },
		{ regex: "" },
		{ regex: "x".repeat(8_193) },
		{ file_pattern: "x".repeat(2_049) },
		{ file_pattern: "*.ts\0" },
		{ path: "src\0" },
		{ regex: "value\0" },
		{ output_mode: "unsupported" },
		{ literal: "true" },
		{ extra: true },
	])("applies the same validation to individual and nested queries (#$#)", (change) => {
		const invalid = { ...query, ...change }
		expect(searchFilesParamsSchema.safeParse(invalid).success).toBe(false)
		expect(searchFilesParamsSchema.safeParse({ queries: [query, invalid] }).success).toBe(false)
	})
})
