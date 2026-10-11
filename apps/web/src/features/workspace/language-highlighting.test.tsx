// @vitest-environment jsdom

import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, render, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import "../../test/setup";
import { MarkdownPreview } from "../preview/markdown-preview";
import { codeTheme, loadCodeHighlighter } from "./code-highlighter";
import { SourceEditor } from "./source-editor";
import { sourceLanguageForPath } from "./source-language";

// Both language tables accepted by the user, including dialects and aliases.
const examples = [
  ["Gemfile", "rb", 'source "https://example.test"', "source"],
  ["sample.js", "js", 'const value = "hello";', "const"],
  ["sample.ts", "ts", 'const value: string = "hello";', "const"],
  ["sample.jsx", "jsx", "const value = <main />;", "const"],
  ["sample.tsx", "tsx", "const value: JSX.Element = <main />;", "const"],
  ["sample.html", "html", '<main title="hello">world</main>', "main"],
  ["sample.css", "css", ".hello { color: red; }", "color"],
  ["sample.md", "md", "# Heading\n**bold**", "Heading"],
  ["sample.bash", "bash", 'echo "hello"', "echo"],
  ["sample.sh", "sh", 'echo "hello"', "echo"],
  ["sample.zsh", "zsh", 'echo "hello"', "echo"],
  ["sample.ps1", "pwsh", 'Write-Host "hello"', "Write-Host"],
  ["sample.nu", "nu", 'let value = "hello"', "let"],
  ["sample.py", "py", 'def hello():\n    return "world"', "def"],
  ["sample.sql", "sql", "SELECT name FROM users;", "SELECT"],
  ["sample.pgsql", "postgresql", "SELECT name::text FROM users;", "SELECT"],
  ["sample.mysql", "mysql", "SELECT `name` FROM users;", "SELECT"],
  ["sample.sqlite", "sqlite", "SELECT name FROM users LIMIT 1;", "SELECT"],
  ["sample.json", "json", '{"hello": true}', "true"],
  ["sample.jsonc", "jsonc", '// comment\n{"hello": true}', "comment"],
  ["sample.yml", "yml", "hello: true", "true"],
  ["sample.toml", "toml", "[hello]\nenabled = true", "true"],
  ["sample.ini", "ini", "[hello]\nenabled = true", "hello"],
  ["sample.nix", "nix", "{ pkgs }: { enabled = true; }", "true"],
  ["Dockerfile", "dockerfile", "FROM alpine\nRUN echo hello", "FROM"],
  ["sample.diff", "diff", "-removed\n+added", "added"],
  ["sample.patch", "patch", "-removed\n+added", "added"],
  ["sample.xml", "xml", '<hello enabled="true" />', "hello"],
  ["sample.svg", "svg", '<svg xmlns="http://www.w3.org/2000/svg" />', "svg"],
  ["sample.http", "http", "GET /hello HTTP/1.1\nHost: example.test", "GET"],
  ["sample.go", "go", 'package main\nfunc main() { println("hello") }', "func"],
  ["sample.rs", "rs", 'fn main() { println!("hello"); }', "fn"],
  ["sample.html.erb", "erb", '<main><%= "hello" %></main>', "hello"],
  ["sample.c", "c", "int main(void) { return 0; }", "return"],
  ["sample.cpp", "cpp", "int main() { return 0; }", "return"],
  ["sample.cs", "csharp", 'class Hello { string name = "world"; }', "class"],
  ["sample.graphql", "gql", "query Hello { user(id: 1) { name } }", "query"],
  [
    "sample.proto",
    "proto",
    'syntax = "proto3";\nmessage Hello { string name = 1; }',
    "message",
  ],
  ["sample.hcl", "hcl", 'service "hello" { enabled = true }', "true"],
  ["sample.tf", "terraform", 'resource "null_resource" "hello" {}', "resource"],
  ["Makefile", "make", 'all:\n\techo "hello"', "all"],
  [
    "nginx.conf",
    "nginx",
    "server { listen 80; server_name example.test; }",
    "listen",
  ],
  ["sample.scss", "scss", "$color: red;\n.hello { color: $color; }", "$color"],
  ["sample.sass", "sass", "$color: red\n.hello\n  color: $color", "$color"],
  [
    "sample.vue",
    "vue",
    '<template><p>{{ name }}</p></template>\n<script setup>const name = "hello";</script>',
    "const",
  ],
  [
    "sample.svelte",
    "svelte",
    '<script>let name = "hello";</script>\n<p>{name}</p>',
    "let",
  ],
  ["sample.java", "java", 'class Hello { String name = "world"; }', "class"],
  ["sample.kt", "kotlin", 'val name: String = "hello"', "val"],
  ["sample.swift", "swift", 'let name = "hello"', "let"],
  ["sample.php", "php", '<?php echo "hello"; ?>', "echo"],
  ["sample.lua", "lua", 'local name = "hello"', "local"],
  ["sample.vim", "vim", 'let g:name = "hello"', "let"],
  ["sample.el", "elisp", '(defun hello () "world")', "defun"],
  ["sample.bat", "bat", "@echo off\nset name=hello", "echo"],
  ["sample.fish", "fish", 'set name "hello"', "set"],
] as const;

test.each([
  [
    "postgresql",
    "SELECT $body$SELECT\nFROM$body$, $$hello$$;",
    "FROM",
    "#A6E3A1",
  ],
  ["mysql", "SELECT @user, `name`; # comment", "# comment", "#9399B2"],
  ["sqlite", "PRAGMA foreign_keys = ON;", "PRAGMA", "#CBA6F7"],
])("highlights %s-specific syntax", async (language, source, word, color) => {
  const instance = await loadCodeHighlighter(language);
  if (!instance) throw new Error("PostgreSQL highlighter is missing");
  const { codeLanguageForName } = await import("./source-language");
  const grammar = codeLanguageForName(language)?.grammar;
  if (!grammar) throw new Error("PostgreSQL grammar is missing");
  const tokens = instance.codeToTokensBase(source, {
    lang: grammar,
    theme: codeTheme,
  });
  expect(
    tokens.flat().find((token) => token.content.includes(word))?.color,
  ).toBe(color);
});

test.each([
  ["javascript", '// comment\nconst value = "hello";', "comment"],
  ["javascript", '// comment\nconst value = "hello";', "value"],
  ["postgresql", "SELECT $body$SELECT\nFROM$body$, $$hello$$;", "FROM"],
  ["ruby", 'message = <<EOF\nhello\nEOF\nputs "done"', "puts"],
])(
  "matches actual text colors in an indented %s fence",
  async (language, code, word) => {
    const source = `  \`\`\`${language}\n${code
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n  \`\`\``;
    const { container } = render(
      <>
        <SourceEditor
          language="markdown"
          value={source}
          readOnly={false}
          onChange={vi.fn()}
          onBlur={vi.fn()}
        />
        <SourceEditor
          language={sourceLanguageForPath(
            `sample.${language === "javascript" ? "js" : language === "postgresql" ? "pgsql" : "rb"}`,
          )}
          value={code}
          readOnly={false}
          onChange={vi.fn()}
          onBlur={vi.fn()}
        />
        <MarkdownPreview path="note.md" source={source} />
      </>,
    );
    await waitFor(() =>
      expect(container.querySelector("pre .slate-code-token")).not.toBeNull(),
    );
    const colors = (root: Element) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const found: string[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent?.includes(word) && node.parentElement)
          found.push(getComputedStyle(node.parentElement).color);
      }
      return found;
    };
    const preview = container.querySelector("pre");
    if (!preview) throw new Error("Preview is missing");
    await waitFor(() => {
      for (const editor of container.querySelectorAll(".cm-content"))
        expect(colors(editor)).toEqual(colors(preview));
    });
  },
);

test.each(examples)(
  "highlights %s and its %s fence in editor and preview",
  async (path, alias, code, word) => {
    const language = sourceLanguageForPath(path);
    expect(language).not.toBe("plain");
    const source = `\`\`\`\`${alias}\n${code}\n\`\`\`\``;
    const props = { onChange: vi.fn(), onBlur: vi.fn(), readOnly: false };
    const { container } = render(
      <>
        <SourceEditor {...props} language={language} value={code} />
        <SourceEditor {...props} language="markdown" value={source} />
        <MarkdownPreview path="note.md" source={source} />
      </>,
    );
    const editors = container.querySelectorAll(".cm-content");
    // Ordinary Markdown keeps its existing structural highlighting. Its code
    // example, like every other fence, uses the shared code palette.
    const codeEditors =
      language === "markdown" ? [...editors].slice(1) : [...editors];
    await waitFor(() => {
      for (const root of [...codeEditors, container.querySelector("pre")]) {
        const tokens = [
          ...(root?.querySelectorAll<HTMLElement>(".slate-code-token") ?? []),
        ];
        expect(
          tokens.some(
            (token) => token.textContent?.includes(word) && token.style.color,
          ),
        ).toBe(true);
        expect(
          new Set(tokens.map((token) => token.style.color)).size,
        ).toBeGreaterThan(1);
      }
    });
    const preview = container.querySelector("pre code");
    expect(preview?.textContent).toBe(`${code}\n`);
    const previewColors = [
      ...(preview?.querySelectorAll<HTMLElement>(".slate-code-token") ?? []),
    ]
      .filter((token) => token.textContent?.includes(word))
      .map((token) => token.style.color);
    for (const editor of codeEditors) {
      const tokens = [
        ...editor.querySelectorAll<HTMLElement>(".slate-code-token"),
      ].filter((token) => token.textContent?.includes(word));
      expect(
        tokens.some((token) => previewColors.includes(token.style.color)),
      ).toBe(true);
    }
  },
);

test("keeps unknown fences literal and handles quoted fences, editing and Undo", async () => {
  const initial =
    '> ```rb\n> puts "<script>hello</script>"\n> ```\n\n```unknown-language\n<b>literal</b>\n```';
  const { container } = render(
    <>
      <SourceEditor
        language="markdown"
        value={initial}
        readOnly={false}
        onChange={vi.fn()}
        onBlur={vi.fn()}
      />
      <MarkdownPreview path="note.md" source={initial} />
    </>,
  );
  await waitFor(() =>
    expect(
      container.querySelector(".cm-content .slate-code-token"),
    ).not.toBeNull(),
  );
  expect(container.querySelector("pre script")).toBeNull();
  expect(container.querySelectorAll("pre")[1]?.textContent).toBe(
    "<b>literal</b>\n",
  );
  expect(
    container.querySelectorAll("pre")[1]?.querySelector(".slate-code-token"),
  ).toBeNull();
  const content = container.querySelector<HTMLElement>(".cm-content");
  if (!content) throw new Error("Editor content is missing");
  const view = EditorView.findFromDOM(content);
  if (!view) throw new Error("Editor view is missing");
  const offset = initial.indexOf("hello");
  act(() =>
    view.dispatch({
      changes: { from: offset, to: offset + 5, insert: "world" },
    }),
  );
  await waitFor(() =>
    expect(
      [...container.querySelectorAll(".cm-content .slate-code-token")].some(
        (token) => token.textContent?.includes("world"),
      ),
    ).toBe(true),
  );
  act(() => {
    expect(undo(view)).toBe(true);
  });
  expect(view.state.doc.toString()).toBe(initial);
});

test("preserves YAML scalar indentation in a quoted list fence", async () => {
  const source =
    "- > ```yaml\n  > text: |\n  >   hello: true\n  > enabled: true\n  > ```";
  const { container } = render(
    <>
      <SourceEditor
        language="markdown"
        value={source}
        readOnly={false}
        onChange={vi.fn()}
        onBlur={vi.fn()}
      />
      <MarkdownPreview path="note.md" source={source} />
    </>,
  );
  await waitFor(() => {
    for (const root of container.querySelectorAll(".cm-content, pre")) {
      const scalar = [
        ...root.querySelectorAll<HTMLElement>(".slate-code-token"),
      ].find((token) => token.textContent?.trim() === "hello: true");
      expect(scalar?.style.color).toBe("rgb(166, 227, 161)");
    }
  });
});
