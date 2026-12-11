import fs from "fs/promises"
import os from "os"
import path from "path"

import { TicketStore } from "../TicketStore"

describe("TicketStore recovery input validation", () => {
	let home: string
	let store: TicketStore

	beforeEach(async () => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-ticket-recovery-"))
		const workspace = path.join(home, "project")
		await fs.mkdir(workspace)
		store = await TicketStore.forWorkspace(workspace, home)
	})

	afterEach(async () => {
		await fs.rm(home, { recursive: true, force: true })
	})

	it("rejects oversized recovery content before replacing the readable source", async () => {
		const ticket = await store.create({ name: "Preserve source" })
		const source = await store.markdownPath(ticket.id)
		const original = await fs.readFile(source, "utf8")
		const journal = path.join(store.directory, ".move.json")
		const text = `${original}\n## Imported notes\n${"🙂".repeat(25000)}`
		expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(100000)
		await fs.writeFile(
			journal,
			JSON.stringify({
				id: ticket.id,
				from: ticket.status,
				to: "in-progress",
				revision: ticket.revision,
				text,
			}),
		)

		await expect(store.recoverPendingMoves()).rejects.toThrow("Ticket exceeds 100 KB")
		expect(await fs.readFile(source, "utf8")).toBe(original)
		await expect(fs.stat(path.join(store.directory, "in-progress", `${ticket.id}.md`))).rejects.toMatchObject({
			code: "ENOENT",
		})
		expect(await fs.readFile(journal, "utf8")).toContain("Imported notes")
	})

	it("preserves a move journal when neither ticket copy survives", async () => {
		const ticket = await store.create({ name: "Removed during move" })
		const source = await store.markdownPath(ticket.id)
		const target = path.join(store.directory, "in-progress", `${ticket.id}.md`)
		const journal = path.join(store.directory, ".move.json")
		const text = await fs.readFile(source, "utf8")
		const intent = JSON.stringify({
			id: ticket.id,
			from: "backlog",
			to: "in-progress",
			revision: ticket.revision,
			text,
		})
		await fs.writeFile(journal, intent)
		await fs.unlink(source)

		const otherWorkspace = path.join(home, "other")
		await fs.mkdir(otherWorkspace)
		const other = await TicketStore.forWorkspace(otherWorkspace, home)
		const unrelated = await other.create({ name: "Unrelated ticket" })
		const unrelatedFile = await other.markdownPath(unrelated.id)
		const unrelatedText = await fs.readFile(unrelatedFile, "utf8")

		await expect(store.recoverPendingMoves()).rejects.toThrow("conflicts with an external edit")
		await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" })
		await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" })
		expect(await fs.readFile(journal, "utf8")).toBe(intent)
		expect(await fs.readFile(unrelatedFile, "utf8")).toBe(unrelatedText)
	})

	it("finishes the existing move format when only the exact target survives", async () => {
		const ticket = await store.create({ name: "Move already reached target" })
		const source = await store.markdownPath(ticket.id)
		const text = await fs.readFile(source, "utf8")
		const target = path.join(store.directory, "in-progress", `${ticket.id}.md`)
		const journal = path.join(store.directory, ".move.json")
		const intent = { id: ticket.id, from: "backlog", to: "in-progress", revision: ticket.revision, text }
		await fs.mkdir(path.dirname(target))
		await fs.rename(source, target)
		const malformed = JSON.stringify({ ...intent, revision: undefined })
		await fs.writeFile(journal, malformed)

		await expect(store.recoverPendingMoves()).rejects.toThrow("Invalid ticket move journal")
		expect(await fs.readFile(journal, "utf8")).toBe(malformed)
		expect(await fs.readFile(target, "utf8")).toBe(text)

		await fs.writeFile(journal, JSON.stringify(intent))
		await store.recoverPendingMoves()
		await store.recoverPendingMoves()
		await expect(fs.stat(journal)).rejects.toMatchObject({ code: "ENOENT" })
		expect(await fs.readFile(target, "utf8")).toBe(text)
		expect(await store.read(ticket.id)).toMatchObject({ id: ticket.id, status: "in-progress" })
	})
})
