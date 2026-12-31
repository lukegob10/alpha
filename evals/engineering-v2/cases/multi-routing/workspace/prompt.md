Make the existing priority delivery service reachable for outgoing parcels. The public service code is `express` for
quotes and bookings. Route it to the priority carrier and add 450 cents to the normal weight charge. The worker must
recover the same service code from a priority carrier retry. Preserve the legacy ground route, existing errors for unknown
services or carriers, and the separate returns routing table. Keep prices in integer cents.

Edit only files under `src/`. Preserve the existing public API and run `node --test test/visible.test.js` after the final edit.
