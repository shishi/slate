import { describe, expect, test } from "vitest";
import { htmlOutline, markdownOutline } from "./document-outline";

describe("markdownOutline", () => {
  test("extracts ATX and Setext headings in source order", () => {
    const source = [
      "# One",
      "## Two",
      "### Three",
      "#### Four",
      "##### Five",
      "###### Six",
      "",
      "Setext one",
      "==========",
      "",
      "Setext two",
      "----------",
    ].join("\n");

    expect(markdownOutline(source)).toEqual([
      { id: "one", level: 1, label: "One" },
      { id: "two", level: 2, label: "Two" },
      { id: "three", level: 3, label: "Three" },
      { id: "four", level: 4, label: "Four" },
      { id: "five", level: 5, label: "Five" },
      { id: "six", level: 6, label: "Six" },
      { id: "setext-one", level: 1, label: "Setext one" },
      { id: "setext-two", level: 2, label: "Setext two" },
    ]);
  });

  test("keeps visible inline text and excludes fenced headings and link destinations", () => {
    const source = [
      "```markdown",
      "# Fenced heading",
      "```",
      "",
      '## *Emphasis* **strong** `literal()` [link label](https://ignored.example/path "not visible")',
    ].join("\n");

    expect(markdownOutline(source)).toEqual([
      {
        id: "emphasis-strong-literal-link-label",
        level: 2,
        label: "Emphasis strong literal() link label",
      },
    ]);
  });

  test("uses the rendered Obsidian syntax label for headings", () => {
    const source = "# ==Highlighted== [[Note|Alias]] #project/slate %%hidden%%";

    expect(markdownOutline(source)).toEqual([
      {
        id: "highlighted-alias-projectslate",
        level: 1,
        label: "Highlighted Alias #project/slate",
      },
    ]);
  });

  test("normalizes Unicode slugs and resolves duplicate and natural suffix collisions", () => {
    const source = [
      "# Ａ",
      "# A",
      "# A-2",
      "# A",
      "# 東京　 ノート！",
      "# !!!",
      "# ???",
    ].join("\n");

    expect(markdownOutline(source)).toEqual([
      { id: "a", level: 1, label: "Ａ" },
      { id: "a-2", level: 1, label: "A" },
      { id: "a-2-2", level: 1, label: "A-2" },
      { id: "a-3", level: 1, label: "A" },
      { id: "東京-ノート", level: 1, label: "東京 ノート！" },
      { id: "section", level: 1, label: "!!!" },
      { id: "section-2", level: 1, label: "???" },
    ]);
  });
});

describe("htmlOutline", () => {
  test("extracts retained visible heading text in source order", () => {
    const source = [
      "<h1>One</h1>",
      "<h2>Two <script>script text</script><strong>visible</strong></h2>",
      "<form><h3>Forbidden form heading</h3></form>",
      "<h3>Three <style>style text</style></h3>",
      "<h4>Four <template>template text</template></h4>",
      "<h5>Five</h5>",
      "<h6>Six</h6>",
    ].join("\n");

    expect(htmlOutline(source)).toEqual([
      { id: "one", level: 1, label: "One" },
      { id: "two-visible", level: 2, label: "Two visible" },
      { id: "three", level: 3, label: "Three" },
      { id: "four", level: 4, label: "Four" },
      { id: "five", level: 5, label: "Five" },
      { id: "six", level: 6, label: "Six" },
    ]);
  });

  test("preserves only unique valid heading IDs and reserves every retained element ID", () => {
    const source = [
      '<div id="intro"></div>',
      "<h1>Intro</h1>",
      '<h2 id="kept-id">Original label</h2>',
      '<h3 id="bad id">Section</h3>',
      '<h4 id="duplicate">First duplicate</h4>',
      '<p id="duplicate"></p>',
      "<h5>!!!</h5>",
      '<script><span id="removed"></span></script>',
      "<h6>Removed</h6>",
    ].join("\n");

    expect(htmlOutline(source)).toEqual([
      { id: "intro-2", level: 1, label: "Intro" },
      { id: "kept-id", level: 2, label: "Original label" },
      { id: "section", level: 3, label: "Section" },
      { id: "first-duplicate", level: 4, label: "First duplicate" },
      { id: "section-2", level: 5, label: "!!!" },
      { id: "removed", level: 6, label: "Removed" },
    ]);
  });

  test("skips reserved natural suffixes while allocating generated IDs", () => {
    const source = [
      '<h1 id="a-2">Preserved</h1>',
      "<h2>A</h2>",
      "<h3>A</h3>",
    ].join("\n");

    expect(htmlOutline(source)).toEqual([
      { id: "a-2", level: 1, label: "Preserved" },
      { id: "a", level: 2, label: "A" },
      { id: "a-3", level: 3, label: "A" },
    ]);
  });
});
