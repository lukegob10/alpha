import type { AlphaMessage } from "@alpha-code/types"

import { safeJsonParse } from "./safeJsonParse.js"
import { sameMessageFields } from "./sameMessageFields.js"

export const COMMAND_OUTPUT_STRING = "Output:"

const completedCommands = new WeakMap<
	AlphaMessage,
	{ source: AlphaMessage; outputText: string | undefined; message: AlphaMessage; projected: AlphaMessage }
>()

function projectCommand(
	source: AlphaMessage,
	outputText: string | undefined,
	create: () => AlphaMessage,
	hasPartialOutput = false,
): AlphaMessage {
	if (source.partial === true || hasPartialOutput) {
		completedCommands.delete(source)
		return create()
	}
	const cached = completedCommands.get(source)
	if (
		cached &&
		cached.outputText === outputText &&
		sameMessageFields(source, cached.source) &&
		sameMessageFields(cached.message, cached.projected)
	) {
		return cached.message
	}
	const message = create()
	// One projection per live source identity; legacy callers may mutate any copied source field.
	completedCommands.set(source, { source: { ...source }, outputText, message, projected: { ...message } })
	return message
}

/**
 * Consolidates sequences of command and command_output messages in an array of AlphaMessage objects.
 * Also consolidates sequences of use_mcp_server and mcp_server_response messages.
 *
 * This function processes an array of AlphaMessage objects, looking for sequences
 * where a 'command' message is followed by one or more 'command_output' messages,
 * or where a 'use_mcp_server' message is followed by one or more 'mcp_server_response' messages.
 * When such a sequence is found, it consolidates them into a single message, merging
 * their text contents.
 *
 * @param messages - An array of AlphaMessage objects to process.
 * @returns A new array of AlphaMessage objects with command and MCP sequences consolidated.
 *
 * @example
 * const messages: AlphaMessage[] = [
 *   { type: 'ask', ask: 'command', text: 'ls', ts: 1625097600000 },
 *   { type: 'ask', ask: 'command_output', text: 'file1.txt', ts: 1625097601000 },
 *   { type: 'ask', ask: 'command_output', text: 'file2.txt', ts: 1625097602000 }
 * ];
 * const result = consolidateCommands(messages);
 * // Result: [{ type: 'ask', ask: 'command', text: 'ls\nfile1.txt\nfile2.txt', ts: 1625097600000 }]
 */
export function consolidateCommands(messages: AlphaMessage[]): AlphaMessage[] {
	const consolidatedMessages = new Map<number, AlphaMessage>()
	const processedIndices = new Set<number>()
	const commandOutputs = new Map<string, Array<{ index: number; message: AlphaMessage }>>()
	const latestMcpRequest = new Map<string, number>()
	const mcpRequestsByTurn = new Map<string, number>()
	const mcpResponses = new Map<number, AlphaMessage[]>()
	let legacyMcpRequest: number | undefined
	for (const [index, message] of messages.entries()) {
		if (!message) continue
		if (message.type === "ask" && message.ask === "use_mcp_server") {
			// Providers can reuse a call ID. Each request starts a new occurrence in transcript order.
			const { toolCallId, turn } = message
			legacyMcpRequest = toolCallId ? undefined : index
			if (toolCallId) {
				latestMcpRequest.set(toolCallId, index)
				if (turn) mcpRequestsByTurn.set(JSON.stringify([turn.runId, turn.turnId, toolCallId]), index)
			}
		} else if (message.say === "mcp_server_response") {
			const { toolCallId, turn } = message
			let request = toolCallId ? latestMcpRequest.get(toolCallId) : legacyMcpRequest
			if (request !== undefined && toolCallId && turn && messages[request]?.turn) {
				request = mcpRequestsByTurn.get(JSON.stringify([turn.runId, turn.turnId, toolCallId]))
			}
			if (request === undefined) continue
			const responses = mcpResponses.get(request) ?? []
			responses.push(message)
			mcpResponses.set(request, responses)
		}
		if (message.commandExecutionId && (message.say === "command_output" || message.ask === "command_output")) {
			const outputs = commandOutputs.get(message.commandExecutionId) ?? []
			outputs.push({ index, message })
			commandOutputs.set(message.commandExecutionId, outputs)
		}
	}

	// Single pass through all messages
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]
		if (!msg) continue

		// Handle MCP server requests
		if (msg.type === "ask" && msg.ask === "use_mcp_server") {
			const responses = mcpResponses.get(i)
			const response = responses?.map((message) => message.text ?? "").join("\n")
			consolidatedMessages.set(
				i,
				projectCommand(
					msg,
					response,
					() => {
						if (response === undefined) return { ...msg }
						const parsed: unknown = safeJsonParse(msg.text)
						const request =
							parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
						return { ...msg, text: JSON.stringify({ ...request, response }) }
					},
					responses?.some((message) => message.partial === true),
				),
			)
		}
		// Handle command sequences
		else if (msg.type === "ask" && msg.ask === "command") {
			const outputs = commandOutputs.get(msg.ts.toString())
			if (outputs) {
				const text = `${msg.text || ""}\n${COMMAND_OUTPUT_STRING}${outputs.map(({ message }) => message.text || "").join("\n")}`
				consolidatedMessages.set(
					i,
					projectCommand(
						msg,
						text,
						() => ({ ...msg, text }),
						outputs.some(({ message }) => message.partial === true),
					),
				)
				for (const { index } of outputs) processedIndices.add(index)
				continue
			}
			let consolidatedText = msg.text || ""
			let hasPartialOutput = false
			let j = i + 1
			let previous: { type: "ask" | "say"; text: string } | undefined

			while (j < messages.length) {
				const currentMsg = messages[j]
				if (!currentMsg) {
					j++
					continue
				}
				const { type, ask, say, text = "" } = currentMsg

				if (type === "ask" && ask === "command") {
					break // Stop if we encounter the next command.
				}

				if ((ask === "command_output" || say === "command_output") && !currentMsg.commandExecutionId) {
					hasPartialOutput ||= currentMsg.partial === true
					if (!previous) {
						consolidatedText += `\n${COMMAND_OUTPUT_STRING}`
					}

					const isDuplicate = previous && previous.type !== type && previous.text === text

					if (text.length > 0 && !isDuplicate) {
						// Add a newline before adding the text if there's already content
						if (
							previous &&
							consolidatedText.length >
								consolidatedText.indexOf(COMMAND_OUTPUT_STRING) + COMMAND_OUTPUT_STRING.length
						) {
							consolidatedText += "\n"
						}
						consolidatedText += text
					}

					previous = { type, text }
					processedIndices.add(j)
				}

				j++
			}

			consolidatedMessages.set(
				i,
				projectCommand(msg, consolidatedText, () => ({ ...msg, text: consolidatedText }), hasPartialOutput),
			)
		}
	}

	// Build final result: filter out processed messages and use consolidated versions
	const result: AlphaMessage[] = []
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]
		if (!msg) continue

		// Skip messages that were processed as outputs/responses
		if (processedIndices.has(i)) {
			continue
		}

		// Skip command_output and mcp_server_response messages
		if (msg.ask === "command_output" || msg.say === "command_output" || msg.say === "mcp_server_response") {
			continue
		}

		// Use consolidated version if available
		const consolidatedMsg = consolidatedMessages.get(i)
		if (consolidatedMsg) {
			result.push(consolidatedMsg)
		} else {
			result.push(msg)
		}
	}

	return result
}
