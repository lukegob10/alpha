import type { BigIntStats } from "fs"
import fs from "fs/promises"
import path from "path"

import { t } from "../../i18n"

/** A cleanup error must retain its recovery instructions even when the task was cancelled. */
export class PatchRemovalRecoveryError extends Error {}

/** Capture the entry before unlink. An editor can replace the public name at any await. */
export async function removeApprovedFile(
	source: string,
	expected: BigIntStats,
	expectedContent: string,
	assertAllowed: () => void,
	changedMessage: string,
	onRemoved?: () => void,
): Promise<void> {
	const holding = await fs.mkdtemp(path.join(path.dirname(source), ".alpha-patch-remove-"))
	// The original basename remains discoverable if the host exits while the file is held.
	const captured = path.join(holding, path.basename(source))
	let held = false
	try {
		assertAllowed()
		await fs.rename(source, captured)
		held = true
		try {
			const actual = await fs.lstat(captured, { bigint: true })
			// Rename can advance ctime. The entry identity and content must survive capture.
			if (
				(["dev", "ino", "birthtimeNs", "mtimeNs", "size"] as const).some(
					(key) => actual[key] !== expected[key],
				) ||
				(actual.isFile() && !(await fs.readFile(captured)).equals(Buffer.from(expectedContent, "utf8")))
			) {
				throw new Error(changedMessage)
			}
			assertAllowed()
			await fs.unlink(captured)
		} catch (error) {
			// link fails atomically if an editor already installed another entry at source.
			// Keep the captured file available when this volume cannot restore it safely.
			try {
				// Windows CreateHardLink follows reparse-point symlinks instead of linking the entry.
				if (process.platform === "win32" && (await fs.lstat(captured)).isSymbolicLink()) {
					throw error
				}
				await fs.link(captured, source)
				await fs.unlink(captured)
			} catch (restoreError) {
				throw new PatchRemovalRecoveryError(t("tools:applyPatch.removalRecovery", { path: captured }), {
					cause: new AggregateError([error, restoreError]),
				})
			}
			held = false
			throw error
		}
		held = false
		onRemoved?.()
	} finally {
		if (!held) await fs.rmdir(holding)
	}
}
