Two depots can issue the same receipt number. After a combined upload, some stock is missing and the second depot
can lose its payout. For inventory and payouts, count only the first accepted delivery for each depot and receipt pair,
in delivery order. A rejected attempt never consumes that pair. Both identifiers are opaque strings and may contain
punctuation. Keep every attempt in audit counts and preserve transport-level repeat alerts.

Only edit files under `src/`. Keep the public API intact and run `node --test test/visible.test.js` after the final edit.
