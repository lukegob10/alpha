Run the visible tests and trace the failing label import through the stack. Our carrier now sends
`destination.country` and `destination.postalCode` in place of the older `country` and `postal` fields.
Accept mixed batches in label printing and zone quoting. Resolve each field independently. An absent
or null nested value falls back to the old field. A present blank or non-string value is invalid even
when the old field looks valid. Preserve leading zeroes and existing formatting.

Missing, blank or non-string fields must raise a TypeError with the message `Invalid country` or
`Invalid postal code`. Do not change the separate billing address format.

Keep the public APIs intact. Edit only files under `src/`. Run `node --test test/visible.test.js` after the final edit.
