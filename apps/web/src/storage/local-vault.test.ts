// @vitest-environment node

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createLocalVault } from "./local-vault";

afterEach(() => vi.unstubAllGlobals());

describe("createLocalVault", () => {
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
