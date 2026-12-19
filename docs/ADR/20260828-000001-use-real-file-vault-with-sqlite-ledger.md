# Store text in real vault files and record operations in SQLite

Adopted by the Slate maintainers on 2026-08-28.

## Decision and rationale

Slate and external editors read and write the same files directly. SQLite and the trash live in a state folder outside the vault.
File modification times alone cannot identify edits based on an old revision or save requests that already finished. Slate identifies revisions by a content hash and records the progress, result, and audit information of each operation ID in SQLite.

When saving, Slate checks the base revision and returns the recorded result if the same request is resent. On restart, it compares the ledger with the files and resumes unfinished work. It also records external changes found by watching or scanning as revisions.

## Alternatives and consequences

Storing the text in the database would allow everything to be committed together, but sharing with external editors would then require import and export. Keeping operation records only in memory would make the design smaller, but Slate could not determine the result of an operation after a shutdown.
In the chosen design, recovery is responsible for keeping the real files and the ledger consistent. Backups must capture both at the same point in time.

## Verification

Use real files and SQLite in separate locations, and check normal saves, rejection of saves from an old revision, resending the same request, and recovery after a shutdown. [Server operations](../server-operations.md)

For current behavior and procedures, see [Feature scope](../implementation-status.md#product-and-storage).
