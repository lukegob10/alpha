import {
	ElicitRequestSchema,
	ElicitResultSchema,
	RELATED_TASK_META_KEY,
	type ElicitRequest,
	type ElicitResult,
} from "@modelcontextprotocol/sdk/types.js"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv"

export interface McpElicitationOwner {
	signal: AbortSignal
	ask(message: string, schema: object, signal: AbortSignal): Promise<string | undefined>
}

type ActiveOwner = McpElicitationOwner & { taskId?: string | null }

/** Connections are shared; ambiguous or unsolicited requests must never select the foreground task. */
export class McpElicitationRouter {
	private readonly owners = new Set<ActiveOwner>()
	private dispatching?: ActiveOwner
	private pending = false

	async run<T>(owner: McpElicitationOwner, dispatch: () => Promise<T>): Promise<T> {
		const lifetime = new AbortController()
		const scoped = { ...owner, signal: AbortSignal.any([owner.signal, lifetime.signal]) }
		this.owners.add(scoped)
		try {
			// Capture the owner only in the synchronous dispatch stack. A different
			// call may be the sole active caller by the time the receipt arrives.
			const previous = this.dispatching
			this.dispatching = scoped
			let receipt: Promise<T>
			try {
				receipt = dispatch()
			} finally {
				this.dispatching = previous
			}
			return await receipt
		} finally {
			this.owners.delete(scoped)
			lifetime.abort()
		}
	}

	captureTaskBinding(): (taskId: string) => void {
		const owner = this.dispatching
		if (owner) owner.taskId = null
		return (taskId) => {
			if (owner && this.owners.has(owner)) owner.taskId = taskId
		}
	}

	async handle(raw: ElicitRequest, requestSignal: AbortSignal): Promise<ElicitResult> {
		const parsed = ElicitRequestSchema.safeParse(raw)
		if (!parsed.success) return { action: "cancel" }
		const related = parsed.data.params._meta?.[RELATED_TASK_META_KEY]?.taskId
		if (related === undefined && this.owners.size !== 1) return { action: "cancel" }
		const owner = Array.from(this.owners).find((candidate) => candidate.taskId === related)
		if (!owner) return { action: "cancel" }
		const metadata = related === undefined ? {} : { _meta: { [RELATED_TASK_META_KEY]: { taskId: related } } }
		if (parsed.data.params.mode === "url" || this.pending) return { action: "cancel", ...metadata }
		const { message, requestedSchema } = parsed.data.params
		if (
			message.length > 8_000 ||
			JSON.stringify(requestedSchema).length > 16_000 ||
			Object.keys(requestedSchema.properties).length > 24
		)
			return { action: "decline", ...metadata }
		const deadline = new AbortController()
		this.pending = true
		const timer = setTimeout(() => deadline.abort(), 60_000)
		const signal = AbortSignal.any([owner.signal, requestSignal, deadline.signal])
		let onAbort!: () => void
		try {
			signal.throwIfAborted()
			const validate = new AjvJsonSchemaValidator().getValidator({
				...requestedSchema,
				additionalProperties: false,
			})
			const cancelled = new Promise<undefined>((resolve) => {
				onAbort = () => resolve(undefined)
				signal.addEventListener("abort", onAbort, { once: true })
				if (signal.aborted) onAbort()
			})
			const answer = await Promise.race([owner.ask(message, requestedSchema, signal), cancelled])
			if (signal.aborted || !this.owners.has(owner) || answer === undefined)
				return { action: "cancel", ...metadata }
			if (answer.length > 16_000) return { action: "decline", ...metadata }
			const content: unknown = JSON.parse(answer)
			if (!validate(content).valid) return { action: "decline", ...metadata }
			return ElicitResultSchema.parse({ action: "accept", content, ...metadata })
		} catch {
			return { action: signal.aborted ? "cancel" : "decline", ...metadata }
		} finally {
			this.pending = false
			clearTimeout(timer)
			if (onAbort) signal.removeEventListener("abort", onAbort)
		}
	}
}
