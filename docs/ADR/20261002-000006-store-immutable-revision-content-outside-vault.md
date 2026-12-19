# Store the bytes of history outside the vault

Adopted by the Slate maintainers on 2026-10-02.

## Decision and rationale

External editors also rewrite files directly, so restoring history requires the content of each revision to be stored separately. In line with the [roles of real files and SQLite](20260828-000001-use-real-file-vault-with-sqlite-ledger.md), Slate puts immutable files named by their SHA-256 in `history/` in the state folder. It keeps the character encoding, BOM, line endings, and binary content unchanged. SQLite records distinguish operations that share the same content.

Slate syncs a temporary history file to disk and then puts it in place without overwriting existing history. Only after it has the content from both before and after the save does it update the ledger and replace the text. At startup it takes in existing files, and it copies observed external changes as a stream. It registers only content whose hash matches the observed revision. It reports failures and retries them during periodic scans.

The history API returns only revisions recorded for the specified path relative to the vault. Restoring and undoing a save are recorded as new operations, and Slate rejects them if the current revision has changed.

## Alternatives and consequences

With hard links to the vault, direct external writes would also change history. Copying for every operation would duplicate identical content. SQLite BLOBs could be committed together with the ledger, but large binary files would end up in the same database.
Slate does not delete history automatically, so the state folder needs space for every distinct content. Backups must include the vault and the state folder. Slate cannot restore content lost before the first import, revisions overwritten before watching or scanning could capture them, or revisions for which only an identifier exists.

## Verification

Use real files and the ledger for these checks. Compare the bytes before and after saves and external changes, and check the results after resending and restarting. Also check that Slate rejects a restore when the current revision has changed. In the interface, compare and restore history, undo the restore, reload, and check the content.

For current behavior and procedures, see [Comparing and restoring history](../feature-reference.md#comparing-and-restoring-history).
