import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WebviewMessage } from "@alpha-code/types"
vi.mock("../../../services/tickets/TicketChat", () => ({ searchTicketMentions: vi.fn() }))
import { searchTicketMentions } from "../../../services/tickets/TicketChat"
import * as workspacePath from "../../../utils/path"
import { webviewMessageHandler } from "../webviewMessageHandler"
import type { AlphaProvider } from "../AlphaProvider"

describe("project ticket search routing", () => {
	const response = { type: "ticketSearchResults" as const, requestId: "lookup", tickets: [] }
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(searchTicketMentions).mockResolvedValue(response)
	})
	function provider() {
		return {
			cwd: "/workspace",
			getCurrentTask: vi.fn(() => ({ cwd: "/foreground-project" })),
			getLiveTask: vi.fn((id: string) => (id === "editor" ? { cwd: "/editor-project" } : undefined)),
			postMessageToWebview: vi.fn(),
		}
	}
	it("uses the editor task's project even when a different project is foreground", async () => {
		const host = provider()
		const message = { type: "searchTickets" as const, taskId: "editor", requestId: "lookup", query: "" }
		await webviewMessageHandler(host as unknown as AlphaProvider, message)
		expect(searchTicketMentions).toHaveBeenCalledExactlyOnceWith("/editor-project", message)
	})
	it("uses the selected workspace for a draft lookup without a captured project", async () => {
		const host = provider()
		const selectedRoot = vi.spyOn(workspacePath, "getWorkspacePath").mockReturnValue("/selected-project")
		try {
			const message: WebviewMessage = {
				type: "searchTickets",
				workspaceScope: true,
				requestId: "lookup",
				query: "",
			}
			await webviewMessageHandler(host as unknown as AlphaProvider, message)
			expect(searchTicketMentions).toHaveBeenCalledExactlyOnceWith("/selected-project", message)
			expect(host.getCurrentTask).not.toHaveBeenCalled()
		} finally {
			selectedRoot.mockRestore()
		}
	})
	it("fails closed for an unknown task instead of searching the foreground project", async () => {
		const host = provider()
		await webviewMessageHandler(host as unknown as AlphaProvider, {
			type: "searchTickets",
			taskId: "unknown",
			requestId: "lookup",
			query: "",
		})
		expect(searchTicketMentions).not.toHaveBeenCalled()
		expect(host.postMessageToWebview).toHaveBeenCalledWith({
			type: "ticketSearchResults",
			ticketSearch: { ...response, error: true },
		})
	})
	it("retains the draft project captured before a foreground task switch", async () => {
		const host = provider()
		const cancellation = new AbortController()
		const message = { type: "searchTickets" as const, requestId: "lookup", query: "" }
		await webviewMessageHandler(host as unknown as AlphaProvider, message, {
			ticketSearch: { signal: cancellation.signal, cwd: "/workspace" },
		})
		expect(searchTicketMentions).toHaveBeenCalledExactlyOnceWith("/workspace", message, cancellation.signal)
		expect(host.postMessageToWebview).toHaveBeenCalledWith({ type: "ticketSearchResults", ticketSearch: response })
	})
	it("discards a superseded lookup even if the reader returns after cancellation", async () => {
		const host = provider()
		const cancellation = new AbortController()
		const reason = new Error("Ticket query superseded")
		let finish!: () => void
		vi.mocked(searchTicketMentions).mockImplementation(
			() => new Promise((resolve) => (finish = () => resolve(response))),
		)
		const lookup = webviewMessageHandler(
			host as unknown as AlphaProvider,
			{ type: "searchTickets", taskId: "editor", requestId: "lookup", query: "" },
			{ ticketSearch: { signal: cancellation.signal, cwd: "/editor-project" } },
		)
		cancellation.abort(reason)
		finish()
		await expect(lookup).rejects.toBe(reason)
		expect(host.postMessageToWebview).not.toHaveBeenCalled()
	})
	it("does not widen an unknown task's scope using a captured project", async () => {
		const host = provider()
		await webviewMessageHandler(
			host as unknown as AlphaProvider,
			{ type: "searchTickets", taskId: "unknown", requestId: "lookup", query: "" },
			{ ticketSearch: { signal: new AbortController().signal, cwd: "/editor-project" } },
		)
		expect(searchTicketMentions).not.toHaveBeenCalled()
		expect(host.postMessageToWebview).toHaveBeenCalledWith({
			type: "ticketSearchResults",
			ticketSearch: { ...response, error: true },
		})
	})
})
