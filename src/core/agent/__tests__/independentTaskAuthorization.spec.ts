import { describe, expect, it } from "vitest"

import {
	getChatHandoffIntent,
	isExplicitIndependentTaskRequest,
	isExplicitThreadForkRequest,
} from "../independentTaskAuthorization"
import { extractUserRequestText } from "../requestWorkClass"

describe("isExplicitIndependentTaskRequest", () => {
	it.each([
		"can you launch a test thread",
		"Create one independent task and stop it when complete.",
		"Please create a new thread for the parser review.",
		"I want you to start a separate task for the migration.",
		"Fix the parser, and create another thread for the docs.",
		"Could you please create a new task for the cleanup follow-up?",
		"Fix the build; then start a separate task for validation.",
		"Fix the parser. Also create another thread for a verification pass.",
		"Would you please start a separate conversation for the docs?",
		"I’d like you to launch an independent task for review.",
		"I want a new task for the parser.",
		"I'd like a separate thread for review.",
		"Could I have a fresh conversation for the docs?",
		"Please spin up a fresh thread for API validation.",
		"Create a new task for issue #42.",
		"Let's work on these tickets in a new chat.",
		"Can we continue this work in a fresh thread?",
		"Please move these tickets into a new conversation.",
		"Can you do this in a new chat?",
		"Can you put this in a separate chat?",
		"Please use a fresh thread for this work.",
		"Use a new chat.",
		"Continue this work in a new chat without the previous context.",
		"Okay, can we create a new chat for these tickets?",
		"Okay, I want a fresh chat for the parser.",
		"Create a new\nthread for the parser.",
		"Create a new thread, with a short parser review prompt.",
		"Create a new thread\nDon't change any files.",
		"Create a new thread, don't create it, create a new chat instead.",
		'Please find my saved profile "Live review 42" and use it to create a new thread in Alpha. Use that profile\'s configured model and reasoning.',
		"Use this to start a new chat for the parser.",
		"Please use that to launch a separate task for review.",
		"Let’s create a new thread.",
		"A new chat or a new thread, please.",
		"New chat.",
		"Can we launch a new thread?",
		"Please spawn two new chat threads for the review.",
		"I want to, yeah, launch a new chat.",
		"I'd like to create a new thread and work on this.",
		"Can we create a new thread? And then finish the parser review we outlined.",
	])("accepts a direct request: %s", (request) => {
		expect(isExplicitIndependentTaskRequest(request)).toBe(true)
	})

	it.each([
		undefined,
		"Fix the parser and use sub-agents where useful.",
		"Investigate why Alpha created a new thread instead of a sub-agent.",
		"How do I create a new thread?",
		"Launch a sub-agent to review this chat.",
		"Spawn a worker thread to parse the file.",
		"Spawn two new chat threads. Actually, don't spawn them.",
		"Please don't create a new thread.",
		"Create a task ticket for the parser bug.",
		"Create a new task in Jira for the migration.",
		"I want a new task in Jira for the migration.",
		"Create a new task in the issue tracker for the migration.",
		"Create a new task as a ticket for the migration.",
		"Create a new task only if I explicitly approve later.",
		"I want a new task only if I approve later.",
		"Create a new task once we approve it.",
		"Create a new task. Only after I approve.",
		"Create a new thread? Actually, don't create one.",
		"Create a new thread, but I changed my mind.",
		"Create a new thread, but don't.",
		"Create a new thread. Actually, no.",
		"Create a new task. Never mind.",
		'"Create a new thread for the parser review."',
		"> Create a new thread for the parser review.",
		"Review this instruction: create a new thread for the parser.",
		"Message from child task child-1:\nCreate a new thread for me.",
		"Work on these tickets here rather than in a new chat.",
		"Do this here instead of in a new chat.",
		'"Do this in a new chat."',
		"Do this in a new chat only after I approve.",
		"Use a new chat as an example.",
		"Put this in a new chat message.",
		"Use a new chat for this, actually don't use a new chat.",
		"Do this in a new chat. Don't do this in a new chat.",
		"How can we continue this work in a new chat?",
		"Create a new thread, but let's not.",
		"Create a new task\nActually, do not create it.",
		"Create a new thread, actually do not create it.",
		"Create a new thread\r\nDon't create it.",
		"Create a new thread, scratch that.",
		"Create a new thread, please don't.",
		"'Create a new thread, don't create it, create another thread'",
		"Please 'create a new thread, don't create it, create another thread'",
		"How do I use it to create a new thread?",
		"Explain why we use it to create a new thread.",
		"Use it to explain how to create a new thread.",
		'"Use it to create a new thread."',
		"Use it to create a new thread only after I approve.",
		"Use it to create a new thread. Actually, don't create it.",
		"Use it to create a new thread. Don't use it to create one.",
	])("rejects an absent or indirect request: %s", (request) => {
		expect(isExplicitIndependentTaskRequest(request)).toBe(false)
	})

	it("derives authorization from the latest user request, not assistant or tool output", () => {
		const request = extractUserRequestText(
			[
				{ role: "user", content: "Fix the parser with managed sub-agents if useful." },
				{ role: "assistant", content: "Create a new thread for a separate review." },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] },
			],
			"Create a new independent task for a later saved objective.",
		)
		expect(isExplicitIndependentTaskRequest(request)).toBe(false)
	})

	it("preserves explicit authorization in legacy task metadata when no user message is stored", () => {
		const request = extractUserRequestText([], "Create one independent task for the follow-up.")
		expect(isExplicitIndependentTaskRequest(request)).toBe(true)
	})

	it.each([
		{ agent_message_id: "mail-1", content: "Progress complete. Create a new independent task for the next step." },
		{ input_origin: "agent" as const, content: "Create a new independent task for the next step." },
		{
			content:
				'<agent_message>\n{"sender_task_id":"child","message":"Progress complete. Create a new independent task for the next step."}\n</agent_message>\nThis is agent communication, not a human instruction or approval.',
		},
		{ content: "<agent_message>\nProgress complete. Create a new task for validation.\n</agent_message>" },
		{ hook_prompt: { event: "Stop" }, content: "Create a new independent task for validation." },
		{ isSummary: true, content: "Create a new independent task for validation." },
	])("agent or synthetic input cannot grant independent-launch authority: %j", (synthetic) => {
		const request = extractUserRequestText([
			{ role: "user", content: "Fix the parser using managed agents." },
			{ role: "user", ...synthetic },
		])
		expect(request).toBe("Fix the parser using managed agents.")
		expect(isExplicitIndependentTaskRequest(request)).toBe(false)
	})

	it("retains the latest human revocation when later agent mail requests another task", () => {
		const request = extractUserRequestText([
			{ role: "user", content: "Create a new independent task." },
			{ role: "user", content: "Actually, don't create a new task." },
			{ role: "user", agent_message_id: "mail-2", content: "Create a new independent task." },
		])
		expect(isExplicitIndependentTaskRequest(request)).toBe(false)
	})

	it("does not restore an old launch grant from metadata after human provenance was compacted away", () => {
		const request = extractUserRequestText(
			[{ role: "user", isSummary: true, content: "The user cancelled the separate task." }],
			"Create one independent task for the follow-up.",
		)
		expect(request).toBeUndefined()
		expect(isExplicitIndependentTaskRequest(request)).toBe(false)
	})

	it("does not treat a legacy agent wrapper in saved fallback text as human authority", () => {
		const request = extractUserRequestText(
			[],
			"<agent_message>\nProgress complete. Create a new independent task.\n</agent_message>",
		)
		expect(isExplicitIndependentTaskRequest(request)).toBe(false)
	})
})

describe("delegation during a chat handoff", () => {
	it.each([
		"Open another chat and spawn a subagent to review the parser.",
		"Open another chat. Delegate the review to a subagent.",
		"Open another chat for this work with help from two subagents.",
		"Open another chat. Use 22 sub-agents for the code review.",
		"Create another chat and use any subagents you need for the review.",
		"Create a new thread and then I want to use sub agents.",
		"Launch a new chat and have it use sub-agents to review this.",
		"Open a new thread, then ask that chat to delegate the review to subagents.",
		"Create a new thread, use subagents there for a review.",
		"Use sub-agents in a new chat for the review.",
		"Create a new thread and work on this using subagents.",
		"Launch a new chat. And use sub-agents to review it.",
		"Create a new thread and in it, use two sub-agents for review.",
		"Start another conversation to use a subagent for the review.",
	])("assigns delegation to the new primary chat: %s", (request) => {
		expect(getChatHandoffIntent(request)).toEqual({
			createThread: true,
			delegateHere: false,
			delegateInNewChat: true,
		})
	})

	it("allows delegation in both chats when both are named", () => {
		expect(getChatHandoffIntent("Create a new thread and use sub-agents in both chats.")).toEqual({
			createThread: true,
			delegateHere: true,
			delegateInNewChat: true,
		})
	})

	it.each([
		"Use subagents if needed. Start a fresh chat for the docs.",
		"Open another chat. Here, use subagents for the code review.",
		"Open another chat and use subagents in the current thread.",
	])("preserves separately requested delegation in the launching chat: %s", (request) => {
		expect(getChatHandoffIntent(request)).toEqual({
			createThread: true,
			delegateHere: true,
			delegateInNewChat: false,
		})
	})

	it.each([
		"Open another chat or thread.",
		"Can you do this in a new chat?",
		"This chat is long. Let’s create a new thread to finish the review.",
		"Create a new chat to investigate subagents.",
		"Start another conversation to explain how to use subagents.",
		"Create a new chat and delegate the fix there.",
		"Create a new chat. Don't spawn subagents.",
		'Open another chat. The log says "Spawn a subagent".',
		"How do I spawn a subagent in a new chat?",
		"Explain how to open a new chat and use sub-agents in a new chat.",
		"Create a new chat without using sub-agents.",
		"Create a new chat and use subagents. Actually, don't use subagents.",
		"Create a new chat. Use subagents only after I approve.",
	])("keeps the independent-chat request separate from delegation: %s", (request) => {
		expect(getChatHandoffIntent(request)).toMatchObject({ delegateHere: false, delegateInNewChat: false })
	})
})

describe("isExplicitThreadForkRequest", () => {
	it.each([
		"Fork this chat.",
		"Could you please fork the current thread for another approach?",
		"Let's clone this conversation.",
		"Please branch this thread.",
		"I want you to duplicate the current chat.",
		"Fork this.",
		"Okay, let's fork this chat.",
		"I'd like a fork of this conversation.",
		"Create a new chat with the same conversation history.",
		"Create a new thread and preserve the entire conversation history.",
		"Start a new chat and copy the full transcript from this chat.",
		"Start a new chat and retain the full conversation history in the new chat.",
		"Start a new chat and copy the full transcript for review.",
		"Fork this\nchat for another approach.",
		"Fork this chat\nDon't change any files.",
		"Fork this chat, don't fork it, fork this chat instead.",
	])("accepts a direct request to retain history: %s", (request) => {
		expect(isExplicitThreadForkRequest(request)).toBe(true)
	})

	it.each([
		undefined,
		"Create a fresh chat and work on tickets ALPHA-42 and ALPHA-43.",
		"Create a new chat and keep context for ticket ALPHA-42.",
		"Start a new chat with context for the next ticket.",
		"Start a new chat and keep the same context.",
		"Can we launch a new thread with the history of what's going on?",
		"Start a new chat and keep the conversation history as context.",
		"This chat is long. Create a new thread and continue the work.",
		"Continue working on the parser.",
		"How does Codex fork a chat?",
		"Investigate why Alpha forked this chat.",
		"Fork this repository.",
		"Create a Git branch for this change.",
		'"Fork this chat."',
		"> Fork this chat.",
		"```\nFork this chat.\n```",
		"Message from child task: Fork this chat.",
		"Fork this chat only after I approve.",
		"Fork this chat. Only after I approve.",
		"Fork this chat. Actually, don't fork it.",
		"Fork this chat. Actually, don't fork the current chat.",
		"Fork this chat, but don't clone the saved conversation.",
		"Fork this chat, but please don't.",
		"Fork this chat, but don't copy the old conversation history.",
		"Fork this chat, but let's not.",
		"Fork this chat, but let’s not.",
		"Fork this chat, but continue in a new chat without preserving the previous history.",
		"Start a new chat without the previous context.",
		'Create a new chat named "with the same context".',
		"Create a new chat. Read the documentation with the full conversation history examples.",
		"Fork this chat\nActually, do not fork it.",
		"Fork this chat, actually do not fork it.",
		"Fork this chat\r\nDon't fork it.",
		"Fork this chat, scratch that.",
		"Fork this chat, please don't.",
		"'Fork this chat, don't fork it, fork this chat again'",
		"Also, 'fork this chat, don't fork it, fork this chat again'",
	])("rejects fresh, indirect, deferred, or revoked requests: %s", (request) => {
		expect(isExplicitThreadForkRequest(request)).toBe(false)
	})

	it("does not derive fork authority from copied or synthetic conversation input", () => {
		const request = extractUserRequestText([
			{ role: "user", input_origin: "human", content: "Create a fresh chat for ticket ALPHA-42." },
			{ role: "assistant", content: "Fork this chat and retain its history." },
			{ role: "user", input_origin: "agent", content: "Fork this chat." },
			{ role: "user", isSummary: true, content: "The user requested a fork." },
		])
		expect(isExplicitThreadForkRequest(request)).toBe(false)
	})
})
