import fs from "node:fs/promises"
import path from "node:path"

import { z } from "zod"

import { fixtureTreeDigest } from "./fixtureDigest.mjs"
import { loadProblemSolvingSet, type ProblemSolvingTask } from "./problemSolving"

const families = ["exact", "concept", "multi", "contract", "recovery", "continuity"] as const
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const manifestSchema = z.strictObject({
	schemaVersion: z.literal(1),
	id: z.literal("engineering-v2"),
	version: z.number().int().positive(),
	tasks: z
		.array(
			z.strictObject({
				id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
				family: z.enum(families),
				version: z.number().int().positive(),
				digest,
				workspaceDigest: digest,
			}),
		)
		.length(12),
})

export type ProblemSolvingSuite = "problem-solving-v1" | "engineering-v2"
export type EngineeringTask = ProblemSolvingTask & z.infer<typeof manifestSchema>["tasks"][number]

export async function loadCampaignSet(root: string, suite: ProblemSolvingSuite = "problem-solving-v1") {
	if (suite === "engineering-v2") return loadEngineeringSet(root)
	if (suite === "problem-solving-v1") return loadProblemSolvingSet(root)
	throw new Error("Unknown problem-solving suite")
}

export async function loadEngineeringSet(root: string) {
	const manifest = manifestSchema.parse(
		JSON.parse(await fs.readFile(path.join(root, "engineering-v2", "manifest.json"), "utf8")),
	)
	if (new Set(manifest.tasks.map(({ id }) => id)).size !== manifest.tasks.length)
		throw new Error("Duplicate engineering task id")
	for (const family of families) {
		if (manifest.tasks.filter((task) => task.family === family).length !== 2)
			throw new Error(`Expected two engineering tasks in ${family}`)
	}
	const tasks: EngineeringTask[] = []
	for (const item of manifest.tasks) {
		if (!item.id.startsWith(item.family + "-")) throw new Error("Engineering task family mismatch")
		const task: EngineeringTask = {
			...item,
			fixture: `engineering-v2/cases/${item.id}/workspace`,
			source: "alpha-native",
			sourceRelease: `${manifest.id}@${manifest.version}`,
			tags: ["javascript", item.family],
			lane: "development",
			resources: { cpus: 2, memoryMb: 2048, wallSeconds: 900, gpus: 0, network: "disabled" },
		}
		await readEngineeringCase(root, task)
		tasks.push(task)
	}
	return { ...manifest, tasks }
}

/** Validate and return the very bytes used for dispatch and grading. The private
 * checks and reference solution must never enter the extension workspace. */
export async function readEngineeringCase(root: string, task: EngineeringTask) {
	if (!/^[a-z][a-z0-9-]{0,79}$/.test(task.id)) throw new Error("Invalid engineering task id")
	const base = await fs.realpath(root)
	const directory = path.join(base, "engineering-v2", "cases", task.id)
	if ((await fs.realpath(directory)) !== directory) throw new Error("Engineering case is not a canonical directory")
	const rows: Array<{ path: string; bytes: Buffer }> = []
	let count = 0
	let size = 0
	async function visit(relative: string): Promise<void> {
		for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
			const file = relative ? `${relative}/${entry.name}` : entry.name
			if (
				++count > 4096 ||
				entry.name.includes("\\") ||
				entry.isSymbolicLink() ||
				[".git", "node_modules"].includes(entry.name.toLowerCase())
			)
				throw new Error("Invalid engineering case entry")
			if (entry.isDirectory()) {
				await visit(file)
				continue
			}
			const absolute = path.join(directory, file)
			const stat = await fs.lstat(absolute)
			size += stat.size
			if (!stat.isFile() || size > 32 * 1024 * 1024) throw new Error("Invalid engineering case input")
			rows.push({ path: file, bytes: await fs.readFile(absolute) })
		}
	}
	await visit("")
	const workspace = rows
		.filter((row) => row.path.startsWith("workspace/"))
		.map((row) => ({
			path: row.path.slice("workspace/".length),
			bytes: row.bytes,
		}))
	const hidden = rows.find((row) => row.path === "hidden.test.js")
	const reference = rows.find((row) => row.path === "reference.json")
	const required = ["package.json", "prompt.md", "test/visible.test.js"]
	if (
		!hidden ||
		!reference ||
		rows.length !== workspace.length + 2 ||
		!required.every((file) => workspace.some((row) => row.path === file)) ||
		workspace.some((row) => !required.includes(row.path) && !row.path.startsWith("src/"))
	)
		throw new Error(`Invalid engineering case layout for ${task.id}`)
	if (fixtureTreeDigest(rows) !== task.digest || fixtureTreeDigest(workspace) !== task.workspaceDigest)
		throw new Error(`Engineering task ${task.id} fixture digest mismatch`)
	return { workspace, hidden: hidden.bytes, reference: reference.bytes }
}
