import EventEmitter from "node:events"
import { Socket } from "node:net"
import * as crypto from "node:crypto"

import ipc from "node-ipc"

import {
	type IpcServerEvents,
	type AlphaCodeIpcServer,
	IpcOrigin,
	IpcMessageType,
	type IpcMessage,
	type ExecutionIdentity,
	type Ack,
	ipcMessageSchema,
} from "@alpha-code/types"

export class IpcServer extends EventEmitter<IpcServerEvents> implements AlphaCodeIpcServer {
	private readonly _socketPath: string
	private readonly _log: (...args: unknown[]) => void
	private readonly _clients: Map<string, Socket>
	private readonly _handleConnect = (socket: Socket) => this.onConnect(socket)
	private readonly _handleDisconnect = (socket: Socket) => this.onDisconnect(socket)
	private readonly _handleMessage = (data: unknown, socket: Socket) => this.onMessage(data, socket)
	private readonly _handleStart = () => this.onStart()
	private readonly _handleStartError = (error: unknown) => this.onStartError(error)

	private _isListening = false
	private _isDisposed = false
	private _serverStarted = false
	private _server?: typeof ipc.server

	constructor(
		socketPath: string,
		log = console.log,
		private readonly getExecutionIdentity?: () => Promise<ExecutionIdentity>,
		private readonly options: { capabilities?: Ack["capabilities"] } = {},
	) {
		super()

		this._socketPath = socketPath
		this._log = log
		this._clients = new Map()
	}

	public listen() {
		if (this._isListening || this._isDisposed) {
			return
		}

		ipc.config.silent = true

		// node-ipc 12 prefixes server paths unconditionally on Windows; its client
		// already accepts fully qualified pipe names supplied by the evaluator.
		const pipePrefix = "\\\\.\\pipe\\"
		const transportPath =
			process.platform === "win32" && this.socketPath.startsWith(pipePrefix)
				? this.socketPath.slice(pipePrefix.length)
				: this.socketPath
		ipc.serve(transportPath, this._handleStart)

		const server = (this._server = ipc.server)
		this._isListening = true

		try {
			server.on("error", this._handleStartError)
			server.start()
		} catch (error) {
			this._isListening = false
			this.releaseServer(server)
			throw error
		}
	}

	private onStartError(error: unknown) {
		const server = this._server
		if (!server || this._serverStarted) return

		// node-ipc emits bind errors without a subsequent start event.
		this._isListening = false
		this.releaseServer(server)
		this.log(`[server#listen] bind failed -> ${error instanceof Error ? error.message : String(error)}`)
	}

	private onStart() {
		const server = this._server

		if (!server) {
			return
		}

		this._serverStarted = true
		server.off("error", this._handleStartError)

		if (!this._isListening) {
			this.stopServer(server)
			this.releaseServer(server)
			return
		}

		server.on("connect", this._handleConnect)
		server.on("socket.disconnected", this._handleDisconnect)
		server.on("message", this._handleMessage)
	}

	private detachServerListeners(server: typeof ipc.server, includeStart = false) {
		server.off("connect", this._handleConnect)
		server.off("socket.disconnected", this._handleDisconnect)
		server.off("message", this._handleMessage)

		if (includeStart) {
			server.off("start", this._handleStart)
			if (!this._serverStarted) server.off("error", this._handleStartError)
		}
	}

	private stopServer(server: typeof ipc.server) {
		try {
			server.stop()
		} catch (error) {
			this.log(
				`[server#dispose] error stopping server -> ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	private releaseServer(server: typeof ipc.server) {
		this.detachServerListeners(server, true)
		this._serverStarted = false

		if (this._server === server) {
			this._server = undefined
		}
	}

	private async onConnect(socket: Socket) {
		if (!this._isListening || this._isDisposed) return

		const clientId = crypto.randomBytes(6).toString("hex")
		this._clients.set(clientId, socket)
		this.log(`[server#onConnect] clientId = ${clientId}, # clients = ${this._clients.size}`)
		let executionIdentity: ExecutionIdentity | undefined
		if (this.getExecutionIdentity) {
			try {
				executionIdentity = await this.getExecutionIdentity()
			} catch {
				this.log("[server#onConnect] execution identity unavailable")
			}
		}
		if (this._isDisposed || !this._clients.has(clientId)) return

		this.send(socket, {
			type: IpcMessageType.Ack,
			origin: IpcOrigin.Server,
			data: {
				clientId,
				pid: process.pid,
				ppid: process.ppid,
				...(executionIdentity ? { executionIdentity } : {}),
				...(this.options.capabilities ? { capabilities: this.options.capabilities } : {}),
			},
		})

		this.emit(IpcMessageType.Connect, clientId)
	}

	private onDisconnect(destroyedSocket: Socket) {
		let disconnectedClientId: string | undefined

		for (const [clientId, socket] of this._clients.entries()) {
			if (socket === destroyedSocket) {
				disconnectedClientId = clientId
				this._clients.delete(clientId)
				break
			}
		}

		this.log(`[server#socket.disconnected] clientId = ${disconnectedClientId}, # clients = ${this._clients.size}`)

		if (disconnectedClientId) {
			this.emit(IpcMessageType.Disconnect, disconnectedClientId)
		}
	}

	private onMessage(data: unknown, socket: Socket) {
		if (!this._isListening || this._isDisposed) return

		if (typeof data !== "object") {
			this.log(`[server#onMessage] invalid data type -> ${typeof data}`)
			return
		}

		const result = ipcMessageSchema.safeParse(data)

		if (!result.success) {
			// Validation issues can include received values; keep payload contents out of diagnostics.
			this.log(`[server#onMessage] invalid payload -> ${result.error.issues[0]?.code ?? "unknown"}`)

			return
		}

		const payload = result.data

		if (payload.origin === IpcOrigin.Client) {
			// The claimed reply address must belong to the transport that sent the command.
			if (!socket || this._clients.get(payload.clientId) !== socket) {
				this.log("[server#onMessage] client identity does not match the connected socket")
				return
			}

			this.emit(IpcMessageType.TaskCommand, payload.clientId, payload.data)
		}
	}

	private log(...args: unknown[]) {
		this._log(...args)
	}

	public broadcast(message: IpcMessage) {
		// node-ipc serializes before iterating sockets, even when there are none.
		if (!this._isListening || this._isDisposed || this._clients.size === 0) return
		this._server?.broadcast("message", message)
	}

	public send(client: string | Socket, message: IpcMessage) {
		if (!this._isListening || this._isDisposed) return
		const server = this._server
		if (!server) return

		if (typeof client === "string") {
			const socket = this._clients.get(client)

			if (socket) {
				server.emit(socket, "message", message)
			}
		} else {
			server.emit(client, "message", message)
		}
	}

	public dispose() {
		const server = this._server

		this._isDisposed = true
		this._isListening = false

		if (server) {
			this.detachServerListeners(server)
		}

		for (const socket of this._clients.values()) {
			try {
				socket.destroy()
			} catch (error) {
				this.log(
					`[server#dispose] error destroying client socket -> ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}

		this._clients.clear()

		if (server && this._serverStarted) {
			this.stopServer(server)
			this.releaseServer(server)
		}

		this.removeAllListeners()
	}

	public get socketPath() {
		return this._socketPath
	}

	public get isListening() {
		return this._isListening
	}
}
