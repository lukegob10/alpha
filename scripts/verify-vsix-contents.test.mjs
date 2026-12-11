import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, URL } from "node:url"
import { Buffer } from "node:buffer"
import process from "node:process"
import vm from "node:vm"
import { zipSync } from "fflate"

import { hostVsixTarget, lanceDbBindingForTarget } from "../src/lancedb-native.mjs"
import treeSitterGrammars from "../src/services/tree-sitter/grammars.json" with { type: "json" }
import {
	captureExtensionBuildSource,
	completeExtensionBuildProvenance,
	createExtensionBuildInputCapture,
	extensionBuildProvenancePath,
} from "./extension-build-provenance.mjs"

const repository = fileURLToPath(new URL("../", import.meta.url))
const verifier = path.join(repository, "scripts/verify-vsix-contents.mjs")
const hostTarget = hostVsixTarget()
const thirdPartyNotices = [
	["src", "openai-codex", ["NOTICE"]],
	["webview-ui/node_modules/@vscode/codicons", "vscode-codicons", ["LICENSE", "LICENSE-CODE", "README.md"]],
	["src/node_modules/vscode-material-icons", "vscode-material-icons", ["LICENSE"]],
	["src/node_modules/web-tree-sitter", "web-tree-sitter", ["LICENSE"]],
	["src/node_modules/esbuild-wasm", "esbuild-wasm", ["LICENSE.md"]],
	["src/node_modules/@aws/bedrock-token-generator", "aws-bedrock-token-generator", ["LICENSE", "NOTICE"]],
	["src/node_modules/@aws-sdk/credential-providers", "aws-sdk-credential-providers", ["LICENSE"]],
]
const noticeEntries = thirdPartyNotices.flatMap(([, name, files]) =>
	files.map((file) => `extension/dist/third-party/${name}/${file}`),
)
const toolRuntimeEntries = [
	"extension/dist/bin/esbuild",
	"extension/dist/esbuild.wasm",
	"extension/dist/wasm_exec_node.js",
	"extension/dist/wasm_exec.js",
	"extension/dist/tree-sitter.wasm",
	...Object.values(treeSitterGrammars).map((file) => `extension/dist/${file}`),
]
// Exercise the build's copy step without executing an extension bundle or importing its build dependencies.
const copyNoticesSource = readFileSync(path.join(repository, "src/esbuild.mjs"), "utf8").match(
	/function copyThirdPartyNotices\(srcDir, distDir\) \{[\s\S]*?(?=\nasync function removeDirWithRetries)/u,
)
assert.ok(copyNoticesSource, "extension bundling must copy dependency notices")
const copyThirdPartyNotices = vm.runInNewContext(`${copyNoticesSource[0]}; copyThirdPartyNotices`, {
	fs: { mkdirSync: (directory, options) => mkdirSync(directory, options), copyFileSync },
	path,
})
const required = [
	"extension.vsixmanifest",
	"extension/package.json",
	"extension/package.nls.json",
	"extension/dist/extension.js",
	"extension/dist/tiktoken_bg.wasm",
	"extension/dist/workers/countTokens.js",
	"extension/dist/workers/tiktoken_bg.wasm",
	"extension/dist/workers/sanitizeDocument.js",
	"extension/dist/workers/validateImage.js",
	"extension/dist/workers/searchCommandOutput.js",
	"extension/dist/workers/formatPatchPreview.js",
	"extension/dist/workers/modeShareYaml.js",
	"extension/dist/workers/magick.wasm",
	"extension/dist/workers/magick-LICENSE",
	"extension/dist/workers/magick-NOTICE",
	"extension/assets/skills/alpha-tickets/SKILL.md",
	"extension/assets/skills/alpha-tickets/agents/openai.yaml",
	"extension/assets/skills/debug/SKILL.md",
	"extension/assets/skills/mermaid-design/SKILL.md",
	"extension/assets/skills/review-agent/SKILL.md",
	"extension/assets/skills/review-agent/agents/openai.yaml",
	"extension/assets/skills/rich-documents/SKILL.md",
	"extension/assets/skills/skill-builder/SKILL.md",
	"extension/assets/skills/skill-builder/references/evaluation.md",
	"extension/assets/skills/skill-builder/references/standard-and-hosts.md",
	"extension/assets/codicons/codicon.ttf",
	"extension/assets/vscode-material-icons/icons/3d.svg",
	"extension/webview-ui/audio/celebration.wav",
	"extension/webview-ui/build/assets/index.css",
	"extension/webview-ui/build/assets/index.js",
	"extension/webview-ui/build/artifact-kit/v1/kit.css",
	"extension/webview-ui/build/artifact-kit/v1/kit.js",
	"extension/webview-ui/build/artifact-kit/v1/reference.md",
	"extension/webview-ui/build/artifact-kit/v1/examples/brief.html",
	"extension/webview-ui/build/artifact-kit/v1/examples/review.html",
	"extension/webview-ui/build/artifact-kit/v1/examples/spec.html",
	"extension/webview-ui/build/artifact-kit/v1/examples/report.html",
	"extension/webview-ui/build/artifact-kit/v1/examples/runbook.html",
	"extension/webview-ui/build/artifact-kit/v1/examples/fixture-workspace/images/layout-sample.png",
	"extension/webview-ui/build/html-document/viewer.js",
	"extension/webview-ui/build/html-document/purify.min.js",
	"extension/webview-ui/build/html-document/viewer.css",
	...toolRuntimeEntries,
	...noticeEntries,
]
if (lanceDbBindingForTarget(hostTarget)) required.push(`extension/dist/${lanceDbBindingForTarget(hostTarget)}`)
if (/^(?:win32|darwin)-/u.test(hostTarget))
	required.push(
		`extension/dist/node_modules/@vscode/ripgrep/bin/${hostTarget.startsWith("win32-") ? "rg.exe" : "rg"}`,
	)

const runVerifier = (args, options = {}) =>
	spawnSync(process.execPath, [verifier, ...args], { encoding: "utf8", windowsHide: true, ...options })

async function withArchive(entries, check, target = hostTarget) {
	const root = await mkdtemp(path.join(os.tmpdir(), "alpha-vsix-content-test-"))
	try {
		const content = path.join(root, "content")
		for (const entry of entries) {
			const filePath = path.join(content, entry)
			await mkdir(path.dirname(filePath), { recursive: true })
			await writeFile(
				filePath,
				entry === "extension.vsixmanifest"
					? `<PackageManifest><Metadata><Identity Id="alpha" TargetPlatform="${target}"/></Metadata></PackageManifest>`
					: "owned archive fixture\n",
			)
		}
		const archive = path.join(root, "fixture.vsix")
		const pack = () => {
			const files = Object.create(null)
			const collect = (directory) => {
				for (const item of readdirSync(path.join(content, directory), { withFileTypes: true })) {
					const name = directory ? `${directory}/${item.name}` : item.name
					if (item.isDirectory()) collect(name)
					else files[name] = readFileSync(path.join(content, name))
				}
			}
			collect("")
			writeFileSync(archive, zipSync(files))
		}
		pack()
		await check({ archive, content, pack })
	} finally {
		const resolvedRoot = await realpath(root)
		assert.equal(path.dirname(resolvedRoot), await realpath(os.tmpdir()))
		assert.match(path.basename(resolvedRoot), /^alpha-vsix-content-test-/u)
		await rm(resolvedRoot, { recursive: true, force: true })
	}
}

function updateZipEntry(archive, name, update) {
	const bytes = readFileSync(archive)
	const end = bytes.length - 22
	for (let offset = bytes.readUInt32LE(end + 16); bytes.readUInt32LE(offset) === 0x02014b50; ) {
		const nameLength = bytes.readUInt16LE(offset + 28)
		if (bytes.toString("utf8", offset + 46, offset + 46 + nameLength) === name) {
			update(bytes, offset, bytes.readUInt32LE(offset + 42))
			writeFileSync(archive, bytes)
			return
		}
		offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
	}
	assert.fail(`Missing ZIP fixture entry: ${name}`)
}

async function prepareCleanBuild(content) {
	const root = path.join(path.dirname(content), "repository")
	const extensionPath = path.join(root, "src")
	await cp(path.join(content, "extension"), extensionPath, { recursive: true })
	const write = async (file, value = "fixture") => {
		await mkdir(path.dirname(path.join(root, file)), { recursive: true })
		await writeFile(path.join(root, file), value)
	}
	for (const file of [
		"src/extension.ts",
		"src/workers/worker.ts",
		"src/README.md",
		"src/CHANGELOG.md",
		"src/LICENSE",
		"packages/core/src/index.ts",
		"packages/core/package.json",
		"packages/ipc/src/index.ts",
		"packages/ipc/package.json",
		"packages/types/src/index.ts",
		"packages/types/package.json",
		"packages/types/dist/index.js",
		"packages/build/src/index.ts",
		"packages/build/dist/index.js",
		"packages/build/package.json",
		"webview-ui/src/index.tsx",
		"webview-ui/public/viewer.js",
		"webview-ui/audio/done.wav",
		"webview-ui/package.json",
		"package.json",
		"pnpm-lock.yaml",
		"pnpm-workspace.yaml",
		"turbo.json",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		"scripts/extension-build-provenance.mjs",
	])
		await write(file, file.endsWith(".json") ? "{}" : "fixture")
	await write("src/package.json", JSON.stringify({ name: "alpha", version: "1.0.0", main: "dist/extension.js" }))
	await write("src/webview-ui/build/index.html", "build-only entry")
	await write("src/webview-ui/build/sourcemap-manifest.json", "{}")
	await mkdir(path.join(extensionPath, "integrations/theme/default-themes"), { recursive: true })
	for (const name of ["esbuild", "global-agent"]) {
		await write(
			`src/node_modules/${name}/package.json`,
			JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
		)
		await write(`src/node_modules/${name}/index.js`, "module.exports = {}")
	}
	execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true })
	execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root, windowsHide: true })
	execFileSync("git", ["add", "--all"], { cwd: root, windowsHide: true })
	execFileSync(
		"git",
		[
			"-c",
			"core.hooksPath=empty-hooks",
			"-c",
			"user.name=Build Fixture",
			"-c",
			"user.email=build-fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"source fixture",
		],
		{ cwd: root, windowsHide: true },
	)
	const before = await captureExtensionBuildSource(root)
	const observer = createExtensionBuildInputCapture(root)
	for (const file of ["extension.ts", "workers/worker.ts"])
		await observer.captureInput(path.join(extensionPath, file))
	const inputs = await observer.finish([
		{ metafile: { inputs: { "extension.ts": {} }, outputs: { "dist/extension.js": {} } } },
		{ metafile: { inputs: { "workers/worker.ts": {} }, outputs: { "dist/workers/worker.js": {} } } },
	])
	const manifest = await completeExtensionBuildProvenance({
		repositoryRoot: root,
		before,
		compilerInputs: inputs,
		build: { production: true, vsixTarget: hostTarget },
	})
	for (const file of [...manifest.artifacts.files.map((row) => row.path), extensionBuildProvenancePath]) {
		if (["webview-ui/build/index.html", "webview-ui/build/sourcemap-manifest.json"].includes(file)) continue
		const renamed = { "README.md": "readme.md", "CHANGELOG.md": "changelog.md", LICENSE: "LICENSE.txt" }
		const target = path.join(content, "extension", renamed[file] ?? file)
		await mkdir(path.dirname(target), { recursive: true })
		await cp(path.join(extensionPath, file), target)
	}
	await writeFile(path.join(content, "extension/readme.md"), "VSCE rewrites README links during packaging")
	return { root, extensionPath, manifest }
}

test("strict release verification requires clean provenance while ordinary fixture inventories remain usable", async () => {
	await withArchive(required, ({ archive }) => {
		assert.equal(runVerifier([archive]).status, 0)
		const result = runVerifier([archive, "--require-clean-build"])
		assert.equal(result.status, 1)
		assert.match(result.stderr, /missing clean build provenance/u)
	})
})

test("strict release verification binds clean source and refuses stale archive bytes and current source drift", async () => {
	await withArchive(required, async ({ archive, content, pack }) => {
		const f = await prepareCleanBuild(content)
		pack()
		const args = [archive, "--require-clean-build", "--repository-root", f.root]
		const clean = runVerifier(args)
		assert.equal(clean.status, 0, clean.stderr)
		assert.match(clean.stdout, /Verified clean source/u)
		const entrypoint = path.join(content, "extension/dist/extension.js")
		const original = readFileSync(entrypoint)
		const changed = Buffer.from(original)
		changed[0] ^= 1
		await writeFile(entrypoint, changed)
		pack()
		const stale = runVerifier(args)
		assert.equal(stale.status, 1)
		assert.match(stale.stderr, /VSIX payload differs from its clean build/u)
		await writeFile(entrypoint, original)
		pack()
		const extra = path.join(content, "extension/dist/unrecorded.js")
		await writeFile(extra, "unrecorded code")
		pack()
		const extraPayload = runVerifier(args)
		assert.equal(extraPayload.status, 1)
		assert.match(extraPayload.stderr, /VSIX payload has no build identity/u)
		await rm(extra)
		pack()
		await writeFile(path.join(f.extensionPath, "extension.ts"), "changed source at the same HEAD")
		const dirty = runVerifier(args)
		assert.equal(dirty.status, 1)
		assert.match(dirty.stderr, /release source differs from the clean build source/u)
	})
})

test("VSIX content verification fails without an archive, for a missing file, and for unreadable archive bytes", async () => {
	const absent = runVerifier([])
	assert.equal(absent.status, 1)
	assert.match(absent.stderr, /Usage:/)
	const root = await mkdtemp(path.join(os.tmpdir(), "alpha-vsix-invalid-test-"))
	try {
		const archive = path.join(root, "missing.vsix")
		const missing = runVerifier([archive])
		assert.equal(missing.status, 1)
		assert.match(missing.stderr, /does not exist/)
		await writeFile(archive, "invalid archive")
		assert.notEqual(runVerifier([archive]).status, 0)
	} finally {
		const resolvedRoot = await realpath(root)
		assert.equal(path.dirname(resolvedRoot), await realpath(os.tmpdir()))
		assert.match(path.basename(resolvedRoot), /^alpha-vsix-invalid-test-/u)
		await rm(resolvedRoot, { recursive: true, force: true })
	}
})

test("VSIX content verification reads genuine ZIP packages without a system archive command", async () => {
	await withArchive(required, ({ archive }) => {
		assert.equal(readFileSync(archive).readUInt32LE(0), 0x04034b50)
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"))
		const result = runVerifier([archive], { env: { ...env, PATH: "" } })
		assert.equal(result.status, 0, result.stderr)
		assert.match(result.stdout, /required files are present/)
	})
})

test("VSIX inventory does not inflate arbitrary packaged payloads", async () => {
	await withArchive(required, ({ archive }) => {
		updateZipEntry(archive, "extension/dist/extension.js", (bytes, central, local) => {
			bytes.writeUInt16LE(99, central + 10)
			bytes.writeUInt16LE(99, local + 8)
		})
		const result = runVerifier([archive])
		assert.equal(result.status, 0, result.stderr)
	})
})

test("VSIX content verification rejects ambiguous duplicate entries", async () => {
	const first = "extension/duplicate-a.txt"
	const second = "extension/duplicate-b.txt"
	await withArchive([...required, first, second], ({ archive }) => {
		updateZipEntry(archive, second, (bytes, central, local) => {
			bytes.write(first, central + 46, "utf8")
			bytes.write(first, local + 30, "utf8")
		})
		const result = runVerifier([archive])
		assert.equal(result.status, 1)
		assert.match(result.stderr, /Duplicate VSIX archive entry/u)
	})
})

test("VSIX content verification rejects a truncated ZIP directory", async () => {
	await withArchive(required, ({ archive }) => {
		const bytes = readFileSync(archive)
		writeFileSync(archive, bytes.subarray(0, bytes.length - 22))
		const result = runVerifier([archive])
		assert.equal(result.status, 1)
		assert.match(result.stderr, /Unable to inspect VSIX archive/u)
	})
})

for (const [target, binding] of [
	["win32-x64", "lancedb.win32-x64-msvc.node"],
	["win32-arm64", "lancedb.win32-arm64-msvc.node"],
	["darwin-arm64", "lancedb.darwin-arm64.node"],
	["darwin-x64", null],
	["linux-x64", "lancedb.linux-x64-gnu.node"],
	["linux-arm64", "lancedb.linux-arm64-gnu.node"],
	["alpine-x64", "lancedb.linux-x64-musl.node"],
	["alpine-arm64", "lancedb.linux-arm64-musl.node"],
])
	test(`VSIX verification requires the declared ${target} platform's binding independently of the verifier host`, async () => {
		const platformEntries = required.filter(
			(entry) =>
				!entry.endsWith(".node") && !entry.startsWith("extension/dist/node_modules/@vscode/ripgrep/bin/"),
		)
		if (binding) platformEntries.push(`extension/dist/${binding}`)
		if (/^(?:win32|darwin)-/u.test(target))
			platformEntries.push(
				`extension/dist/node_modules/@vscode/ripgrep/bin/${target.startsWith("win32-") ? "rg.exe" : "rg"}`,
			)
		await withArchive(
			platformEntries,
			async ({ archive, content, pack }) => {
				assert.equal(runVerifier([archive, "--target", target]).status, 0)
				if (binding) {
					await rm(path.join(content, "extension/dist", binding))
					pack()
					const missing = runVerifier([archive])
					assert.equal(missing.status, 1)
					assert.ok(missing.stderr.includes(binding))
				} else {
					await writeFile(path.join(content, "extension/dist/lancedb.darwin-arm64.node"), "wrong platform")
					pack()
					const incompatible = runVerifier([archive])
					assert.equal(incompatible.status, 1)
					assert.match(incompatible.stderr, /incompatible LanceDB bindings/u)
				}
			},
			target,
		)
	})

test("VSIX verification refuses untargeted, unsupported, mismatched and ambiguous platform metadata", async () => {
	await withArchive(required, async ({ archive, content, pack }) => {
		const otherTarget = hostTarget === "linux-x64" ? "win32-x64" : "linux-x64"
		const mismatch = runVerifier([archive, "--target", otherTarget])
		assert.equal(mismatch.status, 1)
		assert.match(mismatch.stderr, /does not match requested target/u)
		for (const [attributes, error] of [
			['Id="alpha"', /must declare a TargetPlatform/u],
			['Id="alpha" TargetPlatform="universal"', /Unsupported VSIX target/u],
			[`TargetPlatform="${hostTarget}" TargetPlatform="${otherTarget}"`, /duplicate attribute/u],
			[`Id="alpha TargetPlatform='${hostTarget}'"`, /must declare a TargetPlatform/u],
		]) {
			await writeFile(
				path.join(content, "extension.vsixmanifest"),
				`<PackageManifest><Metadata><Identity ${attributes}/></Metadata></PackageManifest>`,
			)
			pack()
			const result = runVerifier([archive])
			assert.equal(result.status, 1)
			assert.match(result.stderr, error)
		}
	})
})

test("VSIX verification reads Identity elements while ignoring XML comments", async () => {
	await withArchive(required, async ({ archive, content, pack }) => {
		await writeFile(
			path.join(content, "extension.vsixmanifest"),
			`<PackageManifest><Metadata><!-- <Identity TargetPlatform="universal"/> --><Identity Id="alpha" TargetPlatform="${hostTarget}"/></Metadata></PackageManifest>`,
		)
		pack()
		const result = runVerifier([archive, "--target", hostTarget])
		assert.equal(result.status, 0, result.stderr)
	})
})

for (const [label, manifest] of [
	[
		"CDATA identity lookalikes",
		`<PackageManifest><Metadata><![CDATA[<Identity Id="alpha" TargetPlatform="${hostTarget}"/>]]></Metadata></PackageManifest>`,
	],
	[
		"comment delimiters manufactured by stripping",
		`<PackageManifest><Metadata><!<!-- removed -->--><Identity Id="alpha" TargetPlatform="${hostTarget}"/>--></Metadata></PackageManifest>`,
	],
	[
		"identity outside Metadata",
		`<PackageManifest><Assets><Identity Id="alpha" TargetPlatform="${hostTarget}"/></Assets></PackageManifest>`,
	],
	["an unclosed manifest", `<PackageManifest><Metadata><Identity Id="alpha" TargetPlatform="${hostTarget}"/>`],
	[
		"DOCTYPE declarations",
		`<!DOCTYPE PackageManifest><PackageManifest><Metadata><Identity Id="alpha" TargetPlatform="${hostTarget}"/></Metadata></PackageManifest>`,
	],
	[
		"foreign Identity namespaces",
		`<PackageManifest><Metadata><other:Identity xmlns:other="urn:other" Id="alpha" TargetPlatform="${hostTarget}"/></Metadata></PackageManifest>`,
	],
]) {
	test(`VSIX verification refuses ${label}`, async () => {
		await withArchive(required, async ({ archive, content, pack }) => {
			await writeFile(path.join(content, "extension.vsixmanifest"), manifest)
			pack()
			const result = runVerifier([archive, "--target", hostTarget])
			assert.equal(result.status, 1, result.stdout)
			assert.match(result.stderr, /Invalid VSIX platform contract/u)
		})
	})
}

test("VSIX verification refuses extra native platforms and oversized manifest allocations", async () => {
	const otherBinding =
		lanceDbBindingForTarget(hostTarget) === "lancedb.linux-x64-gnu.node"
			? "lancedb.win32-x64-msvc.node"
			: "lancedb.linux-x64-gnu.node"
	await withArchive([...required, `extension/dist/${otherBinding}`], ({ archive }) => {
		const result = runVerifier([archive])
		assert.equal(result.status, 1)
		assert.match(result.stderr, /incompatible LanceDB bindings/u)
	})
	await withArchive(required, ({ archive }) => {
		updateZipEntry(archive, "extension.vsixmanifest", (bytes, central, local) => {
			bytes.writeUInt32LE(32 * 1024 * 1024, central + 24)
			bytes.writeUInt32LE(32 * 1024 * 1024, local + 22)
		})
		const result = runVerifier([archive])
		assert.equal(result.status, 1)
		assert.match(result.stderr, /VSIX manifest exceeds/u)
	})
})

test("VSIX content verification requires all custom tool transpiler and Tree-sitter runtime files", async () => {
	await withArchive(
		required.filter((entry) => !toolRuntimeEntries.includes(entry)),
		({ archive }) => {
			const result = runVerifier([archive])
			assert.equal(result.status, 1)
			assert.match(result.stderr, /VSIX is missing required files/u)
			for (const entry of toolRuntimeEntries) assert.ok(result.stderr.includes(`- ${entry}\n`), entry)
		},
	)
})

for (const entry of [
	"extension.vsixmanifest",
	"extension/dist/extension.js",
	"extension/dist/tiktoken_bg.wasm",
	"extension/dist/workers/countTokens.js",
	"extension/dist/workers/tiktoken_bg.wasm",
	"extension/dist/workers/sanitizeDocument.js",
	"extension/dist/workers/validateImage.js",
	"extension/dist/workers/searchCommandOutput.js",
	"extension/dist/workers/formatPatchPreview.js",
	"extension/dist/workers/modeShareYaml.js",
	"extension/dist/workers/magick.wasm",
	"extension/dist/workers/magick-LICENSE",
	"extension/dist/workers/magick-NOTICE",
	"extension/assets/skills/alpha-tickets/SKILL.md",
	"extension/assets/skills/alpha-tickets/agents/openai.yaml",
	"extension/assets/skills/skill-builder/references/evaluation.md",
	"extension/assets/skills/mermaid-design/SKILL.md",
	"extension/assets/skills/review-agent/SKILL.md",
	"extension/assets/skills/review-agent/agents/openai.yaml",
	"extension/webview-ui/build/assets/index.css",
	"extension/webview-ui/build/html-document/viewer.js",
	"extension/webview-ui/build/html-document/purify.min.js",
	...noticeEntries,
])
	test(`VSIX content verification refuses a missing ${entry}`, async () => {
		await withArchive(
			required.filter((item) => item !== entry),
			({ archive }) => {
				const result = runVerifier([archive])
				assert.equal(result.status, 1)
				assert.ok(result.stderr.includes(entry))
			},
		)
	})

for (const entry of [
	"extension/.env",
	"extension/dist/nested/.env.local",
	"extension/assets/.env.production",
	"extension/.ENV",
	"extension/dist/nested/.Env.local",
])
	test(`VSIX content verification refuses packaged credentials at ${entry}`, async () => {
		await withArchive([...required, entry], ({ archive }) => {
			const result = runVerifier([archive])
			assert.equal(result.status, 1)
			assert.match(result.stderr, /must not contain .env files/)
			assert.ok(result.stderr.includes(entry))
		})
	})

for (const entry of [
	"extension/dist/node_modules/@vscode/ripgrep-linux-x64/bin/rg",
	"extension/dist/node_modules/@vscode/ripgrep-universal/bin/linux-x64/rg",
])
	test(`VSIX content verification refuses platform-incompatible ${entry}`, async () => {
		await withArchive([...required, entry], ({ archive }) => {
			const result = runVerifier([archive])
			assert.equal(result.status, 1)
			assert.match(result.stderr, /Linux-specific ripgrep binaries/)
		})
	})

test("VSIX source verification accepts exact dependency notices and refuses missing or changed attributions", async () => {
	await withArchive(required, async ({ archive, content, pack }) => {
		for (const directory of ["artifact-kit/v1", "html-document"])
			await cp(
				path.join(repository, "webview-ui/public", directory),
				path.join(content, "extension/webview-ui/build", directory),
				{ recursive: true },
			)
		copyThirdPartyNotices(path.join(repository, "src"), path.join(content, "extension/dist"))
		for (const [source, name, files] of thirdPartyNotices)
			for (const file of files)
				assert.deepEqual(
					readFileSync(path.join(content, "extension/dist/third-party", name, file)),
					readFileSync(path.join(repository, source, file)),
				)
		pack()
		const current = runVerifier([archive, "--check-source"])
		assert.equal(current.status, 0, current.stderr)
		const attribution = "extension/dist/third-party/aws-bedrock-token-generator/NOTICE"
		const changed = readFileSync(path.join(content, attribution))
		changed[0] ^= 1
		await writeFile(path.join(content, attribution), changed)
		pack()
		const stale = runVerifier([archive, "--check-source"])
		assert.equal(stale.status, 1)
		assert.match(stale.stderr, /Packaged asset differs from current source/u)
		assert.ok(stale.stderr.includes(attribution))
	})
})

test("VSIX source verification accepts fresh document assets and refuses stale copied bytes", async () => {
	await withArchive(required, async ({ archive, content, pack }) => {
		for (const directory of ["artifact-kit/v1", "html-document"])
			await cp(
				path.join(repository, "webview-ui/public", directory),
				path.join(content, "extension/webview-ui/build", directory),
				{ recursive: true },
			)
		copyThirdPartyNotices(path.join(repository, "src"), path.join(content, "extension/dist"))
		pack()
		const current = runVerifier([archive, "--check-source"])
		assert.equal(current.status, 0, current.stderr)
		assert.match(current.stdout, /document assets and third-party notices match current source bytes/)
		await writeFile(path.join(content, "extension/webview-ui/build/html-document/viewer.js"), "stale viewer")
		pack()
		const stale = runVerifier([archive, "--check-source"])
		assert.equal(stale.status, 1)
		assert.match(stale.stderr, /Packaged asset differs from current source/)
		assert.match(stale.stderr, /html-document\/viewer.js/)
		const changed = readFileSync(path.join(repository, "webview-ui/public/html-document/viewer.js"))
		changed[0] ^= 1
		await writeFile(path.join(content, "extension/webview-ui/build/html-document/viewer.js"), changed)
		pack()
		const changedBytes = runVerifier([archive, "--check-source"])
		assert.equal(changedBytes.status, 1)
		assert.match(changedBytes.stderr, /Packaged asset differs from current source/u)
		updateZipEntry(archive, "extension/webview-ui/build/html-document/viewer.js", (bytes, central, local) => {
			bytes.writeUInt32LE(32 * 1024 * 1024, central + 24)
			bytes.writeUInt32LE(32 * 1024 * 1024, local + 22)
			bytes.writeUInt16LE(99, central + 10)
			bytes.writeUInt16LE(99, local + 8)
		})
		const oversized = runVerifier([archive, "--check-source"])
		assert.equal(oversized.status, 1)
		assert.match(oversized.stderr, /Packaged asset differs from current source/u)
		assert.doesNotMatch(oversized.stderr, /unknown compression/u)
		pack()
		updateZipEntry(archive, "extension/webview-ui/build/html-document/viewer.js", (bytes, central, local) => {
			bytes.writeUInt32LE(32 * 1024 * 1024, central + 20)
			bytes.writeUInt32LE(32 * 1024 * 1024, local + 18)
			bytes.writeUInt16LE(0, central + 10)
			bytes.writeUInt16LE(0, local + 8)
		})
		const oversizedStored = runVerifier([archive, "--check-source"])
		assert.equal(oversizedStored.status, 1)
		assert.match(oversizedStored.stderr, /Packaged asset differs from current source/u)
	})
})
