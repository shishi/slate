import type { GrammarState, HighlighterCore, ThemedToken } from "shiki/core";
import { type CodeGrammar, codeLanguageForName } from "./source-language";

const loaders = {
  markdown: () => import("shiki/langs/markdown.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  nushell: () => import("shiki/langs/nushell.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  nix: () => import("shiki/langs/nix.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  http: () => import("shiki/langs/http.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  erb: () => import("shiki/langs/erb.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  hcl: () => import("shiki/langs/hcl.mjs"),
  terraform: () => import("shiki/langs/terraform.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  nginx: () => import("shiki/langs/nginx.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  sass: () => import("shiki/langs/sass.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  viml: () => import("shiki/langs/viml.mjs"),
  elisp: () => import("shiki/langs/elisp.mjs"),
  bat: () => import("shiki/langs/bat.mjs"),
  fish: () => import("shiki/langs/fish.mjs"),
} satisfies Record<
  Exclude<CodeGrammar, SqlGrammar>,
  () => Promise<{ default: unknown }>
>;

type SqlGrammar = "sql" | "postgresql" | "mysql" | "sqlite";
export type CodeHighlighter = {
  wholeBlock?: boolean;
  codeToTokensBase: (
    source: string,
    options: { lang?: string; theme?: string; grammarState?: GrammarState },
  ) => ThemedToken[][];
  getLastGrammarState: (tokens: ThemedToken[][]) => GrammarState | undefined;
};
function isSqlGrammar(grammar: CodeGrammar): grammar is SqlGrammar {
  return ["sql", "postgresql", "mysql", "sqlite"].includes(grammar);
}

async function loadSqlHighlighter(
  grammar: SqlGrammar,
): Promise<CodeHighlighter> {
  const [
    { StandardSQL, PostgreSQL, MySQL, SQLite },
    { highlightTree, tagHighlighter, tags },
  ] = await Promise.all([
    import("@codemirror/lang-sql"),
    import("@lezer/highlight"),
  ]);
  const dialect = {
    sql: StandardSQL,
    postgresql: PostgreSQL,
    mysql: MySQL,
    sqlite: SQLite,
  }[grammar];
  const colors = tagHighlighter([
    { tag: tags.keyword, class: "#CBA6F7" },
    { tag: tags.string, class: "#A6E3A1" },
    { tag: tags.number, class: "#FAB387" },
    { tag: tags.bool, class: "#FAB387" },
    { tag: tags.null, class: "#FAB387" },
    { tag: tags.typeName, class: "#F9E2AF" },
    { tag: tags.comment, class: "#9399B2" },
    { tag: tags.operator, class: "#94E2D5" },
    { tag: tags.name, class: "#CDD6F4" },
  ]);
  return {
    wholeBlock: true,
    getLastGrammarState: () => undefined,
    codeToTokensBase(source) {
      const lines: ThemedToken[][] = [[]];
      let cursor = 0;
      const append = (to: number, color: string) => {
        while (cursor < to) {
          const newline = source.indexOf("\n", cursor);
          const end = newline < 0 ? to : Math.min(newline, to);
          if (end > cursor)
            lines[lines.length - 1]?.push({
              content: source.slice(cursor, end),
              offset: cursor,
              color,
              fontStyle: 0,
            });
          cursor = end;
          if (cursor < to && source[cursor] === "\n") {
            lines.push([]);
            cursor++;
          }
        }
      };
      highlightTree(
        dialect.language.parser.parse(source),
        colors,
        (from, to, color) => {
          append(from, "#CDD6F4");
          append(to, color);
        },
      );
      append(source.length, "#CDD6F4");
      return lines;
    },
  };
}

let highlighter: Promise<HighlighterCore> | undefined;
const loaded = new Map<CodeGrammar, Promise<CodeHighlighter>>();
export const codeTheme = "catppuccin-mocha";

export function loadCodeHighlighter(
  name: string,
): Promise<CodeHighlighter> | null {
  const language = codeLanguageForName(name);
  if (!language) return null;
  const grammar = language.grammar;
  let result = loaded.get(grammar);
  if (!result && isSqlGrammar(grammar)) {
    result = loadSqlHighlighter(grammar).catch((error) => {
      loaded.delete(grammar);
      throw error;
    });
    loaded.set(grammar, result);
    return result;
  }
  if (!result && !isSqlGrammar(grammar)) {
    highlighter ??= Promise.all([
      import("shiki/core"),
      import("shiki/engine/oniguruma"),
      import("shiki/themes/catppuccin-mocha.mjs"),
    ])
      .then(
        ([
          { createHighlighterCore },
          { createOnigurumaEngine },
          { default: theme },
        ]) =>
          createHighlighterCore({
            themes: [
              {
                ...theme,
                tokenColors: theme.tokenColors?.map((rule) => ({
                  ...rule,
                  settings: {
                    ...rule.settings,
                    foreground:
                      rule.settings.foreground?.toLowerCase() === "#6c7086"
                        ? "#9399b2"
                        : rule.settings.foreground,
                  },
                })),
              },
            ],
            langs: [],
            engine: createOnigurumaEngine(import("shiki/wasm")),
          }),
      )
      .catch((error) => {
        highlighter = undefined;
        throw error;
      });
    result = Promise.all([highlighter, loaders[grammar]()])
      .then(async ([instance, { default: definition }]) => {
        await instance.loadLanguage(definition);
        return instance;
      })
      .catch((error) => {
        loaded.delete(grammar);
        throw error;
      });
    loaded.set(grammar, result);
  }
  return result ?? null;
}

export function tokenStyle(token: ThemedToken) {
  return {
    color: token.color,
    fontStyle: (token.fontStyle ?? 0) & 1 ? "italic" : undefined,
    fontWeight: (token.fontStyle ?? 0) & 2 ? "bold" : undefined,
    textDecoration: (token.fontStyle ?? 0) & 4 ? "underline" : undefined,
  };
}

// Keep the previous line's grammar state so multiline strings and embedded
// languages have the same tokens in the editor and the preview.
export function tokenizeCodeLine(
  highlighter: CodeHighlighter,
  line: string,
  grammar: CodeGrammar,
  state?: GrammarState,
) {
  const lines = highlighter.codeToTokensBase(line, {
    lang: grammar,
    theme: codeTheme,
    grammarState: state,
  });
  return {
    tokens: lines[0] ?? [],
    state: highlighter.getLastGrammarState(lines),
  };
}
