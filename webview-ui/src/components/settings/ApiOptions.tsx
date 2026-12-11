import React, { memo, useCallback, useEffect, useMemo, useState } from "react"
import { VSCodeLink } from "@vscode/webview-ui-toolkit/react"

import {
	type ExtensionMessage,
	type ModelInfo,
	type ProviderName,
	type OrganizationAllowList,
	type ProviderSettings,
	isProviderName,
	isCuratedProvider,
	getModelId,
	openAiModelDiscoveryResultSchema,
	openAiModelInfoSaneDefaults,
	resolveModelParameterApplicability,
} from "@alpha-code/types"

import {
	getProviderServiceConfig,
	getDefaultModelIdForProvider,
	getStaticModelsForProvider,
	shouldUseGenericModelPicker,
	handleModelChangeSideEffects,
} from "./utils/providerModelConfig"

import { vscode } from "@src/utils/vscode"
import { validateApiConfigurationExcludingModelErrors, getModelValidationError } from "@src/utils/validate"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useSelectedModel } from "@src/components/ui/hooks/useSelectedModel"
import { filterProviders, filterModels } from "./utils/organizationFilters"
import { SearchableSelect, Collapsible, CollapsibleTrigger, CollapsibleContent } from "@src/components/ui"

import { OpenAICompatible, Vertex, VSCodeLM } from "./providers"
import { CuratedProvider, CuratedProviderAdvanced } from "./providers/CuratedProvider"
import { Bedrock } from "./providers/Bedrock"
import { ChatGptAuth } from "./providers/ChatGptAuth"

import { MODELS_BY_PROVIDER, PROVIDERS } from "./constants"
import { inputEventTransform, noTransform } from "./transforms"
import { ModelPicker } from "./ModelPicker"
import { ApiErrorMessage } from "./ApiErrorMessage"
import { ThinkingBudget } from "./ThinkingBudget"
import { Verbosity } from "./Verbosity"
import { TemperatureControl } from "./TemperatureControl"
import { RateLimitSecondsControl } from "./RateLimitSecondsControl"
import { SettingsHelp } from "./SettingsHelp"
import { buildDocLink } from "@src/utils/docLinks"

export interface ApiOptionsProps {
	uriScheme: string | undefined
	/** Stable identity of the caller's settings buffer, independent of live profile refreshes. */
	profileIdentity?: string
	apiConfiguration: ProviderSettings
	setApiConfigurationField: <K extends keyof ProviderSettings>(
		field: K,
		value: ProviderSettings[K],
		isUserAction?: boolean,
	) => void
	fromWelcomeView?: boolean
	errorMessage: string | undefined
	setErrorMessage: React.Dispatch<React.SetStateAction<string | undefined>>
}

const ApiOptions = ({
	apiConfiguration,
	profileIdentity,
	setApiConfigurationField,
	fromWelcomeView,
	errorMessage,
	setErrorMessage,
}: ApiOptionsProps) => {
	const { t } = useAppTranslation()
	const organizationAllowList = useMemo<OrganizationAllowList>(() => ({ allowAll: true, providers: {} }), [])

	const [isAdvancedSettingsOpen, setIsAdvancedSettingsOpen] = useState(false)
	const [outputTokenLimitError, setOutputTokenLimitError] = useState<string | undefined>()

	const handleInputChange = useCallback(
		<K extends keyof ProviderSettings, E>(
			field: K,
			transform: (event: E) => ProviderSettings[K] = inputEventTransform,
		) =>
			(event: E | Event) => {
				setApiConfigurationField(field, transform(event as E))
			},
		[setApiConfigurationField],
	)

	const {
		provider: selectedProvider,
		id: selectedModelId,
		info: selectedModelInfo,
	} = useSelectedModel(apiConfiguration)
	const activeSelectedProvider: ProviderName | undefined = isProviderName(selectedProvider)
		? selectedProvider
		: undefined
	const isUnsupportedSelectedProvider =
		typeof apiConfiguration.apiProvider === "string" && !isProviderName(apiConfiguration.apiProvider)
	const parameterApplicability = resolveModelParameterApplicability({
		provider: selectedProvider,
		modelId: selectedModelId,
		model: selectedModelInfo,
		settings: apiConfiguration,
	})

	// Update `apiModelId` whenever `selectedModelId` changes.
	useEffect(() => {
		if (isUnsupportedSelectedProvider) {
			return
		}

		if (selectedModelId && apiConfiguration.apiModelId !== selectedModelId) {
			// Pass false as third parameter to indicate this is not a user action
			// This is an internal sync, not a user-initiated change
			setApiConfigurationField("apiModelId", selectedModelId, false)
		}
	}, [selectedModelId, setApiConfigurationField, apiConfiguration.apiModelId, isUnsupportedSelectedProvider])

	const { openAiBaseUrl, openAiApiKey, openAiHeaders } = apiConfiguration
	const modelConnection = useMemo(
		() =>
			selectedProvider === "openai" && openAiBaseUrl && openAiApiKey
				? { profileIdentity, baseUrl: openAiBaseUrl, apiKey: openAiApiKey, openAiHeaders }
				: undefined,
		[selectedProvider, profileIdentity, openAiBaseUrl, openAiApiKey, openAiHeaders],
	)
	const [modelCatalog, setModelCatalog] = useState<
		{ connection: NonNullable<typeof modelConnection> } & (
			| { status: "success"; models: Record<string, ModelInfo> }
			| { status: "error" }
		)
	>()
	const currentCatalog = modelCatalog?.connection === modelConnection ? modelCatalog : undefined
	const openAiModels = currentCatalog?.status === "success" ? currentCatalog.models : null
	useEffect(() => {
		setModelCatalog(undefined)
		if (!modelConnection) return

		const requestId = crypto.randomUUID()
		let awaitingResult = false
		const receive = ({ data }: MessageEvent<ExtensionMessage>) => {
			if (!awaitingResult || data?.type !== "openAiModels" || data.requestId !== requestId) return
			const result = openAiModelDiscoveryResultSchema.safeParse(data.openAiModelDiscovery)
			if (!result.success) return
			awaitingResult = false
			setModelCatalog(
				result.data.status === "success"
					? {
							connection: modelConnection,
							status: "success",
							models: Object.fromEntries(
								result.data.models.map((id) => [id, openAiModelInfoSaneDefaults]),
							),
						}
					: { connection: modelConnection, status: "error" },
			)
		}
		window.addEventListener("message", receive)
		const timer = setTimeout(() => {
			awaitingResult = true
			vscode.postMessage({
				type: "requestOpenAiModels",
				requestId,
				values: {
					baseUrl: modelConnection.baseUrl,
					apiKey: modelConnection.apiKey,
					customHeaders: {},
					openAiHeaders: modelConnection.openAiHeaders ?? {},
				},
			})
		}, 250)
		return () => {
			clearTimeout(timer)
			window.removeEventListener("message", receive)
			if (awaitingResult) vscode.postMessage({ type: "cancelOpenAiModelDiscovery", requestId })
		}
	}, [modelConnection])

	useEffect(() => {
		if (isUnsupportedSelectedProvider) {
			setErrorMessage(undefined)
			return
		}

		const apiValidationResult = validateApiConfigurationExcludingModelErrors(
			apiConfiguration,
			undefined,
			organizationAllowList,
		)
		setErrorMessage(
			apiValidationResult ??
				(selectedProvider === "openai" || isCuratedProvider(selectedProvider)
					? outputTokenLimitError
					: undefined),
		)
	}, [
		apiConfiguration,
		organizationAllowList,
		setErrorMessage,
		isUnsupportedSelectedProvider,
		selectedProvider,
		outputTokenLimitError,
	])

	const onProviderChange = useCallback(
		(value: ProviderName) => {
			setApiConfigurationField("apiProvider", value)

			const validateAndResetModel = (
				provider: ProviderName,
				modelId: string | undefined,
				field: keyof ProviderSettings,
				defaultValue?: string,
			) => {
				// in case we haven't set a default value for a provider
				if (!defaultValue) return

				// 1) If nothing is set, initialize to the provider default.
				if (!modelId) {
					setApiConfigurationField(field, defaultValue, false)
					handleModelChangeSideEffects(provider, defaultValue, setApiConfigurationField)
					return
				}

				// 2) If something *is* set, ensure it's valid for the newly selected provider.
				//
				// Without this, switching providers can leave the UI showing a model from the
				// previously selected provider (including model IDs that don't exist for the
				// newly selected provider).
				//
				// Note: We only validate providers with static model lists.
				const staticModels = MODELS_BY_PROVIDER[provider]
				if (!staticModels) {
					return
				}

				const filteredModels = filterModels(staticModels, provider, organizationAllowList)
				const isValidModel = !!filteredModels && Object.prototype.hasOwnProperty.call(filteredModels, modelId)
				if (!isValidModel) {
					setApiConfigurationField(field, defaultValue, false)
					handleModelChangeSideEffects(provider, defaultValue, setApiConfigurationField)
				}
			}

			if (shouldUseGenericModelPicker(value)) {
				validateAndResetModel(
					value,
					getModelId({ ...apiConfiguration, apiProvider: value }),
					"apiModelId",
					getDefaultModelIdForProvider(value),
				)
			}
		},
		[setApiConfigurationField, apiConfiguration, organizationAllowList],
	)

	const modelValidationError = useMemo(() => {
		return getModelValidationError(apiConfiguration, undefined, organizationAllowList)
	}, [apiConfiguration, organizationAllowList])

	const docs = useMemo(() => {
		const provider = PROVIDERS.find(({ value }) => value === selectedProvider)
		const name = provider?.label

		if (!name) {
			return undefined
		}

		// Get the URL slug - use custom mapping if available, otherwise use the provider key.
		const slugs: Record<string, string> = {
			"openai-native": "openai",
			openai: "openai-compatible",
		}

		const slug = slugs[selectedProvider] || selectedProvider
		return {
			url: buildDocLink(`providers/${slug}`, "provider_docs"),
			name,
		}
	}, [selectedProvider])

	// Convert providers to SearchableSelect options
	const providerOptions = useMemo(() => {
		// First filter by organization allow list
		const allowedProviders = filterProviders(PROVIDERS, organizationAllowList)

		// Then filter out static providers that have no models (unless currently selected)
		const providersWithModels = allowedProviders.filter(({ value }) => {
			// Always show the currently selected provider to avoid breaking existing configurations
			// Use apiConfiguration.apiProvider directly since that's what's actually selected
			if (value === apiConfiguration.apiProvider) {
				return true
			}

			// Check if this is a static provider (has models in MODELS_BY_PROVIDER)
			const staticModels = MODELS_BY_PROVIDER[value as ProviderName]

			// If it's a static provider, check if it has any models after filtering
			if (staticModels) {
				const filteredModels = filterModels(staticModels, value as ProviderName, organizationAllowList)
				// Hide the provider if it has no models after filtering
				return filteredModels && Object.keys(filteredModels).length > 0
			}

			// If it's a dynamic provider (not in MODELS_BY_PROVIDER), always show it
			// to avoid race conditions with async model fetching
			return true
		})

		const options = providersWithModels.map(({ value, label }) => ({
			value,
			label: t(`settings:providers.names.${value}`, { defaultValue: label }),
		}))

		return options
	}, [organizationAllowList, apiConfiguration.apiProvider, t])

	const advancedSettings = (
		<>
			{isCuratedProvider(selectedProvider) && (
				<CuratedProviderAdvanced
					key={`${profileIdentity ?? ""}:${selectedProvider}`}
					provider={selectedProvider}
					apiConfiguration={apiConfiguration}
					setApiConfigurationField={setApiConfigurationField}
					onOutputTokenLimitError={setOutputTokenLimitError}
				/>
			)}
			{!fromWelcomeView && selectedProvider !== "vscode-lm" && (
				<ThinkingBudget
					key={`${selectedProvider}-${selectedModelId}`}
					apiConfiguration={apiConfiguration}
					setApiConfigurationField={setApiConfigurationField}
					modelInfo={selectedModelInfo}
					showReasoningEffort={false}
				/>
			)}
			{!fromWelcomeView && parameterApplicability.supportsVerbosity && (
				<Verbosity
					apiConfiguration={apiConfiguration}
					setApiConfigurationField={setApiConfigurationField}
					modelInfo={selectedModelInfo}
					modelId={selectedModelId}
				/>
			)}
			{!fromWelcomeView && parameterApplicability.supportsTemperature && (
				<TemperatureControl
					value={apiConfiguration.modelTemperature}
					onChange={handleInputChange("modelTemperature", noTransform)}
					maxValue={2}
					defaultValue={selectedModelInfo?.defaultTemperature}
				/>
			)}
			{!fromWelcomeView && (
				<RateLimitSecondsControl
					value={apiConfiguration.rateLimitSeconds || 0}
					onChange={(value) => setApiConfigurationField("rateLimitSeconds", value)}
				/>
			)}
		</>
	)

	return (
		<div className="flex flex-col gap-2">
			<div className="flex min-w-0 flex-col gap-1">
				<div className="flex items-center gap-1">
					<span className="font-medium">{t("settings:providers.apiProvider")}</span>
					{docs && (
						<SettingsHelp label={t("settings:providers.apiProvider")}>
							<VSCodeLink href={docs.url} target="_blank">
								{t("settings:providers.apiProviderDocs")}
							</VSCodeLink>
						</SettingsHelp>
					)}
				</div>
				<SearchableSelect
					value={selectedProvider}
					aria-label={t("settings:providers.apiProvider")}
					onValueChange={(value) => onProviderChange(value as ProviderName)}
					options={providerOptions}
					placeholder={t("settings:common.select")}
					searchPlaceholder={t("settings:providers.searchProviderPlaceholder")}
					emptyMessage={t("settings:providers.noProviderMatchFound")}
					className="w-full min-w-0"
					data-testid="provider-select"
				/>
			</div>

			{errorMessage && <ApiErrorMessage errorMessage={errorMessage} />}

			{isUnsupportedSelectedProvider ? (
				<div
					className="rounded-md border border-vscode-panel-border px-3 py-2 text-sm text-vscode-descriptionForeground"
					data-testid="retired-provider-message">
					{t("settings:providers.retiredProviderMessage")}
				</div>
			) : (
				<>
					{selectedProvider === "bedrock" && (
						<Bedrock
							apiConfiguration={apiConfiguration}
							setApiConfigurationField={setApiConfigurationField}
						/>
					)}
					{selectedProvider === "openai-codex" && <ChatGptAuth />}
					{isCuratedProvider(selectedProvider) && (
						<CuratedProvider
							key={`${profileIdentity ?? ""}:${selectedProvider}`}
							provider={selectedProvider}
							apiConfiguration={apiConfiguration}
							setApiConfigurationField={setApiConfigurationField}
						/>
					)}
					{selectedProvider === "vertex" && (
						<Vertex
							apiConfiguration={apiConfiguration}
							setApiConfigurationField={setApiConfigurationField}
						/>
					)}

					{currentCatalog?.status === "error" && (
						<p role="status" className="text-sm text-vscode-errorForeground">
							{t("settings:providers.openAiModelDiscoveryFailed")}
						</p>
					)}
					{selectedProvider === "openai" && (
						<OpenAICompatible
							key={profileIdentity}
							apiConfiguration={apiConfiguration}
							models={openAiModels}
							setApiConfigurationField={setApiConfigurationField}
							organizationAllowList={organizationAllowList}
							modelValidationError={modelValidationError}
							simplifySettings={fromWelcomeView}
							onOutputTokenLimitError={setOutputTokenLimitError}
							advancedSettings={advancedSettings}
						/>
					)}

					{selectedProvider === "vscode-lm" && (
						<VSCodeLM
							apiConfiguration={apiConfiguration}
							setApiConfigurationField={setApiConfigurationField}
						/>
					)}

					{/* Generic model picker for providers with static models */}
					{activeSelectedProvider && shouldUseGenericModelPicker(activeSelectedProvider) && (
						<>
							<ModelPicker
								apiConfiguration={apiConfiguration}
								setApiConfigurationField={setApiConfigurationField}
								defaultModelId={getDefaultModelIdForProvider(activeSelectedProvider, apiConfiguration)}
								models={getStaticModelsForProvider(activeSelectedProvider)}
								modelIdKey="apiModelId"
								allowCustomModel={!isCuratedProvider(activeSelectedProvider)}
								serviceName={getProviderServiceConfig(activeSelectedProvider).serviceName}
								serviceUrl={
									isCuratedProvider(activeSelectedProvider)
										? ""
										: getProviderServiceConfig(activeSelectedProvider).serviceUrl
								}
								hidePricing={activeSelectedProvider === "openai-codex"}
								organizationAllowList={organizationAllowList}
								errorMessage={modelValidationError}
								simplifySettings={fromWelcomeView}
								onModelChange={(modelId) =>
									handleModelChangeSideEffects(
										activeSelectedProvider,
										modelId,
										setApiConfigurationField,
									)
								}
							/>
						</>
					)}

					{selectedProvider !== "openai" &&
						(!fromWelcomeView ||
							(isCuratedProvider(selectedProvider) && selectedProvider !== "openai-codex")) && (
							<Collapsible open={isAdvancedSettingsOpen} onOpenChange={setIsAdvancedSettingsOpen}>
								<CollapsibleTrigger className="flex items-center gap-1 w-full cursor-pointer hover:opacity-80 mb-2">
									<span
										className={`codicon codicon-chevron-${isAdvancedSettingsOpen ? "down" : "right"}`}
										aria-hidden="true"></span>
									<span className="font-medium">{t("settings:providers.advancedModel")}</span>
								</CollapsibleTrigger>
								<CollapsibleContent forceMount hidden={!isAdvancedSettingsOpen} className="space-y-3">
									{advancedSettings}
								</CollapsibleContent>
							</Collapsible>
						)}
				</>
			)}
		</div>
	)
}

export default memo(ApiOptions)
