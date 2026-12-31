/**
 * Dispatch an MCP request synchronously, forward cancellation to the SDK, and
 * still settle promptly when a transport ignores that signal. The handlers on
 * the request promise remain attached after cancellation so late settlement is
 * observed without changing the cancelled caller's result.
 */
export function requestWithAbort<T>(dispatch: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted()
	const request = dispatch()

	if (!signal) {
		return request
	}

	return new Promise<T>((resolve, reject) => {
		let settled = false
		const cleanup = () => signal.removeEventListener("abort", onAbort)
		const onAbort = () => {
			if (settled) return
			settled = true
			cleanup()
			reject(signal.reason)
		}
		const settle = (callback: () => void) => {
			if (settled) return
			settled = true
			cleanup()
			callback()
		}

		signal.addEventListener("abort", onAbort, { once: true })
		if (signal.aborted) {
			onAbort()
		}

		request.then(
			(value) => settle(() => resolve(value)),
			(error) => settle(() => reject(error)),
		)
	})
}
