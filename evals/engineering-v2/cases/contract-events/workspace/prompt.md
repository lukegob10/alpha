Carry optional elapsedMs through the completion event contract. It is a non-negative safe integer in milliseconds,
including zero. Omit invalid or missing values without rejecting the event. Keep older events readable. Apply the rule
both when creating events and when reading wire payloads. The operator timeline should append " (N ms)" for measured
events, and meanElapsed should average only measured events, returning null when there are none. Preserve the event
version, other wire fields, and the separate billing clock.

Edit only files under `src/`. Preserve the existing public API and run `node --test test/visible.test.js` after the final edit.
