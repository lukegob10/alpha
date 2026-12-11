// npx vitest utils/__tests__/path.spec.ts

import os from "os"
import * as path from "path"

import { arePathsEqual, getReadablePath, getWorkspacePath, getWorkspacePathForContext } from "../path"

type MockUri = { scheme: string; fsPath: string }
type MockWorkspaceFolder = { uri: MockUri; name: string; index: number }

const vscodeMocks = vi.hoisted(() => {
	vi.resetModules()
	return {
		window: { activeTextEditor: undefined as { document: { uri: MockUri } } | undefined },
		workspace: {
			workspaceFolders: undefined as MockWorkspaceFolder[] | undefined,
			getWorkspaceFolder: vi.fn<(uri: MockUri) => MockWorkspaceFolder | undefined>(),
		},
		Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
	}
})

vi.mock("vscode", () => vscodeMocks)
describe("Path Utilities", () => {
	const originalPlatform = process.platform
	// Helper to mock VS Code configuration

	afterEach(() => {
		Object.defineProperty(process, "platform", {
			value: originalPlatform,
		})
	})

	describe("String.prototype.toPosix", () => {
		it("should convert backslashes to forward slashes", () => {
			const windowsPath = "C:\\Users\\test\\file.txt"
			expect(windowsPath.toPosix()).toBe("C:/Users/test/file.txt")
		})

		it("should not modify paths with forward slashes", () => {
			const unixPath = "/home/user/file.txt"
			expect(unixPath.toPosix()).toBe("/home/user/file.txt")
		})

		it("should preserve extended-length Windows paths", () => {
			const extendedPath = "\\\\?\\C:\\Very\\Long\\Path"
			expect(extendedPath.toPosix()).toBe("\\\\?\\C:\\Very\\Long\\Path")
		})
	})
	describe("getWorkspacePath", () => {
		const first = { uri: { scheme: "file", fsPath: "/projects/first" }, name: "first", index: 0 }
		const second = { uri: { scheme: "file", fsPath: "/projects/second" }, name: "second", index: 1 }
		const virtual = { uri: { scheme: "example-fs", fsPath: "/projects/virtual" }, name: "virtual", index: 0 }

		beforeEach(() => {
			vscodeMocks.window.activeTextEditor = undefined
			vscodeMocks.workspace.workspaceFolders = undefined
			vscodeMocks.workspace.getWorkspaceFolder.mockReset()
		})

		it("uses the active editor's file-backed folder in a multi-root window", () => {
			const uri = { scheme: "file", fsPath: "/projects/second/index.ts" }
			vscodeMocks.window.activeTextEditor = { document: { uri } }
			vscodeMocks.workspace.workspaceFolders = [first, second]
			vscodeMocks.workspace.getWorkspaceFolder.mockReturnValue(second)

			expect(getWorkspacePath("/fallback")).toBe(second.uri.fsPath)
			expect(vscodeMocks.workspace.getWorkspaceFolder).toHaveBeenCalledWith(uri)
		})

		it("uses the first file-backed folder when the active editor belongs to a virtual folder", () => {
			vscodeMocks.window.activeTextEditor = { document: { uri: virtual.uri } }
			vscodeMocks.workspace.workspaceFolders = [virtual, first, second]
			vscodeMocks.workspace.getWorkspaceFolder.mockReturnValue(virtual)

			expect(getWorkspacePath()).toBe(first.uri.fsPath)
		})

		it("does not return a virtual URI's fsPath as a native workspace path", () => {
			vscodeMocks.workspace.workspaceFolders = [virtual]

			expect(getWorkspacePath()).toBe("")
		})

		it("preserves the caller's fallback in a folderless window", () => {
			expect(getWorkspacePath()).toBe("")
			expect(getWorkspacePath("/fallback")).toBe("/fallback")
		})

		it("resolves a file context against its workspace folder instead of the active editor", () => {
			const uri = { scheme: "file", fsPath: "/projects/second/index.ts" }
			vscodeMocks.window.activeTextEditor = { document: { uri: first.uri } }
			vscodeMocks.workspace.workspaceFolders = [first, second]
			vscodeMocks.workspace.getWorkspaceFolder.mockReturnValue(second)

			expect(getWorkspacePathForContext(uri.fsPath)).toBe(second.uri.fsPath)
			expect(vscodeMocks.workspace.getWorkspaceFolder).toHaveBeenCalledWith(uri)
		})
	})
	describe("arePathsEqual", () => {
		describe("on Windows", () => {
			beforeEach(() => {
				Object.defineProperty(process, "platform", {
					value: "win32",
				})
			})

			it("should compare paths case-insensitively", () => {
				expect(arePathsEqual("C:\\Users\\Test", "c:\\users\\test")).toBe(true)
			})

			it("should handle different path separators", () => {
				// Convert both paths to use forward slashes after normalization
				const path1 = path.normalize("C:\\Users\\Test").replace(/\\/g, "/")
				const path2 = path.normalize("C:/Users/Test").replace(/\\/g, "/")
				expect(arePathsEqual(path1, path2)).toBe(true)
			})

			it("should normalize paths with ../", () => {
				// Convert both paths to use forward slashes after normalization
				const path1 = path.normalize("C:\\Users\\Test\\..\\Test").replace(/\\/g, "/")
				const path2 = path.normalize("C:\\Users\\Test").replace(/\\/g, "/")
				expect(arePathsEqual(path1, path2)).toBe(true)
			})
		})

		describe("on POSIX", () => {
			beforeEach(() => {
				Object.defineProperty(process, "platform", {
					value: "darwin",
				})
			})

			it("should compare paths case-sensitively", () => {
				expect(arePathsEqual("/Users/Test", "/Users/test")).toBe(false)
			})

			it("should normalize paths", () => {
				expect(arePathsEqual("/Users/./Test", "/Users/Test")).toBe(true)
			})

			it("should handle trailing slashes", () => {
				expect(arePathsEqual("/Users/Test/", "/Users/Test")).toBe(true)
			})
		})

		describe("edge cases", () => {
			it("should handle undefined paths", () => {
				expect(arePathsEqual(undefined, undefined)).toBe(true)
				expect(arePathsEqual("/test", undefined)).toBe(false)
				expect(arePathsEqual(undefined, "/test")).toBe(false)
			})

			it("should handle root paths with trailing slashes", () => {
				expect(arePathsEqual("/", "/")).toBe(true)
				expect(arePathsEqual("C:\\", "C:\\")).toBe(true)
			})
		})
	})

	describe("getReadablePath", () => {
		const homeDir = os.homedir()
		const desktop = path.join(homeDir, "Desktop")
		const cwd = process.platform === "win32" ? "C:\\Users\\test\\project" : "/Users/test/project"

		it("should return basename when path equals cwd", () => {
			expect(getReadablePath(cwd, cwd)).toBe("project")
		})

		it("should return relative path when inside cwd", () => {
			const filePath =
				process.platform === "win32"
					? "C:\\Users\\test\\project\\src\\file.txt"
					: "/Users/test/project/src/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe("src/file.txt")
		})

		it("should return absolute path when outside cwd", () => {
			const filePath =
				process.platform === "win32" ? "C:\\Users\\test\\other\\file.txt" : "/Users/test/other/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe(filePath.toPosix())
		})

		it("should handle Desktop as cwd", () => {
			const filePath = path.join(desktop, "file.txt")
			expect(getReadablePath(desktop, filePath)).toBe(filePath.toPosix())
		})

		it("should return empty string when relative path is undefined", () => {
			expect(getReadablePath(cwd)).toBe("")
		})

		it("should return cwd basename when relative path is empty string", () => {
			// Empty string resolves to cwd, which returns basename
			expect(getReadablePath(cwd, "")).toBe("project")
		})

		it("should handle parent directory traversal", () => {
			const filePath =
				process.platform === "win32" ? "C:\\Users\\test\\other\\file.txt" : "/Users/test/other/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe(filePath.toPosix())
		})

		it("should normalize paths with redundant segments", () => {
			const filePath =
				process.platform === "win32"
					? "C:\\Users\\test\\project\\src\\file.txt"
					: "/Users/test/project/./src/../src/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe("src/file.txt")
		})
	})
})
