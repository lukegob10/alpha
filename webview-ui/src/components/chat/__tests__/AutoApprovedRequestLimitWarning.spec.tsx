import { fireEvent, render, screen } from "@/utils/test-utils"
import { vscode } from "@src/utils/vscode"

import { AutoApprovedRequestLimitWarning } from "../AutoApprovedRequestLimitWarning"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

vi.mock("react-i18next", async (original) => ({
	...(await original<typeof import("react-i18next")>()),
	Trans: ({ i18nKey, values }: { i18nKey: string; values?: { count: number | string } }) => (
		<span>{[i18nKey, values?.count].filter((value) => value !== undefined).join(" ")}</span>
	),
}))

const warning = (text: string | undefined, activeAskTs: number | null = 2) => (
	<AutoApprovedRequestLimitWarning
		taskId="saved-task"
		activeAskTs={activeAskTs}
		message={{ ts: 2, type: "ask", ask: "auto_approval_max_req_reached", text }}
	/>
)

describe("saved auto-approval limit warning", () => {
	it.each([null, 3])("does not offer Continue for a historical prompt when the active ask is %s", (activeAskTs) => {
		render(warning('{"count":2}', activeAskTs))
		expect(screen.getByText("ask.autoApprovedRequestLimitReached.description 2")).toBeVisible()
		expect(screen.queryByRole("button")).not.toBeInTheDocument()
	})

	it("addresses Continue to the displayed task and prompt", () => {
		render(warning('{"count":2}'))
		fireEvent.click(screen.getByRole("button"))
		expect(vscode.postMessage).toHaveBeenCalledExactlyOnceWith({
			type: "askResponse",
			taskId: "saved-task",
			askMessageTs: 2,
			askResponse: "yesButtonClicked",
		})
		expect(screen.queryByRole("button")).not.toBeInTheDocument()
	})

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
