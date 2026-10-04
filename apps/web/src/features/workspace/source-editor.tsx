import {
  autocompletion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import {
  HighlightStyle,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { diff } from "@codemirror/merge";
import {
  Compartment,
  EditorState,
  type Extension,
  Transaction,
} from "@codemirror/state";
import {
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  extractMarkdownTags,
  MAX_SEARCH_RESULTS,
} from "../../../../../shared/vault-search";
import { ja } from "../../ui/ja";
import {
  type DocumentHeading,
  markdownOutline,
} from "../preview/document-outline";
import {
  applyMarkdownEdit,
  type MarkdownEditCommand,
} from "./markdown-editing";
import { applyMarkdownLinkEdit, type MarkdownLinkStyle } from "./markdown-link";
import {
  applyMarkdownTableEdit,
  type MarkdownTableCommand,
} from "./markdown-table";
import type { SourceLanguage } from "./source-language";

export type { SourceLanguage } from "./source-language";

export type SourceNavigation = {
  requestId: number;
  offset: number;
  focus: boolean;
};

export type SourceScrollOrigin = "restore" | "user";
export type SourceEditorCommand = MarkdownTableCommand | "insert-link";

const slateDarkHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: "#cba6f7" },
  { tag: tags.name, color: "#89b4fa" },
  { tag: [tags.typeName, tags.className, tags.tagName], color: "#f9e2af" },
  { tag: [tags.propertyName, tags.attributeName], color: "#89dceb" },
  { tag: tags.string, color: "#a6e3a1" },
  { tag: tags.literal, color: "#fab387" },
  { tag: tags.comment, color: "#7f849c", fontStyle: "italic" },
  { tag: tags.operator, color: "#94e2d5" },
  { tag: [tags.link, tags.url], color: "#89b4fa", textDecoration: "underline" },
  { tag: tags.heading, color: "#89b4fa", fontWeight: "700" },
  { tag: tags.meta, color: "#f5c2e7" },
  { tag: tags.invalid, color: "#ff9c9c", textDecoration: "underline wavy" },
]);

export type SourceEditorProps = {
  value: string;
  language: SourceLanguage;
  readOnly: boolean;
  showLineNumbers?: boolean;
  lineWrapping?: boolean;
  documentPath?: string;
  documentKey?: string | null;
  addExternalChangesToHistory?: boolean;
  onChange: (value: string) => void;
  onBlur: () => void;
  initialScrollTop?: number;
  onScroll?: (
    scrollTop: number,
    sourceOffset: number,
    origin: SourceScrollOrigin,
  ) => void;
  sourceNavigation?: SourceNavigation | null;
  onSourceNavigationHandled?: (requestId: number) => void;
  onUserScrollIntent?: () => void;
  onAttachFiles?: (files: File[]) => Promise<string>;
  onAttachmentError?: () => void;
  linkTargets?: readonly string[];
  onReadLinkSource?: (path: string) => Promise<string>;
  onReadTagCandidates?: () => Promise<readonly string[]>;
  onCommandReady?: (
    run: ((command: SourceEditorCommand) => boolean) | null,
  ) => void;
};

type MarkdownLinkDraft = {
  style: MarkdownLinkStyle;
  target: string;
  label: string;
};

function languageExtension(language: SourceLanguage): Extension {
  if (language === "markdown") return markdown();
  if (language === "html") return html();
  if (language === "css") return css();
  if (language === "json") return json();
  if (language === "javascript") return javascript();
  if (language === "javascript-jsx") return javascript({ jsx: true });
  if (language === "typescript") return javascript({ typescript: true });
  if (language === "typescript-jsx") {
    return javascript({ jsx: true, typescript: true });
  }
  return [];
}

function applyMarkdownCommand(
  view: EditorView,
  command: MarkdownEditCommand,
): boolean {
  if (view.state.readOnly) return false;
  const selection = view.state.selection.main;
  const edit = applyMarkdownEdit(
    view.state.doc.toString(),
    { from: selection.from, to: selection.to },
    command,
  );
  view.dispatch({
    changes: edit.changes,
    selection: edit.selection,
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

function applyMarkdownTableCommand(
  view: EditorView,
  command: MarkdownTableCommand,
  dimensions?: { rows: number; columns: number },
): boolean {
  if (view.state.readOnly) return false;
  const selection = view.state.selection.main;
  const edit = applyMarkdownTableEdit(
    view.state.doc.toString(),
    { from: selection.from, to: selection.to },
    command,
    dimensions,
  );
  if (!edit) return false;
  view.dispatch({
    changes: edit.changes,
    selection: edit.selection,
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

const markdownInsertCommands: readonly {
  command: MarkdownEditCommand;
  label: string;
}[] = [
  { command: "heading-1", label: ja.editor.heading1 },
  { command: "heading-2", label: ja.editor.heading2 },
  { command: "heading-3", label: ja.editor.heading3 },
  { command: "heading-4", label: ja.editor.heading4 },
  { command: "heading-5", label: ja.editor.heading5 },
  { command: "heading-6", label: ja.editor.heading6 },
  { command: "blockquote", label: ja.editor.blockquote },
  { command: "bullet-list", label: ja.editor.bulletList },
  { command: "ordered-list", label: ja.editor.orderedList },
  { command: "task-list", label: ja.editor.taskList },
  { command: "strikethrough", label: ja.editor.strikethrough },
  { command: "highlight", label: ja.editor.highlight },
  { command: "inline-code", label: ja.editor.inlineCode },
  { command: "inline-math", label: ja.editor.inlineMath },
  { command: "callout", label: ja.editor.callout },
  { command: "footnote", label: ja.editor.footnote },
  { command: "code-block", label: ja.editor.codeBlock },
  { command: "math-block", label: ja.editor.mathBlock },
  { command: "mermaid", label: ja.editor.mermaid },
];

export const markdownTableCommands: readonly {
  command: MarkdownTableCommand;
  label: string;
}[] = [
  { command: "insert-table", label: ja.editor.insertTable },
  { command: "format-table", label: ja.editor.formatTable },
  { command: "table-row-before", label: ja.editor.rowBefore },
  { command: "table-row-after", label: ja.editor.rowAfter },
  { command: "table-row-delete", label: ja.editor.deleteRow },
  { command: "table-row-up", label: ja.editor.rowUp },
  { command: "table-row-down", label: ja.editor.rowDown },
  { command: "table-column-before", label: ja.editor.columnBefore },
  { command: "table-column-after", label: ja.editor.columnAfter },
  { command: "table-column-delete", label: ja.editor.deleteColumn },
  { command: "table-column-left", label: ja.editor.columnLeft },
  { command: "table-column-right", label: ja.editor.columnRight },
  { command: "table-align-left", label: ja.editor.alignLeft },
  { command: "table-align-center", label: ja.editor.alignCenter },
  { command: "table-align-right", label: ja.editor.alignRight },
];

export function SourceEditor({
  value,
  language,
  readOnly,
  showLineNumbers = true,
  lineWrapping = false,
  documentPath,
  documentKey = null,
  addExternalChangesToHistory = true,
  onChange,
  onBlur,
  initialScrollTop = 0,
  onScroll,
  sourceNavigation = null,
  onSourceNavigationHandled,
  onUserScrollIntent,
  onAttachFiles,
  onAttachmentError,
  linkTargets = [],
  onReadLinkSource,
  onReadTagCandidates,
  onCommandReady,
}: SourceEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const linkTargetListId = useId();
  const [linkDraft, setLinkDraft] = useState<MarkdownLinkDraft | null>(null);
  const [tableDimensions, setTableDimensions] = useState<{
    rows: number;
    columns: number;
  } | null>(null);
  const [fileLinkHeadings, setFileLinkHeadings] = useState<{
    path: string;
    headings: DocumentHeading[];
  } | null>(null);
  const linkSelectionRef = useRef<{ from: number; to: number } | null>(null);
  const focusLinkTarget = useCallback((input: HTMLInputElement | null) => {
    input?.focus();
  }, []);
  const closeLinkDialog = useCallback(() => {
    linkSelectionRef.current = null;
    setLinkDraft(null);
  }, []);
  const attachFilesAtRef = useRef<
    | ((view: EditorView, files: File[], from: number, to?: number) => void)
    | undefined
  >(undefined);
  const openLinkDialogRef = useRef<() => boolean>(() => false);
  const openTableDialogRef = useRef<() => boolean>(() => false);
  const viewRef = useRef<EditorView | null>(null);
  const initialValueRef = useRef(value);
  const initialLanguageRef = useRef(language);
  const languageRef = useRef(language);
  const initialReadOnlyRef = useRef(readOnly);
  const initialScrollTopRef = useRef(initialScrollTop);
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const onScrollRef = useRef(onScroll);
  const onSourceNavigationHandledRef = useRef(onSourceNavigationHandled);
  const onUserScrollIntentRef = useRef(onUserScrollIntent);
  const onAttachFilesRef = useRef(onAttachFiles);
  const onAttachmentErrorRef = useRef(onAttachmentError);
  const onReadLinkSourceRef = useRef(onReadLinkSource);
  const onReadTagCandidatesRef = useRef(onReadTagCandidates);
  const onCommandReadyRef = useRef(onCommandReady);
  const tagCandidatesRef = useRef<Promise<readonly string[]> | null>(null);
  const cancelInitialScrollRef = useRef<() => void>(() => undefined);
  const applyingExternalRef = useRef(false);
  const documentKeyRef = useRef(documentKey);
  const documentPathRef = useRef(documentPath);
  const languageCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const displayCompartmentRef = useRef(new Compartment());

  onChangeRef.current = onChange;
  languageRef.current = language;
  onBlurRef.current = onBlur;
  onScrollRef.current = onScroll;
  onSourceNavigationHandledRef.current = onSourceNavigationHandled;
  onUserScrollIntentRef.current = onUserScrollIntent;
  onAttachFilesRef.current = onAttachFiles;
  onAttachmentErrorRef.current = onAttachmentError;
  onReadLinkSourceRef.current = onReadLinkSource;
  onReadTagCandidatesRef.current = onReadTagCandidates;
  onCommandReadyRef.current = onCommandReady;
  documentPathRef.current = documentPath;

  openLinkDialogRef.current = () => {
    const view = viewRef.current;
    if (!view || view.state.readOnly || languageRef.current !== "markdown") {
      return false;
    }
    const selection = view.state.selection.main;
    linkSelectionRef.current = {
      from: selection.from,
      to: selection.to,
    };
    setLinkDraft({
      style: "wiki",
      target: "",
      label: view.state.doc.sliceString(selection.from, selection.to),
    });
    return true;
  };
  openTableDialogRef.current = () => {
    const view = viewRef.current;
    if (!view || view.state.readOnly || languageRef.current !== "markdown")
      return false;
    const selection = view.state.selection.main;
    const selected = view.state.sliceDoc(selection.from, selection.to);
    setTableDimensions({
      rows: selected ? selected.split("\n").length : 1,
      columns: 2,
    });
    return true;
  };
  const linkDialogOpen = linkDraft !== null;
  const currentLinkHeadings = useMemo(
    () =>
      linkDialogOpen
        ? markdownOutline(viewRef.current?.state.doc.toString() ?? value)
        : [],
    [linkDialogOpen, value],
  );
  // Match a complete filename first: a literal # in a filename is not a heading.
  const linkHeadingPath =
    linkDraft && !linkTargets.includes(linkDraft.target)
      ? (linkTargets.find(
          (path) =>
            /\.(?:md|markdown)$/i.test(path) &&
            linkDraft.target.startsWith(`${path}#`),
        ) ?? null)
      : null;
  useEffect(() => {
    const readSource = onReadLinkSourceRef.current;
    if (!linkHeadingPath || linkHeadingPath === documentPath || !readSource) {
      setFileLinkHeadings(null);
      return;
    }
    let active = true;
    setFileLinkHeadings(null);
    void readSource(linkHeadingPath)
      .then((source) => {
        if (active)
          setFileLinkHeadings({
            path: linkHeadingPath,
            headings: markdownOutline(source),
          });
      })
      .catch(() => {
        if (active) setFileLinkHeadings(null);
      });
    return () => {
      active = false;
    };
  }, [linkHeadingPath, documentPath]);
  const headingSuggestions = linkHeadingPath
    ? (linkHeadingPath === documentPath
        ? currentLinkHeadings
        : fileLinkHeadings?.path === linkHeadingPath
          ? fileLinkHeadings.headings
          : []
      ).map((heading) => ({
        target: `${linkHeadingPath}#${heading.id}`,
        label: heading.label,
      }))
    : currentLinkHeadings.map((heading) => ({
        target: `#${heading.id}`,
        label: heading.label,
      }));
  const linkSuggestions = linkDraft
    ? [
        ...headingSuggestions,
        ...linkTargets.map((target) => ({ target, label: target })),
      ]
        .filter(({ target, label }) =>
          `${target} ${label}`
            .toLocaleLowerCase("en-US")
            .includes(linkDraft.target.toLocaleLowerCase("en-US")),
        )
        .slice(0, 100)
    : [];

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    let active = true;
    let attachmentSequence = 0;
    const pendingAttachments = new Map<number, { from: number; to: number }>();
    const attachFiles = (
      view: EditorView,
      files: File[],
      from: number,
      to = from,
    ) => {
      const upload = onAttachFilesRef.current;
      if (!upload || files.length === 0 || view.state.readOnly) return;
      attachmentSequence += 1;
      const attachmentId = attachmentSequence;
      pendingAttachments.set(attachmentId, { from, to });
      void upload(files)
        .then((markup) => {
          const pending = pendingAttachments.get(attachmentId);
          pendingAttachments.delete(attachmentId);
          if (!active || !pending || !markup) return;
          const before = view.state.doc.sliceString(
            Math.max(0, pending.from - 1),
            pending.from,
          );
          const after = view.state.doc.sliceString(
            pending.to,
            Math.min(view.state.doc.length, pending.to + 1),
          );
          const insertion = `${pending.from > 0 && before !== "\n" ? "\n" : ""}${markup}${pending.to < view.state.doc.length && after !== "\n" ? "\n" : ""}`;
          view.dispatch({
            changes: { ...pending, insert: insertion },
            selection: { anchor: pending.from + insertion.length },
          });
          view.focus();
        })
        .catch(() => {
          pendingAttachments.delete(attachmentId);
          if (active) onAttachmentErrorRef.current?.();
        });
    };
    attachFilesAtRef.current = attachFiles;
    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        displayCompartmentRef.current.of([]),
        highlightActiveLine(),
        syntaxHighlighting(slateDarkHighlightStyle, { fallback: true }),
        history(),
        EditorView.theme({}, { dark: true }),
        autocompletion(),
        markdownLanguage.data.of({
          autocomplete: async (context: CompletionContext) => {
            if (languageRef.current !== "markdown" || context.state.readOnly)
              return null;
            const token = context.matchBefore(/#[\p{Letter}\p{Number}_/-]+/u);
            if (
              !token ||
              /[\p{Letter}\p{Number}_/\\-]/u.test(
                context.state.sliceDoc(Math.max(0, token.from - 1), token.from),
              )
            )
              return null;
            for (
              let node: ReturnType<typeof syntaxTree>["topNode"] | null =
                syntaxTree(context.state).resolveInner(context.pos - 1, -1);
              node;
              node = node.parent
            ) {
              if (
                /^(?:FencedCode|CodeBlock|InlineCode|Link|Image|URL|HTMLBlock|HTMLTag)$/.test(
                  node.name,
                )
              )
                return null;
            }
            tagCandidatesRef.current ??= Promise.resolve(
              onReadTagCandidatesRef.current?.() ?? [],
            ).catch(() => []);
            const known = await tagCandidatesRef.current;
            const local = extractMarkdownTags(
              documentPathRef.current ?? "current.md",
              context.state.doc.toString(),
            );
            const prefix = token.text
              .slice(1)
              .normalize("NFC")
              .toLocaleLowerCase("en-US");
            const candidates = [...new Set([...known, ...local])]
              .filter((tag) =>
                tag
                  .normalize("NFC")
                  .toLocaleLowerCase("en-US")
                  .startsWith(prefix),
              )
              .sort()
              .slice(0, MAX_SEARCH_RESULTS);
            return {
              from: token.from + 1,
              options: candidates.map((label) => ({
                label,
                type: "keyword",
              })),
            };
          },
        }),
        keymap.of([
          {
            key: "Mod-b",
            run: (view) =>
              languageRef.current === "markdown" &&
              applyMarkdownCommand(view, "bold"),
          },
          {
            key: "Mod-i",
            run: (view) =>
              languageRef.current === "markdown" &&
              applyMarkdownCommand(view, "italic"),
          },
          {
            key: "Mod-Shift-x",
            run: (view) =>
              languageRef.current === "markdown" &&
              applyMarkdownCommand(view, "strikethrough"),
          },
          {
            key: "Mod-Shift-h",
            run: (view) =>
              languageRef.current === "markdown" &&
              applyMarkdownCommand(view, "highlight"),
          },
          {
            key: "Mod-Shift-t",
            run: () => openTableDialogRef.current(),
          },
          {
            key: "Mod-k",
            run: () => openLinkDialogRef.current(),
          },
          {
            key: "Tab",
            run: (view) =>
              languageRef.current === "markdown" &&
              applyMarkdownTableCommand(view, "table-cell-next"),
          },
          {
            key: "Shift-Tab",
            run: (view) =>
              languageRef.current === "markdown" &&
              applyMarkdownTableCommand(view, "table-cell-previous"),
          },
          {
            key: "Enter",
            run: (view) =>
              languageRef.current === "markdown" &&
              applyMarkdownTableCommand(view, "table-row-after"),
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        languageCompartmentRef.current.of(
          languageExtension(initialLanguageRef.current),
        ),
        readOnlyCompartmentRef.current.of([
          EditorState.readOnly.of(initialReadOnlyRef.current),
          EditorView.editable.of(!initialReadOnlyRef.current),
        ]),
        EditorView.contentAttributes.of({
          "aria-label": ja.editor.title,
          spellcheck: "true",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const pendingLink = linkSelectionRef.current;
            if (pendingLink) {
              let selectionEdited = false;
              if (pendingLink.from === pendingLink.to) {
                update.changes.iterChangedRanges((from, to) => {
                  if (from <= pendingLink.from && to >= pendingLink.to) {
                    selectionEdited = true;
                  }
                });
              } else {
                update.changes.iterChangedRanges((from, to) => {
                  if (
                    (from < pendingLink.to && to > pendingLink.from) ||
                    (from === to &&
                      from > pendingLink.from &&
                      from < pendingLink.to)
                  ) {
                    selectionEdited = true;
                  }
                });
              }
              if (selectionEdited) {
                linkSelectionRef.current = null;
                setLinkDraft(null);
              } else if (pendingLink.from === pendingLink.to) {
                const position = update.changes.mapPos(pendingLink.from, 1);
                pendingLink.from = position;
                pendingLink.to = position;
              } else {
                pendingLink.from = update.changes.mapPos(pendingLink.from, 1);
                pendingLink.to = update.changes.mapPos(pendingLink.to, -1);
              }
            }
            for (const pending of pendingAttachments.values()) {
              if (pending.from === pending.to) {
                const position = update.changes.mapPos(pending.from, 1);
                pending.from = position;
                pending.to = position;
              } else {
                let selectionEdited = false;
                update.changes.iterChangedRanges((from, to) => {
                  if (
                    (from < pending.to && to > pending.from) ||
                    (from === to && from > pending.from && from < pending.to)
                  ) {
                    selectionEdited = true;
                  }
                });
                const mappedFrom = update.changes.mapPos(pending.from, 1);
                const mappedTo = update.changes.mapPos(pending.to, -1);
                if (selectionEdited) {
                  const position = Math.max(mappedFrom, mappedTo);
                  pending.from = position;
                  pending.to = position;
                } else {
                  pending.from = mappedFrom;
                  pending.to = mappedTo;
                }
              }
            }
          }
          if (update.docChanged && !applyingExternalRef.current) {
            onChangeRef.current(update.state.doc.toString());
            const cursor = update.state.selection.main;
            if (
              languageRef.current === "markdown" &&
              !update.state.readOnly &&
              cursor.empty &&
              cursor.from >= 2 &&
              update.transactions.some((transaction) =>
                transaction.isUserEvent("input.type"),
              ) &&
              update.state.doc.sliceString(cursor.from - 2, cursor.from) ===
                "[["
            ) {
              linkSelectionRef.current = {
                from: cursor.from - 2,
                to: cursor.from,
              };
              setLinkDraft({ style: "wiki", target: "", label: "" });
            }
          }
        }),
        EditorView.domEventHandlers({
          blur: () => {
            onBlurRef.current();
            return false;
          },
          dragover: (event) => {
            if (!event.dataTransfer?.types.includes("Files")) return false;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            return true;
          },
          drop: (event, view) => {
            const files = Array.from(event.dataTransfer?.files ?? []);
            if (files.length === 0) return false;
            event.preventDefault();
            let position: number | null = null;
            try {
              position = view.posAtCoords({
                x: event.clientX,
                y: event.clientY,
              });
            } catch {
              // Synthetic DOMs and incomplete mobile drag implementations may
              // not expose text range geometry. The active cursor is safe.
            }
            attachFiles(
              view,
              files,
              position ?? view.state.selection.main.from,
            );
            return true;
          },
          paste: (event, view) => {
            const files = Array.from(event.clipboardData?.files ?? []);
            if (files.length === 0) return false;
            event.preventDefault();
            const selection = view.state.selection.main;
            attachFiles(view, files, selection.from, selection.to);
            return true;
          },
        }),
      ],
    });
    const view = new EditorView({ state, parent });
    const restoredScrollTop = initialScrollTopRef.current;
    let initialScrollPending = true;
    let restoreFrame: number | null = null;
    let restoreTimer: number | null = null;
    let restoreDeadline: number | null = null;
    const editorWindow = view.scrollDOM.ownerDocument.defaultView;
    view.scrollDOM.scrollTop = restoredScrollTop;
    const restoreInitialScroll = (timestamp: number) => {
      restoreFrame = null;
      restoreDeadline ??= timestamp + 500;
      if (!active || !initialScrollPending || restoreDeadline < timestamp) {
        initialScrollPending = false;
        return;
      }
      if (Math.abs(view.scrollDOM.scrollTop - restoredScrollTop) >= 1) {
        view.scrollDOM.scrollTop = restoredScrollTop;
      }
      restoreFrame =
        editorWindow?.requestAnimationFrame(restoreInitialScroll) ?? null;
    };
    if (restoredScrollTop > 0) {
      restoreFrame =
        editorWindow?.requestAnimationFrame(restoreInitialScroll) ?? null;
    } else {
      restoreTimer =
        editorWindow?.setTimeout(() => {
          restoreTimer = null;
          initialScrollPending = false;
        }, 500) ?? null;
    }
    const cancelInitialScroll = () => {
      initialScrollPending = false;
    };
    const markUserScroll = () => {
      cancelInitialScroll();
      onUserScrollIntentRef.current?.();
    };
    cancelInitialScrollRef.current = cancelInitialScroll;
    const handleScroll = () => {
      const viewportTop = Math.max(
        0,
        view.scrollDOM.getBoundingClientRect().top - view.documentTop,
      );
      const restoring = initialScrollPending;
      onScrollRef.current?.(
        view.scrollDOM.scrollTop,
        view.lineBlockAtHeight(viewportTop).from,
        restoring ? "restore" : "user",
      );
      if (!restoring) initialScrollPending = false;
    };
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });
    view.scrollDOM.addEventListener("wheel", markUserScroll, { passive: true });
    view.scrollDOM.addEventListener("keydown", markUserScroll, {
      passive: true,
    });
    view.scrollDOM.addEventListener("pointerdown", markUserScroll, {
      passive: true,
    });
    view.scrollDOM.addEventListener("touchstart", markUserScroll, {
      passive: true,
    });
    viewRef.current = view;
    onCommandReadyRef.current?.((command) => {
      if (view.state.readOnly || languageRef.current !== "markdown")
        return false;
      if (command === "insert-link") return openLinkDialogRef.current();
      if (command === "insert-table") return openTableDialogRef.current();
      return applyMarkdownTableCommand(view, command);
    });
    return () => {
      active = false;
      pendingAttachments.clear();
      attachFilesAtRef.current = undefined;
      cancelInitialScrollRef.current = () => undefined;
      viewRef.current = null;
      onCommandReadyRef.current?.(null);
      if (restoreFrame !== null) {
        editorWindow?.cancelAnimationFrame(restoreFrame);
      }
      if (restoreTimer !== null) {
        editorWindow?.clearTimeout(restoreTimer);
      }
      view.scrollDOM.removeEventListener("scroll", handleScroll);
      view.scrollDOM.removeEventListener("wheel", markUserScroll);
      view.scrollDOM.removeEventListener("keydown", markUserScroll);
      view.scrollDOM.removeEventListener("pointerdown", markUserScroll);
      view.scrollDOM.removeEventListener("touchstart", markUserScroll);
      view.destroy();
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        languageCompartmentRef.current.reconfigure(languageExtension(language)),
        readOnlyCompartmentRef.current.reconfigure([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
      ],
    });
  }, [language, readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: displayCompartmentRef.current.reconfigure([
        showLineNumbers ? lineNumbers() : [],
        lineWrapping ? EditorView.lineWrapping : [],
      ]),
    });
  }, [showLineNumbers, lineWrapping]);

  useEffect(() => {
    const view = viewRef.current;
    const documentChanged = documentKeyRef.current !== documentKey;
    documentKeyRef.current = documentKey;
    if (!view) return;
    if (view.state.doc.toString() === value) {
      if (documentChanged) view.dispatch({ selection: { anchor: 0 } });
      return;
    }
    applyingExternalRef.current = true;
    try {
      if (documentChanged) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: value },
          selection: { anchor: 0 },
        });
        return;
      }
      const currentValue = view.state.doc.toString();
      view.dispatch({
        changes: diff(currentValue, value, { scanLimit: 500 }).map(
          (change) => ({
            from: change.fromA,
            to: change.toA,
            insert: value.slice(change.fromB, change.toB),
          }),
        ),
        annotations: addExternalChangesToHistory
          ? undefined
          : Transaction.addToHistory.of(false),
      });
    } finally {
      applyingExternalRef.current = false;
    }
  }, [value, documentKey, addExternalChangesToHistory]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !sourceNavigation) return;
    cancelInitialScrollRef.current();
    const offset = Math.min(
      view.state.doc.length,
      Math.max(0, sourceNavigation.offset),
    );
    view.dispatch({
      effects: EditorView.scrollIntoView(offset, { y: "start" }),
      ...(sourceNavigation.focus ? { selection: { anchor: offset } } : {}),
    });
    if (sourceNavigation.focus) view.focus();
    onSourceNavigationHandledRef.current?.(sourceNavigation.requestId);
  }, [sourceNavigation]);

  return (
    <div className="source-editor-frame">
      {!readOnly && (language === "markdown" || onAttachFiles) ? (
        <div className="source-editor-toolbar">
          {language === "markdown" ? (
            <>
              <button
                aria-label={ja.editor.bold}
                onClick={() => {
                  const view = viewRef.current;
                  if (view) applyMarkdownCommand(view, "bold");
                }}
                title={ja.editor.boldShortcut}
                type="button"
              >
                <strong>B</strong>
              </button>
              <button
                aria-label={ja.editor.italic}
                onClick={() => {
                  const view = viewRef.current;
                  if (view) applyMarkdownCommand(view, "italic");
                }}
                title={ja.editor.italicShortcut}
                type="button"
              >
                <em>I</em>
              </button>
              <select
                aria-label={ja.editor.markdownInsert}
                defaultValue=""
                onChange={(event) => {
                  const view = viewRef.current;
                  if (view) {
                    applyMarkdownCommand(
                      view,
                      event.currentTarget.value as MarkdownEditCommand,
                    );
                  }
                  event.currentTarget.value = "";
                }}
              >
                <option disabled value="">
                  {ja.editor.insertMenu}
                </option>
                {markdownInsertCommands.map(({ command, label }) => (
                  <option key={command} value={command}>
                    {label}
                  </option>
                ))}
              </select>
              <select
                aria-label={ja.editor.tableEdit}
                defaultValue=""
                onChange={(event) => {
                  const view = viewRef.current;
                  if (view) {
                    if (event.currentTarget.value === "insert-table") {
                      openTableDialogRef.current();
                    } else {
                      applyMarkdownTableCommand(
                        view,
                        event.currentTarget.value as MarkdownTableCommand,
                      );
                    }
                  }
                  event.currentTarget.value = "";
                }}
              >
                <option disabled value="">
                  {ja.editor.tableMenu}
                </option>
                {markdownTableCommands.map(({ command, label }) => (
                  <option key={command} value={command}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                aria-label={ja.editor.insertLink}
                onClick={() => openLinkDialogRef.current()}
                title={ja.editor.linkShortcut}
                type="button"
              >
                {ja.editor.link}
              </button>
            </>
          ) : null}
          {onAttachFiles ? (
            <>
              <button
                className="source-editor-attachment-button"
                onClick={() => attachmentInputRef.current?.click()}
                type="button"
              >
                {ja.editor.attachment}
              </button>
              <input
                aria-label={ja.editor.selectAttachment}
                hidden
                multiple
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  const view = viewRef.current;
                  if (view && files.length > 0) {
                    const selection = view.state.selection.main;
                    attachFilesAtRef.current?.(
                      view,
                      files,
                      selection.from,
                      selection.to,
                    );
                  }
                  event.currentTarget.value = "";
                }}
                ref={attachmentInputRef}
                type="file"
              />
            </>
          ) : null}
        </div>
      ) : null}
      {tableDimensions && !readOnly && language === "markdown" ? (
        <form
          aria-label={ja.editor.insertTable}
          className="source-editor-link-dialog"
          role="dialog"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setTableDimensions(null);
              viewRef.current?.focus();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const view = viewRef.current;
            if (
              !view ||
              !Number.isInteger(tableDimensions.rows) ||
              tableDimensions.rows < 1 ||
              !Number.isInteger(tableDimensions.columns) ||
              tableDimensions.columns < 1
            )
              return;
            applyMarkdownTableCommand(view, "insert-table", tableDimensions);
            setTableDimensions(null);
          }}
        >
          <label>
            {ja.editor.tableRows}
            <input
              ref={focusLinkTarget}
              type="number"
              min={1}
              step={1}
              required
              value={tableDimensions.rows}
              onChange={(event) =>
                setTableDimensions({
                  ...tableDimensions,
                  rows: Number(event.currentTarget.value),
                })
              }
            />
          </label>
          <label>
            {ja.editor.tableColumns}
            <input
              type="number"
              min={1}
              step={1}
              required
              value={tableDimensions.columns}
              onChange={(event) =>
                setTableDimensions({
                  ...tableDimensions,
                  columns: Number(event.currentTarget.value),
                })
              }
            />
          </label>
          <button type="submit">{ja.editor.insert}</button>
          <button
            type="button"
            onClick={() => {
              setTableDimensions(null);
              viewRef.current?.focus();
            }}
          >
            {ja.common.cancel}
          </button>
        </form>
      ) : null}
      {linkDraft && !readOnly && language === "markdown" ? (
        <form
          aria-label={ja.editor.insertLink}
          className="source-editor-link-dialog"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            closeLinkDialog();
            viewRef.current?.focus();
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const view = viewRef.current;
            const selection = linkSelectionRef.current;
            if (!view || !selection) return;
            const edit = applyMarkdownLinkEdit(
              view.state.doc.toString(),
              { from: selection.from, to: selection.to },
              {
                ...linkDraft,
                documentPath,
                target: linkHeadingPath ?? linkDraft.target,
                heading: linkHeadingPath
                  ? linkDraft.target.slice(linkHeadingPath.length + 1)
                  : undefined,
                vaultTarget:
                  Boolean(linkHeadingPath) ||
                  linkTargets.includes(linkDraft.target),
              },
            );
            if (!edit) return;
            linkSelectionRef.current = null;
            view.dispatch({
              changes: edit.changes,
              selection: edit.selection,
              scrollIntoView: true,
            });
            closeLinkDialog();
            view.focus();
          }}
          role="dialog"
        >
          <select
            aria-label={ja.editor.linkStyle}
            onChange={(event) => {
              const style = event.currentTarget.value as MarkdownLinkStyle;
              setLinkDraft((current) =>
                current
                  ? {
                      ...current,
                      style,
                    }
                  : null,
              );
            }}
            value={linkDraft.style}
          >
            <option value="wiki">{ja.editor.wikiStyle}</option>
            <option value="markdown">{ja.editor.markdownStyle}</option>
          </select>
          <input
            aria-label={ja.editor.linkTarget}
            list={linkTargetListId}
            onChange={(event) => {
              const target = event.currentTarget.value;
              setLinkDraft((current) =>
                current ? { ...current, target } : null,
              );
            }}
            placeholder={ja.editor.targetPlaceholder}
            ref={focusLinkTarget}
            required
            value={linkDraft.target}
          />
          <datalist id={linkTargetListId}>
            {linkSuggestions.map(({ target, label }) => (
              <option key={target} label={label} value={target} />
            ))}
          </datalist>
          <input
            aria-label={ja.editor.linkLabel}
            onChange={(event) => {
              const label = event.currentTarget.value;
              setLinkDraft((current) =>
                current ? { ...current, label } : null,
              );
            }}
            placeholder={ja.editor.labelPlaceholder}
            value={linkDraft.label}
          />
          <button type="submit">{ja.editor.insert}</button>
          <button
            onClick={() => {
              closeLinkDialog();
              viewRef.current?.focus();
            }}
            type="button"
          >
            {ja.common.cancel}
          </button>
        </form>
      ) : null}
      <div className="source-editor" ref={containerRef} />
    </div>
  );
}
