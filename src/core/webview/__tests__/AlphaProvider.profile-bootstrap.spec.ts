import type { GlobalState, ProviderSettings } from "@alpha-code/types"
import { describe, expect, it, vi } from "vitest"
import type { ExtensionContext } from "vscode"

import { ProviderSettingsManager } from "../../config/ProviderSettingsManager"
import { AlphaProvider } from "../AlphaProvider"

function barrier() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => (resolve = done))
	return { promise, resolve }
}

async function fixture(settings: ProviderSettings = {}) {
	let stored: string | undefined
	const readSecret = async () => stored
	const secrets = {
		get: vi.fn(readSecret),
		store: vi.fn(async (_key: string, value: string) => {
			stored = value
		}),
	}
	const context = { secrets } as unknown as ExtensionContext
	const manager = new ProviderSettingsManager(context)
	await manager.initialize()
	const mirror: Partial<GlobalState> = {}
	const setValue = vi.fn(async <K extends keyof GlobalState>(key: K, value: GlobalState[K]) => {
		mirror[key] = value
	})
	const readCatalog = manager.getProfileCatalog.bind(manager)
	const getCatalog = vi.spyOn(manager, "getProfileCatalog")
	const provider: AlphaProvider = Object.assign(Object.create(AlphaProvider.prototype), {
		context,
		contextProxy: { getValue: (key: keyof GlobalState) => mirror[key], setValue },
		providerSettingsManager: manager,
		getProviderSettingsSnapshot: () => settings,
	})
	secrets.store.mockClear()
	return { provider, manager, getCatalog, readCatalog, readSecret, secrets, mirror, setValue }
}

describe("initial webview provider profiles", () => {
	it("projects the saved default identity for first settings save and leaves warm launch read-only", async () => {
		const { provider, manager, getCatalog, mirror, setValue, secrets } = await fixture()
		await provider.prepareProviderProfilesForWebview(() => true)

		const profile = mirror.listApiConfigMeta?.[0]
		expect(profile).toMatchObject({ id: "default", name: "default", version: expect.any(String) })
		expect(secrets.store).not.toHaveBeenCalled()

		await provider.prepareProviderProfilesForWebview(() => true)
		expect(getCatalog).toHaveBeenCalledTimes(2)
		expect(setValue).toHaveBeenCalledOnce()
		expect(secrets.store).not.toHaveBeenCalled()
		await expect(
			manager.saveConfig(
				{ id: profile!.id, expectedVersion: profile!.version },
				{ apiProvider: "openai-native", apiModelId: "first-model" },
			),
		).resolves.toMatchObject({ id: "default", name: "default" })
	})

	it("recovers legacy settings into the saved blank profile and publishes the committed version", async () => {
		const { provider, manager, mirror } = await fixture({
			apiProvider: "openai-native",
			openAiNativeApiKey: "fixture-key",
			apiModelId: "legacy-model",
		})
		await provider.prepareProviderProfilesForWebview(() => true)

		const saved = await manager.getProfileSnapshot({ id: "default" })
		expect(saved.configuration).toMatchObject({ apiProvider: "openai-native", apiModelId: "legacy-model" })
		expect(mirror.listApiConfigMeta).toEqual([
			{
				id: "default",
				name: "default",
				version: saved.version,
				apiProvider: "openai-native",
				modelId: "legacy-model",
			},
		])
	})

	it("refreshes a warm mirror when the saved catalog changed independently", async () => {
		const { provider, manager, mirror, secrets } = await fixture()
		await provider.prepareProviderProfilesForWebview(() => true)
		const changed = await manager.saveConfig(
			{ id: "default" },
			{ apiProvider: "openai-native", apiModelId: "changed-model" },
		)
		secrets.store.mockClear()

		await provider.prepareProviderProfilesForWebview(() => true)

		expect(mirror.listApiConfigMeta).toEqual([
			expect.objectContaining({ id: "default", version: changed.version, modelId: "changed-model" }),
		])
		expect(secrets.store).not.toHaveBeenCalled()
	})

	it("preserves a newer saved profile when bootstrap resumes with an obsolete version", async () => {
		const { provider, manager, getCatalog, readCatalog, mirror } = await fixture({
			apiProvider: "openai-native",
			openAiNativeApiKey: "fixture-key",
			apiModelId: "legacy-model",
		})
		const captured = barrier()
		const finishRead = barrier()
		getCatalog.mockImplementationOnce(async () => {
			const obsolete = await readCatalog()
			captured.resolve()
			await finishRead.promise
			return obsolete
		})

		const bootstrap = provider.prepareProviderProfilesForWebview(() => true)
		await captured.promise
		try {
			// A different host can write independently of this host's configuration queue.
			await manager.saveConfig({ id: "default" }, { apiProvider: "openai-native", apiModelId: "newer-model" })
		} finally {
			finishRead.resolve()
			await bootstrap
		}

		const saved = await manager.getProfileSnapshot({ id: "default" })
		expect(saved.configuration.apiModelId).toBe("newer-model")
		expect(mirror.listApiConfigMeta).toEqual([
			expect.objectContaining({ id: "default", version: saved.version, modelId: "newer-model" }),
		])
	})

	it("abandons profile recovery and publication when the launch expires inside storage admission", async () => {
		const { provider, getCatalog, readCatalog, readSecret, secrets, setValue } = await fixture({
			apiProvider: "openai-native",
			openAiNativeApiKey: "fixture-key",
		})
		const enteredSaveRead = barrier()
		const finishSaveRead = barrier()
		getCatalog.mockImplementationOnce(async () => {
			const catalog = await readCatalog()
			secrets.get.mockImplementationOnce(async () => {
				enteredSaveRead.resolve()
				await finishSaveRead.promise
				return readSecret()
			})
			return catalog
		})

		let current = true
		const bootstrap = provider.prepareProviderProfilesForWebview(() => current)
		await enteredSaveRead.promise
		current = false
		finishSaveRead.resolve()
		await bootstrap

		expect(secrets.store).not.toHaveBeenCalled()
		expect(setValue).not.toHaveBeenCalled()
	})
})
