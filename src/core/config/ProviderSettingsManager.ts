import { ExtensionContext } from "vscode"
import { createHash } from "node:crypto"
import * as path from "node:path"
import * as fs from "fs/promises"
import { z, ZodError } from "zod"

import {
	type ProviderSettingsWithId,
	type ProviderSettings,
	providerSettingsWithIdSchema,
	discriminatedProviderSettingsWithIdSchema,
	ProviderSettingsEntry,
	DEFAULT_CONSECUTIVE_MISTAKE_LIMIT,
	getModelId,
	persistedProviderSettingsWithIdSchema,
	isProviderName,
	isRetiredProvider,
	type ProviderProfileRenameErrorCode,
	type ProviderProfileSaveResult,
	type ProviderProfileSavedReceipt,
	type ProviderProfileSnapshot,
	providerProfileVersionSchema,
	PROVIDER_SETTINGS_KEYS,
} from "@alpha-code/types"

import { Mode, modes } from "../../shared/modes"
import { buildApiHandler } from "../../api"
import { ProviderProfileUnavailableError } from "./ProviderProfileUnavailableError"
import { atomicWriteText, withFileLock } from "../task-persistence/atomicWrite"
export { ProviderProfileUnavailableError } from "./ProviderProfileUnavailableError"

const retainedProviderConfigSchema = z.object({ id: z.string().min(1), value: z.unknown().optional() })
export type RetainedProviderConfig = { id: string; value: unknown }

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Codex d4a341bd (2026-11-06) rejects mismatched config content versions before applying edits.
 * Alpha scopes that precondition to the saved profile, so renames and unrelated profiles do not conflict.
 * JSON persistence ignores undefined values; sorted keys also make field insertion order irrelevant.
 */
function profileVersion(value: unknown): string {
	const canonical = JSON.stringify(value, (_key, item: unknown) =>
		isRecord(item)
			? Object.fromEntries(
					Object.keys(item)
						.sort()
						.map((key) => [key, item[key]]),
				)
			: item,
	)
	return `sha256:${createHash("sha256")
		.update(canonical ?? "null")
		.digest("hex")}`
}

const providerStorageFenceSchema = z.discriminatedUnion("state", [
	z.object({ format: z.literal(1), state: z.literal("committed"), hash: providerProfileVersionSchema }).strict(),
	z
		.object({
			format: z.literal(1),
			state: z.literal("prepared"),
			previousHash: providerProfileVersionSchema,
			nextHash: providerProfileVersionSchema,
		})
		.strict(),
])
type ProviderStorageFence = z.infer<typeof providerStorageFenceSchema>

class ProviderProfileCommitPendingError extends Error {
	constructor() {
		super(
			"Provider profile write was accepted, but its synchronization receipt could not be committed. Retry to reconcile it.",
		)
	}
}

// Profile display names are data keys, including __proto__, which z.record omits.
const retainedApiConfigsSchema = z.custom<Record<string, RetainedProviderConfig>>(
	(value) =>
		isRecord(value) &&
		Object.values(value).every(
			(entry) =>
				isRecord(entry) &&
				Object.hasOwn(entry, "value") &&
				entry.value !== undefined &&
				retainedProviderConfigSchema.safeParse(entry).success,
		),
)

export const providerProfilesSchema = z.object({
	currentApiConfigName: z.string(),
	apiConfigs: z.record(z.string(), providerSettingsWithIdSchema),
	modeApiConfigs: z.record(z.string(), z.string()).optional(),
	retainedApiConfigs: retainedApiConfigsSchema.optional(),

	migrations: z
		.object({
			rateLimitSecondsMigrated: z.boolean().optional(),
			openAiHeadersMigrated: z.boolean().optional(),
			consecutiveMistakeLimitMigrated: z.boolean().optional(),
			todoListEnabledMigrated: z.boolean().optional(),
			claudeCodeLegacySettingsMigrated: z.boolean().optional(),
			legacyStorageMigrated: z.boolean().optional(),
		})
		.optional(),
})

export type ProviderProfiles = z.infer<typeof providerProfilesSchema>
type VersionedProviderSettingsEntry = ProviderSettingsEntry & { version: string }

/** Only an untouched bootstrap profile may yield to the pre-branding store. */
function isEmptyDefaultProfile(value: unknown): boolean {
	if (!isRecord(value) || value.currentApiConfigName !== "default" || !isRecord(value.apiConfigs)) return false
	if (Object.keys(value.apiConfigs).length !== 1 || !Object.hasOwn(value.apiConfigs, "default")) return false
	const profile = value.apiConfigs.default
	if (!isRecord(profile) || typeof profile.id !== "string" || Object.keys(profile).some((key) => key !== "id"))
		return false
	if (isRecord(value.migrations) && value.migrations.legacyStorageMigrated) return false
	if (isRecord(value.retainedApiConfigs) && Object.keys(value.retainedApiConfigs).length) return false
	if (isRecord(value.modeApiConfigs) && Object.values(value.modeApiConfigs).some((id) => id !== profile.id))
		return false
	return Object.keys(value).every((key) => Object.hasOwn(providerProfilesSchema.shape, key))
}

function* profileIdentities(profiles: ProviderProfiles, includeUnassigned = false): IterableIterator<[string, string]> {
	const retained = profiles.retainedApiConfigs ?? {}
	for (const [name, profile] of Object.entries(profiles.apiConfigs)) {
		if ((profile.id || includeUnassigned) && !Object.hasOwn(retained, name)) yield [name, profile.id || ""]
	}
	for (const [name, profile] of Object.entries(retained)) yield [name, profile.id]
}

/** Preserve reference identity after an explicit same-name import repairs saved settings. */
export function createImportedProfileIdRemapper(
	source: ProviderProfiles,
	destination: ProviderProfiles,
): (id: string) => string {
	const finalIds = new Map(profileIdentities(destination))
	const sourceIds = new Map<string, { target: string; count: number }>()
	for (const [name, id] of profileIdentities(source)) {
		const previous = sourceIds.get(id)
		sourceIds.set(id, { target: finalIds.get(name) ?? id, count: (previous?.count ?? 0) + 1 })
	}
	return (id) => {
		const entry = sourceIds.get(id)
		if (entry && entry.count > 1) {
			throw new ProviderProfileUnavailableError("invalid", { id, name: "Ambiguous imported profile identity" }, [
				"id",
			])
		}
		return entry?.target ?? id
	}
}

export const persistedProviderProfilesSchema = providerProfilesSchema.extend({
	apiConfigs: z.custom<Record<string, unknown>>(isRecord),
})

const knownProfileFields = new Set<string>([...PROVIDER_SETTINGS_KEYS, "id"])

export function getInvalidProviderFields(value: unknown): string[] {
	const parsed = persistedProviderSettingsWithIdSchema.safeParse(value)
	if (parsed.success) return []
	return [
		...new Set(
			parsed.error.issues.map(({ path }) => {
				const key = String(path[0] ?? "configuration")
				return knownProfileFields.has(key) ? key : "configuration"
			}),
		),
	].slice(0, 10)
}

/** Separate durable opaque data from settings that passed the persisted reader. */
export function readPersistedProviderProfiles(
	value: unknown,
	generateId: () => string,
): {
	profiles: ProviderProfiles
	needsPersistence: boolean
} {
	const raw = persistedProviderProfilesSchema.parse(value)
	const retained = { ...raw.retainedApiConfigs }
	const configs: [string, ProviderSettingsWithId][] = []
	let needsPersistence = false
	const ids = new Set([
		...Object.values(retained).map(({ id }) => id),
		...Object.values(raw.apiConfigs).flatMap((config) =>
			isRecord(config) && typeof config.id === "string" ? [config.id] : [],
		),
	])
	for (const [name, config] of Object.entries(raw.apiConfigs)) {
		const migratedConfig =
			!raw.migrations?.consecutiveMistakeLimitMigrated &&
			isRecord(config) &&
			config.consecutiveMistakeLimit === null
				? { ...config, consecutiveMistakeLimit: DEFAULT_CONSECUTIVE_MISTAKE_LIMIT }
				: config
		const result = persistedProviderSettingsWithIdSchema.safeParse(migratedConfig)
		if (result.success) {
			configs.push([name, result.data as ProviderSettingsWithId])
			if (result.data.id) ids.add(result.data.id)
		} else {
			const previous = Object.hasOwn(retained, name) ? retained[name] : undefined
			const storedId = isRecord(config) && typeof config.id === "string" && config.id ? config.id : undefined
			let id = previous?.id ?? storedId
			if (!id) {
				for (let attempt = 0; attempt < 16; attempt++) {
					const candidate = generateId()
					if (!ids.has(candidate)) {
						id = candidate
						break
					}
				}
				if (!id) throw new Error("Could not assign a unique saved provider profile identity")
			}
			Object.defineProperty(retained, name, {
				value: { id, value: config },
				enumerable: true,
				configurable: true,
				writable: true,
			})
			ids.add(id)
			needsPersistence = true
		}
	}
	const profiles: ProviderProfiles = { ...raw, apiConfigs: Object.fromEntries(configs) }
	if (Object.keys(retained).length) profiles.retainedApiConfigs = retained
	else delete profiles.retainedApiConfigs
	return { profiles, needsPersistence }
}

export class ProviderProfileRenameError extends Error {
	constructor(
		public readonly code: ProviderProfileRenameErrorCode,
		public readonly profile?: { id: string; name: string },
	) {
		super("Failed to rename provider profile")
		this.name = "ProviderProfileRenameError"
	}
}

export class ProviderProfileSaveError extends Error {
	constructor(
		public readonly code: Extract<ProviderProfileSaveResult, { status: "error" }>["error"],
		public readonly saved?: ProviderProfileSavedReceipt,
	) {
		super("Failed to save provider profile")
		this.name = "ProviderProfileSaveError"
	}
}

export type ProviderProfileSaved = Pick<ProviderSettingsEntry, "id" | "name" | "version">
export type ProviderProfileSaveTarget = { id: string; expectedVersion?: string; expectedName?: string }
export type ProviderProfileCreateTarget = { name: string; createOnly: true; caseInsensitive?: true }

export interface ProviderProfileRename {
	id: string
	oldName: string
	newName: string
	isActive: boolean
	entries: ProviderSettingsEntry[]
}

export class ProviderSettingsManager {
	// Profile storage is isolated under the canonical Alpha namespace.
	private static readonly SCOPE_PREFIX = "alpha_config_"
	private static readonly LEGACY_SECRETS_KEY = "roo_cline_config_api_config"
	private static readonly storageLocks = new WeakMap<ExtensionContext["secrets"], Promise<void>>()
	// Fresh views must agree before the first settings write; persisted IDs remain authoritative.
	private readonly defaultConfigId = "default"

	private readonly defaultModeApiConfigs: Record<string, string> = Object.fromEntries(
		modes.map((mode) => [mode.slug, this.defaultConfigId]),
	)

	private readonly defaultProviderProfiles: ProviderProfiles = {
		currentApiConfigName: "default",
		apiConfigs: { default: { id: this.defaultConfigId } },
		modeApiConfigs: this.defaultModeApiConfigs,
		migrations: {
			rateLimitSecondsMigrated: true, // Mark as migrated on fresh installs
			openAiHeadersMigrated: true, // Mark as migrated on fresh installs
			consecutiveMistakeLimitMigrated: true, // Mark as migrated on fresh installs
			todoListEnabledMigrated: true, // Mark as migrated on fresh installs
			claudeCodeLegacySettingsMigrated: true, // Mark as migrated on fresh installs
		},
	}

	private readonly context: ExtensionContext

	constructor(context: ExtensionContext) {
		this.context = context

		// TODO: We really shouldn't have async methods in the constructor.
		this.initialize().catch(console.error)
	}

	public generateId() {
		return Math.random().toString(36).substring(2, 15)
	}

	// Views share a host queue; separate extension hosts share the same profile-storage lease.
	private lock<T>(cb: () => Promise<T>) {
		const previous = ProviderSettingsManager.storageLocks.get(this.context.secrets) ?? Promise.resolve()
		const next = previous.then(() => {
			// Older unit/public-API test doubles omit the URI; real hosts must never bypass a failed lease.
			return this.fencePath ? withFileLock(this.fencePath, cb) : cb()
		})
		ProviderSettingsManager.storageLocks.set(
			this.context.secrets,
			next.then(
				() => undefined,
				() => undefined,
			),
		)
		return next
	}

	/**
	 * Initialize config if it doesn't exist and run migrations.
	 */
	public async initialize() {
		try {
			return await this.lock(async () => {
				const { profiles: providerProfiles, needsPersistence } = await this.read()

				if (!providerProfiles) {
					await this.store(this.defaultProviderProfiles)
					return
				}

				let isDirty = needsPersistence

				// Bind modes only after legacy profiles have durable IDs. Otherwise the
				// generated seed can point at no profile, or at an unrelated existing ID.
				for (const apiConfig of Object.values(providerProfiles.apiConfigs)) {
					if (!apiConfig.id) {
						apiConfig.id = this.generateId()
						isDirty = true
					}
				}

				const currentName = providerProfiles.currentApiConfigName
				const selectedId = this.profileEntries(providerProfiles).find(({ name }) => name === currentName)?.id
				const seedId = selectedId ?? Object.values(providerProfiles.apiConfigs)[0]?.id

				// Migrate existing installs to have per-mode API config map
				if (!providerProfiles.modeApiConfigs && seedId) {
					// Use the currently selected config for all modes initially
					providerProfiles.modeApiConfigs = Object.fromEntries(modes.map((m) => [m.slug, seedId]))
					isDirty = true
				}

				// Older migrations could persist a seed ID that never belonged to a
				// profile. Repair only dangling executable-mode bindings, retaining
				// valid per-mode choices and absent choices in existing maps.
				if (providerProfiles.modeApiConfigs && seedId) {
					const profileIds = new Set(this.profileEntries(providerProfiles).map(({ id }) => id))
					for (const { slug } of modes) {
						const boundId = providerProfiles.modeApiConfigs[slug]
						if (boundId !== undefined && !profileIds.has(boundId)) {
							providerProfiles.modeApiConfigs[slug] = seedId
							isDirty = true
						}
					}
				}

				// Ensure migrations field exists
				if (!providerProfiles.migrations) {
					providerProfiles.migrations = {
						rateLimitSecondsMigrated: false,
						openAiHeadersMigrated: false,
						consecutiveMistakeLimitMigrated: false,
						todoListEnabledMigrated: false,
						claudeCodeLegacySettingsMigrated: false,
					} // Initialize with default values
					isDirty = true
				}

				if (
					!providerProfiles.migrations.rateLimitSecondsMigrated &&
					(await this.migrateRateLimitSeconds(providerProfiles))
				) {
					providerProfiles.migrations.rateLimitSecondsMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.openAiHeadersMigrated) {
					await this.migrateOpenAiHeaders(providerProfiles)
					providerProfiles.migrations.openAiHeadersMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.consecutiveMistakeLimitMigrated) {
					await this.migrateConsecutiveMistakeLimit(providerProfiles)
					providerProfiles.migrations.consecutiveMistakeLimitMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.todoListEnabledMigrated) {
					await this.migrateTodoListEnabled(providerProfiles)
					providerProfiles.migrations.todoListEnabledMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.claudeCodeLegacySettingsMigrated) {
					// These keys were used by the removed local Claude Code CLI wrapper.
					for (const apiConfig of Object.values(providerProfiles.apiConfigs)) {
						// Cast to string for comparison since "claude-code" is no longer a valid ProviderName
						if ((apiConfig.apiProvider as string) !== "claude-code") continue

						const config = apiConfig as unknown as Record<string, unknown>
						if ("claudeCodePath" in config) {
							delete config.claudeCodePath
							isDirty = true
						}
						if ("claudeCodeMaxOutputTokens" in config) {
							delete config.claudeCodeMaxOutputTokens
							isDirty = true
						}
					}

					providerProfiles.migrations.claudeCodeLegacySettingsMigrated = true
					isDirty = true
				}

				if (isDirty) {
					await this.store(providerProfiles)
				}
			})
		} catch (error) {
			throw new Error(`Failed to initialize config: ${error}`)
		}
	}

	private async migrateRateLimitSeconds(providerProfiles: ProviderProfiles): Promise<boolean> {
		let stored: unknown
		try {
			stored = await this.context.globalState.get<unknown>("rateLimitSeconds")
		} catch {
			console.warn("[MigrateRateLimitSeconds] Could not read the legacy rate limit. Migration will retry.")
			return false
		}
		// Only an absent setting has the historical default. Keep invalid or unreadable values retryable.
		if (stored !== undefined && (typeof stored !== "number" || !Number.isFinite(stored))) {
			console.warn("[MigrateRateLimitSeconds] Invalid legacy rate limit. Migration will retry.")
			return false
		}
		for (const apiConfig of Object.values(providerProfiles.apiConfigs)) {
			apiConfig.rateLimitSeconds ??= stored ?? 0
		}
		return true
	}

	private async migrateOpenAiHeaders(providerProfiles: ProviderProfiles) {
		try {
			for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				// Use type assertion to access the deprecated property safely
				const configAny = apiConfig as any

				// Check if openAiHostHeader exists but openAiHeaders doesn't
				if (
					configAny.openAiHostHeader &&
					(!apiConfig.openAiHeaders || Object.keys(apiConfig.openAiHeaders || {}).length === 0)
				) {
					// Create the headers object with the Host value
					apiConfig.openAiHeaders = { Host: configAny.openAiHostHeader }

					// Delete the old property to prevent re-migration
					// This prevents the header from reappearing after deletion
					configAny.openAiHostHeader = undefined
				}
			}
		} catch (error) {
			console.error(`[MigrateOpenAiHeaders] Failed to migrate OpenAI headers:`, error)
		}
	}

	private async migrateConsecutiveMistakeLimit(providerProfiles: ProviderProfiles) {
		try {
			for (const [name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				if (apiConfig.consecutiveMistakeLimit == null) {
					apiConfig.consecutiveMistakeLimit = DEFAULT_CONSECUTIVE_MISTAKE_LIMIT
				}
			}
		} catch (error) {
			console.error(`[MigrateConsecutiveMistakeLimit] Failed to migrate consecutive mistake limit:`, error)
		}
	}

	private async migrateTodoListEnabled(providerProfiles: ProviderProfiles) {
		try {
			for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				if (apiConfig.todoListEnabled === undefined) {
					apiConfig.todoListEnabled = true
				}
			}
		} catch (error) {
			console.error(`[MigrateTodoListEnabled] Failed to migrate todo list enabled setting:`, error)
		}
	}

	/**
	 * Clean model ID by removing prefix before "/"
	 */
	private cleanModelId(modelId: string | undefined): string | undefined {
		if (!modelId) return undefined

		// Check for "/" and take the part after it
		if (modelId.includes("/")) {
			return modelId.split("/").pop()
		}

		return modelId
	}

	/**
	 * List all available configs with metadata.
	 */
	public async listConfig(): Promise<ProviderSettingsEntry[]> {
		return (await this.getProfileCatalog()).entries
	}

	public async getProfileCatalog(): Promise<{ currentApiConfigName: string; entries: ProviderSettingsEntry[] }> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()

				return {
					currentApiConfigName: providerProfiles.currentApiConfigName,
					entries: this.profileEntries(providerProfiles),
				}
			})
		} catch (error) {
			throw new Error(`Failed to list configs: ${error}`)
		}
	}

	private profileEntries(providerProfiles: ProviderProfiles): ProviderSettingsEntry[] {
		const retained = providerProfiles.retainedApiConfigs ?? {}
		const validEntries = Object.entries(providerProfiles.apiConfigs)
			.filter(([name]) => !Object.hasOwn(retained, name))
			.map(([name, apiConfig]) => this.validProfileEntry(name, apiConfig))
		const retainedEntries = Object.entries(retained).map(([name, { id, value }]) =>
			this.retainedProfileEntry(name, id, value),
		)
		return [...validEntries, ...retainedEntries]
	}

	private validProfileEntry(name: string, apiConfig: ProviderSettingsWithId): VersionedProviderSettingsEntry {
		return {
			name,
			id: apiConfig.id || "",
			version: profileVersion(apiConfig),
			apiProvider: apiConfig.apiProvider,
			modelId: this.cleanModelId(getModelId(apiConfig)),
			...(this.isUnsupportedProvider(apiConfig.apiProvider) ? { availability: "unsupported" as const } : {}),
		}
	}

	private retainedProfileEntry(name: string, id: string, value: unknown): VersionedProviderSettingsEntry {
		const invalidFields = getInvalidProviderFields(value)
		return {
			name,
			id,
			version: profileVersion(value),
			...(isRecord(value) && typeof value.apiProvider === "string" && value.apiProvider
				? { apiProvider: value.apiProvider }
				: {}),
			availability: "invalid",
			invalidFields: invalidFields.length ? invalidFields : ["configuration"],
		}
	}

	private findProfileByName(profiles: ProviderProfiles, name: string): VersionedProviderSettingsEntry | undefined {
		if (profiles.retainedApiConfigs && Object.hasOwn(profiles.retainedApiConfigs, name)) {
			const { id, value } = profiles.retainedApiConfigs[name]
			return this.retainedProfileEntry(name, id, value)
		}
		return Object.hasOwn(profiles.apiConfigs, name)
			? this.validProfileEntry(name, profiles.apiConfigs[name])
			: undefined
	}

	private isUnsupportedProvider(value: unknown): boolean {
		return typeof value === "string" && value !== "fake-ai" && (!isProviderName(value) || isRetiredProvider(value))
	}

	private resolveProfile(
		providerProfiles: ProviderProfiles,
		params: { name: string } | { id: string },
	): VersionedProviderSettingsEntry {
		if ("name" in params) {
			const entry = this.findProfileByName(providerProfiles, params.name)
			if (!entry) throw new Error(`Config with name '${params.name}' not found`)
			return entry
		}

		let matchedName: string | undefined
		for (const [name, id] of profileIdentities(providerProfiles, params.id === "")) {
			if (id !== params.id) continue
			if (matchedName !== undefined) throw this.ambiguousIdentityError(params.id)
			matchedName = name
		}
		const entry = matchedName === undefined ? undefined : this.findProfileByName(providerProfiles, matchedName)
		if (!entry) throw new Error(`Config with ID '${params.id}' not found`)
		return entry
	}

	private ambiguousIdentityError(id: string): ProviderProfileUnavailableError {
		return new ProviderProfileUnavailableError("invalid", { id, name: "Ambiguous saved profile identity" }, ["id"])
	}

	private assertAvailable(entry: ProviderSettingsEntry): void {
		if (entry.availability) {
			throw new ProviderProfileUnavailableError(
				entry.availability,
				{ id: entry.id, name: entry.name },
				entry.invalidFields,
			)
		}
	}

	public async assertProfileAvailable(params: { name: string } | { id: string }): Promise<void> {
		return this.lock(async () => this.assertAvailable(this.resolveProfile(await this.load(), params)))
	}

	/** Rename only persisted identity metadata; provider settings never come from the UI edit buffer. */
	public async renameProfile(
		params: { id: string } | { name: string },
		newName: string,
		options: { expectedName?: string } = {},
	): Promise<ProviderProfileRename> {
		try {
			return await this.lock(async () => {
				const name = newName.trim()
				if (!name) throw new ProviderProfileRenameError("invalid")
				const providerProfiles = await this.load()
				const entries = this.profileEntries(providerProfiles)
				if ("id" in params && entries.filter(({ id }) => id === params.id).length > 1) {
					throw new ProviderProfileRenameError("invalid")
				}
				const entry = entries.find((config) =>
					"id" in params ? config.id === params.id : config.name === params.name,
				)
				if (!entry) throw new ProviderProfileRenameError("notFound")
				const { name: oldName, id } = entry
				if (!id) throw new ProviderProfileRenameError("notFound")
				if (options.expectedName !== undefined && oldName !== options.expectedName) {
					throw new ProviderProfileRenameError("invalid")
				}
				if (
					entries.some(
						({ name: existingName }) =>
							existingName !== oldName && existingName.toLowerCase() === name.toLowerCase(),
					)
				) {
					throw new ProviderProfileRenameError("nameInUse")
				}
				const isActive = providerProfiles.currentApiConfigName === oldName
				const renamed = {
					...providerProfiles,
					currentApiConfigName: isActive ? name : providerProfiles.currentApiConfigName,
					// Object.fromEntries retains arbitrary display names such as __proto__ as own data keys.
					apiConfigs: Object.fromEntries(
						Object.entries(providerProfiles.apiConfigs).map(([key, value]) => [
							key === oldName ? name : key,
							value,
						]),
					),
					...(providerProfiles.retainedApiConfigs
						? {
								retainedApiConfigs: Object.fromEntries(
									Object.entries(providerProfiles.retainedApiConfigs).map(([key, value]) => [
										key === oldName ? name : key,
										value,
									]),
								),
							}
						: {}),
				}
				if (name !== oldName) {
					try {
						await this.store(renamed)
					} catch {
						throw new ProviderProfileRenameError("saveFailed", { id, name: oldName })
					}
				}
				return { id, oldName, newName: name, isActive, entries: this.profileEntries(renamed) }
			})
		} catch (error) {
			if (error instanceof ProviderProfileRenameError) throw error
			throw new ProviderProfileRenameError("saveFailed")
		}
	}

	/**
	 * Existing-profile saves resolve their current name and preserve their ID inside the write lock.
	 * Name-based creation and legacy callers retain their existing ID-import semantics.
	 */
	public saveConfig(
		target: string | ProviderProfileSaveTarget | ProviderProfileCreateTarget,
		config: ProviderSettingsWithId,
		options: { activate: true },
	): Promise<ProviderProfileSaved & { configuration: ProviderSettings }>
	public saveConfig(
		target: ProviderProfileSaveTarget | ProviderProfileCreateTarget,
		config: ProviderSettingsWithId,
		options?: { canSave?: () => boolean },
	): Promise<ProviderProfileSaved>
	public saveConfig(name: string, config: ProviderSettingsWithId): Promise<string>
	public async saveConfig(
		target: string | ProviderProfileSaveTarget | ProviderProfileCreateTarget,
		config: ProviderSettingsWithId,
		options?: { activate?: true; canSave?: () => boolean },
	): Promise<string | ProviderProfileSaved | (ProviderProfileSaved & { configuration: ProviderSettings })> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				if (options?.canSave && !options.canSave()) throw new ProviderProfileSaveError("conflict")
				let name: string
				let id: string
				if (typeof target !== "string") z.record(z.string(), z.unknown()).parse(config)
				if (typeof target === "string" || "createOnly" in target) {
					name = typeof target === "string" ? target : target.name
					const existingId = Object.hasOwn(providerProfiles.apiConfigs, name)
						? providerProfiles.apiConfigs[name]?.id
						: Object.hasOwn(providerProfiles.retainedApiConfigs ?? {}, name)
							? providerProfiles.retainedApiConfigs?.[name].id
							: undefined
					if (
						typeof target !== "string" &&
						(Object.hasOwn(providerProfiles.apiConfigs, name) ||
							Object.hasOwn(providerProfiles.retainedApiConfigs ?? {}, name) ||
							(target.caseInsensitive &&
								[
									...Object.keys(providerProfiles.apiConfigs),
									...Object.keys(providerProfiles.retainedApiConfigs ?? {}),
								].some((existingName) => existingName.toLowerCase() === name.toLowerCase())))
					) {
						throw new ProviderProfileSaveError("conflict")
					}
					id = typeof target === "string" ? config.id || existingId || this.generateId() : this.generateId()
				} else {
					const matches = this.profileEntries(providerProfiles).filter(({ id }) => id === target.id)
					if (matches.length > 1) throw new ProviderProfileSaveError("invalid")
					const entry = matches[0]
					if (!entry || (target.expectedName !== undefined && entry.name !== target.expectedName)) {
						throw new ProviderProfileSaveError("notFound")
					}
					name = entry.name
					id = target.id
					if (target.expectedVersion !== undefined) {
						providerProfileVersionSchema.parse(target.expectedVersion)
						if (target.expectedVersion !== entry.version) throw new ProviderProfileSaveError("conflict")
					}
				}
				// A draft's embedded ID cannot change the authority of an explicit existing-profile target.
				const configToSave = typeof target === "string" ? config : { ...config, id }
				if (Object.hasOwn(providerProfiles.retainedApiConfigs ?? {}, name)) {
					persistedProviderSettingsWithIdSchema.parse(configToSave)
				}

				// For active providers, filter out settings from other providers.
				// For retired providers, preserve full profile fields (including legacy
				// provider-specific keys) to avoid data loss — passthrough() keeps
				// unknown keys that strict parse() would strip.
				const providerValue = configToSave.apiProvider
				if (options?.activate && this.isUnsupportedProvider(providerValue)) {
					throw new ProviderProfileSaveError("invalid")
				}
				const isUnsupportedProvider =
					typeof providerValue === "string" &&
					!isProviderName(providerValue) &&
					!isRetiredProvider(providerValue) &&
					providerValue !== "fake-ai"
				const filteredConfig = isUnsupportedProvider
					? persistedProviderSettingsWithIdSchema.parse(configToSave)
					: typeof providerValue === "string" && isRetiredProvider(providerValue)
						? providerSettingsWithIdSchema.passthrough().parse(configToSave)
						: discriminatedProviderSettingsWithIdSchema.parse(configToSave)
				const savedConfig = { ...filteredConfig, id } as ProviderSettingsWithId
				const saved = { id, name, version: profileVersion(savedConfig) }
				const updated = {
					...providerProfiles,
					// Selection and profile contents share one persistence receipt.
					currentApiConfigName: options?.activate ? name : providerProfiles.currentApiConfigName,
					apiConfigs: {
						...providerProfiles.apiConfigs,
						[name]: savedConfig,
					},
				}
				if (updated.retainedApiConfigs) {
					updated.retainedApiConfigs = { ...updated.retainedApiConfigs }
					delete updated.retainedApiConfigs[name]
					if (!Object.keys(updated.retainedApiConfigs).length) delete updated.retainedApiConfigs
				}
				try {
					await this.store(updated)
				} catch (error) {
					if (typeof target !== "string" && error instanceof ProviderProfileCommitPendingError) {
						throw new ProviderProfileSaveError("applyFailed", saved)
					}
					throw error
				}
				if (options?.activate) {
					const { id: _id, ...configuration } = savedConfig
					return { ...saved, configuration }
				}
				return typeof target === "string" ? id : saved
			})
		} catch (error) {
			if (typeof target !== "string") {
				if (error instanceof ProviderProfileSaveError) throw error
				throw new ProviderProfileSaveError(error instanceof ZodError ? "invalid" : "saveFailed")
			}
			throw new Error(`Failed to save config: ${error}`)
		}
	}

	public async getProfile(
		params: { name: string } | { id: string },
	): Promise<ProviderSettingsWithId & { name: string }> {
		const snapshot = await this.getProfileSnapshot(params)
		return { ...snapshot.configuration, id: snapshot.id, name: snapshot.name }
	}

	/** Capture contents and their precondition together. Admission requires an available profile. */
	public async getProfileSnapshot(
		params: { name: string } | { id: string },
		options?: { requireAvailable?: boolean },
	): Promise<ProviderProfileSnapshot> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				const entry = this.resolveProfile(providerProfiles, params)
				if (options?.requireAvailable || entry.availability === "invalid") this.assertAvailable(entry)
				const profile = providerProfiles.apiConfigs[entry.name]
				const { id: _id, ...configuration } = profile
				return { id: entry.id, name: entry.name, version: entry.version, configuration }
			})
		} catch (error) {
			if (error instanceof ProviderProfileUnavailableError) throw error
			throw new Error(`Failed to get profile: ${error instanceof Error ? error.message : error}`)
		}
	}

	/** Resolve admission settings and availability from the same secret-storage snapshot. */
	public async getAvailableProfile(name: string): Promise<ProviderSettings | undefined> {
		return this.lock(async () => {
			const profiles = await this.load()
			const entry = this.findProfileByName(profiles, name)
			if (!entry) return undefined
			this.assertAvailable(entry)
			const { id: _id, ...settings } = profiles.apiConfigs[entry.name]
			return settings.apiProvider ? settings : undefined
		})
	}

	/**
	 * Activate a profile by name or ID.
	 */
	public async activateProfile(
		params: { name: string } | { id: string },
	): Promise<ProviderSettingsWithId & { name: string }> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				const entry = this.resolveProfile(providerProfiles, params)
				this.assertAvailable(entry)
				providerProfiles.currentApiConfigName = entry.name
				await this.store(providerProfiles)
				return { ...providerProfiles.apiConfigs[entry.name], name: entry.name }
			})
		} catch (error) {
			if (error instanceof ProviderProfileUnavailableError) throw error
			throw new Error(`Failed to activate profile: ${error instanceof Error ? error.message : error}`)
		}
	}

	/**
	 * Delete a config by name.
	 */
	public async deleteConfig(name: string, options: { expectedId?: string } = {}) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()

				const isRetained = Object.hasOwn(providerProfiles.retainedApiConfigs ?? {}, name)
				const removed = this.profileEntries(providerProfiles).find((entry) => entry.name === name)
				if (!Object.hasOwn(providerProfiles.apiConfigs, name) && !isRetained) {
					throw new Error(`Config '${name}' not found`)
				}
				if (options.expectedId !== undefined && removed?.id !== options.expectedId) {
					throw new Error(
						"Saved provider profile identity changed. Refresh the profile list before deleting it.",
					)
				}

				if (this.profileEntries(providerProfiles).length === 1) {
					throw new Error(`Cannot delete the last remaining configuration`)
				}

				delete providerProfiles.apiConfigs[name]
				if (providerProfiles.retainedApiConfigs) {
					delete providerProfiles.retainedApiConfigs[name]
					if (!Object.keys(providerProfiles.retainedApiConfigs).length)
						delete providerProfiles.retainedApiConfigs
				}
				const entries = this.profileEntries(providerProfiles)
				if (providerProfiles.currentApiConfigName === name) {
					providerProfiles.currentApiConfigName = (
						entries.find((entry) => !entry.availability) ?? entries[0]
					).name
				}
				if (removed?.id && providerProfiles.modeApiConfigs) {
					providerProfiles.modeApiConfigs = Object.fromEntries(
						Object.entries(providerProfiles.modeApiConfigs).filter(([, id]) => id !== removed.id),
					)
				}
				const selected = entries.find((entry) => entry.name === providerProfiles.currentApiConfigName)
				const selectedProfile =
					selected && !selected.availability
						? { ...providerProfiles.apiConfigs[selected.name], name: selected.name }
						: undefined
				await this.store(providerProfiles)
				return { currentApiConfigName: providerProfiles.currentApiConfigName, entries, selectedProfile }
			})
		} catch (error) {
			throw new Error(`Failed to delete config: ${error}`)
		}
	}

	/**
	 * Check if a config exists by name.
	 */
	public async hasConfig(name: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				return (
					Object.hasOwn(providerProfiles.apiConfigs, name) ||
					Object.hasOwn(providerProfiles.retainedApiConfigs ?? {}, name)
				)
			})
		} catch (error) {
			throw new Error(`Failed to check config existence: ${error}`)
		}
	}

	/**
	 * Set the API config for a specific mode.
	 */
	public async setModeConfig(mode: Mode, configId: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				// Ensure the per-mode config map exists
				if (!providerProfiles.modeApiConfigs) {
					providerProfiles.modeApiConfigs = {}
				}
				// Assign the chosen config ID to this mode
				providerProfiles.modeApiConfigs[mode] = configId
				await this.store(providerProfiles)
			})
		} catch (error) {
			throw new Error(`Failed to set mode config: ${error}`)
		}
	}

	/**
	 * Get the API config ID for a specific mode.
	 */
	public async getModeConfigId(mode: Mode) {
		try {
			return await this.lock(async () => {
				const profiles = await this.load()
				const id = profiles.modeApiConfigs?.[mode]
				if (id !== undefined && this.profileEntries(profiles).filter((entry) => entry.id === id).length > 1) {
					throw this.ambiguousIdentityError(id)
				}
				return id
			})
		} catch (error) {
			if (error instanceof ProviderProfileUnavailableError) throw error
			throw new Error(`Failed to get mode config: ${error}`)
		}
	}

	public async export() {
		try {
			return await this.lock(async () => {
				const profiles = await this.load()
				const configs = profiles.apiConfigs
				for (const name in configs) {
					const apiProvider = configs[name].apiProvider

					if (
						typeof apiProvider === "string" &&
						(!isProviderName(apiProvider) || isRetiredProvider(apiProvider))
					) {
						// Preserve retired-provider profiles as-is to prevent dropping legacy fields.
						continue
					}

					// Avoid leaking properties from other active providers.
					configs[name] = discriminatedProviderSettingsWithIdSchema.parse(configs[name])

					// If it has no apiProvider, skip filtering
					if (!configs[name].apiProvider) {
						continue
					}

					// Try to build an API handler to get model information
					try {
						const apiHandler = buildApiHandler(configs[name])
						try {
							const { supportsReasoningBudget, requiredReasoningBudget } = apiHandler.getModel().info
							// The output cap is independent of reasoning controls and must survive export.
							if (!supportsReasoningBudget && !requiredReasoningBudget) {
								delete configs[name].modelMaxThinkingTokens
							}
						} finally {
							apiHandler.dispose?.()
						}
					} catch (error) {
						// If we can't build the API handler or get model info, skip filtering
						// to avoid accidental data loss from incomplete configurations
						console.warn(`Skipping token field filtering for config '${name}': ${error}`)
					}
				}
				return profiles
			})
		} catch (error) {
			throw new Error(`Failed to export provider profiles: ${error}`)
		}
	}

	public async import(providerProfiles: ProviderProfiles, options: { referencedIds?: string[] } = {}) {
		try {
			return await this.lock(async () => {
				const previous = await this.load()
				const { profiles: imported } = readPersistedProviderProfiles(providerProfiles, () => this.generateId())
				const hasImportedProfiles =
					Object.keys(imported.apiConfigs).length + Object.keys(imported.retainedApiConfigs ?? {}).length > 0
				const source: ProviderProfiles = {
					...imported,
					apiConfigs: { ...imported.apiConfigs },
					retainedApiConfigs: imported.retainedApiConfigs ? { ...imported.retainedApiConfigs } : undefined,
				}
				// Names identify replacements, while local routes refer to stable IDs. In particular,
				// a renamed bootstrap profile from another installation still carries the ID "default".
				const localIds = new Map(profileIdentities(previous))
				const incomingIds = new Map(profileIdentities(source, true))
				const assigned = new Set(localIds.values())
				const reserved = new Set(incomingIds.values())
				for (const [name, incomingId] of incomingIds) {
					let id = localIds.get(name)
					if (!id && incomingId && !assigned.has(incomingId)) id = incomingId
					for (let attempt = 0; !id && attempt < 16; attempt++) {
						const candidate = this.generateId()
						if (!assigned.has(candidate) && !reserved.has(candidate)) id = candidate
					}
					if (!id) throw new Error("Could not assign a unique imported provider profile identity")
					assigned.add(id)
					if (imported.retainedApiConfigs && Object.hasOwn(imported.retainedApiConfigs, name)) {
						imported.retainedApiConfigs[name] = { ...imported.retainedApiConfigs[name], id }
					} else {
						imported.apiConfigs[name] = { ...imported.apiConfigs[name], id }
					}
				}
				const retained = { ...previous.retainedApiConfigs, ...imported.retainedApiConfigs }
				for (const name of Object.keys(imported.apiConfigs)) {
					if (!Object.hasOwn(imported.retainedApiConfigs ?? {}, name)) {
						delete retained[name]
					}
				}
				imported.apiConfigs = { ...previous.apiConfigs, ...imported.apiConfigs }
				for (const name of Object.keys(imported.retainedApiConfigs ?? {})) delete imported.apiConfigs[name]
				if (Object.keys(retained).length) imported.retainedApiConfigs = retained
				else delete imported.retainedApiConfigs
				if (!hasImportedProfiles) imported.currentApiConfigName = previous.currentApiConfigName
				else if (
					!Object.hasOwn(imported.apiConfigs, imported.currentApiConfigName) &&
					!Object.hasOwn(retained, imported.currentApiConfigName)
				) {
					throw new Error(
						`Selected profile "${imported.currentApiConfigName}" was not found. No provider was substituted.`,
					)
				}
				const remapId = createImportedProfileIdRemapper(source, imported)
				for (const id of options.referencedIds ?? []) remapId(id)
				imported.modeApiConfigs = {
					...previous.modeApiConfigs,
					...Object.fromEntries(
						Object.entries(source.modeApiConfigs ?? {}).map(([mode, id]) => [mode, remapId(id)]),
					),
				}
				await this.store(imported)
				return imported
			})
		} catch (error) {
			if (error instanceof ProviderProfileUnavailableError) throw error
			throw new Error(`Failed to import provider profiles: ${error}`)
		}
	}

	/**
	 * Reset provider profiles by deleting them from secrets.
	 */
	public async resetAllConfigs() {
		return await this.lock(async () => {
			const nextHash = profileVersion(null)
			let previousHash: string | undefined
			if (this.fencePath) {
				try {
					previousHash = await this.verifyFence(await this.context.secrets.get(this.secretsKey))
				} catch {
					// An explicit reset can recover from invalid data or an unsettled receipt.
				}
				await this.writeFence({
					format: 1,
					state: "prepared",
					previousHash: previousHash ?? nextHash,
					nextHash,
				})
			}
			try {
				// Delete the recovery source first so a successful reset cannot resurrect it.
				await this.context.secrets.delete(ProviderSettingsManager.LEGACY_SECRETS_KEY)
				await this.context.secrets.delete(this.secretsKey)
			} catch (error) {
				if (previousHash !== undefined) await this.recoverRejectedWrite(previousHash, nextHash)
				throw error
			}
			await this.writeFence({ format: 1, state: "committed", hash: nextHash })
		})
	}

	private get fencePath() {
		const storagePath = this.context.globalStorageUri?.fsPath
		return storagePath ? path.join(storagePath, "provider-profiles") : undefined
	}

	private async writeFence(fence: ProviderStorageFence) {
		if (this.fencePath) await atomicWriteText(this.fencePath, JSON.stringify(fence), { requireAtomicReplace: true })
	}

	private async recoverRejectedWrite(previousHash: string, nextHash: string): Promise<boolean> {
		try {
			const observed = await this.context.secrets.get(this.secretsKey)
			const observedHash = profileVersion(observed ? JSON.parse(observed) : null)
			if (observedHash !== previousHash) return observedHash === nextHash
			await this.writeFence({ format: 1, state: "committed", hash: previousHash })
		} catch {
			// Keep the prepared receipt when readback or rollback leaves acceptance uncertain.
		}
		return false
	}

	private async verifyFence(content: string | undefined): Promise<string> {
		const hash = profileVersion(content ? JSON.parse(content) : null)
		if (!this.fencePath) return hash
		let fence: ProviderStorageFence
		try {
			const stat = await fs.stat(this.fencePath)
			if (!stat.isFile() || stat.size > 1024) throw new Error("Invalid provider profile synchronization receipt")
			fence = providerStorageFenceSchema.parse(JSON.parse(await fs.readFile(this.fencePath, "utf8")))
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
				throw new Error(
					"Provider profile synchronization receipt is invalid or unreadable. Preserve the saved data and recover the receipt before saving.",
				)
			}
			await this.writeFence({ format: 1, state: "committed", hash })
			return hash
		}
		if (fence.state === "prepared") {
			if (hash !== fence.nextHash) {
				throw new Error(
					"Provider profile save is pending synchronization. Retry from the writing window after its saved state is available; no data was overwritten.",
				)
			}
			// Exact intended contents can finish their receipt without replaying a secret write.
			await this.writeFence({ format: 1, state: "committed", hash })
		} else if (fence.hash !== hash) {
			throw new Error(
				"Provider profile storage has not synchronized across windows. Retry after synchronization; no saved data was overwritten.",
			)
		}
		return hash
	}

	private get secretsKey() {
		return `${ProviderSettingsManager.SCOPE_PREFIX}api_config`
	}

	private async load(): Promise<ProviderProfiles> {
		return (await this.read()).profiles
	}

	private async read(): Promise<{ profiles: ProviderProfiles; needsPersistence: boolean }> {
		try {
			const content = await this.context.secrets.get(this.secretsKey)
			await this.verifyFence(content)
			const raw: unknown = content ? JSON.parse(content) : undefined
			const current = content
				? readPersistedProviderProfiles(raw, () => this.generateId())
				: { profiles: this.defaultProviderProfiles, needsPersistence: false }

			if (!content || isEmptyDefaultProfile(raw)) {
				const legacy = await this.context.secrets.get(ProviderSettingsManager.LEGACY_SECRETS_KEY)
				if (legacy) {
					const recovered = readPersistedProviderProfiles(JSON.parse(legacy), () => this.generateId())
					recovered.profiles.migrations = {
						...recovered.profiles.migrations,
						legacyStorageMigrated: true,
					}
					return { profiles: recovered.profiles, needsPersistence: true }
				}
			}

			return current
		} catch (error) {
			if (error instanceof ZodError) {
				throw new Error("Saved provider profile metadata is invalid. Its stored data was not changed.")
			}
			if (error instanceof SyntaxError)
				throw new Error("Saved provider profiles are not valid JSON. Their stored data was not changed.")

			throw new Error(`Failed to read provider profiles from secrets: ${error}`)
		}
	}

	private async store(providerProfiles: ProviderProfiles) {
		try {
			// Any new canonical write is authoritative, even if a later edit leaves it empty.
			const content = JSON.stringify(
				{
					...providerProfiles,
					migrations: { ...providerProfiles.migrations, legacyStorageMigrated: true },
				},
				null,
				2,
			)
			if (!this.fencePath) {
				await this.context.secrets.store(this.secretsKey, content)
				return
			}
			const previousHash = await this.verifyFence(await this.context.secrets.get(this.secretsKey))
			const nextHash = profileVersion(JSON.parse(content))
			await this.writeFence({ format: 1, state: "prepared", previousHash, nextHash })
			try {
				await this.context.secrets.store(this.secretsKey, content)
			} catch (error) {
				if (await this.recoverRejectedWrite(previousHash, nextHash))
					throw new ProviderProfileCommitPendingError()
				throw error
			}
			try {
				await this.writeFence({ format: 1, state: "committed", hash: nextHash })
			} catch {
				throw new ProviderProfileCommitPendingError()
			}
		} catch (error) {
			if (error instanceof ProviderProfileCommitPendingError) throw error
			throw new Error(`Failed to write provider profiles to secrets: ${error}`)
		}
	}
}
