import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"

import type { HistoryItem } from "@alpha-code/types"

import { t } from "../../../i18n"
import { GlobalFileNames } from "../../../shared/globalFileNames"
import { TaskHistoryStore } from "../../task-persistence/TaskHistoryStore"
import { AlphaProvider } from "../AlphaProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"

vi.mock("vscode", async (original) => {
	const actual = await original<typeof vscode>()
	return {
		...actual,
		window: { ...actual.window, showSaveDialog: vi.fn(), showTextDocument: vi.fn() },
	}
})

const historyItem = {
	id: "export-task",
	task: "Saved chat",
	number: 1,
	ts: 1_000,
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
} satisfies HistoryItem

describe("Markdown task export", () => {
	let storage: string
	let directory: string
	let destination: vscode.Uri
	let store: TaskHistoryStore
	let provider: AlphaProvider
	let rememberDestination: ReturnType<typeof vi.fn>

	beforeEach(async () => {
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-task-export-"))
		directory = path.join(storage, "tasks", historyItem.id)
		await fs.mkdir(directory, { recursive: true })
		await fs.writeFile(path.join(directory, GlobalFileNames.historyItem), JSON.stringify(historyItem))
		destination = vscode.Uri.file(path.join(storage, "export.md"))
		await fs.writeFile(destination.fsPath, "Previous export")
		vi.mocked(vscode.window.showSaveDialog).mockResolvedValue(destination)
		vi.spyOn(vscode.workspace.fs, "writeFile").mockImplementation((uri, data) => fs.writeFile(uri.fsPath, data))
		vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
		store = new TaskHistoryStore(storage)
		rememberDestination = vi.fn().mockResolvedValue(undefined)
		provider = Object.assign(Object.create(AlphaProvider.prototype), {
			taskHistoryStore: store,
			taskHistoryStoreReady: Promise.resolve(),
			taskSessions: { isHistoryDeleting: () => false },
			legacyTaskHistoryMigrationComplete: true,
			getLiveTask: (id: string) => (id === historyItem.id ? { taskId: id } : undefined),
			contextProxy: {
				globalStorageUri: { fsPath: storage },
				getValue: () => undefined,
				setValue: rememberDestination,
			},
		})
	})

	afterEach(async () => {
		vi.clearAllMocks()
		vi.restoreAllMocks()
		await store.dispose()
		await fs.rm(storage, { recursive: true, force: true })
	})

	it("exports legacy conversation bytes from the captured task directory without migrating them", async () => {
		const source = path.join(directory, "claude_messages.json")
		const original = JSON.stringify([
			{ role: "user", content: "Legacy question" },
			{ type: "reasoning", encrypted_content: "Replay state" },
			{ role: "assistant", content: [{ type: "text", text: "Legacy answer" }] },
		])
		await fs.writeFile(source, original)
		const otherRoot = path.join(storage, "other-storage")
		const otherDirectory = path.join(otherRoot, "tasks", historyItem.id)
		await fs.mkdir(otherDirectory, { recursive: true })
		await fs.writeFile(
			path.join(otherDirectory, GlobalFileNames.apiConversationHistory),
			JSON.stringify([{ role: "user", content: "Other storage root" }]),
		)
		const configuration = vscode.workspace.getConfiguration()
		const config = vi
			.spyOn(vscode.workspace, "getConfiguration")
			.mockReturnValue({ ...configuration, get: vi.fn().mockReturnValue(otherRoot) })
			.mockReturnValueOnce({ ...configuration, get: vi.fn().mockReturnValue(storage) })

		await webviewMessageHandler(provider, { type: "exportTaskWithId", text: historyItem.id })

		expect(await fs.readFile(destination.fsPath, "utf8")).toBe(
			"**User:**\n\nLegacy question\n\n---\n\n**Assistant:**\n\nLegacy answer\n\n",
		)
		expect(config).toHaveBeenCalledTimes(1)
		expect(await fs.readFile(source, "utf8")).toBe(original)
		expect(await fs.readdir(directory)).toEqual(["claude_messages.json", GlobalFileNames.historyItem].sort())
		expect(rememberDestination).toHaveBeenCalledWith("lastTaskExportPath", destination.fsPath)
	})

	it.each([
		["missing", undefined],
		["truncated JSON", "[{"],
		["invalid message shape", "[{},null]"],
	])("keeps a previous export and reports %s saved history before displaying a picker", async (_label, original) => {
		const source = path.join(directory, GlobalFileNames.apiConversationHistory)
		if (original !== undefined) await fs.writeFile(source, original)

		await webviewMessageHandler(provider, { type: "exportCurrentTask", taskId: historyItem.id })

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(t("common:tasks.history_export_read_failed"))
		expect(vscode.window.showSaveDialog).not.toHaveBeenCalled()
		expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
		expect(rememberDestination).not.toHaveBeenCalled()
		expect(await fs.readFile(destination.fsPath, "utf8")).toBe("Previous export")
		if (original !== undefined) expect(await fs.readFile(source, "utf8")).toBe(original)
	})
})
