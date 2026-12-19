import {
  Children,
  createContext,
  createElement,
  type HTMLAttributes,
  type ImgHTMLAttributes,
  isValidElement,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  type PointerEvent,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { mediaKind, mediaTypeForPath } from "../../../../../shared/media-kind";
import { messages } from "../../ui/messages";
import { DownloadLink, MediaViewer } from "../viewers/media-viewer";
import { PdfViewer } from "../viewers/pdf-viewer";
import {
  markdownHeadingIdsByOffset,
  markdownOutline,
} from "./document-outline";
import { HighlightedCode } from "./highlighted-code";
import {
  MAX_MARKDOWN_IMAGE_WIDTH,
  MIN_MARKDOWN_IMAGE_WIDTH,
  markdownImageAlt,
  markdownImageWidth,
  resizeMarkdownImage,
} from "./markdown-image-size";
import { markdownSanitizeSchema } from "./markdown-preview-policy";
import { toggleMarkdownTask } from "./markdown-task";
import { MermaidDiagram } from "./mermaid-diagram";
import { remarkObsidian } from "./obsidian-markdown";
import { safeLink, vaultContentPath, vaultContentUrl } from "./safe-url";
import "katex/dist/katex.min.css";

export { markdownSanitizeSchema } from "./markdown-preview-policy";

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
  children?: HastNode[];
};

type PositionedProps = HTMLAttributes<HTMLElement> & { node?: HastNode };

type CodeChildProps = { children?: ReactNode; className?: string };

type PreviewImageProps = ImgHTMLAttributes<HTMLImageElement> & {
  node?: HastNode;
};

type ImageResize = {
  range: { from: number; to: number };
  resolvedVaultPath: string | null;
  width: number;
};

function vaultPathFromContentUrl(src: string | undefined): string | null {
  if (!src) return null;
  try {
    const url = new URL(src, "https://slate.invalid/");
    return url.pathname === "/api/v1/content"
      ? url.searchParams.get("path")
      : null;
  } catch {
    return null;
  }
}

function ResizableMarkdownImage({
  node,
  onResize,
  ...properties
}: PreviewImageProps & { onResize?: (resize: ImageResize) => void }) {
  const {
    alt,
    onLoad,
    src,
    style,
    width: widthProperty,
    ...imageProperties
  } = properties;
  const authoredWidth = markdownImageWidth(alt, widthProperty);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [previewWidth, setPreviewWidth] = useState(authoredWidth);
  const [reportedWidth, setReportedWidth] = useState(authoredWidth ?? 320);
  const imageRef = useRef<HTMLImageElement>(null);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    width: number;
  } | null>(null);
  const from = node?.position?.start?.offset;
  const to = node?.position?.end?.offset;
  const canResize =
    onResize !== undefined &&
    typeof from === "number" &&
    typeof to === "number" &&
    to > from;

  useEffect(() => {
    setPreviewWidth(authoredWidth);
    setReportedWidth(authoredWidth ?? 320);
  }, [authoredWidth]);

  const bounded = (width: number) =>
    Math.min(
      MAX_MARKDOWN_IMAGE_WIDTH,
      Math.max(MIN_MARKDOWN_IMAGE_WIDTH, Math.round(width)),
    );
  const commit = (width: number) => {
    if (!canResize || typeof from !== "number" || typeof to !== "number") {
      return;
    }
    onResize({
      range: { from, to },
      resolvedVaultPath: vaultPathFromContentUrl(src),
      width: bounded(width),
    });
  };
  const handlePointerDown = (event: PointerEvent<HTMLHRElement>) => {
    const renderedWidth = imageRef.current?.getBoundingClientRect().width ?? 0;
    const startWidth = bounded(renderedWidth || previewWidth || 320);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      width: startWidth,
    };
    setReportedWidth(startWidth);
    event.preventDefault();
  };
  const handlePointerMove = (event: PointerEvent<HTMLHRElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    current.width = bounded(
      current.startWidth + event.clientX - current.startX,
    );
    setPreviewWidth(current.width);
    setReportedWidth(current.width);
  };
  const finishPointerResize = (event: PointerEvent<HTMLHRElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    commit(current.width);
  };
  const cancelPointerResize = (event: PointerEvent<HTMLHRElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    const startWidth = drag.current.startWidth;
    drag.current = null;
    setPreviewWidth(authoredWidth);
    setReportedWidth(authoredWidth ?? startWidth);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLHRElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const delta =
      (event.shiftKey ? 50 : 10) * (event.key === "ArrowRight" ? 1 : -1);
    const renderedWidth = imageRef.current?.getBoundingClientRect().width ?? 0;
    const nextWidth = bounded((previewWidth ?? (renderedWidth || 320)) + delta);
    setPreviewWidth(nextWidth);
    setReportedWidth(nextWidth);
    commit(nextWidth);
    event.preventDefault();
  };

  const image = (
    <img
      {...imageProperties}
      alt={markdownImageAlt(alt)}
      onError={() => setFailedUrl(src ?? null)}
      onLoad={(event) => {
        onLoad?.(event);
        if (authoredWidth !== null) return;
        const width =
          event.currentTarget.getBoundingClientRect().width ||
          event.currentTarget.naturalWidth ||
          320;
        setReportedWidth(bounded(width));
      }}
      ref={imageRef}
      src={src}
      style={{
        ...style,
        ...(previewWidth === null ? {} : { width: `${previewWidth}px` }),
        maxWidth: "100%",
        height: "auto",
      }}
    />
  );
  if (src && failedUrl === src) {
    const path = vaultPathFromContentUrl(src);
    return (
      <span>
        <span role="alert">{messages.image.loadFailed}</span>
        {path ? <DownloadLink path={path} contentUrl={src} /> : null}
      </span>
    );
  }
  if (!canResize) return image;
  return (
    <span className="markdown-resizable-image">
      {image}
      <hr
        aria-label={messages.preview.resizeImage}
        aria-orientation="vertical"
        aria-valuemax={MAX_MARKDOWN_IMAGE_WIDTH}
        aria-valuemin={MIN_MARKDOWN_IMAGE_WIDTH}
        aria-valuenow={reportedWidth}
        className="markdown-image-resize-handle"
        onKeyDown={handleKeyDown}
        onFocus={() => {
          if (previewWidth !== null) return;
          const width = imageRef.current?.getBoundingClientRect().width ?? 0;
          setReportedWidth(bounded(width || 320));
        }}
        onPointerCancel={cancelPointerResize}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerResize}
        tabIndex={0}
      />
    </span>
  );
}

function sourcePositionedComponent(tagName: string) {
  return ({ node, ...properties }: PositionedProps) => {
    const offset = node?.position?.start?.offset;
    return createElement(tagName, {
      ...properties,
      ...(typeof offset === "number"
        ? { "data-slate-source-offset": offset }
        : {}),
    });
  };
}

const sourcePositionedComponents = {
  div: sourcePositionedComponent("div"),
  p: sourcePositionedComponent("p"),
  h1: sourcePositionedComponent("h1"),
  h2: sourcePositionedComponent("h2"),
  h3: sourcePositionedComponent("h3"),
  h4: sourcePositionedComponent("h4"),
  h5: sourcePositionedComponent("h5"),
  h6: sourcePositionedComponent("h6"),
} as Components;

function markdownLinkHref(documentPath: string, rawUrl: string): string | null {
  try {
    decodeURIComponent(rawUrl);
  } catch {
    return null;
  }
  if (vaultContentPath(documentPath, rawUrl)) return rawUrl;
  const link = safeLink(rawUrl);
  if (!link) return null;
  if (
    rawUrl.startsWith("#") ||
    (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) ||
    link.external ||
    /^(?:https?:|mailto:)/i.test(rawUrl)
  ) {
    return link.href;
  }
  return null;
}

function assignMarkdownHeadingIds(idsByOffset: ReadonlyMap<number, string>) {
  return () => (tree: HastNode) => {
    const visit = (node: HastNode): void => {
      const offset = node.position?.start?.offset;
      if (
        node.type === "element" &&
        /^h[1-6]$/.test(node.tagName ?? "") &&
        typeof offset === "number"
      ) {
        const id = idsByOffset.get(offset);
        if (id) node.properties = { ...node.properties, id };
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

function labelRenderedMath() {
  return () => (tree: HastNode) => {
    const textContent = (node: HastNode): string =>
      node.type === "text"
        ? (node.value ?? "")
        : (node.children ?? []).map(textContent).join("");
    const annotation = (node: HastNode): HastNode | null => {
      if (
        node.tagName === "annotation" &&
        node.properties?.encoding === "application/x-tex"
      ) {
        return node;
      }
      for (const child of node.children ?? []) {
        const found = annotation(child);
        if (found) return found;
      }
      return null;
    };
    const visit = (node: HastNode): void => {
      const className = node.properties?.className;
      if (
        node.tagName === "span" &&
        Array.isArray(className) &&
        className.includes("katex")
      ) {
        const tex = annotation(node);
        if (tex) {
          node.properties = {
            ...node.properties,
            ariaLabel: textContent(tex),
            role: "math",
          };
        }
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

function isolateGeneratedFootnoteIds(source: string) {
  return () => (tree: HastNode) => {
    const beginsAtFootnoteSyntax = (node: HastNode): boolean => {
      const offset = node.position?.start?.offset;
      return (
        typeof offset === "number" && source.slice(offset, offset + 2) === "[^"
      );
    };
    const generatedReferences = new Set<HastNode>();
    const generatedDefinitions = new Set<HastNode>();
    const collectGeneratedSyntax = (node: HastNode): void => {
      const properties = node.properties;
      if (
        node.tagName === "a" &&
        properties !== undefined &&
        "dataFootnoteRef" in properties &&
        beginsAtFootnoteSyntax(node)
      ) {
        generatedReferences.add(node);
      }
      if (
        node.tagName === "li" &&
        typeof properties?.id === "string" &&
        /^user-content-fn-/u.test(properties.id) &&
        beginsAtFootnoteSyntax(node)
      ) {
        generatedDefinitions.add(node);
      }
      for (const child of node.children ?? []) collectGeneratedSyntax(child);
    };
    collectGeneratedSyntax(tree);

    const containsGeneratedDefinition = (node: HastNode): boolean => {
      if (generatedDefinitions.has(node)) return true;
      return (node.children ?? []).some(containsGeneratedDefinition);
    };
    const generatedIdNodes = new Set<HastNode>([
      ...generatedReferences,
      ...generatedDefinitions,
    ]);
    const collectGeneratedLabels = (node: HastNode): void => {
      if (node.tagName === "section" && containsGeneratedDefinition(node)) {
        for (const child of node.children ?? []) {
          if (
            /^h[1-6]$/u.test(child.tagName ?? "") &&
            typeof child.properties?.id === "string" &&
            child.position === undefined
          ) {
            generatedIdNodes.add(child);
          }
        }
        return;
      }
      for (const child of node.children ?? []) collectGeneratedLabels(child);
    };
    collectGeneratedLabels(tree);

    const authoredIds = new Set<string>();
    const collectAuthoredIds = (node: HastNode): void => {
      const id = node.properties?.id;
      if (typeof id === "string") {
        if (!generatedIdNodes.has(node)) authoredIds.add(id);
      }
      for (const child of node.children ?? []) {
        collectAuthoredIds(child);
      }
    };
    collectAuthoredIds(tree);

    const generatedIds = new Map<string, string>();
    const assignedIds = new Set<string>();
    for (const node of generatedIdNodes) {
      const id = node.properties?.id;
      if (typeof id !== "string") continue;
      let candidate = `slate-${id}`;
      let suffix = 2;
      while (authoredIds.has(candidate) || assignedIds.has(candidate)) {
        candidate = `slate-${suffix}-${id}`;
        suffix += 1;
      }
      generatedIds.set(id, candidate);
      assignedIds.add(candidate);
      node.properties = { ...node.properties, id: candidate };
    }

    const alignLinks = (
      node: HastNode,
      inGeneratedDefinition: boolean,
    ): void => {
      const properties = node.properties;
      const href = properties?.href;
      const generatedReference = generatedReferences.has(node);
      const generatedDefinition =
        inGeneratedDefinition || generatedDefinitions.has(node);
      if (
        node.type === "element" &&
        typeof href === "string" &&
        href.startsWith("#") &&
        properties &&
        (generatedReference ||
          (generatedDefinition && "dataFootnoteBackref" in properties))
      ) {
        const target = generatedIds.get(href.slice(1));
        if (target) {
          node.properties = {
            ...properties,
            href: `#user-content-${target}`,
          };
        }
      }
      if (generatedReference && properties) {
        const describedBy = properties.ariaDescribedBy;
        const identifiers = Array.isArray(describedBy)
          ? describedBy
          : typeof describedBy === "string"
            ? [describedBy]
            : [];
        if (identifiers.length > 0) {
          node.properties = {
            ...node.properties,
            ariaDescribedBy: identifiers.map((identifier) => {
              const generated =
                typeof identifier === "string"
                  ? generatedIds.get(identifier)
                  : undefined;
              return generated ?? identifier;
            }),
          };
        }
      }
      for (const child of node.children ?? []) {
        alignLinks(child, generatedDefinition);
      }
    };
    alignLinks(tree, false);
  };
}

function EmbeddedNote({
  path,
  heading,
  readText,
  localSource,
  availablePaths,
  ancestors,
  onOpenVaultFile,
}: {
  path: string;
  heading?: string;
  readText?: (path: string) => Promise<string>;
  localSource?: string;
  availablePaths?: readonly string[];
  ancestors: readonly string[];
  onOpenVaultFile?: (path: string, headingId?: string) => void;
}) {
  const [content, setContent] = useState<{
    path: string;
    source: string;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void (
      localSource !== undefined
        ? Promise.resolve(localSource)
        : (readText?.(path) ?? Promise.reject(new Error("embed_unavailable")))
    )
      .then((source) => {
        if (active) setContent({ path, source });
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [path, readText, localSource]);
  if (failed) return <p role="alert">{messages.preview.embedFailed}</p>;
  if (!content || content.path !== path)
    return <p role="status">{messages.preview.embedLoading}</p>;
  let source = content.source;
  if (heading) {
    const ids = markdownHeadingIdsByOffset(source);
    const headings = markdownOutline(source);
    const offsets = [...ids.entries()];
    const index = offsets.findIndex(([, id]) => id === heading);
    const selected = headings[index];
    const start = offsets[index]?.[0];
    if (selected && start !== undefined) {
      const next = headings.findIndex(
        (item, i) => i > index && item.level <= selected.level,
      );
      source = source.slice(
        start,
        next === -1 ? undefined : offsets[next]?.[0],
      );
    } else return <p role="alert">{messages.preview.embedFailed}</p>;
  }
  return (
    <MarkdownPreview
      path={path}
      source={source}
      readText={readText}
      availablePaths={availablePaths}
      embedAncestors={ancestors}
      onOpenVaultFile={onOpenVaultFile}
    />
  );
}

type MarkdownPreviewProps = {
  source: string;
  path: string;
  availablePaths?: readonly string[];
  onOpenVaultFile?: (path: string, headingId?: string) => void;
  onEditSource?: (offset: number) => void;
  onChangeSource?: (source: string) => void;
  readText?: (path: string) => Promise<string>;
  embedAncestors?: readonly string[];
};

const MarkdownPreviewContext = createContext<
  MarkdownPreviewProps & { embedAncestors: readonly string[] }
>({ source: "", path: "", embedAncestors: [] });

const TaskItemContext = createContext<{
  label: string;
  toggle: (() => void) | null;
} | null>(null);

function taskItemLabel(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.tagName === "ul" || node.tagName === "ol") return "";
  return (node.children ?? []).map(taskItemLabel).join("");
}

const previewComponents: Components = {
  li: ({ node, ...properties }) => {
    const { source, onChangeSource } = useContext(MarkdownPreviewContext);
    if (!properties.className?.split(/\s+/u).includes("task-list-item")) {
      return <li {...properties} />;
    }
    const offset = node?.position?.start?.offset;
    const nextSource =
      onChangeSource && typeof offset === "number"
        ? toggleMarkdownTask(source, offset)
        : null;
    return (
      <TaskItemContext.Provider
        value={{
          label: node
            ? taskItemLabel(node as HastNode)
                .replace(/\s+/gu, " ")
                .trim()
            : "",
          toggle:
            onChangeSource && nextSource !== null
              ? () => onChangeSource(nextSource)
              : null,
        }}
      >
        <li {...properties} />
      </TaskItemContext.Provider>
    );
  },
  input: ({ node, ...properties }) => {
    const task = useContext(TaskItemContext);
    if (properties.type !== "checkbox" || node?.position || !task) {
      return <input {...properties} />;
    }
    return (
      <input
        {...properties}
        aria-label={task.label || undefined}
        disabled={!task.toggle}
        onChange={task.toggle ?? undefined}
      />
    );
  },
  a: ({ node: _node, href, children, ...properties }) => {
    const {
      source,
      path,
      onOpenVaultFile,
      availablePaths,
      readText,
      embedAncestors,
    } = useContext(MarkdownPreviewContext);
    const link = href ? safeLink(href) : null;
    const vaultPath = href
      ? (vaultContentPath(path, href) ??
        (href.startsWith("#") &&
        properties.className?.split(/\s+/u).includes("obsidian-embed")
          ? path
          : null))
      : null;
    const fragment = href?.includes("#")
      ? decodeURIComponent(href.slice(href.indexOf("#") + 1))
      : undefined;
    const isEmbed = properties.className
      ?.split(/\s+/u)
      .includes("obsidian-embed");
    const embeddedUrl = vaultPath
      ? (vaultContentUrl(path, href ?? "") ??
        (vaultPath === path
          ? `/api/v1/content?path=${encodeURIComponent(path)}`
          : null))
      : null;
    const media = vaultPath ? mediaKind(mediaTypeForPath(vaultPath)) : null;
    const embedContent =
      isEmbed && vaultPath && embeddedUrl ? (
        media === "pdf" ? (
          <PdfViewer path={vaultPath} contentUrl={embeddedUrl} />
        ) : media === "audio" || media === "video" ? (
          <MediaViewer path={vaultPath} contentUrl={embeddedUrl} kind={media} />
        ) : /\.(md|markdown)$/iu.test(vaultPath) &&
          (readText || (vaultPath === path && fragment)) &&
          (vaultPath !== path || fragment) &&
          !embedAncestors.includes(vaultPath) ? (
          <EmbeddedNote
            path={vaultPath}
            heading={fragment}
            readText={readText}
            localSource={vaultPath === path ? source : undefined}
            availablePaths={availablePaths}
            ancestors={[...embedAncestors, path]}
            onOpenVaultFile={onOpenVaultFile}
          />
        ) : null
      ) : null;
    if (embedContent)
      return (
        <div className="obsidian-embed">
          <a
            href={markdownLinkHref(path, href ?? "") ?? undefined}
            onClick={(event) => {
              if (onOpenVaultFile && vaultPath) {
                event.preventDefault();
                if (fragment) onOpenVaultFile(vaultPath, fragment);
                else onOpenVaultFile(vaultPath);
              }
            }}
          >
            {children}
          </a>
          {embedContent}
        </div>
      );
    return (
      <a
        {...properties}
        href={href ? (markdownLinkHref(path, href) ?? undefined) : undefined}
        onClick={(event) => {
          if (!vaultPath || !onOpenVaultFile) return;
          event.preventDefault();
          if (fragment) onOpenVaultFile(vaultPath, fragment);
          else onOpenVaultFile(vaultPath);
        }}
        rel={link?.external ? "noreferrer noopener" : undefined}
      >
        {children}
      </a>
    );
  },
  img: ({ node, ...properties }) => {
    const { source, path, onChangeSource } = useContext(MarkdownPreviewContext);
    return properties.className
      ?.split(/\s+/u)
      .includes("slate-link-card-image") ? (
      <img
        {...properties}
        alt={properties.alt ?? ""}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={(event) => {
          event.currentTarget.hidden = true;
        }}
        onLoad={(event) => {
          event.currentTarget.hidden = false;
        }}
      />
    ) : (
      <ResizableMarkdownImage
        {...properties}
        node={node as HastNode}
        onResize={
          onChangeSource
            ? ({ range, resolvedVaultPath, width }) => {
                const nextSource = resizeMarkdownImage(source, {
                  documentPath: path,
                  range,
                  resolvedVaultPath: resolvedVaultPath ?? undefined,
                  width,
                });
                if (nextSource !== null) onChangeSource(nextSource);
              }
            : undefined
        }
      />
    );
  },
  pre: ({ node, children, ...properties }) => {
    const { source } = useContext(MarkdownPreviewContext);
    const child =
      Children.count(children) === 1 ? Children.only(children) : null;
    const childProps = isValidElement<CodeChildProps>(child)
      ? child.props
      : null;
    const offset = node?.position?.start?.offset;
    const sourceAtNode = typeof offset === "number" ? source.slice(offset) : "";
    const mermaidFence =
      childProps?.className?.split(/\s+/u).includes("language-mermaid") &&
      /^ {0,3}(?:`{3,}|~{3,})[ \t]*mermaid(?:[ \t]+[^\r\n]*)?\r?\n/iu.test(
        sourceAtNode,
      );
    if (mermaidFence && childProps) {
      return (
        <MermaidDiagram
          source={String(childProps.children ?? "").replace(/\n$/u, "")}
        />
      );
    }
    const codeLanguage = childProps?.className
      ?.split(/\s+/u)
      .find((name) => name.startsWith("language-"))
      ?.slice(9);
    return (
      <pre {...properties}>
        {childProps &&
        typeof childProps.children === "string" &&
        codeLanguage ? (
          <HighlightedCode
            source={String(childProps.children ?? "")}
            language={codeLanguage}
            className={childProps.className}
          />
        ) : (
          children
        )}
      </pre>
    );
  },
};

const positionedPreviewComponents = {
  ...sourcePositionedComponents,
  ...previewComponents,
};

const ParsedMarkdown = memo(
  function ParsedMarkdown({
    source,
    path,
    availablePaths,
    embedded,
  }: Pick<MarkdownPreviewProps, "source" | "path" | "availablePaths"> & {
    embedded: boolean;
  }) {
    const assignHeadingIds = assignMarkdownHeadingIds(
      markdownHeadingIdsByOffset(source),
    );
    const isolateFootnoteIds = isolateGeneratedFootnoteIds(source);
    const labelMath = labelRenderedMath();
    return (
      <ReactMarkdown
        components={embedded ? previewComponents : positionedPreviewComponents}
        rehypePlugins={[
          rehypeRaw,
          isolateFootnoteIds,
          [rehypeSanitize, markdownSanitizeSchema],
          [
            rehypeKatex,
            {
              maxExpand: 1_000,
              maxSize: 20,
              strict: "warn",
              throwOnError: false,
              trust: false,
            },
          ],
          labelMath,
          assignHeadingIds,
        ]}
        remarkPlugins={[
          remarkGfm,
          remarkFrontmatter,
          remarkMath,
          [remarkObsidian, { availablePaths, documentPath: path }],
        ]}
        urlTransform={(url, key, node) =>
          key === "src"
            ? Array.isArray(node.properties.className) &&
              node.properties.className.includes("slate-link-card-image") &&
              /^https?:\/\//iu.test(url)
              ? (safeLink(url)?.href ?? null)
              : vaultContentUrl(path, url)
            : key === "href"
              ? markdownLinkHref(path, url)
              : null
        }
      >
        {source}
      </ReactMarkdown>
    );
  },
  (previous, next) => {
    if (
      previous.source !== next.source ||
      previous.path !== next.path ||
      previous.embedded !== next.embedded
    )
      return false;
    if (previous.availablePaths === next.availablePaths) return true;
    if (!previous.availablePaths || !next.availablePaths) return false;
    const paths = new Set(previous.availablePaths);
    const nextPaths = new Set(next.availablePaths);
    return (
      paths.size === nextPaths.size &&
      [...nextPaths].every((path) => paths.has(path))
    );
  },
);

export function MarkdownPreview({
  source,
  path,
  onOpenVaultFile,
  onEditSource,
  onChangeSource,
  availablePaths,
  readText,
  embedAncestors = [],
}: MarkdownPreviewProps) {
  const editSource = (event: MouseEvent<HTMLElement>) => {
    if (!onEditSource || !(event.target instanceof Element)) return;
    if (
      event.target.closest(
        ".obsidian-embed,a,button,input,select,textarea,summary,[contenteditable=true]",
      )
    ) {
      return;
    }
    const positioned = event.target.closest<HTMLElement>(
      "[data-slate-source-offset]",
    );
    if (!positioned || !event.currentTarget.contains(positioned)) return;
    const offset = Number(positioned.dataset.slateSourceOffset);
    if (Number.isSafeInteger(offset) && offset >= 0) onEditSource(offset);
  };
  return (
    <section
      aria-label={messages.preview.markdownTitle}
      className="safe-preview"
      onDoubleClick={editSource}
    >
      <MarkdownPreviewContext.Provider
        value={{
          source,
          path,
          onOpenVaultFile,
          onChangeSource,
          availablePaths,
          readText,
          embedAncestors,
        }}
      >
        <ParsedMarkdown
          availablePaths={availablePaths}
          embedded={embedAncestors.length > 0}
          path={path}
          source={source}
        />
      </MarkdownPreviewContext.Provider>
    </section>
  );
}
