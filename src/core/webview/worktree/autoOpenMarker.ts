import type { Memento } from "vscode"

export const worktreeAutoOpenKey = "worktreeAutoOpenPath"

type WorktreeAutoOpenMarker = { path: string; requestId: string }

export function readWorktreeAutoOpenMarker(state: Memento): WorktreeAutoOpenMarker | undefined {
	const stored = state.get<unknown>(worktreeAutoOpenKey)
	if (typeof stored === "string" && stored !== "") return { path: stored, requestId: "" }
	if (
		stored &&
		typeof stored === "object" &&
		"path" in stored &&
		typeof stored.path === "string" &&
		stored.path !== "" &&
		"requestId" in stored &&
		typeof stored.requestId === "string" &&
		stored.requestId !== ""
	) {
		return { path: stored.path, requestId: stored.requestId }
	}
	return undefined
}

export function isCurrentWorktreeAutoOpenMarker(state: Memento, marker: WorktreeAutoOpenMarker): boolean {
	const current = readWorktreeAutoOpenMarker(state)
	return current?.requestId === marker.requestId && current.path === marker.path
}
