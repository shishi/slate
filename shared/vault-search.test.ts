import { expect, test } from "bun:test";
import { reportTiming } from "./test-timing";
import {
  regexReplacementCandidates,
  searchVault,
  VaultSearchIndex,
} from "./vault-search";

test("scopes text and regex search to a file or directory without crossing path boundaries", () => {
  const documents = [
    { path: "context/ruby.md", content: "Ruby guide" },
    { path: "context/nested/ruby.html", content: "Ruby examples" },
    { path: "context-other/ruby.md", content: "Ruby elsewhere" },
    { path: "other/context/ruby.md", content: "Ruby elsewhere" },
    { path: "context/ruby.md.bak", content: "Ruby backup" },
  ];
  for (const mode of ["text", "regex"] as const) {
    for (const path of ["context", "context/", "context///"]) {
      expect(
        searchVault(documents, "Ruby", { mode, path })
          .map((hit) => hit.path)
          .sort(),
      ).toEqual([
        "context/nested/ruby.html",
        "context/ruby.md",
        "context/ruby.md.bak",
      ]);
    }
    for (const path of ["context/ruby.md", "context/ruby.md/"]) {
      expect(
        searchVault(documents, "Ruby", { mode, path }).map((hit) => hit.path),
      ).toEqual(["context/ruby.md"]);
    }
  }
});

test("treats inline path syntax as literal search text", () => {
  const documents = [
    { path: "context/ruby.md", content: "Ruby guide" },
    { path: "elsewhere.md", content: "Ruby path:context/" },
  ];
  expect(
    searchVault(documents, "Ruby path:context/").map((hit) => hit.path),
  ).toEqual(["elsewhere.md"]);
});

test("refreshes cached search fields after edits, metadata changes and removal", () => {
  const index = new VaultSearchIndex();
  const documents = [
    { path: "note.md", content: "# before", updatedAt: "2026-01-01" },
  ];
  expect(index.search(documents, "before")).toEqual(
    searchVault(documents, "before"),
  );
  documents[0].content = "# after";
  documents[0].updatedAt = "2026-02-01";
  expect(index.search(documents, "before")).toEqual([]);
  expect(index.search(documents, "after")).toEqual(
    searchVault(documents, "after"),
  );
  documents[0].updatedAt = "2026-03-01";
  expect(index.search(documents, "after")[0]?.updatedAt).toBe("2026-03-01");
  expect(index.search([], "after")).toEqual([]);
});

test("searches ten MiB of plain text", () => {
  const content = "ordinary searchable text\n".repeat(450_000);
  const start = performance.now();
  const results = searchVault([{ path: "large.txt", content }], "searchable");
  expect(results.map((result) => result.path)).toEqual(["large.txt"]);
  reportTiming("search ten MiB", performance.now() - start, 1_000);
});

test("previews replacement captures and rejects more than 100000 candidates", () => {
  expect(
    regexReplacementCandidates(
      "👩‍💻 日本語 1234 / 日本語 5678",
      "(?P<label>日本語) (\\d{4})",
      "$<label> [$2] $$ $&",
    ),
  ).toEqual([
    {
      start: 6,
      end: 14,
      before: "日本語 1234",
      after: "日本語 [1234] $ 日本語 1234",
    },
    {
      start: 17,
      end: 25,
      before: "日本語 5678",
      after: "日本語 [5678] $ 日本語 5678",
    },
  ]);
  expect(() =>
    regexReplacementCandidates("a".repeat(100001), "a", "b"),
  ).toThrow("replacement_match_limit");
});

test("searches source with RE2 and exact file scope while rejecting unsupported expressions", () => {
  const documents = [
    { path: "one.md", content: "prefix 👩‍💻\n日本語 1234\nend" },
    { path: "two.html", content: "<p>日本語 5678</p>" },
  ];
  const results = searchVault(documents, "日本語 \\d{4}", { mode: "regex" });
  expect(results.map((result) => result.path)).toEqual(["one.md", "two.html"]);
  expect(
    results[0]?.snippet.slice(
      results[0].highlightStart,
      results[0].highlightEnd,
    ),
  ).toBe("日本語 1234");
  expect(
    searchVault(documents, "日本語 \\d{4}", {
      mode: "regex",
      path: "two.html",
    }).map((result) => result.path),
  ).toEqual(["two.html"]);
  expect(() => searchVault(documents, "(?=日本語)", { mode: "regex" })).toThrow(
    "search_pattern_invalid",
  );
  expect(() => searchVault([], "あ".repeat(1366), { mode: "regex" })).toThrow(
    "search_query_too_long",
  );
});

test("filters parsed properties and tags and searches HTML display text across markup", () => {
  const documents = [
    {
      path: "notes/alpha.md",
      content:
        "---\ntitle: Alpha search title\ntags: [work/team]\nstatus: done\nupdated_at: 2026-03-02T00:00:00Z\n---\n# Project heading\nVisible [[unused path|visible alias]] phrase and #inline/tag",
    },
    {
      path: "notes/beta.html",
      content:
        "<title>HTML title</title><h1>HTML heading</h1><p>Visible <strong>joined</strong> phrase &amp; decoded</p><script>sourceonly</script>",
    },
  ];
  expect(
    searchVault(documents, "ext:md tags:work property:status=done", {
      path: "notes",
    }).map((result) => result.path),
  ).toEqual(["notes/alpha.md"]);
  expect(
    searchVault(
      documents,
      'property:title="Alpha search title" tags:inline',
    ).map((result) => result.path),
  ).toEqual(["notes/alpha.md"]);
  expect(
    searchVault(documents, 'ext:html "joined phrase & decoded"').map(
      (result) => result.path,
    ),
  ).toEqual(["notes/beta.html"]);
  expect(
    searchVault(documents, "property:status=title", { path: "notes" }),
  ).toEqual([]);
  expect(
    searchVault(documents, '"visible alias phrase"').map(
      (result) => result.path,
    ),
  ).toEqual(["notes/alpha.md"]);
});

test("weights semantic fields above source and uses managed update dates for ties", () => {
  const documents = [
    { path: "body.md", content: "keyword" },
    { path: "heading.md", content: "# keyword" },
    { path: "property.md", content: "---\ntags: [keyword]\n---\nother" },
    { path: "keyword/place.md", content: "other" },
    { path: "title.md", content: "---\ntitle: keyword\n---\nother" },
    { path: "keyword.md", content: "other" },
    { path: "source.html", content: "<script>keyword</script><p>other</p>" },
    {
      path: "comment.md",
      content: "%%keyword%%\nother",
      updatedAt: "2030-01-01T00:00:00Z",
    },
  ];
  expect(
    searchVault(documents, "keyword").map((result) => result.path),
  ).toEqual([
    "keyword.md",
    "title.md",
    "keyword/place.md",
    "property.md",
    "heading.md",
    "body.md",
    "comment.md",
    "source.html",
  ]);
  expect(
    searchVault(
      [
        {
          path: "a.md",
          content: "---\nupdated_at: 2002-01-01T00:00:00Z\n---\ndatedphrase",
          updatedAt: "2030-01-01T00:00:00Z",
        },
        {
          path: "b.md",
          content: "---\nupdated_at: 2020-01-01T00:00:00Z\n---\ndatedphrase",
          updatedAt: "2000-01-01T00:00:00Z",
        },
      ],
      "datedphrase",
    ).map((result) => result.path),
  ).toEqual(["b.md", "a.md"]);
});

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
