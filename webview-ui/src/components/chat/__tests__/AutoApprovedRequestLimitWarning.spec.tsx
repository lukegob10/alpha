import { render, screen } from "@/utils/test-utils"

import { AutoApprovedRequestLimitWarning } from "../AutoApprovedRequestLimitWarning"

vi.mock("@src/context/ExtensionStateContext", () => ({
	useShellState: () => ({ currentTaskId: "saved-task" }),
}))

vi.mock("react-i18next", async (original) => ({
	...(await original<typeof import("react-i18next")>()),
	Trans: ({ i18nKey, values }: { i18nKey: string; values?: { count: number | string } }) => (
		<span>{[i18nKey, values?.count].filter((value) => value !== undefined).join(" ")}</span>
	),
}))

const warning = (text: string | undefined) => (
	<AutoApprovedRequestLimitWarning message={{ ts: 2, type: "ask", ask: "auto_approval_max_req_reached", text }} />
)

describe("saved auto-approval limit warning", () => {
	it.each(["null", "{", '{"count":{}}', '{"count":1,"type":"other"}', undefined])(
		"keeps the conversation visible without a Continue button for %j",
		(text) => {
			render(
				<>
					<p>Earlier response</p>
					{warning(text)}
					<p>Later response</p>
				</>,
			)
			expect(screen.getByText("Earlier response")).toBeVisible()
			expect(screen.getByText("Later response")).toBeVisible()
			expect(screen.queryByRole("button")).not.toBeInTheDocument()
		},
	)

	it.each([
		['{"count":2}', "autoApprovedRequestLimitReached", "2"],
		['{"count":"2.50","type":"cost"}', "autoApprovedCostLimitReached", "2.50"],
	])("renders the existing limit display for %j", (text, label, count) => {
		render(warning(text))
		expect(screen.getByText(`ask.${label}.description ${count}`)).toBeVisible()
		expect(screen.getByRole("button", { name: `ask.${label}.button` })).toBeVisible()
	})
})
