// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { markdownOutline } from "./document-outline";
import { MarkdownPreview, markdownSanitizeSchema } from "./markdown-preview";

type ResourceLoader = {
  tagName: string;
  schemaAttribute: string;
  htmlAttribute: string;
  payloadTagName?: string;
  attributeValues?: readonly string[];
  parentTagName?: string;
};

const browserResourceLoaders: readonly ResourceLoader[] = [
  {
    tagName: "*",
    schemaAttribute: "style",
    htmlAttribute: "style",
    payloadTagName: "div",
    attributeValues: [
      "background-image: url(https://example.com/external.png)",
      "background-image: url(//example.com/protocol-relative.png)",
      "background-image: url(  https://example.com/whitespace.png  )",
      String.raw`background-image: u\72l(\68ttps://example.com/escaped.png)`,
    ],
  },
  { tagName: "img", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "img", schemaAttribute: "srcSet", htmlAttribute: "srcset" },
  {
    tagName: "source",
    schemaAttribute: "src",
    htmlAttribute: "src",
    parentTagName: "video",
  },
  {
    tagName: "source",
    schemaAttribute: "srcSet",
    htmlAttribute: "srcset",
    parentTagName: "picture",
  },
  { tagName: "video", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "video", schemaAttribute: "poster", htmlAttribute: "poster" },
  { tagName: "audio", schemaAttribute: "src", htmlAttribute: "src" },
  {
    tagName: "track",
    schemaAttribute: "src",
    htmlAttribute: "src",
    parentTagName: "video",
  },
  { tagName: "iframe", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "iframe", schemaAttribute: "srcDoc", htmlAttribute: "srcdoc" },
  { tagName: "embed", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "object", schemaAttribute: "data", htmlAttribute: "data" },
  { tagName: "input", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "script", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "link", schemaAttribute: "href", htmlAttribute: "href" },
  {
    tagName: "link",
    schemaAttribute: "imageSrcSet",
    htmlAttribute: "imagesrcset",
  },
  {
    tagName: "image",
    schemaAttribute: "href",
    htmlAttribute: "href",
    parentTagName: "svg",
  },
  {
    tagName: "image",
    schemaAttribute: "xLinkHref",
    htmlAttribute: "xlink:href",
    parentTagName: "svg",
  },
  {
    tagName: "use",
    schemaAttribute: "href",
    htmlAttribute: "href",
    parentTagName: "svg",
  },
  {
    tagName: "use",
    schemaAttribute: "xLinkHref",
    htmlAttribute: "xlink:href",
    parentTagName: "svg",
  },
  {
    tagName: "feImage",
    schemaAttribute: "href",
    htmlAttribute: "href",
    parentTagName: "svg",
  },
  {
    tagName: "feImage",
    schemaAttribute: "xLinkHref",
    htmlAttribute: "xlink:href",
    parentTagName: "svg",
  },
  {
    tagName: "body",
    schemaAttribute: "background",
    htmlAttribute: "background",
  },
  {
    tagName: "table",
    schemaAttribute: "background",
    htmlAttribute: "background",
  },
  { tagName: "td", schemaAttribute: "background", htmlAttribute: "background" },
  { tagName: "th", schemaAttribute: "background", htmlAttribute: "background" },
  { tagName: "frame", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "bgsound", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "portal", schemaAttribute: "src", htmlAttribute: "src" },
  { tagName: "html", schemaAttribute: "manifest", htmlAttribute: "manifest" },
  { tagName: "applet", schemaAttribute: "code", htmlAttribute: "code" },
  { tagName: "applet", schemaAttribute: "archive", htmlAttribute: "archive" },
  { tagName: "object", schemaAttribute: "archive", htmlAttribute: "archive" },
];

type AuditedSchema = {
  tagNames?: readonly string[];
  attributes?: Record<
    string,
    readonly (string | readonly [string, ...unknown[]])[] | undefined
  >;
};

function schemaAllowsResourceLoader(
  schema: AuditedSchema,
  loader: ResourceLoader,
) {
  const payloadTagName = loader.payloadTagName ?? loader.tagName;
  if (!schema.tagNames?.includes(payloadTagName)) {
    return false;
  }
  const attributeScopes =
    loader.tagName === "*" ? ["*"] : ["*", loader.tagName];
  const definitions = attributeScopes.flatMap(
    (scope) => schema.attributes?.[scope] ?? [],
  );
  return definitions.some((definition) =>
    typeof definition === "string"
      ? definition === loader.schemaAttribute
      : definition[0] === loader.schemaAttribute,
  );
}

describe("MarkdownPreview", () => {
  test("marks rendered headings and paragraphs with source offsets and opens source on double click", () => {
    const onEditSource = vi.fn();
    const source =
      "# Heading\n\nFirst paragraph.\n\n[linked paragraph](note.md)";
    render(
      <MarkdownPreview
        onEditSource={onEditSource}
        path="notes/day.md"
        source={source}
      />,
    );

    const heading = screen.getByRole("heading", { name: "Heading" });
    const paragraph = screen.getByText("First paragraph.");
    expect(heading).toHaveAttribute("data-slate-source-offset", "0");
    expect(paragraph).toHaveAttribute(
      "data-slate-source-offset",
      String(source.indexOf("First paragraph.")),
    );

    fireEvent.doubleClick(paragraph);
    expect(onEditSource).toHaveBeenCalledWith(
      source.indexOf("First paragraph."),
    );
    fireEvent.doubleClick(
      screen.getByRole("link", { name: "linked paragraph" }),
    );
    expect(onEditSource).toHaveBeenCalledOnce();
  });

  test("opens a bounded Vault-relative link in the Slate workspace", () => {
    const onOpenVaultFile = vi.fn();
    render(
      <MarkdownPreview
        onOpenVaultFile={onOpenVaultFile}
        path="notes/day.md"
        source="[manual](../_assets/manual.pdf) [external](https://example.com/)"
      />,
    );

    fireEvent.click(screen.getByRole("link", { name: "manual" }));
    expect(onOpenVaultFile).toHaveBeenCalledWith("_assets/manual.pdf");
    const external = screen.getByRole("link", { name: "external" });
    external.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(external);
    expect(onOpenVaultFile).toHaveBeenCalledOnce();
  });

  test("removes navigation from Vault-relative links that escape or encode traversal", () => {
    render(
      <MarkdownPreview
        path="notes/day.md"
        source="[escape](../../outside.md) [encoded](%2e%2e/outside.md) [fragment](#heading)"
      />,
    );

    expect(screen.getByText("escape").closest("a")).not.toHaveAttribute("href");
    expect(screen.getByText("encoded").closest("a")).not.toHaveAttribute(
      "href",
    );
    expect(screen.getByRole("link", { name: "fragment" })).toHaveAttribute(
      "href",
      "#heading",
    );
  });

  test("matches outline labels to sanitized rendered Markdown headings", () => {
    const source = [
      "\uFEFF---",
      "# Phantom ATX",
      "phantom setext",
      "---",
      "# A &amp; B \\*star\\* <https://example.com> https://bare.example/path [Reference][ref] <em>inline</em><!-- hidden --> ~~struck~~ $x^2$ ![Image alt](image.png) <script>forbidden text</script>",
      "",
      "<h2>Raw block heading</h2>",
      "",
      "## Final heading",
      "",
      '[ref]: docs/reference.md "hidden title"',
    ].join("\n");
    const expected = [
      {
        id: "a-b-star-httpsexamplecom-httpsbareexamplepath-reference-inline-struck-x2-image-alt",
        level: 1,
        label:
          "A & B *star* https://example.com https://bare.example/path Reference inline struck x^2 Image alt",
      },
      { id: "final-heading", level: 2, label: "Final heading" },
    ] as const;

    render(<MarkdownPreview path="notes/document.md" source={source} />);

    expect(markdownOutline(source)).toEqual(expected);
    for (const heading of expected) {
      expect(
        screen.getByRole("heading", {
          level: heading.level,
          name: heading.label,
        }),
      ).toHaveAttribute("id", heading.id);
    }
    expect(
      screen.getByRole("heading", { name: "Raw block heading" }),
    ).not.toHaveAttribute("id");
    expect(screen.queryByText("forbidden text")).not.toBeInTheDocument();
    expect(screen.queryByText("hidden title")).not.toBeInTheDocument();
    expect(screen.queryByText("Phantom ATX")).not.toBeInTheDocument();
    expect(screen.queryByText("phantom setext")).not.toBeInTheDocument();
  });

  test("matches deterministic outline IDs without assigning one to a raw HTML heading", () => {
    const source = [
      "# Ａ",
      "",
      '<h2 id="authored">Raw heading</h2>',
      "",
      "## A",
      "",
      "### A-2",
      "",
      "#### !!!",
    ].join("\n");
    const expected = [
      { id: "a", level: 1, label: "Ａ" },
      { id: "a-2", level: 2, label: "A" },
      { id: "a-2-2", level: 3, label: "A-2" },
      { id: "section", level: 4, label: "!!!" },
    ];

    const { container } = render(
      <MarkdownPreview path="notes/document.md" source={source} />,
    );

    expect(markdownOutline(source)).toEqual(expected);
    const rawHeading = screen.getByRole("heading", { name: "Raw heading" });
    expect(rawHeading).toHaveAttribute("id", "user-content-authored");
    expect(
      [...container.querySelectorAll("h1,h2,h3,h4,h5,h6")]
        .filter((heading) => heading !== rawHeading)
        .map((heading) => ({
          id: heading.id,
          label: heading.textContent ?? "",
          level: Number(heading.tagName.slice(1)),
        })),
    ).toEqual(expected);
    expect(container.querySelector("[data-slate-outline-heading]")).toBeNull();
  });

  test("browser resource-loader matrix covers global CSS URL-loading styles", () => {
    const globalStyleLoader = browserResourceLoaders.find(
      ({ tagName, schemaAttribute }) =>
        tagName === "*" && schemaAttribute === "style",
    );
    expect(
      browserResourceLoaders.map(
        ({ tagName, schemaAttribute }) => `${tagName}[${schemaAttribute}]`,
      ),
    ).toContain("*[style]");
    expect(
      globalStyleLoader &&
        schemaAllowsResourceLoader(
          { tagNames: ["div"], attributes: { "*": ["style"] } },
          globalStyleLoader,
        ),
    ).toBe(true);
  });

  test("renders supported Markdown without changing the source or retaining active content", () => {
    const source = [
      "---",
      "title: Safe document",
      "---",
      "# 見出し",
      "",
      "**安全な強調**",
      "",
      "| 名前 | 状態 |",
      "| --- | --- |",
      "| Slate | 有効 |",
      "",
      "- [x] 完了",
      "",
      "<script>globalThis.__slateExecuted = true</script>",
      '<p onclick="globalThis.__slateClicked = true">安全な段落</p>',
      "",
      "[危険](javascript:alert(1))",
      "[外部](https://example.com/docs)",
      "",
      "数式 $x^2$",
    ].join("\n");
    const original = `${source}`;

    const { container } = render(
      <MarkdownPreview path="notes/document.md" source={source} />,
    );

    expect(
      screen.getByRole("region", { name: "Markdown Safeプレビュー" }),
    ).toBeVisible();
    expect(screen.getByRole("heading", { name: "見出し" })).toBeVisible();
    expect(screen.getByText("安全な強調").tagName).toBe("STRONG");
    expect(screen.getByRole("table")).toBeVisible();
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.getByText("完了")).toBeVisible();
    expect(screen.getByText("安全な段落")).not.toHaveAttribute("onclick");
    expect(container.querySelector("script")).toBeNull();
    expect(
      screen.queryByRole("link", { name: "危険" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("危険")).not.toHaveAttribute("href");
    expect(screen.getByRole("link", { name: "外部" })).toHaveAttribute(
      "rel",
      "noreferrer noopener",
    );
    expect(source).toBe(original);
  });

  test("rewrites only canonical document-relative images for Markdown and raw HTML", () => {
    const source = [
      "![Markdown相対画像](images/pixel.png)",
      "![Markdown親画像](../_assets/pixel.png)",
      '<img alt="HTML相対画像" src="./assets/pixel.png">',
      "![Markdown外部画像](https://example.com/external.png)",
      "![Markdown protocol-relative画像](//example.com/network.png)",
      "![Markdown data画像](data:image/png;base64,AAAA)",
      "![Markdown encoded traversal画像](%2e%2e/outside.png)",
      "![Markdown encoded control画像](images/%0apixel.png)",
      "![Markdown backslash画像](<images\\pixel.png>)",
      "![Markdown invalid encoding画像](images/%ZZ.png)",
      '<img alt="HTML外部画像" src="http://example.com/external.png">',
      '<img alt="protocol-relative画像" src="//example.com/network.png">',
      '<img alt="data画像" src="data:image/png;base64,AAAA">',
      '<img alt="backslash画像" src="https:\\example.com\\pixel.png">',
      '<img alt="control画像" src="&#10;https://example.com/control.png">',
      '<img alt="encoded traversal画像" src="%2e%2e/outside.png">',
      '<img alt="encoded absolute画像" src="%2f%2fexample.com/pixel.png">',
      '<img alt="invalid encoding画像" src="images/%ZZ.png">',
    ].join("\n\n");
    const original = `${source}`;

    render(<MarkdownPreview path="notes/day.md" source={source} />);

    expect(screen.getByAltText("Markdown相対画像")).toHaveAttribute(
      "src",
      "/api/v1/content?path=notes%2Fimages%2Fpixel.png",
    );
    expect(screen.getByAltText("Markdown親画像")).toHaveAttribute(
      "src",
      "/api/v1/content?path=_assets%2Fpixel.png",
    );
    expect(screen.getByAltText("HTML相対画像")).toHaveAttribute(
      "src",
      "/api/v1/content?path=notes%2Fassets%2Fpixel.png",
    );
    for (const name of [
      "Markdown外部画像",
      "Markdown protocol-relative画像",
      "Markdown data画像",
      "Markdown encoded traversal画像",
      "Markdown encoded control画像",
      "Markdown backslash画像",
      "Markdown invalid encoding画像",
      "HTML外部画像",
      "protocol-relative画像",
      "data画像",
      "backslash画像",
      "control画像",
      "encoded traversal画像",
      "encoded absolute画像",
      "invalid encoding画像",
    ]) {
      expect(screen.getByAltText(name)).not.toHaveAttribute("src");
    }
    expect(source).toBe(original);
  });

  test("labels parsed external links and rejects ambiguous or dangerous link URLs", () => {
    const source = [
      "[absolute](https://example.com/docs)",
      "[protocol-relative](//example.com/docs)",
      "[relative](docs/next.md)",
      "[Vault absolute](/notes/next.md)",
      "[anchor](#section)",
      '<a href="https:\\example.com/docs">backslash</a>',
      '<a href="&#10;https://example.com/docs">control</a>',
      '<a href=" https://example.com/docs">whitespace</a>',
      '<a href="https%3A%2F%2Fexample.com/docs">encoded external</a>',
      "[javascript](javascript:alert(1))",
      "[data](data:text/html,unsafe)",
    ].join("\n\n");
    const original = `${source}`;

    render(<MarkdownPreview path="notes/day.md" source={source} />);

    expect(screen.getByRole("link", { name: "absolute" })).toHaveAttribute(
      "rel",
      "noreferrer noopener",
    );
    expect(
      screen.getByRole("link", { name: "protocol-relative" }),
    ).toHaveAttribute("rel", "noreferrer noopener");
    expect(screen.getByRole("link", { name: "relative" })).toHaveAttribute(
      "href",
      "docs/next.md",
    );
    expect(
      screen.getByRole("link", { name: "Vault absolute" }),
    ).toHaveAttribute("href", "/notes/next.md");
    expect(screen.getByRole("link", { name: "anchor" })).toHaveAttribute(
      "href",
      "#section",
    );
    for (const name of ["relative", "Vault absolute", "anchor"]) {
      expect(screen.getByRole("link", { name })).not.toHaveAttribute("rel");
    }
    for (const name of [
      "backslash",
      "control",
      "whitespace",
      "encoded external",
      "javascript",
      "data",
    ]) {
      expect(screen.getByText(name)).not.toHaveAttribute("href");
    }
    expect(source).toBe(original);
  });

  test("removes raw HTML responsive and media resource-loading attributes", () => {
    const source = [
      '<img alt="安全な相対画像" src="images/safe.png" srcset="https://example.com/img-srcset.png 1x">',
      "<picture>",
      '  <source src="https://example.com/source-src.png" srcset="https://example.com/external.png 1x">',
      '  <source srcset="//example.com/protocol-relative.png 1x">',
      '  <source srcset="data:image/png;base64,AAAA 1x">',
      '  <source srcset="https:\\example.com\\backslash.png 1x">',
      '  <source srcset="&#10;https://example.com/control.png 1x">',
      '  <source srcset="%68%74%74%70%73%3A%2F%2Fexample.com/encoded.png 1x">',
      '  <img alt="picture fallback" src="//example.com/fallback.png">',
      "</picture>",
      '<video poster="https://example.com/poster.png" src="https://example.com/video.mp4"><track src="https://example.com/subtitles.vtt"></video>',
      '<audio src="https://example.com/audio.mp3"></audio>',
    ].join("\n");
    const original = `${source}`;

    const { container } = render(
      <MarkdownPreview path="notes/day.md" source={source} />,
    );

    expect(screen.getByAltText("安全な相対画像")).toHaveAttribute(
      "src",
      "/api/v1/content?path=notes%2Fimages%2Fsafe.png",
    );
    expect(container.querySelector("picture")).toBeNull();
    expect(container.querySelector("source")).toBeNull();
    expect(container.querySelector("video, audio, track")).toBeNull();
    expect(
      container.querySelector(
        "[srcset], [poster], video[src], audio[src], track[src], source[src]",
      ),
    ).toBeNull();
    expect(source).toBe(original);
  });

  test("audits every schema-permitted automatic resource loader against adversarial URLs", () => {
    const permittedLoaders = browserResourceLoaders.filter((loader) =>
      schemaAllowsResourceLoader(
        markdownSanitizeSchema as AuditedSchema,
        loader,
      ),
    );
    expect(
      permittedLoaders.map(
        ({ tagName, schemaAttribute }) => `${tagName}[${schemaAttribute}]`,
      ),
    ).toEqual(["img[src]"]);

    const adversarialUrls = [
      "https://example.com/external.png",
      "//example.com/protocol-relative.png",
      "data:image/png;base64,AAAA",
      "https:\\example.com\\backslash.png",
      "&#10;https://example.com/control.png",
      "%68%74%74%70%73%3A%2F%2Fexample.com/encoded.png",
    ];
    const payloads = permittedLoaders.flatMap((loader, loaderIndex) =>
      (loader.attributeValues ?? adversarialUrls).map((value, valueIndex) => {
        const payloadTagName = loader.payloadTagName ?? loader.tagName;
        const element = `<${payloadTagName} alt="loader-${loaderIndex}-${valueIndex}" ${loader.htmlAttribute}="${value}"></${payloadTagName}>`;
        return loader.parentTagName
          ? `<${loader.parentTagName}>${element}</${loader.parentTagName}>`
          : element;
      }),
    );
    const source = [
      '<img alt="schema audit safe image" src="images/safe.png">',
      ...payloads,
    ].join("\n");
    const original = `${source}`;

    const { container } = render(
      <MarkdownPreview path="notes/day.md" source={source} />,
    );

    expect(screen.getByAltText("schema audit safe image")).toHaveAttribute(
      "src",
      "/api/v1/content?path=notes%2Fimages%2Fsafe.png",
    );
    for (const loader of permittedLoaders) {
      const payloadTagName = loader.payloadTagName ?? loader.tagName;
      const survivingValues = [...container.querySelectorAll(payloadTagName)]
        .map((element) => element.getAttribute(loader.htmlAttribute))
        .filter(
          (value): value is string =>
            value !== null && !value.startsWith("/api/v1/content?path="),
        );
      expect(survivingValues).toEqual([]);
    }
    expect(source).toBe(original);
  });
});
