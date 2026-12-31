function carrier(id, prefix) {
	return {
		id,
		reserve(parcelId) {
			return { parcelId, carrier: id, label: prefix + "-" + parcelId }
		},
	}
}

export const ground = carrier("regional", "RG")
export const priority = carrier("priority", "XP")
