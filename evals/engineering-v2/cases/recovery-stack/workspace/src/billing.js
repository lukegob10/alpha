// The accounting feed still accepts numeric postal codes and uses only flat fields.
export function billingAddress(invoice) {
	return { country: invoice.country.toUpperCase(), postal: String(invoice.postal).padStart(5, "0") }
}
