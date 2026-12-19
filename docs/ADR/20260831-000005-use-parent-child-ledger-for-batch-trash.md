# Record the progress and restoration of bulk trash moves on the server

Adopted by the Slate maintainers on 2026-08-31.

## Decision and rationale

If the user closes the screen or the server stops while several items are moving to the trash, Slate must still be able to tell which items have moved.

A bulk move is accepted as one request with one operation ID. The server first checks the revision of each path, duplicates, and parent-child containment. SQLite, outside the vault, records the parent operation, the order of the targets, the IDs of the child and restore operations, and the stage reached. Slate moves only the confirmed revisions.

If a step fails, Slate restores the completed children in reverse order. If all of them are restored, it marks the parent as canceled. If another item exists at a restore destination, Slate does not overwrite it and records `batch_trash_partial` on the parent. The interface reloads the server's list and shows the remaining items.

On restart, Slate recovers the children first. If all are complete, it also completes the parent. If only some are complete, it resumes restoration. Resending the same ID counts as the same operation. Offline requests stay on the device and are sent after reconnecting.

## Alternatives and consequences

If the browser moved items one by one, it could not restore them after the screen closed. Importing everything into a custom store would allow a single commit, but would lose direct sharing with external editors.
Because the server manages the parent, child, and restore stages, users can check the result even if the response is lost. If a restore destination collides with an external change, the user must resolve it manually.

## Verification

Try a bulk move, resending the same ID, external changes between child operations, and a shutdown after the children finish but before the parent is committed. Compare the content at the restore destinations and the ledger after a restart. In the interface, check undo and the list shown after partial completion.

For current behavior and procedures, see [Feature scope](../implementation-status.md).
