import { generate, ident, walk } from "css-tree";
import { useEffect, useMemo, useRef, useState } from "react";
import { messages } from "../../ui/messages";
import {
  assignHtmlHeadingIds,
  currentPreviewHeading,
  prepareHtmlPreviewDocument,
  sanitizeHtmlPreviewDocument,
} from "./document-outline";
import { parseCss } from "./parse-css";
import {
  embeddedSrcset,
  isEmbeddedImageOrFontUrl,
  isEmbeddedImageUrl,
  vaultContentPath,
  vaultContentUrl,
} from "./safe-url";

const imageElements = new Set(["IMG", "SOURCE"]);

function rewriteDependencyUrls(document: Document, path: string): void {
  for (const element of document.querySelectorAll("*")) {
    const image = imageElements.has(element.tagName);
    const rewrite = (rawUrl: string) =>
      image && isEmbeddedImageUrl(rawUrl)
        ? rawUrl
        : vaultContentUrl(path, rawUrl);
    const srcset = element.getAttribute("srcset");
    if (srcset !== null) {
      const images: Element[] = [];
      if (element.tagName === "IMG") images.push(element);
      else if (
        element.tagName === "SOURCE" &&
        element.parentElement?.tagName === "PICTURE"
      )
        for (
          let next = element.nextElementSibling;
          next;
          next = next.nextElementSibling
        )
          if (next.tagName === "IMG") images.push(next);
      const kept = embeddedSrcset(
        srcset,
        images.map((image) => image.getAttribute("src")),
      );
      if (kept) element.setAttribute("srcset", kept);
      else element.removeAttribute("srcset");
    }
    for (const attribute of ["href", "src"] as const) {
      const rawUrl = element.getAttribute(attribute);
      if (rawUrl === null) continue;
      if (
        element.tagName === "A" &&
        attribute === "href" &&
        rawUrl.startsWith("#")
      )
        continue;
      const rewritten = rewrite(rawUrl);
      if (rewritten === null) element.removeAttribute(attribute);
      else
        element.setAttribute(
          attribute,
          rewritten +
            (element.tagName === "A" && rawUrl.includes("#")
              ? rawUrl.slice(rawUrl.indexOf("#"))
              : ""),
        );
    }
    element.removeAttribute("target");
    element.removeAttribute("download");
  }
}

function sanitizedHtml(source: string, path: string): Document {
  const prepared = prepareHtmlPreviewDocument(source);
  rewriteDependencyUrls(prepared, path);
  const sanitized = sanitizeHtmlPreviewDocument(prepared);
  assignHtmlHeadingIds(sanitized);
  const policy = sanitized.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content =
    "default-src 'none'; img-src 'self' data:; font-src 'self' data:; style-src 'unsafe-inline' blob:; base-uri 'none'; form-action 'none'";
  sanitized.head.append(policy);
  return sanitized;
}

async function previewCss(
  source: string,
  path: string,
  readText: ((path: string) => Promise<string>) | undefined,
  ancestors: ReadonlySet<string>,
  objectUrl: (source: string) => string,
): Promise<string> {
  const tree = parseCss(source);
  const imports: Promise<void>[] = [];
  walk(tree, function (node, item, list) {
    if (
      node.type === "Atrule" &&
      ident.decode(node.name).toLowerCase() === "import"
    ) {
      const target =
        node.prelude?.type === "AtrulePrelude"
          ? node.prelude.children.first
          : null;
      const dependency =
        target && (target.type === "Url" || target.type === "String")
          ? vaultContentPath(path, target.value)
          : null;
      if (!target || !dependency || !readText || ancestors.has(dependency)) {
        list.remove(item);
        return this.skip;
      }
      const nextAncestors = new Set(ancestors).add(dependency);
      imports.push(
        readText(dependency)
          .then((css) =>
            previewCss(css, dependency, readText, nextAncestors, objectUrl),
          )
          .then((css) => {
            if (target.type === "Url" || target.type === "String")
              target.value = objectUrl(css);
          }),
      );
      return this.skip;
    }
    if (
      node.type === "Url" ||
      (node.type === "String" &&
        this.function &&
        /^(?:-webkit-)?image(?:-set)?$/i.test(ident.decode(this.function.name)))
    ) {
      if (!isEmbeddedImageOrFontUrl(node.value))
        node.value = vaultContentUrl(path, node.value) ?? "about:blank";
    }
  });
  await Promise.all(imports);
  return generate(tree);
}

export function HtmlSafePreview({
  source,
  path,
  initialScrollTop = 0,
  initialHeadingId,
  onScroll,
  onHeadingChange,
  onOpenVaultFile,
  readText,
}: {
  source: string;
  path: string;
  initialScrollTop?: number;
  initialHeadingId?: string;
  onScroll?: (scrollTop: number) => void;
  onHeadingChange?: (headingId: string | null) => void;
  onOpenVaultFile?: (path: string, headingId?: string) => void;
  readText?: (path: string) => Promise<string>;
}) {
  const baseDocument = useMemo(
    () => sanitizedHtml(source, path),
    [path, source],
  );
  const styleElements = useMemo(
    () => [
      ...new DOMParser()
        .parseFromString(source, "text/html")
        .querySelectorAll("style, link[rel~='stylesheet']"),
    ],
    [source],
  );
  const [styledDocument, setStyledDocument] = useState<{
    source: string;
    path: string;
    html: string;
    failures: string[];
  } | null>(null);
  const currentStyles =
    styledDocument?.source === source && styledDocument.path === path
      ? styledDocument
      : null;
  const srcDoc =
    currentStyles?.html ??
    `<!doctype html>${baseDocument.documentElement.outerHTML}`;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const detachScrollRef = useRef<(() => void) | null>(null);
  const initialScrollTopRef = useRef(initialScrollTop);
  const onScrollRef = useRef(onScroll);
  const onHeadingChangeRef = useRef(onHeadingChange);
  const onOpenVaultFileRef = useRef(onOpenVaultFile);
  const initialHeadingRef = useRef({
    path,
    id: initialHeadingId,
    applied: false,
  });
  const stylesReadyRef = useRef(false);
  initialScrollTopRef.current = initialScrollTop;
  onScrollRef.current = onScroll;
  onHeadingChangeRef.current = onHeadingChange;
  onOpenVaultFileRef.current = onOpenVaultFile;
  if (
    initialHeadingRef.current.path !== path ||
    initialHeadingRef.current.id !== initialHeadingId
  )
    initialHeadingRef.current = { path, id: initialHeadingId, applied: false };
  stylesReadyRef.current = styleElements.length === 0 || currentStyles !== null;

  useEffect(() => {
    let active = true;
    const urls: string[] = [];
    const failures: string[] = [];
    const objectUrl = (css: string) => {
      const url = URL.createObjectURL(new Blob([css], { type: "text/css" }));
      if (active) urls.push(url);
      else URL.revokeObjectURL(url);
      return url;
    };
    const document = baseDocument.cloneNode(true) as Document;
    void Promise.all(
      styleElements.map(async (element) => {
        const dependency =
          element.tagName === "LINK"
            ? vaultContentPath(path, element.getAttribute("href") ?? "")
            : path;
        if (!dependency || element.hasAttribute("disabled")) return null;
        try {
          const css =
            element.tagName === "STYLE"
              ? (element.textContent ?? "")
              : await readText?.(dependency);
          if (css === undefined) throw new Error("css_unavailable");
          const text = await previewCss(
            css,
            dependency,
            readText,
            new Set([dependency]),
            objectUrl,
          );
          const style = document.createElement("style");
          // A CSS string can contain a literal closing style tag; escape it before HTML serialization.
          style.textContent = text.replaceAll("<", "\\3c ");
          const media = element.getAttribute("media");
          if (media) style.media = media;
          return style;
        } catch {
          failures.push(dependency);
          return null;
        }
      }),
    ).then((styles) => {
      if (!active) return;
      for (const style of styles) if (style) document.head.append(style);
      setStyledDocument({
        source,
        path,
        html: `<!doctype html>${document.documentElement.outerHTML}`,
        failures,
      });
    });
    return () => {
      active = false;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [source, path, baseDocument, readText, styleElements]);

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
      const frameDocument = frameWindow.document;
      frameWindow.scrollTo(0, initialScrollTopRef.current);
      const heading = initialHeadingRef.current;
      if (heading.id && !heading.applied && stylesReadyRef.current) {
        frameDocument
          .getElementById(heading.id)
          ?.scrollIntoView({ block: "start" });
        heading.applied = true;
      }
      const reportScroll = () => {
        onScrollRef.current?.(frameWindow.scrollY);
        onHeadingChangeRef.current?.(
          currentPreviewHeading(
            frameDocument.documentElement,
            0,
            frameWindow.scrollY > 0 &&
              frameWindow.scrollY + frameWindow.innerHeight >=
                frameDocument.documentElement.scrollHeight - 1,
          ),
        );
      };
      frameWindow.addEventListener("scroll", reportScroll, { passive: true });
      const openLink = (event: MouseEvent) => {
        const target = event.target;
        const anchor =
          target && "closest" in target
            ? (target as Element).closest("a[href]")
            : null;
        if (!anchor) return;
        event.preventDefault();
        const href = anchor.getAttribute("href") ?? "";
        try {
          const url = new URL(href, window.location.href);
          const headingId = url.hash
            ? decodeURIComponent(url.hash.slice(1))
            : undefined;
          if (href.startsWith("#")) {
            if (headingId)
              frameDocument
                .getElementById(headingId)
                ?.scrollIntoView({ block: "start" });
          } else {
            const destination = url.searchParams.get("path");
            if (
              url.origin === window.location.origin &&
              url.pathname === "/api/v1/content" &&
              destination
            )
              onOpenVaultFileRef.current?.(destination, headingId);
          }
        } catch {
          // Malformed fragments are inert, just like rejected dependency URLs.
        }
      };
      frameDocument.addEventListener("click", openLink);
      frameDocument.addEventListener("auxclick", openLink);
      detachScrollRef.current = () => {
        frameWindow.removeEventListener("scroll", reportScroll);
        frameDocument.removeEventListener("click", openLink);
        frameDocument.removeEventListener("auxclick", openLink);
      };
    } catch {
      // A navigation outside Slate's same-origin content disables scroll tracking.
    }
  };

  return (
    <>
      {currentStyles?.failures.length ? (
        <p role="status">
          {messages.preview.cssFailure(
            messages.common.list(currentStyles.failures),
          )}
        </p>
      ) : null}
      <iframe
        className="html-safe-preview"
        name="slate-html-safe-preview"
        onLoad={attachScroll}
        ref={frameRef}
        sandbox="allow-same-origin"
        srcDoc={srcDoc}
        title={messages.preview.htmlTitle}
      />
    </>
  );
}
