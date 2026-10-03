import { expect, test } from "bun:test";
import { searchVault } from "./vault-search";

test("searches graphemes, one-character queries and literal phrases with AND", () => {
  const documents = [
    {
      path: "notes/a.md",
      content: "日本語 e\u0301 👩‍💻 赤い 花",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    { path: "notes/b.md", content: "日本 花 赤い" },
    { path: "notes/c.md", content: "日本 赤い花" },
  ];
  expect(
    searchVault(documents, "日本語 é 👩‍💻").map((result) => result.path),
  ).toEqual(["notes/a.md"]);
  expect(searchVault(documents, "語").map((result) => result.path)).toEqual([
    "notes/a.md",
  ]);
  expect(
    searchVault(documents, '日本 "赤い 花"').map((result) => result.path),
  ).toEqual(["notes/a.md"]);
  expect(searchVault(documents, "赤い花").map((result) => result.path)).toEqual(
    ["notes/c.md"],
  );
  expect(searchVault(documents, '"不存在"')).toEqual([]);
});

test("ranks file name, path and body deterministically and highlights original text", () => {
  const documents = [
    {
      path: "body.md",
      content: "before ＣＡＦÉ after",
      updatedAt: "2026-01-03T00:00:00Z",
    },
    { path: "café/note.md", content: "other" },
    { path: "café.md", content: "other" },
    { path: "older.md", content: "café", updatedAt: "2026-01-01T00:00:00Z" },
  ];
  const results = searchVault(documents, "café");
  expect(results.map((result) => result.path)).toEqual([
    "café.md",
    "café/note.md",
    "body.md",
    "older.md",
  ]);
  const body = results[2];
  expect(body?.snippet.slice(body.highlightStart, body.highlightEnd)).toBe(
    "ＣＡＦÉ",
  );
});
