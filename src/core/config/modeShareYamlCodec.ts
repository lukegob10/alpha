import { parse, stringify } from "yaml"

export type ModeShareYamlRequest = { kind: "parse"; yaml: string } | { kind: "stringify"; document: unknown }

export type ModeShareYamlResult =
	| { kind: "parse"; document: unknown }
	| { kind: "stringify"; yaml: string }
	| { kind: "error"; message: string }

export function runModeShareYamlCodec(request: ModeShareYamlRequest): ModeShareYamlResult {
	try {
		if (request.kind === "parse") return { kind: "parse", document: parse(request.yaml) }
		return { kind: "stringify", yaml: stringify(request.document) }
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) }
	}
}
