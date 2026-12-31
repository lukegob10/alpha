Reproduce the failing delivery test first. A change to retry defaults made some deliveries wait too long and
restarted jobs that had retries disabled. Repair the shared policy used by live delivery and replay.

Attempts count previous retries. A nonnegative safe integer retry limit, including zero, overrides the default
limit of three. A nonnegative safe integer server delay in milliseconds overrides exponential backoff, including
an explicit zero. Invalid values must use the defaults. Keep the 30-second delay cap, the existing retryable
statuses and the separate minimum interval for polling.

Keep the public APIs intact. Edit only files under `src/`. Run `node --test test/visible.test.js` after the final edit.
