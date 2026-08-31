import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

describe("Linux runtime contract", () => {
  test("requires and verifies every GNU mv capability used for atomic mutations", async () => {
    const [readme, containerfile] = await Promise.all([
      readFile(new URL("../README.md", import.meta.url), "utf8"),
      readFile(new URL("../Containerfile", import.meta.url), "utf8"),
    ]);

    expect(readme).toContain("GNU coreutils 9.5 以上");
    expect(containerfile).toContain("mv --help | grep -q -- '--no-copy'");
    expect(containerfile).toContain("mv --help | grep -q -- '--exchange'");
  });
});
