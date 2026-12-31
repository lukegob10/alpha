export function createStore(initial) {
	let current = { ...initial }
	const audit = []
	return {
		audit,
		read: () => ({ ...current }),
		write(record) {
			current = { ...record, revision: current.revision + 1 }
			audit.push({ id: current.id, revision: current.revision })
			return { ...current }
		},
	}
}
