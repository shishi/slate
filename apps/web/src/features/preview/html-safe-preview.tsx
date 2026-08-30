import { useEffect, useMemo, useRef } from "react";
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
  initialScrollTop = 0,
  onScroll,
}: {
  source: string;
  path: string;
  initialScrollTop?: number;
  onScroll?: (scrollTop: number) => void;
}) {
  const srcDoc = useMemo(() => sanitizedHtml(source, path), [path, source]);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const detachScrollRef = useRef<(() => void) | null>(null);
  const initialScrollTopRef = useRef(initialScrollTop);
  const onScrollRef = useRef(onScroll);
  initialScrollTopRef.current = initialScrollTop;
  onScrollRef.current = onScroll;

  useEffect(
    () => () => {
      detachScrollRef.current?.();
    },
    [],
  );

  const attachScroll = () => {
    detachScrollRef.current?.();
    detachScrollRef.current = null;
    const frameWindow = frameRef.current?.contentWindow;
    if (!frameWindow) return;
    try {
      frameWindow.scrollTo(0, initialScrollTopRef.current);
      const reportScroll = () => onScrollRef.current?.(frameWindow.scrollY);
      frameWindow.addEventListener("scroll", reportScroll, { passive: true });
      detachScrollRef.current = () =>
        frameWindow.removeEventListener("scroll", reportScroll);
    } catch {
      // A navigation outside Slate's same-origin content disables scroll tracking.
    }
  };

  return (
    <iframe
      className="html-safe-preview"
      name="slate-html-safe-preview"
      onLoad={attachScroll}
      ref={frameRef}
      sandbox="allow-same-origin"
      srcDoc={srcDoc}
      title="HTML Safeプレビュー"
    />
  );
}
