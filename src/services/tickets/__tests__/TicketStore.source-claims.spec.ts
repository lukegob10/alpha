import * as fs from "fs/promises"
import os from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as atomicWrite from "../../../core/task-persistence/atomicWrite"
import { TicketStore } from "../TicketStore"

vi.mock("fs/promises", async (original) => ({ ...(await original<typeof import("fs/promises")>()) }))

describe.each(["move", "import"] as const)("%s source retirement", (kind) => {
	let home: string
	let store: TicketStore
	let source: string
	let target: string
	let journal: string
	let original: string
	let updated: string

	beforeEach(async () => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-ticket-claim-"))
		store = await TicketStore.forWorkspace(home, home)
		const ticket = await store.create({ name: "Original ticket" })
		source = await store.markdownPath(ticket.id)
		target = path.join(store.directory, "in-progress", `${ticket.id}.md`)
		journal = path.join(store.directory, `.${kind}.json`)
		original = await fs.readFile(source, "utf8")
		updated = original.replace("Original ticket", "Updated ticket")
		const operation = {
			id: ticket.id,
			fromStatus: "backlog",
			status: "in-progress",
			expectedRevision: ticket.revision,
			text: updated,
		}
		await fs.writeFile(
			journal,
			JSON.stringify(
				kind === "import"
					? { version: 1, operations: [operation] }
					: { id: ticket.id, from: "backlog", to: "in-progress", revision: ticket.revision, text: updated },
			),
		)
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(home, { recursive: true, force: true })
	})

	it.each([false, true])(
		"preserves a source replaced at detachment, with source recreated = %s",
		async (recreated) => {
			const rename = fs.rename
			const unlink = fs.unlink
			const editorText = original + "\n## Editor notes\nKeep the replacement."
			const newerText = original + "\n## Editor notes\nAnother replacement."
			const replaceSource = async () => {
				const temporary = path.join(home, "editor.tmp")
				await fs.writeFile(temporary, editorText)
				await rename(temporary, source)
			}
			let claim: string | undefined
			vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
				if (file === source) await replaceSource()
				return unlink(file)
			})
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (from !== source) return rename(from, to)
				await replaceSource()
				claim = String(to)
				await rename(from, to)
				if (recreated) await fs.writeFile(source, newerText, { flag: "wx" })
			})

			await expect(store.recoverPendingMoves()).rejects.toThrow("external edit")
			expect(await fs.readFile(source, "utf8")).toBe(recreated ? newerText : editorText)
			expect(await fs.readFile(claim!, "utf8")).toBe(editorText)
			expect(await fs.readFile(target, "utf8")).toBe(updated)
			await expect(store.recoverPendingMoves()).rejects.toThrow("external edit")
			expect(JSON.parse(await fs.readFile(journal, "utf8")).sourceClaims.complete).toBe(false)
		},
	)

	it.each([false, true])("replays an interrupted claim, with target changed = %s", async (changed) => {
		const rename = fs.rename
		let claim: string | undefined
		vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			await rename(from, to)
			if (from === source) {
				claim = String(to)
				expect(JSON.parse(await fs.readFile(journal, "utf8")).sourceClaims.id).toBeTruthy()
				throw new Error("interrupted after detaching the source")
			}
		})
		await expect(store.recoverPendingMoves()).rejects.toThrow("interrupted after detaching")
		expect(await fs.readFile(claim!, "utf8")).toBe(original)
		await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" })
		const reopened = await TicketStore.forWorkspace(home, home)
		if (changed) {
			const replacement = updated + "\n## Editor notes\nChanged after the interruption."
			await fs.writeFile(target, replacement)
			await expect(reopened.recoverPendingMoves()).rejects.toThrow("external edit")
			expect(await fs.readFile(source, "utf8")).toBe(original)
			expect(await fs.readFile(target, "utf8")).toBe(replacement)
			expect(await fs.readFile(claim!, "utf8")).toBe(original)
		} else {
			await reopened.recoverPendingMoves()
			await reopened.recoverPendingMoves()
			await expect(fs.stat(claim!)).rejects.toMatchObject({ code: "ENOENT" })
			await expect(fs.stat(journal)).rejects.toMatchObject({ code: "ENOENT" })
			expect(await fs.readFile(target, "utf8")).toBe(updated)
		}
	})

	it("never detaches a recreated source on replay after claim cleanup", async () => {
		const unlink = fs.unlink
		const interrupted = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
			if (file === journal) throw new Error("interrupted before clearing the journal")
			return unlink(file)
		})
		await expect(store.recoverPendingMoves()).rejects.toThrow("interrupted before clearing")
		interrupted.mockRestore()
		// The editor can recreate even the exact original bytes after the transaction committed.
		await fs.writeFile(source, original, { flag: "wx" })
		await expect(store.recoverPendingMoves()).rejects.toThrow("external edit")
		expect(await fs.readFile(source, "utf8")).toBe(original)
		expect(await fs.readFile(target, "utf8")).toBe(updated)
		expect(JSON.parse(await fs.readFile(journal, "utf8")).sourceClaims.complete).toBe(true)
	})

	if (kind === "import") {
		it("resumes private cleanup after committing multiple status moves together", async () => {
			const batch = JSON.parse(await fs.readFile(journal, "utf8"))
			await fs.unlink(journal)
			const second = await store.create({ name: "Another original" })
			const secondSource = await store.markdownPath(second.id)
			const secondTarget = path.join(store.directory, "complete", `${second.id}.md`)
			const secondText = (await fs.readFile(secondSource, "utf8")).replace("Another original", "Another update")
			batch.operations.push({
				id: second.id,
				fromStatus: "backlog",
				status: "complete",
				expectedRevision: second.revision,
				text: secondText,
			})
			await fs.writeFile(journal, JSON.stringify(batch))
			const writes = vi.spyOn(atomicWrite, "atomicWriteText")
			const rename = fs.rename
			const slots = new Map<string, string>()
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				await rename(from, to)
				if (from === source || from === secondSource) slots.set(from, String(to))
			})
			const unlink = fs.unlink
			const interrupted = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
				if (file === slots.get(secondSource)) throw new Error("interrupted during private cleanup")
				return unlink(file)
			})

			await expect(store.recoverPendingMoves()).rejects.toThrow("interrupted during private cleanup")
			interrupted.mockRestore()
			expect(JSON.parse(await fs.readFile(journal, "utf8")).sourceClaims.complete).toBe(true)
			expect(slots.size).toBe(2)
			expect(writes.mock.calls.filter(([file]) => file === journal)).toHaveLength(2)
			await expect(fs.stat(slots.get(source)!)).rejects.toMatchObject({ code: "ENOENT" })
			await expect(fs.stat(slots.get(secondSource)!)).resolves.toBeDefined()
			const reopened = await TicketStore.forWorkspace(home, home)
			await reopened.recoverPendingMoves()
			expect(await fs.readFile(target, "utf8")).toBe(updated)
			expect(await fs.readFile(secondTarget, "utf8")).toBe(secondText)
			await expect(fs.stat(slots.get(secondSource)!)).rejects.toMatchObject({ code: "ENOENT" })
			await expect(fs.stat(journal)).rejects.toMatchObject({ code: "ENOENT" })
		})
	}
})

describe("ticket deletion source claims", () => {
	let home: string
	let store: TicketStore
	beforeEach(async () => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), "alpha-ticket-delete-claim-"))
		store = await TicketStore.forWorkspace(home, home)
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(home, { recursive: true, force: true })
	})

	it.each(["single", "batch", "legacy journal"])(
		"protects a source replaced exactly at %s deletion",
		async (kind) => {
			const ticket = await store.create({ name: "Before deletion" })
			const source = await store.markdownPath(ticket.id)
			const journal = path.join(store.directory, ".delete.json")
			const request = { id: ticket.id, expectedRevision: ticket.revision }
			const original = await fs.readFile(source, "utf8")
			const edited = original.replace("Before deletion", "Edited at deletion")
			const recreated = original.replace("Before deletion", "Recreated after detachment")
			if (kind === "legacy journal") {
				await fs.writeFile(
					journal,
					JSON.stringify({
						version: 1,
						tickets: [{ id: ticket.id, status: ticket.status, revision: ticket.revision }],
					}),
				)
			}
			const rename = fs.rename
			const unlink = fs.unlink
			const replaceSource = async () => {
				const temporary = path.join(home, "editor.tmp")
				await fs.writeFile(temporary, edited)
				await rename(temporary, source)
			}
			let claim: string | undefined
			vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
				if (file === source) await replaceSource()
				return unlink(file)
			})
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (from !== source) return rename(from, to)
				await replaceSource()
				claim = String(to)
				await rename(from, to)
				if (kind === "batch") await fs.writeFile(source, recreated, { flag: "wx" })
			})
			const deletion =
				kind === "single"
					? store.delete(request)
					: kind === "batch"
						? store.deleteMany({ tickets: [request] })
						: store.recoverPendingMoves()
			await expect(deletion).rejects.toThrow("external edit")
			expect(await fs.readFile(source, "utf8")).toBe(kind === "batch" ? recreated : edited)
			expect(await fs.readFile(claim!, "utf8")).toBe(edited)
			const reopened = await TicketStore.forWorkspace(home, home)
			await expect(reopened.recoverPendingMoves()).rejects.toThrow("external edit")
			expect(JSON.parse(await fs.readFile(journal, "utf8")).sourceClaims.complete).toBe(false)
		},
	)

	it.each(["detached", "cleaned"])(
		"recovers safely after an interruption with the deletion source %s",
		async (stage) => {
			const ticket = await store.create({ name: "Interrupted deletion" })
			const source = await store.markdownPath(ticket.id)
			const journal = path.join(store.directory, ".delete.json")
			const original = await fs.readFile(source, "utf8")
			const rename = fs.rename
			let claim: string | undefined
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				await rename(from, to)
				if (from === source) {
					claim = String(to)
					if (stage === "detached") throw new Error("simulated interruption")
				}
			})
			const unlink = fs.unlink
			vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
				if (stage === "cleaned" && file === journal) throw new Error("simulated interruption")
				await unlink(file)
			})
			await expect(store.delete({ id: ticket.id, expectedRevision: ticket.revision })).rejects.toThrow(
				"simulated interruption",
			)
			vi.restoreAllMocks()
			await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" })
			const reopened = await TicketStore.forWorkspace(home, home)
			if (stage === "detached") {
				expect(await fs.readFile(claim!, "utf8")).toBe(original)
				await reopened.recoverPendingMoves()
				await reopened.recoverPendingMoves()
				expect((await reopened.list()).tickets).toEqual([])
				await expect(fs.stat(claim!)).rejects.toMatchObject({ code: "ENOENT" })
				await expect(fs.stat(journal)).rejects.toMatchObject({ code: "ENOENT" })
			} else {
				await fs.writeFile(source, original, { flag: "wx" })
				await expect(reopened.recoverPendingMoves()).rejects.toThrow("external edit")
				expect(await fs.readFile(source, "utf8")).toBe(original)
				expect(JSON.parse(await fs.readFile(journal, "utf8")).sourceClaims.complete).toBe(true)
			}
		},
	)
})
