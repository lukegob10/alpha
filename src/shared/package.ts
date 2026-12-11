import { publisher, name, version } from "../package.json"

// Runtime identity must match the manifest VS Code uses to resolve contributions.
export const Package = {
	publisher,
	name,
	version,
	outputChannel: process.env.PKG_OUTPUT_CHANNEL || "Alpha",
	sha: process.env.PKG_SHA,
} as const
