import * as fs from "fs/promises"
import { watch } from "node:fs"
import os from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TicketStatus } from "@alpha-code/types"
import { TicketStore } from "../TicketStore"

const notifications = vi.hoisted(() => new Map<string, (event: "rename" | "change", filename: string | null) => void>())

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => (resolve = done))
	return { promise, resolve }
}

vi.mock("fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("fs/promises")>()
	return { ...original, readFile: vi.fn(original.readFile) }
})
vi.mock("node:fs", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs")>()
	return {
		...original,
		watch: vi.fn(
			(
				filename: import("node:fs").PathLike,
				options: { recursive: boolean; persistent: boolean },
				listener: (event: "rename" | "change", filename: string | null) => void,
			) => {
				notifications.set(String(filename), listener)
				return original.watch(filename, options, listener)
			},
		),
	}
})

describe("ticket mention search", () => {
	let home: string, workspace: string, store: TicketStore
	beforeEach(async () => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-ticket-search-"))
		workspace = path.join(home, "project")
		await fs.mkdir(workspace)
		store = await TicketStore.forWorkspace(workspace, home)
	})
	afterEach(async () => {
		TicketStore.disposeSearchCaches()
		notifications.clear()
		vi.restoreAllMocks()
		await fs.rm(home, { recursive: true, force: true })
	})

	it("resolves an exact padded Markdown reference across mentions, lists and filtered exports", async () => {
		const ticket = await store.create({ name: "Padded reference" })
		const file = await store.markdownPath(ticket.id)
		const raw = (await fs.readFile(file, "utf8")).replace("reference: PRO-01", "reference: PRO-0001")
		await fs.writeFile(file, raw)
		const query = "pro number 1"
		expect((await store.read(query)).id).toBe(ticket.id)
		expect((await store.search(query)).map((entry) => entry.id)).toEqual([ticket.id])
		expect((await store.list({ query })).tickets.map((entry) => entry.id)).toEqual([ticket.id])
		expect((await store.exportTickets({ filter: { query } })).map((entry) => entry.path)).toEqual([
			`backlog/${ticket.id}.md`,
		])
		expect(await fs.readFile(file, "utf8")).toBe(raw)
	})

	async function seed(count: number, status: TicketStatus = "backlog") {
		const directory = path.join(store.directory, status)
		await fs.mkdir(directory, { recursive: true })
		for (let offset = 0; offset < count; offset += 16) {
			await Promise.all(
				Array.from({ length: Math.min(16, count - offset) }, async (_, index) => {
					const number = offset + index + 1
					const id = `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
					await fs.writeFile(
						path.join(directory, `${id}.md`),
						[
							"---",
							"schemaVersion: 1",
							`id: ${id}`,
							`reference: PRO-${String(number).padStart(2, "0")}`,
							`name: Backend cleanup ${number}`,
							"createdAt: 2026-10-13T00:00:00.000Z",
							"updatedAt: 2026-10-13T00:00:00.000Z",
							"linkedTaskIds: []",
							"---",
							"## Description",
							"Detailed implementation context. ".repeat(128),
							"## Context",
							"Existing project behavior and constraints. ".repeat(64),
						].join("\n"),
					)
				}),
			)
		}
	}

	function notify(file: string) {
		// Deliver the notification explicitly; native watchers may batch editor changes on macOS.
		const listener = notifications.get(store.directory)
		if (!listener) throw new Error("Project ticket watcher was not installed")
		listener("change", path.relative(store.directory, file))
	}

	it("reuses unchanged search records across queries and store instances", async () => {
		await seed(64)
		const reads = vi.mocked(fs.readFile)
		reads.mockClear()
		expect(await store.search("backend")).toHaveLength(50)
		expect(reads.mock.calls.filter(([file]) => String(file).endsWith(".md"))).toHaveLength(64)
		const reopened = await TicketStore.forWorkspace(workspace, home)
		reads.mockClear()
		expect(await reopened.search("cleanup")).toHaveLength(50)
		expect(await reopened.search("pro64")).toMatchObject([{ reference: "PRO-64" }])
		expect(await reopened.search("missing")).toEqual([])
		expect(reads).not.toHaveBeenCalled()
	})
	it("does not stat every project ticket again while the search index is unchanged", async () => {
		await seed(128)
		await store.search("")
		const stats = vi.spyOn(fs, "lstat")
		expect(await store.search("backend")).toHaveLength(50)
		expect(stats.mock.calls.length).toBeLessThan(96)
		stats.mockClear()
		expect(await store.search("PRO-128")).toMatchObject([{ reference: "PRO-128" }])
		expect(stats.mock.calls.length).toBeLessThan(96)
	})

	it("ignores unchanged file notifications and unrelated project metadata", async () => {
		await seed(3)
		const tickets = await store.search("")
		const reads = vi.mocked(fs.readFile)
		reads.mockClear()
		for (const ticket of tickets) notify(path.join(store.directory, "backlog", `${ticket.id}.md`))
		notify(path.join(store.directory, ".transaction.lock"))
		notify(path.join(store.directory, "backlog"))
		expect(await store.search("backend")).toHaveLength(3)
		expect(await store.search("cleanup")).toHaveLength(3)
		expect(reads).not.toHaveBeenCalled()
	})

	it("checks notifications received before a second warm search joins an earlier check", async () => {
		await seed(2)
		const [first, second] = await store.search("backend")
		vi.mocked(watch).mock.results.at(-1)!.value.close()
		const ticketFile = (id: string) => path.join(store.directory, "backlog", `${id}.md`)
		const firstFile = ticketFile(first.id)
		const secondFile = ticketFile(second.id)
		const checkingFirst = deferred()
		const releaseFirst = deferred()
		const lstat = fs.lstat
		vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
			if (file === firstFile) {
				checkingFirst.resolve()
				await releaseFirst.promise
			}
			return lstat(file, options)
		})

		notify(firstFile)
		const firstSearch = store.search(first.reference!)
		await checkingFirst.promise
		await fs.writeFile(secondFile, (await fs.readFile(secondFile, "utf8")).replace(second.name, "Second revision"))
		notify(secondFile)
		const admitted = deferred()
		const { signal } = new AbortController()
		const addEventListener = signal.addEventListener.bind(signal)
		vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
			addEventListener(...args)
			admitted.resolve()
		})
		const secondSearch = store.search(second.reference!, signal)
		await admitted.promise
		releaseFirst.resolve()
		const [firstResults, secondResults] = await Promise.all([firstSearch, secondSearch])
		expect(firstResults).toMatchObject([{ id: first.id, name: first.name }])
		expect(secondResults).toMatchObject([{ id: second.id, name: "Second revision" }])
	})

	it("checks status moves and deletions before delayed native notifications arrive", async () => {
		await seed(2)
		const tickets = await store.search("")
		vi.mocked(watch).mock.results.at(-1)!.value.close()
		const active = path.join(store.directory, "in-progress")
		await fs.mkdir(active)
		await fs.rename(
			path.join(store.directory, "backlog", `${tickets[0].id}.md`),
			path.join(active, `${tickets[0].id}.md`),
		)
		await fs.unlink(path.join(store.directory, "backlog", `${tickets[1].id}.md`))
		expect(await store.search("")).toMatchObject([{ id: tickets[0].id, status: "in-progress" }])
	})

	it("reads current Markdown on selection while an external edit notification is delayed", async () => {
		await seed(1)
		const [ticket] = await store.search("")
		vi.mocked(watch).mock.results.at(-1)!.value.close()
		const file = path.join(store.directory, "backlog", `${ticket.id}.md`)
		await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Backend cleanup 1", "Edited title"))
		expect(await store.read(ticket.id)).toMatchObject({ name: "Edited title" })
		notify(file)
		expect(await store.search("edited")).toMatchObject([{ id: ticket.id, name: "Edited title" }])
	})

	it("finds a project ticket by its exact number without matching other titles or numbers", async () => {
		await seed(130)
		for (const query of ["1", "#1", "#001"]) {
			expect(await store.search(query)).toMatchObject([{ reference: "PRO-01" }])
			expect(await store.search(query)).toHaveLength(1)
		}
		expect(await store.search("#131")).toEqual([])
	})

	it("returns to the warm index after a previously cached ticket becomes malformed", async () => {
		await seed(3)
		const [ticket] = await store.search("PRO-01")
		await fs.writeFile(path.join(store.directory, "backlog", `${ticket.id}.md`), "invalid ticket")
		notify(path.join(store.directory, "backlog", `${ticket.id}.md`))
		expect(await store.search("backend")).toHaveLength(2)
		const reads = vi.mocked(fs.readFile)
		reads.mockClear()
		expect(await store.search("cleanup")).toHaveLength(2)
		expect(reads).not.toHaveBeenCalled()
	})

	it("refreshes only edited files, including equal-size edits with restored mtime", async () => {
		await seed(3)
		const [ticket] = await store.search("PRO-01")
		const file = path.join(store.directory, "backlog", `${ticket.id}.md`)
		const original = await fs.readFile(file, "utf8")
		const timestamp = new Date("2026-10-01T00:00:00.000Z")
		await fs.utimes(file, timestamp, timestamp)
		notify(file)
		await store.search("PRO-01")
		const stat = await fs.stat(file, { bigint: true })
		await fs.writeFile(file, original.replace("Backend cleanup 1", "Frontend update 1"))
		await fs.utimes(file, timestamp, timestamp)
		notify(file)
		const edited = await fs.stat(file, { bigint: true })
		expect(edited.size).toBe(stat.size)
		expect(edited.mtimeNs).toBe(stat.mtimeNs)
		const reads = vi.mocked(fs.readFile)
		reads.mockClear()
		expect(await store.search("frontend")).toMatchObject([{ id: ticket.id, name: "Frontend update 1" }])
		expect(reads.mock.calls.filter(([file]) => String(file).endsWith(".md"))).toHaveLength(1)
		expect(await store.search("backend")).toHaveLength(2)
	})

	it("reflects external status moves, deletions, corruption, and repairs", async () => {
		await seed(3)
		const tickets = await store.search("")
		const active = path.join(store.directory, "in-progress")
		await fs.mkdir(active)
		const movedFile = path.join(active, `${tickets[0].id}.md`)
		await fs.rename(path.join(store.directory, "backlog", `${tickets[0].id}.md`), movedFile)
		await fs.unlink(path.join(store.directory, "backlog", `${tickets[1].id}.md`))
		const brokenFile = path.join(store.directory, "backlog", `${tickets[2].id}.md`)
		const original = await fs.readFile(brokenFile, "utf8")
		await fs.writeFile(brokenFile, "broken Markdown")
		notify(brokenFile)
		expect(await store.search("")).toMatchObject([{ id: tickets[0].id, status: "in-progress" }])
		await fs.writeFile(brokenFile, original)
		notify(brokenFile)
		expect(await store.search("")).toHaveLength(2)
		await fs.writeFile(movedFile, "x".repeat(100001))
		notify(movedFile)
		expect(await store.search("")).toMatchObject([{ id: tickets[2].id }])
	})

	it("refreshes names, references, and statuses after editor writes", async () => {
		const ticket = await store.create({ name: "Original", context: "legacy context" })
		expect(await store.search("original")).toMatchObject([{ id: ticket.id }])
		await store.update({
			id: ticket.id,
			expectedRevision: ticket.revision,
			name: "Renamed",
			status: "complete",
		})
		expect(await store.search("renamed")).toMatchObject([{ name: "Renamed", status: "complete" }])
		expect(await store.search("original")).toEqual([])
		expect(await store.search("legacy context")).toEqual([])
		expect(await store.list({ query: "legacy context" })).toMatchObject({ tickets: [{ id: ticket.id }] })
		const file = await store.markdownPath(ticket.id)
		await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("PRO-01", "PRO-99"))
		notify(file)
		expect(await store.search("PRO-01")).toEqual([])
		expect(await store.search("pro99")).toMatchObject([{ id: ticket.id }])
		await store.delete({ id: ticket.id, expectedRevision: (await store.read(ticket.id)).revision })
		expect(await store.search("")).toEqual([])
	})

	it("ranks exact titles and title prefixes without searching full ticket contents", async () => {
		await seed(64, "in-progress")
		const exact = await store.create({ name: "Implementation context" })
		const prefix = await store.create({ name: "Implementation context cleanup" })
		const words = await store.create({ name: "Audit implementation and context" })
		const results = await store.search("implementation context")
		expect(results).toHaveLength(3)
		expect(results.slice(0, 3).map(({ id }) => id)).toEqual([exact.id, prefix.id, words.id])
		expect(await store.search(exact.reference!.toLowerCase().replace("-", " "))).toMatchObject([{ id: exact.id }])
	})
	it("finds exact UUIDs in this project without loading other projects", async () => {
		await seed(2)
		const [ticket] = await store.search("PRO-02")
		expect(await store.search(ticket.id)).toMatchObject([{ id: ticket.id }])
	})

	it("keeps projects isolated and returned suggestions independent of cached records", async () => {
		await seed(1)
		const suggestions = await store.search("")
		suggestions[0].name = "Mutated suggestion"
		const otherWorkspace = path.join(home, "other")
		await fs.mkdir(otherWorkspace)
		const otherStore = await TicketStore.forWorkspace(otherWorkspace, home)
		expect(await otherStore.search("")).toEqual([])
		await expect(fs.stat(path.join(otherStore.directory))).rejects.toMatchObject({ code: "ENOENT" })
		expect(await store.search("")).toMatchObject([{ name: "Backend cleanup 1" }])
	})

	it("coalesces overlapping searches without letting one canceled reader affect another", async () => {
		await seed(64)
		const reads = vi.mocked(fs.readFile)
		const originalRead = (await vi.importActual<typeof import("fs/promises")>("fs/promises")).readFile
		let started!: () => void
		let release!: () => void
		const reading = new Promise<void>((resolve) => {
			started = resolve
		})
		const barrier = new Promise<void>((resolve) => {
			release = resolve
		})
		reads.mockImplementation(async (...args) => {
			started()
			await barrier
			const value = await originalRead(...args)
			if (String(args[0]).endsWith(".md")) notify(String(args[0]))
			return value
		})
		reads.mockClear()
		const controller = new AbortController()
		const cancelled = store.search("backend", controller.signal)
		const cancellation = expect(cancelled).rejects.toThrow("cancelled")
		await reading
		const active = store.search("PRO-64")
		controller.abort(new Error("cancelled"))
		try {
			await cancellation
		} finally {
			release()
		}
		try {
			expect(await active).toMatchObject([{ reference: "PRO-64" }])
			expect(reads.mock.calls.filter(([file]) => String(file).endsWith(".md"))).toHaveLength(64)
		} finally {
			reads.mockImplementation(originalRead)
		}
	})

	it("rechecks directory protections after the search cache is warm", async () => {
		await seed(1)
		await store.search("")
		const directory = path.join(store.directory, "backlog")
		await fs.rename(directory, `${directory}-original`)
		await fs.symlink(workspace, directory, process.platform === "win32" ? "junction" : "dir")
		await expect(store.search("")).rejects.toThrow("symbolic links")
		await fs.unlink(directory)
	})

	it("does not reuse or publish an older refresh after an editor mutation", async () => {
		await seed(1)
		const ticket = (await store.list()).tickets[0]
		const reads = vi.mocked(fs.readFile)
		const originalRead = (await vi.importActual<typeof import("fs/promises")>("fs/promises")).readFile
		let started!: () => void
		let release!: () => void
		let held = false
		const reading = new Promise<void>((resolve) => {
			started = resolve
		})
		const barrier = new Promise<void>((resolve) => {
			release = resolve
		})
		reads.mockImplementation(async (...args) => {
			const value = await originalRead(...args)
			if (String(args[0]).endsWith(".md") && !held) {
				held = true
				started()
				await barrier
			}
			return value
		})
		const earlier = store.search("backend")
		await reading
		try {
			await store.update({ id: ticket.id, expectedRevision: ticket.revision, name: "Renamed" })
			expect(await store.search("renamed")).toMatchObject([{ name: "Renamed" }])
		} finally {
			release()
			await earlier
			reads.mockImplementation(originalRead)
		}
		reads.mockClear()
		expect(await store.search("renamed")).toMatchObject([{ name: "Renamed" }])
		expect(reads).not.toHaveBeenCalled()
	})

	it("does not return an older refresh after an external edit notification", async () => {
		await seed(1)
		const file = path.join(store.directory, "backlog", "00000000-0000-4000-8000-000000000001.md")
		const reads = vi.mocked(fs.readFile)
		const originalRead = (await vi.importActual<typeof import("fs/promises")>("fs/promises")).readFile
		let started!: () => void
		let release!: () => void
		const reading = new Promise<void>((resolve) => {
			started = resolve
		})
		const barrier = new Promise<void>((resolve) => {
			release = resolve
		})
		reads.mockImplementationOnce(async (...args) => {
			const value = await originalRead(...args)
			started()
			await barrier
			return value
		})
		const pending = store.search("edited")
		await reading
		try {
			await fs.writeFile(file, (await originalRead(file, "utf8")).replace("Backend cleanup 1", "Edited title"))
			notify(file)
		} finally {
			release()
		}
		expect(await pending).toMatchObject([{ name: "Edited title" }])
		reads.mockClear()
		expect(await store.search("edited")).toMatchObject([{ name: "Edited title" }])
		expect(reads).not.toHaveBeenCalled()
	})

	it("rejects pending move inspection even when the search cache is warm", async () => {
		await seed(1)
		await store.search("")
		await fs.writeFile(path.join(store.directory, ".move.json"), "{}")
		await expect(store.search("")).rejects.toThrow("Ticket move pending")
		expect(await fs.readFile(path.join(store.directory, ".move.json"), "utf8")).toBe("{}")
	})

	it.runIf(process.env.ALPHA_TICKET_SEARCH_BENCHMARK === "1")(
		"measures a 1,000-ticket typing workload",
		async () => {
			await seed(1000)
			const queries = ["", "backend", "backend cleanup", "PRO-500", "missing ticket"]
			const reads = vi.mocked(fs.readFile)
			const samples: number[] = []
			reads.mockClear()
			for (const query of queries) {
				const started = performance.now()
				const result = await store.search(query)
				samples.push(performance.now() - started)
				expect(result).toHaveLength(query === "missing ticket" ? 0 : query === "PRO-500" ? 1 : 50)
			}
			console.info(
				JSON.stringify({
					tickets: 1000,
					queries,
					elapsedMs: samples.map((sample) => Number(sample.toFixed(1))),
					markdownReads: reads.mock.calls.filter(([file]) => String(file).endsWith(".md")).length,
				}),
			)
			expect(reads.mock.calls.filter(([file]) => String(file).endsWith(".md"))).toHaveLength(1000)
		},
		120000,
	)
})
