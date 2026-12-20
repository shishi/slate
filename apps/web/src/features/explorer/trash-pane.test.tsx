import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import { NetworkError, PendingMutationError } from "../../api/client";
import type { OperationResult, TrashListResponse } from "../../api/generated";
import { TrashPane } from "./trash-pane";

const listed: TrashListResponse = {
  items: [
    {
      trashId: "trash-note",
      originalPath: "notes/note.md",
      trashedAt: "2026-08-31T01:02:03.000Z",
      type: "file",
      size: 12,
      revision: "revision-1",
    },
  ],
};

function restored(path: string): OperationResult {
  return {
    operationId: "restore-1",
    kind: "restore",
    path,
    destinationPath: path,
    originalPath: "notes/note.md",
    trashId: "trash-note",
    replayed: false,
    warnings: [],
  };
}

describe("TrashPane", () => {
  test("groups files without extensions together in type order", async () => {
    localStorage.removeItem("slate.trash.preferences.v1");
    const user = userEvent.setup();
    render(
      <TrashPane
        listTrash={async () => ({
          items: ["LICENSE", "a.md", "README", "z.txt"].map((name) => ({
            trashId: name,
            originalPath: name,
            type: "file",
            revision: name,
          })),
        })}
        onRestored={vi.fn()}
        purgeTrash={vi.fn()}
        restoreTrash={vi.fn()}
      />,
    );
    await screen.findByRole("option", { name: "LICENSELICENSE" });
    await user.selectOptions(screen.getByRole("combobox"), "type");
    expect(
      within(screen.getByRole("listbox"))
        .getAllByRole("option")
        .map((row) => row.querySelector("strong")?.textContent),
    ).toEqual(["LICENSE", "README", "a.md", "z.txt"]);
    localStorage.removeItem("slate.trash.preferences.v1");
  });

  test("sorts by name, deletion time, or type and remembers the choice", async () => {
    const user = userEvent.setup();
    const sortPreferenceKey = "slate.trash.preferences.v1";
    const explorerPreferenceKey = "slate.explorer.preferences.v1";
    const explorerPreferences = JSON.stringify({
      showHidden: false,
      sortOrder: "updated",
    });
    localStorage.removeItem(sortPreferenceKey);
    localStorage.setItem(explorerPreferenceKey, explorerPreferences);
    const items: TrashListResponse["items"] = [
      {
        trashId: "trash-c-folder",
        originalPath: "notes/c-folder",
        trashedAt: "2026-08-31T01:02:03.500Z",
        type: "directory",
        revision: "revision-c",
      },
      {
        trashId: "trash-z-oldest",
        originalPath: "notes/z-oldest.md",
        trashedAt: "2026-08-31T01:02:03.000Z",
        type: "file",
        revision: "revision-z",
      },
      {
        trashId: "trash-a-middle",
        originalPath: "notes/a-middle.txt",
        trashedAt: "2026-08-31T01:02:04.000Z",
        type: "file",
        revision: "revision-a",
      },
      {
        trashId: "trash-m-newest",
        originalPath: "notes/m-newest.md",
        trashedAt: "2026-08-31T01:02:05.000Z",
        type: "file",
        revision: "revision-m",
      },
      {
        trashId: "trash-b-unknown-time",
        originalPath: "notes/b-unknown.md",
        type: "file",
        revision: "revision-b",
      },
      {
        trashId: "trash-z-folder-unknown-time",
        originalPath: "notes/z-folder",
        type: "directory",
        revision: "revision-folder-z",
      },
    ];
    const listTrash = vi.fn(async () => ({ items }));
    const restoreTrash = vi.fn(async () => restored("notes/a-middle.txt"));
    const readFile = vi.fn(async () => ({
      kind: "text" as const,
      content: "selected preview remains open",
      revision: "revision-a",
      size: 33,
    }));
    const props = {
      listTrash,
      listTree: async () => ({ entries: [] }),
      onRestored: vi.fn(),
      purgeTrash: vi.fn(async () => restored("notes/a-middle.txt")),
      readFile,
      restoreTrash,
    };
    const names = () =>
      within(screen.getByRole("listbox", { name: "ごみ箱の項目" }))
        .getAllByRole("option")
        .map((row) => row.querySelector("strong")?.textContent);

    const first = render(<TrashPane {...props} />);
    await screen.findByText("m-newest.md");
    const sort = screen.getByRole("combobox", { name: "並べ替え" });
    expect(sort).toHaveValue("deleted");
    expect(names()).toEqual([
      "m-newest.md",
      "a-middle.txt",
      "c-folder",
      "z-oldest.md",
      "b-unknown.md",
      "z-folder",
    ]);
    const datedRow = screen.getByRole("option", { name: /m-newest\.md/ });
    const time = datedRow.querySelector("time");
    expect(time).toHaveAttribute("datetime", "2026-08-31T01:02:05.000Z");
    expect(time).toHaveTextContent(
      new Date("2026-08-31T01:02:05.000Z").toLocaleString("ja-JP"),
    );

    await user.selectOptions(sort, "name");
    expect(names()).toEqual([
      "c-folder",
      "z-folder",
      "a-middle.txt",
      "b-unknown.md",
      "m-newest.md",
      "z-oldest.md",
    ]);

    await user.click(screen.getByRole("option", { name: /a-middle\.txt/ }));
    const preview = await screen.findByRole("dialog", { name: "ごみ箱の内容" });
    expect(preview).toHaveTextContent("selected preview remains open");
    await user.selectOptions(sort, "type");
    expect(
      screen.getByRole("dialog", { name: "ごみ箱の内容" }),
    ).toHaveTextContent("selected preview remains open");
    await user.click(screen.getByRole("button", { name: "表示を更新" }));
    await waitFor(() => expect(listTrash).toHaveBeenCalledTimes(2));
    expect(
      screen.getByRole("dialog", { name: "ごみ箱の内容" }),
    ).toHaveTextContent("selected preview remains open");
    expect(localStorage.getItem(explorerPreferenceKey)).toBe(
      explorerPreferences,
    );
    expect(names()).toEqual([
      "c-folder",
      "z-folder",
      "b-unknown.md",
      "m-newest.md",
      "z-oldest.md",
      "a-middle.txt",
    ]);
    expect(
      screen.getByRole("option", { name: /a-middle\.txt/ }),
    ).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByRole("button", { name: "閉じる" }));
    await user.click(screen.getByRole("button", { name: "元の場所へ復元" }));
    await waitFor(() =>
      expect(restoreTrash).toHaveBeenCalledWith(
        "trash-a-middle",
        "revision-a",
        undefined,
        "notes/a-middle.txt",
      ),
    );

    first.unmount();
    render(<TrashPane {...props} />);
    await screen.findByText("a-middle.txt");
    expect(screen.getByRole("combobox", { name: "並べ替え" })).toHaveValue(
      "type",
    );
    expect(names()).toEqual([
      "c-folder",
      "z-folder",
      "b-unknown.md",
      "m-newest.md",
      "z-oldest.md",
      "a-middle.txt",
    ]);
    localStorage.removeItem(sortPreferenceKey);
    localStorage.removeItem(explorerPreferenceKey);
  });

  test("reports a retained purge request as unconfirmed after explicit confirmation", async () => {
    const user = userEvent.setup();
    const purge = vi
      .fn()
      .mockRejectedValue(new PendingMutationError("retained-purge"));
    render(
      <TrashPane
        listTrash={async () => listed}
        onRestored={vi.fn()}
        purgeTrash={purge}
        restoreTrash={async () => restored("notes/note.md")}
      />,
    );
    await screen.findByText("note.md");
    await user.click(screen.getByRole("button", { name: "完全に削除" }));
    expect(purge).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "完全削除を実行" }));
    expect(
      await screen.findByText(/操作の結果を確認できていません/),
    ).toBeVisible();
    expect(purge).toHaveBeenCalledTimes(1);
  });

  test("does not claim a request was retained when only the initial Trash listing failed", async () => {
    render(
      <TrashPane
        listTrash={async () => {
          throw new NetworkError(new TypeError("offline"));
        }}
        onRestored={vi.fn()}
        purgeTrash={vi.fn()}
        restoreTrash={async () => restored("notes/note.md")}
      />,
    );
    await screen.findByText("ごみ箱の一覧を取得できませんでした。");
    expect(
      screen.queryByText(/要求は端末に保持しています/),
    ).not.toBeInTheDocument();
  });
  test("restores the selected entry to its original path", async () => {
    const user = userEvent.setup();
    const restoreTrash = vi.fn(async () => restored("notes/note.md"));
    const onRestored = vi.fn();
    render(
      <TrashPane
        listTrash={async () => listed}
        onRestored={onRestored}
        purgeTrash={async () => restored("notes/note.md")}
        restoreTrash={restoreTrash}
      />,
    );

    expect(await screen.findByText("note.md")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "元の場所へ復元" }));

    await waitFor(() =>
      expect(restoreTrash).toHaveBeenCalledWith(
        "trash-note",
        "revision-1",
        undefined,
        "notes/note.md",
      ),
    );
    expect(onRestored).toHaveBeenCalledWith(restored("notes/note.md"));
  });

  test("asks for an alternate path when the original path is occupied", async () => {
    const user = userEvent.setup();
    const restoreTrash = vi
      .fn()
      .mockRejectedValueOnce({ code: "destination_exists" })
      .mockResolvedValueOnce(restored("recovered/note.md"));
    render(
      <TrashPane
        listTrash={async () => listed}
        onRestored={() => {}}
        purgeTrash={async () => restored("notes/note.md")}
        restoreTrash={restoreTrash}
      />,
    );

    await screen.findByText("note.md");
    await user.click(screen.getByRole("button", { name: "元の場所へ復元" }));
    const input = await screen.findByRole("textbox", { name: "復元先" });
    expect(input).toHaveValue("notes/note.md");
    await user.clear(input);
    await user.type(input, "recovered/note.md");
    await user.click(screen.getByRole("button", { name: "この場所へ復元" }));

    await waitFor(() =>
      expect(restoreTrash).toHaveBeenLastCalledWith(
        "trash-note",
        "revision-1",
        "recovered/note.md",
        "notes/note.md",
      ),
    );
  });

  test("requires explicit confirmation before permanently deleting one entry", async () => {
    const user = userEvent.setup();
    const listTrash = vi.fn(async () => listed);
    const purgeTrash = vi.fn(async () => ({
      ...restored("notes/note.md"),
      kind: "purge" as const,
    }));
    render(
      <TrashPane
        listTrash={listTrash}
        onRestored={() => {}}
        purgeTrash={purgeTrash}
        restoreTrash={async () => restored("notes/note.md")}
      />,
    );

    await screen.findByText("note.md");
    await user.click(screen.getByRole("button", { name: "完全に削除" }));
    expect(purgeTrash).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "完全削除を実行" }));

    await waitFor(() =>
      expect(purgeTrash).toHaveBeenCalledWith("trash-note", "revision-1"),
    );
    expect(listTrash).toHaveBeenCalledTimes(2);
  });

  test("keeps a permanent-delete confirmation bound to the item that opened it", async () => {
    const user = userEvent.setup();
    const purgeTrash = vi.fn(async () => ({
      ...restored("notes/first.md"),
      kind: "purge" as const,
    }));
    render(
      <TrashPane
        listTrash={async () => ({
          items: [
            {
              trashId: "trash-first",
              originalPath: "notes/first.md",
              type: "file",
              revision: "revision-first",
            },
            {
              trashId: "trash-second",
              originalPath: "notes/second.md",
              type: "file",
              revision: "revision-second",
            },
          ],
        })}
        onRestored={() => {}}
        purgeTrash={purgeTrash}
        restoreTrash={async () => restored("notes/first.md")}
      />,
    );

    await screen.findByText("first.md");
    await user.click(screen.getByRole("button", { name: "完全に削除" }));
    await user.click(screen.getByRole("option", { name: /second\.md/ }));
    expect(
      screen.getByRole("dialog", { name: "完全削除の確認" }),
    ).toHaveTextContent("notes/first.md");
    await user.click(screen.getByRole("button", { name: "完全削除を実行" }));

    await waitFor(() =>
      expect(purgeTrash).toHaveBeenCalledWith("trash-first", "revision-first"),
    );
  });

  test("does not call the trash empty when the list cannot be loaded", async () => {
    render(
      <TrashPane
        listTrash={async () => {
          throw new Error("server_unavailable");
        }}
        onRestored={vi.fn()}
        purgeTrash={vi.fn()}
        restoreTrash={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByText("ごみ箱は空です")).toBeNull();
    expect(screen.queryByText("0件")).toBeNull();
  });
});
