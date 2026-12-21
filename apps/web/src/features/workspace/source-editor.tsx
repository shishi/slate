import {
  autocompletion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  invertedEffects,
  redo,
  undo,
} from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import {
  deleteMarkupBackward,
  insertNewlineContinueMarkupCommand,
  markdown,
  markdownLanguage,
} from "@codemirror/lang-markdown";
import {
  HighlightStyle,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { diff } from "@codemirror/merge";
import {
  Annotation,
  ChangeSet,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  StateEffect,
  Transaction,
} from "@codemirror/state";
import {
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  runScopeHandlers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  applyManagedTimestamps,
  localTimestamp,
  splitFrontmatter,
  timestampFrontmatterSource,
} from "../../../../../shared/frontmatter";
import { literalPattern } from "../../../../../shared/smart-case";
import {
  extractMarkdownTags,
  MAX_SEARCH_RESULTS,
} from "../../../../../shared/vault-search";
import type { LinkMetadata } from "../../api/generated";
import { messages } from "../../ui/messages";
import {
  type DocumentHeading,
  markdownOutline,
} from "../preview/document-outline";
import { codeHighlighting } from "./code-highlighting";
import type { WorkspaceCommand } from "./command-switcher";
import {
  applyMarkdownEdit,
  type MarkdownEditCommand,
} from "./markdown-editing";
import { applyMarkdownLinkEdit, type MarkdownLinkStyle } from "./markdown-link";
import {
  applyMarkdownTableEdit,
  autoFormatMarkdownTable,
  type MarkdownTableCommand,
} from "./markdown-table";
import { pastedLinkMarkup, pastedWebUrl } from "./pasted-link";
import type { SourceLanguage } from "./source-language";

export type { SourceLanguage } from "./source-language";

export type SourceNavigation = {
  requestId: number;
  offset: number;
  focus: boolean;
};

export type ClickedPoint = { x: number; y: number };

export type SourceScrollOrigin = "restore" | "user";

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

const managedAuthoredAt = Annotation.define<string>();
const frontmatterHistory = StateEffect.define<{
  before?: string;
  after?: string;
}>();

export type SourceEditorProps = {
  value: string;
  language: SourceLanguage;
  readOnly: boolean;
  /** A click the editor takes over, with its focus, once it accepts input. */
  clickedPoint?: ClickedPoint;
  showLineNumbers?: boolean;
  lineWrapping?: boolean;
  documentPath?: string;
  documentKey?: string | null;
  addExternalChangesToHistory?: boolean;
  manageTimestamps?: boolean;
  frontmatterSource?: string;
  onChange: (
    value: string,
    saveImmediately?: boolean,
    authoredAt?: string,
    frontmatterSource?: string,
  ) => void;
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
  onReadLinkMetadata?: (url: string) => Promise<LinkMetadata>;
  onReadTagCandidates?: () => Promise<readonly string[]>;
  onCommandsChange?: (commands: WorkspaceCommand[]) => void;
};

type MarkdownLinkDraft = {
  style: MarkdownLinkStyle;
  target: string;
  label: string;
};

function markdownBodyRange(
  source: string,
  range: { from: number; to: number },
) {
  const frontmatter = splitFrontmatter(source);
  const bodyStart = frontmatter ? source.length - frontmatter.body.length : 0;
  return {
    from: Math.max(range.from, bodyStart),
    to: Math.max(range.to, bodyStart),
  };
}

function languageExtension(language: SourceLanguage): Extension {
  return [nativeLanguageExtension(language), codeHighlighting(language)];
}

function nativeLanguageExtension(language: SourceLanguage): Extension {
  if (language === "markdown") return markdown({ addKeymap: false });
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

const continueMarkdown = insertNewlineContinueMarkupCommand({
  nonTightLists: false,
});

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
  { command: "heading-1", label: messages.editor.heading1 },
  { command: "heading-2", label: messages.editor.heading2 },
  { command: "heading-3", label: messages.editor.heading3 },
  { command: "heading-4", label: messages.editor.heading4 },
  { command: "heading-5", label: messages.editor.heading5 },
  { command: "heading-6", label: messages.editor.heading6 },
  { command: "blockquote", label: messages.editor.blockquote },
  { command: "bullet-list", label: messages.editor.bulletList },
  { command: "ordered-list", label: messages.editor.orderedList },
  { command: "task-list", label: messages.editor.taskList },
  { command: "strikethrough", label: messages.editor.strikethrough },
  { command: "highlight", label: messages.editor.highlight },
  { command: "inline-code", label: messages.editor.inlineCode },
  { command: "inline-math", label: messages.editor.inlineMath },
  { command: "callout", label: messages.editor.callout },
  { command: "footnote", label: messages.editor.footnote },
  { command: "code-block", label: messages.editor.codeBlock },
  { command: "math-block", label: messages.editor.mathBlock },
  { command: "mermaid", label: messages.editor.mermaid },
];

const markdownTableCommands: readonly {
  command: MarkdownTableCommand;
  label: string;
  searchText: string;
}[] = [
  {
    command: "insert-table",
    label: messages.editor.insertTable,
    searchText: "insert table",
  },
  {
    command: "format-table",
    label: messages.editor.formatTable,
    searchText: "format table",
  },
  {
    command: "table-row-before",
    label: messages.editor.rowBefore,
    searchText: "add row above",
  },
  {
    command: "table-row-after",
    label: messages.editor.rowAfter,
    searchText: "add row below",
  },
  {
    command: "table-row-delete",
    label: messages.editor.deleteRow,
    searchText: "delete row",
  },
  {
    command: "table-row-up",
    label: messages.editor.rowUp,
    searchText: "move row up",
  },
  {
    command: "table-row-down",
    label: messages.editor.rowDown,
    searchText: "move row down",
  },
  {
    command: "table-column-before",
    label: messages.editor.columnBefore,
    searchText: "add column left",
  },
  {
    command: "table-column-after",
    label: messages.editor.columnAfter,
    searchText: "add column right",
  },
  {
    command: "table-column-delete",
    label: messages.editor.deleteColumn,
    searchText: "delete column",
  },
  {
    command: "table-column-left",
    label: messages.editor.columnLeft,
    searchText: "move column left",
  },
  {
    command: "table-column-right",
    label: messages.editor.columnRight,
    searchText: "move column right",
  },
  {
    command: "table-align-left",
    label: messages.editor.alignLeft,
    searchText: "align left",
  },
  {
    command: "table-align-center",
    label: messages.editor.alignCenter,
    searchText: "align center",
  },
  {
    command: "table-align-right",
    label: messages.editor.alignRight,
    searchText: "align right",
  },
];

export function SourceEditor({
  value,
  language,
  readOnly,
  clickedPoint,
  showLineNumbers = true,
  lineWrapping = false,
  documentPath,
  documentKey = null,
  addExternalChangesToHistory = true,
  manageTimestamps = false,
  frontmatterSource,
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
  onReadLinkMetadata,
  onReadTagCandidates,
  onCommandsChange,
}: SourceEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [linkPasteNotice, setLinkPasteNotice] = useState("");
  const onReadLinkMetadataRef = useRef(onReadLinkMetadata);
  onReadLinkMetadataRef.current = onReadLinkMetadata;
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
  const pasteClipboardLinkRef = useRef<(kind: "title" | "card") => void>(
    () => undefined,
  );
  const viewRef = useRef<EditorView | null>(null);
  const clickedPointRef = useRef(clickedPoint);
  const lastEditorValue = useRef<{
    doc: EditorState["doc"];
    value: string;
  } | null>(null);
  const initialValueRef = useRef(value);
  const lastFrontmatterRef = useRef(
    frontmatterSource ?? timestampFrontmatterSource(value),
  );
  const incompleteFrontmatterRef = useRef(frontmatterSource);
  const initialLanguageRef = useRef(language);
  const languageRef = useRef(language);
  const initialReadOnlyRef = useRef(readOnly);
  const initialScrollTopRef = useRef(initialScrollTop);
  const onChangeRef = useRef(onChange);
  const manageTimestampsRef = useRef(manageTimestamps);
  const onBlurRef = useRef(onBlur);
  const onScrollRef = useRef(onScroll);
  const onSourceNavigationHandledRef = useRef(onSourceNavigationHandled);
  const onUserScrollIntentRef = useRef(onUserScrollIntent);
  const onAttachFilesRef = useRef(onAttachFiles);
  const onAttachmentErrorRef = useRef(onAttachmentError);
  const onReadLinkSourceRef = useRef(onReadLinkSource);
  const onReadTagCandidatesRef = useRef(onReadTagCandidates);
  const tagCandidatesRef = useRef<Promise<readonly string[]> | null>(null);
  const cancelInitialScrollRef = useRef<() => void>(() => undefined);
  const applyingExternalRef = useRef(false);
  const documentKeyRef = useRef(documentKey);
  const documentPathRef = useRef(documentPath);
  const languageCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const displayCompartmentRef = useRef(new Compartment());

  onChangeRef.current = onChange;
  manageTimestampsRef.current = manageTimestamps;
  languageRef.current = language;
  onBlurRef.current = onBlur;
  onScrollRef.current = onScroll;
  onSourceNavigationHandledRef.current = onSourceNavigationHandled;
  onUserScrollIntentRef.current = onUserScrollIntent;
  onAttachFilesRef.current = onAttachFiles;
  onAttachmentErrorRef.current = onAttachmentError;
  onReadLinkSourceRef.current = onReadLinkSource;
  onReadTagCandidatesRef.current = onReadTagCandidates;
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
  const linkPattern = linkDraft && literalPattern(linkDraft.target);
  const linkSuggestions = linkPattern
    ? [
        ...headingSuggestions,
        ...linkTargets.map((target) => ({ target, label: target })),
      ]
        .filter(({ target, label }) => linkPattern.test(`${target} ${label}`))
        .slice(0, 100)
    : [];

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    let active = true;
    let titlePaste = false;
    const pendingLinks = new Set<{
      from: number;
      to: number;
      documentKey: string | null;
    }>();
    const pasteLink = (
      view: EditorView,
      text: string,
      kind: "title" | "card",
      range: { from: number; to: number } = view.state.selection.main,
    ) => {
      if (!active || view.state.readOnly || languageRef.current !== "markdown")
        return;
      setLinkPasteNotice("");
      text = text.replace(/\r\n?/gu, "\n");
      const url = pastedWebUrl(text);
      if (url) text = url;
      range = markdownBodyRange(view.state.doc.toString(), range);
      const from = range.from;
      view.dispatch({
        changes: { from, to: range.to, insert: text },
        selection: { anchor: from + text.length },
        userEvent: "input.paste",
      });
      const readMetadata = onReadLinkMetadataRef.current;
      if (!url || !readMetadata) return;
      // Table formatting can move the inserted URL during the paste transaction.
      const pastedTo = view.state.selection.main.head;
      const pastedFrom = pastedTo - text.length;
      if (
        pastedFrom < 0 ||
        view.state.doc.sliceString(pastedFrom, pastedTo) !== text
      )
        return;
      const pending = {
        from: pastedFrom,
        to: pastedTo,
        documentKey: documentKeyRef.current,
      };
      pendingLinks.add(pending);
      setLinkPasteNotice(messages.editor.linkMetadataLoading);
      void readMetadata(url)
        .then((metadata) => {
          if (
            !active ||
            !pendingLinks.delete(pending) ||
            pending.documentKey !== documentKeyRef.current ||
            view.state.readOnly
          )
            return;
          let insert = pastedLinkMarkup(url, metadata, kind);
          if (kind === "card") {
            const before = view.state.doc.sliceString(0, pending.from);
            const after = view.state.doc.sliceString(pending.to);
            insert = `${before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : ""}${insert}${after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n"}`;
          }
          view.dispatch({
            changes: { from: pending.from, to: pending.to, insert },
            userEvent: "input.paste",
          });
          setLinkPasteNotice("");
        })
        .catch(() => {
          if (
            active &&
            pendingLinks.delete(pending) &&
            pending.documentKey === documentKeyRef.current
          )
            setLinkPasteNotice(messages.editor.linkMetadataFailed);
        });
    };
    pasteClipboardLinkRef.current = (kind) => {
      const view = viewRef.current;
      if (!view || view.state.readOnly || languageRef.current !== "markdown")
        return;
      const selection = view.state.selection.main;
      const pending = {
        from: selection.from,
        to: selection.to,
        documentKey: documentKeyRef.current,
      };
      pendingLinks.add(pending);
      void (
        navigator.clipboard?.readText() ??
        Promise.reject(new Error("clipboard_unavailable"))
      )
        .then((text) => {
          if (
            active &&
            pendingLinks.delete(pending) &&
            pending.documentKey === documentKeyRef.current
          ) {
            pasteLink(view, text, kind, pending);
            view.focus();
          }
        })
        .catch(() => {
          pendingLinks.delete(pending);
          if (active) setLinkPasteNotice(messages.editor.linkClipboardFailed);
        });
    };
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
      if (languageRef.current === "markdown")
        ({ from, to } = markdownBodyRange(view.state.doc.toString(), {
          from,
          to,
        }));
      attachmentSequence += 1;
      const attachmentId = attachmentSequence;
      pendingAttachments.set(attachmentId, { from, to });
      void upload(files)
        .then((markup) => {
          const pending = pendingAttachments.get(attachmentId);
          pendingAttachments.delete(attachmentId);
          if (!active || !pending || !markup || view.state.readOnly) return;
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
            userEvent: "attach",
          });
          view.focus();
        })
        .catch((error: unknown) => {
          pendingAttachments.delete(attachmentId);
          if (
            active &&
            !(
              error instanceof Error &&
              error.message === "attachment_document_changed"
            )
          )
            onAttachmentErrorRef.current?.();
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
        invertedEffects.of((transaction) => {
          const change = transaction.effects.findLast((effect) =>
            effect.is(frontmatterHistory),
          );
          return change
            ? [
                frontmatterHistory.of({
                  before: change.value.after,
                  after: change.value.before,
                }),
              ]
            : [];
        }),
        EditorState.transactionFilter.of((transaction) => {
          if (
            languageRef.current !== "markdown" ||
            transaction.startState.readOnly ||
            viewRef.current?.compositionStarted ||
            (!transaction.docChanged &&
              !transaction.isUserEvent("input.type.compose")) ||
            !(
              transaction.isUserEvent("input") ||
              transaction.isUserEvent("delete")
            )
          )
            return transaction;
          const source = transaction.newDoc.toString();
          let tableCursor = transaction.newSelection.main.head;
          let edit = autoFormatMarkdownTable(source, tableCursor);
          transaction.changes.iterChangedRanges((_from, _to, from) => {
            if (edit) return;
            tableCursor = from;
            edit = autoFormatMarkdownTable(source, tableCursor);
          });
          if (!edit) return transaction;
          const { from, to, insert, cursor } = edit;
          const changes = diff(source.slice(from, to), insert).map(
            (change) => ({
              from: from + change.fromA,
              to: from + change.toA,
              insert: insert.slice(change.fromB, change.toB),
            }),
          );
          return [
            transaction,
            {
              changes,
              selection:
                transaction.newSelection.ranges.length === 1 &&
                transaction.newSelection.main.empty &&
                tableCursor === transaction.newSelection.main.head &&
                cursor !== undefined
                  ? { anchor: cursor }
                  : undefined,
              sequential: true,
            },
          ];
        }),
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
            const input = token.text.slice(1);
            const query = input.normalize("NFC");
            const prefix = literalPattern(query);
            const letters = Array.from(input);
            const candidates = [...new Set([...known, ...local])]
              .filter((tag) => tag.normalize("NFC").search(prefix) === 0)
              .sort()
              .slice(0, MAX_SEARCH_RESULTS);
            return {
              from: token.from + 1,
              getMatch: ({ displayLabel = "" }) => {
                let end = query.length;
                while (
                  end < displayLabel.length &&
                  !prefix.test(displayLabel.slice(0, end).normalize("NFC"))
                )
                  end++;
                return [0, end];
              },
              options: candidates.map((tag) => {
                const chars = Array.from(tag.slice(0, input.length));
                if (
                  letters.every(
                    (letter, i) =>
                      chars[i] === letter || chars[i] === letter.toUpperCase(),
                  )
                )
                  return { label: tag, type: "keyword" };
                return {
                  label: input + tag.normalize("NFC").slice(query.length),
                  displayLabel: tag,
                  apply: tag,
                  sortText: tag,
                  boost: -1,
                  type: "keyword",
                };
              }),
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
              !view.state.readOnly &&
              (applyMarkdownTableCommand(view, "table-row-after") ||
                continueMarkdown(view)),
          },
          {
            key: "Backspace",
            run: (view) =>
              languageRef.current === "markdown" &&
              !view.state.readOnly &&
              deleteMarkupBackward(view),
          },
          indentWithTab,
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
          "aria-label": messages.editor.title,
          // A click before the editor accepts input must still place the caret.
          tabindex: "0",
          spellcheck: "true",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            for (const pending of pendingLinks) {
              let touched = false;
              update.changes.iterChangedRanges((from, to) => {
                if (
                  pending.from === pending.to
                    ? from <= pending.from && to >= pending.to
                    : (from < pending.to && to > pending.from) ||
                      (from === to && from > pending.from && from < pending.to)
                )
                  touched = true;
              });
              if (touched) {
                pendingLinks.delete(pending);
                setLinkPasteNotice("");
              } else {
                pending.from = update.changes.mapPos(pending.from, 1);
                pending.to = update.changes.mapPos(pending.to, -1);
              }
            }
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
            const value = update.state.doc.toString();
            lastEditorValue.current = { doc: update.state.doc, value };
            const saveImmediately = update.transactions.some((transaction) =>
              transaction.isUserEvent("attach"),
            );
            const authoredAt = update.transactions
              .at(-1)
              ?.annotation(managedAuthoredAt);
            if (authoredAt !== undefined)
              onChangeRef.current(
                value,
                saveImmediately,
                authoredAt,
                incompleteFrontmatterRef.current,
              );
            else if (saveImmediately) onChangeRef.current(value, true);
            else onChangeRef.current(value);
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
        Prec.high(
          EditorView.domEventHandlers({
            keydown: (event, view) => {
              if (
                event.isComposing ||
                view.composing ||
                view.state.readOnly ||
                languageRef.current !== "markdown"
              )
                return false;
              const key = (
                event.code.startsWith("Key") ? event.code.slice(3) : event.key
              ).toLowerCase();
              const appShortcut =
                event.altKey &&
                event.shiftKey &&
                !event.ctrlKey &&
                !event.metaKey;
              titlePaste =
                key === "v" &&
                (event.ctrlKey || event.metaKey) &&
                event.shiftKey &&
                !event.altKey;
              if (
                key === "v" &&
                (event.ctrlKey || event.metaKey) &&
                event.altKey &&
                !event.shiftKey
              ) {
                if (event.repeat) return true;
                pasteClipboardLinkRef.current("card");
                return true;
              }
              if (!appShortcut) return false;
              if (!["m", "k", "h", "x"].includes(key)) return false;
              if (event.repeat) return true;
              if (key === "m") return openTableDialogRef.current();
              if (key === "k") return openLinkDialogRef.current();
              return applyMarkdownCommand(
                view,
                key === "h" ? "highlight" : "strikethrough",
              );
            },
            blur: () => {
              titlePaste = false;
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
              const enrichTitle = titlePaste;
              titlePaste = false;
              const files = Array.from(event.clipboardData?.files ?? []);
              if (
                files.length === 0 &&
                enrichTitle &&
                event.clipboardData &&
                languageRef.current === "markdown" &&
                !view.state.readOnly
              ) {
                event.preventDefault();
                pasteLink(
                  view,
                  event.clipboardData.getData("text/plain"),
                  "title",
                );
                return true;
              }
              if (files.length === 0) return false;
              event.preventDefault();
              const selection = view.state.selection.main;
              attachFiles(view, files, selection.from, selection.to);
              return true;
            },
            keyup: () => {
              titlePaste = false;
              return false;
            },
          }),
        ),
      ],
    });
    const view = new EditorView({
      state,
      parent,
      dispatchTransactions: (transactions, view) => {
        if (
          !manageTimestampsRef.current ||
          languageRef.current !== "markdown" ||
          applyingExternalRef.current ||
          !transactions.some((transaction) => transaction.docChanged)
        ) {
          view.update(transactions);
          return;
        }
        const transaction = view.state.update(
          ...transactions.map((transaction) => ({
            ...transaction,
            sequential: true,
            filter: false,
          })),
        );
        const source = transaction.newDoc.toString();
        const previousSource = view.state.doc.toString();
        const previousFrame = timestampFrontmatterSource(previousSource);
        let replacesFrontmatter = false;
        transaction.changes.iterChangedRanges((from, to) => {
          if (
            (from === 0 && to === previousSource.length) ||
            (previousFrame !== undefined &&
              from <= (previousFrame.startsWith("\ufeff") ? 1 : 0) &&
              to >= previousFrame.trimEnd().length)
          )
            replacesFrontmatter = true;
        });
        const restoredContext = transaction.effects.findLast((effect) =>
          effect.is(frontmatterHistory),
        );
        const previousContext = incompleteFrontmatterRef.current;
        const createdAtSource =
          restoredContext?.value.after ??
          lastFrontmatterRef.current ??
          previousSource;
        const preserveIncompleteFrontmatter = restoredContext
          ? restoredContext.value.after !== undefined
          : !replacesFrontmatter && lastFrontmatterRef.current !== undefined;
        const authoredAt = localTimestamp();
        const normalized = applyManagedTimestamps(
          source,
          authoredAt,
          "lf",
          false,
          { createdAtSource, preserveIncompleteFrontmatter },
        ).content;
        const nextFrame = timestampFrontmatterSource(normalized);
        incompleteFrontmatterRef.current =
          nextFrame === undefined
            ? (restoredContext?.value.after ?? lastFrontmatterRef.current)
            : undefined;
        lastFrontmatterRef.current =
          nextFrame ?? incompleteFrontmatterRef.current;
        const changes = ChangeSet.of(
          diff(source, normalized, { scanLimit: 500 }).map((change) => ({
            from: change.fromA,
            to: change.toA,
            insert: normalized.slice(change.fromB, change.toB),
          })),
          source.length,
        );
        // Managed whole lines inserted at a line start never hold the
        // user's text, so a cursor at that point continues below them.
        const lineInsertions = new Set<number>();
        changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          if (
            fromA === toA &&
            inserted.toString().endsWith("\n") &&
            (fromA === 0 ||
              source[fromA - 1] === "\n" ||
              (fromA === 1 && source[0] === "\ufeff"))
          )
            lineInsertions.add(fromA);
        });
        view.update([
          view.state.update(transaction, {
            changes,
            selection:
              lineInsertions.size > 0
                ? EditorSelection.create(
                    transaction.newSelection.ranges.map((range) =>
                      range.empty && lineInsertions.has(range.head)
                        ? EditorSelection.cursor(changes.mapPos(range.head, 1))
                        : range.map(changes),
                    ),
                    transaction.newSelection.mainIndex,
                  )
                : undefined,
            annotations: managedAuthoredAt.of(authoredAt),
            effects: frontmatterHistory.of({
              before: previousContext,
              after: incompleteFrontmatterRef.current,
            }),
            sequential: true,
            filter: false,
          }),
        ]);
      },
    });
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
    const handleKeyDown = (event: KeyboardEvent) => {
      markUserScroll();
      if (
        !event.isTrusted ||
        event.defaultPrevented ||
        event.key !== "Enter" ||
        event.keyCode !== 13 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.isComposing ||
        view.compositionStarted ||
        view.state.readOnly ||
        !view.state.facet(EditorView.editable) ||
        !/Android\b/.test(editorWindow?.navigator.userAgent ?? "") ||
        !(view.contentDOM as HTMLElement & { editContext?: unknown })
          .editContext ||
        event.target !== view.contentDOM
      )
        return;
      // Expire Escape's temporary Tab escape without changing persistent mode.
      view.setTabFocusMode(-1);
      // CodeMirror's Android delay merges Enter presses within a frame.
      if (runScopeHandlers(view, event, "editor")) {
        event.preventDefault();
        event.stopPropagation();
      }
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
        view.scrollDOM.scrollHeight > view.scrollDOM.clientHeight &&
          view.scrollDOM.scrollTop + view.scrollDOM.clientHeight >=
            view.scrollDOM.scrollHeight - 1
          ? view.state.doc.length
          : view.lineBlockAtHeight(viewportTop).from,
        restoring ? "restore" : "user",
      );
      if (!restoring) initialScrollPending = false;
    };
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });
    view.scrollDOM.addEventListener("wheel", markUserScroll, { passive: true });
    view.scrollDOM.addEventListener("keydown", handleKeyDown, {
      capture: true,
    });
    view.scrollDOM.addEventListener("pointerdown", markUserScroll, {
      passive: true,
    });
    view.scrollDOM.addEventListener("touchstart", markUserScroll, {
      passive: true,
    });
    viewRef.current = view;
    return () => {
      active = false;
      pendingAttachments.clear();
      pendingLinks.clear();
      attachFilesAtRef.current = undefined;
      pasteClipboardLinkRef.current = () => undefined;
      cancelInitialScrollRef.current = () => undefined;
      viewRef.current = null;
      if (restoreFrame !== null) {
        editorWindow?.cancelAnimationFrame(restoreFrame);
      }
      if (restoreTimer !== null) {
        editorWindow?.clearTimeout(restoreTimer);
      }
      view.scrollDOM.removeEventListener("scroll", handleScroll);
      view.scrollDOM.removeEventListener("wheel", markUserScroll);
      view.scrollDOM.removeEventListener("keydown", handleKeyDown, true);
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
    const inputTarget =
      (view.contentDOM as HTMLElement & { editContext?: EventTarget | null })
        .editContext ?? view.contentDOM;
    let active = true;
    const finishComposition = () => {
      // CodeMirror flushes Android DOM composition changes on the next frame.
      view.dom.ownerDocument.defaultView?.requestAnimationFrame(() => {
        if (active && !view.compositionStarted) {
          view.dispatch({ userEvent: "input.type.compose" });
        }
      });
    };
    inputTarget.addEventListener("compositionend", finishComposition);
    return () => {
      active = false;
      inputTarget.removeEventListener("compositionend", finishComposition);
    };
  }, [language, readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    const point = clickedPointRef.current;
    if (!view || readOnly || !point) return;
    clickedPointRef.current = undefined;
    const { activeElement, body } = view.dom.ownerDocument;
    if (activeElement !== body) return;
    view.dispatch({ selection: { anchor: view.posAtCoords(point, false) } });
    view.focus();
  }, [readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: displayCompartmentRef.current.reconfigure([
        showLineNumbers ? lineNumbers() : [],
        lineWrapping ? EditorView.lineWrapping : [],
      ]),
    });
  }, [showLineNumbers, lineWrapping]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    const documentChanged = documentKeyRef.current !== documentKey;
    documentKeyRef.current = documentKey;
    if (!view) return;
    lastFrontmatterRef.current =
      frontmatterSource ?? timestampFrontmatterSource(value);
    const previousContext = incompleteFrontmatterRef.current;
    incompleteFrontmatterRef.current = frontmatterSource;
    if (
      !documentChanged &&
      lastEditorValue.current?.doc === view.state.doc &&
      lastEditorValue.current.value === value
    )
      return;
    lastEditorValue.current = null;
    const editorValue = view.state.toText(value).toString();
    if (view.state.doc.toString() === editorValue) {
      if (documentChanged) view.dispatch({ selection: { anchor: 0 } });
      return;
    }
    applyingExternalRef.current = true;
    try {
      if (documentChanged) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: editorValue },
          selection: { anchor: 0 },
          effects: frontmatterHistory.of({
            before: previousContext,
            after: frontmatterSource,
          }),
        });
        return;
      }
      const currentValue = view.state.doc.toString();
      view.dispatch({
        changes: diff(currentValue, editorValue, { scanLimit: 500 }).map(
          (change) => ({
            from: change.fromA,
            to: change.toA,
            insert: editorValue.slice(change.fromB, change.toB),
          }),
        ),
        effects: frontmatterHistory.of({
          before: previousContext,
          after: frontmatterSource,
        }),
        annotations: addExternalChangesToHistory
          ? undefined
          : Transaction.addToHistory.of(false),
      });
    } finally {
      applyingExternalRef.current = false;
    }
  }, [value, documentKey, addExternalChangesToHistory, frontmatterSource]);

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

  const canAttachFiles = Boolean(onAttachFiles);
  useEffect(() => {
    const commands: WorkspaceCommand[] = [];
    if (!readOnly) {
      commands.push(
        ...(
          [
            { id: "undo", label: messages.editor.undo, run: undo },
            { id: "redo", label: messages.editor.redo, run: redo },
          ] as const
        ).map(({ id, label, run }) => ({
          id: `editor:${id}`,
          label,
          searchText: id,
          run: () => {
            const view = viewRef.current;
            if (!view || view.state.readOnly) return;
            run(view);
            view.focus();
          },
        })),
      );
      if (canAttachFiles) {
        commands.push({
          id: "editor:attach-files",
          label: messages.editor.selectAttachment,
          searchText: "attach files upload",
          run: () => attachmentInputRef.current?.click(),
        });
      }
      if (language === "markdown") {
        commands.push(
          ...[
            { command: "bold" as const, label: messages.editor.bold },
            { command: "italic" as const, label: messages.editor.italic },
            ...markdownInsertCommands,
          ].map(({ command, label }) => ({
            id: `editor:${command}`,
            label,
            searchText: `markdown ${command.replaceAll("-", " ")}`,
            run: () => {
              const view = viewRef.current;
              if (view && languageRef.current === "markdown")
                applyMarkdownCommand(view, command);
            },
          })),
          ...markdownTableCommands.map(({ command, label, searchText }) => ({
            id: `editor:${command}`,
            label,
            searchText: `table ${searchText}`,
            run: () => {
              const view = viewRef.current;
              if (!view || languageRef.current !== "markdown") return;
              if (command === "insert-table") openTableDialogRef.current();
              else applyMarkdownTableCommand(view, command);
            },
          })),
          {
            id: "editor:insert-link",
            label: messages.editor.insertLink,
            searchText: "insert link wiki markdown",
            run: () => {
              openLinkDialogRef.current();
            },
          },
          {
            id: "editor:paste-title-link",
            label: messages.editor.pasteTitleLink,
            searchText: "paste title link url",
            run: () => pasteClipboardLinkRef.current("title"),
          },
          {
            id: "editor:paste-link-card",
            label: messages.editor.pasteLinkCard,
            searchText: "paste link card url",
            run: () => pasteClipboardLinkRef.current("card"),
          },
        );
      }
    }
    onCommandsChange?.(commands);
    return () => onCommandsChange?.([]);
  }, [language, readOnly, canAttachFiles, onCommandsChange]);

  return (
    <div className="source-editor-frame">
      {linkPasteNotice ? (
        <p className="link-paste-notice" role="status">
          {linkPasteNotice}
        </p>
      ) : null}
      {!readOnly && (language === "markdown" || onAttachFiles) ? (
        <div className="source-editor-toolbar">
          {language === "markdown" ? (
            <>
              <button
                aria-label={messages.editor.bold}
                onClick={() => {
                  const view = viewRef.current;
                  if (view) applyMarkdownCommand(view, "bold");
                }}
                title={messages.editor.boldShortcut}
                type="button"
              >
                <strong>B</strong>
              </button>
              <button
                aria-label={messages.editor.italic}
                onClick={() => {
                  const view = viewRef.current;
                  if (view) applyMarkdownCommand(view, "italic");
                }}
                title={messages.editor.italicShortcut}
                type="button"
              >
                <em>I</em>
              </button>
              <select
                aria-label={messages.editor.markdownInsert}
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
                  {messages.editor.insertMenu}
                </option>
                {markdownInsertCommands.map(({ command, label }) => (
                  <option key={command} value={command}>
                    {label}
                  </option>
                ))}
              </select>
              <select
                aria-label={messages.editor.tableEdit}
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
                  {messages.editor.tableMenu}
                </option>
                {markdownTableCommands.map(({ command, label }) => (
                  <option key={command} value={command}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                aria-label={messages.editor.insertLink}
                onClick={() => openLinkDialogRef.current()}
                title={messages.editor.linkShortcut}
                type="button"
              >
                {messages.editor.link}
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
                {messages.editor.attachment}
              </button>
              <input
                aria-label={messages.editor.selectAttachment}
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
          aria-label={messages.editor.insertTable}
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
            {messages.editor.tableRows}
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
            {messages.editor.tableColumns}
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
          <button type="submit">{messages.editor.insert}</button>
          <button
            type="button"
            onClick={() => {
              setTableDimensions(null);
              viewRef.current?.focus();
            }}
          >
            {messages.common.cancel}
          </button>
        </form>
      ) : null}
      {linkDraft && !readOnly && language === "markdown" ? (
        <form
          aria-label={messages.editor.insertLink}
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
              markdownBodyRange(view.state.doc.toString(), selection),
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
            aria-label={messages.editor.linkStyle}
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
            <option value="wiki">{messages.editor.wikiStyle}</option>
            <option value="markdown">{messages.editor.markdownStyle}</option>
          </select>
          <input
            aria-label={messages.editor.linkTarget}
            list={linkTargetListId}
            onChange={(event) => {
              const target = event.currentTarget.value;
              setLinkDraft((current) =>
                current ? { ...current, target } : null,
              );
            }}
            placeholder={messages.editor.targetPlaceholder}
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
            aria-label={messages.editor.linkLabel}
            onChange={(event) => {
              const label = event.currentTarget.value;
              setLinkDraft((current) =>
                current ? { ...current, label } : null,
              );
            }}
            placeholder={messages.editor.labelPlaceholder}
            value={linkDraft.label}
          />
          <button type="submit">{messages.editor.insert}</button>
          <button
            onClick={() => {
              closeLinkDialog();
              viewRef.current?.focus();
            }}
            type="button"
          >
            {messages.common.cancel}
          </button>
        </form>
      ) : null}
      <div className="source-editor" ref={containerRef} />
    </div>
  );
}
