import os from "os"

// Mock the modules - must be hoisted before imports
vi.mock("os-name", () => ({
	default: vi.fn(),
}))

vi.mock("../../../../utils/shell", () => ({
	getShell: vi.fn(() => "/bin/bash"),
	getDefaultWindowsCommandShell: vi.fn(() => undefined),
}))

import { getSystemInfoSection } from "../system-info"
import osName from "os-name"

const mockOsName = osName as unknown as import("vitest").Mock

describe("getSystemInfoSection", () => {
	const mockCwd = "/test/workspace"
	const mockHomeDir = "/home/user"

	beforeEach(() => {
		vi.spyOn(os, "homedir").mockReturnValue(mockHomeDir)
		vi.spyOn(os, "platform").mockReturnValue("linux" as any)
		vi.spyOn(os, "release").mockReturnValue("5.15.0")
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("should return system info with os-name when available", () => {
		mockOsName.mockReturnValue("Ubuntu 22.04")

		const result = getSystemInfoSection(mockCwd)

		expect(result).toContain("Operating System: Ubuntu 22.04")
		expect(result).toContain("Default Shell: /bin/bash")
		expect(result).toContain(`Home Directory: ${mockHomeDir}`)
		expect(result).toContain(`Current Workspace Directory: ${mockCwd}`)
		expect(result).toContain(`current workspace directory ('${mockCwd}')`)
		expect(result).not.toContain("wsl.exe")
	})

	it("should fallback to platform and release when os-name throws error", () => {
		mockOsName.mockImplementation(() => {
			throw new Error("Command failed with ENOENT: powershell")
		})

		const result = getSystemInfoSection(mockCwd)

		expect(result).toContain("Operating System: linux 5.15.0")
		expect(result).toContain("Default Shell: /bin/bash")
		expect(result).toContain(`Home Directory: ${mockHomeDir}`)
		expect(result).toContain(`Current Workspace Directory: ${mockCwd}`)
	})

	it("uses native Windows metadata without invoking the synchronous OS caption probe", () => {
		mockOsName.mockImplementation(() => {
			throw new Error("Command failed with ENOENT: powershell")
		})
		vi.spyOn(os, "platform").mockReturnValue("win32" as any)
		vi.spyOn(os, "release").mockReturnValue("10.0.19043")

		const result = getSystemInfoSection(mockCwd)

		expect(result).toContain("Operating System: Windows (kernel 10.0.19043)")
		getSystemInfoSection(mockCwd)
		expect(mockOsName).not.toHaveBeenCalled()
	})

	it("guides native Windows verification without prescribing a WSL probe", () => {
		vi.mocked(os.platform).mockReturnValue("win32")
		const result = getSystemInfoSection(mockCwd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")

		expect(result).toContain("Use the native Windows toolchain for checks it can cover")
		expect(result).toContain("Use an already available Linux environment only for checks that require Linux")
		expect(result).toContain("report that check as unverified and continue with the available Windows checks")
		expect(result).not.toMatch(/\bwsl\.exe\b/i)
	})

	it("reports the actual command shell when it differs from the VS Code profile", () => {
		mockOsName.mockReturnValue("Windows")

		expect(getSystemInfoSection(mockCwd, "C:\\Windows\\System32\\cmd.exe")).toContain(
			"Default Shell: C:\\Windows\\System32\\cmd.exe",
		)
	})

	it("gives Windows PowerShell 5.1 syntax for conditional commands", () => {
		const result = getSystemInfoSection(mockCwd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
		expect(result).toContain("Windows PowerShell 5.1")
		expect(result).toContain("if ($?)")
	})

	it("uses the captured PowerShell dialect even on a different host platform", () => {
		const result = getSystemInfoSection(mockCwd, "C:\\Program Files\\PowerShell\\7\\pwsh.exe")
		expect(result).toContain("Select-Object -First")
		expect(result).not.toContain("single quotes are literal")
	})
})
