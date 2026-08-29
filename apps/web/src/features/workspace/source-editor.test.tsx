// @vitest-environment jsdom

import { undo } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { render, screen } from "@testing-library/react";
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
