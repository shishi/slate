import { expect, test, vi } from "vitest";
import { reportTiming } from "../../../../../shared/test-timing";
import type { MarkdownEdit } from "./markdown-editing";
import {
  applyMarkdownTableEdit,
  type MarkdownTableCommand,
} from "./markdown-table";

function materialize(source: string, edit: MarkdownEdit): string {
  return [...edit.changes]
    .sort((left, right) => right.from - left.from)
    .reduce(
      (value, change) =>
        `${value.slice(0, change.from)}${change.insert}${value.slice(change.to)}`,
      source,
    );
}

function apply(
  source: string,
  cursor: number,
  command: MarkdownTableCommand,
): { result: string; edit: MarkdownEdit } {
  const edit = applyMarkdownTableEdit(
    source,
    { from: cursor, to: cursor },
    command,
  );
  if (!edit) throw new Error(`table command was not applied: ${command}`);
  return { result: materialize(source, edit), edit };
}

function rowCells(source: string, row: number): string[] {
  const line = source.split("\n")[row]?.trim() ?? "";
  return line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

const table = [
  "| A | B | C |",
  "| --- | --- | --- |",
  "| a1 | b1 | c1 |",
  "| a2 | b2 | c2 |",
].join("\n");

test("inserts a formatted two-column table and selects its first heading", () => {
  const { result, edit } = apply("Before\nAfter", 7, "insert-table");
  expect(result).toBe(
    "Before\n| 列 1 | 列 2 |\n| ---- | ---- |\n| 内容 | 内容 |\nAfter",
  );
  expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe("列 1");
});

test("keeps selected text as table body content", () => {
  const source = "Keep this";
  const edit = applyMarkdownTableEdit(
    source,
    { from: 0, to: source.length },
    "insert-table",
  );
  if (!edit) throw new Error("table was not inserted");
  const result = materialize(source, edit);
  expect(rowCells(result, 2)).toEqual(["Keep this", ""]);
  expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe(
    "Keep this",
  );
});

test("formats uneven cells while retaining alignment", () => {
  const source = "| Name|Value |\n|-|-:|\n|Alice| 10|";
  const { result, edit } = apply(source, source.indexOf("10"), "format-table");
  expect(result).toBe(
    "| Name  | Value |\n| ----- | ----: |\n| Alice | 10    |",
  );
  expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe("10");
});

test("does not split escaped pipes, including inside inline code", () => {
  const source = "| A | B |\n| --- | --- |\n| a\\|x | `b\\|y` |";
  const { result } = apply(source, source.indexOf("b"), "format-table");
  expect(result).toBe(
    "| A    | B      |\n| ---- | ------ |\n| a\\|x | `b\\|y` |",
  );
});

test.each([
  "| A | B |\n| --- |\n| a | b |",
  "| A | B |\n| --- | --- |\n| a | b | ignored |",
  "| A | B |\n| --- | --- |\n| `a|b` | c |",
])(
  "does not rewrite a table whose columns differ from GFM semantics",
  (source) => {
    expect(
      applyMarkdownTableEdit(
        source,
        { from: source.indexOf("A"), to: source.indexOf("A") },
        "format-table",
      ),
    ).toBeNull();
  },
);

test.each([
  "```md\n| A | B |\n| --- | --- |\n| a | b |\n```",
  "    | A | B |\n    | --- | --- |\n    | a | b |",
  "---\n| A | B |\n| --- | --- |\n---\nBody",
  "<div>\n| A | B |\n| --- | --- |\n</div>",
  "<!--\n| A | B |\n| --- | --- |\n-->",
])("does not edit table-like text in a non-table Markdown block", (source) => {
  expect(
    applyMarkdownTableEdit(
      source,
      { from: source.indexOf("A"), to: source.indexOf("A") },
      "format-table",
    ),
  ).toBeNull();
});

test.each([
  {
    source: "- item\n\n  | A|B |\n  |-|-|\n  | a | b |",
    expected: "- item\n\n  | A   | B   |\n  | --- | --- |\n  | a   | b   |",
  },
  {
    source: "> | A|B |\n> |-|-|\n> | a | b |",
    expected: "> | A   | B   |\n> | --- | --- |\n> | a   | b   |",
  },
])(
  "preserves Markdown container prefixes while formatting",
  ({ source, expected }) => {
    const { result } = apply(source, source.indexOf("a"), "format-table");
    expect(result).toBe(expected);
  },
);

test("aligns Japanese, emoji, and combining graphemes by display width", () => {
  const source = "| 日本 | é |\n| --- | --- |\n| 長い値 | 😀 |";
  const { result } = apply(source, source.indexOf("😀"), "format-table");
  expect(result).toBe("| 日本   | é   |\n| ------ | --- |\n| 長い値 | 😀  |");
});

test("treats flag and keycap graphemes as two columns", () => {
  const source = "| A | B |\n| --- | --- |\n| 🇯🇵🇯🇵 | 1️⃣1️⃣ |";
  const { result } = apply(source, source.indexOf("🇯🇵"), "format-table");
  expect(result).toBe("| A    | B    |\n| ---- | ---- |\n| 🇯🇵🇯🇵 | 1️⃣1️⃣ |");
});

test("formats only the table and preserves surrounding text", () => {
  const source = `Intro\n\n${table}\n\nOutro`;
  const { result } = apply(source, source.indexOf("b1"), "format-table");
  expect(result).toMatch(/^Intro\n\n\|/);
  expect(result).toMatch(/\|\n\nOutro$/);
});

test.each<{
  command: MarkdownTableCommand;
  cursor: string;
  expectedBody: string[][];
}>([
  {
    command: "table-row-before",
    cursor: "b2",
    expectedBody: [
      ["a1", "b1", "c1"],
      ["", "", ""],
      ["a2", "b2", "c2"],
    ],
  },
  {
    command: "table-row-after",
    cursor: "b2",
    expectedBody: [
      ["a1", "b1", "c1"],
      ["a2", "b2", "c2"],
      ["", "", ""],
    ],
  },
  {
    command: "table-row-delete",
    cursor: "b2",
    expectedBody: [["a1", "b1", "c1"]],
  },
  {
    command: "table-row-up",
    cursor: "b2",
    expectedBody: [
      ["a2", "b2", "c2"],
      ["a1", "b1", "c1"],
    ],
  },
  {
    command: "table-row-down",
    cursor: "b1",
    expectedBody: [
      ["a2", "b2", "c2"],
      ["a1", "b1", "c1"],
    ],
  },
])(
  "applies $command to the active body row",
  ({ command, cursor, expectedBody }) => {
    const { result } = apply(table, table.indexOf(cursor), command);
    expect(
      result
        .split("\n")
        .slice(2)
        .map((_, index) => rowCells(result, index + 2)),
    ).toEqual(expectedBody);
  },
);

test.each([
  { name: "the opening pipe", source: table, cursor: 0 },
  {
    name: "list indentation before the opening pipe",
    source: "- item\n\n  | A | B |\n  | --- | --- |\n  | a | b |",
    cursor: "- item\n\n".length,
  },
  {
    name: "a blockquote marker before the opening pipe",
    source: "> | A | B |\n> | --- | --- |\n> | a | b |",
    cursor: 0,
  },
])("finds a table when the cursor is on $name", ({ source, cursor }) => {
  expect(
    applyMarkdownTableEdit(
      source,
      { from: cursor, to: cursor },
      "format-table",
    ),
  ).not.toBeNull();
});

test("formats a 20,000-row table", () => {
  const source = [
    "| A | B |",
    "| --- | --- |",
    ...Array.from({ length: 20_000 }, (_, index) => `| ${index} | value |`),
  ].join("\n");
  const startedAt = performance.now();

  const edit = applyMarkdownTableEdit(
    source,
    { from: source.length - 1, to: source.length - 1 },
    "format-table",
  );

  expect(edit).not.toBeNull();
  reportTiming("format table", performance.now() - startedAt, 2_000);
}, 10_000);

test("formats every table that fits below the editable-size warning", () => {
  const source = [
    "| A |",
    "| --- |",
    ...Array.from({ length: 150_000 }, (_, index) => `| ${index} |`),
  ].join("\n");
  expect(new TextEncoder().encode(source).byteLength).toBeLessThan(
    10 * 1024 * 1024,
  );
  const originalMax = Math.max;
  const maxSpy = vi.spyOn(Math, "max").mockImplementation((...values) => {
    if (values.length > 100_000) {
      throw new RangeError("browser variadic argument limit exceeded");
    }
    return originalMax(...values);
  });
  let edit: MarkdownEdit | null | undefined;

  try {
    edit = applyMarkdownTableEdit(
      source,
      { from: source.length - 1, to: source.length - 1 },
      "format-table",
    );
  } finally {
    maxSpy.mockRestore();
  }
  expect(edit).not.toBeNull();
  if (!edit) throw new Error("large table was not formatted");
  expect(edit.changes[0]?.insert).toContain("| 149999 |");
}, 20_000);

test.each<{
  command: MarkdownTableCommand;
  expectedHeader: string[];
  expectedFirstRow: string[];
}>([
  {
    command: "table-column-before",
    expectedHeader: ["A", "列", "B", "C"],
    expectedFirstRow: ["a1", "", "b1", "c1"],
  },
  {
    command: "table-column-after",
    expectedHeader: ["A", "B", "列", "C"],
    expectedFirstRow: ["a1", "b1", "", "c1"],
  },
  {
    command: "table-column-delete",
    expectedHeader: ["A", "C"],
    expectedFirstRow: ["a1", "c1"],
  },
  {
    command: "table-column-left",
    expectedHeader: ["B", "A", "C"],
    expectedFirstRow: ["b1", "a1", "c1"],
  },
  {
    command: "table-column-right",
    expectedHeader: ["A", "C", "B"],
    expectedFirstRow: ["a1", "c1", "b1"],
  },
])(
  "applies $command to the active column",
  ({ command, expectedHeader, expectedFirstRow }) => {
    const { result } = apply(table, table.indexOf("b1"), command);
    expect(rowCells(result, 0)).toEqual(expectedHeader);
    expect(rowCells(result, 2)).toEqual(expectedFirstRow);
  },
);

test.each<{
  command: MarkdownTableCommand;
  separator: string;
}>([
  { command: "table-align-left", separator: ":--" },
  { command: "table-align-center", separator: ":-:" },
  { command: "table-align-right", separator: "--:" },
])("applies $command to the active column", ({ command, separator }) => {
  const { result } = apply(table, table.indexOf("b1"), command);
  expect(rowCells(result, 1)).toEqual(["---", separator, "---"]);
});

test("does not mutate text when a structural command is outside a table", () => {
  expect(
    applyMarkdownTableEdit("plain text", { from: 2, to: 2 }, "table-row-after"),
  ).toBeNull();
});

test.each<{
  command: MarkdownTableCommand;
  cursor: string;
}>([
  { command: "table-row-up", cursor: "b1" },
  { command: "table-row-down", cursor: "b2" },
  { command: "table-column-left", cursor: "A" },
  { command: "table-column-right", cursor: "C" },
])(
  "does not apply $command beyond the table boundary",
  ({ command, cursor }) => {
    expect(
      applyMarkdownTableEdit(
        table,
        { from: table.indexOf(cursor), to: table.indexOf(cursor) },
        command,
      ),
    ).toBeNull();
  },
);
