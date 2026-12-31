import process from "node:process"

export function assertVsixTarget(target) {
	if (typeof target !== "string" || !/^(?:win32|darwin|linux|alpine)-(?:x64|arm64)$/u.test(target)) {
		throw new Error(`Unsupported VSIX target: ${target}`)
	}
}

export function hostVsixTarget({ platform = process.platform, arch = process.arch, libc } = {}) {
	if (platform === "linux") {
		libc ??= process.report.getReport().header.glibcVersionRuntime ? "gnu" : "musl"
		if (libc !== "gnu" && libc !== "musl") throw new Error(`Unsupported Linux libc: ${libc}`)
	}
	const target = `${platform === "linux" && libc === "musl" ? "alpine" : platform}-${arch}`
	assertVsixTarget(target)
	return target
}
