import { expect, test } from "vitest";
import type { MarkdownEdit } from "./markdown-editing";
import { applyMarkdownLinkEdit } from "./markdown-link";

function materialize(source: string, edit: MarkdownEdit): string {
  return [...edit.changes]
    .sort((left, right) => right.from - left.from)
    .reduce(
      (value, change) =>
        `${value.slice(0, change.from)}${change.insert}${value.slice(change.to)}`,
      source,
    );
}

test("inserts an Obsidian wiki link with selected text as its alias", () => {
  const source = "Open Alias now";
  const edit = applyMarkdownLinkEdit(
    source,
    { from: 5, to: 10 },
    { style: "wiki", target: "notes/Target Note.md" },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("wiki link was not inserted");
  expect(materialize(source, edit)).toBe(
    "Open [[notes/Target Note|Alias]] now",
  );
  expect(edit.selection).toEqual({ anchor: 32, head: 32 });
});

test("uses an extensionless wiki target when no alias is selected", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    { style: "wiki", target: "notes/Target Note.md" },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("wiki link was not inserted");
  expect(materialize("", edit)).toBe("[[notes/Target Note]]");
});

test.each([
  ["notes/Target.markdown", "[[notes/Target.markdown]]"],
  ["notes/Target.MD", "[[notes/Target.MD]]"],
  ["/notes/Target.part.md", "[[/notes/Target.part.md]]"],
  ["/notes/Target .md", "[[/notes/Target .md]]"],
] as const)(
  "keeps the resolver-significant extension in %s",
  (target, expected) => {
    const edit = applyMarkdownLinkEdit(
      "",
      { from: 0, to: 0 },
      { style: "wiki", target },
    );

    expect(edit).not.toBeNull();
    if (!edit) throw new Error("wiki link was not inserted");
    expect(materialize("", edit)).toBe(expected);
  },
);

test("inserts a standard Markdown link with an encoded Vault path", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    { style: "markdown", target: "notes/Target Note.md" },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("Markdown link was not inserted");
  expect(materialize("", edit)).toBe("[Target Note](notes/Target%20Note.md)");
});

test.each([
  ["notes/Current.md", "notes/Target Note.md", "Target%20Note.md"],
  [
    "notes/daily/Current.md",
    "reference/Target Note.md",
    "../../reference/Target%20Note.md",
  ],
] as const)(
  "makes a Vault target relative to its source document",
  (documentPath, target, destination) => {
    const edit = applyMarkdownLinkEdit(
      "",
      { from: 0, to: 0 },
      { documentPath, style: "markdown", target },
    );

    expect(edit).not.toBeNull();
    if (!edit) throw new Error("relative Markdown link was not inserted");
    expect(materialize("", edit)).toBe(`[Target Note](${destination})`);
  },
);

test("encodes a closing parenthesis in a standard Vault destination", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    {
      documentPath: "notes/Current.md",
      style: "markdown",
      target: "notes/A).md",
    },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("Markdown link was not inserted");
  expect(materialize("", edit)).toBe("[A)](A%29.md)");
});

test("uses a standard Markdown link for an external target even when wiki is selected", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    { style: "wiki", target: "https://example.com/docs" },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("external link was not inserted");
  expect(materialize("", edit)).toBe("[docs](https://example.com/docs)");
});

test("uses a standard Markdown link for a protocol-relative external target", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    { style: "wiki", target: "//example.com/docs" },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("protocol-relative link was not inserted");
  expect(materialize("", edit)).toBe("[docs](//example.com/docs)");
});

test("keeps a URI-shaped known Vault filename internal", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    {
      documentPath: "Current.md",
      style: "wiki",
      target: "https:notes.md",
      vaultTarget: true,
    },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("Vault link was not inserted");
  expect(materialize("", edit)).toBe("[https:notes](./https%3Anotes.md)");
});

test("makes a URI-shaped root Vault filename relative from a nested document", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    {
      documentPath: "journal/Current.md",
      style: "wiki",
      target: "https:notes.md",
      vaultTarget: true,
    },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("Vault link was not inserted");
  expect(materialize("", edit)).toBe("[https:notes](../https%3Anotes.md)");
});

test.each([
  ["#Heading", "[[#Heading]]"],
  ["notes/Target.md#Heading", "[[notes/Target#Heading]]"],
] as const)(
  "keeps the wiki heading target %s navigable",
  (target, expected) => {
    const edit = applyMarkdownLinkEdit(
      "",
      { from: 0, to: 0 },
      { style: "wiki", target },
    );

    expect(edit).not.toBeNull();
    if (!edit) throw new Error("heading link was not inserted");
    expect(materialize("", edit)).toBe(expected);
  },
);

test("falls back to standard Markdown when a target cannot be represented as a wiki link", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    { style: "wiki", target: "notes/A]B.md" },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("fallback link was not inserted");
  expect(materialize("", edit)).toBe("[A\\]B](notes/A%5DB.md)");
});

test.each([
  ["notes/A|B.md", "[A|B](notes/A%7CB.md)"],
  [" notes/A.md", "[A](%20notes/A.md)"],
] as const)(
  "uses a standard link for the wiki-unsafe target %s",
  (target, expected) => {
    const edit = applyMarkdownLinkEdit(
      "",
      { from: 0, to: 0 },
      { style: "wiki", target },
    );

    expect(edit).not.toBeNull();
    if (!edit) throw new Error("fallback link was not inserted");
    expect(materialize("", edit)).toBe(expected);
  },
);

test("encodes a hash that belongs to a completed Vault filename", () => {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    { style: "wiki", target: "notes/A#B.md", vaultTarget: true },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("hash filename link was not inserted");
  expect(materialize("", edit)).toBe("[A#B](notes/A%23B.md)");
});

test("preserves a standard external URL and escapes its selected label", () => {
  const source = "[Docs]";
  const edit = applyMarkdownLinkEdit(
    source,
    { from: 0, to: source.length },
    { style: "markdown", target: "https://example.com/a b" },
  );

  expect(edit).not.toBeNull();
  if (!edit) throw new Error("external link was not inserted");
  expect(materialize(source, edit)).toBe(
    "[\\[Docs\\]](https://example.com/a%20b)",
  );
});

test("rejects an empty or multiline target", () => {
  expect(
    applyMarkdownLinkEdit(
      "",
      { from: 0, to: 0 },
      { style: "wiki", target: " " },
    ),
  ).toBeNull();
  expect(
    applyMarkdownLinkEdit(
      "",
      { from: 0, to: 0 },
      { style: "markdown", target: "a\nb" },
    ),
  ).toBeNull();
});
