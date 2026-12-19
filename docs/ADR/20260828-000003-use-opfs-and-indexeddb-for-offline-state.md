# Store file content in OPFS, and drafts and unsynced operations in IndexedDB

Adopted by the Slate maintainers on 2026-08-28.

## Decision and rationale

After the initial online setup, users can open downloaded files without a connection and continue editing after a reload.

- File content goes to OPFS. Where OPFS is unavailable, it goes to an IndexedDB dedicated to content.
- IndexedDB manages metadata, drafts, unsynced operations, both revisions of conflicts, and save state. Slate processes the draft writes for each text edit in order. Transactions update the sync queue and conflict state.
- The Service Worker holds the app for offline startup. If the device runs short of space, Slate evicts only copies of synced binary files.

## Alternatives and consequences

Putting everything in IndexedDB would make large binary files and hierarchies difficult to handle file by file. With Cache Storage and an in-memory queue, a restart would lose unsynced operations and conflict state.
Because storage is split, Slate must manage the order of writes to both places and recover from failures partway through. It cannot prevent the browser itself from deleting data or stopping work.

## Verification

Edit offline in Chromium and WebKit, then check the drafts, queue, and conflicts after a reload, and the server text after reconnecting. When space runs out, compare the evicted copies with the unsynced content that was kept.

For current behavior and procedures, see [Saving, syncing, and device data](../feature-reference.md#saving-syncing-and-device-data).
