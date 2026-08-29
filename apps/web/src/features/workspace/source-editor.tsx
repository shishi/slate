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
}: SourceEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const initialValueRef = useRef(value);
  const initialLanguageRef = useRef(language);
  const initialReadOnlyRef = useRef(readOnly);
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const applyingExternalRef = useRef(false);
  const documentKeyRef = useRef(documentKey);
  const languageCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());

  onChangeRef.current = onChange;
  onBlurRef.current = onBlur;

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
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
          if (update.docChanged && !applyingExternalRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
        EditorView.domEventHandlers({
          blur: () => {
            onBlurRef.current();
            return false;
          },
        }),
      ],
    });
    const view = new EditorView({ state, parent });
    viewRef.current = view;
    return () => {
      viewRef.current = null;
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

  return <div className="source-editor" ref={containerRef} />;
}
