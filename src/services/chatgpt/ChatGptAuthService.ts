import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto"
import { createServer, type Server } from "node:http"
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { isDeepStrictEqual } from "node:util"
import * as lockfile from "proper-lockfile"
import type { Memento, SecretStorage } from "vscode"
import type { ChatGptAuthStatus } from "@alpha-code/types"

const ISSUER = "https://auth.openai.com"
const RESOURCE = "https://api.openai.com/v1"
const TOKEN_ENDPOINT = `${ISSUER}/api/accounts/oauth/token`
const SECRET_KEY = "alpha.chatgpt.registrations.v1"
const HOST_KEY = "alpha.chatgpt.hostId.v1"
const DIRECT_SCOPE = "chatgpt.tokens.use.direct"
const SCOPES = `openid profile email offline_access resource.invoke ${DIRECT_SCOPE}`
const REQUEST_TIMEOUT = 30_000
const MAX_CALLBACK_TARGET_LENGTH = 8192

interface Tokens {
	accessToken: string
	refreshToken: string
	idToken: string
	expiresAt: number
	refreshAt: number
	/** Issuer refresh floor, retained separately from the proactive expiry margin. */
	earliestRefreshAt?: number
	scopes: string[]
	/** Written before sending this generation's rotating refresh request. */
	refreshAttemptId?: string
}

interface PendingRotation {
	attemptId: string
	tokens: Tokens
	validated: boolean
}

export interface ChatGptRequestAuthorization {
	readonly accessToken: string
	/** Captures the selected account/session generation for the entire request. */
	readonly signal: AbortSignal
}

interface Registration {
	id: string
	subject: string
	email?: string
	tokens?: Tokens
	availableModelIds?: string[]
}

interface SavedAccounts {
	version: 1
	activeId?: string
	accounts: Registration[]
}

interface SignInAttempt {
	controller: AbortController
	signal: AbortSignal
	operation: Promise<ChatGptAuthStatus>
	accountId?: string
	superseded?: boolean
	revocationConfirmed?: boolean
}

export interface ChatGptAuthDependencies {
	secrets: Pick<SecretStorage, "get" | "store" | "delete"> & Partial<Pick<SecretStorage, "onDidChange">>
	globalState: Pick<Memento, "get" | "update">
	openExternal: (url: string) => PromiseLike<boolean>
	/** Shared per-extension lock marker; contains no credentials. */
	storagePath?: string
	fetch?: typeof fetch
	now?: () => number
}

export interface ChatGptSignInOptions {
	accountId?: string
	newAccount?: boolean
	signal?: AbortSignal
	timeoutMs?: number
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined
}

function sameSecret(left: string, right: string): boolean {
	const a = Buffer.from(left)
	const b = Buffer.from(right)
	return a.length === b.length && timingSafeEqual(a, b)
}

function authError(message: string, code?: string, status?: number): Error {
	return Object.assign(new Error(message), {
		retryable: false,
		...(code ? { code } : {}),
		...(status ? { status } : {}),
	})
}

async function withAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return operation
	signal.throwIfAborted()
	let onAbort!: () => void
	const cancelled = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason)
		signal.addEventListener("abort", onAbort, { once: true })
	})
	try {
		return await Promise.race([operation, cancelled])
	} finally {
		signal.removeEventListener("abort", onAbort)
	}
}

/**
 * App-owned SIWC registrations; never reads Codex/Claude credentials or private endpoints.
 * OAuth lifecycle reviewed against openai/codex 7ac6081 login/server.rs and
 * oauth_session_login_tests.rs on 2026-10-28. The public SIWC dynamic-client flow
 * intentionally differs from Codex's first-party client registration.
 */
export class ChatGptAuthService {
	private static instance?: ChatGptAuthService
	private readonly fetcher: typeof fetch
	private readonly now: () => number
	private readonly lifetime = new AbortController()
	private session = new AbortController()
	private readonly listeners = new Set<(status: ChatGptAuthStatus) => void>()
	private saved: SavedAccounts = { version: 1, accounts: [] }
	private loaded?: Promise<void>
	private writes: Promise<unknown> = Promise.resolve()
	private discovery?: Promise<Record<string, unknown>>
	private readonly refreshes = new Map<string, Promise<string>>()
	private readonly pendingRotations = new Map<string, PendingRotation>()
	private deferredRotationReload?: boolean
	private readonly disconnectedAccounts = new Set<string>()
	private pending?: SignInAttempt
	private readonly signInAttempts = new Set<SignInAttempt>()
	private signOutOperation?: { accountId?: string; completion: Promise<void> }
	private signingOut = false
	private credentialLockRelease?: () => Promise<void>
	private secretSubscription?: { dispose(): void }

	static initialize(dependencies: ChatGptAuthDependencies): ChatGptAuthService {
		return (this.instance ??= new ChatGptAuthService(dependencies))
	}

	static getInstance(): ChatGptAuthService {
		if (!this.instance) throw authError("ChatGPT sign-in is not initialized. Reload Alpha Code and try again.")
		return this.instance
	}

	static tryGetInstance(): ChatGptAuthService | undefined {
		return this.instance
	}

	constructor(private readonly dependencies: ChatGptAuthDependencies) {
		this.fetcher = dependencies.fetch ?? fetch
		this.now = dependencies.now ?? Date.now
		this.secretSubscription = dependencies.secrets.onDidChange?.((event) => {
			if (event.key !== SECRET_KEY || this.lifetime.signal.aborted) return
			if (this.deferredRotationReload !== undefined) this.deferredRotationReload = true
			else this.reloadChangedCredentials()
		})
	}

	private reloadChangedCredentials(): void {
		void this.queueReload().then(
			() => this.emit(),
			() => undefined,
		)
	}

	private resumeRotationReload(): void {
		const reload = this.deferredRotationReload
		this.deferredRotationReload = undefined
		if (reload && !this.lifetime.signal.aborted) this.reloadChangedCredentials()
	}

	onDidChangeStatus(listener: (status: ChatGptAuthStatus) => void): { dispose(): void } {
		this.listeners.add(listener)
		return { dispose: () => this.listeners.delete(listener) }
	}

	async getStatus(): Promise<ChatGptAuthStatus> {
		await this.load()
		return this.status()
	}

	private status(): ChatGptAuthStatus {
		const active = this.saved.accounts.find(({ id }) => id === this.saved.activeId)
		return {
			connected: !this.signingOut && Boolean(active && this.isAccountConnected(active)),
			connecting: Boolean(this.pending && !this.pending.signal.aborted),
			...(active
				? { accountId: active.id, email: active.email, availableModelIds: active.availableModelIds }
				: {}),
			accounts: this.saved.accounts.map((account) => ({
				id: account.id,
				email: account.email,
				connected: this.isAccountConnected(account),
			})),
		}
	}

	private isAccountConnected(account: Registration): boolean {
		return (
			!this.disconnectedAccounts.has(account.id) &&
			Boolean(
				account.tokens?.scopes.includes(DIRECT_SCOPE) &&
					(!account.tokens.refreshAttemptId ||
						this.refreshes.has(account.id) ||
						this.getPendingRotation(account)),
			)
		)
	}

	private emit(): void {
		const status = this.status()
		for (const listener of this.listeners) {
			// A disposed presentation surface cannot interrupt credential persistence.
			try {
				listener(status)
			} catch {
				continue
			}
		}
	}

	private async load(signal?: AbortSignal): Promise<void> {
		let read: Promise<void>
		// A change event can arrive while another read is still pending.
		do {
			signal?.throwIfAborted()
			read = this.loaded ?? this.queueReload()
			await withAbort(read, signal)
		} while (this.loaded !== read)
	}

	private queueReload(): Promise<void> {
		const read = this.writes.then(() => this.reload()).finally(() => this.releaseSettledCredentialLock())
		this.loaded = read
		this.writes = read.catch(() => {
			if (this.loaded === read) this.loaded = undefined
		})
		return read
	}

	private async reload(): Promise<void> {
		const before = this.saved.accounts.find(({ id }) => id === this.saved.activeId)
		const saved = await this.readSavedAccounts().catch((error: unknown) => {
			// Preserve the account labels, but stop using tokens whose current storage state is unknown.
			this.saved = {
				...this.saved,
				accounts: this.saved.accounts.map((account) => ({ ...account, tokens: undefined })),
			}
			this.resetSession(error)
			this.emit()
			throw error
		})
		this.replaceSavedAccounts(saved)
		const after = saved.accounts.find(({ id }) => id === saved.activeId)
		if (
			before?.id !== after?.id ||
			before?.subject !== after?.subject ||
			(before?.tokens?.scopes.includes(DIRECT_SCOPE) && !after?.tokens?.scopes.includes(DIRECT_SCOPE))
		)
			this.resetSession()
	}

	private async readSavedAccounts(): Promise<SavedAccounts> {
		let raw: string | undefined
		try {
			raw = await this.dependencies.secrets.get(SECRET_KEY)
		} catch {
			throw authError("Could not read saved ChatGPT credentials. Check system credential storage and try again.")
		}
		if (!raw) return { version: 1, accounts: [] }
		try {
			const parsed: unknown = JSON.parse(raw)
			const source = record(parsed)
			if (source?.version !== 1 || !Array.isArray(source.accounts)) throw new Error()
			const accounts: Registration[] = source.accounts.map((candidate: unknown) => {
				const item = record(candidate)
				const id = text(item?.id)
				const subject = text(item?.subject)
				if (!id || !subject) throw new Error()
				const tokens = record(item?.tokens)
				if (
					tokens &&
					(!text(tokens.accessToken) ||
						!text(tokens.refreshToken) ||
						!text(tokens.idToken) ||
						typeof tokens.expiresAt !== "number" ||
						!Number.isFinite(tokens.expiresAt) ||
						typeof tokens.refreshAt !== "number" ||
						!Number.isFinite(tokens.refreshAt) ||
						(tokens.earliestRefreshAt !== undefined &&
							(typeof tokens.earliestRefreshAt !== "number" ||
								!Number.isFinite(tokens.earliestRefreshAt) ||
								tokens.earliestRefreshAt < 0)) ||
						(tokens.refreshAttemptId !== undefined &&
							(typeof tokens.refreshAttemptId !== "string" ||
								!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tokens.refreshAttemptId))) ||
						!Array.isArray(tokens.scopes) ||
						!tokens.scopes.every((scope) => typeof scope === "string"))
				)
					throw new Error()
				return {
					id,
					subject,
					email: text(item?.email),
					...(tokens ? { tokens: tokens as unknown as Tokens } : {}),
					...(Array.isArray(item?.availableModelIds) &&
					item.availableModelIds.every((id) => typeof id === "string")
						? { availableModelIds: item.availableModelIds as string[] }
						: {}),
				}
			})
			if (new Set(accounts.map(({ id }) => id)).size !== accounts.length) throw new Error()
			return { version: 1, accounts, activeId: text(source.activeId) }
		} catch {
			throw authError("Saved ChatGPT sign-in data is invalid. Sign out and connect again.")
		}
	}

	private replaceSavedAccounts(saved: SavedAccounts): void {
		this.saved = saved
		for (const [id, rotation] of this.pendingRotations) {
			if (
				!saved.accounts.some(
					(account) => account.id === id && account.tokens?.refreshAttemptId === rotation.attemptId,
				)
			)
				this.pendingRotations.delete(id)
		}
		if (!this.disconnectedAccounts.size) return
		// Retain a local disconnect while storage can still contain the invalidated login.
		// A durable clear makes a later login with the same registration eligible again.
		const storedLogins = new Set(saved.accounts.filter(({ tokens }) => tokens).map(({ id }) => id))
		for (const id of this.disconnectedAccounts) {
			if (!storedLogins.has(id)) this.disconnectedAccounts.delete(id)
		}
	}

	private mutate(update: (saved: SavedAccounts) => SavedAccounts, onCommit?: () => void): Promise<void> {
		return this.credentialTransaction(() => this.commit(update, onCommit))
	}

	private async commit(update: (saved: SavedAccounts) => SavedAccounts, onCommit?: () => void): Promise<void> {
		const next = update(this.saved)
		const serialized = JSON.stringify(next)
		try {
			await this.dependencies.secrets.store(SECRET_KEY, serialized)
		} catch {
			// An exact readback while holding the credential lock can settle a lost storage acknowledgement.
			const observed = await Promise.resolve()
				.then(() => this.dependencies.secrets.get(SECRET_KEY))
				.catch(() => undefined)
			if (observed !== serialized)
				throw authError(
					"Could not save ChatGPT credentials. Check your system credential storage and try again.",
				)
		}
		this.replaceSavedAccounts(next)
		onCommit?.()
		this.emit()
	}

	private credentialTransaction<T>(work: () => Promise<T>, allowCorrupt = false): Promise<T> {
		const operation = this.writes.then(async () => {
			this.lifetime.signal.throwIfAborted()
			if (!this.credentialLockRelease && this.dependencies.storagePath) {
				await mkdir(dirname(this.dependencies.storagePath), { recursive: true })
				try {
					this.credentialLockRelease = await this.acquireCredentialLock(this.dependencies.storagePath)
				} catch (error) {
					this.lifetime.signal.throwIfAborted()
					throw authError(
						"ChatGPT credentials are busy in another window. Wait for its sign-in or refresh to finish and try again.",
						typeof record(error)?.code === "string" ? (record(error)!.code as string) : undefined,
					)
				}
			}
			try {
				const read = this.loaded
				try {
					await this.reload()
				} catch (error) {
					if (this.loaded === read) this.loaded = undefined
					if (!allowCorrupt) throw error
					this.saved = { version: 1, accounts: [] }
				}
				return await work()
			} finally {
				await this.releaseSettledCredentialLock()
			}
		})
		this.writes = operation.catch(() => undefined)
		return operation
	}

	private async releaseSettledCredentialLock(): Promise<void> {
		// Leave a validated replacement in its owning window until storage confirms it.
		if (this.lifetime.signal.aborted || ![...this.pendingRotations.values()].some(({ validated }) => validated))
			await this.releaseCredentialLock()
	}

	private async acquireCredentialLock(storagePath: string): Promise<() => Promise<void>> {
		for (let attempt = 0; attempt <= 120; attempt++) {
			this.lifetime.signal.throwIfAborted()
			try {
				const release = await lockfile.lock(storagePath, {
					realpath: false,
					stale: 90_000,
					update: 10_000,
					retries: 0,
					onCompromised: () => {
						const error = authError(
							"ChatGPT credential ownership was lost. Reload Alpha Code before signing in again.",
						)
						this.lifetime.abort(error)
						this.session.abort(error)
					},
				})
				if (this.lifetime.signal.aborted) {
					await release()
					throw this.lifetime.signal.reason
				}
				return release
			} catch (error) {
				if (record(error)?.code !== "ELOCKED" || attempt === 120) throw error
			}
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await withAbort(
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 250)
					}),
					this.lifetime.signal,
				)
			} finally {
				clearTimeout(timer)
			}
		}
		throw authError("ChatGPT credential ownership could not be acquired.")
	}

	private async releaseCredentialLock(): Promise<void> {
		const release = this.credentialLockRelease
		this.credentialLockRelease = undefined
		if (release)
			await release().catch(() => {
				const error = authError("ChatGPT credential ownership could not be released. Reload Alpha Code.")
				this.lifetime.abort(error)
				this.session.abort(error)
			})
	}

	private async request(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<unknown> {
		const timeout = new AbortController()
		const timer = setTimeout(
			() => timeout.abort(new DOMException("ChatGPT request timed out", "TimeoutError")),
			REQUEST_TIMEOUT,
		)
		const linked = AbortSignal.any([this.lifetime.signal, timeout.signal, ...(signal ? [signal] : [])])
		try {
			linked.throwIfAborted()
			const response = await withAbort(
				Promise.resolve(this.fetcher(url, { ...init, redirect: "error", signal: linked })),
				linked,
			)
			const body = await withAbort(response.text(), linked)
			if (body.length > 1_000_000) throw authError("ChatGPT returned an oversized authentication response.")
			let value: unknown
			try {
				value = body ? JSON.parse(body) : undefined
			} catch {
				throw authError("ChatGPT returned an invalid authentication response.", undefined, response.status)
			}
			if (!response.ok) {
				const code = text(record(value)?.error)
				throw authError(
					`ChatGPT authentication request failed (HTTP ${response.status}). Please try signing in again.`,
					code && /^[a-z_]{1,80}$/.test(code) ? code : undefined,
					response.status,
				)
			}
			return value
		} catch (error) {
			if (linked.aborted) throw linked.reason
			if (error instanceof Error && "retryable" in error) throw error
			throw authError("Could not connect to ChatGPT. Check your connection and try again.")
		} finally {
			clearTimeout(timer)
		}
	}

	private getDiscovery(): Promise<Record<string, unknown>> {
		return (this.discovery ??= this.request(`${ISSUER}/.well-known/openid-configuration`)
			.then((value) => {
				const source = record(value)
				if (source?.issuer !== ISSUER) throw authError("ChatGPT identity discovery returned an invalid issuer.")
				return source
			})
			.catch((error) => {
				this.discovery = undefined
				throw error
			}))
	}

	private trustedEndpoint(value: unknown): string {
		const url = typeof value === "string" ? new URL(value) : undefined
		if (!url || url.origin !== ISSUER || url.username || url.password || url.hash) {
			throw authError("ChatGPT identity discovery returned an invalid endpoint.")
		}
		return url.href
	}

	private async validateIdentity(
		idToken: string,
		clientId: string,
		nonce?: string,
	): Promise<{ subject: string; email?: string }> {
		try {
			if (idToken.length > 65_536) throw new Error()
			const [headerPart, payloadPart, signaturePart, extra] = idToken.split(".")
			if (!headerPart || !payloadPart || !signaturePart || extra !== undefined) throw new Error()
			const header = record(JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")))
			const claims = record(JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")))
			if (header?.alg !== "RS256" || !text(header.kid) || !claims) throw new Error()
			const discovery = await this.getDiscovery()
			const jwks = record(await this.request(this.trustedEndpoint(discovery.jwks_uri)))
			if (!Array.isArray(jwks?.keys) || jwks.keys.length > 100) throw new Error()
			const matches = jwks.keys.filter((candidate: unknown) => {
				const key = record(candidate)
				return (
					key !== undefined &&
					key.kid === header.kid &&
					key.kty === "RSA" &&
					(!key.alg || key.alg === "RS256") &&
					(!key.use || key.use === "sig")
				)
			})
			if (matches.length !== 1) throw new Error()
			const key = createPublicKey({ key: matches[0], format: "jwk" })
			if (
				!verify(
					"RSA-SHA256",
					Buffer.from(`${headerPart}.${payloadPart}`),
					key,
					Buffer.from(signaturePart, "base64url"),
				)
			)
				throw new Error()
			const audience = claims.aud
			const audiences = typeof audience === "string" ? [audience] : Array.isArray(audience) ? audience : []
			if (
				claims.iss !== ISSUER ||
				!audiences.includes(clientId) ||
				(audiences.length > 1 && claims.azp !== clientId) ||
				typeof claims.exp !== "number" ||
				!Number.isFinite(claims.exp) ||
				claims.exp * 1000 <= this.now() ||
				(typeof claims.nbf === "number" && claims.nbf * 1000 > this.now() + 60_000) ||
				!text(claims.sub) ||
				(nonce !== undefined && (typeof claims.nonce !== "string" || !sameSecret(claims.nonce, nonce)))
			)
				throw new Error()
			return { subject: claims.sub as string, ...(text(claims.email) ? { email: claims.email as string } : {}) }
		} catch {
			throw authError("ChatGPT identity validation failed. Please sign in again.")
		}
	}

	private parseTokens(value: unknown, previous?: Tokens): Tokens {
		const source = record(value)
		const accessToken = text(source?.access_token)
		const refreshToken = text(source?.refresh_token)
		const idToken = text(source?.id_token) ?? previous?.idToken
		const expires = source?.expires_in
		const scopes = typeof source?.scope === "string" ? source.scope.split(/\s+/).filter(Boolean) : previous?.scopes
		if (
			!accessToken ||
			!refreshToken ||
			!idToken ||
			!scopes ||
			source?.token_type?.toString().toLowerCase() !== "bearer" ||
			typeof expires !== "number" ||
			!Number.isFinite(expires) ||
			expires <= 0
		) {
			throw authError("ChatGPT returned incomplete credentials. Please sign in again.")
		}
		const expiresAt = this.now() + expires * 1000
		const earliest = typeof source?.earliest_refresh_at === "number" ? source.earliest_refresh_at * 1000 : 0
		if (!Number.isFinite(expiresAt) || !Number.isFinite(earliest) || earliest < 0)
			throw authError("ChatGPT returned an invalid credential expiry.")
		return {
			accessToken,
			refreshToken,
			idToken,
			scopes,
			expiresAt,
			refreshAt: Math.max(expiresAt - 60_000, earliest),
			earliestRefreshAt: earliest,
		}
	}

	private async hostId(): Promise<string> {
		const existing = this.dependencies.globalState.get<string>(HOST_KEY)
		if (existing && /^urn:(uuid:|ietf:params:oauth:jwk-thumbprint:)/.test(existing)) return existing
		const id = `urn:uuid:${randomUUID()}`
		await this.dependencies.globalState.update(HOST_KEY, id)
		return id
	}

	async signIn(options: ChatGptSignInOptions = {}): Promise<ChatGptAuthStatus> {
		this.lifetime.signal.throwIfAborted()
		options.signal?.throwIfAborted()
		if (this.signingOut) throw authError("Wait for ChatGPT sign-out to finish.")
		if (this.pending && !this.pending.signal.aborted) return withAbort(this.pending.operation, options.signal)
		const controller = new AbortController()
		const signal = AbortSignal.any([
			controller.signal,
			this.lifetime.signal,
			...(options.signal ? [options.signal] : []),
		])
		const timeoutMs = options.timeoutMs ?? 180_000
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw authError("ChatGPT sign-in timeout must be positive.")
		const timer = setTimeout(
			() => controller.abort(new DOMException("ChatGPT sign-in timed out", "TimeoutError")),
			timeoutMs,
		)
		const attempt: SignInAttempt = { controller, signal, operation: Promise.resolve(this.status()) }
		this.pending = attempt
		this.signInAttempts.add(attempt)
		attempt.operation = this.performSignIn(options, attempt).finally(() => {
			clearTimeout(timer)
			this.signInAttempts.delete(attempt)
			if (this.pending === attempt) this.pending = undefined
			this.emit()
		})
		this.emit()
		try {
			return await withAbort(attempt.operation, signal)
		} finally {
			if (signal.aborted) this.emit()
		}
	}

	private async performSignIn(options: ChatGptSignInOptions, attempt: SignInAttempt): Promise<ChatGptAuthStatus> {
		const { signal } = attempt
		await withAbort(this.load(), signal)
		signal.throwIfAborted()
		const id = options.accountId ?? this.saved.activeId
		const previous = options.newAccount ? undefined : this.saved.accounts.find((account) => account.id === id)
		if (options.accountId && !previous && !options.newAccount)
			throw authError("Saved ChatGPT account was not found.")
		const state = randomBytes(32).toString("base64url")
		const nonce = randomBytes(32).toString("base64url")
		const verifier = randomBytes(48).toString("base64url")
		let server: Server | undefined
		let close!: () => void
		try {
			const callback = new Promise<URL>((resolve, reject) => {
				server = createServer((request, response) => {
					let url: URL
					try {
						const target = request.url
						if (
							!target ||
							target.length > MAX_CALLBACK_TARGET_LENGTH ||
							!target.startsWith("/") ||
							target.startsWith("//") ||
							/[\s\\#]/u.test(target)
						)
							throw new Error()
						url = new URL(target, "http://127.0.0.1")
						if (url.origin !== "http://127.0.0.1") throw new Error()
					} catch {
						response.writeHead(400).end("Invalid sign-in callback request.")
						return
					}
					if (request.method !== "GET" || url.pathname !== "/auth/callback") {
						response.writeHead(404).end()
						return
					}
					if (
						url.searchParams.getAll("state").length !== 1 ||
						!sameSecret(url.searchParams.get("state") ?? "", state)
					) {
						response.writeHead(400).end("Invalid sign-in state. Return to Alpha Code.")
						return
					}
					response.setHeader("Content-Type", "text/plain; charset=utf-8")
					response.setHeader("Cache-Control", "no-store")
					response.setHeader("Content-Security-Policy", "default-src 'none'")
					response.writeHead(200).end("Sign-in received. You can return to Alpha Code.")
					resolve(url)
				})
				server.on("error", () => reject(authError("Could not start the ChatGPT sign-in callback listener.")))
			})
			void callback.catch(() => undefined)
			close = () => {
				server?.close()
				server?.closeAllConnections()
			}
			signal.addEventListener("abort", close, { once: true })
			await withAbort(
				new Promise<void>((resolve, reject) => {
					server!.once("error", reject)
					server!.listen(0, "127.0.0.1", resolve)
				}),
				signal,
			)
			signal.throwIfAborted()
			const address = server!.address()
			if (!address || typeof address === "string") throw authError("ChatGPT callback listener did not start.")
			const redirect = `http://127.0.0.1:${address.port}/auth/callback`
			const authorize = new URL(`${ISSUER}/api/accounts/authorize`)
			const parameters: Record<string, string> = {
				client_id: previous?.id ?? "dynamic_agent_client",
				ext_agent_host_id: await this.hostId(),
				response_type: "code",
				redirect_uri: redirect,
				scope: SCOPES,
				resource: RESOURCE,
				state,
				nonce,
				code_challenge_method: "S256",
				code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			}
			if (!previous) parameters.agent_name_hint = "Alpha Code"
			if (previous?.tokens?.idToken) parameters.id_token_hint = previous.tokens.idToken
			if (previous?.email) parameters.login_hint = previous.email
			if (previous?.tokens && !previous.tokens.scopes.includes(DIRECT_SCOPE)) parameters.prompt = "consent"
			for (const [key, value] of Object.entries(parameters)) authorize.searchParams.set(key, value)
			let opened: boolean
			try {
				signal.throwIfAborted()
				opened = await withAbort(Promise.resolve(this.dependencies.openExternal(authorize.href)), signal)
			} catch {
				signal.throwIfAborted()
				throw authError("Could not open your browser for ChatGPT sign-in.")
			}
			if (!opened) {
				throw authError("Could not open your browser for ChatGPT sign-in.")
			}
			const returned = await withAbort(callback, signal)
			close()
			signal.throwIfAborted()
			if (returned.searchParams.has("error"))
				throw authError("ChatGPT sign-in was declined. Enable ChatGPT plan usage to connect.")
			const clientId = returned.searchParams.get("client_id") ?? previous?.id
			const code = returned.searchParams.get("code")
			if (
				!clientId ||
				clientId === "dynamic_agent_client" ||
				!/^[A-Za-z0-9_.-]{1,256}$/.test(clientId) ||
				!code ||
				returned.searchParams.getAll("code").length !== 1 ||
				returned.searchParams.getAll("client_id").length > 1 ||
				(previous && clientId !== previous.id)
			) {
				throw authError("ChatGPT registration did not return the expected client identity.")
			}
			attempt.accountId = clientId
			// Let an admitted exchange finish so cancellation can revoke the returned credentials.
			const result = await this.request(TOKEN_ENDPOINT, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: clientId,
					code,
					code_verifier: verifier,
					redirect_uri: redirect,
					resource: RESOURCE,
				}),
			})
			const tokens = this.parseTokens(result)
			const identity = await this.validateIdentity(tokens.idToken, clientId, nonce)
			if (previous && previous.subject !== identity.subject)
				throw authError("ChatGPT returned a different account. Add it as a new account instead.")
			const account: Registration = { id: clientId, ...identity, tokens }
			await this.refreshes.get(clientId)?.catch(() => undefined)
			const catalogSession = await this.credentialTransaction(async () => {
				if (attempt.superseded) return
				// As in Codex 91a93b32 login/server.rs, claim the callback at the storage boundary.
				// Alpha also revokes late exchanges without making them usable by another window.
				if (signal.aborted) {
					const current = this.saved.accounts.find(({ id }) => id === clientId)?.tokens
					if (!current || !sameSecret(current.refreshToken, tokens.refreshToken)) {
						attempt.revocationConfirmed = await this.revoke(account)
					}
					return
				}
				let committedSession: AbortSignal | undefined
				await this.commit(
					(saved) => ({
						...saved,
						accounts: [...saved.accounts.filter(({ id }) => id !== account.id), account],
						activeId: account.id,
					}),
					() => {
						// A superseded callback must not revoke a newer login for the same registration.
						for (const earlier of this.signInAttempts) {
							if (earlier === attempt) break
							if (earlier.accountId === clientId) earlier.superseded = true
						}
						this.pendingRotations.delete(clientId)
						this.disconnectedAccounts.delete(clientId)
						this.resetSession()
						committedSession = this.session.signal
					},
				)
				return committedSession
			})
			signal.throwIfAborted()
			if (!tokens.scopes.includes(DIRECT_SCOPE))
				throw authError(
					"ChatGPT plan usage was not enabled. Sign in again to enable it, or choose an API-key provider.",
				)
			if (catalogSession) await this.loadCatalog(account, AbortSignal.any([catalogSession, signal]))
			return this.status()
		} finally {
			if (close) {
				signal.removeEventListener("abort", close)
				close()
			}
		}
	}

	cancelSignIn(): void {
		this.pending?.controller.abort(new DOMException("ChatGPT sign-in cancelled", "AbortError"))
		this.emit()
	}

	private cancelAllSignIns(): SignInAttempt[] {
		// Cancellation ends the caller's wait before an exchanged credential set
		// finishes persisting. Cleanup must join those older workers too.
		const attempts = [...this.signInAttempts]
		for (const attempt of attempts)
			attempt.controller.abort(new DOMException("ChatGPT sign-in cancelled", "AbortError"))
		return attempts
	}

	private resetSession(
		reason: unknown = new DOMException("ChatGPT account changed or signed out", "AbortError"),
	): void {
		this.session.abort(reason)
		this.session = new AbortController()
	}

	private async loadCatalog(account: Registration, signal: AbortSignal): Promise<void> {
		const { id, subject, tokens } = account
		if (!tokens) return
		const source = record(
			await this.request(
				`${RESOURCE}/models`,
				{ headers: { Authorization: `Bearer ${tokens.accessToken}` } },
				signal,
			),
		)
		if (!Array.isArray(source?.models)) throw authError("ChatGPT returned an invalid account model catalog.")
		const ids = source.models.flatMap((candidate: unknown) => {
			const model = record(candidate)
			return model?.visibility === "list" && text(model.slug) ? [model.slug as string] : []
		})
		await this.credentialTransaction(async () => {
			// The request can settle while a selection or credential rotation holds the write lock.
			if (signal.aborted || this.saved.activeId !== id || this.disconnectedAccounts.has(id)) return
			const current = this.saved.accounts.find((item) => item.id === id)
			if (current?.subject !== subject || !isDeepStrictEqual(current.tokens, tokens)) return
			await this.commit((saved) => ({
				...saved,
				accounts: saved.accounts.map((item) => (item.id === id ? { ...item, availableModelIds: ids } : item)),
			}))
		})
	}

	async selectAccount(accountId: string): Promise<ChatGptAuthStatus> {
		await this.load()
		if (this.signingOut) throw authError("Wait for ChatGPT sign-out to finish.")
		if (!this.saved.accounts.some(({ id }) => id === accountId))
			throw authError("Saved ChatGPT account was not found.")
		this.cancelSignIn()
		this.resetSession()
		let session = this.session.signal
		await this.mutate(
			(saved) => {
				if (!saved.accounts.some(({ id }) => id === accountId))
					throw authError("Saved ChatGPT account was not found.")
				return { ...saved, activeId: accountId }
			},
			() => {
				this.resetSession()
				session = this.session.signal
			},
		)
		const account = this.saved.accounts.find(({ id }) => id === accountId)
		if (account && this.isAccountConnected(account)) {
			const { accessToken } = await this.authorizeRequest(session)
			const current = this.saved.accounts.find(({ id }) => id === accountId)
			if (current?.tokens?.accessToken === accessToken) await this.loadCatalog(current, session)
		}
		return this.status()
	}

	async authorizeRequest(signal?: AbortSignal): Promise<ChatGptRequestAuthorization> {
		await this.load(signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal)
		signal?.throwIfAborted()
		this.lifetime.signal.throwIfAborted()
		const session = this.session.signal
		const account = this.saved.accounts.find(({ id }) => id === this.saved.activeId)
		if (
			this.signingOut ||
			!account?.tokens?.scopes.includes(DIRECT_SCOPE) ||
			this.disconnectedAccounts.has(account.id)
		)
			throw authError("Sign in with ChatGPT and enable plan usage before starting a request.")
		const accessToken =
			!account.tokens.refreshAttemptId &&
			account.tokens.refreshAt > this.now() &&
			account.tokens.expiresAt > this.now()
				? account.tokens.accessToken
				: await withAbort(this.refresh(account), AbortSignal.any([session, ...(signal ? [signal] : [])]))
		session.throwIfAborted()
		signal?.throwIfAborted()
		return { accessToken, signal: session }
	}

	/** One admission recovery; account changes cannot redirect a rejected request. */
	async recoverUnauthorizedRequest(
		authorization: ChatGptRequestAuthorization,
		signal?: AbortSignal,
	): Promise<ChatGptRequestAuthorization> {
		const requestSignal = signal ? AbortSignal.any([authorization.signal, signal]) : authorization.signal
		await this.load(requestSignal)
		signal?.throwIfAborted()
		this.lifetime.signal.throwIfAborted()
		this.assertAuthorizationCurrent(authorization)
		const account = this.saved.accounts.find(({ id }) => id === this.saved.activeId)
		if (
			this.signingOut ||
			!account?.tokens?.scopes.includes(DIRECT_SCOPE) ||
			this.disconnectedAccounts.has(account.id)
		)
			throw authError("Sign in with ChatGPT before starting a request.")
		const accessToken = await withAbort(this.refresh(account, authorization), requestSignal)
		signal?.throwIfAborted()
		this.assertAuthorizationCurrent(authorization)
		return { accessToken, signal: authorization.signal }
	}

	private assertAuthorizationCurrent(authorization: ChatGptRequestAuthorization): void {
		authorization.signal.throwIfAborted()
		if (authorization.signal !== this.session.signal)
			throw authError("The ChatGPT account session changed. Retry with the selected account.")
	}

	async getAccessToken(signal?: AbortSignal): Promise<string> {
		return (await this.authorizeRequest(signal)).accessToken
	}

	private getPendingRotation(account: Registration): PendingRotation | undefined {
		const rotation = this.pendingRotations.get(account.id)
		return rotation?.attemptId === account.tokens?.refreshAttemptId ? rotation : undefined
	}

	private refresh(account: Registration, rejected?: ChatGptRequestAuthorization): Promise<string> {
		const pending = this.refreshes.get(account.id)
		if (pending) return pending
		const operation = this.credentialTransaction(async () => {
			if (rejected) this.assertAuthorizationCurrent(rejected)
			if (this.saved.activeId !== account.id)
				throw authError("The active ChatGPT account changed. Retry with the selected account.")
			const current = this.saved.accounts.find(({ id }) => id === account.id)
			if (!current?.tokens?.scopes.includes(DIRECT_SCOPE) || this.disconnectedAccounts.has(account.id))
				throw authError("Sign in with ChatGPT before starting a request.")
			const previous = current.tokens
			let rotation = this.getPendingRotation(current)
			if (previous.refreshAttemptId && !rotation) {
				throw authError(
					"ChatGPT token refresh could not be confirmed. Sign in again to reconnect.",
					"chatgpt_refresh_unconfirmed",
				)
			}
			if (!rotation && previous.expiresAt > this.now() && previous.refreshAt > this.now()) {
				// Another window's replacement is usable without rotating it again. Legacy
				// token sets did not retain the issuer floor, so keep their scheduled bound.
				const rejectedCurrentToken = rejected && sameSecret(previous.accessToken, rejected.accessToken)
				if (!rejectedCurrentToken || (previous.earliestRefreshAt ?? previous.refreshAt) > this.now())
					return previous.accessToken
			}
			// The marker write holds the credential lock. Its change notification must not prevent
			// account selection or sign-out from cancelling callers while the exchange is pending.
			this.deferredRotationReload = false
			try {
				if (!rotation) {
					// Codex's auth manager records the attempted generation before exchange (reviewed 2026-11-21).
					// Keep the marker in secure storage so another Alpha host cannot replay a lost response.
					const attemptId = randomUUID()
					await this.commit((saved) => ({
						...saved,
						accounts: saved.accounts.map((item) =>
							item.id === account.id
								? { ...item, tokens: { ...previous, refreshAttemptId: attemptId } }
								: item,
						),
					}))
					const result = await this.request(TOKEN_ENDPOINT, {
						method: "POST",
						headers: { "Content-Type": "application/x-www-form-urlencoded" },
						body: new URLSearchParams({
							grant_type: "refresh_token",
							client_id: account.id,
							refresh_token: previous.refreshToken,
							resource: RESOURCE,
						}),
					})
					const tokens = this.parseTokens(result, previous)
					rotation = { attemptId, tokens, validated: tokens.idToken === previous.idToken }
					this.pendingRotations.set(account.id, rotation)
				}
				const { tokens } = rotation
				if (!rotation.validated) {
					const identity = await this.validateIdentity(tokens.idToken, account.id)
					if (identity.subject !== account.subject) {
						this.pendingRotations.delete(account.id)
						throw authError("ChatGPT refreshed a different account identity. Sign in again.")
					}
					rotation.validated = true
				}
				await this.commit((saved) => ({
					...saved,
					accounts: saved.accounts.map((item) => (item.id === account.id ? { ...item, tokens } : item)),
				}))
				if (!tokens.scopes.includes(DIRECT_SCOPE))
					throw authError("ChatGPT plan usage is no longer enabled. Sign in again.")
				return tokens.accessToken
			} catch (error) {
				const code = record(error)?.code
				if (
					typeof code === "string" &&
					[
						"invalid_grant",
						"invalid_refresh_token",
						"token_expired",
						"refresh_token_expired",
						"refresh_token_invalidated",
						"refresh_token_reused",
					].includes(code)
				) {
					this.disconnectedAccounts.add(account.id)
					if (this.saved.activeId === account.id) this.resetSession(error)
					await this.commit((saved) => ({
						...saved,
						accounts: saved.accounts.map((item) =>
							item.id === account.id ? { ...item, tokens: undefined } : item,
						),
					}))
				}
				throw error
			} finally {
				this.resumeRotationReload()
			}
		}).finally(() => {
			this.refreshes.delete(account.id)
			if (this.saved.accounts.some((item) => item.id === account.id && item.tokens?.refreshAttemptId)) this.emit()
		})
		this.refreshes.set(account.id, operation)
		return operation
	}

	signOut(expectedAccountId?: string): Promise<void> {
		if (this.signOutOperation) {
			if (expectedAccountId === undefined || expectedAccountId === this.signOutOperation.accountId)
				return this.signOutOperation.completion
			return Promise.reject(authError("Wait for ChatGPT sign-out to finish."))
		}
		const completion = this.performSignOut(expectedAccountId).finally(() => {
			this.signOutOperation = undefined
		})
		this.signOutOperation = { accountId: expectedAccountId, completion }
		return completion
	}

	private async performSignOut(expectedAccountId?: string): Promise<void> {
		const assertAccount = () => {
			if (expectedAccountId !== undefined && this.saved.activeId !== expectedAccountId) {
				throw authError(
					"The active ChatGPT account changed before sign-out.",
					"chatgpt_sign_out_account_changed",
				)
			}
		}
		assertAccount()
		this.cancelSignIn()
		await this.load()
		assertAccount()
		this.signingOut = true
		const attempts = this.cancelAllSignIns()
		this.resetSession()
		this.emit()
		const accountId = expectedAccountId ?? this.saved.activeId
		let confirmed = true
		try {
			await Promise.allSettled(attempts.map(({ operation }) => operation))
			confirmed = attempts.every((attempt) => attempt.revocationConfirmed !== false)
			const ids = new Set([accountId, ...attempts.map(({ accountId }) => accountId)])
			for (const id of ids) if (id) await this.refreshes.get(id)?.catch(() => undefined)
			await this.credentialTransaction(async () => {
				// A different window may have changed selection while we joined local exchanges.
				assertAccount()
				for (const id of ids) {
					if (!id) continue
					this.disconnectedAccounts.add(id)
					const account = this.saved.accounts.find((account) => account.id === id)
					if (account?.tokens) confirmed = (await this.revoke(account)) && confirmed
				}
				await this.commit((saved) => ({
					...saved,
					accounts: saved.accounts.map((account) =>
						ids.has(account.id) ? { ...account, tokens: undefined } : account,
					),
				}))
				for (const id of ids) if (id) this.pendingRotations.delete(id)
			})
		} finally {
			this.signingOut = false
			this.emit()
		}
		if (!confirmed)
			throw authError(
				"Signed out locally. Remote revocation was not confirmed; disconnect Alpha Code in ChatGPT Settings to end the remote session.",
				"chatgpt_revocation_unconfirmed",
			)
	}

	private async revoke(account: Registration): Promise<boolean> {
		const rotation = this.getPendingRotation(account)
		const tokens = rotation?.validated ? rotation.tokens : account.tokens
		if (!tokens) return true
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const discovery = await this.getDiscovery()
				await this.request(this.trustedEndpoint(discovery.revocation_endpoint), {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						token: tokens.refreshToken,
						token_type_hint: "refresh_token",
						client_id: account.id,
					}),
				})
				// The old token may already have been consumed, so its revocation cannot confirm the unknown replacement.
				return !tokens.refreshAttemptId
			} catch (error) {
				const status = record(error)?.status
				if (this.lifetime.signal.aborted || (typeof status === "number" && status < 500)) break
				if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt))
			}
		}
		return false
	}

	async resetAccounts(): Promise<void> {
		await this.signOutOperation?.completion.catch(() => undefined)
		this.cancelSignIn()
		await this.load().catch(() => {
			this.saved = { version: 1, accounts: [] }
		})
		this.signingOut = true
		const attempts = this.cancelAllSignIns()
		for (const account of this.saved.accounts) this.disconnectedAccounts.add(account.id)
		this.resetSession()
		this.emit()
		try {
			await Promise.allSettled(attempts.map(({ operation }) => operation))
			for (const account of this.saved.accounts) this.disconnectedAccounts.add(account.id)
			await Promise.allSettled(this.refreshes.values())
			await this.credentialTransaction(async () => {
				for (const account of this.saved.accounts) await this.revoke(account)
				try {
					await this.dependencies.secrets.delete(SECRET_KEY)
				} catch {
					throw authError(
						"Could not clear saved ChatGPT credentials. Check system credential storage and try again.",
					)
				}
				this.saved = { version: 1, accounts: [] }
				this.loaded ??= Promise.resolve()
				this.pendingRotations.clear()
				this.disconnectedAccounts.clear()
			}, true)
		} finally {
			this.signingOut = false
			this.emit()
		}
	}

	async dispose(): Promise<void> {
		this.cancelSignIn()
		const attempts = this.cancelAllSignIns()
		this.lifetime.abort(new DOMException("ChatGPT sign-in service disposed", "AbortError"))
		this.session.abort(this.lifetime.signal.reason)
		this.listeners.clear()
		this.secretSubscription?.dispose()
		if (ChatGptAuthService.instance === this) ChatGptAuthService.instance = undefined
		await Promise.allSettled(attempts.map(({ operation }) => operation))
		await this.writes
		await this.releaseCredentialLock()
	}
}
