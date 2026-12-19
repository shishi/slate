import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { locale } from "../../ui/language";
import { messages } from "../../ui/messages";

export const MAX_MERMAID_SOURCE_LENGTH = 50_000;
export const MAX_MERMAID_SYNTAX_SEGMENTS = 500;

type RenderState =
  | { status: "loading" }
  | { status: "ready"; svg: string }
  | { status: "error"; message: string };

const forbiddenSvgElements =
  "script,foreignObject,image,iframe,object,embed,a,audio,video,animate,animateMotion,animateTransform,set";

function canonicalCss(value: string): string {
  return value
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\\(?:\r\n|[\n\r\f])/gu, "")
    .replace(
      /\\([\da-f]{1,6})(?:[\t\n\f\r ]|\r\n)?|\\([^\n\r\f\da-f])/giu,
      (_match, hex: string | undefined, character: string | undefined) => {
        if (character !== undefined) return character;
        const codePoint = Number.parseInt(hex ?? "0", 16);
        return codePoint === 0 || codePoint > 0x10ffff
          ? "\uFFFD"
          : String.fromCodePoint(codePoint);
      },
    );
}

function cssLoadsExternalResource(value: string): boolean {
  const canonical = canonicalCss(value);
  if (/@import\b/iu.test(canonical)) return true;
  const withoutLocalFragments = canonical.replace(
    /url\(\s*(['"]?)#[\w:.-]+\1\s*\)/giu,
    "",
  );
  return /url\s*\(/iu.test(withoutLocalFragments);
}

function countMermaidSyntaxSegments(source: string): number {
  return source
    .split(/\r\n?|\n|;/u)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0 && !statement.startsWith("%%"))
    .length;
}

function mermaidSourceError(source: string): string | null {
  if (source.length > MAX_MERMAID_SOURCE_LENGTH) {
    return messages.preview.mermaidSourceLimit(
      MAX_MERMAID_SOURCE_LENGTH.toLocaleString(locale),
    );
  }
  if (countMermaidSyntaxSegments(source) > MAX_MERMAID_SYNTAX_SEGMENTS) {
    return messages.preview.mermaidSyntaxLimit(
      MAX_MERMAID_SYNTAX_SEGMENTS.toLocaleString(locale),
    );
  }
  const canonical = canonicalCss(source);
  if (
    /@\{[^}]*?["']?img["']?\s*:/iu.test(canonical) ||
    cssLoadsExternalResource(canonical)
  ) {
    return messages.preview.mermaidExternalResource;
  }
  return null;
}

export function validatedMermaidSvg(svg: string): string {
  const document = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = document.documentElement;
  if (
    root.localName !== "svg" ||
    document.querySelector("parsererror") ||
    document.querySelector(forbiddenSvgElements)
  ) {
    throw new Error("unsafe Mermaid SVG");
  }
  for (const element of document.querySelectorAll("*")) {
    for (const attribute of element.getAttributeNames()) {
      const value = element.getAttribute(attribute) ?? "";
      if (/^on/iu.test(attribute)) throw new Error("unsafe Mermaid SVG");
      if (
        /^(?:href|xlink:href|src)$/iu.test(attribute) &&
        !value.startsWith("#")
      ) {
        throw new Error("unsafe Mermaid SVG");
      }
      if (cssLoadsExternalResource(value)) {
        throw new Error("unsafe Mermaid SVG");
      }
    }
  }
  for (const style of document.querySelectorAll("style")) {
    if (cssLoadsExternalResource(style.textContent ?? "")) {
      throw new Error("unsafe Mermaid SVG");
    }
  }
  return new XMLSerializer().serializeToString(root);
}

let mermaidPromise: Promise<typeof import("mermaid")["default"]> | null = null;
let renderQueue = Promise.resolve();

function loadMermaid() {
  mermaidPromise ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({
      flowchart: { htmlLabels: false, useMaxWidth: true },
      htmlLabels: false,
      maxEdges: 500,
      maxTextSize: MAX_MERMAID_SOURCE_LENGTH,
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "maxEdges",
        "htmlLabels",
        "theme",
        "themeCSS",
        "themeVariables",
        "fontFamily",
        "altFontFamily",
        "flowchart",
      ],
      securityLevel: "strict",
      startOnLoad: false,
      suppressErrorRendering: true,
      theme: "dark",
    });
    return mermaid;
  });
  return mermaidPromise;
}

function queueRender(
  id: string,
  source: string,
  isCurrent: () => boolean,
): Promise<string | null> {
  const task = renderQueue.then(async () => {
    if (!isCurrent()) return null;
    const mermaid = await loadMermaid();
    if (!isCurrent()) return null;
    const { svg } = await mermaid.render(id, source);
    return validatedMermaidSvg(svg);
  });
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

function safeErrorMessage(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message.trim()
      : messages.preview.renderError;
  return (message || messages.preview.renderError).slice(0, 300);
}

function MermaidSvg({ svg }: { svg: string }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const root = element.shadowRoot ?? element.attachShadow({ mode: "open" });
    const document = new DOMParser().parseFromString(svg, "image/svg+xml");
    const style = globalThis.document.createElement("style");
    style.textContent =
      ":host{display:block;overflow:auto}svg{display:block;height:auto;margin:auto;max-width:100%}";
    root.replaceChildren(
      style,
      globalThis.document.importNode(document.documentElement, true),
    );
  }, [svg]);
  return (
    <div
      aria-label={messages.preview.mermaidTitle}
      className="mermaid-svg-host"
      ref={host}
      role="img"
    />
  );
}

export function MermaidDiagram({ source }: { source: string }) {
  const reactId = useId();
  const renderId = `slate-mermaid-${reactId.replace(/[^a-z\d_-]/giu, "")}`;
  const [state, setState] = useState<RenderState>({ status: "loading" });

  useEffect(() => {
    let current = true;
    setState({ status: "loading" });
    const sourceError = mermaidSourceError(source);
    if (sourceError) {
      setState({
        status: "error",
        message: sourceError,
      });
      return () => {
        current = false;
      };
    }
    void queueRender(renderId, source, () => current).then(
      (svg) => {
        if (current && svg !== null) setState({ status: "ready", svg });
      },
      (error) => {
        if (current) {
          setState({ status: "error", message: safeErrorMessage(error) });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [renderId, source]);

  return (
    <figure className="mermaid-diagram">
      {state.status === "loading" ? (
        <div role="status">{messages.preview.mermaidLoading}</div>
      ) : state.status === "error" ? (
        <div className="mermaid-error" role="alert">
          {messages.preview.mermaidFailed(state.message)}
        </div>
      ) : (
        <MermaidSvg svg={state.svg} />
      )}
    </figure>
  );
}
