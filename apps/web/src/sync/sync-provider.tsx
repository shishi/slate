import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { NetworkError } from "../api/client";
import type {
  OperationResult,
  VaultFileResponse,
  VaultTreeResponse,
} from "../api/generated";
import type { BrowserApi } from "../app";
import {
  type BrowserMutationGate,
  createBrowserMutationGate,
} from "../storage/browser-mutation";
import {
  type MoveIntentRecord,
  openSlateDatabase,
  type SlateDatabase,
} from "../storage/database";
import {
  DraftQueue,
  type DraftSnapshot,
  type DraftStatus,
} from "../storage/draft-queue";
import { createLocalVault, type LocalVault } from "../storage/local-vault";
import {
  type RemoteEntry,
  type SaveResult,
  SyncEngine,
  type SyncState,
  type SyncTransport,
} from "./sync-engine";

export type SyncServices = {
  api: BrowserApi;
  state: SyncState;
  draftStatus: DraftStatus | null;
  enqueueDraft: (snapshot: DraftSnapshot) => Promise<void>;
  flushDrafts: () => Promise<void>;
  resolveConflict: (
    operationId: string,
    choice: "local" | "server",
  ) => Promise<{ value: string; revision: string }>;
};

const SyncContext = createContext<SyncServices | null>(null);
const decoder = new TextDecoder();

function isConflict(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 409,
  );
}

function kindFor(path: string, file: VaultFileResponse): RemoteEntry["kind"] {
  if (file.kind !== "text") return "binary";
  return /\.html?$/i.test(path) ? "html" : "text";
}

function transportFailure(error: unknown): SaveResult {
  if (error instanceof NetworkError) {
    return { status: "failed", kind: "network" };
  }
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 500
  ) {
    return { status: "failed", kind: "server" };
  }
  return { status: "failed", kind: "protocol" };
}

export class BrowserSyncTransport implements SyncTransport {
  readonly #files = new Map<string, VaultFileResponse>();

  constructor(private readonly api: BrowserApi) {}

  async listEntries(): Promise<RemoteEntry[]> {
    const tree = await this.api.getTree();
    const entries: RemoteEntry[] = [];
    for (const entry of tree.entries) {
      if (entry.type === "directory") {
        entries.push({
          path: entry.path,
          kind: "metadata",
          revision: "directory",
          size: 0,
          entryType: "directory",
          hidden: entry.hidden,
        });
        continue;
      }
      const file = await this.api.readFile(entry.path);
      this.#files.set(entry.path, file);
      entries.push({
        path: entry.path,
        kind: kindFor(entry.path, file),
        revision: file.revision,
        size: file.size,
        entryType: "file",
        hidden: entry.hidden,
      });
    }
    return entries;
  }

  async readEntry(entry: RemoteEntry): Promise<string | Uint8Array> {
    const file = this.#files.get(entry.path);
    if (file?.kind === "text" && file.content !== undefined)
      return file.content;
    const response = await fetch(
      `/api/v1/content?path=${encodeURIComponent(entry.path)}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) throw new Error("replica_content_unavailable");
    return new Uint8Array(await response.arrayBuffer());
  }

  async save(
    operation: Parameters<SyncTransport["save"]>[0],
  ): Promise<SaveResult> {
    let result: OperationResult;
    try {
      result = await this.api.saveText({
        operationId: operation.operationId,
        actor: "user",
        client: "slate-web",
        path: operation.path,
        baseRevision: operation.baseRevision,
        content: operation.content,
      });
    } catch (error) {
      if (!isConflict(error)) return transportFailure(error);
      try {
        const server = await this.api.readFile(operation.path);
        if (server.kind !== "text" || server.content === undefined) {
          return { status: "failed", kind: "protocol" };
        }
        return {
          status: "conflict",
          serverValue: server.content,
          serverRevision: server.revision,
        };
      } catch (readError) {
        return transportFailure(readError);
      }
    }
    if (!result.revision) return { status: "failed", kind: "protocol" };
    return { status: "saved", revision: result.revision };
  }
}

async function cacheTree(
  database: SlateDatabase,
  vault: LocalVault,
  tree: VaultTreeResponse,
): Promise<void> {
  const remotePaths = new Set(tree.entries.map((entry) => entry.path));
  const protectedPaths = new Set([
    ...(await database.getAll("drafts")).map((draft) => draft.path),
    ...(await database.getAll("pendingOperations")).map(
      (operation) => operation.path,
    ),
    ...(await database.getAll("conflicts")).map((conflict) => conflict.path),
  ]);
  for (const path of [...protectedPaths]) {
    const segments = path.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      protectedPaths.add(segments.slice(0, index).join("/"));
    }
  }
  for (const cached of await database.getAll("replica")) {
    const neededLegacyAncestor =
      cached.entryType === undefined &&
      [...remotePaths, ...protectedPaths].some((path) =>
        isPathAtOrBelow(path, cached.path),
      );
    if (
      remotePaths.has(cached.path) ||
      protectedPaths.has(cached.path) ||
      neededLegacyAncestor
    ) {
      continue;
    }
    if (cached.entryType === "file") {
      await vault.remove(cached.path);
    } else if (cached.entryType === undefined) {
      for (const path of await vault.list()) {
        if (isPathAtOrBelow(path, cached.path)) await vault.remove(path);
      }
    }
    await database.delete("replica", cached.path);
  }
  for (const entry of tree.entries) {
    const current = await database.get("replica", entry.path);
    await database.put("replica", {
      path: entry.path,
      kind: current?.kind ?? "metadata",
      revision: current?.revision ?? "metadata",
      size: entry.size ?? current?.size ?? 0,
      synced: current?.synced ?? true,
      lastAccessed: current?.lastAccessed ?? Date.now(),
      onlineOnly: current?.onlineOnly ?? entry.type === "file",
      entryType: entry.type,
      hidden: entry.hidden,
    });
  }
}

function isPathAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

function movedPath(path: string, source: string, destination: string): string {
  return path === source
    ? destination
    : `${destination}${path.slice(source.length)}`;
}

async function moveCachedEntries(
  database: SlateDatabase,
  vault: LocalVault,
  source: string,
  destination: string,
): Promise<void> {
  const cachedEntries = (await database.getAll("replica")).filter((entry) =>
    isPathAtOrBelow(entry.path, source),
  );
  for (const cached of cachedEntries) {
    const nextPath = movedPath(cached.path, source, destination);
    if (cached.entryType === "file") {
      const content = await vault.read(cached.path);
      if (content) await vault.write(nextPath, content);
      await vault.remove(cached.path);
    }
    await database.put("replica", { ...cached, path: nextPath });
    await database.delete("replica", cached.path);
  }
}

async function hasUnsyncedWorkAtOrBelow(
  database: SlateDatabase,
  source: string,
): Promise<boolean> {
  const transaction = database.transaction(
    ["drafts", "pendingOperations", "conflicts"],
    "readonly",
  );
  const [drafts, pendingOperations, conflicts] = await Promise.all([
    transaction.objectStore("drafts").getAll(),
    transaction.objectStore("pendingOperations").getAll(),
    transaction.objectStore("conflicts").getAll(),
  ]);
  await transaction.done;
  return [...drafts, ...pendingOperations, ...conflicts].some((record) =>
    isPathAtOrBelow(record.path, source),
  );
}

async function createMoveIntent(
  database: SlateDatabase,
  request: Parameters<BrowserApi["moveEntry"]>[0],
): Promise<MoveIntentRecord> {
  const mappings = (await database.getAll("replica"))
    .filter(
      (entry) =>
        entry.entryType === "file" &&
        isPathAtOrBelow(entry.path, request.sourcePath),
    )
    .map((entry) => ({
      sourcePath: entry.path,
      destinationPath: movedPath(
        entry.path,
        request.sourcePath,
        request.destinationPath,
      ),
      baseRevision: entry.revision,
    }));
  return {
    operationId: request.operationId,
    actor: request.actor,
    client: request.client,
    sourcePath: request.sourcePath,
    destinationPath: request.destinationPath,
    baseRevision: request.baseRevision,
    createdAt: Date.now(),
    status: "moving",
    mappings,
  };
}

function treeContainsPath(tree: VaultTreeResponse, path: string): boolean {
  return tree.entries.some((entry) => isPathAtOrBelow(entry.path, path));
}

async function reconcileMoveIntents(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  mutationGate: BrowserMutationGate,
): Promise<void> {
  await mutationGate.runExclusive(async () => {
    const intents = await database.getAll("moveIntents");
    if (intents.some((intent) => intent.status === "conflict")) {
      throw new Error("move_reconciliation_conflict");
    }
    for (const intent of intents) {
      if (intent.status !== "moving") continue;
      const tree = await remote.getTree();
      const sourceExists = treeContainsPath(tree, intent.sourcePath);
      const destinationExists = treeContainsPath(tree, intent.destinationPath);
      if (sourceExists === destinationExists) {
        await database.put("moveIntents", {
          ...intent,
          status: "conflict",
        });
        throw new Error("move_reconciliation_conflict");
      }
      if (sourceExists) {
        await remote.moveEntry({
          operationId: intent.operationId,
          actor: intent.actor,
          client: intent.client,
          sourcePath: intent.sourcePath,
          destinationPath: intent.destinationPath,
          baseRevision: intent.baseRevision,
        });
      }
      await moveCachedEntries(
        database,
        vault,
        intent.sourcePath,
        intent.destinationPath,
      );
      await database.put("moveIntents", {
        ...intent,
        status: "completed",
      });
    }
  });
}

async function cacheFile(
  database: SlateDatabase,
  vault: LocalVault,
  path: string,
  file: VaultFileResponse,
): Promise<void> {
  const content = file.kind === "text" ? file.content : undefined;
  if (content !== undefined)
    await vault.write(path, new TextEncoder().encode(content));
  const current = await database.get("replica", path);
  await database.put("replica", {
    path,
    kind: kindFor(path, file),
    revision: file.revision,
    size: file.size,
    synced: true,
    lastAccessed: Date.now(),
    onlineOnly: content === undefined,
    entryType: "file",
    hidden:
      current?.hidden ?? path.split("/").some((part) => part.startsWith(".")),
  });
}

function operationResult(
  request: Parameters<BrowserApi["saveText"]>[0],
  revision: string,
): OperationResult {
  return {
    operationId: request.operationId,
    kind: "save",
    path: request.path,
    replayed: false,
    warnings: [],
    revision,
  };
}

export function createOfflineApi(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  engine: SyncEngine,
  queue: DraftQueue,
  mutationGate: BrowserMutationGate = createBrowserMutationGate(),
): BrowserApi {
  return {
    ...remote,
    getTree: async () => {
      await reconcileMoveIntents(remote, database, vault, mutationGate);
      try {
        const tree = await remote.getTree();
        await cacheTree(database, vault, tree);
        return tree;
      } catch {
        const entries = (await database.getAll("replica"))
          .filter((entry) => entry.entryType !== undefined)
          .map((entry) => ({
            path: entry.path,
            type: entry.entryType as "directory" | "file",
            hidden: entry.hidden ?? false,
            size: entry.entryType === "file" ? entry.size : undefined,
          }));
        if (entries.length === 0) throw new Error("offline_tree_unavailable");
        return { entries };
      }
    },
    readFile: async (path) => {
      try {
        const file = await remote.readFile(path);
        await cacheFile(database, vault, path, file);
        return file;
      } catch {
        const replica = await database.get("replica", path);
        const content = await vault.read(path);
        if (!replica || !content || replica.onlineOnly) {
          throw new Error("offline_file_unavailable");
        }
        return {
          kind: "text",
          content: decoder.decode(content),
          revision: replica.revision,
          size: replica.size,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      }
    },
    saveText: async (request) => {
      await queue.flush();
      await engine.enqueue({
        operationId: request.operationId,
        path: request.path,
        baseRevision: request.baseRevision,
        content: request.content,
      });
      await database.delete("drafts", request.path);
      await engine.synchronize();
      if (
        engine.state.conflicts.some(
          (conflict) => conflict.operationId === request.operationId,
        )
      ) {
        throw { status: 409 };
      }
      if (engine.state.status === "save_error") {
        throw new Error("sync_save_failed");
      }
      const replica = await database.get("replica", request.path);
      return operationResult(
        request,
        replica?.revision ?? request.baseRevision,
      );
    },
    moveEntry: async (request) => {
      await reconcileMoveIntents(remote, database, vault, mutationGate);
      await queue.flush();
      return mutationGate.runExclusive(async () => {
        if (await hasUnsyncedWorkAtOrBelow(database, request.sourcePath)) {
          throw new Error("move_blocked_by_unsynced_work");
        }
        const intent = await createMoveIntent(database, request);
        await database.put("moveIntents", intent);
        let result: Awaited<ReturnType<BrowserApi["moveEntry"]>>;
        try {
          result = await remote.moveEntry(request);
        } catch (error) {
          if (!(error instanceof NetworkError)) {
            await database.delete("moveIntents", intent.operationId);
          }
          throw error;
        }
        await moveCachedEntries(
          database,
          vault,
          request.sourcePath,
          request.destinationPath,
        );
        await database.put("moveIntents", {
          ...intent,
          status: "completed",
        });
        return result;
      });
    },
  };
}

export function UpdateBanner({
  updateAvailable,
  hasPendingWork,
  onApply,
}: {
  updateAvailable: boolean;
  hasPendingWork: boolean;
  onApply: () => void;
}) {
  if (!updateAvailable) return null;
  return (
    <aside aria-label="アプリ更新" role="status">
      <p>更新を利用できます。</p>
      {hasPendingWork ? <p>保留中の編集を同期してから適用できます。</p> : null}
      <button disabled={hasPendingWork} onClick={onApply} type="button">
        更新を適用
      </button>
    </aside>
  );
}

export function StoragePersistenceStatus({
  persistent,
}: {
  persistent: boolean | null;
}) {
  return (
    <output aria-live="polite">
      永続ストレージ:{" "}
      {persistent === null ? "確認中" : persistent ? "有効" : "未許可"}
    </output>
  );
}

export function startAutomaticSync(
  engine: SyncEngine,
  isOnline = () => navigator.onLine,
  browserWindow: Window = window,
): () => void {
  let synchronizing = false;
  const synchronize = async () => {
    const state = engine.state;
    if (
      synchronizing ||
      state.pendingCount === 0 ||
      state.status !== "offline"
    ) {
      return;
    }
    synchronizing = true;
    try {
      await engine.synchronize();
    } finally {
      synchronizing = false;
    }
  };
  const handleOnline = () => void synchronize();
  const retryTimer = browserWindow.setInterval(() => {
    if (isOnline()) void synchronize();
  }, 1_000);
  browserWindow.addEventListener("online", handleOnline);

  return () => {
    browserWindow.clearInterval(retryTimer);
    browserWindow.removeEventListener("online", handleOnline);
  };
}

export function SyncProvider({
  api,
  children,
}: {
  api: BrowserApi;
  children: ReactNode;
}) {
  const [services, setServices] = useState<SyncServices | null>(null);
  const [syncState, setSyncState] = useState<SyncState | null>(null);
  const [draftStatus, setDraftStatus] = useState<DraftStatus | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [registration, setRegistration] =
    useState<ServiceWorkerRegistration | null>(null);

  useEffect(() => {
    let active = true;
    let close: (() => void) | undefined;
    void (async () => {
      const database = await openSlateDatabase();
      const vault = await createLocalVault();
      const mutationGate = createBrowserMutationGate();
      let moveRecoveryFailed = false;
      try {
        await reconcileMoveIntents(api, database, vault, mutationGate);
      } catch {
        moveRecoveryFailed = true;
      }
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(api),
        mutationGate,
      });
      const queue = new DraftQueue({
        database,
        mutationGate,
        onStatus: (status) => {
          if (active) setDraftStatus(status);
        },
      });
      const unsubscribe = engine.subscribe((state) => {
        if (active) setSyncState(state);
      });
      await engine.initialize();
      if (!active) {
        unsubscribe();
        database.close();
        return;
      }
      if (moveRecoveryFailed) {
        setSyncState({ ...engine.state, status: "save_error" });
      }
      const stopAutomaticSync = startAutomaticSync(engine);
      close = () => {
        stopAutomaticSync();
        unsubscribe();
        database.close();
      };
      setServices({
        api: createOfflineApi(
          api,
          database,
          vault,
          engine,
          queue,
          mutationGate,
        ),
        state: engine.state,
        draftStatus: null,
        enqueueDraft: (snapshot) => queue.enqueue(snapshot),
        flushDrafts: () => queue.flush(),
        resolveConflict: async (operationId, choice) => {
          const conflict = engine.state.conflicts.find(
            (candidate) => candidate.operationId === operationId,
          );
          if (!conflict) throw new Error("conflict_not_found");
          const replacement = await engine.resolveConflict(operationId, choice);
          if (choice === "local") {
            await engine.synchronize();
            if (
              replacement &&
              engine.state.conflicts.some(
                (candidate) =>
                  candidate.operationId === replacement.operationId,
              )
            ) {
              throw { status: 409 };
            }
          }
          const replica = await database.get("replica", conflict.path);
          return {
            value:
              choice === "local" ? conflict.localValue : conflict.serverValue,
            revision: replica?.revision ?? conflict.serverRevision,
          };
        },
      });
    })().catch(() => {
      if (active)
        setSyncState({
          status: "error",
          persistentStorage: false,
          pendingCount: 0,
          conflicts: [],
        });
    });
    return () => {
      active = false;
      close?.();
    };
  }, [api]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let active = true;
    void navigator.serviceWorker.register("/sw.js").then((next) => {
      if (!active) return;
      setRegistration(next);
      if (next.waiting) setUpdateAvailable(true);
      next.addEventListener("updatefound", () => {
        const worker = next.installing;
        worker?.addEventListener("statechange", () => {
          if (
            worker.state === "installed" &&
            navigator.serviceWorker.controller
          ) {
            setUpdateAvailable(true);
          }
        });
      });
    });
    return () => {
      active = false;
    };
  }, []);

  const value = useMemo(() => {
    if (!services || !syncState) return null;
    return { ...services, state: syncState, draftStatus };
  }, [services, syncState, draftStatus]);
  const hasPendingWork = Boolean(
    value &&
      (value.state.pendingCount > 0 ||
        value.draftStatus === "draft_saving" ||
        value.draftStatus === "draft_error" ||
        value.draftStatus === "quota_error"),
  );
  const applyUpdate = () => {
    const worker = registration?.waiting;
    if (!worker) return;
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => globalThis.location.reload(),
      { once: true },
    );
    worker.postMessage({ type: "SKIP_WAITING" });
  };

  if (!value) return <p role="status">ローカルデータを準備中</p>;
  return (
    <SyncContext.Provider value={value}>
      <UpdateBanner
        hasPendingWork={hasPendingWork}
        onApply={applyUpdate}
        updateAvailable={updateAvailable}
      />
      <StoragePersistenceStatus persistent={value.state.persistentStorage} />
      {children}
    </SyncContext.Provider>
  );
}

export function useSyncServices(): SyncServices | null {
  return useContext(SyncContext);
}
