import { describe, expect, it, vi } from "vitest";
import { Document } from "yaml";

import {
  addFrontmatterListItem,
  addFrontmatterProperty,
  convertFrontmatterProperty,
  deleteFrontmatterListItem,
  deleteFrontmatterProperty,
  type FrontmatterPatchResult,
  type FrontmatterProperty,
  parseFrontmatterProperties,
  renameFrontmatterProperty,
  setFrontmatterListItem,
  setFrontmatterProperty,
} from "./frontmatter-properties";

function property(source: string, key: string): FrontmatterProperty {
  const model = parseFrontmatterProperties(source);
  if (model.status !== "valid")
    throw new Error(`Expected valid model for ${key}`);
  const found = model.properties.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`Missing property ${key}`);
  return found;
}

function patched(result: FrontmatterPatchResult): string {
  if (!result.ok) throw new Error(`Expected patch, got ${result.reason}`);
  return result.source;
}

it("edits a registered text property containing a date without imposing a date control", () => {
  const source = "---\ndue: 2026-10-04\n---\nbody";
  expect(
    patched(
      setFrontmatterProperty(
        source,
        property(source, "due"),
        { kind: "text", value: "any text" },
        { due: "text" },
      ),
    ),
  ).toContain("due: any text");
});

it("previews explicit scalar/list conversion while preserving other YAML, comments and body", () => {
  const source =
    '---\r\nscore: "12" # retain\r\ntitle: keep\r\n---\r\nBody\r\nMixed\n';
  const number = patched(
    convertFrontmatterProperty(source, property(source, "score"), "number"),
  );
  expect(property(number, "score")).toMatchObject({
    kind: "number",
    value: 12,
  });
  expect(number).toContain("# retain\r\ntitle: keep\r\n---\r\nBody\r\nMixed\n");
  const list = patched(
    convertFrontmatterProperty(number, property(number, "score"), "list"),
  );
  expect(property(list, "score")).toMatchObject({
    kind: "list",
    items: [{ kind: "number", value: 12 }],
  });
  expect(
    convertFrontmatterProperty(
      source.replace('"12"', '"unknown"'),
      property(source.replace('"12"', '"unknown"'), "score"),
      "number",
    ),
  ).toMatchObject({ ok: false, reason: "unsupported_value" });
});

describe("parseFrontmatterProperties", () => {
  it("parses an empty start-of-document frontmatter mapping", () => {
    expect(parseFrontmatterProperties("---\n---\n# Body\n")).toEqual({
      status: "valid",
      properties: [],
    });
  });

  it("reports no frontmatter when a delimiter appears only in the body", () => {
    expect(
      parseFrontmatterProperties("# Body\n\n---\ntitle: later\n---\n"),
    ).toEqual({
      status: "absent",
      properties: [],
    });
  });

  it("accepts a BOM and CRLF without changing the empty model", () => {
    expect(parseFrontmatterProperties("\ufeff---\r\n---\r\nBody\r\n")).toEqual({
      status: "valid",
      properties: [],
    });
  });

  it("reports an unclosed start delimiter at its known source position", () => {
    expect(parseFrontmatterProperties("---\ntitle: open\n")).toEqual({
      status: "invalid",
      line: 1,
      column: 1,
    });
  });

  it("reports the first duplicate key at its Markdown source position", () => {
    expect(
      parseFrontmatterProperties("---\ndup: 1\ndup: 2\n---\nBody\n"),
    ).toEqual({ status: "invalid", line: 3, column: 1 });
  });

  it("reports a malformed YAML position without inventing a fallback", () => {
    expect(parseFrontmatterProperties("---\nbroken: [one\n---\n")).toEqual({
      status: "invalid",
      line: 3,
      column: 1,
    });
  });

  it("rejects a non-mapping root at the root node position", () => {
    expect(parseFrontmatterProperties("---\n- one\n- two\n---\n")).toEqual({
      status: "invalid",
      line: 2,
      column: 1,
    });
  });

  it("infers supported scalars and preserves their typed values", () => {
    const model = parseFrontmatterProperties(`---
plain: hello
quoted: "Hello world"
count: 42.5
enabled: true
date: 2026-08-29
datetime: "2026-08-29T10:20:30+09:00"
link: "[[Folder/Note#Heading|Alias]]"
---
`);

    expect(model).toMatchObject({
      status: "valid",
      properties: [
        { key: "plain", kind: "text", value: "hello", raw: "hello" },
        {
          key: "quoted",
          kind: "text",
          value: "Hello world",
          raw: '"Hello world"',
        },
        { key: "count", kind: "number", value: 42.5, raw: "42.5" },
        { key: "enabled", kind: "boolean", value: true, raw: "true" },
        {
          key: "date",
          kind: "date",
          value: "2026-08-29",
          raw: "2026-08-29",
        },
        {
          key: "datetime",
          kind: "datetime",
          value: "2026-08-29T10:20:30+09:00",
        },
        {
          key: "link",
          kind: "link",
          value: "[[Folder/Note#Heading|Alias]]",
        },
      ],
    });
  });

  it("retains list item kinds for flow, block, and empty sequences", () => {
    const model = parseFrontmatterProperties(`---
flow: [one, 2, false, 2026-08-29, "[[Note]]"]
block:
  - alpha
  - 3
empty: []
---
`);

    expect(model).toMatchObject({
      status: "valid",
      properties: [
        {
          key: "flow",
          kind: "list",
          items: [
            { kind: "text", value: "one", raw: "one" },
            { kind: "number", value: 2, raw: "2" },
            { kind: "boolean", value: false, raw: "false" },
            { kind: "date", value: "2026-08-29" },
            { kind: "link", value: "[[Note]]" },
          ],
        },
        {
          key: "block",
          kind: "list",
          items: [
            { kind: "text", value: "alpha" },
            { kind: "number", value: 3 },
          ],
        },
        { key: "empty", kind: "list", items: [] },
      ],
    });
  });

  it("keeps source order while ignoring surrounding comments", () => {
    const model = parseFrontmatterProperties(`---
# before title
title: "Hello" # after title
# before priority
priority: 1
---
`);

    expect(model.status).toBe("valid");
    if (model.status !== "valid") return;
    expect(model.properties.map(({ key }) => key)).toEqual([
      "title",
      "priority",
    ]);
  });

  it("keeps unsafe YAML nodes visible and read-only without resolving aliases", () => {
    const model = parseFrontmatterProperties(`---
nested_map:
  child: value
nested_list:
  - [one]
nullish: null
nan: .nan
anchor: &base hello
alias: *base
unresolved: *missing
tagged: !thing hello
---
`);

    expect(model).toMatchObject({
      status: "valid",
      properties: [
        { key: "nested_map", kind: "unsupported", readOnly: true },
        { key: "nested_list", kind: "unsupported", readOnly: true },
        { key: "nullish", kind: "unsupported", raw: "null", readOnly: true },
        { key: "nan", kind: "unsupported", raw: ".nan", readOnly: true },
        {
          key: "anchor",
          kind: "unsupported",
          raw: "&base hello",
          readOnly: true,
        },
        { key: "alias", kind: "unsupported", raw: "*base", readOnly: true },
        {
          key: "unresolved",
          kind: "unsupported",
          raw: "*missing",
          readOnly: true,
        },
        {
          key: "tagged",
          kind: "unsupported",
          raw: "!thing hello",
          readOnly: true,
        },
      ],
    });
  });

  it("marks only exact managed names read-only even with malformed values", () => {
    const model = parseFrontmatterProperties(`---
created_at:
  malformed: true
updated_at: 42
Created_at: editable
---
`);

    expect(model).toMatchObject({
      status: "valid",
      properties: [
        {
          key: "created_at",
          kind: "unsupported",
          managed: true,
          readOnly: true,
        },
        {
          key: "updated_at",
          kind: "number",
          managed: true,
          readOnly: true,
        },
        {
          key: "Created_at",
          kind: "text",
          managed: false,
          readOnly: false,
        },
      ],
    });
  });

  it("does not coerce invalid specialized strings or unsupported list members", () => {
    const model = parseFrontmatterProperties(`---
invalid_date: 2026-02-30
missing_zone: 2026-08-29T10:20:30
block: |
  literal text
null_list: [one, null]
alias_list: [one, *missing]
tagged_list: [one, !thing two]
---
`);

    expect(model).toMatchObject({
      status: "valid",
      properties: [
        { key: "invalid_date", kind: "text", value: "2026-02-30" },
        {
          key: "missing_zone",
          kind: "text",
          value: "2026-08-29T10:20:30",
        },
        { key: "block", kind: "text", value: "literal text\n" },
        { key: "null_list", kind: "unsupported", readOnly: true },
        { key: "alias_list", kind: "unsupported", readOnly: true },
        { key: "tagged_list", kind: "unsupported", readOnly: true },
      ],
    });
  });

  it("validates four-digit years without JavaScript's 0-99 year correction", () => {
    const model = parseFrontmatterProperties(`---
leap_year_zero: 0000-02-29
invalid_year_zero: 0000-02-30
leap_datetime: 0000-02-29T23:59:59Z
---
`);

    expect(model).toMatchObject({
      status: "valid",
      properties: [
        { key: "leap_year_zero", kind: "date", value: "0000-02-29" },
        {
          key: "invalid_year_zero",
          kind: "text",
          value: "0000-02-30",
        },
        {
          key: "leap_datetime",
          kind: "datetime",
          value: "0000-02-29T23:59:59Z",
        },
      ],
    });
  });

  it("requires a nonempty link target and nonempty optional alias", () => {
    const model = parseFrontmatterProperties(`---
empty_target: "[[|Alias]]"
empty_alias: "[[Note|]]"
multiple_aliases: "[[Note|One|Two]]"
---
`);

    expect(model).toMatchObject({
      status: "valid",
      properties: [
        { key: "empty_target", kind: "text", value: "[[|Alias]]" },
        { key: "empty_alias", kind: "text", value: "[[Note|]]" },
        {
          key: "multiple_aliases",
          kind: "text",
          value: "[[Note|One|Two]]",
        },
      ],
    });
  });

  it("rejects a non-string mapping key at its source position", () => {
    expect(parseFrontmatterProperties("---\n1: value\n---\n")).toEqual({
      status: "invalid",
      line: 2,
      column: 1,
    });
  });

  it("reports a later complex key at the key node rather than the mapping root", () => {
    expect(
      parseFrontmatterProperties(
        "---\nvalid: one\n? [complex]\n: value\n---\n",
      ),
    ).toEqual({ status: "invalid", line: 3, column: 3 });
  });
});

describe("scalar frontmatter patches", () => {
  it("adds the first property with the source BOM/newline and leaves the body exact", () => {
    const source = "\ufeff# Body\r\n\r\n---\r\nlater body delimiter\r\n";

    expect(
      patched(
        addFrontmatterProperty(source, "title", {
          kind: "text",
          value: "Hello",
        }),
      ),
    ).toBe(
      "\ufeff---\r\ntitle: Hello\r\n---\r\n# Body\r\n\r\n---\r\nlater body delimiter\r\n",
    );
  });

  it("adds an explicitly typed link without fabricating managed timestamps", () => {
    const output = patched(
      addFrontmatterProperty("Body\n", "related", {
        kind: "link",
        value: "[[Folder/Note|Alias]]",
      }),
    );

    expect(output).toBe('---\nrelated: "[[Folder/Note|Alias]]"\n---\nBody\n');
    expect(output).not.toContain("created_at");
    expect(output).not.toContain("updated_at");
  });

  it("updates a scalar in place while preserving style, comments, order, and body", () => {
    const source = `---
# title comment
title: "Hello" # inline
priority: 1
---
Body
---
later
`;

    expect(
      patched(
        setFrontmatterProperty(source, property(source, "title"), {
          kind: "text",
          value: "World",
        }),
      ),
    ).toBe(`---
# title comment
title: "World" # inline
priority: 1
---
Body
---
later
`);
  });

  it("renames a property without changing its value or position", () => {
    const source = `---
first: 1
# title comment
title: "Hello" # inline
last: true
---
Body
`;

    expect(
      patched(
        renameFrontmatterProperty(source, property(source, "title"), "name"),
      ),
    ).toBe(`---
first: 1
# title comment
name: "Hello" # inline
last: true
---
Body
`);
  });

  it("deletes only the selected non-managed property", () => {
    const source = "---\nkeep: one\nremove: two\nlast: 3\n---\nBody\n";

    expect(
      patched(deleteFrontmatterProperty(source, property(source, "remove"))),
    ).toBe("---\nkeep: one\nlast: 3\n---\nBody\n");
  });

  it("keeps the document tail comment when deleting the last property", () => {
    const source = "---\na: 1\n# keep tail\n---\nBody\n";
    const output = patched(
      deleteFrontmatterProperty(source, property(source, "a")),
    );

    expect(output).toContain("# keep tail");
    expect(output).toMatch(/^---\n\{\}\n(?:\n)?# keep tail\n---\n/);
    expect(output.endsWith("Body\n")).toBe(true);
  });

  it("sets and adds supported properties without resolving an unrelated alias", () => {
    const source =
      "---\nunresolved: *missing\ntitle: Hello\n---\nBody\n---\nlater\n";

    expect(
      patched(
        setFrontmatterProperty(source, property(source, "title"), {
          kind: "text",
          value: "World",
        }),
      ),
    ).toBe("---\nunresolved: *missing\ntitle: World\n---\nBody\n---\nlater\n");
    expect(
      patched(
        addFrontmatterProperty(source, "priority", {
          kind: "number",
          value: 2,
        }),
      ),
    ).toBe(
      "---\nunresolved: *missing\ntitle: Hello\npriority: 2\n---\nBody\n---\nlater\n",
    );
  });

  it("returns a typed refusal when the YAML serializer fails", () => {
    const source = "---\ntitle: Hello\n---\nBody\n";
    const title = property(source, "title");
    const serializer = vi
      .spyOn(Document.prototype, "toString")
      .mockImplementation(() => {
        throw new Error("serializer failed");
      });

    try {
      expect(
        setFrontmatterProperty(source, title, {
          kind: "text",
          value: "World",
        }),
      ).toEqual({ ok: false, reason: "serialization_failed" });
    } finally {
      serializer.mockRestore();
    }
  });

  it("refuses invalid source, duplicate destinations, and managed writes", () => {
    const valid =
      "---\ncreated_at: malformed\ntitle: Hello\nother: value\n---\n";

    expect(
      addFrontmatterProperty("---\nopen: true\n", "title", {
        kind: "text",
        value: "Hello",
      }),
    ).toEqual({ reason: "invalid_source", ok: false, line: 1, column: 1 });
    expect(
      addFrontmatterProperty(valid, "title", { kind: "text", value: "Again" }),
    ).toEqual({ reason: "duplicate_key", ok: false });
    expect(
      renameFrontmatterProperty(valid, property(valid, "title"), "other"),
    ).toEqual({ reason: "duplicate_key", ok: false });
    expect(
      setFrontmatterProperty(valid, property(valid, "created_at"), {
        kind: "text",
        value: "changed",
      }),
    ).toEqual({ reason: "managed_property", ok: false });
    expect(
      deleteFrontmatterProperty(valid, property(valid, "created_at")),
    ).toEqual({ reason: "managed_property", ok: false });
  });

  it("refuses unsupported values, type conversion, stale identity, and missing identity", () => {
    const original = "---\ntitle: Hello\nnested:\n  child: value\n---\n";
    const stale = property(original, "title");
    const changed = "---\ntitle: Changed\nnested:\n  child: value\n---\n";

    expect(
      setFrontmatterProperty(original, property(original, "nested"), {
        kind: "text",
        value: "flattened",
      }),
    ).toEqual({ reason: "unsupported_value", ok: false });
    expect(
      setFrontmatterProperty(original, property(original, "title"), {
        kind: "text",
        value: "2026-08-29",
      }),
    ).toEqual({ reason: "unsupported_value", ok: false });
    expect(
      setFrontmatterProperty(changed, stale, { kind: "text", value: "World" }),
    ).toEqual({ reason: "stale_property", ok: false });
    expect(
      deleteFrontmatterProperty(changed, {
        key: "missing",
        identity: stale.identity,
      }),
    ).toEqual({ reason: "missing_property", ok: false });
  });

  it("refuses creating managed names and renaming or deleting unsupported values", () => {
    const source = "---\ntitle: Hello\nnested:\n  child: value\n---\n";

    expect(
      addFrontmatterProperty(source, "created_at", {
        kind: "datetime",
        value: "2026-08-29T10:20:30Z",
      }),
    ).toEqual({ reason: "managed_property", ok: false });
    expect(
      renameFrontmatterProperty(
        source,
        property(source, "title"),
        "updated_at",
      ),
    ).toEqual({ reason: "managed_property", ok: false });
    expect(
      renameFrontmatterProperty(source, property(source, "nested"), "renamed"),
    ).toEqual({ reason: "unsupported_value", ok: false });
    expect(
      deleteFrontmatterProperty(source, property(source, "nested")),
    ).toEqual({ reason: "unsupported_value", ok: false });
  });

  it("accepts the same property identity after an unrelated property changes", () => {
    const original = "---\ntitle: Hello\npriority: 1\n---\n";
    const changed = "---\ntitle: Hello\npriority: 2\n---\n";

    expect(
      patched(
        setFrontmatterProperty(changed, property(original, "title"), {
          kind: "text",
          value: "World",
        }),
      ),
    ).toBe("---\ntitle: World\npriority: 2\n---\n");
  });
});

describe("list item patches", () => {
  it("sets one flow-list item without changing unrelated items or the body", () => {
    const source =
      "---\ntags: [one, 2, true]\nkeep: value\n---\nBody\n---\nlater\n";
    const tags = property(source, "tags");
    if (tags.kind !== "list") throw new Error("Expected list");

    expect(
      patched(
        setFrontmatterListItem(
          source,
          tags,
          { index: 1, identity: tags.items[1]?.identity ?? "" },
          { kind: "number", value: 3 },
        ),
      ),
    ).toBe("---\ntags: [ one, 3, true ]\nkeep: value\n---\nBody\n---\nlater\n");
  });

  it("appends one block-list item and preserves BOM, CRLF, and body bytes", () => {
    const source =
      "\ufeff---\r\ntags:\r\n  - one\r\n  - two\r\n---\r\nBody\r\n---\r\nlater\r\n";

    expect(
      patched(
        addFrontmatterListItem(source, property(source, "tags"), {
          kind: "text",
          value: "three",
        }),
      ),
    ).toBe(
      "\ufeff---\r\ntags:\r\n  - one\r\n  - two\r\n  - three\r\n---\r\nBody\r\n---\r\nlater\r\n",
    );
  });

  it("deletes only the selected list item", () => {
    const source = "---\ntags: [one, 2, true]\n---\nBody\n";
    const tags = property(source, "tags");
    if (tags.kind !== "list") throw new Error("Expected list");

    expect(
      patched(
        deleteFrontmatterListItem(source, tags, {
          index: 1,
          identity: tags.items[1]?.identity ?? "",
        }),
      ),
    ).toBe("---\ntags: [ one, true ]\n---\nBody\n");
  });

  it("refuses managed, unsupported, and implicit list-item conversions", () => {
    const source = `---
created_at: [one]
nested:
  - [one]
tags: [one]
---
`;
    const tags = property(source, "tags");
    if (tags.kind !== "list") throw new Error("Expected list");

    expect(
      addFrontmatterListItem(source, property(source, "created_at"), {
        kind: "text",
        value: "two",
      }),
    ).toEqual({ reason: "managed_property", ok: false });
    expect(
      addFrontmatterListItem(source, property(source, "nested"), {
        kind: "text",
        value: "two",
      }),
    ).toEqual({ reason: "unsupported_value", ok: false });
    expect(
      setFrontmatterListItem(
        source,
        tags,
        { index: 0, identity: tags.items[0]?.identity ?? "" },
        { kind: "text", value: "2026-08-29" },
      ),
    ).toEqual({ reason: "unsupported_value", ok: false });
  });

  it("refuses stale property/item identities and a missing item", () => {
    const original = "---\ntags: [one, two]\n---\n";
    const originalTags = property(original, "tags");
    if (originalTags.kind !== "list") throw new Error("Expected list");
    const changed = "---\ntags: [one, changed]\n---\n";
    const changedTags = property(changed, "tags");
    if (changedTags.kind !== "list") throw new Error("Expected list");

    expect(
      addFrontmatterListItem(changed, originalTags, {
        kind: "text",
        value: "three",
      }),
    ).toEqual({ reason: "stale_property", ok: false });
    expect(
      deleteFrontmatterListItem(changed, changedTags, {
        index: 1,
        identity: originalTags.items[1]?.identity ?? "",
      }),
    ).toEqual({ reason: "stale_list_item", ok: false });
    expect(
      deleteFrontmatterListItem(changed, changedTags, {
        index: 9,
        identity: "missing",
      }),
    ).toEqual({ reason: "missing_list_item", ok: false });
  });
});
