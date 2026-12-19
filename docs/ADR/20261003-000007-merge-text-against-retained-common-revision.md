# Merge independent text changes using a common earlier revision

Adopted by the Slate maintainers on 2026-10-03.

## Decision and rationale

When several devices edit different parts of the same file, Slate uses the [revisions kept in history](20261002-000006-store-immutable-revision-content-outside-vault.md) to save both changes. A normal browser save specifies `autoMerge: true` when it creates the request. The server compares the common earlier revision of the same path, the requested text, and the current revision. The revision must match for requests that omit the option or set it to `false`, for explicit conflict resolution, and for recovery drafts whose base cannot be identified. Slate does not change the arguments of a request already sent.

### The boundary between merging and conflict

The server and browser share CodeMirror's diff processing. Slate merges changes to separate ranges and identical changes to the same range. It keeps both revisions when different changes overlap, when insertions at the same position differ, or when an insertion falls on the boundary of a replacement or deletion. Detailed search is limited to `scanLimit: 500`. If Slate cannot determine that changes are independent, it asks for manual resolution and does not put conflict markers in the text.

Before comparing, Slate converts line endings to the format of the current revision. For managed timestamps in Markdown, it uses the creation date of the current revision and the edit date of the request. If the request has no edit date, it uses the time of the save on the server. It compares ordinary properties and text. If it cannot align the managed timestamps safely, it also treats that as a conflict.

### Saving, resending, and further input

The original arguments identify a request. The server records the merged result in the ledger and returns the same result for requests resent after a lost response or a restart. The base for replacing the file and the state that undoing the save returns to are both the server revision from immediately before the save.

For input added while waiting for a response, Slate uses the sent text as the common earlier revision and compares the input with the server's merged result. If they can be merged, it updates only the relevant range in the editor and preserves input undo for unrelated parts. If not, it keeps the latest input and reports a conflict.

The device records the operation IDs of pending saves and uses the revision and text of completed IDs as the base for the next edit. Saves that continue while the base is still undetermined require a matching revision. Pending requests do not change after a reload or manual resolution, and undo after syncing counts as a new edit.

## Alternatives and consequences

If the browser fetched the current revision, merged, and resent, another update could arrive before the resend. If every case were resolved manually, users would have to reconcile changes even when they only edited separate parts.
Even in the chosen design, manual resolution is required when there is no common earlier revision or when Slate cannot determine that the changes are independent. Binary conflicts and restoring deleted documents use separate processing.

## Verification

Use real files and the ledger to check independent changes, overlapping changes, managed timestamps and text formats, strict revision checks, resending, restarts, and the state that undo returns to. On two devices, add input while waiting for a response. Check that the text remains after a conflict and that input undo preserves the other device's changes.

For current behavior and procedures, see [Editing text from multiple devices](../feature-reference.md#editing-text-from-multiple-devices).
