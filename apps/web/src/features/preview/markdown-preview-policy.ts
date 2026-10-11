import { defaultSchema } from "rehype-sanitize";

const unsupportedResourceTags = new Set([
  "picture",
  "source",
  "video",
  "audio",
  "track",
  "iframe",
  "object",
  "embed",
  "link",
  "script",
]);

export const markdownSanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames?.filter(
      (tagName) => !unsupportedResourceTags.has(tagName),
    ) ?? []),
    "aside",
    "details",
    "mark",
    "summary",
  ],
  attributes: {
    ...defaultSchema.attributes,
    a: [
      ...(defaultSchema.attributes?.a ?? []).filter((attribute) =>
        typeof attribute === "string"
          ? attribute !== "className"
          : attribute[0] !== "className",
      ),
      [
        "className",
        "data-footnote-backref",
        "obsidian-wiki-link",
        "obsidian-embed",
        "slate-link-card",
        "is-unresolved",
      ] as const,
    ],
    aside: [
      [
        "className",
        "obsidian-callout",
        /^obsidian-callout-[a-z\d_-]+$/,
      ] as const,
      ["dataCallout", /^[a-z\d_-]+$/] as const,
    ],
    code: [...(defaultSchema.attributes?.code ?? []), ["className", /^math-/]],
    input: [
      ...(defaultSchema.attributes?.input ?? []),
      ["type", "checkbox"],
      "checked",
      "disabled",
    ],
    details: [
      [
        "className",
        "obsidian-callout",
        /^obsidian-callout-[a-z\d_-]+$/,
      ] as const,
      ["dataCallout", /^[a-z\d_-]+$/] as const,
      "open",
    ],
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      ["className", "obsidian-callout-title"] as const,
    ],
    img: [
      ...(defaultSchema.attributes?.img ?? []),
      ["className", "obsidian-embed-image", "slate-link-card-image"] as const,
      ["width", /^\d+$/] as const,
    ],
    mark: [["className", "obsidian-highlight"] as const],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      [
        "className",
        "obsidian-tag",
        "obsidian-wiki-link",
        "obsidian-embed",
        "is-unresolved",
      ] as const,
      ["dataTag", /^[\p{Letter}\p{Number}_/-]+$/u] as const,
    ],
    summary: [["className", "obsidian-callout-title"] as const],
    source: [],
    video: [],
    audio: [],
    track: [],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto"],
    src: ["http", "https"],
  },
};
