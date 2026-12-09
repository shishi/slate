// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { indexDocumentLinks } from "../../../../../shared/document-references";
import { applyMarkdownEdit } from "../workspace/markdown-editing";
import { applyMarkdownLinkEdit } from "../workspace/markdown-link";
import { markdownOutline } from "./document-outline";
import { resizeMarkdownImage } from "./markdown-image-size";
import { MarkdownPreview, markdownSanitizeSchema } from "./markdown-preview";

vi.mock("../viewers/pdf-viewer", () => ({
  PdfViewer: ({ contentUrl, path }: { contentUrl: string; path: string }) => (
    <section aria-label="PDFビューアー" data-content-url={contentUrl}>
      {path}
    </section>
  ),
}));

type ResourceLoader = {
  tagName: string;
  schemaAttribute: string;
  htmlAttribute: string;
  payloadTagName?: string;
  attributeValues?: readonly string[];
  parentTagName?: string;
};

test("preserves media playback and image controls across parent rerenders and text edits", () => {
  const source = "![[video.mp4]]\n\n![photo](photo.png)";
  const view = render(
    <MarkdownPreview path="note.md" source={source} onChangeSource={vi.fn()} />,
  );
  const video = view.container.querySelector("video");
  if (!video) throw new Error("video missing");
  const handle = screen.getByRole("separator", { name: "画像幅を変更" });
  video.currentTime = 17;
  handle.focus();
  for (const nextSource of [source, `${source}\n\nMore text`]) {
    view.rerender(
      <MarkdownPreview
        path="note.md"
        source={nextSource}
        onChangeSource={vi.fn()}
      />,
    );
    expect(view.container.querySelector("video")).toBe(video);
    expect(video.currentTime).toBe(17);
    expect(handle).toHaveFocus();
  }
});

test("updates permissions and Vault links on an unchanged document", () => {
  const note = { path: "note.md", source: "- [ ] Task\n\n[[linked]]" };
  const change = vi.fn();
  const opened = vi.fn();
  const view = render(
    <MarkdownPreview {...note} availablePaths={["linked.md"]} />,
  );
  expect(screen.getByRole("checkbox")).toBeDisabled();

  view.rerender(
    <MarkdownPreview
      {...note}
      availablePaths={["linked.md"]}
      onChangeSource={change}
      onOpenVaultFile={opened}
    />,
  );
  fireEvent.click(screen.getByRole("checkbox"));
  expect(change).toHaveBeenCalledWith("- [x] Task\n\n[[linked]]");
  fireEvent.click(screen.getByRole("link"));
  expect(opened).toHaveBeenCalledWith("linked.md");

  view.rerender(<MarkdownPreview {...note} availablePaths={["other.md"]} />);
  expect(screen.getByRole("checkbox")).toBeDisabled();
  expect(screen.queryByRole("link")).toBeNull();
});

test("keeps empty table cells in their columns while hiding comments", () => {
  const source = [
    "| | 素の Windows 11 で保証されるか | |",
    "| --- | --- | --- |",
    "| `powershell.exe` | **される** | |",
    "| `winget` | | 登録待ち |",
    "| | | |",
    "| %%hidden%% | 内容 | |",
  ].join("\n");

  render(<MarkdownPreview path="winget.md" source={source} />);

  const table = screen.getByRole("table") as HTMLTableElement;
  expect(
    Array.from(table.rows, (row) =>
      Array.from(row.cells, (cell) => cell.textContent),
    ),
  ).toEqual([
    ["", "素の Windows 11 で保証されるか", ""],
    ["powershell.exe", "される", ""],
    ["winget", "", "登録待ち"],
    ["", "", ""],
    ["", "内容", ""],
  ]);
});

test("renders malformed relative link fragments as inert text without crashing", () => {
  const onOpenVaultFile = vi.fn();
  render(
    <MarkdownPreview
      path="note.md"
      source={'<a href="other.md#%ZZ">broken</a>'}
      onOpenVaultFile={onOpenVaultFile}
    />,
  );
  const link = screen.getByText("broken");
  expect(link).not.toHaveAttribute("href");
  fireEvent.click(link);
  expect(onOpenVaultFile).not.toHaveBeenCalled();
});

test.each(["note", "note.md"])(
  "keeps the explicitly inserted Vault file %s identical in preview and reference analysis",
  (target) => {
    const documentPath = "folder/current.md";
    const availablePaths = ["note", "note.md", "folder/note", "folder/note.md"];
    const edit = applyMarkdownLinkEdit(
      "",
      { from: 0, to: 0 },
      { style: "wiki", documentPath, target, vaultTarget: true },
    );
    const source = edit?.changes[0]?.insert ?? "";
    const onOpenVaultFile = vi.fn();
    render(
      <MarkdownPreview
        path={documentPath}
        source={source}
        availablePaths={availablePaths}
        onOpenVaultFile={onOpenVaultFile}
      />,
    );
    fireEvent.click(screen.getByRole("link"));
    expect(onOpenVaultFile).toHaveBeenCalledWith(target);
    expect(
      indexDocumentLinks(
        [{ kind: "markdown", path: documentPath, source }],
        new Set(availablePaths),
      ),
    ).toMatchObject([{ targetPath: target }]);
  },
);

test("renders all selected paragraphs within the inserted callout", () => {
  const source = "first paragraph\n\nsecond paragraph";
  const edit = applyMarkdownEdit(
    source,
    { from: 0, to: source.length },
    "callout",
  );
  const { container } = render(
    <MarkdownPreview path="note.md" source={edit.changes[0].insert} />,
  );
  const callout = container.querySelector(".obsidian-callout");
  expect(callout).toContainElement(screen.getByText("first paragraph"));
  expect(callout).toContainElement(screen.getByText("second paragraph"));
});

test.each([
  {
    path: "current.md",
    rawTarget: "note",
    availablePaths: ["note", "note.md"],
    expected: "note",
  },
  {
    path: "folder/current.md",
    rawTarget: "note",
    availablePaths: ["note", "note.md"],
    expected: null,
  },
  {
    path: "current.md",
    rawTarget: "note",
    availablePaths: ["note.markdown"],
    expected: "note.markdown",
  },
  {
    path: "current.md",
    rawTarget: "note.part",
    availablePaths: ["note.part.md"],
    expected: "note.part.md",
  },
  {
    path: "current.md",
    rawTarget: "note",
    availablePaths: ["note.md", "note.markdown"],
    expected: null,
  },
  {
    path: "current.md",
    rawTarget: "note",
    availablePaths: ["a/note.md", "b/note.md", "note.markdown"],
    expected: "note.markdown",
  },
])(
  "matches shared Wiki resolution for $rawTarget from $path among $availablePaths",
  ({ path, rawTarget, availablePaths, expected }) => {
    const source = `[[${rawTarget}]]`;
    const onOpenVaultFile = vi.fn();
    render(
      <MarkdownPreview
        path={path}
        source={source}
        availablePaths={availablePaths}
        onOpenVaultFile={onOpenVaultFile}
      />,
    );
    if (expected) {
      fireEvent.click(screen.getByRole("link"));
      expect(onOpenVaultFile).toHaveBeenCalledWith(expected);
    } else {
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
    }
    expect(
      indexDocumentLinks(
        [{ kind: "markdown", path, source }],
        new Set(availablePaths),
      ).map((link) => link.targetPath ?? null),
    ).toEqual([expected]);
  },
);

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
  test("embeds a heading from the current unsaved note", async () => {
    const { container } = render(
      <MarkdownPreview
        path="day.md"
        source={
          "![[#Details]]\n\n## Details\nUnsaved section\n\n## Later\nOutside section"
        }
      />,
    );
    await waitFor(() =>
      expect(screen.getAllByText("Unsaved section")).toHaveLength(2),
    );
    expect(container.querySelector(".obsidian-embed")).toHaveTextContent(
      "Unsaved section",
    );
    expect(container.querySelector(".obsidian-embed")).not.toHaveTextContent(
      "Outside section",
    );
  });
  test("embeds Vault PDFs, audio, and video without allowing raw HTML resource loaders", () => {
    const { container } = render(
      <MarkdownPreview
        path="notes/day.md"
        source={
          '![[../_assets/document.pdf]]\n\n![[../_assets/voice.mp3]]\n\n![[../_assets/movie.mp4]]\n\n<audio src="https://example.com/raw.mp3"></audio>'
        }
      />,
    );
    expect(
      screen.getByRole("region", { name: "PDFビューアー" }),
    ).toHaveAttribute(
      "data-content-url",
      "/api/v1/content?path=_assets%2Fdocument.pdf",
    );
    expect(container.querySelector("audio")).toHaveAttribute(
      "src",
      "/api/v1/content?path=_assets%2Fvoice.mp3",
    );
    expect(container.querySelector("audio")).toHaveAttribute("controls");
    expect(container.querySelector("video")).toHaveAttribute(
      "src",
      "/api/v1/content?path=_assets%2Fmovie.mp4",
    );
    expect(container.querySelector("video")).toHaveAttribute("controls");
    expect(container.querySelectorAll("audio")).toHaveLength(1);
  });

  test("embeds a note heading section and leaves a cyclic note reference as a link", async () => {
    const readText = vi
      .fn()
      .mockResolvedValue(
        "# Earlier\nBefore section\n\n## Details\nEmbedded body\n![[day]]\n\n## Later\nAfter section",
      );
    render(
      <MarkdownPreview
        path="notes/day.md"
        source="![[target#Details|Details note]]"
        readText={readText}
      />,
    );
    expect(await screen.findByText("Embedded body")).toBeVisible();
    expect(screen.queryByText("Before section")).not.toBeInTheDocument();
    expect(screen.queryByText("After section")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "day" })).toHaveAttribute(
      "href",
      "day.md",
    );
    expect(readText).toHaveBeenCalledExactlyOnceWith("notes/target.md");
  });

  test("renders inline emphasis and code produced by editing helpers", () => {
    const italicEdit = applyMarkdownEdit(
      "foobar",
      { from: 1, to: 3 },
      "italic",
    );
    const italic = italicEdit.changes[0];
    const codeEdit = applyMarkdownEdit(
      "a`b",
      { from: 0, to: 3 },
      "inline-code",
    );
    const code = codeEdit.changes[0];
    const boundedEdit = applyMarkdownEdit(
      "`foo`",
      { from: 0, to: 5 },
      "inline-code",
    );
    const bounded = boundedEdit.changes[0];
    const source = `${"foobar".slice(0, italic.from)}${italic.insert}${"foobar".slice(italic.to)} ${code.insert} ${bounded.insert}`;

    render(<MarkdownPreview path="notes/day.md" source={source} />);

    expect(screen.getByText("oo").tagName).toBe("EM");
    expect(screen.getByText("a`b").tagName).toBe("CODE");
    expect(screen.getByText("`foo`").tagName).toBe("CODE");
  });

  test("renders Obsidian wiki links, aliases, heading links, and image embeds", () => {
    const onOpenVaultFile = vi.fn();
    const source = [
      "# Current heading",
      "",
      "[[Target Note|Alias]] [[Target Note#Details|Deep link]] [[#Current heading]]",
      "",
      "![[../_assets/pixel.png|Pixel asset]]",
    ].join("\n");
    const original = `${source}`;

    render(
      <MarkdownPreview
        onOpenVaultFile={onOpenVaultFile}
        path="notes/day.md"
        source={source}
      />,
    );

    const alias = screen.getByRole("link", { name: "Alias" });
    expect(alias).toHaveClass("obsidian-wiki-link");
    fireEvent.click(alias);
    expect(onOpenVaultFile).toHaveBeenLastCalledWith("notes/Target Note.md");
    fireEvent.click(screen.getByRole("link", { name: "Deep link" }));
    expect(onOpenVaultFile).toHaveBeenLastCalledWith(
      "notes/Target Note.md",
      "details",
    );
    expect(
      screen.getByRole("link", { name: "Current heading" }),
    ).toHaveAttribute("href", "#current-heading");
    expect(screen.getByAltText("Pixel asset")).toHaveAttribute(
      "src",
      "/api/v1/content?path=_assets%2Fpixel.png",
    );
    expect(source).toBe(original);
  });

  test("renders highlights, tags, callouts, and footnotes while hiding Obsidian comments", () => {
    const source = [
      "Visible ==marked text== #project/slate %%hidden note%%",
      "",
      "> [!WARNING] Check this",
      "> Safe body",
      "",
      "Footnote reference[^1].",
      "",
      "[^1]: Footnote body",
    ].join("\n");
    const original = `${source}`;

    const { container } = render(
      <MarkdownPreview path="notes/day.md" source={source} />,
    );

    expect(screen.getByText("marked text").tagName).toBe("MARK");
    expect(screen.getByText("#project/slate")).toHaveClass("obsidian-tag");
    expect(screen.queryByText("hidden note")).not.toBeInTheDocument();
    expect(screen.getByText("Check this")).toHaveClass(
      "obsidian-callout-title",
    );
    expect(screen.getByText("Safe body")).toBeVisible();
    expect(container.querySelector(".obsidian-callout-warning")).toBeVisible();
    expect(screen.getByText("Footnote body")).toBeVisible();
    const footnoteReference = screen.getByRole("link", { name: "1" });
    expect(footnoteReference).not.toHaveAttribute("node");
    const footnoteDefinitionId = footnoteReference
      .getAttribute("href")
      ?.slice(1);
    expect(footnoteDefinitionId).toBeTruthy();
    expect(document.getElementById(footnoteDefinitionId ?? "")).not.toBeNull();
    const backReference = screen.getByRole("link", {
      name: "Back to reference 1",
    });
    const referenceId = backReference.getAttribute("href")?.slice(1);
    expect(referenceId).toBeTruthy();
    expect(document.getElementById(referenceId ?? "")).not.toBeNull();
    expect(source).toBe(original);
  });

  test("supports folded callouts and comments spanning formatted blocks", () => {
    const source = [
      "Before %%**secret**",
      "",
      "still secret%% After",
      "",
      "> [!TIP]- Folded title",
      "> Folded body",
      "",
      "> [!INFO]+ Open title",
      "> Open body",
    ].join("\n");

    const { container } = render(
      <MarkdownPreview path="notes/day.md" source={source} />,
    );

    expect(screen.getByText("Before")).toBeVisible();
    expect(screen.getByText("After")).toBeVisible();
    expect(screen.queryByText("secret")).not.toBeInTheDocument();
    expect(screen.queryByText("still secret")).not.toBeInTheDocument();
    const folded = screen.getByText("Folded title").closest("details");
    expect(folded).not.toHaveAttribute("open");
    expect(folded).toHaveAttribute("data-callout", "tip");
    const opened = screen.getByText("Open title").closest("details");
    expect(opened).toHaveAttribute("open");
    expect(opened).toHaveAttribute("data-callout", "info");
    expect(container.querySelectorAll("summary")).toHaveLength(2);
  });

  test("keeps escaped Obsidian syntax literal and marks unresolved wiki links", () => {
    const source = [
      String.raw`\[[Literal note]] \==literal mark== \#literal-tag \%%literal comment\%% [[Missing note]]`,
      "",
      String.raw`> \[!NOTE] Literal callout`,
    ].join("\n");

    const { container } = render(
      <MarkdownPreview
        availablePaths={["notes/day.md"]}
        path="notes/day.md"
        source={source}
      />,
    );

    expect(screen.queryByRole("link", { name: "Literal note" })).toBeNull();
    expect(container.querySelector("p")).toHaveTextContent(
      "[[Literal note]] ==literal mark== #literal-tag %%literal comment%% Missing note",
    );
    expect(container.querySelector("mark")).toBeNull();
    expect(container.querySelector(".obsidian-tag")).toBeNull();
    expect(screen.getByText("Missing note")).toHaveClass(
      "obsidian-wiki-link",
      "is-unresolved",
    );
    expect(container.querySelector("a[href*='Missing']")).toBeNull();
    expect(
      screen.getByText("[!NOTE] Literal callout").closest("blockquote"),
    ).not.toHaveClass("obsidian-callout");
  });

  test("does not interpret HTML entities as Obsidian delimiters", () => {
    const source = [
      "&#91;[Entity note]] &#61;=entity mark== &#37;%visible comment%%",
      "&lbrack;[Named note]] &equals;=named mark== &num;named-tag",
      "&#99999999; remains renderable",
    ].join("\n");

    const { container } = render(
      <MarkdownPreview path="notes/day.md" source={source} />,
    );

    expect(container.querySelector("p")).toHaveTextContent(
      "[[Entity note]] ==entity mark== %%visible comment%% [[Named note]] ==named mark== #named-tag &#99999999; remains renderable",
    );
    expect(container.querySelector("a,mark,.obsidian-tag")).toBeNull();
  });

  test("maps general character references and CommonMark escapes to raw source", () => {
    const source = [
      "&nbsp; ==Marked after entity==",
      String.raw`\a [[After backslash]]`,
      "&#x110000; [[After invalid entity]]",
    ].join("\n");

    const { container } = render(
      <MarkdownPreview
        availablePaths={[
          "notes/After backslash.md",
          "notes/After invalid entity.md",
        ]}
        path="notes/day.md"
        source={source}
      />,
    );

    expect(container.querySelector("mark")).toHaveTextContent(
      "Marked after entity",
    );
    expect(
      screen.getByRole("link", { name: "After backslash" }),
    ).toHaveAttribute("href", "After%20backslash.md");
    expect(
      screen.getByRole("link", { name: "After invalid entity" }),
    ).toHaveAttribute("href", "After%20invalid%20entity.md");
  });

  test("keeps raw positions after removing comments around other syntax", () => {
    const source = [
      "%%hidden%% [[A]]",
      "visible %%hidden%% ==marked==",
      "[[A]] %%hidden%% [[B]]",
    ].join("\n");

    const { container } = render(
      <MarkdownPreview
        availablePaths={["notes/A.md", "notes/B.md"]}
        path="notes/day.md"
        source={source}
      />,
    );

    expect(screen.getAllByRole("link", { name: "A" })).toHaveLength(2);
    expect(screen.getByRole("link", { name: "B" })).toBeInTheDocument();
    expect(container.querySelector("mark")).toHaveTextContent("marked");
    expect(container).not.toHaveTextContent("hidden");
  });

  test("keeps generated footnote targets separate from authored HTML IDs", () => {
    const source = [
      '<a id="fn-1">Authored anchor</a>',
      '<a id="user-content-fn-1">Prefixed authored anchor</a>',
      "",
      "Reference[^1]",
      "",
      "[^1]: Generated footnote",
    ].join("\n");

    render(<MarkdownPreview path="notes/day.md" source={source} />);

    const authored = screen.getByText("Authored anchor");
    const prefixedAuthored = screen.getByText("Prefixed authored anchor");
    const reference = screen.getByRole("link", { name: "1" });
    const definitionId = reference.getAttribute("href")?.slice(1) ?? "";
    const definition = document.getElementById(definitionId);
    expect(authored).toHaveAttribute("id", "user-content-fn-1");
    expect(prefixedAuthored).toHaveAttribute(
      "id",
      "user-content-user-content-fn-1",
    );
    expect(definition).not.toBe(authored);
    expect(definition).not.toBe(prefixedAuthored);
    expect(definition).toHaveTextContent("Generated footnote");
    expect(
      document.querySelectorAll(`#${CSS.escape(definitionId)}`),
    ).toHaveLength(1);
  });

  test("does not confuse authored footnote attributes with generated nodes", () => {
    const source = [
      '<h2 id="footnote-label">Authored footnote label</h2>',
      "",
      'Reference[^1] <a id="user-content-fnref-1" data-footnote-ref="">Spoof reference</a>',
      "",
      "[^1]: Generated footnote",
    ].join("\n");

    render(<MarkdownPreview path="notes/day.md" source={source} />);

    const reference = screen.getByRole("link", { name: "1" });
    const definition = document.getElementById(
      reference.getAttribute("href")?.slice(1) ?? "",
    );
    const backlink = definition?.querySelector<HTMLAnchorElement>(
      "a[data-footnote-backref]",
    );
    const spoof = screen.getByText("Spoof reference");
    const backlinkTarget = document.getElementById(
      backlink?.getAttribute("href")?.slice(1) ?? "",
    );
    const labelId = reference.getAttribute("aria-describedby") ?? "";
    const generatedLabel = document.getElementById(labelId);

    expect(backlinkTarget).toBe(reference);
    expect(backlinkTarget).not.toBe(spoof);
    expect(generatedLabel).toHaveTextContent("Footnotes");
    expect(generatedLabel).not.toBe(
      screen.getByText("Authored footnote label"),
    );
    expect(document.querySelectorAll(`#${CSS.escape(labelId)}`)).toHaveLength(
      1,
    );
  });

  test("keeps inline Markdown inside callout titles and highlights", () => {
    const source = [
      "> [!NOTE] **Bold title**",
      "> Body",
      "",
      "==before **bold highlight** after==",
    ].join("\n");

    const { container } = render(
      <MarkdownPreview path="notes/day.md" source={source} />,
    );

    const calloutTitle = container.querySelector(".obsidian-callout-title");
    expect(calloutTitle).toHaveTextContent("Bold title");
    expect(calloutTitle?.querySelector("strong")).toHaveTextContent(
      "Bold title",
    );
    const highlight = container.querySelector("mark.obsidian-highlight");
    expect(highlight).toHaveTextContent("before bold highlight after");
    expect(highlight?.querySelector("strong")).toHaveTextContent(
      "bold highlight",
    );
  });

  test("keeps source positions after transforming repeated highlights and callouts", () => {
    const source = [
      "> [!NOTE] ==Marked title==",
      "> Body",
      "",
      "==one **bold1** end== and ==two **bold2** end==",
    ].join("\n");

    const { container } = render(
      <MarkdownPreview path="notes/day.md" source={source} />,
    );

    expect(
      container.querySelector(".obsidian-callout-title mark"),
    ).toHaveTextContent("Marked title");
    const highlights = container.querySelectorAll(
      "p > mark.obsidian-highlight",
    );
    expect(highlights).toHaveLength(2);
    expect(highlights[0]).toHaveTextContent("one bold1 end");
    expect(highlights[1]).toHaveTextContent("two bold2 end");
  });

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

  test("resizes only the dragged image and writes the width to Markdown", () => {
    const onChangeSource = vi.fn();
    const source =
      "![[../_assets/first.png|100]] ![[../_assets/second.png|120]]";
    render(
      <MarkdownPreview
        availablePaths={[
          "notes/day.md",
          "_assets/first.png",
          "_assets/second.png",
        ]}
        onChangeSource={onChangeSource}
        path="notes/day.md"
        source={source}
      />,
    );

    const handles = screen.getAllByRole("separator", {
      name: "画像幅を変更",
    });
    const secondImage = screen.getByRole("img", { name: "second.png" });
    vi.spyOn(secondImage, "getBoundingClientRect").mockReturnValue({
      bottom: 80,
      height: 80,
      left: 0,
      right: 120,
      top: 0,
      width: 120,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(handles[1], { clientX: 0, pointerId: 7 });
    fireEvent.pointerMove(handles[1], { clientX: 80, pointerId: 7 });
    expect(secondImage).toHaveStyle({ width: "200px", height: "auto" });
    fireEvent.pointerUp(handles[1], { clientX: 80, pointerId: 7 });

    expect(onChangeSource).toHaveBeenCalledWith(
      "![[../_assets/first.png|100]] ![[../_assets/second.png|200]]",
    );
  });

  test("supports keyboard resizing and keeps authored widths within the viewport", () => {
    const onChangeSource = vi.fn();
    const { container } = render(
      <MarkdownPreview
        onChangeSource={onChangeSource}
        path="notes/day.md"
        source="![Diagram|140](../_assets/diagram.png)"
      />,
    );

    const image = screen.getByRole("img", { name: "Diagram" });
    expect(image).toHaveStyle({ width: "140px", maxWidth: "100%" });
    fireEvent.keyDown(screen.getByRole("separator", { name: "画像幅を変更" }), {
      key: "ArrowRight",
      shiftKey: true,
    });

    expect(onChangeSource).toHaveBeenCalledWith(
      "![Diagram|190](../_assets/diagram.png)",
    );
    expect(container.querySelector(".markdown-resizable-image")).not.toBeNull();
  });

  test("uses a stable keyboard width before an unsized image has loaded", () => {
    const onChangeSource = vi.fn();
    render(
      <MarkdownPreview
        onChangeSource={onChangeSource}
        path="notes/day.md"
        source="![Diagram](../_assets/diagram.png)"
      />,
    );

    fireEvent.keyDown(screen.getByRole("separator", { name: "画像幅を変更" }), {
      key: "ArrowRight",
    });

    expect(onChangeSource).toHaveBeenCalledWith(
      "![Diagram|330](../_assets/diagram.png)",
    );
  });

  test("reports and uses the rendered width after an unsized image loads", () => {
    const onChangeSource = vi.fn();
    render(
      <MarkdownPreview
        onChangeSource={onChangeSource}
        path="notes/day.md"
        source="![Diagram](../_assets/diagram.png)"
      />,
    );
    const image = screen.getByRole("img", { name: "Diagram" });
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue({
      bottom: 450,
      height: 450,
      left: 0,
      right: 800,
      top: 0,
      width: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.load(image);
    const handle = screen.getByRole("separator", { name: "画像幅を変更" });

    expect(handle).toHaveAttribute("aria-valuenow", "800");
    fireEvent.keyDown(handle, { key: "ArrowRight" });

    expect(onChangeSource).toHaveBeenCalledWith(
      "![Diagram|810](../_assets/diagram.png)",
    );
  });

  test("cancels a pointer resize without changing Markdown", () => {
    const onChangeSource = vi.fn();
    render(
      <MarkdownPreview
        onChangeSource={onChangeSource}
        path="notes/day.md"
        source="![Diagram|140](../_assets/diagram.png)"
      />,
    );
    const image = screen.getByRole("img", { name: "Diagram" });
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue({
      bottom: 80,
      height: 80,
      left: 0,
      right: 140,
      top: 0,
      width: 140,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const handle = screen.getByRole("separator", { name: "画像幅を変更" });

    fireEvent.pointerDown(handle, { clientX: 0, pointerId: 8 });
    fireEvent.pointerMove(handle, { clientX: 60, pointerId: 8 });
    expect(image).toHaveStyle({ width: "200px" });
    fireEvent.pointerCancel(handle, { pointerId: 8 });

    expect(image).toHaveStyle({ width: "140px" });
    expect(onChangeSource).not.toHaveBeenCalled();
  });

  test.each([
    [
      "- [ ] first\n- [x] second\n  - [ ] nested",
      "second",
      "- [ ] first\n- [ ] second\n  - [ ] nested",
    ],
    [
      "- [ ] first\n- [x] second\n  - [ ] nested",
      "nested",
      "- [ ] first\n- [x] second\n  - [x] nested",
    ],
    ["1. [ ] one\n\n2. [ ] two", "two", "1. [ ] one\n\n2. [x] two"],
    ["> - [X] quoted", "quoted", "> - [ ] quoted"],
  ])(
    "toggles the clicked task and writes its marker to Markdown",
    (source, name, expected) => {
      const onChangeSource = vi.fn();
      render(
        <MarkdownPreview
          onChangeSource={onChangeSource}
          path="notes/day.md"
          source={source}
        />,
      );

      fireEvent.click(screen.getByRole("checkbox", { name }));

      expect(onChangeSource).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  test("keeps task checkboxes read-only when the document cannot be changed", () => {
    render(<MarkdownPreview path="notes/day.md" source="- [x] done" />);

    expect(screen.getByRole("checkbox", { name: "done" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "done" })).toBeChecked();
  });

  test("keeps embedded note tasks read-only inside an editable task", async () => {
    const onChangeSource = vi.fn();
    render(
      <MarkdownPreview
        onChangeSource={onChangeSource}
        path="notes/day.md"
        readText={vi.fn().mockResolvedValue("- [ ] inner")}
        source="- [ ] outer ![[target]]"
      />,
    );

    const inner = await screen.findByRole("checkbox", { name: "inner" });
    expect(inner).toBeDisabled();
    fireEvent.click(inner);
    expect(onChangeSource).not.toHaveBeenCalled();
    expect(
      screen.getByRole("checkbox", { name: "outer target" }),
    ).toBeEnabled();
  });

  test("keeps an authored HTML checkbox as written", () => {
    render(
      <MarkdownPreview
        onChangeSource={vi.fn()}
        path="notes/day.md"
        source={'- [ ] task <input type="checkbox" title="authored">'}
      />,
    );

    expect(screen.getByRole("checkbox", { name: "authored" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "task" })).toBeEnabled();
  });

  test("keeps a collapsed image reference resolved after adding a width", () => {
    const original = "![Photo][]\n\n[Photo]: ../_assets/photo.png";
    const resized = resizeMarkdownImage(original, {
      range: { from: 0, to: "![Photo][]".length },
      width: 300,
    });
    expect(resized).not.toBeNull();

    render(<MarkdownPreview path="notes/day.md" source={resized ?? ""} />);

    expect(screen.getByRole("img", { name: "Photo" })).toHaveAttribute(
      "src",
      "/api/v1/content?path=_assets%2Fphoto.png",
    );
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

  test("opens encoded Vault filenames with surrounding spaces or a URI-shaped name", () => {
    const onOpenVaultFile = vi.fn();
    render(
      <MarkdownPreview
        onOpenVaultFile={onOpenVaultFile}
        path="Current.md"
        source="[leading](%20notes.md) [trailing](notes.md%20) [URI-shaped](./https%3Anotes.md)"
      />,
    );

    fireEvent.click(screen.getByRole("link", { name: "leading" }));
    fireEvent.click(screen.getByRole("link", { name: "trailing" }));
    fireEvent.click(screen.getByRole("link", { name: "URI-shaped" }));

    expect(onOpenVaultFile.mock.calls).toEqual([
      [" notes.md"],
      ["notes.md "],
      ["https:notes.md"],
    ]);
  });

  test("opens copied root-relative links from a nested note", () => {
    const onOpenVaultFile = vi.fn();
    render(
      <MarkdownPreview
        path="folder/current.md"
        availablePaths={["note.md", "folder/note.md", "A#B.md"]}
        source="[[/note]] [A#B](/A%23B.md)"
        onOpenVaultFile={onOpenVaultFile}
      />,
    );
    fireEvent.click(screen.getByRole("link", { name: "note" }));
    fireEvent.click(screen.getByRole("link", { name: "A#B" }));
    expect(onOpenVaultFile.mock.calls).toEqual([["note.md"], ["A#B.md"]]);
  });

  test("removes navigation from Vault-relative links that escape or encode traversal", () => {
    render(
      <MarkdownPreview
        path="notes/day.md"
        source="[escape](../../outside.md) [encoded](%2e%2e/outside.md) [fragment](#heading) [invalid fragment](#%ZZ)"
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
    expect(screen.getByText("invalid fragment")).not.toHaveAttribute("href");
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
      screen.getByRole("region", { name: "Markdown プレビュー" }),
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

  test("renders inline and display math without trusting resource commands", () => {
    const source = [
      "Inline $E = mc^2$.",
      "",
      "$$",
      String.raw`\int_0^1 x^2\,dx`,
      "$$",
      "",
      String.raw`$\includegraphics{https://example.com/tracker.png}$`,
    ].join("\n");

    const { container } = render(
      <MarkdownPreview path="notes/math.md" source={source} />,
    );

    expect(container.querySelectorAll(".katex")).toHaveLength(3);
    expect(container.querySelector(".katex-display")).toBeInTheDocument();
    expect(container.querySelector("math[xmlns]")).not.toBeNull();
    expect(container.querySelector(".katex[role='math']")).toHaveAttribute(
      "aria-label",
      "E = mc^2",
    );
    expect(container.querySelector("img,svg image")).toBeNull();
    expect(
      container.querySelector("[href*='example.com'],[src*='example.com']"),
    ).toBeNull();
  });

  test("renders only authored Mermaid fences as diagrams", () => {
    const source = [
      "```mermaid",
      "graph TD",
      "A --> B",
      "```",
      "",
      '<pre><code class="language-mermaid">graph TD\nRaw --&gt; HTML</code></pre>',
    ].join("\n");

    const { container } = render(
      <MarkdownPreview path="notes/diagram.md" source={source} />,
    );

    expect(container.querySelectorAll("figure.mermaid-diagram")).toHaveLength(
      1,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Mermaidを描画中");
    expect(screen.getByText(/Raw --> HTML/u).closest("code")).toHaveClass(
      "language-mermaid",
    );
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

test("renders a saved link card with its external OGP image", () => {
  const { rerender } = render(
    <MarkdownPreview
      path="note.md"
      source={
        '<a class="slate-link-card" href="https://example.com/article"><img class="slate-link-card-image" src="https://example.com/cover.png" alt="" /><span><strong>記事のタイトル</strong><span>記事の説明</span><em>Example</em></span></a>'
      }
    />,
  );
  const card = screen.getByRole("link", { name: /記事のタイトル/ });
  expect(card).toHaveClass("slate-link-card");
  expect(card.querySelector("img")).toHaveAttribute(
    "src",
    "https://example.com/cover.png",
  );
  expect(card.querySelector("img")).toHaveAttribute(
    "referrerpolicy",
    "no-referrer",
  );
  expect(card).toHaveTextContent("記事の説明");
  const image = card.querySelector("img");
  if (!image) throw new Error("Missing card image");
  fireEvent.error(image);
  expect(image.hidden).toBe(true);
  rerender(
    <MarkdownPreview
      path="note.md"
      source='<a class="slate-link-card" href="https://example.com/article"><img class="slate-link-card-image" src="https://example.com/new-cover.png" alt="" /><strong>記事のタイトル</strong></a>'
    />,
  );
  const replacement = screen
    .getByRole("link", { name: /記事のタイトル/ })
    .querySelector("img");
  if (!replacement) throw new Error("Missing card image");
  fireEvent.load(replacement);
  expect(replacement.hidden).toBe(false);
});

test("selects embeds by MIME type and exposes image failures with a download", () => {
  const { container } = render(
    <MarkdownPreview
      path="note.md"
      source={
        "![[photo.heic|320]]\n\n![[photo.heif|Holiday]]\n\n![[scan.tiff]]\n\n![[clip.mkv]]\n\n![[sound.weba]]\n\n![[unknown.bin]]"
      }
      onChangeSource={vi.fn()}
    />,
  );
  const image = screen.getByRole("img", { name: "photo.heic" });
  expect(image).toHaveStyle({ width: "320px" });
  expect(screen.getByRole("img", { name: "Holiday" })).toHaveAttribute(
    "src",
    "/api/v1/content?path=photo.heif",
  );
  expect(screen.getByRole("img", { name: "scan.tiff" })).toBeVisible();
  expect(container.querySelector("video")).toHaveAttribute(
    "src",
    "/api/v1/content?path=clip.mkv",
  );
  expect(container.querySelector("audio")).toHaveAttribute(
    "src",
    "/api/v1/content?path=sound.weba",
  );
  expect(screen.getByRole("link", { name: "unknown.bin" })).toBeVisible();
  fireEvent.error(image);
  expect(screen.getByRole("alert")).toHaveTextContent("画像を表示できません");
  expect(
    screen
      .getAllByRole("link", { name: "ダウンロード" })
      .some(
        (link) =>
          link.getAttribute("href") === "/api/v1/content?path=photo.heic",
      ),
  ).toBe(true);
});
