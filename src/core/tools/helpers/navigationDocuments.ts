import { stat } from "node:fs/promises"
import path from "node:path"
import * as vscode from "vscode"

import type { NavigateCodeParams } from "@alpha-code/types"
import { findLast } from "../../../shared/array"
import { awaitEnvironmentRead } from "../../environment/EnvironmentContext"
import {
	documentNavigation,
	documentSymbols,
	workspaceSymbols,
	type NavigationCandidate,
	type NavigationMatches,
} from "./navigationProviders"

const MAX_PREVIEW_FILES = 8
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024
const MAX_PREVIEW_CHARS = 240

export interface NavigationLocation {
	path: string
	line: number
	column: number
	name?: string
	preview?: string
	enclosing?: string
	signature?: string
	dirty?: boolean
}

interface Snapshot {
	document: vscode.TextDocument
	version: number
	symbols?: NavigationCandidate[]
}

function snippet(document: vscode.TextDocument, position: vscode.Position): string {
	const text = document.lineAt(position.line).text
	const offset = Math.max(0, position.character - 80)
	const end = offset + MAX_PREVIEW_CHARS
	return (offset ? "…" : "") + text.slice(offset, end).trim() + (end < text.length ? "…" : "")
}

/** Keep version checks local to one tool invocation, including every previewed target. */
export class NavigationDocuments {
	private readonly documents = new Map<string, Snapshot>()
	constructor(private readonly signal?: AbortSignal) {}

	private async open(canonical: string): Promise<Snapshot> {
		this.signal?.throwIfAborted()
		const document = await awaitEnvironmentRead(
			Promise.resolve(vscode.workspace.openTextDocument(vscode.Uri.file(canonical))),
			this.signal,
		)
		if (document.uri.scheme !== "file" || path.relative(canonical, document.uri.fsPath)) {
			throw new Error("Unexpected navigation document")
		}
		const snapshot = { document, version: document.version }
		this.documents.set(canonical, snapshot)
		return snapshot
	}

	async lookup(
		request: NavigateCodeParams,
		source: string,
		allowed: (uri: vscode.Uri) => Promise<string | undefined>,
	): Promise<NavigationMatches | "invalidPosition" | "stale" | "dirty"> {
		if (request.operation === "workspace_symbols") return workspaceSymbols(request.query, this.signal)
		const snapshot = await this.open(source)
		const { document } = snapshot
		if (request.operation === "document_symbols") {
			const matches = await documentSymbols(document.uri, this.signal)
			snapshot.symbols = matches.items
			const query = request.query?.toLowerCase()
			if (query) matches.items = matches.items.filter(({ name }) => name?.toLowerCase().includes(query))
			return matches
		}
		const position = new vscode.Position(request.line - 1, request.column - 1)
		if (!position.isEqual(document.validatePosition(position))) return "invalidPosition"
		if (document.isDirty && !request.expected_text) return "dirty"
		if (
			request.expected_text &&
			!document.lineAt(position.line).text.startsWith(request.expected_text, position.character)
		)
			return "stale"
		return documentNavigation(request.operation, document.uri, position, allowed, this.signal)
	}

	isCurrent() {
		for (const { document, version } of this.documents.values()) {
			if (document.isClosed || document.version !== version) return false
		}
		return true
	}

	async addPreview(canonical: string, location: NavigationLocation, start: vscode.Position) {
		let snapshot = this.documents.get(canonical)
		if (!snapshot) {
			if (this.documents.size >= MAX_PREVIEW_FILES) return "omitted"
			const info = await stat(canonical)
			if (!info.isFile() || info.size > MAX_PREVIEW_BYTES) return "omitted"
			snapshot = await this.open(canonical)
		}
		const { document } = snapshot
		if (!start.isEqual(document.validatePosition(start))) return "stale"
		location.preview = snippet(document, start)
		if (document.isDirty) location.dirty = true
		snapshot.symbols ??= (await documentSymbols(document.uri, this.signal)).items
		// Document symbols are in pre-order. Keep the innermost containing declaration.
		const enclosing = findLast(
			snapshot.symbols,
			({ range, start: selection }) => range?.contains(start) === true && !selection.isEqual(start),
		)
		if (enclosing?.name && enclosing.start.isEqual(document.validatePosition(enclosing.start))) {
			location.enclosing = enclosing.name.slice(0, 128)
			location.signature = snippet(document, enclosing.start)
		}
		return "included"
	}
}
