import DOMPurify from "dompurify";
import { useMemo } from "react";
import { htmlOutline, htmlPreviewForbiddenTags } from "./document-outline";
import { vaultContentUrl } from "./safe-url";

const forbiddenAttributes = [
  "style",
  "srcdoc",
  "srcset",
  "action",
  "formaction",
  "poster",
  "background",
  "xlink:href",
  "onclick",
  "onerror",
  "onload",
] as const;

const forbiddenAttributeSet = new Set<string>(forbiddenAttributes);

const removedUrlAttributes = new Set([
  "action",
  "formaction",
  "poster",
  "background",
  "xlink:href",
]);

function rewriteDependencyUrls(source: string, path: string): string {
  const document = new DOMParser().parseFromString(source, "text/html");
  for (const element of document.querySelectorAll(
    htmlPreviewForbiddenTags.join(","),
  )) {
    element.remove();
  }
  const outline = htmlOutline(source);
  for (const [index, heading] of [
    ...document.querySelectorAll("h1,h2,h3,h4,h5,h6"),
  ].entries()) {
    const id = outline[index]?.id;
    if (id) heading.id = id;
  }
  for (const element of document.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || forbiddenAttributeSet.has(name)) {
        element.removeAttribute(attribute.name);
      }
    }
    for (const attribute of removedUrlAttributes) {
      element.removeAttribute(attribute);
    }
    for (const attribute of ["href", "src"] as const) {
      const rawUrl = element.getAttribute(attribute);
      if (rawUrl === null) continue;
      const rewritten = vaultContentUrl(path, rawUrl);
      if (rewritten === null) element.removeAttribute(attribute);
      else element.setAttribute(attribute, rewritten);
    }
  }
  return document.body.innerHTML;
}

function sanitizedHtml(source: string, path: string): string {
  return DOMPurify.sanitize(rewriteDependencyUrls(source, path), {
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    FORBID_ATTR: [...forbiddenAttributes],
    FORBID_TAGS: [...htmlPreviewForbiddenTags],
  });
}

export function HtmlSafePreview({
  source,
  path,
}: {
  source: string;
  path: string;
}) {
  const srcDoc = useMemo(() => sanitizedHtml(source, path), [path, source]);

  return (
    <iframe
      className="html-safe-preview"
      sandbox=""
      srcDoc={srcDoc}
      title="HTML Safeプレビュー"
    />
  );
}
