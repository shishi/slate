import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { markdown } from "@codemirror/lang-markdown";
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
import { useEffect, useRef } from "react";

export type SourceLanguage = "markdown" | "html" | "plain";

export type SourceEditorProps = {
  value: string;
  language: SourceLanguage;
  readOnly: boolean;
  documentKey?: string | null;
  addExternalChangesToHistory?: boolean;
  onChange: (value: string) => void;
  onBlur: () => void;
  initialScrollTop?: number;
  onScroll?: (scrollTop: number) => void;
  onAttachFiles?: (files: File[]) => Promise<string>;
  onAttachmentError?: () => void;
};

function languageExtension(language: SourceLanguage): Extension {
  if (language === "markdown") return markdown();
  if (language === "html") return html();
  return [];
}

export function SourceEditor({
  value,
  language,
  readOnly,
  documentKey = null,
  addExternalChangesToHistory = true,
  onChange,
  onBlur,
  initialScrollTop = 0,
  onScroll,
  onAttachFiles,
  onAttachmentError,
}: SourceEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const attachFilesAtRef = useRef<
    | ((view: EditorView, files: File[], from: number, to?: number) => void)
    | undefined
  >(undefined);
  const viewRef = useRef<EditorView | null>(null);
  const initialValueRef = useRef(value);
  const initialLanguageRef = useRef(language);
  const initialReadOnlyRef = useRef(readOnly);
  const initialScrollTopRef = useRef(initialScrollTop);
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const onScrollRef = useRef(onScroll);
  const onAttachFilesRef = useRef(onAttachFiles);
  const onAttachmentErrorRef = useRef(onAttachmentError);
  const applyingExternalRef = useRef(false);
  const documentKeyRef = useRef(documentKey);
  const languageCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());

  onChangeRef.current = onChange;
  onBlurRef.current = onBlur;
  onScrollRef.current = onScroll;
  onAttachFilesRef.current = onAttachFiles;
  onAttachmentErrorRef.current = onAttachmentError;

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
        lineNumbers(),
        highlightActiveLine(),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        languageCompartmentRef.current.of(
          languageExtension(initialLanguageRef.current),
        ),
        readOnlyCompartmentRef.current.of([
          EditorState.readOnly.of(initialReadOnlyRef.current),
          EditorView.editable.of(!initialReadOnlyRef.current),
        ]),
        EditorView.contentAttributes.of({
          "aria-label": "ソースエディター",
          spellcheck: "true",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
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
    view.scrollDOM.scrollTop = initialScrollTopRef.current;
    const handleScroll = () => {
      onScrollRef.current?.(view.scrollDOM.scrollTop);
    };
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });
    viewRef.current = view;
    return () => {
      active = false;
      pendingAttachments.clear();
      attachFilesAtRef.current = undefined;
      viewRef.current = null;
      view.scrollDOM.removeEventListener("scroll", handleScroll);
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
      let prefix = 0;
      while (
        prefix < currentValue.length &&
        prefix < value.length &&
        currentValue[prefix] === value[prefix]
      ) {
        prefix += 1;
      }
      let suffix = 0;
      while (
        suffix < currentValue.length - prefix &&
        suffix < value.length - prefix &&
        currentValue[currentValue.length - 1 - suffix] ===
          value[value.length - 1 - suffix]
      ) {
        suffix += 1;
      }
      view.dispatch({
        changes: {
          from: prefix,
          to: currentValue.length - suffix,
          insert: value.slice(prefix, value.length - suffix),
        },
        annotations: addExternalChangesToHistory
          ? undefined
          : Transaction.addToHistory.of(false),
      });
    } finally {
      applyingExternalRef.current = false;
    }
  }, [value, documentKey, addExternalChangesToHistory]);

  return (
    <div className="source-editor-frame">
      {!readOnly && onAttachFiles ? (
        <div className="source-editor-toolbar">
          <button
            onClick={() => attachmentInputRef.current?.click()}
            type="button"
          >
            添付
          </button>
          <input
            aria-label="添付ファイルを選択"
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
        </div>
      ) : null}
      <div className="source-editor" ref={containerRef} />
    </div>
  );
}
