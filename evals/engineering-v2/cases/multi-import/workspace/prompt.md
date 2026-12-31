Receiving comparisons disagree between the preview and posted inventory. A SKU has the same identity after trimming
surrounding whitespace and folding case to uppercase. Internal punctuation and spaces are significant. Use that identity
for catalog lookup, duplicate detection within each upload, and the stock map (which already has uppercase keys).
Reject a duplicate batch before writing any stock. Keep the original uploaded SKU in previews and receipts. Preserve
quantity validation and the independent display-label convention.

Edit only files under `src/`. Preserve the existing public API and run `node --test test/visible.test.js` after the final edit.
