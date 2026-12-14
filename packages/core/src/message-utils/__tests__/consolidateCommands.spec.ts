// pnpm exec vitest run packages/core/src/message-utils/__tests__/consolidateCommands.spec.ts

import type { AlphaMessage } from "@alpha-code/types"

import { consolidateCommands, COMMAND_OUTPUT_STRING } from "../consolidateCommands.js"

describe("consolidateCommands", () => {
	it("replays full MCP responses only into the same call even when approvals and responses interleave", () => {
		const messages: AlphaMessage[] = [
			{ ts: 1, type: "ask", ask: "use_mcp_server", toolCallId: "one", text: "{}" },
			{ ts: 2, type: "ask", ask: "use_mcp_server", toolCallId: "two", text: "{}" },
			{ ts: 3, type: "say", say: "mcp_server_response", toolCallId: "one", text: "x".repeat(120_000) },
			{ ts: 4, type: "say", say: "mcp_server_response", toolCallId: "two", text: "Second response" },
		]
		const output = consolidateCommands(JSON.parse(JSON.stringify(messages)))
		expect(output).toHaveLength(2)
		expect(JSON.parse(output[0]!.text!).response).toBe("x".repeat(120_000))
		expect(JSON.parse(output[1]!.text!).response).toBe("Second response")
	})

	it("never assigns an identified orphan response to legacy positional approvals", () => {
		const messages: AlphaMessage[] = [
			{ ts: 1, type: "ask", ask: "use_mcp_server", text: "{}" },
			{ ts: 2, type: "say", say: "mcp_server_response", toolCallId: "another-call", text: "Wrong response" },
			{ ts: 3, type: "say", say: "mcp_server_response", text: "Legacy response" },
		]
		const output = consolidateCommands(messages)
		expect(output).toHaveLength(1)
		expect(JSON.parse(output[0]!.text!).response).toBe("Legacy response")
	})

	it.each([true, false])("keeps reused MCP IDs separate across request occurrences (attributed=%s)", (attributed) => {
		const first = attributed ? { runId: "run", turnId: "first" } : undefined
		const second = attributed ? { runId: "run", turnId: "second" } : undefined
		const ask: AlphaMessage = {
			ts: 1,
			type: "ask",
			ask: "use_mcp_server",
			toolCallId: "id",
			text: "{}",
			turn: first,
		}
		const reply: AlphaMessage = {
			ts: 2,
			type: "say",
			say: "mcp_server_response",
			toolCallId: "id",
			text: "first",
			turn: first,
		}
		const pending = [{ ...reply, ts: 0, text: "orphan" }, ask, reply, { ...ask, ts: 3, turn: second }]
		const projected = consolidateCommands(pending)
		expect(projected.map(({ text }) => text)).toEqual(['{"response":"first"}', "{}"])
		const completed = [
			...pending,
			{ ...reply, ts: 4, text: "second", turn: second },
			{ ...reply, ts: 5, text: "tail", turn: second },
		]
		const result = consolidateCommands(completed)
		expect(result[0]).toBe(projected[0])
		expect(result.map(({ text }) => JSON.parse(text!).response)).toEqual(["first", "second\ntail"])
		expect(consolidateCommands(JSON.parse(JSON.stringify(completed)))).toEqual(JSON.parse(JSON.stringify(result)))
	})

	it("routes late MCP replies to the matching turn without publishing them under a reused ID", () => {
		const first = { runId: "run", turnId: "first" }
		const second = { runId: "run", turnId: "second" }
		const messages: AlphaMessage[] = [
			{ ts: 1, type: "ask", ask: "use_mcp_server", toolCallId: "id", text: "{}", turn: first },
			{ ts: 2, type: "ask", ask: "use_mcp_server", toolCallId: "id", text: "{}", turn: second },
			{ ts: 3, type: "say", say: "mcp_server_response", toolCallId: "id", text: "second", turn: second },
			{ ts: 4, type: "say", say: "mcp_server_response", toolCallId: "id", text: "first", turn: first },
		]
		expect(consolidateCommands(messages).map(({ text }) => JSON.parse(text!).response)).toEqual(["first", "second"])
	})

	it.each(["command", "use_mcp_server"] as const)(
		"reuses completed %s projections and invalidates mutable source fields and output changes",
		(ask) => {
			const request: AlphaMessage = {
				ts: 1000,
				type: "ask",
				ask,
				text: ask === "command" ? "git status" : JSON.stringify({ server: "fixture", tool: "read" }),
				isAnswered: true,
			}
			const output: AlphaMessage = {
				ts: 1001,
				type: "say",
				say: ask === "command" ? "command_output" : "mcp_server_response",
				text: "first\r\nsecond",
			}
			const messages = [request, output]
			const first = consolidateCommands(messages)[0]!
			expect(consolidateCommands([...messages, { ts: 1002, type: "say", say: "text", text: "tail" }])[0]).toBe(
				first,
			)

			request.isAnswered = false
			const pending = consolidateCommands(messages)[0]!
			expect(pending).not.toBe(first)
			expect(pending.isAnswered).toBe(false)
			delete request.isAnswered
			expect(consolidateCommands(messages)[0]).not.toHaveProperty("isAnswered")
			request.text = ask === "command" ? "git diff" : JSON.stringify({ server: "fixture", tool: "changed" })
			output.text = "edited\r\noutput"
			const edited = consolidateCommands(messages)[0]!
			expect(edited.text).toContain(ask === "command" ? "git diff" : "changed")
			expect(ask === "command" ? edited.text : JSON.parse(edited.text!).response).toContain("edited\r\noutput")
			expect(consolidateCommands([request])[0]!.text).toBe(request.text)
			expect(consolidateCommands(messages)[0]!.text).toBe(edited.text)
			const reloaded = JSON.parse(JSON.stringify(messages)) as AlphaMessage[]
			expect(consolidateCommands(reloaded)).toEqual(consolidateCommands(messages))
			expect(consolidateCommands(reloaded)[0]).not.toBe(edited)
			const exposed = consolidateCommands(messages)[0]!
			exposed.text = "caller edit"
			exposed.isAnswered = true
			expect(consolidateCommands(messages)[0]!.text).toBe(edited.text)
			expect(consolidateCommands(messages)[0]).not.toHaveProperty("isAnswered")
		},
	)

	it("invalidates reordered outputs and never reuses partial projections", () => {
		const request: AlphaMessage = { ts: 1000, type: "ask", ask: "command", text: "inspect" }
		const first: AlphaMessage = { ts: 1001, type: "say", say: "command_output", text: "first" }
		const second: AlphaMessage = { ts: 1002, type: "say", say: "command_output", text: "second" }
		const completed = consolidateCommands([request, first, second])[0]!
		const reordered = consolidateCommands([request, second, first])[0]!
		expect(reordered).not.toBe(completed)
		expect(reordered.text).toBe(`inspect\n${COMMAND_OUTPUT_STRING}second\nfirst`)
		first.partial = true
		expect(consolidateCommands([request, first])[0]).not.toBe(consolidateCommands([request, first])[0])
		first.partial = false
		request.partial = true
		expect(consolidateCommands([request, first])[0]).not.toBe(consolidateCommands([request, first])[0])
	})

	it("projects a replacement undefined field from the command source", () => {
		const command: AlphaMessage = { ts: 1, type: "ask", ask: "command", text: "pwd", images: undefined }
		consolidateCommands([command])
		delete command.images
		command.isAnswered = undefined
		const [projected] = consolidateCommands([command])
		expect(projected).toHaveProperty("isAnswered", undefined)
		expect(projected).not.toHaveProperty("images")
	})

	it("associates batched outputs with their own approvals across other commands and reload", () => {
		const messages: AlphaMessage[] = [
			{ type: "ask", ask: "command", text: "git status", ts: 1000 },
			{ type: "ask", ask: "command", text: "rg needle src", ts: 1001 },
			{ type: "say", say: "command_output", text: "matches", ts: 1002, commandExecutionId: "1001" },
			{ type: "say", say: "command_output", text: "clean", ts: 1003, commandExecutionId: "1000" },
			{ type: "ask", ask: "command", text: "legacy", ts: 1004 },
			{ type: "say", say: "command_output", text: "legacy output", ts: 1005 },
		]
		const reloaded: AlphaMessage[] = JSON.parse(JSON.stringify(messages))
		expect(consolidateCommands(reloaded).map(({ text }) => text)).toEqual([
			`git status\n${COMMAND_OUTPUT_STRING}clean`,
			`rg needle src\n${COMMAND_OUTPUT_STRING}matches`,
			`legacy\n${COMMAND_OUTPUT_STRING}legacy output`,
		])
		expect(messages[0]!.text).toBe("git status")
	})

	it("preserves distinct source rows when command and MCP approvals share a saved timestamp", () => {
		const text: AlphaMessage = { ts: 1, type: "say", say: "text", text: "saved response" }
		const command: AlphaMessage = { ts: 1, type: "ask", ask: "command", text: "pwd" }
		const mcp: AlphaMessage = { ts: 1, type: "ask", ask: "use_mcp_server", text: "{}", toolCallId: "mcp" }
		for (const commandExecutionId of ["1", undefined]) {
			const messages: AlphaMessage[] = [
				text,
				command,
				mcp,
				{ ts: 2, type: "say", say: "command_output", text: "repo", commandExecutionId },
				{ ts: 3, type: "say", say: "mcp_server_response", text: "result", toolCallId: "mcp" },
			]
			expect(consolidateCommands(messages)).toEqual([
				text,
				{ ...command, text: `pwd\n${COMMAND_OUTPUT_STRING}repo` },
				{ ...mcp, text: '{"response":"result"}' },
			])
		}
	})
	describe("command sequences", () => {
		it("should consolidate command and command_output messages", () => {
			const messages: AlphaMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "ask", ask: "command_output", text: "file1.txt", ts: 1001 },
				{ type: "ask", ask: "command_output", text: "file2.txt", ts: 1002 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]!.ask).toBe("command")
			expect(result[0]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}file1.txt\nfile2.txt`)
		})

		it("should handle multiple command sequences", () => {
			const messages: AlphaMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "ask", ask: "command_output", text: "output1", ts: 1001 },
				{ type: "ask", ask: "command", text: "pwd", ts: 1002 },
				{ type: "ask", ask: "command_output", text: "output2", ts: 1003 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(2)
			expect(result[0]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}output1`)
			expect(result[1]!.text).toBe(`pwd\n${COMMAND_OUTPUT_STRING}output2`)
		})

		it("should handle command without output", () => {
			const messages: AlphaMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "say", say: "text", text: "some text", ts: 1001 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(2)
			expect(result[0]!.ask).toBe("command")
			expect(result[0]!.text).toBe("ls")
			expect(result[1]!.say).toBe("text")
		})

		it("should handle duplicate outputs (ask and say with same text)", () => {
			const messages: AlphaMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "ask", ask: "command_output", text: "same output", ts: 1001 },
				{ type: "say", say: "command_output", text: "same output", ts: 1002 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}same output`)
		})
	})

	describe("MCP server sequences", () => {
		it.each(["null", "false", "42", '"request"', "[]"])(
			"preserves responses when an old request contains non-object JSON %s",
			(text) => {
				const messages: AlphaMessage[] = [
					{ type: "ask", ask: "use_mcp_server", text, ts: 1000 },
					{ type: "say", say: "mcp_server_response", text: "response data", ts: 1001 },
				]

				const result = consolidateCommands(messages)

				expect(result).toHaveLength(1)
				expect(JSON.parse(result[0]!.text!)).toEqual({ response: "response data" })
				expect(messages[0]!.text).toBe(text)
			},
		)

		it("should consolidate use_mcp_server and mcp_server_response messages", () => {
			const messages: AlphaMessage[] = [
				{
					type: "ask",
					ask: "use_mcp_server",
					text: JSON.stringify({ server: "test", tool: "myTool" }),
					ts: 1000,
				},
				{ type: "say", say: "mcp_server_response", text: "response data", ts: 1001 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]!.ask).toBe("use_mcp_server")
			const parsed = JSON.parse(result[0]!.text || "{}")
			expect(parsed.server).toBe("test")
			expect(parsed.response).toBe("response data")
		})

		it("should handle MCP request without response", () => {
			const messages: AlphaMessage[] = [
				{
					type: "ask",
					ask: "use_mcp_server",
					text: JSON.stringify({ server: "test" }),
					ts: 1000,
				},
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]!.ask).toBe("use_mcp_server")
		})

		it("should handle multiple MCP responses", () => {
			const messages: AlphaMessage[] = [
				{
					type: "ask",
					ask: "use_mcp_server",
					text: JSON.stringify({ server: "test" }),
					ts: 1000,
				},
				{ type: "say", say: "mcp_server_response", text: "response1", ts: 1001 },
				{ type: "say", say: "mcp_server_response", text: "response2", ts: 1002 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			const parsed = JSON.parse(result[0]!.text || "{}")
			expect(parsed.response).toBe("response1\nresponse2")
		})
	})

	describe("mixed messages", () => {
		it("preserves an MCP response interleaved with legacy command output", () => {
			const messages: AlphaMessage[] = [
				{ type: "ask", ask: "command", text: "git status", ts: 1000 },
				{
					type: "ask",
					ask: "use_mcp_server",
					text: JSON.stringify({ server: "test", tool: "read" }),
					ts: 1001,
				},
				{ type: "say", say: "mcp_server_response", text: "MCP result", ts: 1002 },
				{ type: "say", say: "command_output", text: "clean", ts: 1003 },
			]

			const result = consolidateCommands(messages)

			expect(result).toHaveLength(2)
			expect(result[0]!.text).toBe(`git status\n${COMMAND_OUTPUT_STRING}clean`)
			expect(JSON.parse(result[1]!.text!)).toEqual({ server: "test", tool: "read", response: "MCP result" })
		})

		it("should preserve non-command, non-MCP messages", () => {
			const messages: AlphaMessage[] = [
				{ type: "say", say: "text", text: "before", ts: 1000 },
				{ type: "ask", ask: "command", text: "ls", ts: 1001 },
				{ type: "ask", ask: "command_output", text: "output", ts: 1002 },
				{ type: "say", say: "text", text: "after", ts: 1003 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(3)
			expect(result[0]!.text).toBe("before")
			expect(result[1]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}output`)
			expect(result[2]!.text).toBe("after")
		})

		it("should handle empty array", () => {
			const result = consolidateCommands([])
			expect(result).toEqual([])
		})
	})
})
