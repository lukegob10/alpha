// npx vitest core/ignore/__tests__/AlphaIgnoreController.spec.ts

import type { Mock } from "vitest"

import { AlphaIgnoreController, LOCK_TEXT_SYMBOL } from "../AlphaIgnoreController"
import * as vscode from "vscode"
import * as path from "path"
import * as fs from "fs/promises"
import * as fsSync from "fs"

// Mock dependencies
vi.mock("fs/promises")
vi.mock("fs")

// Mock vscode
vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = {
		event: vi.fn(),
		fire: vi.fn(),
	}

	return {
		workspace: {
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
		},
		RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
			return {
				base,
				pattern,
			}
		}),
		EventEmitter: vi.fn().mockImplementation(function () {
			return mockEventEmitter
		}),
		Disposable: {
			from: vi.fn(),
		},
	}
})

describe("AlphaIgnoreController", () => {
	const TEST_CWD = "/test/path"
	const malformedPolicy = Buffer.concat([Buffer.from("hidden-notes.md"), Buffer.from([0xff])])
	let controller: AlphaIgnoreController
	let mockLstat: Mock<typeof fs.lstat>
	let mockReadFile: Mock<typeof fs.readFile>
	let mockWatcher: any

	beforeEach(() => {
		// Reset mocks
		vi.clearAllMocks()

		// Setup mock file watcher
		mockWatcher = {
			onDidCreate: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidDelete: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			dispose: vi.fn(),
		}

		// @ts-expect-error - Mocking
		vscode.workspace.createFileSystemWatcher.mockReturnValue(mockWatcher)

		// Setup fs mocks
		vi.mocked(fs.access).mockReset().mockResolvedValue(undefined)
		mockLstat = fs.lstat as Mock<typeof fs.lstat>
		mockLstat.mockResolvedValue(Object.create(fsSync.Stats.prototype) as fsSync.Stats)
		mockReadFile = fs.readFile as Mock<typeof fs.readFile>

		// Setup fsSync mocks with default behavior (return path as-is, like regular files)
		const mockRealpathSync = vi.mocked(fsSync.realpathSync)
		mockRealpathSync.mockImplementation((filePath) => filePath.toString())

		// Create controller
		controller = new AlphaIgnoreController(TEST_CWD)
	})

	describe("initialization", () => {
		/**
		 * Tests the controller initialization when .alphaignore exists
		 */
		it("should load .alphaignore patterns on initialization when file exists", async () => {
			// Setup mocks to simulate existing .alphaignore file
			const content = "node_modules\n.git\nsecrets.json\nnotes-\uFFFD.md"
			mockReadFile.mockResolvedValue(Buffer.from(content))

			// Initialize controller
			await controller.initialize()

			// Verify file was checked and read
			expect(mockLstat).toHaveBeenCalledWith(path.join(TEST_CWD, ".alphaignore"))
			expect(mockReadFile).toHaveBeenCalledWith(path.join(TEST_CWD, ".alphaignore"))

			// Verify content was stored
			expect(controller.alphaIgnoreContent).toBe(content)

			// Test that ignore patterns were applied
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess("src/app.ts")).toBe(true)
			expect(controller.validateAccess(".git/config")).toBe(false)
			expect(controller.validateAccess("secrets.json")).toBe(false)
			expect(controller.validateAccess("notes-\uFFFD.md")).toBe(false)
		})

		/**
		 * Tests the controller behavior when .alphaignore doesn't exist
		 */
		it("should allow all access when .alphaignore doesn't exist", async () => {
			// Setup mocks to simulate missing .alphaignore file
			mockLstat.mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" }))

			// Initialize controller
			await controller.initialize()

			// Verify no content was stored
			expect(controller.alphaIgnoreContent).toBeUndefined()

			// All files should be accessible
			expect(controller.validateAccess("node_modules/package.json")).toBe(true)
			expect(controller.validateAccess("secrets.json")).toBe(true)
		})

		/**
		 * Tests the file watcher setup
		 */
		it("should set up file watcher for .alphaignore changes", async () => {
			// Check that watcher was created with correct pattern
			expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith(
				expect.objectContaining({
					base: TEST_CWD,
					pattern: ".alphaignore",
				}),
			)

			// Verify event handlers were registered
			expect(mockWatcher.onDidCreate).toHaveBeenCalled()
			expect(mockWatcher.onDidChange).toHaveBeenCalled()
			expect(mockWatcher.onDidDelete).toHaveBeenCalled()
		})

		/**
		 * Tests error handling during initialization
		 */
		it("fails initialization when the first read cannot establish a policy", async () => {
			// Setup mocks to simulate error
			mockReadFile.mockRejectedValue(new Error("Test file read error"))

			// Spy on console.error
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			await expect(controller.initialize()).rejects.toThrow("Unable to load .alphaignore policy")
			expect(controller.validateAccess("src/app.ts")).toBe(false)

			// Verify error was logged
			expect(consoleSpy).toHaveBeenCalledWith("Unexpected error loading .alphaignore:", expect.any(Error))

			// Cleanup
			consoleSpy.mockRestore()
		})

		it("fails initialization when the policy contains malformed UTF-8", async () => {
			mockReadFile.mockResolvedValueOnce(malformedPolicy)
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await expect(controller.initialize()).rejects.toThrow("Unable to load .alphaignore policy")
				expect(controller.validateAccess("hidden-notes.md")).toBe(false)
				expect(controller.alphaIgnoreContent).toBeUndefined()
			} finally {
				consoleSpy.mockRestore()
			}
		})

		it("defers readiness to a watcher reload that supersedes the initial read", async () => {
			let finishReload!: (content: Buffer) => void
			const reloadGate = new Promise<Buffer>((resolve) => (finishReload = resolve))
			mockReadFile.mockResolvedValueOnce(Buffer.alloc(0)).mockReturnValueOnce(reloadGate)
			const ready = vi.fn()
			const initializing = controller.initialize().then(ready)
			const reload = mockWatcher.onDidChange.mock.calls[0][0]()
			try {
				await vi.waitFor(() => expect(mockReadFile).toHaveBeenCalledTimes(2))
				expect(ready).not.toHaveBeenCalled()
				expect(controller.validateAccess("private-notes.md")).toBe(false)
			} finally {
				finishReload(Buffer.from("private-notes.md"))
				await Promise.all([initializing, reload])
			}
			expect(controller.validateAccess("private-notes.md")).toBe(false)
			expect(controller.validateAccess("public-notes.md")).toBe(true)
		})

		it("keeps the last known-good policy while a reload is pending or fails", async () => {
			mockReadFile.mockResolvedValueOnce(Buffer.from("secrets/**"))
			await controller.initialize()

			let rejectReload!: (error: Error) => void
			mockReadFile.mockImplementationOnce(
				() =>
					new Promise((_, reject) => {
						rejectReload = reject
					}) as ReturnType<typeof fs.readFile>,
			)
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			const reload = controller.initialize()
			await vi.waitFor(() => expect(mockReadFile).toHaveBeenCalledTimes(2))

			expect(controller.validateAccess("secrets/key.json")).toBe(false)
			rejectReload(new Error("transient read failure"))
			await reload
			expect(controller.validateAccess("secrets/key.json")).toBe(false)
			expect(controller.alphaIgnoreContent).toBe("secrets/**")
			consoleSpy.mockRestore()
		})

		it.each(["EACCES", "EIO"])(
			"retains known restrictions when the policy entry cannot be checked: %s",
			async (code) => {
				mockReadFile.mockResolvedValue(Buffer.from("secrets/**"))
				await controller.initialize()
				mockReadFile.mockClear()
				const error = Object.assign(new Error("Cannot inspect policy"), { code })
				vi.mocked(fs.access).mockRejectedValueOnce(error)
				mockLstat.mockRejectedValueOnce(error)
				const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
				try {
					await controller.initialize()
					expect(controller.validateAccess("secrets/key.json")).toBe(false)
					expect(controller.alphaIgnoreContent).toBe("secrets/**")
					expect(mockReadFile).not.toHaveBeenCalled()
				} finally {
					consoleSpy.mockRestore()
				}
			},
		)

		it("retains known restrictions when an existing policy link has a missing target", async () => {
			mockReadFile.mockResolvedValue(Buffer.from("secrets/**"))
			await controller.initialize()
			const error = Object.assign(new Error("Missing link target"), { code: "ENOENT" })
			vi.mocked(fs.access).mockRejectedValueOnce(error)
			mockReadFile.mockRejectedValueOnce(error)
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await controller.initialize()
				expect(controller.validateAccess("secrets/key.json")).toBe(false)
				expect(controller.alphaIgnoreContent).toBe("secrets/**")
			} finally {
				consoleSpy.mockRestore()
			}
		})

		it("does not let an older overlapping reload replace newer rules", async () => {
			let resolveOlder!: (content: Buffer) => void
			let resolveNewer!: (content: Buffer) => void
			mockReadFile
				.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							resolveOlder = resolve
						}) as ReturnType<typeof fs.readFile>,
				)
				.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							resolveNewer = resolve
						}) as ReturnType<typeof fs.readFile>,
				)

			const olderReload = controller.initialize()
			await vi.waitFor(() => expect(mockReadFile).toHaveBeenCalledTimes(1))
			const newerReload = controller.initialize()
			await vi.waitFor(() => expect(mockReadFile).toHaveBeenCalledTimes(2))

			resolveNewer(Buffer.from("new-policy/**"))
			await newerReload
			resolveOlder(Buffer.from("old-policy/**"))
			await olderReload

			expect(controller.alphaIgnoreContent).toBe("new-policy/**")
			expect(controller.validateAccess("new-policy/key.json")).toBe(false)
			expect(controller.validateAccess("old-policy/key.json")).toBe(true)
		})

		it("treats an existing empty .alphaignore as an active policy file", async () => {
			mockReadFile.mockResolvedValue(Buffer.alloc(0))
			await controller.initialize()

			expect(controller.validateAccess(".alphaignore")).toBe(false)
			expect(controller.getInstructions()).toContain(".alphaignore")
		})
	})

	it("filters a no-follow search inventory without synchronous filesystem access", async () => {
		expect(controller.validateDiscoveredPath("src/index.ts")).toBe(false)
		mockReadFile.mockResolvedValue(Buffer.from("private/\n*.log"))
		await controller.initialize()
		expect(controller.validateDiscoveredPath("src/index.ts")).toBe(true)
		expect(controller.validateDiscoveredPath(".alphaignore")).toBe(false)
		expect(controller.validateDiscoveredPath("private", true)).toBe(false)
		expect(controller.validateDiscoveredPath("private/credentials")).toBe(false)
		expect(controller.validateDiscoveredPath("src/trace.log")).toBe(false)
		expect(controller.validateDiscoveredPath("../outside.ts")).toBe(false)
		expect(fsSync.realpathSync).not.toHaveBeenCalled()
	})

	describe("validateAccess", () => {
		beforeEach(async () => {
			// Setup .alphaignore content
			mockReadFile.mockResolvedValue(Buffer.from("node_modules\n.git\nsecrets/**\n*.log"))
			await controller.initialize()
		})

		/**
		 * Tests basic path validation
		 */
		it("should correctly validate file access based on ignore patterns", () => {
			// Test different path patterns
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess("node_modules")).toBe(false)
			expect(controller.validateAccess("src/node_modules/file.js")).toBe(false)
			expect(controller.validateAccess(".git/HEAD")).toBe(false)
			expect(controller.validateAccess("secrets/api-keys.json")).toBe(false)
			expect(controller.validateAccess("logs/app.log")).toBe(false)

			// These should be allowed
			expect(controller.validateAccess("src/app.ts")).toBe(true)
			expect(controller.validateAccess("package.json")).toBe(true)
			expect(controller.validateAccess("secret-file.json")).toBe(true)
		})

		/**
		 * Tests handling of absolute paths
		 */
		it("should handle absolute paths correctly", () => {
			// Test with absolute paths
			const absolutePath = path.join(TEST_CWD, "node_modules/package.json")
			expect(controller.validateAccess(absolutePath)).toBe(false)

			const allowedAbsolutePath = path.join(TEST_CWD, "src/app.ts")
			expect(controller.validateAccess(allowedAbsolutePath)).toBe(true)
		})

		/**
		 * Tests handling of paths outside cwd
		 */
		it("should allow access to paths outside cwd", () => {
			// Path traversal outside cwd
			expect(controller.validateAccess("../outside-project/file.txt")).toBe(true)

			// Completely different path
			expect(controller.validateAccess("/etc/hosts")).toBe(true)
		})

		/**
		 * Tests the default behavior when no .alphaignore exists
		 */
		it("should allow all access when no .alphaignore content", async () => {
			// Create a new controller with no .alphaignore
			mockLstat.mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" }))
			const emptyController = new AlphaIgnoreController(TEST_CWD)
			await emptyController.initialize()

			// All paths should be allowed
			expect(emptyController.validateAccess("node_modules/package.json")).toBe(true)
			expect(emptyController.validateAccess("secrets/api-keys.json")).toBe(true)
			expect(emptyController.validateAccess(".git/HEAD")).toBe(true)
		})

		/**
		 * Tests symlink resolution
		 */
		it("should block symlinks pointing to ignored files", () => {
			// Mock fsSync.realpathSync to simulate symlink resolution
			const mockRealpathSync = vi.mocked(fsSync.realpathSync)
			mockRealpathSync.mockImplementation((filePath) => {
				// Simulate "config.json" being a symlink to "node_modules/package.json"
				if (filePath.toString().endsWith("config.json")) {
					return path.join(TEST_CWD, "node_modules/package.json")
				}
				return filePath.toString()
			})

			// Direct access to ignored file should be blocked
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)

			// Symlink to ignored file should also be blocked
			expect(controller.validateAccess("config.json")).toBe(false)
		})

		it("checks both the requested alias and the canonical target", () => {
			const mockRealpathSync = vi.mocked(fsSync.realpathSync)
			mockRealpathSync.mockImplementation((filePath) => {
				if (filePath.toString().endsWith(path.join("secrets", "alias.json"))) {
					return path.join(TEST_CWD, "src/public.json")
				}
				return filePath.toString()
			})

			expect(controller.validateAccess("secrets/alias.json")).toBe(false)
		})

		it("resolves the nearest existing symlink ancestor for new files", () => {
			const mockRealpathSync = vi.mocked(fsSync.realpathSync)
			mockRealpathSync.mockImplementation((filePath) => {
				const candidate = filePath.toString()
				if (candidate.endsWith(path.join("secret-alias", "new.json"))) throw new Error("ENOENT")
				if (candidate.endsWith("secret-alias")) return path.join(TEST_CWD, "secrets")
				return candidate
			})

			expect(controller.validateAccess("secret-alias/new.json")).toBe(false)
		})
	})

	describe("validateCommand", () => {
		beforeEach(async () => {
			// Setup .alphaignore content
			mockReadFile.mockResolvedValue(Buffer.from("node_modules\n.git\nsecrets/**\n*.log"))
			await controller.initialize()
		})

		/**
		 * Tests validation of file reading commands
		 */
		it("should block file reading commands accessing ignored files", () => {
			// Cat command accessing ignored file
			expect(controller.validateCommand("cat node_modules/package.json")).toBe("node_modules/package.json")

			// Grep command accessing ignored file
			expect(controller.validateCommand("grep pattern .git/config")).toBe(".git/config")

			// Commands accessing allowed files should return undefined
			expect(controller.validateCommand("cat src/app.ts")).toBeUndefined()
			expect(controller.validateCommand("less README.md")).toBeUndefined()
		})

		it.each(["secrets", path.resolve(TEST_CWD, "secrets")])(
			"blocks relative reads from the command working directory %s",
			(workingDirectory) => {
				expect(controller.validateCommand("cat keys.json", workingDirectory)).toBe("keys.json")
				expect(controller.validateCommand("Get-Content -LiteralPath keys.json", workingDirectory)).toBe(
					"keys.json",
				)
			},
		)

		it("resolves quoted, substituted, and named operands from the command working directory", () => {
			expect(controller.validateCommand('cat "api keys.json"', "secrets")).toBe("api keys.json")
			expect(controller.validateCommand('echo "$(cat keys.json)"', "secrets")).toBe("keys.json")
			expect(controller.validateCommand("Get-Content -Path:keys.json", "secrets")).toBe("keys.json")
		})

		it("retains traversal and absolute-path handling from a command subdirectory", () => {
			const ignoredPath = path.resolve(TEST_CWD, "secrets/keys.json")
			expect(controller.validateCommand("cat ../secrets/keys.json", "src")).toBe("../secrets/keys.json")
			expect(controller.validateCommand(`cat "${ignoredPath}"`, "src")).toBe(ignoredPath)
			expect(controller.validateCommand("cat ../README.md", "src")).toBeUndefined()
			expect(controller.validateCommand("cat app.ts", "src")).toBeUndefined()
		})

		it("checks a command working directory alias against its ignored canonical target", () => {
			vi.mocked(fsSync.realpathSync).mockImplementation((filePath) => {
				const candidate = filePath.toString()
				if (candidate.endsWith(path.join("secret-alias", "keys.json"))) {
					return path.resolve(TEST_CWD, "secrets/keys.json")
				}
				return candidate
			})

			expect(controller.validateCommand("cat keys.json", "secret-alias")).toBe("keys.json")
		})

		/**
		 * Tests commands with various arguments and flags
		 */
		it("should handle command arguments and flags correctly", () => {
			// Command with flags
			expect(controller.validateCommand("cat -n node_modules/package.json")).toBe("node_modules/package.json")

			// Command with multiple files (only first ignored file is returned)
			expect(controller.validateCommand("grep pattern src/app.ts node_modules/index.js")).toBe(
				"node_modules/index.js",
			)

			// Command with PowerShell parameter style
			expect(controller.validateCommand("Get-Content -Path secrets/api-keys.json")).toBe("secrets/api-keys.json")

			// Arguments with colons are skipped due to the implementation
			// Adjust test to match actual implementation which skips arguments with colons
			expect(controller.validateCommand("Select-String -Path secrets/api-keys.json -Pattern key")).toBe(
				"secrets/api-keys.json",
			)
		})

		it("blocks quoted, chained, substituted, absolute, and colon-containing ignored paths", () => {
			const absoluteIgnoredPath = path.join(TEST_CWD, "secrets/api-keys.json")

			expect(controller.validateCommand('cat "secrets/api keys.json"')).toBe("secrets/api keys.json")
			expect(controller.validateCommand("echo allowed; cat secrets/api-keys.json")).toBe("secrets/api-keys.json")
			expect(controller.validateCommand('echo "$(cat secrets/api-keys.json)"')).toBe("secrets/api-keys.json")
			expect(controller.validateCommand(`cat "${absoluteIgnoredPath}"`)).toBe(absoluteIgnoredPath)
			expect(controller.validateCommand("cat secrets/key:copy")).toBe("secrets/key:copy")
			expect(controller.validateCommand("Get-Content -Path:secrets/api-keys.json")).toBe("secrets/api-keys.json")
		})

		it("blocks ignored reads inside process substitution and fails closed when malformed", () => {
			expect(controller.validateCommand("cat <(cat secrets/api-keys.json)")).toBe("secrets/api-keys.json")
			expect(controller.validateCommand("cat >(Get-Content secrets/api-keys.json)")).toBe("secrets/api-keys.json")
			expect(controller.validateCommand('cat <(echo "$(cat secrets/api-keys.json)")')).toBe(
				"secrets/api-keys.json",
			)
			expect(controller.validateCommand("cat <(cat secrets/api-keys.json")).toBe("secrets/api-keys.json")
			expect(controller.validateCommand("cat <(")).toBe("malformed shell substitution")
		})

		it("treats quoted process-substitution syntax as a literal path", () => {
			expect(controller.validateCommand('cat "<(cat secrets/api-keys.json)"')).toBeUndefined()
		})

		/**
		 * Tests validation of non-file-reading commands
		 */
		it("should allow non-file-reading commands", () => {
			// Commands that don't access files directly
			expect(controller.validateCommand("ls -la")).toBeUndefined()
			expect(controller.validateCommand("echo 'Hello'")).toBeUndefined()
			expect(controller.validateCommand("cd node_modules")).toBeUndefined()
			expect(controller.validateCommand("npm install")).toBeUndefined()
		})

		/**
		 * Tests behavior when no .alphaignore exists
		 */
		it("should allow all commands when no .alphaignore exists", async () => {
			// Create a new controller with no .alphaignore
			mockLstat.mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" }))
			const emptyController = new AlphaIgnoreController(TEST_CWD)
			await emptyController.initialize()

			// All commands should be allowed
			expect(emptyController.validateCommand("cat node_modules/package.json")).toBeUndefined()
			expect(emptyController.validateCommand("grep pattern .git/config")).toBeUndefined()
		})
	})

	describe("filterPaths", () => {
		beforeEach(async () => {
			// Setup .alphaignore content
			mockReadFile.mockResolvedValue(Buffer.from("node_modules\n.git\nsecrets/**\n*.log"))
			await controller.initialize()
		})

		/**
		 * Tests filtering an array of paths
		 */
		it("should filter out ignored paths from an array", () => {
			const paths = [
				"src/app.ts",
				"node_modules/package.json",
				"README.md",
				".git/HEAD",
				"secrets/keys.json",
				"build/app.js",
				"logs/error.log",
			]

			const filtered = controller.filterPaths(paths)

			// Expected filtered result
			expect(filtered).toEqual(["src/app.ts", "README.md", "build/app.js"])

			// Length should be reduced
			expect(filtered.length).toBe(3)
		})

		/**
		 * Tests error handling in filterPaths
		 */
		it("should handle errors in filterPaths and fail closed", () => {
			// Mock validateAccess to throw an error
			vi.spyOn(controller, "validateAccess").mockImplementation(() => {
				throw new Error("Test error")
			})

			// Spy on console.error
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// Should return empty array on error (fail closed)
			const result = controller.filterPaths(["file1.txt", "file2.txt"])
			expect(result).toEqual([])

			// Verify error was logged
			expect(consoleSpy).toHaveBeenCalledWith("Error filtering paths:", expect.any(Error))

			// Cleanup
			consoleSpy.mockRestore()
		})

		/**
		 * Tests empty array handling
		 */
		it("should handle empty arrays", () => {
			const result = controller.filterPaths([])
			expect(result).toEqual([])
		})
	})

	describe("getInstructions", () => {
		/**
		 * Tests instructions generation with .alphaignore
		 */
		it("should generate formatted instructions when .alphaignore exists", async () => {
			// Setup .alphaignore content
			mockReadFile.mockResolvedValue(Buffer.from("node_modules\n.git\nsecrets/**"))
			await controller.initialize()

			const instructions = controller.getInstructions()

			// Verify instruction format
			expect(instructions).toContain("# .alphaignore")
			expect(instructions).toContain(LOCK_TEXT_SYMBOL)
			expect(instructions).toContain("node_modules")
			expect(instructions).toContain(".git")
			expect(instructions).toContain("secrets/**")
		})

		/**
		 * Tests behavior when no .alphaignore exists
		 */
		it("should return undefined when no .alphaignore exists", async () => {
			// Setup no .alphaignore
			mockLstat.mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" }))
			await controller.initialize()

			const instructions = controller.getInstructions()
			expect(instructions).toBeUndefined()
		})
	})

	describe("dispose", () => {
		/**
		 * Tests proper cleanup of resources
		 */
		it("should dispose all registered disposables", () => {
			// Create spy for dispose methods
			const disposeSpy = vi.fn()

			// Manually add disposables to test
			controller["disposables"] = [{ dispose: disposeSpy }, { dispose: disposeSpy }, { dispose: disposeSpy }]

			// Call dispose
			controller.dispose()

			// Verify all disposables were disposed
			expect(disposeSpy).toHaveBeenCalledTimes(3)

			// Verify disposables array was cleared
			expect(controller["disposables"]).toEqual([])
		})
	})

	describe("file watcher", () => {
		it("preserves the last policy when a change contains malformed UTF-8", async () => {
			mockReadFile.mockResolvedValueOnce(Buffer.from("hidden-notes.md"))
			await controller.initialize()
			mockReadFile.mockResolvedValueOnce(malformedPolicy)
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				const reload = mockWatcher.onDidChange.mock.calls[0][0]
				await reload()
				expect(controller.validateAccess("hidden-notes.md")).toBe(false)
				expect(controller.validateAccess("visible-notes.md")).toBe(true)
				expect(controller.alphaIgnoreContent).toBe("hidden-notes.md")
			} finally {
				consoleSpy.mockRestore()
			}
		})

		it.each(["onDidChange", "onDidCreate", "onDidDelete"] as const)(
			"retains known restrictions and settles a failed %s reload",
			async (event) => {
				mockReadFile.mockResolvedValue(Buffer.from("secrets/**"))
				await controller.initialize()
				const error = Object.assign(new Error("Cannot inspect policy"), { code: "EIO" })
				vi.mocked(fs.access).mockRejectedValueOnce(error)
				mockLstat.mockRejectedValueOnce(error)
				const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
				try {
					const reload = mockWatcher[event].mock.calls[0][0]
					await expect(reload()).resolves.toBeUndefined()
					expect(controller.alphaIgnoreContent).toBe("secrets/**")
					expect(controller.validateAccess("secrets/key.json")).toBe(false)
				} finally {
					consoleSpy.mockRestore()
				}
			},
		)

		/**
		 * Tests behavior when .alphaignore is created
		 */
		it("should reload .alphaignore when file is created", async () => {
			// Setup initial state without .alphaignore
			mockLstat.mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" }))
			await controller.initialize()

			// Verify initial state
			expect(controller.alphaIgnoreContent).toBeUndefined()
			expect(controller.validateAccess("node_modules/package.json")).toBe(true)

			// Setup for the test
			mockLstat.mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" }))

			// Create and initialize controller with no .alphaignore
			controller = new AlphaIgnoreController(TEST_CWD)
			await controller.initialize()

			// Initial state check
			expect(controller.alphaIgnoreContent).toBeUndefined()

			// Now simulate file creation
			mockLstat.mockResolvedValue(Object.create(fsSync.Stats.prototype) as fsSync.Stats)
			mockReadFile.mockResolvedValue(Buffer.from("node_modules"))

			// Force reload of .alphaignore content manually
			await controller.initialize()

			// Now verify content was updated
			expect(controller.alphaIgnoreContent).toBe("node_modules")

			// Verify access validation changed
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
		})

		/**
		 * Tests behavior when .alphaignore is changed
		 */
		it("should reload .alphaignore when file is changed", async () => {
			// Setup initial state with .alphaignore
			mockReadFile.mockResolvedValue(Buffer.from("node_modules"))
			await controller.initialize()

			// Verify initial state
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess(".git/config")).toBe(true)

			// Simulate file change
			mockReadFile.mockResolvedValue(Buffer.from("node_modules\n.git"))

			// Instead of relying on the onChange handler, manually reload
			// This is because the mock watcher doesn't actually trigger the reload in tests
			await controller.initialize()

			// Verify content was updated
			expect(controller.alphaIgnoreContent).toBe("node_modules\n.git")

			// Verify access validation changed
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess(".git/config")).toBe(false)
		})

		/**
		 * Tests behavior when .alphaignore is deleted
		 */
		it("should reset when .alphaignore is deleted", async () => {
			// Setup initial state with .alphaignore
			mockReadFile.mockResolvedValue(Buffer.from("node_modules"))
			await controller.initialize()

			// Verify initial state
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)

			// Simulate file deletion
			mockLstat.mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" }))

			// Find and trigger the onDelete handler
			const onDeleteHandler = mockWatcher.onDidDelete.mock.calls[0][0]
			await onDeleteHandler()

			// Verify content was reset
			expect(controller.alphaIgnoreContent).toBeUndefined()

			// Verify access validation changed
			expect(controller.validateAccess("node_modules/package.json")).toBe(true)
		})
	})
})
