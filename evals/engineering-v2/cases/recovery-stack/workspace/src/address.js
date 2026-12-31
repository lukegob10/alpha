function requiredText(value, field) {
	const text = value.trim()
	if (!text) throw new TypeError("Invalid " + field)
	return text
}

export function shippingAddress(row) {
	const country = requiredText(row.country, "country").toUpperCase()
	const postal = requiredText(row.postal, "postal code")
	return { country, postal }
}
