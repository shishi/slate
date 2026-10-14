import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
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
});
