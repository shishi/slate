import { useMemo } from "react";
import {
  assignHtmlHeadingIds,
  prepareHtmlPreviewDocument,
  sanitizeHtmlPreviewDocument,
} from "./document-outline";
import { vaultContentUrl } from "./safe-url";

function rewriteDependencyUrls(document: Document, path: string): void {
  for (const element of document.querySelectorAll("*")) {
    for (const attribute of ["href", "src"] as const) {
      const rawUrl = element.getAttribute(attribute);
      if (rawUrl === null) continue;
      const rewritten = vaultContentUrl(path, rawUrl);
      if (rewritten === null) element.removeAttribute(attribute);
      else element.setAttribute(attribute, rewritten);
    }
  }
}

function sanitizedHtml(source: string, path: string): string {
  const prepared = prepareHtmlPreviewDocument(source);
  rewriteDependencyUrls(prepared, path);
  const sanitized = sanitizeHtmlPreviewDocument(prepared);
  assignHtmlHeadingIds(sanitized);
  return sanitized.body.innerHTML;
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
      name="slate-html-safe-preview"
      sandbox=""
      srcDoc={srcDoc}
      title="HTML Safeプレビュー"
    />
  );
}
