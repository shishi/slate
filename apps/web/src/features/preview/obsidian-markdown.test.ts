import { describe, expect, test } from "vitest";
import { parseWikiReference, resolveWikiTarget } from "./obsidian-markdown";

describe("parseWikiReference", () => {
  test.each([
    ["Note", { alias: null, heading: null, target: "Note" }],
    [
      "Folder/Note#Section|Alias",
      { alias: "Alias", heading: "Section", target: "Folder/Note" },
    ],
    [
      "#Current heading",
      { alias: null, heading: "Current heading", target: "" },
    ],
  ] as const)("parses %s", (source, expected) => {
    expect(parseWikiReference(source)).toEqual(expected);
  });

  test.each(["", "   ", "Note|", "Note#", "Note\\child"])(
    "rejects %s",
    (source) => {
      expect(parseWikiReference(source)).toBeNull();
    },
  );
});

describe("resolveWikiTarget", () => {
  const availablePaths = [
    "notes/day.md",
    "notes/Local.md",
    "projects/Unique.md",
    "Root.md",
    "other/Root.md",
    "one/Duplicate.md",
    "two/Duplicate.md",
    "_assets/pixel.png",
  ];

  test("prefers the current directory and resolves a unique basename", () => {
    expect(resolveWikiTarget("notes/day.md", "Local", availablePaths)).toBe(
      "notes/Local.md",
    );
    expect(resolveWikiTarget("notes/day.md", "Unique", availablePaths)).toBe(
      "projects/Unique.md",
    );
  });

  test("resolves explicit Vault paths and current-document headings", () => {
    expect(
      resolveWikiTarget("notes/day.md", "/_assets/pixel.png", availablePaths),
    ).toBe("_assets/pixel.png");
    expect(
      resolveWikiTarget("notes/day.md", "projects/Unique", availablePaths),
    ).toBe("projects/Unique.md");
    expect(
      resolveWikiTarget("notes/day.md", "../_assets/pixel.png", availablePaths),
    ).toBe("_assets/pixel.png");
    expect(resolveWikiTarget("notes/day.md", "", availablePaths)).toBe(
      "notes/day.md",
    );
  });

  test("does not guess an ambiguous or missing target", () => {
    expect(
      resolveWikiTarget("notes/day.md", "Duplicate", availablePaths),
    ).toBeNull();
    expect(
      resolveWikiTarget("notes/day.md", "Missing", availablePaths),
    ).toBeNull();
    expect(
      resolveWikiTarget("notes/day.md", "Root", availablePaths),
    ).toBeNull();
    expect(
      resolveWikiTarget("notes/day.md", "../../outside", availablePaths),
    ).toBeNull();
  });
});
