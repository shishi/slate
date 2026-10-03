// @vitest-environment node

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createLocalVault, OpfsLocalVault } from "./local-vault";

afterEach(() => vi.unstubAllGlobals());

describe("createLocalVault", () => {
  test("closes only after an active OPFS write and rejects later mutations", async () => {
    let finishWrite!: () => void;
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const write = vi.fn(async () => {
      started();
      await new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
    });
    const root = {
      getFileHandle: vi.fn(async () => ({
        createWritable: async () => ({
          write,
          close: async () => {},
          abort: async () => {},
        }),
      })),
      removeEntry: vi.fn(),
    } as unknown as FileSystemDirectoryHandle;
    const vault = new OpfsLocalVault(root);
    const pending = vault.write("note.md", new Uint8Array([1]));
    await writing;
    let closed = false;
    const closing = vault.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    await expect(vault.write("late.md", new Uint8Array())).rejects.toThrow(
      "local_vault_closed",
    );
    await expect(vault.remove("note.md")).rejects.toThrow("local_vault_closed");
    finishWrite();
    await pending;
    await closing;
    expect(root.getFileHandle).toHaveBeenCalledTimes(1);
    expect(root.removeEntry).not.toHaveBeenCalled();
  });
  test("persists files in IndexedDB when OPFS is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    const databaseName = "slate-local-vault-fallback-test";
    const first = await createLocalVault(databaseName);

    await first.write("notes/day.md", new TextEncoder().encode("draft"));

    const reopened = await createLocalVault(databaseName);
    expect(new TextDecoder().decode(await reopened.read("notes/day.md"))).toBe(
      "draft",
    );
    expect(await reopened.list()).toEqual(["notes/day.md"]);
    await reopened.remove("notes/day.md");
    expect(await reopened.read("notes/day.md")).toBeUndefined();
  });
});
