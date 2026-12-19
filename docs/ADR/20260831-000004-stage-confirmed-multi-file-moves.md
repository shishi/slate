# Keep the content from before and after a move, and commit it together with referencing files

Adopted by the Slate maintainers on 2026-08-31.

## Decision and rationale

Renaming or moving changes the target path and several referencing files. The file system alone cannot commit these together, so confirmation, execution, recovery, and undo all use the same revisions and bytes.

1. Slate checks the source, the destination, and the Markdown and wiki links to rewrite. If it cannot complete the required scan, it does not move anything. The confirmation ID is bound to the user, the client, and the order and revisions of the targets. It expires after one use or 5 minutes.
2. Before committing, Slate stores the bytes from before and after the update, and their SHA-256, outside the vault. SQLite records each stage: move, link update, update complete, and rollback. After a shutdown, Slate compares the files with the records and resumes the remaining changes.
3. A bulk move is recorded as a parent operation with ordered child operations. The parent performs the full scan and plans reference updates once. If a step fails, Slate reverts the completed children in reverse order. If an external change prevents this, Slate does not overwrite it and records a partial-completion conflict.

Users can undo the most recent move if the targets and referencing files still match the revisions from right after the move. Slate moves them in reverse order and restores the bytes from before the update, so the character encoding, BOM, and line endings also return to their original state. If a bulk undo fails partway, Slate returns the undone children, in their original order, to the state after the move. This process also resumes after a shutdown, and items that cannot be returned remain as conflicts.

## Alternatives and consequences

With direct rewriting alone, Slate could not identify the earlier content or external changes after a shutdown. Importing everything into a custom store would allow a single commit, but would end direct sharing with external editors.
The chosen design needs space to preserve the ledger and the content from before and after each update. Supporting more link syntax requires changes to both parsing and rewriting.

## Verification

Test the expiry and reuse of confirmation IDs, rejection on external changes, reference updates, and the bytes after undo. Stop the process during a child move, link restoration, bulk undo, and rollback, and compare the ledger with the real files after a restart. In the interface, move from the preview and check the path and text after a reload.

For current behavior and procedures, see [Feature scope](../implementation-status.md).
