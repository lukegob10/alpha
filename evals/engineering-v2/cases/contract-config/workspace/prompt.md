Support pausing the shared inbox refresh policy with refreshSeconds set to zero. Accept integer seconds from 0 through 3600. A valid workspace setting takes precedence over a valid profile setting, then the 60 second default. Ignore invalid
values without coercion. Export zero when saving a paused profile, keep omitting the default, and preserve the badge
setting. A paused inbox must not register a timer and must still return a safe cleanup function. Show "Paused" in the
settings summary. Leave independent session expiry unchanged.

Edit only files under `src/`. Preserve the existing public API and run `node --test test/visible.test.js` after the final edit.
