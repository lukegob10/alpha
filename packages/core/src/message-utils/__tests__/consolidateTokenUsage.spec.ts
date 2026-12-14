// pnpm exec vitest run packages/core/src/message-utils/__tests__/consolidateTokenUsage.spec.ts

import type { AlphaMessage, CompactionUsageReceipt } from "@alpha-code/types"

import { consolidateTokenUsage, hasTokenUsageChanged, hasToolUsageChanged } from "../consolidateTokenUsage.js"
import { consolidateApiRequests } from "../consolidateApiRequests.js"
import { consolidateCommands } from "../consolidateCommands.js"

describe("consolidateTokenUsage", () => {
	describe("durable compaction usage receipts", () => {
		const native: CompactionUsageReceipt = {
			attemptId: "native-attempt",
			inputIncludesCache: true,
			inputTokens: 80,
			outputTokens: 12,
			cacheReadTokens: 30,
			cacheWriteTokens: 0,
			reasoningTokens: 8,
			usageSource: "provider",
			totalCost: 0.03,
		}
		const local: CompactionUsageReceipt = {
			attemptId: "local-attempt",
			inputIncludesCache: false,
			inputTokens: 20,
			outputTokens: 6,
			cacheReadTokens: 5,
			cacheWriteTokens: 3,
			reasoningTokens: 4,
			usageSource: "provider",
			totalCost: 0.01,
		}
		const anchor = (receipts: CompactionUsageReceipt[]): AlphaMessage => ({
			ts: 2,
			type: "say",
			say: "condense_context",
			contextCondense: { cost: 0.04, prevContextTokens: 100, newContextTokens: 50, summary: "Reduced." },
			compactionUsageReceipts: receipts,
		})

		it("includes native and local tokens once without adding cache or reasoning subsets twice", () => {
			const result = consolidateTokenUsage([
				{ ts: 1, type: "say", say: "api_req_started", text: '{"tokensIn":100,"tokensOut":10,"cost":0.1}' },
				anchor([native, local]),
			])
			expect(result).toEqual({
				totalTokensIn: 208,
				totalTokensOut: 28,
				totalCacheReads: 35,
				totalCacheWrites: 3,
				totalCost: 0.14,
				contextTokens: 50,
			})
		})

		it("deduplicates attempts across anchors, repeated entries and JSON reload", () => {
			const messages = [
				anchor([native, native, local]),
				anchor([structuredClone(local), structuredClone(native)]),
			]
			const reloaded = JSON.parse(JSON.stringify(messages)) as AlphaMessage[]
			for (const history of [messages, reloaded, reloaded]) {
				expect(consolidateTokenUsage(history)).toEqual({
					totalTokensIn: 108,
					totalTokensOut: 18,
					totalCacheReads: 35,
					totalCacheWrites: 3,
					totalCost: 0.08,
					contextTokens: 50,
				})
			}
		})

		it("keeps paid usage from partial and failed anchors without adding receipt monetary evidence", () => {
			const messages: AlphaMessage[] = [
				{ ts: 1, type: "say", say: "condense_context", partial: true, compactionUsageReceipts: [native] },
				{
					ts: 2,
					type: "say",
					say: "condense_context_error",
					contextCondenseErrorCost: 0.04,
					compactionUsageReceipts: [structuredClone(native), local],
				},
			]
			expect(consolidateTokenUsage(messages)).toEqual({
				totalTokensIn: 108,
				totalTokensOut: 18,
				totalCacheReads: 35,
				totalCacheWrites: 3,
				totalCost: 0.04,
				contextTokens: 0,
			})
		})

		it.each([
			{ inputTokens: -1 },
			{ inputTokens: NaN },
			{ outputTokens: Infinity },
			{ cacheReadTokens: 0.5 },
			{ reasoningTokens: -1 },
			{ inputIncludesCache: "true" },
			{ attemptId: "" },
			{ attemptId: "x".repeat(257) },
			{ totalCost: -1 },
			{ inputTokens: Number.MAX_SAFE_INTEGER + 1 },
			{ inputTokens: Number.MAX_SAFE_INTEGER, inputIncludesCache: false, cacheReadTokens: 1 },
		])("ignores malformed receipt %j without suppressing a later valid attempt", (invalid) => {
			const malformed = { ...native, ...invalid }
			const message = anchor([malformed as CompactionUsageReceipt, native])
			expect(consolidateTokenUsage([message])).toMatchObject({
				totalTokensIn: 80,
				totalTokensOut: 12,
				totalCacheReads: 30,
				totalCost: 0.04,
			})
		})

		it("retains the first valid finalized attempt rather than amplifying conflicting replay", () => {
			expect(consolidateTokenUsage([anchor([native, { ...native, inputTokens: 800 }])])).toMatchObject({
				totalTokensIn: 80,
				totalTokensOut: 12,
			})
		})

		it("does not corrupt accumulated counters when valid individual receipts exceed the total range", () => {
			const first = { ...native, inputTokens: Number.MAX_SAFE_INTEGER }
			expect(consolidateTokenUsage([anchor([first, local])])).toMatchObject({
				totalTokensIn: Number.MAX_SAFE_INTEGER,
				totalTokensOut: 12,
				totalCacheReads: 30,
				totalCacheWrites: 0,
			})
		})

		it("ignores an invalid over-limit receipt array without changing legacy cost or context", () => {
			const message = anchor(
				Array.from({ length: 65 }, (_, index) => ({ ...native, attemptId: `attempt-${index}` })),
			)
			expect(consolidateTokenUsage([message])).toEqual({
				totalTokensIn: 0,
				totalTokensOut: 0,
				totalCacheReads: undefined,
				totalCacheWrites: undefined,
				totalCost: 0.04,
				contextTokens: 50,
			})
		})
	})

	it("reuses completed payload parsing through tail updates without changing totals or context ordering", () => {
		const first: AlphaMessage = {
			ts: 1,
			type: "say",
			say: "api_req_started",
			text: '{\r\n"tokensIn":10,"tokensOut":2,"cost":1\r\n}',
		}
		const second: AlphaMessage = { ...first, ts: 2, text: JSON.stringify({ tokensIn: 20, tokensOut: 3, cost: 2 }) }
		const parse = vi.spyOn(JSON, "parse")
		try {
			const expected = consolidateTokenUsage([first, second])
			parse.mockClear()
			for (let frame = 0; frame < 20; frame++) {
				expect(
					consolidateTokenUsage([
						first,
						second,
						{ ts: 3, type: "say", say: "text", text: `tail ${frame}`, partial: true },
					]),
				).toEqual(expected)
			}
			expect(parse.mock.calls).toHaveLength(0)
			expect(consolidateTokenUsage([second, first])).toMatchObject({ totalTokensIn: 30, contextTokens: 12 })
			first.text = JSON.stringify({ tokensIn: 30, tokensOut: 4, cost: 3 })
			expect(consolidateTokenUsage([first, second])).toMatchObject({ totalTokensIn: 50, totalCost: 5 })
			expect(parse).toHaveBeenCalledWith(first.text)
			const reloaded = JSON.parse(JSON.stringify([first, second])) as AlphaMessage[]
			parse.mockClear()
			expect(consolidateTokenUsage(reloaded)).toEqual(consolidateTokenUsage([first, second]))
			expect(parse.mock.calls).toHaveLength(2)
			parse.mockClear()
			second.partial = true
			consolidateTokenUsage([first, second])
			consolidateTokenUsage([first, second])
			expect(parse.mock.calls.filter(([text]) => text === second.text)).toHaveLength(4)
		} finally {
			parse.mockRestore()
		}
	})

	it.each([false, true])(
		"keeps completed consolidation payload work bounded while the tail streams (legacy=%s)",
		(legacy) => {
			const messages: AlphaMessage[] = []
			for (let index = 0; index < 100; index++) {
				const ts = index * 10
				messages.push(
					{
						ts,
						type: "say",
						say: "api_req_started",
						text: JSON.stringify({ tokensIn: 10, tokensOut: 2, cost: 1 }),
					},
					{ ts: ts + 1, type: "ask", ask: "use_mcp_server", text: '{"server":"fixture"}', isAnswered: true },
					{ ts: ts + 2, type: "say", say: "mcp_server_response", text: "result\r\ncontent" },
				)
				if (legacy) messages.push({ ts: ts + 3, type: "say", say: "api_req_finished", text: '{"cost":2}' })
			}
			const project = (history: AlphaMessage[]) =>
				consolidateTokenUsage(consolidateApiRequests(consolidateCommands(history)))
			const expected = project(messages)
			expect(expected).toMatchObject({
				totalTokensIn: 1_000,
				totalTokensOut: 200,
				totalCost: legacy ? 200 : 100,
				contextTokens: 12,
			})
			const parse = vi.spyOn(JSON, "parse")
			try {
				for (let frame = 0; frame < 60; frame++) {
					expect(
						project([
							...messages,
							{ ts: 2000, type: "say", say: "text", text: `tail ${frame}`, partial: true },
						]),
					).toEqual(expected)
				}
				expect(parse.mock.calls).toHaveLength(0)
			} finally {
				parse.mockRestore()
			}
		},
	)

	it("counts synopsis usage without changing the agent context window size", () => {
		const result = consolidateTokenUsage([
			{ ts: 1, type: "say", say: "api_req_started", text: JSON.stringify({ tokensIn: 1000, tokensOut: 100 }) },
			{
				ts: 2,
				type: "say",
				say: "reasoning",
				text: "Original reasoning",
				reasoningSummary: "A synopsis.",
				reasoningSummaryUsage: { tokensIn: 20, tokensOut: 10, cacheWrites: 0, cacheReads: 5, cost: 0.002 },
			},
		])
		expect(result).toMatchObject({
			totalTokensIn: 1020,
			totalTokensOut: 110,
			totalCacheReads: 5,
			totalCost: 0.002,
			contextTokens: 1100,
		})
	})
	// Helper function to create a basic api_req_started message
	const createApiReqMessage = (
		ts: number,
		data: {
			tokensIn?: number
			tokensOut?: number
			cacheWrites?: number
			cacheReads?: number
			cost?: number
		},
	): AlphaMessage => ({
		ts,
		type: "say",
		say: "api_req_started",
		text: JSON.stringify(data),
	})

	describe("basic token accumulation", () => {
		it("should accumulate tokens from a single message", () => {
			const messages: AlphaMessage[] = [createApiReqMessage(1000, { tokensIn: 100, tokensOut: 50, cost: 0.01 })]

			const result = consolidateTokenUsage(messages)

			expect(result.totalTokensIn).toBe(100)
			expect(result.totalTokensOut).toBe(50)
			expect(result.totalCost).toBe(0.01)
		})

		it("should accumulate tokens from multiple messages", () => {
			const messages: AlphaMessage[] = [
				createApiReqMessage(1000, { tokensIn: 100, tokensOut: 50, cost: 0.01 }),
				createApiReqMessage(1001, { tokensIn: 200, tokensOut: 100, cost: 0.02 }),
			]

			const result = consolidateTokenUsage(messages)

			expect(result.totalTokensIn).toBe(300)
			expect(result.totalTokensOut).toBe(150)
			expect(result.totalCost).toBeCloseTo(0.03)
		})

		it("should handle cache writes and reads", () => {
			const messages: AlphaMessage[] = [
				createApiReqMessage(1000, { tokensIn: 100, tokensOut: 50, cacheWrites: 500, cacheReads: 200 }),
			]

			const result = consolidateTokenUsage(messages)

			expect(result.totalCacheWrites).toBe(500)
			expect(result.totalCacheReads).toBe(200)
		})

		it("should handle empty messages array", () => {
			const result = consolidateTokenUsage([])

			expect(result.totalTokensIn).toBe(0)
			expect(result.totalTokensOut).toBe(0)
			expect(result.totalCost).toBe(0)
			expect(result.contextTokens).toBe(0)
		})
	})

	describe("context tokens calculation", () => {
		it("should calculate context tokens from the last API request", () => {
			const messages: AlphaMessage[] = [
				createApiReqMessage(1000, { tokensIn: 100, tokensOut: 50 }),
				createApiReqMessage(1001, { tokensIn: 200, tokensOut: 100 }),
			]

			const result = consolidateTokenUsage(messages)

			// Context tokens = tokensIn + tokensOut from last message
			expect(result.contextTokens).toBe(300) // 200 + 100
		})

		it("should handle condense_context messages for context tokens", () => {
			const messages: AlphaMessage[] = [
				createApiReqMessage(1000, { tokensIn: 100, tokensOut: 50 }),
				{
					ts: 1001,
					type: "say",
					say: "condense_context",
					contextCondense: { newContextTokens: 5000, cost: 0.05 },
				} as AlphaMessage,
			]

			const result = consolidateTokenUsage(messages)

			expect(result.contextTokens).toBe(5000)
			expect(result.totalCost).toBeCloseTo(0.05)
		})

		it.each([0, 300])("restores the latest completed truncation baseline of %s tokens", (newContextTokens) => {
			const messages: AlphaMessage[] = [
				createApiReqMessage(1000, { tokensIn: 1900, tokensOut: 0, cost: 0.01 }),
				{
					ts: 1001,
					type: "say",
					say: "sliding_window_truncation",
					contextTruncation: {
						truncationId: "saved-truncation",
						messagesRemoved: 6,
						prevContextTokens: 1900,
						newContextTokens,
					},
				},
				createApiReqMessage(1002, {}),
			]

			expect(consolidateTokenUsage(JSON.parse(JSON.stringify(messages)))).toMatchObject({
				contextTokens: newContextTokens,
				totalTokensIn: 1900,
				totalTokensOut: 0,
				totalCost: 0.01,
			})
			expect(
				consolidateTokenUsage([...messages, createApiReqMessage(1003, { tokensIn: 400, tokensOut: 50 })])
					.contextTokens,
			).toBe(450)
		})

		it.each([
			{ newContextTokens: 300, partial: true },
			{ newContextTokens: NaN, partial: false },
			{ newContextTokens: Infinity, partial: false },
			{ newContextTokens: -1, partial: false },
		])("ignores an incomplete or invalid truncation baseline: %j", ({ newContextTokens, partial }) => {
			expect(
				consolidateTokenUsage([
					createApiReqMessage(1000, { tokensIn: 100, tokensOut: 50 }),
					{
						ts: 1001,
						type: "say",
						say: "sliding_window_truncation",
						partial,
						contextTruncation: {
							truncationId: "pending-truncation",
							messagesRemoved: 2,
							prevContextTokens: 150,
							newContextTokens,
						},
					},
				]).contextTokens,
			).toBe(150)
		})
	})

	describe("invalid data handling", () => {
		it.each([NaN, Infinity, -1, "0.1", undefined])("ignores invalid summary costs %s field by field", (cost) => {
			const messages = [
				createApiReqMessage(1, { tokensIn: 20, tokensOut: 3, cost: 2 }),
				{
					ts: 2,
					type: "say",
					say: "reasoning",
					reasoningSummaryUsage: { tokensIn: 4, tokensOut: -1, cacheWrites: 0, cacheReads: 0.5, cost },
				},
				{ ts: 3, type: "say", say: "condense_context", contextCondense: { cost, newContextTokens: Infinity } },
				{ ts: 4, type: "say", say: "condense_context_error", contextCondenseErrorCost: cost },
			] as AlphaMessage[]
			expect(consolidateTokenUsage(messages)).toEqual({
				totalTokensIn: 24,
				totalTokensOut: 3,
				totalCacheReads: undefined,
				totalCacheWrites: 0,
				totalCost: 2,
				contextTokens: 23,
			})
		})

		it("keeps aggregate counters representable when individual fields overflow their totals", () => {
			const max = Number.MAX_SAFE_INTEGER
			const result = consolidateTokenUsage([
				createApiReqMessage(1, { tokensIn: max, cacheWrites: max, cost: Number.MAX_VALUE }),
				{
					ts: 2,
					type: "say",
					say: "reasoning",
					reasoningSummaryUsage: {
						tokensIn: 1,
						tokensOut: 4,
						cacheWrites: 1,
						cacheReads: 3,
						cost: Number.MAX_VALUE,
					},
				},
				createApiReqMessage(3, { tokensIn: max, tokensOut: 1, cacheReads: max }),
			])
			expect(result).toEqual({
				totalTokensIn: max,
				totalTokensOut: 5,
				totalCacheWrites: max,
				totalCacheReads: 3,
				totalCost: Number.MAX_VALUE,
				contextTokens: max,
			})
		})

		it.each([true, false])("keeps valid usage fields in a malformed request (partial=%s)", (partial) => {
			const message: AlphaMessage = {
				ts: 1,
				type: "say",
				say: "api_req_started",
				partial,
				text: '{"tokensIn":"100","tokensOut":5,"cacheReads":0,"cacheWrites":-2,"cost":0.125}',
			}
			expect(consolidateTokenUsage([message])).toEqual({
				totalTokensIn: 0,
				totalTokensOut: 5,
				totalCacheReads: 0,
				totalCacheWrites: undefined,
				totalCost: 0.125,
				contextTokens: 5,
			})
		})

		it("retains the previous context and cost when a later request contains invalid numbers", () => {
			const first = createApiReqMessage(1, { tokensIn: 20, tokensOut: 3, cost: 0.25 })
			const later = { ...first, ts: 2, text: '{"tokensIn":1e400,"tokensOut":-3,"cacheWrites":0,"cost":1e400}' }
			expect(consolidateTokenUsage([first, later])).toEqual({
				totalTokensIn: 20,
				totalTokensOut: 3,
				totalCacheReads: undefined,
				totalCacheWrites: 0,
				totalCost: 0.25,
				contextTokens: 23,
			})
		})

		it("should handle messages with invalid JSON", () => {
			const messages: AlphaMessage[] = [{ ts: 1000, type: "say", say: "api_req_started", text: "invalid json" }]

			// Should not throw
			const result = consolidateTokenUsage(messages)
			expect(result.totalTokensIn).toBe(0)
		})

		it("should skip non-api_req_started messages", () => {
			const messages: AlphaMessage[] = [
				{ ts: 1000, type: "say", say: "text", text: "hello" },
				createApiReqMessage(1001, { tokensIn: 100, tokensOut: 50 }),
			]

			const result = consolidateTokenUsage(messages)

			expect(result.totalTokensIn).toBe(100)
			expect(result.totalTokensOut).toBe(50)
		})

		it("should handle missing token values", () => {
			const messages: AlphaMessage[] = [createApiReqMessage(1000, { cost: 0.01 })]

			const result = consolidateTokenUsage(messages)

			expect(result.totalTokensIn).toBe(0)
			expect(result.totalTokensOut).toBe(0)
			expect(result.totalCost).toBe(0.01)
		})
	})
})

describe("hasTokenUsageChanged", () => {
	it("should return true when snapshot is undefined", () => {
		const current = {
			totalTokensIn: 100,
			totalTokensOut: 50,
			totalCost: 0.01,
			contextTokens: 150,
		}

		expect(hasTokenUsageChanged(current, undefined)).toBe(true)
	})

	it("should return false when values are the same", () => {
		const current = {
			totalTokensIn: 100,
			totalTokensOut: 50,
			totalCost: 0.01,
			contextTokens: 150,
		}
		const snapshot = { ...current }

		expect(hasTokenUsageChanged(current, snapshot)).toBe(false)
	})

	it("should return true when totalTokensIn changes", () => {
		const current = {
			totalTokensIn: 200,
			totalTokensOut: 50,
			totalCost: 0.01,
			contextTokens: 150,
		}
		const snapshot = {
			totalTokensIn: 100,
			totalTokensOut: 50,
			totalCost: 0.01,
			contextTokens: 150,
		}

		expect(hasTokenUsageChanged(current, snapshot)).toBe(true)
	})

	it("should return true when totalCost changes", () => {
		const current = {
			totalTokensIn: 100,
			totalTokensOut: 50,
			totalCost: 0.02,
			contextTokens: 150,
		}
		const snapshot = {
			totalTokensIn: 100,
			totalTokensOut: 50,
			totalCost: 0.01,
			contextTokens: 150,
		}

		expect(hasTokenUsageChanged(current, snapshot)).toBe(true)
	})
})

describe("hasToolUsageChanged", () => {
	it("should return true when snapshot is undefined", () => {
		const current = {
			read_file: { attempts: 1, failures: 0 },
		}

		expect(hasToolUsageChanged(current, undefined)).toBe(true)
	})

	it("should return false when values are the same", () => {
		const current = {
			read_file: { attempts: 1, failures: 0 },
		}
		const snapshot = {
			read_file: { attempts: 1, failures: 0 },
		}

		expect(hasToolUsageChanged(current, snapshot)).toBe(false)
	})

	it("should return true when a tool is added", () => {
		const current = {
			read_file: { attempts: 1, failures: 0 },
			write_to_file: { attempts: 1, failures: 0 },
		}
		const snapshot = {
			read_file: { attempts: 1, failures: 0 },
		}

		expect(hasToolUsageChanged(current, snapshot)).toBe(true)
	})

	it("should return true when attempts change", () => {
		const current = {
			read_file: { attempts: 2, failures: 0 },
		}
		const snapshot = {
			read_file: { attempts: 1, failures: 0 },
		}

		expect(hasToolUsageChanged(current, snapshot)).toBe(true)
	})

	it("should return true when failures change", () => {
		const current = {
			read_file: { attempts: 1, failures: 1 },
		}
		const snapshot = {
			read_file: { attempts: 1, failures: 0 },
		}

		expect(hasToolUsageChanged(current, snapshot)).toBe(true)
	})
})
