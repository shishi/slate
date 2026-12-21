// @vitest-environment jsdom

import "fake-indexeddb/auto";
import { deleteCharBackward, redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, NetworkError, PendingMutationError } from "./api/client";
import { putPendingOperation } from "./storage/byte-snapshots";
import { deleteSlateDatabase, openSlateDatabase } from "./storage/database";
import { DraftQueue } from "./storage/draft-queue";
import * as localVaultStorage from "./storage/local-vault";
import { SyncEngine } from "./sync/sync-engine";
import {
  BrowserSyncTransport,
  createOfflineApi,
  SyncProvider,
  useSyncServices,
} from "./sync/sync-provider";
import "./test/setup";
import { splitFrontmatter } from "../../../shared/frontmatter";
import { App, type BrowserApi } from "./app";
import { DEFAULT_LAYOUT_STATE } from "./features/workspace/layout-state";
import { ja } from "./ui/ja";

function updatedMarkdown(body: string) {
  const escapedBody = body.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return expect.stringMatching(
    new RegExp(
      `^---\\nupdated_at: \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}[+-]\\d{2}:\\d{2}\\n---\\n${escapedBody}(?![\\s\\S])`,
    ),
  );
}

const tree = {
  entries: [
    { path: "notes", type: "directory" as const, hidden: false },
    { path: "note.md", type: "file" as const, hidden: false, size: 10 },
    {
      path: "notes/day.md",
      type: "file" as const,
      hidden: false,
      size: 8,
    },
  ],
};

const scan = {
  status: "running" as const,
  progress: { completed: 3, total: 5 },
  issues: [{ code: "unreadable_entry", path: "private.md" }],
  limitations: [],
  orphanAnalysisComplete: true,
  orphanAssets: [],
};

function operationResult(
  operationId: string,
  kind:
    | "save"
    | "create_file"
    | "upload"
    | "batch_upload"
    | "batch_duplicate"
    | "create_directory"
    | "move"
    | "batch_move"
    | "batch_trash"
    | "undo"
    | "duplicate"
    | "trash"
    | "restore"
    | "purge",
  path: string,
  revision?: string,
  content?: string,
) {
  return {
    operationId,
    kind,
    path,
    replayed: false,
    warnings: [],
    revision,
    ...(content !== undefined ? { content } : {}),
  };
}

function createApi(overrides: Partial<BrowserApi> = {}): BrowserApi {
  return {
    getTree: async () => tree,
    readFile: async () => ({
      kind: "text",
      content: "text",
      revision: "revision-1",
      size: 4,
      encoding: "utf-8",
      bom: false,
      newline: "lf",
    }),
    getScanStatus: async () => ({ ...scan, status: "complete" }),
    startScan: async () => ({ ...scan, status: "complete" }),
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
    saveText: async (request) =>
      operationResult(request.operationId, "save", request.path, "saved"),
    createFile: async (request) =>
      operationResult(request.operationId, "create_file", request.path),
    createDirectory: async (request) =>
      operationResult(request.operationId, "create_directory", request.path),
    moveEntry: async (request) =>
      operationResult(request.operationId, "move", request.destinationPath),
    previewMove: async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000001",
      expiresAt: "2026-08-28T01:07:03.000Z",
      sourcePath: request.sourcePath,
      destinationPath: request.destinationPath,
      files: [],
      totalOccurrences: 0,
    }),
    moveEntries: async (request) => ({
      ...operationResult(
        request.operationId,
        "batch_move",
        request.moves[0]?.destinationPath ?? "",
      ),
      movedEntries: request.moves,
    }),
    previewMoveEntries: async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000004",
      expiresAt: "2026-08-28T01:07:03.000Z",
      moves: request.moves,
      files: [],
      totalOccurrences: 0,
    }),
    duplicateEntry: async (request) =>
      operationResult(
        request.operationId,
        "duplicate",
        request.destinationPath,
      ),
    duplicateEntries: async (request) => ({
      ...operationResult(
        request.operationId,
        "batch_duplicate",
        request.items[0]?.destinationPath ?? "",
      ),
      duplicatedEntries: request.items,
    }),
    trashEntry: async (request) =>
      operationResult(request.operationId, "trash", request.path),
    trashEntries: async (request) => ({
      ...operationResult(
        request.operationId,
        "batch_trash",
        request.items[0]?.path ?? "",
      ),
      trashedEntries: request.items.map((item, index) => ({
        trashId: `trash-${index}`,
        originalPath: item.path,
        revision: `revision-${index}`,
      })),
    }),
    listTrash: async () => ({ items: [] }),
    restoreTrash: async (request) =>
      operationResult(
        request.operationId,
        "restore",
        request.destinationPath ?? "restored.md",
      ),
    purgeTrash: async (request) =>
      operationResult(request.operationId, "purge", request.trashId),
    undoOperation: async (request) =>
      operationResult(request.operationId, "undo", "restored.md"),
    ...overrides,
  };
}

async function settleEffects() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function openEntryActions(label: string) {
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: label }));
  return within(screen.getByRole("menu", { name: `${label} の操作` }));
}

describe("App", () => {
  test("cancels a pending file open and shows the newly selected file", async () => {
    const firstRead = Promise.withResolvers<AbortSignal | undefined>();
    const late =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["readFile"]>>>();
    const readFile: BrowserApi["readFile"] = async (
      path,
      _priority,
      signal,
    ) => {
      if (path === "note.md") {
        firstRead.resolve(signal);
        return late.promise;
      }
      return {
        kind: "text",
        content: "Second selection",
        size: 16,
        revision: "revision-2",
      };
    };
    render(<App api={createApi({ readFile })} />);

    fireEvent.click(await screen.findByRole("treeitem", { name: "note.md" }));
    const signal = await firstRead.promise;
    expect(screen.getByText("ファイルを読み込み中")).toBeVisible();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    expect(signal?.aborted).toBe(true);
    const editor = await screen.findByRole("textbox", {
      name: "本文エディター",
    });
    expect(editor).toHaveTextContent("Second selection");
    await act(async () =>
      late.resolve({
        kind: "text",
        content: "Too late",
        size: 8,
        revision: "revision-1",
      }),
    );
    expect(editor).toHaveTextContent("Second selection");
    expect(screen.queryByText("ファイルを読み込み中")).toBeNull();
  });

  test("does not retain another document's save error when switching pending documents", async () => {
    const read = async (path: string) => ({
      kind: "text" as const,
      content: path,
      baselineValue: path,
      queuedOperationId: path === "note.md" ? "failed-note" : "pending-day",
      revision: `base-${path}`,
      size: path.length,
    });
    render(
      <App
        api={createApi({
          readFile: read,
          readCachedFile: read,
          readEditingFile: read,
        })}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "save_error",
            pendingCount: 2,
            persistentStorage: true,
            conflicts: [],
            failedOperations: [{ operationId: "failed-note", path: "note.md" }],
          },
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    expect(document.querySelector(".save-state-notice")).toHaveTextContent(
      "保存エラー",
    );
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveTextContent("notes/day.md");
    expect(document.querySelector(".save-state-notice")?.textContent).toBe("");
  });

  test("uses the confirmed baseline when a retained share callback resumes after an earlier save", async () => {
    const combined = "combined pending work";
    const canonical = "canonical header\ncombined pending work";
    const entries = new Map([
      [
        "https://slate.test/shared/file",
        new Response("asset", { headers: { "X-Slate-File-Name": "new.bin" } }),
      ],
    ]);
    const cache = {
      keys: async () => [...entries.keys()].map((url) => ({ url })),
      match: async (request: string | { url: string }) =>
        entries
          .get(typeof request === "string" ? request : request.url)
          ?.clone(),
      put: async (url: string, response: Response) => {
        entries.set(url, response);
      },
      delete: async (url: string) => entries.delete(url),
    };
    vi.stubGlobal("caches", { has: async () => true, open: async () => cache });
    const finished =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<BrowserApi["uploadFile"]>>>
      >();
    const upload = vi.fn<NonNullable<BrowserApi["uploadFile"]>>(
      async (request) => ({
        operationId: request.operationId,
        kind: "upload",
        path: request.path,
        replayed: false,
        warnings: [],
        queued: true,
        canonicalPending: true,
        completion: finished.promise,
      }),
    );
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          { path: "_assets", type: "directory", hidden: false },
        ],
      }),
      readCachedFile: async () => ({
        kind: "text",
        content: combined,
        baselineValue: combined,
        revision: "base",
        queuedOperationId: "combined-save",
        size: combined.length,
      }),
      uploadFile: upload,
    });
    const enqueueDraft = vi.fn(async () => undefined);
    const sync = {
      enqueueDraft,
      flushDrafts: async () => undefined,
      state: {
        status: "offline" as const,
        pendingCount: 1,
        persistentStorage: true,
        conflicts: [],
      },
    };
    const mounted = render(<App api={api} sync={sync} />);
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      const inbox = await screen.findByRole("region", {
        name: "共有されたファイル",
      });
      const button = within(inbox).getByRole("button", {
        name: "この文書の末尾に添付",
      });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      await waitFor(() => expect(upload).toHaveBeenCalledOnce());
      mounted.rerender(
        <App
          api={api}
          sync={{
            ...sync,
            state: {
              ...sync.state,
              status: "synced",
              pendingCount: 0,
              confirmedSave: {
                operationId: "combined-save",
                path: "note.md",
                baseRevision: "base",
                savedValue: combined,
                revision: "confirmed",
                content: canonical,
              },
            },
          }}
        />,
      );
      await waitFor(() =>
        expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
          canonical,
        ),
      );
      await act(async () =>
        finished.resolve({
          operationId: upload.mock.calls[0]?.[0].operationId ?? "share",
          kind: "upload",
          path: "_assets/new.bin",
          revision: "asset",
          replayed: false,
          warnings: [],
        }),
      );
      await waitFor(() => expect(inbox).not.toBeInTheDocument());
      expect(enqueueDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          baseRevision: "confirmed",
          content: updatedMarkdown(
            `${canonical}\n[new.bin](_assets/new.bin)\n`,
          ),
        }),
      );
    } finally {
      mounted.unmount();
      vi.unstubAllGlobals();
    }
  });

  test.each([
    { editDuringFailure: false, authoredAt: undefined, incomplete: false },
    {
      editDuringFailure: false,
      authoredAt: "2025-01-01T00:00:00.000+09:00",
      incomplete: false,
    },
    { editDuringFailure: true, authoredAt: undefined, incomplete: false },
    { editDuringFailure: false, authoredAt: undefined, incomplete: true },
  ])(
    "rolls back only its own uncommitted shared insertion and retains later input ($editDuringFailure, $authoredAt)",
    async ({ editDuringFailure, authoredAt, incomplete }) => {
      const assetPath = "_assets/資料-2.bin";
      const markup = `[資料.bin](${encodeURI(assetPath)})`;
      const header =
        "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\nupdated_at: 2025-01-01T00:00:00.000+09:00\n---\n";
      const frontmatterSource = incomplete ? header : undefined;
      const initial = `${incomplete ? header.slice(4) : header}body\n${markup}\n`;
      const entries = new Map([
        [
          "https://slate.test/shared/file",
          new Response(Uint8Array.from([0, 255, 3]), {
            headers: {
              "X-Slate-File-Name": encodeURIComponent("資料.bin"),
              "Content-Type": "application/octet-stream",
            },
          }),
        ],
      ]);
      const cache = {
        keys: async () => [...entries.keys()].map((url) => ({ url })),
        match: async (request: string | { url: string }) =>
          entries
            .get(typeof request === "string" ? request : request.url)
            ?.clone(),
        put: async (url: string, response: Response) => {
          entries.set(url, response);
        },
        delete: async (url: string) => entries.delete(url),
      };
      vi.stubGlobal("caches", {
        has: async () => true,
        open: async () => cache,
      });
      const failure = Promise.withResolvers<void>();
      let injected = false;
      let latestDraft = "";
      let latestAuthoredAt: string | undefined;
      let latestFrame: string | undefined;
      const upload = vi.fn<NonNullable<BrowserApi["uploadFile"]>>(
        async (request) => ({
          operationId: request.operationId,
          kind: "upload",
          path: assetPath,
          revision: "asset",
          replayed: false,
          warnings: [],
        }),
      );
      const mounted = render(
        <App
          api={createApi({
            getTree: async () => ({
              entries: [
                ...tree.entries,
                { path: "_assets", type: "directory", hidden: false },
              ],
            }),
            readFile: async () => ({
              kind: "text",
              content: initial,
              frontmatterSource,
              authoredAt,
              revision: "base",
              size: initial.length,
            }),
            uploadFile: upload,
          })}
          sync={{
            enqueueDraft: async (draft) => {
              latestDraft = draft.content;
              latestAuthoredAt = draft.authoredAt;
              latestFrame = draft.frontmatterSource;
            },
            flushDrafts: async () => {
              if (!injected && latestDraft.split(markup).length - 1 === 2) {
                injected = true;
                await failure.promise;
              }
            },
          }}
        />,
      );
      try {
        await settleEffects();
        fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
        const editor = await screen.findByRole("textbox", {
          name: "本文エディター",
        });
        const inbox = await screen.findByRole("region", {
          name: "共有されたファイル",
        });
        const button = within(inbox).getByRole("button", {
          name: "この文書の末尾に添付",
        });
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        await waitFor(() => expect(injected).toBe(true));
        if (editDuringFailure) {
          await waitFor(() =>
            expect(
              EditorView.findFromDOM(editor)?.state.doc.toString().split(markup)
                .length,
            ).toBe(3),
          );
          const view = EditorView.findFromDOM(editor);
          act(() =>
            view?.dispatch({
              changes: { from: view.state.doc.length, insert: "new input" },
            }),
          );
        }
        await act(async () =>
          failure.reject(new DOMException("draft quota", "QuotaExceededError")),
        );
        await waitFor(() =>
          expect(within(inbox).getByRole("alert")).toHaveTextContent(
            "添付できなかったファイルは保持しています",
          ),
        );
        if (editDuringFailure) {
          expect(
            EditorView.findFromDOM(editor)?.state.doc.toString(),
          ).toContain("new input");
          expect(
            EditorView.findFromDOM(editor)?.state.doc.toString().split(markup)
              .length,
          ).toBe(3);
        } else {
          expect(latestAuthoredAt).toBe(authoredAt);
          expect(latestFrame).toBe(frontmatterSource);
          await waitFor(() =>
            expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
              initial,
            ),
          );
          await waitFor(() => expect(button).toBeEnabled());
          fireEvent.click(button);
          await waitFor(() => expect(inbox).not.toBeInTheDocument());
          await waitFor(() =>
            expect(
              EditorView.findFromDOM(editor)?.state.doc.toString().split(markup)
                .length,
            ).toBe(3),
          );
          expect(upload.mock.calls[1]?.[0].operationId).toBe(
            upload.mock.calls[0]?.[0].operationId,
          );
        }
      } finally {
        failure.reject(new DOMException("draft quota", "QuotaExceededError"));
        mounted.unmount();
        vi.unstubAllGlobals();
      }
    },
  );

  test.each(["uploaded", "reused"] as const)(
    "keeps the newer note as the Undo target after an older photo is %s",
    async (outcome) => {
      const uploadFiles = vi.fn<NonNullable<BrowserApi["uploadFiles"]>>(
        async (request) => ({
          ...operationResult(
            request.operationId,
            "batch_upload",
            "notes/photo.png",
          ),
          queued: true,
        }),
      );
      const createFile = vi.fn<BrowserApi["createFile"]>(async (request) => ({
        ...operationResult(request.operationId, "create_file", request.path),
        queued: true,
      }));
      const undoOperation = vi.fn<BrowserApi["undoOperation"]>(
        async (request) =>
          operationResult(request.operationId, "undo", "new.md"),
      );
      const api = createApi({ uploadFiles, createFile, undoOperation });
      let confirmed = false;
      const sync = {
        enqueueDraft: async () => undefined,
        flushDrafts: async () => undefined,
        isFileCreationConfirmed: async () => confirmed,
        state: {
          status: "offline" as const,
          persistentStorage: true,
          pendingCount: 1,
          conflicts: [],
        },
      };
      const view = render(<App api={api} sync={sync} />);
      await settleEffects();
      fireEvent.click(
        openEntryActions("notes").getByRole("menuitem", {
          name: "ファイルをアップロード",
        }),
      );
      fireEvent.change(
        screen.getByLabelText("ファイル一覧へファイルをアップロード"),
        {
          target: { files: [new File(["photo"], "photo.png")] },
        },
      );
      await waitFor(() => expect(uploadFiles).toHaveBeenCalledOnce());
      await settleEffects();
      fireEvent.click(
        (
          await screen.findAllByRole("button", { name: "新しいノートを作成" })
        )[0],
      );
      fireEvent.change(
        screen.getByRole("textbox", { name: "新しいファイルのパス" }),
        { target: { value: "new.md" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "作成" }));
      await screen.findByRole("tab", { name: "new.md" });
      const photo = {
        operationId: uploadFiles.mock.calls[0][0].operationId,
        paths: ["notes/photo.png"],
        ...(outcome === "reused" ? { reused: true as const } : {}),
      };
      const syncing = { ...sync.state, confirmedUploadBatch: photo };
      view.rerender(<App api={api} sync={{ ...sync, state: syncing }} />);
      await settleEffects();
      const undo = { name: "ファイル操作を元に戻す" };
      expect(screen.queryByRole("button", undo)).toBeNull();
      confirmed = true;
      view.rerender(
        <App
          api={api}
          sync={{ ...sync, state: { ...syncing, pendingCount: 0 } }}
        />,
      );
      fireEvent.click(await screen.findByRole("button", undo));
      await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
      expect(undoOperation.mock.calls[0][0].targetOperationId).toBe(
        createFile.mock.calls[0][0].operationId,
      );
    },
  );

  test("keeps the newer file operation when a recovered copy is rejected", async () => {
    const undoOperation = vi.fn<BrowserApi["undoOperation"]>(async (request) =>
      operationResult(request.operationId, "undo", "new.md"),
    );
    const createFile = vi.fn<BrowserApi["createFile"]>(async (request) =>
      operationResult(request.operationId, "create_file", request.path),
    );
    const api = createApi({ createFile, undoOperation });
    const copy = {
      operationId: "recovered-copy",
      paths: ["copied.md"],
      copy: "single" as const,
    };
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      state: {
        status: "offline" as const,
        persistentStorage: true,
        pendingCount: 1,
        conflicts: [],
      },
    };
    const view = render(
      <App
        api={api}
        sync={{ ...sync, state: { ...sync.state, pendingCopy: copy } }}
      />,
    );
    const undo = { name: "ファイル操作を元に戻す" };
    expect(await screen.findByRole("button", undo)).toBeEnabled();
    view.rerender(<App api={api} sync={sync} />);
    await waitFor(() => expect(screen.queryByRole("button", undo)).toBeNull());
    fireEvent.click(
      (await screen.findAllByRole("button", { name: "新しいノートを作成" }))[0],
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "新しいファイルのパス" }),
      { target: { value: "new.md" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await screen.findByRole("tab", { name: "new.md" });
    view.rerender(
      <App
        api={api}
        sync={{
          ...sync,
          state: { ...sync.state, rejectedCopy: copy, pendingCopy: copy },
        }}
      />,
    );
    expect(
      await screen.findByText(
        "複製先に同名の項目があるため、複製を保留しています。保存したローカル版を保持しています。",
      ),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", undo));
    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation.mock.calls[0][0].targetOperationId).toBe(
      createFile.mock.calls[0][0].operationId,
    );
  });

  test("chooses the latest accepted operation when several late receipts arrive in UUID order", async () => {
    const undoOperation = vi.fn<BrowserApi["undoOperation"]>(async (request) =>
      operationResult(request.operationId, "undo", "target.md"),
    );
    const api = createApi({ undoOperation });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      state: {
        status: "synced" as const,
        persistentStorage: true,
        pendingCount: 0,
        conflicts: [],
      },
    };
    const rendered = render(<App api={api} sync={sync} />);
    await settleEffects();
    const results = [
      { operationId: "a-newer", createdAt: 2 },
      { operationId: "z-older", createdAt: 1 },
    ].map(({ operationId, createdAt }) => ({
      operationId,
      createdAt,
      kind: "duplicateEntry" as const,
      paths: ["target.md"],
      status: "saved" as const,
      result: operationResult(operationId, "duplicate", "target.md"),
    }));
    rendered.rerender(
      <App
        api={api}
        sync={{ ...sync, state: { ...sync.state, serverRequests: results } }}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "ファイル操作を元に戻す" }),
    );
    await waitFor(() => expect(undoOperation).toHaveBeenCalled());
    expect(undoOperation.mock.calls[0]?.[0]).toMatchObject({
      targetOperationId: "a-newer",
    });
  });
  test.each([
    ["duplicateEntry", "duplicate"],
    ["duplicateEntries", "batch_duplicate"],
    ["trashEntry", "trash"],
    ["trashEntries", "batch_trash"],
    ["replaceTexts", "batch_save"],
    ["restoreTrash", "restore"],
  ] as const)(
    "connects a late %s confirmation to the original Undo operation",
    async (kind, resultKind) => {
      const undoOperation = vi.fn<BrowserApi["undoOperation"]>(
        async (request) =>
          operationResult(request.operationId, "undo", "target.md"),
      );
      const api = createApi({ undoOperation });
      const sync = {
        enqueueDraft: async () => undefined,
        flushDrafts: async () => undefined,
        state: {
          status: "synced" as const,
          persistentStorage: true,
          pendingCount: 0,
          conflicts: [],
        },
      };
      const rendered = render(<App api={api} sync={sync} />);
      await settleEffects();
      const result = {
        operationId: "original-confirmed",
        kind: resultKind,
        path: "target.md",
        revision: "confirmed",
        warnings: [],
        replayed: true,
      };
      rendered.rerender(
        <App
          api={api}
          sync={{
            ...sync,
            state: {
              ...sync.state,
              serverRequests: [
                {
                  operationId: result.operationId,
                  createdAt: 1,
                  kind,
                  paths: [result.path],
                  status: "saved",
                  result,
                },
              ],
            },
          }}
        />,
      );
      const undoButton = await screen.findByRole("button", {
        name: "ファイル操作を元に戻す",
      });
      fireEvent.click(undoButton);
      await waitFor(() => expect(undoOperation).toHaveBeenCalled());
      expect(undoOperation.mock.calls[0]?.[0]).toMatchObject({
        targetOperationId: result.operationId,
      });
      expect(undoOperation.mock.calls[0]?.[1]).toEqual([result.path]);
    },
  );
  test("opens cached editing content while the server read is stalled", async () => {
    render(
      <App
        api={createApi({
          readFile: () => new Promise(() => {}),
          readCachedFile: async () => ({
            kind: "text",
            content: "cached body without network",
            revision: "cached-1",
            size: 27,
          }),
        })}
      />,
    );
    fireEvent.click(await screen.findByRole("treeitem", { name: "note.md" }));
    await waitFor(() => {
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
        "cached body without network",
      );
    });
  });

  test("keeps selected file commands available when the Explorer is collapsed", async () => {
    const moveEntries = vi.fn();
    render(<App api={createApi({ moveEntries })} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(
      screen.getByRole("button", { name: "ファイル一覧を折りたたむ" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "コマンドパレット" }));
    const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
    fireEvent.change(within(palette).getByRole("combobox"), {
      target: { value: "選択項目を移動" },
    });
    const move = within(palette).getByRole("option", {
      name: /選択項目を移動/,
    });
    expect(move).toHaveTextContent("note.md");
    expect(move).toHaveTextContent("notes/day.md");
    fireEvent.click(move);
    const dialog = screen.getByRole("dialog", { name: /移動/ });
    expect(dialog).toHaveTextContent("2項目を移動");
    expect(moveEntries).not.toHaveBeenCalled();
  });

  test("opens workspace destinations from the command palette without confirming destructive actions", async () => {
    const eraseLocalData = vi.fn();
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          eraseLocalData,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    for (const [label, name] of [
      ["変更履歴を開く", "変更履歴"],
      ["文書の属性を開く", "属性"],
      ["リンク関係を表示", "リンク関係"],
      ["未参照ファイルを表示", "未参照ファイル"],
      ["目次を表示", "目次"],
      ["診断情報を表示", "診断情報"],
    ]) {
      fireEvent.click(screen.getByRole("button", { name: "コマンドパレット" }));
      const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
      fireEvent.change(within(palette).getByRole("combobox"), {
        target: { value: label },
      });
      fireEvent.click(
        within(palette).getByRole("option", { name: new RegExp(label ?? "") }),
      );
      expect(
        screen.getByRole("tab", { name: new RegExp(name ?? "") }),
      ).toHaveAttribute("aria-selected", "true");
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      fireEvent.click(screen.getByRole("button", { name: "コマンドパレット" }));
      const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
      fireEvent.change(within(palette).getByRole("combobox"), {
        target: { value: "ごみ箱" },
      });
      fireEvent.click(
        within(palette).getByRole("option", { name: "ごみ箱を開く" }),
      );
      expect(screen.getByRole("region", { name: "ごみ箱" })).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "コマンドパレット" }));
    const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
    fireEvent.change(within(palette).getByRole("combobox"), {
      target: { value: "端末内データの消去画面を開く" },
    });
    fireEvent.click(within(palette).getByRole("option"));
    expect(
      screen.getByRole("dialog", { name: "端末内データの消去" }),
    ).toBeVisible();
    expect(eraseLocalData).not.toHaveBeenCalled();
  });

  test("saves edits made during a replica refresh against the retained confirmed baseline", async () => {
    const initial =
      "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\nupdated_at: original\n---\noriginal";
    const refreshed = Promise.withResolvers<{
      kind: "text";
      content: string;
      frontmatterSource?: string;
      baselineValue: string;
      revision: string;
      size: number;
    }>();
    const reading = Promise.withResolvers<void>();
    const save = vi.fn<BrowserApi["saveText"]>(async (request) =>
      operationResult(
        request.operationId,
        "save",
        "note.md",
        "saved-1",
        request.content,
      ),
    );
    const api = createApi({
      readFile: async () => ({
        kind: "text",
        content: initial,
        revision: "initial",
        size: initial.length,
      }),
      getCachedTree: async () => tree,
      readEditingFile: async () => {
        reading.resolve();
        return refreshed.promise;
      },
      saveText: save,
    });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      replicaVersion: 0,
    };
    const mounted = render(<App api={api} sync={sync} />);
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      const view = EditorView.findFromDOM(editor);
      act(() =>
        view?.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: "saved once" },
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(document.querySelector(".save-state-current")).toHaveTextContent(
          "同期済み",
        ),
      );
      mounted.rerender(<App api={api} sync={{ ...sync, replicaVersion: 1 }} />);
      await reading.promise;
      const baseline = save.mock.calls[0]?.[0].content;
      if (baseline === undefined || !view)
        throw new Error("missing confirmed source");
      const frontmatterSource = baseline.slice(
        0,
        baseline.length - "saved once".length,
      );
      const remoteContent = baseline.slice(4);
      let latest = "";
      await act(async () => {
        view?.dispatch({
          changes: {
            from: view.state.doc.length,
            insert: "\n[attachment](asset.bin)",
          },
        });
        latest = view.state.doc.toString().slice(4);
        refreshed.resolve({
          kind: "text",
          content: remoteContent,
          frontmatterSource,
          baselineValue: remoteContent,
          revision: "remote-2",
          size: remoteContent.length,
        });
      });
      await waitFor(() => expect(view.state.doc.toString()).toBe(latest));
      act(() =>
        view.dispatch({
          changes: { from: view.state.doc.length, insert: "X" },
          userEvent: "input.type",
        }),
      );
      expect(view.state.doc.toString()).toBe(`${latest}X`);
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() =>
        expect(save).toHaveBeenLastCalledWith(
          expect.objectContaining({
            content: `${latest}X`,
            frontmatterSource,
            baseRevision: "remote-2",
          }),
        ),
      );
    } finally {
      mounted.unmount();
    }
  });

  test.each(["saving", "typing"] as const)(
    "bases the next save on an in-flight save when a replica refresh reads back this session's text while %s",
    async (editDuringRead) => {
      const secondSave = Promise.withResolvers<void>();
      const reading = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      let saves = 0;
      const save = vi.fn<BrowserApi["saveText"]>(async (request) => {
        saves += 1;
        const call = saves;
        if (call === 2) await secondSave.promise;
        return operationResult(
          request.operationId,
          "save",
          "note.md",
          `saved-${call}`,
          request.content,
        );
      });
      const api = createApi({
        getCachedTree: async () => tree,
        readEditingFile: async () => {
          reading.resolve();
          await read.promise;
          // A durable pending save reads back as its text on its base revision.
          const pending = save.mock.calls[1]?.[0];
          if (!pending) throw new Error("missing pending save");
          return {
            kind: "text",
            content: pending.content,
            revision: pending.baseRevision,
            localEdit: true,
            size: pending.content.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          };
        },
        saveText: save,
      });
      const sync = {
        enqueueDraft: async () => undefined,
        flushDrafts: async () => undefined,
        replicaVersion: 0,
      };
      const mounted = render(<App api={api} sync={sync} />);
      try {
        await settleEffects();
        fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
        const editor = await screen.findByRole("textbox", {
          name: "本文エディター",
        });
        const view = EditorView.findFromDOM(editor);
        if (!view) throw new Error("missing editor");
        const append = (text: string) =>
          act(() =>
            view.dispatch({
              changes: { from: view.state.doc.length, insert: text },
            }),
          );
        append(" one");
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
        await waitFor(() =>
          expect(
            document.querySelector(".save-state-current"),
          ).toHaveTextContent("同期済み"),
        );
        const saveTwo = async () => {
          append(" two");
          fireEvent.click(screen.getByRole("button", { name: "保存" }));
          await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
        };
        if (editDuringRead === "typing") await saveTwo();
        mounted.rerender(
          <App api={api} sync={{ ...sync, replicaVersion: 1 }} />,
        );
        await reading.promise;
        if (editDuringRead === "saving") await saveTwo();
        else append(" typed");
        await act(async () => read.resolve());
        await settleEffects();
        await act(async () => secondSave.resolve());
        append(" three");
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
        await waitFor(() => expect(save.mock.calls.length).toBeGreaterThan(2));
        expect(save.mock.calls[2]?.[0].baseRevision).toBe("saved-2");
      } finally {
        mounted.unmount();
      }
    },
  );

  test("keeps newer typing when a replica refresh reads back an older local draft", async () => {
    const drafts: string[] = [];
    const save = vi.fn<BrowserApi["saveText"]>(async (request) =>
      operationResult(
        request.operationId,
        "save",
        "note.md",
        "saved-1",
        request.content,
      ),
    );
    const api = createApi({
      getCachedTree: async () => tree,
      readEditingFile: async () => {
        // Drafts are written behind the editor, so this one lacks later typing.
        const content = drafts[0];
        if (content === undefined) throw new Error("missing draft");
        return {
          kind: "text",
          content,
          revision: "revision-1",
          baselineValue: "text",
          localEdit: true,
          size: content.length,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText: save,
    });
    const sync = {
      enqueueDraft: async (snapshot: { content: string }) => {
        drafts.push(snapshot.content);
      },
      flushDrafts: async () => undefined,
      replicaVersion: 0,
    };
    const mounted = render(<App api={api} sync={sync} />);
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      const view = EditorView.findFromDOM(editor);
      if (!view) throw new Error("missing editor");
      for (const text of [" one", " two"])
        act(() =>
          view.dispatch({
            changes: { from: view.state.doc.length, insert: text },
          }),
        );
      const typed = view.state.doc.toString();
      mounted.rerender(<App api={api} sync={{ ...sync, replicaVersion: 1 }} />);
      await settleEffects();
      expect(view.state.doc.toString()).toBe(typed);
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() =>
        expect(save).toHaveBeenLastCalledWith(
          expect.objectContaining({
            content: typed,
            baseRevision: "revision-1",
          }),
        ),
      );
    } finally {
      mounted.unmount();
    }
  });

  test("keeps newer typing when a replica refresh reads back a save still in flight", async () => {
    const firstSave = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    let replica = { content: "text", revision: "revision-1" };
    let saves = 0;
    const save = vi.fn<BrowserApi["saveText"]>(async (request) => {
      saves += 1;
      const revision = `saved-${saves}`;
      // The sync engine updates the replica before the save resolves.
      replica = { content: request.content, revision };
      if (revision === "saved-1") await firstSave.promise;
      return operationResult(
        request.operationId,
        "save",
        "note.md",
        revision,
        request.content,
      );
    });
    const api = createApi({
      getCachedTree: async () => tree,
      readEditingFile: async () => {
        reading.resolve();
        return {
          kind: "text",
          ...replica,
          size: replica.content.length,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText: save,
    });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      replicaVersion: 0,
    };
    const mounted = render(<App api={api} sync={sync} />);
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      const view = EditorView.findFromDOM(editor);
      if (!view) throw new Error("missing editor");
      const append = (text: string) =>
        act(() =>
          view.dispatch({
            changes: { from: view.state.doc.length, insert: text },
          }),
        );
      append(" one");
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      append(" two");
      const typed = view.state.doc.toString();
      mounted.rerender(<App api={api} sync={{ ...sync, replicaVersion: 1 }} />);
      await reading.promise;
      await settleEffects();
      await act(async () => firstSave.resolve());
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
      await settleEffects();
      expect(view.state.doc.toString()).toBe(typed);
      expect(save.mock.calls[1]?.[0]).toMatchObject({
        content: typed,
        baseRevision: "saved-1",
      });
    } finally {
      mounted.unmount();
    }
  });

  test("keeps the editor text when a save racing an external change conflicts", async () => {
    const firstSave = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    let replica: { content: string; revision: string; localEdit?: true } = {
      content: "text",
      revision: "revision-1",
    };
    const save = vi.fn<BrowserApi["saveText"]>(async (request) => {
      await firstSave.promise;
      // The sync engine keeps the rejected edit as a local conflict.
      replica = {
        content: request.content,
        revision: "revision-1",
        localEdit: true,
      };
      throw new ApiError(409, "revision_conflict");
    });
    const api = createApi({
      getCachedTree: async () => tree,
      readEditingFile: async () => {
        reading.resolve();
        return {
          kind: "text",
          ...replica,
          size: replica.content.length,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText: save,
    });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      replicaVersion: 0,
    };
    const mounted = render(<App api={api} sync={sync} />);
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      const view = EditorView.findFromDOM(editor);
      if (!view) throw new Error("missing editor");
      act(() =>
        view.dispatch({
          changes: { from: view.state.doc.length, insert: " mine" },
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      const typed = view.state.doc.toString();
      replica = { content: "external", revision: "remote-2" };
      mounted.rerender(<App api={api} sync={{ ...sync, replicaVersion: 1 }} />);
      await reading.promise;
      await settleEffects();
      await act(async () => firstSave.resolve());
      await settleEffects();
      expect(view.state.doc.toString()).toBe(typed);
    } finally {
      mounted.unmount();
    }
  });

  test("shows a binary file replaced in the replica while it is open", async () => {
    let size = 2048;
    const binary = async () => ({
      kind: "binary" as const,
      revision: `archive-${size}`,
      size,
      mediaType: "application/octet-stream",
      updatedAt: "2026-08-31T00:00:00.000Z",
      reason: "unsupported_encoding" as const,
    });
    const archiveTree = {
      entries: [
        { path: "archive.bin", type: "file" as const, hidden: false, size },
      ],
    };
    const api = createApi({
      getTree: async () => archiveTree,
      getCachedTree: async () => archiveTree,
      readFile: binary,
      readEditingFile: binary,
    });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      replicaVersion: 0,
    };
    const mounted = render(<App api={api} sync={sync} />);
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "archive.bin" }));
      expect(await screen.findByText("2,048 バイト (2 KiB)")).toBeVisible();
      size = 4096;
      mounted.rerender(<App api={api} sync={{ ...sync, replicaVersion: 1 }} />);
      expect(await screen.findByText("4,096 バイト (4 KiB)")).toBeVisible();
    } finally {
      mounted.unmount();
    }
  });

  test.each([false, true])(
    "refreshes the list and document after joining an ongoing sync, preserving concurrent edits (%s)",
    async (editDuringSync) => {
      const finished = Promise.withResolvers<void>();
      const getTree = vi.fn(async () => tree);
      const readFile = vi.fn(createApi().readFile);
      const api = createApi({ getTree, readFile });
      const sync = {
        enqueueDraft: async () => undefined,
        flushDrafts: async () => undefined,
        synchronize: () => finished.promise,
        synchronizing: true,
      };
      const rendered = render(<App api={api} sync={sync} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      fireEvent.click(
        screen.getByRole("button", { name: "Vault 全体を同期中" }),
      );
      await settleEffects();
      getTree.mockResolvedValue({
        entries: [
          ...tree.entries,
          { path: "added.md", type: "file", hidden: false, size: 1 },
        ],
      });
      readFile.mockResolvedValue({
        kind: "text",
        content: "server updated",
        revision: "server-new",
        size: 14,
      });
      if (editDuringSync) {
        const editor = screen.getByRole("textbox", { name: "本文エディター" });
        const view = EditorView.findFromDOM(editor);
        act(() =>
          view?.dispatch({
            changes: {
              from: 0,
              to: view.state.doc.length,
              insert: "local edit",
            },
          }),
        );
      }
      await act(async () => {
        finished.resolve();
        await finished.promise;
      });
      rendered.rerender(
        <App api={api} sync={{ ...sync, synchronizing: false }} />,
      );
      expect(
        await screen.findByRole("treeitem", { name: "added.md" }),
      ).toBeVisible();
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "本文エディター" }),
        ).toHaveTextContent(editDuringSync ? "local edit" : "server updated"),
      );
    },
  );

  test.each([false, true])(
    "manually synchronizes the list and document without replacing edits made during sync (%s)",
    async (editDuringSync) => {
      const finished = Promise.withResolvers<void>();
      const synchronize = vi.fn(() => finished.promise);
      const getTree = vi.fn(async () => tree);
      const readFile = vi.fn(createApi().readFile);
      const api = createApi({ getTree, readFile });
      const rendered = render(
        <App
          api={api}
          sync={{
            enqueueDraft: async () => undefined,
            flushDrafts: async () => undefined,
            synchronize,
          }}
        />,
      );
      await settleEffects();
      const syncButton = screen.getByRole("button", {
        name: "Vault 全体を同期",
      });
      const trashButton = screen.getByRole("button", { name: "ごみ箱を開く" });
      expect(syncButton.closest(".panel-heading-actions")).toBe(
        trashButton.parentElement,
      );
      expect(syncButton.nextElementSibling).toBe(trashButton);
      expect(
        screen.queryByRole("status", { name: "Vault 全体の同期" }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Vault 全体を同期" }));
      await waitFor(() => expect(synchronize).toHaveBeenCalledOnce());
      expect(
        screen.getByRole("button", { name: "Vault 全体を同期中" }),
      ).toBeEnabled();
      expect(
        screen.getByRole("dialog", { name: "Vault 全体の同期" }),
      ).toBeVisible();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(
        screen.queryByRole("dialog", { name: "Vault 全体の同期" }),
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Vault 全体を同期中" }),
      );
      expect(
        screen.getByRole("dialog", { name: "Vault 全体の同期" }),
      ).toBeVisible();
      expect(synchronize).toHaveBeenCalledOnce();
      fireEvent.pointerDown(screen.getByRole("heading", { name: "Slate" }));
      expect(
        screen.queryByRole("dialog", { name: "Vault 全体の同期" }),
      ).toBeNull();
      finished.resolve();
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Vault 全体を同期" }),
        ).toBeEnabled(),
      );
      const nextSync = Promise.withResolvers<void>();
      synchronize.mockImplementation(() => nextSync.promise);
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      getTree.mockResolvedValue({
        entries: [
          ...tree.entries,
          { path: "added.md", type: "file", hidden: false, size: 1 },
        ],
      });
      fireEvent.click(screen.getByRole("button", { name: "Vault 全体を同期" }));
      await waitFor(() => expect(synchronize).toHaveBeenCalledTimes(2));
      expect(
        screen.getByRole("button", { name: "Vault 全体を同期中" }),
      ).toBeEnabled();
      readFile.mockResolvedValue({
        kind: "text",
        content: "server updated",
        revision: "server-new",
        size: 14,
      });
      if (editDuringSync) {
        const editor = screen.getByRole("textbox", { name: "本文エディター" });
        const view = EditorView.findFromDOM(editor);
        act(() =>
          view?.dispatch({
            changes: {
              from: 0,
              to: view.state.doc.length,
              insert: "edited during sync",
            },
          }),
        );
      }
      nextSync.resolve();
      expect(
        await screen.findByRole("treeitem", { name: "added.md" }),
      ).toBeVisible();
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Vault 全体を同期" }),
        ).toBeEnabled(),
      );
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveTextContent(
        editDuringSync ? "edited during sync" : "server updated",
      );
      fireEvent.click(screen.getByRole("treeitem", { name: "added.md" }));
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "本文エディター" }),
        ).toHaveTextContent("server updated"),
      );
      rendered.rerender(
        <App
          api={api}
          sync={{
            enqueueDraft: async () => undefined,
            flushDrafts: async () => undefined,
            synchronize,
            state: {
              status: "partial",
              persistentStorage: false,
              pendingCount: 0,
              conflicts: [],
              unavailablePaths: ["unreadable.md"],
            },
          }}
        />,
      );
      expect(
        screen.getByRole("button", { name: "Vault 全体を同期" }),
      ).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Vault 全体を同期" }));
      await settleEffects();
      const vaultStatus = screen.getByRole("status", {
        name: "Vault 全体の同期",
      });
      expect(vaultStatus).toHaveTextContent(
        "一部のファイルを取得できませんでした。",
      );
      expect(vaultStatus.closest("header, .editor-panel")).toBeNull();
      fireEvent.click(screen.getByText("取得できなかったファイル"));
      expect(screen.getByText("unreadable.md")).toBeVisible();
      fireEvent.click(
        within(
          screen.getByRole("dialog", { name: "Vault 全体の同期" }),
        ).getByRole("button", { name: "閉じる" }),
      );
      expect(
        screen.queryByRole("status", { name: "Vault 全体の同期" }),
      ).toBeNull();
    },
  );

  test("explains rejected filenames and suggests a portable replacement", async () => {
    const createFile = vi
      .fn()
      .mockRejectedValue(new Error("invalid_vault_path"));
    render(<App api={createApi({ createFile })} />);
    await settleEffects();
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "notes" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "ファイルを作成" }));
    fireEvent.change(
      screen.getByRole("textbox", { name: "新しいファイルのパス" }),
      { target: { value: "CON.md" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    expect(
      await screen.findByText(
        "使用できない文字、末尾の空白・ピリオド、予約名を変更してください。候補: _CON.md",
      ),
    ).toBeVisible();
    expect(createFile).toHaveBeenCalledOnce();
  });

  test("follows the owner's canonical baseline without saving or enqueuing drafts", async () => {
    let receive: ((event: MessageEvent) => void) | null = null;
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        set onmessage(callback: (event: MessageEvent) => void) {
          receive = callback;
        }
        postMessage() {}
        close() {}
      },
    );
    const original = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (
          _name: string,
          options: LockOptions,
          callback: (lock: null) => unknown,
        ) =>
          options.ifAvailable
            ? Promise.resolve(callback(null))
            : new Promise(() => {}),
      },
    });
    const saveText = vi.fn(createApi().saveText);
    const enqueueDraft = vi.fn(async () => undefined);
    const mounted = render(
      <App
        api={createApi({ saveText })}
        sync={{ enqueueDraft, flushDrafts: async () => undefined }}
      />,
    );
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      expect(editor).toHaveAttribute("contenteditable", "false");
      act(() =>
        receive?.(
          new MessageEvent("message", {
            data: {
              type: "snapshot",
              sender: "owner",
              snapshot: {
                value: "canonical owner",
                revision: "canonical-revision",
                baselineValue: "canonical owner",
              },
            },
          }),
        ),
      );
      await settleEffects();
      expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
        "canonical owner",
      );
      act(() =>
        EditorView.findFromDOM(editor)?.dispatch({
          changes: {
            from: 0,
            to: "canonical owner".length,
            insert: "forbidden",
          },
        }),
      );
      await settleEffects();
      expect(enqueueDraft).not.toHaveBeenCalled();
      expect(saveText).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: original,
      });
      vi.unstubAllGlobals();
    }
  });

  test("retains edit ownership when flushing drafts for handoff fails", async () => {
    let receive: ((event: MessageEvent) => void) | null = null;
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        set onmessage(callback: (event: MessageEvent) => void) {
          receive = callback;
        }
        postMessage() {}
        close() {}
      },
    );
    const original = navigator.locks;
    const released = vi.fn();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: async (
          _name: string,
          _options: unknown,
          callback: () => Promise<void>,
        ) => {
          await Promise.resolve();
          await callback();
          released();
        },
      },
    });
    const flushDrafts = vi.fn(async () => {
      throw new Error("disk unavailable");
    });
    const mounted = render(
      <App
        api={createApi()}
        sync={{ enqueueDraft: async () => undefined, flushDrafts }}
      />,
    );
    try {
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      expect(editor).toHaveAttribute("contenteditable", "true");
      act(() =>
        receive?.(
          new MessageEvent("message", {
            data: { type: "request", sender: "requester" },
          }),
        ),
      );
      await waitFor(() => expect(flushDrafts).toHaveBeenCalled());
      await waitFor(() =>
        expect(editor).toHaveAttribute("contenteditable", "true"),
      );
      expect(released).not.toHaveBeenCalled();
      expect(
        screen.getByText("保存できないため、編集権を引き渡せませんでした。"),
      ).toBeVisible();
    } finally {
      mounted.unmount();
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: original,
      });
      vi.unstubAllGlobals();
    }
  });

  describe("input after a document opens", () => {
    const originalLocks = navigator.locks;
    let queued: (() => Promise<void>) | undefined;

    beforeEach(() => {
      queued = undefined;
      vi.stubGlobal(
        "BroadcastChannel",
        class {
          postMessage() {}
          close() {}
        },
      );
    });

    afterEach(() => {
      cleanup();
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: originalLocks,
      });
      vi.unstubAllGlobals();
    });

    function stubLocks(available: boolean) {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: {
          request: async (
            _name: string,
            options: LockOptions,
            callback: (lock: object | null) => Promise<void>,
          ) => {
            if (options.ifAvailable) return callback(available ? {} : null);
            if (available) return callback({});
            return new Promise<void>((resolve) => {
              queued = async () => resolve(await callback({}));
            });
          },
        },
      });
    }

    test("shows an opened document only when it accepts input", async () => {
      stubLocks(true);
      const acquisition =
        Promise.withResolvers<Awaited<ReturnType<BrowserApi["readFile"]>>>();
      const readEditingFile = vi.fn(() => acquisition.promise);
      const readCachedFile = vi.fn(createApi().readFile);
      render(<App api={createApi({ readCachedFile, readEditingFile })} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await waitFor(() => expect(readEditingFile).toHaveBeenCalled());
      expect(
        screen.queryByRole("textbox", { name: "本文エディター" }),
      ).not.toBeInTheDocument();

      await act(async () =>
        acquisition.resolve(await createApi().readFile("note.md")),
      );
      expect(
        await screen.findByRole("textbox", { name: "本文エディター" }),
      ).toHaveAttribute("contenteditable", "true");
      // Each read of a large file adds to the wait.
      expect(readEditingFile).toHaveBeenCalledOnce();
      expect(readCachedFile).not.toHaveBeenCalled();
    });

    test("shows the device's copy when the editing read fails", async () => {
      stubLocks(true);
      const readEditingFile = vi.fn(async () => {
        throw new Error("storage failed");
      });
      render(
        <App
          api={createApi({
            readCachedFile: createApi().readFile,
            readEditingFile,
          })}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      expect(
        await screen.findByRole("textbox", { name: "本文エディター" }),
      ).toHaveAttribute("contenteditable", "false");
    });

    test("keeps the focused editor when this tab becomes the owner", async () => {
      stubLocks(false);
      render(<App api={createApi()} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      expect(editor).toHaveAttribute("contenteditable", "false");
      act(() => editor.focus());
      expect(editor).toHaveFocus();

      await act(async () => void queued?.());
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "本文エディター" }),
        ).toHaveAttribute("contenteditable", "true"),
      );
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveFocus();
    });

    test("releases the edit lock of a document that another choice replaced", async () => {
      const held = new Set<string>();
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: {
          request: async (
            name: string,
            _options: LockOptions,
            callback: (lock: object | null) => Promise<void>,
          ) => {
            held.add(name);
            await callback({});
            held.delete(name);
          },
        },
      });
      const first =
        Promise.withResolvers<Awaited<ReturnType<BrowserApi["readFile"]>>>();
      const api = createApi({
        getTree: async () => ({
          entries: ["note.md", "other.md"].map((path) => ({
            path,
            type: "file" as const,
            hidden: false,
            updatedAt: "2026-08-28T00:00:00.000Z",
          })),
        }),
      });
      const readEditingFile = vi.fn((path: string) =>
        path === "note.md" ? first.promise : api.readFile(path),
      );
      render(<App api={{ ...api, readEditingFile }} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await waitFor(() =>
        expect(readEditingFile.mock.calls.map(([path]) => path)).toContain(
          "note.md",
        ),
      );
      fireEvent.click(screen.getByRole("treeitem", { name: "other.md" }));
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "本文エディター" }),
        ).toHaveAttribute("contenteditable", "true"),
      );
      await act(async () => first.resolve(await api.readFile("note.md")));
      await waitFor(() => expect([...held]).toEqual(["slate-edit:other.md"]));
    });
  });

  test.each(["handoff", "close"] as const)(
    "releases a document acquisition after %s",
    async (action) => {
      let receive: ((event: MessageEvent) => void) | null = null;
      vi.stubGlobal(
        "BroadcastChannel",
        class {
          set onmessage(callback: (event: MessageEvent) => void) {
            receive = callback;
          }
          postMessage() {}
          close() {}
        },
      );
      const original = navigator.locks;
      const released = vi.fn();
      let requested = false;
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: {
          request: async (
            _name: string,
            options: LockOptions,
            callback: (lock?: null) => Promise<void>,
          ) => {
            if (options.ifAvailable) return callback(null);
            if (requested) return new Promise(() => {});
            requested = true;
            await Promise.resolve();
            await callback();
            released();
          },
        },
      });
      const acquisition =
        Promise.withResolvers<Awaited<ReturnType<BrowserApi["readFile"]>>>();
      let observing = false;
      const readEditingFile = vi.fn(async () => {
        const file = await acquisition.promise;
        observing = true;
        return file;
      });
      const releaseEditingFile = () => {
        observing = false;
      };
      const flushDrafts = vi.fn(async () => undefined);
      const mounted = render(
        <App
          api={createApi({ readEditingFile, releaseEditingFile })}
          sync={{ enqueueDraft: async () => undefined, flushDrafts }}
        />,
      );
      try {
        await settleEffects();
        fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
        await waitFor(() => expect(readEditingFile).toHaveBeenCalled());
        if (action === "close") {
          fireEvent.click(
            screen.getByRole("button", { name: "note.md を閉じる" }),
          );
          await waitFor(() =>
            expect(
              screen.queryByRole("textbox", { name: "本文エディター" }),
            ).not.toBeInTheDocument(),
          );
        } else
          act(() =>
            receive?.(
              new MessageEvent("message", {
                data: { type: "request", sender: "requester" },
              }),
            ),
          );
        await act(async () =>
          acquisition.resolve(await createApi().readFile("note.md")),
        );
        await waitFor(() => expect(released).toHaveBeenCalled());
        expect(observing).toBe(false);
        if (action === "handoff") {
          expect(flushDrafts).not.toHaveBeenCalled();
          expect(
            screen.getByRole("textbox", { name: "本文エディター" }),
          ).toHaveAttribute("contenteditable", "false");
        }
      } finally {
        mounted.unmount();
        Object.defineProperty(navigator, "locks", {
          configurable: true,
          value: original,
        });
        vi.unstubAllGlobals();
      }
    },
  );
  afterEach(() => vi.useRealTimers());

  test.each([false, true])(
    "recognizes a batch's own canonical adoption while retaining later input (%s)",
    async (editAfterAdoption) => {
      const showModal = HTMLDialogElement.prototype.showModal;
      const close = HTMLDialogElement.prototype.close;
      HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute("open", "");
      };
      HTMLDialogElement.prototype.close = function () {
        this.removeAttribute("open");
      };
      let unmount = () => {};
      try {
        let content = "[old](old.md)";
        let revision = "revision-1";
        const release = Promise.withResolvers<void>();
        const repair = vi.fn(async (request: { operationId: string }) => {
          content = "[old](new.md)";
          revision = "repaired";
          await release.promise;
          return {
            operationId: request.operationId,
            kind: "batch_save" as const,
            path: "note.md",
            savedEntries: [{ path: "note.md", revision }],
            replayed: false,
            warnings: [],
          };
        });
        const api = createApi({
          readFile: async () => ({
            kind: "text",
            content,
            revision,
            size: content.length,
          }),
          findLinkRepairs: async () => ({
            targets: [
              {
                oldPath: "old.md",
                references: [],
                candidates: [
                  {
                    path: "new.md",
                    revision: "target",
                    evidence: "latest_retained_revision",
                  },
                ],
              },
            ],
          }),
          previewLinkRepair: async () => ({
            confirmationId: "confirmed",
            expiresAt: "2030-01-01T00:00:00.000Z",
            moves: [{ sourcePath: "old.md", destinationPath: "new.md" }],
            totalOccurrences: 1,
            files: [
              {
                path: "note.md",
                revision,
                before: content,
                after: "[old](new.md)",
                beforeSize: content.length,
                afterSize: 13,
                rewrites: [
                  {
                    kind: "markdown",
                    oldTarget: "old.md",
                    newTarget: "new.md",
                    occurrences: 1,
                  },
                ],
              },
            ],
          }),
          repairLinks: repair,
        });
        const sync = {
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          replicaVersion: 0,
        };
        const mounted = render(<App api={api} sync={sync} />);
        unmount = mounted.unmount;
        await settleEffects();
        fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
        await settleEffects();
        fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "修復候補を探す" }),
          ).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole("button", { name: "修復候補を探す" }));
        const dialog = await screen.findByRole("dialog", {
          name: "壊れたリンクを修復",
        });
        fireEvent.change(
          await within(dialog).findByRole("combobox", {
            name: "old.md の移動先",
          }),
          { target: { value: "new.md" } },
        );
        fireEvent.click(
          within(dialog).getByRole("button", { name: "修復をプレビュー" }),
        );
        fireEvent.click(
          await within(dialog).findByRole("button", {
            name: "確認したリンクを一括修復",
          }),
        );
        await waitFor(() => expect(repair).toHaveBeenCalled());
        mounted.rerender(
          <App api={api} sync={{ ...sync, replicaVersion: 1 }} />,
        );
        const editor = screen.getByRole("textbox", { name: "本文エディター" });
        await waitFor(() => expect(editor).toHaveTextContent("new.md"));
        if (editAfterAdoption) {
          const view = EditorView.findFromDOM(editor);
          act(() =>
            view?.dispatch({
              changes: {
                from: view.state.doc.length,
                insert: "\nretained input",
              },
            }),
          );
        }
        await act(async () => release.resolve());
        if (editAfterAdoption) {
          await waitFor(() =>
            expect(within(dialog).getByRole("status")).toHaveTextContent(
              "操作中の編集を保持",
            ),
          );
          expect(editor).toHaveTextContent("retained input");
        } else await waitFor(() => expect(dialog).not.toBeInTheDocument());
      } finally {
        unmount();
        if (showModal) HTMLDialogElement.prototype.showModal = showModal;
        else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
        if (close) HTMLDialogElement.prototype.close = close;
        else Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
      }
    },
  );

  test.each([false, true])(
    "previews, cancels and confirms managed timestamp repair without autosaving the estimates (background adoption=%s)",
    async (backgroundAdoption) => {
      let content = "# original\n";
      let revision = "revision-1";
      const proposed =
        "---\ncreated_at: 2020-01-01T00:00:00.000Z\nupdated_at: 2020-01-01T00:00:00.000Z\n---\n# original\n";
      const preview = vi.fn(async () => ({
        path: "note.md",
        baseRevision: revision,
        confirmationId: "00000000-0000-4000-8000-000000000001",
        expiresAt: "2030-01-01T00:00:00.000Z",
        content: proposed,
        estimates: [
          {
            field: "created_at" as const,
            value: "2020-01-01T00:00:00.000Z",
            source: "filesystem_mtime" as const,
          },
        ],
      }));
      const release = Promise.withResolvers<void>();
      const repair = vi.fn(async (request: { operationId: string }) => {
        content = proposed;
        revision = "repaired";
        if (backgroundAdoption) await release.promise;
        return operationResult(
          request.operationId,
          "save",
          "note.md",
          revision,
          content,
        );
      });
      const save = vi.fn(createApi().saveText);
      const api = createApi({
        readFile: async () => ({
          kind: "text",
          content,
          revision,
          size: content.length,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        }),
        previewTimestampRepair: preview,
        repairTimestamps: repair,
        saveText: save,
      });
      const sync = {
        enqueueDraft: async () => undefined,
        flushDrafts: async () => undefined,
        replicaVersion: 0,
      };
      const mounted = render(<App api={api} sync={sync} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      fireEvent.click(screen.getByRole("tab", { name: "属性" }));
      fireEvent.click(
        screen.getByRole("button", { name: "管理日時の修復プレビュー" }),
      );
      await waitFor(() =>
        expect(screen.getByText("ファイル更新日時")).toBeVisible(),
      );
      expect(save).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "修復をキャンセル" }));
      expect(repair).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: "管理日時の修復プレビュー" }),
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "確認した推定値で修復" }),
        ).toBeVisible(),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "確認した推定値で修復" }),
      );
      if (backgroundAdoption) {
        await waitFor(() => expect(repair).toHaveBeenCalled());
        mounted.rerender(
          <App api={api} sync={{ ...sync, replicaVersion: 1 }} />,
        );
        await waitFor(() =>
          expect(
            screen.getByRole("textbox", { name: "本文エディター" }),
          ).toHaveTextContent("created_at"),
        );
        await act(async () => release.resolve());
      }
      await waitFor(() =>
        expect(
          within(
            screen.getByLabelText("操作通知").closest("details") as HTMLElement,
          ).getByText("管理日時を修復しました。履歴から元に戻せます。"),
        ).toBeVisible(),
      );
      expect(repair).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "note.md",
          baseRevision: "revision-1",
          confirmationId: "00000000-0000-4000-8000-000000000001",
        }),
      );
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
        proposed,
      );
      expect(save).not.toHaveBeenCalled();
    },
  );

  test("shows hidden Vault entries by default", async () => {
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          {
            path: ".obsidian",
            type: "directory",
            hidden: true,
          },
        ],
      }),
    });

    render(<App api={api} />);
    await settleEffects();

    expect(screen.getByRole("treeitem", { name: ".obsidian" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "隠しファイルを表示" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  test("opens Trash from the Explorer header and restores its selected item", async () => {
    let restored = false;
    let restoreOperationId = "";
    const restoreTrash = vi.fn(async (request) => {
      restored = true;
      restoreOperationId = request.operationId;
      return operationResult(
        request.operationId,
        "restore",
        request.destinationPath ?? "deleted.md",
      );
    });
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "deleted.md"),
      undoneOperationId: request.targetOperationId,
    }));
    const api = createApi({
      getTree: async () => ({
        entries: restored
          ? [
              ...tree.entries,
              {
                path: "deleted.md",
                type: "file" as const,
                hidden: false,
              },
            ]
          : tree.entries,
      }),
      listTrash: async () => ({
        items: [
          {
            trashId: "trash-deleted",
            originalPath: "deleted.md",
            type: "file",
            revision: "revision-deleted",
          },
        ],
      }),
      restoreTrash,
      undoOperation,
    });

    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱を開く" }));

    expect(
      await screen.findByRole("heading", { name: "ごみ箱" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByRole("treeitem", { name: "note.md" })).toBeNull(),
    );
    const restoreButton = screen.getByRole("button", {
      name: "元の場所へ復元",
    });
    await waitFor(() => expect(restoreButton).toBeEnabled());
    fireEvent.click(restoreButton);

    await waitFor(() => expect(restoreTrash).toHaveBeenCalledOnce());
    expect(restoreTrash).toHaveBeenCalledWith(
      expect.objectContaining({ baseRevision: "revision-deleted" }),
      undefined,
      "deleted.md",
    );
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "ファイル一覧" }),
      ).toBeVisible(),
    );
    expect(screen.getByRole("treeitem", { name: "deleted.md" })).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
    );
    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({ targetOperationId: restoreOperationId }),
      expect.any(Array),
    );
  });

  test("persists ordered pinned tabs, the active file, recency, and source scroll", async () => {
    const readFile = vi.fn(async (path: string) => ({
      kind: "text" as const,
      content: Array.from(
        { length: 80 },
        (_, index) => `${path} line ${index}`,
      ).join("\n"),
      revision: `revision-${path}`,
      size: 1_000,
      encoding: "utf-8" as const,
      bom: false,
      newline: "lf" as const,
    }));
    const api = createApi({ readFile });
    const first = render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "note.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toBeVisible();
    });
    const firstEditor = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!firstEditor) throw new Error("CodeMirror EditorView was not created");
    firstEditor.scrollDOM.scrollTop = 137;
    fireEvent.scroll(firstEditor.scrollDOM);

    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "day.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    fireEvent.contextMenu(screen.getByRole("tab", { name: "note.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定" }));
    expect(screen.getByRole("img", { name: "固定中" })).toBeVisible();
    const dayTab = screen.getByRole("tab", { name: "day.md" });
    const noteTab = screen.getByRole("tab", { name: "note.md" });
    fireEvent.dragStart(dayTab);
    fireEvent.dragOver(noteTab);
    fireEvent.drop(noteTab);

    expect(
      within(screen.getByRole("tablist", { name: "開いているファイル" }))
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["day.md", "note.md"]);
    expect(
      screen.getByRole("button", { name: "note.md を閉じる" }),
    ).toBeDisabled();
    expect(
      within(screen.getByRole("combobox", { name: "開いているファイル" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["day.md", "note.md — 📌"]);

    fireEvent.click(screen.getByRole("tab", { name: "note.md" }));
    await waitFor(() => {
      const restoredEditor = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      expect(restoredEditor?.scrollDOM.scrollTop).toBe(137);
    });
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem("slate.workspace.v1") ?? "null"),
      ).toMatchObject({ activePath: "note.md" }),
    );

    first.unmount();
    readFile.mockClear();
    render(<App api={api} />);
    await waitFor(() =>
      expect(readFile.mock.calls.map(([path]) => path)).toContain("note.md"),
    );
    expect(screen.getByRole("tab", { name: "note.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      within(screen.getByRole("tablist", { name: "開いているファイル" }))
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["day.md", "note.md"]);
  });

  test("preserves saved workspace state when the initial Vault tree cannot be loaded", async () => {
    const savedWorkspace = {
      activePath: "note.md",
      recentPaths: ["note.md"],
      tabs: [
        {
          path: "note.md",
          pinned: true,
          sourceScrollTop: 31,
          previewScrollTop: 47,
        },
      ],
    };
    localStorage.setItem("slate.workspace.v1", JSON.stringify(savedWorkspace));

    render(
      <App
        api={createApi({
          getTree: async () => {
            throw new Error("offline");
          },
        })}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Vaultを読み込めませんでした。",
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText("ファイル一覧を読み込み中")).toBeNull(),
    );
    await settleEffects();

    expect(
      JSON.parse(localStorage.getItem("slate.workspace.v1") ?? "null"),
    ).toEqual(savedWorkspace);
  });

  test("persists Markdown scroll synchronization and opens preview blocks in source", async () => {
    const source = [
      "# First",
      "",
      ...Array.from({ length: 40 }, (_, index) => `Paragraph ${index}.`),
      "",
      "## Last",
      "",
      "Last paragraph.",
    ].join("\n\n");
    const api = createApi({
      readFile: async () => ({
        kind: "text",
        content: source,
        revision: "scroll-revision",
        size: source.length,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
    });
    const { container } = render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    const sync = screen.getByRole("button", { name: "スクロール連動" });
    expect(sync).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(sync);
    expect(sync).toHaveAttribute("aria-pressed", "false");
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "null"),
      ).toMatchObject({ scrollSyncEnabled: false }),
    );

    fireEvent.click(screen.getByRole("button", { name: "プレビュー" }));
    fireEvent.doubleClick(screen.getByText("Last paragraph."));

    await waitFor(() =>
      expect(container.querySelector(".document-workspace")).toHaveAttribute(
        "data-view-mode",
        "source",
      ),
    );
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    expect(view?.state.selection.main.anchor).toBe(
      source.indexOf("Last paragraph."),
    );
  });

  test("shows paths in tabs only while duplicate basenames are open", async () => {
    render(
      <App
        api={createApi({
          getTree: async () => ({
            entries: [
              ...tree.entries,
              { path: "day.md", type: "file", hidden: false, size: 8 },
            ],
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(
      screen.getByRole("treeitem", { name: "day.md（notes/day.md）" }),
    );
    await settleEffects();
    expect(screen.getByRole("tab", { name: "day.md" })).toHaveTextContent(
      /^day\.md$/,
    );

    fireEvent.click(screen.getByRole("treeitem", { name: "day.md（day.md）" }));
    await settleEffects();
    expect(screen.getByRole("tab", { name: "notes/day.md" })).toHaveTextContent(
      /^notes\/day\.md$/,
    );
    expect(screen.getByRole("tab", { name: "day.md" })).toHaveTextContent(
      /^day\.md$/,
    );

    fireEvent.click(screen.getByRole("button", { name: "day.md を閉じる" }));
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "notes/day.md" })).toBeNull(),
    );
    expect(screen.getByRole("tab", { name: "day.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  test("closes other, right, left and all tabs from the tab menu while preserving locked tabs", async () => {
    const paths = ["a.md", "b.md", "c.md", "d.md", "e.md"];
    render(
      <App
        api={createApi({
          getTree: async () => ({
            entries: paths.map((path) => ({
              path,
              type: "file" as const,
              hidden: false,
              size: 4,
            })),
          }),
        })}
      />,
    );
    await settleEffects();
    for (const path of paths) {
      fireEvent.click(screen.getByRole("treeitem", { name: path }));
      await settleEffects();
    }
    const menu = (path: string) =>
      fireEvent.contextMenu(screen.getByRole("tab", { name: path }));
    const tabs = () =>
      within(screen.getByRole("tablist", { name: "開いているファイル" }))
        .getAllByRole("tab")
        .map((tab) => tab.textContent);
    menu("b.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "固定" }));
    expect(screen.getByRole("img", { name: "固定中" }).textContent).toBe("");
    fireEvent.click(screen.getByRole("img", { name: "固定中" }));
    expect(
      screen.getByRole("button", { name: "b.md を閉じる" }),
    ).toBeDisabled();
    expect(screen.getByRole("tab", { name: "e.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    menu("c.md");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "右側のタブを閉じる" }),
    );
    await waitFor(() => expect(tabs()).toEqual(["a.md", "b.md", "c.md"]));
    expect(screen.getByRole("tab", { name: "c.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    for (const path of ["d.md", "e.md"]) {
      fireEvent.click(screen.getByRole("treeitem", { name: path }));
      await settleEffects();
    }
    menu("c.md");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "左側のタブを閉じる" }),
    );
    await waitFor(() =>
      expect(tabs()).toEqual(["b.md", "c.md", "d.md", "e.md"]),
    );
    expect(screen.getByRole("tab", { name: "e.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    menu("d.md");
    fireEvent.click(screen.getByRole("menuitem", { name: "他のタブを閉じる" }));
    await waitFor(() => expect(tabs()).toEqual(["b.md", "d.md"]));
    menu("d.md");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "すべてのタブを閉じる" }),
    );
    await waitFor(() => expect(tabs()).toEqual(["b.md"]));
    menu("b.md");
    expect(
      screen.getByRole("menuitem", { name: "すべてのタブを閉じる" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "固定を解除" }));
    fireEvent.click(screen.getByRole("button", { name: "タブの操作" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "すべてのタブを閉じる" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("tablist", { name: "開いているファイル" }),
      ).toBeNull(),
    );
    expect(
      screen.queryByRole("textbox", { name: "本文エディター" }),
    ).toBeNull();
  });

  test("keeps all tabs and the edited draft when bulk closing cannot save", async () => {
    const saveText = vi.fn(async () => {
      throw new Error("save failed");
    });
    render(<App api={createApi({ saveText })} />);
    await settleEffects();
    for (const name of ["note.md", "day.md"]) {
      fireEvent.click(screen.getByRole("treeitem", { name }));
      await settleEffects();
    }
    const editor = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!editor) throw new Error("EditorView missing");
    act(() =>
      editor.dispatch({
        changes: {
          from: 0,
          to: editor.state.doc.length,
          insert: "keep this draft",
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "コマンドパレット" }));
    const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
    fireEvent.change(within(palette).getByRole("combobox"), {
      target: { value: "すべてのタブを閉じる" },
    });
    fireEvent.click(
      within(palette).getByRole("option", { name: /すべてのタブを閉じる/ }),
    );
    await waitFor(() => expect(saveText).toHaveBeenCalled());
    await settleEffects();
    expect(
      within(
        screen.getByRole("tablist", { name: "開いているファイル" }),
      ).getAllByRole("tab"),
    ).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "day.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(editor.state.doc.toString()).toEqual(
      updatedMarkdown("keep this draft"),
    );
  });

  test("closes the active tab only after selecting or saving its neighbor", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();

    fireEvent.click(screen.getByRole("button", { name: "day.md を閉じる" }));
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "note.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(screen.queryByRole("tab", { name: "day.md" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "note.md を閉じる" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "本文エディター" }),
      ).toBeNull(),
    );
    expect(
      screen.queryByRole("tablist", { name: "開いているファイル" }),
    ).toBeNull();
  });

  test("middle-click closes the pointed tab while preserving pinned tabs", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    fireEvent(
      screen.getByRole("tab", { name: "note.md" }),
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "note.md" })).toBeNull(),
    );
    expect(screen.getByRole("tab", { name: "day.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.contextMenu(screen.getByRole("tab", { name: "day.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定" }));
    fireEvent(
      screen.getByRole("tab", { name: "day.md" }),
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    await settleEffects();
    expect(screen.getByRole("tab", { name: "day.md" })).toBeVisible();
    fireEvent.contextMenu(screen.getByRole("tab", { name: "day.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定を解除" }));
    fireEvent(
      screen.getByRole("tab", { name: "day.md" }),
      new MouseEvent("auxclick", { bubbles: true, button: 2 }),
    );
    expect(screen.getByRole("tab", { name: "day.md" })).toBeVisible();
    fireEvent(
      screen.getByRole("tab", { name: "day.md" }),
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "day.md" })).toBeNull(),
    );
    expect(
      screen.queryByRole("textbox", { name: "本文エディター" }),
    ).toBeNull();
  });

  test.each(["close button", "middle click"])(
    "keeps the final tab open when flushing recovery drafts fails (%s)",
    async (method) => {
      render(
        <App
          api={createApi()}
          sync={{
            enqueueDraft: async () => undefined,
            flushDrafts: async () => {
              throw new Error("draft flush failed");
            },
          }}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();

      if (method === "middle click") {
        fireEvent(
          screen.getByRole("tab", { name: "note.md" }),
          new MouseEvent("auxclick", { bubbles: true, button: 1 }),
        );
      } else {
        fireEvent.click(
          screen.getByRole("button", { name: "note.md を閉じる" }),
        );
      }

      await waitFor(() =>
        expect(
          screen.getByText("保存できなかったため、タブを閉じませんでした。"),
        ).toBeVisible(),
      );
      expect(screen.getByRole("tab", { name: "note.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    },
  );

  test("requires an explicit action before editing text larger than the warning threshold", async () => {
    const api = createApi({
      readFile: async () => ({
        kind: "text",
        content: "large body",
        revision: "large-revision",
        size: 11 * 1024 * 1024,
      }),
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    expect(view?.state.readOnly).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "大容量テキストを編集" }),
    );
    await waitFor(() =>
      expect(EditorView.findFromDOM(editor)?.state.readOnly).toBe(false),
    );
  });

  test.each(["resolved", "failed"])(
    "keeps a server large-file warning until shared size settings are %s",
    async (result) => {
      const settings = Promise.withResolvers<{
        assetDirectory: string;
        textWarningMiB: number;
        textMaxMiB: number;
      }>();
      const api = createApi({
        getSettings: () => settings.promise,
        readFile: async () => ({
          kind: "text",
          content: "server warned body",
          revision: "warned-revision",
          size: 2 * 1024 * 1024,
          warning: "large_file",
        }),
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      expect(EditorView.findFromDOM(editor)?.state.readOnly).toBe(true);
      expect(
        screen.getByRole("button", { name: "大容量テキストを編集" }),
      ).toBeVisible();

      await act(async () => {
        if (result === "resolved")
          settings.resolve({
            assetDirectory: "_assets",
            textWarningMiB: 20,
            textMaxMiB: 50,
          });
        else settings.reject(new Error("settings unavailable"));
      });
      if (result === "resolved") {
        await waitFor(() =>
          expect(EditorView.findFromDOM(editor)?.state.readOnly).toBe(false),
        );
        expect(
          screen.queryByRole("button", { name: "大容量テキストを編集" }),
        ).toBeNull();
      } else {
        expect(EditorView.findFromDOM(editor)?.state.readOnly).toBe(true);
        fireEvent.click(
          screen.getByRole("button", { name: "大容量テキストを編集" }),
        );
        await waitFor(() =>
          expect(EditorView.findFromDOM(editor)?.state.readOnly).toBe(false),
        );
      }
    },
  );

  test("loads shared asset settings and only reports a successful save after the server accepts it", async () => {
    const updateSettings = vi
      .fn()
      .mockRejectedValueOnce(new NetworkError(new TypeError("offline")))
      .mockResolvedValueOnce({
        assetDirectory: "media/images",
        assetDirectories: ["_assets", "images", "media/images"],
        autoUpdateLinks: true,
        textWarningMiB: 20,
        textMaxMiB: 80,
      });
    render(
      <App
        api={createApi({
          getSettings: async () => ({
            assetDirectory: "_assets",
            assetDirectories: ["_assets", "images"],
            autoUpdateLinks: false,
          }),
          getTree: async () => ({
            entries: [
              ...tree.entries,
              { path: "_assets", type: "directory", hidden: false },
              { path: "_assets/old.png", type: "file", hidden: false, size: 4 },
              { path: "media", type: "directory", hidden: false },
              { path: "media/images", type: "directory", hidden: false },
              {
                path: "media/images/photo.png",
                type: "file",
                hidden: false,
                size: 4,
              },
            ],
          }),
          updateSettings,
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    const dialog = screen.getByRole("dialog", { name: "設定" });
    await waitFor(() =>
      expect(within(dialog).getByLabelText("添付先フォルダー")).toHaveValue(
        "_assets",
      ),
    );
    expect(within(dialog).getByText(/^すべての端末に適用します/)).toBeVisible();
    expect(
      within(dialog).queryByRole("list", {
        name: "アセットとして扱うフォルダー",
      }),
    ).toBeNull();
    const foldersButton = within(dialog).getByRole("button", {
      name: "アセットとして扱うフォルダー（2）",
    });
    fireEvent.click(foldersButton);
    let assetFolders = screen.getByRole("dialog", {
      name: "アセットとして扱うフォルダー",
    });
    expect(
      within(assetFolders)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["_assets — 現在の保存先", "images"]);
    fireEvent.click(
      within(assetFolders).getByRole("button", { name: "閉じる" }),
    );
    expect(assetFolders).not.toBeInTheDocument();
    const autoUpdateLinks = within(dialog).getByLabelText(
      "名前変更・移動時にリンクを自動更新",
    );
    expect(autoUpdateLinks).not.toBeChecked();
    fireEvent.click(autoUpdateLinks);
    fireEvent.change(within(dialog).getByLabelText("添付先フォルダー"), {
      target: { value: "media/images" },
    });
    fireEvent.click(foldersButton);
    assetFolders = screen.getByRole("dialog", {
      name: "アセットとして扱うフォルダー",
    });
    expect(assetFolders).toHaveTextContent("_assets — 現在の保存先");
    expect(within(assetFolders).queryByText("media/images")).toBeNull();
    fireEvent.click(
      within(assetFolders).getByRole("button", { name: "閉じる" }),
    );
    fireEvent.change(
      within(dialog).getByLabelText("大容量テキストの警告閾値 (MiB)"),
      { target: { value: "20" } },
    );
    fireEvent.change(
      within(dialog).getByLabelText("テキスト編集の上限 (MiB)"),
      { target: { value: "80" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "設定の保存結果を確認できませんでした。入力内容を保持しています。接続が戻ったら同じ内容で再試行してください。",
      ),
    );
    expect(within(dialog).queryByText("設定を保存しました。")).toBeNull();
    fireEvent.click(foldersButton);
    assetFolders = screen.getByRole("dialog", {
      name: "アセットとして扱うフォルダー",
    });
    expect(assetFolders).toHaveTextContent("_assets — 現在の保存先");
    expect(within(assetFolders).queryByText("media/images")).toBeNull();
    fireEvent.click(
      within(assetFolders).getByRole("button", { name: "閉じる" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(within(dialog).getByText("設定を保存しました。")).toBeVisible(),
    );
    expect(updateSettings).toHaveBeenLastCalledWith({
      assetDirectory: "media/images",
      autoUpdateLinks: true,
      textWarningMiB: 20,
      textMaxMiB: 80,
    });
    expect(foldersButton).toHaveAccessibleName(
      "アセットとして扱うフォルダー（3）",
    );
    fireEvent.click(foldersButton);
    assetFolders = screen.getByRole("dialog", {
      name: "アセットとして扱うフォルダー",
    });
    expect(
      within(assetFolders)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["_assets", "images", "media/images — 現在の保存先"]);
    fireEvent(
      assetFolders,
      new Event("cancel", { bubbles: true, cancelable: true }),
    );
    expect(assetFolders).not.toBeInTheDocument();
    expect(dialog).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: /^閉じる$/ }));
    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyO",
      key: "o",
    });
    const switcher = screen.getByRole("dialog", { name: "クイックオープン" });
    expect(
      within(switcher).queryByRole("option", { name: /photo.png/ }),
    ).toBeNull();
    expect(
      within(switcher).queryByRole("option", { name: /old.png/ }),
    ).toBeNull();
    fireEvent.click(
      within(switcher).getByRole("checkbox", { name: "添付ファイルを含める" }),
    );
    expect(
      within(switcher).getByRole("option", { name: /photo.png/ }),
    ).toBeVisible();
    expect(
      within(switcher).getByRole("option", { name: /old.png/ }),
    ).toBeVisible();
  });

  test("does not allow saving asset settings when the current server settings cannot be loaded", async () => {
    const updateSettings = vi.fn();
    render(
      <App
        api={createApi({
          getSettings: async () => {
            throw new Error("offline");
          },
          updateSettings,
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    const dialog = screen.getByRole("dialog", { name: "設定" });
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "設定を読み込めませんでした。接続を確認して開き直してください。",
      ),
    );
    expect(within(dialog).getByRole("button", { name: "保存" })).toBeDisabled();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  test("shows and refreshes local storage independently of offline shared settings", async () => {
    const readStorageOverview = vi
      .fn()
      .mockResolvedValueOnce({
        estimate: { usage: 100, quota: 1000 },
        persistentStorage: true,
        onlineOnlyFiles: [
          { path: "old.png", size: 4, cacheExclusion: "lru" },
          { path: "large.dat", size: 9, cacheExclusion: "quota" },
          { path: "legacy.png", size: 3 },
        ],
      })
      .mockResolvedValueOnce({
        persistentStorage: false,
        onlineOnlyFiles: [
          { path: "large.dat", size: 9, cacheExclusion: "quota" },
        ],
      });
    render(
      <App
        api={createApi({
          getSettings: async () => {
            throw new Error("offline");
          },
        })}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          readStorageOverview,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    const dialog = screen.getByRole("dialog", { name: "設定" });
    await waitFor(() =>
      expect(within(dialog).getByText("100 バイト")).toBeVisible(),
    );
    expect(within(dialog).getByText("1,000 バイト")).toBeVisible();
    expect(within(dialog).getByText("保存の保護: 許可済み")).toBeVisible();
    expect(within(dialog).getByText("old.png")).toBeVisible();
    expect(
      within(dialog).getByText("容量不足で古く使っていない複製を除外"),
    ).toBeVisible();
    expect(within(dialog).getByText("初期複製時の容量不足")).toBeVisible();
    expect(within(dialog).getByText("理由の記録なし")).toBeVisible();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "設定を読み込めませんでした",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "表示を更新" }));
    await waitFor(() =>
      expect(within(dialog).queryByText("old.png")).toBeNull(),
    );
    expect(within(dialog).getByText("使用量: 取得不可")).toBeVisible();
    expect(within(dialog).getByText("容量: 取得不可")).toBeVisible();
    expect(within(dialog).getByText("large.dat")).toBeVisible();
    expect(within(dialog).getByText("保存の保護: 未許可")).toBeVisible();
    expect(readStorageOverview).toHaveBeenCalledTimes(2);
    const wrap = within(dialog).getByRole("checkbox", {
      name: "長い行を折り返す",
    });
    expect(wrap).not.toBeChecked();
    fireEvent.click(wrap);
    expect(
      within(dialog).queryByRole("checkbox", { name: "検索に正規表現を使う" }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("checkbox", {
        name: "検索を現在のファイルに絞る",
      }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("checkbox", {
        name: "ファイル一覧を折りたたむ",
      }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("checkbox", { name: "右ペインを折りたたむ" }),
    ).toBeNull();
    fireEvent.click(
      within(dialog).getByRole("checkbox", { name: "行番号を表示" }),
    );
    fireEvent.change(within(dialog).getByLabelText("Markdownの表示モード"), {
      target: { value: "split" },
    });
    await waitFor(() => {
      expect(
        JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "{}"),
      ).toMatchObject({
        editorLineWrapping: true,
        editorLineNumbers: false,
        markdownViewMode: "split",
        searchRegex: false,
      });
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
    expect(screen.queryByRole("dialog", { name: "設定" })).toBeNull();
  });

  test("requests storage protection and reports the browser decision", async () => {
    vi.stubGlobal("isSecureContext", true);
    const persist = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const originalStorage = Object.getOwnPropertyDescriptor(
      navigator,
      "storage",
    );
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { persist },
    });
    const readStorageOverview = vi
      .fn()
      .mockResolvedValue({ persistentStorage: false, onlineOnlyFiles: [] });
    try {
      render(
        <App
          api={createApi()}
          sync={{
            enqueueDraft: async () => undefined,
            flushDrafts: async () => undefined,
            readStorageOverview,
          }}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("button", { name: "設定" }));
      const dialog = screen.getByRole("dialog", { name: "設定" });
      const request = await within(dialog).findByRole("button", {
        name: "保存の保護をリクエスト",
      });
      await waitFor(() => expect(request).toBeEnabled());
      fireEvent.click(request);
      await waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
      expect(
        await within(dialog).findByText(/ブラウザーが今回は許可しませんでした/),
      ).toBeVisible();
      readStorageOverview.mockResolvedValue({
        persistentStorage: true,
        onlineOnlyFiles: [],
      });
      await waitFor(() => expect(request).toBeEnabled());
      fireEvent.click(request);
      expect(
        await within(dialog).findByText("保存の保護: 許可済み"),
      ).toBeVisible();
      expect(persist).toHaveBeenCalledTimes(2);
      expect(
        within(dialog).queryByRole("button", {
          name: "保存の保護をリクエスト",
        }),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      if (originalStorage)
        Object.defineProperty(navigator, "storage", originalStorage);
      else Reflect.deleteProperty(navigator, "storage");
    }
  });

  test("explains how to enable storage protection over LAN HTTP", async () => {
    vi.stubGlobal("isSecureContext", false);
    try {
      render(<App api={createApi()} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("button", { name: "設定" }));
      const dialog = screen.getByRole("dialog", { name: "設定" });
      expect(
        within(dialog).getByText(/HTTPS の URL で開き直して/),
      ).toBeVisible();
      expect(
        within(dialog).queryByRole("button", {
          name: "保存の保護をリクエスト",
        }),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("fetches fresh attachment settings for each batch, creates ancestors, and stops on a settings failure", async () => {
    const savedContents: string[] = [];
    const getSettings = vi
      .fn()
      .mockResolvedValueOnce({
        assetDirectory: "_assets",
        textWarningMiB: 10,
        textMaxMiB: 50,
      })
      .mockResolvedValueOnce({ assetDirectory: "media/images" })
      .mockResolvedValueOnce({ assetDirectory: "archive/assets" })
      .mockRejectedValueOnce(new Error("offline"));
    const directories: string[] = [];
    const uploadFile = vi.fn(async (request) =>
      operationResult(request.operationId, "upload", request.path),
    );
    render(
      <App
        api={createApi({
          getSettings,
          createDirectory: async (request) => {
            directories.push(request.path);
            return operationResult(
              request.operationId,
              "create_directory",
              request.path,
            );
          },
          uploadFile,
          saveText: async (request) => {
            savedContents.push(request.content);
            return operationResult(
              request.operationId,
              "save",
              request.path,
              "saved",
              request.content,
            );
          },
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    vi.useFakeTimers();
    try {
      fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
        target: { files: [new File(["first"], "first.txt")] },
      });
      await settleEffects();
      expect(view.state.doc.toString()).toContain(
        "[first.txt](../media/images/first.txt)",
      );
      expect(savedContents.at(-1)).toBe(view.state.doc.toString());
    } finally {
      vi.useRealTimers();
    }
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["second"], "second.txt")] },
    });
    await waitFor(() =>
      expect(view.state.doc.toString()).toContain(
        "[second.txt](../archive/assets/second.txt)",
      ),
    );
    expect(directories).toEqual([
      "media",
      "media/images",
      "archive",
      "archive/assets",
    ]);
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["third"], "third.txt")] },
    });
    await waitFor(() =>
      expect(
        screen.getByText("ファイルを添付できませんでした。"),
      ).toBeVisible(),
    );
    expect(getSettings).toHaveBeenCalledTimes(4);
    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(view.state.doc.toString()).not.toContain("third.txt");
  });

  test("keeps global workspace shortcuts frozen during update preparation", async () => {
    const api = createApi();
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      updating: true,
    };
    const rendered = render(<App api={api} sync={sync} />);
    await settleEffects();
    fireEvent.keyDown(window, {
      key: "n",
      code: "KeyN",
      altKey: true,
      shiftKey: true,
    });
    await settleEffects();
    expect(screen.queryByRole("dialog", { name: "ファイルを作成" })).toBeNull();
    fireEvent.keyDown(window, {
      key: "p",
      code: "KeyP",
      altKey: true,
      shiftKey: true,
    });
    await settleEffects();
    expect(
      screen.queryByRole("dialog", { name: "コマンドパレット" }),
    ).toBeNull();
    rendered.rerender(<App api={api} sync={{ ...sync, updating: false }} />);
    fireEvent.keyDown(window, {
      key: "n",
      code: "KeyN",
      altKey: true,
      shiftKey: true,
    });
    expect(
      await screen.findByRole("dialog", { name: "ファイルを作成" }),
    ).toBeVisible();
  });

  test("keeps a late attachment completion from editing during update preparation", async () => {
    const completion =
      Promise.withResolvers<ReturnType<typeof operationResult>>();
    const uploadFile = vi.fn<NonNullable<BrowserApi["uploadFile"]>>(
      async (request) => ({
        ...operationResult(request.operationId, "upload", request.path),
        queued: true,
        canonicalPending: true,
        completion: completion.promise,
      }),
    );
    const api = createApi({ uploadFile });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      updating: false,
    };
    const { rerender } = render(<App api={api} sync={sync} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("editor missing");
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["bytes"], "late.txt")] },
    });
    await waitFor(() => expect(uploadFile).toHaveBeenCalledOnce());
    await settleEffects();

    rerender(<App api={api} sync={{ ...sync, updating: true }} />);
    await settleEffects();
    const readOnlyDuringPreparation = view.state.readOnly;
    await act(async () => {
      completion.resolve(
        operationResult("late-upload", "upload", "_assets/late.txt"),
      );
    });
    await settleEffects();

    expect(view.state.doc.toString()).toBe("text");
    expect(readOnlyDuringPreparation).toBe(true);
    rerender(<App api={api} sync={sync} />);
    await waitFor(() => expect(view.state.readOnly).toBe(false));
  });

  test("keeps late link metadata from editing during update preparation", async () => {
    const metadata = Promise.withResolvers<{ title: string }>();
    const readLinkMetadata = vi.fn(() => metadata.promise);
    const api = createApi({ readLinkMetadata });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      updating: false,
    };
    const { rerender } = render(<App api={api} sync={sync} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("editor missing");
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    fireEvent.keyDown(editor, {
      key: "v",
      code: "KeyV",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.paste(editor, {
      clipboardData: { files: [], getData: () => "https://example.com/late" },
    });
    await waitFor(() =>
      expect(readLinkMetadata).toHaveBeenCalledWith("https://example.com/late"),
    );
    const beforeUpdate = view.state.doc.toString();

    rerender(<App api={api} sync={{ ...sync, updating: true }} />);
    await settleEffects();
    const readOnlyDuringPreparation = view.state.readOnly;
    await act(async () => metadata.resolve({ title: "Late title" }));
    await settleEffects();

    expect(view.state.doc.toString()).toBe(beforeUpdate);
    expect(view.state.doc.toString()).not.toContain("Late title");
    expect(readOnlyDuringPreparation).toBe(true);
  });

  test("switches the display language through a reload that keeps edits", async () => {
    let failure: "busy" | null = "busy";
    const reloadPage = vi.fn(async (save: () => void) => {
      if (!failure) save();
      return failure;
    });
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          reloadPage,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    const select = screen.getByLabelText("表示言語 (Language)");
    expect(select).toHaveValue("browser");

    // The same language needs no reload.
    fireEvent.change(select, { target: { value: "ja" } });
    await settleEffects();
    expect(reloadPage).not.toHaveBeenCalled();
    expect(localStorage.getItem("slate.language.v1")).toBe("ja");

    fireEvent.change(select, { target: { value: "en" } });
    await settleEffects();
    expect(reloadPage).toHaveBeenCalledOnce();
    expect(localStorage.getItem("slate.language.v1")).toBe("ja");
    expect(select).toHaveValue("ja");
    expect(select).toBeEnabled();
    expect(screen.getByText(/言語を切り替えませんでした/)).toBeVisible();

    failure = null;
    fireEvent.change(select, { target: { value: "en" } });
    await settleEffects();
    expect(localStorage.getItem("slate.language.v1")).toBe("en");
    expect(screen.queryByText(/言語を切り替えませんでした/)).toBeNull();
  });

  test("locks settings reopened while the page prepares to reload", async () => {
    render(
      <App
        api={{
          ...createApi(),
          getSettings: async () => ({ assetDirectory: "_assets" }),
        }}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          eraseLocalData: async () => undefined,
          reloadPage: async () => null,
          updating: true,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    await settleEffects();
    expect(screen.getByLabelText("表示言語 (Language)")).toBeDisabled();
    expect(screen.getByLabelText("添付先フォルダー")).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "この端末の Vault データを消去" }),
    ).toBeDisabled();
  });

  test("keeps the page while shared settings are unsaved instead of switching the language", async () => {
    const reload = Promise.withResolvers<null>();
    const reloadPage = vi.fn(() => reload.promise);
    render(
      <App
        api={{
          ...createApi(),
          getSettings: async () => ({
            assetDirectory: "_assets",
            autoUpdateLinks: true,
            textWarningMiB: 10,
            textMaxMiB: 50,
          }),
        }}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          eraseLocalData: async () => undefined,
          reloadPage,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    await settleEffects();
    const directory = screen.getByLabelText("添付先フォルダー");
    const select = screen.getByLabelText("表示言語 (Language)");
    fireEvent.change(directory, { target: { value: "media" } });

    fireEvent.change(select, { target: { value: "en" } });
    await settleEffects();
    expect(reloadPage).not.toHaveBeenCalled();
    expect(select).toHaveValue("browser");
    expect(directory).toHaveValue("media");
    expect(
      screen.getByText(/未保存の変更があるため、言語を切り替えませんでした/),
    ).toBeVisible();

    fireEvent.change(directory, { target: { value: "_assets" } });
    fireEvent.change(select, { target: { value: "en" } });
    await settleEffects();
    expect(reloadPage).toHaveBeenCalledOnce();
    // Nothing typed while the page prepares to reload would survive.
    expect(directory).toBeDisabled();
    expect(
      screen.getByLabelText("大容量テキストの警告閾値 (MiB)"),
    ).toBeDisabled();
    // Erasing and reloading must not run at the same time.
    expect(
      screen.getByRole("button", { name: "この端末の Vault データを消去" }),
    ).toBeDisabled();
    reload.resolve(null);
    await settleEffects();
  });

  test("blocks reload only while attachment bytes await local preparation", async () => {
    const upload =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<BrowserApi["uploadFile"]>>>
      >();
    const completion =
      Promise.withResolvers<ReturnType<typeof operationResult>>();
    const uploadFile = vi.fn<NonNullable<BrowserApi["uploadFile"]>>(
      () => upload.promise,
    );
    let check: (() => string | null) | undefined;
    const unregister = vi.fn();
    const registerReloadCheck = (next: () => string | null) => {
      check = next;
      return unregister;
    };
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      registerReloadCheck,
    };
    const { unmount } = render(
      <App api={createApi({ uploadFile })} sync={sync} />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    expect(check?.() ?? null).toBeNull();
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["retained bytes"], "local.txt")] },
    });
    await waitFor(() => expect(uploadFile).toHaveBeenCalledOnce());
    const localPreparationReason = check?.() ?? null;
    await act(async () => {
      upload.resolve({
        ...operationResult("local-upload", "upload", "_assets/local.txt"),
        queued: true,
        canonicalPending: true,
        completion: completion.promise,
      });
    });
    await settleEffects();
    const canonicalPendingReason = check?.() ?? null;
    await act(async () => {
      completion.resolve(
        operationResult("local-upload", "upload", "_assets/local.txt"),
      );
    });
    await settleEffects();
    unmount();

    expect(localPreparationReason).toBe(ja.sync.updateAttachmentBusy);
    expect(canonicalPendingReason).toBeNull();
    expect(unregister).toHaveBeenCalledOnce();
  });

  test("creates the default asset directory, uploads picker files, and inserts relative markup", async () => {
    const created: Parameters<BrowserApi["createDirectory"]>[0][] = [];
    const uploads: Parameters<NonNullable<BrowserApi["uploadFile"]>>[0][] = [];
    const api = createApi({
      createDirectory: async (request) => {
        created.push(request);
        return operationResult(
          request.operationId,
          "create_directory",
          request.path,
        );
      },
      uploadFile: async (request) => {
        uploads.push(request);
        return operationResult(
          request.operationId,
          "upload",
          "_assets/pixel image.png",
          "asset-revision",
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const file = new File([new Uint8Array([0, 1, 2])], "pixel image.png", {
      type: "image/png",
    });

    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [file] },
    });

    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(created).toHaveLength(1);
    expect(created[0]?.path).toBe("_assets");
    expect(uploads[0]).toMatchObject({
      path: "_assets/pixel image.png",
      content: file,
    });
    await waitFor(() =>
      expect(view.state.doc.toString()).toEqual(
        updatedMarkdown(
          "text\n![pixel image.png](../_assets/pixel%20image.png)",
        ),
      ),
    );
    expect(screen.getByText("1件のファイルを添付しました。")).toBeVisible();
  });

  test("inserts a confirmed upload into the current document after its original view was lost", async () => {
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "synced",
            persistentStorage: true,
            pendingCount: 0,
            conflicts: [],
            uploadRequests: [
              {
                operationId: "restored-upload",
                paths: ["_assets/canonical.bin"],
                pending: false,
                kind: "upload",
                attachment: true,
              },
            ],
          },
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "Vault 全体を同期" }));
    fireEvent.click(
      screen.getByRole("button", { name: "現在の文書の末尾に添付" }),
    );
    await waitFor(() => {
      const view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      expect(view?.state.doc.toString()).toEqual(
        updatedMarkdown("text\n[canonical.bin](../_assets/canonical.bin)"),
      );
    });
  });

  test.each(["live", "switched"])(
    "keeps canonical pending attachments safe for the %s document",
    async (mode) => {
      const first = Promise.withResolvers<ReturnType<typeof operationResult>>();
      const second =
        Promise.withResolvers<ReturnType<typeof operationResult>>();
      const requests: Parameters<NonNullable<BrowserApi["uploadFile"]>>[0][] =
        [];
      render(
        <App
          api={createApi({
            getTree: async () => ({
              entries: [
                ...tree.entries,
                { path: "_assets", type: "directory", hidden: false },
              ],
            }),
            uploadFile: async (request) => {
              requests.push(request);
              return {
                ...operationResult(request.operationId, "upload", request.path),
                queued: true,
                canonicalPending: true,
                completion:
                  requests.length === 1 ? first.promise : second.promise,
              };
            },
          })}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
      await settleEffects();
      const view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("editor missing");
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
        target: {
          files: [
            new File(["first"], "a.png", { type: "image/png" }),
            new File(["second"], "b.png", { type: "image/png" }),
          ],
        },
      });
      await waitFor(() => expect(requests).toHaveLength(2));
      await settleEffects();
      expect(view.state.doc.toString()).toBe("text");
      if (mode === "switched") {
        fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
        await waitFor(() =>
          expect(
            screen.getByRole("treeitem", { name: "note.md" }),
          ).toHaveAttribute("aria-selected", "true"),
        );
      }
      await act(async () => {
        second.resolve(
          operationResult(
            requests[1]?.operationId ?? "",
            "upload",
            "_assets/b-2.png",
            "b-2",
          ),
        );
        first.resolve(
          operationResult(
            requests[0]?.operationId ?? "",
            "upload",
            "_assets/reused.png",
            "a-reused",
          ),
        );
      });
      if (mode === "live") {
        await waitFor(() =>
          expect(view.state.doc.toString()).toEqual(
            updatedMarkdown(
              "text\n![a.png](../_assets/reused.png)\n![b.png](../_assets/b-2.png)",
            ),
          ),
        );
      } else {
        await settleEffects();
        const current = EditorView.findFromDOM(
          screen.getByRole("textbox", { name: "本文エディター" }),
        );
        expect(current?.state.doc.toString()).toBe("text");
      }
    },
  );

  test("keeps the current document open until its attachment finishes", async () => {
    const upload =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<BrowserApi["uploadFile"]>>>
      >();
    const uploadRequests: Parameters<
      NonNullable<BrowserApi["uploadFile"]>
    >[0][] = [];
    const uploadFile: NonNullable<BrowserApi["uploadFile"]> = async (
      request,
    ) => {
      uploadRequests.push(request);
      return upload.promise;
    };
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          { path: "_assets", type: "directory", hidden: false },
        ],
      }),
      uploadFile,
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const file = new File(["pending"], "pending.txt", {
      type: "text/plain",
    });
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [file] },
    });
    await waitFor(() => expect(uploadRequests).toHaveLength(1));

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    expect(screen.getByRole("treeitem", { name: "day.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByText("添付処理中のため、ファイルを切り替えませんでした。"),
    ).toBeVisible();

    const request = uploadRequests[0];
    if (!request) throw new Error("upload request is missing");
    upload.resolve(
      operationResult(
        request.operationId,
        "upload",
        "_assets/pending.txt",
        "asset-pending",
      ),
    );
    await waitFor(() =>
      expect(screen.getByText("1件のファイルを添付しました。")).toBeVisible(),
    );
  });

  test("prepares selected note attachments while waiting for their current directory", async () => {
    const settings = Promise.withResolvers<{ assetDirectory: string }>();
    const names: string[] = [];
    const attachmentBatch: NonNullable<BrowserApi["attachmentBatch"]> = () => ({
      createDirectory: vi.fn(),
      upload: async (request, destination) => {
        names.push(request.content.name);
        return operationResult(
          request.operationId,
          "upload",
          await destination(),
        );
      },
    });
    render(
      <App
        api={createApi({
          getSettings: () => settings.promise,
          getTree: async () => ({
            entries: [
              ...tree.entries,
              { path: "inbox", type: "directory", hidden: false },
            ],
          }),
          uploadFile: vi.fn(),
          attachmentBatch,
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("editor missing");
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: {
        files: [new File(["one"], "one.txt"), new File(["two"], "two.txt")],
      },
    });
    await waitFor(() => expect(names).toEqual(["one.txt", "two.txt"]));
    expect(view.state.doc.toString()).toBe("text");
    await act(async () => settings.resolve({ assetDirectory: "inbox" }));
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("../inbox/one.txt");
      expect(view.state.doc.toString()).toContain("../inbox/two.txt");
    });
  });

  test("keeps successful attachment markup when a later upload fails", async () => {
    let uploadCount = 0;
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          { path: "_assets", type: "directory", hidden: false },
        ],
      }),
      uploadFile: async (request) => {
        uploadCount += 1;
        if (uploadCount === 2) throw new Error("second upload failed");
        return operationResult(
          request.operationId,
          "upload",
          "_assets/first.txt",
          "asset-first",
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: {
        files: [
          new File(["first"], "first.txt"),
          new File(["second"], "second.txt"),
        ],
      },
    });

    await waitFor(() =>
      expect(view.state.doc.toString()).toEqual(
        updatedMarkdown("text\n[first.txt](../_assets/first.txt)"),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "1件のファイルを添付できませんでした。",
      ),
    );
  });

  test("inserts uploaded markup even when the Explorer refresh fails", async () => {
    let treeReads = 0;
    const api = createApi({
      getTree: async () => {
        treeReads += 1;
        if (treeReads > 1) throw new Error("tree refresh failed");
        return {
          entries: [
            ...tree.entries,
            { path: "_assets", type: "directory", hidden: false },
          ],
        };
      },
      uploadFile: async (request) =>
        operationResult(
          request.operationId,
          "upload",
          "_assets/uploaded.txt",
          "asset-uploaded",
        ),
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["uploaded"], "uploaded.txt")] },
    });

    await waitFor(() =>
      expect(view.state.doc.toString()).toEqual(
        updatedMarkdown("text\n[uploaded.txt](../_assets/uploaded.txt)"),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ファイル一覧を更新できませんでした。",
      ),
    );
  });

  test("does not finish an older file selection after an attachment starts", async () => {
    const noteRead =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["readFile"]>>>();
    const upload =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<BrowserApi["uploadFile"]>>>
      >();
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          { path: "_assets", type: "directory", hidden: false },
        ],
      }),
      readFile: async (path) => {
        if (path === "note.md") return noteRead.promise;
        return {
          kind: "text",
          content: "day",
          revision: "revision-day",
          size: 3,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      uploadFile: () => upload.promise,
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await waitFor(() =>
      expect(screen.getByRole("treeitem", { name: "day.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["pending"], "pending.txt")] },
    });
    expect(screen.getByText("アップロードしています…")).toBeVisible();
    noteRead.resolve({
      kind: "text",
      content: "note",
      revision: "revision-note",
      size: 4,
      encoding: "utf-8",
      bom: false,
      newline: "lf",
    });
    await settleEffects();

    expect(screen.getByRole("treeitem", { name: "day.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByText("添付処理中のため、ファイルを切り替えませんでした。"),
    ).toBeVisible();

    upload.resolve(
      operationResult("upload-pending", "upload", "_assets/pending.txt"),
    );
  });

  test("blocks moving the current document hierarchy while an attachment is pending", async () => {
    const upload =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<BrowserApi["uploadFile"]>>>
      >();
    const moveEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "move", request.destinationPath),
    );
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          { path: "_assets", type: "directory", hidden: false },
        ],
      }),
      uploadFile: () => upload.promise,
      moveEntry,
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["pending"], "pending.txt")] },
    });

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "archive" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await settleEffects();

    expect(moveEntry).not.toHaveBeenCalled();
    expect(
      screen.getByText("添付処理中のため、移動を中止しました。"),
    ).toBeVisible();

    upload.resolve(
      operationResult("upload-pending", "upload", "_assets/pending.txt"),
    );
  });

  test("blocks trashing the current document hierarchy while an attachment is pending", async () => {
    const upload =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<BrowserApi["uploadFile"]>>>
      >();
    const trashEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "trash", request.path),
    );
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          { path: "_assets", type: "directory", hidden: false },
        ],
      }),
      uploadFile: () => upload.promise,
      trashEntry,
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["pending"], "pending.txt")] },
    });

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ごみ箱へ移動",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));
    await settleEffects();

    expect(trashEntry).not.toHaveBeenCalled();
    expect(
      screen.getByText("添付処理中のため、ごみ箱への移動を中止しました。"),
    ).toBeVisible();

    upload.resolve(
      operationResult("upload-pending", "upload", "_assets/pending.txt"),
    );
  });

  test.each([
    [
      "move",
      "名前変更・移動",
      "移動",
      "添付処理中のため、移動を中止しました。",
    ],
    [
      "trash",
      "ごみ箱へ移動",
      "ごみ箱へ移動する",
      "添付処理中のため、ごみ箱への移動を中止しました。",
    ],
  ] as const)(
    "blocks %s of the asset directory while an attachment is pending",
    async (kind, menuLabel, submitLabel, notice) => {
      const upload =
        Promise.withResolvers<
          Awaited<ReturnType<NonNullable<BrowserApi["uploadFile"]>>>
        >();
      const moveEntry = vi.fn(async (request) =>
        operationResult(request.operationId, "move", request.destinationPath),
      );
      const trashEntry = vi.fn(async (request) =>
        operationResult(request.operationId, "trash", request.path),
      );
      const api = createApi({
        getTree: async () => ({
          entries: [
            ...tree.entries,
            { path: "_assets", type: "directory", hidden: false },
          ],
        }),
        uploadFile: () => upload.promise,
        moveEntry,
        trashEntry,
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
      await settleEffects();
      fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
        target: { files: [new File(["pending"], "pending.txt")] },
      });

      fireEvent.click(
        openEntryActions("_assets").getByRole("menuitem", {
          name: menuLabel,
        }),
      );
      if (kind === "move") {
        fireEvent.change(
          screen.getByRole("textbox", { name: "移動先のパス" }),
          { target: { value: "assets-moved" } },
        );
      }
      fireEvent.click(screen.getByRole("button", { name: submitLabel }));
      await settleEffects();

      expect(moveEntry).not.toHaveBeenCalled();
      expect(trashEntry).not.toHaveBeenCalled();
      expect(screen.getByText(notice)).toBeVisible();

      upload.resolve(
        operationResult("upload-pending", "upload", "_assets/pending.txt"),
      );
    },
  );

  test("blocks attachment while a move is awaiting the current save", async () => {
    const save = Promise.withResolvers<ReturnType<typeof operationResult>>();
    const uploadFile = vi.fn(async (request) =>
      operationResult(request.operationId, "upload", "_assets/pending.txt"),
    );
    let pendingSaveRequest: Parameters<BrowserApi["saveText"]>[0] | undefined;
    const saveText = vi.fn((request: Parameters<BrowserApi["saveText"]>[0]) => {
      pendingSaveRequest = request;
      return save.promise;
    });
    const moveEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "move", request.destinationPath),
    );
    const api = createApi({
      getTree: async () => ({
        entries: [
          ...tree.entries,
          { path: "_assets", type: "directory", hidden: false },
        ],
      }),
      saveText,
      uploadFile,
      moveEntry,
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "dirty" },
    });
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "archive" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await waitFor(() => expect(saveText).toHaveBeenCalledOnce());

    fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
      target: { files: [new File(["pending"], "pending.txt")] },
    });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ファイルを添付できませんでした。",
      ),
    );
    expect(uploadFile).not.toHaveBeenCalled();
    const saveRequest = pendingSaveRequest;
    if (!saveRequest) throw new Error("save request is missing");
    save.resolve(
      operationResult(
        saveRequest.operationId,
        "save",
        saveRequest.path,
        "saved",
      ),
    );

    await waitFor(() => expect(moveEntry).toHaveBeenCalledOnce());
  });

  test.each([
    ["move", "名前変更・移動", "移動"],
    ["trash", "ごみ箱へ移動", "ごみ箱へ移動する"],
  ] as const)(
    "does not start an attachment while %s is waiting for the server",
    async (kind, menuLabel, submitLabel) => {
      const mutation =
        Promise.withResolvers<ReturnType<typeof operationResult>>();
      const uploadFile = vi.fn(async (request) =>
        operationResult(request.operationId, "upload", "_assets/pending.txt"),
      );
      let mutationRequest:
        | Parameters<BrowserApi["moveEntry"]>[0]
        | Parameters<BrowserApi["trashEntry"]>[0]
        | undefined;
      const moveEntry = vi.fn(
        (request: Parameters<BrowserApi["moveEntry"]>[0]) => {
          mutationRequest = request;
          return mutation.promise;
        },
      );
      const trashEntry = vi.fn(
        (request: Parameters<BrowserApi["trashEntry"]>[0]) => {
          mutationRequest = request;
          return mutation.promise;
        },
      );
      const api = createApi({
        getTree: async () => ({
          entries: [
            ...tree.entries,
            { path: "_assets", type: "directory", hidden: false },
          ],
        }),
        uploadFile,
        moveEntry,
        trashEntry,
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
      await settleEffects();

      fireEvent.click(
        openEntryActions(kind === "move" ? "notes" : "day.md").getByRole(
          "menuitem",
          { name: menuLabel },
        ),
      );
      if (kind === "move") {
        fireEvent.change(
          screen.getByRole("textbox", { name: "移動先のパス" }),
          { target: { value: "archive" } },
        );
      }
      fireEvent.click(screen.getByRole("button", { name: submitLabel }));
      await waitFor(() =>
        expect(kind === "move" ? moveEntry : trashEntry).toHaveBeenCalledOnce(),
      );

      fireEvent.change(screen.getByLabelText("添付ファイルを選択"), {
        target: { files: [new File(["pending"], "pending.txt")] },
      });
      await settleEffects();

      expect(uploadFile).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ファイルを添付できませんでした。",
      );

      const request = mutationRequest;
      if (!request) throw new Error("mutation request is missing");
      mutation.resolve(
        operationResult(
          request.operationId,
          kind,
          kind === "move"
            ? "destinationPath" in request
              ? request.destinationPath
              : ""
            : "path" in request
              ? request.path
              : "",
        ),
      );
    },
  );

  test("adopts canonical save content once without scheduling a follow-up autosave", async () => {
    vi.useFakeTimers();
    const canonical =
      "---\ncreated_at: 2026-08-29T00:00:00.000Z\nupdated_at: 2026-08-29T00:00:00.000Z\n---\n# changed";
    const saveRequests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const api = createApi({
      readFile: async () => ({
        kind: "text",
        content: "# body",
        revision: "revision-1",
        size: 6,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      saveText: async (request) => {
        saveRequests.push(request);
        return operationResult(
          request.operationId,
          "save",
          request.path,
          "revision-2",
          canonical,
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");

    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "# changed" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(view.state.doc.toString()).toBe(canonical);
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(saveRequests).toHaveLength(1);
    expect(document.querySelector(".save-state-current")).toHaveTextContent(
      "同期済み",
    );
  });

  test("loads a file into CodeMirror, autosaves transactions, and retains conflicts", async () => {
    vi.useFakeTimers();
    const saveRequests: Parameters<BrowserApi["saveText"]>[0][] = [];
    let saveCount = 0;
    let noteReadCount = 0;
    const api: BrowserApi = {
      ...createApi(),
      getTree: async () => tree,
      readFile: async (path) => {
        if (path === "notes/day.md") {
          return {
            kind: "text",
            content: "day document",
            revision: "revision-day",
            size: 12,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          };
        }
        noteReadCount += 1;
        return {
          kind: "text",
          content: noteReadCount === 1 ? "# Initial" : "server latest text",
          revision: noteReadCount === 1 ? "revision-1" : "revision-3",
          size: 18,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      getScanStatus: async () => scan,
      startScan: async () => scan,
      saveText: async (request) => {
        saveRequests.push(request);
        saveCount += 1;
        if (saveCount === 2) throw { status: 409 };
        return operationResult(
          request.operationId,
          "save",
          request.path,
          "revision-2",
        );
      },
      createFile: async (request) =>
        operationResult(request.operationId, "create_file", request.path),
      createDirectory: async (request) =>
        operationResult(request.operationId, "create_directory", request.path),
      moveEntry: async (request) =>
        operationResult(request.operationId, "move", request.destinationPath),
      duplicateEntry: async (request) =>
        operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        ),
      trashEntry: async (request) =>
        operationResult(request.operationId, "trash", request.path),
    };
    render(<App api={api} />);
    await settleEffects();

    expect(screen.getByText("スキャン: 3 / 5")).toBeInTheDocument();
    expect(screen.getByText("確認が必要な項目: 1 件")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    expect(view.state.doc.toString()).toBe("# Initial");

    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "# Updated" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(saveRequests[0]).toMatchObject({
      path: "note.md",
      baseRevision: "revision-1",
      content: updatedMarkdown("# Updated"),
    });
    expect(document.querySelector(".save-state-current")).toHaveTextContent(
      "同期済み",
    );

    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "local conflict text",
        },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(screen.getByText("競合")).toBeVisible();
    expect(view.state.doc.toString()).toEqual(
      updatedMarkdown("local conflict text"),
    );
    await settleEffects();
    expect(
      screen.getByRole("region", { name: "ローカル版" }).querySelector("pre")
        ?.textContent,
    ).toEqual(updatedMarkdown("local conflict text"));
    expect(
      screen.getByRole("region", { name: "サーバー版" }).querySelector("pre")
        ?.textContent,
    ).toBe("server latest text");
    fireEvent.click(screen.getByRole("button", { name: "サーバー版を使用" }));
    await settleEffects();
    expect(view.state.doc.toString()).toBe("server latest text");
    expect(document.querySelector(".save-state-current")).toHaveTextContent(
      "同期済み",
    );

    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    expect(screen.getByText("notes/day.md")).toBeVisible();
  });

  test.each(["shortcut", "toolbar", "palette"])(
    "shows the explicit %s save in the closed status summary until the next edit",
    async (entry) => {
      const release = Promise.withResolvers<void>();
      const api = createApi({
        saveText: async (request) => {
          await release.promise;
          return {
            ...operationResult(
              request.operationId,
              "save",
              request.path,
              "revision-1",
            ),
            queued: true,
          };
        },
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      fireEvent(window, new Event("offline"));
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      const view = EditorView.findFromDOM(editor);
      if (!view) throw new Error("CodeMirror EditorView was not created");
      const edit = () =>
        act(() =>
          view.dispatch({
            changes: { from: view.state.doc.length, insert: "!" },
          }),
        );
      edit();
      const summary = screen.getByLabelText(/現在の文書の保存状態/);
      const notice = within(summary).getByRole("status");
      expect(notice).toHaveTextContent(/^未同期$/);
      if (entry === "shortcut")
        fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      else if (entry === "toolbar")
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      else {
        fireEvent.click(
          screen.getByRole("button", { name: "コマンドパレット" }),
        );
        const palette = screen.getByRole("dialog", {
          name: "コマンドパレット",
        });
        fireEvent.change(within(palette).getByRole("combobox"), {
          target: { value: "save file" },
        });
        fireEvent.click(
          within(palette).getByRole("option", { name: /Ctrl\/Cmd\+S/ }),
        );
      }
      await waitFor(() => expect(notice).toHaveTextContent(/^保存中・未同期$/));
      expect(summary.closest("details")).not.toHaveAttribute("open");
      release.resolve();
      await waitFor(() =>
        expect(notice).toHaveTextContent(/^保存済み・未同期$/),
      );
      edit();
      expect(notice).toHaveTextContent(/^未同期$/);
    },
  );

  test("queues recovery drafts and flushes them at every lifecycle boundary", async () => {
    vi.useFakeTimers();
    const api = createApi();
    const enqueueDraft = vi.fn(async () => undefined);
    const flushDrafts = vi.fn(async () => undefined);
    render(
      <App
        api={api}
        sync={{
          draftStatus: "draft_saved",
          enqueueDraft,
          flushDrafts,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "draft value" },
      });
    });

    expect(enqueueDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "note.md",
        baseRevision: "revision-1",
        content: updatedMarkdown("draft value"),
      }),
    );
    expect(document.querySelector(".save-state-current")).toHaveTextContent(
      "保存待ち",
    );

    fireEvent.blur(editor);
    fireEvent.keyDown(window, { key: "s", metaKey: true });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    fireEvent(document, new Event("visibilitychange"));
    fireEvent(window, new Event("pagehide"));
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();

    expect(flushDrafts).toHaveBeenCalledTimes(5);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  test("observes a Move recovery completion after releasing foreground controls", async () => {
    const finished = Promise.withResolvers<{ path: string }>();
    const recover = vi.fn(() => finished.promise);
    render(
      <App
        api={createApi({ recoverOfflineMoves: recover })}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "save_error",
            persistentStorage: true,
            pendingCount: 1,
            conflicts: [],
            pendingMove: {
              operationId: "partial-move",
              actor: "user",
              client: "slate-web",
              sourcePath: "source",
              destinationPath: "moved",
              createdAt: 1,
              status: "conflict",
              mappings: [],
              offline: {
                applied: true,
                autoUpdateLinks: false,
                referenceRevisions: {},
                previewFiles: [],
                entries: [],
              },
            },
          },
        }}
      />,
    );
    await settleEffects();
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "復旧先のフォルダー名（Vault直下）",
      }),
      { target: { value: "recovered" } },
    );
    const button = screen.getByRole("button", {
      name: "復旧コピーを保存して競合を解消",
    });
    fireEvent.click(button);
    await waitFor(() => expect(recover).toHaveBeenCalledOnce());
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
      expect(button).toBeEnabled();
      expect(
        screen.getByText(
          "復元の結果を確認できていません。元の内容は端末に保持しています。同じ復元先で再試行して結果を確認できます。",
        ),
      ).toBeVisible();
    } finally {
      await act(async () => finished.resolve({ path: "recovered" }));
    }
    await waitFor(() =>
      expect(
        screen.getByText(
          "端末の内容をrecoveredへ保存し、移動の保留を解消しました。",
        ),
      ).toBeVisible(),
    );
    expect(
      screen.queryByText(
        "復元の結果を確認できていません。元の内容は端末に保持しています。同じ復元先で再試行して結果を確認できます。",
      ),
    ).not.toBeInTheDocument();
  });

  test.each([false, true])(
    "stops editing during foreground restoration and observes a later completion (%s)",
    async (late) => {
      const content = "---\ntitle: Kept\n---\n# Note";
      let complete!: (value: {
        path: string;
        content: string;
        revision: string;
      }) => void;
      const restoreDeletedConflict = vi.fn(
        () =>
          new Promise<{ path: string; content: string; revision: string }>(
            (resolve) => {
              complete = resolve;
            },
          ),
      );
      render(
        <App
          api={createApi({
            readFile: async () => ({
              kind: "text",
              content,
              revision: "old",
              size: content.length,
              encoding: "utf-8",
              bom: false,
              newline: "lf",
            }),
          })}
          sync={{
            enqueueDraft: async () => undefined,
            flushDrafts: async () => undefined,
            restoreDeletedConflict,
            state: {
              status: "conflict",
              persistentStorage: true,
              pendingCount: 0,
              conflicts: [
                {
                  operationId: "deleted-edit",
                  path: "note.md",
                  baseRevision: "old",
                  localValue: content,
                  serverValue: "",
                  serverRevision: "",
                  serverDeleted: true,
                  createdAt: 1,
                },
              ],
            },
          }}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      fireEvent.click(screen.getByRole("tab", { name: "属性" }));
      const property = within(
        screen.getByRole("region", { name: "属性 title" }),
      ).getByRole("textbox", { name: "値" });
      expect(property).not.toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "編集内容を復元" }));
      await waitFor(() =>
        expect(restoreDeletedConflict).toHaveBeenCalledWith(
          "deleted-edit",
          "note.md",
          content,
        ),
      );
      expect(property).toBeDisabled();
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveAttribute("contenteditable", "false");
      try {
        if (late) {
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 600));
          });
          expect(
            screen.getByRole("textbox", { name: "本文エディター" }),
          ).toHaveAttribute("contenteditable", "true");
          expect(
            screen.getByText(
              "復元の結果を確認できていません。元の内容は端末に保持しています。同じ復元先で再試行して結果を確認できます。",
            ),
          ).toBeVisible();
        }
      } finally {
        await act(async () => {
          complete({ path: "note.md", content, revision: "restored" });
        });
      }
      await waitFor(() =>
        expect(
          within(screen.getByRole("region", { name: "属性 title" })).getByRole(
            "textbox",
            { name: "値" },
          ),
        ).not.toBeDisabled(),
      );
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveAttribute("contenteditable", "true");
      expect(
        screen.queryByText(
          "復元の結果を確認できていません。元の内容は端末に保持しています。同じ復元先で再試行して結果を確認できます。",
        ),
      ).not.toBeInTheDocument();
    },
  );

  test.each([false, true])(
    "resolves a restored sync conflict only through an explicit choice (selection changed: %s)",
    async (selectionChanged) => {
      const latestLocal = "latest local input after the conflicting save";
      const saveText = vi.fn(createApi().saveText);
      const conflict = {
        operationId: "restored-conflict",
        path: "note.md",
        baseRevision: "revision-1",
        localValue: "literal restored local",
        serverValue: "literal restored server",
        serverRevision: "revision-2",
        createdAt: 1,
      };
      const resolveConflict = vi.fn(async () => ({
        value: conflict.serverValue,
        revision: conflict.serverRevision,
      }));
      if (selectionChanged)
        resolveConflict.mockRejectedValueOnce(
          new Error("conflict_selection_changed"),
        );
      render(
        <App
          api={createApi({
            saveText,
            readEditingFile: async () => ({
              kind: "text",
              content: latestLocal,
              baselineValue: latestLocal,
              queuedOperationId: "later-save",
              revision: "local-create:restored-conflict:note.md",
              size: latestLocal.length,
              encoding: "utf-8",
              bom: false,
              newline: "lf",
            }),
            readFile: async () => ({
              kind: "text",
              content: latestLocal,
              baselineValue: latestLocal,
              queuedOperationId: "later-save",
              revision: "local-create:restored-conflict:note.md",
              size: latestLocal.length,
              encoding: "utf-8",
              bom: false,
              newline: "lf",
            }),
          })}
          sync={{
            draftStatus: null,
            enqueueDraft: async () => undefined,
            flushDrafts: async () => undefined,
            resolveConflict,
            state: {
              status: "conflict",
              persistentStorage: true,
              pendingCount: 0,
              conflicts: [
                {
                  ...conflict,
                  operationId: "older-conflict",
                  localValue: "older local",
                  createdAt: 0,
                },
                conflict,
              ],
            },
          }}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();

      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveTextContent(latestLocal);
      expect(
        screen.getByRole("region", { name: "ローカル版" }).querySelector("pre")
          ?.textContent,
      ).toBe(latestLocal);
      expect(document.querySelector(".save-state-notice")).toHaveTextContent(
        "競合",
      );
      expect(resolveConflict).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "サーバー版を使用" }));
      await settleEffects();

      if (selectionChanged) {
        expect(
          screen.getByText(
            "解決する内容が変わりました。最新の内容を確認して、もう一度選択してください。",
          ),
        ).toBeVisible();
        fireEvent.click(
          screen.getByRole("button", { name: "サーバー版を使用" }),
        );
        await settleEffects();
      }
      expect(resolveConflict).toHaveBeenCalledWith(
        conflict.operationId,
        "server",
        latestLocal,
      );
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveTextContent(conflict.serverValue);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 700));
      });
      expect(saveText).not.toHaveBeenCalled();
    },
  );

  test("shows current conflict text before large-file editing confirmation", async () => {
    render(
      <App
        api={createApi({
          readFile: async () => ({
            kind: "text",
            content: "latest retained text",
            revision: "local-create:conflict:note.md",
            size: 11 * 1024 * 1024,
            warning: "large_file",
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
        sync={{
          draftStatus: null,
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "conflict",
            persistentStorage: true,
            pendingCount: 1,
            conflicts: [
              {
                operationId: "conflict",
                path: "note.md",
                baseRevision: "base",
                localValue: "earlier text",
                serverValue: "server text",
                serverRevision: "server",
                createdAt: 1,
              },
            ],
          },
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    expect(
      screen.getByRole("region", { name: "ローカル版" }).querySelector("pre")
        ?.textContent,
    ).toBe("latest retained text");
  });

  test("keeps a conflicting edit made during server selection on its original revision", async () => {
    const databaseName = "app-conflict-selection";
    const database = await openSlateDatabase(databaseName);
    const initialConflict = {
      operationId: "selected-conflict",
      path: "note.md",
      baseRevision: "revision-1",
      localValue: "local baseline",
      serverValue: "server replacement",
      serverRevision: "revision-2",
      createdAt: 1,
    };
    await database.put("conflicts", initialConflict);
    await database.put("drafts", {
      path: "note.md",
      revision: 1,
      baseRevision: "revision-1",
      content: initialConflict.localValue,
      updatedAt: 2,
    });
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      entryType: "file",
      revision: "revision-1",
      size: 14,
      onlineOnly: false,
      synced: false,
      lastAccessed: 1,
      textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
    });
    database.close();
    const files = new Map<string, Uint8Array>([
      ["note.md", new TextEncoder().encode(initialConflict.localValue)],
    ]);
    const selecting = Promise.withResolvers<void>();
    const releaseSelection = Promise.withResolvers<void>();
    let holdSelection = true;
    vi.spyOn(localVaultStorage, "createLocalVault").mockResolvedValue({
      read: async (path: string) => files.get(path),
      write: async (path: string, bytes: Uint8Array) => {
        if (
          holdSelection &&
          path === "note.md" &&
          new TextDecoder().decode(bytes) === initialConflict.serverValue
        ) {
          holdSelection = false;
          selecting.resolve();
          await releaseSelection.promise;
        }
        files.set(path, bytes);
      },
      list: async () => [...files.keys()],
      remove: async (path: string) => {
        files.delete(path);
      },
      close: async () => {},
    } as Awaited<ReturnType<typeof localVaultStorage.createLocalVault>>);
    let serverContent = initialConflict.serverValue;
    let serverRevision = initialConflict.serverRevision;
    let online = false;
    const saveText = vi.fn<BrowserApi["saveText"]>(async (request) => {
      if (request.baseRevision !== serverRevision)
        throw new ApiError(409, "revision_conflict");
      serverContent = request.content;
      serverRevision = "revision-3";
      return operationResult(
        request.operationId,
        "save",
        request.path,
        serverRevision,
        serverContent,
      );
    });
    const api = createApi({
      getTree: async () => ({
        entries: [{ path: "note.md", type: "file", hidden: false, size: 14 }],
      }),
      readFile: async () => {
        if (!online) throw new NetworkError(new TypeError("offline"));
        return {
          kind: "text",
          content: serverContent,
          revision: serverRevision,
          size: serverContent.length,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText,
    });
    function SyncedApp() {
      const sync = useSyncServices();
      return sync ? <App api={sync.api} sync={sync} /> : null;
    }
    const rendered = render(
      <SyncProvider
        api={api}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <SyncedApp />
      </SyncProvider>,
    );
    try {
      fireEvent.click(await screen.findByRole("treeitem", { name: "note.md" }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      online = true;
      fireEvent.click(screen.getByRole("button", { name: "サーバー版を使用" }));
      await selecting.promise;
      const view = EditorView.findFromDOM(editor);
      act(() =>
        view?.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: "local further",
          },
        }),
      );
      await act(async () => {
        releaseSelection.resolve();
        await releaseSelection.promise;
      });
      await waitFor(() => expect(saveText).toHaveBeenCalled(), {
        timeout: 2000,
      });
      expect(saveText.mock.calls[0]?.[0]).toMatchObject({
        baseRevision: "revision-1",
        content: updatedMarkdown("local further"),
      });
      expect(serverContent).toBe(initialConflict.serverValue);
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveTextContent("local further");
      await waitFor(() =>
        expect(
          screen.getByRole("region", { name: "ローカル版" }),
        ).toHaveTextContent("local further"),
      );
      fireEvent.click(screen.getByRole("button", { name: "ローカル版を保持" }));
      await waitFor(() =>
        expect(serverContent).toEqual(updatedMarkdown("local further")),
      );
      expect(saveText.mock.calls.at(-1)?.[0]).toMatchObject({
        baseRevision: "revision-2",
        content: updatedMarkdown("local further"),
      });
      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "ローカル版" })).toBeNull(),
      );
    } finally {
      releaseSelection.resolve();
      rendered.unmount();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("retains the latest edit when a coalesced save fails", async () => {
    vi.useFakeTimers();
    const requests: Parameters<BrowserApi["saveText"]>[0][] = [];
    let finishFirst:
      | ((result: ReturnType<typeof operationResult>) => void)
      | undefined;
    const api: BrowserApi = {
      ...createApi(),
      getTree: async () => tree,
      readFile: async () => ({
        kind: "text",
        content: "initial",
        revision: "revision-1",
        size: 7,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      getScanStatus: async () => ({ ...scan, status: "complete" }),
      startScan: async () => ({ ...scan, status: "complete" }),
      saveText: (request) => {
        requests.push(request);
        if (requests.length === 1) {
          return new Promise((resolve) => {
            finishFirst = resolve;
          });
        }
        return Promise.reject(new Error("save two failed"));
      },
      createFile: async (request) =>
        operationResult(request.operationId, "create_file", request.path),
      createDirectory: async (request) =>
        operationResult(request.operationId, "create_directory", request.path),
      moveEntry: async (request) =>
        operationResult(request.operationId, "move", request.destinationPath),
      duplicateEntry: async (request) =>
        operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        ),
      trashEntry: async (request) =>
        operationResult(request.operationId, "trash", request.path),
    };
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");

    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "first edit" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "second edit" },
      });
    });

    await act(async () => {
      finishFirst?.(
        operationResult(
          requests[0]?.operationId ?? "first",
          "save",
          "note.md",
          "revision-2",
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      requests.map(({ content, baseRevision }) => ({ content, baseRevision })),
    ).toEqual([
      { content: updatedMarkdown("first edit"), baseRevision: "revision-1" },
      { content: updatedMarkdown("second edit"), baseRevision: "revision-2" },
    ]);
    expect(view.state.doc.toString()).toEqual(updatedMarkdown("second edit"));
    expect(screen.getByText("保存エラー")).toBeVisible();
  });

  test.each([
    ["number", 123],
    ["object", { value: "revision-2" }],
  ] as const)(
    "rejects a runtime %s revision returned to normal autosave",
    async (_kind, malformedRevision) => {
      vi.useFakeTimers();
      const api = createApi({
        saveText: async (request) =>
          ({
            ...operationResult(
              request.operationId,
              "save",
              request.path,
              "placeholder",
            ),
            revision: malformedRevision,
          }) as unknown as Awaited<ReturnType<BrowserApi["saveText"]>>,
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      const view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("CodeMirror EditorView was not created");
      act(() => {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: "runtime malformed revision",
          },
        });
      });

      await act(async () => vi.advanceTimersByTime(500));

      expect(screen.getByText("保存エラー")).toBeVisible();
      expect(view.state.doc.toString()).toEqual(
        updatedMarkdown("runtime malformed revision"),
      );
    },
  );

  test("blocks Trash during conflict and explicitly overwrites from the latest revision", async () => {
    vi.useFakeTimers();
    const canonical =
      "---\ncreated_at: 2026-08-29T00:00:00.000Z\nupdated_at: 2026-08-29T01:00:00.000Z\n---\nlocal retained";
    const saves: Parameters<BrowserApi["saveText"]>[0][] = [];
    const trashes: Parameters<BrowserApi["trashEntry"]>[0][] = [];
    let reads = 0;
    const api = createApi({
      readFile: async () => {
        reads += 1;
        return {
          kind: "text",
          content: reads === 1 ? "initial" : "server latest",
          revision: reads === 1 ? "revision-1" : "revision-2",
          size: 13,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText: async (request) => {
        saves.push(request);
        if (saves.length === 1) throw { status: 409 };
        return operationResult(
          request.operationId,
          "save",
          request.path,
          "revision-3",
          canonical,
        );
      },
      trashEntry: async (request) => {
        trashes.push(request);
        return operationResult(request.operationId, "trash", request.path);
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "local retained",
        },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));
    await settleEffects();

    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", {
        name: "ごみ箱へ移動",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));
    await settleEffects();
    expect(trashes).toHaveLength(0);
    expect(screen.getByText("note.md", { selector: "strong" })).toBeVisible();
    expect(
      screen.getByText(
        "未解決の編集があるため、ごみ箱への移動を中止しました。",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));

    fireEvent.click(screen.getByRole("button", { name: "ローカル版を保持" }));
    await settleEffects();

    expect(
      saves.map(({ baseRevision, content }) => ({ baseRevision, content })),
    ).toEqual([
      {
        baseRevision: "revision-1",
        content: updatedMarkdown("local retained"),
      },
      {
        baseRevision: "revision-2",
        content: updatedMarkdown("local retained"),
      },
    ]);
    expect(view.state.doc.toString()).toBe(canonical);
    expect(document.querySelector(".save-state-current")).toHaveTextContent(
      "同期済み",
    );
  });

  test.each([
    ["number", 123],
    ["object", { value: "revision-3" }],
  ] as const)(
    "rejects a runtime %s revision returned by conflict overwrite",
    async (_kind, malformedRevision) => {
      vi.useFakeTimers();
      let saves = 0;
      let reads = 0;
      const api = createApi({
        readFile: async () => {
          reads += 1;
          return {
            kind: "text",
            content: reads === 1 ? "initial" : "server latest",
            revision: reads === 1 ? "revision-1" : "revision-2",
            size: 13,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          };
        },
        saveText: async (request) => {
          saves += 1;
          if (saves === 1) throw { status: 409 };
          return {
            ...operationResult(
              request.operationId,
              "save",
              request.path,
              "placeholder",
            ),
            revision: malformedRevision,
          } as unknown as Awaited<ReturnType<BrowserApi["saveText"]>>;
        },
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      const view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("CodeMirror EditorView was not created");
      act(() => {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: "local conflict retained",
          },
        });
      });
      await act(async () => vi.advanceTimersByTime(500));
      await settleEffects();

      fireEvent.click(screen.getByRole("button", { name: "ローカル版を保持" }));
      await settleEffects();

      expect(screen.getByRole("alert")).toHaveTextContent(
        "ローカル版を保存できませんでした。",
      );
      expect(screen.getByText("競合")).toBeVisible();
      expect(view.state.doc.toString()).toEqual(
        updatedMarkdown("local conflict retained"),
      );
    },
  );

  test("retains edits made while a conflict overwrite is in flight", async () => {
    vi.useFakeTimers();
    const saves: Parameters<BrowserApi["saveText"]>[0][] = [];
    let reads = 0;
    let finishOverwrite:
      | ((result: ReturnType<typeof operationResult>) => void)
      | undefined;
    const api = createApi({
      readFile: async () => {
        reads += 1;
        return {
          kind: "text",
          content: reads === 1 ? "initial" : "server latest",
          revision: reads === 1 ? "revision-1" : "revision-2",
          size: 13,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText: (request) => {
        saves.push(request);
        if (saves.length === 1) return Promise.reject({ status: 409 });
        if (saves.length === 2) {
          return new Promise((resolve) => {
            finishOverwrite = resolve;
          });
        }
        return Promise.reject(new Error("follow-up save failed"));
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "first local" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "ローカル版を保持" }));
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "latest local",
        },
      });
    });

    await act(async () => {
      finishOverwrite?.(
        operationResult("overwrite", "save", "note.md", "revision-3"),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(
      saves.map(({ baseRevision, content }) => ({ baseRevision, content })),
    ).toEqual([
      { baseRevision: "revision-1", content: updatedMarkdown("first local") },
      { baseRevision: "revision-2", content: updatedMarkdown("first local") },
      { baseRevision: "revision-3", content: updatedMarkdown("latest local") },
    ]);
    expect(view.state.doc.toString()).toEqual(updatedMarkdown("latest local"));
    expect(screen.getByText("保存エラー")).toBeVisible();
  });

  test("retries loading the server version before explicitly resolving a conflict", async () => {
    vi.useFakeTimers();
    let noteReads = 0;
    const api = createApi({
      readFile: async (path) => {
        if (path === "notes/day.md") {
          return {
            kind: "text",
            content: "next document",
            revision: "revision-day",
            size: 13,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          };
        }
        noteReads += 1;
        if (noteReads === 2) throw new Error("temporary read failure");
        return {
          kind: "text",
          content: noteReads === 1 ? "initial" : "recovered server text",
          revision: noteReads === 1 ? "revision-1" : "revision-2",
          size: 21,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText: async () => {
        throw { status: 409 };
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "local text" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));
    await settleEffects();

    expect(screen.getByRole("alert")).toHaveTextContent(
      "サーバーの最新版を取得できませんでした。",
    );
    fireEvent.click(screen.getByRole("button", { name: "サーバー版を再取得" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "サーバー版を使用" }));
    await settleEffects();

    expect(view.state.doc.toString()).toBe("recovered server text");
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    expect(screen.getByText("notes/day.md")).toBeVisible();
  });

  test("isolates CodeMirror history between canonical document paths", async () => {
    vi.useFakeTimers();
    const requests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const api: BrowserApi = {
      ...createApi(),
      getTree: async () => tree,
      readFile: async (path) => ({
        kind: "text",
        content: path === "note.md" ? "document A" : "document B",
        revision: path === "note.md" ? "revision-a" : "revision-b",
        size: 10,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      getScanStatus: async () => ({ ...scan, status: "complete" }),
      startScan: async () => ({ ...scan, status: "complete" }),
      saveText: async (request) => {
        requests.push(request);
        return operationResult(
          request.operationId,
          "save",
          request.path,
          `${request.baseRevision}-saved`,
        );
      },
      createFile: async (request) =>
        operationResult(request.operationId, "create_file", request.path),
      createDirectory: async (request) =>
        operationResult(request.operationId, "create_directory", request.path),
      moveEntry: async (request) =>
        operationResult(request.operationId, "move", request.destinationPath),
      duplicateEntry: async (request) =>
        operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        ),
      trashEntry: async (request) =>
        operationResult(request.operationId, "trash", request.path),
    };
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editorA = screen.getByRole("textbox", { name: "本文エディター" });
    const viewA = EditorView.findFromDOM(editorA);
    if (!viewA) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      viewA.dispatch({
        changes: { from: 0, to: viewA.state.doc.length, insert: "edited A" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const editorB = screen.getByRole("textbox", { name: "本文エディター" });
    const viewB = EditorView.findFromDOM(editorB);
    if (!viewB) throw new Error("CodeMirror EditorView was not created");
    expect(viewB.state.doc.toString()).toBe("document B");

    act(() => {
      undo(viewB);
    });

    expect(viewB.state.doc.toString()).toBe("document B");
    expect(
      requests.some(
        ({ path, content }) =>
          path === "notes/day.md" && content === "edited A",
      ),
    ).toBe(false);
  });

  test("loads the latest selection when an earlier read is slower", async () => {
    let finishFirstRead:
      | ((file: Awaited<ReturnType<BrowserApi["readFile"]>>) => void)
      | undefined;
    const api: BrowserApi = {
      ...createApi(),
      getTree: async () => tree,
      readFile: (path) => {
        if (path === "note.md") {
          return new Promise((resolve) => {
            finishFirstRead = resolve;
          });
        }
        return Promise.resolve({
          kind: "text",
          content: "latest selection",
          revision: "revision-b",
          size: 16,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        });
      },
      getScanStatus: async () => ({ ...scan, status: "complete" }),
      startScan: async () => ({ ...scan, status: "complete" }),
      saveText: async (request) =>
        operationResult(request.operationId, "save", request.path, "saved"),
      createFile: async (request) =>
        operationResult(request.operationId, "create_file", request.path),
      createDirectory: async (request) =>
        operationResult(request.operationId, "create_directory", request.path),
      moveEntry: async (request) =>
        operationResult(request.operationId, "move", request.destinationPath),
      duplicateEntry: async (request) =>
        operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        ),
      trashEntry: async (request) =>
        operationResult(request.operationId, "trash", request.path),
    };
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    expect(screen.getByText("notes/day.md")).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveTextContent("latest selection");

    await act(async () => {
      finishFirstRead?.({
        kind: "text",
        content: "stale selection",
        revision: "revision-a",
        size: 15,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      });
      await Promise.resolve();
    });

    expect(screen.getByText("notes/day.md")).toBeVisible();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    expect(view?.state.doc.toString()).toBe("latest selection");
  });

  test("cancels an older read when the current file is selected again", async () => {
    let finishDayRead:
      | ((file: Awaited<ReturnType<BrowserApi["readFile"]>>) => void)
      | undefined;
    const api = createApi({
      readFile: (path) => {
        if (path === "notes/day.md") {
          return new Promise((resolve) => {
            finishDayRead = resolve;
          });
        }
        return Promise.resolve({
          kind: "text",
          content: "current document",
          revision: "revision-current",
          size: 16,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        });
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await act(async () => {
      finishDayRead?.({
        kind: "text",
        content: "stale document",
        revision: "revision-day",
        size: 14,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      });
      await Promise.resolve();
    });

    expect(screen.getByText("note.md", { selector: "strong" })).toBeVisible();
    expect(
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      )?.state.doc.toString(),
    ).toBe("current document");
  });

  test("wires labeled entry operations and requires confirmation for Trash", async () => {
    const mutations: Array<{ kind: string; request: { operationId: string } }> =
      [];
    const api: BrowserApi = {
      ...createApi(),
      getTree: async () => tree,
      readFile: async () => ({
        kind: "text",
        content: "text",
        revision: "revision-1",
        size: 4,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      getScanStatus: async () => ({ ...scan, status: "complete" }),
      startScan: async () => ({ ...scan, status: "complete" }),
      saveText: async (request) =>
        operationResult(request.operationId, "save", request.path, "saved"),
      createFile: async (request) => {
        mutations.push({ kind: "create_file", request });
        return operationResult(
          request.operationId,
          "create_file",
          request.path,
        );
      },
      createDirectory: async (request) => {
        mutations.push({ kind: "create_directory", request });
        return operationResult(
          request.operationId,
          "create_directory",
          request.path,
        );
      },
      moveEntry: async (request) => {
        mutations.push({ kind: "move", request });
        return operationResult(
          request.operationId,
          "move",
          request.destinationPath,
        );
      },
      duplicateEntry: async (request) => {
        mutations.push({ kind: "duplicate", request });
        return operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        );
      },
      trashEntry: async (request) => {
        mutations.push({ kind: "trash", request });
        return operationResult(request.operationId, "trash", request.path);
      },
    };
    render(<App api={api} />);
    await settleEffects();

    const notesActions = openEntryActions("notes");
    const createFileTrigger = notesActions.getByRole("menuitem", {
      name: "ファイルを作成",
    });
    createFileTrigger.focus();
    fireEvent.click(createFileTrigger);
    const createDialog = screen.getByRole("dialog", {
      name: "ファイルを作成",
    });
    expect(createDialog.tagName).toBe("DIALOG");
    expect(createDialog).toHaveAttribute("open");
    expect(
      screen.getByRole("textbox", { name: "新しいファイルのパス" }),
    ).toHaveFocus();
    fireEvent.keyDown(createDialog, { key: "Escape" });
    await settleEffects();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("treeitem", { name: "notes" })).toHaveFocus();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ファイルを作成",
      }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "新しいファイルのパス" }),
      {
        target: { value: "notes/new.md" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await settleEffects();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "フォルダーを作成",
      }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "新しいフォルダーのパス" }),
      { target: { value: "notes/archive" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await settleEffects();

    const noteActions = () => openEntryActions("note.md");
    fireEvent.click(
      noteActions().getByRole("menuitem", { name: "名前変更・移動" }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "renamed.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await settleEffects();

    fireEvent.click(noteActions().getByRole("menuitem", { name: "複製" }));
    fireEvent.change(screen.getByRole("textbox", { name: "複製先のパス" }), {
      target: { value: "copy.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "複製" }));
    await settleEffects();

    fireEvent.click(
      noteActions().getByRole("menuitem", { name: "ごみ箱へ移動" }),
    );
    expect(
      screen.getByRole("dialog", { name: "ごみ箱への移動を確認" }),
    ).toBeVisible();
    expect(mutations.map(({ kind }) => kind)).not.toContain("trash");
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));
    await settleEffects();

    expect(mutations.map(({ kind }) => kind)).toEqual([
      "create_file",
      "create_directory",
      "move",
      "duplicate",
      "trash",
    ]);
    expect(
      new Set(mutations.map(({ request }) => request.operationId)).size,
    ).toBe(5);
  });

  test.each([
    ["notes/test", "notes/test.md", "notes/test-2.md", "notes/test-3.md"],
    ["test.html", "TEST.html", "test-2.html", "test-3.html"],
  ])(
    "numbers a new file collision for %s and opens the created path",
    async (requested, existing, numbered, expected) => {
      localStorage.setItem(
        "slate.workspace-layout.v1",
        JSON.stringify({
          ...DEFAULT_LAYOUT_STATE,
          markdownViewMode: "safe",
          htmlViewMode: "safe",
        }),
      );
      const occupied = {
        entries: [
          ...tree.entries,
          { path: existing, type: "file" as const, hidden: false, size: 5 },
          { path: numbered, type: "file" as const, hidden: false, size: 5 },
        ],
      };
      const getTree = vi
        .fn()
        .mockResolvedValue(occupied)
        .mockResolvedValueOnce(tree);
      const createFile = vi.fn(
        async (request: Parameters<BrowserApi["createFile"]>[0]) =>
          operationResult(request.operationId, "create_file", request.path),
      );
      const readFile = vi.fn(createApi().readFile);
      const undoOperation = vi.fn(
        async (request: Parameters<BrowserApi["undoOperation"]>[0]) => ({
          ...operationResult(request.operationId, "undo", expected),
          undoneOperationId: request.targetOperationId,
        }),
      );
      render(
        <App
          api={createApi({ getTree, createFile, readFile, undoOperation })}
        />,
      );
      await settleEffects();
      fireEvent.click(
        openEntryActions("notes").getByRole("menuitem", {
          name: "ファイルを作成",
        }),
      );
      fireEvent.change(
        screen.getByRole("textbox", { name: "新しいファイルのパス" }),
        {
          target: { value: requested },
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "作成" }));

      await waitFor(() => expect(createFile).toHaveBeenCalledOnce());
      const authoredAt = createFile.mock.calls[0]?.[0].authoredAt;
      expect(createFile).toHaveBeenCalledWith(
        expect.objectContaining({
          path: expected,
          content: expected.endsWith(".md")
            ? `---\ncreated_at: ${authoredAt}\nupdated_at: ${authoredAt}\n---\n`
            : "",
        }),
      );
      await waitFor(() =>
        expect(readFile.mock.calls.map(([path]) => path)).toContain(expected),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(
        screen.getByRole("tab", { name: expected.split("/").at(-1) }),
      ).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("button", { name: "編集" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toBeVisible();
      expect(
        JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "{}"),
      ).toMatchObject({ markdownViewMode: "safe", htmlViewMode: "safe" });
      fireEvent.click(
        screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
      );
      await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
      expect(undoOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          targetOperationId: createFile.mock.calls[0]?.[0].operationId,
        }),
        expect.any(Array),
      );
    },
  );

  test.each(["confirmed", "superseded", "conflict", "server error"] as const)(
    "offers Undo only for a confirmed, current locally opened note: %s",
    async (outcome) => {
      const databaseName = `late-note-${outcome}`;
      const createAnother = outcome === "superseded";
      const files = new Map<string, string>();
      const replies = new Map([
        ["first.md", Promise.withResolvers<void>()],
        ["second.md", Promise.withResolvers<void>()],
      ]);
      const createFile = vi.fn<BrowserApi["createFile"]>(async (request) => {
        await replies.get(request.path)?.promise;
        if (outcome === "conflict") {
          files.set(request.path, "created elsewhere");
          throw new ApiError(409, "destination_exists");
        }
        if (outcome === "server error") throw new ApiError(503, "unavailable");
        const content = request.content ?? "";
        files.set(request.path, content);
        return operationResult(
          request.operationId,
          "create_file",
          request.path,
          "saved",
          content,
        );
      });
      const undoOperation = vi.fn<BrowserApi["undoOperation"]>(
        async (request) => {
          const path = createFile.mock.calls.find(
            ([create]) => create.operationId === request.targetOperationId,
          )?.[0].path;
          if (!path) throw new Error("unknown creation");
          files.delete(path);
          return {
            ...operationResult(request.operationId, "undo", path),
            undoneOperationId: request.targetOperationId,
          };
        },
      );
      const api = createApi({
        getTree: async () => ({
          entries: Array.from(files, ([path, content]) => ({
            path,
            type: "file",
            hidden: false,
            size: content.length,
          })),
        }),
        readFile: async (path) => ({
          kind: "text",
          content: files.get(path) ?? "",
          size: files.get(path)?.length ?? 0,
          revision: "saved",
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        }),
        createFile,
        undoOperation,
      });
      let localApi: BrowserApi;
      function SyncedApp() {
        const sync = useSyncServices();
        if (!sync) return null;
        localApi = sync.api;
        return <App api={sync.api} sync={sync} />;
      }
      const view = render(
        <SyncProvider
          api={api}
          openDatabase={() => openSlateDatabase(databaseName)}
        >
          <SyncedApp />
        </SyncProvider>,
      );
      const undo = { name: "ファイル操作を元に戻す" };
      async function createNote(name: string) {
        fireEvent.click(
          (
            await screen.findAllByRole("button", { name: "新しいノートを作成" })
          )[0],
        );
        fireEvent.change(
          screen.getByRole("textbox", { name: "新しいファイルのパス" }),
          { target: { value: name } },
        );
        const create = vi.spyOn(localApi, "createFile");
        fireEvent.click(screen.getByRole("button", { name: "作成" }));
        await waitFor(() =>
          expect(create).toHaveBeenCalledWith(
            expect.objectContaining({ path: name }),
          ),
        );
        await act(async () => {
          await create.mock.results.at(-1)?.value;
        });
        expect(await screen.findByRole("tab", { name })).toHaveAttribute(
          "aria-selected",
          "true",
        );
        expect(
          screen.getByText(
            `「${name}」をこの端末に作成しました。サーバーへの同期を待っています。`,
          ),
        ).toBeInTheDocument();
        expect(screen.queryByRole("button", undo)).toBeNull();
      }
      try {
        await createNote("first.md");
        if (createAnother) await createNote("second.md");
        replies.get("first.md")?.resolve();
        if (outcome === "server error" || outcome === "conflict") {
          await waitFor(() =>
            expect(
              screen.queryByText(/「first.md」をこの端末に作成しました/),
            ).toBeNull(),
          );
          expect(screen.queryByRole("button", undo)).toBeNull();
          return;
        }
        if (createAnother) {
          await waitFor(() => expect(createFile).toHaveBeenCalledTimes(2));
          expect(
            screen.queryByText(/「first.md」をこの端末に作成しました/),
          ).toBeNull();
          expect(screen.queryByRole("button", undo)).toBeNull();
          replies.get("second.md")?.resolve();
        }
        fireEvent.click(await screen.findByRole("button", undo));
        await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
        expect(undoOperation.mock.calls[0][0].targetOperationId).toBe(
          createFile.mock.calls.at(-1)?.[0].operationId,
        );
        expect([...files.keys()]).toEqual(createAnother ? ["first.md"] : []);
      } finally {
        for (const reply of replies.values()) reply.resolve();
        view.unmount();
        await deleteSlateDatabase(databaseName);
      }
    },
  );

  test("creates an offline note with immediately visible device timestamps after loading an empty Vault", async () => {
    localStorage.setItem(
      "slate.workspace-layout.v1",
      JSON.stringify({ ...DEFAULT_LAYOUT_STATE, markdownViewMode: "safe" }),
    );
    const getTree = vi
      .fn()
      .mockResolvedValueOnce({ entries: [] })
      .mockRejectedValueOnce(new Error("offline_tree_unavailable"))
      .mockResolvedValue({
        entries: [{ path: "test.md", type: "file", hidden: false, size: 0 }],
      });
    let createdContent = "";
    const createFile = vi.fn(
      async (request: Parameters<BrowserApi["createFile"]>[0]) => {
        createdContent = request.content ?? "";
        return {
          ...operationResult(request.operationId, "create_file", request.path),
          queued: true,
        };
      },
    );
    render(
      <App
        api={createApi({
          getTree,
          createFile,
          readFile: async () => ({
            kind: "text",
            content: createdContent,
            revision: "local-create:new",
            size: createdContent.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(
      screen.getAllByRole("button", { name: "新しいノートを作成" })[0],
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "新しいファイルのパス" }),
      { target: { value: "test" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await waitFor(() =>
      expect(createFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: "test.md" }),
      ),
    );
    expect(await screen.findByRole("tab", { name: "test.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("button", { name: "編集" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    const authoredAt = createFile.mock.calls[0]?.[0].authoredAt;
    expect(authoredAt).toMatch(/[+-]\d{2}:\d{2}$/);
    expect(createdContent).toBe(
      `---\ncreated_at: ${authoredAt}\nupdated_at: ${authoredAt}\n---\n`,
    );
    expect(
      screen.getByLabelText("管理日時").querySelectorAll("time"),
    ).toHaveLength(2);
    for (const time of screen
      .getByLabelText("管理日時")
      .querySelectorAll("time")) {
      expect(time).toHaveAttribute("datetime", authoredAt);
    }
  });

  test.each([false, true])(
    "inserts editing timestamps before saving while keeping creation time, selection, undo and durable drafts (replace entire source: %s)",
    async (replaceAll) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-22T03:04:05.678Z"));
      vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(420);
      const createdAt = "2025-01-02T10:20:30.000+09:00";
      const initial = `---\ncreated_at: ${createdAt}\nupdated_at: 2025-01-03T10:20:30.000+09:00\n---\nBody`;
      const enqueueDraft = vi.fn(async () => undefined);
      const saveText = vi.fn<BrowserApi["saveText"]>(
        () => new Promise(() => {}),
      );
      render(
        <App
          api={createApi({
            saveText,
            readFile: async () => ({
              kind: "text",
              content: initial,
              revision: "revision-1",
              size: initial.length,
              encoding: "utf-8",
              bom: false,
              newline: "lf",
            }),
          })}
          sync={{ enqueueDraft, flushDrafts: async () => undefined }}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      const view = EditorView.findFromDOM(editor);
      if (!view) throw new Error("missing editor");
      act(() =>
        view.dispatch({
          changes: {
            from: replaceAll ? 0 : initial.length,
            to: initial.length,
            insert: replaceAll ? "Body edited" : " edited",
          },
          selection: { anchor: replaceAll ? 11 : initial.length + 7 },
          userEvent: "input.type",
        }),
      );
      const expected = `---\ncreated_at: ${createdAt}\nupdated_at: 2026-10-21T20:04:05.678-07:00\n---\nBody edited`;
      expect(view.state.doc.toString()).toBe(expected);
      expect(view.state.selection.main.head).toBe(expected.length);
      expect(
        screen.getByLabelText("管理日時").querySelectorAll("time")[1],
      ).toHaveAttribute("datetime", "2026-10-21T20:04:05.678-07:00");
      expect(enqueueDraft).toHaveBeenLastCalledWith(
        expect.objectContaining({
          content: expected,
          authoredAt: "2026-10-21T20:04:05.678-07:00",
        }),
      );
      expect(saveText).not.toHaveBeenCalled();
      act(() => expect(undo(view)).toBe(true));
      expect(view.state.doc.toString()).toContain("---\nBody");
      expect(view.state.doc.toString()).not.toContain("Body edited");
      expect(view.state.doc.toString()).toContain(`created_at: ${createdAt}`);
      act(() => expect(redo(view)).toBe(true));
      expect(view.state.doc.toString()).toBe(expected);
    },
  );

  test.each([1, 3, 4])(
    "saves and reloads an incomplete opening delimiter (%s removed characters)",
    async (removed) => {
      const header =
        "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\nupdated_at: 2025-01-01T00:00:00.000+09:00\ntitle: Hello\n---\n";
      const initial = `${header}Body`;
      let savedContent = initial;
      let savedFrame: string | undefined;
      let draft: { content: string; frontmatterSource?: string } | undefined;
      const api = createApi({
        readFile: async () => ({
          kind: "text",
          content: savedContent,
          frontmatterSource: savedFrame,
          revision: "base",
          size: savedContent.length,
        }),
        saveText: async (request) => {
          savedContent = request.content;
          savedFrame = request.frontmatterSource;
          return {
            ...operationResult(
              request.operationId,
              "save",
              request.path,
              "saved",
            ),
            content: savedContent,
            frontmatterSource: savedFrame,
          };
        },
      });
      const sync = {
        enqueueDraft: async (snapshot: {
          content: string;
          frontmatterSource?: string;
        }) => {
          draft = snapshot;
        },
        flushDrafts: async () => {},
      };
      let mounted = render(<App api={api} sync={sync} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      let view = EditorView.findFromDOM(
        await screen.findByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("missing editor");
      const firstView = view;
      act(() => {
        if (removed === 1) {
          firstView.dispatch({ selection: { anchor: 3 } });
          expect(deleteCharBackward(firstView)).toBe(true);
        } else
          firstView.dispatch({
            changes: { from: 0, to: removed },
            userEvent: "delete.backward",
          });
      });
      const incomplete = initial.slice(removed);
      expect(view.state.doc.toString()).toBe(incomplete);
      expect(draft).toMatchObject({
        content: incomplete,
        frontmatterSource: header,
      });
      await waitFor(() => expect(savedContent).toBe(incomplete));
      expect(savedFrame).toBe(header);
      mounted.unmount();
      mounted = render(<App api={api} sync={sync} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      view = EditorView.findFromDOM(
        await screen.findByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("missing reloaded editor");
      const reloaded = view;
      act(() =>
        reloaded.dispatch({
          changes: { from: reloaded.state.doc.length, insert: "X" },
          userEvent: "input.type",
        }),
      );
      expect(view.state.doc.toString()).toBe(`${incomplete}X`);
      for (let index = 0; index < removed; index++)
        act(() =>
          reloaded.dispatch({
            changes: { from: index, insert: header[index] },
            userEvent: "input.type",
          }),
        );
      expect(view.state.doc.toString()).toContain("title: Hello\n---\nBodyX");
      expect(splitFrontmatter(view.state.doc.toString())?.yaml).toContain(
        "title: Hello",
      );
      expect(view.state.doc.toString().match(/^created_at:/gm)).toHaveLength(1);
      expect(view.state.doc.toString()).toContain(
        "created_at: 2025-01-01T00:00:00.000+09:00",
      );
      expect(draft?.frontmatterSource).toBeUndefined();
      mounted.unmount();
    },
  );

  test("keeps source property spaces and the cursor while immediately inserting dates", async () => {
    vi.useFakeTimers();
    const initial =
      "---\ncreated_at: 2025-01-02T10:20:30.000+09:00\nupdated_at: 2025-01-02T10:20:30.000+09:00\ntitle: Hello\n---\nBody\n";
    render(
      <App
        api={createApi({
          readFile: async () => ({
            kind: "text",
            content: initial,
            revision: "revision-1",
            size: initial.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("missing editor");
    const position = initial.indexOf("Hello") + "Hello".length;
    act(() =>
      view.dispatch({
        changes: { from: position, insert: " " },
        selection: { anchor: position + 1 },
        userEvent: "input.type",
      }),
    );
    expect(view.state.doc.line(4).text).toBe("title: Hello ");
    expect(view.state.selection.main.head).toBe(position + 1);
    await act(async () => vi.advanceTimersByTime(500));
    expect(view.state.doc.line(4).text).toBe("title: Hello ");
    act(() =>
      view.dispatch({
        changes: { from: view.state.selection.main.head, insert: "World" },
        selection: { anchor: view.state.selection.main.head + 5 },
        userEvent: "input.type",
      }),
    );
    expect(view.state.doc.line(4).text).toBe("title: Hello World");
    expect(view.state.doc.toString()).toContain(
      "created_at: 2025-01-02T10:20:30.000+09:00",
    );
    expect(
      screen
        .getByLabelText("管理日時")
        .querySelectorAll("time")[1]
        ?.getAttribute("datetime"),
    ).not.toBe("2025-01-02T10:20:30.000+09:00");
  });

  test.each([false, true])(
    "closes untouched notices after one second and preserves manual reopening: %s",
    async (reopenEarly) => {
      const creates: Parameters<BrowserApi["createFile"]>[0][] = [];
      const undoOperation = vi.fn(async (request) => ({
        ...operationResult(request.operationId, "undo", "notes/new.md"),
        undoneOperationId: request.targetOperationId,
      }));
      let releaseRefresh: () => void = () => {};
      const refreshed = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      let delayed = false;
      const getTree = vi.fn(async () => {
        if (reopenEarly && creates.length > 0 && !delayed) {
          delayed = true;
          await refreshed;
        }
        return tree;
      });
      render(
        <App
          api={createApi({
            createFile: async (request) => {
              creates.push(request);
              return operationResult(
                request.operationId,
                "create_file",
                request.path,
              );
            },
            getTree,
            undoOperation,
          })}
        />,
      );
      await settleEffects();

      fireEvent.click(
        openEntryActions("notes").getByRole("menuitem", {
          name: "ファイルを作成",
        }),
      );
      fireEvent.change(
        screen.getByRole("textbox", { name: "新しいファイルのパス" }),
        { target: { value: "notes/new.md" } },
      );
      vi.useFakeTimers();
      fireEvent.click(screen.getByRole("button", { name: "作成" }));
      await settleEffects();
      expect(creates).toHaveLength(1);
      expect(screen.queryByRole("dialog")).toBeNull();

      expect(
        screen.getByText("取り消し対象: 作成 — notes/new.md"),
      ).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(999));
      expect(
        screen.getByText("取り消し対象: 作成 — notes/new.md"),
      ).toBeVisible();
      if (reopenEarly) {
        fireEvent.click(
          screen.getByRole("button", { name: "操作通知を閉じる" }),
        );
        fireEvent.click(
          screen.getByLabelText("操作通知", { selector: "summary" }),
        );
        releaseRefresh();
        await settleEffects();
      }
      await act(async () => vi.advanceTimersByTimeAsync(1));
      if (reopenEarly) {
        expect(
          screen.getByText("取り消し対象: 作成 — notes/new.md"),
        ).toBeVisible();
      } else {
        expect(
          screen.getByText("取り消し対象: 作成 — notes/new.md"),
        ).not.toBeVisible();
        fireEvent.click(
          screen.getByLabelText("操作通知", { selector: "summary" }),
        );
      }
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(
        screen.getByText("取り消し対象: 作成 — notes/new.md"),
      ).toBeVisible();
      vi.useRealTimers();
      fireEvent.click(screen.getByRole("button", { name: "操作通知を閉じる" }));
      expect(
        screen.getByText("取り消し対象: 作成 — notes/new.md"),
      ).not.toBeVisible();
      fireEvent.click(
        screen.getByLabelText("操作通知", { selector: "summary" }),
      );
      expect(
        screen.getByText("取り消し対象: 作成 — notes/new.md"),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
      ).toHaveAccessibleDescription(
        "対象の変更や復元先の同名項目により、元に戻せない場合があります。",
      );

      fireEvent.click(
        screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
      );

      await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
      expect(undoOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          targetOperationId: creates[0]?.operationId,
        }),
        expect.any(Array),
      );
      expect(getTree).toHaveBeenCalledTimes(4);
    },
  );

  test("reports a completed file Undo when only the Explorer refresh fails", async () => {
    let treeReads = 0;
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "notes/new.md"),
      undoneOperationId: request.targetOperationId,
    }));
    render(
      <App
        api={createApi({
          createFile: async (request) =>
            operationResult(request.operationId, "create_file", request.path),
          getTree: async () => {
            treeReads += 1;
            if (treeReads === 4) throw new Error("tree refresh failed");
            return tree;
          },
          undoOperation,
        })}
      />,
    );
    await settleEffects();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ファイルを作成",
      }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "新しいファイルのパス" }),
      { target: { value: "notes/new.md" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(
      screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
    );

    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "ファイル操作は元に戻りましたが、ファイル一覧を更新できませんでした。",
    );
    expect(
      screen.queryByRole("button", { name: "ファイル操作を元に戻す" }),
    ).toBeNull();
  });

  test("offers operation Undo after creating a directory", async () => {
    const creates: Parameters<BrowserApi["createDirectory"]>[0][] = [];
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "notes/new-directory"),
      undoneOperationId: request.targetOperationId,
    }));
    render(
      <App
        api={createApi({
          createDirectory: async (request) => {
            creates.push(request);
            return operationResult(
              request.operationId,
              "create_directory",
              request.path,
            );
          },
          undoOperation,
        })}
      />,
    );
    await settleEffects();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "フォルダーを作成",
      }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "新しいフォルダーのパス" }),
      { target: { value: "notes/new-directory" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await waitFor(() => expect(creates).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(
      screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
    );

    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOperationId: creates[0]?.operationId,
      }),
      expect.any(Array),
    );
  });

  test.each(["input", "tab"])(
    "keeps new %s while Undo after duplication is pending",
    async (change) => {
      const duplicates: Parameters<BrowserApi["duplicateEntry"]>[0][] = [];
      const releaseUndo = Promise.withResolvers<void>();
      const undoOperation = vi.fn(async (request) => {
        await releaseUndo.promise;
        return {
          ...operationResult(request.operationId, "undo", "copy.md"),
          undoneOperationId: request.targetOperationId,
        };
      });
      render(
        <App
          api={createApi({
            duplicateEntry: async (request) => {
              duplicates.push(request);
              return operationResult(
                request.operationId,
                "duplicate",
                request.destinationPath,
              );
            },
            undoOperation,
            readFile: async (path) => ({
              ...(await createApi().readFile(path)),
              content: path,
            }),
          })}
        />,
      );
      await settleEffects();

      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await screen.findByRole("textbox", { name: "本文エディター" });
      fireEvent.click(
        openEntryActions("note.md").getByRole("menuitem", { name: "複製" }),
      );
      fireEvent.change(screen.getByRole("textbox", { name: "複製先のパス" }), {
        target: { value: "copy.md" },
      });
      fireEvent.click(screen.getByRole("button", { name: "複製" }));
      await waitFor(() => expect(duplicates).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      fireEvent.click(
        screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
      );

      await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
      if (change === "input") {
        const view = EditorView.findFromDOM(
          screen.getByRole("textbox", { name: "本文エディター" }),
        );
        act(() =>
          view?.dispatch({
            changes: {
              from: view.state.doc.length,
              insert: " typed during undo",
            },
          }),
        );
      } else {
        fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
        await waitFor(() =>
          expect(
            screen.getByRole("textbox", { name: "本文エディター" }),
          ).toHaveTextContent("notes/day.md"),
        );
      }
      await act(async () => {
        releaseUndo.resolve();
        await releaseUndo.promise;
      });
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "ファイル操作を元に戻す" }),
        ).toBeNull(),
      );
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveTextContent(
        change === "input" ? "note.md typed during undo" : "notes/day.md",
      );
      expect(undoOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          targetOperationId: duplicates[0]?.operationId,
        }),
        expect.any(Array),
      );
    },
  );

  test("offers operation Undo after moving an entry to Trash", async () => {
    const trashes: Parameters<BrowserApi["trashEntry"]>[0][] = [];
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "note.md"),
      undoneOperationId: request.targetOperationId,
    }));
    render(
      <App
        api={createApi({
          trashEntry: async (request) => {
            trashes.push(request);
            return operationResult(request.operationId, "trash", request.path);
          },
          undoOperation,
        })}
      />,
    );
    await settleEffects();

    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", {
        name: "ごみ箱へ移動",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));
    await waitFor(() => expect(trashes).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(
      screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
    );

    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOperationId: trashes[0]?.operationId,
      }),
      expect.any(Array),
    );
  });

  test("uploads Explorer files into the chosen directory with portable names", async () => {
    const uploadGate = Promise.withResolvers<void>();
    const uploads: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0][] = [];
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "notes/memo.txt"),
      undoneOperationId: request.targetOperationId,
    }));
    let treeReads = 0;
    const api = createApi({
      getTree: async () => {
        treeReads += 1;
        return tree;
      },
      uploadFiles: async (request) => {
        uploads.push(request);
        await uploadGate.promise;
        return {
          ...operationResult(
            request.operationId,
            "batch_upload",
            "notes/draft.swp_",
          ),
          uploadedEntries: request.files.map((file) => ({
            path: `notes/${file.name}`,
            revision: `uploaded-${file.name}`,
          })),
        };
      },
      undoOperation,
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ファイルをアップロード",
      }),
    );
    fireEvent.change(
      screen.getByLabelText("ファイル一覧へファイルをアップロード"),
      {
        target: {
          files: [
            new File(["temporary"], "draft.swp", {
              type: "application/octet-stream",
            }),
            new File(["memo"], "memo.txt", { type: "text/plain" }),
          ],
        },
      },
    );

    try {
      expect(screen.getByText("アップロードしています…")).toBeVisible();
    } finally {
      await act(async () => uploadGate.resolve());
    }
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(uploads[0]?.parentPath).toBe("notes");
    expect(uploads[0]?.files.map(({ name }) => name)).toEqual([
      "draft.swp_",
      "memo.txt",
    ]);
    expect(treeReads).toBeGreaterThanOrEqual(2);
    expect(
      await screen.findByText("notes に2件のファイルをアップロードしました。"),
    ).toBeVisible();
    expect(screen.queryByText("アップロードしています…")).toBeNull();
    expect(
      screen.getByText("取り消し対象: アップロード — notes の2件"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
    );
    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOperationId: uploads[0]?.operationId,
      }),
      expect.any(Array),
    );
  });

  test("replaces stale Explorer upload feedback on each attempt", async () => {
    let failUpload = true;
    const api = createApi({
      uploadFiles: async (request) => {
        if (failUpload) throw new Error("upload_failed");
        return {
          ...operationResult(
            request.operationId,
            "batch_upload",
            `notes/${request.files[0]?.name ?? ""}`,
          ),
          uploadedEntries: request.files.map((file) => ({
            path: `notes/${file.name}`,
            revision: `uploaded-${file.name}`,
          })),
        };
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ファイルをアップロード",
      }),
    );
    const input = screen.getByLabelText("ファイル一覧へファイルをアップロード");
    fireEvent.change(input, {
      target: { files: [new File(["failed"], "failed.txt")] },
    });
    expect(
      await screen.findByText("ファイルをアップロードできませんでした。"),
    ).toBeVisible();
    expect(screen.queryByText("アップロードしています…")).toBeNull();
    expect(
      screen.queryByText("notes に1件のファイルをアップロードしました。"),
    ).toBeNull();

    failUpload = false;
    fireEvent.change(input, {
      target: { files: [new File(["success"], "success.txt")] },
    });
    expect(
      await screen.findByText("notes に1件のファイルをアップロードしました。"),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();

    failUpload = true;
    fireEvent.change(input, {
      target: { files: [new File(["failed again"], "again.txt")] },
    });
    expect(
      await screen.findByText("ファイルをアップロードできませんでした。"),
    ).toBeVisible();
    expect(
      screen.queryByText("notes に1件のファイルをアップロードしました。"),
    ).toBeNull();
  });

  test("refreshes Explorer after a partial batch upload", async () => {
    const getTree = vi.fn(async () => tree);
    render(
      <App
        api={createApi({
          getTree,
          uploadFiles: async () => {
            throw { code: "batch_upload_partial" };
          },
        })}
      />,
    );
    await settleEffects();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ファイルをアップロード",
      }),
    );
    fireEvent.change(
      screen.getByLabelText("ファイル一覧へファイルをアップロード"),
      {
        target: { files: [new File(["partial"], "partial.txt")] },
      },
    );

    expect(
      await screen.findByText(
        "アップロードの一部だけが完了しました。ファイル一覧を更新したので対象を確認してください。",
      ),
    ).toBeVisible();
    expect(getTree).toHaveBeenCalledTimes(2);
  });

  test("copies and cuts Explorer entries through a directory paste", async () => {
    const moveGate = Promise.withResolvers<void>();
    const duplicates: Parameters<BrowserApi["duplicateEntry"]>[0][] = [];
    const moves: Parameters<BrowserApi["moveEntry"]>[0][] = [];
    let currentTree = tree;
    const api = createApi({
      getTree: async () => currentTree,
      duplicateEntry: async (request) => {
        duplicates.push(request);
        currentTree = {
          entries: [
            ...currentTree.entries,
            {
              path: request.destinationPath,
              type: "file" as const,
              hidden: false,
              size: 8,
            },
          ],
        };
        return operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        );
      },
      moveEntry: async (request) => {
        await moveGate.promise;
        moves.push(request);
        return operationResult(
          request.operationId,
          "move",
          request.destinationPath,
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("day.md").getByRole("menuitem", { name: "コピー" }),
    );
    expect(screen.getByText("notes/day.md をコピーしました。")).toBeVisible();
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    await waitFor(() => expect(duplicates).toHaveLength(1));
    expect(duplicates[0]).toMatchObject({
      sourcePath: "notes/day.md",
      destinationPath: "notes/day copy.md",
    });
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    await waitFor(() => expect(duplicates).toHaveLength(2));
    expect(duplicates[1]).toMatchObject({
      sourcePath: "notes/day.md",
      destinationPath: "notes/day copy 2.md",
    });

    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", { name: "切り取り" }),
    );
    expect(screen.getByText("note.md を切り取りました。")).toBeVisible();
    expect(screen.getByRole("treeitem", { name: "note.md" })).toHaveAttribute(
      "data-clipboard",
      "cut",
    );
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    expect(screen.getByText("移動しています…")).toBeVisible();
    moveGate.resolve();
    await waitFor(() => expect(moves).toHaveLength(1));
    expect(moves[0]).toMatchObject({
      sourcePath: "note.md",
      destinationPath: "notes/note.md",
    });
    expect(
      openEntryActions("notes").queryByRole("menuitem", { name: "貼り付け" }),
    ).toBeNull();
  });

  test("copies multiple Explorer entries with one operation and one Undo", async () => {
    const duplicateEntries = vi.fn(async (request) => ({
      ...operationResult(
        request.operationId,
        "batch_duplicate",
        request.items[0]?.destinationPath ?? "",
      ),
      duplicatedEntries: request.items,
    }));
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "notes/day copy.md"),
      undoneOperationId: request.targetOperationId,
    }));
    render(<App api={createApi({ duplicateEntries, undoOperation })} />);
    await settleEffects();
    const day = screen.getByRole("treeitem", { name: "day.md" });
    const note = screen.getByRole("treeitem", { name: "note.md" });
    fireEvent.click(day, { ctrlKey: true });
    fireEvent.click(note, { ctrlKey: true });
    fireEvent.contextMenu(note);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目をコピー" },
      ),
    );

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );

    await waitFor(() => expect(duplicateEntries).toHaveBeenCalledOnce());
    expect(duplicateEntries).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          {
            sourcePath: "note.md",
            destinationPath: "notes/note.md",
          },
          {
            sourcePath: "notes/day.md",
            destinationPath: "notes/day copy.md",
          },
        ],
      }),
    );
    expect(
      await screen.findByText("取り消し対象: 一括コピー — 2項目"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
    );
    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOperationId: duplicateEntries.mock.calls[0]?.[0].operationId,
      }),
      expect.any(Array),
    );
  });

  test("cuts multiple Explorer entries with one batch Move and one Undo", async () => {
    const archiveTree = {
      entries: [
        ...tree.entries,
        { path: "archive", type: "directory" as const, hidden: false },
      ],
    };
    const previewMoveEntries = vi.fn(async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000099",
      expiresAt: "2026-08-28T01:07:03.000Z",
      moves: request.moves,
      files: [],
      totalOccurrences: 0,
    }));
    const moveEntries = vi.fn(async (request) => ({
      ...operationResult(
        request.operationId,
        "batch_move",
        request.moves[0]?.destinationPath ?? "",
      ),
      movedEntries: request.moves,
    }));
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "note.md"),
      undoneOperationId: request.targetOperationId,
    }));
    render(
      <App
        api={createApi({
          getTree: async () => archiveTree,
          previewMoveEntries,
          moveEntries,
          undoOperation,
        })}
      />,
    );
    await settleEffects();
    const day = screen.getByRole("treeitem", { name: "day.md" });
    const note = screen.getByRole("treeitem", { name: "note.md" });
    fireEvent.click(day, { ctrlKey: true });
    fireEvent.click(note, { ctrlKey: true });
    fireEvent.contextMenu(note);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を切り取り" },
      ),
    );

    fireEvent.click(
      openEntryActions("archive").getByRole("menuitem", { name: "貼り付け" }),
    );

    await waitFor(() => expect(moveEntries).toHaveBeenCalledOnce());
    expect(previewMoveEntries).toHaveBeenCalledWith(
      expect.objectContaining({
        moves: [
          { sourcePath: "note.md", destinationPath: "archive/note.md" },
          {
            sourcePath: "notes/day.md",
            destinationPath: "archive/day.md",
          },
        ],
      }),
    );
    expect(moveEntries).toHaveBeenCalledWith(
      expect.objectContaining({
        moves: [
          { sourcePath: "note.md", destinationPath: "archive/note.md" },
          { sourcePath: "notes/day.md", destinationPath: "archive/day.md" },
        ],
        confirmationId: "00000000-0000-4000-8000-000000000099",
      }),
    );
    expect(
      await screen.findByText(
        "note.md、notes/day.md を archive へ移動しました。",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "移動を元に戻す" }));
    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOperationId: moveEntries.mock.calls[0]?.[0].operationId,
      }),
      ["note.md", "archive/note.md", "notes/day.md", "archive/day.md"],
    );
  });

  test("reconciles the active document after a partial multi-cut paste", async () => {
    const initialTree = {
      entries: [
        ...tree.entries,
        { path: "archive", type: "directory" as const, hidden: false },
      ],
    };
    const authoritativeTree = {
      entries: initialTree.entries.filter((entry) => entry.path !== "note.md"),
    };
    const getTree = vi
      .fn()
      .mockResolvedValueOnce(initialTree)
      .mockResolvedValue(authoritativeTree);
    const previewMoveEntries = vi.fn(async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000097",
      expiresAt: "2026-08-28T01:07:03.000Z",
      moves: request.moves,
      files: [],
      totalOccurrences: 0,
    }));
    render(
      <App
        api={createApi({
          getTree,
          previewMoveEntries,
          moveEntries: async () => {
            throw { code: "batch_move_partial" };
          },
        })}
      />,
    );
    await settleEffects();

    const note = screen.getByRole("treeitem", { name: "note.md" });
    fireEvent.click(note);
    expect(
      await screen.findByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(note);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を切り取り" },
      ),
    );
    fireEvent.click(
      openEntryActions("archive").getByRole("menuitem", { name: "貼り付け" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "一括移動の一部だけが完了し、元に戻せませんでした。ファイル一覧を更新したので対象を確認してください。",
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "本文エディター" }),
      ).toBeNull(),
    );
    expect(getTree).toHaveBeenCalledTimes(2);
  });

  test("reports and refreshes a partial multi-copy paste", async () => {
    const initialTree = {
      entries: [
        ...tree.entries,
        { path: "archive", type: "directory" as const, hidden: false },
      ],
    };
    const getTree = vi.fn(async () => initialTree);
    render(
      <App
        api={createApi({
          getTree,
          duplicateEntries: async () => {
            throw { code: "batch_duplicate_partial" };
          },
        })}
      />,
    );
    await settleEffects();

    const note = screen.getByRole("treeitem", { name: "note.md" });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(note, { ctrlKey: true });
    fireEvent.contextMenu(note);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目をコピー" },
      ),
    );
    fireEvent.click(
      openEntryActions("archive").getByRole("menuitem", { name: "貼り付け" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "一括コピーの一部だけが完了し、元に戻せませんでした。ファイル一覧を更新したので対象を確認してください。",
    );
    expect(getTree).toHaveBeenCalledTimes(2);
  });

  test("leaves cut entries already in the paste destination in place", async () => {
    const previewMoveEntries = vi.fn(async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000098",
      expiresAt: "2026-08-28T01:07:03.000Z",
      moves: request.moves,
      files: [],
      totalOccurrences: 0,
    }));
    const moveEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "move", request.destinationPath),
    );
    render(
      <App
        api={createApi({
          previewMoveEntries,
          moveEntry,
        })}
      />,
    );
    await settleEffects();
    const day = screen.getByRole("treeitem", { name: "day.md" });
    const note = screen.getByRole("treeitem", { name: "note.md" });
    fireEvent.click(day, { ctrlKey: true });
    fireEvent.click(note, { ctrlKey: true });
    fireEvent.contextMenu(note);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を切り取り" },
      ),
    );

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );

    await waitFor(() => expect(moveEntry).toHaveBeenCalledOnce());
    expect(moveEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sourcePath: "note.md",
        destinationPath: "notes/note.md",
      }),
    );
    expect(previewMoveEntries).not.toHaveBeenCalled();
  });

  test("reserves a successful copy name when refreshing Explorer fails", async () => {
    const duplicates: Parameters<BrowserApi["duplicateEntry"]>[0][] = [];
    let treeReads = 0;
    const api = createApi({
      getTree: async () => {
        treeReads += 1;
        if (treeReads > 1) throw new Error("tree_unavailable");
        return tree;
      },
      duplicateEntry: async (request) => {
        duplicates.push(request);
        return operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("day.md").getByRole("menuitem", { name: "コピー" }),
    );
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    await waitFor(() => expect(duplicates).toHaveLength(1));
    expect(
      await screen.findByText("ファイル一覧を更新できませんでした。"),
    ).toBeVisible();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    await waitFor(() => expect(duplicates).toHaveLength(2));
    expect(duplicates.map(({ destinationPath }) => destinationPath)).toEqual([
      "notes/day copy.md",
      "notes/day copy 2.md",
    ]);
  });

  test("reserves copy names while earlier pastes are still pending", async () => {
    const duplicates: Parameters<BrowserApi["duplicateEntry"]>[0][] = [];
    const completions: Array<
      PromiseWithResolvers<ReturnType<typeof operationResult>>
    > = [];
    const api = createApi({
      duplicateEntry: async (request) => {
        duplicates.push(request);
        const completion =
          Promise.withResolvers<ReturnType<typeof operationResult>>();
        completions.push(completion);
        return completion.promise;
      },
    });
    render(<App api={api} />);
    await settleEffects();
    vi.useFakeTimers();

    fireEvent.click(
      openEntryActions("day.md").getByRole("menuitem", { name: "コピー" }),
    );
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    await settleEffects();
    expect(duplicates).toHaveLength(1);
    expect(screen.getByText("コピーしています…")).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(screen.getByText("コピーしています…")).toBeVisible();
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    await settleEffects();
    expect(duplicates).toHaveLength(2);
    expect(duplicates.map(({ destinationPath }) => destinationPath)).toEqual([
      "notes/day copy.md",
      "notes/day copy 2.md",
    ]);

    for (const [index, completion] of completions.entries()) {
      completion.resolve(
        operationResult(
          duplicates[index]?.operationId ?? `copy-${index}`,
          "duplicate",
          duplicates[index]?.destinationPath ?? `copy-${index}`,
        ),
      );
    }
    await settleEffects();
  });

  test("refreshes Explorer after an external paste collision before choosing the next copy name", async () => {
    const duplicates: Parameters<BrowserApi["duplicateEntry"]>[0][] = [];
    let currentTree = tree;
    const api = createApi({
      getTree: async () => currentTree,
      duplicateEntry: async (request) => {
        duplicates.push(request);
        if (duplicates.length === 1) {
          currentTree = {
            entries: [
              ...tree.entries,
              {
                path: request.destinationPath,
                type: "file" as const,
                hidden: false,
                size: 8,
              },
            ],
          };
          throw new Error("destination_exists");
        }
        return operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("day.md").getByRole("menuitem", { name: "コピー" }),
    );
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    expect(
      await screen.findByText("貼り付けを完了できませんでした。"),
    ).toBeVisible();
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", { name: "貼り付け" }),
    );
    await waitFor(() => expect(duplicates).toHaveLength(2));

    expect(duplicates.map(({ destinationPath }) => destinationPath)).toEqual([
      "notes/day copy.md",
      "notes/day copy 2.md",
    ]);
  });

  test("copies Explorer paths and links and downloads a file", async () => {
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    const fetchFile = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("download bytes"));
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createUrl = vi.fn((_blob: Blob) => "blob:download-test");
    URL.createObjectURL = createUrl;
    URL.revokeObjectURL = vi.fn();
    try {
      render(<App api={createApi()} />);
      await settleEffects();

      fireEvent.click(
        openEntryActions("note.md").getByRole("menuitem", {
          name: "パスをコピー",
        }),
      );
      await settleEffects();
      expect(writeText).toHaveBeenLastCalledWith("note.md");

      fireEvent.click(screen.getByRole("button", { name: "操作通知を閉じる" }));
      expect(screen.getByText("note.md をコピーしました。")).not.toBeVisible();
      fireEvent.click(
        openEntryActions("note.md").getByRole("menuitem", {
          name: "パスをコピー",
        }),
      );
      await settleEffects();
      expect(screen.getByText("note.md をコピーしました。")).toBeVisible();

      fireEvent.click(
        openEntryActions("note.md").getByRole("menuitem", {
          name: "内部リンクをコピー",
        }),
      );
      await settleEffects();
      expect(writeText).toHaveBeenLastCalledWith("[note](/note.md)");

      fireEvent.click(
        openEntryActions("note.md").getByRole("menuitem", {
          name: "ダウンロード",
        }),
      );
      await waitFor(() => expect(createUrl).toHaveBeenCalledTimes(1));
      const downloadedBlob = createUrl.mock.calls[0]?.[0];
      if (!downloadedBlob) throw new Error("download body not captured");
      expect(await downloadedBlob.text()).toBe("download bytes");
      const anchor = anchorClick.mock.instances.at(-1) as
        | HTMLAnchorElement
        | undefined;
      expect(anchorClick).toHaveBeenCalledTimes(1);
      expect(anchor?.download).toBe("note.md");
      expect(anchor?.getAttribute("href")).toBe("blob:download-test");
      fetchFile.mockResolvedValue(new Response("", { status: 503 }));
      fireEvent.click(
        openEntryActions("note.md").getByRole("menuitem", {
          name: "ダウンロード",
        }),
      );
      expect(
        await screen.findByText(
          "ファイルをダウンロードできませんでした。接続と保存状態を確認してください。",
        ),
      ).toBeVisible();
      expect(anchorClick).toHaveBeenCalledTimes(1);
    } finally {
      anchorClick.mockRestore();
      fetchFile.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  test("copies through the legacy browser command when LAN HTTP has no Clipboard API", async () => {
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const execCommandDescriptor = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    const execCommand = vi.fn(() => true);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });
    try {
      render(<App api={createApi()} />);
      await settleEffects();

      fireEvent.click(
        openEntryActions("note.md").getByRole("menuitem", {
          name: "パスをコピー",
        }),
      );
      await settleEffects();

      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(document.querySelector("textarea[readonly]")).toBeNull();
      expect(
        screen.getByText("note.md をコピーしました。", {
          selector: 'p[role="status"]',
        }),
      ).toBeVisible();
    } finally {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
      if (execCommandDescriptor) {
        Object.defineProperty(document, "execCommand", execCommandDescriptor);
      } else {
        Reflect.deleteProperty(document, "execCommand");
      }
    }
  });

  test("keeps offline startup usable and explains server diagnostics inside its pane", async () => {
    const online = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    try {
      const getScanStatus = vi.fn(async () => ({
        ...scan,
        status: "complete" as const,
      }));
      const startScan = vi.fn(async () => ({
        ...scan,
        status: "complete" as const,
      }));
      render(<App api={createApi({ getScanStatus, startScan })} />);
      await settleEffects();
      expect(screen.getByRole("treeitem", { name: "note.md" })).toBeVisible();
      expect(getScanStatus).not.toHaveBeenCalled();
      expect(startScan).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
      const diagnostics = screen.getByRole("tabpanel", { name: "診断情報" });
      expect(diagnostics).toHaveTextContent(
        "診断の更新にはサーバーへの接続が必要です。",
      );
      expect(
        within(diagnostics).getByRole("button", { name: "再確認" }),
      ).toBeDisabled();
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: true,
      });
      fireEvent(window, new Event("online"));
      await settleEffects();
      expect(getScanStatus).toHaveBeenCalled();
      expect(diagnostics).not.toHaveTextContent(
        "診断の更新にはサーバーへの接続が必要です。",
      );
    } finally {
      if (online) Object.defineProperty(navigator, "onLine", online);
      else Reflect.deleteProperty(navigator, "onLine");
    }
  });

  test("recovers unavailable scan status on retry while keeping the loaded document", async () => {
    let resolveStatus: ((value: typeof scan) => void) | undefined;
    const getScanStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error("scanner unavailable"))
      .mockRejectedValueOnce(new Error("still unavailable"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStatus = resolve;
          }),
      )
      .mockResolvedValue({ ...scan, status: "complete" });
    const api = createApi({ getScanStatus });
    render(<App api={api} />);
    await settleEffects();

    expect(screen.getByRole("treeitem", { name: "note.md" })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "スキャン状態を確認できませんでした。",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "接続を確認して「状態を再確認」を押してください。",
    );
    expect(screen.queryByText("スキャン状態を確認中")).toBeNull();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    fireEvent.click(screen.getByRole("button", { name: "状態を再確認" }));
    await settleEffects();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("button", { name: "状態を再確認" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "状態を再確認" }));
    await settleEffects();
    expect(
      screen.getByRole("button", { name: "状態を確認中…" }),
    ).toBeDisabled();
    await act(async () => resolveStatus?.(scan));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("スキャン: 3 / 5")).toBeInTheDocument();
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
    expect(getScanStatus).toHaveBeenCalledTimes(3);
  });

  test("rechecks unavailable scan status when the connection comes back online", async () => {
    const getScanStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error("network unavailable"))
      .mockResolvedValue({ ...scan, status: "complete" });
    const startScan = vi.fn(async () => ({
      ...scan,
      status: "complete" as const,
    }));
    render(<App api={createApi({ getScanStatus, startScan })} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    expect(screen.getByRole("alert")).toBeVisible();

    fireEvent(window, new Event("online"));
    await settleEffects();

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("スキャン: 3 / 5")).toBeInTheDocument();
    expect(startScan).toHaveBeenCalledTimes(1);
  });

  test("resumes polling when retry finds a scan running after the initial refresh failed", async () => {
    vi.useFakeTimers();
    const getScanStatus = vi
      .fn()
      .mockResolvedValueOnce({ ...scan, status: "complete" })
      .mockRejectedValueOnce(new Error("refresh unavailable"))
      .mockResolvedValueOnce(scan)
      .mockResolvedValue({
        ...scan,
        status: "complete",
        progress: { completed: 5, total: 5 },
      });
    const startScan = vi.fn(async () => ({
      ...scan,
      status: "complete" as const,
    }));
    render(<App api={createApi({ getScanStatus, startScan })} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "スキャン状態を更新できませんでした。",
    );

    fireEvent.click(screen.getByRole("button", { name: "状態を再確認" }));
    await settleEffects();
    expect(screen.getByText("スキャン: 3 / 5")).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTime(1_000));

    expect(screen.getByText("スキャン: 5 / 5")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(startScan).not.toHaveBeenCalled();
  });

  test("shrinks the workspace grid when the right pane is collapsed", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    const collapse = screen.getByRole("button", {
      name: "右ペインを折りたたむ",
    });
    const layout = collapse.closest(".workspace-layout");
    if (!layout) throw new Error("workspace layout was not rendered");

    fireEvent.click(collapse);

    expect(layout).toHaveClass("status-collapsed");
    expect(collapse.closest(".status-panel")).toHaveClass("panel-collapsed");
  });

  test("persists collapsed and keyboard-resized workspace panels", async () => {
    const first = render(<App api={createApi()} />);
    await settleEffects();
    const layout = screen
      .getByRole("separator", { name: "ファイル一覧幅を変更" })
      .closest(".workspace-layout");
    if (!(layout instanceof HTMLElement)) {
      throw new Error("workspace layout was not rendered");
    }

    fireEvent.keyDown(
      screen.getByRole("separator", { name: "ファイル一覧幅を変更" }),
      { key: "ArrowRight" },
    );
    fireEvent.keyDown(
      screen.getByRole("separator", { name: "右ペイン幅を変更" }),
      {
        key: "ArrowLeft",
      },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "ファイル一覧を折りたたむ" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "右ペインを折りたたむ" }),
    );

    expect(layout.style.getPropertyValue("--explorer-width")).toBe("296px");
    expect(layout.style.getPropertyValue("--toc-width")).toBe("240px");
    expect(layout).toHaveClass("explorer-collapsed", "status-collapsed");
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "null"),
      ).toEqual({
        explorerWidth: 296,
        tocWidth: 240,
        explorerCollapsed: true,
        tocCollapsed: true,
        splitPercent: 50,
        markdownViewMode: "source",
        htmlViewMode: "safe",
        scrollSyncEnabled: true,
        editorLineWrapping: false,
        editorLineNumbers: true,
        searchRegex: false,
        searchCurrentFileOnly: false,
      }),
    );

    first.unmount();
    render(<App api={createApi()} />);
    await settleEffects();
    const restored = screen
      .getByRole("button", { name: "ファイル一覧を展開" })
      .closest(".workspace-layout");
    if (!(restored instanceof HTMLElement)) {
      throw new Error("restored workspace layout was not rendered");
    }
    expect(restored.style.getPropertyValue("--explorer-width")).toBe("296px");
    expect(restored.style.getPropertyValue("--toc-width")).toBe("240px");
    expect(restored).toHaveClass("explorer-collapsed", "status-collapsed");
  });

  test("resizes workspace panels with pointer dragging", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    const explorerResize = screen.getByRole("separator", {
      name: "ファイル一覧幅を変更",
    });
    const tocResize = screen.getByRole("separator", {
      name: "右ペイン幅を変更",
    });
    const layout = explorerResize.closest(".workspace-layout");
    if (!(layout instanceof HTMLElement)) {
      throw new Error("workspace layout was not rendered");
    }

    fireEvent.pointerDown(explorerResize, { clientX: 280 });
    fireEvent.pointerMove(window, { clientX: 340 });
    fireEvent.pointerUp(window);
    fireEvent.pointerDown(tocResize, { clientX: 900 });
    fireEvent.pointerMove(window, { clientX: 860 });
    fireEvent.pointerUp(window);

    expect(layout.style.getPropertyValue("--explorer-width")).toBe("340px");
    expect(layout.style.getPropertyValue("--toc-width")).toBe("296px");
  });

  test("persists the split width and Markdown view mode", async () => {
    const api = createApi();
    const first = render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("button", { name: "分割表示" }));
    const splitResize = screen.getByRole("separator", {
      name: "編集・プレビュー幅を変更",
    });
    fireEvent.keyDown(splitResize, { key: "ArrowRight" });
    const workspace = splitResize.closest(".document-workspace");
    if (!(workspace instanceof HTMLElement)) {
      throw new Error("document workspace was not rendered");
    }
    expect(workspace.style.getPropertyValue("--source-pane-width")).toBe("55%");
    fireEvent.click(screen.getByRole("button", { name: "プレビュー" }));
    expect(workspace).toHaveAttribute("data-view-mode", "safe");

    first.unmount();
    render(<App api={api} />);
    await waitFor(() =>
      expect(screen.getByText("note.md", { selector: "strong" })).toBeVisible(),
    );
    expect(document.querySelector(".document-workspace")).toHaveAttribute(
      "data-view-mode",
      "safe",
    );
    expect(
      JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "null"),
    ).toMatchObject({ splitPercent: 55, markdownViewMode: "safe" });
  });

  test("flushes a selected descendant before moving its directory and preserves the open document", async () => {
    const saves: Parameters<BrowserApi["saveText"]>[0][] = [];
    const moves: Parameters<BrowserApi["moveEntry"]>[0][] = [];
    let finishSave:
      | ((result: ReturnType<typeof operationResult>) => void)
      | undefined;
    const api = createApi({
      readFile: async () => ({
        kind: "text",
        content: "before move",
        revision: "revision-1",
        size: 11,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      saveText: (request) => {
        saves.push(request);
        return new Promise((resolve) => {
          finishSave = resolve;
        });
      },
      moveEntry: async (request) => {
        moves.push(request);
        return operationResult(
          request.operationId,
          "move",
          request.destinationPath,
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const beforeMoveView = EditorView.findFromDOM(editor);
    if (!beforeMoveView)
      throw new Error("CodeMirror EditorView was not created");
    act(() => {
      beforeMoveView.dispatch({
        changes: {
          from: 0,
          to: beforeMoveView.state.doc.length,
          insert: "dirty move",
        },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "プレビュー" }));
    expect(beforeMoveView.dom.closest(".document-workspace")).toHaveAttribute(
      "data-view-mode",
      "safe",
    );

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "archive" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await settleEffects();

    expect(saves).toHaveLength(1);
    expect(moves).toHaveLength(0);
    expect(screen.getByText("notes/day.md")).toBeVisible();

    await act(async () => {
      finishSave?.(
        operationResult(
          saves[0]?.operationId ?? "save",
          "save",
          "notes/day.md",
          "revision-2",
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(moves).toHaveLength(1);
    expect(screen.getByText("archive/day.md")).toBeVisible();
    const afterMoveView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!afterMoveView)
      throw new Error("CodeMirror EditorView was not created");

    expect(afterMoveView).toBe(beforeMoveView);
    expect(afterMoveView.dom.closest(".document-workspace")).toHaveAttribute(
      "data-view-mode",
      "safe",
    );
    expect(afterMoveView.state.doc.toString()).toEqual(
      updatedMarkdown("dirty move"),
    );
    expect(screen.getByRole("tab", { name: "day.md" })).toHaveAttribute(
      "title",
      "archive/day.md",
    );
    expect(undo(afterMoveView)).toBe(true);
    expect(afterMoveView.state.doc.toString()).toEqual(
      updatedMarkdown("before move"),
    );
    expect(redo(afterMoveView)).toBe(true);
    expect(afterMoveView.state.doc.toString()).toEqual(
      updatedMarkdown("dirty move"),
    );
  });

  test("executes an Explorer drop immediately without opening the move dialog", async () => {
    const previewGate = Promise.withResolvers<void>();
    const moves: Parameters<BrowserApi["moveEntry"]>[0][] = [];
    const previewMove = vi.fn(async (request) => {
      await previewGate.promise;
      return {
        confirmationId: "00000000-0000-4000-8000-000000000003",
        expiresAt: "2026-08-28T01:07:03.000Z",
        sourcePath: request.sourcePath,
        destinationPath: request.destinationPath,
        files: [],
        totalOccurrences: 0,
      };
    });
    const api = createApi({
      previewMove,
      moveEntry: async (request) => {
        moves.push(request);
        return operationResult(
          request.operationId,
          "move",
          request.destinationPath,
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();
    vi.useFakeTimers();
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };

    fireEvent.dragStart(screen.getByRole("treeitem", { name: "note.md" }), {
      dataTransfer,
    });
    const destination = screen.getByRole("treeitem", { name: "notes" });
    fireEvent.dragOver(destination, { dataTransfer });
    fireEvent.drop(destination, { dataTransfer });
    expect(screen.getByText("移動しています…")).toBeVisible();
    expect(moves).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(screen.getByText("移動しています…")).toBeVisible();
    previewGate.resolve();
    await settleEffects();

    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({
      sourcePath: "note.md",
      destinationPath: "notes/note.md",
      confirmationId: "00000000-0000-4000-8000-000000000003",
    });
    expect(previewMove).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "名前変更・移動" })).toBeNull();
    expect(screen.queryByText("移動しています…")).toBeNull();
  });

  test("moves a multi-selection into one directory", async () => {
    const batches: Parameters<BrowserApi["moveEntries"]>[0][] = [];
    const previewMoveEntries = vi.fn(async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000004",
      expiresAt: "2026-08-28T01:07:03.000Z",
      moves: request.moves,
      files: [],
      totalOccurrences: 0,
    }));
    const undoOperation = vi.fn(async (request) => ({
      ...operationResult(request.operationId, "undo", "note.md"),
      undoneOperationId: request.targetOperationId,
    }));
    const api = createApi({
      previewMoveEntries,
      undoOperation,
      moveEntries: async (request) => {
        batches.push(request);
        return {
          ...operationResult(
            request.operationId,
            "batch_move",
            request.moves[0]?.destinationPath ?? "",
          ),
          movedEntries: request.moves,
        };
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を移動" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "移動先フォルダー" }),
      { target: { value: "archive" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "2項目を移動" }));

    await waitFor(() => expect(batches).toHaveLength(1));
    expect(previewMoveEntries).toHaveBeenCalledOnce();
    expect(
      batches[0]?.moves.map(({ sourcePath, destinationPath }) => [
        sourcePath,
        destinationPath,
      ]),
    ).toEqual([
      ["note.md", "archive/note.md"],
      ["notes/day.md", "archive/day.md"],
    ]);
    expect(batches[0]?.confirmationId).toBe(
      "00000000-0000-4000-8000-000000000004",
    );
    fireEvent.click(screen.getByRole("button", { name: "移動を元に戻す" }));
    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({ targetOperationId: batches[0]?.operationId }),
      expect.any(Array),
    );
  });

  test("refreshes the Explorer after a partial aggregate batch Undo", async () => {
    const movedTree = {
      entries: [
        { path: "archive", type: "directory" as const, hidden: false },
        {
          path: "archive/note.md",
          type: "file" as const,
          hidden: false,
          size: 10,
        },
        {
          path: "archive/day.md",
          type: "file" as const,
          hidden: false,
          size: 8,
        },
        { path: "notes", type: "directory" as const, hidden: false },
      ],
    };
    const partialTree = {
      entries: [
        { path: "archive", type: "directory" as const, hidden: false },
        {
          path: "archive/day.md",
          type: "file" as const,
          hidden: false,
          size: 8,
        },
        { path: "notes", type: "directory" as const, hidden: false },
        {
          path: "note.md",
          type: "file" as const,
          hidden: false,
          size: 10,
        },
      ],
    };
    const getTree = vi
      .fn<BrowserApi["getTree"]>()
      .mockResolvedValueOnce(tree)
      .mockResolvedValueOnce(movedTree)
      .mockResolvedValue(partialTree);
    const moveEntries = vi.fn(async (request) => ({
      ...operationResult(
        request.operationId,
        "batch_move",
        request.moves[0]?.destinationPath ?? "",
      ),
      movedEntries: request.moves,
    }));
    render(
      <App
        api={createApi({
          getTree,
          moveEntries,
          undoOperation: async () => {
            throw { code: "batch_undo_partial" };
          },
        })}
      />,
    );
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を移動" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "移動先フォルダー" }),
      { target: { value: "archive" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "2項目を移動" }));
    await waitFor(() => expect(moveEntries).toHaveBeenCalledOnce());
    await waitFor(() => expect(getTree).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("button", { name: "移動を元に戻す" }));

    await waitFor(() => expect(getTree).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "一括移動を元に戻す操作が一部だけ完了しました。",
    );
    expect(screen.getByRole("treeitem", { name: "note.md" })).toBeVisible();
    expect(
      screen.getByRole("treeitem", { name: "day.md" }).parentElement
        ?.parentElement,
    ).toHaveAttribute("aria-label", "archive");
  });

  test("closes the active document when a partial batch Undo cannot refresh the tree", async () => {
    const initialTree = {
      entries: [
        ...tree.entries,
        { path: "index.md", type: "file" as const, hidden: false, size: 5 },
      ],
    };
    const movedTree = {
      entries: [
        { path: "archive", type: "directory" as const, hidden: false },
        {
          path: "archive/note.md",
          type: "file" as const,
          hidden: false,
          size: 10,
        },
        {
          path: "archive/day.md",
          type: "file" as const,
          hidden: false,
          size: 8,
        },
        { path: "notes", type: "directory" as const, hidden: false },
        { path: "index.md", type: "file" as const, hidden: false, size: 5 },
      ],
    };
    const getTree = vi
      .fn<BrowserApi["getTree"]>()
      .mockResolvedValueOnce(initialTree)
      .mockResolvedValueOnce(movedTree)
      .mockRejectedValue(new Error("offline"));
    const moveEntries = vi.fn(async (request) => ({
      ...operationResult(
        request.operationId,
        "batch_move",
        request.moves[0]?.destinationPath ?? "",
      ),
      movedEntries: request.moves,
    }));
    render(
      <App
        api={createApi({
          getTree,
          moveEntries,
          undoOperation: async () => {
            throw { code: "batch_undo_partial" };
          },
        })}
      />,
    );
    await settleEffects();

    const index = screen.getByRole("treeitem", { name: "index.md" });
    fireEvent.click(index);
    await screen.findByRole("textbox", { name: "本文エディター" });
    fireEvent.click(index, { ctrlKey: true });
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を移動" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "移動先フォルダー" }),
      { target: { value: "archive" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "2項目を移動" }));
    await waitFor(() => expect(getTree).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("button", { name: "移動を元に戻す" }));

    await waitFor(() => expect(getTree).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "一括移動を元に戻す操作が一部だけ完了しました。ファイル一覧を更新できなかった",
    );
    expect(
      screen.queryByRole("textbox", { name: "本文エディター" }),
    ).toBeNull();
  });

  test("leaves selected entries already in the batch destination in place", async () => {
    const batches: Parameters<BrowserApi["moveEntries"]>[0][] = [];
    const api = createApi({
      moveEntries: async (request) => {
        batches.push(request);
        return {
          ...operationResult(
            request.operationId,
            "batch_move",
            request.moves[0]?.destinationPath ?? "",
          ),
          movedEntries: request.moves,
        };
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を移動" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "移動先フォルダー" }),
      { target: { value: "notes" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "2項目を移動" }));

    await waitFor(() => expect(batches).toHaveLength(1));
    expect(batches[0]?.moves).toEqual([
      { sourcePath: "note.md", destinationPath: "notes/note.md" },
    ]);
  });

  test("delegates batch rollback to the aggregate server operation", async () => {
    const moveEntries = vi.fn(async () => {
      throw new Error("move failed");
    });
    const undoOperation = vi.fn(async (request) =>
      operationResult(request.operationId, "undo", "note.md"),
    );
    render(<App api={createApi({ moveEntries, undoOperation })} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を移動" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "移動先フォルダー" }),
      { target: { value: "archive" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "2項目を移動" }));

    await waitFor(() => expect(moveEntries).toHaveBeenCalledOnce());
    expect(undoOperation).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "操作を完了できませんでした。",
    );
  });

  test("refreshes the Explorer after a partial aggregate batch move", async () => {
    const getTree = vi
      .fn<BrowserApi["getTree"]>()
      .mockResolvedValueOnce(tree)
      .mockResolvedValue({
        entries: [
          { path: "archive", type: "directory", hidden: false },
          {
            path: "archive/note.md",
            type: "file",
            hidden: false,
            size: 10,
          },
          { path: "notes", type: "directory", hidden: false },
          {
            path: "notes/day.md",
            type: "file",
            hidden: false,
            size: 8,
          },
        ],
      });
    render(
      <App
        api={createApi({
          getTree,
          moveEntries: async () => {
            throw { code: "batch_move_partial" };
          },
        })}
      />,
    );
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を移動" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "移動先フォルダー" }),
      { target: { value: "archive" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "2項目を移動" }));

    await waitFor(() => expect(getTree).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "一括移動の一部だけが完了し、元に戻せませんでした。",
    );
    await waitFor(() => {
      const movedNote = screen.getByRole("treeitem", { name: "note.md" });
      expect(movedNote.parentElement).toHaveAttribute("role", "group");
      expect(movedNote.parentElement?.parentElement).toHaveAttribute(
        "aria-label",
        "archive",
      );
    });
  });

  test("reloads the active document after a partial aggregate batch move", async () => {
    const initialTree = {
      entries: [
        ...tree.entries,
        { path: "index.md", type: "file" as const, hidden: false, size: 5 },
      ],
    };
    const partialTree = {
      entries: [
        { path: "archive", type: "directory" as const, hidden: false },
        {
          path: "archive/note.md",
          type: "file" as const,
          hidden: false,
          size: 10,
        },
        { path: "notes", type: "directory" as const, hidden: false },
        {
          path: "notes/day.md",
          type: "file" as const,
          hidden: false,
          size: 8,
        },
        { path: "index.md", type: "file" as const, hidden: false, size: 9 },
      ],
    };
    const getTree = vi
      .fn<BrowserApi["getTree"]>()
      .mockResolvedValueOnce(initialTree)
      .mockResolvedValue(partialTree);
    let readCount = 0;
    const readFile = vi.fn<BrowserApi["readFile"]>(async (path) => {
      readCount += 1;
      const content =
        path === "index.md" && readCount > 1
          ? "canonical links"
          : "stale links";
      return {
        kind: "text",
        content,
        revision: `revision-${readCount}`,
        size: content.length,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      };
    });
    render(
      <App
        api={createApi({
          getTree,
          readFile,
          moveEntries: async () => {
            throw { code: "batch_move_partial" };
          },
        })}
      />,
    );
    await settleEffects();

    const index = screen.getByRole("treeitem", { name: "index.md" });
    fireEvent.click(index);
    await waitFor(() => expect(readFile).toHaveBeenCalledOnce());
    const editor = await screen.findByRole("textbox", {
      name: "本文エディター",
    });
    expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
      "stale links",
    );
    fireEvent.click(index, { ctrlKey: true });
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目を移動" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "移動先フォルダー" }),
      { target: { value: "archive" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "2項目を移動" }));

    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
        "canonical links",
      ),
    );
  });

  test("confirms selected Trash entries before executing and offers one Undo for the batch", async () => {
    const trashEntries = vi.fn(async () => ({
      ...operationResult("completed-batch-trash", "batch_trash", "note.md"),
      trashedEntries: [
        {
          trashId: "trash-0",
          originalPath: "note.md",
          revision: "revision-0",
        },
        {
          trashId: "trash-1",
          originalPath: "notes/day.md",
          revision: "revision-1",
        },
      ],
    }));
    const undoOperation = vi.fn(createApi().undoOperation);
    render(<App api={createApi({ trashEntries, undoOperation })} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目をごみ箱へ移動" },
      ),
    );
    expect(trashEntries).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "2項目をごみ箱へ移動する" }),
    );

    await waitFor(() => expect(trashEntries).toHaveBeenCalledOnce());
    expect(trashEntries).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [{ path: "note.md" }, { path: "notes/day.md" }],
      }),
    );
    expect(
      await screen.findByText(
        "取り消し対象: 一括ごみ箱 — note.md、notes/day.md",
      ),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
    );

    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOperationId: "completed-batch-trash",
      }),
      ["note.md", "notes/day.md"],
    );
  });

  test("identifies a partial batch Trash Undo without calling it a move", async () => {
    const trashEntries = vi.fn(async () => ({
      ...operationResult("partial-batch-trash", "batch_trash", "note.md"),
      trashedEntries: [],
    }));
    const undoOperation = vi.fn(async () => {
      throw { code: "batch_undo_partial" };
    });
    render(<App api={createApi({ trashEntries, undoOperation })} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目をごみ箱へ移動" },
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "2項目をごみ箱へ移動する" }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "ファイル操作を元に戻す",
      }),
    );

    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "一括ごみ箱を元に戻す操作が一部だけ完了しました。",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("一括移動");
  });

  describe.each([false, true])("Trash result notice, batch=%s", (batch) => {
    const queuedText = batch
      ? "2項目のごみ箱への移動を端末に保持しました。送信前なら元に戻せます。再接続後に同期します。"
      : "ごみ箱への移動を端末に保持しました。送信前なら元に戻せます。再接続後に同期します。";
    const settledText = {
      confirmed: batch
        ? "2項目をごみ箱へ移動しました。"
        : "ごみ箱へ移動しました。",
      rejected: `${batch ? "note.md、notes/day.md" : "note.md"} の確認した版とサーバーの状態が一致しないため、ごみ箱への移動を停止しました。最新の一覧を確認してから、もう一度ごみ箱へ移動してください。`,
      conflicted: `${batch ? "note.md、notes/day.md" : "note.md"} の確認した版とサーバーの状態が一致しないため、ごみ箱への移動を停止しました。競合しているファイルを開いて版を選んでから、もう一度ごみ箱へ移動してください。`,
    };

    async function startTrash() {
      const started = Promise.withResolvers<string>();
      const answer = Promise.withResolvers<void>();
      const trash = async (operationId: string) => {
        started.resolve(operationId);
        await answer.promise;
        return {
          ...operationResult(
            operationId,
            batch ? "batch_trash" : "trash",
            "note.md",
          ),
          queued: true,
        };
      };
      const undoOperation = vi.fn<BrowserApi["undoOperation"]>(
        async (request) =>
          operationResult(request.operationId, "undo", "note.md"),
      );
      const api = createApi({
        trashEntry: ({ operationId }) => trash(operationId),
        trashEntries: ({ operationId }) => trash(operationId),
        undoOperation,
      });
      const sync = {
        enqueueDraft: async () => undefined,
        flushDrafts: async () => undefined,
        state: {
          status: "synced" as const,
          persistentStorage: true,
          pendingCount: 0,
          conflicts: [],
        },
      };
      const view = render(<App api={api} sync={sync} />);
      await settleEffects();
      const note = screen.getByRole("treeitem", { name: "note.md" });
      if (batch) {
        fireEvent.click(note, { ctrlKey: true });
        fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
          ctrlKey: true,
        });
      }
      fireEvent.contextMenu(note);
      fireEvent.click(
        screen.getByRole("menuitem", {
          name: batch ? "選択項目をごみ箱へ移動" : "ごみ箱へ移動",
        }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: batch ? "2項目をごみ箱へ移動する" : "ごみ箱へ移動する",
        }),
      );
      const operationId = await started.promise;
      const settle = async (outcome: keyof typeof settledText) => {
        const trash = {
          operationId,
          paths: batch ? ["note.md", "notes/day.md"] : ["note.md"],
        };
        view.rerender(
          <App
            api={api}
            sync={{
              ...sync,
              state: {
                ...sync.state,
                ...(outcome === "confirmed"
                  ? { confirmedTrash: { ...trash, batch } }
                  : {
                      rejectedTrash: {
                        ...trash,
                        conflict: outcome === "conflicted",
                      },
                    }),
              },
            }}
          />,
        );
        await settleEffects();
      };
      const finish = async () => {
        await act(async () => answer.resolve());
        await waitFor(() =>
          expect(
            screen.queryByRole("dialog", { name: /ごみ箱/ }),
          ).not.toBeInTheDocument(),
        );
        await settleEffects();
      };
      return { operationId, settle, finish, undoOperation };
    }

    test.each(["confirmed", "rejected", "conflicted"] as const)(
      "keeps the %s result that sync reported first",
      async (outcome) => {
        const { settle, finish, operationId, undoOperation } =
          await startTrash();
        await settle(outcome);
        await finish();
        expect(screen.getByText(settledText[outcome])).toBeVisible();
        expect(screen.queryByText(queuedText)).toBeNull();
        const undo = { name: "ファイル操作を元に戻す" };
        if (outcome !== "confirmed") {
          expect(screen.queryByRole("button", undo)).toBeNull();
          return;
        }
        fireEvent.click(screen.getByRole("button", undo));
        await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
        expect(undoOperation.mock.calls[0]?.[0].targetOperationId).toBe(
          operationId,
        );
      },
    );

    test.each(["confirmed", "rejected", "conflicted"] as const)(
      "replaces the pending notice once sync reports the %s result",
      async (outcome) => {
        const { settle, finish } = await startTrash();
        await finish();
        expect(screen.getByText(queuedText)).toBeVisible();
        await settle(outcome);
        expect(screen.getByText(settledText[outcome])).toBeVisible();
        expect(screen.queryByText(queuedText)).toBeNull();
      },
    );
  });

  describe.each(["paste", "paste several", "duplicate"] as const)(
    "copy result notice, %s",
    (kind) => {
      const queuedText = "複製を端末に保持しました。再接続後に同期します。";
      const paths =
        kind === "paste several"
          ? ["archive/note.md", "archive/day.md"]
          : [kind === "paste" ? "archive/note.md" : "copied.md"];
      const settledText = {
        confirmed: `${paths.length}項目を複製しました。`,
        rejected:
          "複製先に同名の項目があるため、複製を保留しています。保存したローカル版を保持しています。複製後に編集していなければ保留を取り消せます。",
      };

      async function startCopy() {
        const started = Promise.withResolvers<string>();
        const answer = Promise.withResolvers<void>();
        const copy = async (operationId: string) => {
          started.resolve(operationId);
          await answer.promise;
          return {
            ...operationResult(operationId, "duplicate", paths[0] ?? ""),
            queued: true,
          };
        };
        const undoOperation = vi.fn<BrowserApi["undoOperation"]>(
          async (request) =>
            operationResult(request.operationId, "undo", paths[0] ?? ""),
        );
        const tree = await createApi().getTree();
        const api = createApi({
          getTree: async () => ({
            ...tree,
            entries: [
              ...tree.entries,
              { path: "archive", type: "directory" as const, hidden: false },
            ],
          }),
          duplicateEntry: ({ operationId }) => copy(operationId),
          duplicateEntries: ({ operationId }) => copy(operationId),
          undoOperation,
        });
        const sync = {
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "synced" as const,
            persistentStorage: true,
            pendingCount: 0,
            conflicts: [],
          },
        };
        const view = render(<App api={api} sync={sync} />);
        await settleEffects();
        const note = screen.getByRole("treeitem", { name: "note.md" });
        if (kind === "duplicate") {
          fireEvent.contextMenu(note);
          fireEvent.click(screen.getByRole("menuitem", { name: "複製" }));
          const dialog = within(screen.getByRole("dialog"));
          fireEvent.change(dialog.getByRole("textbox"), {
            target: { value: "copied.md" },
          });
          fireEvent.click(dialog.getByRole("button", { name: "複製" }));
        } else {
          if (kind === "paste several") {
            fireEvent.click(note, { ctrlKey: true });
            fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
              ctrlKey: true,
            });
          }
          fireEvent.contextMenu(note);
          fireEvent.click(
            screen.getByRole("menuitem", {
              name: kind === "paste" ? "コピー" : "選択項目をコピー",
            }),
          );
          fireEvent.click(
            openEntryActions("archive").getByRole("menuitem", {
              name: "貼り付け",
            }),
          );
        }
        const operationId = await started.promise;
        const copyKind =
          kind === "paste several" ? ("batch" as const) : ("single" as const);
        const settle = async (outcome: keyof typeof settledText) => {
          const copied = { operationId, paths, copy: copyKind };
          view.rerender(
            <App
              api={api}
              sync={{
                ...sync,
                state: {
                  ...sync.state,
                  ...(outcome === "confirmed"
                    ? { confirmedUploadBatch: copied }
                    : { rejectedCopy: copied, pendingCopy: copied }),
                },
              }}
            />,
          );
          await settleEffects();
        };
        const finish = async () => {
          await act(async () => answer.resolve());
          await settleEffects();
        };
        return { operationId, settle, finish, undoOperation };
      }

      test.each(["confirmed", "rejected"] as const)(
        "keeps the %s result that sync reported first",
        async (outcome) => {
          const { settle, finish, operationId, undoOperation } =
            await startCopy();
          await settle(outcome);
          await finish();
          expect(screen.getByText(settledText[outcome])).toBeVisible();
          expect(screen.queryByText(queuedText)).toBeNull();
          fireEvent.click(
            screen.getByRole("button", { name: "ファイル操作を元に戻す" }),
          );
          await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
          expect(undoOperation.mock.calls[0]?.[0].targetOperationId).toBe(
            operationId,
          );
        },
      );

      test.each(["confirmed", "rejected"] as const)(
        "replaces the pending notice once sync reports the %s result",
        async (outcome) => {
          const { settle, finish } = await startCopy();
          await finish();
          expect(screen.getByText(queuedText)).toBeVisible();
          await settle(outcome);
          expect(screen.getByText(settledText[outcome])).toBeVisible();
          expect(screen.queryByText(queuedText)).toBeNull();
        },
      );
    },
  );

  test("keeps the result of an upload that sync confirmed while the list refreshed", async () => {
    const started = Promise.withResolvers<string>();
    const listed = Promise.withResolvers<void>();
    let uploading = false;
    const base = createApi();
    const api = createApi({
      getCachedTree: async () => {
        if (uploading) await listed.promise;
        return base.getTree();
      },
      uploadFiles: async ({ operationId }) => {
        uploading = true;
        started.resolve(operationId);
        return {
          ...operationResult(operationId, "batch_upload", "notes/up.txt"),
          queued: true,
        };
      },
    });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      state: {
        status: "synced" as const,
        persistentStorage: true,
        pendingCount: 0,
        conflicts: [],
      },
    };
    const view = render(<App api={api} sync={sync} />);
    await settleEffects();
    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ファイルをアップロード",
      }),
    );
    fireEvent.change(
      screen.getByLabelText("ファイル一覧へファイルをアップロード"),
      { target: { files: [new File(["up"], "up.txt")] } },
    );
    const operationId = await started.promise;
    await settleEffects();
    view.rerender(
      <App
        api={api}
        sync={{
          ...sync,
          state: {
            ...sync.state,
            confirmedUploadBatch: { operationId, paths: ["notes/up.txt"] },
          },
        }}
      />,
    );
    await settleEffects();
    await act(async () => listed.resolve());
    await settleEffects();
    expect(
      screen.getByText("notes に1件のファイルをアップロードしました。"),
    ).toBeVisible();
  });

  test("leaves failed batch Trash compensation to the server", async () => {
    const trashEntry = vi.fn(createApi().trashEntry);
    const restoreTrash = vi.fn(createApi().restoreTrash);
    const trashEntries = vi.fn(async () => {
      throw new Error("trash failed");
    });
    render(<App api={createApi({ trashEntry, trashEntries, restoreTrash })} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
      ctrlKey: true,
    });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目をごみ箱へ移動" },
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "2項目をごみ箱へ移動する" }),
    );

    await waitFor(() => expect(trashEntries).toHaveBeenCalledOnce());
    expect(trashEntry).not.toHaveBeenCalled();
    expect(restoreTrash).not.toHaveBeenCalled();
  });

  test("keeps the open document when another path in a delayed batch Trash is missing", async () => {
    const trashEntries = vi.fn<BrowserApi["trashEntries"]>(async (request) => {
      throw new PendingMutationError(request.operationId);
    });
    const api = createApi({ trashEntries });
    const sync = {
      enqueueDraft: async () => undefined,
      flushDrafts: async () => undefined,
      state: {
        status: "synced" as const,
        persistentStorage: true,
        pendingCount: 0,
        conflicts: [],
      },
    };
    const rendered = render(<App api={api} sync={sync} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await screen.findByRole("textbox", { name: "本文エディター" });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "選択項目をごみ箱へ移動" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "2項目をごみ箱へ移動する" }),
    );
    await screen.findByText(ja.app.operationUnconfirmed);
    const { operationId, items } = trashEntries.mock.calls[0][0];
    rendered.rerender(
      <App
        api={api}
        sync={{
          ...sync,
          state: {
            ...sync.state,
            serverRequests: [
              {
                operationId,
                kind: "trashEntries",
                status: "rejected",
                createdAt: 1,
                paths: items.map((item) => item.path),
                code: "vault_path_not_found",
              },
            ],
          },
        }}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      ja.app.operationFailed,
    );
    expect(screen.getByRole("tab", { name: "note.md" })).toBeInTheDocument();
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toBeInTheDocument();
  });

  test("refreshes authoritative state after a partial batch Trash", async () => {
    const trashEntries = vi.fn(async () => {
      throw { code: "batch_trash_partial" };
    });
    const getTree = vi
      .fn<BrowserApi["getTree"]>()
      .mockResolvedValueOnce(tree)
      .mockResolvedValue({
        entries: tree.entries.filter((entry) => entry.path !== "note.md"),
      });
    render(<App api={createApi({ getTree, trashEntries })} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await screen.findByRole("textbox", { name: "本文エディター" });
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }), {
      ctrlKey: true,
    });
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "day.md" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
        "menuitem",
        { name: "選択項目をごみ箱へ移動" },
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "2項目をごみ箱へ移動する" }),
    );

    await waitFor(() => expect(trashEntries).toHaveBeenCalledOnce());
    await waitFor(() => expect(getTree).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "一括ごみ箱の一部だけが完了し、元の場所へ戻せませんでした。",
    );
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "note.md" })).toBeNull(),
    );
    expect(
      screen.queryByRole("textbox", { name: "本文エディター" }),
    ).toBeNull();
  });

  test("downloads a selected folder and file in one ZIP", async () => {
    const { Blob: NativeBlob } = await import("node:buffer");
    vi.stubGlobal("Blob", NativeBlob);
    const api = createApi();
    const transport = new BrowserSyncTransport(api);
    const zipRequested = Promise.withResolvers<void>();
    const releaseZip = Promise.withResolvers<void>();
    let background: ReturnType<BrowserSyncTransport["listEntries"]> | undefined;
    let backgroundFinished = false;
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    const fetchFile = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) => {
        background ??= transport.listEntries().then((entries) => {
          backgroundFinished = true;
          return entries;
        });
        zipRequested.resolve();
        await releaseZip.promise;
        return new Response(String(url));
      });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let serial = 0;
    const createUrl = vi.fn((_blob: Blob) => `blob:download-${++serial}`);
    URL.createObjectURL = createUrl;
    URL.revokeObjectURL = vi.fn();
    try {
      render(
        <App
          api={api}
          sync={{
            enqueueDraft: async () => {},
            flushDrafts: async () => {},
            withForegroundDownload: (operation) =>
              transport.withForegroundDownload(operation),
          }}
        />,
      );
      await settleEffects();

      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }), {
        ctrlKey: true,
      });
      fireEvent.click(screen.getByRole("treeitem", { name: "notes" }), {
        ctrlKey: true,
      });
      fireEvent.contextMenu(screen.getByRole("treeitem", { name: "notes" }));
      fireEvent.click(
        within(screen.getByRole("menu", { name: "2項目 の操作" })).getByRole(
          "menuitem",
          { name: "選択項目をダウンロード" },
        ),
      );

      await zipRequested.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(backgroundFinished).toBe(false);
      releaseZip.resolve();
      await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1));
      expect(
        anchorClick.mock.instances.map((instance) =>
          (instance as HTMLAnchorElement).getAttribute("href"),
        ),
      ).toEqual(["blob:download-1"]);
      expect(anchorClick.mock.instances[0]).toHaveAttribute(
        "download",
        "slate-selection.zip",
      );
      const blob = createUrl.mock.calls[0]?.[0];
      expect(blob).toBeDefined();
      if (!blob) throw new Error("Missing downloaded ZIP");
      const reader = new ZipReader(new BlobReader(blob));
      const files = await reader.getEntries();
      expect(files.map((file) => file.filename).sort()).toEqual([
        "note.md",
        "notes/",
        "notes/day.md",
      ]);
      for (const file of files) {
        if (!file.directory)
          expect(await file.getData(new TextWriter())).toBe(
            `/api/v1/content?path=${encodeURIComponent(file.filename)}`,
          );
      }
      await reader.close();
      expect(await background).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: "note.md" })]),
      );
    } finally {
      releaseZip.resolve();
      await background;
      anchorClick.mockRestore();
      fetchFile.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      vi.unstubAllGlobals();
    }
  });

  test("shows the original Explorer drop error when no operation dialog is open", async () => {
    const api = createApi({
      previewMove: async () => {
        throw new Error("preview failed");
      },
    });
    render(<App api={api} />);
    await settleEffects();
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };

    fireEvent.dragStart(screen.getByRole("treeitem", { name: "note.md" }), {
      dataTransfer,
    });
    const destination = screen.getByRole("treeitem", { name: "notes" });
    fireEvent.dragOver(destination, { dataTransfer });
    fireEvent.drop(destination, { dataTransfer });

    expect(
      await screen.findByText("操作を完了できませんでした。"),
    ).toBeVisible();
  });

  test("preserves the drop destination while confirming affected links", async () => {
    const api = createApi();
    const previewMove = vi.fn(async (request) => ({
      ...(await api.previewMove(request)),
      totalOccurrences: 1,
      files: [
        {
          path: "notes/day.md",
          movedPath: "notes/day.md",
          rewrites: [
            {
              kind: "wiki" as const,
              oldTarget: "note",
              newTarget: "notes/note",
              occurrences: 1,
            },
          ],
        },
      ],
    }));
    const moveEntry = vi.fn(api.moveEntry);
    render(<App api={createApi({ previewMove, moveEntry })} />);
    await settleEffects();
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
    };
    fireEvent.dragStart(screen.getByRole("treeitem", { name: "note.md" }), {
      dataTransfer,
    });
    const destination = screen.getByRole("treeitem", { name: "notes" });
    fireEvent.dragOver(destination, { dataTransfer });
    fireEvent.drop(destination, { dataTransfer });

    const dialog = await screen.findByRole("dialog", {
      name: "名前変更・移動",
    });
    expect(
      within(dialog).getByRole("textbox", { name: "移動先のパス" }),
    ).toHaveValue("notes/note.md");
    expect(within(dialog).getByText("note → notes/note")).toBeVisible();
    expect(moveEntry).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "リンクを更新して移動" }),
    );
    await waitFor(() =>
      expect(moveEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          sourcePath: "note.md",
          destinationPath: "notes/note.md",
          confirmationId: "00000000-0000-4000-8000-000000000001",
        }),
      ),
    );
    expect(previewMove).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "名前変更・移動" }),
      ).toBeNull(),
    );
  });

  test.each(["note.md", "notes"])(
    "closes an unchanged move without submitting a mutation: %s",
    async (path) => {
      const previewMove = vi.fn(createApi().previewMove);
      const moveEntry = vi.fn(createApi().moveEntry);
      render(<App api={createApi({ previewMove, moveEntry })} />);
      await settleEffects();

      fireEvent.click(
        openEntryActions(path).getByRole("menuitem", {
          name: "名前変更・移動",
        }),
      );
      expect(screen.getByRole("textbox", { name: "移動先のパス" })).toHaveValue(
        path,
      );
      fireEvent.click(screen.getByRole("button", { name: "移動" }));

      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "名前変更・移動" }),
        ).toBeNull(),
      );
      expect(previewMove).not.toHaveBeenCalled();
      expect(moveEntry).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: "移動を元に戻す" }),
      ).toBeNull();
    },
  );

  test("clears a move collision when the destination is edited", async () => {
    const previewMove = vi.fn(async () => {
      throw new ApiError(409, "destination_exists");
    });
    render(<App api={createApi({ previewMove })} />);
    await settleEffects();
    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "notes/day.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    expect(await screen.findByText(/同じ名前の項目があります/)).toBeVisible();

    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "moved.md" },
    });
    expect(screen.queryByText(/同じ名前の項目があります/)).toBeNull();
  });

  test("shows affected links and waits for explicit confirmation before moving", async () => {
    const previewMove = vi.fn(async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000002",
      expiresAt: "2026-08-28T01:07:03.000Z",
      sourcePath: request.sourcePath,
      destinationPath: request.destinationPath,
      totalOccurrences: 2,
      files: [
        {
          path: "index.md",
          movedPath: "index.md",
          rewrites: [
            {
              kind: "markdown" as const,
              oldTarget: "note.md",
              newTarget: "moved.md",
              occurrences: 1,
            },
            {
              kind: "wiki" as const,
              oldTarget: "note",
              newTarget: "moved",
              occurrences: 1,
            },
          ],
        },
      ],
    }));
    const moveEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "move", request.destinationPath),
    );
    const undoOperation = vi.fn(async (request) =>
      operationResult(request.operationId, "undo", "note.md"),
    );
    render(<App api={createApi({ previewMove, moveEntry, undoOperation })} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "moved.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));

    await waitFor(() => expect(previewMove).toHaveBeenCalledOnce());
    expect(moveEntry).not.toHaveBeenCalled();
    expect(await screen.findByText("2件のリンクを更新します")).toBeVisible();
    expect(screen.getByText("index.md")).toBeVisible();
    expect(screen.getByText("note.md → moved.md")).toBeVisible();
    expect(screen.getByText("note → moved")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "リンクを更新して移動" }),
    );
    await waitFor(() => expect(moveEntry).toHaveBeenCalledOnce());
    expect(moveEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sourcePath: "note.md",
        destinationPath: "moved.md",
        confirmationId: "00000000-0000-4000-8000-000000000002",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "移動を元に戻す" }));
    await waitFor(() => expect(undoOperation).toHaveBeenCalledOnce());
    expect(undoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOperationId: moveEntry.mock.calls[0]?.[0].operationId,
      }),
      expect.any(Array),
    );
  });

  test("discards an expired move confirmation and obtains a fresh preview", async () => {
    let previewCount = 0;
    const previewMove = vi.fn(async (request) => {
      previewCount += 1;
      return {
        confirmationId: `00000000-0000-4000-8000-${String(previewCount).padStart(12, "0")}`,
        expiresAt: "2026-08-28T01:07:03.000Z",
        sourcePath: request.sourcePath,
        destinationPath: request.destinationPath,
        totalOccurrences: 1,
        files: [
          {
            path: "index.md",
            movedPath: "index.md",
            rewrites: [
              {
                kind: "wiki" as const,
                oldTarget: "note",
                newTarget: "moved",
                occurrences: 1,
              },
            ],
          },
        ],
      };
    });
    const moveEntry = vi.fn(async (request) => {
      if (moveEntry.mock.calls.length === 1) {
        throw { status: 409, code: "confirmation_expired" };
      }
      return operationResult(
        request.operationId,
        "move",
        request.destinationPath,
      );
    });
    render(<App api={createApi({ previewMove, moveEntry })} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "moved.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await screen.findByText("1件のリンクを更新します");
    fireEvent.click(
      screen.getByRole("button", { name: "リンクを更新して移動" }),
    );

    await waitFor(() => expect(moveEntry).toHaveBeenCalledOnce());
    expect(screen.getByRole("alert")).toHaveTextContent(
      "移動の確認期限が切れました。もう一度確認してください。",
    );
    expect(
      screen.queryByRole("button", { name: "リンクを更新して移動" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await waitFor(() => expect(previewMove).toHaveBeenCalledTimes(2));
    fireEvent.click(
      screen.getByRole("button", { name: "リンクを更新して移動" }),
    );
    await waitFor(() => expect(moveEntry).toHaveBeenCalledTimes(2));
    expect(moveEntry.mock.calls[1]?.[0]).toMatchObject({
      confirmationId: "00000000-0000-4000-8000-000000000002",
    });
  });

  test("acknowledges a pending move immediately and submits it only once", async () => {
    const pendingPreview =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["previewMove"]>>>();
    const pendingMove =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["moveEntry"]>>>();
    const previewMove = vi.fn(() => pendingPreview.promise);
    const moveEntry = vi.fn(() => pendingMove.promise);
    render(
      <App
        api={createApi({
          previewMove,
          moveEntry,
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    const destination = screen.getByRole("textbox", { name: "移動先のパス" });
    fireEvent.change(destination, { target: { value: "moved.md" } });
    const submit = screen.getByRole("button", { name: "移動" });
    fireEvent.click(submit);
    expect(submit).toHaveAccessibleName("処理中…");
    expect(submit).toBeDisabled();
    expect(destination).toBeDisabled();
    fireEvent.submit(submit.closest("form") as HTMLFormElement);
    expect(previewMove).toHaveBeenCalledOnce();
    expect(moveEntry).not.toHaveBeenCalled();
    pendingPreview.resolve({
      confirmationId: "00000000-0000-4000-8000-000000000009",
      expiresAt: "2026-08-28T01:07:03.000Z",
      sourcePath: "note.md",
      destinationPath: "moved.md",
      totalOccurrences: 1,
      files: [
        {
          path: "index.md",
          movedPath: "index.md",
          rewrites: [
            {
              kind: "wiki" as const,
              oldTarget: "note",
              newTarget: "moved",
              occurrences: 1,
            },
          ],
        },
      ],
    });
    const confirm = await screen.findByRole("button", {
      name: "リンクを更新して移動",
    });
    expect(destination).toBeEnabled();
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expect(moveEntry).toHaveBeenCalledOnce();
    expect(confirm).toHaveAccessibleName("処理中…");
    expect(confirm).toBeDisabled();
    expect(destination).toBeDisabled();
    pendingMove.resolve(operationResult("move-once", "move", "moved.md"));
    await settleEffects();
    expect(screen.queryByRole("dialog", { name: "名前変更・移動" })).toBeNull();
  });

  test("keeps a committed move successful when a rewritten open file cannot be reloaded", async () => {
    let readCount = 0;
    const previewMove = vi.fn(async (request) => ({
      confirmationId: "00000000-0000-4000-8000-000000000004",
      expiresAt: "2026-08-28T01:07:03.000Z",
      sourcePath: request.sourcePath,
      destinationPath: request.destinationPath,
      totalOccurrences: 1,
      files: [
        {
          path: "note.md",
          movedPath: "note.md",
          rewrites: [
            {
              kind: "markdown" as const,
              oldTarget: "notes/day.md",
              newTarget: "archive/day.md",
              occurrences: 1,
            },
          ],
        },
      ],
    }));
    const moveEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "move", request.destinationPath),
    );
    render(
      <App
        api={createApi({
          previewMove,
          moveEntry,
          readFile: async () => {
            readCount += 1;
            if (readCount > 1) throw new Error("reload failed");
            return {
              kind: "text",
              content: "[Day](notes/day.md)",
              revision: "revision-1",
              size: 19,
              encoding: "utf-8",
              bom: false,
              newline: "lf",
            };
          },
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    fireEvent.click(
      openEntryActions("day.md").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "archive/day.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await screen.findByText("1件のリンクを更新します");
    fireEvent.click(
      screen.getByRole("button", { name: "リンクを更新して移動" }),
    );

    await waitFor(() => expect(moveEntry).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "名前変更・移動" }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole("button", { name: "移動を元に戻す" }),
    ).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "移動は完了しましたが、更新したファイルを再読み込みできませんでした。",
    );
  });

  test("explains when unresolved local work blocks a move", async () => {
    const api = createApi({
      moveEntry: async () => {
        throw new Error("move_blocked_by_unsynced_work");
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      openEntryActions("note.md").getByRole("menuitem", {
        name: "名前変更・移動",
      }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "移動先のパス" }), {
      target: { value: "moved.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));
    await settleEffects();

    expect(screen.getByRole("alert")).toHaveTextContent(
      "未解決のローカル編集があるため、移動を中止しました。",
    );
  });

  test("aborts Trash of a selected parent when its pending save errors", async () => {
    const saves: Parameters<BrowserApi["saveText"]>[0][] = [];
    const trashes: Parameters<BrowserApi["trashEntry"]>[0][] = [];
    const api = createApi({
      saveText: async (request) => {
        saves.push(request);
        throw new Error("network unavailable");
      },
      trashEntry: async (request) => {
        trashes.push(request);
        return operationResult(request.operationId, "trash", request.path);
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "dirty trash" },
      });
    });

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ごみ箱へ移動",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));
    await settleEffects();

    expect(saves).toHaveLength(1);
    expect(trashes).toHaveLength(0);
    expect(screen.getByText("notes/day.md")).toBeVisible();
    expect(
      screen.getByText("保存できなかったため、ごみ箱への移動を中止しました。"),
    ).toBeVisible();
  });

  test("closes a selected descendant only after its parent reaches Trash", async () => {
    let finishTrash:
      | ((result: ReturnType<typeof operationResult>) => void)
      | undefined;
    const api = createApi({
      trashEntry: () =>
        new Promise((resolve) => {
          finishTrash = resolve;
        }),
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();

    fireEvent.click(
      openEntryActions("notes").getByRole("menuitem", {
        name: "ごみ箱へ移動",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));
    await settleEffects();

    expect(screen.getByText("notes/day.md")).toBeVisible();

    await act(async () => {
      finishTrash?.(operationResult("trash-operation", "trash", "notes"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("ファイルを選択してください")).toBeVisible();
    expect(
      screen.queryByRole("textbox", { name: "本文エディター" }),
    ).toBeNull();
    expect(screen.queryByRole("tab", { name: "day.md" })).toBeNull();
  });

  test("selects and opens the adjacent tab after the active file reaches Trash", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();

    fireEvent.click(
      openEntryActions("day.md").getByRole("menuitem", {
        name: "ごみ箱へ移動",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "note.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(screen.queryByRole("tab", { name: "day.md" })).toBeNull();
    await waitFor(() => {
      expect(screen.getByText("note.md", { selector: "strong" })).toBeVisible();
      expect(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ).toBeVisible();
    });
  });

  test("continues scan polling after a transient failure and clears its error", async () => {
    vi.useFakeTimers();
    let polls = 0;
    const api: BrowserApi = {
      ...createApi(),
      getTree: async () => tree,
      readFile: async () => ({
        kind: "text",
        content: "available",
        revision: "revision-1",
        size: 9,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      getScanStatus: async () => {
        polls += 1;
        if (polls === 2) throw new Error("temporary scanner failure");
        if (polls >= 3) {
          return {
            ...scan,
            status: "complete",
            progress: { completed: 5, total: 5 },
            issues: [],
          };
        }
        return scan;
      },
      startScan: async () => scan,
      saveText: async (request) =>
        operationResult(request.operationId, "save", request.path, "saved"),
      createFile: async (request) =>
        operationResult(request.operationId, "create_file", request.path),
      createDirectory: async (request) =>
        operationResult(request.operationId, "create_directory", request.path),
      moveEntry: async (request) =>
        operationResult(request.operationId, "move", request.destinationPath),
      duplicateEntry: async (request) =>
        operationResult(
          request.operationId,
          "duplicate",
          request.destinationPath,
        ),
      trashEntry: async (request) =>
        operationResult(request.operationId, "trash", request.path),
    };
    render(<App api={api} />);
    await settleEffects();

    await act(async () => vi.advanceTimersByTime(1_000));
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "スキャン状態を更新できませんでした。",
    );

    await act(async () => vi.advanceTimersByTime(1_000));

    expect(screen.getByText("スキャン: 5 / 5")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("surfaces a quota failure separately from ordinary save states", async () => {
    const api = createApi();
    const view = render(
      <App
        api={api}
        sync={{
          draftStatus: "quota_error",
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "synced",
            persistentStorage: false,
            pendingCount: 0,
            conflicts: [],
          },
        }}
      />,
    );

    expect(screen.getByText("容量エラー")).toBeVisible();

    view.rerender(
      <App
        api={api}
        sync={{
          draftStatus: null,
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "offline",
            persistentStorage: false,
            pendingCount: 0,
            conflicts: [],
          },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Vault 全体を同期" }));
    expect(screen.getByText("オフライン")).toBeVisible();
  });

  test("explains how a stale-path draft remains recoverable", () => {
    render(
      <App
        api={createApi()}
        sync={{
          draftStatus: "stale_path_error",
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "synced",
            persistentStorage: true,
            pendingCount: 0,
            conflicts: [],
          },
        }}
      />,
    );

    expect(screen.getByText("復旧が必要")).toBeVisible();
    fireEvent.click(screen.getByLabelText(/現在の文書の保存状態/));
    expect(
      screen.getByText(
        "移動前の編集を復旧用に保持しました。ファイルを開き直して、復旧先を選んでください。",
      ),
    ).toBeVisible();
  });

  test("previews a persisted stale edit and exposes explicit reapply, copy, and confirmed discard actions", async () => {
    const recoverStaleMutation = vi.fn().mockResolvedValue({
      path: "copies/recovered.md",
      content: "literal kept across restart",
      revision: "revision-copy",
    });
    const discardStaleMutation = vi.fn().mockResolvedValue(undefined);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <App
        api={createApi()}
        sync={{
          draftStatus: "stale_path_error",
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          staleRecoveries: [
            {
              claimId: "draft:note.md",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "note.md",
              effectivePath: "note.md",
              content: "literal kept across restart",
              baseRevision: "revision-1",
              updatedAt: 1,
            },
          ],
          recoverStaleMutation,
          discardStaleMutation,
          state: {
            status: "synced",
            persistentStorage: true,
            pendingCount: 0,
            conflicts: [],
          },
        }}
      />,
    );
    await settleEffects();
    const recovery = screen.getByRole("region", {
      name: "移動前の編集 note.md",
    });

    fireEvent.click(
      within(recovery).getByRole("button", {
        name: "復旧内容をすべて表示",
      }),
    );
    expect(
      within(recovery).getByRole("textbox", { name: "復旧内容" }),
    ).toHaveValue("literal kept across restart");
    const destination = within(recovery).getByRole("textbox", {
      name: "コピー先のパス",
    });
    fireEvent.change(destination, { target: { value: "copies/recovered.md" } });
    fireEvent.click(
      within(recovery).getByRole("button", { name: "指定先へコピー" }),
    );
    await settleEffects();

    expect(recoverStaleMutation).toHaveBeenCalledWith({
      claimId: "draft:note.md",
      kind: "draft",
      mode: "copy",
      destinationPath: "copies/recovered.md",
    });
    expect(
      screen.getByText("copies/recovered.md", { selector: "strong" }),
    ).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveTextContent("literal kept across restart");

    fireEvent.click(within(recovery).getByRole("button", { name: "破棄" }));
    expect(discardStaleMutation).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    fireEvent.click(within(recovery).getByRole("button", { name: "破棄" }));
    await settleEffects();

    expect(confirm).toHaveBeenCalledWith(
      "この端末に保持した復旧用のデータを破棄します。この操作は取り消せません。",
    );
    expect(discardStaleMutation).toHaveBeenCalledWith("draft:note.md", "draft");
  });

  test.each([
    { actions: ["copy"] as const, canCopy: true },
    { actions: [] as const, canCopy: false },
  ])(
    "offers the supported recovery actions for a pending file operation ($actions)",
    async ({ actions, canCopy }) => {
      render(
        <App
          api={createApi()}
          sync={{
            enqueueDraft: async () => undefined,
            flushDrafts: async () => undefined,
            staleRecoveries: [
              {
                claimId: "operation",
                kind: "pending",
                requestedPath: "item.bin",
                effectivePath: "item.bin",
                content: "",
                updatedAt: 1,
                actions,
              },
            ],
          }}
        />,
      );
      await settleEffects();
      const panel = within(
        screen.getByRole("region", { name: "移動前の編集 item.bin" }),
      );
      expect(
        panel.queryByRole("button", { name: "現在のファイルへ再適用" }),
      ).toBeNull();
      expect(
        Boolean(panel.queryByRole("button", { name: "指定先へコピー" })),
      ).toBe(canCopy);
      expect(
        Boolean(panel.queryByRole("textbox", { name: "コピー先のパス" })),
      ).toBe(canCopy);
      expect(panel.getByRole("button", { name: "破棄" })).toBeEnabled();
    },
  );

  test("keeps destinations independent when draft and pending recoveries share a claim ID", async () => {
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          staleRecoveries: [
            {
              claimId: "shared-claim",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "draft.md",
              effectivePath: "draft.md",
              content: "draft literal",
              updatedAt: 1,
            },
            {
              claimId: "shared-claim",
              kind: "pending",
              actions: ["reapply", "copy"],
              requestedPath: "pending.md",
              effectivePath: "pending.md",
              content: "pending literal",
              updatedAt: 2,
            },
          ],
        }}
      />,
    );
    const draftRecovery = screen.getByRole("region", {
      name: "移動前の編集 draft.md",
    });
    const pendingRecovery = screen.getByRole("region", {
      name: "移動前の編集 pending.md",
    });

    fireEvent.change(
      within(draftRecovery).getByRole("textbox", { name: "コピー先のパス" }),
      { target: { value: "draft-copy.md" } },
    );

    expect(
      within(draftRecovery).getByRole("textbox", { name: "コピー先のパス" }),
    ).toHaveValue("draft-copy.md");
    expect(
      within(pendingRecovery).getByRole("textbox", {
        name: "コピー先のパス",
      }),
    ).toHaveValue("");
  });

  test("keeps busy state and actions independent for equal claim IDs of different kinds", async () => {
    const recovery = Promise.withResolvers<{
      path: string;
      content: string;
      revision: string;
    }>();
    const discard = Promise.withResolvers<void>();
    const recoverStaleMutation = vi.fn(() => recovery.promise);
    const discardStaleMutation = vi.fn(() => discard.promise);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          discardStaleMutation,
          recoverStaleMutation,
          staleRecoveries: [
            {
              claimId: "shared-claim",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "draft.md",
              effectivePath: "draft.md",
              content: "draft literal",
              updatedAt: 1,
            },
            {
              claimId: "shared-claim",
              kind: "pending",
              actions: ["reapply", "copy"],
              requestedPath: "pending.md",
              effectivePath: "pending.md",
              content: "pending literal",
              updatedAt: 2,
            },
          ],
        }}
      />,
    );
    const draftRecovery = screen.getByRole("region", {
      name: "移動前の編集 draft.md",
    });
    const pendingRecovery = screen.getByRole("region", {
      name: "移動前の編集 pending.md",
    });
    const destination = within(draftRecovery).getByRole("textbox", {
      name: "コピー先のパス",
    });
    fireEvent.change(destination, { target: { value: "draft-copy.md" } });
    fireEvent.click(
      within(draftRecovery).getByRole("button", { name: "指定先へコピー" }),
    );

    expect(
      within(draftRecovery).getByRole("button", { name: "破棄" }),
    ).toBeDisabled();
    expect(
      within(pendingRecovery).getByRole("button", { name: "破棄" }),
    ).toBeEnabled();
    expect(recoverStaleMutation).toHaveBeenCalledWith(
      expect.objectContaining({ claimId: "shared-claim", kind: "draft" }),
    );

    fireEvent.click(
      within(pendingRecovery).getByRole("button", { name: "破棄" }),
    );
    expect(
      within(draftRecovery).getByRole("button", { name: "破棄" }),
    ).toBeDisabled();
    expect(
      within(pendingRecovery).getByRole("button", { name: "破棄" }),
    ).toBeDisabled();
    discard.resolve();
    await settleEffects();
    expect(
      within(draftRecovery).getByRole("button", { name: "破棄" }),
    ).toBeDisabled();
    expect(discardStaleMutation).toHaveBeenCalledWith(
      "shared-claim",
      "pending",
    );

    recovery.resolve({
      path: "draft-copy.md",
      content: "draft literal",
      revision: "saved",
    });
    await settleEffects();
    confirm.mockRestore();
  });

  test("keeps only a 512-character safe preview in the DOM until full recovery content is requested", async () => {
    const attack = `<img src=x onerror="globalThis.compromised=true">`;
    const content = `${"あ".repeat(700)}${attack}END-OF-LITERAL`;
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          staleRecoveries: [
            {
              claimId: "large-claim",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "large.md",
              effectivePath: "large.md",
              content,
              updatedAt: 1,
            },
          ],
        }}
      />,
    );
    const recovery = screen.getByRole("region", {
      name: "移動前の編集 large.md",
    });
    const preview = within(recovery).getByLabelText("復旧内容のプレビュー");

    expect(preview.textContent).toHaveLength(513);
    expect(preview.textContent).toBe(`${"あ".repeat(512)}…`);
    expect(preview).not.toHaveTextContent("END-OF-LITERAL");
    expect(
      within(recovery).queryByRole("textbox", { name: "復旧内容" }),
    ).toBeNull();
    expect(recovery.querySelector("img")).toBeNull();

    fireEvent.click(
      within(recovery).getByRole("button", { name: "復旧内容をすべて表示" }),
    );
    expect(
      within(recovery).getByRole("textbox", { name: "復旧内容" }),
    ).toHaveValue(content);
    expect(recovery.querySelector("img")).toBeNull();

    fireEvent.click(
      within(recovery).getByRole("button", { name: "復旧内容を閉じる" }),
    );
    expect(
      within(recovery).queryByRole("textbox", { name: "復旧内容" }),
    ).toBeNull();
  });

  test("does not let an old in-flight autosave retarget edits after stale recovery adopts another document", async () => {
    vi.useFakeTimers();
    const firstSave =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["saveText"]>>>();
    const saveRequests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const api = createApi({
      saveText: (request) => {
        saveRequests.push(request);
        if (saveRequests.length === 1) return firstSave.promise;
        return Promise.resolve(
          operationResult(
            request.operationId,
            "save",
            request.path,
            "revision-recovered-next",
          ),
        );
      },
    });
    render(
      <App
        api={api}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          staleRecoveries: [
            {
              claimId: "draft:old.md",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "old.md",
              effectivePath: "old.md",
              content: "recovered literal",
              baseRevision: "revision-old",
              updatedAt: 1,
            },
          ],
          recoverStaleMutation: async () => ({
            path: "recovered.md",
            content: "recovered literal",
            revision: "revision-recovered",
          }),
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const initialView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!initialView) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      initialView.dispatch({
        changes: {
          from: 0,
          to: initialView.state.doc.length,
          insert: "old in-flight edit",
        },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    fireEvent.click(
      screen.getByRole("button", { name: "現在のファイルへ再適用" }),
    );
    await settleEffects();
    expect(
      screen.getByText("recovered.md", { selector: "strong" }),
    ).toBeVisible();

    firstSave.resolve(
      operationResult(
        saveRequests[0].operationId,
        "save",
        "old-effective.md",
        "revision-old-saved",
      ),
    );
    await settleEffects();
    const recoveredView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!recoveredView) throw new Error("Recovered editor was not created");
    act(() => {
      recoveredView.dispatch({
        changes: {
          from: 0,
          to: recoveredView.state.doc.length,
          insert: "edit recovered document",
        },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(saveRequests.map((request) => request.path)).toEqual([
      "note.md",
      "recovered.md",
    ]);
  });

  test("ignores a stale recovery completion after a later manual document selection", async () => {
    const recovery = Promise.withResolvers<{
      path: string;
      content: string;
      revision: string;
    }>();
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          staleRecoveries: [
            {
              claimId: "draft:stale.md",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "stale.md",
              effectivePath: "stale.md",
              content: "stale recovery",
              updatedAt: 1,
            },
          ],
          recoverStaleMutation: () => recovery.promise,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(
      screen.getByRole("button", { name: "現在のファイルへ再適用" }),
    );
    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    expect(
      screen.getByText("notes/day.md", { selector: "strong" }),
    ).toBeVisible();

    recovery.resolve({
      path: "stale-recovered.md",
      content: "stale recovery",
      revision: "revision-stale",
    });
    await settleEffects();

    expect(
      screen.getByText("notes/day.md", { selector: "strong" }),
    ).toBeVisible();
    expect(
      screen.queryByText("stale-recovered.md", { selector: "strong" }),
    ).toBeNull();
  });

  test("lets only the latest overlapping recovery adopt its document", async () => {
    const first = Promise.withResolvers<{
      path: string;
      content: string;
      revision: string;
    }>();
    const second = Promise.withResolvers<{
      path: string;
      content: string;
      revision: string;
    }>();
    render(
      <App
        api={createApi()}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          staleRecoveries: [
            {
              claimId: "draft:first.md",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "first.md",
              effectivePath: "first.md",
              content: "first literal",
              updatedAt: 1,
            },
            {
              claimId: "draft:second.md",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "second.md",
              effectivePath: "second.md",
              content: "second literal",
              updatedAt: 2,
            },
          ],
          recoverStaleMutation: ({ claimId }) =>
            claimId === "draft:first.md" ? first.promise : second.promise,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const firstRegion = screen.getByRole("region", {
      name: "移動前の編集 first.md",
    });
    const secondRegion = screen.getByRole("region", {
      name: "移動前の編集 second.md",
    });
    fireEvent.click(
      within(firstRegion).getByRole("button", {
        name: "現在のファイルへ再適用",
      }),
    );
    fireEvent.click(
      within(secondRegion).getByRole("button", {
        name: "現在のファイルへ再適用",
      }),
    );

    second.resolve({
      path: "second-recovered.md",
      content: "second literal",
      revision: "revision-second",
    });
    await settleEffects();
    first.resolve({
      path: "first-recovered.md",
      content: "first literal",
      revision: "revision-first",
    });
    await settleEffects();

    expect(
      screen.getByText("second-recovered.md", { selector: "strong" }),
    ).toBeVisible();
    expect(
      screen.queryByText("first-recovered.md", { selector: "strong" }),
    ).toBeNull();
  });

  test("does not surface an obsolete autosave error after recovery starts", async () => {
    vi.useFakeTimers();
    const save =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["saveText"]>>>();
    const recovery = Promise.withResolvers<{
      path: string;
      content: string;
      revision: string;
    }>();
    render(
      <App
        api={createApi({ saveText: () => save.promise })}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          staleRecoveries: [
            {
              claimId: "draft:stale.md",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "stale.md",
              effectivePath: "stale.md",
              content: "recover me",
              updatedAt: 1,
            },
          ],
          recoverStaleMutation: () => recovery.promise,
        }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "saving" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));
    fireEvent.click(
      screen.getByRole("button", { name: "現在のファイルへ再適用" }),
    );

    save.reject(new Error("obsolete network error"));
    await settleEffects();

    expect(screen.queryByText("保存エラー")).toBeNull();
    recovery.resolve({
      path: "recovered.md",
      content: "recover me",
      revision: "revision-recovered",
    });
    await settleEffects();
  });

  test("adopts an effective save path before sending a following edit", async () => {
    vi.useFakeTimers();
    const saveRequests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const api = createApi({
      saveText: async (request) => {
        saveRequests.push(request);
        return operationResult(
          request.operationId,
          "save",
          "renamed.md",
          `revision-${saveRequests.length + 1}`,
        );
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const firstEditor = screen.getByRole("textbox", {
      name: "本文エディター",
    });
    const firstView = EditorView.findFromDOM(firstEditor);
    if (!firstView) throw new Error("CodeMirror EditorView was not created");

    act(() => {
      firstView.dispatch({
        changes: {
          from: 0,
          to: firstView.state.doc.length,
          insert: "first destination edit",
        },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(
      screen.getByText("renamed.md", { selector: "strong" }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "renamed.md" })).toHaveAttribute(
      "title",
      "renamed.md",
    );
    const secondEditor = screen.getByRole("textbox", {
      name: "本文エディター",
    });
    const secondView = EditorView.findFromDOM(secondEditor);
    if (!secondView) throw new Error("CodeMirror EditorView was not recreated");
    act(() => {
      secondView.dispatch({
        changes: {
          from: 0,
          to: secondView.state.doc.length,
          insert: "second destination edit",
        },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));

    expect(saveRequests.map((request) => request.path)).toEqual([
      "note.md",
      "renamed.md",
    ]);
  });

  test("retargets a redirected in-flight save while preserving the following edit and editor history", async () => {
    vi.useFakeTimers();
    const saveRequests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const firstSave =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["saveText"]>>>();
    const secondSave =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["saveText"]>>>();
    const api = createApi({
      saveText: (request) => {
        saveRequests.push(request);
        return saveRequests.length === 1
          ? firstSave.promise
          : secondSave.promise;
      },
    });
    render(<App api={api} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");

    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "value 1" },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "value 2" },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "プレビュー" }));
    expect(view.dom.closest(".document-workspace")).toHaveAttribute(
      "data-view-mode",
      "safe",
    );

    await act(async () => {
      firstSave.resolve(
        operationResult(
          saveRequests[0]?.operationId ?? "missing",
          "save",
          "renamed.md",
          "revision-2",
        ),
      );
      await firstSave.promise;
    });

    expect(
      screen.getByText("renamed.md", { selector: "strong" }),
    ).toBeVisible();
    expect(screen.getByRole("treeitem", { name: "note.md" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    const retargetedView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    expect(retargetedView).toBe(view);
    expect(view.dom.closest(".document-workspace")).toHaveAttribute(
      "data-view-mode",
      "safe",
    );
    expect(view.state.doc.toString()).toEqual(updatedMarkdown("value 2"));
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toEqual(updatedMarkdown("value 1"));
    expect(redo(view)).toBe(true);
    expect(view.state.doc.toString()).toEqual(updatedMarkdown("value 2"));
    expect(saveRequests).toEqual([
      expect.objectContaining({
        path: "note.md",
        baseRevision: "revision-1",
        content: updatedMarkdown("value 1"),
      }),
      expect.objectContaining({
        path: "renamed.md",
        baseRevision: "revision-2",
        content: updatedMarkdown("value 2"),
      }),
    ]);

    await act(async () => {
      secondSave.resolve(
        operationResult(
          saveRequests[1]?.operationId ?? "missing",
          "save",
          "renamed.md",
          "revision-3",
        ),
      );
      await secondSave.promise;
    });

    expect(view.state.doc.toString()).toEqual(updatedMarkdown("value 2"));
    expect(document.querySelector(".save-state-current")).toHaveTextContent(
      "同期済み",
    );
  });

  test("does not reuse redirected editor history when the old path is recreated", async () => {
    vi.useFakeTimers();
    let noteReads = 0;
    const api = createApi({
      readFile: async (path) => ({
        kind: "text",
        content:
          path === "note.md" && noteReads++ > 0
            ? "brand new note"
            : "original note",
        revision:
          path === "note.md" && noteReads > 1
            ? "revision-new-note"
            : "revision-1",
        size: 14,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      saveText: async (request) =>
        operationResult(
          request.operationId,
          "save",
          "renamed.md",
          "revision-renamed",
        ),
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const originalView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!originalView) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      originalView.dispatch({
        changes: {
          from: 0,
          to: originalView.state.doc.length,
          insert: "redirected content",
        },
      });
    });
    await act(async () => vi.advanceTimersByTime(500));
    expect(
      screen.getByText("renamed.md", { selector: "strong" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const recreatedView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!recreatedView)
      throw new Error("CodeMirror EditorView was not created");

    expect(recreatedView).not.toBe(originalView);
    expect(recreatedView.state.doc.toString()).toBe("brand new note");
    expect(undo(recreatedView)).toBe(false);
    expect(recreatedView.state.doc.toString()).toBe("brand new note");
  });

  test("preserves the replica quota failure after manual sync rejects", async () => {
    const synchronize = vi.fn().mockRejectedValue(new Error("quota_error"));
    render(
      <App
        api={createApi()}
        sync={{
          draftStatus: null,
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          synchronize,
          state: {
            status: "quota_error",
            persistentStorage: false,
            pendingCount: 0,
            conflicts: [],
          },
        }}
      />,
    );

    expect(
      screen.queryByRole("status", { name: "Vault 全体の同期" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Vault 全体を同期" }));
    await waitFor(() => expect(synchronize).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Vault 全体を同期" }),
      ).toBeEnabled(),
    );
    expect(
      screen.getByRole("status", { name: "Vault 全体の同期" }),
    ).toHaveTextContent("容量エラー");
  });

  test("shows the capacity error after a whole-Vault sync that could not prepare a queued folder Trash", async () => {
    const { Blob: NativeBlob } = await import("node:buffer");
    vi.stubGlobal("Blob", NativeBlob);
    const databaseName = "slate-app-full-sync-capacity";
    await deleteSlateDatabase(databaseName);
    const database = await openSlateDatabase(databaseName);
    const synced = {
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    } as const;
    const edited = new TextEncoder().encode("edited\n");
    await putPendingOperation(database, {
      operationId: "trash",
      path: "folder",
      baseRevision: "server:folder",
      content: "",
      createdAt: 1,
      trash: {
        actor: "user",
        client: "slate-web",
        roots: [{ path: "folder", baseRevision: "server:folder" }],
        items: [
          {
            path: "folder",
            baseRevision: "server:folder",
            content: new Uint8Array(),
            replica: {
              path: "folder",
              kind: "other",
              revision: "server:folder",
              size: 0,
              entryType: "directory",
              ...synced,
            },
          },
          {
            path: "folder/note.md",
            baseRevision: "server-1",
            pendingOperationId: "edit",
            confirmed: { revision: "server-2", content: edited },
            content: edited,
            replica: {
              path: "folder/note.md",
              kind: "text",
              revision: "server-1",
              size: 4,
              entryType: "file",
              ...synced,
            },
          },
        ],
      },
    });
    database.close();
    const files = new Map<string, Uint8Array>();
    const vaultMock = vi
      .spyOn(localVaultStorage, "createLocalVault")
      .mockResolvedValue({
        read: async (path: string) => files.get(path),
        write: async (path: string, bytes: Uint8Array) => {
          files.set(path, bytes);
        },
        list: async () => [...files.keys()],
        remove: async (path: string) => {
          files.delete(path);
        },
        close: async () => {},
      } as Awaited<ReturnType<typeof localVaultStorage.createLocalVault>>);
    const put = IDBObjectStore.prototype.put;
    const quotaMock = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore["put"]>
      ) {
        if (this.name === "pendingOperations")
          throw new DOMException("quota exceeded", "QuotaExceededError");
        return put.apply(this, args);
      });
    function SyncedApp() {
      const sync = useSyncServices();
      return sync ? <App api={sync.api} sync={sync} /> : null;
    }
    const rendered = render(
      <SyncProvider
        api={createApi({
          getTree: async () => ({
            entries: [
              { path: "folder", type: "directory", hidden: false },
              { path: "folder/note.md", type: "file", hidden: false, size: 7 },
            ],
          }),
        })}
        openDatabase={() => openSlateDatabase(databaseName)}
      >
        <SyncedApp />
      </SyncProvider>,
    );
    try {
      fireEvent.click(
        await screen.findByRole("button", { name: "Vault 全体を同期" }),
      );
      await waitFor(
        () =>
          expect(
            screen.getByRole("button", { name: "Vault 全体を同期" }),
          ).toBeEnabled(),
        { timeout: 5000 },
      );

      expect(
        screen.getByRole("status", { name: "Vault 全体の同期" }),
      ).toHaveTextContent("容量エラー");
    } finally {
      rendered.unmount();
      quotaMock.mockRestore();
      vaultMock.mockRestore();
      vi.unstubAllGlobals();
      await deleteSlateDatabase(databaseName);
    }
  });

  test("surfaces a server save failure while retaining pending work", () => {
    render(
      <App
        api={createApi()}
        sync={{
          draftStatus: null,
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          state: {
            status: "save_error",
            persistentStorage: true,
            pendingCount: 1,
            conflicts: [],
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Vault 全体を同期" }));
    expect(screen.getByText("保存エラー")).toBeVisible();
    expect(screen.queryByText("同期済み")).toBeNull();
  });

  test("switches editing, preview, and split modes without replacing the editor", async () => {
    const markdownSource = "# 安全\n\n<script>globalThis.bad = true</script>";
    const htmlSource =
      "<h1>HTML安全</h1><script>globalThis.bad = true</script>";
    const plainSource = "plain literal";
    const api = createApi({
      getTree: async () => ({
        entries: [
          {
            path: "note.md",
            type: "file",
            hidden: false,
            size: markdownSource.length,
          },
          {
            path: "page.html",
            type: "file",
            hidden: false,
            size: htmlSource.length,
          },
          {
            path: "plain.txt",
            type: "file",
            hidden: false,
            size: plainSource.length,
          },
        ],
      }),
      readFile: async (path) => ({
        kind: "text",
        content:
          path === "note.md"
            ? markdownSource
            : path === "page.html"
              ? htmlSource
              : plainSource,
        revision: `${path}-revision`,
        size:
          path === "note.md"
            ? markdownSource.length
            : path === "page.html"
              ? htmlSource.length
              : plainSource.length,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
    });
    const { container } = render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const markdownWorkspace = container.querySelector(".document-workspace");
    expect(markdownWorkspace).toHaveAttribute("data-view-mode", "source");
    fireEvent.click(screen.getByRole("button", { name: "分割表示" }));
    expect(markdownWorkspace).toHaveAttribute("data-view-mode", "split");
    const markdownPreview = screen.getByRole("region", {
      name: "Markdown プレビュー",
    });
    expect(markdownPreview).toBeVisible();
    expect(
      within(markdownPreview).queryByText("globalThis.bad = true"),
    ).toBeNull();
    const markdownEditor = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    expect(markdownEditor?.state.doc.toString()).toBe(markdownSource);
    if (!markdownEditor)
      throw new Error("CodeMirror EditorView was not created");
    const desktopWidth = window.innerWidth;
    const resizeViewport = (width: number) => {
      act(() => {
        window.innerWidth = width;
        fireEvent(window, new Event("resize"));
      });
    };
    try {
      resizeViewport(800);
      expect(markdownWorkspace).toHaveAttribute("data-view-mode", "source");
      expect(screen.getByRole("button", { name: "編集" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(
        screen.queryByRole("separator", { name: "編集・プレビュー幅を変更" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "分割表示" })).toBeNull();
      expect(
        JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "{}")
          .markdownViewMode,
      ).toBe("split");
      resizeViewport(801);
      expect(markdownWorkspace).toHaveAttribute("data-view-mode", "split");
      expect(
        screen.getByRole("separator", { name: "編集・プレビュー幅を変更" }),
      ).toBeInTheDocument();
      expect(
        EditorView.findFromDOM(
          screen.getByRole("textbox", { name: "本文エディター" }),
        ),
      ).toBe(markdownEditor);
      expect(screen.getByRole("button", { name: "分割表示" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      resizeViewport(800);
      fireEvent.click(screen.getByRole("button", { name: "プレビュー" }));
      expect(markdownWorkspace).toHaveAttribute("data-view-mode", "safe");
      fireEvent.click(screen.getByRole("button", { name: "編集" }));
      resizeViewport(801);
      expect(markdownWorkspace).toHaveAttribute("data-view-mode", "source");
      fireEvent.click(screen.getByRole("button", { name: "分割表示" }));
    } finally {
      resizeViewport(desktopWidth);
    }
    act(() => {
      markdownEditor.dispatch({
        changes: {
          from: 0,
          to: markdownEditor.state.doc.length,
          insert: "# 即時更新",
        },
      });
    });
    expect(
      within(markdownPreview).getByRole("heading", { name: "即時更新" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "プレビュー" }));
    expect(markdownWorkspace).toHaveAttribute("data-view-mode", "safe");
    expect(
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ),
    ).toBe(markdownEditor);
    fireEvent.click(screen.getByRole("button", { name: "分割表示" }));
    expect(markdownWorkspace).toHaveAttribute("data-view-mode", "split");
    expect(
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ),
    ).toBe(markdownEditor);
    fireEvent.click(screen.getByRole("button", { name: "編集" }));
    expect(markdownWorkspace).toHaveAttribute("data-view-mode", "source");
    expect(
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ),
    ).toBe(markdownEditor);

    fireEvent.click(screen.getByRole("treeitem", { name: "page.html" }));
    await settleEffects();
    const htmlWorkspace = container.querySelector(".document-workspace");
    expect(htmlWorkspace).toHaveAttribute("data-view-mode", "safe");
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
    const frame = screen.getByTitle("HTML プレビュー");
    expect(frame.getAttribute("srcdoc")).toContain("HTML安全");
    expect(frame.getAttribute("srcdoc")).not.toContain("<script");
    expect(screen.queryByRole("button", { name: /Run/i })).toBeNull();

    fireEvent.click(screen.getByRole("treeitem", { name: "plain.txt" }));
    await settleEffects();
    expect(container.querySelector(".document-workspace")).toHaveAttribute(
      "data-view-mode",
      "source",
    );
    expect(container.querySelector(".document-preview-pane")).toBeNull();
    expect(
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      )?.state.doc.toString(),
    ).toBe(plainSource);
  });

  test("routes standalone image and PDF viewers from server media type", async () => {
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "media/photo.pdf", type: "file", hidden: false, size: 10 },
          { path: "media/scan.png", type: "file", hidden: false, size: 20 },
        ],
      }),
      readFile: async (path) => ({
        kind: "binary",
        revision: `${path}-revision`,
        size: path === "media/photo.pdf" ? 10 : 20,
        mediaType: path === "media/photo.pdf" ? "image/png" : "application/pdf",
        reason: "unsupported_encoding",
      }),
    });
    const { container } = render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "photo.pdf" }));
    await settleEffects();
    expect(
      screen.getByRole("region", { name: "画像ビューアー" }),
    ).toBeVisible();
    expect(
      screen.getByRole("img", { name: "media/photo.pdf" }),
    ).toHaveAttribute("src", "/api/v1/content?path=media%2Fphoto.pdf");
    expect(container.querySelector(".document-preview-pane")).toBeNull();

    fireEvent.click(screen.getByRole("treeitem", { name: "scan.png" }));
    await settleEffects();
    expect(screen.getByRole("region", { name: "PDFビューアー" })).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "PDFビューアー" })).getByRole(
        "link",
        { name: "ダウンロード" },
      ),
    ).toHaveAttribute("href", "/api/v1/content?path=media%2Fscan.png");
    expect(container.querySelector(".document-preview-pane")).toBeNull();
  });

  test("routes SVG, audio, video, and other binary files to dedicated viewers", async () => {
    const fixtures = {
      "diagram.svg": { mediaType: "image/svg+xml", size: 100 },
      "recording.mp3": { mediaType: "audio/mpeg", size: 200 },
      "clip.mp4": { mediaType: "video/mp4", size: 300 },
      "archive.bin": { mediaType: "application/octet-stream", size: 2048 },
    } as const;
    const api = createApi({
      getTree: async () => ({
        entries: Object.entries(fixtures).map(([path, { size }]) => ({
          path,
          type: "file" as const,
          hidden: false,
          size,
        })),
      }),
      readFile: async (path) => {
        const fixture = fixtures[path as keyof typeof fixtures];
        return {
          kind: "binary",
          revision: `${path}-revision`,
          size: fixture.size,
          mediaType: fixture.mediaType,
          updatedAt: "2026-08-31T00:00:00.000Z",
          reason: "unsupported_encoding",
        };
      },
    });
    const { container } = render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "diagram.svg" }));
    await settleEffects();
    expect(screen.getByRole("img", { name: "diagram.svg" })).toHaveAttribute(
      "src",
      "/api/v1/content?path=diagram.svg",
    );

    fireEvent.click(screen.getByRole("treeitem", { name: "recording.mp3" }));
    await settleEffects();
    expect(container.querySelector("audio[controls]")).toHaveAttribute(
      "src",
      "/api/v1/content?path=recording.mp3",
    );

    fireEvent.click(screen.getByRole("treeitem", { name: "clip.mp4" }));
    await settleEffects();
    expect(container.querySelector("video[controls]")).toHaveAttribute(
      "src",
      "/api/v1/content?path=clip.mp4",
    );

    fireEvent.click(screen.getByRole("treeitem", { name: "archive.bin" }));
    await settleEffects();
    expect(screen.getByRole("region", { name: "ファイル情報" })).toBeVisible();
    expect(screen.getByText("2,048 バイト (2 KiB)")).toBeVisible();
  });

  test("opens a PDF when randomUUID is unavailable in an insecure context", async () => {
    const randomUuidDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.crypto,
      "randomUUID",
    );
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      configurable: true,
      value: undefined,
    });
    try {
      const api = createApi({
        getTree: async () => ({
          entries: [
            { path: "guide.pdf", type: "file", hidden: false, size: 599 },
          ],
        }),
        readFile: async () => ({
          kind: "binary",
          revision: "pdf-revision",
          size: 599,
          mediaType: "application/pdf",
          reason: "unsupported_encoding",
        }),
      });
      render(<App api={api} />);
      await settleEffects();

      fireEvent.click(screen.getByRole("treeitem", { name: "guide.pdf" }));
      await settleEffects();

      expect(
        screen.getByRole("region", { name: "PDFビューアー" }),
      ).toBeVisible();
      expect(screen.getByRole("tab", { name: "guide.pdf" })).toBeVisible();
      expect(
        within(screen.getByRole("region", { name: "PDFビューアー" })).getByRole(
          "link",
          { name: "ダウンロード" },
        ),
      ).toHaveAttribute("href", "/api/v1/content?path=guide.pdf");
    } finally {
      if (randomUuidDescriptor) {
        Object.defineProperty(
          globalThis.crypto,
          "randomUUID",
          randomUuidDescriptor,
        );
      } else {
        delete (globalThis.crypto as { randomUUID?: () => string }).randomUUID;
      }
    }
  });

  test("resets image transforms when a different image opens", async () => {
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "media/a.png", type: "file", hidden: false, size: 10 },
          { path: "media/b.png", type: "file", hidden: false, size: 20 },
        ],
      }),
      readFile: async (path) => ({
        kind: "binary",
        revision: `${path}-revision`,
        size: path === "media/a.png" ? 10 : 20,
        mediaType: "image/png",
        reason: "unsupported_encoding",
      }),
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "a.png" }));
    await settleEffects();
    const firstImage = screen.getByRole("img", { name: "media/a.png" });
    Object.defineProperties(firstImage, {
      naturalHeight: { configurable: true, value: 360 },
      naturalWidth: { configurable: true, value: 640 },
    });
    fireEvent.load(firstImage);
    fireEvent.click(screen.getByRole("button", { name: "拡大" }));
    fireEvent.click(screen.getByRole("button", { name: "右回転" }));
    expect(screen.getByRole("img", { name: "media/a.png" })).toHaveStyle({
      transform: "translateX(450px) rotate(90deg)",
      width: "800px",
    });

    fireEvent.click(screen.getByRole("treeitem", { name: "b.png" }));
    await settleEffects();
    const image = screen.getByRole("img", { name: "media/b.png" });
    expect(image).toHaveStyle({ transform: "rotate(0deg) scale(1)" });
    expect(image).toHaveAttribute("data-sizing", "fit");
  });

  test("derives the TOC from unsaved Markdown and HTML but not plain or binary content", async () => {
    const sources: Record<string, string> = {
      "note.md": "# Markdown initial",
      "page.html": "<h1>HTML initial</h1>",
      "plain.txt": "# Plain source heading",
    };
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "note.md", type: "file", hidden: false, size: 20 },
          { path: "page.html", type: "file", hidden: false, size: 22 },
          { path: "plain.txt", type: "file", hidden: false, size: 22 },
          { path: "image.png", type: "file", hidden: false, size: 10 },
        ],
      }),
      readFile: async (path) =>
        path === "image.png"
          ? {
              kind: "binary",
              revision: "image-revision",
              size: 10,
              mediaType: "image/png",
              reason: "unsupported_encoding",
            }
          : {
              kind: "text",
              content: sources[path] ?? "",
              revision: `${path}-revision`,
              size: sources[path]?.length ?? 0,
              encoding: "utf-8",
              bom: false,
              newline: "lf",
            },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const toc = () => screen.getByRole("navigation", { name: "文書の目次" });
    expect(
      within(toc()).getByRole("button", { name: "Markdown initial" }),
    ).toBeVisible();
    const markdownView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!markdownView) throw new Error("Markdown EditorView was not created");
    act(() => {
      markdownView.dispatch({
        changes: {
          from: 0,
          to: markdownView.state.doc.length,
          insert: "# Markdown unsaved",
        },
      });
    });
    expect(
      within(toc()).getByRole("button", { name: "Markdown unsaved" }),
    ).toBeVisible();
    expect(within(toc()).queryByText("Markdown initial")).toBeNull();

    fireEvent.click(screen.getByRole("treeitem", { name: "page.html" }));
    await settleEffects();
    expect(
      within(toc()).getByRole("link", { name: "HTML initial" }),
    ).toHaveAttribute("target", "slate-html-safe-preview");
    const htmlView = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!htmlView) throw new Error("HTML EditorView was not created");
    act(() => {
      htmlView.dispatch({
        changes: {
          from: 0,
          to: htmlView.state.doc.length,
          insert: "<h1>HTML unsaved</h1>",
        },
      });
    });
    expect(
      within(toc()).getByRole("link", { name: "HTML unsaved" }),
    ).toBeVisible();
    expect(within(toc()).queryByText("HTML initial")).toBeNull();

    fireEvent.click(screen.getByRole("treeitem", { name: "plain.txt" }));
    await settleEffects();
    expect(within(toc()).getByText("見出しはありません")).toBeVisible();
    expect(within(toc()).queryByText("Plain source heading")).toBeNull();

    fireEvent.click(screen.getByRole("treeitem", { name: "image.png" }));
    await settleEffects();
    expect(within(toc()).getByText("見出しはありません")).toBeVisible();
    expect(within(toc()).queryByRole("link")).toBeNull();
    expect(within(toc()).queryByRole("button")).toBeNull();
  });

  test("keeps Markdown TOC scrolling scoped and resets active headings", async () => {
    const decoy = document.createElement("h1");
    decoy.id = "exact-target";
    const decoyScroll = vi.fn();
    decoy.scrollIntoView = decoyScroll;
    document.body.append(decoy);
    try {
      const api = createApi({
        getTree: async () => ({
          entries: [
            { path: "note.md", type: "file", hidden: false, size: 10 },
            { path: "second.md", type: "file", hidden: false, size: 8 },
          ],
        }),
        readFile: async (path) => ({
          kind: "text",
          content: path === "note.md" ? "# Exact target" : "# Second",
          revision: `${path}-revision`,
          size: 14,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        }),
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();

      const preview = screen.getByRole("region", {
        name: "Markdown プレビュー",
      });
      const target = within(preview).getByRole("heading", {
        name: "Exact target",
      });
      const targetScroll = vi.fn();
      target.scrollIntoView = targetScroll;
      const toc = screen.getByRole("navigation", { name: "文書の目次" });
      fireEvent.click(screen.getByRole("button", { name: "編集" }));
      expect(target.closest(".document-workspace")).toHaveAttribute(
        "data-view-mode",
        "source",
      );
      fireEvent.click(
        within(toc).getByRole("button", { name: "Exact target" }),
      );
      expect(target.closest(".document-workspace")).toHaveAttribute(
        "data-view-mode",
        "safe",
      );
      expect(targetScroll).toHaveBeenCalledOnce();
      expect(targetScroll).toHaveBeenCalledWith({ block: "start" });
      expect(decoyScroll).not.toHaveBeenCalled();
      expect(
        within(toc).getByRole("button", { name: "Exact target" }),
      ).toHaveAttribute("aria-current", "location");
      fireEvent.click(
        within(toc).getByRole("button", { name: "Exact target" }),
      );
      expect(targetScroll).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole("button", { name: "分割表示" }));
      expect(targetScroll).toHaveBeenCalledTimes(2);

      const view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "本文エディター" }),
      );
      if (!view) throw new Error("CodeMirror EditorView was not created");
      act(() => {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: "# Replacement",
          },
        });
      });
      await settleEffects();
      expect(
        within(toc).queryByRole("button", { current: "location" }),
      ).toBeNull();
      fireEvent.click(within(toc).getByRole("button", { name: "Replacement" }));
      expect(
        within(toc).getByRole("button", { name: "Replacement" }),
      ).toHaveAttribute("aria-current", "location");

      fireEvent.click(screen.getByRole("treeitem", { name: "second.md" }));
      await settleEffects();
      expect(
        within(toc).getByRole("button", { name: "Second" }),
      ).not.toHaveAttribute("aria-current");
    } finally {
      decoy.remove();
    }
  });

  test("opens the affected file and repair pane from diagnostics", async () => {
    const readFile = vi.fn<BrowserApi["readFile"]>(async () => ({
      kind: "text" as const,
      content: "# Note",
      revision: "r1",
      size: 6,
      encoding: "utf-8" as const,
      bom: false,
      newline: "lf" as const,
    }));
    const result = {
      ...scan,
      status: "complete" as const,
      issues: [
        { code: "missing_timestamp", path: "note.md" },
        { code: "broken_wikilink", path: "notes/day.md" },
      ],
    };
    render(
      <App
        api={createApi({
          readFile,
          getScanStatus: async () => result,
          startScan: async () => result,
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    fireEvent.click(screen.getByRole("button", { name: "属性を開く" }));
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "属性" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(readFile.mock.calls.map(([path]) => path)).toContain("note.md");
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    fireEvent.click(screen.getByRole("button", { name: "リンク関係を開く" }));
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "リンク関係" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(readFile.mock.calls.map(([path]) => path)).toContain("notes/day.md");
  });

  test("renders a TOC-first right pane with drawer, diagnostics, and collapse controls", async ({
    onTestFinished,
  }) => {
    const desktopWidth = window.innerWidth;
    window.innerWidth = 390;
    onTestFinished(() => {
      window.innerWidth = desktopWidth;
    });
    const { container } = render(<App api={createApi()} />);
    await settleEffects();

    const toc = screen.getByRole("navigation", { name: "文書の目次" });
    expect(screen.queryByRole("heading", { name: "診断情報" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    const diagnostics = screen.getByRole("tabpanel", { name: "診断情報" });
    expect(within(diagnostics).getByText("スキャン: 3 / 5")).toBeVisible();
    expect(toc).not.toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "目次" }));
    expect(diagnostics).not.toBeVisible();

    const mobileToc = screen.getByRole("button", { name: "右ペインを開く" });
    expect(mobileToc).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(mobileToc);
    const closeMobileToc = screen.getByRole("button", {
      name: "右ペインを閉じる",
    });
    expect(closeMobileToc).toHaveAttribute("aria-expanded", "true");
    expect(toc.closest("aside")).toHaveClass("drawer-open");

    fireEvent.click(screen.getByRole("button", { name: "ファイル一覧を開く" }));
    expect(container.querySelector(".explorer-panel")).toHaveClass(
      "drawer-open",
    );

    const collapse = screen.getByRole("button", {
      name: "右ペインを折りたたむ",
    });
    const layout = collapse.closest(".workspace-layout");
    if (!layout) throw new Error("workspace layout was not rendered");
    fireEvent.click(collapse);
    expect(layout).toHaveClass("status-collapsed");
    expect(
      screen.getByRole("button", { name: "右ペインを展開" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  const trashTiming = ["immediate", "late", "late after closing"] as const;
  test.each(trashTiming)(
    "updates orphan assets on %s Trash",
    async (timing) => {
      const trashEntry = vi.fn<BrowserApi["trashEntry"]>(async (request) => {
        if (timing !== "immediate")
          throw new PendingMutationError(request.operationId);
        return operationResult(request.operationId, "trash", request.path);
      });
      const api = createApi({
        getTree: async () => ({
          entries: [
            { path: "_assets", type: "directory", hidden: false },
            {
              path: "_assets/old.png",
              type: "file",
              hidden: false,
              size: 12,
            },
          ],
        }),
        getScanStatus: async () => ({
          ...scan,
          status: "complete",
          orphanAssets: [
            {
              path: "_assets/old.png",
              size: 12,
              updatedAt: "2026-08-31T00:00:00.000Z",
              reason: "no_current_reference",
              knownReferences: [
                {
                  sourcePath: "notes/removed.md",
                  kind: "markdown",
                  lastSeenAt: new Date(2026, 7, 31, 10).toISOString(),
                },
              ],
            },
          ],
        }),
        startScan: async () => ({
          ...scan,
          status: "complete",
          orphanAssets: [
            {
              path: "_assets/old.png",
              size: 12,
              updatedAt: "2026-08-31T00:00:00.000Z",
              reason: "no_current_reference",
              knownReferences: [
                {
                  sourcePath: "notes/removed.md",
                  kind: "markdown",
                  lastSeenAt: new Date(2026, 7, 31, 10).toISOString(),
                },
              ],
            },
          ],
        }),
        readFile: async (path) => ({
          kind: "binary",
          revision: `revision-${path}`,
          size: 12,
          mediaType: "image/png",
        }),
        trashEntry,
      });
      const sync = {
        enqueueDraft: async () => undefined,
        flushDrafts: async () => undefined,
        state: {
          status: "synced" as const,
          persistentStorage: true,
          pendingCount: 0,
          conflicts: [],
        },
      };
      const rendered = render(<App api={api} sync={sync} />);
      await settleEffects();

      fireEvent.click(screen.getByRole("tab", { name: "未参照ファイル 1" }));
      const pane = screen.getByRole("region", { name: "未参照ファイル" });
      expect(within(pane).getByText(/現在の参照なし/)).toBeVisible();
      expect(within(pane).getByText("notes/removed.md")).toBeVisible();
      expect(within(pane).getByText("Markdown・2026/8/31 10:00")).toBeVisible();

      fireEvent.click(
        within(pane).getByRole("button", { name: "_assets/old.png を開く" }),
      );
      await settleEffects();
      expect(
        screen.getByRole("img", { name: "_assets/old.png" }),
      ).toBeVisible();

      fireEvent.click(
        within(pane).getByRole("button", {
          name: "_assets/old.png をごみ箱へ移動",
        }),
      );
      expect(trashEntry).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(
          within(screen.getByRole("dialog")).getByText("_assets/old.png", {
            exact: true,
          }),
        ).toBeVisible(),
      );
      fireEvent.click(screen.getByRole("button", { name: "ごみ箱へ移動する" }));
      await waitFor(() => expect(trashEntry).toHaveBeenCalledOnce());
      expect(trashEntry.mock.calls[0]?.[0]).toMatchObject({
        path: "_assets/old.png",
        baseRevision: "revision-_assets/old.png",
      });
      if (timing !== "immediate") {
        await screen.findByText(ja.app.operationUnconfirmed);
        if (timing === "late after closing") {
          fireEvent.click(
            within(screen.getByRole("dialog")).getByRole("button", {
              name: "キャンセル",
            }),
          );
        }
        const { path, operationId } = trashEntry.mock.calls[0][0];
        rendered.rerender(
          <App
            api={api}
            sync={{
              ...sync,
              state: {
                ...sync.state,
                serverRequests: [
                  {
                    operationId,
                    kind: "trashEntry",
                    createdAt: 1,
                    paths: [path],
                    status: "saved",
                    result: operationResult(operationId, "trash", path),
                  },
                ],
              },
            }}
          />,
        );
      }
      expect(await within(pane).findByText("候補はありません")).toBeVisible();
    },
  );

  test("rechecks a stale orphan candidate and refuses Trash after a new reference", async () => {
    const candidate = {
      path: "_assets/kept.png",
      size: 12,
      updatedAt: "2026-08-31T00:00:00.000Z",
      reason: "no_current_reference" as const,
      knownReferences: [],
    };
    const trashEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "trash", request.path),
    );
    let scanStarts = 0;
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "_assets", type: "directory", hidden: false },
          {
            path: candidate.path,
            type: "file",
            hidden: false,
            size: candidate.size,
          },
        ],
      }),
      getScanStatus: async () => ({
        ...scan,
        status: "complete",
        orphanAssets: [candidate],
      }),
      startScan: async () => {
        scanStarts += 1;
        return {
          ...scan,
          status: "complete",
          orphanAssets: scanStarts === 1 ? [candidate] : [],
        };
      },
      trashEntry,
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      await screen.findByRole("tab", { name: "未参照ファイル 1" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "_assets/kept.png をごみ箱へ移動",
      }),
    );

    await waitFor(() =>
      expect(
        screen.getByText(
          "最新のスキャンで参照が見つかったため、ごみ箱への移動を中止しました。",
        ),
      ).toBeVisible(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trashEntry).not.toHaveBeenCalled();
  });

  test("rechecks again at Trash confirmation and refuses a newly referenced asset", async () => {
    const candidate = {
      path: "_assets/confirmed-late.png",
      size: 12,
      updatedAt: "2026-08-31T00:00:00.000Z",
      reason: "no_current_reference" as const,
      knownReferences: [],
    };
    let scanStarts = 0;
    const trashEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "trash", request.path),
    );
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "_assets", type: "directory", hidden: false },
          {
            path: candidate.path,
            type: "file",
            hidden: false,
            size: candidate.size,
          },
        ],
      }),
      getScanStatus: async () => ({
        ...scan,
        status: "complete",
        orphanAssets: [candidate],
      }),
      startScan: async () => {
        scanStarts += 1;
        return {
          ...scan,
          status: "complete",
          orphanAssets: scanStarts <= 2 ? [candidate] : [],
        };
      },
      trashEntry,
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      await screen.findByRole("tab", { name: "未参照ファイル 1" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "_assets/confirmed-late.png をごみ箱へ移動",
      }),
    );
    expect(
      within(await screen.findByRole("dialog")).getByText(
        "_assets/confirmed-late.png",
        { exact: true },
      ),
    ).toBeVisible();

    fireEvent.click(
      await screen.findByRole("button", { name: "ごみ箱へ移動する" }),
    );

    await waitFor(() =>
      expect(
        screen.getByText(
          "最新のスキャンで参照が見つかったため、ごみ箱への移動を中止しました。",
        ),
      ).toBeVisible(),
    );
    expect(scanStarts).toBe(3);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trashEntry).not.toHaveBeenCalled();
  });

  test("waits for a running orphan recheck before opening the Trash confirmation", async () => {
    const candidate = {
      path: "_assets/wait.png",
      size: 12,
      updatedAt: "2026-08-31T00:00:00.000Z",
      reason: "no_current_reference" as const,
      knownReferences: [],
    };
    let statusReads = 0;
    let scanStarts = 0;
    const complete = {
      ...scan,
      status: "complete" as const,
      orphanAssets: [candidate],
    };
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "_assets", type: "directory", hidden: false },
          {
            path: candidate.path,
            type: "file",
            hidden: false,
            size: candidate.size,
          },
        ],
      }),
      getScanStatus: async () => {
        statusReads += 1;
        return complete;
      },
      startScan: async () => {
        scanStarts += 1;
        return scanStarts === 1
          ? complete
          : { ...complete, status: "running" as const };
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      await screen.findByRole("tab", { name: "未参照ファイル 1" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "_assets/wait.png をごみ箱へ移動",
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("_assets/wait.png", { exact: true }),
    ).toBeVisible();
    expect(statusReads).toBeGreaterThanOrEqual(3);
    expect(scanStarts).toBe(2);
  });

  test("reports an incomplete orphan recheck without claiming a reference was found", async () => {
    const candidate = {
      path: "_assets/unknown.png",
      size: 12,
      updatedAt: "2026-08-31T00:00:00.000Z",
      reason: "no_current_reference" as const,
      knownReferences: [],
    };
    let scanStarts = 0;
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "_assets", type: "directory", hidden: false },
          {
            path: candidate.path,
            type: "file",
            hidden: false,
            size: candidate.size,
          },
        ],
      }),
      getScanStatus: async () => ({
        ...scan,
        status: "complete",
        orphanAssets: [candidate],
      }),
      startScan: async () => {
        scanStarts += 1;
        return scanStarts === 1
          ? { ...scan, status: "complete", orphanAssets: [candidate] }
          : {
              ...scan,
              status: "complete",
              orphanAnalysisComplete: false,
              orphanAssets: [],
            };
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(
      await screen.findByRole("tab", { name: "未参照ファイル 1" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "_assets/unknown.png をごみ箱へ移動",
      }),
    );

    expect(
      await screen.findByText(
        "読み取れない参照元があるため、未参照かどうかを確認できませんでした。",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText(
        "最新のスキャンで参照が見つかったため、ごみ箱への移動を中止しました。",
      ),
    ).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("follows an initial scan started by another client after a 409", async () => {
    let statusReads = 0;
    const startScan = vi.fn(async () => {
      throw { status: 409 };
    });
    const api = createApi({
      getScanStatus: async () => {
        statusReads += 1;
        if (statusReads <= 2) return { ...scan, status: "complete" };
        if (statusReads === 3) return { ...scan, status: "running" };
        return {
          ...scan,
          status: "complete",
          progress: { completed: 7, total: 7 },
        };
      },
      startScan,
    });
    render(<App api={api} />);

    await waitFor(() => expect(statusReads).toBeGreaterThanOrEqual(4));
    fireEvent.click(screen.getByRole("tab", { name: "診断情報" }));
    expect(screen.getByText("スキャン: 7 / 7")).toBeVisible();
    expect(startScan).toHaveBeenCalledOnce();
    expect(statusReads).toBeGreaterThanOrEqual(4);
    expect(screen.queryByText("スキャンを開始できませんでした。")).toBeNull();
  });

  test("flushes an unsaved reference before rechecking an orphan candidate", async () => {
    const candidate = {
      path: "_assets/kept.png",
      size: 12,
      updatedAt: "2026-08-31T00:00:00.000Z",
      reason: "no_current_reference" as const,
      knownReferences: [],
    };
    let savedReference = false;
    let scanStarts = 0;
    const saveText = vi.fn(async (request) => {
      savedReference = request.content.includes("_assets/kept.png");
      return operationResult(
        request.operationId,
        "save",
        request.path,
        "revision-saved",
        request.content,
      );
    });
    const trashEntry = vi.fn(async (request) =>
      operationResult(request.operationId, "trash", request.path),
    );
    const scanResult = () => ({
      ...scan,
      status: "complete" as const,
      orphanAssets: savedReference ? [] : [candidate],
    });
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "note.md", type: "file", hidden: false, size: 4 },
          { path: "_assets", type: "directory", hidden: false },
          {
            path: candidate.path,
            type: "file",
            hidden: false,
            size: candidate.size,
          },
        ],
      }),
      getScanStatus: async () => scanResult(),
      startScan: async () => {
        scanStarts += 1;
        return scanResult();
      },
      saveText,
      trashEntry,
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    const editor = await screen.findByRole("textbox", {
      name: "本文エディター",
    });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "![](_assets/kept.png)",
        },
      });
    });

    fireEvent.click(
      await screen.findByRole("tab", { name: "未参照ファイル 1" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "_assets/kept.png をごみ箱へ移動",
      }),
    );

    await waitFor(() => expect(saveText).toHaveBeenCalledOnce());
    expect(saveText.mock.calls[0]?.[0]).toMatchObject({
      path: "note.md",
      content: updatedMarkdown("![](_assets/kept.png)"),
    });
    await waitFor(() =>
      expect(
        screen.getByText(
          "最新のスキャンで参照が見つかったため、ごみ箱への移動を中止しました。",
        ),
      ).toBeVisible(),
    );
    expect(scanStarts).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trashEntry).not.toHaveBeenCalled();
  });

  test("rescans on demand and reveals assets that became unreferenced", async () => {
    const candidate = {
      path: "_assets/new-orphan.png",
      size: 24,
      updatedAt: "2026-08-31T00:00:00.000Z",
      reason: "no_current_reference" as const,
      knownReferences: [],
    };
    let scanStarts = 0;
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "_assets", type: "directory", hidden: false },
          {
            path: candidate.path,
            type: "file",
            hidden: false,
            size: candidate.size,
          },
        ],
      }),
      getScanStatus: async () => ({
        ...scan,
        status: "complete",
        orphanAssets: [],
      }),
      startScan: async () => {
        scanStarts += 1;
        return {
          ...scan,
          status: "complete",
          orphanAssets: scanStarts >= 2 ? [candidate] : [],
        };
      },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("tab", { name: "未参照ファイル 0" }));
    const pane = screen.getByRole("region", { name: "未参照ファイル" });
    fireEvent.click(within(pane).getByRole("button", { name: "再スキャン" }));

    expect(
      await within(pane).findByRole("button", {
        name: "_assets/new-orphan.png を開く",
      }),
    ).toBeVisible();
    expect(scanStarts).toBe(2);
  });

  test.each(["before", "after"] as const)(
    "reports a failed orphan recheck %s the trash confirmation where the user is looking",
    async (stage) => {
      const candidate = {
        path: "_assets/orphan.png",
        size: 12,
        updatedAt: "2026-08-31T00:00:00.000Z",
        reason: "no_current_reference" as const,
        knownReferences: [],
      };
      const complete = {
        ...scan,
        status: "complete" as const,
        orphanAssets: [candidate],
      };
      const successfulScans = stage === "before" ? 1 : 2;
      let scanStarts = 0;
      const api = createApi({
        getTree: async () => ({
          entries: [
            { path: "_assets", type: "directory", hidden: false },
            {
              path: candidate.path,
              type: "file",
              hidden: false,
              size: candidate.size,
            },
          ],
        }),
        getScanStatus: async () => complete,
        startScan: async () => {
          scanStarts += 1;
          if (scanStarts > successfulScans) throw new Error("scan_failed");
          return complete;
        },
      });
      render(<App api={api} />);
      await settleEffects();
      fireEvent.click(
        await screen.findByRole("tab", { name: "未参照ファイル 1" }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: "_assets/orphan.png をごみ箱へ移動",
        }),
      );
      if (stage === "after")
        fireEvent.click(
          within(await screen.findByRole("dialog")).getByRole("button", {
            name: "ごみ箱へ移動する",
          }),
        );
      const shown =
        stage === "before"
          ? screen.getByRole("region", { name: "未参照ファイル" })
          : screen.getByRole("dialog");
      expect(await within(shown).findByRole("alert")).toBeVisible();
    },
  );

  test("distinguishes an incomplete orphan analysis from a confirmed empty result", async () => {
    const api = createApi({
      getScanStatus: async () => ({
        ...scan,
        status: "complete",
        orphanAnalysisComplete: false,
        orphanAssets: [],
      }),
      startScan: async () => ({
        ...scan,
        status: "complete",
        orphanAnalysisComplete: false,
        orphanAssets: [],
      }),
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("tab", { name: "未参照ファイル 0" }));
    const pane = screen.getByRole("region", { name: "未参照ファイル" });
    expect(
      within(pane).getByText(
        "読み取れない参照元があるため、未参照かどうかの判定を保留しています。",
      ),
    ).toBeVisible();
    expect(within(pane).queryByText("候補はありません")).toBeNull();
  });

  test("closes the Explorer drawer after opening a file", async ({
    onTestFinished,
  }) => {
    const desktopWidth = window.innerWidth;
    window.innerWidth = 390;
    onTestFinished(() => {
      window.innerWidth = desktopWidth;
    });
    const { container } = render(<App api={createApi()} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("button", { name: "ファイル一覧を開く" }));
    const explorer = container.querySelector(".explorer-panel");
    expect(explorer).toHaveClass("drawer-open");

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    expect(explorer).not.toHaveClass("drawer-open");
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
  });

  test("shows managed timestamps above the editor and edits other properties in the right pane", async () => {
    const source =
      "---\ncreated_at: 2026-08-29T09:00:00+09:00\nupdated_at: 2026-08-29T10:00:00+09:00\ntitle: Hello\n---\nBody\n";
    const { container } = render(
      <App
        api={createApi({
          readFile: async () => ({
            kind: "text",
            content: source,
            revision: "revision-1",
            size: source.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    expect(container.querySelector(".document-properties")).toBeNull();
    const timestamps = screen.getByLabelText("管理日時");
    expect(timestamps).toHaveTextContent("作成日時2026-08-29 09:00:00 +09:00");
    expect(timestamps).toHaveTextContent("更新日時2026-08-29 10:00:00 +09:00");
    expect(timestamps.closest(".editor-panel")).not.toBeNull();
    expect(
      timestamps.compareDocumentPosition(
        screen.getByRole("textbox", { name: "本文エディター" }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "属性" }));
    const pane = screen.getByRole("tabpanel", { name: "属性" });
    expect(pane).not.toContainElement(timestamps);
    expect(
      within(pane).queryByRole("region", { name: "属性 created_at" }),
    ).toBeNull();
    expect(
      within(pane).queryByRole("region", { name: "属性 updated_at" }),
    ).toBeNull();
    const property = within(pane).getByRole("region", { name: "属性 title" });
    expect(property).toBeVisible();
    fireEvent.change(within(property).getByRole("textbox", { name: "値" }), {
      target: { value: "Sidebar title" },
    });
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveTextContent("title: Sidebar title");
    expect(container.querySelectorAll(".markdown-properties")).toHaveLength(1);
    expect(
      screen.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
  });

  test("operates right-pane tabs with standard keyboard focus and panel relationships", async () => {
    render(<App api={createApi()} />);
    await settleEffects();

    const tocTab = screen.getByRole("tab", { name: "目次" });
    const orphanTab = screen.getByRole("tab", {
      name: "未参照ファイル 0",
    });
    const propertiesTab = screen.getByRole("tab", { name: "属性" });
    const linksTab = screen.getByRole("tab", { name: "リンク関係" });
    expect(tocTab).toHaveAttribute("tabindex", "0");
    expect(orphanTab).toHaveAttribute("tabindex", "-1");
    expect(propertiesTab).toHaveAttribute("tabindex", "-1");
    expect(linksTab).toHaveAttribute("tabindex", "-1");

    tocTab.focus();
    fireEvent.keyDown(tocTab, { key: "ArrowRight" });
    expect(orphanTab).toHaveFocus();
    expect(orphanTab).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(orphanTab, { key: "End" });
    const diagnosticsTab = screen.getByRole("tab", { name: "診断情報" });
    expect(diagnosticsTab).toHaveFocus();
    expect(diagnosticsTab).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(diagnosticsTab, { key: "ArrowLeft" });
    expect(linksTab).toHaveFocus();
    expect(linksTab).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(linksTab, { key: "ArrowLeft" });
    expect(propertiesTab).toHaveFocus();
    expect(propertiesTab).toHaveAttribute("aria-selected", "true");
    expect(propertiesTab).toHaveAttribute(
      "aria-controls",
      "right-pane-properties",
    );
    expect(screen.getByRole("tabpanel")).toHaveAttribute(
      "aria-labelledby",
      propertiesTab.id,
    );
  });

  test("preserves unfinished property form state when switching right-pane tabs", async () => {
    const source = "---\ntitle: Hello\n---\nBody\n";
    render(
      <App
        api={createApi({
          readFile: async () => ({
            kind: "text",
            content: source,
            revision: "revision-1",
            size: source.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "属性" }));
    fireEvent.change(screen.getByRole("textbox", { name: "新しい属性名" }), {
      target: { value: "draft-property" },
    });

    fireEvent.click(screen.getByRole("tab", { name: "目次" }));
    expect(screen.queryByRole("textbox", { name: "新しい属性名" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "属性" }));

    expect(screen.getByRole("textbox", { name: "新しい属性名" })).toHaveValue(
      "draft-property",
    );
  });

  test("opens linked document content and relationships even when scan status is unavailable", async () => {
    const getReferences = vi.fn(async (path: string) => ({
      path,
      status: "complete" as const,
      analysisComplete: true,
      outgoing:
        path === "note.md"
          ? [
              {
                kind: "wiki" as const,
                sourcePath: "note.md",
                rawTarget: "day",
                targetPath: "notes/day.md",
                occurrences: 1,
              },
            ]
          : path === "notes/day.md"
            ? [
                {
                  kind: "markdown" as const,
                  sourcePath: "notes/day.md",
                  rawTarget: "../note.md",
                  targetPath: "note.md",
                  occurrences: 3,
                },
              ]
            : [],
      backlinks: [],
      broken: [],
    }));
    const readFile = vi.fn(async (path: string) => ({
      kind: "text" as const,
      content: path === "note.md" ? "Note source [[day]]" : "Linked day source",
      revision: `revision:${path}`,
      size: 30,
      encoding: "utf-8" as const,
      bom: false,
      newline: "lf" as const,
    }));
    render(
      <App
        api={createApi({
          getReferences,
          readFile,
          getScanStatus: async () => {
            throw new Error("scanner unavailable");
          },
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    expect(
      EditorView.findFromDOM(
        await screen.findByRole("textbox", { name: "本文エディター" }),
      )?.state.doc.toString(),
    ).toBe("Note source [[day]]");
    fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
    await waitFor(() => expect(getReferences).toHaveBeenCalledWith("note.md"));
    fireEvent.click(
      await screen.findByRole("button", { name: "notes/day.md" }),
    );

    await waitFor(() =>
      expect(readFile.mock.calls.map(([path]) => path)).toContain(
        "notes/day.md",
      ),
    );
    await waitFor(() =>
      expect(
        EditorView.findFromDOM(
          screen.getByRole("textbox", { name: "本文エディター" }),
        )?.state.doc.toString(),
      ).toBe("Linked day source"),
    );
    expect(
      screen.getByText("notes/day.md", { selector: "strong.document-path" }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "day.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await waitFor(() =>
      expect(getReferences).toHaveBeenCalledWith("notes/day.md"),
    );
    const referencePane = within(
      screen.getByRole("region", { name: "リンク関係" }),
    );
    const linkedReference = await referencePane.findByRole("button", {
      name: "note.md",
    });
    expect(linkedReference).toBeVisible();
    expect(linkedReference.closest("li")).toHaveTextContent(
      "Markdown · 3 箇所",
    );
    expect(
      referencePane.getByRole("button", { name: "外向きリンク 1" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "notes/day.md" })).toBeNull();
  });

  test("does not replace current link relationships with a late response for the previous document", async () => {
    const first =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["getReferences"]>>>();
    const getReferences = vi.fn((path: string) =>
      path === "note.md"
        ? first.promise
        : Promise.resolve({
            path,
            status: "complete" as const,
            analysisComplete: true,
            outgoing: [
              {
                kind: "wiki" as const,
                sourcePath: path,
                rawTarget: "note",
                targetPath: "note.md",
                occurrences: 1,
              },
            ],
            backlinks: [],
            broken: [],
          }),
    );
    render(<App api={createApi({ getReferences })} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
    await waitFor(() => expect(getReferences).toHaveBeenCalledWith("note.md"));

    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await waitFor(() =>
      expect(getReferences).toHaveBeenCalledWith("notes/day.md"),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "note.md" })).toBeVisible(),
    );

    first.resolve({
      path: "note.md",
      status: "complete",
      analysisComplete: true,
      outgoing: [
        {
          kind: "wiki",
          sourcePath: "note.md",
          rawTarget: "stale",
          targetPath: "stale.md",
          occurrences: 1,
        },
      ],
      backlinks: [],
      broken: [],
    });
    await settleEffects();

    expect(screen.queryByRole("button", { name: "stale.md" })).toBeNull();
    expect(screen.getByRole("button", { name: "note.md" })).toBeVisible();
  });

  test("clears loaded link relationships after closing the final document", async () => {
    const getReferences = vi.fn(async (path: string) => ({
      path,
      status: "complete" as const,
      analysisComplete: true,
      outgoing: [
        {
          kind: "wiki" as const,
          sourcePath: path,
          rawTarget: "stale",
          targetPath: "stale.md",
          occurrences: 1,
        },
      ],
      backlinks: [],
      broken: [],
    }));
    render(<App api={createApi({ getReferences })} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "stale.md" })).toBeVisible(),
    );

    fireEvent.click(screen.getByRole("button", { name: "note.md を閉じる" }));

    await waitFor(() =>
      expect(
        screen.getByText("リンク関係を確認するファイルを開いてください。"),
      ).toBeVisible(),
    );
    expect(screen.queryByRole("button", { name: "stale.md" })).toBeNull();
  });

  test("ignores an in-flight link response after closing the final document", async () => {
    const response =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["getReferences"]>>>();
    render(
      <App
        api={createApi({
          getReferences: () => response.promise,
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
    fireEvent.click(screen.getByRole("button", { name: "note.md を閉じる" }));
    await waitFor(() =>
      expect(
        screen.getByText("リンク関係を確認するファイルを開いてください。"),
      ).toBeVisible(),
    );

    response.resolve({
      path: "note.md",
      status: "complete",
      analysisComplete: true,
      outgoing: [
        {
          kind: "wiki",
          sourcePath: "note.md",
          rawTarget: "stale",
          targetPath: "stale.md",
          occurrences: 1,
        },
      ],
      backlinks: [],
      broken: [],
    });
    await settleEffects();

    expect(screen.queryByRole("button", { name: "stale.md" })).toBeNull();
    expect(
      screen.getByText("リンク関係を確認するファイルを開いてください。"),
    ).toBeVisible();
  });

  test("reloads document references once after a manual rescan", async () => {
    const completeScan = { ...scan, status: "complete" as const };
    const getReferences = vi.fn(createApi().getReferences);
    const manualScan =
      Promise.withResolvers<Awaited<ReturnType<BrowserApi["startScan"]>>>();
    const startScan = vi.fn(() =>
      startScan.mock.calls.length === 1
        ? Promise.resolve({ ...completeScan })
        : manualScan.promise,
    );
    render(
      <App
        api={createApi({
          getReferences,
          getScanStatus: async () => completeScan,
          startScan,
        })}
      />,
    );
    await settleEffects();
    await waitFor(() => expect(startScan).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
    await waitFor(() => expect(getReferences).toHaveBeenCalledWith("note.md"));
    getReferences.mockClear();

    const rescan = screen.getByRole("button", { name: "再スキャン" });
    await waitFor(() => expect(rescan).toBeEnabled());
    fireEvent.click(rescan);
    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "リンク関係" })).getByRole(
          "status",
        ),
      ).toHaveTextContent(
        "再スキャン中です。表示中のリンク関係は前回の結果です。",
      ),
    );
    expect(getReferences).not.toHaveBeenCalled();

    manualScan.resolve({ ...completeScan });

    await waitFor(() => expect(getReferences).toHaveBeenCalled());
    await settleEffects();
    expect(getReferences).toHaveBeenCalledTimes(1);
  });

  test("does not rescan document references when draft flushing fails", async () => {
    const completeScan = { ...scan, status: "complete" as const };
    const startScan = vi.fn(async () => completeScan);
    const flushDrafts = vi.fn(async () => {
      throw new Error("draft flush failed");
    });
    render(
      <App
        api={createApi({
          getScanStatus: async () => completeScan,
          startScan,
        })}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts,
        }}
      />,
    );
    await settleEffects();
    await waitFor(() => expect(startScan).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
    await screen.findByText("外向きリンクはありません");

    fireEvent.click(screen.getByRole("button", { name: "再スキャン" }));

    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "リンク関係" })).getByRole(
          "alert",
        ),
      ).toHaveTextContent(
        "編集中のファイルを保存できないため、リンク関係を更新できません。",
      ),
    );
    expect(flushDrafts).toHaveBeenCalledOnce();
    expect(startScan).toHaveBeenCalledOnce();
  });

  test("does not rescan document references while autosave is temporarily disabled", async () => {
    const completeScan = { ...scan, status: "complete" as const };
    const startScan = vi.fn(async () => completeScan);
    const recovery = Promise.withResolvers<{
      path: string;
      content: string;
      revision: string;
    }>();
    const recoverStaleMutation = vi.fn(() => recovery.promise);
    render(
      <App
        api={createApi({
          getScanStatus: async () => completeScan,
          startScan,
        })}
        sync={{
          enqueueDraft: async () => undefined,
          flushDrafts: async () => undefined,
          recoverStaleMutation,
          staleRecoveries: [
            {
              claimId: "draft:note.md",
              kind: "draft",
              actions: ["reapply", "copy"],
              requestedPath: "note.md",
              effectivePath: "note.md",
              content: "recoverable edit",
              updatedAt: 1,
            },
          ],
        }}
      />,
    );
    await settleEffects();
    await waitFor(() => expect(startScan).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(
      screen.getByRole("button", { name: "現在のファイルへ再適用" }),
    );
    await waitFor(() => expect(recoverStaleMutation).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "現在のファイルへ再適用" }),
      ).toBeDisabled(),
    );
    fireEvent.click(screen.getByRole("tab", { name: "リンク関係" }));
    await screen.findByText("外向きリンクはありません");

    fireEvent.click(screen.getByRole("button", { name: "再スキャン" }));

    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "リンク関係" })).getByRole(
          "alert",
        ),
      ).toHaveTextContent(
        "編集中のファイルを保存できないため、リンク関係を更新できません。",
      ),
    );
    expect(startScan).toHaveBeenCalledOnce();

    recovery.resolve({
      path: "note.md",
      content: "recoverable edit",
      revision: "recovered-revision",
    });
    await settleEffects();
  });

  test("routes one property edit through the existing draft and autosave path without remounting CodeMirror", async () => {
    vi.useFakeTimers();
    const initial = "---\ntitle: Hello\n---\nBody\n";
    const enqueueDraft = vi.fn(async () => undefined);
    const saves: Parameters<BrowserApi["saveText"]>[0][] = [];
    const api = createApi({
      readFile: async () => ({
        kind: "text",
        content: initial,
        revision: "revision-1",
        size: initial.length,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
      saveText: async (request) => {
        saves.push(request);
        return operationResult(
          request.operationId,
          "save",
          request.path,
          "revision-2",
          `---\ncreated_at: 2026-08-29T00:00:00.000Z\nupdated_at: 2026-08-29T01:00:00.000Z\ntitle: World\n---\nBody\n`,
        );
      },
    });
    render(
      <App
        api={api}
        sync={{ enqueueDraft, flushDrafts: async () => undefined }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "属性" }));
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");

    fireEvent.change(
      within(screen.getByRole("region", { name: "属性 title" })).getByRole(
        "textbox",
        { name: "値" },
      ),
      { target: { value: "World" } },
    );

    expect(EditorView.findFromDOM(editor)).toBe(view);
    expect(view.state.doc.toString()).toContain("title: World");
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
    expect(enqueueDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "note.md",
        baseRevision: "revision-1",
        content: expect.stringContaining("title: World"),
      }),
    );

    await act(async () => vi.advanceTimersByTime(500));
    expect(saves).toHaveLength(1);
    expect(saves[0]?.content).toContain("title: World");
    expect(view.state.doc.toString()).toContain("created_at:");
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(saves).toHaveLength(1);
    expect(enqueueDraft).toHaveBeenCalledTimes(1);
  });

  test("makes a property edit undoable in the same EditorView and sends undo and redo through the shared update path", async () => {
    vi.useFakeTimers();
    const initial = "---\ntitle: Hello\n---\nBody\n";
    const enqueueDraft = vi.fn(async () => undefined);
    render(
      <App
        api={createApi({
          readFile: async () => ({
            kind: "text",
            content: initial,
            revision: "revision-1",
            size: initial.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
        sync={{ enqueueDraft, flushDrafts: async () => undefined }}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "属性" }));
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");

    fireEvent.change(
      within(screen.getByRole("region", { name: "属性 title" })).getByRole(
        "textbox",
        { name: "値" },
      ),
      { target: { value: "World" } },
    );
    expect(EditorView.findFromDOM(editor)).toBe(view);
    expect(view.state.doc.toString()).toContain("title: World");

    act(() => expect(undo(view)).toBe(true));
    expect(view.state.doc.toString().replace(/^updated_at: .*\n/m, "")).toBe(
      initial,
    );
    expect(
      within(screen.getByRole("region", { name: "属性 title" })).getByRole(
        "textbox",
        { name: "値" },
      ),
    ).toHaveValue("Hello");

    act(() => expect(redo(view)).toBe(true));
    expect(view.state.doc.toString()).toContain("title: World");
    expect(enqueueDraft).toHaveBeenCalledTimes(3);
  });

  test("updates property fields immediately from the current unsaved CodeMirror source", async () => {
    const initial = "---\ntitle: First\n---\nBody\n";
    render(
      <App
        api={createApi({
          readFile: async () => ({
            kind: "text",
            content: initial,
            revision: "revision-1",
            size: initial.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "属性" }));
    const view = EditorView.findFromDOM(
      screen.getByRole("textbox", { name: "本文エディター" }),
    );
    if (!view) throw new Error("CodeMirror EditorView was not created");

    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "---\ntitle: Second\n---\nBody\n",
        },
      });
    });

    expect(
      within(screen.getByRole("region", { name: "属性 title" })).getByRole(
        "textbox",
        { name: "値" },
      ),
    ).toHaveValue("Second");
  });

  test("isolates unfinished property form state between Markdown document sessions", async () => {
    const sources: Record<string, string> = {
      "note.md": "---\ntitle: First\ntags: [one]\n---\nBody A\n",
      "notes/day.md": "---\ntitle: Second\ntags: [two]\n---\nBody B\n",
    };
    render(
      <App
        api={createApi({
          readFile: async (path) => ({
            kind: "text",
            content: sources[path] ?? "",
            revision: `${path}-revision`,
            size: sources[path]?.length ?? 0,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "属性" }));
    const firstEditor = screen.getByRole("textbox", {
      name: "本文エディター",
    });
    const firstView = EditorView.findFromDOM(firstEditor);
    if (!firstView) throw new Error("CodeMirror EditorView was not created");

    fireEvent.change(screen.getByRole("textbox", { name: "新しい属性名" }), {
      target: { value: "draft-property" },
    });
    fireEvent.change(
      screen.getByRole("combobox", { name: "新しい属性の種類" }),
      { target: { value: "link" } },
    );
    fireEvent.change(screen.getByRole("textbox", { name: "新しい属性の値" }), {
      target: { value: "[[Draft]]" },
    });
    fireEvent.change(
      within(screen.getByRole("region", { name: "属性 title" })).getByRole(
        "textbox",
        { name: "属性名" },
      ),
      { target: { value: "draft-title" } },
    );
    const firstTags = screen.getByRole("region", {
      name: "属性 tags",
    });
    fireEvent.change(
      within(firstTags).getByRole("combobox", {
        name: "追加する項目の種類",
      }),
      { target: { value: "number" } },
    );
    fireEvent.change(
      within(firstTags).getByRole("spinbutton", {
        name: "追加する項目の値",
      }),
      { target: { value: "7" } },
    );

    fireEvent.click(screen.getByRole("treeitem", { name: "day.md" }));
    await settleEffects();
    const secondEditor = screen.getByRole("textbox", {
      name: "本文エディター",
    });
    const secondView = EditorView.findFromDOM(secondEditor);
    if (!secondView) throw new Error("CodeMirror EditorView was not recreated");

    expect(secondView).not.toBe(firstView);
    expect(screen.getByRole("textbox", { name: "新しい属性名" })).toHaveValue(
      "",
    );
    expect(
      screen.getByRole("combobox", { name: "新しい属性の種類" }),
    ).toHaveValue("");
    expect(
      screen.queryByRole("textbox", { name: "新しい属性の値" }),
    ).toBeNull();
    expect(
      within(screen.getByRole("region", { name: "属性 title" })).getByRole(
        "textbox",
        { name: "属性名" },
      ),
    ).toHaveValue("title");
    const secondTags = screen.getByRole("region", {
      name: "属性 tags",
    });
    expect(
      within(secondTags).getByRole("combobox", {
        name: "追加する項目の種類",
      }),
    ).toHaveValue("");
    expect(
      within(secondTags).queryByRole("spinbutton", {
        name: "追加する項目の値",
      }),
    ).toBeNull();
  });

  test("shows properties in the right pane for editable Markdown only", async () => {
    const sources: Record<string, string> = {
      "note.md": "---\ntitle: Markdown\n---\nBody\n",
      "page.html": "<h1>HTML</h1>",
      "plain.txt": "plain",
    };
    const api = createApi({
      getTree: async () => ({
        entries: [
          { path: "note.md", type: "file", hidden: false, size: 20 },
          { path: "page.html", type: "file", hidden: false, size: 14 },
          { path: "plain.txt", type: "file", hidden: false, size: 5 },
          { path: "locked.md", type: "file", hidden: false, size: 10 },
          { path: "image.png", type: "file", hidden: false, size: 10 },
        ],
      }),
      readFile: async (path) =>
        path === "image.png" || path === "locked.md"
          ? {
              kind: "binary",
              revision: `${path}-revision`,
              size: 10,
              mediaType: path === "locked.md" ? "text/markdown" : "image/png",
              reason: "unsupported_encoding",
            }
          : {
              kind: "text",
              content: sources[path] ?? "",
              revision: `${path}-revision`,
              size: sources[path]?.length ?? 0,
              encoding: "utf-8",
              bom: false,
              newline: "lf",
            },
    });
    render(<App api={api} />);
    await settleEffects();

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    fireEvent.click(screen.getByRole("tab", { name: "属性" }));
    expect(screen.getByRole("region", { name: "属性 title" })).toBeVisible();

    for (const path of ["page.html", "plain.txt", "locked.md", "image.png"]) {
      fireEvent.click(screen.getByRole("treeitem", { name: path }));
      await settleEffects();
      expect(screen.queryByRole("region", { name: "属性 title" })).toBeNull();
      expect(
        within(screen.getByRole("region", { name: "属性" })).getByText(
          "編集可能なMarkdownファイルを開くと表示されます。",
        ),
      ).toBeVisible();
    }
  });

  test.each(["_assets", "media/images"])(
    "quick-opens Vault files with optional assets from %s",
    async (assetDirectory) => {
      const readFile = vi.fn(createApi().readFile);
      render(
        <App
          api={createApi({
            readFile,
            getSettings: async () => ({ assetDirectory }),
            getTree: async () => ({
              entries: [
                ...tree.entries,
                { path: assetDirectory, type: "directory", hidden: false },
                {
                  path: `${assetDirectory}/day.txt`,
                  type: "file",
                  hidden: false,
                  size: 4,
                },
                {
                  path: `${assetDirectory}-notes.txt`,
                  type: "file",
                  hidden: false,
                  size: 4,
                },
              ],
            }),
          })}
        />,
      );
      await settleEffects();

      fireEvent.click(
        within(screen.getByRole("banner")).getByRole("button", {
          name: "クイックオープン",
        }),
      );
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "クイックオープン" }),
        { key: "Escape" },
      );
      fireEvent.keyDown(window, {
        altKey: true,
        shiftKey: true,
        code: "KeyO",
        key: "o",
      });
      const switcher = screen.getByRole("dialog", { name: "クイックオープン" });
      const query = within(switcher).getByRole("combobox", {
        name: "クイックオープン",
      });
      expect(query).toHaveFocus();
      expect(
        within(switcher)
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual([
        "note.mdnote.md",
        "day.mdnotes/day.md",
        `${assetDirectory.split("/").at(-1)}-notes.txt${assetDirectory}-notes.txt`,
      ]);

      const includeAssets = within(switcher).getByRole("checkbox", {
        name: "添付ファイルを含める",
      });
      expect(includeAssets).not.toBeChecked();

      fireEvent.change(query, { target: { value: "day" } });
      expect(within(switcher).getAllByRole("option")).toHaveLength(1);
      fireEvent.click(includeAssets);
      expect(query).toHaveValue("day");
      expect(within(switcher).getAllByRole("option")).toHaveLength(2);
      fireEvent.click(includeAssets);
      expect(within(switcher).getAllByRole("option")).toHaveLength(1);
      fireEvent.click(includeAssets);
      fireEvent.keyDown(query, { key: "ArrowDown" });
      fireEvent.keyDown(query, { key: "Enter" });

      await waitFor(() =>
        expect(readFile.mock.calls.map(([path]) => path)).toContain(
          `${assetDirectory}/day.txt`,
        ),
      );
      expect(
        screen.queryByRole("dialog", { name: "クイックオープン" }),
      ).toBeNull();
    },
  );

  test("overrides browser defaults for available shortcuts from Explorer and restores focus across nested dialogs", async () => {
    render(<App api={createApi()} />);
    await settleEffects();

    const treeItem = screen.getByRole("treeitem", {
      name: "note.md",
    });
    treeItem.focus();
    const openPalette = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      altKey: true,
      shiftKey: true,
      code: "KeyP",
      key: "P",
    });
    treeItem.dispatchEvent(openPalette);

    expect(openPalette.defaultPrevented).toBe(true);
    const palette = await screen.findByRole("dialog", {
      name: "コマンドパレット",
    });
    const paletteInput = within(palette).getByRole("combobox");
    fireEvent.change(paletteInput, { target: { value: "新しいノート" } });
    fireEvent.keyDown(paletteInput, { key: "Enter" });

    const operation = await screen.findByRole("dialog", {
      name: "ファイルを作成",
    });
    expect(within(operation).getByRole("textbox")).toHaveFocus();
    fireEvent.click(
      within(operation).getByRole("button", { name: "キャンセル" }),
    );
    await waitFor(() => expect(treeItem).toHaveFocus());

    const closeBrowserTab = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "w",
      repeat: true,
    });
    treeItem.dispatchEvent(closeBrowserTab);
    expect(closeBrowserTab.defaultPrevented).toBe(false);

    const save = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "s",
    });
    treeItem.dispatchEvent(save);
    expect(save.defaultPrevented).toBe(true);
  });

  test("disables split-view commands on compact screens", async () => {
    const oldWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    try {
      render(<App api={createApi()} />);
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      fireEvent.click(screen.getByRole("button", { name: "コマンドパレット" }));
      const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
      fireEvent.change(within(palette).getByRole("combobox"), {
        target: { value: "split view" },
      });
      expect(
        within(palette).getByRole("option", { name: "分割表示にする" }),
      ).toHaveAttribute("aria-disabled", "true");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: oldWidth,
      });
    }
  });

  test("searches palette commands in Japanese and English and runs them from the mobile entry point", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();

    const mobileToolbar = screen.getByRole("banner");
    expect(
      within(mobileToolbar).getByRole("button", { name: "クイックオープン" }),
    ).toBeInTheDocument();
    expect(
      within(mobileToolbar).getByRole("button", { name: "コマンドパレット" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyP",
      key: "p",
    });
    const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
    const query = within(palette).getByRole("combobox", {
      name: "コマンドパレット",
    });
    for (const [english, japanese] of [
      ["insert table", "表を挿入"],
      ["format table", "表を整形"],
      ["add row above", "上に行を追加"],
      ["add row below", "下に行を追加"],
      ["delete row", "行を削除"],
      ["move row up", "行を上へ移動"],
      ["move row down", "行を下へ移動"],
      ["add column left", "左に列を追加"],
      ["add column right", "右に列を追加"],
      ["delete column", "列を削除"],
      ["move column left", "列を左へ移動"],
      ["move column right", "列を右へ移動"],
      ["align left", "左揃え"],
      ["align center", "中央揃え"],
      ["align right", "右揃え"],
      ["insert link", "リンクを挿入"],
      ["quick open", "クイックオープン"],
      ["new note", "新しいノートを作成"],
      ["save file", "現在のファイルを保存"],
      ["toggle preview", "編集とプレビューを切り替える"],
      ["split view", "分割表示にする"],
      ["close tab", "現在のタブを閉じる"],
      ["pin tab", "現在のタブを固定"],
      ["collapse explorer", "ファイル一覧を折りたたむ"],
      ["collapse right pane", "右ペインを折りたたむ"],
    ]) {
      for (const phrase of [english, japanese]) {
        fireEvent.change(query, { target: { value: phrase } });
        expect(within(palette).getAllByRole("option")[0]).toHaveTextContent(
          japanese,
        );
      }
    }
    fireEvent.change(query, { target: { value: "NEW NOTE" } });
    expect(
      within(palette).queryByRole("option", { name: "新しいノートを作成" }),
    ).toBeNull();
    fireEvent.change(query, { target: { value: "new note" } });
    fireEvent.keyDown(query, { key: "Enter" });

    expect(
      await screen.findByRole("dialog", { name: "ファイルを作成" }),
    ).toBeVisible();
  });

  test("runs table editing and insertion and link insertion through the command palette", async () => {
    const source = "| A | B |\n| --- | --- |\n| x | y |";
    render(
      <App
        api={createApi({
          readFile: async () => ({
            kind: "text",
            content: source,
            revision: "revision-1",
            size: source.length,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          }),
        })}
      />,
    );
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const view = EditorView.findFromDOM(editor);
    if (!view) throw new Error("CodeMirror EditorView was not created");
    view.dispatch({ selection: { anchor: 2 } });
    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyP",
      key: "p",
    });
    let query = screen.getByRole("combobox", { name: "コマンドパレット" });
    fireEvent.change(query, { target: { value: "右に列を追加" } });
    fireEvent.keyDown(query, { key: "Enter" });
    expect(
      splitFrontmatter(view.state.doc.toString())
        ?.body.split("\n")[0]
        ?.match(/\|/g),
    ).toHaveLength(4);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toEqual(updatedMarkdown(source));
    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyP",
      key: "p",
    });
    query = screen.getByRole("combobox", { name: "コマンドパレット" });
    fireEvent.change(query, { target: { value: "表を挿入" } });
    fireEvent.keyDown(query, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "表を挿入" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyP",
      key: "p",
    });
    query = screen.getByRole("combobox", { name: "コマンドパレット" });
    fireEvent.change(query, { target: { value: "リンクを挿入" } });
    fireEvent.keyDown(query, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "リンクを挿入" })).toBeVisible();
  });

  test("maps fixed new, preview, and close shortcuts to workspace commands", async () => {
    render(<App api={createApi()} />);
    await settleEffects();

    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyN",
      key: "n",
    });
    expect(
      screen.getByRole("dialog", { name: "ファイルを作成" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));

    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "note.md" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyE",
      key: "e",
    });
    expect(screen.getByRole("button", { name: "プレビュー" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.keyDown(window, {
      altKey: true,
      shiftKey: true,
      code: "KeyW",
      key: "w",
    });
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "note.md" })).toBeNull(),
    );
  });
  test("opens full-text search from the editor with Alt+Shift+F", async () => {
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: {
        configurable: true,
        value() {
          this.setAttribute("open", "");
        },
      },
      close: {
        configurable: true,
        value() {
          this.removeAttribute("open");
        },
      },
    });
    try {
      render(
        <App
          api={createApi({
            search: async () => ({
              results: [],
              scope: "vault",
              unavailablePaths: [],
            }),
          })}
        />,
      );
      await settleEffects();
      fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
      await settleEffects();
      const editor = screen.getByRole("textbox", { name: "本文エディター" });
      editor.focus();
      fireEvent.keyDown(editor, {
        altKey: true,
        shiftKey: true,
        code: "KeyF",
        key: "F",
      });
      const search = screen.getByRole("dialog", {
        name: "全文検索",
      });
      expect(search).toBeVisible();
      const query = within(search).getByRole("textbox", {
        name: "検索語",
      });
      expect(query).toHaveFocus();
      fireEvent.keyDown(query, {
        altKey: true,
        shiftKey: true,
        code: "KeyN",
        key: "N",
      });
      expect(
        screen.queryByRole("dialog", { name: "ファイルを作成" }),
      ).toBeNull();
      fireEvent(search, new Event("cancel", { cancelable: true }));
      expect(screen.queryByRole("dialog", { name: "全文検索" })).toBeNull();
      fireEvent.keyDown(editor, {
        altKey: true,
        shiftKey: true,
        code: "KeyP",
        key: "P",
      });
      const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
      fireEvent.change(within(palette).getByRole("combobox"), {
        target: { value: "全文検索" },
      });
      fireEvent.click(
        within(palette).getByRole("option", { name: /全文検索/ }),
      );
      expect(
        screen.queryByRole("dialog", { name: "コマンドパレット" }),
      ).toBeNull();
      const paletteSearch = screen.getByRole("dialog", { name: "全文検索" });
      expect(
        within(paletteSearch).getByRole("textbox", { name: "検索語" }),
      ).toHaveFocus();
      fireEvent(paletteSearch, new Event("cancel", { cancelable: true }));
    } finally {
      Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
      Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
    }
  });

  test("keeps workspace shortcuts inactive while inserting a table", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    fireEvent.click(screen.getByRole("treeitem", { name: "note.md" }));
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    fireEvent.keyDown(editor, {
      key: "M",
      code: "KeyM",
      altKey: true,
      shiftKey: true,
    });
    const table = screen.getByRole("dialog", { name: "表を挿入" });
    const rows = within(table).getByRole("spinbutton", { name: "本文行数" });
    fireEvent.keyDown(rows, {
      key: "N",
      code: "KeyN",
      altKey: true,
      shiftKey: true,
    });
    expect(screen.queryByRole("dialog", { name: "ファイルを作成" })).toBeNull();
    expect(table).toBeVisible();
    fireEvent.keyDown(rows, { key: "Escape" });
    fireEvent.keyDown(editor, {
      key: "N",
      code: "KeyN",
      altKey: true,
      shiftKey: true,
    });
    expect(
      screen.getByRole("dialog", { name: "ファイルを作成" }),
    ).toBeVisible();
  });

  test("opens shortcut help with ? and from the palette, then restores focus", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    const file = screen.getByRole("treeitem", { name: "note.md" });
    file.focus();
    fireEvent.keyDown(file, { key: "?", shiftKey: true });
    const help = screen.getByRole("dialog", { name: "ショートカット一覧" });
    expect(
      within(help).getByRole("heading", { name: "基本の編集操作" }),
    ).toBeVisible();
    expect(
      within(help).getByRole("heading", { name: "Slate 固有の操作" }),
    ).toBeVisible();
    for (const key of [
      "Ctrl/Cmd+S",
      "Ctrl/Cmd+Z",
      "Ctrl/Cmd+B",
      "Ctrl/Cmd+I",
      ...["O", "F", "P", "N", "E", "W", "K", "M", "H", "X"].map(
        (key) => `Alt+Shift+${key}`,
      ),
    ]) {
      expect(within(help).getByText(key, { exact: true })).toBeVisible();
    }
    fireEvent.keyDown(help, { key: "Escape" });
    await waitFor(() => expect(file).toHaveFocus());
    expect(
      screen.queryByRole("dialog", { name: "ショートカット一覧" }),
    ).toBeNull();
    fireEvent.keyDown(file, {
      key: "P",
      code: "KeyP",
      altKey: true,
      shiftKey: true,
    });
    const palette = screen.getByRole("dialog", { name: "コマンドパレット" });
    fireEvent.change(within(palette).getByRole("combobox"), {
      target: { value: "ショートカット一覧" },
    });
    fireEvent.click(within(palette).getByRole("option"));
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "ショートカット一覧" }),
      ).getByRole("button", { name: "閉じる" }),
    );
    await waitFor(() => expect(file).toHaveFocus());
  });

  test("keeps ? in text inputs and ignores retired workspace shortcuts", async () => {
    render(<App api={createApi()} />);
    await settleEffects();
    const file = screen.getByRole("treeitem", { name: "note.md" });
    file.focus();
    for (const key of ["o", "p", "e"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      file.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    fireEvent.keyDown(file, { key: "?", isComposing: true });
    expect(
      screen.queryByRole("dialog", { name: "ショートカット一覧" }),
    ).toBeNull();
    fireEvent.click(file);
    await settleEffects();
    const editor = screen.getByRole("textbox", { name: "本文エディター" });
    const typing = new KeyboardEvent("keydown", {
      key: "?",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    editor.dispatchEvent(typing);
    expect(typing.defaultPrevented).toBe(false);
    expect(
      screen.queryByRole("dialog", { name: "ショートカット一覧" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "設定" }));
    const settings = screen.getByRole("dialog", { name: "設定" });
    fireEvent.keyDown(within(settings).getByLabelText("添付先フォルダー"), {
      key: "?",
    });
    fireEvent.keyDown(
      within(settings).getByRole("button", { name: "閉じる" }),
      { key: "?" },
    );
    expect(
      screen.queryByRole("dialog", { name: "ショートカット一覧" }),
    ).toBeNull();
  });
});

const initialText = "one\ntwo\n";
const submittedText = "one\nsubmitted\n";
const laterText = "one\nlater\n";
const mergedText = "remote\none\nlater\n";
const serverText = "one\nserver\n";

test.each([
  // Scenario, server's first reply, merged, last input, expected device text, number of saves.
  ["reverted before sending", initialText, false, initialText, initialText, 0],
  ["save", submittedText, false, laterText, laterText, 2],
  ["refused before queueing", initialText, false, initialText, initialText, 0],
  ["retry after 503", submittedText, false, initialText, initialText, 3],
  ["live retry after 503", submittedText, false, initialText, initialText, 3],
  ["retry after lost reply", submittedText, false, initialText, initialText, 3],
  ["merged", "remote\none\nsubmitted\n", true, laterText, mergedText, 2],
  ["converged", laterText, true, laterText, laterText, 1],
  ["plain convergence", laterText, false, laterText, laterText, 1],
  [
    "returned to submitted",
    submittedText,
    false,
    submittedText,
    submittedText,
    1,
  ],
  [
    "normalized after returning",
    serverText,
    false,
    submittedText,
    serverText,
    1,
  ],
  ["returned to initial", submittedText, false, initialText, initialText, 2],
  ["queued then confirmed", serverText, true, submittedText, serverText, 1],
  [
    "another tab owns the draft",
    submittedText,
    false,
    submittedText,
    submittedText,
    1,
  ],
  ["server conflict", serverText, true, laterText, "latest server", 1],
  ["keep local", serverText, true, laterText, laterText, 2],
] as const)(
  "retains the correct version after typing during an online save (%s)",
  async (choice, firstReply, merged, lastInput, expected, saveCount) => {
    const name = `slate-in-flight-edit-${choice}`;
    const db = await openSlateDatabase(name);
    const path = "note.txt";
    let content = "one\ntwo\n";
    let revision = "r1";
    let offline = false;
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writes: Array<[string, string]> = [];
    let submittedId: string | undefined;
    const remote = createApi({
      getTree: async () => ({
        entries: [{ path, type: "file", hidden: false, size: content.length }],
      }),
      readFile: async () => {
        if (offline) throw new NetworkError(new TypeError("offline"));
        if (choice === "server conflict" && revision === "r2") {
          revision = "external";
          content = "latest server";
        }
        return {
          kind: "text",
          content,
          revision,
          size: content.length,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        };
      },
      saveText: async (request) => {
        writes.push([request.baseRevision, request.content]);
        if (
          choice === "retry after lost reply" &&
          request.operationId === submittedId
        )
          return operationResult(
            request.operationId,
            "save",
            path,
            revision,
            content,
          );
        if (request.baseRevision !== revision)
          throw new ApiError(409, "revision_conflict");
        if (writes.length === 1) {
          pending.resolve();
          await release.promise;
          if (choice.endsWith("retry after 503"))
            throw new ApiError(503, "unavailable");
          revision = "r2";
          content = firstReply;
          if (choice === "retry after lost reply") {
            submittedId = request.operationId;
            throw new NetworkError(new TypeError("reply lost"));
          }
        } else {
          revision = "r3";
          content = request.content;
        }
        return {
          ...operationResult(
            request.operationId,
            "save",
            path,
            revision,
            content,
          ),
          merged: writes.length === 1 && merged,
        };
      },
    });
    const files = new Map<string, Uint8Array>();
    const vault = {
      read: async (key: string) => files.get(key),
      write: async (key: string, value: Uint8Array) => {
        files.set(key, value);
      },
      remove: async (key: string) => {
        files.delete(key);
      },
      list: async () => [...files.keys()],
    };
    const queue = new DraftQueue({ database: db });
    const engine = new SyncEngine({
      database: db,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(remote, db, vault, engine, queue);
    const sync = {
      enqueueDraft: queue.enqueue.bind(queue),
      flushDrafts: queue.flush.bind(queue),
    };
    const queued = Promise.withResolvers<void>();
    const observedApi: BrowserApi = {
      ...api,
      saveText: async (...args) => {
        const result = await api.saveText(...args);
        if (result.queued) queued.resolve();
        return result;
      },
    };
    const app = render(<App api={observedApi} sync={sync} />);
    const put = IDBObjectStore.prototype.put;
    const rejecting =
      choice === "refused before queueing"
        ? vi
            .spyOn(IDBObjectStore.prototype, "put")
            .mockImplementation(function (
              this: IDBObjectStore,
              ...args: Parameters<IDBObjectStore["put"]>
            ) {
              if (
                this.name === "settings" &&
                String(args[0].key).startsWith("mutationClaim:pending:")
              )
                throw new DOMException("full", "QuotaExceededError");
              return put.apply(this, args);
            })
        : undefined;
    try {
      fireEvent.click(await screen.findByRole("treeitem", { name: path }));
      const editor = await screen.findByRole("textbox", {
        name: "本文エディター",
      });
      const view = EditorView.findFromDOM(editor);
      if (!view) throw new Error("missing editor");
      const edit = (value: string) =>
        act(() =>
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: value },
          }),
        );
      edit(submittedText);
      if (
        choice === "refused before queueing" ||
        choice.endsWith("retry after 503") ||
        choice === "retry after lost reply"
      ) {
        if (choice !== "refused before queueing") {
          await pending.promise;
          release.resolve();
        }
        if (choice === "retry after lost reply")
          await act(async () => queued.promise);
        else
          await waitFor(() =>
            expect(
              document.querySelector(".save-state-current")?.textContent,
            ).toMatch(/エラー|失敗/),
          );
        expect(await db.count("pendingOperations")).toBe(
          choice === "refused before queueing" ? 0 : 1,
        );
        edit(initialText);
        await queue.flush();
        if (choice === "live retry after 503")
          await waitFor(() => expect(writes).toHaveLength(3), {
            timeout: 3000,
          });
        app.unmount();
        const restarted = new SyncEngine({
          database: db,
          vault,
          transport: new BrowserSyncTransport(remote),
        });
        await restarted.initializeLocal();
        await restarted.synchronize();
        const local = await api.readCachedFile?.(path);
        expect(local?.content).toBe(initialText);
        expect(content).toBe(initialText);
        expect(writes).toHaveLength(saveCount);
        expect(await db.getAll("conflicts")).toEqual([]);
        expect(await db.getAll("pendingOperations")).toEqual([]);
        await restarted.stop();
        return;
      }
      if (saveCount === 0) {
        edit(initialText);
        await queue.flush();
        await waitFor(async () =>
          expect(await db.get("drafts", path)).toBeUndefined(),
        );
        app.unmount();
        await engine.initializeLocal();
        expect(await db.count("pendingOperations")).toBe(0);
        expect(writes).toHaveLength(0);
        return;
      }
      await pending.promise;
      if (choice === "queued then confirmed")
        await act(async () => queued.promise);
      edit("one\nlater\n");
      await queue.flush();
      expect(await db.get("drafts", path)).toMatchObject({
        content: "one\nlater\n",
        baseRevision: "r1",
      });
      if (lastInput !== laterText) edit(lastInput);
      await queue.flush();
      const peer = {
        path,
        draftId: "separate-tab",
        revision: 100,
        updatedAt: Date.now(),
        baseRevision: "r1",
        content: lastInput,
      };
      if (choice === "another tab owns the draft") await queue.enqueue(peer);
      release.resolve();
      if (choice === "queued then confirmed") {
        await waitFor(() =>
          expect(engine.state.confirmedSave?.revision).toBe("r2"),
        );
        app.rerender(
          <App api={observedApi} sync={{ ...sync, state: engine.state }} />,
        );
      }
      if (choice === "keep local" || choice === "server conflict") {
        fireEvent.click(
          await screen.findByRole("button", {
            name:
              choice === "keep local" ? "ローカル版を保持" : "サーバー版を使用",
          }),
        );
      }
      await waitFor(() => expect(view.state.doc.toString()).toBe(expected));
      if (saveCount === 2)
        await waitFor(() => expect(writes[1]).toEqual(["r2", expected]));
      await waitFor(async () =>
        expect(await db.count("pendingOperations")).toBe(0),
      );
      expect(writes).toHaveLength(saveCount);
      if (choice === "another tab owns the draft") {
        expect(await db.get("drafts", path)).toEqual(peer);
        return;
      }
      await waitFor(async () =>
        expect(await db.get("drafts", path)).toBeUndefined(),
      );
      app.unmount();
      offline = true;
      await engine.initializeLocal();
      expect(await db.count("pendingOperations")).toBe(0);
      expect((await api.readFile(path)).content).toBe(expected);
    } finally {
      release.resolve();
      rejecting?.mockRestore();
      app.unmount();
      await engine.stop();
      db.close();
      await deleteSlateDatabase(name);
    }
  },
  10000,
);
