import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createApp } from "../src/app";
import { writeAtomicFile } from "../src/change/atomic-file";
import {
  assertStateRootOutsideVault,
  ChangeCoordinator,
  type ChangeCoordinatorOptions,
  type ChangeResult,
  type SaveTextInput,
} from "../src/change/change-coordinator";
import { Ledger } from "../src/storage/ledger";

const now = new Date("2026-08-28T01:02:03.000Z");
const audit = { actor: "alice", client: "browser" };

function revision(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function withCoordinator(
  run: (context: {
    coordinator: ChangeCoordinator;
    ledger: Ledger;
    vaultRoot: string;
    stateRoot: string;
  }) => Promise<void>,
  options: Pick<ChangeCoordinatorOptions, "mutationBarrier"> = {},
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "slate-change-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  await mkdir(stateRoot);
  const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
  const coordinator = new ChangeCoordinator({
    vaultRoot,
    stateRoot,
    ledger,
    now: () => new Date(now),
    ...options,
  });
  try {
    await run({ coordinator, ledger, vaultRoot, stateRoot });
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
}

function mutationBarrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === parties) release();
    await ready;
  };
}

describe("ChangeCoordinator", () => {
  test("rejects a state root inside the Vault", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      expect(() =>
        assertStateRootOutsideVault(vaultRoot, join(vaultRoot, ".slate-state")),
      ).toThrow("state_root_inside_vault");
      expect(() => assertStateRootOutsideVault(vaultRoot, vaultRoot)).toThrow(
        "state_root_inside_vault",
      );
    });
  });

  test("saves Markdown atomically while preserving its text format", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const notePath = join(vaultRoot, "note.md");
      const originalText =
        "---\r\ncreated_at: 2020-01-02 03:04\r\ntitle: Old\r\n---\r\nold\r\n";
      const originalBytes = new Uint8Array([
        0xff,
        0xfe,
        ...new Uint8Array(
          [...originalText].flatMap((character) => {
            const unit = character.charCodeAt(0);
            return [unit & 0xff, unit >> 8];
          }),
        ),
      ]);
      await writeFile(notePath, originalBytes);

      const saved = await coordinator.saveText({
        operationId: "save-format",
        path: "note.md",
        baseRevision: revision(originalBytes),
        content:
          "---\r\ncreated_at: 2020-01-02 03:04\r\ntitle: New\r\n---\r\nnew\r\n",
        ...audit,
      });
      const bytes = new Uint8Array(await readFile(notePath));

      expect(saved.content).toContain("updated_at: 2026-08-28T01:02:03.000Z");
      expect(saved.content).toContain("created_at: 2020-01-02 03:04");
      expect(bytes.slice(0, 2)).toEqual(new Uint8Array([0xff, 0xfe]));
      expect(saved.content?.replaceAll("\r\n", "")).not.toContain("\n");
      expect(saved.revision).toBe(revision(bytes));
    });
  });

  test("does not delete an unowned pre-existing atomic temp file", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const destination = join(vaultRoot, "destination.md");
      const tempPath = join(vaultRoot, ".slate-tmp-fixed");
      await writeFile(tempPath, "belongs to another operation\n");

      await expect(
        writeAtomicFile(
          destination,
          tempPath,
          new TextEncoder().encode("new bytes\n"),
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(await Bun.file(tempPath).text()).toBe(
        "belongs to another operation\n",
      );
      expect(await Bun.file(destination).exists()).toBe(false);
    });
  });

  test("replays a completed operation before checking a now-stale base", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const notePath = join(vaultRoot, "note.md");
      await writeFile(notePath, "first\n");
      const baseRevision = revision("first\n");
      const first = await coordinator.saveText({
        operationId: "replay-save",
        path: "note.md",
        baseRevision,
        content: "second\n",
        ...audit,
      });
      const firstSavedBytes = await Bun.file(notePath).text();

      const replayed = await coordinator.saveText({
        operationId: "replay-save",
        path: "note.md",
        baseRevision,
        content: "second\n",
        ...audit,
      });

      expect(replayed).toEqual({ ...first, replayed: true });
      expect(replayed.replayed).toBe(true);
      expect(await Bun.file(notePath).text()).toBe(firstSavedBytes);
    });
  });

  test.each([
    ["actor", (input: SaveTextInput) => ({ ...input, actor: "bob" })],
    ["client", (input: SaveTextInput) => ({ ...input, client: "mobile" })],
    ["path", (input: SaveTextInput) => ({ ...input, path: "other.md" })],
    [
      "base revision",
      (input: SaveTextInput) => ({
        ...input,
        baseRevision: revision("older\n"),
      }),
    ],
    [
      "content",
      (input: SaveTextInput) => ({ ...input, content: "different\n" }),
    ],
  ] as const)(
    "rejects a completed save ID when only its %s changes",
    async (_field, change) => {
      await withCoordinator(async ({ coordinator, vaultRoot }) => {
        await Promise.all([
          writeFile(join(vaultRoot, "note.md"), "base\n"),
          writeFile(join(vaultRoot, "other.md"), "base\n"),
        ]);
        const input: SaveTextInput = {
          operationId: "save-request-identity",
          path: "note.md",
          baseRevision: revision("base\n"),
          content: "saved\n",
          ...audit,
        };
        await coordinator.saveText(input);

        await expect(coordinator.saveText(change(input))).rejects.toMatchObject(
          {
            code: "operation_id_conflict",
          },
        );
      });
    },
  );

  test.each([
    [
      "create file",
      async (coordinator: ChangeCoordinator, vaultRoot: string) => {
        await coordinator.createFile({
          operationId: "kind-collision",
          path: "created.md",
          content: "first\n",
          ...audit,
        });
        await expect(
          coordinator.createFile({
            operationId: "kind-collision",
            path: "created.md",
            content: "different\n",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(await Bun.file(join(vaultRoot, "created.md")).text()).not.toBe(
          "different\n",
        );
      },
    ],
    [
      "create directory",
      async (coordinator: ChangeCoordinator, vaultRoot: string) => {
        await coordinator.createDirectory({
          operationId: "kind-collision",
          path: "first-directory",
          ...audit,
        });
        await expect(
          coordinator.createDirectory({
            operationId: "kind-collision",
            path: "second-directory",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(
          await Bun.file(join(vaultRoot, "second-directory")).exists(),
        ).toBe(false);
      },
    ],
    [
      "move",
      async (coordinator: ChangeCoordinator, vaultRoot: string) => {
        await Promise.all([
          writeFile(join(vaultRoot, "move-first.md"), "first\n"),
          writeFile(join(vaultRoot, "move-second.md"), "second\n"),
        ]);
        await coordinator.moveEntry({
          operationId: "kind-collision",
          sourcePath: "move-first.md",
          destinationPath: "moved-first.md",
          baseRevision: revision("first\n"),
          ...audit,
        });
        await expect(
          coordinator.moveEntry({
            operationId: "kind-collision",
            sourcePath: "move-second.md",
            destinationPath: "moved-second.md",
            baseRevision: revision("older\n"),
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(await Bun.file(join(vaultRoot, "move-second.md")).text()).toBe(
          "second\n",
        );
      },
    ],
    [
      "duplicate",
      async (coordinator: ChangeCoordinator, vaultRoot: string) => {
        await Promise.all([
          writeFile(join(vaultRoot, "duplicate-first.html"), "first\n"),
          writeFile(join(vaultRoot, "duplicate-second.html"), "second\n"),
        ]);
        await coordinator.duplicateEntry({
          operationId: "kind-collision",
          sourcePath: "duplicate-first.html",
          destinationPath: "first-copy.html",
          ...audit,
        });
        await expect(
          coordinator.duplicateEntry({
            operationId: "kind-collision",
            sourcePath: "duplicate-second.html",
            destinationPath: "second-copy.html",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(
          await Bun.file(join(vaultRoot, "second-copy.html")).exists(),
        ).toBe(false);
      },
    ],
    [
      "trash",
      async (coordinator: ChangeCoordinator, vaultRoot: string) => {
        await Promise.all([
          writeFile(join(vaultRoot, "trash-first.md"), "first\n"),
          writeFile(join(vaultRoot, "trash-second.md"), "second\n"),
        ]);
        await coordinator.trashEntry({
          operationId: "kind-collision",
          path: "trash-first.md",
          baseRevision: revision("first\n"),
          ...audit,
        });
        await expect(
          coordinator.trashEntry({
            operationId: "kind-collision",
            path: "trash-second.md",
            baseRevision: revision("older\n"),
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(await Bun.file(join(vaultRoot, "trash-second.md")).text()).toBe(
          "second\n",
        );
      },
    ],
    [
      "cross-kind",
      async (coordinator: ChangeCoordinator, vaultRoot: string) => {
        await coordinator.createDirectory({
          operationId: "kind-collision",
          path: "directory",
          ...audit,
        });
        await expect(
          coordinator.createFile({
            operationId: "kind-collision",
            path: "cross-kind.md",
            content: "must not be created\n",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(await Bun.file(join(vaultRoot, "cross-kind.md")).exists()).toBe(
          false,
        );
      },
    ],
  ] as const)(
    "rejects a completed operation ID reused by a different %s request",
    async (_kind, run) => {
      await withCoordinator(({ coordinator, vaultRoot }) =>
        run(coordinator, vaultRoot),
      );
    },
  );

  test("fails closed when a completed legacy operation has no request fingerprint", async () => {
    await withCoordinator(async ({ coordinator, ledger }) => {
      ledger.recordPending({
        operationId: "legacy-completed",
        kind: "create_directory",
        destinationPath: "legacy-directory",
        actor: audit.actor,
        client: audit.client,
        observedAt: now.toISOString(),
        payload: {
          result: {
            operationId: "legacy-completed",
            kind: "create_directory",
            path: "legacy-directory",
            replayed: false,
            warnings: [],
          },
        },
      });
      ledger.complete("legacy-completed", {
        operationId: "legacy-completed",
        kind: "create_directory",
        path: "legacy-directory",
        replayed: false,
        warnings: [],
      });

      await expect(
        coordinator.createDirectory({
          operationId: "legacy-completed",
          path: "legacy-directory",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_id_conflict" });
    });
  });

  test("does not false-save a different same-ID request across the real coordinator transport boundary", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "transport.md"), "base\n");
      const transportModulePath = "../../web/src/sync/sync-provider.tsx";
      const { BrowserSyncTransport } = (await import(transportModulePath)) as {
        BrowserSyncTransport: new (api: {
          saveText(request: SaveTextInput): Promise<ChangeResult>;
        }) => {
          save(operation: {
            operationId: string;
            path: string;
            baseRevision: string;
            content: string;
            createdAt: number;
          }): Promise<unknown>;
        };
      };
      const serverErrors: string[] = [];
      const transport = new BrowserSyncTransport({
        saveText: async (request) => {
          try {
            return await coordinator.saveText(request);
          } catch (error) {
            if (error && typeof error === "object" && "code" in error) {
              serverErrors.push(String(error.code));
            }
            throw error;
          }
        },
      });
      const first = {
        operationId: "cross-layer-id",
        path: "transport.md",
        baseRevision: revision("base\n"),
        content: "first\n",
        createdAt: 1,
      };

      await expect(transport.save(first)).resolves.toMatchObject({
        status: "saved",
      });
      await expect(
        transport.save({ ...first, content: "replacement\n", createdAt: 2 }),
      ).resolves.toEqual({ status: "failed", kind: "protocol" });
      await expect(transport.save(first)).resolves.toMatchObject({
        status: "saved",
      });
      expect(serverErrors).toEqual(["operation_id_conflict"]);
      expect(
        await Bun.file(join(vaultRoot, "transport.md")).text(),
      ).not.toContain("replacement");
    });
  });

  test("preserves created_at from the current file rather than the request", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const current =
        "---\ncreated_at: 2020-01-02 03:04\nupdated_at: 2020-01-02T04:05:00Z\n---\nold\n";
      await writeFile(join(vaultRoot, "created-at.md"), current);

      const saved = await coordinator.saveText({
        operationId: "preserve-created-at",
        path: "created-at.md",
        baseRevision: revision(current),
        content:
          "---\ncreated_at: 2099-12-31T23:59:59Z\nupdated_at: 2020-01-02T04:05:00Z\n---\nnew\n",
        ...audit,
      });

      expect(saved.content).toContain("created_at: 2020-01-02 03:04");
      expect(saved.content).not.toContain("created_at: 2099");
    });
  });

  test("rejects a stale revision without mutating the Vault", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const notePath = join(vaultRoot, "note.md");
      await writeFile(notePath, "current\n");

      const staleSave = coordinator.saveText({
        operationId: "stale-save",
        path: "note.md",
        baseRevision: revision("older\n"),
        content: "overwrite\n",
        ...audit,
      });

      await expect(staleSave).rejects.toMatchObject({
        code: "revision_conflict",
      });
      expect(await Bun.file(notePath).text()).toBe("current\n");
      expect(ledger.getOperation("stale-save")).toBeUndefined();
    });
  });

  test("serializes concurrent saves from the same base revision", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await writeFile(join(vaultRoot, "concurrent.md"), "base\n");
        const baseRevision = revision("base\n");

        const outcomes = await Promise.allSettled([
          coordinator.saveText({
            operationId: "concurrent-first",
            path: "concurrent.md",
            baseRevision,
            content: "first\n",
            ...audit,
          }),
          coordinator.saveText({
            operationId: "concurrent-second",
            path: "concurrent.md",
            baseRevision,
            content: "second\n",
            ...audit,
          }),
        ]);

        expect(
          outcomes.filter((outcome) => outcome.status === "fulfilled"),
        ).toHaveLength(1);
        const rejected = outcomes.find(
          (outcome) => outcome.status === "rejected",
        );
        expect(rejected).toMatchObject({
          status: "rejected",
          reason: { code: "revision_conflict" },
        });
        expect(ledger.revisionCount("concurrent.md")).toBe(1);
      },
      { mutationBarrier: mutationBarrier(2) },
    );
  });

  test("replays a concurrent request with the same operation ID", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await writeFile(join(vaultRoot, "same-operation.md"), "base\n");
        const input = {
          operationId: "concurrent-replay",
          path: "same-operation.md",
          baseRevision: revision("base\n"),
          content: "saved once\n",
          ...audit,
        };

        const results = await Promise.all([
          coordinator.saveText(input),
          coordinator.saveText(input),
        ]);

        expect(results.map((result) => result.replayed).sort()).toEqual([
          false,
          true,
        ]);
        expect({ ...results[0], replayed: false }).toEqual({
          ...results[1],
          replayed: false,
        });
        expect(ledger.revisionCount("same-operation.md")).toBe(1);
      },
      { mutationBarrier: mutationBarrier(2) },
    );
  });

  test("preserves invalid YAML exactly and records its observed update", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const notePath = join(vaultRoot, "invalid.md");
      const original = "---\ntitle: [bad\n---\nold\n";
      const requested = "---\ntitle: [bad\n---\nrequested\n";
      await writeFile(notePath, original);

      const saved = await coordinator.saveText({
        operationId: "invalid-yaml",
        path: "invalid.md",
        baseRevision: revision(original),
        content: requested,
        ...audit,
      });

      expect(saved.content).toBe(requested);
      expect(saved.warnings).toEqual(["invalid_frontmatter"]);
      expect(await Bun.file(notePath).text()).toBe(requested);
      expect(ledger.latestRevision("invalid.md")?.observedAt).toBe(
        now.toISOString(),
      );
    });
  });

  test("creates only cross-platform-safe Markdown and HTML names", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const invalidPaths = [
        "",
        "/absolute.md",
        "../escape.md",
        "dir\\note.md",
        "bad<name>.md",
        "trailing. ",
        "CON.md",
        "aux.HTML",
        "control\u0001.md",
        "nested//empty.md",
      ];
      for (const [index, path] of invalidPaths.entries()) {
        await expect(
          coordinator.createFile({
            operationId: `invalid-${index}`,
            path,
            content: "unsafe",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "invalid_vault_path" });
      }
      await expect(
        coordinator.createFile({
          operationId: "unsupported-extension",
          path: "note.txt",
          content: "nope",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "unsupported_file_type" });

      const markdown = await coordinator.createFile({
        operationId: "create-markdown",
        path: "note.md",
        content: "# note\n",
        ...audit,
      });
      const html = await coordinator.createFile({
        operationId: "create-html",
        path: "page.html",
        content: "<h1>page</h1>\n",
        ...audit,
      });

      expect(markdown.content).toContain(`created_at: ${now.toISOString()}`);
      expect(markdown.content).toContain(`updated_at: ${now.toISOString()}`);
      expect(await Bun.file(join(vaultRoot, "page.html")).text()).toBe(
        "<h1>page</h1>\n",
      );
      expect(html.revision).toBe(revision("<h1>page</h1>\n"));
    });
  });

  test("creates directories and rejects case-insensitive collisions", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await coordinator.createDirectory({
        operationId: "create-directory",
        path: "Notes",
        ...audit,
      });
      expect((await stat(join(vaultRoot, "Notes"))).isDirectory()).toBe(true);

      await expect(
        coordinator.createDirectory({
          operationId: "colliding-directory",
          path: "notes",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });
    });
  });

  test("moves bytes unchanged, duplicates Markdown with new timestamps, and trashes recoverably", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        const original =
          "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\nbody\n";
        await writeFile(join(vaultRoot, "original.md"), original);

        const moved = await coordinator.moveEntry({
          operationId: "move-note",
          sourcePath: "original.md",
          destinationPath: "moved.md",
          baseRevision: revision(original),
          ...audit,
        });
        expect(await Bun.file(join(vaultRoot, "moved.md")).text()).toBe(
          original,
        );
        expect(moved.revision).toBe(revision(original));
        expect(ledger.getOperation("move-note")?.payload?.result).toEqual(
          moved,
        );

        const duplicate = await coordinator.duplicateEntry({
          operationId: "duplicate-note",
          sourcePath: "moved.md",
          destinationPath: "copy.md",
          ...audit,
        });
        const duplicateContent = await Bun.file(
          join(vaultRoot, "copy.md"),
        ).text();
        expect(duplicateContent).toContain(`created_at: ${now.toISOString()}`);
        expect(duplicateContent).toContain(`updated_at: ${now.toISOString()}`);
        expect(duplicate.content).toBe(duplicateContent);

        const trashed = await coordinator.trashEntry({
          operationId: "trash-note",
          path: "copy.md",
          baseRevision: duplicate.revision,
          ...audit,
        });
        expect(await Bun.file(join(vaultRoot, "copy.md")).exists()).toBe(false);
        expect(
          await Bun.file(
            join(stateRoot, "trash", trashed.trashId ?? ""),
          ).exists(),
        ).toBe(true);
        expect(ledger.getOperation("trash-note")).toMatchObject({
          sourcePath: "copy.md",
          state: "completed",
        });
        expect(ledger.getOperation("trash-note")?.payload?.result).toEqual(
          trashed,
        );
        expect("deleteEntry" in coordinator).toBe(false);
      },
    );
  });

  test("trashes files and directories through a durable owned stage", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        await writeFile(join(vaultRoot, "staged-file.md"), "staged file\n");
        await mkdir(join(vaultRoot, "staged-directory", "nested"), {
          recursive: true,
        });
        await writeFile(
          join(vaultRoot, "staged-directory", "nested", "note.md"),
          "nested\n",
        );

        const fileResult = await coordinator.trashEntry({
          operationId: "trash-staged-file",
          path: "staged-file.md",
          baseRevision: revision("staged file\n"),
          ...audit,
        });
        const directoryResult = await coordinator.trashEntry({
          operationId: "trash-staged-directory",
          path: "staged-directory",
          ...audit,
        });

        expect(await Bun.file(join(vaultRoot, "staged-file.md")).exists()).toBe(
          false,
        );
        expect(
          await Bun.file(
            join(stateRoot, "trash", fileResult.trashId ?? ""),
          ).text(),
        ).toBe("staged file\n");
        expect(
          await Bun.file(
            join(
              stateRoot,
              "trash",
              directoryResult.trashId ?? "",
              "nested",
              "note.md",
            ),
          ).text(),
        ).toBe("nested\n");
        for (const operationId of [
          "trash-staged-file",
          "trash-staged-directory",
        ]) {
          expect(ledger.getOperation(operationId)?.payload).toMatchObject({
            trashPhase: "final_owned",
            stageOwned: true,
            trashStagePath: expect.stringMatching(
              /^trash\/\.slate-trash-stage-/,
            ),
          });
        }
        expect(
          (await readdir(join(stateRoot, "trash"))).some((entry) =>
            entry.startsWith(".slate-trash-stage-"),
          ),
        ).toBe(false);
      },
    );
  });

  test("rejects a symlinked Trash directory without moving Vault data", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      const outside = join(dirname(stateRoot), "outside");
      await mkdir(outside);
      await symlink(outside, join(stateRoot, "trash"), "dir");
      await writeFile(join(vaultRoot, "safe.md"), "safe\n");

      await expect(
        coordinator.trashEntry({
          operationId: "symlinked-trash",
          path: "safe.md",
          baseRevision: revision("safe\n"),
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "symlink_unsupported" });
      expect(await Bun.file(join(vaultRoot, "safe.md")).text()).toBe("safe\n");
      expect(await readdir(outside)).toEqual([]);
    });
  });
});

describe("mutation Origin guard", () => {
  async function requestSave(
    coordinator: ChangeCoordinator,
    vaultRoot: string,
    headers?: Record<string, string>,
  ): Promise<{ response: Response; before: string }> {
    const before = await Bun.file(join(vaultRoot, "note.md")).text();
    const app = createApp(
      {
        host: "127.0.0.1",
        port: 8787,
        vaultRoot,
        stateRoot: join(vaultRoot, "..", "state"),
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      },
      { coordinator },
    );
    const response = await app.request("/api/v1/operations/save", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        operationId: `http-${headers?.Origin ?? headers?.["Sec-Fetch-Site"] ?? "client"}`,
        path: "note.md",
        baseRevision: revision(before),
        content: "changed\n",
        ...audit,
      }),
    });
    return { response, before };
  }

  test("rejects a different Origin and cross-site browser metadata before mutation", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "note.md"), "initial\n");
      const wrong = await requestSave(coordinator, vaultRoot, {
        Origin: "https://attacker.example",
      });
      expect(wrong.response.status).toBe(403);
      expect(await wrong.response.json()).toEqual({ code: "origin_forbidden" });
      expect(await Bun.file(join(vaultRoot, "note.md")).text()).toBe(
        wrong.before,
      );

      const crossSite = await requestSave(coordinator, vaultRoot, {
        "Sec-Fetch-Site": "cross-site",
      });
      expect(crossSite.response.status).toBe(403);
      expect(await Bun.file(join(vaultRoot, "note.md")).text()).toBe(
        wrong.before,
      );
    });
  });

  test("accepts the exact Origin and a non-browser OpenAPI client", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "note.md"), "initial\n");
      const exact = await requestSave(coordinator, vaultRoot, {
        Origin: "http://localhost:5173",
        "Sec-Fetch-Site": "same-origin",
      });
      expect(exact.response.status).toBe(200);

      const current = await Bun.file(join(vaultRoot, "note.md")).text();
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot: join(vaultRoot, "..", "state"),
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const response = await app.request("/api/v1/operations/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: "openapi-client",
          path: "note.md",
          baseRevision: revision(current),
          content: "from client\n",
          ...audit,
        }),
      });
      const result = (await response.json()) as ChangeResult;
      expect(response.status).toBe(200);
      expect(result.operationId).toBe("openapi-client");
    });
  });

  test("returns a stable code for an invalid mutation request", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot: join(vaultRoot, "..", "state"),
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );

      const response = await app.request("/api/v1/operations/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId: "missing-fields" }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: "invalid_request" });
    });
  });

  test("logs an unexpected 5xx exactly once with a nonempty request ID", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "note.md"), "initial\n");
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot: join(vaultRoot, "..", "state"),
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const errorLog = spyOn(console, "error").mockImplementation(() => {});
      try {
        ledger.close();
        const response = await app.request("/api/v1/operations/save", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "",
          },
          body: JSON.stringify({
            operationId: "unexpected-error",
            path: "note.md",
            baseRevision: revision("initial\n"),
            content: "changed\n",
            ...audit,
          }),
        });

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ code: "internal_error" });
        expect(errorLog).toHaveBeenCalledTimes(1);
        const logEntry = errorLog.mock.calls[0]?.[0] as {
          requestId: string;
        };
        expect(logEntry).toMatchObject({
          level: "error",
          message: "unexpected mutation failure",
          requestId: expect.any(String),
          error: expect.anything(),
        });
        expect(logEntry.requestId).not.toBe("");
      } finally {
        errorLog.mockRestore();
      }
    });
  });
});
