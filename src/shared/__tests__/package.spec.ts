import { contributes, name, publisher, version } from "../../package.json"

afterEach(() => {
	vi.unstubAllEnvs()
})

it("uses the manifest identity for commands and version reporting despite ambient package values", async () => {
	vi.resetModules()
	vi.stubEnv("PKG_NAME", "another-extension")
	vi.stubEnv("PKG_VERSION", "0.0.0-ambient")
	vi.stubEnv("PKG_OUTPUT_CHANNEL", "Alpha Build Logs")
	vi.stubEnv("PKG_SHA", "1234567890abcdef")

	const { Package } = await import("../package")
	const { getCommand } = await import("../../utils/commands")

	expect({ ...Package, command: getCommand("newTask") }).toEqual({
		publisher,
		name,
		version,
		outputChannel: "Alpha Build Logs",
		sha: "1234567890abcdef",
		command: contributes.commands.find(({ command }) => command === `${name}.newTask`)?.command,
	})
})
