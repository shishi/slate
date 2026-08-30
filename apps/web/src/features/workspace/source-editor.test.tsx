// @vitest-environment jsdom

import { undo } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import "../../test/setup";
import { SourceEditor } from "./source-editor";

test("maps the selection through a minimal canonical replacement without adding undo history", () => {
  const initial = "---\nupdated_at: old\n---\nbody text";
  const canonical =
    "---\ncreated_at: 2026-08-29T00:00:00.000Z\nupdated_at: 2026-08-29T01:00:00.000Z\n---\nbody text";
  const props = {
    language: "markdown" as const,
    readOnly: false,
    documentKey: "note-session",
    addExternalChangesToHistory: false,
    onChange: vi.fn(),
    onBlur: vi.fn(),
  };
  const viewResult = render(<SourceEditor {...props} value={initial} />);
  const view = EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "ソースエディター" }),
  );
  if (!view) throw new Error("CodeMirror EditorView was not created");
  const bodyOffset = initial.indexOf("body") + 2;
  view.dispatch({ selection: EditorSelection.cursor(bodyOffset) });

  viewResult.rerender(<SourceEditor {...props} value={canonical} />);

  expect(view.state.doc.toString()).toBe(canonical);
  expect(view.state.selection.main.anchor).toBe(canonical.indexOf("body") + 2);
  expect(undo(view)).toBe(false);
  expect(view.state.doc.toString()).toBe(canonical);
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
    const editor = screen.getByRole("textbox", { name: "ソースエディター" });
    const file = new File([new Uint8Array([0, 1, 2])], "pixel.png", {
      type: "image/png",
    });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });

    if (eventName === "drop") {
      fireEvent.drop(editor, {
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
  const onAttachFiles = vi.fn().mockResolvedValue("[manual](manual.bin)");
  render(
    <SourceEditor
      documentKey="note-session"
      language="markdown"
      onAttachFiles={onAttachFiles}
      onBlur={vi.fn()}
      onChange={vi.fn()}
      readOnly={false}
      value=""
    />,
  );
  const input = screen.getByLabelText("添付ファイルを選択");
  const file = new File(["manual"], "manual.bin");

  fireEvent.change(input, { target: { files: [file] } });

  await waitFor(() => expect(onAttachFiles).toHaveBeenCalledWith([file]));
  await waitFor(() =>
    expect(
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "ソースエディター" }),
      )?.state.doc.toString(),
    ).toBe("[manual](manual.bin)"),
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
  const editor = screen.getByRole("textbox", { name: "ソースエディター" });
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
  const editor = screen.getByRole("textbox", { name: "ソースエディター" });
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
    const editor = screen.getByRole("textbox", { name: "ソースエディター" });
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
    screen.getByRole("textbox", { name: "ソースエディター" }),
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
