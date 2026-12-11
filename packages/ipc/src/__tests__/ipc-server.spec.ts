import type { Socket } from "node:net"

import {
	AlphaCodeEventName,
	IpcMessageType,
	IpcOrigin,
	TaskCommandName,
	type ExecutionIdentity,
	type IpcMessage,
} from "@alpha-code/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

type BackendHandler = (...args: unknown[]) => void

const mocks = vi.hoisted(() => {
	const handlers = new Map<string, BackendHandler>()
	let deferStart = false
	const backendServer = {
		on: vi.fn((event: string, handler: BackendHandler) => {
			handlers.set(event, handler)
		}),
		off: vi.fn((event: string, handler: BackendHandler) => {
			if (handlers.get(event) === handler) {
				handlers.delete(event)
			}
		}),
		start: vi.fn(() => {
			if (!deferStart) {
				handlers.get("start")?.()
			}
		}),
		stop: vi.fn(),
		emit: vi.fn(),
		broadcast: vi.fn(),
	}
	const ipc = {
		config: { silent: false },
		serve: vi.fn((_path: string, callback: () => void) => {
			handlers.set("start", callback)
		}),
		server: backendServer,
	}

	return {
		backendServer,
		emitBackend(event: string, ...args: unknown[]) {
			handlers.get(event)?.(...args)
		},
		handlers,
		ipc,
		setDeferStart(value: boolean) {
			deferStart = value
		},
		reset() {
			handlers.clear()
			deferStart = false
			ipc.config.silent = false
			ipc.server = backendServer
		},
	}
})

vi.mock("node-ipc", () => ({ default: mocks.ipc }))

import { IpcServer } from "../ipc-server.js"

function createSocket() {
	return {
		destroy: vi.fn(),
		write: vi.fn(),
	} as unknown as Socket
}

describe("IpcServer disposal", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.reset()
	})
	it("does not advertise targeted cancellation for a generic server", () => {
		const server = new IpcServer("test.sock", vi.fn())
		server.listen()
		try {
			mocks.emitBackend("connect", createSocket())
			expect(mocks.backendServer.emit.mock.calls[0]?.[2].data.capabilities).toBeUndefined()
		} finally {
			server.dispose()
		}
	})

	it.each([false, true])("advertises only explicitly supplied cancellation support %s", (supported) => {
		const server = new IpcServer("test.sock", vi.fn(), undefined, {
			capabilities: { targetedTaskCancellation: supported },
		})
		server.listen()
		try {
			mocks.emitBackend("connect", createSocket())
			expect(mocks.backendServer.emit.mock.calls[0]?.[2].data.capabilities).toEqual({
				targetedTaskCancellation: supported,
			})
		} finally {
			server.dispose()
		}
	})

	it("preserves an explicitly advertised presentation opt-out alongside targeted cancellation", () => {
		const capabilities = { targetedTaskCancellation: true, presentationModelCallOptOut: true }
		const server = new IpcServer("test.sock", vi.fn(), undefined, { capabilities })
		server.listen()
		try {
			mocks.emitBackend("connect", createSocket())
			expect(mocks.backendServer.emit.mock.calls[0]?.[2].data.capabilities).toEqual(capabilities)
		} finally {
			server.dispose()
		}
	})

	it.each([
		["win32", "\\\\.\\pipe\\evals-fixture.sock", "evals-fixture.sock"],
		["win32", "evals-fixture.sock", "evals-fixture.sock"],
		["linux", "/tmp/evals-fixture.sock", "/tmp/evals-fixture.sock"],
		["darwin", "/tmp/evals-fixture.sock", "/tmp/evals-fixture.sock"],
	] as const)(
		"adapts the %s server transport while preserving the public endpoint %s",
		(platform, endpoint, transportPath) => {
			const original = Object.getOwnPropertyDescriptor(process, "platform")
			if (!original) throw new Error("Missing platform descriptor")
			let server: IpcServer | undefined
			try {
				// This transport is synchronous and mocked; platform substitution cannot start native sockets.
				Object.defineProperty(process, "platform", { ...original, value: platform })
				server = new IpcServer(endpoint, vi.fn())
				server.listen()
				expect(server.socketPath).toBe(endpoint)
				expect(mocks.ipc.serve).toHaveBeenCalledExactlyOnceWith(transportPath, expect.any(Function))
			} finally {
				server?.dispose()
				Object.defineProperty(process, "platform", original)
			}
		},
	)
	it("skips empty broadcasts and delivers events during connection identity capture", async () => {
		const identity: ExecutionIdentity = {
			schemaVersion: 1,
			hostVersion: "1.125.0",
			extensionId: "Alpha.alpha",
			extensionVersion: "1.0.0",
			entrypointDigest: `sha256:${"a".repeat(64)}`,
			manifestDigest: `sha256:${"b".repeat(64)}`,
			identityScope: "observed-entrypoint-and-manifest",
		}
		let resolve!: (identity: ExecutionIdentity) => void
		const captured = new Promise<ExecutionIdentity>((done) => {
			resolve = done
		})
		const server = new IpcServer("test.sock", vi.fn(), () => captured)
		const socket = createSocket()
		const event: IpcMessage = {
			type: IpcMessageType.TaskEvent,
			origin: IpcOrigin.Server,
			data: { eventName: AlphaCodeEventName.TaskStarted, payload: ["task"] },
		}
		server.listen()
		try {
			server.broadcast(event)
			expect(mocks.backendServer.broadcast).not.toHaveBeenCalled()

			mocks.emitBackend("connect", socket)
			expect(mocks.backendServer.emit).not.toHaveBeenCalled()
			server.broadcast(event)
			expect(mocks.backendServer.broadcast).toHaveBeenCalledExactlyOnceWith("message", event)

			resolve(identity)
			await captured
			expect(mocks.backendServer.emit).toHaveBeenCalledWith(
				socket,
				"message",
				expect.objectContaining({
					type: IpcMessageType.Ack,
					data: expect.objectContaining({ executionIdentity: identity, pid: process.pid }),
				}),
			)

			mocks.emitBackend("socket.disconnected", socket)
			server.broadcast(event)
			expect(mocks.backendServer.broadcast).toHaveBeenCalledOnce()
		} finally {
			resolve(identity)
			server.dispose()
		}
	})

	it.each(["disconnect", "dispose"])("discards a delayed identity after %s", async (ending) => {
		let resolve!: (identity: ExecutionIdentity) => void
		const captured = new Promise<ExecutionIdentity>((done) => {
			resolve = done
		})
		const server = new IpcServer("test.sock", vi.fn(), () => captured)
		const socket = createSocket()
		server.listen()
		mocks.emitBackend("connect", socket)
		if (ending === "disconnect") mocks.emitBackend("socket.disconnected", socket)
		else server.dispose()
		resolve({
			schemaVersion: 1,
			hostVersion: "1.125.0",
			extensionId: "Alpha.alpha",
			extensionVersion: "1.0.0",
			entrypointDigest: `sha256:${"a".repeat(64)}`,
			manifestDigest: `sha256:${"b".repeat(64)}`,
			identityScope: "observed-entrypoint-and-manifest",
		})
		await captured
		expect(mocks.backendServer.emit).not.toHaveBeenCalled()
		server.dispose()
	})

	it("preserves legacy connection readiness when optional capture fails", async () => {
		const onConnect = vi.fn()
		const server = new IpcServer("test.sock", vi.fn(), async () => {
			throw new Error("capture failed")
		})
		server.on(IpcMessageType.Connect, onConnect)
		server.listen()
		mocks.emitBackend("connect", createSocket())
		await Promise.resolve()
		expect(onConnect).toHaveBeenCalledOnce()
		expect(mocks.backendServer.emit.mock.calls[0]?.[2].data.executionIdentity).toBeUndefined()
		server.dispose()
	})

	it("bounds rejected-command diagnostics without logging prompts, credentials, or validation inputs", () => {
		const log = vi.fn()
		const onCommand = vi.fn()
		const server = new IpcServer("test.sock", log)
		const privateValue = `ipc-server-secret-canary-${"x".repeat(8_192)}`
		server.on(IpcMessageType.TaskCommand, onCommand)
		server.listen()
		try {
			for (const invalid of [
				privateValue,
				{ type: privateValue },
				{
					type: IpcMessageType.TaskCommand,
					origin: IpcOrigin.Client,
					clientId: "client-1",
					data: {
						commandName: TaskCommandName.StartNewTask,
						data: {
							configuration: { apiProvider: privateValue, openAiApiKey: privateValue },
							text: privateValue,
						},
					},
				},
			]) {
				expect(() => mocks.emitBackend("message", invalid)).not.toThrow()
			}
			expect(onCommand).not.toHaveBeenCalled()
			expect(log).toHaveBeenCalledTimes(3)
			for (const args of log.mock.calls) {
				const diagnostic = JSON.stringify(args)
				expect(diagnostic).not.toContain("ipc-server-secret-canary")
				expect(diagnostic.length).toBeLessThan(512)
			}
			const socket = createSocket()
			mocks.emitBackend("connect", socket)
			const clientId = mocks.backendServer.emit.mock.calls[0]?.[2].data.clientId
			mocks.emitBackend(
				"message",
				{
					type: IpcMessageType.TaskCommand,
					origin: IpcOrigin.Client,
					clientId,
					data: { commandName: TaskCommandName.SendMessage, data: { text: "ordinary message" } },
				},
				socket,
			)
			expect(onCommand).toHaveBeenCalledExactlyOnceWith(clientId, {
				commandName: TaskCommandName.SendMessage,
				data: { text: "ordinary message" },
			})
		} finally {
			server.dispose()
		}
	})

	it("accepts commands only from the socket assigned to the acknowledged client ID", () => {
		const onCommand = vi.fn()
		const log = vi.fn()
		const server = new IpcServer("test.sock", log)
		const firstSocket = createSocket()
		const secondSocket = createSocket()
		server.on(IpcMessageType.TaskCommand, onCommand)
		server.listen()
		try {
			mocks.emitBackend("connect", firstSocket)
			mocks.emitBackend("connect", secondSocket)
			const firstClientId = mocks.backendServer.emit.mock.calls[0]?.[2].data.clientId
			const secondClientId = mocks.backendServer.emit.mock.calls[1]?.[2].data.clientId
			expect(firstClientId).not.toBe(secondClientId)
			const command = { commandName: TaskCommandName.SendMessage, data: { text: "private-command-canary" } }
			const message = {
				type: IpcMessageType.TaskCommand,
				origin: IpcOrigin.Client,
				clientId: firstClientId,
				data: command,
			}
			log.mockClear()
			mocks.emitBackend("message", message, secondSocket)
			mocks.emitBackend("message", message, createSocket())
			mocks.emitBackend("message", message)
			mocks.emitBackend("message", { ...message, clientId: "unknown-client" })
			expect(onCommand).not.toHaveBeenCalled()
			expect(log).toHaveBeenCalledTimes(4)
			expect(JSON.stringify(log.mock.calls)).not.toContain("private-command-canary")

			mocks.emitBackend("message", message, firstSocket)
			expect(onCommand).toHaveBeenCalledExactlyOnceWith(firstClientId, command)
			mocks.emitBackend("message", { ...message, clientId: secondClientId }, secondSocket)
			expect(onCommand).toHaveBeenLastCalledWith(secondClientId, command)
			expect(onCommand).toHaveBeenCalledTimes(2)

			mocks.emitBackend("socket.disconnected", firstSocket)
			mocks.emitBackend("message", message, firstSocket)
			expect(onCommand).toHaveBeenCalledTimes(2)
		} finally {
			server.dispose()
		}
	})

	it("uses its owned backend for replies and broadcasts when another server replaces the global backend", () => {
		const server = new IpcServer("test.sock", vi.fn())
		const socket = createSocket()
		server.listen()
		try {
			mocks.emitBackend("connect", socket)
			const acknowledgement = mocks.backendServer.emit.mock.calls[0]?.[2]
			const replacement = { ...mocks.backendServer, emit: vi.fn(), broadcast: vi.fn() }
			mocks.ipc.server = replacement
			mocks.backendServer.emit.mockClear()
			server.send(acknowledgement.data.clientId, acknowledgement)
			server.send(socket, acknowledgement)
			server.broadcast(acknowledgement)
			expect(mocks.backendServer.emit).toHaveBeenCalledTimes(2)
			expect(mocks.backendServer.emit).toHaveBeenCalledWith(socket, "message", acknowledgement)
			expect(mocks.backendServer.broadcast).toHaveBeenCalledExactlyOnceWith("message", acknowledgement)
			expect(replacement.emit).not.toHaveBeenCalled()
			expect(replacement.broadcast).not.toHaveBeenCalled()

			server.dispose()
			server.send(socket, acknowledgement)
			server.broadcast(acknowledgement)
			expect(mocks.backendServer.emit).toHaveBeenCalledTimes(2)
			expect(mocks.backendServer.broadcast).toHaveBeenCalledOnce()
			expect(replacement.emit).not.toHaveBeenCalled()
			expect(replacement.broadcast).not.toHaveBeenCalled()
		} finally {
			server.dispose()
		}
	})

	it("stops the backend, destroys clients, and detaches listeners exactly once", () => {
		const server = new IpcServer("test.sock", vi.fn())
		const onConnect = vi.fn()
		const firstSocket = createSocket()
		const secondSocket = createSocket()

		server.on(IpcMessageType.Connect, onConnect)
		server.listen()
		mocks.emitBackend("connect", firstSocket)
		mocks.emitBackend("connect", secondSocket)

		expect(server.isListening).toBe(true)
		expect(onConnect).toHaveBeenCalledTimes(2)

		server.dispose()

		expect(firstSocket.destroy).toHaveBeenCalledOnce()
		expect(secondSocket.destroy).toHaveBeenCalledOnce()
		expect(mocks.backendServer.stop).toHaveBeenCalledOnce()
		expect(mocks.backendServer.off).toHaveBeenCalledWith("connect", expect.any(Function))
		expect(mocks.backendServer.off).toHaveBeenCalledWith("socket.disconnected", expect.any(Function))
		expect(mocks.backendServer.off).toHaveBeenCalledWith("message", expect.any(Function))
		expect(server.listenerCount(IpcMessageType.Connect)).toBe(0)
		expect(server.isListening).toBe(false)

		mocks.emitBackend("connect", createSocket())
		expect(onConnect).toHaveBeenCalledTimes(2)

		server.dispose()
		expect(mocks.backendServer.stop).toHaveBeenCalledOnce()
	})

	it("continues cleanup when a socket or backend throws", () => {
		const log = vi.fn()
		const server = new IpcServer("test.sock", log)
		const socket = createSocket()
		vi.mocked(socket.destroy).mockImplementationOnce(() => {
			throw new Error("socket failure")
		})
		mocks.backendServer.stop.mockImplementationOnce(() => {
			throw new Error("stop failure")
		})

		server.listen()
		mocks.emitBackend("connect", socket)

		expect(() => server.dispose()).not.toThrow()
		expect(server.isListening).toBe(false)
		expect(log).toHaveBeenCalledWith(expect.stringContaining("socket failure"))
		expect(log).toHaveBeenCalledWith(expect.stringContaining("stop failure"))
	})

	it("stops a backend that finishes starting after disposal", () => {
		mocks.setDeferStart(true)
		const server = new IpcServer("test.sock", vi.fn())

		server.listen()
		server.dispose()

		expect(mocks.backendServer.stop).not.toHaveBeenCalled()

		mocks.emitBackend("start")

		expect(mocks.backendServer.stop).toHaveBeenCalledOnce()
		expect(mocks.handlers.has("start")).toBe(false)
		expect(server.isListening).toBe(false)

		server.listen()
		expect(mocks.backendServer.start).toHaveBeenCalledOnce()
	})

	it("releases a failed bind and allows another listen attempt", () => {
		mocks.setDeferStart(true)
		const log = vi.fn()
		const server = new IpcServer("test.sock", log)
		try {
			server.listen()
			mocks.emitBackend("error", new Error("address in use"))

			expect(server.isListening).toBe(false)
			expect(log).toHaveBeenCalledWith(expect.stringContaining("address in use"))
			expect(mocks.handlers.has("start")).toBe(false)
			expect(mocks.handlers.has("error")).toBe(false)

			mocks.setDeferStart(false)
			server.listen()

			expect(server.isListening).toBe(true)
			expect(mocks.backendServer.start).toHaveBeenCalledTimes(2)
			expect(mocks.handlers.has("error")).toBe(false)
			mocks.emitBackend("error", new Error("client connection reset"))
			expect(server.isListening).toBe(true)
		} finally {
			server.dispose()
		}
	})

	it("releases a pending bind that fails after disposal", () => {
		mocks.setDeferStart(true)
		const server = new IpcServer("test.sock", vi.fn())
		server.listen()
		server.dispose()

		mocks.emitBackend("error", new Error("address in use"))

		expect(mocks.handlers.has("start")).toBe(false)
		expect(mocks.handlers.has("error")).toBe(false)
		expect(mocks.backendServer.stop).not.toHaveBeenCalled()
	})
})
