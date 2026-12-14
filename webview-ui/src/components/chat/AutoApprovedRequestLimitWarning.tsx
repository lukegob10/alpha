import React, { memo, useState } from "react"
import { Trans } from "react-i18next"
import { z } from "zod"

import type { AlphaMessage } from "@alpha-code/types"

import { vscode } from "@src/utils/vscode"
import { Button } from "@src/components/ui"

type AutoApprovedRequestLimitWarningProps = {
	message: AlphaMessage
	taskId?: string
	activeAskTs?: number | null
}

const approvalLimitSchema = z.object({
	count: z.union([z.number().nonnegative(), z.string().regex(/^\d+(?:\.\d+)?$/)]),
	type: z.enum(["requests", "cost"]).default("requests"),
})

export const AutoApprovedRequestLimitWarning = memo((props: AutoApprovedRequestLimitWarningProps) => {
	const { message, taskId, activeAskTs } = props
	const [buttonClicked, setButtonClicked] = useState(false)
	if (buttonClicked || !message.text) return null

	let payload: unknown
	try {
		payload = JSON.parse(message.text)
	} catch {
		return null
	}
	const parsed = approvalLimitSchema.safeParse(payload)
	if (!parsed.success) return null

	const { count, type } = parsed.data
	const isCostLimit = type === "cost"
	const titleKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.title"
		: "ask.autoApprovedRequestLimitReached.title"
	const descriptionKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.description"
		: "ask.autoApprovedRequestLimitReached.description"
	const buttonKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.button"
		: "ask.autoApprovedRequestLimitReached.button"

	return (
		<>
			<div style={{ display: "flex", alignItems: "center", gap: "8px", color: "var(--vscode-foreground)" }}>
				<span className="codicon codicon-warning" />
				<span style={{ fontWeight: "bold" }}>
					<Trans i18nKey={titleKey} ns="chat" />
				</span>
			</div>

			<div
				className="bg-vscode-panel-border flex flex-col gap-3"
				style={{
					borderRadius: "4px",
					display: "flex",
					marginTop: "15px",
					padding: "14px 16px 22px",
					justifyContent: "center",
				}}>
				<div className="flex justify-between items-center">
					<Trans i18nKey={descriptionKey} ns="chat" values={{ count }} />
				</div>
				{taskId && activeAskTs === message.ts && !message.partial && !message.isAnswered && (
					<Button
						style={{ width: "100%", padding: "6px", borderRadius: "4px" }}
						onClick={(e) => {
							e.preventDefault()
							setButtonClicked(true)
							vscode.postMessage({
								type: "askResponse",
								askResponse: "yesButtonClicked",
								taskId,
								askMessageTs: message.ts,
							})
						}}>
						<Trans i18nKey={buttonKey} ns="chat" />
					</Button>
				)}
			</div>
		</>
	)
})
