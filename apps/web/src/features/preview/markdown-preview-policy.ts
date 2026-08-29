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
  tagNames: defaultSchema.tagNames?.filter(
    (tagName) => !unsupportedResourceTags.has(tagName),
  ),
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code ?? []), ["className", /^math-/]],
    input: [
      ...(defaultSchema.attributes?.input ?? []),
      ["type", "checkbox"],
      "checked",
      "disabled",
    ],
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
