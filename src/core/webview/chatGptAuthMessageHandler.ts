import { chatGptAuthActionSchema, type ExtensionMessage } from "@alpha-code/types"

import { ChatGptAuthService } from "../../services/chatgpt/ChatGptAuthService"
import { t } from "../../i18n"

type AuthView = {
	postMessageToWebview(message: ExtensionMessage): Promise<void>
}

function accountFailureMessage(error: unknown): string {
	// OAuth failures can contain authorization codes or tokens. Only host-owned text crosses IPC.
	const code = error instanceof Error && "code" in error ? error.code : undefined
	if (code === "chatgpt_revocation_unconfirmed") return t("common:chatGptAuth.revocationUnconfirmed")
	if (code === "chatgpt_sign_out_account_changed") return t("common:chatGptAuth.signOutAccountChanged")
	return t("common:chatGptAuth.failed")
}

/** Browser sign-in belongs to the host service, so it never holds the settings message queue. */
export async function handleChatGptAuthMessage(
	view: AuthView,
	message: unknown,
	isCurrentWebview = () => true,
): Promise<void> {
	const post = async (response: ExtensionMessage) => {
		if (isCurrentWebview()) await view.postMessageToWebview(response)
	}
	const parsed = chatGptAuthActionSchema.safeParse(message)
	if (!parsed.success) {
		await post({ type: "chatGptAuthError", text: t("common:chatGptAuth.invalidAction") })
		return
	}
	const action = parsed.data
	const auth = ChatGptAuthService.tryGetInstance()
	if (action.type === "chatGptSignOut") {
		const finish = (text?: string) =>
			post({ type: "chatGptSignOutResult", requestId: action.requestId, ...(text === undefined ? {} : { text }) })
		if (!auth) {
			await finish(t("common:chatGptAuth.unavailable"))
			return
		}
		let failure: string | undefined
		try {
			await auth.signOut(action.accountId)
		} catch (error) {
			failure = accountFailureMessage(error)
		}
		try {
			await post({ type: "chatGptAuthStatus", chatGptAuthStatus: await auth.getStatus() })
		} finally {
			await finish(failure)
		}
		return
	}
	if (!auth) {
		await post({ type: "chatGptAuthError", text: t("common:chatGptAuth.unavailable") })
		return
	}
	const publish = async () => post({ type: "chatGptAuthStatus", chatGptAuthStatus: await auth.getStatus() })
	const reportFailure = async (error: unknown) => {
		if (!(error instanceof Error && error.name === "AbortError")) {
			await post({ type: "chatGptAuthError", text: accountFailureMessage(error) })
		}
		await publish()
	}
	try {
		switch (action.type) {
			case "chatGptSignIn":
				// The service owns cancellation and shutdown for this bounded browser operation.
				void auth
					.signIn({ accountId: action.accountId, newAccount: action.newAccount })
					.then(publish, reportFailure)
					.catch(() => undefined)
				break
			case "chatGptCancelSignIn":
				auth.cancelSignIn()
				break
			case "chatGptSelectAccount":
				await auth.selectAccount(action.accountId)
				break
			case "chatGptAuthStatus":
				break
		}
		await publish()
	} catch (error) {
		await reportFailure(error)
	}
}
