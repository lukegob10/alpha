import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import {
	ElicitRequestSchema,
	isJSONRPCRequest,
	isJSONRPCResultResponse,
	LATEST_PROTOCOL_VERSION,
	RELATED_TASK_META_KEY,
} from "@modelcontextprotocol/sdk/types.js"
import { afterEach, expect, it, vi } from "vitest"
import { McpElicitationRouter } from "../elicitation"
import { assertToolResult, callToolTask, McpTaskCancelledError } from "../toolTask"

const task = {
	taskId: "job-1",
	status: "working",
	createdAt: "2026-12-30T00:00:00Z",
	lastUpdatedAt: "2026-12-30T00:00:00Z",
	pollInterval: 100,
	ttl: null,
}
const params = { name: "scan", arguments: { files: 2 } }
const capabilities = { tools: {}, tasks: { cancel: {}, requests: { tools: { call: {} } } } }
const finalResult = { content: [{ type: "text", text: "done" }] }

function fixture() {
	const client = new Client({ name: "test", version: "1" })
	vi.spyOn(client, "getServerCapabilities").mockReturnValue(capabilities)
	const request = vi.spyOn(client, "request").mockResolvedValue(finalResult)
	const owner = new AbortController()
	const connection = new AbortController()
	const options = {
		timeout: 5000,
		signal: AbortSignal.any([owner.signal, connection.signal]),
		connectionSignal: connection.signal,
	}
	const methods = () => request.mock.calls.map(([message]) => message.method)
	return { client, owner, connection, options, request, methods }
}

afterEach(() => vi.useRealTimers())

it("follows a task on one real SDK connection through queued input to its final tool result", async () => {
	const client = new Client(
		{ name: "test", version: "1" },
		{ capabilities: { tasks: {}, elicitation: { form: {} } } },
	)
	const [local, peer] = InMemoryTransport.createLinkedPair()
	const router = new McpElicitationRouter()
	client.setRequestHandler(ElicitRequestSchema, (request, extra) => router.handle(request, extra.signal))
	const related = { [RELATED_TASK_META_KEY]: { taskId: task.taskId } }
	const calls: string[] = []
	let response
	let resultId: string | number = -1
	peer.onmessage = (message) => {
		if (isJSONRPCResultResponse(message) && message.id === "ask") {
			response = message.result
			void peer.send({ jsonrpc: "2.0", id: resultId, result: { ...finalResult, _meta: related } })
		}
		if (!isJSONRPCRequest(message)) return
		calls.push(message.method)
		const reply = (result: Record<string, unknown>) => peer.send({ jsonrpc: "2.0", id: message.id, result })
		switch (message.method) {
			case "initialize":
				void reply({
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities,
					serverInfo: { name: "fixture", version: "1" },
				})
				break
			case "tools/call":
				void reply({ task: { ...task, status: "input_required" } })
				break
			case "tasks/result":
				resultId = message.id
				void peer.send({
					jsonrpc: "2.0",
					id: "ask",
					method: "elicitation/create",
					params: {
						_meta: related,
						message: "Region?",
						requestedSchema: {
							type: "object",
							properties: { region: { type: "string" } },
							required: ["region"],
						},
					},
				})
				break
		}
	}
	await peer.start()
	try {
		await client.connect(local)
		const signal = new AbortController().signal
		const ask = vi.fn(async () => '{"region":"east"}')
		const result = await router.run({ signal, ask }, () =>
			callToolTask(client, params, {
				timeout: 2000,
				signal,
				connectionSignal: signal,
				bindInput: router.captureTaskBinding(),
			}),
		)
		expect(result.content).toEqual(finalResult.content)
		expect(ask).toHaveBeenCalledExactlyOnceWith("Region?", expect.any(Object), expect.any(AbortSignal))
		expect(response).toEqual({ action: "accept", content: { region: "east" }, _meta: related })
		expect(calls).toEqual(["initialize", "tools/call", "tasks/result"])
	} finally {
		await client.close()
	}
})

it("polls at the server interval, coalesces bounded progress, and retries only transient status reads", async () => {
	vi.useFakeTimers()
	const { client, options, request, methods } = fixture()
	const working = { ...task, statusMessage: "X".repeat(600) }
	request
		.mockResolvedValueOnce({ task: working })
		.mockRejectedValueOnce(new StreamableHTTPError(503, "overloaded"))
		.mockResolvedValueOnce(working)
		.mockResolvedValueOnce({ ...task, status: "completed" })
	const onProgress = vi.fn(async () => {})
	const result = callToolTask(client, params, { ...options, onProgress })
	await vi.advanceTimersByTimeAsync(99)
	expect(methods()).toEqual(["tools/call"])
	await vi.advanceTimersByTimeAsync(250)
	expect(methods()).toEqual(["tools/call", "tasks/get"])
	await vi.advanceTimersByTimeAsync(101)
	await expect(result).resolves.toEqual(finalResult)
	expect(onProgress).toHaveBeenCalledExactlyOnceWith("X".repeat(512))
	expect(methods()).toEqual(["tools/call", "tasks/get", "tasks/get", "tasks/get", "tasks/result"])
	for (const [message] of request.mock.calls.slice(1)) expect(message.params).toEqual({ taskId: task.taskId })
	expect(vi.getTimerCount()).toBe(0)
})

it.each(["stop", "deadline", "disconnect"] as const)("releases a stalled poll on %s", async (reason) => {
	vi.useFakeTimers()
	const { client, owner, connection, options, request, methods } = fixture()
	request.mockResolvedValueOnce({ task }).mockImplementationOnce(() => new Promise(() => {}))
	const result = callToolTask(client, params, options)
	const rejected = expect(result).rejects.toThrow()
	await vi.advanceTimersByTimeAsync(100)
	expect(methods()).toEqual(["tools/call", "tasks/get"])
	if (reason === "stop") owner.abort()
	else if (reason === "disconnect") connection.abort()
	else await vi.advanceTimersByTimeAsync(4900)
	await rejected
	expect(request.mock.calls[1]?.[2]?.signal?.aborted).toBe(true)
	expect(methods()).toEqual(["tools/call", "tasks/get", ...(reason === "disconnect" ? [] : ["tasks/cancel"])])
	expect(vi.getTimerCount()).toBe(0)
})

it("aborts a long sleep and never cancels an unsupported operation", async () => {
	vi.useFakeTimers()
	const { client, options, request, methods } = fixture()
	vi.mocked(client.getServerCapabilities).mockReturnValue({ tasks: { requests: capabilities.tasks.requests } })
	request.mockResolvedValueOnce({ task: { ...task, pollInterval: 100_000 } })
	const rejected = expect(callToolTask(client, params, options)).rejects.toThrow()
	await vi.advanceTimersByTimeAsync(5000)
	await rejected
	expect(methods()).toEqual(["tools/call"])
	expect(vi.getTimerCount()).toBe(0)
})

it("keeps failed tasks and remote cancellation distinct from successful results", async () => {
	const { client, options, request, methods } = fixture()
	request.mockResolvedValueOnce({ task: { ...task, status: "cancelled" } })
	await expect(callToolTask(client, params, options)).rejects.toBeInstanceOf(McpTaskCancelledError)
	request.mockResolvedValueOnce({ task: { ...task, status: "failed" } })
	await expect(callToolTask(client, params, options)).resolves.toEqual({ ...finalResult, isError: true })
	expect(methods()).toEqual(["tools/call", "tools/call", "tasks/result"])
})

it("rejects duplicate receipts and mismatched IDs without reading or cancelling the other task", async () => {
	vi.useFakeTimers()
	const { client, options, request, methods } = fixture()
	request
		.mockResolvedValueOnce({ task })
		.mockResolvedValueOnce({ task })
		.mockResolvedValueOnce({ ...task, status: "completed", taskId: "different" })
	const original = expect(callToolTask(client, params, options)).rejects.toThrow()
	await vi.advanceTimersByTimeAsync(0)
	await expect(callToolTask(client, params, options)).rejects.toThrow()
	expect(methods()).toEqual(["tools/call", "tools/call"])
	await vi.advanceTimersByTimeAsync(100)
	await original
	expect(methods()).toEqual(["tools/call", "tools/call", "tasks/get", "tasks/cancel"])
	expect(request.mock.calls.at(-1)?.[0].params).toEqual({ taskId: task.taskId })
	expect(vi.getTimerCount()).toBe(0)
})

it("rejects unsolicited receipts and mismatched final result metadata", async () => {
	const { client, options, request } = fixture()
	expect(() => assertToolResult({ task, content: [] })).toThrow()
	request
		.mockResolvedValueOnce({ task: { ...task, status: "completed" } })
		.mockResolvedValueOnce({ ...finalResult, _meta: { [RELATED_TASK_META_KEY]: { taskId: "other" } } })
	await expect(callToolTask(client, params, options)).rejects.toThrow()
})

it("never retries the initial tool call or exposes a transport response body", async () => {
	const { client, options, request, methods } = fixture()
	request.mockRejectedValueOnce(new StreamableHTTPError(503, "server secret"))
	await expect(callToolTask(client, params, options)).rejects.not.toThrow("server secret")
	expect(methods()).toEqual(["tools/call"])
})
