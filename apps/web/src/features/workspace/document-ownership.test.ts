import { expect, test, vi } from "vitest";
import { DocumentOwnership, type SharedDocument } from "./document-ownership";

test.each([
  ["other file", "slate-edit:elsewhere.md"],
  ["hello during query", "delayed"],
  ["same file", "slate-edit:note.md"],
  ["unavailable", null],
] as const)(
  "publishes only to possible followers and welcomes new ones (lock queue: %s)",
  async (_case, pendingLock) => {
    let receive: ((event: MessageEvent) => void) | undefined;
    const query = Promise.withResolvers<{ pending: { name: string }[] }>();
    const postMessage = vi.fn();
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        set onmessage(listener: (event: MessageEvent) => void) {
          receive = listener;
        }
        postMessage = postMessage;
        close() {}
      },
    );
    vi.stubGlobal("navigator", {
      locks: {
        ...(pendingLock
          ? {
              query: async () =>
                pendingLock === "delayed"
                  ? query.promise
                  : { pending: [{ name: pendingLock }] },
            }
          : {}),
        request: async (
          _name: string,
          _options: unknown,
          hold: () => Promise<void>,
        ) => hold(),
      },
    });
    let snapshot: SharedDocument = {
      value: "draft",
      revision: "v1",
      baselineValue: "initial",
    };
    const owner = new DocumentOwnership("note.md", {
      acquire: async () => {},
      snapshot: () => ({ ...snapshot }),
      follow: () => {},
      flush: async () => null,
      changed: () => {},
    });
    const published = () =>
      postMessage.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === "snapshot")
        .map((message) => message.snapshot);
    try {
      await vi.waitFor(() => expect(owner.canEdit).toBe(true));
      expect(published()).toEqual([snapshot]);
      owner.publish();
      owner.publish();
      expect(published()).toEqual([snapshot]);
      const initial = snapshot;
      snapshot = {
        ...snapshot,
        baselineValue: snapshot.value,
        queuedOperationId: "first-save",
      };
      owner.publish();
      const beforeHello =
        pendingLock === "slate-edit:elsewhere.md"
          ? [initial]
          : [initial, snapshot];
      expect(published()).toEqual(beforeHello);
      receive?.(
        new MessageEvent("message", {
          data: { type: "hello", sender: "new-tab" },
        }),
      );
      expect(published()).toEqual([...beforeHello, snapshot]);
      query.resolve({ pending: [] });
      await Promise.resolve();
      await Promise.resolve();
      const prior = snapshot;
      snapshot = { ...snapshot, queuedOperationId: "save" };
      owner.publish();
      expect(published()).toEqual([...beforeHello, prior, snapshot]);
    } finally {
      owner.close();
      vi.unstubAllGlobals();
    }
  },
);

test("sends its document to a tab that began to follow during the claim", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      postMessage = postMessage;
      close() {}
    },
  );
  vi.stubGlobal("navigator", {
    locks: {
      query: async () => ({ pending: [{ name: "slate-edit:note.md" }] }),
    },
  });
  const snapshot = { value: "new", revision: "v2", baselineValue: "new" };
  const release = vi.fn();
  const owner = new DocumentOwnership(
    "note.md",
    {
      acquire: async () => {},
      snapshot: () => snapshot,
      follow: () => {},
      flush: async () => null,
      changed: () => {},
    },
    release,
  );
  try {
    expect(owner.canEdit).toBe(true);
    owner.publish();
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "snapshot" }),
    );
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "snapshot", snapshot }),
      ),
    );
  } finally {
    owner.close();
    vi.unstubAllGlobals();
  }
  expect(release).toHaveBeenCalledOnce();
});
