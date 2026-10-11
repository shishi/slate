import { syntaxTree } from "@codemirror/language";
import { type Range, StateEffect } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import type { GrammarState, ThemedToken } from "shiki/core";
import {
  type CodeHighlighter,
  loadCodeHighlighter,
  tokenizeCodeLine,
  tokenStyle,
} from "./code-highlighter";
import {
  type CodeGrammar,
  codeLanguageForName,
  type SourceLanguage,
} from "./source-language";

const refresh = StateEffect.define<null>();
type CodeLine = { from: number; text: string };
type Block = { key: string; grammar: CodeGrammar; lines: CodeLine[] };
type CachedLine = {
  text: string;
  before?: GrammarState;
  tokens: ThemedToken[];
  state?: GrammarState;
};

function blocks(view: EditorView, language: SourceLanguage): Block[] {
  const { state, viewport } = view;
  if (language === "plain") return [];
  if (language !== "markdown") {
    const definition = codeLanguageForName(language);
    if (!definition) return [];
    const lines: CodeLine[] = [];
    const last = state.doc.lineAt(viewport.to).number;
    for (let number = 1; number <= last; number++) {
      const line = state.doc.line(number);
      lines.push({ from: line.from, text: line.text });
    }
    return [{ key: language, grammar: definition.grammar, lines }];
  }
  const result: Block[] = [];
  syntaxTree(state).iterate({
    to: viewport.to,
    enter(node) {
      if (node.name !== "FencedCode") return;
      if (node.to < viewport.from) return false;
      const info = node.node.getChild("CodeInfo");
      const definition =
        info && codeLanguageForName(state.sliceDoc(info.from, info.to));
      if (!definition) return false;
      const textNodes = node.node.getChildren("CodeText");
      const first = textNodes[0];
      const last = textNodes.at(-1);
      if (!first || !last) return false;
      const openingLine = state.doc.lineAt(node.from);
      const firstLine = state.doc.lineAt(first.from);
      const withoutContainerMarkers = (prefix: string) =>
        prefix.replace(
          /^(?:[ \t]*>[ \t]?|[ \t]*(?:[-+*]|\d+[.)])[ \t]+)+/u,
          "",
        );
      const openingPrefix = withoutContainerMarkers(
        state.sliceDoc(openingLine.from, node.from),
      );
      const containerPrefix = withoutContainerMarkers(
        state.sliceDoc(firstLine.from, first.from),
      );
      const indent = Math.max(
        0,
        Math.min(3, openingPrefix.length - containerPrefix.length),
      );
      const lines: CodeLine[] = [];
      const lastLine = state.doc.lineAt(Math.min(last.to, viewport.to)).number;
      let index = 0;
      for (
        let number = state.doc.lineAt(first.from).number;
        number <= lastLine;
        number++
      ) {
        const line = state.doc.line(number);
        while ((textNodes[index]?.to ?? Infinity) <= line.from) index++;
        const text = textNodes[index];
        let from = text ? Math.max(line.from, text.from) : line.to;
        const to = text ? Math.min(line.to, text.to) : line.to;
        let removed = 0;
        while (
          removed < indent &&
          from < to &&
          state.sliceDoc(from, from + 1) === " "
        ) {
          from++;
          removed++;
        }
        lines.push({
          from: Math.min(from, line.to),
          text: from <= to ? state.sliceDoc(from, to) : "",
        });
      }
      result.push({
        key: `${node.from}:${definition.grammar}`,
        grammar: definition.grammar,
        lines,
      });
      return false;
    },
  });
  return result;
}

export function codeHighlighting(language: SourceLanguage) {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet = Decoration.none;
        cache = new Map<string, CachedLine[]>();
        ready = new Map<CodeGrammar, CodeHighlighter>();
        pending = new Set<CodeGrammar>();
        destroyed = false;

        constructor(readonly view: EditorView) {
          this.rebuild();
        }

        update(update: ViewUpdate) {
          if (
            update.docChanged ||
            update.viewportChanged ||
            syntaxTree(update.startState) !== syntaxTree(update.state) ||
            update.transactions.some((transaction) =>
              transaction.effects.some((effect) => effect.is(refresh)),
            )
          )
            this.rebuild();
        }

        rebuild() {
          const marks: Range<Decoration>[] = [];
          const nextCache = new Map<string, CachedLine[]>();
          for (const block of blocks(this.view, language)) {
            const highlighter = this.ready.get(block.grammar);
            if (!highlighter) {
              if (!this.pending.has(block.grammar)) {
                this.pending.add(block.grammar);
                const loading = loadCodeHighlighter(block.grammar);
                void loading
                  ?.then((instance) => {
                    if (this.destroyed) return;
                    this.ready.set(block.grammar, instance);
                    this.view.dispatch({ effects: refresh.of(null) });
                  })
                  .catch(() => {
                    // Retain readable source if a local asset cannot be loaded.
                    this.pending.delete(block.grammar);
                  });
              }
              continue;
            }
            const previous = this.cache.get(block.key) ?? [];
            const current: CachedLine[] = [];
            const wholeLines = highlighter.wholeBlock
              ? highlighter.codeToTokensBase(
                  block.lines.map((line) => line.text).join("\n"),
                  { lang: block.grammar },
                )
              : null;
            let offset = 0;
            let before: GrammarState | undefined;
            for (const [index, line] of block.lines.entries()) {
              const cached = previous[index];
              const parsed = wholeLines
                ? {
                    text: line.text,
                    tokens: (wholeLines[index] ?? []).map((token) => ({
                      ...token,
                      offset: token.offset - offset,
                    })),
                    state: undefined,
                  }
                : cached?.text === line.text && cached.before === before
                  ? cached
                  : {
                      text: line.text,
                      before,
                      ...tokenizeCodeLine(
                        highlighter,
                        line.text,
                        block.grammar,
                        before,
                      ),
                    };
              offset += line.text.length + 1;
              current.push(parsed);
              before = parsed.state;
              if (line.from + line.text.length < this.view.viewport.from)
                continue;
              for (const token of parsed.tokens) {
                if (!token.content.length) continue;
                const style = tokenStyle(token);
                marks.push(
                  Decoration.mark({
                    class: "slate-code-token",
                    attributes: {
                      style: `color:${style.color};font-style:${style.fontStyle ?? "normal"};font-weight:${style.fontWeight ?? "normal"};text-decoration:${style.textDecoration ?? "none"}`,
                    },
                  }).range(
                    line.from + token.offset,
                    line.from + token.offset + token.content.length,
                  ),
                );
              }
            }
            nextCache.set(block.key, current);
          }
          this.cache = nextCache;
          this.decorations = Decoration.set(marks, true);
        }

        destroy() {
          this.destroyed = true;
        }
      },
      { decorations: (plugin) => plugin.decorations },
    ),
    EditorView.baseTheme({
      // Native parsers still supply completion and syntax information. Their
      // inner spans inherit the shared code palette instead of overriding it.
      ".slate-code-token span": {
        color: "inherit",
        fontStyle: "inherit",
        fontWeight: "inherit",
        textDecoration: "inherit",
      },
    }),
  ];
}
