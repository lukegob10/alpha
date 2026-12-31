People are losing saved documents they opened yesterday just because the upload is old. Make the cleanup estimate
and the scheduled cleanup use the most recent opening, falling back to upload time for documents never opened.
Timestamps are milliseconds since the Unix epoch, including zero. A document becomes eligible exactly when its
inactivity reaches the configured number of days. Never remove starred documents or those on hold, and keep public
link expiry tied to creation. Preserve input records and removal order.

Only edit files under `src/`. Keep the public API intact and run `node --test test/visible.test.js` after the final edit.
