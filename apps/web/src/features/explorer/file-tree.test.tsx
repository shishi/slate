// @vitest-environment jsdom

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { FileTree, type FileTreeOperation } from "./file-tree";

const entries = [
  { path: ".obsidian", type: "directory" as const, hidden: true },
  { path: "notes", type: "directory" as const, hidden: false },
  {
    path: ".obsidian/app.json",
    type: "file" as const,
    hidden: true,
    size: 2,
  },
  { path: "notes/day.md", type: "file" as const, hidden: false, size: 8 },
  { path: "readme.md", type: "file" as const, hidden: false, size: 12 },
];

describe("FileTree", () => {
  test("renders a hierarchical semantic tree and reveals hidden entries on request", async () => {
    const user = userEvent.setup();
    render(
      <FileTree
        entries={entries}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    expect(screen.getByRole("tree", { name: "ファイル" })).toBeVisible();
    expect(screen.getByRole("treeitem", { name: "notes" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByRole("treeitem", { name: "day.md" })).toBeVisible();
    expect(screen.getByRole("treeitem", { name: "day.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("treeitem", { name: ".obsidian" })).toBeNull();

    await user.click(
      screen.getByRole("checkbox", { name: "隠しファイルを表示" }),
    );

    expect(screen.getByRole("treeitem", { name: ".obsidian" })).toBeVisible();
  });

  test("supports keyboard expansion and opening", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={onOpen}
        onOperation={() => undefined}
      />,
    );
    const notes = screen.getByRole("treeitem", { name: "notes" });

    notes.focus();
    await user.keyboard("{ArrowLeft}");
    expect(notes).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("treeitem", { name: "day.md" })).toBeNull();
    await user.keyboard("{Enter}");
    expect(notes).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("treeitem", { name: "day.md" }));

    expect(onOpen).toHaveBeenCalledWith("notes/day.md");
    expect(notes).toHaveAttribute("aria-expanded", "true");
  });

  test("exposes labeled entry actions and emits typed operations", async () => {
    const user = userEvent.setup();
    const operations: FileTreeOperation[] = [];
    render(
      <FileTree
        entries={entries}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );
    const actions = within(screen.getByRole("menu", { name: "day.md の操作" }));

    expect(
      actions.getByRole("menuitem", { name: "ファイルを作成" }),
    ).toBeVisible();
    expect(
      actions.getByRole("menuitem", { name: "ディレクトリを作成" }),
    ).toBeVisible();
    expect(
      actions.getByRole("menuitem", { name: "名前変更・移動" }),
    ).toBeVisible();
    expect(actions.getByRole("menuitem", { name: "複製" })).toBeVisible();
    await user.click(actions.getByRole("menuitem", { name: "Trashへ移動" }));

    expect(operations).toEqual([{ kind: "trash", path: "notes/day.md" }]);
  });

  test("distinguishes duplicate basenames by their parent paths", () => {
    render(
      <FileTree
        entries={[
          ...entries,
          { path: "archive", type: "directory", hidden: false },
          {
            path: "archive/day.md",
            type: "file",
            hidden: false,
            size: 7,
          },
        ]}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    expect(
      screen.getByRole("treeitem", { name: "day.md（notes/day.md）" }),
    ).toHaveTextContent("day.md（notes）");
    expect(
      screen.getByRole("treeitem", { name: "day.md（archive/day.md）" }),
    ).toHaveTextContent("day.md（archive）");
  });

  test("uses one roving tab stop and conventional visible-tree navigation", async () => {
    const user = userEvent.setup();
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );
    const notes = screen.getByRole("treeitem", { name: "notes" });
    const readme = screen.getByRole("treeitem", { name: "readme.md" });

    expect(
      screen
        .getAllByRole("treeitem")
        .filter((item) => item.getAttribute("tabindex") === "0"),
    ).toEqual([notes]);

    notes.focus();
    await user.keyboard("{ArrowLeft}{ArrowDown}");
    expect(readme).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(notes).toHaveFocus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    const day = screen.getByRole("treeitem", { name: "day.md" });
    expect(day).toHaveFocus();
    expect(day).toHaveAttribute("tabindex", "0");
    expect(notes).toHaveAttribute("tabindex", "-1");
    await user.keyboard("{ArrowLeft}");
    expect(notes).toHaveFocus();
    await user.keyboard("{End}");
    expect(readme).toHaveFocus();
    await user.keyboard("{Home}");
    expect(notes).toHaveFocus();
  });
});
