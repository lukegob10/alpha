import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { acquireBuildLease } from "./lease.mjs"
import { runLane } from "./run.mjs"

test("a second build or host cannot replace binaries in use; release permits next lane", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "alpha-build-lease-"))
	try {
		const release = await acquireBuildLease(root, "host")
		await assert.rejects(acquireBuildLease(root, "unit"), /Another build\/host lane owns/)
		await release()
		const next = await acquireBuildLease(root, "unit")
		await next()
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test("losing lease ownership before release leaves a failed lane receipt", async () => {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), "alpha-lane-release-")))
	const previousPnpm = process.env.npm_execpath
	try {
		const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"))
		const cli = path.join(root, "pnpm-fixture.cjs")
		await writeFile(
			cli,
			[
				`if (process.argv[2] === "--version") console.log(${JSON.stringify(manifest.packageManager.split("@")[1])})`,
				'if (process.argv[2] === "check-types") require("node:fs").writeFileSync("artifacts/harness/.build-host-lock/owner.json", "changed")',
			].join("\n"),
		)
		await writeFile(path.join(root, ".gitignore"), "artifacts/\n")
		await writeFile(path.join(root, "pnpm-lock.yaml"), "fixture\n")
		const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=", ...args], { cwd: root })
		git("init", "--quiet")
		git("add", ".")
		git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture")
		process.env.npm_execpath = cli
		await assert.rejects(runLane("static", [], { repository: root }), /lease ownership changed/)
		const [run] = (await readdir(path.join(root, "artifacts/harness"))).filter((name) => !name.startsWith("."))
		const report = JSON.parse(await readFile(path.join(root, "artifacts/harness", run, "result.json"), "utf8"))
		assert.equal(report.status, "failed")
		assert.equal(report.failure.stage, "lease-release")
	} finally {
		if (previousPnpm === undefined) delete process.env.npm_execpath
		else process.env.npm_execpath = previousPnpm
		await rm(root, { recursive: true, force: true })
	}
})
