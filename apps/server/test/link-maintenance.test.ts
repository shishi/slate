import { describe, expect, test } from "bun:test";
import { indexDocumentLinks } from "../src/vault/document-references";
import {
  planDocumentLinkMove,
  planDocumentLinkMoves,
} from "../src/vault/link-maintenance";

describe("planDocumentLinkMoves", () => {
  test("keeps copied root links pointed at the renamed target", () => {
    const path = "folder/current.md";
    const plan = planDocumentLinkMove({
      sourcePath: "A#B.md",
      destinationPath: "renamed.md",
      existingPaths: new Set([path, "A#B.md", "folder/A#B.md"]),
      sources: [{ kind: "markdown", path, source: "[A#B](/A%23B.md#section)" }],
    });
    expect(plan.totalOccurrences).toBe(1);
    expect(
      indexDocumentLinks(
        [
          {
            kind: "markdown",
            path,
            source: plan.files[0]?.rewrittenSource ?? "",
          },
        ],
        new Set([path, "renamed.md", "folder/A#B.md"]),
      ),
    ).toMatchObject([{ targetPath: "renamed.md" }]);
    expect(plan.files[0]?.rewrittenSource).toContain("#section)");
  });
  test("repairs HTML, embedded HTML and CSS URLs without touching comments or examples", () => {
    const html =
      '<!-- <img src="old.png"> --><img srcset="old.png 1x, old.png?large=1 2x, other.png 3x" style=\'background:url("old.png")\'><a href="old.png?a=1&amp;b=2#part">link</a><style>/* url(old.png) */ .image{background:url(old.png)}</style><script>const example="old.png"</script>';
    const css =
      '/* url(old.png) */ @import "old.png"; .image{background:url(old.png)} .literal{content:"url(old.png)"}';
    const markdown = '<img src="old.png">\n\n```html\n<img src="old.png">\n```';
    const plan = planDocumentLinkMoves({
      moves: [
        { sourcePath: "old.png", destinationPath: "assets/new image.png" },
      ],
      existingPaths: new Set([
        "old.png",
        "other.png",
        "index.html",
        "style.css",
        "note.md",
      ]),
      sources: [
        { path: "index.html", kind: "html", source: html },
        { path: "style.css", kind: "css", source: css },
        { path: "note.md", kind: "markdown", source: markdown },
      ],
      webReferences: true,
    });
    expect(plan.totalOccurrences).toBe(8);
    expect(
      plan.files.find((file) => file.path === "index.html")?.rewrittenSource,
    ).toBe(
      '<!-- <img src="old.png"> --><img srcset="assets/new%20image.png 1x, assets/new%20image.png?large=1 2x, other.png 3x" style="background:url(&quot;assets/new%20image.png&quot;)"><a href="assets/new%20image.png?a=1&amp;b=2#part">link</a><style>/* url(old.png) */ .image{background:url("assets/new%20image.png")}</style><script>const example="old.png"</script>',
    );
    expect(
      plan.files.find((file) => file.path === "style.css")?.rewrittenSource,
    ).toBe(
      '/* url(old.png) */ @import "assets/new%20image.png"; .image{background:url("assets/new%20image.png")} .literal{content:"url(old.png)"}',
    );
    expect(
      plan.files.find((file) => file.path === "note.md")?.rewrittenSource,
    ).toBe(
      '<img src="assets/new%20image.png">\n\n```html\n<img src="old.png">\n```',
    );
  });
  test("plans multiple moves against one final Vault layout", () => {
    const index = "[A](a.md) [B](b.md)";
    const a = "[B](b.md)";
    const b = "[A](a.md)";

    const plan = planDocumentLinkMoves({
      moves: [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ],
      existingPaths: new Set(["index.md", "a.md", "b.md"]),
      sources: [
        { kind: "markdown", path: "index.md", source: index },
        { kind: "markdown", path: "a.md", source: a },
        { kind: "markdown", path: "b.md", source: b },
      ],
    });

    expect(plan.files).toEqual([
      {
        path: "index.md",
        movedPath: "index.md",
        source: index,
        rewrittenSource: "[A](archive/a.md) [B](archive/b.md)",
        rewrites: [
          {
            kind: "markdown",
            oldTarget: "a.md",
            newTarget: "archive/a.md",
            occurrences: 1,
          },
          {
            kind: "markdown",
            oldTarget: "b.md",
            newTarget: "archive/b.md",
            occurrences: 1,
          },
        ],
      },
    ]);
    expect(plan.totalOccurrences).toBe(2);
  });
});

describe("planDocumentLinkMove", () => {
  test("rewrites Markdown and wiki targets without changing titles, headings, or aliases", () => {
    const source = [
      '[Target](notes/target.md?view=1#part "Title")',
      "[[notes/target#Heading|Alias]]",
      "![[notes/target|240]]",
    ].join("\n");

    const plan = planDocumentLinkMove({
      sourcePath: "notes/target.md",
      destinationPath: "archive/renamed.md",
      existingPaths: new Set(["index.md", "notes/target.md"]),
      sources: [{ kind: "markdown", path: "index.md", source }],
    });

    expect(plan.files).toEqual([
      {
        path: "index.md",
        movedPath: "index.md",
        source,
        rewrittenSource: [
          '[Target](archive/renamed.md?view=1#part "Title")',
          "[[archive/renamed#Heading|Alias]]",
          "![[archive/renamed|240]]",
        ].join("\n"),
        rewrites: [
          {
            kind: "markdown",
            oldTarget: "notes/target.md?view=1#part",
            newTarget: "archive/renamed.md?view=1#part",
            occurrences: 1,
          },
          {
            kind: "wiki",
            oldTarget: "notes/target",
            newTarget: "archive/renamed",
            occurrences: 2,
          },
        ],
      },
    ]);
    expect(plan.totalOccurrences).toBe(3);
  });

  test("recomputes links from moved sources and leaves relationships moved together unchanged", () => {
    const movedSource = [
      "[Sibling](sibling.md)",
      "[Root](../root.md)",
      "[[../root|Root]]",
    ].join("\n");

    const plan = planDocumentLinkMove({
      sourcePath: "notes",
      destinationPath: "archive/notes",
      existingPaths: new Set([
        "root.md",
        "notes/current.md",
        "notes/sibling.md",
      ]),
      sources: [
        { kind: "markdown", path: "notes/current.md", source: movedSource },
      ],
    });

    expect(plan.files).toHaveLength(1);
    expect(plan.files[0]).toMatchObject({
      path: "notes/current.md",
      movedPath: "archive/notes/current.md",
      rewrittenSource: [
        "[Sibling](sibling.md)",
        "[Root](../../root.md)",
        "[[../../root|Root]]",
      ].join("\n"),
    });
    expect(plan.files[0]?.rewrites).toEqual([
      {
        kind: "markdown",
        oldTarget: "../root.md",
        newTarget: "../../root.md",
        occurrences: 1,
      },
      {
        kind: "wiki",
        oldTarget: "../root",
        newTarget: "../../root",
        occurrences: 1,
      },
    ]);
  });

  test("rewrites used definitions and frontmatter values but not code, comments, or unused definitions", () => {
    const source = [
      "---",
      'related: "[[target#Frontmatter]]"',
      '"[[target]]": preserved-key',
      "single: '[[target]]'",
      "# ignored: [[target]]",
      "---",
      "[used][guide]",
      "",
      '[guide]: target.md "Guide title"',
      "[unused]: target.md",
      "`[inline](target.md) [[target]]`",
      "%% [comment](target.md) [[target]] %%",
      "```md",
      "[fenced](target.md) [[target]]",
      "```",
    ].join("\n");

    const plan = planDocumentLinkMove({
      sourcePath: "target.md",
      destinationPath: "renamed.md",
      existingPaths: new Set(["index.md", "target.md"]),
      sources: [{ kind: "markdown", path: "index.md", source }],
    });

    expect(plan.files).toHaveLength(1);
    expect(plan.files[0]?.rewrittenSource).toBe(
      source
        .replace(
          'related: "[[target#Frontmatter]]"',
          'related: "[[renamed#Frontmatter]]"',
        )
        .replace("single: '[[target]]'", "single: '[[renamed]]'")
        .replace(
          '[guide]: target.md "Guide title"',
          '[guide]: renamed.md "Guide title"',
        ),
    );
    expect(plan.files[0]?.rewrites).toEqual([
      {
        kind: "wiki",
        oldTarget: "target",
        newTarget: "renamed",
        occurrences: 2,
      },
      {
        kind: "markdown",
        oldTarget: "target.md",
        newTarget: "renamed.md",
        occurrences: 1,
      },
    ]);
  });

  test("escapes an apostrophe inserted into a single-quoted frontmatter value", () => {
    const source = "---\nrelated: '[[target]]'\n---\n";
    const plan = planDocumentLinkMove({
      sourcePath: "target.md",
      destinationPath: "O'Brien.md",
      existingPaths: new Set(["index.md", "target.md"]),
      sources: [{ kind: "markdown", path: "index.md", source }],
    });

    expect(plan.files[0]?.rewrittenSource).toBe(
      "---\nrelated: '[[O''Brien]]'\n---\n",
    );

    const roundTrip = planDocumentLinkMove({
      sourcePath: "O'Brien.md",
      destinationPath: "renamed.md",
      existingPaths: new Set(["index.md", "O'Brien.md"]),
      sources: [
        {
          kind: "markdown",
          path: "index.md",
          source: plan.files[0]?.rewrittenSource ?? "",
        },
      ],
    });
    expect(roundTrip.files[0]?.rewrittenSource).toBe(
      "---\nrelated: '[[renamed]]'\n---\n",
    );
  });

  test.each(["renamed#part.md", "renamed]part.md", "renamed|part.md"])(
    "fails closed when a wiki target cannot represent %s safely",
    (destinationPath) => {
      expect(() =>
        planDocumentLinkMove({
          sourcePath: "target.md",
          destinationPath,
          existingPaths: new Set(["index.md", "target.md"]),
          sources: [
            { kind: "markdown", path: "index.md", source: "[[target]]\n" },
          ],
        }),
      ).toThrow("unsafe_wiki_target");
    },
  );

  test("fails closed when removing the Markdown extension would create an empty wiki target", () => {
    expect(() =>
      planDocumentLinkMove({
        sourcePath: "target.md",
        destinationPath: ".md",
        existingPaths: new Set(["index.md", "target.md"]),
        sources: [
          { kind: "markdown", path: "index.md", source: "[[target]]\n" },
        ],
      }),
    ).toThrow("unsafe_wiki_target");
  });

  test.each(["..md", "...md", " foo.md"])(
    "fails closed when an extensionless wiki target cannot represent %s",
    (destinationPath) => {
      expect(() =>
        planDocumentLinkMove({
          sourcePath: "target.md",
          destinationPath,
          existingPaths: new Set(["index.md", "target.md"]),
          sources: [
            { kind: "markdown", path: "index.md", source: "[[target]]\n" },
          ],
        }),
      ).toThrow("unsafe_wiki_target");
    },
  );

  test("resolves an extensionless wiki link to a dotted Markdown basename", () => {
    const source = "[[foo.bar]]\n";
    const plan = planDocumentLinkMove({
      sourcePath: "foo.bar.md",
      destinationPath: "renamed.md",
      existingPaths: new Set(["index.md", "foo.bar.md"]),
      sources: [{ kind: "markdown", path: "index.md", source }],
    });

    expect(plan.files[0]?.rewrittenSource).toBe("[[renamed]]\n");
  });

  test("rewrites extensionless wiki links to a .markdown document", () => {
    const source = "[[target]]\n";
    const plan = planDocumentLinkMove({
      sourcePath: "target.markdown",
      destinationPath: "renamed.markdown",
      existingPaths: new Set(["index.markdown", "target.markdown"]),
      sources: [{ kind: "markdown", path: "index.markdown", source }],
    });

    expect(plan.files[0]?.rewrittenSource).toBe("[[renamed]]\n");
  });

  test("keeps a new Markdown extension when the old wiki target named a non-Markdown extension", () => {
    const plan = planDocumentLinkMove({
      sourcePath: "target.html",
      destinationPath: "target.md",
      existingPaths: new Set(["index.md", "target.html", "target.markdown"]),
      sources: [
        { kind: "markdown", path: "index.md", source: "[[target.html]]\n" },
      ],
    });

    expect(plan.files[0]?.rewrittenSource).toBe("[[target.md]]\n");
  });

  test("leaves an extensionless wiki link unresolved when .md and .markdown are ambiguous", () => {
    const plan = planDocumentLinkMove({
      sourcePath: "target.md",
      destinationPath: "renamed.md",
      existingPaths: new Set(["index.md", "target.md", "target.markdown"]),
      sources: [{ kind: "markdown", path: "index.md", source: "[[target]]\n" }],
    });

    expect(plan.files).toEqual([]);
  });

  test("keeps wiki basenames ambiguous across duplicate .md and a unique .markdown", () => {
    const plan = planDocumentLinkMove({
      sourcePath: "a/target.md",
      destinationPath: "renamed.md",
      existingPaths: new Set([
        "index.md",
        "a/target.md",
        "b/target.md",
        "c/target.markdown",
      ]),
      sources: [{ kind: "markdown", path: "index.md", source: "[[target]]\n" }],
    });

    expect(plan.files).toEqual([]);
  });

  test("preserves encoded Markdown destinations and explicit relative style", () => {
    const source = [
      "[Encoded](./notes/old%20name%281%29.md)",
      "[Wrapped](<notes/old name(1).md>)",
    ].join("\n");

    const plan = planDocumentLinkMove({
      sourcePath: "notes/old name(1).md",
      destinationPath: "notes/new name(2).md",
      existingPaths: new Set(["index.md", "notes/old name(1).md"]),
      sources: [{ kind: "markdown", path: "index.md", source }],
    });

    expect(plan.files[0]?.rewrittenSource).toBe(
      [
        "[Encoded](./notes/new%20name%282%29.md)",
        "[Wrapped](<notes/new%20name%282%29.md>)",
      ].join("\n"),
    );
  });

  test("rewrites the destination after an escaped bracket in the link label", () => {
    const source = String.raw`[label \](fake)](target.md)`;
    const plan = planDocumentLinkMove({
      sourcePath: "target.md",
      destinationPath: "renamed.md",
      existingPaths: new Set(["index.md", "target.md"]),
      sources: [{ kind: "markdown", path: "index.md", source }],
    });

    expect(plan.files[0]?.rewrittenSource).toBe(
      String.raw`[label \](fake)](renamed.md)`,
    );
  });
});
