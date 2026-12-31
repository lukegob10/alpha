import { formatCode } from "./formats.js"

export function printQueue(rows) {
	return rows.map(({ number, account }) => ({
		number,
		key: formatCode("packing-slip", account),
	}))
}
