// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../../test/setup";
import type { WorkspaceCommand } from "../workspace/command-switcher";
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

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

describe("FileTree", () => {
  test("registers selection commands with current targets and the existing operation routes", () => {
    const onCommandsChange = vi.fn<(commands: WorkspaceCommand[]) => void>();
    const onOperation = vi.fn();
    const props = {
      entries,
      selectedPath: "notes/day.md",
      showHidden: false,
      onOpen: () => undefined,
      onOperation,
      onCommandsChange,
      clipboard: { kind: "copy" as const, sourcePaths: ["readme.md"] },
    };
    const { rerender } = render(<FileTree {...props} />);
    const commands = () => onCommandsChange.mock.lastCall?.[0] ?? [];
    const command = (id: string) => {
      const found = commands().find((item) => item.id === `files:${id}`);
      if (!found) throw new Error(`Missing command: files:${id}`);
      return found;
    };
    const singleOperations: [string, FileTreeOperation][] = [
      ["create-directory", { kind: "create_directory", parentPath: "notes" }],
      ["upload", { kind: "upload", parentPath: "notes" }],
      ["move", { kind: "move", sourcePath: "notes/day.md" }],
      ["duplicate", { kind: "duplicate", sourcePath: "notes/day.md" }],
      ["cut", { kind: "cut", sourcePaths: ["notes/day.md"] }],
      ["copy", { kind: "copy", sourcePaths: ["notes/day.md"] }],
      ["paste", { kind: "paste", parentPath: "notes" }],
      ["copy-path", { kind: "copy_path", path: "notes/day.md" }],
      ["copy-link", { kind: "copy_internal_link", path: "notes/day.md" }],
      ["download", { kind: "download", path: "notes/day.md" }],
      ["trash", { kind: "trash", path: "notes/day.md" }],
    ];
    for (const [id, operation] of singleOperations) {
      expect(command(id).disabled).toBeFalsy();
      expect(command(id).detail).toContain("notes");
      act(() => command(id).run());
      expect(onOperation).toHaveBeenLastCalledWith(operation);
    }
    const ids = commands().map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const callbackCount = onCommandsChange.mock.calls.length;
    const replacementOperation = vi.fn();
    rerender(<FileTree {...props} onOperation={replacementOperation} />);
    expect(onCommandsChange).toHaveBeenCalledTimes(callbackCount);
    act(() => command("copy").run());
    expect(replacementOperation).toHaveBeenCalledWith({
      kind: "copy",
      sourcePaths: ["notes/day.md"],
    });

    fireEvent.click(screen.getByRole("treeitem", { name: "notes" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "readme.md" }), {
      ctrlKey: true,
    });
    expect(commands().map(({ id }) => id)).toEqual(ids);
    expect(command("trash").detail).toContain("3項目");
    for (const [id, operation] of [
      ["move", { kind: "batch_move", sourcePaths: ["notes", "readme.md"] }],
      ["cut", { kind: "cut", sourcePaths: ["notes", "readme.md"] }],
      ["copy", { kind: "copy", sourcePaths: ["notes", "readme.md"] }],
      ["download", { kind: "batch_download", paths: ["notes", "readme.md"] }],
      ["trash", { kind: "batch_trash", paths: ["notes", "readme.md"] }],
    ] as const) {
      act(() => command(id).run());
      expect(replacementOperation).toHaveBeenLastCalledWith(operation);
    }
    for (const id of [
      "duplicate",
      "copy-path",
      "copy-link",
      "create-directory",
      "upload",
      "paste",
    ]) {
      expect(command(id).disabled).toBe(true);
    }
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "readme.md" }), {
      ctrlKey: true,
    });
    act(() => command("download").run());
    expect(replacementOperation).toHaveBeenLastCalledWith({
      kind: "batch_download",
      paths: ["notes"],
    });
    expect(command("copy-link").disabled).toBe(true);
  });

  test("registers Explorer controls and disables commands without a selected target", async () => {
    const onCommandsChange = vi.fn<(commands: WorkspaceCommand[]) => void>();
    const onOperation = vi.fn();
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={onOperation}
        onCommandsChange={onCommandsChange}
      />,
    );
    const command = (id: string) => {
      const found = onCommandsChange.mock.lastCall?.[0].find(
        (item) => item.id === `files:${id}`,
      );
      if (!found) throw new Error(`Missing command: files:${id}`);
      return found;
    };
    for (const id of [
      "move",
      "duplicate",
      "cut",
      "copy",
      "copy-path",
      "copy-link",
      "download",
      "trash",
      "paste",
    ]) {
      expect(command(id).disabled).toBe(true);
      act(() => command(id).run());
    }
    expect(onOperation).not.toHaveBeenCalled();
    act(() => command("create-directory").run());
    expect(onOperation).toHaveBeenLastCalledWith({
      kind: "create_directory",
      parentPath: "",
    });
    act(() => command("toggle-folders").run());
    expect(screen.getByRole("treeitem", { name: "notes" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(command("toggle-folders").label).toBe("すべてのフォルダーを開く");
    act(() => command("toggle-selection").run());
    expect(
      screen.getByRole("button", { name: "複数選択を終了" }),
    ).toHaveAttribute("aria-pressed", "true");
    act(() => command("toggle-hidden").run());
    expect(screen.getByRole("treeitem", { name: ".obsidian" })).toBeVisible();
    act(() => command("sort").run());
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "並べ替え" })).toHaveFocus(),
    );
  });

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

    expect(screen.getByRole("tree", { name: "ファイル一覧" })).toBeVisible();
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
      screen.getByRole("button", { name: "隠しファイルを表示" }),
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

  test("keeps Mod-click selections together and applies a context action to the selected set", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const operations: FileTreeOperation[] = [];
    render(
      <FileTree
        entries={entries}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={onOpen}
        onOperation={(operation) => operations.push(operation)}
      />,
    );
    const day = screen.getByRole("treeitem", { name: "day.md" });
    const readme = screen.getByRole("treeitem", { name: "readme.md" });

    fireEvent.click(readme, { ctrlKey: true });
    expect(day).toHaveAttribute("aria-selected", "true");
    expect(readme).toHaveAttribute("aria-selected", "true");
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.contextMenu(readme);
    const actions = within(screen.getByRole("menu", { name: "2項目 の操作" }));
    expect(
      actions.getByRole("menuitem", { name: "選択項目を移動" }),
    ).toBeVisible();
    expect(
      actions.getByRole("menuitem", { name: "選択項目をダウンロード" }),
    ).toBeVisible();
    await user.click(
      actions.getByRole("menuitem", { name: "選択項目をごみ箱へ移動" }),
    );

    expect(operations).toEqual([
      {
        kind: "batch_trash",
        paths: ["notes/day.md", "readme.md"],
      },
    ]);
  });

  test("copies the selected set into the Explorer clipboard", async () => {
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
    const readme = screen.getByRole("treeitem", { name: "readme.md" });
    fireEvent.click(readme, { ctrlKey: true });
    fireEvent.contextMenu(readme);
    const actions = within(screen.getByRole("menu", { name: "2項目 の操作" }));

    await user.click(
      actions.getByRole("menuitem", { name: "選択項目をコピー" }),
    );

    expect(operations).toEqual([
      {
        kind: "copy",
        sourcePaths: ["notes/day.md", "readme.md"],
      },
    ]);
  });

  test("opens the selected set actions from the keyboard context-menu shortcut", async () => {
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
    const readme = screen.getByRole("treeitem", { name: "readme.md" });
    fireEvent.click(readme, { ctrlKey: true });

    readme.focus();
    await user.keyboard("{Shift>}{F10}{/Shift}");
    const actions = within(screen.getByRole("menu", { name: "2項目 の操作" }));
    await user.click(
      actions.getByRole("menuitem", { name: "選択項目をごみ箱へ移動" }),
    );

    expect(operations).toEqual([
      { kind: "batch_trash", paths: ["notes/day.md", "readme.md"] },
    ]);
  });

  test("excludes a selected hidden entry after hidden files are concealed", async () => {
    const user = userEvent.setup();
    const operations: FileTreeOperation[] = [];
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );
    const hidden = screen.getByRole("treeitem", { name: ".obsidian" });
    const readme = screen.getByRole("treeitem", { name: "readme.md" });
    fireEvent.click(hidden, { ctrlKey: true });
    fireEvent.click(readme, { ctrlKey: true });

    await user.click(
      screen.getByRole("button", { name: "隠しファイルを表示" }),
    );
    fireEvent.contextMenu(readme);
    const actions = within(
      screen.getByRole("menu", { name: "readme.md の操作" }),
    );
    await user.click(actions.getByRole("menuitem", { name: "ごみ箱へ移動" }));

    expect(operations).toEqual([{ kind: "trash", path: "readme.md" }]);
  });

  test("builds a multi-selection without modifier keys in selection mode", async () => {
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

    await user.click(screen.getByRole("button", { name: "複数選択を開始" }));
    await user.click(screen.getByRole("treeitem", { name: "day.md" }));
    await user.click(screen.getByRole("treeitem", { name: "readme.md" }));
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "readme.md" }));

    expect(screen.getByRole("menu", { name: "2項目 の操作" })).toBeVisible();
  });

  test("toggles focused entries with Control+Space", async () => {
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
    const day = screen.getByRole("treeitem", { name: "day.md" });
    const readme = screen.getByRole("treeitem", { name: "readme.md" });
    day.focus();
    await user.keyboard("{Control>} {/Control}");
    readme.focus();
    await user.keyboard("{Control>} {/Control}");
    fireEvent.contextMenu(readme);

    expect(screen.getByRole("menu", { name: "2項目 の操作" })).toBeVisible();
  });

  test("restores selection when a synchronous open is rejected", async () => {
    render(
      <FileTree
        entries={entries}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={() => false}
        onOperation={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("treeitem", { name: "readme.md" }));

    await waitFor(() =>
      expect(screen.getByRole("treeitem", { name: "day.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(screen.getByRole("treeitem", { name: "readme.md" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
  });

  test("restores the Explorer selection and anchor when an asynchronous open is rejected", async () => {
    render(
      <FileTree
        entries={entries}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={async () => false}
        onOperation={() => undefined}
      />,
    );
    const notes = screen.getByRole("treeitem", { name: "notes" });
    const day = screen.getByRole("treeitem", { name: "day.md" });
    const readme = screen.getByRole("treeitem", { name: "readme.md" });

    fireEvent.click(notes, { ctrlKey: true });
    fireEvent.click(readme);

    await waitFor(() => expect(notes).toHaveAttribute("aria-selected", "true"));
    expect(day).toHaveAttribute("aria-selected", "true");
    expect(readme).toHaveAttribute("aria-selected", "false");
    expect(notes).toHaveAttribute("tabindex", "0");

    fireEvent.click(readme, { shiftKey: true });
    expect(notes).toHaveAttribute("aria-selected", "true");
    expect(day).toHaveAttribute("aria-selected", "true");
    expect(readme).toHaveAttribute("aria-selected", "true");
  });

  test("selects a visible range with Shift and resets to one item on a plain click", () => {
    const onOpen = vi.fn();
    render(
      <FileTree
        entries={entries}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={onOpen}
        onOperation={() => undefined}
      />,
    );
    const day = screen.getByRole("treeitem", { name: "day.md" });
    const readme = screen.getByRole("treeitem", { name: "readme.md" });

    fireEvent.click(readme, { shiftKey: true });
    expect(day).toHaveAttribute("aria-selected", "true");
    expect(readme).toHaveAttribute("aria-selected", "true");
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.click(readme);
    expect(day).toHaveAttribute("aria-selected", "false");
    expect(readme).toHaveAttribute("aria-selected", "true");
    expect(onOpen).toHaveBeenCalledWith("readme.md");
  });

  test("moves the selected set together when one selected entry is dragged", () => {
    const operations: FileTreeOperation[] = [];
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };
    render(
      <FileTree
        entries={[
          ...entries,
          { path: "archive", type: "directory", hidden: false },
        ]}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );
    const readme = screen.getByRole("treeitem", { name: "readme.md" });
    const archive = screen.getByRole("treeitem", { name: "archive" });
    fireEvent.click(readme, { ctrlKey: true });

    fireEvent.dragStart(readme, { dataTransfer });
    fireEvent.dragOver(archive, { dataTransfer });
    fireEvent.drop(archive, { dataTransfer });

    expect(operations).toEqual([
      {
        kind: "batch_move",
        sourcePaths: ["notes/day.md", "readme.md"],
        destinationParentPath: "archive",
      },
    ]);
    expect(dataTransfer.setData).toHaveBeenCalledWith(
      "text/plain",
      "notes/day.md\nreadme.md",
    );
  });

  test("drops the movable subset when part of the selection is already in the destination", () => {
    const operations: FileTreeOperation[] = [];
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };
    render(
      <FileTree
        entries={entries}
        selectedPath="notes/day.md"
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );
    const readme = screen.getByRole("treeitem", { name: "readme.md" });
    const notes = screen.getByRole("treeitem", { name: "notes" });
    fireEvent.click(readme, { ctrlKey: true });

    fireEvent.dragStart(readme, { dataTransfer });
    fireEvent.dragOver(notes, { dataTransfer });
    fireEvent.drop(notes, { dataTransfer });

    expect(operations).toEqual([
      {
        kind: "move",
        sourcePath: "readme.md",
        destinationPath: "notes/readme.md",
      },
    ]);
  });

  test("reduces a selected parent and descendant to the parent for batch operations", async () => {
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
    const notes = screen.getByRole("treeitem", { name: "notes" });
    fireEvent.click(notes, { ctrlKey: true });
    fireEvent.contextMenu(notes);
    const actions = within(screen.getByRole("menu", { name: "2項目 の操作" }));

    await user.click(
      actions.getByRole("menuitem", { name: "選択項目をダウンロード" }),
    );
    fireEvent.contextMenu(notes);
    await user.click(
      screen.getByRole("menuitem", { name: "選択項目をごみ箱へ移動" }),
    );
    expect(operations).toEqual([
      { kind: "batch_download", paths: ["notes"] },
      { kind: "batch_trash", paths: ["notes"] },
    ]);
  });

  test("opens file actions only from its context menu without creation actions", async () => {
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
    expect(screen.queryByRole("button", { name: /の操作を開く/ })).toBeNull();
    const day = screen.getByRole("treeitem", { name: "day.md" });
    fireEvent.contextMenu(day, { clientX: 24, clientY: 32 });
    const actions = within(screen.getByRole("menu", { name: "day.md の操作" }));

    expect(
      actions.queryByRole("menuitem", { name: "ファイルを作成" }),
    ).toBeNull();
    expect(
      actions.queryByRole("menuitem", { name: "フォルダーを作成" }),
    ).toBeNull();
    expect(
      actions.getByRole("menuitem", { name: "名前変更・移動" }),
    ).toBeVisible();
    expect(actions.getByRole("menuitem", { name: "複製" })).toBeVisible();
    await user.click(actions.getByRole("menuitem", { name: "ごみ箱へ移動" }));

    expect(operations).toEqual([{ kind: "trash", path: "notes/day.md" }]);
    expect(screen.queryByRole("menu", { name: "day.md の操作" })).toBeNull();
    expect(day).toHaveFocus();
  });

  test("offers path, internal-link, and download actions for files", async () => {
    const user = userEvent.setup();
    const operations: unknown[] = [];
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );
    const openActions = () => {
      fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
      return within(screen.getByRole("menu", { name: "day.md の操作" }));
    };

    await user.click(
      openActions().getByRole("menuitem", { name: "パスをコピー" }),
    );
    await user.click(
      openActions().getByRole("menuitem", { name: "内部リンクをコピー" }),
    );
    await user.click(
      openActions().getByRole("menuitem", { name: "ダウンロード" }),
    );

    expect(operations).toEqual([
      { kind: "copy_path", path: "notes/day.md" },
      { kind: "copy_internal_link", path: "notes/day.md" },
      { kind: "download", path: "notes/day.md" },
    ]);
  });

  test("offers creation actions for directories and the explorer root", async () => {
    const user = userEvent.setup();
    const operations: FileTreeOperation[] = [];
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "notes" }));
    const directoryActions = within(
      screen.getByRole("menu", { name: "notes の操作" }),
    );
    await user.click(
      directoryActions.getByRole("menuitem", { name: "ファイルを作成" }),
    );
    expect(operations).toEqual([{ kind: "create_file", parentPath: "notes" }]);

    fireEvent.contextMenu(screen.getByRole("region", { name: "ファイル一覧" }));
    const rootActions = within(
      screen.getByRole("menu", { name: "ファイル一覧 の操作" }),
    );
    expect(rootActions.getAllByRole("menuitem")).toHaveLength(3);
    await user.click(
      rootActions.getByRole("menuitem", { name: "ファイルをアップロード" }),
    );
    expect(operations).toEqual([
      { kind: "create_file", parentPath: "notes" },
      { kind: "upload", parentPath: "" },
    ]);

    fireEvent.contextMenu(screen.getByRole("region", { name: "ファイル一覧" }));
    const reopenedRootActions = within(
      screen.getByRole("menu", { name: "ファイル一覧 の操作" }),
    );
    await user.click(
      reopenedRootActions.getByRole("menuitem", {
        name: "フォルダーを作成",
      }),
    );
    expect(operations).toEqual([
      { kind: "create_file", parentPath: "notes" },
      { kind: "upload", parentPath: "" },
      { kind: "create_directory", parentPath: "" },
    ]);
  });

  test("offers cut, copy, and paste actions and marks a cut entry", async () => {
    const user = userEvent.setup();
    const operations: FileTreeOperation[] = [];
    render(
      <FileTree
        clipboard={{ kind: "cut", sourcePaths: ["notes/day.md"] }}
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );

    const day = screen.getByRole("treeitem", { name: "day.md" });
    expect(day).toHaveAttribute("data-clipboard", "cut");
    fireEvent.contextMenu(day);
    let actions = within(screen.getByRole("menu", { name: "day.md の操作" }));
    await user.click(actions.getByRole("menuitem", { name: "切り取り" }));

    fireEvent.contextMenu(day);
    actions = within(screen.getByRole("menu", { name: "day.md の操作" }));
    await user.click(actions.getByRole("menuitem", { name: "コピー" }));

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "notes" }));
    actions = within(screen.getByRole("menu", { name: "notes の操作" }));
    await user.click(actions.getByRole("menuitem", { name: "貼り付け" }));

    expect(operations).toEqual([
      { kind: "cut", sourcePaths: ["notes/day.md"] },
      { kind: "copy", sourcePaths: ["notes/day.md"] },
      { kind: "paste", parentPath: "notes" },
    ]);
  });

  test("maps Explorer clipboard keyboard shortcuts to the focused entry", () => {
    const operations: FileTreeOperation[] = [];
    render(
      <FileTree
        clipboard={{ kind: "copy", sourcePaths: ["readme.md"] }}
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );

    const day = screen.getByRole("treeitem", { name: "day.md" });
    day.focus();
    fireEvent.keyDown(day, { ctrlKey: true, key: "x" });
    fireEvent.keyDown(day, { ctrlKey: true, key: "c" });
    fireEvent.keyDown(day, { ctrlKey: true, key: "v" });

    expect(operations).toEqual([
      { kind: "cut", sourcePaths: ["notes/day.md"] },
      { kind: "copy", sourcePaths: ["notes/day.md"] },
      { kind: "paste", parentPath: "notes" },
    ]);
    const explorer = screen.getByRole("region", { name: "ファイル一覧" });
    explorer.focus();
    fireEvent.keyDown(explorer, { ctrlKey: true, key: "v" });
    expect(operations.at(-1)).toEqual({ kind: "paste", parentPath: "" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  test("opens Explorer root actions from the keyboard context-menu shortcut", () => {
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    const explorer = screen.getByRole("region", { name: "ファイル一覧" });
    expect(explorer).toHaveAttribute("tabindex", "0");
    explorer.focus();
    fireEvent.keyDown(explorer, { key: "F10", shiftKey: true });

    const actions = within(
      screen.getByRole("menu", { name: "ファイル一覧 の操作" }),
    );
    expect(
      actions.getByRole("menuitem", { name: "ファイルを作成" }),
    ).toHaveFocus();
  });

  test("portals the context menu and keeps it inside the viewport", async () => {
    const widthDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "innerWidth",
    );
    const heightDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "innerHeight",
    );
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 320,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 240,
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const isMenu = this.getAttribute("role") === "menu";
        const width = isMenu ? 200 : 0;
        const height = isMenu ? 180 : 0;
        return {
          bottom: height,
          height,
          left: 0,
          right: width,
          top: 0,
          width,
          x: 0,
          y: 0,
          toJSON: () => undefined,
        };
      });

    try {
      render(
        <FileTree
          entries={entries}
          selectedPath={null}
          showHidden={false}
          onOpen={() => undefined}
          onOperation={() => undefined}
        />,
      );

      fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }), {
        clientX: 310,
        clientY: 230,
      });
      const menu = screen.getByRole("menu", { name: "day.md の操作" });

      expect(menu.parentElement).toBe(document.body);
      await waitFor(() => {
        expect(menu).toHaveStyle({ left: "112px", top: "52px" });
      });
    } finally {
      rectSpy.mockRestore();
      if (widthDescriptor) {
        Object.defineProperty(window, "innerWidth", widthDescriptor);
      }
      if (heightDescriptor) {
        Object.defineProperty(window, "innerHeight", heightDescriptor);
      }
    }
  });

  test("closes a context menu when the user presses outside it", () => {
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    expect(screen.getByRole("menu", { name: "day.md の操作" })).toBeVisible();

    fireEvent.pointerDown(document.body);

    expect(screen.queryByRole("menu", { name: "day.md の操作" })).toBeNull();
  });

  test("moves focus through an open entry menu with conventional menu keys", async () => {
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
    const day = screen.getByRole("treeitem", { name: "day.md" });
    day.focus();
    fireEvent.contextMenu(day);
    const actions = within(screen.getByRole("menu", { name: "day.md の操作" }));
    const move = actions.getByRole("menuitem", {
      name: "名前変更・移動",
    });
    const trash = actions.getByRole("menuitem", { name: "ごみ箱へ移動" });
    expect(move).toHaveFocus();

    await user.keyboard("{ArrowDown}");
    expect(actions.getByRole("menuitem", { name: "複製" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(trash).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(move).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(trash).toHaveFocus();
    await user.keyboard("{Home}");
    expect(move).toHaveFocus();
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("menu", { name: "day.md の操作" })).toBeNull();
    expect(day).toHaveFocus();
  });

  test("keeps only one entry menu open and operates on the latest entry", async () => {
    const user = userEvent.setup();
    const operations: FileTreeOperation[] = [];
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    expect(screen.getByRole("menu", { name: "day.md の操作" })).toBeVisible();

    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "readme.md" }));
    expect(screen.queryByRole("menu", { name: "day.md の操作" })).toBeNull();
    const readmeActions = within(
      screen.getByRole("menu", { name: "readme.md の操作" }),
    );
    await user.click(
      readmeActions.getByRole("menuitem", { name: "ごみ箱へ移動" }),
    );

    expect(operations).toEqual([{ kind: "trash", path: "readme.md" }]);
  });

  test("shows only basenames for duplicate files while keeping accessible paths", () => {
    render(
      <FileTree
        entries={[
          ...entries,
          { path: "archive", type: "directory", hidden: false },
          { path: "day.md", type: "file", hidden: false, size: 7 },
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
    ).toHaveTextContent(/^day\.md$/);
    expect(
      screen.getByRole("treeitem", { name: "day.md（archive/day.md）" }),
    ).toHaveTextContent(/^day\.md$/);
    expect(
      screen.getByRole("treeitem", { name: "day.md（day.md）" }),
    ).toHaveTextContent(/^day\.md$/);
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

  test("uploads external files into directories, file parents, and the Explorer root", () => {
    const onUpload = vi.fn();
    const onOperation = vi.fn();
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={onOperation}
        onUpload={onUpload}
      />,
    );
    const files = [new File([new Uint8Array([0, 255, 128])], "raw.bin")];
    const dataTransfer = { types: ["Files"], files, dropEffect: "" };
    const folder = screen.getByRole("treeitem", { name: "notes" });
    const file = screen.getByRole("treeitem", { name: "day.md" });
    const root = screen.getByRole("tree");
    for (const [target, parent] of [
      [folder, "notes"],
      [file, "notes"],
      [root, ""],
    ] as const) {
      fireEvent.dragOver(target, { dataTransfer });
      expect(dataTransfer.dropEffect).toBe("copy");
      fireEvent.drop(target, { dataTransfer });
      expect(onUpload).toHaveBeenLastCalledWith(files, parent);
    }
    expect(onUpload).toHaveBeenCalledTimes(3);
    expect(onOperation).not.toHaveBeenCalled();
  });

  test.each(["notes", "day.md"])(
    "moves an entry into a directory when dropped on %s",
    (targetName) => {
      const operations: FileTreeOperation[] = [];
      const dataTransfer = {
        effectAllowed: "",
        dropEffect: "",
        setData: vi.fn(),
      };
      render(
        <FileTree
          entries={entries}
          selectedPath={null}
          showHidden={false}
          onOpen={() => undefined}
          onOperation={(operation) => operations.push(operation)}
        />,
      );

      const source = screen.getByRole("treeitem", { name: "readme.md" });
      const destination = screen.getByRole("treeitem", { name: "notes" });
      const target = within(
        screen.getByRole("treeitem", { name: targetName }),
      ).getByText(targetName, { exact: true });
      fireEvent.dragStart(source, { dataTransfer });
      fireEvent.dragOver(target, {
        dataTransfer,
      });

      expect(destination).toHaveAttribute("data-drop-target", "true");

      fireEvent.drop(target, {
        dataTransfer,
      });

      expect(operations).toEqual([
        {
          kind: "move",
          sourcePath: "readme.md",
          destinationPath: "notes/readme.md",
        },
      ]);
      expect(destination).not.toHaveAttribute("data-drop-target");
    },
  );

  test("keeps the drag source when dragover and drop happen before a render", () => {
    const operations: FileTreeOperation[] = [];
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );

    const source = screen.getByRole("treeitem", { name: "readme.md" });
    const destination = screen.getByRole("treeitem", { name: "notes" });
    act(() => {
      fireEvent.dragStart(source, { dataTransfer });
      fireEvent.dragOver(destination, { dataTransfer });
      fireEvent.drop(destination, { dataTransfer });
    });

    expect(operations).toEqual([
      {
        kind: "move",
        sourcePath: "readme.md",
        destinationPath: "notes/readme.md",
      },
    ]);
  });

  test.each(["blank space", "file row"])(
    "moves a nested entry to the Explorer root via %s",
    (targetKind) => {
      const operations: FileTreeOperation[] = [];
      const dataTransfer = {
        effectAllowed: "",
        dropEffect: "",
        setData: vi.fn(),
      };
      render(
        <FileTree
          entries={entries}
          selectedPath={null}
          showHidden={false}
          onOpen={() => undefined}
          onOperation={(operation) => operations.push(operation)}
        />,
      );

      fireEvent.dragStart(screen.getByRole("treeitem", { name: "day.md" }), {
        dataTransfer,
      });
      const explorer =
        targetKind === "blank space"
          ? screen.getByRole("region", { name: "ファイル一覧" })
          : screen.getByRole("treeitem", { name: "readme.md" });
      fireEvent.dragOver(explorer, { dataTransfer });
      expect(screen.getByRole("tree")).toHaveAttribute(
        "data-drop-target",
        "true",
      );
      fireEvent.drop(explorer, { dataTransfer });

      expect(operations).toEqual([
        {
          kind: "move",
          sourcePath: "notes/day.md",
          destinationPath: "day.md",
        },
      ]);
    },
  );

  test("does not offer invalid or no-op Explorer drops", () => {
    const operations: FileTreeOperation[] = [];
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );

    const notes = screen.getByRole("treeitem", { name: "notes" });
    const day = screen.getByRole("treeitem", { name: "day.md" });
    fireEvent.dragStart(notes, { dataTransfer });
    fireEvent.dragOver(notes, { dataTransfer });
    fireEvent.drop(notes, { dataTransfer });
    fireEvent.dragStart(notes, { dataTransfer });
    fireEvent.dragOver(day, { dataTransfer });
    fireEvent.drop(day, { dataTransfer });

    fireEvent.dragStart(day, { dataTransfer });
    fireEvent.dragOver(notes, { dataTransfer });
    fireEvent.drop(notes, { dataTransfer });

    expect(operations).toEqual([]);
    expect(notes).not.toHaveAttribute("data-drop-target");
  });

  test("does not bubble an invalid nested drop into an ancestor move", () => {
    const operations: FileTreeOperation[] = [];
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };
    render(
      <FileTree
        entries={[
          { path: "grand", type: "directory", hidden: false },
          { path: "grand/parent", type: "directory", hidden: false },
          {
            path: "grand/parent/child.md",
            type: "file",
            hidden: false,
          },
          { path: "grand/parent/file.md", type: "file", hidden: false },
        ]}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={(operation) => operations.push(operation)}
      />,
    );

    const child = screen.getByRole("treeitem", { name: "child.md" });
    fireEvent.dragStart(child, { dataTransfer });
    const currentParent = screen.getByRole("treeitem", { name: "parent" });
    fireEvent.dragOver(currentParent, { dataTransfer });
    fireEvent.drop(currentParent, { dataTransfer });

    fireEvent.dragStart(child, { dataTransfer });
    const file = screen.getByRole("treeitem", { name: "file.md" });
    fireEvent.dragOver(file, { dataTransfer });
    fireEvent.drop(file, { dataTransfer });

    expect(operations).toEqual([]);
  });

  test("shows recognizable icons for common Explorer entry kinds", () => {
    render(
      <FileTree
        entries={[
          ...entries,
          { path: "page.html", type: "file", hidden: false },
          { path: "photo.png", type: "file", hidden: false },
          { path: "guide.pdf", type: "file", hidden: false },
          { path: "archive.zip", type: "file", hidden: false },
        ]}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    const kinds = [
      ["notes", "directory"],
      ["readme.md", "markdown"],
      ["page.html", "html"],
      ["photo.png", "image"],
      ["guide.pdf", "pdf"],
      ["archive.zip", "file"],
    ] as const;
    for (const [name, kind] of kinds) {
      expect(
        screen
          .getByRole("treeitem", { name })
          .querySelector(`[data-file-kind="${kind}"]`),
      ).not.toBeNull();
    }
  });

  test("toggles all folders including descendants and persists their expansion", async () => {
    const user = userEvent.setup();
    const props = {
      entries: [
        ...entries,
        { path: "notes/nested", type: "directory" as const, hidden: false },
        { path: "notes/nested/deep.md", type: "file" as const, hidden: false },
      ],
      selectedPath: "notes/nested/deep.md",
      showHidden: false,
      onOpen: vi.fn(),
      onOperation: vi.fn(),
    };
    const first = render(<FileTree {...props} />);
    await user.click(screen.getByRole("treeitem", { name: "notes" }));
    await user.click(
      screen.getByRole("button", { name: "すべてのフォルダーを開く" }),
    );
    expect(screen.getByRole("treeitem", { name: "deep.md" })).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "すべてのフォルダーを閉じる" }),
    );
    expect(screen.queryByRole("treeitem", { name: "deep.md" })).toBeNull();
    expect(screen.getByRole("treeitem", { name: "notes" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    first.unmount();
    render(<FileTree {...props} />);
    expect(
      screen.getByRole("button", { name: "すべてのフォルダーを開く" }),
    ).toBeEnabled();
    await user.click(screen.getByRole("treeitem", { name: "notes" }));
    expect(screen.getByRole("treeitem", { name: "nested" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await user.click(
      screen.getByRole("button", { name: "隠しファイルを表示" }),
    );
    expect(screen.getByRole("treeitem", { name: ".obsidian" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await user.click(
      screen.getByRole("button", { name: "すべてのフォルダーを閉じる" }),
    );
    await user.click(
      screen.getByRole("button", { name: "すべてのフォルダーを開く" }),
    );
    expect(screen.getByRole("treeitem", { name: "deep.md" })).toBeVisible();
    expect(screen.getByRole("treeitem", { name: "app.json" })).toBeVisible();
    expect(props.onOpen).not.toHaveBeenCalled();
    expect(props.onOperation).not.toHaveBeenCalled();
  });

  test("disables the all-folders toggle when no folders exist", () => {
    render(
      <FileTree
        entries={[]}
        selectedPath={null}
        showHidden={false}
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );
    expect(
      screen.getByRole("button", { name: "すべてのフォルダーを開く" }),
    ).toBeDisabled();
  });

  test("persists hidden visibility and directory expansion on this device", async () => {
    const user = userEvent.setup();
    const first = render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "隠しファイルを表示" }),
    );
    await user.click(screen.getByRole("treeitem", { name: "notes" }));
    first.unmount();

    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    expect(
      screen.getByRole("button", { name: "隠しファイルを表示" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("treeitem", { name: ".obsidian" })).toBeNull();
    expect(screen.getByRole("treeitem", { name: "notes" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  test("restores collapsed directories after an asynchronous tree load", async () => {
    const user = userEvent.setup();
    const first = render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );
    await user.click(screen.getByRole("treeitem", { name: "notes" }));
    first.unmount();

    const second = render(
      <FileTree
        entries={[]}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );
    second.rerender(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    expect(screen.getByRole("treeitem", { name: "notes" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  test("forgets collapsed state after a directory is removed and recreated", async () => {
    const user = userEvent.setup();
    const view = render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );
    await user.click(screen.getByRole("treeitem", { name: "notes" }));

    view.rerender(
      <FileTree
        entries={entries.filter((entry) => !entry.path.startsWith("notes"))}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );
    view.rerender(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    expect(screen.getByRole("treeitem", { name: "notes" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  test("sorts files and symlinks by name, newest update, or file type and persists the choice", async () => {
    const user = userEvent.setup();
    const sortableEntries = [
      {
        path: "aa-undated.md",
        type: "file" as const,
        hidden: false,
      },
      {
        path: "z.md",
        type: "file" as const,
        hidden: false,
        updatedAt: "2026-08-30T03:00:00.000Z",
      },
      {
        path: "a.txt",
        type: "symlink" as const,
        hidden: false,
        updatedAt: "2026-08-30T01:00:00.000Z",
      },
      {
        path: "m.html",
        type: "file" as const,
        hidden: false,
        updatedAt: "2026-08-30T02:00:00.000Z",
      },
      {
        path: "zebra",
        type: "file" as const,
        hidden: false,
        updatedAt: "2026-08-30T00:00:00.000Z",
      },
      {
        path: "alpha",
        type: "file" as const,
        hidden: false,
        updatedAt: "2026-08-30T04:00:00.000Z",
      },
    ];
    const first = render(
      <FileTree
        entries={sortableEntries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );
    const labels = () =>
      screen.getAllByRole("treeitem").map((entry) => entry.textContent);

    expect(labels()).toEqual([
      "a.txt",
      "aa-undated.md",
      "alpha",
      "m.html",
      "z.md",
      "zebra",
    ]);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "並べ替え" }),
      "updated",
    );
    expect(labels()).toEqual([
      "alpha",
      "z.md",
      "m.html",
      "a.txt",
      "zebra",
      "aa-undated.md",
    ]);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "並べ替え" }),
      "type",
    );
    expect(labels()).toEqual([
      "alpha",
      "zebra",
      "m.html",
      "aa-undated.md",
      "z.md",
      "a.txt",
    ]);
    first.unmount();

    render(
      <FileTree
        entries={sortableEntries}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    expect(screen.getByRole("combobox", { name: "並べ替え" })).toHaveValue(
      "type",
    );
    expect(labels()).toEqual([
      "alpha",
      "zebra",
      "m.html",
      "aa-undated.md",
      "z.md",
      "a.txt",
    ]);
  });

  test("sorts children independently inside each directory", async () => {
    const user = userEvent.setup();
    render(
      <FileTree
        entries={[
          { path: "notes", type: "directory", hidden: false },
          {
            path: "notes/old.md",
            type: "file",
            hidden: false,
            updatedAt: "2026-08-29T01:00:00.000Z",
          },
          {
            path: "notes/new.md",
            type: "file",
            hidden: false,
            updatedAt: "2026-08-30T01:00:00.000Z",
          },
        ]}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    await user.selectOptions(
      screen.getByRole("combobox", { name: "並べ替え" }),
      "updated",
    );

    const children = within(
      screen.getByRole("treeitem", { name: "notes" }),
    ).getAllByRole("treeitem");
    expect(children.map((entry) => entry.textContent)).toEqual([
      "new.md",
      "old.md",
    ]);
  });

  test("sorts directories by name even when their names contain dots", async () => {
    const user = userEvent.setup();
    render(
      <FileTree
        entries={[
          { path: "alpha.z", type: "directory", hidden: false },
          { path: "zulu.a", type: "directory", hidden: false },
        ]}
        selectedPath={null}
        showHidden
        onOpen={() => undefined}
        onOperation={() => undefined}
      />,
    );

    await user.selectOptions(
      screen.getByRole("combobox", { name: "並べ替え" }),
      "type",
    );

    expect(
      screen
        .getAllByRole("treeitem")
        .map((entry) => entry.getAttribute("aria-label")),
    ).toEqual(["alpha.z", "zulu.a"]);
  });

  test("opens an entry menu after a touch long press without opening the file", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={onOpen}
        onOperation={() => undefined}
      />,
    );
    const day = screen.getByRole("treeitem", { name: "day.md" });

    fireEvent.pointerDown(day, {
      pointerType: "touch",
      clientX: 40,
      clientY: 80,
    });
    act(() => vi.advanceTimersByTime(550));
    fireEvent.pointerUp(day, { pointerType: "touch" });
    fireEvent.click(day);

    expect(screen.getByRole("menu", { name: "day.md の操作" })).toBeVisible();
    expect(onOpen).not.toHaveBeenCalled();
  });

  test("does not open an entry menu for a short tap or a moved touch", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={onOpen}
        onOperation={() => undefined}
      />,
    );
    const day = screen.getByRole("treeitem", { name: "day.md" });

    fireEvent.pointerDown(day, {
      pointerType: "touch",
      clientX: 40,
      clientY: 80,
    });
    act(() => vi.advanceTimersByTime(549));
    fireEvent.pointerUp(day, { pointerType: "touch" });
    fireEvent.click(day);

    expect(screen.queryByRole("menu", { name: "day.md の操作" })).toBeNull();
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(day, {
      pointerType: "touch",
      clientX: 40,
      clientY: 80,
    });
    fireEvent.pointerMove(day, {
      pointerType: "touch",
      clientX: 51,
      clientY: 80,
    });
    act(() => vi.advanceTimersByTime(550));

    expect(screen.queryByRole("menu", { name: "day.md の操作" })).toBeNull();
  });

  test("does not suppress a later tap when long press produced no click", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    render(
      <FileTree
        entries={entries}
        selectedPath={null}
        showHidden
        onOpen={onOpen}
        onOperation={() => undefined}
      />,
    );
    const day = screen.getByRole("treeitem", { name: "day.md" });
    fireEvent.pointerDown(day, {
      pointerType: "touch",
      clientX: 40,
      clientY: 80,
    });
    act(() => vi.advanceTimersByTime(550));
    fireEvent.pointerUp(day, { pointerType: "touch" });
    fireEvent.click(
      within(screen.getByRole("menu", { name: "day.md の操作" })).getByRole(
        "menuitem",
        { name: "名前変更・移動" },
      ),
    );

    fireEvent.click(day);

    expect(onOpen).toHaveBeenCalledWith("notes/day.md");
  });
});
