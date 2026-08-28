// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "fake-indexeddb/auto";
import { describe, expect, test, vi } from "vitest";
import "../test/setup";
import { NetworkError } from "../api/client";
import type { BrowserApi } from "../app";
import {
  DatabaseUpgradeBlockedError,
  deleteSlateDatabase,
  openSlateDatabase,
} from "../storage/database";
import { ConflictPanel } from "./conflict-panel";
import {
  BrowserSyncTransport,
  StoragePersistenceStatus,
  SyncProvider,
  type SyncServices,
  UpdateBanner,
  useSyncServices,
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

let capturedSyncServices: SyncServices | null = null;

function RecoveryProbe() {
  const services = useSyncServices();
  capturedSyncServices = services;
  return (
    <output aria-label="復旧編集">
      {services?.staleRecoveries
        ?.map((recovery) => `${recovery.requestedPath}:${recovery.content}`)
        .join("|") ?? "none"}
    </output>
  );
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

  test("restores persisted stale-path claims and counts them as pending update work", async () => {
    const databaseName = `slate-provider-stale-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    await database.put("settings", {
      key: "mutationClaim:draft:note.md",
      value: {
        claimId: "draft:note.md",
        kind: "draft",
        requestedPath: "note.md",
        effectivePath: "note.md",
        baseRevision: "revision-1",
        errorCode: "stale_mutation_path",
        payload: {
          path: "note.md",
          revision: 2,
          baseRevision: "revision-1",
          content: "literal restored after restart",
          updatedAt: 2,
        },
      },
    });
    database.close();
    const worker = { postMessage: vi.fn() };
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: {},
        addEventListener: vi.fn(),
        register: async () => ({
          waiting: worker,
          addEventListener: vi.fn(),
        }),
      },
    });
    const view = render(
      <SyncProvider
        api={transportApi(async () => Promise.reject())}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );

    expect(
      await screen.findByRole("status", { name: "復旧編集" }),
    ).toHaveTextContent("note.md:literal restored after restart");
    expect(
      await screen.findByRole("button", { name: "更新を適用" }),
    ).toBeDisabled();

    view.unmount();
    await deleteSlateDatabase(databaseName);
  });

  test("reapplies, copies, and discards stale claims while retaining a failed recovery", async () => {
    const databaseName = `slate-provider-recovery-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    const draftClaim = (path: string, content: string) => ({
      claimId: `draft:${path}`,
      kind: "draft" as const,
      requestedPath: path,
      effectivePath: path,
      baseRevision: "revision-1",
      errorCode: "stale_mutation_path" as const,
      payload: {
        path,
        revision: 2,
        baseRevision: "revision-1",
        content,
        updatedAt: 2,
      },
    });
    for (const [path, content] of [
      ["reapply.md", "reapply literal"],
      ["copy.md", "copy literal"],
      ["failed.md", "failed literal"],
    ] as const) {
      await database.put("settings", {
        key: `mutationClaim:draft:${path}`,
        value: draftClaim(path, content),
      });
    }
    await database.put("settings", {
      key: "mutationClaim:pending:discard-operation",
      value: {
        claimId: "discard-operation",
        kind: "pending",
        requestedPath: "discard.md",
        effectivePath: "discard.md",
        baseRevision: "revision-1",
        errorCode: "stale_mutation_path",
        payload: {
          operationId: "discard-operation",
          path: "discard.md",
          baseRevision: "revision-1",
          content: "discard literal",
          createdAt: 2,
        },
      },
    });
    database.close();
    const saveRequests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const baseApi = transportApi(async (request) => {
      saveRequests.push(request);
      return {
        operationId: request.operationId,
        kind: "save",
        path: request.path,
        replayed: false,
        warnings: [],
        revision: "saved-revision",
      };
    });
    const api: BrowserApi = {
      ...baseApi,
      createFile: async (request) => {
        if (request.path === "failed-copy.md") {
          throw new Error("copy failed");
        }
        return baseApi.createFile(request);
      },
    };
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: {},
        addEventListener: vi.fn(),
        register: async () => ({ waiting: null, addEventListener: vi.fn() }),
      },
    });
    capturedSyncServices = null;
    const view = render(
      <SyncProvider
        api={api}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(4),
    );
    const services = capturedSyncServices as SyncServices | null;
    if (!services) throw new Error("sync services unavailable");

    let reapplied:
      | Awaited<ReturnType<SyncServices["recoverStaleMutation"]>>
      | undefined;
    await act(async () => {
      reapplied = await services.recoverStaleMutation({
        claimId: "draft:reapply.md",
        kind: "draft",
        mode: "reapply",
        destinationPath: "current.md",
      });
    });
    expect(reapplied).toMatchObject({
      path: "current.md",
      content: "reapply literal",
      revision: "saved-revision",
    });
    expect(saveRequests).toEqual([
      expect.objectContaining({
        path: "current.md",
        content: "reapply literal",
      }),
    ]);

    let copied:
      | Awaited<ReturnType<SyncServices["recoverStaleMutation"]>>
      | undefined;
    await act(async () => {
      copied = await services.recoverStaleMutation({
        claimId: "draft:copy.md",
        kind: "draft",
        mode: "copy",
        destinationPath: "copied.md",
      });
    });
    expect(copied).toMatchObject({
      path: "copied.md",
      content: "copy literal",
      revision: "server-2",
    });

    await expect(
      services.recoverStaleMutation({
        claimId: "draft:failed.md",
        kind: "draft",
        mode: "copy",
        destinationPath: "failed-copy.md",
      }),
    ).rejects.toThrow("copy failed");
    await act(async () => {
      await services.discardStaleMutation("discard-operation", "pending");
    });

    const reopened = await openSlateDatabase(databaseName);
    const staleClaims = (await reopened.getAll("settings")).filter(
      (record) =>
        record.key.startsWith("mutationClaim:") &&
        typeof record.value === "object" &&
        record.value.errorCode === "stale_mutation_path",
    );
    expect(staleClaims).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          payload: expect.objectContaining({ content: "failed literal" }),
        }),
      }),
    ]);
    reopened.close();
    view.unmount();
    await deleteSlateDatabase(databaseName);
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
