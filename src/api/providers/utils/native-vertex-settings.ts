import { hasCustomVertexConnection } from "@alpha-code/types"
import { z } from "zod"
import { t } from "../../../i18n"

/** Preserve saved route intent: removing a gateway must never silently dispatch to Google instead. */
export function assertNativeVertexSettings(options: object): void {
	if (hasCustomVertexConnection(options)) throw new Error(t("embeddings:serviceFactory.vertexGatewayRemoved"))
}

const requiredString = z.string().min(1)
const credentialObject = z.looseObject({
	client_email: z.string().optional(),
	private_key: z.string().optional(),
	private_key_id: z.string().optional(),
	project_id: z.string().optional(),
	client_id: z.string().optional(),
	client_secret: z.string().optional(),
	refresh_token: z.string().optional(),
	quota_project_id: z.string().optional(),
	universe_domain: z.string().optional(),
})
const googleCredentialSchema = z.union([
	credentialObject.extend({
		type: z.literal("service_account").optional(),
		client_email: requiredString,
		private_key: requiredString,
	}),
	credentialObject.extend({
		type: z.enum(["authorized_user", "external_account_authorized_user"]),
		client_id: requiredString,
		client_secret: requiredString,
		refresh_token: requiredString,
	}),
	credentialObject.extend({
		type: z.literal("impersonated_service_account"),
		source_credentials: z.looseObject({}),
		service_account_impersonation_url: requiredString,
	}),
	credentialObject.extend({
		type: z.literal("external_account"),
		audience: requiredString,
		subject_token_type: requiredString,
		token_url: requiredString.optional(),
		credential_source: z.looseObject({}),
	}),
])

export function getNativeVertexGoogleAuthOptions({
	vertexJsonCredentials,
	vertexKeyFile,
}: {
	vertexJsonCredentials?: string
	vertexKeyFile?: string
}) {
	if (vertexJsonCredentials === undefined || vertexJsonCredentials === "") {
		return vertexKeyFile ? { keyFile: vertexKeyFile } : undefined
	}

	// GoogleAuth 9.15.1 treats absent credentials as permission to use ADC.
	// Keep an explicit credential on its own path even if it cannot be decoded.
	let decoded: unknown
	try {
		decoded = JSON.parse(vertexJsonCredentials)
	} catch {
		throw new Error(t("embeddings:serviceFactory.vertexInvalidCredentials"))
	}
	const credential = googleCredentialSchema.safeParse(decoded)
	if (!credential.success) throw new Error(t("embeddings:serviceFactory.vertexInvalidCredentials"))
	return { credentials: credential.data }
}
