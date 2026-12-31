// pnpm --dir src exec tsx ../scripts/benchmarks/instant-grep.ts [path-to-frozen-src/core]
// Offline file discovery during code review. Excludes model calls, approvals and VS Code rendering.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { performance } from "node:perf_hooks"

import { InstantGrep } from "../../src/services/instant-grep"
import { runRipgrep } from "../../src/services/instant-grep/ripgrep"
import type { GrepQuery, GrepResult } from "../../src/services/instant-grep/types"

const root = resolve(process.argv[2] ?? join(__dirname, "../../src/core"))
const binary = "rg"
const samples = 7
const workload = [
	{ regex: "class AgentTurnEngine", literal: true, anchor: "agent/AgentTurnEngine.ts" },
	{ regex: "captureSubagentContext", literal: true, anchor: "webview/AlphaProvider.ts" },
	{ regex: "WorkspaceMutationGate", literal: true, anchor: "agent/ToolScheduler.ts" },
	{ regex: "\\bStepContext\\b", literal: false, anchor: "agent/StepContext.ts" },
	{ regex: "validateAccess", literal: true, anchor: "ignore/AlphaIgnoreController.ts" },
	{ regex: "AlphaSearchMissingSymbolZZ123", literal: true, anchor: null },
	{ regex: "(captureSubagentContext|WorkspaceMutationGate)", literal: false, anchor: "task/Task.ts" },
]

function paths(stdout: string) {
	return stdout
		.split("\0")
		.filter(Boolean)
		.map((name) => name.replaceAll(sep, "/").replace(/^\.\//, ""))
		.sort()
}

function snapshot() {
	const names = paths(execFileSync(binary, ["--no-config", "--files", "-0", "."], { cwd: root, encoding: "utf8" }))
	const hash = createHash("sha256")
	let bytes = 0
	for (const name of names) {
		const file = readFileSync(join(root, name))
		hash.update(name).update("\0").update(file).update("\0")
		bytes += file.length
	}
	return { files: names.length, bytes, sha256: hash.digest("hex") }
}

// Independent of the production JSON decoder, candidate filter and path enumeration.
function plainRg({ regex, literal }: GrepQuery) {
	const args = [
		"--no-config",
		"--files-with-matches",
		"-0",
		...(literal ? ["--fixed-strings"] : []),
		"-e",
		regex,
		".",
	]
	const result = spawnSync(binary, args, { cwd: root, encoding: "utf8", windowsHide: true })
	if (result.error) throw result.error
	assert.ok(result.status === 0 || result.status === 1, result.stderr)
	return paths(result.stdout)
}

function check(result: GrepResult, expected: string[]) {
	assert.equal(result.truncated, false, "Incomplete file sets cannot be benchmarked")
	assert.deepEqual(result.hits.map((hit) => hit.path).sort(), expected)
}

function elapsed(start: number) {
	return Math.round((performance.now() - start) * 100) / 100
}

function median(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b)
	return sorted[Math.floor(sorted.length / 2)]
}

function timings(values: number[]) {
	return { medianMs: median(values), samplesMs: values }
}

// Independently check every matching line in the named review targets. These
// fixed patterns have equivalent Rust and JavaScript semantics on this corpus.
async function checkLocations(engine: InstantGrep) {
	let locations = 0
	for (const { regex, literal, anchor } of workload) {
		if (!anchor) continue
		const result = await engine.search({ binary, root, regex, literal, mode: "content", glob: anchor })
		assert.equal(result.truncated, false)
		const lines = readFileSync(join(root, anchor), "utf8").split(/\r?\n/)
		const pattern = new RegExp(regex)
		const expected = lines.flatMap((text, index) => {
			const offset = literal ? text.indexOf(regex) : text.search(pattern)
			return offset < 0 ? [] : [{ path: anchor, line: index + 1, column: offset + 1, text }]
		})
		assert.deepEqual(
			result.hits
				.filter((hit) => !hit.context)
				.map(({ path, line, column, text }) => ({ path, line, column, text })),
			expected,
		)
		locations += expected.length
	}
	return locations
}

async function main() {
	const corpus = snapshot()
	const observations = workload.map(({ regex, literal, anchor }) => {
		const query: GrepQuery = { binary, root, regex, literal, mode: "files" }
		const expected = plainRg(query)
		if (anchor) assert.ok(expected.includes(anchor), `Missing review target ${anchor}`)
		else assert.deepEqual(expected, [])
		return {
			query,
			expected,
			plain: [] as number[],
			direct: [] as number[],
			warm: [] as number[],
			candidates: [] as number[],
		}
	})
	const engine = new InstantGrep()
	const batched: number[] = []
	const sequential: number[] = []
	try {
		const first = observations[0]
		const start = performance.now()
		const cold = await engine.search(first.query)
		const coldMs = elapsed(start)
		await engine.warm()
		const readyMs = elapsed(start)
		check(cold, first.expected)
		for (let sample = 0; sample < samples; sample++) {
			for (const item of observations) {
				// Rotate the order to distribute interference from concurrent system activity.
				for (let slot = 0; slot < 3; slot++) {
					const method = (sample + slot) % 3
					const started = performance.now()
					if (method === 0) {
						const result = plainRg(item.query)
						item.plain.push(elapsed(started))
						assert.deepEqual(result, item.expected)
					} else if (method === 1) {
						const result = await runRipgrep(item.query)
						item.direct.push(elapsed(started))
						check(result, item.expected)
					} else {
						const result = await engine.search(item.query)
						item.warm.push(elapsed(started))
						item.candidates.push(result.candidates ?? corpus.files)
						check(result, item.expected)
					}
				}
			}
			const batch = {}
			const started = performance.now()
			for (const item of observations) check(await engine.search({ ...item.query, batch }), item.expected)
			batched.push(elapsed(started))
			sequential.push(observations.reduce((sum, item) => sum + item.plain[sample], 0))
		}
		const reviewLocations = await checkLocations(engine)
		assert.deepEqual(snapshot(), corpus, "Corpus changed during benchmark")
		console.log(
			JSON.stringify(
				{
					benchmark: "instant-grep",
					reviewLocations,
					node: process.version,
					platform: process.platform,
					rg: execFileSync(binary, ["--version"], { encoding: "utf8" }).split(/\r?\n/)[0],
					corpus,
					samples,
					cache: "OS cache primed by snapshot and oracle. One fresh engine per run.",
					firstQuery: { regex: first.query.regex, coldMs, readyMs },
					sevenPatterns: { sequentialPlainRg: timings(sequential), warmBatch: timings(batched) },
					pooledMedianMs: {
						plainRg: median(observations.flatMap((item) => item.plain)),
						unfilteredMatcher: median(observations.flatMap((item) => item.direct)),
						instantGrep: median(observations.flatMap((item) => item.warm)),
					},
					observations: observations.map(({ query, expected, plain, direct, warm, candidates }) => ({
						regex: query.regex,
						literal: query.literal,
						matchingFiles: expected.length,
						candidates,
						plainRg: timings(plain),
						unfilteredMatcher: timings(direct),
						instantGrep: timings(warm),
					})),
				},
				null,
				2,
			),
		)
	} finally {
		engine.clear()
	}
}

main().catch((error) => {
	console.error(error)
	process.exitCode = 1
})
