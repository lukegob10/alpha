import { useLayoutEffect } from "react"
import { act, fireEvent, render, screen } from "@src/utils/test-utils"
import { defaultModeSlug } from "@alpha/modes"
import { ChatTextArea } from "../ChatTextArea"
import { useTaskComposer } from "../hooks/useTaskComposer"
import { vscode } from "@src/utils/vscode"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/components/common/CodeBlock")
vi.mock("@src/components/common/MarkdownBlock")
vi.mock("../ChatView", () => ({ MAX_IMAGES_PER_MESSAGE: 20 }))
vi.mock("@src/context/ExtensionStateContext", () => ({
	useShellState: () => ({ filePaths: [], openedTabs: [], taskHistory: [], alphaMessages: [], cwd: "/workspace" }),
	useExtensionState: () => ({ filePaths: [], openedTabs: [], taskHistory: [], alphaMessages: [], cwd: "/workspace" }),
}))

class ControlledFileReader {
	static pending: ControlledFileReader[] = []
	result: string | null = null
	error: DOMException | null = null
	readyState = 0
	onloadend: (() => void) | null = null
	abort = vi.fn(() => {
		this.readyState = 2
		this.onloadend?.()
	})
	readAsDataURL() {
		this.readyState = 1
		ControlledFileReader.pending.push(this)
	}
	finish(result: string | null) {
		this.result = result
		this.readyState = 2
		this.onloadend?.()
	}
}

const noOp = () => {}
const image = "data:image/png;base64,origin-image"

function Composer({
	taskId,
	visible = true,
	isEditMode = false,
	onImageUpdate,
	onSend = noOp,
}: {
	taskId?: string
	visible?: boolean
	isEditMode?: boolean
	onImageUpdate?: () => void
	onSend?: (images: string[]) => void
}) {
	const composer = useTaskComposer(taskId)
	const { updateTaskDraft } = composer
	useLayoutEffect(() => {
		updateTaskDraft(undefined, (draft) => ({ ...draft, inputValue: "new chat draft" }))
	}, [updateTaskDraft])
	return (
		<>
			<output data-testid="task-a-images">{JSON.stringify(composer.getTaskDraft("a").selectedImages)}</output>
			<output data-testid="task-b-images">{JSON.stringify(composer.getTaskDraft("b").selectedImages)}</output>
			<output data-testid="new-draft">{JSON.stringify(composer.getTaskDraft(undefined))}</output>
			<ChatTextArea
				inputValue={composer.inputValue}
				setInputValue={composer.setInputValue}
				selectedImages={composer.selectedImages}
				setSelectedImages={
					onImageUpdate
						? (action) => {
								onImageUpdate()
								composer.setSelectedImages(action)
							}
						: composer.setSelectedImages
				}
				sendingDisabled={false}
				selectApiConfigDisabled={false}
				placeholderText="Message"
				onSend={() => onSend(composer.selectedImages)}
				shouldDisableImages={false}
				mode={defaultModeSlug}
				setMode={noOp}
				modeShortcutText=""
				conversationTaskId={taskId}
				conversationAlphaMessages={[]}
				isVisible={visible}
				isEditMode={isEditMode}
			/>
		</>
	)
}

function attachImages(method: "paste" | "drop", container: HTMLElement, count: number) {
	const files = Array.from(
		{ length: count },
		(_, index) => new File(["image"], `${index}.png`, { type: "image/png" }),
	)
	if (method === "paste") {
		fireEvent.paste(screen.getByRole("textbox"), {
			clipboardData: {
				getData: () => "",
				items: files.map((file) => ({ type: file.type, getAsFile: () => file })),
			},
		})
	} else {
		fireEvent.drop(container.querySelector(".chat-text-area")!, {
			dataTransfer: { getData: () => "", files },
		})
	}
}

function startImageRead(method: "paste" | "drop", container: HTMLElement) {
	attachImages(method, container, 1)
	return ControlledFileReader.pending.at(-1)!
}

describe("asynchronous composer image ownership", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		ControlledFileReader.pending = []
		vi.stubGlobal("FileReader", ControlledFileReader)
	})
	afterEach(() => vi.unstubAllGlobals())

	it.each(["paste", "drop"] as const)(
		"limits a 200-image %s to the first 20 readable attachments",
		async (method) => {
			const view = render(<Composer taskId="a" />)
			const readers = ControlledFileReader.pending
			attachImages(method, view.container, 200)
			expect(readers).toHaveLength(20)
			const images = Array.from({ length: 21 }, (_, index) => `${image}-${index}`)
			await act(async () => {
				for (let index = 19; index >= 0; index--) readers[index].finish(index === 1 ? null : images[index])
			})
			expect(readers).toHaveLength(21)
			await act(async () => readers[20].finish(images[20]))
			expect(readers).toHaveLength(21)
			expect(screen.getByTestId("task-a-images")).toHaveTextContent(
				JSON.stringify(images.filter((_, index) => index !== 1)),
			)
		},
	)

	it("shares the read limit across overlapping batches and keeps their draft ownership", async () => {
		const view = render(<Composer taskId="a" />)
		const readers = ControlledFileReader.pending
		attachImages("drop", view.container, 10)
		attachImages("paste", view.container, 15)
		view.rerender(<Composer taskId="b" />)
		const send = screen.getByRole("button", { name: /send/i })
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft b" } })
		expect(send).toBeEnabled()
		attachImages("drop", view.container, 1)
		expect(send).toBeDisabled()
		expect(readers.filter((reader) => reader.readyState === 1).length).toBeLessThanOrEqual(20)

		const images = Array.from({ length: 21 }, (_, index) => `${image}-${index}`)
		await act(async () => readers.slice(0, 10).forEach((reader, index) => reader.finish(images[index])))
		expect(readers).toHaveLength(20)
		await act(async () => readers.slice(10, 20).forEach((reader, index) => reader.finish(images[index + 10])))
		expect(readers).toHaveLength(21)
		await act(async () => readers[20].finish(images[20]))
		expect(screen.getByTestId("task-a-images")).toHaveTextContent(JSON.stringify(images.slice(0, 20)))
		expect(screen.getByTestId("task-b-images")).toHaveTextContent(JSON.stringify([images[20]]))
		expect(send).toBeEnabled()
	})

	it("reserves only the remaining attachment slots for new batches", async () => {
		const view = render(<Composer taskId="a" />)
		const readers = ControlledFileReader.pending
		const existing = Array.from({ length: 19 }, (_, index) => `${image}-${index}`)
		attachImages("drop", view.container, existing.length)
		await act(async () => readers.forEach((reader, index) => reader.finish(existing[index])))

		attachImages("paste", view.container, 200)
		attachImages("drop", view.container, 200)
		expect(readers).toHaveLength(20)
		await act(async () => readers[19].finish(image))
		expect(readers).toHaveLength(20)
		expect(screen.getByTestId("task-a-images")).toHaveTextContent(JSON.stringify([...existing, image]))
	})

	it("drops queued image batches and aborts active reads on unmount", async () => {
		const onImageUpdate = vi.fn()
		const view = render(<Composer taskId="a" onImageUpdate={onImageUpdate} />)
		const readers = ControlledFileReader.pending
		attachImages("drop", view.container, 200)
		attachImages("paste", view.container, 10)
		view.rerender(<Composer taskId="b" onImageUpdate={onImageUpdate} />)
		attachImages("drop", view.container, 1)
		expect(readers).toHaveLength(20)
		await act(async () => view.unmount())
		expect(readers).toHaveLength(20)
		expect(readers.every((reader) => reader.abort.mock.calls.length === 1)).toBe(true)
		expect(onImageUpdate).not.toHaveBeenCalled()
	})

	it("cancels the active and queued reads when the user cancels editing", async () => {
		const view = render(<Composer taskId="a" isEditMode />)
		const readers = ControlledFileReader.pending
		attachImages("drop", view.container, 200)
		attachImages("paste", view.container, 10)
		await act(async () => fireEvent.click(screen.getByRole("button", { name: /cancel/i })))
		expect(readers).toHaveLength(20)
		expect(readers.every((reader) => reader.abort.mock.calls.length === 1)).toBe(true)
		expect(screen.getByTestId("task-a-images")).toHaveTextContent("[]")
	})

	it.each(["paste", "drop"] as const)("keeps a pending %s with task A after selecting B", async (method) => {
		const view = render(<Composer taskId="a" />)
		const reader = startImageRead(method, view.container)
		expect(reader).toBeDefined()
		view.rerender(<Composer taskId="b" />)
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft b" } })
		await act(async () => reader.finish(image))
		expect(screen.getByTestId("task-a-images")).toHaveTextContent(JSON.stringify([image]))
		expect(screen.getByTestId("task-b-images")).toHaveTextContent("[]")
		expect(screen.getByRole("textbox")).toHaveValue("draft b")
		expect(screen.getByTestId("new-draft")).toHaveTextContent('"inputValue":"new chat draft"')
	})

	it("keeps new-chat paste ownership after selecting an existing task", async () => {
		const view = render(<Composer />)
		const reader = startImageRead("paste", view.container)
		view.rerender(<Composer taskId="b" />)
		await act(async () => reader.finish(image))
		expect(screen.getByTestId("task-b-images")).toHaveTextContent("[]")
		expect(screen.getByTestId("new-draft")).toHaveTextContent(`"selectedImages":["${image}"]`)
		expect(screen.getByTestId("new-draft")).toHaveTextContent('"inputValue":"new chat draft"')
	})

	it.each(["paste", "drop"] as const)("waits for a pending %s before allowing a submit", async (method) => {
		const onSend = vi.fn()
		const view = render(<Composer onSend={onSend} />)
		const reader = startImageRead(method, view.container)
		const textbox = screen.getByRole("textbox")
		const send = screen.getByRole("button", { name: /send/i })
		expect(send).toBeDisabled()
		fireEvent.click(send)
		fireEvent.keyDown(textbox, { key: "Enter" })
		expect(onSend).not.toHaveBeenCalled()

		await act(async () => reader.finish(image))
		expect(send).toBeEnabled()
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "draggedImages" }))
		fireEvent.click(send)
		expect(onSend).toHaveBeenCalledExactlyOnceWith([image])
	})

	it("retains pasted attachments when the composer loses focus or becomes hidden", async () => {
		const view = render(<Composer taskId="a" />)
		const reader = startImageRead("paste", view.container)
		fireEvent.blur(screen.getByRole("textbox"))
		view.rerender(<Composer taskId="a" visible={false} />)
		await act(async () => reader.finish(image))
		expect(screen.getByTestId("task-a-images")).toHaveTextContent(JSON.stringify([image]))
	})

	it.each(["paste", "drop"] as const)(
		"aborts pending %s reads and ignores completion after disposal",
		async (method) => {
			const onImageUpdate = vi.fn()
			const view = render(<Composer taskId="a" onImageUpdate={onImageUpdate} />)
			const reader = startImageRead(method, view.container)
			view.unmount()
			expect(reader.abort).toHaveBeenCalledTimes(1)
			vi.mocked(vscode.postMessage).mockClear()
			await act(async () => reader.finish(image))
			expect(onImageUpdate).not.toHaveBeenCalled()
			expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "draggedImages" }))
		},
	)

	it("ignores an already-read image when disposal precedes its queued completion", async () => {
		const onImageUpdate = vi.fn()
		const view = render(<Composer taskId="a" onImageUpdate={onImageUpdate} />)
		const reader = startImageRead("paste", view.container)
		await act(async () => {
			reader.finish(image)
			view.unmount()
		})
		expect(onImageUpdate).not.toHaveBeenCalled()
		expect(reader.abort).not.toHaveBeenCalled()
	})
})
