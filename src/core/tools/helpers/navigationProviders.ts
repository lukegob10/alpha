import * as vscode from "vscode"

import type { NavigateCodeParams } from "@alpha-code/types"
import { awaitEnvironmentRead } from "../../environment/EnvironmentContext"

// The provider owns its response array. Bound every traversal before copying,
// including recursive symbol trees and call hierarchies with several roots.
const MAX_CANDIDATES = 256
const MAX_CALL_ROOTS = 4
type DocumentSymbol = vscode.SymbolInformation | vscode.DocumentSymbol

export interface NavigationCandidate {
	uri: vscode.Uri
	start: vscode.Position
	name?: string
	range?: vscode.Range
}

export interface NavigationMatches {
	items: NavigationCandidate[]
	truncated: boolean
	unavailable?: boolean
}

async function execute<T>(signal: AbortSignal | undefined, command: string, ...args: unknown[]) {
	signal?.throwIfAborted()
	const result = await awaitEnvironmentRead(
		Promise.resolve(vscode.commands.executeCommand<T[]>(command, ...args)),
		signal,
	)
	if (result != null && !Array.isArray(result)) throw new Error("Invalid navigation provider response")
	return result
}

function project<T>(rows: T[] | undefined, convert: (item: T) => NavigationCandidate): NavigationMatches {
	return {
		items: rows?.slice(0, MAX_CANDIDATES).map(convert) ?? [],
		truncated: (rows?.length ?? 0) > MAX_CANDIDATES,
		unavailable: rows == null,
	}
}

function symbol(item: vscode.SymbolInformation): NavigationCandidate {
	return { uri: item.location.uri, start: item.location.range.start, name: item.name }
}

export async function workspaceSymbols(query: string, signal?: AbortSignal): Promise<NavigationMatches> {
	const rows = await execute<vscode.SymbolInformation>(signal, "vscode.executeWorkspaceSymbolProvider", query)
	return project(rows, symbol)
}

export async function documentSymbols(uri: vscode.Uri, signal?: AbortSignal): Promise<NavigationMatches> {
	const rows = await execute<DocumentSymbol>(signal, "vscode.executeDocumentSymbolProvider", uri)
	const items: NavigationCandidate[] = []
	// Hosts can supply a hybrid DocumentSymbol + SymbolInformation. Prefer
	// selectionRange (the symbol's name) over range (its entire declaration).
	const stack = rows ? [rows.values()] : []
	while (stack.length) {
		const next = stack[stack.length - 1].next()
		if (next.done) {
			stack.pop()
			continue
		}
		if (items.length === MAX_CANDIDATES) return { items, truncated: true }
		const row = next.value
		if ("selectionRange" in row) {
			items.push({ uri, start: row.selectionRange.start, range: row.range, name: row.name })
			if (row.children?.length) stack.push(row.children.values())
		} else {
			items.push(symbol(row))
		}
	}
	return { items, truncated: false, unavailable: rows == null }
}

export async function documentNavigation(
	operation: Extract<NavigateCodeParams, { line: number }>["operation"],
	uri: vscode.Uri,
	position: vscode.Position,
	allowed: (uri: vscode.Uri) => Promise<string | undefined>,
	signal?: AbortSignal,
): Promise<NavigationMatches> {
	if (operation === "incoming_calls") {
		const roots = await execute<vscode.CallHierarchyItem>(signal, "vscode.prepareCallHierarchy", uri, position)
		const items: NavigationCandidate[] = []
		if (!roots?.length) return { items, truncated: false, unavailable: roots == null }
		const truncated = roots.length > MAX_CALL_ROOTS
		for (const root of roots.slice(0, MAX_CALL_ROOTS)) {
			// Never ask a provider to expand a workspace-external or protected root.
			if (!(await allowed(root.uri))) continue
			const calls = await execute<vscode.CallHierarchyIncomingCall>(signal, "vscode.provideIncomingCalls", root)
			if (calls == null) return { items, truncated: !!items.length, unavailable: true }
			for (const { from } of calls) {
				if (items.length === MAX_CANDIDATES) return { items, truncated: true }
				items.push({ uri: from.uri, start: from.selectionRange.start, name: from.name })
			}
		}
		return { items, truncated }
	}
	const commands = {
		definition: "vscode.executeDefinitionProvider",
		references: "vscode.executeReferenceProvider",
		implementation: "vscode.executeImplementationProvider",
	}
	const rows = await execute<vscode.Location | vscode.LocationLink>(signal, commands[operation], uri, position)
	return project(rows, (match) =>
		"targetUri" in match
			? { uri: match.targetUri, start: (match.targetSelectionRange ?? match.targetRange).start }
			: { uri: match.uri, start: match.range.start },
	)
}
