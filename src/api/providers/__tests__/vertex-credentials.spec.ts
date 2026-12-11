import { AnthropicVertex } from "@anthropic-ai/vertex-sdk"
import { GoogleGenAI } from "@google/genai"
import { GoogleAuth } from "google-auth-library"
import OpenAI from "openai"
import type { ProviderSettings } from "@alpha-code/types"

import i18n from "../../../i18n"
import embeddingTranslations from "../../../i18n/locales/en/embeddings.json"
import { VertexGeminiEmbedder } from "../../../services/code-index/embedders/vertex"
import { AnthropicVertexHandler } from "../anthropic-vertex"
import { getNativeVertexGoogleAuthOptions } from "../utils/native-vertex-settings"
import { VertexHandler } from "../vertex"
import { VertexOpenAiHandler } from "../vertex-openai"

vi.mock("@anthropic-ai/vertex-sdk", () => ({
	AnthropicVertex: vi.fn(function () {
		return {
			messages: {
				create: vi
					.fn()
					.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: "done" }] }),
			},
		}
	}),
}))
vi.mock("@google/genai", () => ({ GoogleGenAI: vi.fn(function () {}) }))
vi.mock("google-auth-library", () => ({ GoogleAuth: vi.fn(function () {}) }))
vi.mock("openai", async (importOriginal) => ({
	...(await importOriginal<typeof import("openai")>()),
	default: vi.fn(function () {}),
}))

const vertexSettings = { apiProvider: "vertex", projectId: "fixture-project", location: "global" } as const
const authorizedUser = {
	type: "authorized_user",
	client_id: "fixture-id",
	client_secret: "fixture-secret",
	refresh_token: "fixture-refresh-token",
	quota_project_id: "fixture-project",
}

type CredentialSettings = Pick<ProviderSettings, "vertexJsonCredentials" | "vertexKeyFile">
const geminiClientOptions = { vertexai: true, project: vertexSettings.projectId, location: vertexSettings.location }
const cloudPlatformAuthOptions = { scopes: ["https://www.googleapis.com/auth/cloud-platform"] }
const routes = [
	{
		name: "Gemini",
		initialize: async (settings: CredentialSettings) => new VertexHandler({ ...vertexSettings, ...settings }),
		expectDefaults: () => expect(GoogleGenAI).toHaveBeenCalledExactlyOnceWith(geminiClientOptions),
		expectExplicit: () =>
			expect(GoogleGenAI).toHaveBeenCalledExactlyOnceWith({
				...geminiClientOptions,
				googleAuthOptions: { credentials: authorizedUser },
			}),
	},
	{
		name: "Claude",
		initialize: async (settings: CredentialSettings) => {
			const handler = new AnthropicVertexHandler({ ...vertexSettings, ...settings })
			await handler.completePrompt("fixture")
		},
		expectDefaults: () => {
			expect(AnthropicVertex).toHaveBeenCalledOnce()
			expect(GoogleAuth).not.toHaveBeenCalled()
		},
		expectExplicit: () =>
			expect(GoogleAuth).toHaveBeenCalledExactlyOnceWith({
				...cloudPlatformAuthOptions,
				credentials: authorizedUser,
			}),
	},
	{
		name: "OpenAI-compatible",
		initialize: async (settings: CredentialSettings) =>
			new VertexOpenAiHandler({ ...vertexSettings, apiModelId: "partner-model", ...settings }),
		expectDefaults: () => expect(GoogleAuth).toHaveBeenCalledExactlyOnceWith(cloudPlatformAuthOptions),
		expectExplicit: () =>
			expect(GoogleAuth).toHaveBeenCalledExactlyOnceWith({
				...cloudPlatformAuthOptions,
				credentials: authorizedUser,
			}),
	},
	{
		name: "code indexing",
		initialize: async (settings: CredentialSettings) =>
			new VertexGeminiEmbedder({ ...vertexSettings, ...settings }),
		expectDefaults: () => expect(GoogleGenAI).toHaveBeenCalledExactlyOnceWith(geminiClientOptions),
		expectExplicit: () =>
			expect(GoogleGenAI).toHaveBeenCalledExactlyOnceWith({
				...geminiClientOptions,
				googleAuthOptions: { credentials: authorizedUser },
			}),
	},
]

describe("explicit Vertex credentials", () => {
	beforeAll(() => {
		i18n.addResourceBundle("en", "embeddings", embeddingTranslations)
	})
	afterAll(() => {
		i18n.removeResourceBundle("en", "embeddings")
	})
	beforeEach(() => vi.clearAllMocks())

	describe.each(routes)("$name adapter", ({ initialize, expectDefaults, expectExplicit }) => {
		it.each(["incomplete fixture JSON", "null", "[]", '{"type":"authorized_user"}'])(
			"rejects invalid credentials %s before creating any client",
			async (vertexJsonCredentials) => {
				await expect(
					initialize({ vertexJsonCredentials, vertexKeyFile: "unused-fixture.json" }),
				).rejects.toThrow(
					/^(?:Vertex completion error: )?Vertex credentials JSON must contain a valid Google Cloud credential object\.$/,
				)
				expect(GoogleAuth).not.toHaveBeenCalled()
				expect(GoogleGenAI).not.toHaveBeenCalled()
				expect(AnthropicVertex).not.toHaveBeenCalled()
				expect(OpenAI).not.toHaveBeenCalled()
			},
		)

		it("preserves the SDK defaults when credentials are omitted", async () => {
			await initialize({})
			expectDefaults()
		})

		it("prefers valid explicit JSON to a supplied key file", async () => {
			await initialize({
				vertexJsonCredentials: JSON.stringify(authorizedUser),
				vertexKeyFile: "unused-fixture.json",
			})
			expectExplicit()
		})
	})

	it.each([
		{ client_email: "service@example.test", private_key: "fixture-key" },
		{ type: "service_account", client_email: "service@example.test", private_key: "fixture-key" },
		{ ...authorizedUser, type: "external_account_authorized_user" },
		{
			type: "impersonated_service_account",
			source_credentials: authorizedUser,
			service_account_impersonation_url:
				"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/service@example.test:generateAccessToken",
		},
		{
			type: "external_account",
			audience:
				"//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/fixture/providers/fixture",
			subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
			credential_source: { file: "fixture-token.json" },
		},
	])("preserves supported credential fields (%j)", (credentials) => {
		expect(getNativeVertexGoogleAuthOptions({ vertexJsonCredentials: JSON.stringify(credentials) })).toEqual({
			credentials,
		})
	})

	it("uses an explicit key file when the JSON field is cleared", () => {
		expect(getNativeVertexGoogleAuthOptions({ vertexJsonCredentials: "", vertexKeyFile: "fixture.json" })).toEqual({
			keyFile: "fixture.json",
		})
	})
})
