const MAX_SEARCH_LANES_PER_KIND = 8
const DRAFT_SEARCH_KEY = Symbol("draft-picker-search")

interface PendingSearch {
	run: (signal: AbortSignal) => Promise<void>
	resolve: () => void
	reject: (error: unknown) => void
	requestId?: string
}

interface SearchLane {
	controller: AbortController
	activeRequestId?: string
	pending?: PendingSearch
}

type SearchLanes = Map<string | symbol, SearchLane>
type SearchKind = "ticket" | "file" | "commit" | "openai"

const searchesByProvider = new WeakMap<object, Record<SearchKind, SearchLanes>>()

/** Read-only picker work bypasses command queues, with one reader and one latest query per conversation. */
export function enqueueTicketSearch(
	provider: object,
	taskId: string | undefined,
	run: PendingSearch["run"],
): Promise<void> {
	return enqueueSearch(provider, "ticket", taskId, run)
}

export function enqueueFileSearch(
	provider: object,
	taskId: string | undefined,
	run: PendingSearch["run"],
): Promise<void> {
	return enqueueSearch(provider, "file", taskId, run)
}

export function enqueueOpenAiModelDiscovery(
	provider: object,
	requestId: string,
	run: PendingSearch["run"],
): Promise<void> {
	return enqueueSearch(provider, "openai", undefined, run, requestId)
}

export function cancelOpenAiModelDiscovery(provider: object, requestId: string): void {
	const lane = searchesByProvider.get(provider)?.openai.get(DRAFT_SEARCH_KEY)
	if (!lane) return
	if (lane.pending?.requestId === requestId) {
		lane.pending.resolve()
		lane.pending = undefined
	}
	if (lane.activeRequestId === requestId) lane.controller.abort()
}

export function enqueueCommitSearch(
	provider: object,
	taskId: string | undefined,
	run: PendingSearch["run"],
): Promise<void> {
	return enqueueSearch(provider, "commit", taskId, run)
}

function enqueueSearch(
	provider: object,
	kind: SearchKind,
	taskId: string | undefined,
	run: PendingSearch["run"],
	requestId?: string,
): Promise<void> {
	let scopes = searchesByProvider.get(provider)
	if (!scopes) {
		scopes = { ticket: new Map(), file: new Map(), commit: new Map(), openai: new Map() }
		searchesByProvider.set(provider, scopes)
	}
	// Each picker retains its existing admission capacity and cannot supersede another kind's reader.
	const searches = scopes[kind]
	const key = taskId ?? DRAFT_SEARCH_KEY
	const existing = searches.get(key)
	if (!existing && searches.size >= MAX_SEARCH_LANES_PER_KIND) {
		return Promise.reject(new Error(`Too many concurrent ${kind} searches`))
	}
	const lane = existing ?? { controller: new AbortController() }
	searches.set(key, lane)
	return new Promise<void>((resolve, reject) => {
		const request = { run, resolve, reject, requestId }
		if (existing) {
			lane.pending?.resolve()
			lane.pending = request
			lane.controller.abort()
			return
		}
		void drainSearches(searches, key, lane, request)
	})
}

async function drainSearches(
	searches: SearchLanes,
	key: string | symbol,
	lane: SearchLane,
	first: PendingSearch,
): Promise<void> {
	let request: PendingSearch | undefined = first
	while (request) {
		lane.activeRequestId = request.requestId
		try {
			await request.run(lane.controller.signal)
		} catch (error) {
			if (!lane.controller.signal.aborted) request.reject(error)
		}
		request.resolve()
		request = lane.pending
		lane.pending = undefined
		if (request) lane.controller = new AbortController()
	}
	if (searches.get(key) === lane) searches.delete(key)
}

/** Cancel read requests owned by the detaching webview. */
export function cancelWebviewSearches(provider: object): void {
	const scopes = searchesByProvider.get(provider)
	if (!scopes) return
	for (const searches of Object.values(scopes)) {
		for (const lane of searches.values()) {
			lane.controller.abort()
			lane.pending?.resolve()
			lane.pending = undefined
		}
	}
	searchesByProvider.delete(provider)
}
