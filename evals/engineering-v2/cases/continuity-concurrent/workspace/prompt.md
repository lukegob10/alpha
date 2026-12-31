Two editors can update the same runbook. Saving an older draft currently overwrites changes made elsewhere.
Merge edits by comparing each editable field in the original snapshot, draft and latest record. The editable
fields are title, owner and enabled. Preserve unrelated metadata from the latest record. Allow explicit null
owners and false toggles. When both sides make the same change, keep it without another write.

When both sides changed a field differently, reject the entire save with `{ ok: false, conflicts }` listing
all conflicting field names in the editable order above. Do not mutate inputs or emit any writes on conflict.
A successful save returns `{ ok: true, record }`. Only actual changes advance the latest revision by one and
produce one audit entry. Keep the same behavior for form submissions and background sync.

Keep the public APIs intact. Edit only files under `src/`. Run `node --test test/visible.test.js` after the final edit.
