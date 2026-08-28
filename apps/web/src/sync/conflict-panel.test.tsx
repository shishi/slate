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

  test.each([
    {
      name: "server",
      saveText: async () => {
        throw { status: 503 };
      },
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
    },
    {
      name: "conflict",
      saveText: async () => {
        throw { status: 409 };
      },
    },
  ])(
    "rejects a $name reapply and retains both its stale claim and literal operation",
    async ({ name, saveText }) => {
      const databaseName = `slate-provider-reapply-${name}-${crypto.randomUUID()}`;
      const database = await openSlateDatabase(databaseName);
      await database.put("settings", {
        key: "mutationClaim:draft:stale.md",
        value: {
          claimId: "draft:stale.md",
          kind: "draft",
          generation: 7,
          requestedPath: "stale.md",
          effectivePath: "stale.md",
          baseRevision: "stale-1",
          errorCode: "stale_mutation_path",
          payload: {
            path: "stale.md",
            revision: 7,
            baseRevision: "stale-1",
            content: `${name} literal`,
            updatedAt: 7,
          },
        },
      });
      database.close();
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
          api={transportApi(saveText)}
          openDatabase={() => openSlateDatabase(databaseName)}
        >
          <RecoveryProbe />
        </SyncProvider>,
      );
      await waitFor(() =>
        expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
      );
      const services = capturedSyncServices as SyncServices | null;
      if (!services) throw new Error("sync services unavailable");

      let settlement: PromiseSettledResult<unknown> | undefined;
      await act(async () => {
        [settlement] = await Promise.allSettled([
          services.recoverStaleMutation({
            claimId: "draft:stale.md",
            kind: "draft",
            mode: "reapply",
            destinationPath: "current.md",
          }),
        ]);
      });
      const reopened = await openSlateDatabase(databaseName);
      const claim = await reopened.get(
        "settings",
        "mutationClaim:draft:stale.md",
      );
      const pending = await reopened.getAll("pendingOperations");
      const conflicts = await reopened.getAll("conflicts");
      reopened.close();
      view.unmount();
      await deleteSlateDatabase(databaseName);

      expect(settlement?.status).toBe("rejected");
      expect(claim).toMatchObject({
        value: expect.objectContaining({
          generation: 7,
          payload: expect.objectContaining({ content: `${name} literal` }),
        }),
      });
      expect([...pending, ...conflicts]).toEqual([
        expect.objectContaining(
          name === "conflict"
            ? { localValue: `${name} literal` }
            : { content: `${name} literal` },
        ),
      ]);
    },
  );

  test("retries a network-failed reapply after restart with the same idempotent operation ID", async () => {
    const databaseName = `slate-provider-reapply-restart-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    await database.put("settings", {
      key: "mutationClaim:draft:restart.md",
      value: {
        claimId: "draft:restart.md",
        kind: "draft",
        generation: 11,
        requestedPath: "restart.md",
        effectivePath: "restart.md",
        baseRevision: "stale-1",
        errorCode: "stale_mutation_path",
        payload: {
          path: "restart.md",
          revision: 11,
          baseRevision: "stale-1",
          content: "literal across restart",
          updatedAt: 11,
        },
      },
    });
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: {},
        addEventListener: vi.fn(),
        register: async () => ({ waiting: null, addEventListener: vi.fn() }),
      },
    });
    const operationIds: string[] = [];
    capturedSyncServices = null;
    const firstView = render(
      <SyncProvider
        api={transportApi(async (request) => {
          operationIds.push(request.operationId);
          throw new NetworkError(new TypeError("offline"));
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const firstServices = capturedSyncServices as SyncServices | null;
    if (!firstServices) throw new Error("first sync services unavailable");
    let firstSettlement: PromiseSettledResult<unknown> | undefined;
    await act(async () => {
      [firstSettlement] = await Promise.allSettled([
        firstServices.recoverStaleMutation({
          claimId: "draft:restart.md",
          kind: "draft",
          mode: "reapply",
          destinationPath: "current.md",
        }),
      ]);
    });
    firstView.unmount();

    capturedSyncServices = null;
    const secondView = render(
      <SyncProvider
        api={transportApi(async (request) => {
          operationIds.push(request.operationId);
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision: "saved-after-restart",
          };
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const secondServices = capturedSyncServices as SyncServices | null;
    if (!secondServices) throw new Error("second sync services unavailable");
    let recovered: unknown;
    await act(async () => {
      recovered = await secondServices.recoverStaleMutation({
        claimId: "draft:restart.md",
        kind: "draft",
        mode: "reapply",
        destinationPath: "current.md",
      });
    });
    const reopened = await openSlateDatabase(databaseName);
    const remainingClaim = await reopened.get(
      "settings",
      "mutationClaim:draft:restart.md",
    );
    const remainingPending = await reopened.getAll("pendingOperations");
    reopened.close();
    secondView.unmount();
    await deleteSlateDatabase(databaseName);

    expect(firstSettlement?.status).toBe("rejected");
    expect(recovered).toMatchObject({
      path: "current.md",
      content: "literal across restart",
      revision: "saved-after-restart",
    });
    expect(operationIds).toHaveLength(2);
    expect(new Set(operationIds).size).toBe(1);
    expect(remainingClaim).toBeUndefined();
    expect(remainingPending).toEqual([]);
  });

  test("reapplies a network-failed recovery to a new destination after restart", async () => {
    const databaseName = `slate-provider-reapply-destination-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    await database.put("settings", {
      key: "mutationClaim:draft:restart.md",
      value: {
        claimId: "draft:restart.md",
        kind: "draft",
        generation: 11,
        requestedPath: "restart.md",
        effectivePath: "restart.md",
        baseRevision: "stale-1",
        errorCode: "stale_mutation_path",
        payload: {
          path: "restart.md",
          revision: 11,
          baseRevision: "stale-1",
          content: "literal across restart",
          updatedAt: 11,
        },
      },
    });
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: {},
        addEventListener: vi.fn(),
        register: async () => ({ waiting: null, addEventListener: vi.fn() }),
      },
    });
    const reapplyRequests: Array<{
      operationId: string;
      path: string;
      content: string;
    }> = [];
    capturedSyncServices = null;
    const firstView = render(
      <SyncProvider
        api={transportApi(async (request) => {
          reapplyRequests.push({
            operationId: request.operationId,
            path: request.path,
            content: request.content,
          });
          throw new NetworkError(new TypeError("offline"));
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const firstServices = capturedSyncServices as SyncServices | null;
    if (!firstServices) throw new Error("first sync services unavailable");
    let firstSettlement: PromiseSettledResult<unknown> | undefined;
    await act(async () => {
      [firstSettlement] = await Promise.allSettled([
        firstServices.recoverStaleMutation({
          claimId: "draft:restart.md",
          kind: "draft",
          mode: "reapply",
          destinationPath: "first.md",
        }),
      ]);
    });
    firstView.unmount();
    const firstOperationId = reapplyRequests.find(
      (request) => request.path === "first.md",
    )?.operationId;
    if (!firstOperationId)
      throw new Error("first recovery operation unavailable");

    capturedSyncServices = null;
    const secondView = render(
      <SyncProvider
        api={transportApi(async (request) => {
          reapplyRequests.push({
            operationId: request.operationId,
            path: request.path,
            content: request.content,
          });
          if (request.path === "first.md") throw { status: 503 };
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision: "saved-after-restart",
          };
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const secondServices = capturedSyncServices as SyncServices | null;
    if (!secondServices) throw new Error("second sync services unavailable");
    await act(async () => {
      await expect(
        secondServices.api.saveText({
          operationId: firstOperationId,
          actor: "user",
          client: "slate-web",
          path: "first.md",
          baseRevision: "stale-1",
          content: "literal across restart",
        }),
      ).rejects.toThrow("sync_save_failed");
    });
    const staleAttemptDatabase = await openSlateDatabase(databaseName);
    const stalePending = await staleAttemptDatabase.get(
      "pendingOperations",
      firstOperationId,
    );
    if (!stalePending) throw new Error("stale recovery pending unavailable");
    await Promise.all([
      staleAttemptDatabase.put("conflicts", {
        operationId: stalePending.operationId,
        path: stalePending.path,
        baseRevision: stalePending.baseRevision,
        createdAt: stalePending.createdAt,
        confirmationRequired: stalePending.confirmationRequired,
        localValue: stalePending.content,
        serverValue: "server literal",
        serverRevision: "server-2",
      }),
      staleAttemptDatabase.put("settings", {
        key: `syncOperationOutcome:${encodeURIComponent(firstOperationId)}`,
        value: JSON.stringify({
          operationId: firstOperationId,
          path: stalePending.path,
          revision: "server-2",
        }),
      }),
    ]);
    staleAttemptDatabase.close();
    let recovered: unknown;
    let secondSettlement: PromiseSettledResult<unknown> | undefined;
    await act(async () => {
      [secondSettlement] = await Promise.allSettled([
        secondServices.recoverStaleMutation({
          claimId: "draft:restart.md",
          kind: "draft",
          mode: "reapply",
          destinationPath: "second.md",
        }),
      ]);
    });
    if (secondSettlement?.status === "fulfilled") {
      recovered = secondSettlement.value;
    }
    const reopened = await openSlateDatabase(databaseName);
    const [oldPending, oldConflict, oldReceipt] = await Promise.all([
      reopened.get("pendingOperations", firstOperationId),
      reopened.get("conflicts", firstOperationId),
      reopened.get(
        "settings",
        `syncOperationOutcome:${encodeURIComponent(firstOperationId)}`,
      ),
    ]);
    reopened.close();
    secondView.unmount();
    await deleteSlateDatabase(databaseName);

    expect(firstSettlement?.status).toBe("rejected");
    expect(secondSettlement).toMatchObject({ status: "fulfilled" });
    expect(recovered).toMatchObject({
      path: "second.md",
      content: "literal across restart",
      revision: "saved-after-restart",
    });
    expect(reapplyRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "first.md",
          content: "literal across restart",
        }),
        expect.objectContaining({
          path: "second.md",
          content: "literal across restart",
        }),
      ]),
    );
    expect(
      reapplyRequests.filter((request) => request.path === "first.md"),
    ).toHaveLength(2);
    expect(
      new Set(reapplyRequests.map((request) => request.operationId)).size,
    ).toBe(2);
    expect(oldPending).toBeUndefined();
    expect(oldConflict).toBeUndefined();
    expect(oldReceipt).toBeUndefined();
  });

  test("retires only the exact crash-persisted source operation before reapplying its stale claim", async () => {
    const databaseName = `slate-provider-reapply-starvation-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    const sourceOperation = {
      operationId: "crash-persisted-source",
      path: "stale.md",
      baseRevision: "stale-1",
      content: "stale literal",
      createdAt: 1,
    };
    await database.put("settings", {
      key: "mutationClaim:pending:crash-persisted-source",
      value: {
        claimId: sourceOperation.operationId,
        kind: "pending",
        requestedPath: sourceOperation.path,
        effectivePath: sourceOperation.path,
        baseRevision: sourceOperation.baseRevision,
        errorCode: "stale_mutation_path",
        payload: sourceOperation,
      },
    });
    await database.put("pendingOperations", sourceOperation);
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: {},
        addEventListener: vi.fn(),
        register: async () => ({ waiting: null, addEventListener: vi.fn() }),
      },
    });
    const attemptedOperationIds: string[] = [];
    capturedSyncServices = null;
    const view = render(
      <SyncProvider
        api={transportApi(async (request) => {
          attemptedOperationIds.push(request.operationId);
          if (request.operationId === sourceOperation.operationId) {
            throw { status: 503 };
          }
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision: "reapplied-2",
          };
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const services = capturedSyncServices as SyncServices | null;
    if (!services) throw new Error("sync services unavailable");

    let settlement: PromiseSettledResult<unknown> | undefined;
    await act(async () => {
      [settlement] = await Promise.allSettled([
        services.recoverStaleMutation({
          claimId: sourceOperation.operationId,
          kind: "pending",
          mode: "reapply",
          destinationPath: "current.md",
        }),
      ]);
    });
    const reopened = await openSlateDatabase(databaseName);
    const remainingPending = await reopened.getAll("pendingOperations");
    reopened.close();
    view.unmount();
    await deleteSlateDatabase(databaseName);

    expect(attemptedOperationIds).toEqual([
      expect.stringMatching(
        /^stale-reapply:pending:crash-persisted-source:[a-f0-9]{64}$/,
      ),
    ]);
    expect(remainingPending).toEqual([]);
    expect(settlement).toMatchObject({
      status: "fulfilled",
      value: {
        path: "current.md",
        content: sourceOperation.content,
        revision: "reapplied-2",
      },
    });
  });

  test("retains a newer same-operation-ID pending and claim after stale reapply", async () => {
    const databaseName = `slate-provider-reapply-replaced-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    const sourceOperation = {
      operationId: "crash-persisted-source",
      path: "stale.md",
      baseRevision: "stale-1",
      content: "stale literal",
      createdAt: 1,
    };
    const newerSourceOperation = {
      ...sourceOperation,
      path: "newer.md",
      baseRevision: "newer-2",
      content: "newer unsynced literal",
      createdAt: 2,
      confirmationRequired: true,
    };
    const newerClaim = {
      claimId: sourceOperation.operationId,
      kind: "pending" as const,
      requestedPath: sourceOperation.path,
      effectivePath: newerSourceOperation.path,
      baseRevision: newerSourceOperation.baseRevision,
      errorCode: "stale_mutation_path" as const,
      payload: newerSourceOperation,
    };
    await database.put("settings", {
      key: "mutationClaim:pending:crash-persisted-source",
      value: {
        claimId: sourceOperation.operationId,
        kind: "pending",
        requestedPath: sourceOperation.path,
        effectivePath: sourceOperation.path,
        baseRevision: sourceOperation.baseRevision,
        errorCode: "stale_mutation_path",
        payload: sourceOperation,
      },
    });
    await database.put("pendingOperations", sourceOperation);
    database.close();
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
        api={transportApi(async (request) => {
          if (request.operationId === sourceOperation.operationId) {
            throw { status: 503 };
          }
          const competingDatabase = await openSlateDatabase(databaseName);
          await competingDatabase.put(
            "pendingOperations",
            newerSourceOperation,
          );
          await competingDatabase.put("settings", {
            key: "mutationClaim:pending:crash-persisted-source",
            value: newerClaim,
          });
          competingDatabase.close();
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision: "reapplied-2",
          };
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const services = capturedSyncServices as SyncServices | null;
    if (!services) throw new Error("sync services unavailable");

    await act(async () => {
      await services.recoverStaleMutation({
        claimId: sourceOperation.operationId,
        kind: "pending",
        mode: "reapply",
        destinationPath: "current.md",
      });
    });
    const reopened = await openSlateDatabase(databaseName);
    const remainingPending = await reopened.get(
      "pendingOperations",
      sourceOperation.operationId,
    );
    const remainingClaim = await reopened.get(
      "settings",
      "mutationClaim:pending:crash-persisted-source",
    );
    reopened.close();
    view.unmount();
    await deleteSlateDatabase(databaseName);

    expect(remainingPending).toEqual(newerSourceOperation);
    expect(remainingClaim).toEqual({
      key: "mutationClaim:pending:crash-persisted-source",
      value: newerClaim,
    });
  });

  test("reapplies a replaced pending claim with the same ID and creation time", async () => {
    const databaseName = `slate-provider-reapply-fingerprint-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    const sourceOperation = {
      operationId: "crash-persisted-source",
      path: "stale.md",
      baseRevision: "stale-1",
      content: "stale literal",
      createdAt: 1,
      confirmationRequired: true,
    };
    const newerSourceOperation = {
      ...sourceOperation,
      content: "newer unsynced literal",
    };
    const staleClaim = {
      claimId: sourceOperation.operationId,
      kind: "pending" as const,
      requestedPath: sourceOperation.path,
      effectivePath: sourceOperation.path,
      baseRevision: sourceOperation.baseRevision,
      errorCode: "stale_mutation_path" as const,
      payload: sourceOperation,
    };
    const newerClaim = {
      ...staleClaim,
      payload: newerSourceOperation,
    };
    await database.put("settings", {
      key: "mutationClaim:pending:crash-persisted-source",
      value: staleClaim,
    });
    await database.put("pendingOperations", sourceOperation);
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: {},
        addEventListener: vi.fn(),
        register: async () => ({ waiting: null, addEventListener: vi.fn() }),
      },
    });
    const reapplyContents: string[] = [];
    const reapplyOperationIds: string[] = [];
    capturedSyncServices = null;
    const view = render(
      <SyncProvider
        api={transportApi(async (request) => {
          if (request.operationId === sourceOperation.operationId) {
            throw { status: 503 };
          }
          reapplyContents.push(request.content);
          reapplyOperationIds.push(request.operationId);
          if (reapplyContents.length === 1) {
            const competingDatabase = await openSlateDatabase(databaseName);
            await competingDatabase.put(
              "pendingOperations",
              newerSourceOperation,
            );
            await competingDatabase.put("settings", {
              key: "mutationClaim:pending:crash-persisted-source",
              value: newerClaim,
            });
            competingDatabase.close();
          }
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision: `reapplied-${reapplyContents.length}`,
          };
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const services = capturedSyncServices as SyncServices | null;
    if (!services) throw new Error("sync services unavailable");

    await act(async () => {
      await services.recoverStaleMutation({
        claimId: sourceOperation.operationId,
        kind: "pending",
        mode: "reapply",
        destinationPath: "current.md",
      });
    });
    const afterFirstRecovery = await openSlateDatabase(databaseName);
    const pendingAfterFirstRecovery = await afterFirstRecovery.get(
      "pendingOperations",
      sourceOperation.operationId,
    );
    const claimAfterFirstRecovery = await afterFirstRecovery.get(
      "settings",
      "mutationClaim:pending:crash-persisted-source",
    );
    afterFirstRecovery.close();

    await act(async () => {
      await services.recoverStaleMutation({
        claimId: sourceOperation.operationId,
        kind: "pending",
        mode: "reapply",
        destinationPath: "current.md",
      });
    });
    const reopened = await openSlateDatabase(databaseName);
    const recoveryReceipts = (await reopened.getAll("settings")).filter(
      (record) => record.key.startsWith("syncOperationOutcome:"),
    );
    const pendingAfterSecondRecovery = await reopened.get(
      "pendingOperations",
      sourceOperation.operationId,
    );
    const claimAfterSecondRecovery = await reopened.get(
      "settings",
      "mutationClaim:pending:crash-persisted-source",
    );
    reopened.close();
    view.unmount();
    await deleteSlateDatabase(databaseName);

    expect(reapplyContents).toEqual([
      "stale literal",
      "newer unsynced literal",
    ]);
    expect(new Set(reapplyOperationIds).size).toBe(2);
    expect(pendingAfterFirstRecovery).toEqual(newerSourceOperation);
    expect(claimAfterFirstRecovery).toEqual({
      key: "mutationClaim:pending:crash-persisted-source",
      value: newerClaim,
    });
    expect(recoveryReceipts).toEqual([]);
    expect(pendingAfterSecondRecovery).toBeUndefined();
    expect(claimAfterSecondRecovery).toBeUndefined();
  });

  test("retains a replaced pending source when its stale claim is unchanged", async () => {
    const databaseName = `slate-provider-reapply-pending-only-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    const sourceOperation = {
      operationId: "crash-persisted-source",
      path: "stale.md",
      baseRevision: "stale-1",
      content: "stale literal",
      createdAt: 1,
      confirmationRequired: true,
    };
    const newerSourceOperation = {
      ...sourceOperation,
      content: "newer unsynced literal",
    };
    const staleClaim = {
      claimId: sourceOperation.operationId,
      kind: "pending" as const,
      requestedPath: sourceOperation.path,
      effectivePath: sourceOperation.path,
      baseRevision: sourceOperation.baseRevision,
      errorCode: "stale_mutation_path" as const,
      payload: sourceOperation,
    };
    await database.put("settings", {
      key: "mutationClaim:pending:crash-persisted-source",
      value: staleClaim,
    });
    await database.put("pendingOperations", sourceOperation);
    database.close();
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
        api={transportApi(async (request) => {
          if (request.operationId === sourceOperation.operationId) {
            throw { status: 503 };
          }
          const competingDatabase = await openSlateDatabase(databaseName);
          await competingDatabase.put(
            "pendingOperations",
            newerSourceOperation,
          );
          competingDatabase.close();
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision: "reapplied-1",
          };
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const services = capturedSyncServices as SyncServices | null;
    if (!services) throw new Error("sync services unavailable");

    await act(async () => {
      await services.recoverStaleMutation({
        claimId: sourceOperation.operationId,
        kind: "pending",
        mode: "reapply",
        destinationPath: "current.md",
      });
    });
    const reopened = await openSlateDatabase(databaseName);
    const remainingPending = await reopened.get(
      "pendingOperations",
      sourceOperation.operationId,
    );
    reopened.close();
    view.unmount();
    await deleteSlateDatabase(databaseName);

    expect(remainingPending).toEqual(newerSourceOperation);
  });

  test("retains failed copy and discard recoveries across restart and reuses the copy operation ID", async () => {
    const databaseName = `slate-provider-copy-discard-restart-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    await database.put("settings", {
      key: "mutationClaim:draft:copy-restart.md",
      value: {
        claimId: "draft:copy-restart.md",
        kind: "draft",
        generation: 13,
        requestedPath: "copy-restart.md",
        effectivePath: "copy-restart.md",
        baseRevision: "copy-1",
        errorCode: "stale_mutation_path",
        payload: {
          path: "copy-restart.md",
          revision: 13,
          baseRevision: "copy-1",
          content: "copy literal across restart",
          updatedAt: 13,
        },
      },
    });
    await database.put("settings", {
      key: "mutationClaim:pending:discard-restart",
      value: {
        claimId: "discard-restart",
        kind: "pending",
        requestedPath: "discard-restart.md",
        effectivePath: "discard-restart.md",
        baseRevision: "discard-1",
        errorCode: "stale_mutation_path",
        payload: {
          operationId: "discard-restart",
          path: "discard-restart.md",
          baseRevision: "discard-1",
          content: "discard literal across restart",
          createdAt: 13,
        },
      },
    });
    await database.put("pendingOperations", {
      operationId: "discard-restart",
      path: "discard-restart.md",
      baseRevision: "discard-1",
      content: "discard literal across restart",
      createdAt: 13,
    });
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: {},
        addEventListener: vi.fn(),
        register: async () => ({ waiting: null, addEventListener: vi.fn() }),
      },
    });

    const copyOperationIds: string[] = [];
    let firstProviderDatabase:
      | Awaited<ReturnType<typeof openSlateDatabase>>
      | undefined;
    const firstBaseApi = transportApi(async () => {
      throw new Error("unexpected save");
    });
    const firstApi: BrowserApi = {
      ...firstBaseApi,
      createFile: async (request) => {
        copyOperationIds.push(request.operationId);
        return firstBaseApi.createFile(request);
      },
      readFile: async () => {
        throw new NetworkError(new TypeError("offline after create"));
      },
    };
    capturedSyncServices = null;
    const firstView = render(
      <SyncProvider
        api={firstApi}
        openDatabase={async () => {
          const opened = await openSlateDatabase(databaseName);
          firstProviderDatabase = opened;
          return opened;
        }}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(2),
    );
    const firstServices = capturedSyncServices as SyncServices | null;
    if (!firstServices) throw new Error("first sync services unavailable");
    await expect(
      firstServices.recoverStaleMutation({
        claimId: "draft:copy-restart.md",
        kind: "draft",
        mode: "copy",
        destinationPath: "copied-after-restart.md",
      }),
    ).rejects.toThrow("offline_file_unavailable");
    firstProviderDatabase?.close();
    await expect(
      firstServices.discardStaleMutation("discard-restart", "pending"),
    ).rejects.toThrow();
    firstView.unmount();

    const secondBaseApi = transportApi(async () => {
      throw new Error("unexpected save");
    });
    const secondApi: BrowserApi = {
      ...secondBaseApi,
      createFile: async (request) => {
        copyOperationIds.push(request.operationId);
        return secondBaseApi.createFile(request);
      },
    };
    capturedSyncServices = null;
    const secondView = render(
      <SyncProvider
        api={secondApi}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(2),
    );
    const secondServices = capturedSyncServices as SyncServices | null;
    if (!secondServices) throw new Error("second sync services unavailable");
    let copied: unknown;
    await act(async () => {
      copied = await secondServices.recoverStaleMutation({
        claimId: "draft:copy-restart.md",
        kind: "draft",
        mode: "copy",
        destinationPath: "copied-after-restart.md",
      });
      await secondServices.discardStaleMutation("discard-restart", "pending");
    });
    const reopened = await openSlateDatabase(databaseName);
    const remainingClaims = (await reopened.getAll("settings")).filter(
      (record) => record.key.startsWith("mutationClaim:"),
    );
    const remainingPending = await reopened.getAll("pendingOperations");
    reopened.close();
    secondView.unmount();
    await deleteSlateDatabase(databaseName);

    expect(copied).toMatchObject({
      path: "copied-after-restart.md",
      content: "copy literal across restart",
      revision: "server-2",
    });
    expect(copyOperationIds).toHaveLength(2);
    expect(new Set(copyOperationIds).size).toBe(1);
    expect(remainingClaims).toEqual([]);
    expect(remainingPending).toEqual([]);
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
