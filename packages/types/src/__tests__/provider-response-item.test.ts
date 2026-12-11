import { snapshotProviderResponseItem } from "../provider-response-item.js"

const envelope = {
	protocol: "openai-responses",
	providerId: "openai-native",
	modelId: "gpt-6.1-sol",
	itemType: "message",
	id: "msg_source",
	status: "completed",
	content: [{ type: "output_text", length: 4, annotations: [], logprobs: [] }],
}

describe("bounded provider response item metadata", () => {
	it("snapshots only replay metadata without importing tool authority or private fields", () => {
		const source = {
			...structuredClone(envelope),
			name: "execute_command",
			arguments: "untrusted",
			encrypted_content: "private",
		}
		const copy = snapshotProviderResponseItem(source)
		expect(copy).toEqual(envelope)
		source.content[0]!.length = 99
		expect(copy?.protocol === "openai-responses" && copy.content?.[0]).toEqual({
			type: "output_text",
			length: 4,
			annotations: [],
			logprobs: [],
		})
	})

	it.each([
		{ ...envelope, protocol: "unknown" },
		{ ...envelope, id: "x".repeat(1_025) },
		{ ...envelope, content: [{ type: "output_text", length: -1 }] },
		{ ...envelope, content: [{ type: "output_text", length: 1, annotations: ["x".repeat(32_768)] }] },
		{ ...envelope, content: [{ type: "output_text", length: 1, annotations: [() => "invalid"] }] },
	])("ignores invalid optional metadata: %j", (value) => {
		expect(snapshotProviderResponseItem(value)).toBeUndefined()
	})

	it("retains bounded VS Code call identity without importing tool arguments", () => {
		const source = {
			protocol: "vscode-lm",
			providerId: "copilot",
			modelId: "model",
			modelVersion: "1",
			callId: "read/7",
		}
		expect(snapshotProviderResponseItem({ ...source, arguments: { path: "untrusted" } })).toEqual(source)
		expect(snapshotProviderResponseItem({ ...source, callId: "" })).toBeUndefined()
		expect(snapshotProviderResponseItem({ ...source, callId: "/".repeat(32_768) })).toBeUndefined()
	})

	it("rejects cyclic and deeply nested provider metadata", () => {
		const cyclic: unknown[] = []
		cyclic.push(cyclic)
		expect(
			snapshotProviderResponseItem({
				...envelope,
				content: [{ type: "output_text", length: 0, annotations: cyclic }],
			}),
		).toBeUndefined()
		const deep = Array.from({ length: 16 }).reduce<unknown>((value) => [value], "leaf")
		expect(
			snapshotProviderResponseItem({
				...envelope,
				content: [{ type: "output_text", length: 0, annotations: [deep] }],
			}),
		).toBeUndefined()
	})
})
