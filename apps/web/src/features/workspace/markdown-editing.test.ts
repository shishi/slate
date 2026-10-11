import { describe, expect, test } from "vitest";
import {
  applyMarkdownEdit,
  type MarkdownEdit,
  type MarkdownEditCommand,
} from "./markdown-editing";

function materialize(source: string, edit: MarkdownEdit): string {
  return [...edit.changes]
    .sort((left, right) => right.from - left.from)
    .reduce(
      (value, change) =>
        `${value.slice(0, change.from)}${change.insert}${value.slice(change.to)}`,
      source,
    );
}

test("wraps, selects, and toggles inline Markdown", () => {
  const bold = applyMarkdownEdit("hello", { from: 0, to: 5 }, "bold");
  expect(materialize("hello", bold)).toBe("**hello**");
  expect(bold.selection).toEqual({ anchor: 2, head: 7 });

  const unwrapped = applyMarkdownEdit("**hello**", { from: 2, to: 7 }, "bold");
  expect(materialize("**hello**", unwrapped)).toBe("hello");
  expect(unwrapped.selection).toEqual({ anchor: 0, head: 5 });

  const placeholder = applyMarkdownEdit("", { from: 0, to: 0 }, "italic");
  expect(materialize("", placeholder)).toBe("*斜体*");
  expect(placeholder.selection).toEqual({ anchor: 1, head: 3 });
});

test("uses delimiters that remain valid inside words and around backticks", () => {
  const italic = applyMarkdownEdit("foobar", { from: 1, to: 3 }, "italic");
  expect(materialize("foobar", italic)).toBe("f*oo*bar");

  const code = applyMarkdownEdit("a`b", { from: 0, to: 3 }, "inline-code");
  expect(materialize("a`b", code)).toBe("``a`b``");

  const bounded = applyMarkdownEdit("`foo`", { from: 0, to: 5 }, "inline-code");
  const boundedResult = materialize("`foo`", bounded);
  expect(boundedResult).toBe("`` `foo` ``");
  expect(
    boundedResult.slice(bounded.selection.anchor, bounded.selection.head),
  ).toBe("`foo`");

  const single = applyMarkdownEdit("`", { from: 0, to: 1 }, "inline-code");
  const singleResult = materialize("`", single);
  expect(singleResult).toBe("`` ` ``");
  expect(
    singleResult.slice(single.selection.anchor, single.selection.head),
  ).toBe("`");
});

test.each<{
  command: MarkdownEditCommand;
  expected: string;
}>([
  { command: "strikethrough", expected: "~~value~~" },
  { command: "highlight", expected: "==value==" },
  { command: "inline-code", expected: "`value`" },
  { command: "inline-math", expected: "$value$" },
])("wraps a selection with $command", ({ command, expected }) => {
  const edit = applyMarkdownEdit("value", { from: 0, to: 5 }, command);
  const result = materialize("value", edit);
  expect(result).toBe(expected);
  expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe(
    "value",
  );
});

test.each<{
  command: MarkdownEditCommand;
  expected: string;
}>([
  { command: "heading-3", expected: "### Title\nBody" },
  { command: "blockquote", expected: "> Title\n> Body" },
  { command: "bullet-list", expected: "- Title\n- Body" },
  { command: "ordered-list", expected: "1. Title\n2. Body" },
  { command: "task-list", expected: "- [ ] Title\n- [ ] Body" },
])("applies $command to complete selected lines", ({ command, expected }) => {
  const source = "## Title\nBody";
  const edit = applyMarkdownEdit(
    source,
    { from: 0, to: source.length },
    command,
  );
  expect(materialize(source, edit)).toBe(expected);
});

test("keeps four-space nesting and replaces an existing nested marker", () => {
  const source = "    Nested";
  const inserted = applyMarkdownEdit(
    source,
    { from: 0, to: source.length },
    "task-list",
  );
  expect(materialize(source, inserted)).toBe("    - [ ] Nested");

  const task = "    - [x] Done";
  const replaced = applyMarkdownEdit(
    task,
    { from: 0, to: task.length },
    "bullet-list",
  );
  expect(materialize(task, replaced)).toBe("    - Done");
});

test("switches between task and plain list markers and toggles a list off", () => {
  const task = "- [x] Done";
  const plainList = applyMarkdownEdit(
    task,
    { from: 0, to: task.length },
    "bullet-list",
  );
  expect(materialize(task, plainList)).toBe("- Done");

  const list = "- One\n- Two";
  const toggled = applyMarkdownEdit(
    list,
    { from: 0, to: list.length },
    "bullet-list",
  );
  expect(materialize(list, toggled)).toBe("One\nTwo");
});

test.each<{
  command: MarkdownEditCommand;
  expected: string;
}>([
  { command: "heading-2", expected: "  ## Nested" },
  { command: "blockquote", expected: "  > Nested" },
  { command: "bullet-list", expected: "  - Nested" },
  { command: "ordered-list", expected: "  1. Nested" },
  { command: "task-list", expected: "  - [ ] Nested" },
])("keeps indentation before the $command marker", ({ command, expected }) => {
  const source = "  Nested";
  const edit = applyMarkdownEdit(
    source,
    { from: 0, to: source.length },
    command,
  );
  expect(materialize(source, edit)).toBe(expected);
});

describe("block helpers", () => {
  test("keeps every selected paragraph inside a callout", () => {
    const source = "first paragraph\n\nsecond paragraph";
    const edit = applyMarkdownEdit(
      source,
      { from: 0, to: source.length },
      "callout",
    );
    const result = materialize(source, edit);
    expect(result).toBe(
      "> [!NOTE] 見出し\n> first paragraph\n> \n> second paragraph",
    );
    expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe(
      "> first paragraph\n> \n> second paragraph",
    );
  });

  test.each<{
    command: MarkdownEditCommand;
    expected: string;
    selected: string;
  }>([
    {
      command: "callout",
      expected: "> [!NOTE] 見出し\n> 内容",
      selected: "内容",
    },
    {
      command: "code-block",
      expected: "```\nコード\n```",
      selected: "コード",
    },
    {
      command: "math-block",
      expected: "$$\n数式\n$$",
      selected: "数式",
    },
    {
      command: "mermaid",
      expected: "```mermaid\nflowchart TD\n  A --> B\n```",
      selected: "flowchart TD\n  A --> B",
    },
  ])(
    "inserts $command with an editable body",
    ({ command, expected, selected }) => {
      const edit = applyMarkdownEdit("", { from: 0, to: 0 }, command);
      const result = materialize("", edit);
      expect(result).toBe(expected);
      expect(edit.selection.head).toBeLessThanOrEqual(result.length);
      expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe(
        selected,
      );
    },
  );

  test("inserts a unique footnote reference and definition", () => {
    const source = "Text[^1]";
    const edit = applyMarkdownEdit(
      source,
      { from: source.length, to: source.length },
      "footnote",
    );
    const result = materialize(source, edit);
    expect(result).toBe("Text[^1][^2]\n\n[^2]: 脚注");
    expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe(
      "脚注",
    );
  });

  test("appends a footnote definition when the reference is inserted mid-document", () => {
    const source = "Word here.\nTail";
    const edit = applyMarkdownEdit(source, { from: 0, to: 4 }, "footnote");
    const result = materialize(source, edit);
    expect(result).toBe("Word[^1] here.\nTail\n\n[^1]: 脚注");
    expect(result.slice(edit.selection.anchor, edit.selection.head)).toBe(
      "脚注",
    );
  });
});
