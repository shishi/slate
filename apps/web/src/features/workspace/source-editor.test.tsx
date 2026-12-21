// @vitest-environment jsdom

import { currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { insertNewlineAndIndent, redo, undo } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useLayoutEffect, useRef, useState } from "react";
import { expect, test, vi } from "vitest";
import "../../test/setup";
import type { WorkspaceCommand } from "./command-switcher";
import { SourceEditor } from "./source-editor";

test("preserves typing and caret when input arrives before a previous value effect", () => {
  function Editor() {
    const [value, setValue] = useState("offli");
    const inserted = useRef(false);
    useLayoutEffect(() => {
      if (value !== "offlin" || inserted.current) return;
      inserted.current = true;
      const view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("CodeMirror EditorView was not created");
      view.dispatch({
        changes: { from: view.state.doc.length, insert: "e" },
        selection: { anchor: view.state.doc.length + 1 },
        userEvent: "input.type",
      });
    }, [value]);
    return (
      <SourceEditor
        value={value}
        language="markdown"
        readOnly={false}
        onChange={setValue}
        onBlur={() => {}}
      />
    );
  }
  render(<Editor />);
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  act(() =>
    view.dispatch({
      changes: { from: view.state.doc.length, insert: "n" },
      selection: { anchor: view.state.doc.length + 1 },
      userEvent: "input.type",
    }),
  );
  expect(view.state.doc.toString()).toBe("offline");
  expect(view.state.selection.main.head).toBe("offline".length);
  act(() => view.dispatch(view.state.replaceSelection("-a")));
  expect(view.state.doc.toString()).toBe("offline-a");
  expect(view.state.selection.main.head).toBe("offline-a".length);
});

test("registers editor commands for the editable context and clears them on unmount", () => {
  const onCommandsChange = vi.fn<(commands: WorkspaceCommand[]) => void>();
  const props = {
    value: "text",
    onChange: vi.fn(),
    onBlur: vi.fn(),
    onCommandsChange,
    onAttachFiles: vi.fn().mockResolvedValue("attachment"),
  };
  const { rerender, unmount } = render(
    <SourceEditor {...props} language="markdown" readOnly={false} />,
  );
  const ids = () => onCommandsChange.mock.lastCall?.[0].map(({ id }) => id);
  expect(ids()).toEqual(
    expect.arrayContaining([
      "editor:bold",
      "editor:italic",
      "editor:heading-1",
      "editor:heading-2",
      "editor:heading-3",
      "editor:heading-4",
      "editor:heading-5",
      "editor:heading-6",
      "editor:blockquote",
      "editor:bullet-list",
      "editor:ordered-list",
      "editor:task-list",
      "editor:strikethrough",
      "editor:highlight",
      "editor:inline-code",
      "editor:inline-math",
      "editor:callout",
      "editor:footnote",
      "editor:code-block",
      "editor:math-block",
      "editor:mermaid",
      "editor:insert-table",
      "editor:format-table",
      "editor:table-row-before",
      "editor:table-row-after",
      "editor:table-row-delete",
      "editor:table-row-up",
      "editor:table-row-down",
      "editor:table-column-before",
      "editor:table-column-after",
      "editor:table-column-delete",
      "editor:table-column-left",
      "editor:table-column-right",
      "editor:table-align-left",
      "editor:table-align-center",
      "editor:table-align-right",
      "editor:insert-link",
      "editor:paste-title-link",
      "editor:paste-link-card",
      "editor:undo",
      "editor:redo",
      "editor:attach-files",
    ]),
  );
  expect(ids()).toHaveLength(42);
  const registrations = onCommandsChange.mock.calls.length;
  rerender(
    <SourceEditor
      {...props}
      value="changed"
      language="markdown"
      readOnly={false}
    />,
  );
  expect(onCommandsChange).toHaveBeenCalledTimes(registrations);
  rerender(<SourceEditor {...props} language="html" readOnly={false} />);
  expect(ids()).toEqual(["editor:undo", "editor:redo", "editor:attach-files"]);
  rerender(
    <SourceEditor
      {...props}
      onAttachFiles={undefined}
      language="html"
      readOnly={false}
    />,
  );
  expect(ids()).toEqual(["editor:undo", "editor:redo"]);
  rerender(<SourceEditor {...props} language="markdown" readOnly />);
  expect(ids()).toEqual([]);
  rerender(<SourceEditor {...props} language="markdown" readOnly={false} />);
  expect(ids()).toHaveLength(42);
  unmount();
  expect(ids()).toEqual([]);
});

test("runs palette formatting, history, dialogs and attachment selection after focus leaves the editor", () => {
  let commands: WorkspaceCommand[] = [];
  render(
    <SourceEditor
      value="text"
      language="markdown"
      readOnly={false}
      onChange={vi.fn()}
      onBlur={vi.fn()}
      onAttachFiles={vi.fn()}
      onCommandsChange={(next) => {
        commands = next;
      }}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  const run = (id: string) =>
    act(() => commands.find((command) => command.id === `editor:${id}`)?.run());
  view.dispatch({ selection: { anchor: 0, head: 4 } });
  screen.getByRole("button", { name: "添付" }).focus();
  run("bold");
  expect(view.state.doc.toString()).toBe("**text**");
  run("undo");
  expect(view.state.doc.toString()).toBe("text");
  run("redo");
  expect(view.state.doc.toString()).toBe("**text**");
  run("insert-link");
  expect(screen.getByRole("dialog", { name: "リンクを挿入" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
  run("insert-table");
  expect(screen.getByRole("dialog", { name: "表を挿入" })).toBeVisible();
  const click = vi.spyOn(screen.getByLabelText("添付ファイルを選択"), "click");
  run("attach-files");
  expect(click).toHaveBeenCalledOnce();
});

test.each(["title", "card"] as const)(
  "pastes a %s link from the palette without overwriting edits during clipboard or metadata reads",
  async (kind) => {
    let commands: WorkspaceCommand[] = [];
    let resolveClipboard!: (text: string) => void;
    let resolveMetadata!: (metadata: { title: string }) => void;
    const readText = vi.fn().mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveClipboard = resolve;
        }),
    );
    const metadata = vi.fn().mockImplementation(
      () =>
        new Promise<{ title: string }>((resolve) => {
          resolveMetadata = resolve;
        }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText },
    });
    render(
      <SourceEditor
        value="text"
        language="markdown"
        readOnly={false}
        onChange={vi.fn()}
        onBlur={vi.fn()}
        onReadLinkMetadata={metadata}
        onCommandsChange={(next) => {
          commands = next;
        }}
      />,
    );
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    const run = () =>
      act(() =>
        commands
          .find(
            ({ id }) =>
              id ===
              `editor:paste-${kind === "title" ? "title-link" : "link-card"}`,
          )
          ?.run(),
      );
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    screen.getByRole("button", { name: "太字" }).focus();
    run();
    expect(readText).toHaveBeenCalledOnce();
    await act(async () => resolveClipboard("https://example.com/"));
    expect(view.state.doc.toString()).toBe("https://example.com/");
    await act(async () => resolveMetadata({ title: "Example" }));
    expect(view.state.doc.toString()).toContain(
      kind === "title"
        ? "[Example](https://example.com/)"
        : 'class="slate-link-card"',
    );
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    run();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "clipboard edit" },
    });
    await act(async () => resolveClipboard("https://example.com/"));
    expect(view.state.doc.toString()).toBe("clipboard edit");
    expect(metadata).toHaveBeenCalledOnce();
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    run();
    await act(async () => resolveClipboard("https://example.com/"));
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "metadata edit" },
    });
    await act(async () => resolveMetadata({ title: "Late title" }));
    expect(view.state.doc.toString()).toBe("metadata edit");
  },
);

function relativeLuminance(color: string): number {
  const channels = color
    .match(/[\d.]+/g)
    ?.slice(0, 3)
    .map(Number);
  if (channels?.length !== 3) {
    throw new Error(`unsupported_css_color:${color}`);
  }
  const [red, green, blue] = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test("completes native HTML tags alongside Markdown-specific completions", async () => {
  render(
    <SourceEditor
      language="html"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value="<di"
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: { anchor: 3 } });
  view.focus();
  expect(startCompletion(view)).toBe(true);
  // About 0.35 s alone; the default 1 s wait expired once while the parallel suite shared a loaded host.
  await waitFor(
    () =>
      expect(
        currentCompletions(view.state).map(({ label }) => label),
      ).toContain("div"),
    { timeout: 5_000 },
  );
});

function contrastRatio(foreground: string, background: string): number {
  const lighter = Math.max(
    relativeLuminance(foreground),
    relativeLuminance(background),
  );
  const darker = Math.min(
    relativeLuminance(foreground),
    relativeLuminance(background),
  );
  return (lighter + 0.05) / (darker + 0.05);
}

test.each([
  ["json", '{"enabled": true}', "Property"],
  ["css", ".card { color: red; }", "Declaration"],
  ["javascript", "const answer = 42;", "VariableDeclaration"],
  ["javascript-jsx", "const view = <main />;", "JSXElement"],
  ["typescript", "const answer: number = 42;", "TypeAnnotation"],
  ["typescript-jsx", "const view: JSX.Element = <main />;", "JSXElement"],
] as const)("loads the %s syntax parser", (language, value, expectedNode) => {
  render(
    <SourceEditor
      language={language}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={value}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");

  expect(syntaxTree(view.state).toString()).toContain(expectedNode);
});

test("reconfigures display settings without replacing the editor or losing Undo", () => {
  const props = {
    language: "markdown" as const,
    value: "initial",
    readOnly: false,
    onChange: vi.fn(),
    onBlur: vi.fn(),
  };
  const rendered = render(<SourceEditor {...props} />);
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({
    changes: { from: 7, insert: " edited" },
    selection: { anchor: 14 },
  });
  const settings = { showLineNumbers: false, lineWrapping: true };
  rendered.rerender(
    <SourceEditor {...props} {...settings} value="initial edited" />,
  );
  expect(EditorView.findFromDOM(editor)).toBe(view);
  expect(document.querySelector(".cm-lineNumbers")).toBeNull();
  expect(view.contentDOM).toHaveClass("cm-lineWrapping");
  expect(view.state.selection.main.anchor).toBe(14);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe("initial");
});

test("renders syntax highlight decorations for parsed source", () => {
  render(
    <SourceEditor
      language="javascript"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value="const answer = 42;"
    />,
  );

  expect(
    document.querySelectorAll(".cm-content span[class]").length,
  ).toBeGreaterThan(0);
});

test("keeps highlighted tokens readable on the dark editor background", () => {
  render(
    <SourceEditor
      language="typescript"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={'// note\nconst answer: number = true ? 42 : "slate";'}
    />,
  );

  const highlightedTokens = document.querySelectorAll<HTMLElement>(
    ".cm-content span[class]",
  );
  expect(highlightedTokens.length).toBeGreaterThan(0);
  for (const token of highlightedTokens) {
    expect(
      contrastRatio(getComputedStyle(token).color, "rgb(17, 19, 21)"),
    ).toBeGreaterThanOrEqual(4.5);
  }
});

test.each([false, true])(
  "maps a canonical replacement without undo history and preserves lines through later edits (headerless: %s)",
  (headerless) => {
    const initial = "---\nupdated_at: old\n---\nbody text";
    const canonical = headerless
      ? "body text"
      : "---\r\ncreated_at: 2026-08-29T00:00:00.000Z\r\nupdated_at: 2026-08-29T01:00:00.000Z\r\n---\r\nbody text";
    const normalized = canonical.replace(/\r\n/g, "\n");
    const props = {
      language: "markdown" as const,
      readOnly: false,
      manageTimestamps: true,
      documentKey: "note-session",
      addExternalChangesToHistory: false,
      onChange: vi.fn(),
      onBlur: vi.fn(),
    };
    const viewResult = render(<SourceEditor {...props} value={initial} />);
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    const bodyOffset = initial.indexOf("body") + 2;
    view.dispatch({ selection: EditorSelection.cursor(bodyOffset) });

    viewResult.rerender(<SourceEditor {...props} value={canonical} />);

    expect(view.state.doc.toString()).toBe(normalized);
    expect(view.state.selection.main.anchor).toBe(
      normalized.indexOf("body") + 2,
    );
    expect(undo(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(normalized);
    act(() =>
      view.dispatch({
        changes: { from: view.state.doc.length, insert: " edited" },
        userEvent: "input.type",
      }),
    );
    expect(view.state.doc.toString()).toMatch(
      /^---\n(?:created_at: [^\n]+\n)?updated_at: [^\n]+\n---\nbody text edited$/,
    );
    if (headerless)
      expect(view.state.doc.toString()).not.toContain("created_at:");
    else
      expect(view.state.doc.toString()).toContain(
        "created_at: 2026-08-29T00:00:00.000Z",
      );
    expect(props.onChange.mock.lastCall?.[3]).toBeUndefined();
    const edited = view.state.doc.toString();
    const expectedLines = view.state.doc.lines;
    act(() => {
      expect(undo(view)).toBe(true);
    });
    expect(view.state.doc.lines).toBe(expectedLines);
    expect(
      view.state.doc
        .toString()
        .replace(/^updated_at: .*$/m, "updated_at: canonical"),
    ).toBe(
      edited
        .replace(/ edited$/, "")
        .replace(/^updated_at: .*$/m, "updated_at: canonical"),
    );
    act(() => {
      expect(redo(view)).toBe(true);
    });
    expect(view.state.doc.lines).toBe(expectedLines);
    expect(
      view.state.doc
        .toString()
        .replace(/^updated_at: .*$/m, "updated_at: canonical"),
    ).toBe(edited.replace(/^updated_at: .*$/m, "updated_at: canonical"));
  },
);

test("applies Markdown toolbar commands as one undoable editor transaction", () => {
  const onChange = vi.fn();
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={onChange}
      readOnly={false}
      value="hello"
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.range(0, 5) });

  fireEvent.click(screen.getByRole("button", { name: "太字" }));

  expect(view.state.doc.toString()).toBe("**hello**");
  expect(
    view.state.sliceDoc(
      view.state.selection.main.from,
      view.state.selection.main.to,
    ),
  ).toBe("hello");
  expect(onChange).toHaveBeenLastCalledWith("**hello**");
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe("hello");
});

test("exposes Markdown helpers and runs formatting shortcuts only for Markdown", () => {
  const result = render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value="text"
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.range(0, 4) });

  fireEvent.keyDown(editor, { ctrlKey: true, key: "b" });
  expect(view.state.doc.toString()).toBe("**text**");
  expect(screen.getByRole("button", { name: "斜体" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Markdown挿入" })).toBeVisible();
  for (const name of [
    "見出し1",
    "見出し6",
    "引用",
    "箇条書き",
    "番号付きリスト",
    "タスクリスト",
    "Callout",
    "脚注",
    "コードブロック",
    "数式ブロック",
    "Mermaid",
  ]) {
    expect(screen.getByRole("option", { name })).toBeInTheDocument();
  }

  result.rerender(
    <SourceEditor
      language="html"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value="<p>text</p>"
    />,
  );
  const htmlEditor = screen.getByRole("textbox", { name: "本文エディター" });
  const htmlView = EditorView.findFromDOM(htmlEditor);
  if (!htmlView) throw new Error("CodeMirror EditorView was not created");
  htmlView.dispatch({ selection: EditorSelection.range(0, 3) });
  fireEvent.keyDown(htmlEditor, { ctrlKey: true, key: "b" });
  expect(htmlView.state.doc.toString()).toBe("<p>text</p>");
  expect(screen.queryByRole("button", { name: "太字" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Markdown挿入" })).toBeNull();
});

test.each([
  ["i", false, "*text*"],
  ["x", true, "~~text~~"],
  ["h", true, "==text=="],
] as const)(
  "runs the %s Markdown formatting shortcut",
  (key, shiftKey, expected) => {
    render(
      <SourceEditor
        language="markdown"
        onBlur={vi.fn()}
        onChange={vi.fn()}
        readOnly={false}
        value="text"
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: EditorSelection.range(0, 4) });

    fireEvent.keyDown(editor, {
      ctrlKey: !shiftKey,
      altKey: shiftKey,
      key,
      shiftKey,
    });

    expect(view.state.doc.toString()).toBe(expected);
  },
);

test("runs a selected Markdown block helper through the editor history", () => {
  const onChange = vi.fn();
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={onChange}
      readOnly={false}
      value=""
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");

  fireEvent.change(screen.getByRole("combobox", { name: "Markdown挿入" }), {
    target: { value: "mermaid" },
  });

  expect(view.state.doc.toString()).toBe(
    "```mermaid\nflowchart TD\n  A --> B\n```",
  );
  expect(onChange).toHaveBeenLastCalledWith(
    "```mermaid\nflowchart TD\n  A --> B\n```",
  );
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe("");
});

test("inserts a Callout with an in-range editable selection", () => {
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");

  fireEvent.change(screen.getByRole("combobox", { name: "Markdown挿入" }), {
    target: { value: "callout" },
  });

  expect(view.state.doc.toString()).toBe("> [!NOTE] 見出し\n> 内容");
  expect(
    view.state.sliceDoc(
      view.state.selection.main.from,
      view.state.selection.main.to,
    ),
  ).toBe("内容");
});

test("inserts a Markdown table with chosen dimensions from its dedicated shortcut", () => {
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");

  fireEvent.keyDown(editor, {
    altKey: true,
    key: "M",
    code: "KeyM",
    shiftKey: true,
  });

  const dialog = screen.getByRole("dialog", { name: "表を挿入" });
  fireEvent.change(
    within(dialog).getByRole("spinbutton", { name: "本文行数" }),
    {
      target: { value: "3" },
    },
  );
  fireEvent.change(within(dialog).getByRole("spinbutton", { name: "列数" }), {
    target: { value: "4" },
  });
  fireEvent.submit(dialog);

  expect(view.state.doc.toString()).toContain("| 列 1 | 列 2 | 列 3 | 列 4 |");
  expect(view.state.doc.lines).toBe(5);
  expect(screen.getByRole("combobox", { name: "表編集" })).toBeVisible();
  for (const name of [
    "表を挿入",
    "表を整形",
    "上に行を追加",
    "下に行を追加",
    "行を削除",
    "行を上へ移動",
    "行を下へ移動",
    "左に列を追加",
    "右に列を追加",
    "列を削除",
    "列を左へ移動",
    "列を右へ移動",
    "左揃え",
    "中央揃え",
    "右揃え",
  ]) {
    expect(screen.getByRole("option", { name })).toBeInTheDocument();
  }
});

test("navigates table cells with Tab and Shift-Tab and creates a row after its last cell", () => {
  const source = "| A | B |\n| --- | --- |\n| first | last |";
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={source}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.cursor(source.indexOf("A")) });
  const selected = () =>
    view.state.sliceDoc(
      view.state.selection.main.from,
      view.state.selection.main.to,
    );

  fireEvent.keyDown(editor, { key: "Tab" });
  expect(selected()).toBe("B");
  fireEvent.keyDown(editor, { key: "Tab" });
  expect(selected()).toBe("first");
  fireEvent.keyDown(editor, { key: "Tab", shiftKey: true });
  expect(selected()).toBe("B");
  expect(view.state.doc.toString()).toBe(source);
  view.dispatch({ selection: EditorSelection.cursor(source.indexOf("last")) });
  fireEvent.keyDown(editor, { key: "Tab" });
  expect(view.state.doc.lines).toBe(4);
  expect(view.state.doc.lineAt(view.state.selection.main.from).number).toBe(4);
  expect(selected()).toBe("");
});

test.each([
  ["input.type", "aaaaa", "aaaaa", "-----"],
  ["input.paste", "aa bbb", "aa bbb", "------"],
  ["delete.backward", "a", "a  ", "---"],
])(
  "automatically aligns table cells after %s and preserves the cursor and Undo",
  (event, value, cell, separator) => {
    const source =
      "| A   | B   | C   | D   | E   |\n| --- | --- | --- | --- | --- |\n| abc | aa  |     |     |     |";
    const onChange = vi.fn();
    render(
      <SourceEditor
        language="markdown"
        onBlur={vi.fn()}
        onChange={onChange}
        readOnly={false}
        value={source}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    const from = source.indexOf("abc");
    view.dispatch({ selection: { anchor: from } });
    view.dispatch({
      changes: { from, to: from + 3, insert: value },
      selection: { anchor: from + value.length },
      userEvent: event,
    });
    const expected = `| A${" ".repeat(separator.length - 1)} | B   | C   | D   | E   |\n| ${separator} | --- | --- | --- | --- |\n| ${cell} | aa  |     |     |     |`;
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.anchor).toBe(
      expected.indexOf(value, expected.lastIndexOf("\n")) + value.length,
    );
    expect(onChange).toHaveBeenLastCalledWith(expected);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(source);
  },
);

test.each(["", "\n"])(
  "aligns a pasted table with suffix %j and leaves the cursor after the paste",
  (suffix) => {
    render(
      <SourceEditor
        language="markdown"
        onBlur={vi.fn()}
        onChange={vi.fn()}
        readOnly={false}
        value=""
      />,
    );
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    const insert = `| A | B |\n| --- | --- |\n| aaaaa | aa |${suffix}`;
    view.dispatch({
      changes: { from: 0, insert },
      selection: { anchor: insert.length },
      userEvent: "input.paste",
    });
    const expected = `| A     | B   |\n| ----- | --- |\n| aaaaa | aa  |${suffix}`;
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.head).toBe(expected.length);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("");
  },
);

test("aligns Japanese table input after composition ends without disrupting composition", async () => {
  const source = "| A   | B   |\n| --- | --- |\n| abc | aa  |";
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={source}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  const from = source.indexOf("abc");
  view.dispatch({ selection: { anchor: from } });
  fireEvent.compositionStart(editor);
  view.dispatch({
    changes: { from, to: from + 3, insert: "っっっっ" },
    selection: { anchor: from + 4 },
    userEvent: "input.type.compose",
  });
  expect(view.state.doc.toString()).toBe(source.replace("abc", "っっっっ"));
  fireEvent.compositionEnd(editor);
  const expected = "| A        | B   |\n| -------- | --- |\n| っっっっ | aa  |";
  await waitFor(() => expect(view.state.doc.toString()).toBe(expected));
  expect(view.state.selection.main.anchor).toBe(
    expected.indexOf("っっっっ") + 4,
  );
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(source);
});

test("aligns a table when EditContext composition ends after enabling editing", async () => {
  const source = "| A   | B   |\n| --- | --- |\n| abc | aa  |";
  const props = {
    language: "markdown" as const,
    onBlur: vi.fn(),
    onChange: vi.fn(),
    value: source,
  };
  const result = render(<SourceEditor {...props} readOnly />);
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  const context = new EventTarget();
  Object.defineProperty(view.contentDOM, "editContext", { value: context });
  result.rerender(<SourceEditor {...props} readOnly={false} />);
  const composition = vi
    .spyOn(view, "compositionStarted", "get")
    .mockReturnValue(true);
  const from = source.indexOf("abc");
  view.dispatch({ selection: { anchor: from } });
  view.dispatch({
    changes: { from, to: from + 3, insert: "っっっっ" },
    selection: { anchor: from + 4 },
    userEvent: "input.type.compose",
  });
  expect(view.state.doc.toString()).toBe(source.replace("abc", "っっっっ"));
  composition.mockReturnValue(false);
  context.dispatchEvent(new Event("compositionend"));
  const expected = "| A        | B   |\n| -------- | --- |\n| っっっっ | aa  |";
  await waitFor(() => expect(view.state.doc.toString()).toBe(expected));
  expect(view.state.selection.main.head).toBe(expected.indexOf("っっっっ") + 4);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(source);
  composition.mockRestore();
});

test("keeps spaces typed between words in an automatically formatted table cell", () => {
  const source = "| A   | B   |\n| --- | --- |\n| abc | aa  |";
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={source}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: { anchor: source.indexOf("abc") + 3 } });
  for (const insert of [" ", "d"]) {
    const from = view.state.selection.main.head;
    view.dispatch({
      changes: { from, insert },
      selection: { anchor: from + 1 },
      userEvent: "input.type",
    });
  }
  expect(view.state.doc.toString()).toBe(
    "| A     | B   |\n| ----- | --- |\n| abc d | aa  |",
  );
});

test.each([
  "plain | text",
  "```md\n| A | B |\n| --- | --- |\n| abc | aa |\n```",
])("leaves non-table input unchanged: %s", (source) => {
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={source}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  const from = source.indexOf("|");
  view.dispatch({
    changes: { from, insert: "aa" },
    selection: { anchor: from + 2 },
    userEvent: "input.type",
  });
  expect(view.state.doc.toString()).toBe(
    `${source.slice(0, from)}aa${source.slice(from)}`,
  );
});

test("adds an undoable table row with Enter and preserves normal Enter outside the table", () => {
  const source = "| A | B |\n| --- | --- |\n| first | last |\n\nparagraph";
  render(
    <SourceEditor
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={source}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.cursor(source.indexOf("first")) });

  fireEvent.keyDown(editor, { key: "Enter" });
  expect(view.state.doc.lines).toBe(6);
  expect(view.state.doc.line(3).text).toMatch(/^\| first\s*\| last\s*\|$/);
  expect(view.state.doc.line(4).text).toMatch(/^\|\s*\|\s*\|$/);
  expect(view.state.doc.lineAt(view.state.selection.main.from).number).toBe(4);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(source);
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(view.state.doc.toString()).toBe(`${source}\n`);
});

test.each([
  ["notes/Target Note.md", "[[/notes/Target Note.md|Alias]]"],
  ["note.md", "[[/note.md|Alias]]"],
  ["note", "[Alias](../note)"],
])(
  "inserts the selected Vault file %s through the dedicated shortcut",
  (path, expected) => {
    render(
      <SourceEditor
        documentPath="folder/current.md"
        language="markdown"
        linkTargets={[path, "folder/note.md", "_assets/manual.pdf"]}
        onBlur={vi.fn()}
        onChange={vi.fn()}
        readOnly={false}
        value="Alias"
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: EditorSelection.range(0, 5) });

    fireEvent.keyDown(editor, {
      altKey: true,
      shiftKey: true,
      key: "K",
      code: "KeyK",
    });

    const dialog = screen.getByRole("dialog", { name: "リンクを挿入" });
    expect(dialog).toBeVisible();
    expect(screen.getByRole("textbox", { name: "リンク表示名" })).toHaveValue(
      "Alias",
    );
    const targetInput = screen.getByRole("combobox", { name: "リンク先" });
    const targetListId = targetInput.getAttribute("list");
    expect(targetListId).toBeTruthy();
    expect(
      document
        .getElementById(targetListId ?? "")
        ?.querySelector(`option[value="${path}"]`),
    ).toBeInTheDocument();
    view.dispatch({ selection: EditorSelection.cursor(0) });
    fireEvent.change(targetInput, {
      target: { value: path },
    });
    fireEvent.submit(dialog);

    expect(view.state.doc.toString()).toBe(expected);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("Alias");
  },
);

test.each([
  ["#pro", "project/設計", "pro"],
  ["#가", "가/one", "가"],
])(
  "completes cached hierarchical tags for %s but ignores a heading marker",
  async (prefix, tag, highlighted) => {
    const readTags = vi.fn(async () => [tag]);
    const source = "# Heading\n\n";
    render(
      <SourceEditor
        documentPath="current.md"
        language="markdown"
        onBlur={vi.fn()}
        onChange={vi.fn()}
        readOnly={false}
        value={source}
        onReadTagCandidates={readTags}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.focus();
    view.dispatch({
      changes: { from: source.length, insert: prefix },
      selection: { anchor: source.length + prefix.length },
      annotations: Transaction.userEvent.of("input.type"),
    });
    const option = await screen.findByRole("option", { name: tag });
    expect(option.querySelector(".cm-completionMatchedText")?.textContent).toBe(
      highlighted,
    );
    fireEvent.mouseDown(option);
    await waitFor(() =>
      expect(view.state.doc.toString()).toBe(`${source}#${tag}`),
    );
    expect(readTags).toHaveBeenCalledOnce();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "# " },
      selection: { anchor: 2 },
      annotations: Transaction.userEvent.of("input.type"),
    });
    await waitFor(() =>
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument(),
    );
    expect(readTags).toHaveBeenCalledOnce();
  },
);

test.each([
  ["οσ/", ["οσ/team", "ος/team"]],
  ["foo", ["FOOZ", "FooBar"]],
] as const)(
  "keeps tag matches in completion order for #%s",
  async (query, expected) => {
    render(
      <SourceEditor
        documentPath="current.md"
        language="markdown"
        onBlur={vi.fn()}
        onChange={vi.fn()}
        onReadTagCandidates={async () => [
          "ος/team",
          "οσ/team",
          "FOOZ",
          "FooBar",
        ]}
        readOnly={false}
        value=""
      />,
    );
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.focus();
    view.dispatch({
      changes: { from: 0, insert: `#${query}` },
      selection: { anchor: query.length + 1 },
      annotations: Transaction.userEvent.of("input.type"),
    });
    await screen.findByRole("option", { name: expected[0] });
    expect(
      screen
        .getAllByRole("option", { name: /team$|FOOZ|FooBar/ })
        .map((option) => option.textContent),
    ).toEqual(expected);
  },
);

test("matches tag completion case when the prefix includes uppercase", async () => {
  const source = "Beginning ";
  render(
    <SourceEditor
      documentPath="current.md"
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      onReadTagCandidates={async () => ["alpha/Design", "alpha/design"]}
      readOnly={false}
      value={source}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.focus();
  const prefix = "#alpha/";
  const cursor = source.length + prefix.length;
  view.dispatch({
    changes: { from: source.length, insert: prefix },
    selection: { anchor: cursor },
    annotations: Transaction.userEvent.of("input.type"),
  });
  expect(
    await screen.findByRole("option", { name: "alpha/design" }),
  ).toBeVisible();
  expect(screen.getByRole("option", { name: "alpha/Design" })).toBeVisible();

  view.dispatch({
    changes: { from: cursor, insert: "D" },
    selection: { anchor: cursor + 1 },
    annotations: Transaction.userEvent.of("input.type"),
  });
  await waitFor(() => {
    expect(screen.getByRole("option", { name: "alpha/Design" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "alpha/design" })).toBeNull();
  });

  view.dispatch({
    changes: { from: cursor, to: cursor + 1 },
    selection: { anchor: cursor },
    annotations: Transaction.userEvent.of("delete.backward"),
  });
  expect(
    await screen.findByRole("option", { name: "alpha/design" }),
  ).toBeVisible();
  expect(screen.getByRole("option", { name: "alpha/Design" })).toBeVisible();
});

test("completes a current unsaved heading after typing [[ and replaces the opener", async () => {
  const source = "# Unsaved heading\n\n";
  render(
    <SourceEditor
      documentPath="notes/current.md"
      language="markdown"
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={source}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({
    changes: { from: source.length, insert: "[[" },
    selection: { anchor: source.length + 2 },
    annotations: Transaction.userEvent.of("input.type"),
  });

  const dialog = await screen.findByRole("dialog", { name: "リンクを挿入" });
  const target = screen.getByRole("combobox", { name: "リンク先" });
  expect(
    document
      .getElementById(target.getAttribute("list") ?? "")
      ?.querySelector('option[value="#unsaved-heading"]'),
  ).toBeInTheDocument();
  fireEvent.change(target, { target: { value: "#unsaved-heading" } });
  fireEvent.submit(dialog);

  expect(view.state.doc.toString()).toBe(`${source}[[#unsaved-heading]]`);
});

test.each([
  ["notes/Target.md", "wiki", "[[/notes/Target.md#overview]]"],
  ["notes/Target.md", "markdown", "[Target](Target.md#overview)"],
  ["notes/A#B.md", "wiki", "[A#B](A%23B.md#overview)"],
] as const)(
  "completes a %s heading through the link shortcut in %s style",
  async (path, style, expected) => {
    const onReadLinkSource = vi.fn().mockResolvedValue("# Overview\n");
    render(
      <SourceEditor
        documentPath="notes/current.md"
        language="markdown"
        linkTargets={[path]}
        onReadLinkSource={onReadLinkSource}
        onBlur={vi.fn()}
        onChange={vi.fn()}
        readOnly={false}
        value=""
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    fireEvent.keyDown(editor, {
      altKey: true,
      shiftKey: true,
      key: "K",
      code: "KeyK",
    });
    const target = screen.getByRole("combobox", { name: "リンク先" });
    fireEvent.change(target, { target: { value: `${path}#` } });
    const targetList = document.getElementById(
      target.getAttribute("list") ?? "",
    );

    await waitFor(() =>
      expect(
        targetList?.querySelector(`option[value="${path}#overview"]`),
      ).toBeInTheDocument(),
    );
    expect(onReadLinkSource).toHaveBeenCalledWith(path);
    fireEvent.change(target, { target: { value: `${path}#overview` } });
    fireEvent.change(screen.getByRole("combobox", { name: "リンク形式" }), {
      target: { value: style },
    });
    fireEvent.submit(screen.getByRole("dialog", { name: "リンクを挿入" }));

    expect(view.state.doc.toString()).toBe(expected);
  },
);

test("opens the link helper from the mobile editing toolbar", () => {
  render(
    <SourceEditor
      language="markdown"
      linkTargets={[]}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "リンクを挿入" }));

  expect(screen.getByRole("dialog", { name: "リンクを挿入" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "リンク形式" })).toHaveValue(
    "wiki",
  );
});

test("inserts the selected standard Markdown link style", () => {
  render(
    <SourceEditor
      language="markdown"
      linkTargets={[]}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  fireEvent.click(screen.getByRole("button", { name: "リンクを挿入" }));
  fireEvent.change(screen.getByRole("combobox", { name: "リンク形式" }), {
    target: { value: "markdown" },
  });
  fireEvent.change(screen.getByRole("combobox", { name: "リンク先" }), {
    target: { value: "_assets/manual.pdf" },
  });

  fireEvent.submit(screen.getByRole("dialog", { name: "リンクを挿入" }));

  expect(view.state.doc.toString()).toBe("[manual.pdf](_assets/manual.pdf)");
});

test("filters link completion to at most 100 live Vault candidates", () => {
  const targets = Array.from(
    { length: 150 },
    (_, index) => `notes/${String(index).padStart(3, "0")}.md`,
  );
  targets[149] = "notes/Needle.md";
  render(
    <SourceEditor
      language="markdown"
      linkTargets={targets}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "リンクを挿入" }));
  const targetInput = screen.getByRole("combobox", { name: "リンク先" });
  const targetList = document.getElementById(
    targetInput.getAttribute("list") ?? "",
  );
  expect(targetList?.querySelectorAll("option")).toHaveLength(100);

  fireEvent.change(targetInput, { target: { value: "needle" } });

  expect(
    targetList?.querySelector('option[value="notes/Needle.md"]'),
  ).toBeInTheDocument();
});

test("matches link completion case when the query includes uppercase", () => {
  render(
    <SourceEditor
      language="markdown"
      linkTargets={["notes/Alpha.md", "notes/alpha.md"]}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "リンクを挿入" }));
  const target = screen.getByRole("combobox", { name: "リンク先" });
  const targetList = document.getElementById(target.getAttribute("list") ?? "");

  for (const [query, expected] of [
    ["alpha", ["notes/Alpha.md", "notes/alpha.md"]],
    ["Alpha", ["notes/Alpha.md"]],
    ["alpha", ["notes/Alpha.md", "notes/alpha.md"]],
  ] as const) {
    fireEvent.change(target, { target: { value: query } });
    expect(
      Array.from(
        targetList?.querySelectorAll("option") ?? [],
        ({ value }) => value,
      ),
    ).toEqual(expected);
  }
});

test("closes the link helper when its pending source position is edited", async () => {
  render(
    <SourceEditor
      language="markdown"
      linkTargets={[]}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  fireEvent.click(screen.getByRole("button", { name: "リンクを挿入" }));
  expect(screen.getByRole("dialog", { name: "リンクを挿入" })).toBeVisible();

  view.dispatch({ changes: { from: 0, insert: "x" } });

  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "リンクを挿入" }),
    ).not.toBeInTheDocument(),
  );
});

test.each([
  ["drop", "drop"],
  ["paste", "paste"],
] as const)(
  "inserts uploaded attachment markup from a file %s",
  async (_label, eventName) => {
    const onChange = vi.fn();
    const onAttachFiles = vi
      .fn()
      .mockResolvedValue("![pixel](_assets/pixel.png)");
    render(
      <SourceEditor
        documentKey="note-session"
        language="markdown"
        onAttachFiles={onAttachFiles}
        onBlur={vi.fn()}
        onChange={onChange}
        readOnly={false}
        value="before "
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const file = new File([new Uint8Array([0, 1, 2])], "pixel.png", {
      type: "image/png",
    });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });

    if (eventName === "drop") {
      vi.spyOn(view, "posAtCoords").mockReturnValue(view.state.doc.length);
      fireEvent.drop(editor, {
        clientX: 120,
        clientY: 80,
        dataTransfer: { files: [file], dropEffect: "", types: ["Files"] },
      });
    } else {
      fireEvent.paste(editor, {
        clipboardData: { files: [file], types: ["Files"] },
      });
    }

    await waitFor(() => expect(onAttachFiles).toHaveBeenCalledWith([file]));
    await waitFor(() =>
      expect(view.state.doc.toString()).toBe(
        "before \n![pixel](_assets/pixel.png)",
      ),
    );
  },
);

test("inserts uploaded attachment markup from the attachment picker", async () => {
  const table = "| a | b |\n| --- | --- |\n| x | y |\n";
  const markup = "[manual|copy](manual-copy.bin)";
  const onAttachFiles = vi.fn().mockResolvedValue(markup);
  render(
    <SourceEditor
      documentKey="note-session"
      language="markdown"
      onAttachFiles={onAttachFiles}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={table}
    />,
  );
  const input = screen.getByLabelText("添付ファイルを選択");
  const file = new File(["manual"], "manual|copy.bin");
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });

  fireEvent.change(input, { target: { files: [file] } });

  await waitFor(() => expect(onAttachFiles).toHaveBeenCalledWith([file]));
  await waitFor(() =>
    expect(view.state.doc.toString()).toBe(`${table}${markup}`),
  );
});

test.each(["link", "title", "card"] as const)(
  "keeps frontmatter before an unfocused %s insertion",
  async (kind) => {
    const metadata = "---\ncustom: retained\n---\n";
    let commands: WorkspaceCommand[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => "https://example.com/" },
    });
    render(
      <SourceEditor
        language="markdown"
        onBlur={vi.fn()}
        onChange={vi.fn()}
        onReadLinkMetadata={async () => ({ title: "Example" })}
        onCommandsChange={(next) => {
          commands = next;
        }}
        readOnly={false}
        value={`${metadata}existing body`}
      />,
    );
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    expect(view.state.selection.main.from).toBe(0);
    if (kind === "link") {
      fireEvent.click(screen.getByRole("button", { name: "リンクを挿入" }));
      fireEvent.change(screen.getByRole("combobox", { name: "リンク形式" }), {
        target: { value: "markdown" },
      });
      fireEvent.change(screen.getByRole("combobox", { name: "リンク先" }), {
        target: { value: "https://example.com/" },
      });
      fireEvent.submit(screen.getByRole("dialog", { name: "リンクを挿入" }));
    } else {
      await act(async () =>
        commands
          .find(
            ({ id }) =>
              id ===
              `editor:paste-${kind === "title" ? "title-link" : "link-card"}`,
          )
          ?.run(),
      );
    }
    await waitFor(() => {
      const result = view.state.doc.toString();
      expect(result).toContain(
        kind === "card" ? 'class="slate-link-card"' : "](https://example.com/)",
      );
      expect(result.startsWith(metadata)).toBe(true);
      expect(result.endsWith("existing body")).toBe(true);
    });
  },
);

test("keeps frontmatter before an attachment picked without focusing the body", async () => {
  const metadata =
    "---\ncreated_at: 2026-10-16T04:09:17+09:00\ntitle: note\n---\n";
  render(
    <SourceEditor
      documentKey="note-session"
      language="markdown"
      onAttachFiles={vi.fn().mockResolvedValue("[manual](manual.bin)")}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value={`${metadata}existing body`}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  expect(view?.state.selection.main.from).toBe(0);

  fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
    target: { files: [new File(["manual"], "manual.bin")] },
  });

  await waitFor(() =>
    expect(view?.state.doc.toString()).toBe(
      `${metadata}[manual](manual.bin)\nexisting body`,
    ),
  );
});

test("keeps a pending cursor attachment valid when text is inserted at the same position", async () => {
  const upload = Promise.withResolvers<string>();
  const onAttachFiles = vi.fn(() => upload.promise);
  render(
    <SourceEditor
      documentKey="note-session"
      language="markdown"
      onAttachFiles={onAttachFiles}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value="before"
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
  const file = new File(["pending"], "pending.txt");

  fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
    target: { files: [file] },
  });
  await waitFor(() => expect(onAttachFiles).toHaveBeenCalledWith([file]));
  view.dispatch({
    changes: { from: view.state.doc.length, insert: "!" },
  });
  upload.resolve("[pending](pending.txt)");

  await waitFor(() =>
    expect(view.state.doc.toString()).toBe("before!\n[pending](pending.txt)"),
  );
});

test("does not insert a delayed attachment after the same view loses editing ownership", async () => {
  const upload = Promise.withResolvers<string>();
  const props = {
    documentKey: "note-session",
    language: "markdown" as const,
    onAttachFiles: vi.fn(() => upload.promise),
    onBlur: vi.fn(),
    onChange: vi.fn(),
    value: "before",
  };
  const rendered = render(<SourceEditor {...props} readOnly={false} />);
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
    target: { files: [new File(["pending"], "pending.txt")] },
  });
  await waitFor(() => expect(props.onAttachFiles).toHaveBeenCalled());
  rendered.rerender(<SourceEditor {...props} readOnly />);
  await waitFor(() => expect(view.state.readOnly).toBe(true));
  upload.resolve("[pending](pending.txt)");
  await upload.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(view.state.doc.toString()).toBe("before");
  expect(props.onChange).not.toHaveBeenCalled();
});

test("preserves text typed over a pending attachment selection", async () => {
  const upload = Promise.withResolvers<string>();
  render(
    <SourceEditor
      documentKey="note-session"
      language="markdown"
      onAttachFiles={() => upload.promise}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value="before target"
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.range(7, 13) });

  fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
    target: { files: [new File(["pending"], "pending.txt")] },
  });
  view.dispatch({ changes: { from: 7, to: 13, insert: "edited" } });
  upload.resolve("[pending](pending.txt)");

  await waitFor(() =>
    expect(view.state.doc.toString()).toBe(
      "before edited\n[pending](pending.txt)",
    ),
  );
});

test.each([0, 72])(
  "restores and reports the source scroll position from %i",
  (initialScrollTop) => {
    const onScroll = vi.fn();
    const onUserScrollIntent = vi.fn();
    render(
      <SourceEditor
        documentKey="note-session"
        initialScrollTop={initialScrollTop}
        language="markdown"
        onBlur={vi.fn()}
        onChange={vi.fn()}
        onScroll={onScroll}
        onUserScrollIntent={onUserScrollIntent}
        readOnly={false}
        value={Array.from({ length: 80 }, (_, index) => `line ${index}`).join(
          "\n",
        )}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");

    expect(view.scrollDOM.scrollTop).toBe(initialScrollTop);
    fireEvent.scroll(view.scrollDOM);
    expect(onScroll).toHaveBeenLastCalledWith(
      initialScrollTop,
      expect.any(Number),
      "restore",
    );
    fireEvent.keyDown(view.scrollDOM, { key: "PageDown" });
    expect(onUserScrollIntent).toHaveBeenCalledOnce();
    view.scrollDOM.scrollTop = 93;
    fireEvent.scroll(view.scrollDOM);

    expect(onScroll).toHaveBeenLastCalledWith(93, expect.any(Number), "user");
    Object.defineProperties(view.scrollDOM, {
      scrollHeight: { configurable: true, value: 500 },
      clientHeight: { configurable: true, value: 200 },
    });
    view.scrollDOM.scrollTop = 300;
    fireEvent.scroll(view.scrollDOM);
    expect(onScroll).toHaveBeenLastCalledWith(
      300,
      view.state.doc.length,
      "user",
    );
  },
);

test("reveals a requested source offset and moves the cursor only for explicit navigation", () => {
  const value = "first\nsecond\nthird";
  const onScroll = vi.fn();
  const onSourceNavigationHandled = vi.fn();
  const props = {
    documentKey: "note-session",
    initialScrollTop: 72,
    language: "markdown" as const,
    onBlur: vi.fn(),
    onChange: vi.fn(),
    onScroll,
    onSourceNavigationHandled,
    readOnly: false,
    value,
  };
  const result = render(<SourceEditor {...props} />);
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.lineBlockAt(0));
  const dispatch = vi.spyOn(view, "dispatch");
  const second = value.indexOf("second");

  result.rerender(
    <SourceEditor
      {...props}
      sourceNavigation={{ focus: false, offset: second, requestId: 1 }}
    />,
  );
  expect(dispatch).toHaveBeenCalled();
  expect(onSourceNavigationHandled).toHaveBeenLastCalledWith(1);
  expect(view.state.selection.main.anchor).toBe(0);
  view.scrollDOM.scrollTop = 11;
  fireEvent.scroll(view.scrollDOM);
  expect(onScroll).toHaveBeenLastCalledWith(11, expect.any(Number), "user");

  const third = value.indexOf("third");
  result.rerender(
    <SourceEditor
      {...props}
      sourceNavigation={{ focus: true, offset: third, requestId: 2 }}
    />,
  );
  expect(view.state.selection.main.anchor).toBe(third);
  expect(onSourceNavigationHandled).toHaveBeenLastCalledWith(2);
});

test.each([
  ["note", 0, 0, "  note", 2, 2],
  ["one\ntwo\nthree", 0, 8, "  one\n  two\nthree", 2, 12],
  ["- parent\n- child", 9, 9, "- parent\n  - child", 11, 11],
] as const)(
  "indents and unindents selected lines: %s",
  (value, anchor, head, expected, nextAnchor, nextHead) => {
    const onChange = vi.fn();
    render(
      <SourceEditor
        language="markdown"
        value={value}
        readOnly={false}
        onBlur={vi.fn()}
        onChange={onChange}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: { anchor, head } });
    fireEvent.keyDown(editor, { key: "Tab" });
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.anchor).toBe(nextAnchor);
    expect(view.state.selection.main.head).toBe(nextHead);
    expect(onChange).toHaveBeenLastCalledWith(expected);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(value);
    fireEvent.keyDown(editor, { key: "Tab" });
    fireEvent.keyDown(editor, { key: "Tab", shiftKey: true });
    expect(view.state.doc.toString()).toBe(value);
  },
);

test.each([
  ["  note", "  note\n  "],
  ["```\n    code", "```\n    code\n    "],
  ["- item", "- item\n- "],
  ["1. item", "1. item\n2. "],
  ["- [x] done", "- [x] done\n- [ ] "],
  ["> quote", "> quote\n> "],
  ["- item\n- ", "- item\n"],
] as const)(
  "continues indentation and Markdown markup on Enter: %s",
  (value, expected) => {
    render(
      <SourceEditor
        language="markdown"
        value={value}
        readOnly={false}
        onBlur={vi.fn()}
        onChange={vi.fn()}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: { anchor: value.length } });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.head).toBe(expected.length);
  },
);

test("keeps editing keys inactive in read-only Markdown", () => {
  const value = "- item";
  const onChange = vi.fn();
  render(
    <SourceEditor
      language="markdown"
      value={value}
      readOnly
      onBlur={vi.fn()}
      onChange={onChange}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: { anchor: value.length } });
  for (const key of ["Tab", "Enter", "Backspace"])
    fireEvent.keyDown(editor, { key });
  expect(view.state.doc.toString()).toBe(value);
  expect(onChange).not.toHaveBeenCalled();
});

test("does not intercept retired link and formatting shortcuts", () => {
  render(
    <SourceEditor
      language="markdown"
      value="text"
      readOnly={false}
      onBlur={vi.fn()}
      onChange={vi.fn()}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  view.dispatch({ selection: EditorSelection.range(0, 4) });
  for (const key of ["k", "h", "x"]) {
    const event = new KeyboardEvent("keydown", {
      key,
      ctrlKey: true,
      shiftKey: key !== "k",
      bubbles: true,
      cancelable: true,
    });
    editor.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe("text");
    expect(screen.queryByRole("dialog", { name: "リンクを挿入" })).toBeNull();
  }
});

test.each(["title", "card"] as const)(
  "pastes a URL as a %s link with its fetched metadata",
  async (kind) => {
    const readText = vi.fn().mockResolvedValue("https://example.com/article");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText },
    });
    const metadata = {
      title: "記事 [詳細] & 紹介",
      description: "記事の説明",
      image: "https://example.com/cover.png",
      siteName: "Example",
    };
    render(
      <SourceEditor
        language="markdown"
        readOnly={false}
        value=""
        onBlur={vi.fn()}
        onChange={vi.fn()}
        onReadLinkMetadata={async () => metadata}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    fireEvent.keyDown(editor, {
      key: "v",
      code: "KeyV",
      ctrlKey: true,
      shiftKey: kind === "title",
      altKey: kind === "card",
    });
    if (kind === "title") {
      fireEvent.paste(editor, {
        clipboardData: {
          files: [],
          getData: () => "https://example.com/article",
        },
      });
      await waitFor(() =>
        expect(view.state.doc.toString()).toBe(
          "[記事 \\[詳細\\] &amp; 紹介](https://example.com/article)",
        ),
      );
      expect(readText).not.toHaveBeenCalled();
    } else {
      await waitFor(() =>
        expect(view.state.doc.toString()).toContain('class="slate-link-card"'),
      );
      expect(view.state.doc.toString()).toContain(
        'src="https://example.com/cover.png"',
      );
      expect(view.state.doc.toString()).toContain("記事の説明");
      expect(view.state.doc.toString()).toContain("Example");
    }
  },
);

test("keeps a pasted URL on metadata failure and does not overwrite edits while fetching", async () => {
  let resolve!: (value: { title: string }) => void;
  const lookup = vi
    .fn()
    .mockImplementationOnce(() => Promise.reject(new Error("offline")))
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
  render(
    <SourceEditor
      language="markdown"
      readOnly={false}
      value=""
      onBlur={vi.fn()}
      onChange={vi.fn()}
      onReadLinkMetadata={lookup}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("CodeMirror EditorView was not created");
  const paste = () => {
    fireEvent.keyDown(editor, { key: "v", ctrlKey: true, shiftKey: true });
    fireEvent.paste(editor, {
      clipboardData: { files: [], getData: () => "https://example.com/" },
    });
  };
  paste();
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("URL"),
  );
  expect(view.state.doc.toString()).toBe("https://example.com/");
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
  paste();
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: "書き直した本文" },
  });
  resolve({ title: "取得したタイトル" });
  await new Promise((done) => setTimeout(done, 0));
  expect(view.state.doc.toString()).toBe("書き直した本文");
});

test("keeps a title link in its table cell when paste reformats the table", async () => {
  const source = "| A | B |\n| --- | --- |\n| here | keep |";
  render(
    <SourceEditor
      language="markdown"
      readOnly={false}
      value={source}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      onReadLinkMetadata={async () => ({ title: "Article | Example" })}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "本文エディター" });
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error("Editor missing");
  view.dispatch({
    selection: {
      anchor: source.indexOf("here"),
      head: source.indexOf("here") + 4,
    },
  });
  fireEvent.keyDown(editor, { key: "v", ctrlKey: true, shiftKey: true });
  fireEvent.paste(editor, {
    clipboardData: {
      files: [],
      getData: () => "https://example.com/article?a|b",
    },
  });
  await waitFor(() =>
    expect(view.state.doc.toString()).toMatch(
      /\| \[Article \\\| Example\]\(https:\/\/example.com\/article\?a%7Cb\)\s*\| keep\s*\|/u,
    ),
  );
  expect(view.state.doc.toString()).toMatch(/^\| A\s*\| B\s*\|/u);
});

test.each([3, 4])(
  "preserves a removed opening delimiter (%s characters), body edits and incremental repair",
  (removed) => {
    const header =
      "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\nupdated_at: old\ntitle: Hello\n---\n";
    const onChange = vi.fn();
    render(
      <SourceEditor
        language="markdown"
        manageTimestamps
        readOnly={false}
        value={`${header}Body`}
        onChange={onChange}
        onBlur={vi.fn()}
      />,
    );
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("missing editor");
    act(() =>
      view.dispatch({
        changes: { from: 0, to: removed },
        userEvent: "delete.backward",
      }),
    );
    expect(view.state.doc.toString()).toBe(`${header.slice(removed)}Body`);
    expect(onChange.mock.lastCall?.[3]).toBe(header);
    act(() =>
      view.dispatch({
        changes: { from: view.state.doc.length, insert: "X" },
        userEvent: "input.type",
      }),
    );
    expect(view.state.doc.toString()).toBe(`${header.slice(removed)}BodyX`);
    for (let index = 0; index < removed; index++) {
      act(() =>
        view.dispatch({
          changes: { from: index, insert: header[index] },
          userEvent: "input.type",
        }),
      );
      if (index < removed - 1)
        expect(view.state.doc.toString()).toBe(
          `${header.slice(0, index + 1)}${header.slice(removed)}BodyX`,
        );
    }
    expect(view.state.doc.toString()).toContain(
      "created_at: 2025-01-01T00:00:00.000+09:00",
    );
    expect(view.state.doc.toString()).toContain("title: Hello\n---\nBodyX");
    expect(view.state.doc.toString().match(/^created_at:/gm)).toHaveLength(1);
    expect(onChange.mock.lastCall?.[3]).toBeUndefined();
  },
);

test.each(["header", "header-without-newline", "all", "malformed", "unclosed"])(
  "canonicalizes complete %s replacement but retains the original creation date",
  (replacement) => {
    const header =
      "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\nupdated_at: old\ntitle: Hello\n---\n";
    const onChange = vi.fn();
    const mounted = render(
      <SourceEditor
        language="markdown"
        manageTimestamps
        readOnly={false}
        value={`${header}Body`}
        onChange={onChange}
        onBlur={vi.fn()}
      />,
    );
    let view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("missing editor");
    const firstView = view;
    const malformed =
      replacement === "malformed"
        ? "---\ntitle: [Replacement\n---\nReplacement"
        : "---\ntitle: Replacement\n";
    const replacesAll = ["all", "malformed", "unclosed"].includes(replacement);
    act(() =>
      firstView.dispatch({
        changes: {
          from: 0,
          to: replacesAll
            ? firstView.state.doc.length
            : replacement === "header-without-newline"
              ? header.length - 1
              : header.length,
          insert:
            replacement === "all"
              ? "Replacement"
              : replacesAll
                ? malformed
                : "",
        },
        userEvent: "input",
      }),
    );
    if (replacement === "malformed" || replacement === "unclosed") {
      expect(view.state.doc.toString()).toBe(malformed);
      const savedSource = onChange.mock.lastCall?.[3];
      mounted.unmount();
      render(
        <SourceEditor
          language="markdown"
          manageTimestamps
          readOnly={false}
          value={malformed}
          frontmatterSource={savedSource}
          onChange={onChange}
          onBlur={vi.fn()}
        />,
      );
      view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("missing reloaded editor");
      const reloaded = view;
      act(() =>
        reloaded.dispatch({
          changes:
            replacement === "malformed"
              ? {
                  from: malformed.indexOf("Replacement") + "Replacement".length,
                  insert: "]",
                }
              : { from: malformed.length, insert: "---\nReplacement" },
          userEvent: "input.type",
        }),
      );
    }
    expect(view.state.doc.toString()).toContain(
      "created_at: 2025-01-01T00:00:00.000+09:00",
    );
    expect(view.state.doc.toString()).not.toContain("title: Hello");
    expect(onChange.mock.lastCall?.[3]).toBeUndefined();
    expect(view.state.doc.toString()).toMatch(
      replacesAll
        ? /---\nReplacement$/
        : replacement === "header-without-newline"
          ? /---\n\nBody$/
          : /---\nBody$/,
    );
  },
);

test("resumes incomplete frontmatter after remount and preserves it through undo and redo", () => {
  const header =
    "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\nupdated_at: old\ntitle: Hello\n---\n";
  const initial = `${header.slice(4)}Body`;
  const onChange = vi.fn();
  render(
    <SourceEditor
      language="markdown"
      manageTimestamps
      readOnly={false}
      value={initial}
      frontmatterSource={header}
      onChange={onChange}
      onBlur={vi.fn()}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("missing editor");
  act(() =>
    view.dispatch({
      changes: { from: view.state.doc.length, insert: "X" },
      userEvent: "input.type",
    }),
  );
  expect(view.state.doc.toString()).toBe(`${initial}X`);
  act(() => {
    expect(undo(view)).toBe(true);
  });
  expect(view.state.doc.toString()).toBe(initial);
  expect(onChange.mock.lastCall?.[3]).toBe(header);
  act(() => {
    expect(redo(view)).toBe(true);
  });
  expect(view.state.doc.toString()).toBe(`${initial}X`);
  act(() =>
    view.dispatch({
      changes: { from: 0, insert: "---\n" },
      userEvent: "input.type",
    }),
  );
  expect(view.state.doc.toString()).toContain(
    "created_at: 2025-01-01T00:00:00.000+09:00",
  );
  expect(view.state.doc.toString()).toContain("title: Hello\n---\nBodyX");
  expect(onChange.mock.lastCall?.[3]).toBeUndefined();
});

test("undoes and redoes a full replacement of an incomplete header without inserting a second header", () => {
  const header =
    "---\ncreated_at: original\nupdated_at: original\ntitle: Hello\n---\n";
  const initial = `${header.slice(4)}Body`;
  const onChange = vi.fn();
  render(
    <SourceEditor
      language="markdown"
      manageTimestamps
      readOnly={false}
      value={initial}
      frontmatterSource={header}
      onChange={onChange}
      onBlur={vi.fn()}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("missing editor");
  act(() =>
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "Replacement" },
      userEvent: "input",
    }),
  );
  expect(view.state.doc.toString()).toContain("created_at: original");
  act(() => {
    expect(undo(view)).toBe(true);
  });
  expect(view.state.doc.toString()).toBe(initial);
  expect(onChange.mock.lastCall?.[3]).toBe(header);
  act(() => {
    expect(redo(view)).toBe(true);
  });
  expect(view.state.doc.toString()).toMatch(/---\nReplacement$/);
  expect(view.state.doc.toString().match(/^created_at:/gm)).toHaveLength(1);
  expect(onChange.mock.lastCall?.[3]).toBeUndefined();
});

test.each([
  ["a note without a header", "paste here", ""],
  [
    "a note with a header",
    "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\nupdated_at: old\n---\nBody",
    "created_at: 2025-01-01T00:00:00.000+09:00\n",
  ],
])(
  "types below the header inserted after deleting all of %s",
  (_, value, created) => {
    render(
      <SourceEditor
        language="markdown"
        manageTimestamps
        readOnly={false}
        value={value}
        onChange={vi.fn()}
        onBlur={vi.fn()}
      />,
    );
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("missing editor");
    act(() =>
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length },
        userEvent: "delete",
      }),
    );
    act(() =>
      view.dispatch({
        ...view.state.replaceSelection("typed"),
        userEvent: "input.type",
      }),
    );
    expect(
      view.state.doc.toString().replace(/^updated_at: .+$/m, "updated_at: now"),
    ).toBe(`---\n${created}updated_at: now\n---\ntyped`);
  },
);

test("types a new property below the updated_at line added on Enter", () => {
  render(
    <SourceEditor
      language="markdown"
      manageTimestamps
      readOnly={false}
      value={"---\ntitle: x\n---\nBody"}
      onChange={vi.fn()}
      onBlur={vi.fn()}
    />,
  );
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "本文エディター" }),
  );
  if (!view) throw new Error("missing editor");
  act(() => view.dispatch({ selection: { anchor: "---\ntitle: x".length } }));
  act(() => {
    insertNewlineAndIndent(view);
  });
  act(() =>
    view.dispatch({
      ...view.state.replaceSelection("tags: y"),
      userEvent: "input.type",
    }),
  );
  expect(
    view.state.doc.toString().replace(/^updated_at: .+$/m, "updated_at: now"),
  ).toBe("---\ntitle: x\nupdated_at: now\ntags: y\n---\nBody");
});
