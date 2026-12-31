Packing slips must use the account directory's `normalizePartnerCode` behavior for both first prints and reprints.
An account code is trimmed and uppercased while internal separators are significant. Warehouse scans and stock
bin labels still discard separators. Keep the existing partner feed and unknown-channel behavior.

Only edit files under `src/`. Keep the public API intact and run `node --test test/visible.test.js` after the final edit.
