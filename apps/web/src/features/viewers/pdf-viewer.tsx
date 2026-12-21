import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  RenderTask,
  TextLayer,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.mjs?url";
import { useEffect, useMemo, useRef, useState } from "react";
import { literalPattern } from "../../../../../shared/smart-case";
import { Icon } from "../../ui/icon";
import { messages } from "../../ui/messages";
import type { WorkspaceCommand } from "../workspace/command-switcher";
import { DownloadLink } from "./media-viewer";
import "pdfjs-dist/web/pdf_viewer.css";

type Match = { page: number; start: number; end: number };
const scales = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

function PdfPage({
  pdf,
  pageNumber,
  scale,
  thumbnail = false,
  matches,
  selected,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  thumbnail?: boolean;
  matches?: Match[];
  selected?: Match;
}) {
  const container = useRef<HTMLDivElement>(null);
  const textLayer = useRef<TextLayer | null>(null);
  const [visible, setVisible] = useState(!thumbnail);
  const [rendered, setRendered] = useState(0);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!thumbnail || visible || !container.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [thumbnail, visible]);
  useEffect(() => {
    const target = container.current;
    if (!target || !visible) return;
    let active = true;
    let task: RenderTask | undefined;
    let layer: TextLayer | undefined;
    const canvas = document.createElement("canvas");
    const text = document.createElement("div");
    text.className = "textLayer";
    canvas.setAttribute("aria-label", messages.pdf.pageCanvas(pageNumber));
    target.append(canvas);
    let drawn = false;
    setError(false);
    void (async () => {
      const [page, library] = await Promise.all([
        pdf.getPage(pageNumber),
        import("pdfjs-dist"),
      ]);
      if (!active) return;
      const viewport = page.getViewport({
        scale: thumbnail ? 100 / page.getViewport({ scale: 1 }).width : scale,
      });
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.ceil(viewport.width * ratio);
      canvas.height = Math.ceil(viewport.height * ratio);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      target.style.width = `${viewport.width}px`;
      target.style.height = `${viewport.height}px`;
      target.style.setProperty(
        "--total-scale-factor",
        String(viewport.scale * viewport.userUnit),
      );
      task = page.render({
        canvas,
        viewport,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      });
      await task.promise;
      drawn = true;
      if (!active || thumbnail) return;
      target.append(text);
      layer = new library.TextLayer({
        textContentSource: await page.getTextContent(),
        container: text,
        viewport,
      });
      if (!active) return;
      await layer.render();
      if (!active) return;
      textLayer.current = layer;
      setRendered((value) => value + 1);
    })().catch(() => {
      if (!active) return;
      if (!drawn) {
        // Leave the space of the undrawn page to the message.
        canvas.remove();
        target.removeAttribute("style");
      }
      setError(true);
    });
    return () => {
      active = false;
      task?.cancel();
      layer?.cancel();
      textLayer.current = null;
      canvas.remove();
      text.remove();
    };
  }, [pdf, pageNumber, scale, thumbnail, visible]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: apply highlights again after the asynchronous text layer is ready.
  useEffect(() => {
    const layer = textLayer.current;
    if (!layer || thumbnail) return;
    let cursor = 0;
    let selectedMark: HTMLElement | undefined;
    for (const [index, div] of layer.textDivs.entries()) {
      const value = layer.textContentItemsStr[index] ?? "";
      const end = cursor + value.length;
      div.replaceChildren();
      let localCursor = 0;
      for (const match of matches ?? []) {
        if (match.end <= cursor || match.start >= end) continue;
        const start = Math.max(match.start - cursor, 0);
        const finish = Math.min(match.end - cursor, value.length);
        div.append(document.createTextNode(value.slice(localCursor, start)));
        const mark = document.createElement("mark");
        mark.className = "pdf-find-highlight";
        mark.textContent = value.slice(start, finish);
        if (match === selected) {
          mark.classList.add("selected");
          selectedMark ??= mark;
        }
        div.append(mark);
        localCursor = finish;
      }
      div.append(document.createTextNode(value.slice(localCursor)));
      cursor = end;
    }
    selectedMark?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [matches, selected, rendered, thumbnail]);
  return (
    <div ref={container} className={thumbnail ? "pdf-thumbnail" : "pdf-page"}>
      {error ? <p role="alert">{messages.pdf.pageFailed}</p> : null}
    </div>
  );
}

export function PdfViewer({
  contentUrl,
  path,
  onCommandsChange,
}: {
  contentUrl: string;
  path: string;
  onCommandsChange?: (commands: WorkspaceCommand[]) => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [scale, setScale] = useState(1);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  const [selected, setSelected] = useState(0);
  const [searching, setSearching] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState<string | null>(null);
  const viewerRef = useRef<HTMLElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const texts = useRef(new Map<number, string>());
  const searchInputRef = useRef<HTMLInputElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page starts at the top of the reading area.
  useEffect(() => {
    if (pagesRef.current) pagesRef.current.scrollTop = 0;
  }, [page]);
  useEffect(() => {
    const updateFullscreen = () =>
      setFullscreen(document.fullscreenElement === viewerRef.current);
    document.addEventListener("fullscreenchange", updateFullscreen);
    return () =>
      document.removeEventListener("fullscreenchange", updateFullscreen);
  }, []);
  useEffect(() => {
    let active = true;
    let task: PDFDocumentLoadingTask | undefined;
    setPdf(null);
    setPage(1);
    setQuery("");
    setMatches([]);
    setError(null);
    texts.current.clear();
    void import("pdfjs-dist")
      .then(async (library) => {
        if (!active) return;
        library.GlobalWorkerOptions.workerSrc = workerUrl;
        const assets = `${import.meta.env.BASE_URL}pdf-assets/`;
        task = library.getDocument({
          url: contentUrl,
          cMapUrl: `${assets}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${assets}standard_fonts/`,
          wasmUrl: `${assets}wasm/`,
          iccUrl: `${assets}iccs/`,
          enableXfa: false,
        });
        const document = await task.promise;
        if (active) setPdf(document);
      })
      .catch((error) => {
        if (active)
          setError(
            error?.name === "PasswordException"
              ? messages.pdf.passwordProtected
              : messages.pdf.loadFailed,
          );
      });
    return () => {
      active = false;
      void task?.destroy().catch(() => {});
    };
  }, [contentUrl]);
  useEffect(() => {
    setMatches([]);
    setSelected(0);
    if (!pdf || !query) {
      setSearching(false);
      return;
    }
    let active = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        const pattern = literalPattern(query, { global: true });
        const found: Match[] = [];
        for (let number = 1; number <= pdf.numPages; number++) {
          let text = texts.current.get(number);
          if (text === undefined) {
            const content = await (await pdf.getPage(number)).getTextContent();
            if (!active) return;
            text = content.items
              .flatMap((item) => ("str" in item ? [item.str] : []))
              .join("");
            texts.current.set(number, text);
          }
          for (const match of text.matchAll(pattern)) {
            found.push({
              page: number,
              start: match.index,
              end: match.index + match[0].length,
            });
          }
        }
        if (!active) return;
        setMatches(found);
        setSearching(false);
        if (found[0]) setPage(found[0].page);
      })().catch(() => {
        if (active) {
          setSearching(false);
          setError(messages.pdf.searchFailed);
        }
      });
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [pdf, query]);
  const pageMatches = useMemo(
    () => matches.filter((match) => match.page === page),
    [matches, page],
  );
  const commands = useMemo(() => {
    const selectMatch = (index: number) => {
      const next = (index + matches.length) % matches.length;
      const match = matches[next];
      if (match) {
        setSelected(next);
        setPage(match.page);
      }
    };
    return {
      previousPage: {
        id: "viewer:pdf-previous-page",
        label: messages.pdf.previousPage,
        disabled: !pdf || page <= 1,
        run: () => {
          if (pdf && page > 1) setPage(page - 1);
        },
      },
      nextPage: {
        id: "viewer:pdf-next-page",
        label: messages.pdf.nextPage,
        disabled: !pdf || page >= pdf.numPages,
        run: () => {
          if (pdf && page < pdf.numPages) setPage(page + 1);
        },
      },
      search: {
        id: "viewer:pdf-search",
        label: messages.pdf.search,
        disabled: !pdf,
        run: () => searchInputRef.current?.focus(),
      },
      previousMatch: {
        id: "viewer:pdf-previous-match",
        label: messages.pdf.previousMatch,
        disabled: !matches.length,
        run: () => selectMatch(selected - 1),
      },
      nextMatch: {
        id: "viewer:pdf-next-match",
        label: messages.pdf.nextMatch,
        disabled: !matches.length,
        run: () => selectMatch(selected + 1),
      },
      fullscreen: {
        id: "viewer:pdf-fullscreen",
        label: fullscreen
          ? messages.pdf.exitFullscreen
          : messages.pdf.fullscreen,
        disabled: !pdf,
        run: async () => {
          if (!pdf || !viewerRef.current) return;
          setFullscreenError(null);
          try {
            if (document.fullscreenElement === viewerRef.current) {
              await document.exitFullscreen();
            } else {
              await viewerRef.current.requestFullscreen();
            }
          } catch {
            setFullscreenError(messages.pdf.fullscreenFailed);
          }
        },
      },
    } satisfies Record<string, WorkspaceCommand>;
  }, [matches, pdf, page, selected, fullscreen]);
  useEffect(() => {
    onCommandsChange?.(
      Object.values(commands).map((command) => ({
        ...command,
        detail: path,
        run: async () => {
          if (command.disabled) return;
          await command.run();
          if (command !== commands.search)
            pagesRef.current?.focus({ preventScroll: true });
        },
      })),
    );
    return () => onCommandsChange?.([]);
  }, [commands, path, onCommandsChange]);
  return (
    <section
      ref={viewerRef}
      aria-label={messages.pdf.title}
      className="media-viewer pdf-viewer"
      onKeyDown={(event) => {
        if (
          !pdf ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229
        )
          return;
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const modifier = event.ctrlKey || event.metaKey;
        if (modifier && !event.altKey && event.key.toLowerCase() === "f") {
          event.preventDefault();
          commands.search.run();
          searchInputRef.current?.select();
          return;
        }
        if (target === searchInputRef.current && !modifier && !event.altKey) {
          if (event.key === "Enter") {
            event.preventDefault();
            (event.shiftKey
              ? commands.previousMatch
              : commands.nextMatch
            ).run();
          } else if (event.key === "Escape") {
            event.preventDefault();
            setQuery("");
            pagesRef.current?.focus({ preventScroll: true });
          }
          return;
        }
        if (
          target.closest(
            'input, textarea, select, button, a, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"]',
          ) ||
          event.altKey
        )
          return;
        if (["+", "=", "-", "0"].includes(event.key)) {
          event.preventDefault();
          setScale((current) => {
            if (event.key === "0") return 1;
            const index = scales.indexOf(current);
            return scales[index + (event.key === "-" ? -1 : 1)] ?? current;
          });
          return;
        }
        if (modifier) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (pagesRef.current)
            pagesRef.current.scrollTop += event.key === "ArrowDown" ? 40 : -40;
        } else if (
          event.key === "ArrowRight" ||
          event.key === "PageDown" ||
          (event.key === " " && !event.shiftKey)
        ) {
          event.preventDefault();
          commands.nextPage.run();
        } else if (
          event.key === "ArrowLeft" ||
          event.key === "PageUp" ||
          (event.key === " " && event.shiftKey)
        ) {
          event.preventDefault();
          commands.previousPage.run();
        } else if (event.key === "Home" || event.key === "End") {
          event.preventDefault();
          setPage(event.key === "Home" ? 1 : pdf.numPages);
        } else if (event.key === "Escape" && query) {
          event.preventDefault();
          setQuery("");
        }
      }}
    >
      <div className="viewer-toolbar">
        <button
          className="icon-button"
          title={messages.pdf.previousPage}
          aria-label={messages.pdf.previousPage}
          type="button"
          disabled={commands.previousPage.disabled}
          onClick={commands.previousPage.run}
        >
          <Icon name="previous" />
        </button>
        <label>
          <span className="sr-only">{messages.pdf.page}</span>
          <input
            type="number"
            min={1}
            max={pdf?.numPages ?? 1}
            value={page}
            disabled={!pdf}
            onChange={(event) => {
              const value = Number(event.currentTarget.value);
              if (
                pdf &&
                Number.isInteger(value) &&
                value >= 1 &&
                value <= pdf.numPages
              )
                setPage(value);
            }}
          />
        </label>
        <span>/ {pdf?.numPages ?? "—"}</span>
        <button
          className="icon-button"
          title={messages.pdf.nextPage}
          aria-label={messages.pdf.nextPage}
          type="button"
          disabled={commands.nextPage.disabled}
          onClick={commands.nextPage.run}
        >
          <Icon name="next" />
        </button>
        <label>
          <span className="sr-only">{messages.pdf.scale}</span>
          <select
            value={scale}
            onChange={(event) => setScale(Number(event.currentTarget.value))}
          >
            {scales.map((value) => (
              <option key={value} value={value}>
                {value * 100}%
              </option>
            ))}
          </select>
        </label>
        <button
          className="icon-button"
          title={commands.fullscreen.label}
          aria-label={commands.fullscreen.label}
          type="button"
          disabled={commands.fullscreen.disabled}
          onClick={commands.fullscreen.run}
        >
          <Icon name="fullscreen" />
        </button>
        <DownloadLink
          className="icon-button"
          path={path}
          contentUrl={contentUrl}
        >
          <Icon name="download" />
        </DownloadLink>
      </div>
      <div className="viewer-toolbar">
        <label>
          {messages.pdf.search}
          <input
            ref={searchInputRef}
            value={query}
            disabled={!pdf}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={messages.pdf.searchCaseHint}
          />
        </label>
        <button
          className="icon-button"
          title={messages.pdf.previousMatch}
          aria-label={messages.pdf.previousMatch}
          type="button"
          disabled={commands.previousMatch.disabled}
          onClick={commands.previousMatch.run}
        >
          <Icon name="previous" />
        </button>
        <button
          className="icon-button"
          title={messages.pdf.nextMatch}
          aria-label={messages.pdf.nextMatch}
          type="button"
          disabled={commands.nextMatch.disabled}
          onClick={commands.nextMatch.run}
        >
          <Icon name="next" />
        </button>
        {query ? (
          <span role="status">
            {searching
              ? messages.pdf.searching
              : messages.pdf.matchCount(
                  matches.length ? selected + 1 : 0,
                  matches.length,
                )}
          </span>
        ) : null}
      </div>
      {fullscreenError ? <p role="alert">{fullscreenError}</p> : null}
      {error ? (
        <p role="alert">{error}</p>
      ) : !pdf ? (
        <p role="status">{messages.pdf.loading}</p>
      ) : null}
      {pdf ? (
        <div className="pdf-layout">
          <aside
            aria-label={messages.pdf.thumbnails}
            className="pdf-thumbnails"
          >
            {Array.from(
              { length: pdf.numPages },
              (_value, index) => index + 1,
            ).map((number) => (
              <button
                type="button"
                key={number}
                aria-label={messages.pdf.thumbnail(number)}
                aria-pressed={page === number}
                onClick={() => setPage(number)}
              >
                <PdfPage pdf={pdf} pageNumber={number} scale={1} thumbnail />
                <span>{number}</span>
              </button>
            ))}
          </aside>
          <div
            ref={pagesRef}
            className="pdf-pages"
            role="document"
            aria-label={messages.pdf.pageCanvas(page)}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the reading area receives native scrolling and PDF keyboard shortcuts.
            tabIndex={0}
            onPointerDown={(event) =>
              event.currentTarget.focus({ preventScroll: true })
            }
          >
            <PdfPage
              pdf={pdf}
              pageNumber={page}
              scale={scale}
              matches={pageMatches}
              selected={matches[selected]}
            />
          </div>
        </div>
      ) : null}
    </section>
  );
}
