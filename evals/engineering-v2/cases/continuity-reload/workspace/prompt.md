A print queue forgets work when the kiosk restarts. Make a saved checkpoint preserve the ordered
pending jobs and their attempt counts, the completed job IDs used to reject duplicate submissions,
and the queue's paused state. Both the live worker and the operator dashboard must see the restored
state after repeated save and resume cycles. A retry moves the failed job to the tail.

Use the existing JSON checkpoint API. New checkpoints must use version 2 with `pending` as an array
of `{ id, attempts }` records, `completed` as an array of IDs in completion order, and a boolean
`paused`. Continue to open version 1 checkpoints containing the `jobs` array of IDs with zero
attempts, no completions and an unpaused queue. Reject unknown versions rather than losing jobs.

Keep the public APIs intact. Edit only files under `src/`. Run `node --test test/visible.test.js` after the final edit.
