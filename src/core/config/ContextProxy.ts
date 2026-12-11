import * as vscode from "vscode"

import {
	PROVIDER_SETTINGS_KEYS,
	GLOBAL_SETTINGS_KEYS,
	SECRET_STATE_KEYS,
	GLOBAL_STATE_KEYS,
	type ProviderSettings,
	type GlobalSettings,
	type SecretState,
	type GlobalState,
	type AlphaCodeSettings,
	providerSettingsSchema,
	persistedProviderSettingsSchema,
	globalSettingsSchema,
	languagesSchema,
	isSecretStateKey,
	isGlobalStateKey,
	isProviderName,
	isRetiredProvider,
	RETIRED_SUBAGENT_SETTING_KEYS,
} from "@alpha-code/types"

import { logger } from "../../utils/logging"
import { DEFAULT_CONDENSING_PROMPT } from "../../shared/condense-prompt"

type GlobalStateKey = keyof GlobalState
type SecretStateKey = keyof SecretState
type AlphaCodeSettingsKey = keyof AlphaCodeSettings

const PASS_THROUGH_STATE_KEYS = ["taskHistory"]

export const isPassThroughStateKey = (key: string) => PASS_THROUGH_STATE_KEYS.includes(key)

const globalSettingsExportSchema = globalSettingsSchema.omit({
	taskHistory: true,
	listApiConfigMeta: true,
	currentApiConfigName: true,
})
const globalSettingsExportKeys = globalSettingsExportSchema
	.keyof()
	.options.filter((key) => !RETIRED_SUBAGENT_SETTING_KEYS.includes(key))

export class ContextProxy {
	private static readonly credentialLocks = new WeakMap<vscode.ExtensionContext["secrets"], Promise<void>>()
	private static readonly openAiHeadersSecretKey = "openAiHeaders"
	private readonly originalContext: vscode.ExtensionContext

	private stateCache: GlobalState
	private readonly globalStateWrites = new Map<GlobalStateKey, Promise<void>>()
	private readonly committedGlobalState = new Map<GlobalStateKey, GlobalState[GlobalStateKey]>()
	private globalStateGeneration = 0
	private secretCache: SecretState
	private readonly secretReads = new Map<SecretStateKey, symbol>()
	private readonly secretWrites = new Map<SecretStateKey, { pending: Promise<void>; committed: string | undefined }>()
	private openAiHeadersRevision = 0
	private _isInitialized = false

	constructor(context: vscode.ExtensionContext) {
		this.originalContext = context
		this.stateCache = {}
		this.secretCache = {}
		this._isInitialized = false
	}

	public get isInitialized() {
		return this._isInitialized
	}

	public async initialize() {
		this.globalStateGeneration++
		this.committedGlobalState.clear()
		for (const key of GLOBAL_STATE_KEYS) {
			// Keep the public settings shape while loading credential-bearing headers only through the secure reader.
			if (key === "openAiHeaders") continue
			try {
				this.stateCache[key] = this.originalContext.globalState.get(key)
				if (key === "language" && this.stateCache.language !== undefined) {
					this.stateCache.language = languagesSchema.parse(this.stateCache.language)
				}
			} catch (error) {
				logger.error(`Error loading global ${key}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}

		await this.loadSecrets("loading")

		// Migration: inspect invalid/removed API providers without changing the saved value
		await this.migrateInvalidApiProvider()

		// Migration: Move legacy customCondensingPrompt to customSupportPrompts
		await this.migrateLegacyCondensingPrompt()

		// Migration: Clear old default condensing prompt so users get the improved v2 default
		await this.migrateOldDefaultCondensingPrompt()

		await this.removeRetiredSubagentSettings()
		for (const key of GLOBAL_STATE_KEYS) this.committedGlobalState.set(key, this.stateCache[key])

		this._isInitialized = true
	}

	/**
	 * Migrates the legacy customCondensingPrompt to the new customSupportPrompts structure
	 * and removes the legacy field.
	 *
	 * Note: Only true customizations are migrated. If the legacy prompt equals the default,
	 * we skip the migration to avoid pinning users to an old default if the default changes.
	 */
	private async migrateLegacyCondensingPrompt() {
		try {
			const legacyPrompt = this.originalContext.globalState.get<string>("customCondensingPrompt")
			if (legacyPrompt) {
				const currentSupportPrompts =
					this.originalContext.globalState.get<Record<string, string>>("customSupportPrompts") || {}

				// Only migrate if:
				// 1. The new location doesn't already have a value
				// 2. The legacy prompt is a true customization (not equal to the default)
				// This prevents pinning users to an old default if the default prompt changes.
				const isCustomized = legacyPrompt.trim() !== DEFAULT_CONDENSING_PROMPT.trim()
				if (!currentSupportPrompts.CONDENSE && isCustomized) {
					logger.info("Migrating customized legacy customCondensingPrompt to customSupportPrompts")
					const updatedPrompts = { ...currentSupportPrompts, CONDENSE: legacyPrompt }
					await this.originalContext.globalState.update("customSupportPrompts", updatedPrompts)
					this.stateCache.customSupportPrompts = updatedPrompts
				} else if (!isCustomized) {
					logger.info("Skipping migration: legacy customCondensingPrompt equals the default prompt")
				}

				// Always remove the legacy field
				await this.originalContext.globalState.update("customCondensingPrompt", undefined)
				this.stateCache.customCondensingPrompt = undefined
			}
		} catch (error) {
			logger.error(
				`Error during customCondensingPrompt migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/**
	 * Clears the old v1 default condensing prompt from customSupportPrompts.CONDENSE if present.
	 *
	 * Before PR #10873 "Intelligent Context Condensation v2", the default condensing prompt was
	 * a simpler 6-section format. Users who had this old default saved in their settings would
	 * be stuck with it instead of getting the improved v2 default (which includes analysis tags,
	 * error tracking, all user messages, and better task continuity).
	 *
	 * This migration uses fingerprinting to detect the old v1 default - checking for key
	 * identifying phrases unique to v1 and absence of v2-specific features. This is more
	 * lenient than exact matching and handles whitespace variations.
	 */
	private async migrateOldDefaultCondensingPrompt() {
		try {
			const currentSupportPrompts =
				this.originalContext.globalState.get<Record<string, string>>("customSupportPrompts") || {}

			const savedCondensePrompt = currentSupportPrompts.CONDENSE

			if (savedCondensePrompt && this.isOldV1DefaultCondensePrompt(savedCondensePrompt)) {
				logger.info(
					"Clearing old v1 default condensing prompt from customSupportPrompts.CONDENSE - user will now get the improved v2 default",
				)

				// Remove the CONDENSE key from customSupportPrompts
				const { CONDENSE: _, ...remainingPrompts } = currentSupportPrompts
				const updatedPrompts = Object.keys(remainingPrompts).length > 0 ? remainingPrompts : undefined

				await this.originalContext.globalState.update("customSupportPrompts", updatedPrompts)
				this.stateCache.customSupportPrompts = updatedPrompts
			}
		} catch (error) {
			logger.error(
				`Error during old default condensing prompt migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/** Idempotent retirement also prevents old imports from restoring removed preferences. */
	private async removeRetiredSubagentSettings() {
		for (const key of RETIRED_SUBAGENT_SETTING_KEYS) {
			if (!isGlobalStateKey(key) || this.stateCache[key] === undefined) continue
			this.stateCache[key] = undefined
			try {
				await this.originalContext.globalState.update(key, undefined)
			} catch (error) {
				logger.error(
					`Failed to retire agent setting ${key}: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}
	}

	/**
	 * Detects if a prompt is the old v1 default condensing prompt using fingerprinting.
	 * This is more lenient than exact matching - it checks for key identifying phrases
	 * unique to v1 and absence of v2-specific features.
	 *
	 * V1 characteristics:
	 * - Exactly 6 numbered sections (1-6)
	 * - Contains specific section headers like "Previous Conversation", "Current Work", etc.
	 * - Does NOT contain v2-specific features like "<analysis>", "SYSTEM OPERATION", etc.
	 */
	private isOldV1DefaultCondensePrompt(prompt: string): boolean {
		// Key phrases unique to the v1 default (must ALL be present)
		const v1RequiredPhrases = [
			"Your task is to create a detailed summary of the conversation so far",
			"1. Previous Conversation:",
			"2. Current Work:",
			"3. Key Technical Concepts:",
			"4. Relevant Files and Code:",
			"5. Problem Solving:",
			"6. Pending Tasks and Next Steps:",
			"Output only the summary of the conversation so far",
		]

		// V2-specific features (if ANY are present, this is NOT v1 default)
		const v2Features = [
			"<analysis>",
			"SYSTEM OPERATION",
			"Errors and fixes",
			"All user messages",
			"7.", // v2 has more than 6 sections
			"8.",
			"9.",
		]

		// Check that all v1 required phrases are present
		const hasAllV1Phrases = v1RequiredPhrases.every((phrase) => prompt.toLowerCase().includes(phrase.toLowerCase()))

		// Check that no v2 features are present
		const hasNoV2Features = v2Features.every((feature) => !prompt.toLowerCase().includes(feature.toLowerCase()))

		return hasAllV1Phrases && hasNoV2Features
	}

	/**
	 * Records unknown apiProvider values for diagnostics while preserving them
	 * so the provider layer can surface an explicit unsupported-provider error.
	 */
	private async migrateInvalidApiProvider() {
		try {
			const apiProvider = this.stateCache.apiProvider
			const isKnownProvider =
				typeof apiProvider === "string" && (isProviderName(apiProvider) || isRetiredProvider(apiProvider))

			if (apiProvider !== undefined && !isKnownProvider) {
				logger.warn(`[ContextProxy] Found unsupported provider "${apiProvider}" in storage; preserving it`)
			}
		} catch (error) {
			logger.error(
				`Error during invalid API provider migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	public get extensionUri() {
		return this.originalContext.extensionUri
	}

	public get extensionPath() {
		return this.originalContext.extensionPath
	}

	public get globalStorageUri() {
		return this.originalContext.globalStorageUri
	}

	public get logUri() {
		return this.originalContext.logUri
	}

	public get extension() {
		return this.originalContext.extension
	}

	public get extensionMode() {
		return this.originalContext.extensionMode
	}

	/**
	 * ExtensionContext.globalState
	 * https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.globalState
	 */

	getGlobalState<K extends GlobalStateKey>(key: K): GlobalState[K]
	getGlobalState<K extends GlobalStateKey>(key: K, defaultValue: GlobalState[K]): GlobalState[K]
	getGlobalState<K extends GlobalStateKey>(key: K, defaultValue?: GlobalState[K]): GlobalState[K] {
		if (isPassThroughStateKey(key)) {
			const value = this.originalContext.globalState.get<GlobalState[K]>(key)
			return value === undefined || value === null ? defaultValue : value
		}

		const value = this.stateCache[key]
		return value !== undefined ? value : defaultValue
	}

	public getCommittedGlobalState<K extends GlobalStateKey>(key: K): GlobalState[K] {
		return this.committedGlobalState.has(key)
			? (this.committedGlobalState.get(key) as GlobalState[K])
			: this.getGlobalState(key)
	}

	updateGlobalState<K extends GlobalStateKey>(key: K, value: GlobalState[K], rollbackOnFailure = false) {
		if (key === "language") {
			value = languagesSchema.parse(value) as GlobalState[K]
		}

		if (key === "openAiHeaders") {
			return this.storeOpenAiHeaders(providerSettingsSchema.shape.openAiHeaders.parse(value))
		}
		if (key === "newTaskReasoningPreference") {
			// A quick-control acknowledgement must never expose an unpersisted choice.
			return this.originalContext.globalState.update(key, value).then(() => {
				this.stateCache[key] = value
			})
		}
		if (isPassThroughStateKey(key)) {
			return this.originalContext.globalState.update(key, value)
		}

		if (!this.committedGlobalState.has(key)) this.committedGlobalState.set(key, this.stateCache[key])
		// Revocations remain visible immediately. Persistence is ordered per preference,
		// and a correlated Save failure cannot leave its unpersisted value in the cache.
		this.stateCache[key] = value
		const previous = this.globalStateWrites.get(key)
		const generation = this.globalStateGeneration
		const persist = () => Promise.resolve(this.originalContext.globalState.update(key, value))
		let writing: Promise<void>
		try {
			writing = previous ? previous.then(persist, persist) : persist()
		} catch (error) {
			writing = Promise.reject(error)
		}
		const tracked = writing
			.then(
				() => {
					if (generation === this.globalStateGeneration) this.committedGlobalState.set(key, value)
				},
				(error: unknown) => {
					if (
						rollbackOnFailure &&
						generation === this.globalStateGeneration &&
						this.globalStateWrites.get(key) === tracked
					) {
						this.stateCache[key] = this.committedGlobalState.get(key) as GlobalState[K]
					}
					throw error
				},
			)
			.finally(() => {
				if (this.globalStateWrites.get(key) === tracked) this.globalStateWrites.delete(key)
			})
		this.globalStateWrites.set(key, tracked)
		return tracked
	}

	private getAllGlobalState(): GlobalState {
		return Object.fromEntries(GLOBAL_STATE_KEYS.map((key) => [key, this.getGlobalState(key)]))
	}

	/**
	 * ExtensionContext.secrets
	 * https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.secrets
	 */

	getSecret(key: SecretStateKey) {
		return this.secretCache[key]
	}

	storeSecret(key: SecretStateKey, value?: string) {
		if (key === "vertexJsonCredentials") {
			this.secretCache[key] = value
			return this.withCredentialLock(async () => {
				this.secretCache[key] = value
				if (value === undefined) {
					// Clear the legacy copy first so reload cannot restore removed credentials.
					await this.originalContext.globalState.update(key, undefined)
					await this.originalContext.secrets.delete(key)
				} else {
					await this.originalContext.secrets.store(key, value)
					await this.originalContext.globalState.update(key, undefined)
				}
			})
		}

		const writes = this.secretWrites.get(key) ?? {
			pending: Promise.resolve(),
			committed: this.secretCache[key],
		}
		this.secretCache[key] = value
		this.secretReads.delete(key)
		const persist = () =>
			value === undefined
				? this.originalContext.secrets.delete(key)
				: this.originalContext.secrets.store(key, value)
		const tracked = writes.pending
			.then(persist, persist)
			.then(
				() => {
					writes.committed = value
				},
				(error: unknown) => {
					if (writes.pending === tracked) this.secretCache[key] = writes.committed
					throw error
				},
			)
			.finally(() => {
				if (writes.pending === tracked) this.secretWrites.delete(key)
			})
		writes.pending = tracked
		this.secretWrites.set(key, writes)
		return tracked
	}

	/**
	 * Refresh secrets from storage and update cache
	 * This is useful when you need to ensure the cache has the latest values
	 */
	async refreshSecrets(): Promise<void> {
		await this.loadSecrets("refreshing")
	}

	private async loadSecrets(operation: "loading" | "refreshing"): Promise<void> {
		const headersRevision = this.openAiHeadersRevision
		await Promise.all([
			...SECRET_STATE_KEYS.map((key) => {
				const load = async () => {
					// Vertex migration already serializes reads and writes under the credential lock.
					const read = key === "vertexJsonCredentials" ? undefined : Symbol()
					const writePending = this.secretWrites.has(key)
					if (read) this.secretReads.set(key, read)
					let loaded = false
					try {
						const value = await this.originalContext.secrets.get(key)
						// A read started during a write may return the previous durable value.
						if (!writePending && this.secretReads.get(key) === read) this.secretCache[key] = value
						loaded = true
					} catch (error) {
						logger.error(
							`Error ${operation} secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
						)
					}
					if (key === "vertexJsonCredentials") await this.migrateLegacyVertexCredentials(loaded)
				}
				return key === "vertexJsonCredentials" ? this.withCredentialLock(load) : load()
			}),
			this.withCredentialLock(() => this.loadOpenAiHeaders(headersRevision)),
		])
	}

	private withCredentialLock(operation: () => Promise<void>): Promise<void> {
		const previous = ContextProxy.credentialLocks.get(this.originalContext.secrets) ?? Promise.resolve()
		const next = previous.then(operation)
		ContextProxy.credentialLocks.set(
			this.originalContext.secrets,
			next.catch(() => {}),
		)
		return next
	}

	private storeOpenAiHeaders(headers: ProviderSettings["openAiHeaders"]): Promise<void> {
		const serialized = headers === undefined ? undefined : JSON.stringify(headers)
		this.openAiHeadersRevision++
		this.stateCache.openAiHeaders = headers
		return this.withCredentialLock(async () => {
			if (serialized === undefined) {
				// Remove plaintext first so a later reload cannot restore explicitly cleared headers.
				await this.originalContext.globalState.update("openAiHeaders", undefined)
				await this.originalContext.secrets.delete(ContextProxy.openAiHeadersSecretKey)
			} else {
				await this.originalContext.secrets.store(ContextProxy.openAiHeadersSecretKey, serialized)
				await this.originalContext.globalState.update("openAiHeaders", undefined)
			}
		})
	}

	private async loadOpenAiHeaders(revision: number): Promise<void> {
		try {
			const serialized = await this.originalContext.secrets.get(ContextProxy.openAiHeadersSecretKey)
			const legacy = this.originalContext.globalState.get<unknown>("openAiHeaders")
			const headers = providerSettingsSchema.shape.openAiHeaders.parse(
				serialized === undefined ? legacy : JSON.parse(serialized),
			)
			// A refresh started before a profile edit must not replace that edit's synchronous projection.
			if (this.openAiHeadersRevision === revision) this.stateCache.openAiHeaders = headers
			if (serialized === undefined && headers !== undefined) {
				await this.originalContext.secrets.store(ContextProxy.openAiHeadersSecretKey, JSON.stringify(headers))
			}
			// Existing secure data wins; failed reads or writes leave both durable copies available for retry.
			if (legacy !== undefined) await this.originalContext.globalState.update("openAiHeaders", undefined)
		} catch {
			logger.error(
				"Could not load or migrate custom headers in SecretStorage; the operation will retry on refresh",
			)
		}
	}

	private async migrateLegacyVertexCredentials(secretLoaded: boolean): Promise<void> {
		const key = "vertexJsonCredentials"
		try {
			const legacyValue = this.originalContext.globalState.get<unknown>(key)
			if (typeof legacyValue !== "string") return

			const storedValue = this.secretCache[key]
			if (storedValue === undefined) this.secretCache[key] = legacyValue
			// A failed read cannot establish whether a newer secret already exists.
			if (!secretLoaded) return
			if (storedValue === undefined) await this.originalContext.secrets.store(key, legacyValue)
			// Remove plaintext only after an existing or newly stored secret is durable.
			await this.originalContext.globalState.update(key, undefined)
		} catch {
			logger.error("Could not migrate legacy Vertex credentials to SecretStorage; migration will retry on reload")
		}
	}

	private getAllSecretState(): SecretState {
		return Object.fromEntries([...SECRET_STATE_KEYS.map((key) => [key, this.getSecret(key as SecretStateKey)])])
	}

	/**
	 * GlobalSettings
	 */

	public getGlobalSettings(): GlobalSettings {
		const values = this.getValues()

		try {
			return globalSettingsSchema.parse(values)
		} catch {
			return GLOBAL_SETTINGS_KEYS.reduce((acc, key) => ({ ...acc, [key]: values[key] }), {} as GlobalSettings)
		}
	}

	/**
	 * ProviderSettings
	 */

	public getProviderSettings(): ProviderSettings {
		// A provider snapshot can reach a webview update that deliberately omits task history.
		// Project the same provider-only surface on valid, unsupported and malformed reads.
		const values: ProviderSettings = Object.fromEntries(
			PROVIDER_SETTINGS_KEYS.map((key) => [key, this.getValue(key)]),
		)

		// Keep unsupported apiProvider values intact. The provider layer owns the
		// explicit unsupported-provider error and needs the original identifier.
		const providerValue = values.apiProvider
		const usePersistedSchema =
			typeof providerValue === "string" && (!isProviderName(providerValue) || isRetiredProvider(providerValue))
		const schema = usePersistedSchema ? persistedProviderSettingsSchema : providerSettingsSchema

		const result = schema.safeParse(values)
		return result.success ? (result.data as ProviderSettings) : values
	}

	public async setProviderSettings(
		values: ProviderSettings,
		projection: Pick<AlphaCodeSettings, "currentApiConfigName" | "listApiConfigMeta"> = {},
	) {
		// Explicitly clear out any old API configuration values before that
		// might not be present in the new configuration.
		// If a value is not present in the new configuration, then it is assumed
		// that the setting's value should be `undefined` and therefore we
		// need to remove it from the state cache if it exists.

		// Ensure openAiHeaders is always an object even when empty
		// This is critical for proper serialization/deserialization through IPC
		if (values.openAiHeaders !== undefined) {
			// Check if it's empty or null
			if (!values.openAiHeaders || Object.keys(values.openAiHeaders).length === 0) {
				values.openAiHeaders = {}
			}
		}

		await this.setValues({
			...PROVIDER_SETTINGS_KEYS.filter((key) => !isSecretStateKey(key))
				.filter((key) => this.stateCache[key] !== undefined)
				.reduce((acc, key) => ({ ...acc, [key]: undefined }), {} as ProviderSettings),
			openAiHeaders: undefined,
			// Preserve profile replacement semantics from when this field lived in global state.
			...(this.secretCache.vertexJsonCredentials !== undefined ? { vertexJsonCredentials: undefined } : {}),
			...values,
			...projection,
		})
	}

	/**
	 * AlphaCodeSettings
	 */

	public async setValue<K extends AlphaCodeSettingsKey>(
		key: K,
		value: AlphaCodeSettings[K],
		rollbackOnFailure = false,
	) {
		if (RETIRED_SUBAGENT_SETTING_KEYS.includes(key)) return
		if (isSecretStateKey(key)) {
			return this.storeSecret(key as SecretStateKey, value as string)
		}
		if (isGlobalStateKey(key)) {
			return rollbackOnFailure
				? this.updateGlobalState(key as GlobalStateKey, value, true)
				: this.updateGlobalState(key as GlobalStateKey, value)
		}
	}

	public getValue<K extends AlphaCodeSettingsKey>(key: K): AlphaCodeSettings[K] {
		return isSecretStateKey(key)
			? (this.getSecret(key as SecretStateKey) as AlphaCodeSettings[K])
			: (this.getGlobalState(key as GlobalStateKey) as AlphaCodeSettings[K])
	}

	public getValues(): AlphaCodeSettings {
		const globalState = this.getAllGlobalState()
		const secretState = this.getAllSecretState()

		// Simply merge all states - no nested secrets to handle
		return { ...globalState, ...secretState }
	}

	public async setValues(values: AlphaCodeSettings) {
		const entries = Object.entries(values) as [AlphaCodeSettingsKey, unknown][]
		// Callers use completion as a queue barrier, including when one setting's persistence rejects.
		const outcomes = await Promise.allSettled(entries.map(([key, value]) => this.setValue(key, value)))
		const failure = outcomes.find((outcome) => outcome.status === "rejected")
		if (failure?.status === "rejected") throw failure.reason
	}

	/**
	 * Import / Export
	 */

	public async export(): Promise<GlobalSettings> {
		// A backup must observe storage failures that the runtime settings cache can tolerate.
		const storedSettings = Object.fromEntries(
			globalSettingsExportKeys.map((key) => [key, this.originalContext.globalState.get(key)]),
		)
		const globalSettings = globalSettingsExportSchema.parse(storedSettings)
		globalSettings.customModes = globalSettings.customModes?.filter((mode) => mode.source === "global")
		return Object.fromEntries(Object.entries(globalSettings).filter(([, value]) => value !== undefined))
	}

	/**
	 * Resets all global state, secrets, and in-memory caches.
	 * This clears all data from both the in-memory caches and the VSCode storage.
	 * @returns A promise that resolves when all reset operations are complete
	 */
	public async resetAllState() {
		await Promise.allSettled([...this.globalStateWrites.values()])
		this.globalStateGeneration++
		this.globalStateWrites.clear()
		this.committedGlobalState.clear()
		// Clear in-memory caches
		this.stateCache = {}
		this.secretReads.clear()

		await Promise.all([
			...GLOBAL_STATE_KEYS.filter((key) => key !== "openAiHeaders").map((key) =>
				this.originalContext.globalState.update(key, undefined),
			),
			this.storeOpenAiHeaders(undefined),
			...SECRET_STATE_KEYS.map((key) => this.storeSecret(key, undefined)),
		])

		await this.initialize()
	}

	private static _instance: ContextProxy | null = null

	static get instance() {
		if (!this._instance) {
			throw new Error("ContextProxy not initialized")
		}

		return this._instance
	}

	static async getInstance(context: vscode.ExtensionContext) {
		if (this._instance) {
			return this._instance
		}

		this._instance = new ContextProxy(context)
		await this._instance.initialize()

		return this._instance
	}
}
