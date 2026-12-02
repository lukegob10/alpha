import * as fsSync from "fs"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type { HistoryItem } from "@alpha-code/types"

import { GlobalFileNames } from "../../../shared/globalFileNames"
import { TaskHistoryStore } from "../TaskHistoryStore"

vi.mock("fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("fs")>()),
	// Keep sibling caches stale until the test explicitly refreshes them.
	watch: vi.fn(() => ({ close: vi.fn(), on: vi.fn() })),
}))

const item: HistoryItem = {
	id: "shared-task",
	number: 1,
	ts: 1,
	task: "Inspect history",
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
}

let storage: string
let stores: TaskHistoryStore[]

beforeEach(async () => {
	storage = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-durable-history-"))
	stores = []
})

afterEach(async () => {
	await Promise.all(stores.map((store) => store.dispose()))
	await fs.rm(storage, { recursive: true, force: true })
})

async function openStore(): Promise<TaskHistoryStore> {
	const store = new TaskHistoryStore(storage)
	stores.push(store)
	await store.initialize()
	return store
}

async function linkTaskDirectory(): Promise<{ contents: string; outsideFile: string }> {
	const outside = path.join(storage, "outside")
	const outsideFile = path.join(outside, GlobalFileNames.historyItem)
	const contents = JSON.stringify(item)
	await fs.mkdir(outside)
	await fs.writeFile(outsideFile, contents)
	await fs.symlink(outside, path.join(storage, "tasks", item.id), "junction")
	return { contents, outsideFile }
}

it("reads saved views from disk and leaves missing task directories absent", async () => {
	const store = await openStore()
	const taskDirPath = path.join(storage, "tasks", item.id)
	const legacy = () => item
	await expect(store.readExistingTask(item.id, legacy)).resolves.toBeUndefined()
	await expect(fs.lstat(taskDirPath)).rejects.toMatchObject({ code: "ENOENT" })
	await fs.mkdir(taskDirPath)
	await expect(store.readExistingTask(item.id, legacy)).resolves.toEqual({ historyItem: item, taskDirPath })
	const durable = { ...item, task: "Updated in another window" }
	await fs.writeFile(path.join(taskDirPath, GlobalFileNames.historyItem), JSON.stringify(durable))
	await expect(store.readExistingTask(item.id, legacy)).resolves.toEqual({ historyItem: durable, taskDirPath })
	expect(store.get(item.id)).toBeUndefined()
})

it("preserves newer durable fields that a stale sibling's metadata update omits", async () => {
	const first = await openStore()
	await first.upsert({ ...item, childIds: ["first-child"], archived: false })
	const sibling = await openStore()
	const latest = { ...item, childIds: ["first-child", "second-child"], archived: true }
	await first.upsert(latest)
	expect(sibling.get(item.id)?.archived).toBe(false)

	await sibling.upsert({ ...item, tokensIn: 42 })

	const reloaded = await openStore()
	expect(reloaded.get(item.id)).toEqual({ ...latest, tokensIn: 42 })
})

describe("Windows history metadata replacement", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!
	const sharingViolation = Object.assign(new Error("Windows sharing violation"), { code: "EPERM" })

	beforeEach(() => {
		Object.defineProperty(process, "platform", { ...platform, value: "win32" })
	})

	afterEach(() => {
		Object.defineProperty(process, "platform", platform)
		vi.restoreAllMocks()
	})

	it("commits completed history after a sharing violation using the same staged file", async () => {
		const store = await openStore()
		await store.upsert(item)
		const rename = vi.spyOn(fsSync, "renameSync").mockImplementationOnce(() => {
			throw sharingViolation
		})
		const completed = { ...item, status: "completed" as const }

		await store.upsert(completed)

		expect(rename).toHaveBeenCalledTimes(2)
		expect(rename.mock.calls[1]).toEqual(rename.mock.calls[0])
		expect(JSON.parse(await fs.readFile(String(rename.mock.calls[0][1]), "utf8"))).toEqual(completed)
		expect(store.get(item.id)).toEqual(completed)
	})

	it("preserves external metadata replaced between rename attempts", async () => {
		const store = await openStore()
		await store.upsert(item)
		const external = JSON.stringify({ ...item, displayName: "External winner" })
		const file = path.join(storage, "tasks", item.id, GlobalFileNames.historyItem)
		const rename = vi.spyOn(fsSync, "renameSync").mockImplementationOnce(() => {
			queueMicrotask(() => fsSync.writeFileSync(file, external))
			throw sharingViolation
		})

		await expect(store.upsert({ ...item, status: "completed" })).rejects.toThrow("changed during metadata write")

		expect(rename).toHaveBeenCalledOnce()
		expect(await fs.readFile(file, "utf8")).toBe(external)
		expect(await fs.readdir(path.dirname(file))).toEqual([GlobalFileNames.historyItem])
		expect(store.get(item.id)).toEqual(item)
	})

	it("rechecks model route recovery ownership before retrying the rename", async () => {
		const store = await openStore()
		const current = { ...item, apiConfigName: "current route" }
		await store.upsert(current)
		let ownsRecovery = true
		const rename = vi.spyOn(fsSync, "renameSync").mockImplementationOnce(() => {
			queueMicrotask(() => {
				ownsRecovery = false
			})
			throw sharingViolation
		})

		await expect(store.restoreModelRoute(item.id, current, item, () => ownsRecovery)).rejects.toThrow(
			"model route recovery no longer owns the task",
		)

		expect(rename).toHaveBeenCalledOnce()
		expect((await openStore()).get(item.id)).toEqual(current)
	})

	it.each([
		["win32", "EIO"],
		["linux", "EPERM"],
	])("propagates %s rename failure %s immediately", async (platformName, code) => {
		const store = await openStore()
		await store.upsert(item)
		Object.defineProperty(process, "platform", { ...platform, value: platformName })
		const failure = Object.assign(new Error("Rename failed"), { code })
		const rename = vi.spyOn(fsSync, "renameSync").mockImplementationOnce(() => {
			throw failure
		})

		await expect(store.upsert({ ...item, status: "completed" })).rejects.toBe(failure)
		expect(rename).toHaveBeenCalledOnce()
		expect(store.get(item.id)).toEqual(item)
	})
})

it("appends concurrent child IDs without rolling back newer parent history", async () => {
	const first = await openStore()
	const original: HistoryItem = { ...item, childIds: ["first-child"], status: "active" }
	await first.upsert(original)
	const sibling = await openStore()
	const latest: HistoryItem = { ...original, status: "completed", tokensIn: 42 }
	await first.upsert(latest)

	await Promise.all([
		first.appendChildIds(original, ["second-child", "first-child"]),
		sibling.appendChildIds(sibling.get(item.id)!, ["third-child"]),
	])
	await sibling.upsert({ ...latest, tokensOut: 8 })

	const reloaded = await openStore()
	const saved = reloaded.get(item.id)
	expect({ ...saved, childIds: [...(saved?.childIds ?? [])].sort() }).toEqual({
		...latest,
		tokensOut: 8,
		childIds: ["first-child", "second-child", "third-child"],
	})
})

it("attaches a child to index-only history before backfill", async () => {
	const tasksDir = path.join(storage, "tasks")
	const taskDir = path.join(tasksDir, item.id)
	const legacy = { ...item, childIds: ["first-child"], tokensIn: 42 }
	await fs.mkdir(taskDir, { recursive: true })
	await fs.writeFile(
		path.join(tasksDir, GlobalFileNames.historyIndex),
		JSON.stringify({ version: 1, updatedAt: 1, entries: [legacy] }),
	)
	const store = await openStore()

	await store.appendChildIds(item, ["second-child"])
	const persisted = JSON.parse(await fs.readFile(path.join(taskDir, GlobalFileNames.historyItem), "utf8"))
	expect(persisted).toEqual({ ...legacy, childIds: ["first-child", "second-child"] })
})

it("does not load history from a linked task directory", async () => {
	const store = await openStore()
	await linkTaskDirectory()

	await store.reconcile()
	expect(store.get(item.id)).toBeUndefined()
	await expect(store.invalidate(item.id, { requireExisting: true })).rejects.toThrow()
})

it.each(["upsert", "delete", "migrate"] as const)(
	"rejects %s through a linked task directory without changing external bytes",
	async (operation) => {
		const store = await openStore()
		const { contents, outsideFile } = await linkTaskDirectory()
		const actions = {
			upsert: () => store.upsert({ ...item, tokensIn: 42 }),
			delete: () => store.delete(item.id),
			migrate: () => store.migrateFromGlobalState([item]),
		}

		await expect(actions[operation]()).rejects.toThrow("not a regular directory")
		expect(await fs.readFile(outsideFile, "utf8")).toBe(contents)
	},
)

it("rejects a linked tasks root even when the target task does not exist", async () => {
	const outside = path.join(storage, "outside")
	await fs.mkdir(outside)
	await fs.symlink(outside, path.join(storage, "tasks"), "junction")
	const store = new TaskHistoryStore(storage)

	await expect(store.upsert(item)).rejects.toThrow("not a regular directory")
	expect(await fs.readdir(outside)).toEqual([])
})
