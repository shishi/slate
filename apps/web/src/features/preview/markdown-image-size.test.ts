import { describe, expect, test } from "vitest";
import { markdownImageWidth, resizeMarkdownImage } from "./markdown-image-size";

describe("markdownImageWidth", () => {
  test.each([
    ["250", undefined, 250],
    ["Diagram|320", undefined, 320],
    ["Diagram|320x180", undefined, 320],
    ["Diagram", 180, 180],
    ["Diagram", "240", 240],
    ["Diagram", undefined, null],
    ["Photo2026", undefined, null],
    ["Diagram|99999", undefined, null],
  ] as const)("reads an authored image width", (alt, width, expected) => {
    expect(markdownImageWidth(alt, width)).toBe(expected);
  });
});

describe("resizeMarkdownImage", () => {
  test.each([
    ["![[photo.png]]", "![[photo.png|300]]"],
    ["![[photo.png|120]]", "![[photo.png|300]]"],
    ["![[photo.png|120x80]]", "![[photo.png|300]]"],
    ["![Photo](../photo.png)", "![Photo|300](../photo.png)"],
    ["![120](../photo.png)", "![300](../photo.png)"],
    ["![Photo|120x80](../photo.png)", "![Photo|300](../photo.png)"],
    ["![Photo][asset]", "![Photo|300][asset]"],
    ["![Photo][]", "![Photo|300][Photo]"],
    ["![Photo]", "![Photo|300][Photo]"],
    ["![Photo|120][]", "![Photo|300][Photo|120]"],
    ["![Photo [Q1]](../photo.png)", "![Photo [Q1]|300](../photo.png)"],
    [
      '<img class="diagram" src="../photo.png">',
      '<img class="diagram" src="../photo.png" width="300">',
    ],
    [
      '<img src="../photo.png" width="120" />',
      '<img src="../photo.png" width="300" />',
    ],
  ])("writes a width without changing the target", (token, expected) => {
    const source = `before ${token} after`;
    const from = source.indexOf(token);
    expect(
      resizeMarkdownImage(source, {
        range: { from, to: from + token.length },
        width: 300,
      }),
    ).toBe(`before ${expected} after`);
  });

  test("converts a wiki alias to standard Markdown without losing it", () => {
    const token = "![[../_assets/my photo.png|Chart Q1]]";
    expect(
      resizeMarkdownImage(token, {
        documentPath: "notes/day.md",
        range: { from: 0, to: token.length },
        resolvedVaultPath: "_assets/my photo.png",
        width: 360,
      }),
    ).toBe("![Chart Q1|360](../_assets/my%20photo.png)");
  });

  test("escapes a bracket in a wiki alias converted to standard Markdown", () => {
    const token = "![[photo.png|Chart [Q1]]";
    expect(
      resizeMarkdownImage(token, {
        documentPath: "notes/day.md",
        range: { from: 0, to: token.length },
        resolvedVaultPath: "notes/photo.png",
        width: 360,
      }),
    ).toBe("![Chart \\[Q1|360](photo.png)");
  });

  test("changes only the selected repeated image", () => {
    const token = "![[photo.png|100]]";
    const source = `${token} and ${token}`;
    const from = source.lastIndexOf(token);
    expect(
      resizeMarkdownImage(source, {
        range: { from, to: from + token.length },
        width: 240,
      }),
    ).toBe(`${token} and ![[photo.png|240]]`);
  });

  test.each([31, 4097, 10.5])("rejects an invalid width %s", (width) => {
    expect(
      resizeMarkdownImage("![[photo.png]]", {
        range: { from: 0, to: 14 },
        width,
      }),
    ).toBeNull();
  });

  test.each([32, 4096])("accepts the inclusive width boundary %s", (width) => {
    expect(
      resizeMarkdownImage("![[photo.png]]", {
        range: { from: 0, to: 14 },
        width,
      }),
    ).toBe(`![[photo.png|${width}]]`);
  });

  test("does not rewrite a wiki alias without a resolved Vault target", () => {
    const token = "![[photo.png|A chart]]";
    expect(
      resizeMarkdownImage(token, {
        range: { from: 0, to: token.length },
        width: 300,
      }),
    ).toBeNull();
  });
});
