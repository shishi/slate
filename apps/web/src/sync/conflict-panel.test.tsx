// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import "fake-indexeddb/auto";
import { describe, expect, test, vi } from "vitest";
import "../test/setup";
import { NetworkError } from "../api/client";
import type { BrowserApi } from "../app";
import {
  DatabaseUpgradeBlockedError,
  openSlateDatabase,
} from "../storage/database";
import { ConflictPanel } from "./conflict-panel";
import {
  BrowserSyncTransport,
  StoragePersistenceStatus,
  SyncProvider,
  UpdateBanner,
} from "./sync-provider";

const conflict = {
  operationId: "operation-1",
  path: "note.md",
  baseRevision: "base-1",
  localValue: "local literal <value>\nsecond line",
  serverValue: "server literal & value\nsecond line",
  serverRevision: "server-2",
  createdAt: 1,
};

function literalValue(name: string): string | null | undefined {
  return screen.getByRole("region", { name }).querySelector("pre")?.textContent;
}

function transportApi(saveText: BrowserApi["saveText"]): BrowserApi {
  return {
    getTree: async () => ({ entries: [] }),
    readFile: async () => ({
      kind: "text",
      content: "server literal",
      revision: "server-2",
      size: 14,
      encoding: "utf-8",
      bom: false,
      newline: "lf",
    }),
    getScanStatus: async () => ({
      status: "complete",
      progress: { completed: 0, total: 0 },
      issues: [],
      limitations: [],
    }),
    startScan: async () => ({
      status: "complete",
      progress: { completed: 0, total: 0 },
      issues: [],
      limitations: [],
    }),
    saveText,
    createFile: async (request) => ({
      operationId: request.operationId,
      kind: "create_file",
      path: request.path,
      replayed: false,
      warnings: [],
    }),
    createDirectory: async (request) => ({
      operationId: request.operationId,
      kind: "create_directory",
      path: request.path,
      replayed: false,
      warnings: [],
    }),
    moveEntry: async (request) => ({
      operationId: request.operationId,
      kind: "move",
      path: request.destinationPath,
      replayed: false,
      warnings: [],
    }),
    duplicateEntry: async (request) => ({
      operationId: request.operationId,
      kind: "duplicate",
      path: request.destinationPath,
      replayed: false,
      warnings: [],
    }),
    trashEntry: async (request) => ({
      operationId: request.operationId,
      kind: "trash",
      path: request.path,
      replayed: false,
      warnings: [],
    }),
  };
}

describe("ConflictPanel", () => {
  test("shows both literal values without selecting a resolution", () => {
    const keepLocal = vi.fn();
    const useServer = vi.fn();
    render(
      <ConflictPanel
        conflict={conflict}
        onClose={() => undefined}
        onKeepLocal={keepLocal}
        onUseServer={useServer}
      />,
    );

    expect(literalValue("ローカル版")).toBe(conflict.localValue);
    expect(literalValue("サーバー版")).toBe(conflict.serverValue);
    expect(keepLocal).not.toHaveBeenCalled();
    expect(useServer).not.toHaveBeenCalled();
  });

  test("requires explicit activation for either resolution", () => {
    const keepLocal = vi.fn();
    const useServer = vi.fn();
    render(
      <ConflictPanel
        conflict={conflict}
        onClose={() => undefined}
        onKeepLocal={keepLocal}
        onUseServer={useServer}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "ローカル版を保持" }));
    expect(keepLocal).toHaveBeenCalledWith(conflict);
    expect(useServer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "サーバー版を使用" }));
    expect(useServer).toHaveBeenCalledWith(conflict);
  });

  test("closing does not resolve or delete either value", () => {
    const close = vi.fn();
    const keepLocal = vi.fn();
    const useServer = vi.fn();
    render(
      <ConflictPanel
        conflict={conflict}
        onClose={close}
        onKeepLocal={keepLocal}
        onUseServer={useServer}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));

    expect(close).toHaveBeenCalledOnce();
    expect(keepLocal).not.toHaveBeenCalled();
    expect(useServer).not.toHaveBeenCalled();
    expect(literalValue("ローカル版")).toBe(conflict.localValue);
    expect(literalValue("サーバー版")).toBe(conflict.serverValue);
  });
});

describe("UpdateBanner", () => {
  test("prompts without applying an update while work is pending", () => {
    const apply = vi.fn();
    const view = render(
      <UpdateBanner
        hasPendingWork={true}
        onApply={apply}
        updateAvailable={true}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("更新を利用できます");
    expect(screen.getByRole("button", { name: "更新を適用" })).toBeDisabled();
    expect(apply).not.toHaveBeenCalled();

    view.rerender(
      <UpdateBanner
        hasPendingWork={false}
        onApply={apply}
        updateAvailable={true}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "更新を適用" }));
    expect(apply).toHaveBeenCalledOnce();
  });
});

describe("StoragePersistenceStatus", () => {
  test("surfaces whether the browser granted durable storage", () => {
    const view = render(<StoragePersistenceStatus persistent={false} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "永続ストレージ: 未許可",
    );

    view.rerender(<StoragePersistenceStatus persistent={true} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "永続ストレージ: 有効",
    );
  });
});

describe("SyncProvider", () => {
  test("shows a blocked-upgrade recovery action and retries database initialization", async () => {
    let attempts = 0;
    const databaseName = `slate-provider-retry-${crypto.randomUUID()}`;
    const openDatabase = async () => {
      attempts += 1;
      if (attempts === 1) throw new DatabaseUpgradeBlockedError();
      return openSlateDatabase(databaseName);
    };
    const view = render(
      <SyncProvider
        api={transportApi(async () => Promise.reject())}
        openDatabase={openDatabase}
      >
        <p>同期サービス準備完了</p>
      </SyncProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "別の Slate タブを閉じてから再試行してください。",
    );
    fireEvent.click(screen.getByRole("button", { name: "再試行" }));

    expect(await screen.findByText("同期サービス準備完了")).toBeVisible();
    expect(attempts).toBe(2);
    view.unmount();
  });
});

describe("BrowserSyncTransport", () => {
  test.each([
    {
      name: "network",
      saveText: async () => {
        throw new NetworkError(new TypeError("fetch failed"));
      },
      expected: { status: "failed", kind: "network" },
    },
    {
      name: "server",
      saveText: async () => {
        throw { status: 503 };
      },
      expected: { status: "failed", kind: "server" },
    },
    {
      name: "protocol",
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
        operationId: request.operationId,
        kind: "save" as const,
        path: request.path,
        replayed: false,
        warnings: [],
      }),
      expected: { status: "failed", kind: "protocol" },
    },
    {
      name: "implementation",
      saveText: async () => {
        throw new TypeError("implementation failure");
      },
      expected: { status: "failed", kind: "protocol" },
    },
  ])(
    "classifies $name failures at the HTTP boundary",
    async ({ saveText, expected }) => {
      const transport = new BrowserSyncTransport(transportApi(saveText));

      await expect(
        transport.save({
          operationId: "stable-operation",
          path: "note.md",
          baseRevision: "server-1",
          content: "local literal",
          createdAt: 1,
        }),
      ).resolves.toEqual(expected);
    },
  );
});
