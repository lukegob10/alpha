import i18next from "../../../../i18n"
import embeddingTranslations from "../../../../i18n/locales/en/embeddings.json"

import { formatEmbeddingError, withValidationErrorHandling } from "../validation-helpers"

describe("embedding validation error contracts", () => {
	beforeAll(() => {
		i18next.addResourceBundle("en", "embeddings", embeddingTranslations, true, true)
	})

	it.each([
		[401, "Authentication failed"],
		[403, "Authentication failed"],
		[404, "Invalid API endpoint"],
		[429, "not available"],
		[503, "Invalid embedder configuration"],
	] as const)("returns actionable configuration guidance for HTTP %s", async (status, message) => {
		const result = await withValidationErrorHandling(async () => {
			throw Object.assign(new Error("Provider rejected the validation request"), { response: { status } })
		}, "vertex")

		expect(result.valid).toBe(false)
		expect(result.error).toContain(message)
	})

	it("retains a provider's actionable configuration error", async () => {
		const result = await withValidationErrorHandling(async () => {
			throw new Error("The embedding deployment is not ready")
		}, "vertex")

		expect(result).toEqual({ valid: false, error: "The embedding deployment is not ready" })
	})

	it("returns connection guidance when the embedding service cannot be reached", async () => {
		const result = await withValidationErrorHandling(async () => {
			throw new Error("ECONNREFUSED")
		}, "vertex")

		expect(result.valid).toBe(false)
		expect(result.error).toContain("Failed to connect")
	})

	it("preserves a custom validator's returned result", async () => {
		const result = { valid: false, error: "Choose an embedding model" }
		await expect(withValidationErrorHandling(async () => result, "vertex")).resolves.toEqual(result)
	})

	it("retains provider status, attempt count and message after retries are exhausted", () => {
		const result = formatEmbeddingError(Object.assign(new Error("Service overloaded"), { status: 503 }), 3)

		expect(result.message).toBe("Failed to create embeddings after 3 attempts: HTTP 503 - Service overloaded")
	})

	it.each([{ code: "429" }, { statusCode: 429 }])("retains a rate-limit status from %o", async (fields) => {
		const error = Object.assign(new Error("Quota exhausted"), fields)
		expect(formatEmbeddingError(error, 3).message).toBe(
			"Failed to create embeddings after 3 attempts: HTTP 429 - Quota exhausted",
		)
		const result = await withValidationErrorHandling(async () => {
			throw error
		}, "vertex")
		expect(result.error).toContain("not available")
	})

	it("preserves the HTTP response status over an SDK code for diagnostics", () => {
		const error = Object.assign(new Error("Invalid credential"), { response: { status: 401 }, code: 503 })
		expect(formatEmbeddingError(error, 1).message).toContain("Authentication failed")
	})

	it("retains status diagnostics from a legacy message", async () => {
		const result = await withValidationErrorHandling(async () => {
			throw new Error("HTTP 404: Deployment missing")
		}, "vertex")
		expect(result.error).toContain("Invalid API endpoint")
	})

	it("retains a status exposed only when the provider error is serialized", () => {
		const error = Object.assign(new Error("Invalid credential"), { toJSON: () => ({ status: 401 }) })
		expect(formatEmbeddingError(error, 1).message).toContain("Authentication failed")
	})

	it.each([401, "401"])("provides credential guidance for authentication status %j", (status) => {
		const result = formatEmbeddingError(Object.assign(new Error("Invalid credential"), { status }), 1)

		expect(result.message).toContain("Authentication failed")
		expect(result.message).toContain("API key")
	})
})
