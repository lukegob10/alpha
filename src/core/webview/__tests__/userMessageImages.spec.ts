import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import type * as vscode from "vscode"

import { API } from "../../../extension/api"
import { AlphaIgnoreController } from "../../ignore/AlphaIgnoreController"
import type { AlphaProvider } from "../AlphaProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"

const { prepareImageContent, disposeWatcher } = vi.hoisted(() => ({
	prepareImageContent: vi.fn(),
	disposeWatcher: vi.fn(),
}))

vi.mock("vscode", async (importOriginal) => {
	const actual = await importOriginal<typeof vscode>()
	const listener = () => ({ dispose: () => undefined })
	return {
		...actual,
		RelativePattern: class {},
		workspace: {
			...actual.workspace,
			createFileSystemWatcher: () => ({
				onDidChange: listener,
				onDidCreate: listener,
				onDidDelete: listener,
				dispose: disposeWatcher,
			}),
		},
	}
})

vi.mock("../../tools/helpers/imageDecoder", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../tools/helpers/imageDecoder")>()),
	prepareImageContent,
}))

const pixel = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9ioAAAAASUVORK5CYII=",
	"base64",
)
const dataUrl = `data:image/png;base64,${pixel.toString("base64")}`
const limits = { maxImageFileSize: 1, maxTotalImageSize: 2 }
const input = "Review @/blocked.png and @/permitted.png"

function deferred<T>() {
	let resolve!: (result: T) => void
	const promise = new Promise<T>((complete) => {
		resolve = complete
	})
	return { promise, resolve }
}

describe("human image attachment preparation", () => {
	let cwd: string
	let policy: AlphaIgnoreController | undefined

	beforeEach(async () => {
		vi.clearAllMocks()
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-user-images-"))
		await Promise.all([
			fs.writeFile(path.join(cwd, ".alphaignore"), "blocked.png\n"),
			fs.writeFile(path.join(cwd, "blocked.png"), pixel),
			fs.writeFile(path.join(cwd, "permitted.png"), pixel),
		])
		// The image worker has its own decoder tests. Exercise actual workspace policy and file reads here.
		prepareImageContent.mockImplementation(async (bytes) => ({
			kind: "original",
			bytes,
			sourceExtension: ".png",
			outputExtension: ".png",
			mimeType: "image/png",
		}))
	})

	afterEach(async () => {
		policy?.dispose()
		policy = undefined
		await fs.rm(cwd, { recursive: true, force: true })
	})

	function makeHost(currentTask?: object) {
		return {
			context: { subscriptions: [] },
			on: vi.fn(),
			getCurrentTask: vi.fn(() => currentTask),
			getLiveTask: vi.fn(() => currentTask),
			getTaskNavigationGeneration: vi.fn(() => 0),
			getState: vi.fn(async () => limits),
			canAcceptTaskInput: vi.fn(() => true),
			postMessageToWebview: vi.fn(async () => true),
			createTask: vi.fn(async () => undefined),
		}
	}

	it("applies the same workspace policy to draft, webview follow-up, and public API messages", async () => {
		const draftHost = makeHost()
		await webviewMessageHandler(
			draftHost as unknown as AlphaProvider,
			{ type: "newTask", text: input, requestId: "draft-request", taskId: "new-task" },
			{ newTaskTarget: { cwd, isCurrent: () => true } },
		)
		expect(draftHost.createTask).toHaveBeenCalledExactlyOnceWith(
			input,
			[dataUrl],
			undefined,
			expect.objectContaining({ workspacePath: cwd }),
			undefined,
		)
		expect(prepareImageContent).toHaveBeenCalledOnce()
		expect(disposeWatcher).toHaveBeenCalledOnce()

		policy = new AlphaIgnoreController(cwd)
		await policy.initialize()
		const task = {
			taskId: "existing-task",
			cwd,
			alphaIgnoreController: policy,
			getTaskLifetimeCancellationSignal: () => new AbortController().signal,
			submitUserMessage: vi.fn(async () => undefined),
		}
		const host = makeHost(task) as unknown as AlphaProvider
		await webviewMessageHandler(host, {
			type: "askResponse",
			askResponse: "messageResponse",
			text: input,
			requestId: "followup-request",
			taskId: task.taskId,
		})
		expect(task.submitUserMessage).toHaveBeenCalledExactlyOnceWith(
			input,
			[dataUrl],
			undefined,
			undefined,
			undefined,
			"followup-request",
		)

		task.submitUserMessage.mockClear()
		const api = new API({ appendLine: vi.fn() } as unknown as vscode.OutputChannel, host)
		await api.sendMessage(input)
		expect(task.submitUserMessage).toHaveBeenCalledExactlyOnceWith(input, [dataUrl])
		expect(prepareImageContent).toHaveBeenCalledTimes(3)

		await api.sendMessage(
			"Image count limit",
			Array.from({ length: 21 }, () => dataUrl),
		)
		expect(task.submitUserMessage).toHaveBeenLastCalledWith(
			"Image count limit",
			Array.from({ length: 20 }, () => dataUrl),
		)
	})

	it("leaves an obsolete draft unadmitted when attachment preparation settles", async () => {
		const draftHost = makeHost()
		const reading = deferred<void>()
		const state = deferred<typeof limits>()
		draftHost.getState.mockImplementation(() => {
			reading.resolve()
			return state.promise
		})
		let isCurrent = true
		const sending = webviewMessageHandler(
			draftHost as unknown as AlphaProvider,
			{ type: "newTask", text: input, requestId: "draft-request", taskId: "new-task" },
			{ isCurrentWebview: () => isCurrent, newTaskTarget: { cwd, isCurrent: () => true } },
		)
		await reading.promise
		isCurrent = false
		state.resolve(limits)
		await sending
		expect(draftHost.createTask).not.toHaveBeenCalled()
		expect(draftHost.postMessageToWebview).not.toHaveBeenCalledWith(
			expect.objectContaining({ type: "chatCommandResult" }),
		)
	})

	it("keeps an attachment out of a replacement with the same task ID", async () => {
		policy = new AlphaIgnoreController(cwd)
		await policy.initialize()
		const task = {
			taskId: "same-id",
			cwd,
			alphaIgnoreController: policy,
			getTaskLifetimeCancellationSignal: () => new AbortController().signal,
			submitUserMessage: vi.fn(async () => undefined),
		}
		const replacement = { ...task, submitUserMessage: vi.fn() }
		const host = makeHost(task)
		const state = deferred<typeof limits>()
		host.getState.mockReturnValue(state.promise)
		const api = new API(
			{ appendLine: vi.fn() } as unknown as vscode.OutputChannel,
			host as unknown as AlphaProvider,
		)
		const sending = api.sendMessage(input)
		host.getLiveTask.mockReturnValue(replacement)
		state.resolve(limits)
		await expect(sending).rejects.toThrow("no longer available")
		expect(task.submitUserMessage).not.toHaveBeenCalled()
		expect(replacement.submitUserMessage).not.toHaveBeenCalled()
	})
})
