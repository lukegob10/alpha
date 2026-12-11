import * as esbuild from "esbuild"
import * as fs from "fs"
import * as path from "path"
import { createRequire } from "module"
import { fileURLToPath } from "url"
import process from "node:process"
import * as console from "node:console"
import { createHash } from "node:crypto"

import { copyPaths, copyWasms, copyLocales, setupLocaleWatcher } from "@alpha-code/build"
import { resolveLanceDbNativeDependencies } from "./lancedb-native.mjs"
import { defaultPdfRuntimePlugin } from "./pdf-default-runtime.mjs"
import {
	captureExtensionBuildSource,
	completeExtensionBuildProvenance,
	createExtensionBuildInputCapture,
} from "../scripts/extension-build-provenance.mjs"
import treeSitterGrammars from "./services/tree-sitter/grammars.json" with { type: "json" }

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const ripgrepPackages = [
	"@vscode/ripgrep",
	"@vscode/ripgrep-universal",
	"@vscode/ripgrep-darwin-x64",
	"@vscode/ripgrep-darwin-arm64",
	"@vscode/ripgrep-win32-x64",
	"@vscode/ripgrep-win32-arm64",
	"@vscode/ripgrep-win32-ia32",
]

function findPackageRoot(resolvedPath, packageName) {
	let current = path.dirname(resolvedPath)
	const expectedPackageName = packageName.split("/").pop()

	while (current && current !== path.dirname(current)) {
		if (path.basename(current) === expectedPackageName && fs.existsSync(path.join(current, "package.json"))) {
			return current
		}
		current = path.dirname(current)
	}

	return path.dirname(resolvedPath)
}

function resolveRipgrepPackageDir(packageName) {
	const resolutionBases = [import.meta.url, path.join(__dirname, "..", "package.json")]

	for (const resolutionBase of resolutionBases) {
		try {
			return findPackageRoot(createRequire(resolutionBase).resolve(packageName), packageName)
		} catch {
			// Continue looking from the next workspace package root.
		}

		try {
			const packageJsonPath = createRequire(resolutionBase).resolve(`${packageName}/package.json`)
			return path.dirname(packageJsonPath)
		} catch {
			// Platform packages expose package.json, while @vscode/ripgrep itself does not.
		}
	}

	return undefined
}

function copyBundledRipgrepDependencies(distDir) {
	for (const packageName of ripgrepPackages) {
		const packageDir = resolveRipgrepPackageDir(packageName)
		if (!packageDir) {
			continue
		}

		const targetDir = path.join(distDir, "node_modules", ...packageName.split("/"))

		fs.rmSync(targetDir, { recursive: true, force: true })
		fs.mkdirSync(path.dirname(targetDir), { recursive: true })
		fs.cpSync(packageDir, targetDir, {
			recursive: true,
			filter: (sourcePath) => {
				const relativePath = path.relative(packageDir, sourcePath)
				const pathSegments = relativePath.split(path.sep)
				const isLinuxPackage = /^@vscode\/ripgrep-linux-/u.test(packageName)
				const isLinuxUniversalBinary = pathSegments.some((segment) => /^linux(?:-|$)/u.test(segment))
				const isLinuxDefaultBinary =
					packageName === "@vscode/ripgrep" &&
					process.platform === "linux" &&
					relativePath === path.join("bin", "rg")

				return !isLinuxPackage && !isLinuxUniversalBinary && !isLinuxDefaultBinary
			},
		})
		console.log(`[copyBundledRipgrepDependencies] Copied ${packageName} to ${targetDir}`)
	}
}

function copyThirdPartyNotices(srcDir, distDir) {
	const repository = path.resolve(srcDir, "..")
	// Raw assets and bundled packages do not bring package-root legal files into a --no-dependencies VSIX.
	// Keep Codicons' content and code licenses together with its upstream explanation of their scopes.
	const packages = [
		["src", "openai-codex", ["NOTICE"]],
		["webview-ui/node_modules/@vscode/codicons", "vscode-codicons", ["LICENSE", "LICENSE-CODE", "README.md"]],
		["src/node_modules/vscode-material-icons", "vscode-material-icons", ["LICENSE"]],
		["src/node_modules/web-tree-sitter", "web-tree-sitter", ["LICENSE"]],
		["src/node_modules/esbuild-wasm", "esbuild-wasm", ["LICENSE.md"]],
		["src/node_modules/@aws/bedrock-token-generator", "aws-bedrock-token-generator", ["LICENSE", "NOTICE"]],
		["src/node_modules/@aws-sdk/credential-providers", "aws-sdk-credential-providers", ["LICENSE"]],
	]
	for (const [source, name, files] of packages) {
		const destination = path.join(distDir, "third-party", name)
		fs.mkdirSync(destination, { recursive: true })
		for (const file of files) fs.copyFileSync(path.join(repository, source, file), path.join(destination, file))
	}
}

async function removeDirWithRetries(dirPath, retries = 5, retryDelayMs = 200) {
	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			await fs.promises.rm(dirPath, { recursive: true, force: true })
			return
		} catch (error) {
			const isRetryable = error?.code === "ENOTEMPTY" || error?.code === "EBUSY" || error?.code === "EPERM"
			const isLastAttempt = attempt === retries

			if (!isRetryable || isLastAttempt) {
				throw error
			}

			await new Promise((resolve) => globalThis.setTimeout(resolve, retryDelayMs * (attempt + 1)))
		}
	}
}

async function cleanDistDir(distDir) {
	try {
		await removeDirWithRetries(distDir)
		return
	} catch (error) {
		const lockedLanceDbBinding = path.join(distDir, "lancedb.win32-x64-msvc.node")

		if (process.platform !== "win32" || error?.code !== "EPERM" || !fs.existsSync(lockedLanceDbBinding)) {
			throw error
		}

		console.warn(`[extension] Reusing locked LanceDB native binding: ${lockedLanceDbBinding}`)

		const entries = await fs.promises.readdir(distDir)
		await Promise.all(
			entries
				.filter((entry) => entry !== path.basename(lockedLanceDbBinding))
				.map((entry) => fs.promises.rm(path.join(distDir, entry), { recursive: true, force: true })),
		)
	}
}

async function copyLanceDbNativeBindings(distDir, nativeBindings) {
	if (nativeBindings.length === 0) {
		return
	}

	const fileHash = async (file) => {
		const hash = createHash("sha256")
		for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
		return hash.digest("hex")
	}

	fs.mkdirSync(distDir, { recursive: true })
	for (const nativeBinding of nativeBindings) {
		const target = path.join(distDir, path.basename(nativeBinding))
		try {
			fs.copyFileSync(nativeBinding, target)
		} catch (error) {
			if (
				process.platform === "win32" &&
				(error?.code === "EBUSY" || error?.code === "EPERM") &&
				fs.existsSync(target)
			) {
				// A running host can hold an older dependency at the same native filename.
				let identical
				try {
					identical = (await fileHash(nativeBinding)) === (await fileHash(target))
				} catch (verificationError) {
					throw new Error(
						"Cannot verify the locked LanceDB native binding. Close Alpha Extension Development Hosts and retry the build.",
						{ cause: verificationError },
					)
				}
				if (!identical) {
					throw new Error(
						"The locked LanceDB native binding does not match the installed dependency. Close Alpha Extension Development Hosts and retry the build.",
						{ cause: error },
					)
				}
				console.warn(`[copyLanceDbNativeBindings] Reusing locked native binding at ${target}`)
				continue
			}

			throw error
		}
		console.log(`[copyLanceDbNativeBindings] Copied ${nativeBinding} to ${target}`)
	}
}

async function main() {
	const name = "extension"
	const production = process.argv.includes("--production")
	const watch = process.argv.includes("--watch")
	const minify = production
	const sourcemap = true // Always generate source maps for error handling.

	/**
	 * @type {import('esbuild').BuildOptions}
	 */
	const buildOptions = {
		bundle: true,
		minify,
		sourcemap,
		logLevel: "silent",
		format: "cjs",
		sourcesContent: false,
		platform: "node",
	}

	const srcDir = __dirname
	const buildDir = __dirname
	const distDir = path.join(buildDir, "dist")
	const repositoryRoot = path.resolve(srcDir, "..")
	// A watch rebuild has no shared extension/worker settlement boundary, so it cannot emit this receipt.
	let provenanceSource = null
	if (!watch) {
		try {
			provenanceSource = await captureExtensionBuildSource(repositoryRoot)
		} catch {
			console.warn("[extension] Build provenance unavailable: source input capture is incomplete")
		}
	}
	const provenanceInputs = provenanceSource ? createExtensionBuildInputCapture(repositoryRoot) : null
	// Resolve before cleaning outputs. Externalization and copied runtime bindings must share one inventory.
	const lanceDbNative = resolveLanceDbNativeDependencies(undefined, process.env.ALPHA_VSIX_TARGET)

	if (fs.existsSync(distDir)) {
		console.log(`[${name}] Cleaning dist directory: ${distDir}`)
		await cleanDistDir(distDir)
	}

	/**
	 * @type {import('esbuild').Plugin[]}
	 */
	const plugins = [
		defaultPdfRuntimePlugin(undefined, provenanceInputs?.captureInput),
		...(provenanceInputs ? [provenanceInputs.plugin] : []),
		{
			name: "copyFiles",
			setup(build) {
				build.onEnd(() => {
					copyPaths(
						[
							["../README.md", "README.md"],
							["../CHANGELOG.md", "CHANGELOG.md"],
							["../LICENSE", "LICENSE"],
							["node_modules/vscode-material-icons/generated", "assets/vscode-material-icons"],
							["../webview-ui/audio", "webview-ui/audio"],
						],
						srcDir,
						buildDir,
					)
					copyThirdPartyNotices(srcDir, distDir)
				})
			},
		},
		{
			name: "copyWasms",
			setup(build) {
				build.onEnd(() => copyWasms(srcDir, distDir, Object.values(treeSitterGrammars)))
			},
		},
		{
			name: "copyLocales",
			setup(build) {
				build.onEnd(() => copyLocales(srcDir, distDir))
			},
		},
		{
			name: "copyLanceDbNativeBindings",
			setup(build) {
				build.onEnd(async (result) => {
					if (result.errors.length === 0) {
						await copyLanceDbNativeBindings(distDir, lanceDbNative.bindings)
						copyBundledRipgrepDependencies(distDir)
					}
				})
			},
		},
		{
			name: "esbuild-problem-matcher",
			setup(build) {
				build.onStart(() => console.log("[esbuild-problem-matcher#onStart]"))
				build.onEnd((result) => {
					result.errors.forEach(({ text, location }) => {
						console.error(`✘ [ERROR] ${text}`)
						if (location && location.file) {
							console.error(`    ${location.file}:${location.line}:${location.column}:`)
						}
					})

					console.log("[esbuild-problem-matcher#onEnd]")
				})
			},
		},
	]

	/**
	 * @type {import('esbuild').BuildOptions}
	 */
	const extensionConfig = {
		...buildOptions,
		metafile: !!provenanceInputs,
		plugins,
		entryPoints: ["extension.ts"],
		outfile: "dist/extension.js",
		// global-agent must be external because it dynamically patches Node.js http/https modules
		// which breaks when bundled. It needs access to the actual Node.js module instances.
		// undici must be bundled because our VSIX is packaged with `--no-dependencies`.
		external: ["vscode", "esbuild", "global-agent", ...lanceDbNative.packages],
	}

	/**
	 * @type {import('esbuild').BuildOptions}
	 */
	const workerConfig = {
		...buildOptions,
		metafile: !!provenanceInputs,
		plugins: provenanceInputs ? [provenanceInputs.plugin] : [],
		entryPoints: [
			"workers/countTokens.ts",
			"workers/sanitizeDocument.ts",
			"workers/validateImage.ts",
			"workers/searchCommandOutput.ts",
			"workers/formatPatchPreview.ts",
			"workers/modeShareYaml.ts",
		],
		outdir: "dist/workers",
	}

	const [extensionCtx, workerCtx] = await Promise.all([
		esbuild.context(extensionConfig),
		esbuild.context(workerConfig),
	])

	if (watch) {
		await Promise.all([extensionCtx.watch(), workerCtx.watch()])
		copyLocales(srcDir, distDir)
		setupLocaleWatcher(srcDir, distDir)
	} else {
		const results = await Promise.all([extensionCtx.rebuild(), workerCtx.rebuild()])
		await Promise.all([extensionCtx.dispose(), workerCtx.dispose()])
		if (provenanceSource && provenanceInputs) {
			try {
				await completeExtensionBuildProvenance({
					repositoryRoot,
					before: provenanceSource,
					compilerInputs: await provenanceInputs.finish(results),
					build: {
						nodeVersion: process.version,
						platform: process.platform,
						arch: process.arch,
						esbuildVersion: esbuild.version,
						production,
						vsixTarget: process.env.ALPHA_VSIX_TARGET ?? null,
					},
				})
			} catch {
				console.warn(
					"[extension] Build provenance unavailable: source, compiler inputs or artifact closure did not verify",
				)
			}
		}
	}
}

main().catch((e) => {
	console.error(e)
	process.exit(1)
})
