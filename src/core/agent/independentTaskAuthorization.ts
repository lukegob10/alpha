const bareNewChatRequest =
	/^(?:(?:a\s+)?(?:new|fresh|separate)|another)\s+(?:chat|thread|conversation)(?:\s+or\s+(?:(?:(?:a\s+)?(?:new|fresh|separate)|another)\s+)?(?:chat|thread|conversation))?(?:,?\s+please)?[.!?]*$/i

const managedAgentTarget = String.raw`(?:(?:a|an|the|any|some|several|multiple|another|additional|one|two|three|four|five|\d+|managed|independent|read-only|review|explore|worker)\s+)*(?:sub[- ]?agents?|agents?)\b`
const delegateAction = new RegExp(
	[
		String.raw`^spawn_agent\b`,
		String.raw`^(?:(?:i|we)\s+(?:want|need)|spawn|use|launch|start|run|create|ask|have|get|assign)\s+${managedAgentTarget}`,
		String.raw`^delegate\b.*\bto\s+${managedAgentTarget}`,
	].join("|"),
	"i",
)
const accompanyingAgents = new RegExp(
	String.raw`\b(?:with(?:\s+help\s+from)?|using|(?:chat|thread|conversation)\s+to\s+(?:use|spawn))\s+${managedAgentTarget}`,
	"i",
)

// A worker or UI thread can be a programming object. A request to spawn a chat needs a conversational target.
const newThreadQualifiers =
	/^(?:(?:a|an|some|one|two|three|multiple|\d+)\s+)?(?:new|fresh|additional|separate|independent|another)$/i

function directlyCreatesChat(clause: string): boolean {
	const handoff = clause.match(
		/^(?:continue|move|take|work\s+on)\b(?<context>[^\"'“”]*)\b(?:in|into|to)\s+(?:(?:a|an|the)\s+)?(?:new|fresh|separate|another)\s+(?:chat|thread|conversation)\b/i,
	)
	if (handoff) return !/\b(?:not|without|rather than|instead of)\b/i.test(handoff.groups?.context ?? "")

	const action = clause.match(/^(create|start|launch|open|spin\s+up|make|spawn)\b/i)
	if (!action) return false
	const target = clause
		.slice(action[0].length)
		.match(/^((?:\s+[\p{L}\p{N}_-]+){0,8}?)\s+(threads?|chats?|conversations?|tasks?)\b/iu)
	if (!target) return false

	const verb = action[1].toLowerCase()
	const qualifiers = target[1].trim()
	const noun = target[2].toLowerCase().replace(/s$/, "")
	const remainder = clause.slice(action[0].length + target[0].length)
	// In "launch a sub-agent to review this chat", the agent is the object of launch.
	if (/\b(?:sub[- ]?agents?|agents?|to|for|about|from|in|on|with)\b/i.test(qualifiers)) return false
	if (isTrackerRecordRequest(remainder) || hasDeferredApproval(remainder)) return false
	if (verb === "spawn" && (noun === "task" || (noun === "thread" && !newThreadQualifiers.test(qualifiers))))
		return false
	if (noun === "task") {
		return /\b(?:new|independent|separate|parallel|another|additional|fresh|own|one|two|three|multiple|test|worktree|[2-9])\b/i.test(
			qualifiers,
		)
	}
	return verb !== "open" || /\b(?:new|separate|another|additional|fresh|independent)\b/i.test(qualifiers)
}

const currentChatLocation =
	/\b(?:here|in\s+(?:this|the\s+(?:current|original|source))\s+(?:chat|thread|conversation))\b/i
const newChatLocation = /\bin\s+(?:(?:a|the)\s+(?:new|fresh|separate)|another)\s+(?:chat|thread|conversation)\b/i

function delegationRequest(clause: string, describesHandoffWork: boolean): boolean | undefined {
	const directed = clause.replace(
		/^(?:(?:have|let|ask|tell)\s+(?:it|(?:the|that|this)\s+(?:new\s+)?(?:chat|thread|conversation))\s+(?:to\s+)?|(?:here|there|in\s+it|in\s+(?:this|that|the\s+(?:new|current|original))\s+(?:chat|thread|conversation))[,:\s]+)/i,
		"",
	)
	const action = directed.replace(
		/^(?:(?:actually|wait|no)[,:]\s*)?(?:please\s+)?(?:don't|don’t|do\s+not|never)\s+/i,
		"",
	)
	if (delegateAction.test(action)) return action === directed
	const accompanying = describesHandoffWork ? accompanyingAgents.exec(clause) : null
	if (accompanying)
		return !/\b(?:without|avoid|instead of|rather than|not)\b/i.test(clause.slice(0, accompanying.index))
	return undefined
}

/**
 * Codex ee3e35fb separates a new session from managed spawn. Alpha's conversational handoff
 * assigns subsequent work to that new primary unless the user also delegates in the launching chat.
 */
export function getChatHandoffIntent(userRequestText: string | undefined) {
	let createThread = bareNewChatRequest.test(directAction(userRequestText?.trim() ?? ""))
	let delegateHere = false
	let delegateInNewChat = false
	for (const originalClause of directRequestClauses(userRequestText)) {
		const clause = normalizeDirectNounIntent(directAction(originalClause))
		const opensChat = directlyCreatesChat(clause)
		const delegation = delegationRequest(
			clause,
			opensChat || (createThread && /^(?:work on|do|handle|review|implement)\b/i.test(clause)),
		)
		const deferred = hasDeferredApproval(originalClause)
		if (
			isExplicitRevocation(originalClause) ||
			isExplicitRevocation(clause) ||
			(deferred && (opensChat || delegation === undefined))
		) {
			createThread = false
			delegateInNewChat = false
			continue
		}
		const local = currentChatLocation.test(clause)
		if (
			opensChat ||
			(delegation &&
				!deferred &&
				!local &&
				newChatLocation.test(clause) &&
				!/\b(?:not|without|instead of|rather than)\b/i.test(clause))
		) {
			createThread = true
		}
		if (delegation === undefined) continue
		const both = createThread && /\b(?:in|for)\s+both\s+(?:chats|threads|conversations)\b/i.test(clause)
		const requested = delegation && !deferred
		if (createThread && (!local || both)) delegateInNewChat = requested
		if (!createThread || local || both) delegateHere = requested
	}
	return { createThread, delegateHere, delegateInNewChat }
}

export function isExplicitIndependentTaskRequest(userRequestText: string | undefined): boolean {
	return getChatHandoffIntent(userRequestText).createThread
}

/** A separate identity is not permission to copy the source conversation. */
export function isExplicitThreadForkRequest(userRequestText: string | undefined): boolean {
	let authorized = false
	let newTaskRequested: boolean | undefined
	for (const originalClause of directRequestClauses(userRequestText)) {
		const clause = normalizeDirectNounIntent(directAction(originalClause))
		if (
			isExplicitRevocation(originalClause) ||
			isExplicitRevocation(clause) ||
			hasDeferredApproval(clause) ||
			/\b(?:without|do not|don't|don’t)\s+(?:(?:copy(?:ing)?|keep(?:ing)?|retain(?:ing)?|preserv(?:e|ing)|includ(?:e|ing))\s+)?(?:(?:the|any|old|prior|previous|conversation|chat|thread)\s+)*(?:history|context|transcript)\b/i.test(
				clause,
			)
		) {
			authorized = false
			continue
		}
		const retention = clause.match(/^(?:keep|retain|preserve|copy|include|carry\s+forward)\s+(.+)/i)
		const withHistory = clause.match(/\bwith\s+(.+)/i)
		if (
			/^(?:fork|clone|duplicate|branch)\s+(?:(?:a|the|this|that|my|our|current|existing|original|saved)\s+)*(?:chat|thread|conversation)\b/i.test(
				clause,
			) ||
			/^(?:fork|clone|duplicate|branch)\s+(?:this|it)\s*$/i.test(clause) ||
			(retention &&
				refersToConversationHistory(retention[1]) &&
				(newTaskRequested ??= isExplicitIndependentTaskRequest(userRequestText))) ||
			(withHistory &&
				refersToConversationHistory(withHistory[1]) &&
				isExplicitIndependentTaskRequest(originalClause))
		) {
			authorized = true
		}
	}
	return authorized
}

function refersToConversationHistory(target: string): boolean {
	const history = target.match(
		/^(?:(?:all|of|the|same|current|existing|previous|prior|entire|full|conversation|chat|thread)\s+)*(?:history|transcript)\b([\s\S]*)$/i,
	)
	if (!history) return false

	const qualifier = history[1].trimStart()
	if (/\bas\s+(?:(?:a|the|its|additional|some)\s+)?(?:context|background)\b/i.test(qualifier)) return false
	if (!/^(?:of|from|about)\b/i.test(qualifier)) return true
	return /^(?:of|from)\s+(?:(?:this|that|the|our|my|current|previous|prior|existing|source)\s+)*(?:chat|thread|conversation)\b/i.test(
		qualifier,
	)
}

function directRequestClauses(userRequestText: string | undefined): string[] {
	const text = userRequestText?.trim()
	if (!text || /^(?:message from|tool result:|output from)\b/i.test(text)) return []
	// Quoted examples and synthetic transcript wrappers cannot authorize a host operation.
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`]*`/g, " ")
		.replace(/\"[^\"]*\"|“[^”]*”/g, " ")
		.replace(/^\s*>.*$/gm, " ")
		.split(/[.!?;]+\s*/)
		.filter(
			(sentence) =>
				!/^(?:how\s+(?:can|do|would|should)\b|(?:explain|show me|tell me)\s+how\b)/i.test(
					directAction(sentence.trim()),
				),
		)
		.flatMap((sentence) => sentence.split(/,\s*and\s+|\s+(?:and|then|also|but)\s+/i))
		.map((clause) =>
			clause.replace(/^\s*(?:and|also|then|next|additionally|separately|after that)[,:\s]+/i, "").trim(),
		)
		.filter((clause) => clause.length > 0 && !/^[\"'“”‘’>]/.test(directAction(clause)))
		.flatMap((clause) => {
			const parts = clause.split(/[,\r\n]+/)
			if (parts.length === 1) return [clause]
			const opensChat = directlyCreatesChat(normalizeDirectNounIntent(directAction(parts[0].trim())))
			// Keep punctuation in objectives unless it separates a correction or a delegation instruction.
			return parts.some(
				(part, index) =>
					index > 0 &&
					(isExplicitRevocation(part.trim()) ||
						isExplicitRevocation(directAction(part.trim())) ||
						(opensChat && delegationRequest(directAction(part.trim()), false) !== undefined)),
			)
				? parts
				: [clause]
		})
		.map((clause) => clause.trim())
		.filter((clause) => clause.length > 0 && !/^[\"'“”‘’>]/.test(clause))
}

function directAction(clause: string): string {
	const action = clause
		.replace(/\bto,\s*(?:yeah|well|actually)\s*,\s*/i, "to ")
		.replace(
			/^(?:(?:hey|okay|ok|alright)[,]?\s+)?(?:please\s+)?(?:(?:can|could|would|will)\s+(?:you|we)\s+(?:please\s+)?|i\s+(?:want|need)\s+you\s+to\s+|i(?:'d|’d| would)\s+like\s+(?:you\s+)?to\s+|i\s+(?:want|need)\s+to\s+|let['’]?s\s+|go ahead and\s+)?/i,
			"",
		)
		.replace(/^use\s+(?:it|this|that)\s+to\s+(?=(?:create|start|launch|open|spin\s+up|make|spawn)\b)/i, "")
	// Preserve negation so a correction uses the same grammar as the request.
	return action.replace(
		/^(?<negation>(?:(?:actually|wait|no)[,:\s]+)?(?:please\s+)?(?:do not|don't|don’t)\s+)?(?:(?:do|put)\s+(?:this|that|it)\s+(?:in|into)\s+|use\s+)(?=a\s+(?:new|fresh|separate)\s+(?:chat|thread|conversation)(?:\s+for\s+(?:this|that|it)(?:\s+(?:task|work))?)?$)/i,
		"$<negation>create ",
	)
}

function normalizeDirectNounIntent(clause: string): string {
	const intent = clause.match(
		/^\s*(?:i\s+(?:want|need)|i(?:'d|’d| would)\s+like|(?:can|could|would)\s+i\s+(?:have|get))\s+/i,
	)
	if (!intent) return clause

	const nounPhrase = clause.slice(intent[0].length)
	const fork = nounPhrase.match(/^(?:a\s+)?fork\s+of\s+(.+)/i)
	if (fork) return `Fork ${fork[1]}`
	const target = nounPhrase.match(
		/^(?:a\s+|an\s+|the\s+)?((?:new|independent|separate|parallel|another|additional|fresh|own|one|two|three|multiple|test|worktree|[2-9])\s+)+(?:threads?|chats?|conversations?|tasks?)\b/i,
	)
	return target ? `Create ${nounPhrase}` : clause
}

function isExplicitRevocation(clause: string): boolean {
	return (
		/^(?:(?:actually|wait|no)[,:\s]+)*(?:no|do not|don't|don’t)[.!?]*$/i.test(clause) ||
		/^(?:(?:actually|wait|no)[,:\s]+)?(?:scratch that|never mind|i(?:(?:'ve|’ve)|\s+have)?\s+changed my mind|let['’]?s not)\b/i.test(
			clause,
		) ||
		/^(?:(?:actually|wait|no|scratch that|never mind|on second thought)[,:\s]+)?(?:please\s+)?(?:(?:do not|don't|don’t)\s+(?:use\s+(?:it|this|that)\s+to\s+)?(?:(?:create|start|launch|open|spin\s+up|make|spawn|fork|clone|duplicate|branch)\s+)?|(?:forget|skip)\s+)(?:it|this|that|one|them|those|(?:(?:a|an|the|my|our|new|separate|independent|current|existing|original|saved)\s+)*(?:task|thread|chat|conversation)s?)\b/i.test(
			clause,
		)
	)
}

function isTrackerRecordRequest(remainder: string): boolean {
	return (
		/^\s+(?:(?:as\s+)?(?:a\s+)?)?(?:ticket|issue|item|record|entry)\b/i.test(remainder) ||
		/\b(?:in|on|to|within|inside)\s+(?:(?:the|a|an|our)\s+)?(?:issue|task|ticket|bug|work[- ]item)\s+(?:tracker|management system|board|backlog)\b/i.test(
			remainder,
		) ||
		/\b(?:in|on|to)\s+(?:jira|linear|asana|trello|clickup|youtrack|shortcut|gitlab|github(?:\s+projects)?|azure devops)\b/i.test(
			remainder,
		)
	)
}

function hasDeferredApproval(remainder: string): boolean {
	return /\b(?:only\s+if|only\s+after|unless|until|after|when|once)\s+(?:i|we)\s+(?:explicitly\s+)?(?:approve|confirm|authorize|authorise|sign off)\b/i.test(
		remainder,
	)
}
