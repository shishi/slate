// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "fake-indexeddb/auto";
import { Blob as NativeBlob, File as NativeFile } from "node:buffer";
import { openDB } from "idb";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "../test/setup";
import { ApiError, NetworkError } from "../api/client";
import type { BrowserApi } from "../app";
import {
  closeWorkspacePath,
  emptyWorkspaceState,
  loadWorkspaceState,
  openWorkspacePath,
  saveWorkspaceState,
} from "../features/workspace/workspace-state";
import {
  type ByteSnapshotId,
  hydratePendingOperation,
  putPendingOperation,
} from "../storage/byte-snapshots";
import {
  DatabaseUpgradeBlockedError,
  type DraftMutationClaim,
  deleteSlateDatabase,
  type MutationClaim,
  openSlateDatabase,
  type PendingMutationClaim,
  type ReplicaRecord,
  type SettingRecord,
  upgradeSlateDatabase,
} from "../storage/database";
import { DraftQueue } from "../storage/draft-queue";
import * as localVaultStorage from "../storage/local-vault";
import { ConflictPanel } from "./conflict-panel";
import { SyncEngine } from "./sync-engine";
import {
  BrowserSyncTransport,
  SyncProvider,
  type SyncServices,
  UpdateBanner,
  useSyncServices,
} from "./sync-provider";

// fake-indexeddb uses the host structuredClone, which can serialize the native Blob.
beforeEach(() => {
  vi.stubGlobal("Blob", NativeBlob);
  vi.stubGlobal("File", NativeFile);
});
afterEach(() => vi.unstubAllGlobals());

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

function compatibleContentReader() {
  return {
    postMessage(message: { type: string }, [reply]: MessagePort[]) {
      if (message.type === "SLATE_CONTENT_READER") reply.postMessage(9);
    },
  };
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
      orphanAnalysisComplete: true,
      orphanAssets: [],
    }),
    startScan: async () => ({
      status: "complete",
      progress: { completed: 0, total: 0 },
      issues: [],
      limitations: [],
      orphanAnalysisComplete: true,
      orphanAssets: [],
    }),
    getReferences: async (path) => ({
      path,
      status: "complete",
      analysisComplete: true,
      outgoing: [],
      backlinks: [],
      broken: [],
    }),
    getReferenceIndex: async () => ({
      status: "complete",
      analysisComplete: true,
      documents: [],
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
    previewMove: async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000001",
      expiresAt: "2026-08-28T01:07:03.000Z",
      sourcePath: request.sourcePath,
      destinationPath: request.destinationPath,
      files: [],
      totalOccurrences: 0,
    }),
    moveEntries: async (request) => ({
      operationId: request.operationId,
      kind: "batch_move",
      path: request.moves[0]?.destinationPath ?? "",
      replayed: false,
      warnings: [],
      movedEntries: request.moves,
    }),
    previewMoveEntries: async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000004",
      expiresAt: "2026-08-28T01:07:03.000Z",
      moves: request.moves,
      files: [],
      totalOccurrences: 0,
    }),
    duplicateEntry: async (request) => ({
      operationId: request.operationId,
      kind: "duplicate",
      path: request.destinationPath,
      replayed: false,
      warnings: [],
    }),
    duplicateEntries: async (request) => ({
      operationId: request.operationId,
      kind: "batch_duplicate",
      path: request.items[0]?.destinationPath ?? "",
      replayed: false,
      warnings: [],
      duplicatedEntries: request.items,
    }),
    trashEntry: async (request) => ({
      operationId: request.operationId,
      kind: "trash",
      path: request.path,
      replayed: false,
      warnings: [],
    }),
    trashEntries: async (request) => ({
      operationId: request.operationId,
      kind: "batch_trash",
      path: request.items[0]?.path ?? "",
      replayed: false,
      warnings: [],
      trashedEntries: [],
    }),
    listTrash: async () => ({ items: [] }),
    restoreTrash: async (request) => ({
      operationId: request.operationId,
      kind: "restore",
      path: request.destinationPath ?? "restored.md",
      replayed: false,
      warnings: [],
    }),
    purgeTrash: async (request) => ({
      operationId: request.operationId,
      kind: "purge",
      path: request.trashId,
      replayed: false,
      warnings: [],
    }),
    undoOperation: async (request) => ({
      operationId: request.operationId,
      kind: "undo",
      path: "restored.md",
      replayed: false,
      warnings: [],
    }),
  };
}

function pendingRetirementClaim(): PendingMutationClaim {
  return {
    claimId: "pending-retirement-claim",
    kind: "pending",
    requestedPath: "pending-source.md",
    effectivePath: "pending-effective.md",
    baseRevision: "pending-1",
    moveIntentId: "pending-move-1",
    errorCode: "stale_mutation_path",
    payload: {
      operationId: "pending-retirement-claim",
      path: "pending-source.md",
      baseRevision: "pending-1",
      content: "pending recovery literal",
      createdAt: 17,
      confirmationRequired: true,
    },
  };
}

function draftRetirementClaim(): DraftMutationClaim {
  return {
    claimId: "draft-retirement-claim",
    kind: "draft",
    generation: 17,
    requestedPath: "draft-source.md",
    effectivePath: "draft-effective.md",
    baseRevision: "draft-1",
    moveIntentId: "draft-move-1",
    errorCode: "stale_mutation_path",
    payload: {
      path: "draft-source.md",
      revision: 17,
      baseRevision: "draft-1",
      content: "draft recovery literal",
      updatedAt: 17,
    },
  };
}

async function expectSupersededRecoveryArtifactsRetained(
  originalClaim: MutationClaim,
  storedClaim: unknown,
): Promise<void> {
  const databaseName = `slate-provider-retirement-identity-${crypto.randomUUID()}`;
  const claimKey =
    originalClaim.kind === "pending"
      ? (`mutationClaim:pending:${encodeURIComponent(originalClaim.claimId)}` as const)
      : (`mutationClaim:${originalClaim.claimId}` as const);
  const artifactId = `stale-reapply:${originalClaim.kind}:${encodeURIComponent(originalClaim.claimId)}:superseded-artifact`;
  const artifactPending = {
    operationId: artifactId,
    path: "superseded.md",
    baseRevision: "artifact-1",
    content: "superseded artifact literal",
    createdAt: 1,
    confirmationRequired: true,
  };
  const artifactConflict = {
    operationId: artifactId,
    path: artifactPending.path,
    baseRevision: artifactPending.baseRevision,
    localValue: artifactPending.content,
    serverValue: "server literal",
    serverRevision: "artifact-2",
    createdAt: artifactPending.createdAt,
    confirmationRequired: true,
  };
  const artifactReceipt = {
    key: `syncOperationOutcome:${encodeURIComponent(artifactId)}` as const,
    value: JSON.stringify({
      operationId: artifactId,
      path: artifactPending.path,
      revision: "artifact-2",
    }),
  };
  const database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: claimKey, value: originalClaim });
  database.close();
  vi.stubGlobal("navigator", {
    onLine: true,
    storage: { persist: async () => true },
    serviceWorker: {
      controller: compatibleContentReader(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      register: async () => Object.assign(new EventTarget(), { waiting: null }),
    },
  });
  const digestStarted = Promise.withResolvers<void>();
  const releaseDigest = Promise.withResolvers<void>();
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  const digestSpy = vi
    .spyOn(crypto.subtle, "digest")
    .mockImplementation(async (algorithm, data) => {
      digestStarted.resolve();
      await releaseDigest.promise;
      return originalDigest(algorithm, data);
    });
  const baseApi = transportApi(async () => {
    throw new Error("unexpected save");
  });
  const api: BrowserApi = {
    ...baseApi,
    readFile: async () => {
      throw new NetworkError(new TypeError("offline"));
    },
  };
  capturedSyncServices = null;
  const view = render(
    <SyncProvider
      api={api}
      openDatabase={() => openSlateDatabase(databaseName)}
    >
      <RecoveryProbe />
    </SyncProvider>,
  );
  const inspector = await openSlateDatabase(databaseName);
  let recovery!: Promise<unknown>;
  try {
    await waitFor(() =>
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const services = capturedSyncServices as SyncServices | null;
    if (!services) throw new Error("sync services unavailable");
    recovery = services.recoverStaleMutation({
      claimId: originalClaim.claimId,
      kind: originalClaim.kind,
      mode: "reapply",
      destinationPath: "recovered.md",
    });
    await digestStarted.promise;
    await Promise.all([
      inspector.put("settings", {
        key: claimKey,
        value: storedClaim,
      } as unknown as SettingRecord),
      inspector.put("pendingOperations", artifactPending),
      inspector.put("conflicts", artifactConflict),
      inspector.put("settings", artifactReceipt),
    ]);
    releaseDigest.resolve();

    await expect(recovery).rejects.toThrow("offline_file_unavailable");
    expect(await inspector.get("pendingOperations", artifactId)).toEqual(
      artifactPending,
    );
    expect(await inspector.get("conflicts", artifactId)).toEqual(
      artifactConflict,
    );
    expect(await inspector.get("settings", artifactReceipt.key)).toEqual(
      artifactReceipt,
    );
  } finally {
    releaseDigest.resolve();
    await Promise.allSettled([recovery ?? Promise.resolve()]);
    digestSpy.mockRestore();
    inspector.close();
    view.unmount();
    await deleteSlateDatabase(databaseName);
  }
}

const pendingClaimIdentityChanges: ReadonlyArray<
  readonly [string, (claim: PendingMutationClaim) => unknown]
> = [
  ["claimId", (claim) => ({ ...claim, claimId: "new-pending-claim" })],
  [
    "requestedPath",
    (claim) => ({ ...claim, requestedPath: "new-requested.md" }),
  ],
  [
    "effectivePath",
    (claim) => ({ ...claim, effectivePath: "new-effective.md" }),
  ],
  ["baseRevision", (claim) => ({ ...claim, baseRevision: "pending-2" })],
  ["moveIntentId", (claim) => ({ ...claim, moveIntentId: undefined })],
  [
    "errorCode",
    (claim) => ({ ...claim, errorCode: "move_reconciliation_conflict" }),
  ],
  [
    "payload.operationId",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, operationId: "new-operation" },
    }),
  ],
  [
    "payload.path",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, path: "new-payload.md" },
    }),
  ],
  [
    "payload.baseRevision",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, baseRevision: "payload-2" },
    }),
  ],
  [
    "payload.content",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, content: "new pending literal" },
    }),
  ],
  [
    "payload.createdAt",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, createdAt: 18 },
    }),
  ],
  [
    "payload.confirmationRequired",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, confirmationRequired: false },
    }),
  ],
];

const draftClaimIdentityChanges: ReadonlyArray<
  readonly [string, (claim: DraftMutationClaim) => unknown]
> = [
  ["claimId", (claim) => ({ ...claim, claimId: "new-draft-claim" })],
  ["generation", (claim) => ({ ...claim, generation: undefined })],
  [
    "requestedPath",
    (claim) => ({ ...claim, requestedPath: "new-requested.md" }),
  ],
  [
    "effectivePath",
    (claim) => ({ ...claim, effectivePath: "new-effective.md" }),
  ],
  ["baseRevision", (claim) => ({ ...claim, baseRevision: undefined })],
  ["moveIntentId", (claim) => ({ ...claim, moveIntentId: undefined })],
  [
    "errorCode",
    (claim) => ({ ...claim, errorCode: "move_reconciliation_pending" }),
  ],
  [
    "payload.path",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, path: "new-payload.md" },
    }),
  ],
  [
    "payload.revision",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, revision: 18 },
    }),
  ],
  [
    "payload.baseRevision",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, baseRevision: "payload-2" },
    }),
  ],
  [
    "payload.content",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, content: "new draft literal" },
    }),
  ],
  [
    "payload.updatedAt",
    (claim) => ({
      ...claim,
      payload: { ...claim.payload, updatedAt: 18 },
    }),
  ],
];

const malformedClaimChanges: ReadonlyArray<
  readonly [string, (claim: MutationClaim) => unknown]
> = [
  [
    "required payload is missing",
    (claim) => {
      const { payload: _, ...withoutPayload } = claim;
      return withoutPayload;
    },
  ],
  [
    "required payload has the wrong type",
    (claim) => ({ ...claim, payload: 17 }),
  ],
  [
    "required metadata has the wrong type",
    (claim) => ({ ...claim, requestedPath: 17 }),
  ],
];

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
  test("keeps old device data unopened until retry activates a compatible offline reader", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const old = {
      postMessage: (_message: { type: string }, [reply]: MessagePort[]) =>
        reply.postMessage(8),
    };
    const workers = Object.assign(new EventTarget(), {
      controller: old,
      register: vi.fn(),
    });
    const candidate = Object.assign(new EventTarget(), {
      state: "installed",
      postMessage(message: { type: string }, ports: MessagePort[]) {
        if (message.type === "SLATE_CONTENT_READER") ports[0].postMessage(9);
        if (message.type === "SKIP_WAITING") {
          workers.controller = candidate;
          workers.dispatchEvent(new Event("controllerchange"));
        }
      },
    });
    workers.register.mockResolvedValue(
      Object.assign(new EventTarget(), { active: old, waiting: candidate }),
    );
    vi.stubGlobal("navigator", { onLine: false, serviceWorker: workers });
    const prepare = vi.fn(async () => {});
    const view = render(
      <SyncProvider api={transportApi(vi.fn())} prepareDatabase={prepare}>
        <p>Vault open</p>
      </SyncProvider>,
    );
    try {
      const retry = await screen.findByRole("button", { name: "再試行" });
      expect(prepare).not.toHaveBeenCalled();
      expect(screen.queryByText("Vault open")).toBeNull();
      fireEvent.click(retry);
      await waitFor(() => expect(reload).toHaveBeenCalledOnce());
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  test.each(["waiting", "installing"] as const)(
    "keeps the update banner hidden when the first worker is %s",
    async (stage) => {
      const databaseName = `first-worker-${crypto.randomUUID()}`;
      const worker = Object.assign(
        new EventTarget(),
        compatibleContentReader(),
        {
          state: stage === "waiting" ? "installed" : "installing",
        },
      );
      const registration = Object.assign(new EventTarget(), {
        active: null as typeof worker | null,
        waiting: stage === "waiting" ? worker : null,
        installing: stage === "installing" ? worker : null,
      });
      const serviceWorker = Object.assign(new EventTarget(), {
        controller: null as typeof worker | null,
        getRegistration: async () => registration,
        register: async () => registration,
      });
      vi.stubGlobal("navigator", {
        onLine: true,
        storage: { persist: async () => true },
        serviceWorker,
      });
      const view = render(
        <SyncProvider
          api={transportApi(vi.fn())}
          openDatabase={() => openSlateDatabase(databaseName)}
        >
          <p>Vault open</p>
        </SyncProvider>,
      );
      try {
        await screen.findByText("Vault open");
        if (stage === "installing") {
          act(() => {
            registration.installing = null;
            registration.active = worker;
            serviceWorker.controller = worker;
            worker.state = "installed";
            worker.dispatchEvent(new Event("statechange"));
          });
        }
        expect(screen.queryByRole("status", { name: "アプリ更新" })).toBeNull();
      } finally {
        view.unmount();
        vi.unstubAllGlobals();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  async function mountUpdate() {
    const databaseName = `slate-safe-update-${crypto.randomUUID()}`;
    const worker = Object.assign(new EventTarget(), {
      state: "installed",
      postMessage: vi.fn(),
    });
    const registration = Object.assign(new EventTarget(), {
      waiting: worker as typeof worker | null,
      installing: null,
      update: vi.fn(async () => {}),
    });
    const serviceWorker = Object.assign(new EventTarget(), {
      controller: compatibleContentReader(),
      register: async () => registration,
    });
    vi.stubGlobal("navigator", {
      onLine: false,
      storage: { persist: async () => true },
      serviceWorker,
    });
    function Editor() {
      const services = useSyncServices();
      const [text, setText] = useState("");
      if (!services) return null;
      return (
        <textarea
          aria-label="保全する本文"
          value={text}
          onChange={(event) => {
            const content = event.currentTarget.value;
            setText(content);
            void services
              .enqueueDraft({
                path: "local.txt",
                revision: 1,
                content,
                updatedAt: 1,
              })
              .catch(() => undefined);
          }}
        />
      );
    }
    const view = render(
      <SyncProvider
        api={transportApi(vi.fn())}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <Editor />
      </SyncProvider>,
    );
    const editor = await screen.findByRole("textbox", { name: "保全する本文" });
    const button = await screen.findByRole("button", { name: "更新を適用" });
    return {
      worker,
      registration,
      serviceWorker,
      editor,
      button,
      async close() {
        view.unmount();
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        await deleteSlateDatabase(databaseName);
      },
    };
  }

  test("preserves the editor and offers retry when local update preparation fails", async () => {
    const prepare = vi.spyOn(DraftQueue.prototype, "prepareForReload");
    prepare.mockRejectedValueOnce(
      new DOMException("full", "QuotaExceededError"),
    );
    const fixture = await mountUpdate();
    try {
      fireEvent.change(fixture.editor, {
        target: { value: "未同期の全文\nlatest" },
      });
      fireEvent.click(fixture.button);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "端末への保存を確認できないため",
      );
      expect(fixture.worker.postMessage).not.toHaveBeenCalled();
      expect(fixture.editor).toHaveValue("未同期の全文\nlatest");
      expect(fixture.editor.closest("[inert]")).toBeNull();
      expect(fixture.button).toBeEnabled();
      fireEvent.click(fixture.button);
      await waitFor(() =>
        expect(fixture.worker.postMessage).toHaveBeenCalledWith({
          type: "SKIP_WAITING",
        }),
      );
    } finally {
      await fixture.close();
    }
  });

  test("reloads on request only after edits are kept and the setting is saved", async () => {
    const steps: string[] = [];
    vi.stubGlobal("location", {
      href: "http://localhost/",
      reload: () => steps.push("reload"),
    });
    // Without a Service Worker, only the server can return the page.
    const fetchPage = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetchPage);
    const prepare = vi
      .spyOn(DraftQueue.prototype, "prepareForReload")
      .mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"))
      .mockImplementation(async () => {
        steps.push("keep edits");
      });
    const current: { services?: ReturnType<typeof useSyncServices> } = {};
    function Probe() {
      current.services = useSyncServices();
      return null;
    }
    const databaseName = `reload-page-${crypto.randomUUID()}`;
    const view = render(
      <SyncProvider
        api={transportApi(vi.fn())}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <Probe />
      </SyncProvider>,
    );
    try {
      await waitFor(() => expect(current.services).toBeTruthy());
      const reloadPage = (save: () => void) =>
        act(async () => current.services?.reloadPage?.(save));
      const save = () => void steps.push("save");

      expect(await reloadPage(save)).toBe("offline");
      expect(prepare).not.toHaveBeenCalled();
      expect(await reloadPage(save)).toBe("drafts");
      let preparing = true;
      const unregister = current.services?.registerReloadCheck(() =>
        preparing ? "attachment" : null,
      );
      expect(await reloadPage(save)).toBe("busy");
      preparing = false;
      expect(
        await reloadPage(() => {
          throw new DOMException("denied", "SecurityError");
        }),
      ).toBe("setting");
      expect(steps).toEqual(["keep edits"]);
      expect(current.services?.updating).toBe(false);

      expect(await reloadPage(save)).toBeNull();
      expect(steps).toEqual(["keep edits", "keep edits", "save", "reload"]);
      // The editor stays read-only until the page is gone.
      expect(current.services?.updating).toBe(true);
      expect(prepare).toHaveBeenCalledTimes(3);
      unregister?.();
    } finally {
      view.unmount();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("keeps accepting input while a new worker's reader is being checked", async () => {
    const fixture = await mountUpdate();
    try {
      let answer: ((version: number) => void) | undefined;
      fixture.serviceWorker.controller = {
        ...compatibleContentReader(),
        postMessage: (_message: unknown, [reply]: MessagePort[]) => {
          answer = (version) => reply.postMessage(version);
        },
      };
      act(() =>
        fixture.serviceWorker.dispatchEvent(new Event("controllerchange")),
      );
      await waitFor(() => expect(answer).toBeDefined());
      expect(fixture.editor.closest("[inert]")).toBeNull();

      // Device format 8 is older than this page writes.
      await act(async () => answer?.(8));
      await waitFor(() =>
        expect(fixture.editor.closest("[inert]")).not.toBeNull(),
      );
    } finally {
      await fixture.close();
    }
  });

  test("reloads preserved edits when another tab has already activated the update", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const fixture = await mountUpdate();
    try {
      fireEvent.change(fixture.editor, {
        target: { value: "unsynchronized in the old page" },
      });
      fixture.registration.waiting = null;
      fixture.serviceWorker.controller = compatibleContentReader();
      act(() =>
        fixture.serviceWorker.dispatchEvent(new Event("controllerchange")),
      );
      fireEvent.click(fixture.button);
      await waitFor(() => expect(reload).toHaveBeenCalledOnce());
      expect(fixture.worker.postMessage).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  test("keeps late programmatic edits if final persistence fails after worker activation and retries without synchronizing", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    vi.spyOn(DraftQueue.prototype, "prepareForReload")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new DOMException("late write full", "QuotaExceededError"),
      );
    const fixture = await mountUpdate();
    try {
      fireEvent.change(fixture.editor, {
        target: { value: "before activation" },
      });
      fireEvent.click(fixture.button);
      await waitFor(() =>
        expect(fixture.worker.postMessage).toHaveBeenCalledOnce(),
      );
      fireEvent.change(fixture.editor, {
        target: { value: "late asynchronous insertion" },
      });
      await act(async () =>
        fixture.serviceWorker.dispatchEvent(new Event("controllerchange")),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "端末への保存を確認できないため",
      );
      expect(reload).not.toHaveBeenCalled();
      expect(fixture.editor).toHaveValue("late asynchronous insertion");
      expect(fixture.editor.closest("[inert]")).toBeNull();
      fixture.registration.waiting = null;
      fireEvent.click(fixture.button);
      await waitFor(() => expect(reload).toHaveBeenCalledOnce());
      expect(fixture.worker.postMessage).toHaveBeenCalledOnce();
    } finally {
      await fixture.close();
    }
  });

  test("waits for local preparation with editing frozen before activating the worker", async () => {
    const ready = Promise.withResolvers<void>();
    vi.spyOn(DraftQueue.prototype, "prepareForReload").mockReturnValueOnce(
      ready.promise,
    );
    const fixture = await mountUpdate();
    try {
      fireEvent.change(fixture.editor, {
        target: { value: "last typed bytes" },
      });
      fireEvent.click(fixture.button);
      expect(fixture.button).toBeDisabled();
      expect(fixture.editor.closest("[inert]")).not.toBeNull();
      expect(fixture.worker.postMessage).not.toHaveBeenCalled();
      await act(async () => ready.resolve());
      await waitFor(() =>
        expect(fixture.worker.postMessage).toHaveBeenCalledWith({
          type: "SKIP_WAITING",
        }),
      );
    } finally {
      ready.resolve();
      await fixture.close();
    }
  });

  test.each(["missing", "throw", "redundant", "timeout"] as const)(
    "recovers from a %s worker without discarding local text",
    async (failure) => {
      vi.spyOn(DraftQueue.prototype, "prepareForReload").mockResolvedValue(
        undefined,
      );
      const fixture = await mountUpdate();
      try {
        fireEvent.change(fixture.editor, {
          target: { value: "retained through failed activation" },
        });
        if (failure === "missing") fixture.registration.waiting = null;
        if (failure === "throw")
          fixture.worker.postMessage.mockImplementationOnce(() => {
            throw new Error("activation unavailable");
          });
        if (failure === "timeout")
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await act(async () => fireEvent.click(fixture.button));
        if (failure === "redundant" || failure === "timeout")
          expect(fixture.worker.postMessage).toHaveBeenCalledWith({
            type: "SKIP_WAITING",
          });
        if (failure === "redundant")
          act(() => {
            fixture.worker.state = "redundant";
            fixture.worker.dispatchEvent(new Event("statechange"));
          });
        if (failure === "timeout") {
          await act(async () => vi.advanceTimersByTimeAsync(30_000));
          vi.useRealTimers();
        }
        expect(await screen.findByRole("alert")).toHaveTextContent(
          failure === "missing"
            ? "適用する更新を確認できませんでした"
            : "更新の適用を確認できませんでした",
        );
        expect(fixture.editor).toHaveValue(
          "retained through failed activation",
        );
        expect(fixture.editor.closest("[inert]")).toBeNull();
        expect(fixture.button).toBeEnabled();
        fixture.registration.waiting = fixture.worker;
        fixture.worker.state = "installed";
        fireEvent.click(fixture.button);
        await waitFor(() =>
          expect(fixture.worker.postMessage).toHaveBeenLastCalledWith({
            type: "SKIP_WAITING",
          }),
        );
      } finally {
        await fixture.close();
      }
    },
  );

  test("detects updates without reloading and stops checking after unmount", async () => {
    const databaseName = `slate-app-update-${crypto.randomUUID()}`;
    const worker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    });
    const update = vi.fn(async () => {});
    const registration = Object.assign(new EventTarget(), {
      waiting: null as typeof worker | null,
      installing: null as typeof worker | null,
      update,
    });
    const serviceWorker = Object.assign(new EventTarget(), {
      controller: compatibleContentReader(),
      register: vi.fn(async () => registration),
    });
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker,
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const view = render(
      <SyncProvider
        api={transportApi(vi.fn())}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <p>update ready</p>
      </SyncProvider>,
    );
    try {
      await screen.findByText("update ready");
      expect(update).toHaveBeenCalledOnce();
      expect(screen.queryByRole("button", { name: "更新を適用" })).toBeNull();

      const checking = Promise.withResolvers<void>();
      update.mockReturnValueOnce(checking.promise);
      fireEvent.focus(window);
      fireEvent(document, new Event("visibilitychange"));
      expect(update).toHaveBeenCalledTimes(2);
      await act(async () => checking.resolve());

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(update).toHaveBeenCalledTimes(2);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      fireEvent(document, new Event("visibilitychange"));
      await act(async () => undefined);
      expect(update).toHaveBeenCalledTimes(3);

      vi.stubGlobal("navigator", { ...navigator, onLine: false });
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(update).toHaveBeenCalledTimes(3);
      vi.stubGlobal("navigator", { ...navigator, onLine: true });
      fireEvent.online(window);
      await act(async () => undefined);
      expect(update).toHaveBeenCalledTimes(4);

      update.mockImplementationOnce(async () => {
        registration.installing = worker;
        registration.dispatchEvent(new Event("updatefound"));
        registration.waiting = worker;
        registration.installing = null;
        worker.state = "installed";
        worker.dispatchEvent(new Event("statechange"));
      });
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(update).toHaveBeenCalledTimes(5);
      expect(worker.postMessage).not.toHaveBeenCalled();
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "更新を適用" })),
      );
      await waitFor(() =>
        expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
          type: "SKIP_WAITING",
        }),
      );

      view.unmount();
      fireEvent.focus(window);
      fireEvent.online(window);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(update).toHaveBeenCalledTimes(5);
    } finally {
      view.unmount();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, "visibilityState");
      await deleteSlateDatabase(databaseName);
    }
  });

  test("observes a worker already installing when registration resolves", async () => {
    const databaseName = `slate-installing-update-${crypto.randomUUID()}`;
    const worker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: vi.fn(),
    });
    const registration = Object.assign(new EventTarget(), {
      installing: worker,
      waiting: null as typeof worker | null,
      update: vi.fn(async () => {}),
    });
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: Object.assign(new EventTarget(), {
        controller: compatibleContentReader(),
        register: async () => registration,
      }),
    });
    const view = render(
      <SyncProvider
        api={transportApi(vi.fn())}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <p>installing ready</p>
      </SyncProvider>,
    );
    try {
      await screen.findByText("installing ready");
      act(() => {
        registration.waiting = worker;
        worker.state = "installed";
        worker.dispatchEvent(new Event("statechange"));
      });
      expect(screen.getByRole("button", { name: "更新を適用" })).toBeEnabled();
      expect(worker.postMessage).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("offers an update while synchronized delivery is pending", () => {
    const apply = vi.fn();
    const view = render(
      <UpdateBanner
        hasPendingWork={true}
        onApply={apply}
        updateAvailable={true}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("更新を利用できます");
    expect(screen.getByRole("button", { name: "更新を適用" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "更新を適用" }));
    expect(apply).toHaveBeenCalledOnce();
    apply.mockClear();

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

describe("SyncProvider", () => {
  test.each(["exclusive", "no-locks"])(
    "moves stored uploads into the current layout before opening with %s",
    async (mode) => {
      const name = `provider-migration-${mode}`;
      const bytes = new Uint8Array([3, 1, 4, 1, 5]);
      const legacy = await openDB(name, 6, {
        upgrade(database, _oldVersion, _newVersion, transaction) {
          for (const store of ["drafts", "replica"])
            database.createObjectStore(store, { keyPath: "path" });
          for (const store of [
            "pendingOperations",
            "conflicts",
            "moveIntents",
            "undoIntents",
          ])
            database.createObjectStore(store, { keyPath: "operationId" });
          database.createObjectStore("settings", { keyPath: "key" });
          transaction
            .objectStore("pendingOperations")
            .createIndex("trashActor", "trash.actor", { unique: false });
        },
      });
      await legacy.put("pendingOperations", {
        operationId: "kept-upload",
        path: "kept.bin",
        baseRevision: "local-upload:kept-upload",
        content: "",
        createdAt: 1,
        upload: {
          actor: "user",
          client: "slate-web",
          content: bytes,
          mediaType: "application/octet-stream",
        },
      });
      legacy.close();
      const prepareDatabase = vi.fn((signal: AbortSignal) =>
        upgradeSlateDatabase(name, signal),
      );
      const openDatabase = vi.fn(() => openSlateDatabase(name));
      vi.stubGlobal("navigator", {
        onLine: false,
        storage: { persist: async () => true },
        ...(mode === "no-locks"
          ? {}
          : {
              locks: {
                request: (
                  _lockName: string,
                  _options: LockOptions,
                  operation: (lock: object | null) => unknown,
                ) => Promise.resolve(operation({})),
              },
            }),
      });
      const view = render(
        <SyncProvider
          api={transportApi(vi.fn())}
          openDatabase={openDatabase}
          prepareDatabase={prepareDatabase}
        >
          <p>migrated storage ready</p>
        </SyncProvider>,
      );
      try {
        await screen.findByText("migrated storage ready");
        expect(prepareDatabase).toHaveBeenCalledOnce();
        const current = await openSlateDatabase(name);
        try {
          expect(current.version).toBe(9);
          const transaction = current.transaction(
            ["pendingOperations", "fileContents"],
            "readonly",
          );
          const pending = await transaction
            .objectStore("pendingOperations")
            .get("kept-upload");
          if (!pending) throw new Error("pending upload missing");
          const hydrated = await hydratePendingOperation(
            transaction.objectStore("fileContents"),
            pending,
          );
          const content = hydrated.serverRequest
            ? undefined
            : hydrated.upload?.content;
          expect(content && Array.from(content)).toEqual(Array.from(bytes));
        } finally {
          current.close();
        }
      } finally {
        view.unmount();
        vi.unstubAllGlobals();
        await deleteSlateDatabase(name);
      }
    },
  );

  test("asks to close an earlier version's tab and opens after a retry", async () => {
    const name = "provider-migration-active-tab";
    const legacy = await openDB(name, 6, {
      upgrade(database) {
        for (const store of ["drafts", "replica"])
          database.createObjectStore(store, { keyPath: "path" });
        for (const store of [
          "pendingOperations",
          "conflicts",
          "moveIntents",
          "undoIntents",
        ])
          database.createObjectStore(store, { keyPath: "operationId" });
        database.createObjectStore("settings", { keyPath: "key" });
      },
      blocking() {
        legacy.close();
      },
    });
    let earlierTabOpen = true;
    const prepareDatabase = vi.fn((signal: AbortSignal) =>
      upgradeSlateDatabase(name, signal),
    );
    vi.stubGlobal("navigator", {
      onLine: false,
      storage: { persist: async () => true },
      locks: {
        request: (
          lockName: string,
          options: LockOptions,
          operation: (lock: object | null) => unknown,
        ) =>
          Promise.resolve(
            operation(
              lockName === "slate-local-data-session" &&
                options.mode === "exclusive" &&
                earlierTabOpen
                ? null
                : {},
            ),
          ),
      },
    });
    const view = render(
      <SyncProvider
        api={transportApi(vi.fn())}
        openDatabase={() => openSlateDatabase(name)}
        prepareDatabase={prepareDatabase}
      >
        <p>opened after retry</p>
      </SyncProvider>,
    );
    try {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "別の Slate タブを閉じてから再試行してください。",
      );
      expect(prepareDatabase).not.toHaveBeenCalled();
      // The earlier version keeps saving in its own format meanwhile.
      const draft = {
        path: "kept.md",
        revision: 1,
        content: "older tab still saves",
        updatedAt: 2,
      };
      await legacy.put("drafts", draft);
      legacy.close();
      earlierTabOpen = false;

      fireEvent.click(screen.getByRole("button", { name: "再試行" }));

      await screen.findByText("opened after retry");
      const current = await openSlateDatabase(name);
      try {
        expect(current.version).toBe(9);
        expect(await current.get("drafts", draft.path)).toEqual(draft);
      } finally {
        current.close();
      }
    } finally {
      view.unmount();
      legacy.close();
      vi.unstubAllGlobals();
      await deleteSlateDatabase(name);
    }
  });

  test.each(["before-exclusive", "before-shared"])(
    "keeps erasure paused when its marker appears %s",
    async (when) => {
      if (when === "before-exclusive")
        localStorage.setItem("slate.local-data-erasure", "pending");
      const prepareDatabase = vi.fn(async () => {});
      const openDatabase = vi.fn(() =>
        openSlateDatabase("provider-index-erasure"),
      );
      vi.stubGlobal("navigator", {
        onLine: false,
        locks: {
          request: (
            name: string,
            options: LockOptions,
            operation: (lock: object) => unknown,
          ) =>
            Promise.resolve(operation({})).then((result) => {
              if (
                name === "slate-local-data-session" &&
                options.mode === "exclusive" &&
                when === "before-shared"
              )
                localStorage.setItem("slate.local-data-erasure", "pending");
              return result;
            }),
        },
      });
      const view = render(
        <SyncProvider
          api={transportApi(vi.fn())}
          openDatabase={openDatabase}
          prepareDatabase={prepareDatabase}
        >
          <p>must stay paused</p>
        </SyncProvider>,
      );
      try {
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "消去は完了していません",
        );
        expect(prepareDatabase).toHaveBeenCalledTimes(
          when === "before-exclusive" ? 0 : 1,
        );
        expect(openDatabase).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        localStorage.removeItem("slate.local-data-erasure");
        vi.unstubAllGlobals();
        await deleteSlateDatabase("provider-index-erasure");
      }
    },
  );

  test.each([
    ["QuotaExceededError", "空き容量を増やしてから再試行してください。"],
    ["UnknownError", "ローカルデータを準備できませんでした。"],
    ["NotAllowedError", "ローカルデータを準備できませんでした。"],
    ["blocked", "別の Slate タブを閉じてから再試行してください。"],
  ])(
    "shows the retry screen when the migration fails with %s",
    async (kind, message) => {
      const name = `provider-index-failure-${kind}`;
      const failure =
        kind === "blocked"
          ? new DatabaseUpgradeBlockedError()
          : new DOMException("migration failed", kind);
      const prepareDatabase = vi.fn(async () => {
        throw failure;
      });
      const openDatabase = vi.fn(() => openSlateDatabase(name));
      vi.stubGlobal("navigator", {
        onLine: false,
        storage: { persist: async () => true },
        locks: {
          request: (
            _name: string,
            _options: unknown,
            operation: (lock: object) => unknown,
          ) => Promise.resolve(operation({})),
        },
      });
      const view = render(
        <SyncProvider
          api={transportApi(vi.fn())}
          openDatabase={openDatabase}
          prepareDatabase={prepareDatabase}
        >
          <p>must not open</p>
        </SyncProvider>,
      );
      try {
        expect(await screen.findByRole("alert")).toHaveTextContent(message);
        expect(screen.getByRole("button", { name: "再試行" })).toBeEnabled();
        expect(openDatabase).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        vi.unstubAllGlobals();
        await deleteSlateDatabase(name);
      }
    },
  );

  test("holds the migration lease until an unmount cancellation has settled", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const aborted = Promise.withResolvers<void>();
    let exclusiveHeld = false;
    let sharedRequests = 0;
    const prepareDatabase = async (signal: AbortSignal) => {
      started.resolve(signal);
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            void aborted.promise.then(() => reject(signal.reason));
          },
          { once: true },
        ),
      );
    };
    const openDatabase = vi.fn(() =>
      openSlateDatabase("provider-index-unmount"),
    );
    vi.stubGlobal("navigator", {
      onLine: false,
      locks: {
        request: async (
          name: string,
          options: LockOptions,
          operation: (lock: object) => unknown,
        ) => {
          const migration =
            name === "slate-local-data-session" && options.mode === "exclusive";
          if (name === "slate-local-data-session" && options.mode === "shared")
            sharedRequests += 1;
          if (migration) exclusiveHeld = true;
          try {
            return await operation({});
          } finally {
            if (migration) exclusiveHeld = false;
          }
        },
      },
    });
    const view = render(
      <SyncProvider
        api={transportApi(vi.fn())}
        openDatabase={openDatabase}
        prepareDatabase={prepareDatabase}
      >
        <p>must not initialize</p>
      </SyncProvider>,
    );
    try {
      await waitFor(() => expect(exclusiveHeld).toBe(true));
      const signal = await started.promise;
      view.unmount();
      expect(signal.aborted).toBe(true);
      expect(exclusiveHeld).toBe(true);
      expect(openDatabase).not.toHaveBeenCalled();
      aborted.resolve();
      await waitFor(() => expect(exclusiveHeld).toBe(false));
      expect(sharedRequests).toBe(0);
    } finally {
      aborted.resolve();
      view.unmount();
      vi.unstubAllGlobals();
      await deleteSlateDatabase("provider-index-unmount");
    }
  });

  test.each(["online", "offline", "peer-first"])(
    "returns matching content and revision after keeping a local conflict (%s)",
    async (mode) => {
      const databaseName = `conflict-saved-content-${crypto.randomUUID()}`;
      const database = await openSlateDatabase(databaseName);
      const localValue =
        "---\nupdated_at: 2026-10-16T05:56:54.762+09:00\n---\ndog sun cat";
      const savedValue =
        "---\nupdated_at: 2026-10-16T05:58:57.196+09:00\n---\ndog sun cat";
      await database.put("conflicts", { ...conflict, localValue });
      await database.put("replica", {
        path: conflict.path,
        kind: "text",
        revision: conflict.serverRevision,
        size: conflict.serverValue.length,
        synced: false,
        lastAccessed: 1,
        onlineOnly: false,
      });
      const saveText = vi.fn(
        async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          if (mode === "offline")
            throw new NetworkError(new TypeError("connection lost"));
          return {
            operationId: request.operationId,
            kind: "save" as const,
            path: request.path,
            replayed: false,
            warnings: [],
            revision: "saved-canonical-revision",
            content: savedValue,
          };
        },
      );
      const api = transportApi(saveText);
      const synchronizeOperation = SyncEngine.prototype.synchronizeOperation;
      const peerVault =
        mode === "peer-first"
          ? await localVaultStorage.createLocalVault(database)
          : undefined;
      const peer = peerVault
        ? new SyncEngine({
            database,
            vault: peerVault,
            transport: new BrowserSyncTransport(api),
          })
        : undefined;
      const synchronizeSpy = peer
        ? vi
            .spyOn(SyncEngine.prototype, "synchronizeOperation")
            .mockImplementationOnce(async function (
              this: SyncEngine,
              operationId,
            ) {
              await peer.synchronize();
              expect(
                await database.get("pendingOperations", operationId),
              ).toBeUndefined();
              expect(
                await database.get(
                  "settings",
                  `syncOperationOutcome:${operationId}`,
                ),
              ).toBeDefined();
              return synchronizeOperation.call(this, operationId);
            })
        : undefined;
      capturedSyncServices = null;
      const view = render(
        <SyncProvider api={api} openDatabase={async () => database}>
          <RecoveryProbe />
        </SyncProvider>,
      );
      try {
        await waitFor(() =>
          expect(capturedSyncServices?.synchronizing).toBe(false),
        );
        const services = capturedSyncServices as SyncServices | null;
        if (!services) throw new Error("sync services unavailable");
        let resolved:
          | Awaited<ReturnType<SyncServices["resolveConflict"]>>
          | undefined;
        await act(async () => {
          resolved = await services.resolveConflict(
            conflict.operationId,
            "local",
            localValue,
          );
        });
        expect(saveText).toHaveBeenCalledWith(
          expect.objectContaining({
            content: localValue,
            baseRevision: conflict.serverRevision,
          }),
          expect.any(AbortSignal),
        );
        const pending = await database.getAll("pendingOperations");
        if (mode === "offline") {
          expect(pending).toHaveLength(1);
          expect(pending[0]).toMatchObject({
            content: localValue,
            baseRevision: conflict.serverRevision,
            confirmationRequired: true,
          });
          expect(resolved).toEqual({
            value: localValue,
            revision: conflict.serverRevision,
            queuedOperationId: pending[0]?.operationId,
            authoredAt: pending[0]?.authoredAt,
          });
        } else {
          expect(resolved).toEqual({
            value: savedValue,
            revision: "saved-canonical-revision",
          });
          expect(pending).toEqual([]);
        }
        expect(
          (await database.getAll("settings")).filter((setting) =>
            setting.key.startsWith("syncOperationOutcome:"),
          ),
        ).toEqual([]);
        expect(await database.getAll("conflicts")).toEqual([]);
      } finally {
        synchronizeSpy?.mockRestore();
        view.unmount();
        await peer?.stop();
        await peerVault?.close();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test.each(["automatic", "manual", "close"])(
    "keeps a retained move recoverable when %s synchronization overlaps its copy",
    async (trigger) => {
      const databaseName = `move-recovery-interruption-${trigger}`;
      const database = await openSlateDatabase(databaseName);
      await database.put("moveIntents", {
        operationId: "move",
        actor: "user",
        client: "slate-web",
        sourcePath: "a",
        destinationPath: "b",
        createdAt: 1,
        mappings: [],
        status: "conflict",
        offline: {
          applied: true,
          autoUpdateLinks: false,
          referenceRevisions: {},
          previewFiles: [],
          entries: [],
          recovery: {
            operationId: "copy",
            destinationPath: "restored",
            entries: [{ path: "restored", entryType: "directory" }],
            moveOperationIds: ["move"],
            pendingOperationIds: [],
            drafts: [],
            conflicts: [],
            replicaPaths: [],
            generation: 0,
          },
        },
      });
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const api = transportApi(vi.fn());
      const createDirectory = api.createDirectory;
      api.createDirectory = async (request, signal) => {
        started.resolve();
        signal?.addEventListener("abort", () => release.reject(signal.reason), {
          once: true,
        });
        await release.promise;
        return createDirectory(request);
      };
      const status = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response());
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("visible");
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      capturedSyncServices = null;
      const view = render(
        <SyncProvider api={api} openDatabase={async () => database}>
          <RecoveryProbe />
        </SyncProvider>,
      );
      try {
        await vi.waitFor(() =>
          expect(capturedSyncServices?.synchronizing).toBe(false),
        );
        const services = capturedSyncServices as SyncServices | null;
        if (!services?.api.recoverOfflineMoves)
          throw new Error("sync services unavailable");
        const copy = services.api.recoverOfflineMoves("restored");
        void copy.catch(() => undefined);
        await started.promise;
        if (trigger === "automatic") {
          await vi.advanceTimersByTimeAsync(1000);
          expect(status).toHaveBeenCalledWith(
            "/api/v1/status",
            expect.anything(),
          );
          release.resolve();
          await expect(copy).resolves.toEqual({ path: "restored" });
          expect(await database.getAll("moveIntents")).toEqual([]);
        } else {
          if (trigger === "manual")
            void services.synchronize().catch(() => undefined);
          else view.unmount();
          await expect(copy).rejects.toMatchObject({ name: "AbortError" });
        }
      } finally {
        release.resolve();
        view.unmount();
        vi.useRealTimers();
        visibility.mockRestore();
        status.mockRestore();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test.each(["startup", "offline-startup", "stale-startup", "peer-retry"])(
    "resumes hidden recovery after %s while preserving edits and startup restrictions",
    async (trigger) => {
      const databaseName = `hidden-recovery-${trigger}`;
      const database = await openSlateDatabase(databaseName);
      const pending = {
        operationId: "hidden-recovery-save",
        path: "note.md",
        baseRevision: "base",
        content: "retained body\n日本語\n",
        createdAt: 1,
        authoredAt: "2026-10-20T11:15:00+09:00",
      };
      await database.put("pendingOperations", pending);
      if (trigger === "stale-startup")
        await database.put("settings", {
          key: "mutationClaim:draft:stale.md",
          value: {
            claimId: "draft:stale.md",
            kind: "draft",
            requestedPath: "stale.md",
            effectivePath: "stale.md",
            baseRevision: "stale-base",
            errorCode: "stale_mutation_path",
            payload: {
              path: "stale.md",
              revision: 1,
              baseRevision: "stale-base",
              content: "retained stale edit",
              updatedAt: 1,
            },
          },
        });
      const connectivity = vi
        .spyOn(navigator, "onLine", "get")
        .mockReturnValue(trigger !== "offline-startup");
      let control: ControlChannel | undefined;
      class ControlChannel {
        onmessage: ((event: MessageEvent) => void) | null = null;
        postMessage = vi.fn();
        close = vi.fn();
        constructor(name: string) {
          if (name === "slate-sync-control") control = this;
        }
      }
      vi.stubGlobal("BroadcastChannel", ControlChannel);
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue(trigger === "peer-retry" ? "visible" : "hidden");
      const began = Promise.withResolvers<void>();
      let stalledSignal: AbortSignal | undefined;
      const saveText = vi.fn(
        async (
          request: Parameters<BrowserApi["saveText"]>[0],
          signal?: AbortSignal,
        ) => {
          if (trigger === "peer-retry" && !stalledSignal) {
            stalledSignal = signal;
            began.resolve();
            await new Promise<void>((_, reject) => {
              signal?.addEventListener("abort", () =>
                reject(new NetworkError(new TypeError("interrupted"))),
              );
            });
          }
          return {
            operationId: request.operationId,
            kind: "save" as const,
            path: request.path,
            content: request.content,
            revision: "confirmed",
            replayed: false,
            warnings: [],
          };
        },
      );
      const api = transportApi(saveText);
      api.getTree = vi.fn(async () => ({ entries: [] }));
      const resumedRecovery = Promise.withResolvers<void>();
      const releaseRecovery = Promise.withResolvers<void>();
      const getAll = database.getAll.bind(database);
      const reads = vi
        .spyOn(database, "getAll")
        .mockImplementation(async (...args) => {
          const result = await getAll(...args);
          if (
            (trigger === "offline-startup" || trigger === "stale-startup") &&
            document.visibilityState === "visible" &&
            args[0] === "undoIntents"
          ) {
            resumedRecovery.resolve();
            await releaseRecovery.promise;
          }
          return result;
        });
      capturedSyncServices = null;
      const view = render(
        <SyncProvider api={api} openDatabase={async () => database}>
          <RecoveryProbe />
        </SyncProvider>,
      );
      try {
        await waitFor(() => expect(capturedSyncServices).not.toBeNull());
        if (trigger === "peer-retry") {
          await began.promise;
          visibility.mockReturnValue("hidden");
          const recoveryReads = reads.mockClear();
          await act(async () => {
            control?.onmessage?.(
              new MessageEvent("message", { data: { type: "retry" } }),
            );
          });
          await waitFor(() => expect(stalledSignal?.aborted).toBe(true));
          await waitFor(() =>
            expect(capturedSyncServices?.synchronizing).toBe(true),
          );
          expect(
            recoveryReads.mock.calls.filter(
              ([store]) => store === "moveIntents" || store === "undoIntents",
            ),
          ).toEqual([]);
          recoveryReads.mockRestore();
        } else {
          await waitFor(() =>
            expect(capturedSyncServices?.synchronizing).toBe(true),
          );
          expect(saveText).not.toHaveBeenCalled();
          expect(api.getTree).not.toHaveBeenCalled();
        }
        expect(
          await database.get("pendingOperations", pending.operationId),
        ).toEqual(expect.objectContaining(pending));
        visibility.mockReturnValue("visible");
        fireEvent(document, new Event("visibilitychange"));
        if (trigger === "offline-startup" || trigger === "stale-startup") {
          await resumedRecovery.promise;
          releaseRecovery.resolve();
          await waitFor(() =>
            expect(capturedSyncServices?.synchronizing).toBe(false),
          );
          expect(saveText).not.toHaveBeenCalled();
          expect(
            await database.get("pendingOperations", pending.operationId),
          ).toEqual(expect.objectContaining(pending));
          if (trigger === "offline-startup")
            expect(api.getTree).not.toHaveBeenCalled();
          return;
        }
        await waitFor(() =>
          expect(capturedSyncServices?.state.pendingCount).toBe(0),
        );
        expect(saveText).toHaveBeenLastCalledWith(
          expect.objectContaining({
            operationId: pending.operationId,
            content: pending.content,
            authoredAt: pending.authoredAt,
          }),
          expect.any(AbortSignal),
        );
        expect(saveText).toHaveBeenCalledTimes(trigger === "startup" ? 1 : 2);
        expect(await database.getAll("pendingOperations")).toEqual([]);
      } finally {
        releaseRecovery.resolve();
        view.unmount();
        reads.mockRestore();
        visibility.mockRestore();
        connectivity.mockRestore();
        vi.unstubAllGlobals();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test.each([false, true, "reconnect"])(
    "defers background result reads and shows the latest queue when visible again (hidden startup: %s)",
    async (hiddenStartup) => {
      const databaseName = `background-result-refresh-${hiddenStartup}`;
      const database = await openSlateDatabase(databaseName);
      let control: ControlChannel | undefined;
      class ControlChannel {
        onmessage: ((event: MessageEvent) => void) | null = null;
        postMessage = vi.fn();
        close = vi.fn();
        constructor(name: string) {
          if (name === "slate-sync-control") control = this;
        }
      }
      vi.stubGlobal("BroadcastChannel", ControlChannel);
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue(hiddenStartup ? "hidden" : "visible");
      const connectivity = vi
        .spyOn(navigator, "onLine", "get")
        .mockReturnValue(!hiddenStartup);
      function QueueProbe() {
        const sync = useSyncServices();
        capturedSyncServices = sync;
        return (
          <output aria-label="送信待ち">
            {sync?.state.uploadRequests
              ?.flatMap((request) => request.paths)
              .join("|") || "none"}
            {sync?.state.serverRequests
              ?.map((request) => `${request.paths.join(",")}:${request.status}`)
              .join("|")}
          </output>
        );
      }
      const view = render(
        <SyncProvider
          api={transportApi(vi.fn())}
          openDatabase={async () => database}
        >
          <QueueProbe />
        </SyncProvider>,
      );
      try {
        await screen.findByRole("status", { name: "送信待ち" });
        if (!hiddenStartup)
          await waitFor(() =>
            expect(capturedSyncServices?.synchronizing).toBe(false),
          );
        if (hiddenStartup !== "reconnect")
          await putPendingOperation(database, {
            operationId: "other-tab-upload",
            path: "_assets/shared.bin",
            baseRevision: "local-upload:other-tab-upload",
            content: "",
            createdAt: 1,
            upload: {
              actor: "test",
              client: "test",
              content: new Uint8Array([7]),
              mediaType: "application/octet-stream",
              request: { kind: "upload", path: "_assets/shared.bin" },
            },
          });
        await database.put("settings", {
          key: "syncOperationOutcome:other-tab-history",
          value: JSON.stringify({
            operationId: "other-tab-history",
            createdAt: 2,
            serverRequest: {
              kind: "restoreRevision",
              paths: ["restored.md"],
              request: {},
            },
            result: {
              operationId: "other-tab-history",
              kind: "restore",
              path: "restored.md",
              revision: "restored",
              replayed: false,
              warnings: [],
            },
          }),
        });
        const getAll = database.getAll.bind(database);
        const reads = vi.spyOn(database, "getAll").mockImplementation(getAll);
        const version = capturedSyncServices?.replicaVersion ?? 0;
        visibility.mockReturnValue("hidden");
        await act(async () => {
          control?.onmessage?.(
            new MessageEvent("message", { data: { type: "results" } }),
          );
        });
        expect(reads).not.toHaveBeenCalled();
        if (hiddenStartup === "reconnect") {
          connectivity.mockReturnValue(true);
          fireEvent(window, new Event("online"));
          expect(reads).not.toHaveBeenCalled();
        }
        visibility.mockReturnValue("visible");
        fireEvent(document, new Event("visibilitychange"));
        await waitFor(() =>
          expect(
            screen.getByRole("status", { name: "送信待ち" }),
          ).toHaveTextContent(
            hiddenStartup === "reconnect"
              ? "restored.md:saved"
              : "_assets/shared.bin",
          ),
        );
        expect(capturedSyncServices?.replicaVersion).toBeGreaterThan(version);
        expect(
          screen.getByRole("status", { name: "送信待ち" }),
        ).toHaveTextContent("restored.md:saved");
      } finally {
        view.unmount();
        visibility.mockRestore();
        connectivity.mockRestore();
        vi.unstubAllGlobals();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test.each(["resume", "close"])(
    "keeps a manual sync caller waiting while hidden until %s",
    async (completion) => {
      const databaseName = `hidden-manual-sync-completion-${completion}`;
      const database = await openSlateDatabase(databaseName);
      const status = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response());
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("visible");
      const began = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const refreshed = Promise.withResolvers<void>();
      let manual = false;
      const api = transportApi(vi.fn());
      api.getTree = vi.fn(async () => {
        if (manual) {
          began.resolve();
          await release.promise;
        }
        return { entries: [] };
      });
      const refresh = SyncEngine.prototype.refresh;
      const refreshSpy = vi
        .spyOn(SyncEngine.prototype, "refresh")
        .mockImplementation(async function (this: SyncEngine) {
          await refresh.call(this);
          if (manual) refreshed.resolve();
        });
      capturedSyncServices = null;
      const view = render(
        <SyncProvider api={api} openDatabase={async () => database}>
          <RecoveryProbe />
        </SyncProvider>,
      );
      let completing: Promise<unknown> | undefined;
      try {
        await waitFor(() =>
          expect(capturedSyncServices?.synchronizing).toBe(false),
        );
        const services = capturedSyncServices as SyncServices | null;
        if (!services) throw new Error("sync services unavailable");
        const callerRead = vi.fn(() => services.api.getCachedTree?.());
        manual = true;
        completing = services.synchronize().then(callerRead);
        void completing.catch(() => undefined);
        await began.promise;
        visibility.mockReturnValue("hidden");
        fireEvent(document, new Event("visibilitychange"));
        await act(async () => {
          release.resolve();
          await refreshed.promise;
        });
        expect(callerRead).not.toHaveBeenCalled();
        expect(
          (capturedSyncServices as SyncServices | null)?.synchronizing,
        ).toBe(true);
        if (completion === "close") {
          view.unmount();
          await expect(completing).rejects.toMatchObject({
            name: "AbortError",
          });
          expect(callerRead).not.toHaveBeenCalled();
          return;
        }
        visibility.mockReturnValue("visible");
        await act(async () => {
          fireEvent(document, new Event("visibilitychange"));
          await completing;
        });
        expect(callerRead).toHaveBeenCalledTimes(1);
        expect(status).toHaveBeenCalledWith(
          "/api/v1/status",
          expect.anything(),
        );
        expect(
          (capturedSyncServices as SyncServices | null)?.synchronizing,
        ).toBe(false);
        expect(api.getTree).toHaveBeenCalledTimes(2);
      } finally {
        release.resolve();
        view.unmount();
        await completing?.catch(() => undefined);
        visibility.mockRestore();
        status.mockRestore();
        refreshSpy.mockRestore();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test.each([false, true])(
    "confirms a pending save on restart while preserving conflicts on another path (offline start: %s)",
    async (offlineStart) => {
      let online = !offlineStart;
      const statusRequest = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return new Response(null, { status: 200 });
        });
      const connectivity = vi
        .spyOn(navigator, "onLine", "get")
        .mockImplementation(() => online);
      const databaseName = `startup-pending-conflict-${crypto.randomUUID()}`;
      const database = await openSlateDatabase(databaseName);
      const pending = {
        operationId: "unconfirmed-save-before-restart",
        path: "restarted.md",
        baseRevision: "before-save",
        content: "---\nupdated_at: old\n---\nretained body",
        createdAt: 1,
        confirmationRequired: true,
      };
      const otherConflict = { ...conflict, path: "other.md" };
      const canonical = "---\nupdated_at: saved\n---\nretained body";
      await database.put("pendingOperations", pending);
      await database.put("replica", {
        path: pending.path,
        kind: "text",
        entryType: "file",
        revision: pending.baseRevision,
        size: pending.content.length,
        synced: false,
        onlineOnly: false,
        lastAccessed: 1,
      });
      await database.put("conflicts", otherConflict);
      const saveText = vi.fn(
        async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: true,
          warnings: [],
          revision: "saved-revision",
          content: canonical,
        }),
      );
      const api = transportApi(saveText);
      api.getTree = vi.fn(async () => ({
        entries: [{ path: pending.path, type: "file" as const, hidden: false }],
      }));
      api.readFile = vi.fn(async () => ({
        kind: "text" as const,
        content: canonical,
        revision: "saved-revision",
        size: canonical.length,
      }));
      capturedSyncServices = null;
      const view = render(
        <SyncProvider api={api} openDatabase={async () => database}>
          <RecoveryProbe />
        </SyncProvider>,
      );
      try {
        if (offlineStart) {
          await screen.findByRole("status", { name: "復旧編集" });
          await waitFor(() =>
            expect(capturedSyncServices?.synchronizing).toBe(false),
          );
          expect(saveText).not.toHaveBeenCalled();
          expect(statusRequest).not.toHaveBeenCalled();
          expect(await database.getAll("pendingOperations")).toEqual([pending]);
          const offlineServices = capturedSyncServices as SyncServices | null;
          if (!offlineServices) throw new Error("sync services unavailable");
          expect(await offlineServices.api.getCachedTree?.()).toMatchObject({
            entries: [
              expect.objectContaining({ path: pending.path, type: "file" }),
            ],
          });
          expect(
            await offlineServices.api.readCachedFile?.(pending.path),
          ).toMatchObject({
            content: pending.content,
            revision: pending.baseRevision,
          });
          expect(
            await offlineServices.api.readEditingFile?.(pending.path, false),
          ).toMatchObject({
            content: pending.content,
            revision: pending.baseRevision,
            queuedOperationId: pending.operationId,
          });
          expect(await database.getAll("conflicts")).toEqual([otherConflict]);
          expect(api.getTree).not.toHaveBeenCalled();
          expect(api.readFile).not.toHaveBeenCalled();
          online = true;
          fireEvent(window, new Event("online"));
        }
        await waitFor(() => expect(saveText).toHaveBeenCalledOnce());
        if (offlineStart)
          expect(statusRequest).toHaveBeenCalledWith(
            "/api/v1/status",
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
          );
        await waitFor(() =>
          expect(capturedSyncServices?.synchronizing).toBe(false),
        );
        const services = capturedSyncServices as SyncServices | null;
        if (!services) throw new Error("sync services unavailable");
        expect(saveText).toHaveBeenCalledWith(
          expect.objectContaining({
            operationId: pending.operationId,
            baseRevision: pending.baseRevision,
            content: pending.content,
          }),
          expect.any(AbortSignal),
        );
        expect(
          await services.api.readEditingFile?.(pending.path, false),
        ).toMatchObject({ content: canonical, revision: "saved-revision" });
        expect(services.state.confirmedSave).toMatchObject({
          operationId: pending.operationId,
          savedValue: pending.content,
          content: canonical,
          revision: "saved-revision",
        });
        expect(await database.getAll("pendingOperations")).toEqual([]);
        expect(await database.getAll("conflicts")).toEqual([otherConflict]);
      } finally {
        view.unmount();
        connectivity.mockRestore();
        statusRequest.mockRestore();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test.each([false, true])(
    "renders usable cached children while startup downloads wait with pending save: %s",
    async (pendingSave) => {
      const databaseName = `startup-background-sync-${pendingSave}`;
      const database = await openSlateDatabase(databaseName);
      await database.put("replica", {
        path: "note.md",
        kind: "text",
        entryType: "file",
        revision: "cached",
        size: 5,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
      });
      if (pendingSave)
        await database.put("pendingOperations", {
          operationId: "stalled-startup-save",
          path: "note.md",
          baseRevision: "cached",
          content: "first",
          createdAt: 1,
          confirmationRequired: true,
        });
      const waiting = Promise.withResolvers<void>();
      let downloading = true;
      let requestStarted = false;
      let contents = "first";
      const api = transportApi(async (request) => {
        requestStarted = true;
        await waiting.promise;
        return {
          operationId: request.operationId,
          kind: "save",
          path: request.path,
          replayed: false,
          warnings: [],
          revision: contents,
          content: contents,
        };
      });
      api.getTree = vi.fn(async () => {
        if (downloading) {
          requestStarted = true;
          await waiting.promise;
        }
        return {
          entries: [{ path: "note.md", type: "file" as const, hidden: false }],
        };
      });
      api.readFile = async () => ({
        kind: "text",
        content: contents,
        revision: contents,
        size: contents.length,
      });
      const view = render(
        <SyncProvider api={api} openDatabase={async () => database}>
          <RecoveryProbe />
        </SyncProvider>,
      );
      try {
        await screen.findByRole("status", { name: "復旧編集" });
        expect(screen.queryByText("ローカルデータを準備中")).toBeNull();
        await waitFor(() => {
          expect(requestStarted).toBe(true);
          expect(capturedSyncServices?.synchronizing).toBe(true);
        });
        expect(await capturedSyncServices?.api.getCachedTree?.()).toMatchObject(
          {
            entries: [
              expect.objectContaining({ path: "note.md", type: "file" }),
            ],
          },
        );
        downloading = false;
        waiting.resolve();
        await waitFor(() =>
          expect(capturedSyncServices?.synchronizing).toBe(false),
        );
        contents = "second";
        await act(async () => {
          await capturedSyncServices?.synchronize();
        });
        const vault = await localVaultStorage.createLocalVault(database);
        expect(new TextDecoder().decode(await vault.read("note.md"))).toBe(
          "second",
        );
        await vault.close();
      } finally {
        waiting.resolve();
        view.unmount();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test.each([false, true])(
    "keeps an interrupted erasure paused across restart and clears the resumed workspace (session storage unavailable: %s)",
    async (sessionUnavailable) => {
      let workspace = openWorkspacePath(
        emptyWorkspaceState(),
        "closed-private.md",
      );
      workspace = closeWorkspacePath(workspace, "closed-private.md");
      workspace = openWorkspacePath(workspace, "private.md");
      saveWorkspaceState(workspace);
      let sessionAccess: ReturnType<typeof vi.spyOn> | undefined;
      vi.stubGlobal("navigator", {
        storage: { persist: async () => true },
        locks: {
          request: (
            _name: string,
            _options: unknown,
            operation: (lock: object) => unknown,
          ) => Promise.resolve(operation({})),
        },
      });
      const erasing = vi
        .spyOn(localVaultStorage, "eraseLocalVault")
        .mockRejectedValueOnce(new Error("storage unavailable"))
        .mockResolvedValue();
      const openDatabase = vi.fn(() => openSlateDatabase("slate"));
      const api = transportApi(async () => {
        throw new Error("must not save during erasure");
      });
      function EraseProbe() {
        const sync = useSyncServices();
        const [workspace] = useState(loadWorkspaceState);
        useEffect(() => saveWorkspaceState(workspace), [workspace]);
        return (
          <>
            <button type="button" onClick={() => void sync?.eraseLocalData?.()}>
              erase probe
            </button>
            <output aria-label="restored workspace">
              {JSON.stringify(workspace)}
            </output>
          </>
        );
      }
      const first = render(
        <SyncProvider api={api} openDatabase={openDatabase}>
          <EraseProbe />
        </SyncProvider>,
      );
      let reopened: ReturnType<typeof render> | undefined;
      try {
        fireEvent.click(
          await screen.findByRole("button", { name: "erase probe" }),
        );
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "消去は完了していません",
        );
        expect(localStorage.getItem("slate.local-data-erasure")).toBe(
          "pending",
        );
        expect(
          screen.queryByRole("button", { name: "同期を再開" }),
        ).not.toBeInTheDocument();
        first.unmount();
        reopened = render(
          <SyncProvider api={api} openDatabase={openDatabase}>
            <EraseProbe />
          </SyncProvider>,
        );
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "消去は完了していません",
        );
        expect(openDatabase).toHaveBeenCalledTimes(1);
        if (sessionUnavailable) {
          sessionAccess = vi
            .spyOn(window, "sessionStorage", "get")
            .mockImplementation(() => {
              throw new DOMException("storage unavailable", "SecurityError");
            });
        }
        fireEvent.click(screen.getByRole("button", { name: "消去を再試行" }));
        if (sessionUnavailable) {
          expect(await screen.findByRole("alert")).toHaveTextContent(
            "消去は完了していません",
          );
          expect(localStorage.getItem("slate.local-data-erasure")).toBe(
            "pending",
          );
          expect(
            screen.queryByRole("button", { name: "同期を再開" }),
          ).not.toBeInTheDocument();
          sessionAccess?.mockRestore();
          fireEvent.click(screen.getByRole("button", { name: "消去を再試行" }));
        }
        expect(
          await screen.findByRole("heading", {
            name: "この端末の Vault データを消去しました",
          }),
        ).toBeVisible();
        expect(localStorage.getItem("slate.local-data-erasure")).toBe("erased");
        expect(erasing).toHaveBeenCalledTimes(sessionUnavailable ? 3 : 2);
        // Another tab resumed and then began an erasure that has not completed.
        // This tab still displays its old completion screen.
        localStorage.setItem("slate.local-data-erasure", "pending");
        fireEvent.click(screen.getByRole("button", { name: "同期を再開" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "消去は完了していません",
        );
        expect(localStorage.getItem("slate.local-data-erasure")).toBe(
          "pending",
        );
        expect(openDatabase).toHaveBeenCalledTimes(1);
        expect(erasing).toHaveBeenCalledTimes(sessionUnavailable ? 3 : 2);
        expect(
          screen.queryByRole("button", { name: "同期を再開" }),
        ).not.toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: "消去を再試行" }),
        ).toBeVisible();
        erasing.mockResolvedValue();
        fireEvent.click(screen.getByRole("button", { name: "消去を再試行" }));
        await screen.findByRole("heading", {
          name: "この端末の Vault データを消去しました",
        });
        fireEvent.click(screen.getByRole("button", { name: "同期を再開" }));
        expect(
          await screen.findByRole("button", { name: "erase probe" }),
        ).toBeVisible();
        expect(screen.getByLabelText("restored workspace")).toHaveTextContent(
          JSON.stringify(emptyWorkspaceState()),
        );
        await waitFor(() =>
          expect(
            JSON.parse(localStorage.getItem("slate.workspace.v1") ?? "null"),
          ).toEqual(emptyWorkspaceState()),
        );
      } finally {
        reopened?.unmount();
        first.unmount();
        sessionAccess?.mockRestore();
        erasing.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );
  test("blocks automatic saves when persisted Undo reconciliation fails at startup", async () => {
    const databaseName = `slate-provider-undo-startup-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    await database.put("pendingOperations", {
      operationId: "save-after-ambiguous-undo",
      path: "renamed.md",
      baseRevision: "renamed-1",
      content: "must wait for Undo recovery",
      createdAt: 1,
    });
    await database.put("undoIntents", {
      operationId: "ambiguous-undo-at-startup",
      actor: "user",
      client: "slate-web",
      targetOperationId: "completed-move",
      createdAt: 1,
    });
    database.close();
    const saveText = vi.fn(transportApi(async () => Promise.reject()).saveText);
    const undoOperation = vi.fn(async () => {
      throw new NetworkError(new TypeError("connection lost"));
    });
    const api: BrowserApi = {
      ...transportApi(saveText),
      undoOperation,
    };
    const view = render(
      <SyncProvider
        api={api}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <p>Undo復旧後に同期可能</p>
      </SyncProvider>,
    );
    try {
      expect(await screen.findByText("Undo復旧後に同期可能")).toBeVisible();
      await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());

      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      expect(saveText).not.toHaveBeenCalled();
      const reopened = await openSlateDatabase(databaseName);
      expect(
        await reopened.get("undoIntents", "ambiguous-undo-at-startup"),
      ).toBeDefined();
      reopened.close();
    } finally {
      view.unmount();
      await deleteSlateDatabase(databaseName);
    }
  });

  test.each([
    [
      "pending",
      () => {
        const claim = pendingRetirementClaim();
        return [claim, { ...claim, kind: "draft" }] as const;
      },
    ],
    [
      "draft",
      () => {
        const claim = draftRetirementClaim();
        return [claim, { ...claim, kind: "pending" }] as const;
      },
    ],
  ] as const)(
    "retains superseded %s recovery artifacts when the stored claim has a different union kind",
    async (_kind, createScenario) => {
      const [claim, storedClaim] = createScenario();
      await expectSupersededRecoveryArtifactsRetained(claim, storedClaim);
    },
  );

  test.each(pendingClaimIdentityChanges)(
    "retains superseded pending recovery artifacts when only %s changed",
    async (_field, change) => {
      const claim = pendingRetirementClaim();
      await expectSupersededRecoveryArtifactsRetained(claim, change(claim));
    },
  );

  test.each(draftClaimIdentityChanges)(
    "retains superseded draft recovery artifacts when only %s changed",
    async (_field, change) => {
      const claim = draftRetirementClaim();
      await expectSupersededRecoveryArtifactsRetained(claim, change(claim));
    },
  );

  describe.each([
    ["pending", pendingRetirementClaim] as const,
    ["draft", draftRetirementClaim] as const,
  ])("malformed %s claim retirement", (_kind, createClaim) => {
    test.each(malformedClaimChanges)(
      "fails closed without retiring artifacts when %s",
      async (_malformation, change) => {
        const claim = createClaim();
        await expectSupersededRecoveryArtifactsRetained(claim, change(claim));
      },
    );
  });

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

  /** Session locks as the browser grants them while another tab's session lasts. */
  function sessionLocksWithAnotherTab() {
    const session = { held: true };
    const ended = Promise.withResolvers<void>();
    const exclusiveRequests: Array<"if available" | "waits"> = [];
    vi.stubGlobal("navigator", {
      onLine: false,
      storage: { persist: async () => true },
      locks: {
        request: (
          lockName: string,
          options: LockOptions,
          operation: (lock: object | null) => unknown,
        ) => {
          if (
            lockName !== "slate-local-data-session" ||
            options.mode !== "exclusive"
          )
            return Promise.resolve(operation({}));
          exclusiveRequests.push(options.signal ? "waits" : "if available");
          if (!session.held) return Promise.resolve(operation({}));
          if (options.ifAvailable) return Promise.resolve(operation(null));
          return new Promise((resolve, reject) => {
            options.signal?.addEventListener("abort", () =>
              reject(options.signal?.reason),
            );
            void ended.promise.then(() => resolve(operation({})));
          });
        },
      },
    });
    return {
      exclusiveRequests,
      endOtherSession: () => {
        session.held = false;
        ended.resolve();
      },
    };
  }

  test("opens after a retry pressed just before the tab that blocked the start ends its session", async () => {
    const databaseName = `slate-provider-closing-tab-${crypto.randomUUID()}`;
    const locks = sessionLocksWithAnotherTab();
    let prepared = false;
    const view = render(
      <SyncProvider
        api={transportApi(async () => Promise.reject())}
        openDatabase={async () => {
          if (!prepared) throw new DatabaseUpgradeBlockedError();
          return openSlateDatabase(databaseName);
        }}
        prepareDatabase={async () => {
          prepared = true;
        }}
      >
        <p>opened after retry</p>
      </SyncProvider>,
    );
    try {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "別の Slate タブを閉じてから再試行してください。",
      );

      fireEvent.click(screen.getByRole("button", { name: "再試行" }));
      await waitFor(() =>
        expect(locks.exclusiveRequests).toEqual(["if available", "waits"]),
      );
      locks.endOtherSession();

      expect(await screen.findByText("opened after retry")).toBeVisible();
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("retries a start that failed for another reason without waiting for the other open tab", async () => {
    const databaseName = `slate-provider-open-tab-${crypto.randomUUID()}`;
    const locks = sessionLocksWithAnotherTab();
    let attempts = 0;
    const view = render(
      <SyncProvider
        api={transportApi(async () => Promise.reject())}
        openDatabase={async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("storage unavailable");
          return openSlateDatabase(databaseName);
        }}
        prepareDatabase={async () => {}}
      >
        <p>opened after retry</p>
      </SyncProvider>,
    );
    try {
      await screen.findByRole("alert");

      fireEvent.click(screen.getByRole("button", { name: "再試行" }));

      expect(
        await screen.findByText("opened after retry", undefined, {
          timeout: 3000,
        }),
      ).toBeVisible();
      expect(locks.exclusiveRequests).toEqual(["if available", "if available"]);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("allows updating with durable stale-path claims when synchronization cannot complete", async () => {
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () => ({
          waiting: worker,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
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
    ).toBeEnabled();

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
        content: request.content,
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
        "kind" in record.value &&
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

  async function renderStaleUpload(
    files: Array<{ path: string; bytes: number[] }>,
    api: Partial<BrowserApi>,
  ) {
    const databaseName = `slate-provider-stale-upload-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    const refs = files.map((file, index) => ({
      byteSnapshotId: `stale-upload-${index}` as ByteSnapshotId,
      byteLength: file.bytes.length,
    }));
    for (const [index, file] of files.entries()) {
      await database.put("byteSnapshots", { id: refs[index].byteSnapshotId });
      await database.put("fileContents", {
        id: refs[index].byteSnapshotId,
        bytes: new Uint8Array(file.bytes),
      });
    }
    const first = files[0];
    await database.put("settings", {
      key: "mutationClaim:pending:stale-upload",
      value: {
        claimId: "stale-upload",
        kind: "pending",
        requestedPath: first.path,
        effectivePath: first.path,
        baseRevision: "local-upload:stale-upload",
        errorCode: "stale_mutation_path",
        payload: {
          operationId: "stale-upload",
          path: first.path,
          baseRevision: "local-upload:stale-upload",
          content: "",
          createdAt: 2,
          upload: {
            actor: "user",
            client: "slate-web",
            content: refs[0],
            mediaType: "application/octet-stream",
            ...(files.length > 1
              ? {
                  files: files.map((file, index) => ({
                    path: file.path,
                    content: refs[index],
                    mediaType: "application/octet-stream",
                  })),
                }
              : {}),
          },
        },
      },
    });
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
      },
    });
    capturedSyncServices = null;
    const view = render(
      <SyncProvider
        api={{
          ...transportApi(async () => {
            throw new Error("unexpected text save");
          }),
          createFile: async () => {
            throw new Error("unexpected text copy");
          },
          ...api,
        }}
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
    const remaining = async () => {
      const reopened = await openSlateDatabase(databaseName);
      const claim = await reopened.get(
        "settings",
        "mutationClaim:pending:stale-upload",
      );
      const snapshots = await reopened.count("byteSnapshots");
      const pending = await reopened.count("pendingOperations");
      reopened.close();
      return { claim: claim !== undefined, snapshots, pending };
    };
    const cleanup = async () => {
      view.unmount();
      await deleteSlateDatabase(databaseName);
    };
    return { services, remaining, cleanup };
  }

  test("copies a stale upload's original bytes before releasing them", async () => {
    const uploaded: Array<{ path: string; bytes: number[] }> = [];
    const { services, remaining, cleanup } = await renderStaleUpload(
      [{ path: "photo.bin", bytes: [255, 0, 8, 17] }],
      {
        uploadFile: async ({ content, ...request }) => {
          uploaded.push({
            path: request.path,
            bytes: [...new Uint8Array(await content.arrayBuffer())],
          });
          return {
            operationId: request.operationId,
            kind: "upload",
            path: request.path,
            revision: "uploaded-revision",
            replayed: false,
            warnings: [],
          };
        },
      },
    );

    expect(services.staleRecoveries[0]?.actions).toEqual(["copy"]);
    let recovered:
      | Awaited<ReturnType<SyncServices["recoverStaleMutation"]>>
      | undefined;
    await act(async () => {
      recovered = await services.recoverStaleMutation({
        claimId: "stale-upload",
        kind: "pending",
        mode: "copy",
        destinationPath: "restored/photo.bin",
      });
    });

    expect(uploaded).toEqual([
      { path: "restored/photo.bin", bytes: [255, 0, 8, 17] },
    ]);
    expect(recovered).toEqual({
      path: "restored/photo.bin",
      revision: "uploaded-revision",
    });
    expect(await remaining()).toEqual({
      claim: false,
      snapshots: 0,
      pending: 0,
    });
    await cleanup();
  });

  test("lists a recovered upload on the device without holding back the recovery", async () => {
    let listRecovered!: () => void;
    const listed = new Promise<void>((resolve) => {
      listRecovered = resolve;
    });
    const { services, cleanup } = await renderStaleUpload(
      [{ path: "photo.bin", bytes: [255, 0, 8, 17] }],
      {
        uploadFile: async (request) => ({
          operationId: request.operationId,
          kind: "upload",
          path: request.path,
          revision: "uploaded-revision",
          replayed: false,
          warnings: [],
        }),
        readFile: async () => {
          await listed;
          return {
            kind: "binary",
            revision: "uploaded-revision",
            size: 4,
            mediaType: "application/octet-stream",
          };
        },
      },
    );
    const listedPaths = async () =>
      (await services.api.getCachedTree?.())?.entries.map(
        (entry) => entry.path,
      );

    let recovered:
      | Awaited<ReturnType<SyncServices["recoverStaleMutation"]>>
      | undefined;
    await act(async () => {
      recovered = await services.recoverStaleMutation({
        claimId: "stale-upload",
        kind: "pending",
        mode: "copy",
        destinationPath: "restored.bin",
      });
    });

    // The server's answer about the new file is still outstanding.
    expect(recovered).toEqual({
      path: "restored.bin",
      revision: "uploaded-revision",
    });
    expect(await listedPaths()).toEqual([]);
    await act(async () => listRecovered());
    await waitFor(async () =>
      expect(await listedPaths()).toEqual(["restored.bin"]),
    );
    await cleanup();
  });

  test("copies every file of a stale batch upload next to the destination", async () => {
    const uploaded: Array<{ parentPath: string; files: unknown[] }> = [];
    const { services, remaining, cleanup } = await renderStaleUpload(
      [
        { path: "inbox/a.bin", bytes: [1, 2] },
        { path: "inbox/b.bin", bytes: [3, 4, 5] },
      ],
      {
        uploadFiles: async ({ files, ...request }) => {
          uploaded.push({
            parentPath: request.parentPath,
            files: await Promise.all(
              files.map(async (file) => ({
                name: file.name,
                bytes: [...new Uint8Array(await file.arrayBuffer())],
              })),
            ),
          });
          return {
            operationId: request.operationId,
            kind: "batch_upload",
            path: "restored/a copy.bin",
            revision: "uploaded-revision",
            replayed: false,
            warnings: [],
          } as Awaited<ReturnType<NonNullable<BrowserApi["uploadFiles"]>>>;
        },
      },
    );

    await act(async () => {
      await services.recoverStaleMutation({
        claimId: "stale-upload",
        kind: "pending",
        mode: "copy",
        destinationPath: "restored/a copy.bin",
      });
    });

    expect(uploaded).toEqual([
      {
        parentPath: "restored",
        files: [
          { name: "a copy.bin", bytes: [1, 2] },
          { name: "b.bin", bytes: [3, 4, 5] },
        ],
      },
    ]);
    expect(await remaining()).toEqual({
      claim: false,
      snapshots: 0,
      pending: 0,
    });
    await cleanup();
  });

  test.each([
    ["reapplied to the open text", "reapply"],
    ["copied when the upload fails", "copy"],
  ] as const)(
    "keeps a stale upload and its bytes when it cannot be %s",
    async (_case, mode) => {
      const { services, remaining, cleanup } = await renderStaleUpload(
        [{ path: "photo.bin", bytes: [255, 0, 8, 17] }],
        {
          uploadFile: async () => {
            throw new ApiError(409, "destination_exists");
          },
        },
      );

      await expect(
        services.recoverStaleMutation({
          claimId: "stale-upload",
          kind: "pending",
          mode,
          destinationPath: "current.md",
        }),
      ).rejects.toThrow();

      expect(await remaining()).toEqual({
        claim: true,
        snapshots: 1,
        pending: 0,
      });
      await cleanup();
    },
  );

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
          controller: compatibleContentReader(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          register: async () =>
            Object.assign(new EventTarget(), { waiting: null }),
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
            content: request.content,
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
            content: request.content,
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
    if (!stalePending || stalePending.serverRequest)
      throw new Error("stale recovery pending unavailable");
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

  test("does not resurrect an in-flight recovery conflict after a newer recovery retires it", async () => {
    const databaseName = `slate-provider-in-flight-retirement-${crypto.randomUUID()}`;
    const database = await openSlateDatabase(databaseName);
    await database.put("settings", {
      key: "mutationClaim:draft:race.md",
      value: {
        claimId: "draft:race.md",
        kind: "draft",
        generation: 17,
        requestedPath: "race.md",
        effectivePath: "race.md",
        baseRevision: "stale-1",
        errorCode: "stale_mutation_path",
        payload: {
          path: "race.md",
          revision: 17,
          baseRevision: "stale-1",
          content: "literal recovered once",
          updatedAt: 17,
        },
      },
    });
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
      },
    });
    const firstSaveStarted = Promise.withResolvers<void>();
    const releaseFirstSave = Promise.withResolvers<void>();
    const requests: Parameters<BrowserApi["saveText"]>[0][] = [];
    capturedSyncServices = null;
    const view = render(
      <SyncProvider
        api={transportApi(async (request) => {
          requests.push(request);
          if (request.path === "first.md") {
            firstSaveStarted.resolve();
            await releaseFirstSave.promise;
            throw { status: 409 };
          }
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision: "second-saved",
            content: request.content,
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
    let firstRecovery!: Promise<unknown>;
    let secondRecovery!: Promise<unknown>;
    const inspector = await openSlateDatabase(databaseName);
    try {
      firstRecovery = services.recoverStaleMutation({
        claimId: "draft:race.md",
        kind: "draft",
        mode: "reapply",
        destinationPath: "first.md",
      });
      await firstSaveStarted.promise;
      const firstOperationId = requests[0]?.operationId;
      if (!firstOperationId) throw new Error("first operation unavailable");

      secondRecovery = services.recoverStaleMutation({
        claimId: "draft:race.md",
        kind: "draft",
        mode: "reapply",
        destinationPath: "second.md",
      });
      await waitFor(async () => {
        expect(
          await inspector.get("pendingOperations", firstOperationId),
        ).toBeUndefined();
      });
      releaseFirstSave.resolve();
      const [firstSettlement, secondSettlement] = await Promise.allSettled([
        firstRecovery,
        secondRecovery,
      ]);
      const [oldPending, oldConflict, oldReceipt, remainingClaim] =
        await Promise.all([
          inspector.get("pendingOperations", firstOperationId),
          inspector.get("conflicts", firstOperationId),
          inspector.get(
            "settings",
            `syncOperationOutcome:${encodeURIComponent(firstOperationId)}`,
          ),
          inspector.get("settings", "mutationClaim:draft:race.md"),
        ]);

      expect(firstSettlement).toMatchObject({
        status: "rejected",
        reason: { status: 409 },
      });
      expect(secondSettlement).toMatchObject({
        status: "fulfilled",
        value: {
          path: "second.md",
          content: "literal recovered once",
          revision: "second-saved",
        },
      });
      expect(requests.map((request) => request.path)).toEqual([
        "first.md",
        "second.md",
      ]);
      expect(oldPending).toBeUndefined();
      expect(oldConflict).toBeUndefined();
      expect(oldReceipt).toBeUndefined();
      expect(remainingClaim).toBeUndefined();
      expect(await inspector.getAll("pendingOperations")).toEqual([]);
      expect(await inspector.getAll("conflicts")).toEqual([]);
    } finally {
      releaseFirstSave.resolve();
      await Promise.allSettled([
        firstRecovery ?? Promise.resolve(),
        secondRecovery ?? Promise.resolve(),
      ]);
      inspector.close();
      view.unmount();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("does not consume a stale claim from an old same-ID saved outcome", async () => {
    const databaseName = `slate-provider-outcome-identity-${crypto.randomUUID()}`;
    const claimId = "draft:outcome-race.md";
    const destinationPath = "recovered.md";
    const destinationDigest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(destinationPath),
    );
    const destinationFingerprint = Array.from(
      new Uint8Array(destinationDigest),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const recoveryOperationId = `stale-reapply:draft:${encodeURIComponent(claimId)}:17:${destinationFingerprint}`;
    const staleClaim = {
      claimId,
      kind: "draft" as const,
      generation: 17,
      requestedPath: "outcome-race.md",
      effectivePath: "outcome-race.md",
      baseRevision: "stale-1",
      errorCode: "stale_mutation_path" as const,
      payload: {
        path: "outcome-race.md",
        revision: 17,
        baseRevision: "stale-1",
        content: "replacement recovery literal",
        updatedAt: 17,
      },
    };
    const oldOperation = {
      operationId: recoveryOperationId,
      path: destinationPath,
      baseRevision: "target-old-1",
      content: "old unrelated literal",
      createdAt: 1,
      confirmationRequired: true,
    };
    const blocker = {
      operationId: "provider-outcome-blocker",
      path: "blocker.md",
      baseRevision: "blocker-1",
      content: "blocker literal",
      createdAt: 2,
    };
    const replacement = {
      ...oldOperation,
      baseRevision: "target-new-1",
      content: staleClaim.payload.content,
      createdAt: 3,
    };
    const database = await openSlateDatabase(databaseName);
    await Promise.all([
      database.put("settings", {
        key: `mutationClaim:${claimId}`,
        value: staleClaim,
      }),
      database.put("pendingOperations", oldOperation),
    ]);
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
      },
    });
    const statusRequest = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const oldSaveStarted = Promise.withResolvers<void>();
    const releaseOldSave = Promise.withResolvers<void>();
    const recoverySynchronizationStarted = Promise.withResolvers<void>();
    const synchronizeOperation = SyncEngine.prototype.synchronizeOperation;
    const synchronizeOperationSpy = vi
      .spyOn(SyncEngine.prototype, "synchronizeOperation")
      .mockImplementation(function (this: SyncEngine, operationId) {
        if (operationId === recoveryOperationId) {
          recoverySynchronizationStarted.resolve();
        }
        return synchronizeOperation.call(this, operationId);
      });
    const requests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const baseApi = transportApi(async (request) => {
      requests.push(request);
      if (request.content === oldOperation.content) {
        oldSaveStarted.resolve();
        await releaseOldSave.promise;
        return {
          operationId: request.operationId,
          kind: "save",
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "old-saved-2",
        };
      }
      if (request.operationId === blocker.operationId) {
        throw { status: 503 };
      }
      return {
        operationId: request.operationId,
        kind: "save",
        path: request.path,
        replayed: false,
        warnings: [],
        revision: "replacement-saved-2",
      };
    });
    const api: BrowserApi = {
      ...baseApi,
      getTree: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
    };
    capturedSyncServices = null;
    const view = render(
      <SyncProvider
        api={api}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <RecoveryProbe />
      </SyncProvider>,
    );
    let recovery!: Promise<unknown>;
    const competingDatabase = await openSlateDatabase(databaseName);
    try {
      await waitFor(() =>
        expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
      );
      const services = capturedSyncServices as SyncServices | null;
      if (!services) throw new Error("sync services unavailable");
      window.dispatchEvent(new Event("online"));
      await oldSaveStarted.promise;
      expect(statusRequest).toHaveBeenCalledWith(
        "/api/v1/status",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      await Promise.all([
        competingDatabase.put("pendingOperations", blocker),
        competingDatabase.put("pendingOperations", replacement),
      ]);
      recovery = services.recoverStaleMutation({
        claimId,
        kind: "draft",
        mode: "reapply",
        destinationPath,
      });
      await recoverySynchronizationStarted.promise;
      releaseOldSave.resolve();

      await expect(recovery).rejects.toThrow("sync_save_failed");
      expect(requests.map((request) => request.content)).toEqual([
        oldOperation.content,
        blocker.content,
      ]);
      expect(
        await competingDatabase.get("pendingOperations", recoveryOperationId),
      ).toEqual(replacement);
      expect(
        await competingDatabase.get("settings", `mutationClaim:${claimId}`),
      ).toEqual({ key: `mutationClaim:${claimId}`, value: staleClaim });
    } finally {
      releaseOldSave.resolve();
      await Promise.allSettled([recovery ?? Promise.resolve()]);
      synchronizeOperationSpy.mockRestore();
      statusRequest.mockRestore();
      competingDatabase.close();
      view.unmount();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("does not retire recovery artifacts after the stale claim identity was replaced", async () => {
    const databaseName = `slate-provider-retirement-claim-cas-${crypto.randomUUID()}`;
    const claimId = "shared-claim";
    const firstOperation = {
      operationId: claimId,
      path: "first-source.md",
      baseRevision: "stale-1",
      content: "first stale literal",
      createdAt: 1,
      confirmationRequired: true,
    };
    const secondOperation = {
      ...firstOperation,
      path: "second-source.md",
      baseRevision: "stale-2",
      content: "second stale literal",
      createdAt: 2,
      confirmationRequired: false,
    };
    const firstClaim = {
      claimId,
      kind: "pending" as const,
      requestedPath: firstOperation.path,
      effectivePath: firstOperation.path,
      baseRevision: firstOperation.baseRevision,
      errorCode: "stale_mutation_path" as const,
      payload: firstOperation,
    };
    const secondClaim = {
      claimId,
      kind: "pending" as const,
      requestedPath: secondOperation.path,
      effectivePath: secondOperation.path,
      baseRevision: secondOperation.baseRevision,
      errorCode: "stale_mutation_path" as const,
      payload: secondOperation,
    };
    const recoveryArtifactId =
      "stale-reapply:pending:shared-claim:newer-recovery";
    const recoveryPending = {
      operationId: recoveryArtifactId,
      path: "second-target.md",
      baseRevision: "target-1",
      content: secondOperation.content,
      createdAt: 3,
      confirmationRequired: true,
    };
    const recoveryConflict = {
      operationId: recoveryArtifactId,
      path: recoveryPending.path,
      baseRevision: recoveryPending.baseRevision,
      localValue: recoveryPending.content,
      serverValue: "server literal",
      serverRevision: "target-2",
      createdAt: recoveryPending.createdAt,
      confirmationRequired: true,
    };
    const recoveryReceipt = {
      key: `syncOperationOutcome:${encodeURIComponent(recoveryArtifactId)}` as const,
      value: JSON.stringify({
        operationId: recoveryArtifactId,
        path: recoveryPending.path,
        revision: "target-2",
      }),
    };
    const database = await openSlateDatabase(databaseName);
    await database.put("settings", {
      key: "mutationClaim:pending:shared-claim",
      value: firstClaim,
    });
    database.close();
    vi.stubGlobal("navigator", {
      onLine: true,
      storage: { persist: async () => true },
      serviceWorker: {
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
      },
    });
    const digestStarted = Promise.withResolvers<void>();
    const releaseDigest = Promise.withResolvers<void>();
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    const digestSpy = vi
      .spyOn(crypto.subtle, "digest")
      .mockImplementation(async (algorithm, data) => {
        digestStarted.resolve();
        await releaseDigest.promise;
        return originalDigest(algorithm, data);
      });
    const baseApi = transportApi(async () => {
      throw new Error("unexpected save");
    });
    const api: BrowserApi = {
      ...baseApi,
      readFile: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
    };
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
      expect(capturedSyncServices?.staleRecoveries).toHaveLength(1),
    );
    const services = capturedSyncServices as SyncServices | null;
    if (!services) throw new Error("sync services unavailable");
    let recovery!: Promise<unknown>;
    const competingDatabase = await openSlateDatabase(databaseName);
    try {
      recovery = services.recoverStaleMutation({
        claimId,
        kind: "pending",
        mode: "reapply",
        destinationPath: "first-target.md",
      });
      await digestStarted.promise;
      await Promise.all([
        competingDatabase.put("settings", {
          key: "mutationClaim:pending:shared-claim",
          value: secondClaim,
        }),
        competingDatabase.put("pendingOperations", recoveryPending),
        competingDatabase.put("conflicts", recoveryConflict),
        competingDatabase.put("settings", recoveryReceipt),
      ]);
      releaseDigest.resolve();

      await expect(recovery).rejects.toThrow("offline_file_unavailable");
      expect(
        await competingDatabase.get(
          "settings",
          "mutationClaim:pending:shared-claim",
        ),
      ).toEqual({
        key: "mutationClaim:pending:shared-claim",
        value: secondClaim,
      });
      expect(
        await competingDatabase.get("pendingOperations", recoveryArtifactId),
      ).toEqual(recoveryPending);
      expect(
        await competingDatabase.get("conflicts", recoveryArtifactId),
      ).toEqual(recoveryConflict);
      expect(
        await competingDatabase.get("settings", recoveryReceipt.key),
      ).toEqual(recoveryReceipt);
    } finally {
      releaseDigest.resolve();
      await Promise.allSettled([recovery ?? Promise.resolve()]);
      digestSpy.mockRestore();
      competingDatabase.close();
      view.unmount();
      await deleteSlateDatabase(databaseName);
    }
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
            content: request.content,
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
            content: request.content,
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
            content: request.content,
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
            content: request.content,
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
        controller: compatibleContentReader(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        register: async () =>
          Object.assign(new EventTarget(), { waiting: null }),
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
  test("stops waiting for the server's answer when pending requests are cancelled", async () => {
    const api = transportApi(async () => {
      throw new Error("unused");
    });
    api.serverAnswers = (signal) =>
      new Promise((resolve) =>
        signal?.addEventListener("abort", () => resolve(false)),
      );
    const transport = new BrowserSyncTransport(api);
    const answering = transport.serverAnswers();
    transport.cancelPendingRequests();
    await expect(answering).resolves.toBe(false);
  });

  test("lists a file unchanged by size and modification time without reading it", async () => {
    const api = transportApi(async () => {
      throw new Error("unused");
    });
    api.getTree = async () => ({
      entries: [
        {
          path: "same.md",
          type: "file",
          hidden: false,
          size: 4,
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        {
          path: "edited.md",
          type: "file",
          hidden: false,
          size: 14,
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          path: "relisted.md",
          type: "file",
          hidden: false,
          size: 4,
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        {
          path: "evicted.md",
          type: "file",
          hidden: false,
          size: 4,
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    const read = vi.fn(api.readFile);
    api.readFile = read;
    const listedAs = { size: 4, updatedAt: "2026-12-01T00:00:00.000Z" };
    const cached = (path: string) => ({
      path,
      kind: "text" as const,
      revision: `${path}-revision`,
      size: 4,
      entryType: "file" as const,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
      updatedAt: listedAs.updatedAt,
      listedAs,
    });
    // A row another writer refreshed from the listing alone, without
    // reading its content, carries no listing of its own and is read.
    const { listedAs: _listed, ...relisted } = cached("relisted.md");
    const known = new Map<string, ReplicaRecord>([
      ["same.md", cached("same.md")],
      ["edited.md", cached("edited.md")],
      ["relisted.md", relisted],
      ["evicted.md", { ...cached("evicted.md"), onlineOnly: true }],
    ]);

    const entries = await new BrowserSyncTransport(api).listEntries(known);

    expect(read.mock.calls.map(([path]) => path)).toEqual([
      "edited.md",
      "relisted.md",
      "evicted.md",
    ]);
    expect(entries.find((entry) => entry.path === "same.md")).toMatchObject({
      unchanged: true,
      revision: "same.md-revision",
    });
    expect(entries.find((entry) => entry.path === "edited.md")).toMatchObject({
      revision: "server-2",
    });
    expect(
      entries.find((entry) => entry.path === "edited.md")?.unchanged,
    ).toBeUndefined();

    expect(
      entries.find((entry) => entry.path === "edited.md")?.listedAs,
    ).toEqual({ size: 14, updatedAt: "2026-12-08T00:00:00.000Z" });

    read.mockClear();
    await new BrowserSyncTransport(api).listEntries();
    expect(read).toHaveBeenCalledTimes(4);
  });

  test.each([404, 409])(
    "recognizes a deleted save target after HTTP %s",
    async (status) => {
      const api = transportApi(async () => {
        throw new ApiError(
          status,
          status === 404 ? "vault_path_not_found" : "revision_conflict",
        );
      });
      api.readFile = async () => {
        throw new ApiError(404, "vault_path_not_found");
      };
      const transport = new BrowserSyncTransport(api);
      await expect(
        transport.save({
          operationId: "deleted-edit",
          path: "deleted.html",
          baseRevision: "before-deletion",
          content: "local edit",
          createdAt: 1,
        }),
      ).resolves.toEqual({ status: "deleted" });
    },
  );

  test.each([
    ["operation ID", { operationId: "different-operation" }],
    ["kind", { kind: "move" as const }],
    ["path", { path: "different.md" }],
    ["missing revision", { revision: undefined }],
    ["empty revision", { revision: "" }],
    ["numeric revision", { revision: 123 as unknown as string }],
    [
      "object revision",
      { revision: { value: "server-2" } as unknown as string },
    ],
  ] as const)(
    "rejects a successful response with mismatched %s",
    async (_field, mismatch) => {
      const transport = new BrowserSyncTransport(
        transportApi(async (request) => ({
          operationId: request.operationId,
          kind: "save",
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "server-2",
          ...mismatch,
        })),
      );

      await expect(
        transport.save({
          operationId: "stable-operation",
          path: "note.md",
          baseRevision: "server-1",
          content: "local literal",
          createdAt: 1,
        }),
      ).resolves.toEqual({ status: "failed", kind: "protocol" });
    },
  );

  test.each([
    [
      "valid empty content",
      { content: "" },
      {
        status: "conflict",
        serverValue: "",
        serverRevision: "server-2",
        serverTextFormat: { encoding: "utf-8", bom: false, newline: "lf" },
      },
    ],
    [
      "numeric content",
      { content: 123 as unknown as string },
      { status: "failed", kind: "protocol" },
    ],
    [
      "object content",
      { content: { value: "server" } as unknown as string },
      { status: "failed", kind: "protocol" },
    ],
    [
      "missing revision",
      { revision: undefined as unknown as string },
      { status: "failed", kind: "protocol" },
    ],
    [
      "empty revision",
      { revision: "" },
      { status: "failed", kind: "protocol" },
    ],
    [
      "numeric revision",
      { revision: 123 as unknown as string },
      { status: "failed", kind: "protocol" },
    ],
    [
      "object revision",
      { revision: { value: "server-2" } as unknown as string },
      { status: "failed", kind: "protocol" },
    ],
  ] as const)(
    "validates the conflict read response with %s",
    async (_name, mismatch, expected) => {
      const api = transportApi(async () => {
        throw { status: 409 };
      });
      const transport = new BrowserSyncTransport({
        ...api,
        readFile: async () =>
          ({
            kind: "text",
            content: "server literal",
            revision: "server-2",
            size: 14,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
            ...mismatch,
          }) as Awaited<ReturnType<BrowserApi["readFile"]>>,
      });

      await expect(
        transport.save({
          operationId: "stable-conflict-operation",
          path: "note.md",
          baseRevision: "server-1",
          content: "local literal",
          createdAt: 1,
        }),
      ).resolves.toEqual(expected);
    },
  );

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
