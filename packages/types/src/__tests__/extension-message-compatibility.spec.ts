import { describe, expect, test } from "vitest"

import { normalizeExtensionMessageTranscript } from "../extension-message-compatibility.js"
import type { AlphaMessage } from "../message.js"
import type { ExtensionMessage } from "../vscode-extension-host.js"

const prompt: AlphaMessage = { ts: 1, type: "say", say: "user_feedback", text: "Please fix the failing test" }

describe("extension transcript wire compatibility", () => {
	test("keeps canonical publications and message identities unchanged", () => {
		const created: ExtensionMessage = {
			type: "messageCreated",
			alphaMessage: prompt,
			alphaMessagesSeq: 1,
			previousTranscriptRevision: 2,
		}
		const state: ExtensionMessage = {
			type: "state",
			state: { alphaMessages: [prompt], alphaMessagesSeq: 1, alphaMessagesRevision: 3 },
		}
		expect(normalizeExtensionMessageTranscript(created)).toBe(created)
		expect(normalizeExtensionMessageTranscript(state)).toBe(state)
	})

	test("rejects a transcript revision when the publication carries no rows", () => {
		expect(normalizeExtensionMessageTranscript({ type: "state", state: { alphaMessagesRevision: 3 } })).toBeUndefined()
	})

	test("requires a scoped, sequenced, read-only preview without an authoritative revision", () => {
		const preview = {
			currentTaskId: "selected",
			currentView: { type: "task", taskId: "selected" } as const,
			alphaMessages: [prompt],
			alphaMessagesSeq: 2,
			taskStateSeq: 3,
			alphaMessagesPreview: true as const,
		}
		const message: ExtensionMessage = { type: "state", state: preview }
		expect(normalizeExtensionMessageTranscript(message)).toBe(message)
		const withdrawal: ExtensionMessage = {
			type: "state",
			state: { ...preview, alphaMessagesPreview: false, alphaMessages: [] },
		}
		expect(normalizeExtensionMessageTranscript(withdrawal)).toBe(withdrawal)
		for (const patch of [
			{ currentTaskId: "other" },
			{ taskStateSeq: undefined },
			{ alphaMessagesSeq: undefined },
			{ alphaMessagesRevision: 4 },
			{ alphaMessages: [] },
			{ alphaMessagesPreview: false },
			{ alphaMessages: [{ ts: 2, type: "ask", ask: "tool", text: "approve" }] },
			{ alphaMessages: [{ ...prompt, checkpoint: { hash: "not a real checkpoint" } }] },
		]) {
			expect(
				normalizeExtensionMessageTranscript({
					type: "state",
					state: { ...preview, ...patch },
				} as ExtensionMessage),
			).toBeUndefined()
		}
	})

	test.each([undefined, null, {}, { id: "task", transcriptRevision: -1 }, { id: 1, transcriptRevision: 2 }])(
		"rejects malformed metadata-only publication %j",
		(liveTask) => {
			const wire = { type: "taskMetadataUpdated", liveTask } as ExtensionMessage
			expect(normalizeExtensionMessageTranscript(wire)).toBeUndefined()
		},
	)

	test("normalizes legacy fields without copying or losing transcript metadata", () => {
		const messages = [{ ...prompt, futureMetadata: { signature: "opaque" } }]
		const legacy = { type: "state" as const, state: { clineMessages: messages, clineMessagesSeq: 7 } }
		const normalized = normalizeExtensionMessageTranscript(legacy)
		expect(normalized?.state).toEqual({ alphaMessages: messages, alphaMessagesSeq: 7 })
		expect(normalized?.state?.alphaMessages).toBe(messages)
		expect(legacy.state).toEqual({ clineMessages: messages, clineMessagesSeq: 7 })
	})

	test("preserves legacy groups without an execution mode and their unknown metadata by identity", () => {
		const agent = {
			taskId: "child",
			nickname: "Ada",
			role: "explore" as const,
			objective: "Review the transcript",
			status: "running" as const,
			usage: { durationMs: 5 },
			futureField: "preserve",
		}
		const group = {
			groupId: "group",
			parentTaskId: "parent",
			status: "running" as const,
			createdAt: 1,
			agents: [agent],
			futureField: true,
		}
		const row: AlphaMessage = { ts: 2, type: "say", say: "subagent_group", subagentGroup: group }
		const rows = [prompt, row]
		const wire: ExtensionMessage = { type: "state", state: { alphaMessages: rows } }
		expect(normalizeExtensionMessageTranscript(wire)).toBe(wire)
		const legacy = normalizeExtensionMessageTranscript({ type: "state", state: { clineMessages: rows } })
		expect(legacy?.state?.alphaMessages).toBe(rows)
		const updated = normalizeExtensionMessageTranscript({ type: "messageUpdated", alphaMessage: row })
		expect(updated?.alphaMessage).toBe(row)
	})

	test.each(["alphaMessages", "clineMessages"] as const)("drops malformed group metadata from %s", (field) => {
		const row = { ts: 2, type: "say", say: "subagent_group", text: "Progress", futureField: true }
		const damaged = { ...row, subagentGroup: {} }
		const result = normalizeExtensionMessageTranscript({ type: "state", state: { [field]: [prompt, damaged] } })
		expect(result?.state?.alphaMessages).toEqual([prompt, row])
		expect(result?.state?.alphaMessages?.[0]).toBe(prompt)
		expect(damaged.subagentGroup).toEqual({})
	})

	test.each([
		["messageCreated", "alphaMessage"],
		["messageUpdated", "clineMessage"],
	] as const)("normalizes malformed agents and attachments in %s", (type, field) => {
		const row = { ts: 2, type: "say", say: "subagent_group", text: "Progress" }
		const damaged = { ...row, subagentGroup: { agents: [null] }, images: ["valid", null] }
		const result = normalizeExtensionMessageTranscript({ type, [field]: damaged })
		expect(result?.alphaMessage).toEqual({ ...row, images: ["valid"] })
		expect(damaged.subagentGroup.agents).toEqual([null])
	})

	test.each(["alphaMessages", "clineMessages"] as const)(
		"preserves chat text and legacy metadata when %s contains an invalid attachment",
		(field) => {
			const badAttachment = { ...prompt, ts: 2, images: "invalid", futureMetadata: { version: 42 } }
			const messages = [prompt, badAttachment]
			const wire = { type: "state", state: { [field]: messages } } as ExtensionMessage
			const normalized = normalizeExtensionMessageTranscript(wire)
			expect(normalized?.state?.alphaMessages).toEqual([
				prompt,
				{ ...prompt, ts: 2, futureMetadata: { version: 42 } },
			])
			expect(normalized?.state?.alphaMessages?.[0]).toBe(prompt)
			expect(badAttachment.images).toBe("invalid")
		},
	)

	test.each(["messageCreated", "messageUpdated"] as const)(
		"retains valid attachments from a malformed %s payload",
		(type) => {
			const images = [null, "image-one", { value: "not a URI" }, "image-two"]
			const wire = { type, alphaMessage: { ...prompt, images } } as ExtensionMessage
			expect(normalizeExtensionMessageTranscript(wire)?.alphaMessage).toEqual({
				...prompt,
				images: ["image-one", "image-two"],
			})
			expect(images).toHaveLength(4)
		},
	)

	test.each(["messageCreated", "messageUpdated"] as const)("normalizes a legacy %s publication", (type) => {
		const normalized = normalizeExtensionMessageTranscript({ type, clineMessage: prompt, clineMessagesSeq: 3 })
		expect(normalized).toEqual({ type, alphaMessage: prompt, alphaMessagesSeq: 3 })
		expect(normalized?.alphaMessage).toBe(prompt)
	})

	test("uses canonical fields when both naming forms are present", () => {
		const canonical: ExtensionMessage = {
			type: "messageCreated",
			alphaMessage: prompt,
			alphaMessagesSeq: 5,
		}
		const mixed = { ...canonical, clineMessage: { ...prompt, text: "stale" }, clineMessagesSeq: 4 }
		expect(normalizeExtensionMessageTranscript(mixed)?.alphaMessage).toBe(prompt)
		expect(normalizeExtensionMessageTranscript(mixed)?.alphaMessagesSeq).toBe(5)
	})

	test.each([undefined, null, "message", {}, { ts: 1 }, { ts: 1, type: "say", text: 3 }])(
		"rejects malformed incremental payload %j",
		(alphaMessage) => {
			const wire = { type: "messageCreated", alphaMessage } as ExtensionMessage
			expect(normalizeExtensionMessageTranscript(wire)).toBeUndefined()
		},
	)

	test("rejects malformed snapshots including sparse arrays without consuming their sequence", () => {
		for (const alphaMessages of [[prompt, undefined], [prompt, null], new Array(1), null]) {
			const wire = { type: "state", state: { alphaMessages, alphaMessagesSeq: 8 } } as ExtensionMessage
			expect(normalizeExtensionMessageTranscript(wire)).toBeUndefined()
		}
	})

	test.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid transcript sequence %j", (sequence) => {
		expect(
			normalizeExtensionMessageTranscript({
				type: "messageCreated",
				alphaMessage: prompt,
				alphaMessagesSeq: sequence,
			}),
		).toBeUndefined()
	})
})
