import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, renameSync, unlinkSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { createApp } from "../src/app";
import {
  AtomicPathChangedError,
  AtomicWriteCommittedError,
  commitAtomicTempNoReplace,
  renameNoReplaceAndSync,
  writeAtomicFile,
} from "../src/change/atomic-file";
import {
  assertStateRootOutsideVault,
  ChangeCoordinator,
  type ChangeCoordinatorOptions,
  type ChangeResult,
  type CreateDirectoryInput,
  type CreateFileInput,
  type DuplicateEntryInput,
  type MoveEntryInput,
  type SaveTextInput,
  type TrashEntryInput,
} from "../src/change/change-coordinator";
import { recoverPendingChanges } from "../src/change/recovery";
import { Ledger } from "../src/storage/ledger";
import { RevisionStore } from "../src/storage/revision-store";
import { openDescriptorCount } from "./descriptors";

const now = new Date("2026-08-28T01:02:03.000Z");
const audit = { actor: "alice", client: "browser" };

test.each(["create", "duplicate"] as const)(
  "preserves an external file racing %s publication",
  async (kind) => {
    let destination = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        destination = join(vaultRoot, "new.html");
        await writeFile(join(vaultRoot, "source.html"), "SLATE NEW");
        const request =
          kind === "create"
            ? coordinator.createFile({
                operationId: "publish-race",
                path: "new.html",
                content: "SLATE NEW",
                ...audit,
              })
            : coordinator.duplicateEntry({
                operationId: "publish-race",
                sourcePath: "source.html",
                destinationPath: "new.html",
                ...audit,
              });
        await expect(request).rejects.toMatchObject({
          code: "destination_exists",
        });
        expect(await readFile(destination, "utf8")).toBe("EXTERNAL ORIGINAL");
        expect(ledger.getOperation("publish-race")?.state).toBe("conflict");
      },
      {
        writeFileTempSyncedBarrier: async () => {
          await writeFile(destination, "EXTERNAL ORIGINAL");
        },
      },
    );
  },
);

test("rejects a duplicate replay with different snapshot content", async () => {
  await withCoordinator(async ({ coordinator, vaultRoot }) => {
    const request = {
      operationId: "snapshot-replay",
      sourcePath: "source.html",
      destinationPath: "copy.html",
      ...audit,
    };
    const snapshot = (content: string) => [
      {
        path: "",
        kind: "file" as const,
        contentBase64: Buffer.from(content).toString("base64"),
      },
    ];
    await coordinator.duplicateEntry({ ...request, snapshot: snapshot("ONE") });
    expect(
      (
        await coordinator.duplicateEntry({
          ...request,
          snapshot: snapshot("ONE"),
        })
      ).replayed,
    ).toBe(true);
    await expect(
      coordinator.duplicateEntry({ ...request, snapshot: snapshot("TWO") }),
    ).rejects.toMatchObject({ code: "operation_id_conflict" });
    expect(await readFile(join(vaultRoot, "copy.html"), "utf8")).toBe("ONE");
  });
});

test.each(["lf", "crlf"] as const)(
  "retains incomplete frontmatter across API restart and repairs one character at a time (%s)",
  async (newline) => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        const eol = newline === "lf" ? "\n" : "\r\n";
        const frame = [
          "---",
          "created_at: a,b # original",
          "updated_at: old",
          "title: Keep # comment",
          "---",
          "",
        ].join(eol);
        const original = `${frame}Body${eol}`;
        const bytes = Buffer.from(`\uFEFF${original}`);
        await writeFile(join(vaultRoot, "note.md"), bytes);
        const config = {
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:3000",
          version: "0.1.0",
          port: 3000,
          host: "127.0.0.1",
        };
        let app = createApp(config, { coordinator, ledger });
        const save = async (
          operationId: string,
          content: string,
          baseRevision: string,
          frontmatterSource?: string,
        ) => {
          const response = await app.request("/api/v1/operations/save", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...audit,
              operationId,
              path: "note.md",
              content,
              baseRevision,
              frontmatterSource,
              authoredAt: now.toISOString(),
            }),
          });
          expect(response.status).toBe(200);
          return (await response.json()) as ChangeResult;
        };
        const incomplete = original.slice(3);
        const saved = await save(
          "incomplete-opening",
          incomplete,
          revision(bytes),
          frame.replace("a,b", "forged"),
        );
        expect(saved.content).toBe(incomplete);
        expect(saved.frontmatterSource).toBe(frame);
        expect(saved.warnings).toEqual(["invalid_frontmatter"]);
        ledger.close();
        const reopened = Ledger.open(join(stateRoot, "ledger.sqlite"));
        try {
          const restarted = new ChangeCoordinator({
            vaultRoot,
            stateRoot,
            ledger: reopened,
            now: () => now,
          });
          app = createApp(config, { coordinator: restarted, ledger: reopened });
          const response = await app.request("/api/v1/files?path=note.md");
          const loaded = await response.json();
          expect(loaded.content).toBe(incomplete);
          expect(loaded.frontmatterSource).toBe(frame);
          let current = await save(
            "body-after-reload",
            `${loaded.content}X`,
            loaded.revision,
            loaded.frontmatterSource,
          );
          expect(current.content).toBe(`${incomplete}X`);
          for (let count = 1; count <= 3; count += 1) {
            current = await save(
              `restore-opening-${count}`,
              `${"-".repeat(count)}${incomplete}X`,
              current.revision as string,
              count < 3 ? frame.replace("a,b", "forged") : undefined,
            );
            if (count < 3) {
              expect(current.content).toBe(
                `${"-".repeat(count)}${incomplete}X`,
              );
              expect(current.frontmatterSource).toBe(frame);
            }
          }
          expect(current.content).toBe(
            `${original.replace(
              "updated_at: old",
              "updated_at: 2026-08-28T01:02:03.000Z",
            )}X`,
          );
          expect(current.frontmatterSource).toBeUndefined();
          const repaired = await (
            await app.request("/api/v1/files?path=note.md")
          ).json();
          expect(repaired.frontmatterSource).toBeUndefined();
          expect(repaired.content).toBe(current.content);
          expect(await readFile(join(vaultRoot, "note.md"))).toEqual(
            Buffer.from(`\uFEFF${current.content}`),
          );
          const brokenAgain = await save(
            "incomplete-before-legacy-replacement",
            (current.content as string).slice(3),
            current.revision as string,
            frame,
          );
          const legacy = await save(
            "legacy-replacement",
            "Replacement body",
            brokenAgain.revision as string,
          );
          expect(legacy.content).toContain("created_at: a,b");
          expect(legacy.content).toEndWith("Replacement body");
          expect(legacy.frontmatterSource).toBeUndefined();
        } finally {
          reopened.close();
        }
      },
    );
  },
);

test("creates an offline note with an incomplete header and preserves its authored creation time", async () => {
  await withCoordinator(
    async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
      const frame =
        "---\ncreated_at: 2020-01-02T03:04:05+09:00\ntitle: Offline # keep\n---\n";
      const content = `${frame.slice(4)}Offline body`;
      const app = createApp(
        {
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:3000",
          version: "0.1.0",
          port: 3000,
          host: "127.0.0.1",
        },
        { coordinator, ledger },
      );
      const response = await app.request("/api/v1/operations/create-file", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...audit,
          operationId: "offline-create",
          path: "offline.md",
          content,
          frontmatterSource: frame,
        }),
      });
      expect(response.status).toBe(200);
      const created = await response.json();
      expect(created.content).toBe(content);
      expect(created.frontmatterSource).toBe(frame);
      const loaded = await (
        await app.request("/api/v1/files?path=offline.md")
      ).json();
      expect(loaded.frontmatterSource).toBe(frame);
      const saved = await coordinator.saveText({
        ...audit,
        operationId: "offline-repair",
        path: "offline.md",
        baseRevision: created.revision,
        content: `${frame}Offline body`,
        frontmatterSource: frame,
      });
      expect(saved.content).toContain("created_at: 2020-01-02T03:04:05+09:00");
      expect(saved.content).toContain("title: Offline # keep");
      expect(saved.content).toEndWith("Offline body");
      expect(saved.frontmatterSource).toBeUndefined();
    },
  );
});

test.each(["move", "duplicate", "restore", "history"] as const)(
  "preserves incomplete frontmatter through %s",
  async (kind) => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        const frame =
          "---\ncreated_at: 2020-01-02T03:04:05+09:00\nupdated_at: old\ntitle: Keep # comment\n---\n";
        const content = `${frame.slice(4)}Body`;
        await mkdir(join(vaultRoot, "folder"));
        const created = await coordinator.createFile({
          ...audit,
          operationId: "incomplete",
          path: "folder/note.md",
          content,
          frontmatterSource: frame,
        });
        let destination = "folder/note.md";
        if (kind === "move") {
          await coordinator.moveEntry({
            ...audit,
            operationId: "move-incomplete",
            sourcePath: "folder",
            destinationPath: "moved",
          });
          destination = "moved/note.md";
        } else if (kind === "duplicate") {
          await coordinator.duplicateEntry({
            ...audit,
            operationId: "copy-incomplete",
            sourcePath: "folder",
            destinationPath: "copied",
          });
          destination = "copied/note.md";
        } else if (kind === "restore") {
          const trashed = await coordinator.trashEntry({
            ...audit,
            operationId: "trash-incomplete",
            path: "folder",
          });
          await mkdir(join(vaultRoot, "folder"));
          await coordinator.createFile({
            ...audit,
            operationId: "reused-path",
            path: "folder/note.md",
            content,
            frontmatterSource: frame.replace(
              "2020-01-02T03:04:05+09:00",
              "2030-01-02T03:04:05+09:00",
            ),
          });
          await coordinator.restoreTrash({
            ...audit,
            operationId: "restore-incomplete",
            trashId: trashed.trashId as string,
            baseRevision: trashed.revision as string,
            destinationPath: "restored",
          });
          destination = "restored/note.md";
        } else {
          const repaired = await coordinator.saveText({
            ...audit,
            operationId: "repair-incomplete",
            path: destination,
            baseRevision: created.revision as string,
            content: `${frame}Body`,
            frontmatterSource: frame,
          });
          await coordinator.restoreRevision({
            ...audit,
            operationId: "restore-incomplete-revision",
            path: destination,
            baseRevision: repaired.revision as string,
            revision: created.revision as string,
          });
        }
        const app = createApp(
          {
            vaultRoot,
            stateRoot,
            allowedOrigin: "http://localhost:3000",
            version: "0.1.0",
            port: 3000,
            host: "127.0.0.1",
          },
          { coordinator, ledger },
        );
        const loaded = await (
          await app.request(`/api/v1/files?path=${destination}`)
        ).json();
        expect(loaded.content).toBe(content);
        const expectedFrame =
          kind === "duplicate"
            ? frame
                .replace("2020-01-02T03:04:05+09:00", now.toISOString())
                .replace("updated_at: old", `updated_at: ${now.toISOString()}`)
            : frame;
        expect(loaded.frontmatterSource).toBe(expectedFrame);
        const restored = await coordinator.saveText({
          ...audit,
          operationId: "finish-incomplete",
          path: destination,
          baseRevision: loaded.revision,
          content: `${frame}Body`,
          frontmatterSource: loaded.frontmatterSource,
        });
        expect(restored.content).toContain(
          kind === "duplicate"
            ? `created_at: ${now.toISOString()}`
            : "created_at: 2020-01-02T03:04:05+09:00",
        );
        expect(restored.content).toEndWith("Body");
        expect(restored.frontmatterSource).toBeUndefined();
      },
    );
  },
);

test("retains an offline copy snapshot frontmatter source through the duplicate API", async () => {
  await withCoordinator(
    async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
      const frame =
        "---\r\ncreated_at: 2026-08-28T10:02:03+09:00\r\nupdated_at: 2026-08-28T10:02:03+09:00\r\n---\r\n";
      const bytes = Buffer.from(`\uFEFF${frame.slice(5)}Offline copy`);
      const app = createApp(
        {
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:3000",
          version: "0.1.0",
          port: 3000,
          host: "127.0.0.1",
        },
        { coordinator, ledger },
      );
      const response = await app.request("/api/v1/operations/duplicate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...audit,
          operationId: "offline-copy-frame",
          sourcePath: "offline.md",
          destinationPath: "copied.md",
          snapshot: [
            {
              path: "",
              kind: "file",
              contentBase64: bytes.toString("base64"),
              frontmatterSource: frame,
            },
          ],
        }),
      });
      expect(response.status).toBe(200);
      expect(await readFile(join(vaultRoot, "copied.md"))).toEqual(bytes);
      const loaded = await (
        await app.request("/api/v1/files?path=copied.md")
      ).json();
      expect(loaded.frontmatterSource).toBe(frame);
      const saved = await coordinator.saveText({
        ...audit,
        operationId: "offline-copy-repaired",
        path: "copied.md",
        baseRevision: loaded.revision,
        content: `${frame}Offline copy`,
        frontmatterSource: loaded.frontmatterSource,
      });
      expect(saved.content).toContain("created_at: 2026-08-28T10:02:03+09:00");
      expect(saved.frontmatterSource).toBeUndefined();
    },
  );
});

test("rewrites links and undoes a move without wrapping incomplete frontmatter", async () => {
  await withCoordinator(
    async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
      const frame = "---\ncreated_at: 2020-01-02T03:04:05+09:00\n---\n";
      const content = `${frame.slice(4)}[Target](target.md)`;
      await coordinator.createFile({
        ...audit,
        operationId: "broken-link-source",
        path: "note.md",
        content,
        frontmatterSource: frame,
      });
      await coordinator.createFile({
        ...audit,
        operationId: "target-file",
        path: "target.md",
        content: "Target",
      });
      const preview = await coordinator.previewMove({
        actor: audit.actor,
        client: audit.client,
        sourcePath: "target.md",
        destinationPath: "renamed.md",
      });
      const moved = await coordinator.moveEntry({
        ...audit,
        operationId: "move-link-target",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        confirmationId: preview.confirmationId,
      });
      expect(moved.warnings).toEqual(["invalid_frontmatter"]);
      const app = createApp(
        {
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:3000",
          version: "0.1.0",
          port: 3000,
          host: "127.0.0.1",
        },
        { coordinator, ledger },
      );
      const loaded = await (
        await app.request("/api/v1/files?path=note.md")
      ).json();
      expect(loaded.content).toBe(content.replace("target.md", "renamed.md"));
      expect(loaded.frontmatterSource).toBe(frame);
      await coordinator.undoOperation({
        ...audit,
        operationId: "undo-move-link-target",
        targetOperationId: moved.operationId,
      });
      const restored = await (
        await app.request("/api/v1/files?path=note.md")
      ).json();
      expect(restored.content).toBe(content);
      expect(restored.frontmatterSource).toBe(frame);
      await rename(join(vaultRoot, "target.md"), join(vaultRoot, "renamed.md"));
      const repairPreview = await coordinator.previewLinkRepair({
        ...audit,
        moves: [{ sourcePath: "target.md", destinationPath: "renamed.md" }],
      });
      const repaired = await coordinator.repairLinks({
        ...audit,
        operationId: "repair-broken-header-links",
        confirmationId: repairPreview.confirmationId,
      });
      const repairedFile = await (
        await app.request("/api/v1/files?path=note.md")
      ).json();
      expect(repairedFile.content).toBe(
        content.replace("target.md", "renamed.md"),
      );
      expect(repairedFile.frontmatterSource).toBe(frame);
      await coordinator.undoOperation({
        ...audit,
        operationId: "undo-repair-broken-header-links",
        targetOperationId: repaired.operationId,
      });
      const undoneRepair = await (
        await app.request("/api/v1/files?path=note.md")
      ).json();
      expect(undoneRepair.content).toBe(content);
      expect(undoneRepair.frontmatterSource).toBe(frame);
    },
  );
});

test("migrates legacy dates through retained history without stamping the current time", async () => {
  await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
    const source =
      "---\ncreated: 2021-07-26 16:42:04Z\nupdated: 2026-04-28T16:34\n---\nOriginal body\n";
    await writeFile(join(vaultRoot, "migration.md"), source);
    const baseRevision = createHash("sha256").update(source).digest("hex");
    const input = {
      ...audit,
      operationId: "migrate-jst",
      path: "migration.md",
      baseRevision,
    };
    const migrated = await coordinator.migrateTimestampsToJst(input);
    expect(migrated.content).toContain(
      "created_at: 2021-07-27T01:42:04.000+09:00",
    );
    expect(migrated.content).toContain(
      "updated_at: 2026-04-28T16:34:00.000+09:00",
    );
    expect(ledger.latestRevision("migration.md")?.observedAt).toBe(
      now.toISOString(),
    );
    expect(await coordinator.migrateTimestampsToJst(input)).toMatchObject({
      replayed: true,
      revision: migrated.revision,
    });
    await coordinator.undoOperation({
      ...audit,
      operationId: "undo-migrate-jst",
      targetOperationId: "migrate-jst",
    });
    expect(await readFile(join(vaultRoot, "migration.md"), "utf8")).toBe(
      source,
    );
  });
});

test("keeps device creation and edit offsets separate from server observation", async () => {
  await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
    const createdAt = "2026-08-20T12:34:56.000+09:00";
    const authoredAt = "2026-08-21T08:15:00.000-04:00";
    const created = await coordinator.createFile({
      ...audit,
      operationId: "device-create",
      path: "device.md",
      content: "first",
      authoredAt: createdAt,
    });
    expect(created.content).toContain(`created_at: ${createdAt}`);
    expect(created.content).toContain(`updated_at: ${createdAt}`);
    await expect(
      coordinator.createFile({
        ...audit,
        operationId: "device-create",
        path: "device.md",
        content: "first",
        authoredAt,
      }),
    ).rejects.toMatchObject({ code: "operation_id_conflict" });
    const saved = await coordinator.saveText({
      ...audit,
      operationId: "device-save",
      path: "device.md",
      baseRevision: created.revision ?? "",
      content: (created.content ?? "").replace(
        "---\nfirst",
        "title: Hello \n---\nedited",
      ),
      authoredAt,
    });
    expect(saved.content).toContain(`created_at: ${createdAt}`);
    expect(saved.content).toContain(`updated_at: ${authoredAt}`);
    expect(saved.content).toContain("title: Hello \n");
    expect(ledger.latestRevision("device.md")?.observedAt).toBe(
      now.toISOString(),
    );
    const copied = await coordinator.duplicateEntry({
      ...audit,
      operationId: "device-copy",
      sourcePath: "device.md",
      destinationPath: "copy.md",
      authoredAt,
    });
    expect(copied.content).toContain(`created_at: ${authoredAt}`);
    await coordinator.duplicateEntries({
      ...audit,
      operationId: "device-copy-batch",
      authoredAt,
      items: [{ sourcePath: "device.md", destinationPath: "batch-copy.md" }],
    });
    expect(await Bun.file(join(vaultRoot, "batch-copy.md")).text()).toContain(
      `created_at: ${authoredAt}`,
    );
    await coordinator.saveTexts({
      ...audit,
      operationId: "device-batch",
      authoredAt: createdAt,
      items: [
        {
          path: "device.md",
          baseRevision: saved.revision ?? "",
          content: (saved.content ?? "").replace("edited", "batch"),
        },
      ],
    });
    expect(await Bun.file(join(vaultRoot, "device.md")).text()).toContain(
      `updated_at: ${createdAt}`,
    );
  });
});

describe("atomic text replacement across files", () => {
  test("saves selected files with retained bytes, idempotent replay and one Undo", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const before = ["<p>old one</p>", "old two\r\n"];
      const paths = ["one.html", "two.md"];
      for (const [index, path] of paths.entries())
        await writeFile(join(vaultRoot, path), before[index] ?? "");
      const input = {
        ...audit,
        operationId: "replace-vault",
        items: paths.map((path, index) => ({
          path,
          baseRevision: revision(before[index] ?? ""),
          content: (before[index] ?? "").replace("old", "new"),
        })),
      };
      const result = await coordinator.saveTexts(input);
      expect(
        ledger.getOperation(input.operationId)?.payload.timestampEstimates,
      ).toEqual([
        expect.objectContaining({
          path: "two.md",
          field: "created_at",
          source: expect.any(String),
          value: expect.any(String),
        }),
      ]);
      expect(result.savedEntries).toHaveLength(2);
      expect((await coordinator.saveTexts(input)).replayed).toBe(true);
      for (const [index, path] of paths.entries()) {
        expect(await Bun.file(join(vaultRoot, path)).text()).toContain(
          input.items[index]?.content,
        );
        expect(
          ledger
            .listRevisions(path)
            .some((item) => item.operationId === input.operationId),
        ).toBe(true);
      }
      await coordinator.undoOperation({
        ...audit,
        operationId: "undo-replace-vault",
        targetOperationId: input.operationId,
      });
      for (const [index, path] of paths.entries())
        expect(await Bun.file(join(vaultRoot, path)).text()).toBe(
          before[index] ?? "",
        );
    });
  });

  test("refuses all writes when any confirmed revision changed", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "one.html"), "old");
      await writeFile(join(vaultRoot, "two.html"), "external");
      await expect(
        coordinator.saveTexts({
          ...audit,
          operationId: "stale-replace",
          items: [
            { path: "one.html", baseRevision: revision("old"), content: "new" },
            { path: "two.html", baseRevision: revision("old"), content: "new" },
          ],
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
      expect(await Bun.file(join(vaultRoot, "one.html")).text()).toBe("old");
      expect(await Bun.file(join(vaultRoot, "two.html")).text()).toBe(
        "external",
      );
    });
  });

  test("rolls back its first write if the second file changes while writing", async () => {
    let vault = "";
    let writes = 0;
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        vault = vaultRoot;
        for (const path of ["one.html", "two.html"])
          await writeFile(join(vault, path), "old");
        await expect(
          coordinator.saveTexts({
            ...audit,
            operationId: "interrupted-replace",
            items: [
              {
                path: "one.html",
                baseRevision: revision("old"),
                content: "new",
              },
              {
                path: "two.html",
                baseRevision: revision("old"),
                content: "new",
              },
            ],
          }),
        ).rejects.toThrow();
        expect(await Bun.file(join(vault, "one.html")).text()).toBe("old");
        expect(await Bun.file(join(vault, "two.html")).text()).toBe("external");
        expect(ledger.getOperation("interrupted-replace")?.state).toBe(
          "rolled_back",
        );
      },
      {
        writeFileTempSyncedBarrier: async () => {
          if (++writes === 2)
            await writeFile(join(vault, "two.html"), "external");
        },
      },
    );
  });

  test("recovers an interrupted batch from retained revisions without partial completion", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await coordinator.revisionStore.captureBytes(Buffer.from("old"));
      await coordinator.revisionStore.captureBytes(Buffer.from("new"));
      await writeFile(join(vaultRoot, "one.html"), "new");
      await writeFile(join(vaultRoot, "two.html"), "old");
      const interruptedTemp = join(
        vaultRoot,
        `.slate-tmp-${createHash("sha256").update("crashed-replace").digest("hex").slice(0, 24)}-save-1`,
      );
      await writeFile(interruptedTemp, "new");
      ledger.recordPending({
        ...audit,
        operationId: "crashed-replace",
        kind: "batch_save",
        observedAt: now.toISOString(),
        payload: {
          batchSave: {
            version: 1,
            phase: "applying",
            files: ["one.html", "two.html"].map((path) => ({
              path,
              beforeRevision: revision("old"),
              afterRevision: revision("new"),
            })),
          },
          result: {
            operationId: "crashed-replace",
            kind: "batch_save",
            path: "one.html",
            replayed: false,
            warnings: [],
            savedEntries: ["one.html", "two.html"].map((path) => ({
              path,
              revision: revision("new"),
            })),
          },
        },
      });
      const report = await recoverPendingChanges(coordinator);
      expect(report.finalized).toContain("crashed-replace");
      for (const path of ["one.html", "two.html"])
        expect(await Bun.file(join(vaultRoot, path)).text()).toBe("new");
      expect(ledger.getOperation("crashed-replace")?.state).toBe("completed");
      expect(await Bun.file(interruptedTemp).exists()).toBe(false);
    });
  });
});

describe("symlink entry operations", () => {
  test.each([false, true])(
    "recovers interrupted link operations (copy fallback: %s)",
    async (copyFallback) => {
      await withCoordinator(
        async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
          const target = join(stateRoot, "outside.md");
          await writeFile(target, "Unchanged outside target");
          await symlink(target, join(vaultRoot, "alias.md"));
          await coordinator.createFile({
            ...audit,
            operationId: "reference",
            path: "reference.md",
            content: "[alias](alias.md)",
          });
          const complete = ledger.complete.bind(ledger);
          let interruptedOperation = "move-link";
          ledger.complete = (id, result, revisions) => {
            if (id !== interruptedOperation) complete(id, result, revisions);
          };
          const preview = await coordinator.previewMove({
            ...audit,
            sourcePath: "alias.md",
            destinationPath: "renamed.md",
          });
          await coordinator.moveEntry({
            ...audit,
            operationId: interruptedOperation,
            sourcePath: "alias.md",
            destinationPath: "renamed.md",
            confirmationId: preview.confirmationId,
          });
          const recover = async (operationId: string) => {
            interruptedOperation = "";
            const report = await recoverPendingChanges(coordinator);
            expect(report.conflicts).toEqual([]);
            expect(report.finalized).toContain(operationId);
          };
          await recover("move-link");
          interruptedOperation = "undo-link";
          await coordinator.undoOperation({
            ...audit,
            operationId: interruptedOperation,
            targetOperationId: "move-link",
          });
          await recover("undo-link");
          expect(await readlink(join(vaultRoot, "alias.md"))).toBe(target);
          interruptedOperation = "trash-link";
          const trashed = await coordinator.trashEntry({
            ...audit,
            operationId: interruptedOperation,
            path: "alias.md",
          });
          await recover("trash-link");
          interruptedOperation = "restore-link";
          await coordinator.restoreTrash({
            ...audit,
            operationId: interruptedOperation,
            trashId: trashed.trashId ?? "",
            baseRevision: trashed.revision ?? "",
            destinationPath: "restored.md",
          });
          await recover("restore-link");
          expect(await readlink(join(vaultRoot, "restored.md"))).toBe(target);
          expect(await Bun.file(target).text()).toBe(
            "Unchanged outside target",
          );
        },
        {
          forceTrashCopyFallback: copyFallback,
          forceRestoreCopyFallback: copyFallback,
        },
      );
    },
  );
  test.each([false, true])(
    "renames, trashes, restores and undoes the link itself without touching its target (copy fallback: %s)",
    async (copyFallback) => {
      await withCoordinator(
        async ({ coordinator, vaultRoot, stateRoot }) => {
          const target = join(stateRoot, "outside.md");
          await writeFile(target, "Preserve outside target");
          await symlink(target, join(vaultRoot, "alias.md"));
          await coordinator.createFile({
            ...audit,
            operationId: "link-reference",
            path: "reference.md",
            content: "[alias](alias.md)",
          });
          const original = await Bun.file(
            join(vaultRoot, "reference.md"),
          ).text();
          const preview = await coordinator.previewMove({
            ...audit,
            sourcePath: "alias.md",
            destinationPath: "renamed.md",
          });
          const moved = await coordinator.moveEntry({
            ...audit,
            operationId: "rename-link",
            sourcePath: "alias.md",
            destinationPath: "renamed.md",
            confirmationId: preview.confirmationId,
          });
          expect(await readlink(join(vaultRoot, "renamed.md"))).toBe(target);
          expect(
            await Bun.file(join(vaultRoot, "reference.md")).text(),
          ).toContain("[alias](renamed.md)");
          await coordinator.undoOperation({
            ...audit,
            operationId: "undo-rename-link",
            targetOperationId: moved.operationId,
          });
          expect(await readlink(join(vaultRoot, "alias.md"))).toBe(target);
          expect(await Bun.file(join(vaultRoot, "reference.md")).text()).toBe(
            original,
          );
          const trashed = await coordinator.trashEntry({
            ...audit,
            operationId: "trash-link",
            path: "alias.md",
          });
          expect(
            await readlink(join(stateRoot, "trash", trashed.trashId ?? "")),
          ).toBe(target);
          await coordinator.undoOperation({
            ...audit,
            operationId: "undo-trash-link",
            targetOperationId: trashed.operationId,
          });
          expect(await readlink(join(vaultRoot, "alias.md"))).toBe(target);
          const again = await coordinator.trashEntry({
            ...audit,
            operationId: "trash-link-again",
            path: "alias.md",
          });
          await coordinator.restoreTrash({
            ...audit,
            operationId: "restore-link",
            trashId: again.trashId ?? "",
            baseRevision: again.revision ?? "",
            destinationPath: "restored.md",
          });
          expect(await readlink(join(vaultRoot, "restored.md"))).toBe(target);
          const finalTrash = await coordinator.trashEntry({
            ...audit,
            operationId: "purge-link-source",
            path: "restored.md",
          });
          const item = (await coordinator.listTrash()).items.find(
            (item) => item.trashId === finalTrash.trashId,
          );
          expect(item).toMatchObject({
            type: "symlink",
            revision: finalTrash.revision,
          });
          await coordinator.purgeTrash({
            ...audit,
            operationId: "purge-link",
            trashId: finalTrash.trashId ?? "",
            baseRevision: item?.revision ?? "",
          });
          expect((await coordinator.listTrash()).items).toEqual([]);
          expect(await Bun.file(target).text()).toBe("Preserve outside target");
        },
        {
          forceTrashCopyFallback: copyFallback,
          forceRestoreCopyFallback: copyFallback,
        },
      );
    },
  );
});

describe("confirmed repair of externally moved links", () => {
  test("offers retained hash matches, previews and repairs Markdown/Wiki links with one Undo", async () => {
    let clock = new Date(now);
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await coordinator.createFile({
          ...audit,
          operationId: "old-target",
          path: "old.md",
          content: "Original target [self](old.md)",
        });
        await coordinator.createFile({
          ...audit,
          operationId: "source-link",
          path: "source.md",
          content:
            "[[old|label]]\n[standard](old.md#part)\n```\n[[old]]\n```\n",
        });
        await writeFile(join(vaultRoot, "second.md"), "[second](old.md)");
        const original = await Bun.file(join(vaultRoot, "source.md")).text();
        await rename(join(vaultRoot, "old.md"), join(vaultRoot, "renamed.md"));
        clock = new Date(clock.getTime() + 60_000);
        const observed = ledger.recordExternalRevision(
          "renamed.md",
          ledger.latestRevision("old.md")?.revision ?? "",
          clock.toISOString(),
        );
        if (!observed) throw new Error("external move was not recorded");
        await coordinator.normalizeExternalRevision(observed);
        const candidates = await coordinator.findLinkRepairs();
        expect(
          candidates.targets.find((target) => target.oldPath === "old.md")
            ?.candidates,
        ).toEqual([
          {
            path: "renamed.md",
            revision: ledger.latestRevision("renamed.md")?.revision ?? "",
            evidence: "shared_retained_revision",
          },
        ]);
        const input = {
          ...audit,
          moves: [{ sourcePath: "old.md", destinationPath: "renamed.md" }],
        };
        const preview = await coordinator.previewLinkRepair(input);
        expect(preview.files).toHaveLength(3);
        expect(preview.totalOccurrences).toBe(4);
        expect(
          preview.files.find((file) => file.path === "source.md")?.after,
        ).toContain(
          "[[renamed|label]]\n[standard](renamed.md#part)\n```\n[[old]]\n```",
        );
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          original,
        );
        const apply = {
          ...audit,
          operationId: "repair-links",
          confirmationId: preview.confirmationId,
        };
        const result = await coordinator.repairLinks(apply);
        expect(
          ledger.getOperation(apply.operationId)?.payload.timestampEstimates,
        ).toEqual([
          expect.objectContaining({
            path: "second.md",
            field: "created_at",
            source: expect.any(String),
            value: expect.any(String),
          }),
        ]);
        expect(result.savedEntries).toHaveLength(3);
        expect(await Bun.file(join(vaultRoot, "renamed.md")).text()).toContain(
          "[self](renamed.md)",
        );
        expect((await coordinator.repairLinks(apply)).replayed).toBe(true);
        await expect(
          coordinator.repairLinks({
            ...apply,
            operationId: "reuse-confirmation",
          }),
        ).rejects.toMatchObject({ code: "confirmation_invalid" });
        await coordinator.undoOperation({
          ...audit,
          operationId: "undo-repaired-links",
          targetOperationId: result.operationId,
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          original,
        );
        const expired = await coordinator.previewLinkRepair(input);
        clock = new Date(clock.getTime() + 5 * 60_000);
        await expect(
          coordinator.repairLinks({
            ...audit,
            operationId: "expired-repair",
            confirmationId: expired.confirmationId,
          }),
        ).rejects.toMatchObject({ code: "confirmation_expired" });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          original,
        );
      },
      { now: () => clock },
    );
  });

  test("compensates every repaired source if the confirmed destination changes while writing", async () => {
    let vault = "";
    let replacing = false;
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        vault = vaultRoot;
        await coordinator.createFile({
          ...audit,
          operationId: "racy-old",
          path: "old.md",
          content: "Original target",
        });
        await coordinator.createFile({
          ...audit,
          operationId: "racy-source",
          path: "source.md",
          content: "[[old]]",
        });
        await coordinator.createFile({
          ...audit,
          operationId: "racy-second",
          path: "second.md",
          content: "[second](old.md)",
        });
        await rename(join(vault, "old.md"), join(vault, "renamed.md"));
        const before = await Promise.all(
          ["source.md", "second.md"].map((path) =>
            Bun.file(join(vault, path)).text(),
          ),
        );
        const preview = await coordinator.previewLinkRepair({
          ...audit,
          moves: [{ sourcePath: "old.md", destinationPath: "renamed.md" }],
        });
        replacing = true;
        await expect(
          coordinator.repairLinks({
            ...audit,
            operationId: "racy-repair",
            confirmationId: preview.confirmationId,
          }),
        ).rejects.toThrow();
        expect(
          await Promise.all(
            ["source.md", "second.md"].map((path) =>
              Bun.file(join(vault, path)).text(),
            ),
          ),
        ).toEqual(before);
        expect(await Bun.file(join(vault, "renamed.md")).text()).toBe(
          "external destination",
        );
        expect(ledger.getOperation("racy-repair")?.state).toBe("rolled_back");
      },
      {
        writeFileTempSyncedBarrier: async () => {
          if (replacing) {
            replacing = false;
            await writeFile(join(vault, "renamed.md"), "external destination");
          }
        },
      },
    );
  });
});

describe("managed timestamp repair", () => {
  test("previews without writing and saves confirmed missing values with Undo", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const source =
        '---\r\ncreated_at: null # keep\r\ntitle: "Original"\r\n...\r\n---\r\n# body\r\n';
      const bytes = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(source, "utf16le"),
      ]);
      const destination = join(vaultRoot, "note.md");
      await writeFile(destination, bytes);
      const mtime = new Date("2020-01-02T03:04:05.000Z");
      await utimes(destination, mtime, mtime);
      const request = {
        ...audit,
        path: "note.md",
        baseRevision: revision(bytes),
      };
      const preview = await coordinator.previewTimestampRepair(request);
      expect(parseDocument(preview.content.split("---\r\n")[1]).errors).toEqual(
        [],
      );
      expect(preview.estimates).toEqual([
        {
          field: "updated_at",
          value: mtime.toISOString(),
          source: "filesystem_mtime",
        },
      ]);
      expect(await readFile(destination)).toEqual(bytes);
      expect(ledger.listOperations()).toHaveLength(0);
      expect(preview.content).toContain(
        'created_at: null # keep\r\ntitle: "Original"',
      );
      expect(preview.content.endsWith("---\r\n# body\r\n")).toBe(true);
      const apply = {
        ...request,
        operationId: "repair",
        confirmationId: preview.confirmationId,
      };
      const result = await coordinator.repairTimestamps(apply);
      expect(result).toMatchObject({ kind: "save", content: preview.content });
      expect(await readFile(destination)).toEqual(
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from(preview.content, "utf16le"),
        ]),
      );
      expect(
        ledger
          .listRevisions("note.md")
          .some((record) => record.operationId === "repair"),
      ).toBe(true);
      expect(await coordinator.repairTimestamps(apply)).toMatchObject({
        replayed: true,
        revision: result.revision,
      });
      await expect(
        coordinator.repairTimestamps({ ...apply, operationId: "reused" }),
      ).rejects.toMatchObject({ code: "confirmation_invalid" });
      await coordinator.undoOperation({
        ...audit,
        operationId: "undo-repair",
        targetOperationId: "repair",
      });
      expect(await readFile(destination)).toEqual(bytes);
    });
  });

  test("uses eligible metadata/history and rejects stale, expired and ineligible requests", async () => {
    let clock = new Date(now);
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        const path = join(vaultRoot, "note.md");
        await writeFile(path, "# body\n");
        const future = new Date("2030-01-01T00:00:00.000Z");
        await utimes(path, future, future);
        const request = {
          ...audit,
          path: "note.md",
          baseRevision: revision("# body\n"),
        };
        const first = await coordinator.previewTimestampRepair(request);
        expect(first.estimates[0]).toEqual({
          field: "created_at",
          value: (await stat(path)).birthtime.toISOString(),
          source: "filesystem_birthtime",
        });
        const older = new Date("2020-01-01T00:00:00.000Z");
        await utimes(path, older, older);
        ledger.recordExternalRevision(
          "note.md",
          request.baseRevision,
          "2019-01-01T00:00:00.000Z",
        );
        const second = await coordinator.previewTimestampRepair(request);
        expect(second.estimates[0]).toEqual({
          field: "created_at",
          value: "2019-01-01T00:00:00.000Z",
          source: "earliest_retained_observation",
        });
        await expect(
          coordinator.repairTimestamps({
            ...request,
            operationId: "wrong-client",
            confirmationId: second.confirmationId,
            client: "other",
          }),
        ).rejects.toMatchObject({ code: "confirmation_invalid" });
        const stale = await coordinator.previewTimestampRepair(request);
        await writeFile(path, "competing change");
        await expect(
          coordinator.repairTimestamps({
            ...request,
            operationId: "stale",
            confirmationId: stale.confirmationId,
          }),
        ).rejects.toMatchObject({ code: "confirmation_stale" });
        expect(await readFile(path, "utf8")).toBe("competing change");
        await writeFile(path, "# body\n");
        const expired = await coordinator.previewTimestampRepair(request);
        clock = new Date(now.getTime() + 5 * 60_000);
        await expect(
          coordinator.repairTimestamps({
            ...request,
            operationId: "expired",
            confirmationId: expired.confirmationId,
          }),
        ).rejects.toMatchObject({ code: "confirmation_expired" });
        for (const [source, code] of [
          [
            "---\ncreated_at: null\nupdated_at: unsupported\n---\nbody",
            "timestamp_repair_not_needed",
          ],
          ["---\ninvalid: [\n---\nbody", "invalid_frontmatter"],
        ]) {
          await writeFile(path, source);
          await expect(
            coordinator.previewTimestampRepair({
              ...request,
              baseRevision: revision(source),
            }),
          ).rejects.toMatchObject({ code });
        }
      },
      { now: () => clock },
    );
  });

  test("guards atomic replacement against a change after confirmation validation", async () => {
    let destination = "";
    await withCoordinator(
      async ({ coordinator, vaultRoot }) => {
        destination = join(vaultRoot, "note.md");
        await writeFile(destination, "body");
        const request = {
          ...audit,
          path: "note.md",
          baseRevision: revision("body"),
        };
        const preview = await coordinator.previewTimestampRepair(request);
        await expect(
          coordinator.repairTimestamps({
            ...request,
            operationId: "race",
            confirmationId: preview.confirmationId,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });
        expect(await readFile(destination, "utf8")).toBe("external edit");
      },
      {
        writeFileTempSyncedBarrier: async () => {
          await writeFile(destination, "external edit");
        },
      },
    );
  });
});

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
  options: Pick<
    ChangeCoordinatorOptions,
    | "mutationBarrier"
    | "createDirectoryCommitBarrier"
    | "writeFileTempSyncedBarrier"
    | "writeFileDestinationReplacedBarrier"
    | "uploadCommitBarrier"
    | "batchUploadChildCompletedBarrier"
    | "batchDuplicateChildCompletedBarrier"
    | "moveCommitBarrier"
    | "moveSourceCommitBarrier"
    | "moveAfterCommitBarrier"
    | "moveLinksStagedBarrier"
    | "moveLinkWriteBarrier"
    | "moveSnapshotValidationBarrier"
    | "batchMoveChildrenCompletedBarrier"
    | "batchUndoChildCompletedBarrier"
    | "batchTrashChildCompletedBarrier"
    | "linkDestinationReplacedBarrier"
    | "trashCommitBarrier"
    | "trashCopyReadyBarrier"
    | "forceTrashCopyFallback"
    | "forceRestoreCopyFallback"
    | "duplicateFileReadBarrier"
    | "duplicateCommitBarrier"
    | "duplicateDestinationOwnedBarrier"
    | "now"
  > = {},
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

type FingerprintRequest =
  | { kind: "create_file"; input: CreateFileInput }
  | { kind: "create_directory"; input: CreateDirectoryInput }
  | { kind: "move"; input: MoveEntryInput }
  | { kind: "duplicate"; input: DuplicateEntryInput }
  | { kind: "trash"; input: TrashEntryInput };

function runFingerprintRequest(
  coordinator: ChangeCoordinator,
  request: FingerprintRequest,
): Promise<ChangeResult> {
  switch (request.kind) {
    case "create_file":
      return coordinator.createFile(request.input);
    case "create_directory":
      return coordinator.createDirectory(request.input);
    case "move":
      return coordinator.moveEntry(request.input);
    case "duplicate":
      return coordinator.duplicateEntry(request.input);
    case "trash":
      return coordinator.trashEntry(request.input);
  }
}

async function snapshotVault(
  vaultRoot: string,
): Promise<ReadonlyArray<readonly [string, string]>> {
  const snapshot: Array<readonly [string, string]> = [];
  async function visit(directory: string, relativeDirectory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      if (entry.isDirectory()) {
        snapshot.push([`${relativePath}/`, "directory"]);
        await visit(join(directory, entry.name), relativePath);
      } else {
        snapshot.push([
          relativePath,
          revision(await readFile(join(directory, entry.name))),
        ]);
      }
    }
  }
  await visit(vaultRoot, "");
  return snapshot;
}

describe("ChangeCoordinator", () => {
  test.each([false, true])(
    "revalidates offline folder and reference revisions before move confirmation, batch=%s",
    async (batch) => {
      await withCoordinator(
        async ({ coordinator, vaultRoot, ledger, stateRoot }) => {
          await mkdir(join(vaultRoot, "folder"));
          await writeFile(join(vaultRoot, "folder/note.txt"), "note\n");
          const content = "[note](folder/note.txt)\n";
          await writeFile(join(vaultRoot, "reference.md"), content);
          const baseRevision = `tree-v1:${revision(
            JSON.stringify([["note.txt", "file", revision("note\n")]]),
          )}`;
          const move = {
            sourcePath: "folder",
            destinationPath: "moved",
            baseRevision,
          };
          const app = createApp(
            {
              host: "127.0.0.1",
              port: 8787,
              vaultRoot,
              stateRoot,
              allowedOrigin: "http://localhost:5173",
              version: "0.1.0",
            },
            { coordinator },
          );
          const preview = async (
            referenceRevision: string,
            autoUpdateLinks = true,
          ) =>
            app.request(
              batch
                ? "/api/v1/operations/move-batch-preview"
                : "/api/v1/operations/move-preview",
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  ...audit,
                  ...(batch ? { moves: [move] } : move),
                  referenceRevisions: { "reference.md": referenceRevision },
                  autoUpdateLinks,
                }),
              },
            );
          const stale = await preview(revision("stale reference\n"));
          expect(stale.status).toBe(409);
          expect(await stale.json()).toMatchObject({
            code: "confirmation_stale",
          });
          expect((await preview(revision(content))).status).toBe(200);
          ledger.setServerSettings({
            assetDirectory: "_assets",
            autoUpdateLinks: false,
          });
          expect((await preview(revision(content))).status).toBe(409);
          await writeFile(
            join(vaultRoot, "folder/note.txt"),
            "external change\n",
          );
          expect((await preview(revision(content), false)).status).toBe(409);
          expect(
            await Bun.file(join(vaultRoot, "folder/note.txt")).text(),
          ).toBe("external change\n");
        },
      );
    },
  );
  test.each([false, true])(
    "applies the shared link update setting to confirmed moves, batch=%s",
    async (batch) => {
      await withCoordinator(
        async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
          await writeFile(join(vaultRoot, "source.txt"), "source\n");
          const reference = "[source](source.txt)\n";
          await writeFile(join(vaultRoot, "reference.md"), reference);
          const app = createApp(
            {
              host: "127.0.0.1",
              port: 8787,
              vaultRoot,
              stateRoot,
              allowedOrigin: "http://localhost:5173",
              version: "0.1.0",
            },
            { coordinator, ledger },
          );
          const setLinks = async (autoUpdateLinks: boolean) => {
            const response = await app.request("/api/v1/settings", {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                assetDirectory: "_assets",
                autoUpdateLinks,
              }),
            });
            expect(response.status).toBe(200);
          };
          const move = {
            sourcePath: "source.txt",
            destinationPath: "renamed.txt",
          };
          const prepare = () =>
            batch
              ? coordinator.previewMoveEntries({ ...audit, moves: [move] })
              : coordinator.previewMove({ ...audit, ...move });
          const execute = (confirmationId: string, operationId: string) =>
            batch
              ? coordinator.moveEntries({
                  ...audit,
                  operationId,
                  moves: [move],
                  confirmationId,
                })
              : coordinator.moveEntry({
                  ...audit,
                  operationId,
                  ...move,
                  confirmationId,
                });
          await setLinks(false);
          const preview = await prepare();
          expect(preview.files).toEqual([]);
          expect(preview.totalOccurrences).toBe(0);
          await setLinks(true);
          await expect(
            execute(preview.confirmationId, "stale-setting-move"),
          ).rejects.toMatchObject({ code: "confirmation_stale" });
          expect(await Bun.file(join(vaultRoot, "source.txt")).text()).toBe(
            "source\n",
          );
          expect((await prepare()).files).toHaveLength(1);
          await setLinks(false);
          await execute(
            (await prepare()).confirmationId,
            "no-link-update-move",
          );
          expect(await Bun.file(join(vaultRoot, "renamed.txt")).text()).toBe(
            "source\n",
          );
          expect(await Bun.file(join(vaultRoot, "reference.md")).text()).toBe(
            reference,
          );
          await coordinator.undoOperation({
            ...audit,
            operationId: "undo-no-link-update",
            targetOperationId: "no-link-update-move",
          });
          expect(await Bun.file(join(vaultRoot, "source.txt")).text()).toBe(
            "source\n",
          );
          expect(await Bun.file(join(vaultRoot, "reference.md")).text()).toBe(
            reference,
          );
        },
      );
    },
  );
  test("rejects snapshot children beneath a link before writing through the copy API", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      const outside = join(dirname(vaultRoot), "outside-snapshot");
      await mkdir(outside);
      await writeFile(join(vaultRoot, "source.txt"), "source survives\n");
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const response = await app.request("/api/v1/operations/duplicate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...audit,
          operationId: "forged-copy",
          sourcePath: "source.txt",
          destinationPath: "copy",
          snapshot: [
            { path: "", kind: "directory" },
            { path: "alias", kind: "symlink", target: outside },
            {
              path: "alias/written.txt",
              kind: "file",
              contentBase64: Buffer.from("must not escape").toString("base64"),
            },
          ],
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: "invalid_vault_path",
      });
      expect(await readdir(outside)).toEqual([]);
      expect(await readdir(vaultRoot)).toEqual(["source.txt"]);
    });
  });
  test.each([false, true])(
    "copies offline snapshots with folders and links, batch=%s",
    async (batch) => {
      await withCoordinator(async ({ coordinator, vaultRoot }) => {
        const outside = join(dirname(vaultRoot), "outside-copy.md");
        await writeFile(outside, "outside survives\n");
        const content = Buffer.from([0xfe, 0xff, 0, 65]);
        const items = [
          {
            sourcePath: "offline-source",
            destinationPath: "copied-folder",
            snapshot: [
              { path: "", kind: "directory" },
              { path: "empty", kind: "directory" },
              {
                path: "raw.html",
                kind: "file",
                contentBase64: content.toString("base64"),
              },
              { path: "outside.md", kind: "symlink", target: outside },
            ],
          },
          {
            sourcePath: "offline-link",
            destinationPath: "copied-link",
            snapshot: [{ path: "", kind: "symlink", target: outside }],
          },
        ] as const;
        const result = batch
          ? await coordinator.duplicateEntries({
              ...audit,
              operationId: "offline-copy",
              items: [...items],
            })
          : await coordinator.duplicateEntry({
              ...audit,
              operationId: "offline-copy",
              ...items[0],
            });
        expect(
          await readFile(join(vaultRoot, "copied-folder/raw.html")),
        ).toEqual(content);
        expect(await readdir(join(vaultRoot, "copied-folder/empty"))).toEqual(
          [],
        );
        expect(
          await readlink(join(vaultRoot, "copied-folder/outside.md")),
        ).toBe(outside);
        if (batch)
          expect(await readlink(join(vaultRoot, "copied-link"))).toBe(outside);
        await coordinator.undoOperation({
          ...audit,
          operationId: "undo-offline-copy",
          targetOperationId: result.operationId,
        });
        expect(await readdir(vaultRoot)).toEqual([]);
        expect(await Bun.file(outside).text()).toBe("outside survives\n");
      });
    },
  );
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
      expect(saved.updatedAt).toBe((await stat(notePath)).mtime.toISOString());
    });
  });

  test("manages frontmatter timestamps for the .markdown extension", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const created = await coordinator.createFile({
        operationId: "create-long-markdown-extension",
        path: "note.markdown",
        content: "body\n",
        ...audit,
      });
      expect(created.content).toContain(`created_at: ${now.toISOString()}`);

      const saved = await coordinator.saveText({
        operationId: "save-long-markdown-extension",
        path: "note.markdown",
        baseRevision: created.revision ?? "",
        content: "changed\n",
        ...audit,
      });
      expect(saved.content).toContain(`updated_at: ${now.toISOString()}`);
      expect(await Bun.file(join(vaultRoot, "note.markdown")).text()).toBe(
        saved.content ?? "",
      );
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

  test("reports the mtime of the atomically written file even after its path is replaced", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const destination = join(vaultRoot, "destination.md");
      const tempPath = join(vaultRoot, ".slate-tmp-owned");
      const written = await writeAtomicFile(
        destination,
        tempPath,
        new TextEncoder().encode("owned bytes\n"),
      );
      const ownedUpdatedAt = (await stat(destination)).mtime.toISOString();

      await writeFile(destination, "external replacement\n");
      const replacementTime = new Date("2000-01-02T03:04:05.000Z");
      await utimes(destination, replacementTime, replacementTime);

      expect(written.updatedAt).toBe(ownedUpdatedAt);
      expect(written.updatedAt).not.toBe(
        (await stat(destination)).mtime.toISOString(),
      );
    });
  });

  test("does not overwrite a destination changed after an atomic replacement is prepared", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const destination = join(vaultRoot, "destination.md");
      const tempPath = join(vaultRoot, ".slate-tmp-expected-revision");
      const original = "original bytes\n";
      await writeFile(destination, original);

      await expect(
        writeAtomicFile(
          destination,
          tempPath,
          new TextEncoder().encode("slate bytes\n"),
          {
            expectedRevision: revision(original),
            onTempSynced: async () => {
              await writeFile(destination, "external bytes\n");
            },
          },
        ),
      ).rejects.toMatchObject({ code: "ESTALE" });
      expect(await Bun.file(destination).text()).toBe("external bytes\n");
      expect(await Bun.file(tempPath).exists()).toBe(false);
    });
  });

  test("distinguishes an error after an atomic replacement has committed", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const destination = join(vaultRoot, "destination.md");
      const tempPath = join(vaultRoot, ".slate-tmp-committed-error");
      const original = "original bytes\n";
      await writeFile(destination, original);

      const failure = new Error("directory sync failed");
      await expect(
        writeAtomicFile(
          destination,
          tempPath,
          new TextEncoder().encode("slate bytes\n"),
          {
            expectedRevision: revision(original),
            onDestinationReplaced: async () => {
              throw failure;
            },
          },
        ),
      ).rejects.toBeInstanceOf(AtomicWriteCommittedError);
      expect(await Bun.file(destination).text()).toBe("slate bytes\n");
      expect(await Bun.file(tempPath).exists()).toBe(false);
    });
  });

  test("restores an external symlink exchanged into a prepared atomic replacement", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const destination = join(vaultRoot, "destination.md");
      const outside = join(vaultRoot, "outside.md");
      const tempPath = join(vaultRoot, ".slate-tmp-expected-symlink");
      const original = "original bytes\n";
      await writeFile(destination, original);
      await writeFile(outside, "external bytes\n");

      await expect(
        writeAtomicFile(
          destination,
          tempPath,
          new TextEncoder().encode("slate bytes\n"),
          {
            expectedRevision: revision(original),
            onTempSynced: async () => {
              await rm(destination);
              await symlink(outside, destination);
            },
          },
        ),
      ).rejects.toMatchObject({ code: "ESTALE" });
      expect((await lstat(destination)).isSymbolicLink()).toBe(true);
      expect(await Bun.file(destination).text()).toBe("external bytes\n");
      expect(await Bun.file(tempPath).exists()).toBe(false);
    });
  });

  test("does not replace an existing destination when an upload commits", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const destination = join(vaultRoot, "external.bin");
      const tempPath = join(vaultRoot, ".slate-tmp-upload");
      await writeFile(destination, "external bytes\n");

      await expect(
        writeAtomicFile(
          destination,
          tempPath,
          new TextEncoder().encode("uploaded bytes\n"),
          { replaceExisting: false },
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(await Bun.file(destination).text()).toBe("external bytes\n");
      expect(await Bun.file(tempPath).exists()).toBe(false);
    });
  });

  test("does not report success in a parent directory replaced during an upload write", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const parent = join(vaultRoot, "_assets");
      const movedParent = join(vaultRoot, "moved-assets");
      await mkdir(parent);
      const destination = join(parent, "upload.bin");
      const tempPath = join(parent, ".slate-tmp-parent-race");

      await expect(
        writeAtomicFile(
          destination,
          tempPath,
          new TextEncoder().encode("uploaded bytes\n"),
          {
            replaceExisting: false,
            onTempSynced: async () => {
              await rename(parent, movedParent);
              await mkdir(parent);
            },
          },
        ),
      ).rejects.toMatchObject({ code: "ESTALE" });
      expect(await Bun.file(destination).exists()).toBe(false);
      expect(await Bun.file(join(movedParent, "upload.bin")).exists()).toBe(
        false,
      );
      expect(
        await Bun.file(join(movedParent, ".slate-tmp-parent-race")).exists(),
      ).toBe(false);
    });
  });

  test("does not replace a destination when committing a recovered upload temp", async () => {
    await withCoordinator(async ({ vaultRoot }) => {
      const destination = join(vaultRoot, "recovered.bin");
      const tempPath = join(vaultRoot, ".slate-tmp-recovered-upload");
      await writeFile(destination, "external bytes\n");
      await writeFile(tempPath, "uploaded bytes\n");

      await expect(
        commitAtomicTempNoReplace(tempPath, destination),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(await Bun.file(destination).text()).toBe("external bytes\n");
      expect(await Bun.file(tempPath).text()).toBe("uploaded bytes\n");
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

  const operationId = "kind-specific-request-identity";
  const kindSpecificFingerprintCases: ReadonlyArray<
    readonly [
      string,
      ReadonlyArray<readonly [string, string]>,
      FingerprintRequest,
      FingerprintRequest,
    ]
  > = [
    [
      "create file path",
      [],
      {
        kind: "create_file",
        input: {
          operationId,
          path: "created-a.md",
          content: "same\n",
          ...audit,
        },
      },
      {
        kind: "create_file",
        input: {
          operationId,
          path: "created-b.md",
          content: "same\n",
          ...audit,
        },
      },
    ],
    [
      "create file content presence",
      [],
      {
        kind: "create_file",
        input: { operationId, path: "created.md", ...audit },
      },
      {
        kind: "create_file",
        input: { operationId, path: "created.md", content: "", ...audit },
      },
    ],
    [
      "create file content",
      [],
      {
        kind: "create_file",
        input: {
          operationId,
          path: "created.md",
          content: "first\n",
          ...audit,
        },
      },
      {
        kind: "create_file",
        input: {
          operationId,
          path: "created.md",
          content: "second\n",
          ...audit,
        },
      },
    ],
    [
      "create directory path",
      [],
      {
        kind: "create_directory",
        input: { operationId, path: "directory-a", ...audit },
      },
      {
        kind: "create_directory",
        input: { operationId, path: "directory-b", ...audit },
      },
    ],
    [
      "move source path",
      [["move-source.md", "move source\n"]],
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "move-source.md",
          destinationPath: "moved.md",
          ...audit,
        },
      },
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "other-source.md",
          destinationPath: "moved.md",
          ...audit,
        },
      },
    ],
    [
      "move destination path",
      [["move-source.md", "move source\n"]],
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "move-source.md",
          destinationPath: "moved-a.md",
          ...audit,
        },
      },
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "move-source.md",
          destinationPath: "moved-b.md",
          ...audit,
        },
      },
    ],
    [
      "move base revision presence",
      [["move-source.md", "move source\n"]],
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "move-source.md",
          destinationPath: "moved.md",
          ...audit,
        },
      },
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "move-source.md",
          destinationPath: "moved.md",
          baseRevision: revision("move source\n"),
          ...audit,
        },
      },
    ],
    [
      "move base revision",
      [["move-source.md", "move source\n"]],
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "move-source.md",
          destinationPath: "moved.md",
          baseRevision: revision("move source\n"),
          ...audit,
        },
      },
      {
        kind: "move",
        input: {
          operationId,
          sourcePath: "move-source.md",
          destinationPath: "moved.md",
          baseRevision: revision("different\n"),
          ...audit,
        },
      },
    ],
    [
      "duplicate source path",
      [["duplicate-source.html", "duplicate source\n"]],
      {
        kind: "duplicate",
        input: {
          operationId,
          sourcePath: "duplicate-source.html",
          destinationPath: "copy.html",
          ...audit,
        },
      },
      {
        kind: "duplicate",
        input: {
          operationId,
          sourcePath: "other-source.html",
          destinationPath: "copy.html",
          ...audit,
        },
      },
    ],
    [
      "duplicate destination path",
      [["duplicate-source.html", "duplicate source\n"]],
      {
        kind: "duplicate",
        input: {
          operationId,
          sourcePath: "duplicate-source.html",
          destinationPath: "copy-a.html",
          ...audit,
        },
      },
      {
        kind: "duplicate",
        input: {
          operationId,
          sourcePath: "duplicate-source.html",
          destinationPath: "copy-b.html",
          ...audit,
        },
      },
    ],
    [
      "trash path",
      [["trash-source.md", "trash source\n"]],
      {
        kind: "trash",
        input: { operationId, path: "trash-source.md", ...audit },
      },
      {
        kind: "trash",
        input: { operationId, path: "other-source.md", ...audit },
      },
    ],
    [
      "trash base revision presence",
      [["trash-source.md", "trash source\n"]],
      {
        kind: "trash",
        input: { operationId, path: "trash-source.md", ...audit },
      },
      {
        kind: "trash",
        input: {
          operationId,
          path: "trash-source.md",
          baseRevision: revision("trash source\n"),
          ...audit,
        },
      },
    ],
    [
      "trash base revision",
      [["trash-source.md", "trash source\n"]],
      {
        kind: "trash",
        input: {
          operationId,
          path: "trash-source.md",
          baseRevision: revision("trash source\n"),
          ...audit,
        },
      },
      {
        kind: "trash",
        input: {
          operationId,
          path: "trash-source.md",
          baseRevision: revision("different\n"),
          ...audit,
        },
      },
    ],
  ];

  test.each(kindSpecificFingerprintCases)(
    "rejects a completed operation ID when only its %s changes",
    async (_field, files, first, second) => {
      await withCoordinator(async ({ coordinator, vaultRoot }) => {
        await Promise.all(
          files.map(([path, content]) =>
            writeFile(join(vaultRoot, path), content),
          ),
        );
        await runFingerprintRequest(coordinator, first);
        const beforeConflict = await snapshotVault(vaultRoot);

        await expect(
          runFingerprintRequest(coordinator, second),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(await snapshotVault(vaultRoot)).toEqual(beforeConflict);
      });
    },
  );

  test("rejects a completed operation ID reused across mutation kinds", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await coordinator.createDirectory({
        operationId,
        path: "directory",
        ...audit,
      });

      await expect(
        coordinator.createFile({
          operationId,
          path: "cross-kind.md",
          content: "must not be created\n",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_id_conflict" });
      expect(await Bun.file(join(vaultRoot, "cross-kind.md")).exists()).toBe(
        false,
      );
    });
  });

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

  test("maps an actual Hono same-ID 409 to a durable browser conflict", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      const path = "transport.md";
      const baseContent = "base\n";
      const firstContent = "first\n";
      const secondContent = "second exact <>&\n";
      await writeFile(join(vaultRoot, path), baseContent);
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const fakeIndexedDbModulePath = "fake-indexeddb/auto";
      const browserClientModulePath = "../../web/src/api/client.ts";
      const databaseModulePath = "../../web/src/storage/database.ts";
      const engineModulePath = "../../web/src/sync/sync-engine.ts";
      const transportModulePath = "../../web/src/sync/sync-provider.tsx";
      type IntegrationOperation = {
        operationId: string;
        path: string;
        baseRevision: string;
        content: string;
        createdAt: number;
      };
      type IntegrationDatabase = {
        get(
          store: "conflicts" | "pendingOperations",
          key: string,
        ): Promise<unknown>;
        close(): void;
      };
      type IntegrationVault = {
        files: Map<string, Uint8Array>;
        read(path: string): Promise<Uint8Array | undefined>;
        write(path: string, content: Uint8Array): Promise<void>;
        list(): Promise<string[]>;
        remove(path: string): Promise<void>;
      };
      await import(fakeIndexedDbModulePath);
      const { browserApi } = (await import(browserClientModulePath)) as {
        browserApi: unknown;
      };
      const { openSlateDatabase, deleteSlateDatabase } = (await import(
        databaseModulePath
      )) as {
        openSlateDatabase(name: string): Promise<IntegrationDatabase>;
        deleteSlateDatabase(name: string): Promise<void>;
      };
      const { SyncEngine } = (await import(engineModulePath)) as {
        SyncEngine: new (options: {
          database: IntegrationDatabase;
          vault: IntegrationVault;
          transport: unknown;
          readPersistence: () => Promise<boolean>;
        }) => {
          enqueue(
            operation: IntegrationOperation,
          ): Promise<IntegrationOperation>;
          synchronize(): Promise<void>;
          resolveConflict(
            operationId: string,
            choice: "local" | "server",
          ): Promise<IntegrationOperation | undefined>;
        };
      };
      const { BrowserSyncTransport } = (await import(transportModulePath)) as {
        BrowserSyncTransport: new (
          api: unknown,
        ) => {
          save(operation: IntegrationOperation): Promise<unknown>;
        };
      };
      const databaseName = `slate-hono-browser-conflict-${crypto.randomUUID()}`;
      const originalFetch = globalThis.fetch;
      const saveResponses: Array<{ status: number; body: unknown }> = [];
      let database: IntegrationDatabase | undefined;
      try {
        globalThis.fetch = (async (
          input: Parameters<typeof fetch>[0],
          init: Parameters<typeof fetch>[1],
        ) => {
          const rawUrl =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const url = new URL(rawUrl, "http://slate.test");
          const response = await app.request(
            `${url.pathname}${url.search}`,
            init,
          );
          if (url.pathname === "/api/v1/operations/save") {
            saveResponses.push({
              status: response.status,
              body: await response.clone().json(),
            });
          }
          return response;
        }) as unknown as typeof fetch;
        database = await openSlateDatabase(databaseName);
        const files = new Map<string, Uint8Array>();
        const vault: IntegrationVault = {
          files,
          read: async (filePath) => files.get(filePath)?.slice(),
          write: async (filePath, content) => {
            files.set(filePath, content.slice());
          },
          list: async () => [...files.keys()].sort(),
          remove: async (filePath) => {
            files.delete(filePath);
          },
        };
        const transport = new BrowserSyncTransport(browserApi);
        const engine = new SyncEngine({
          database,
          vault,
          transport,
          readPersistence: async () => true,
        });
        const first: IntegrationOperation = {
          operationId: "cross-http-layer-id",
          path,
          baseRevision: revision(baseContent),
          content: firstContent,
          createdAt: 1,
        };
        await engine.enqueue(first);
        await engine.synchronize();

        const second: IntegrationOperation = {
          ...first,
          content: secondContent,
          createdAt: 2,
        };
        await engine.enqueue(second);
        await engine.synchronize();

        expect(saveResponses[1]).toEqual({
          status: 409,
          body: { code: "operation_id_conflict" },
        });
        const conflict = (await database.get("conflicts", first.operationId)) as
          | {
              localValue: string;
              serverValue: string;
              serverRevision: string;
            }
          | undefined;
        expect(conflict).toMatchObject({ localValue: secondContent });
        expect(new TextDecoder().decode(await vault.read(path))).toBe(
          secondContent,
        );

        const replacement = await engine.resolveConflict(
          first.operationId,
          "local",
        );
        expect(replacement).toMatchObject({
          path,
          baseRevision: conflict?.serverRevision,
          content: secondContent,
        });
        expect(replacement?.operationId).not.toBe(first.operationId);
        expect(
          await database.get(
            "pendingOperations",
            replacement?.operationId ?? "missing",
          ),
        ).toEqual(replacement);

        await expect(transport.save(first)).resolves.toMatchObject({
          status: "saved",
        });
        expect(saveResponses[2]).toMatchObject({
          status: 200,
          body: { replayed: true },
        });
      } finally {
        globalThis.fetch = originalFetch;
        database?.close();
        await deleteSlateDatabase(databaseName);
      }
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

  test("rejects a save changed after its atomic replacement is prepared", async () => {
    let notePath = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        notePath = join(vaultRoot, "late-save.md");
        const original = "original\n";
        await writeFile(notePath, original);

        await expect(
          coordinator.saveText({
            operationId: "late-save-conflict",
            path: "late-save.md",
            baseRevision: revision(original),
            content: "slate update\n",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });
        expect(await Bun.file(notePath).text()).toBe("external update\n");
        expect(ledger.getOperation("late-save-conflict")?.state).toBe(
          "conflict",
        );
      },
      {
        writeFileTempSyncedBarrier: async () => {
          await writeFile(notePath, "external update\n");
        },
      },
    );
  });

  test("leaves a logically committed save pending until recovery confirms it", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        const original = "original\n";
        const updated = "updated\n";
        await writeFile(join(vaultRoot, "pending-save.txt"), original);
        const request = {
          operationId: "save-committed-before-io-error",
          path: "pending-save.txt",
          baseRevision: revision(original),
          content: updated,
          ...audit,
        };

        await expect(coordinator.saveText(request)).rejects.toBeInstanceOf(
          AtomicWriteCommittedError,
        );
        expect(await Bun.file(join(vaultRoot, request.path)).text()).toBe(
          updated,
        );
        expect(ledger.getOperation(request.operationId)?.state).toBe("pending");
        await expect(coordinator.saveText(request)).rejects.toMatchObject({
          code: "operation_pending",
        });

        expect(await recoverPendingChanges(coordinator)).toEqual({
          finalized: [request.operationId],
          retried: [],
          rolledBack: [],
          conflicts: [],
        });
        await expect(coordinator.saveText(request)).resolves.toMatchObject({
          operationId: request.operationId,
          replayed: true,
          content: updated,
        });
      },
      {
        writeFileDestinationReplacedBarrier: async () => {
          throw new Error("directory sync failed");
        },
      },
    );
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
        expect(ledger.revisionCount("concurrent.md")).toBe(2);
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
        expect(ledger.revisionCount("same-operation.md")).toBe(2);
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
      const batch = await coordinator.saveTexts({
        operationId: "invalid-yaml-batch",
        items: [
          {
            path: "invalid.md",
            baseRevision: revision(requested),
            content: requested,
          },
        ],
        ...audit,
      });
      expect(batch.warnings).toEqual(["invalid_frontmatter"]);
      expect(await Bun.file(notePath).text()).toBe(requested);
      expect(
        ledger.getOperation("invalid-yaml-batch")?.payload.timestampEstimates,
      ).toBeUndefined();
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
        "delete\u007f.md",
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

  test("rejects canonically equivalent names and numbers uploaded collisions without changing authored names", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await coordinator.createFile({
        ...audit,
        operationId: "unicode-created",
        path: "café.md",
        content: "original",
      });
      await expect(
        coordinator.createFile({
          ...audit,
          operationId: "unicode-create-collision",
          path: "cafe\u0301.md",
          content: "replacement",
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });
      const bytes = new Uint8Array([0, 1]);
      await coordinator.uploadFile({
        ...audit,
        operationId: "unicode-upload",
        path: "café.bin",
        content: bytes,
      });
      await expect(
        coordinator.uploadFile({
          ...audit,
          operationId: "unicode-upload-exact",
          path: "cafe\u0301.bin",
          content: bytes,
          exactPath: true,
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });
      const numbered = await coordinator.uploadFile({
        ...audit,
        operationId: "unicode-upload-numbered",
        path: "cafe\u0301.bin",
        content: new Uint8Array([0, 2]),
      });
      expect(numbered.path).toBe("cafe\u0301-2.bin");
      await expect(
        coordinator.uploadFiles({
          ...audit,
          operationId: "unicode-batch",
          exactPath: true,
          items: [
            { path: "résumé.bin", content: bytes },
            { path: "re\u0301sume\u0301.bin", content: bytes },
          ],
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });
      expect(await readdir(vaultRoot)).not.toContain("cafe\u0301.md");
    });
  });

  test("duplicates an offline snapshot larger than 50 MiB without a fixed attachment cap", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const bytes = Buffer.alloc(50 * 1024 * 1024 + 1);
      bytes[bytes.length - 1] = 255;
      const result = await coordinator.duplicateEntry({
        ...audit,
        operationId: "large-snapshot-copy",
        sourcePath: "source.bin",
        destinationPath: "copy.bin",
        snapshot: [
          { path: "", kind: "file", contentBase64: bytes.toString("base64") },
        ],
      });
      expect(result.path).toBe("copy.bin");
      const copied = await readFile(join(vaultRoot, "copy.bin"));
      expect(copied.length).toBe(bytes.length);
      expect(copied.at(-1)).toBe(255);
    });
  });

  test("uploads arbitrary bytes, reuses matching assets, and numbers name collisions", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await mkdir(join(vaultRoot, "_assets"));
      const firstBytes = new Uint8Array([0, 1, 2, 255]);
      const otherBytes = new Uint8Array([9, 8, 7]);
      await writeFile(
        join(vaultRoot, "_assets", ".slate-tmp-crash"),
        firstBytes,
      );

      const first = await coordinator.uploadFile({
        operationId: "upload-first",
        path: "_assets/photo.png",
        content: firstBytes,
        ...audit,
      });
      const reused = await coordinator.uploadFile({
        operationId: "upload-reused",
        path: "_assets/different-name.png",
        content: firstBytes,
        ...audit,
      });
      const numbered = await coordinator.uploadFile({
        operationId: "upload-numbered",
        path: "_assets/PHOTO.png",
        content: otherBytes,
        ...audit,
      });
      await expect(
        coordinator.uploadFile({
          operationId: "offline-exact-collision",
          path: "_assets/photo.png",
          content: otherBytes,
          exactPath: true,
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });
      const exact = await coordinator.uploadFile({
        operationId: "offline-exact-new",
        path: "_assets/offline.png",
        content: firstBytes,
        exactPath: true,
        ...audit,
      });
      expect(exact.path).toBe("_assets/offline.png");
      expect(
        await coordinator.uploadFile({
          operationId: "offline-exact-new",
          path: "_assets/offline.png",
          content: firstBytes,
          exactPath: true,
          ...audit,
        }),
      ).toMatchObject({
        path: exact.path,
        revision: exact.revision,
        replayed: true,
      });
      const replayed = await coordinator.uploadFile({
        operationId: "upload-numbered",
        path: "_assets/PHOTO.png",
        content: otherBytes,
        ...audit,
      });

      expect(first).toMatchObject({
        kind: "upload",
        path: "_assets/photo.png",
        revision: revision(firstBytes),
        warnings: [],
      });
      expect(
        new Uint8Array(await readFile(join(vaultRoot, first.path))),
      ).toEqual(firstBytes);
      expect(reused).toMatchObject({
        kind: "upload",
        path: "_assets/photo.png",
        revision: revision(firstBytes),
        warnings: ["asset_reused"],
      });
      expect(numbered).toMatchObject({
        kind: "upload",
        path: "_assets/PHOTO-2.png",
        revision: revision(otherBytes),
        warnings: [],
      });
      expect(replayed).toEqual({ ...numbered, replayed: true });
      expect((await readdir(join(vaultRoot, "_assets"))).sort()).toEqual([
        ".slate-tmp-crash",
        "PHOTO-2.png",
        "offline.png",
        "photo.png",
      ]);
      expect(ledger.revisionCount("_assets/photo.png")).toBe(2);
      expect(ledger.revisionCount("_assets/PHOTO-2.png")).toBe(1);
    });
  });

  test("uploads a file at the Vault root", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const bytes = new TextEncoder().encode("root upload\n");

      const uploaded = await coordinator.uploadFile({
        operationId: "upload-vault-root",
        path: "root-upload.bin",
        content: bytes,
        ...audit,
      });

      expect(uploaded).toMatchObject({
        kind: "upload",
        path: "root-upload.bin",
        revision: revision(bytes),
      });
      expect(
        new Uint8Array(await readFile(join(vaultRoot, uploaded.path))),
      ).toEqual(bytes);
    });
  });

  test("rejects a single upload changed after its operation fingerprint was taken", async () => {
    const content = new Uint8Array([1, 2, 3]);
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await expect(
          coordinator.uploadFile({
            ...audit,
            operationId: "changed-upload",
            path: "changed.bin",
            content,
          }),
        ).rejects.toThrow("revision_capture_changed");
        expect(ledger.getOperation("changed-upload")).toBeUndefined();
        expect(await readdir(vaultRoot)).toEqual([]);
      },
      {
        uploadCommitBarrier: async () => {
          content[0] = 42;
        },
      },
    );
  });

  test("replays a streamed Explorer upload through the multipart route and undoes the batch", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "test",
        },
        { coordinator },
      );
      const query = "?operationId=raw-explorer&actor=user&client=slate-web";
      const raw = await app.request(
        "/api/v1/operations/upload-batch-file" + query + "&path=photo.bin",
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: new Uint8Array([0, 1, 255]),
        },
      );
      expect(raw.status).toBe(200);
      const result = await raw.json();
      expect(result).toMatchObject({
        operationId: "raw-explorer",
        kind: "batch_upload",
        uploadedEntries: [
          {
            path: "photo.bin",
            revision: revision(new Uint8Array([0, 1, 255])),
          },
        ],
      });
      const form = new FormData();
      form.append(
        "files",
        new File([new Uint8Array([0, 1, 255])], "photo.bin"),
      );
      const replay = await app.request(
        "/api/v1/operations/upload-batch" + query,
        { method: "POST", body: form },
      );
      expect(await replay.json()).toEqual({ ...result, replayed: true });
      const changed = await app.request(
        "/api/v1/operations/upload-batch-file" + query + "&path=photo.bin",
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: "changed",
        },
      );
      expect(changed.status).toBe(409);
      expect(await readFile(join(vaultRoot, "photo.bin"))).toEqual(
        Buffer.from([0, 1, 255]),
      );
      await coordinator.undoOperation({
        operationId: "undo-raw-explorer",
        targetOperationId: "raw-explorer",
        ...audit,
      });
      expect(await Bun.file(join(vaultRoot, "photo.bin")).exists()).toBe(false);
    });
  });

  test("an interrupted request discards its private bytes and can retry the same batch", async () => {
    await withCoordinator(
      async ({ coordinator, vaultRoot, stateRoot, ledger }) => {
        const request = {
          ...audit,
          operationId: "interrupted-raw-batch",
          path: "cached.bin",
        };
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error("sender_disconnected"));
            else {
              sent = true;
              controller.enqueue(new Uint8Array([8, 9]));
            }
          },
        });
        await expect(
          coordinator.uploadBatchFile({ ...request, stream }),
        ).rejects.toThrow("sender_disconnected");
        expect(await readdir(join(stateRoot, "history"))).toEqual([]);
        expect(await readdir(vaultRoot)).toEqual([]);
        expect(ledger.getOperation(request.operationId)).toBeUndefined();
        const complete = await coordinator.uploadBatchFile({
          ...request,
          stream: new Blob([new Uint8Array([8, 9, 10])]).stream(),
        });
        expect(complete.uploadedEntries).toEqual([
          {
            path: request.path,
            revision: revision(new Uint8Array([8, 9, 10])),
          },
        ]);
      },
    );
  });

  test("uploads multiple files as one replayable parent operation", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const firstBytes = new TextEncoder().encode("first upload\n");
      const secondBytes = new Uint8Array([0, 1, 2, 255]);
      const request = {
        operationId: "batch-upload-files",
        exactPath: true,
        items: [
          { path: "first.txt", content: firstBytes },
          { path: "second.bin", content: secondBytes },
        ],
        ...audit,
      };

      const result = await coordinator.uploadFiles(request);
      const replay = await coordinator.uploadFiles(request);

      expect(result).toEqual({
        operationId: "batch-upload-files",
        kind: "batch_upload",
        path: "first.txt",
        replayed: false,
        warnings: [],
        uploadedEntries: [
          { path: "first.txt", revision: revision(firstBytes) },
          { path: "second.bin", revision: revision(secondBytes) },
        ],
      });
      expect(replay).toEqual({ ...result, replayed: true });
      await expect(
        coordinator.uploadFiles({
          ...request,
          items: [
            request.items[0],
            { path: "second.bin", content: new Uint8Array([9, 8, 7]) },
          ],
        }),
      ).rejects.toMatchObject({ code: "operation_id_conflict" });
      await expect(
        coordinator.uploadFiles({
          ...request,
          operationId: "batch-upload-collision",
          items: [
            { path: "unwritten.bin", content: firstBytes },
            { path: "second.bin", content: firstBytes },
          ],
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });
      await expect(
        readFile(join(vaultRoot, "unwritten.bin")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        new Uint8Array(await readFile(join(vaultRoot, "first.txt"))),
      ).toEqual(firstBytes);
      expect(
        new Uint8Array(await readFile(join(vaultRoot, "second.bin"))),
      ).toEqual(secondBytes);
      expect(ledger.getOperation("batch-upload-files")?.state).toBe(
        "completed",
      );
      expect(
        [0, 1].map((index) =>
          ledger.getOperation(`batch-upload-files:upload:${index}`),
        ),
      ).toEqual([
        expect.objectContaining({
          kind: "upload",
          state: "completed",
          payload: expect.objectContaining({
            batchParentOperationId: "batch-upload-files",
          }),
        }),
        expect.objectContaining({
          kind: "upload",
          state: "completed",
          payload: expect.objectContaining({
            batchParentOperationId: "batch-upload-files",
          }),
        }),
      ]);
    });
  });

  test.each(["before first publication", "between children"] as const)(
    "rejects batch upload bytes changed while awaiting %s",
    async (stage) => {
      const firstBytes = new Uint8Array([1, 2, 3]);
      const secondBytes = new Uint8Array([4, 5, 6]);
      const intendedRevisions = [revision(firstBytes), revision(secondBytes)];
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await withCoordinator(
        async ({ coordinator, ledger, vaultRoot }) => {
          const request = {
            operationId: "batch-upload-changed-bytes",
            exactPath: true,
            items: [
              { path: "first.bin", content: firstBytes },
              { path: "second.bin", content: secondBytes },
            ],
            ...audit,
          };
          const outcome = coordinator.uploadFiles(request).then(
            () => undefined,
            (error: unknown) => error,
          );
          try {
            await ready.promise;
            const changed =
              stage === "before first publication" ? firstBytes : secondBytes;
            changed[0] = 255;
          } finally {
            release.resolve();
          }
          expect(await outcome).toMatchObject({
            message: "revision_capture_changed",
          });
          expect(await readdir(vaultRoot)).toEqual([]);
          const parent = ledger.getOperation(request.operationId);
          expect(parent?.state).toBe("rolled_back");
          expect(parent?.payload.batchUpload).toMatchObject({
            items: [
              { path: "first.bin", revision: intendedRevisions[0] },
              { path: "second.bin", revision: intendedRevisions[1] },
            ],
          });
          const failedIndex = stage === "before first publication" ? 0 : 1;
          expect(
            ledger.getOperation(`${request.operationId}:upload:${failedIndex}`),
          ).toBeUndefined();
          if (stage === "between children") {
            expect(
              ledger.getOperation(`${request.operationId}:rollback:0`)?.state,
            ).toBe("completed");
            expect((await coordinator.listTrash()).items).toEqual([
              expect.objectContaining({ originalPath: "first.bin" }),
            ]);
            expect(
              await coordinator.revisionStore.readBytes(intendedRevisions[0]),
            ).toEqual(firstBytes);
          }
          await expect(coordinator.uploadFiles(request)).rejects.toMatchObject({
            code: "operation_id_conflict",
          });
        },
        {
          uploadCommitBarrier: async () => {
            if (stage !== "before first publication") return;
            ready.resolve();
            await release.promise;
          },
          batchUploadChildCompletedBarrier: async (index) => {
            if (stage !== "between children" || index !== 0) return;
            ready.resolve();
            await release.promise;
          },
        },
      );
    },
  );

  test("moves completed batch uploads to recoverable Trash when a later upload fails", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await expect(
          coordinator.uploadFiles({
            operationId: "batch-upload-rollback",
            items: [
              {
                path: "first.txt",
                content: new TextEncoder().encode("first upload\n"),
              },
              {
                path: "second.txt",
                content: new TextEncoder().encode("second upload\n"),
              },
            ],
            ...audit,
          }),
        ).rejects.toThrow("injected_batch_upload_failure");

        expect(await Bun.file(join(vaultRoot, "first.txt")).exists()).toBe(
          false,
        );
        expect(await Bun.file(join(vaultRoot, "second.txt")).exists()).toBe(
          false,
        );
        expect((await coordinator.listTrash()).items).toEqual([
          expect.objectContaining({ originalPath: "first.txt" }),
        ]);
        expect(ledger.getOperation("batch-upload-rollback")?.state).toBe(
          "rolled_back",
        );
        expect(
          ledger.getOperation("batch-upload-rollback:rollback:0")?.state,
        ).toBe("completed");
      },
      {
        batchUploadChildCompletedBarrier: async (index) => {
          if (index === 0) throw new Error("injected_batch_upload_failure");
        },
      },
    );
  });

  test("compensates a batch upload when a completed child reports an error", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const complete = ledger.complete.bind(ledger);
      ledger.complete = (operationId, result, revisionEntry) => {
        complete(operationId, result, revisionEntry);
        if (operationId === "batch-upload-partial:upload:1") {
          throw new Error("injected_after_second_upload_commit");
        }
      };
      await expect(
        coordinator.uploadFiles({
          operationId: "batch-upload-partial",
          items: [
            {
              path: "first.txt",
              content: new TextEncoder().encode("first upload\n"),
            },
            {
              path: "second.txt",
              content: new TextEncoder().encode("second upload\n"),
            },
          ],
          ...audit,
        }),
      ).rejects.toThrow("injected_after_second_upload_commit");

      expect(await Bun.file(join(vaultRoot, "first.txt")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "second.txt")).exists()).toBe(
        false,
      );
      expect(ledger.getOperation("batch-upload-partial")?.state).toBe(
        "rolled_back",
      );
      expect(ledger.getOperation("batch-upload-partial:upload:1")?.state).toBe(
        "completed",
      );
      expect(
        ledger.getOperation("batch-upload-partial:rollback:1")?.state,
      ).toBe("completed");
    });
  });

  test("undoes a completed batch upload as one parent operation", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await coordinator.uploadFiles({
        operationId: "batch-upload-to-undo",
        items: [
          {
            path: "first.txt",
            content: new TextEncoder().encode("first upload\n"),
          },
          {
            path: "second.txt",
            content: new TextEncoder().encode("second upload\n"),
          },
        ],
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-batch-upload",
        targetOperationId: "batch-upload-to-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        operationId: "undo-batch-upload",
        kind: "undo",
        path: "first.txt",
        undoneOperationId: "batch-upload-to-undo",
      });
      expect(await Bun.file(join(vaultRoot, "first.txt")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "second.txt")).exists()).toBe(
        false,
      );
      expect((await coordinator.listTrash()).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ originalPath: "first.txt" }),
          expect.objectContaining({ originalPath: "second.txt" }),
        ]),
      );
      expect(ledger.getOperation("undo-batch-upload")?.state).toBe("completed");
      expect(
        [0, 1].map(
          (index) =>
            ledger.getOperation(`undo-batch-upload:undo:${index}`)?.state,
        ),
      ).toEqual(["completed", "completed"]);
    });
  });

  test("accepts multiple Explorer files in one multipart operation", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      await mkdir(join(vaultRoot, "folder"));
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const form = new FormData();
      form.append("files", new File(["first\n"], "first.txt"));
      form.append(
        "files",
        new File([new Uint8Array([0, 1, 255])], "second.bin"),
      );

      const response = await app.request(
        "/api/v1/operations/upload-batch?operationId=http-batch-upload&actor=alice&client=browser&parentPath=folder",
        { method: "POST", body: form },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        operationId: "http-batch-upload",
        kind: "batch_upload",
        uploadedEntries: [
          { path: "folder/first.txt", revision: revision("first\n") },
          {
            path: "folder/second.bin",
            revision: revision(new Uint8Array([0, 1, 255])),
          },
        ],
      });
      expect(
        await Bun.file(join(vaultRoot, "folder", "first.txt")).text(),
      ).toBe("first\n");
      expect(
        new Uint8Array(
          await Bun.file(join(vaultRoot, "folder", "second.bin")).arrayBuffer(),
        ),
      ).toEqual(new Uint8Array([0, 1, 255]));
    });
  });

  test("duplicates multiple entries as one replayable and undoable parent operation", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "first.txt"), "first\n");
      await mkdir(join(vaultRoot, "folder"));
      await writeFile(join(vaultRoot, "folder", "second.bin"), "second\n");
      const request = {
        operationId: "batch-duplicate-entries",
        items: [
          { sourcePath: "first.txt", destinationPath: "copies/first.txt" },
          { sourcePath: "folder", destinationPath: "copies/folder" },
        ],
        ...audit,
      };
      await mkdir(join(vaultRoot, "copies"));

      const duplicated = await coordinator.duplicateEntries(request);
      const replayed = await coordinator.duplicateEntries(request);
      const undone = await coordinator.undoOperation({
        operationId: "undo-batch-duplicate",
        targetOperationId: request.operationId,
        ...audit,
      });

      expect(duplicated).toMatchObject({
        operationId: request.operationId,
        kind: "batch_duplicate",
        duplicatedEntries: request.items,
      });
      expect(replayed).toEqual({ ...duplicated, replayed: true });
      expect(undone).toMatchObject({
        kind: "undo",
        undoneOperationId: request.operationId,
      });
      expect(
        await Bun.file(join(vaultRoot, "copies", "first.txt")).exists(),
      ).toBe(false);
      expect(await Bun.file(join(vaultRoot, "copies", "folder")).exists()).toBe(
        false,
      );
      expect(
        [0, 1].map(
          (index) =>
            ledger.getOperation(`${request.operationId}:duplicate:${index}`)
              ?.payload.batchParentOperationId,
        ),
      ).toEqual([request.operationId, request.operationId]);
    });
  });

  test("accepts a batch Duplicate operation over HTTP", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      await writeFile(join(vaultRoot, "first.txt"), "first\n");
      await writeFile(join(vaultRoot, "second.txt"), "second\n");
      await mkdir(join(vaultRoot, "copies"));
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const items = [
        { sourcePath: "first.txt", destinationPath: "copies/first.txt" },
        { sourcePath: "second.txt", destinationPath: "copies/second.txt" },
      ];

      const response = await app.request("/api/v1/operations/duplicate-batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: "http-batch-duplicate",
          items,
          ...audit,
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        operationId: "http-batch-duplicate",
        kind: "batch_duplicate",
        duplicatedEntries: items,
      });
    });
  });

  test("preserves an Explorer upload name when another file has identical content", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const bytes = new TextEncoder().encode("same text\n");
      await writeFile(join(vaultRoot, "existing.txt"), bytes);

      const uploaded = await coordinator.uploadFile({
        operationId: "upload-without-deduplication",
        path: "requested.txt",
        content: bytes,
        deduplicate: false,
        ...audit,
      });

      expect(uploaded).toMatchObject({
        path: "requested.txt",
        warnings: [],
      });
      expect(
        new Uint8Array(await readFile(join(vaultRoot, "requested.txt"))),
      ).toEqual(bytes);
    });
  });

  test("fails closed when an external writer claims an upload name after scanning", async () => {
    let destination = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "_assets"));
        destination = join(vaultRoot, "_assets", "race.bin");

        await expect(
          coordinator.uploadFile({
            operationId: "upload-race",
            path: "_assets/race.bin",
            content: new TextEncoder().encode("uploaded bytes\n"),
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "destination_exists" });

        expect(await Bun.file(destination).text()).toBe("external bytes\n");
        expect(ledger.getOperation("upload-race")?.state).toBe("conflict");
      },
      {
        uploadCommitBarrier: async () => {
          await writeFile(destination, "external bytes\n");
        },
      },
    );
  });

  test("does not reuse an asset that changes after its matching revision is scanned", async () => {
    let existing = "";
    await withCoordinator(
      async ({ coordinator, vaultRoot }) => {
        await mkdir(join(vaultRoot, "_assets"));
        existing = join(vaultRoot, "_assets", "shared.bin");
        const shared = new TextEncoder().encode("shared bytes\n");
        await writeFile(existing, shared);

        const uploaded = await coordinator.uploadFile({
          operationId: "upload-reuse-race",
          path: "_assets/requested.bin",
          content: shared,
          ...audit,
        });

        expect(uploaded).toMatchObject({
          path: "_assets/requested.bin",
          warnings: [],
        });
        expect(await Bun.file(existing).text()).toBe("external replacement\n");
        expect(
          new Uint8Array(await readFile(join(vaultRoot, uploaded.path))),
        ).toEqual(shared);
      },
      {
        uploadCommitBarrier: async () => {
          await writeFile(existing, "external replacement\n");
        },
      },
    );
  });

  test("keeps content-identical assets with different media extensions separate", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "_assets"));
      const bytes = new Uint8Array([1, 2, 3]);
      await writeFile(join(vaultRoot, "_assets", "opaque.bin"), bytes);

      const uploaded = await coordinator.uploadFile({
        operationId: "upload-image-extension",
        path: "_assets/image.png",
        content: bytes,
        ...audit,
      });

      expect(uploaded).toMatchObject({
        path: "_assets/image.png",
        warnings: [],
      });
      expect(
        await Bun.file(join(vaultRoot, "_assets", "image.png")).exists(),
      ).toBe(true);
    });
  });

  test.each([
    ".slate-tmp-pending.bin",
    "draft.swp",
    "backup~",
    ".DS_Store",
    "Thumbs.db",
  ])("rejects Explorer-excluded upload name %s", async (name) => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "_assets"));

      await expect(
        coordinator.uploadFile({
          operationId: `upload-excluded-${name}`,
          path: `_assets/${name}`,
          content: new Uint8Array([1]),
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "invalid_vault_path" });
      expect(await readdir(join(vaultRoot, "_assets"))).toEqual([]);
    });
  });

  test.each(["draft.swp_", "backup~_"])(
    "accepts an Explorer-visible normalized upload name %s",
    async (name) => {
      await withCoordinator(async ({ coordinator, vaultRoot }) => {
        await mkdir(join(vaultRoot, "_assets"));

        const uploaded = await coordinator.uploadFile({
          operationId: `upload-normalized-${name}`,
          path: `_assets/${name}`,
          content: new Uint8Array([1]),
          ...audit,
        });

        expect(uploaded.path).toBe(`_assets/${name}`);
        expect(await readdir(join(vaultRoot, "_assets"))).toEqual([name]);
      });
    },
  );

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

  test("previews and confirms a move with all affected Markdown links", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "notes"));
      const target =
        "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n# Target\n";
      const index =
        "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n[Target](notes/target.md) and [[notes/target|Target]]\n";
      await writeFile(join(vaultRoot, "notes", "target.md"), target);
      await writeFile(join(vaultRoot, "index.md"), index);

      const preview = await coordinator.previewMove({
        sourcePath: "notes/target.md",
        destinationPath: "renamed.md",
        ...audit,
      });

      expect(preview).toMatchObject({
        sourcePath: "notes/target.md",
        destinationPath: "renamed.md",
        totalOccurrences: 2,
        files: [
          {
            path: "index.md",
            movedPath: "index.md",
            rewrites: [
              {
                kind: "markdown",
                oldTarget: "notes/target.md",
                newTarget: "renamed.md",
                occurrences: 1,
              },
              {
                kind: "wiki",
                oldTarget: "notes/target",
                newTarget: "renamed",
                occurrences: 1,
              },
            ],
          },
        ],
      });
      expect(preview.confirmationId).toBeString();
      expect(preview.expiresAt).toBe("2026-08-28T01:07:03.000Z");
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(index);

      const moved = await coordinator.moveEntry({
        operationId: "move-with-links",
        sourcePath: "notes/target.md",
        destinationPath: "renamed.md",
        confirmationId: preview.confirmationId,
        ...audit,
      });

      expect(moved).toMatchObject({
        path: "renamed.md",
        updatedLinkFiles: 1,
        updatedLinkOccurrences: 2,
        updatedLinks: [
          {
            path: "index.md",
            revision: expect.any(String),
          },
        ],
      });
      expect(await Bun.file(join(vaultRoot, "renamed.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toContain(
        "[Target](renamed.md) and [[renamed|Target]]",
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toContain(
        "updated_at: 2026-08-28T01:02:03.000Z",
      );
    });
  });

  test("previews and commits multiple moves as one confirmed operation", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await mkdir(join(vaultRoot, "archive"));
      await writeFile(join(vaultRoot, "a.md"), "[B](b.md)\n");
      await writeFile(join(vaultRoot, "b.md"), "[A](a.md)\n");
      await writeFile(join(vaultRoot, "index.md"), "[A](a.md) [B](b.md)\n");
      const moves = [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ];

      const preview = await coordinator.previewMoveEntries({ moves, ...audit });

      expect(preview).toMatchObject({
        moves,
        totalOccurrences: 2,
        files: [
          {
            path: "index.md",
            movedPath: "index.md",
            rewrites: [
              {
                kind: "markdown",
                oldTarget: "a.md",
                newTarget: "archive/a.md",
                occurrences: 1,
              },
              {
                kind: "markdown",
                oldTarget: "b.md",
                newTarget: "archive/b.md",
                occurrences: 1,
              },
            ],
          },
        ],
      });

      const moved = await coordinator.moveEntries({
        operationId: "batch-move",
        moves,
        confirmationId: preview.confirmationId,
        ...audit,
      });

      expect(moved).toMatchObject({
        operationId: "batch-move",
        kind: "batch_move",
        movedEntries: moves,
        updatedLinkOccurrences: 2,
      });
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).text()).toBe(
        "[B](b.md)\n",
      );
      expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
        "[A](a.md)\n",
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toContain(
        "[A](archive/a.md) [B](archive/b.md)",
      );
      expect(ledger.getOperation("batch-move")?.state).toBe("completed");
    });
  });

  test("commits all original contents in a 100-file batch", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "archive"));
      const moves = Array.from({ length: 100 }, (_, index) => ({
        sourcePath: `note-${index}.md`,
        destinationPath: `archive/note-${index}.md`,
      }));
      await Promise.all(
        moves.map((move) =>
          writeFile(join(vaultRoot, move.sourcePath), `${move.sourcePath}\n`),
        ),
      );
      const preview = await coordinator.previewMoveEntries({
        moves,
        ...audit,
      });

      await coordinator.moveEntries({
        operationId: "one-hundred-file-batch",
        moves,
        confirmationId: preview.confirmationId,
        ...audit,
      });

      expect(await readdir(vaultRoot)).toEqual(["archive"]);
      expect(
        await Promise.all(
          moves.map((move) =>
            Bun.file(join(vaultRoot, move.destinationPath)).text(),
          ),
        ),
      ).toEqual(moves.map((move) => `${move.sourcePath}\n`));
    });
    // About 7 s alone; 15 s expired while other worktrees' E2E runs loaded the host. The test checks the
    // committed contents, not latency.
  }, 60_000);

  test("rejects every batch move when a newly added reference changes its previewed diff", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await mkdir(join(vaultRoot, "archive"));
      await writeFile(join(vaultRoot, "a.md"), "a\n");
      await writeFile(join(vaultRoot, "b.md"), "b\n");
      await writeFile(join(vaultRoot, "index.md"), "unchanged\n");
      const moves = [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ];
      const preview = await coordinator.previewMoveEntries({ moves, ...audit });
      await writeFile(join(vaultRoot, "index.md"), "new reference [a](a.md)\n");

      await expect(
        coordinator.moveEntries({
          operationId: "stale-batch-move",
          moves,
          confirmationId: preview.confirmationId,
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "confirmation_stale" });

      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).exists()).toBe(
        false,
      );
      expect(ledger.getOperation("stale-batch-move")).toBeUndefined();
    });
  });

  test("confirms moves after unrelated edits and additions without rewriting those files", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "target.txt"), "target\n");
      await writeFile(join(vaultRoot, "unrelated.md"), "no links\n");
      const moves = [
        { sourcePath: "target.txt", destinationPath: "moved.txt" },
      ];
      const preview = await coordinator.previewMoveEntries({ moves, ...audit });
      await writeFile(join(vaultRoot, "unrelated.md"), "independent edit\n");
      await writeFile(join(vaultRoot, "new.txt"), "independent addition\n");
      await coordinator.moveEntries({
        operationId: "unrelated-edits-move",
        moves,
        confirmationId: preview.confirmationId,
        ...audit,
      });
      expect(await readFile(join(vaultRoot, "moved.txt"), "utf8")).toBe(
        "target\n",
      );
      expect(await readFile(join(vaultRoot, "unrelated.md"), "utf8")).toBe(
        "independent edit\n",
      );
      expect(await readFile(join(vaultRoot, "new.txt"), "utf8")).toBe(
        "independent addition\n",
      );
    });
  });

  test("uses the existing timestamp estimate when first editing an imported Markdown file", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      for (const [filename, original] of [
        ["imported.md", "before\n"],
        ["repaired.md", "---\ntitle: [broken\n---\nbefore\n"],
      ] as const) {
        const path = join(vaultRoot, filename);
        await writeFile(path, original);
        const oldTime = new Date("2020-01-01T00:00:00.000Z");
        await utimes(path, oldTime, oldTime);
        const request = {
          path: filename,
          baseRevision: revision(original),
          ...audit,
        };
        const estimate = {
          field: "created_at",
          value: oldTime.toISOString(),
          source: "filesystem_mtime",
        };
        const operationId = `first-edit-${filename}`;
        const saved = await coordinator.saveText({
          ...request,
          operationId,
          content: "after\n",
        });
        expect(saved.content).toContain(`created_at: ${estimate.value}`);
        expect(saved.content).toContain(`updated_at: ${now.toISOString()}`);
        expect(
          ledger.getOperation(operationId)?.payload.timestampEstimates,
        ).toEqual([estimate]);
      }
    });
  });

  test("undoes every child of a batch move and restores exact link bytes", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await mkdir(join(vaultRoot, "archive"));
      const index = "[A](a.md) [B](b.md)\r\n";
      const a = "[X](x.md)\n";
      await writeFile(join(vaultRoot, "a.md"), a);
      await writeFile(join(vaultRoot, "b.md"), "b\n");
      await writeFile(join(vaultRoot, "x.md"), "x\n");
      await writeFile(join(vaultRoot, "index.md"), index);
      const moves = [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ];
      const preview = await coordinator.previewMoveEntries({ moves, ...audit });
      await coordinator.moveEntries({
        operationId: "batch-before-undo",
        moves,
        confirmationId: preview.confirmationId,
        ...audit,
      });
      expect(
        ledger.getOperation("batch-before-undo:move:1")?.payload
          .timestampEstimates,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "index.md",
            field: "created_at",
            source: expect.any(String),
            value: expect.any(String),
          }),
        ]),
      );

      const undone = await coordinator.undoOperation({
        operationId: "undo-batch",
        targetOperationId: "batch-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        operationId: "undo-batch",
        kind: "undo",
        undoneOperationId: "batch-before-undo",
        updatedLinks: expect.arrayContaining([
          { path: "a.md", revision: revision(a) },
          { path: "index.md", revision: revision(index) },
        ]),
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe(a);
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      expect(
        new Uint8Array(
          await Bun.file(join(vaultRoot, "index.md")).arrayBuffer(),
        ),
      ).toEqual(new TextEncoder().encode(index));
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).exists()).toBe(
        false,
      );
      expect(ledger.getOperation("undo-batch")?.state).toBe("completed");
    });
  });

  test("restores the moved state when a batch undo aborts after a completed child", async () => {
    let abortUndo = true;
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "archive"));
        await writeFile(join(vaultRoot, "a.md"), "a\n");
        await writeFile(join(vaultRoot, "b.md"), "b\n");
        await writeFile(join(vaultRoot, "index.md"), "[A](a.md) [B](b.md)\r\n");
        const moves = [
          { sourcePath: "a.md", destinationPath: "archive/a.md" },
          { sourcePath: "b.md", destinationPath: "archive/b.md" },
        ];
        const preview = await coordinator.previewMoveEntries({
          moves,
          ...audit,
        });
        await coordinator.moveEntries({
          operationId: "batch-before-aborted-undo",
          moves,
          confirmationId: preview.confirmationId,
          ...audit,
        });
        const movedSnapshot = await snapshotVault(vaultRoot);

        await expect(
          coordinator.undoOperation({
            operationId: "aborted-batch-undo",
            targetOperationId: "batch-before-aborted-undo",
            ...audit,
          }),
        ).rejects.toThrow("injected_batch_undo_abort");

        expect(await Bun.file(join(vaultRoot, "a.md")).exists()).toBe(false);
        expect(await Bun.file(join(vaultRoot, "b.md")).exists()).toBe(false);
        expect(await Bun.file(join(vaultRoot, "archive", "a.md")).text()).toBe(
          "a\n",
        );
        expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
          "b\n",
        );
        expect(ledger.getOperation("aborted-batch-undo")?.state).toBe(
          "rolled_back",
        );
        expect(
          ledger.getOperation("aborted-batch-undo:rollback:1")?.state,
        ).toBe("completed");
        expect(await snapshotVault(vaultRoot)).toEqual(movedSnapshot);

        await expect(
          coordinator.undoOperation({
            operationId: "retry-aborted-batch-undo",
            targetOperationId: "batch-before-aborted-undo",
            ...audit,
          }),
        ).resolves.toMatchObject({
          undoneOperationId: "batch-before-aborted-undo",
        });
        expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
        expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      },
      {
        batchUndoChildCompletedBarrier: async () => {
          if (!abortUndo) return;
          abortUndo = false;
          throw new Error("injected_batch_undo_abort");
        },
      },
    );
  });

  test("keeps an externally edited child visible when batch Undo compensation conflicts", async () => {
    let vaultPath = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        vaultPath = vaultRoot;
        await mkdir(join(vaultRoot, "archive"));
        await writeFile(join(vaultRoot, "a.md"), "a\n");
        await writeFile(join(vaultRoot, "b.md"), "b\n");
        const moves = [
          { sourcePath: "a.md", destinationPath: "archive/a.md" },
          { sourcePath: "b.md", destinationPath: "archive/b.md" },
        ];
        const preview = await coordinator.previewMoveEntries({
          moves,
          ...audit,
        });
        await coordinator.moveEntries({
          operationId: "batch-before-conflicted-undo",
          moves,
          confirmationId: preview.confirmationId,
          ...audit,
        });
        const request = {
          operationId: "conflicted-batch-undo",
          targetOperationId: "batch-before-conflicted-undo",
          ...audit,
        };

        await expect(coordinator.undoOperation(request)).rejects.toMatchObject({
          code: "batch_undo_partial",
        });

        expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe(
          "external\n",
        );
        expect(
          await Bun.file(join(vaultRoot, "archive", "b.md")).exists(),
        ).toBe(false);
        expect(ledger.getOperation(request.operationId)?.state).toBe(
          "conflict",
        );
        await expect(coordinator.undoOperation(request)).rejects.toMatchObject({
          code: "batch_undo_partial",
        });
      },
      {
        batchUndoChildCompletedBarrier: async () => {
          await writeFile(join(vaultPath, "b.md"), "external\n");
          throw new Error("injected_batch_undo_abort");
        },
      },
    );
  });

  test("undoes a batch when a later child rewrote a file in an earlier directory", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "adir"));
      await mkdir(join(vaultRoot, "archive"));
      const original = "[X](../x.md)\n";
      await writeFile(join(vaultRoot, "adir", "note.md"), original);
      await writeFile(join(vaultRoot, "x.md"), "x\n");
      await writeFile(join(vaultRoot, "b.md"), "b\n");
      const moves = [
        { sourcePath: "adir", destinationPath: "archive/adir" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ];
      const preview = await coordinator.previewMoveEntries({ moves, ...audit });
      const moved = await coordinator.moveEntries({
        operationId: "batch-with-earlier-directory-link",
        moves,
        confirmationId: preview.confirmationId,
        ...audit,
      });

      expect(moved.updatedLinkOccurrences).toBe(1);
      await expect(
        coordinator.undoOperation({
          operationId: "undo-batch-with-earlier-directory-link",
          targetOperationId: moved.operationId,
          ...audit,
        }),
      ).resolves.toMatchObject({ kind: "undo" });
      expect(await Bun.file(join(vaultRoot, "adir", "note.md")).text()).toBe(
        original,
      );
      expect(await Bun.file(join(vaultRoot, "archive", "adir")).exists()).toBe(
        false,
      );
    });
  });

  test("undoes a single-directory batch after rewriting a file inside it", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "zdir"));
      await mkdir(join(vaultRoot, "archive"));
      const original = "[X](../x.md)\n";
      await writeFile(join(vaultRoot, "zdir", "note.md"), original);
      await writeFile(join(vaultRoot, "x.md"), "x\n");
      const moves = [{ sourcePath: "zdir", destinationPath: "archive/zdir" }];
      const preview = await coordinator.previewMoveEntries({ moves, ...audit });
      const moved = await coordinator.moveEntries({
        operationId: "single-directory-batch",
        moves,
        confirmationId: preview.confirmationId,
        ...audit,
      });

      await expect(
        coordinator.undoOperation({
          operationId: "undo-single-directory-batch",
          targetOperationId: moved.operationId,
          ...audit,
        }),
      ).resolves.toMatchObject({ kind: "undo" });
      expect(await Bun.file(join(vaultRoot, "zdir", "note.md")).text()).toBe(
        original,
      );
    });
  });

  test("rejects direct Undo of a child owned by a completed batch", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await mkdir(join(vaultRoot, "archive"));
      await writeFile(join(vaultRoot, "a.md"), "a\n");
      await writeFile(join(vaultRoot, "b.md"), "b\n");
      const moves = [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ];
      const preview = await coordinator.previewMoveEntries({ moves, ...audit });
      await coordinator.moveEntries({
        operationId: "batch-with-owned-children",
        moves,
        confirmationId: preview.confirmationId,
        ...audit,
      });

      await expect(
        coordinator.undoOperation({
          operationId: "forbidden-child-undo",
          targetOperationId: "batch-with-owned-children:move:0",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_not_undoable" });

      expect(await Bun.file(join(vaultRoot, "a.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).text()).toBe(
        "a\n",
      );
      expect(ledger.getOperation("forbidden-child-undo")).toBeUndefined();
      expect(ledger.getOperation("batch-with-owned-children")?.state).toBe(
        "completed",
      );
    });
  });

  test("does not bless an external edit after the last batch child completed", async () => {
    let changedPath = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "archive"));
        await writeFile(join(vaultRoot, "a.md"), "a\n");
        await writeFile(join(vaultRoot, "b.md"), "b\n");
        changedPath = join(vaultRoot, "archive", "a.md");
        const moves = [
          { sourcePath: "a.md", destinationPath: "archive/a.md" },
          { sourcePath: "b.md", destinationPath: "archive/b.md" },
        ];
        const preview = await coordinator.previewMoveEntries({
          moves,
          ...audit,
        });
        await coordinator.moveEntries({
          operationId: "batch-edited-after-children",
          moves,
          confirmationId: preview.confirmationId,
          ...audit,
        });

        await expect(
          coordinator.undoOperation({
            operationId: "undo-edited-after-children",
            targetOperationId: "batch-edited-after-children",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });

        expect(await Bun.file(changedPath).text()).toBe("external\n");
        expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
          "b\n",
        );
        expect(await Bun.file(join(vaultRoot, "a.md")).exists()).toBe(false);
        expect(await Bun.file(join(vaultRoot, "b.md")).exists()).toBe(false);
        expect(
          ledger.getOperation("undo-edited-after-children"),
        ).toBeUndefined();
      },
      {
        batchMoveChildrenCompletedBarrier: async () => {
          await writeFile(changedPath, "external\n");
        },
      },
    );
  });

  test("rolls back completed children when a later batch move fails", async () => {
    let staged = 0;
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "archive"));
        await writeFile(join(vaultRoot, "a.md"), "a\n");
        await writeFile(join(vaultRoot, "b.md"), "b\n");
        const moves = [
          { sourcePath: "a.md", destinationPath: "archive/a.md" },
          { sourcePath: "b.md", destinationPath: "archive/b.md" },
        ];
        const preview = await coordinator.previewMoveEntries({
          moves,
          ...audit,
        });

        await expect(
          coordinator.moveEntries({
            operationId: "failed-batch-move",
            moves,
            confirmationId: preview.confirmationId,
            ...audit,
          }),
        ).rejects.toThrow("second move failed");

        expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
        expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
        expect(
          await Bun.file(join(vaultRoot, "archive", "a.md")).exists(),
        ).toBe(false);
        expect(
          await Bun.file(join(vaultRoot, "archive", "b.md")).exists(),
        ).toBe(false);
        expect(ledger.getOperation("failed-batch-move")?.state).toBe(
          "rolled_back",
        );
      },
      {
        moveLinksStagedBarrier: async () => {
          staged += 1;
          if (staged === 2) throw new Error("second move failed");
        },
      },
    );
  });

  test("consumes a move confirmation and rejects the whole move when a referenced file changed", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "target.md"), "target\n");
      await writeFile(join(vaultRoot, "index.md"), "[Target](target.md)\n");
      const preview = await coordinator.previewMove({
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        ...audit,
      });
      await writeFile(join(vaultRoot, "index.md"), "externally changed\n");

      const request = {
        operationId: "stale-link-move",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        confirmationId: preview.confirmationId,
        ...audit,
      };
      await expect(coordinator.moveEntry(request)).rejects.toMatchObject({
        code: "confirmation_stale",
      });
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(
        "target\n",
      );
      expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(
        "externally changed\n",
      );

      await expect(
        coordinator.moveEntry({
          ...request,
          operationId: "reused-confirmation",
        }),
      ).rejects.toMatchObject({ code: "confirmation_invalid" });
    });
  });

  test("waits for concurrent link staging before cleaning up a failed move", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        const originals = new Map([
          ["target.md", "target\n"],
          ["a.md", "[First](target.md)\n"],
          ["b.md", "[Second](target.md)\n"],
        ]);
        await Promise.all(
          [...originals].map(([path, content]) =>
            writeFile(join(vaultRoot, path), content),
          ),
        );
        const move = {
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          ...audit,
        };
        const preview = await coordinator.previewMove(move);
        const secondStarted = Promise.withResolvers<void>();
        const firstFailed = Promise.withResolvers<void>();
        const releaseSecond = Promise.withResolvers<void>();
        const originalCapture = RevisionStore.prototype.captureBytes;
        const capture = spyOn(
          RevisionStore.prototype,
          "captureBytes",
        ).mockImplementation(async function (
          this: RevisionStore,
          bytes: Uint8Array,
        ) {
          const content = new TextDecoder().decode(bytes);
          if (content === originals.get("a.md")) {
            firstFailed.resolve();
            throw new Error("history unavailable");
          }
          if (content === originals.get("b.md")) {
            secondStarted.resolve();
            await releaseSecond.promise;
          }
          return originalCapture.call(this, bytes);
        });
        let settled = false;
        const moving = coordinator.moveEntry({
          ...move,
          operationId: "staging-failure",
          confirmationId: preview.confirmationId,
        });
        const outcome = moving.then(
          () => {
            settled = true;
            return undefined;
          },
          (error) => {
            settled = true;
            return error;
          },
        );
        try {
          expect(
            await Promise.race([
              secondStarted.promise.then(() => true),
              outcome.then(() => false),
            ]),
          ).toBe(true);
          await firstFailed.promise;
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(settled).toBe(false);
          releaseSecond.resolve();
          expect((await outcome)?.message).toBe("history unavailable");
          for (const [path, content] of originals) {
            expect(await readFile(join(vaultRoot, path), "utf8")).toBe(content);
          }
          expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
            false,
          );
          expect(ledger.getOperation("staging-failure")).toBeUndefined();
          expect(await readdir(join(stateRoot, "operation-data"))).toEqual([]);
        } finally {
          releaseSecond.resolve();
          await outcome;
          capture.mockRestore();
        }
      },
    );
  });

  test("rejects a confirmed move when a previously unlinked Markdown file changes during the final scan", async () => {
    let latePath = "";
    await withCoordinator(
      async ({ coordinator, vaultRoot, stateRoot }) => {
        await writeFile(join(vaultRoot, "target.md"), "target\n");
        await writeFile(join(vaultRoot, "index.md"), "[Target](target.md)\n");
        latePath = join(vaultRoot, "late.md");
        await writeFile(latePath, "no link yet\n");
        const preview = await coordinator.previewMove({
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          ...audit,
        });

        await expect(
          coordinator.moveEntry({
            operationId: "move-with-late-link",
            sourcePath: "target.md",
            destinationPath: "renamed.md",
            confirmationId: preview.confirmationId,
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "confirmation_stale" });
        expect(await Bun.file(join(vaultRoot, "target.md")).exists()).toBe(
          true,
        );
        expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
          false,
        );
        expect(await Bun.file(latePath).text()).toBe("[[target]]\n");
        const operationDataPath = join(
          stateRoot,
          "operation-data",
          createHash("sha256")
            .update("move-with-late-link")
            .digest("hex")
            .slice(0, 24),
        );
        await expect(lstat(operationDataPath)).rejects.toMatchObject({
          code: "ENOENT",
        });
      },
      {
        moveLinksStagedBarrier: async () => {
          await writeFile(latePath, "[[target]]\n");
        },
      },
    );
  });

  test("marks the batch conflicted when the failing child cannot roll back", async () => {
    let changedPath = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "archive"));
        await writeFile(join(vaultRoot, "a.md"), "a\n");
        await writeFile(join(vaultRoot, "b.md"), "b\n");
        await writeFile(join(vaultRoot, "i1.md"), "[B](b.md)\n");
        await writeFile(join(vaultRoot, "i2.md"), "[B](b.md)\n");
        changedPath = join(vaultRoot, "i1.md");
        const moves = [
          { sourcePath: "a.md", destinationPath: "archive/a.md" },
          { sourcePath: "b.md", destinationPath: "archive/b.md" },
        ];
        const preview = await coordinator.previewMoveEntries({
          moves,
          ...audit,
        });

        await expect(
          coordinator.moveEntries({
            operationId: "partially-rolled-back-batch",
            moves,
            confirmationId: preview.confirmationId,
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "batch_move_partial" });

        expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
        expect(await Bun.file(join(vaultRoot, "b.md")).exists()).toBe(false);
        expect(
          await Bun.file(join(vaultRoot, "archive", "a.md")).exists(),
        ).toBe(false);
        expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
          "b\n",
        );
        expect(await Bun.file(changedPath).text()).toBe("external\n");
        expect(ledger.getOperation("partially-rolled-back-batch")?.state).toBe(
          "conflict",
        );
        expect(
          ledger.getOperation("partially-rolled-back-batch:move:1")?.state,
        ).toBe("conflict");
        await expect(
          coordinator.moveEntries({
            operationId: "partially-rolled-back-batch",
            moves,
            confirmationId: preview.confirmationId,
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "batch_move_partial" });
      },
      {
        moveLinkWriteBarrier: async (index) => {
          if (index === 1) await writeFile(changedPath, "external\n");
        },
      },
    );
  });

  test("rolls back when a previously unlinked Markdown file changes at commit", async () => {
    let latePath = "";
    await withCoordinator(
      async ({ coordinator, vaultRoot, ledger }) => {
        await writeFile(join(vaultRoot, "target.md"), "target\n");
        await writeFile(join(vaultRoot, "index.md"), "[Target](target.md)\n");
        latePath = join(vaultRoot, "late.md");
        await writeFile(latePath, "no link yet\n");
        const preview = await coordinator.previewMove({
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          ...audit,
        });

        await expect(
          coordinator.moveEntry({
            operationId: "move-with-commit-link",
            sourcePath: "target.md",
            destinationPath: "renamed.md",
            confirmationId: preview.confirmationId,
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "confirmation_stale" });
        expect(await Bun.file(join(vaultRoot, "target.md")).exists()).toBe(
          true,
        );
        expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
          false,
        );
        expect(await Bun.file(latePath).text()).toBe("[[target]]\n");
        expect(ledger.getOperation("move-with-commit-link")?.state).toBe(
          "rolled_back",
        );
      },
      {
        moveSourceCommitBarrier: async () => {
          await writeFile(latePath, "[[target]]\n");
        },
      },
    );
  });

  test("rolls back links already written when a later confirmed link changed", async () => {
    let changedPath = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        const first = "[Target](target.md)\n";
        const second = "[Target](target.md)\n";
        await writeFile(join(vaultRoot, "target.md"), "target\n");
        await writeFile(join(vaultRoot, "a.md"), first);
        await writeFile(join(vaultRoot, "b.md"), second);
        changedPath = join(vaultRoot, "b.md");
        const preview = await coordinator.previewMove({
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          ...audit,
        });

        await expect(
          coordinator.moveEntry({
            operationId: "partially-written-link-move",
            sourcePath: "target.md",
            destinationPath: "renamed.md",
            confirmationId: preview.confirmationId,
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "confirmation_stale" });

        expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(
          "target\n",
        );
        expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
          false,
        );
        expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe(first);
        expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe(
          "external change\n",
        );
        expect(ledger.getOperation("partially-written-link-move")?.state).toBe(
          "rolled_back",
        );
      },
      {
        moveLinkWriteBarrier: async (index) => {
          if (index === 1) await writeFile(changedPath, "external change\n");
        },
      },
    );
  });

  test("rolls back a link whose atomic replacement committed before reporting an I/O error", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        const originalLink = "[Target](target.md)\n";
        await writeFile(join(vaultRoot, "target.md"), "target\n");
        await writeFile(join(vaultRoot, "index.md"), originalLink);
        const preview = await coordinator.previewMove({
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          ...audit,
        });

        await expect(
          coordinator.moveEntry({
            operationId: "committed-link-write-error",
            sourcePath: "target.md",
            destinationPath: "renamed.md",
            confirmationId: preview.confirmationId,
            ...audit,
          }),
        ).rejects.toBeInstanceOf(AtomicWriteCommittedError);

        expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(
          "target\n",
        );
        expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
          false,
        );
        expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(
          originalLink,
        );
        expect(ledger.getOperation("committed-link-write-error")?.state).toBe(
          "rolled_back",
        );
      },
      {
        linkDestinationReplacedBarrier: async (kind, index, recovery) => {
          if (kind === "move" && index === 0 && !recovery) {
            throw new Error("directory sync failed");
          }
        },
      },
    );
  });

  test("expires a move confirmation at five minutes and consumes it", async () => {
    let clock = new Date(now);
    await withCoordinator(
      async ({ coordinator, vaultRoot }) => {
        await writeFile(join(vaultRoot, "target.md"), "target\n");
        await writeFile(join(vaultRoot, "index.md"), "[Target](target.md)\n");
        const preview = await coordinator.previewMove({
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          ...audit,
        });
        clock = new Date(now.getTime() + 5 * 60 * 1_000);
        const request = {
          operationId: "expired-link-move",
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          confirmationId: preview.confirmationId,
          ...audit,
        };

        await expect(coordinator.moveEntry(request)).rejects.toMatchObject({
          code: "confirmation_expired",
        });
        await expect(
          coordinator.moveEntry({
            ...request,
            operationId: "reused-expired-confirmation",
          }),
        ).rejects.toMatchObject({ code: "confirmation_invalid" });
        expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(
          "target\n",
        );
        expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
          false,
        );
      },
      { now: () => new Date(clock) },
    );
  });

  test("prunes unused expired move confirmations before issuing the next preview", async () => {
    let clock = new Date(now);
    await withCoordinator(
      async ({ coordinator, vaultRoot }) => {
        await writeFile(join(vaultRoot, "target.md"), "target\n");
        await writeFile(join(vaultRoot, "index.md"), "[Target](target.md)\n");
        const expired = await coordinator.previewMove({
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          ...audit,
        });
        clock = new Date(now.getTime() + 5 * 60 * 1_000);

        await coordinator.previewMove({
          sourcePath: "target.md",
          destinationPath: "renamed-again.md",
          ...audit,
        });

        await expect(
          coordinator.moveEntry({
            operationId: "pruned-expired-confirmation",
            sourcePath: "target.md",
            destinationPath: "renamed.md",
            confirmationId: expired.confirmationId,
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "confirmation_invalid" });
      },
      { now: () => new Date(clock) },
    );
  });

  test("undoes a confirmed move and restores the exact pre-update link bytes", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, ledger }) => {
      const target = "target\n";
      const index = "[Target](target.md) and [[target|Target]]\n";
      await writeFile(join(vaultRoot, "target.md"), target);
      await writeFile(join(vaultRoot, "index.md"), index);
      const preview = await coordinator.previewMove({
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        ...audit,
      });
      await coordinator.moveEntry({
        operationId: "move-before-undo",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        confirmationId: preview.confirmationId,
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-confirmed-move",
        targetOperationId: "move-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        kind: "undo",
        path: "target.md",
        destinationPath: "target.md",
        originalPath: "renamed.md",
        undoneOperationId: "move-before-undo",
        updatedLinks: [{ path: "index.md", revision: revision(index) }],
      });
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(index);
      expect(ledger.latestRevision("index.md")?.revision).toBe(revision(index));

      await expect(
        coordinator.undoOperation({
          operationId: "undo-confirmed-move",
          targetOperationId: "move-before-undo",
          ...audit,
        }),
      ).resolves.toMatchObject({ replayed: true });
    });
  });

  test("undoes a created file by moving it to recoverable Trash", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await coordinator.createFile({
        operationId: "create-before-undo",
        path: "created.md",
        content: "created body\n",
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-created-file",
        targetOperationId: "create-before-undo",
        ...audit,
      });
      const replay = await coordinator.undoOperation({
        operationId: "undo-created-file",
        targetOperationId: "create-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        operationId: "undo-created-file",
        kind: "undo",
        path: "created.md",
        undoneOperationId: "create-before-undo",
        trashId: expect.any(String),
        replayed: false,
      });
      expect(replay).toMatchObject({
        operationId: "undo-created-file",
        undoneOperationId: "create-before-undo",
        replayed: true,
      });
      expect(await Bun.file(join(vaultRoot, "created.md")).exists()).toBe(
        false,
      );
      expect(await coordinator.listTrash()).toMatchObject({
        items: [
          {
            trashId: undone.trashId,
            originalPath: "created.md",
            revision: revision(
              "---\ncreated_at: 2026-08-28T01:02:03.000Z\nupdated_at: 2026-08-28T01:02:03.000Z\n---\ncreated body\n",
            ),
          },
        ],
      });
      expect(ledger.getOperation("undo-created-file")?.state).toBe("completed");
    });
  });

  test("keeps a copied inverse Trash owned by its parent Undo", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await coordinator.createFile({
          operationId: "create-before-copied-undo",
          path: "copied-undo.md",
          content: "created\n",
          ...audit,
        });

        await coordinator.undoOperation({
          operationId: "copied-create-undo",
          targetOperationId: "create-before-copied-undo",
          ...audit,
        });

        expect(ledger.getOperation("copied-create-undo:inverse")).toMatchObject(
          {
            state: "completed",
            payload: { batchParentOperationId: "copied-create-undo" },
          },
        );
        await expect(
          coordinator.undoOperation({
            operationId: "undo-copied-inverse-trash",
            targetOperationId: "copied-create-undo:inverse",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_not_undoable" });
        expect(await Bun.file(join(vaultRoot, "copied-undo.md")).exists()).toBe(
          false,
        );
      },
      { forceTrashCopyFallback: true },
    );
  });

  test("marks a parent Undo conflicted when its inverse conflicts", async () => {
    let target = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        target = join(vaultRoot, "changed-during-undo.md");
        await coordinator.createFile({
          operationId: "create-before-conflicted-undo",
          path: "changed-during-undo.md",
          content: "created\n",
          ...audit,
        });

        await expect(
          coordinator.undoOperation({
            operationId: "conflicted-create-undo",
            targetOperationId: "create-before-conflicted-undo",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });

        expect(ledger.getOperation("conflicted-create-undo")?.state).toBe(
          "conflict",
        );
        expect(
          ledger.getOperation("conflicted-create-undo:inverse")?.state,
        ).toBe("conflict");
        expect(await Bun.file(target).text()).toBe("external\n");
      },
      {
        trashCommitBarrier: async () => {
          await writeFile(target, "external\n");
        },
      },
    );
  });

  test("undoes an unchanged created directory without deleting it", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await coordinator.createDirectory({
        operationId: "create-directory-before-undo",
        path: "created-directory",
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-created-directory",
        targetOperationId: "create-directory-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        kind: "undo",
        path: "created-directory",
        undoneOperationId: "create-directory-before-undo",
        trashId: expect.any(String),
      });
      expect(
        await Bun.file(join(vaultRoot, "created-directory")).exists(),
      ).toBe(false);
      expect(await coordinator.listTrash()).toMatchObject({
        items: [
          {
            trashId: undone.trashId,
            originalPath: "created-directory",
            type: "directory",
          },
        ],
      });
    });
  });

  test("rejects Undo when a created directory gained content", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await coordinator.createDirectory({
        operationId: "create-directory-before-change",
        path: "changed-directory",
        ...audit,
      });
      await writeFile(
        join(vaultRoot, "changed-directory", "external.txt"),
        "external\n",
      );

      await expect(
        coordinator.undoOperation({
          operationId: "undo-changed-directory",
          targetOperationId: "create-directory-before-change",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
      expect(
        await Bun.file(
          join(vaultRoot, "changed-directory", "external.txt"),
        ).text(),
      ).toBe("external\n");
      expect((await coordinator.listTrash()).items).toEqual([]);
    });
  });

  test("does not claim content added while creating a directory", async () => {
    let destination = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        destination = join(vaultRoot, "created-during-race");

        await expect(
          coordinator.createDirectory({
            operationId: "create-directory-race",
            path: "created-during-race",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });
        expect(await Bun.file(join(destination, "external.txt")).text()).toBe(
          "external\n",
        );
        expect(ledger.getOperation("create-directory-race")?.state).toBe(
          "conflict",
        );
      },
      {
        createDirectoryCommitBarrier: async () => {
          await writeFile(join(destination, "external.txt"), "external\n");
        },
      },
    );
  });

  test("undoes a duplicated file while preserving its source", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "source.txt"), "source\n");
      await coordinator.duplicateEntry({
        operationId: "duplicate-before-undo",
        sourcePath: "source.txt",
        destinationPath: "copy.txt",
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-duplicated-file",
        targetOperationId: "duplicate-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        kind: "undo",
        path: "copy.txt",
        undoneOperationId: "duplicate-before-undo",
        trashId: expect.any(String),
      });
      expect(await Bun.file(join(vaultRoot, "source.txt")).text()).toBe(
        "source\n",
      );
      expect(await Bun.file(join(vaultRoot, "copy.txt")).exists()).toBe(false);
      expect(await coordinator.listTrash()).toMatchObject({
        items: [
          {
            trashId: undone.trashId,
            originalPath: "copy.txt",
            revision: revision("source\n"),
          },
        ],
      });
    });
  });

  test("rejects Undo when a duplicated directory changed", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "source-directory"));
      await writeFile(
        join(vaultRoot, "source-directory", "source.txt"),
        "source\n",
      );
      await coordinator.duplicateEntry({
        operationId: "duplicate-directory-before-change",
        sourcePath: "source-directory",
        destinationPath: "copied-directory",
        ...audit,
      });
      await writeFile(
        join(vaultRoot, "copied-directory", "external.txt"),
        "external\n",
      );

      await expect(
        coordinator.undoOperation({
          operationId: "undo-changed-duplicate-directory",
          targetOperationId: "duplicate-directory-before-change",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
      expect(
        await Bun.file(
          join(vaultRoot, "copied-directory", "external.txt"),
        ).text(),
      ).toBe("external\n");
      expect((await coordinator.listTrash()).items).toEqual([]);
    });
  });

  test("undoes a newly uploaded file by moving it to Trash", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      const bytes = new Uint8Array([0, 1, 2, 255]);
      const uploaded = await coordinator.uploadFile({
        operationId: "upload-before-undo",
        path: "uploaded.bin",
        content: bytes,
        deduplicate: false,
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-uploaded-file",
        targetOperationId: "upload-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        kind: "undo",
        path: uploaded.path,
        undoneOperationId: "upload-before-undo",
        trashId: expect.any(String),
      });
      expect(await Bun.file(join(vaultRoot, uploaded.path)).exists()).toBe(
        false,
      );
      expect(await coordinator.listTrash()).toMatchObject({
        items: [
          {
            trashId: undone.trashId,
            originalPath: uploaded.path,
            revision: revision(bytes),
          },
        ],
      });
    });
  });

  test("does not Undo an upload that reused an existing asset", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const bytes = new Uint8Array([0, 1, 2, 255]);
      await writeFile(join(vaultRoot, "existing.bin"), bytes);
      const reused = await coordinator.uploadFile({
        operationId: "reused-upload-before-undo",
        path: "different.bin",
        content: bytes,
        ...audit,
      });
      expect(reused).toMatchObject({
        path: "existing.bin",
        warnings: ["asset_reused"],
      });

      await expect(
        coordinator.undoOperation({
          operationId: "undo-reused-upload",
          targetOperationId: "reused-upload-before-undo",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_not_undoable" });
      expect(
        new Uint8Array(await readFile(join(vaultRoot, "existing.bin"))),
      ).toEqual(bytes);
      expect((await coordinator.listTrash()).items).toEqual([]);
      expect(ledger.getOperation("undo-reused-upload")).toBeUndefined();
    });
  });

  test("undoes a Trash operation by restoring its entry", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "trashed.txt"), "trashed\n");
      await coordinator.trashEntry({
        operationId: "trash-before-undo",
        path: "trashed.txt",
        baseRevision: revision("trashed\n"),
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-trash",
        targetOperationId: "trash-before-undo",
        ...audit,
      });
      const replay = await coordinator.undoOperation({
        operationId: "undo-trash",
        targetOperationId: "trash-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        operationId: "undo-trash",
        kind: "undo",
        path: "trashed.txt",
        destinationPath: "trashed.txt",
        undoneOperationId: "trash-before-undo",
        revision: revision("trashed\n"),
        replayed: false,
      });
      expect(replay).toMatchObject({
        operationId: "undo-trash",
        undoneOperationId: "trash-before-undo",
        replayed: true,
      });
      await expect(
        coordinator.undoOperation({
          operationId: "undo-internal-restore",
          targetOperationId: "undo-trash:inverse",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_not_undoable" });
      expect(await Bun.file(join(vaultRoot, "trashed.txt")).text()).toBe(
        "trashed\n",
      );
      expect((await coordinator.listTrash()).items).toEqual([]);
    });
  });

  test("keeps a copied inverse Restore owned by its parent Undo", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await writeFile(join(vaultRoot, "copied-restore.txt"), "restore\n");
        await coordinator.trashEntry({
          operationId: "trash-before-copied-restore",
          path: "copied-restore.txt",
          baseRevision: revision("restore\n"),
          ...audit,
        });

        await coordinator.undoOperation({
          operationId: "copied-trash-undo",
          targetOperationId: "trash-before-copied-restore",
          ...audit,
        });

        expect(ledger.getOperation("copied-trash-undo:inverse")).toMatchObject({
          state: "completed",
          payload: { batchParentOperationId: "copied-trash-undo" },
        });
        await expect(
          coordinator.undoOperation({
            operationId: "undo-copied-inverse-restore",
            targetOperationId: "copied-trash-undo:inverse",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_not_undoable" });
        expect(
          await Bun.file(join(vaultRoot, "copied-restore.txt")).text(),
        ).toBe("restore\n");
      },
      { forceRestoreCopyFallback: true },
    );
  });

  test("undoes a Trash Restore by moving the restored entry back to Trash", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await writeFile(join(vaultRoot, "restored.txt"), "restored\n");
      const trashed = await coordinator.trashEntry({
        operationId: "trash-before-restore-undo",
        path: "restored.txt",
        baseRevision: revision("restored\n"),
        ...audit,
      });
      const restored = await coordinator.restoreTrash({
        operationId: "restore-before-undo",
        trashId: trashed.trashId ?? "",
        baseRevision: trashed.revision ?? "",
        destinationPath: "restored.txt",
        ...audit,
      });

      const undone = await coordinator.undoOperation({
        operationId: "undo-restore",
        targetOperationId: "restore-before-undo",
        ...audit,
      });

      expect(undone).toMatchObject({
        kind: "undo",
        path: restored.destinationPath,
        undoneOperationId: "restore-before-undo",
        trashId: expect.any(String),
        revision: restored.revision,
      });
      expect(await Bun.file(join(vaultRoot, "restored.txt")).exists()).toBe(
        false,
      );
      expect(await coordinator.listTrash()).toMatchObject({
        items: [
          {
            trashId: undone.trashId,
            originalPath: "restored.txt",
            revision: revision("restored\n"),
          },
        ],
      });
    });
  });

  test("duplicates a directory tree and gives copied Markdown new timestamps", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const originalMarkdown =
        "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\nbody\n";
      await mkdir(join(vaultRoot, "source", "nested", "empty"), {
        recursive: true,
      });
      await writeFile(
        join(vaultRoot, "source", "nested", "note.md"),
        originalMarkdown,
      );
      await writeFile(
        join(vaultRoot, "source", "nested", "binary.bin"),
        new Uint8Array([0, 1, 255]),
      );

      const duplicated = await coordinator.duplicateEntry({
        operationId: "duplicate-directory",
        sourcePath: "source",
        destinationPath: "source copy",
        ...audit,
      });

      expect(duplicated).toMatchObject({
        kind: "duplicate",
        path: "source copy",
        replayed: false,
        warnings: [],
      });
      expect(
        await Bun.file(
          join(vaultRoot, "source copy", "nested", "note.md"),
        ).text(),
      ).toContain(`created_at: ${now.toISOString()}`);
      expect(
        await Bun.file(
          join(vaultRoot, "source copy", "nested", "note.md"),
        ).text(),
      ).toContain(`updated_at: ${now.toISOString()}`);
      expect(
        new Uint8Array(
          await readFile(
            join(vaultRoot, "source copy", "nested", "binary.bin"),
          ),
        ),
      ).toEqual(new Uint8Array([0, 1, 255]));
      expect(
        await readdir(join(vaultRoot, "source copy", "nested", "empty")),
      ).toEqual([]);
      expect(
        await Bun.file(join(vaultRoot, "source", "nested", "note.md")).text(),
      ).toBe(originalMarkdown);
      expect(ledger.getOperation("duplicate-directory")?.state).toBe(
        "completed",
      );

      await expect(
        coordinator.duplicateEntry({
          operationId: "duplicate-directory",
          sourcePath: "source",
          destinationPath: "source copy",
          ...audit,
        }),
      ).resolves.toMatchObject({ replayed: true });
    });
  });

  test("rejects moving or duplicating a directory into its own descendant", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await mkdir(join(vaultRoot, "source", "child"), { recursive: true });
      await writeFile(join(vaultRoot, "source", "note.md"), "keep\n");

      await expect(
        coordinator.moveEntry({
          operationId: "move-into-descendant",
          sourcePath: "source",
          destinationPath: "source/child/moved",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "invalid_vault_path" });
      await expect(
        coordinator.duplicateEntry({
          operationId: "duplicate-into-descendant",
          sourcePath: "source",
          destinationPath: "source/child/copied",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "invalid_vault_path" });
      expect(await Bun.file(join(vaultRoot, "source", "note.md")).text()).toBe(
        "keep\n",
      );
      expect(
        (await stat(join(vaultRoot, "source", "child"))).isDirectory(),
      ).toBe(true);
    });
  });

  for (const directory of [false, true]) {
    test(`rejects a confirmed ${directory ? "directory" : "file"} duplicate changed during the child read and compensates all copies`, async () => {
      let editedPath = "";
      await withCoordinator(
        async ({ coordinator, ledger, vaultRoot }) => {
          await writeFile(join(vaultRoot, "first.txt"), "first");
          const sourcePath = directory ? "source" : "source.txt";
          if (directory) await mkdir(join(vaultRoot, sourcePath));
          editedPath = join(
            vaultRoot,
            directory ? "source/note.md" : sourcePath,
          );
          await writeFile(editedPath, "previewed-original");
          const items = [
            { sourcePath: "first.txt", destinationPath: "first-copy.txt" },
            { sourcePath, destinationPath: "copy" },
          ];
          const preview = await coordinator.previewDuplicateEntries({
            items,
            ...audit,
          });
          await expect(
            coordinator.duplicateEntries({
              items,
              ...audit,
              confirmationId: preview.confirmationId,
              operationId: "confirmed-racing-copy",
            }),
          ).rejects.toMatchObject({ code: "confirmation_stale" });
          expect(await readFile(editedPath, "utf8")).toBe(
            "external-after-preview",
          );
          expect(
            await Bun.file(join(vaultRoot, "first-copy.txt")).exists(),
          ).toBe(false);
          await expect(stat(join(vaultRoot, "copy"))).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(ledger.getOperation("confirmed-racing-copy")?.state).toBe(
            "rolled_back",
          );
        },
        {
          duplicateFileReadBarrier: async () => {
            if (!directory && editedPath)
              await writeFile(editedPath, "external-after-preview");
          },
          duplicateCommitBarrier: async () => {
            if (directory && editedPath)
              await writeFile(editedPath, "external-after-preview");
          },
        },
      );
    });
  }

  test("recovers a confirmed copy crash immediately after the stale last child commits by compensating the batch", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        await writeFile(join(vaultRoot, "first.txt"), "first");
        await mkdir(join(vaultRoot, "source"));
        await writeFile(
          join(vaultRoot, "source/note.md"),
          "previewed-original",
        );
        const script = join(dirname(vaultRoot), "crash-copy.ts");
        await writeFile(
          script,
          `
        import { writeFile } from "node:fs/promises";
        import { ChangeCoordinator } from ${JSON.stringify(new URL("../src/change/change-coordinator.ts", import.meta.url).href)};
        import { Ledger } from ${JSON.stringify(new URL("../src/storage/ledger.ts", import.meta.url).href)};
        const ledger = Ledger.open(${JSON.stringify(join(stateRoot, "ledger.sqlite"))});
        const complete = ledger.complete.bind(ledger);
        ledger.complete = (...args) => {
          complete(...args);
          if (args[0] === "crash-confirmed:duplicate:1") process.exit(87);
        };
        const coordinator = new ChangeCoordinator({
          vaultRoot: ${JSON.stringify(vaultRoot)}, stateRoot: ${JSON.stringify(stateRoot)}, ledger,
          duplicateCommitBarrier: () => writeFile(${JSON.stringify(join(vaultRoot, "source/note.md"))}, "external-after-preview"),
        });
        const items = [
          { sourcePath: "first.txt", destinationPath: "first-copy.txt" },
          { sourcePath: "source", destinationPath: "copy" },
        ];
        const audit = { actor: "alice", client: "browser" };
        const preview = await coordinator.previewDuplicateEntries({ items, ...audit });
        await coordinator.duplicateEntries({ items, ...audit, operationId: "crash-confirmed", confirmationId: preview.confirmationId });
        process.exit(88);
      `,
        );
        const crashed = Bun.spawn([process.execPath, script], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const stderr = await new Response(crashed.stderr).text();
        expect(stderr).toBe("");
        expect(await crashed.exited).toBe(87);
        expect(ledger.getOperation("crash-confirmed:duplicate:1")?.state).toBe(
          "completed",
        );
        const report = await recoverPendingChanges(coordinator);
        expect(report.rolledBack).toContain("crash-confirmed");
        expect(report.finalized).not.toContain("crash-confirmed");
        expect(ledger.getOperation("crash-confirmed")?.state).toBe(
          "rolled_back",
        );
        expect(await readFile(join(vaultRoot, "source/note.md"), "utf8")).toBe(
          "external-after-preview",
        );
        expect(await Bun.file(join(vaultRoot, "first-copy.txt")).exists()).toBe(
          false,
        );
        await expect(stat(join(vaultRoot, "copy"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      },
    );
  });

  test("does not follow a file duplicate source replaced by an external symlink", async () => {
    const readReached = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        const outside = join(dirname(vaultRoot), "outside-duplicate.md");
        await writeFile(outside, "outside\n");
        await writeFile(join(vaultRoot, "source.md"), "source\n");
        const duplicating = coordinator.duplicateEntry({
          operationId: "duplicate-file-source-symlink",
          sourcePath: "source.md",
          destinationPath: "copy.md",
          ...audit,
        });
        await Promise.race([
          readReached.promise,
          Bun.sleep(500).then(() => {
            throw new Error("duplicate file read barrier was not reached");
          }),
        ]);
        await rename(
          join(vaultRoot, "source.md"),
          join(vaultRoot, "source-preserved.md"),
        );
        await symlink(outside, join(vaultRoot, "source.md"));
        releaseRead.resolve();

        await expect(duplicating).rejects.toMatchObject({
          code: "symlink_unsupported",
        });
        expect(await Bun.file(outside).text()).toBe("outside\n");
        expect(
          await Bun.file(join(vaultRoot, "source-preserved.md")).text(),
        ).toBe("source\n");
        expect(await Bun.file(join(vaultRoot, "copy.md")).exists()).toBe(false);
        expect(
          ledger.getOperation("duplicate-file-source-symlink"),
        ).toBeUndefined();
      },
      {
        duplicateFileReadBarrier: async () => {
          readReached.resolve();
          await releaseRead.promise;
        },
      },
    );
  });

  test("does not replace a file created while a move is committing", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await writeFile(join(vaultRoot, "source.md"), "source\n");
        const moving = coordinator.moveEntry({
          operationId: "move-external-collision",
          sourcePath: "source.md",
          destinationPath: "destination.md",
          ...audit,
        });
        await commitReached.promise;
        await writeFile(join(vaultRoot, "destination.md"), "external\n");
        releaseCommit.resolve();

        await expect(moving).rejects.toMatchObject({
          code: "destination_exists",
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "source\n",
        );
        expect(await Bun.file(join(vaultRoot, "destination.md")).text()).toBe(
          "external\n",
        );
        expect(ledger.getOperation("move-external-collision")?.state).toBe(
          "conflict",
        );
      },
      {
        moveCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("restores a source replaced after its final move identity check", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await writeFile(join(vaultRoot, "source.md"), "original\n");
        const moving = coordinator.moveEntry({
          operationId: "move-source-final-race",
          sourcePath: "source.md",
          destinationPath: "destination.md",
          ...audit,
        });
        await Promise.race([
          commitReached.promise,
          Bun.sleep(500).then(() => {
            throw new Error("final move barrier was not reached");
          }),
        ]);
        await rename(
          join(vaultRoot, "source.md"),
          join(vaultRoot, "original-preserved.md"),
        );
        await writeFile(join(vaultRoot, "source.md"), "external\n");
        releaseCommit.resolve();

        await expect(moving).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "external\n",
        );
        expect(
          await Bun.file(join(vaultRoot, "original-preserved.md")).text(),
        ).toBe("original\n");
        expect(await Bun.file(join(vaultRoot, "destination.md")).exists()).toBe(
          false,
        );
        expect(ledger.getOperation("move-source-final-race")?.state).toBe(
          "conflict",
        );
      },
      {
        moveSourceCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("rolls back a directory changed after its final tree revision check", async () => {
    let childPath = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "source"));
        childPath = join(vaultRoot, "source", "data.txt");
        await writeFile(childPath, "confirmed\n");

        await expect(
          coordinator.moveEntry({
            operationId: "move-directory-final-race",
            sourcePath: "source",
            destinationPath: "destination",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });
        expect(await Bun.file(childPath).text()).toBe("external change\n");
        expect(await Bun.file(join(vaultRoot, "destination")).exists()).toBe(
          false,
        );
        expect(ledger.getOperation("move-directory-final-race")?.state).toBe(
          "conflict",
        );
      },
      {
        moveSourceCommitBarrier: async () => {
          await writeFile(childPath, "external change\n");
        },
      },
    );
  });

  test("restores a same-inode file updated while a move is committing", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await writeFile(join(vaultRoot, "source.md"), "original\n");
        const moving = coordinator.moveEntry({
          operationId: "move-source-content-race",
          sourcePath: "source.md",
          destinationPath: "destination.md",
          baseRevision: revision("original\n"),
          ...audit,
        });
        await commitReached.promise;
        await writeFile(join(vaultRoot, "source.md"), "external update\n");
        releaseCommit.resolve();

        await expect(moving).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "external update\n",
        );
        expect(await Bun.file(join(vaultRoot, "destination.md")).exists()).toBe(
          false,
        );
        expect(ledger.getOperation("move-source-content-race")?.state).toBe(
          "conflict",
        );
      },
      {
        moveCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("does not follow a move destination parent replaced by an external symlink", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, vaultRoot }) => {
        const outside = join(dirname(vaultRoot), "outside-move");
        await mkdir(join(vaultRoot, "target"));
        await mkdir(outside);
        await writeFile(join(vaultRoot, "source.md"), "source\n");
        const moving = coordinator.moveEntry({
          operationId: "move-parent-symlink-race",
          sourcePath: "source.md",
          destinationPath: "target/moved.md",
          ...audit,
        });
        await commitReached.promise;
        await rm(join(vaultRoot, "target"), { recursive: true });
        await symlink(outside, join(vaultRoot, "target"), "dir");
        releaseCommit.resolve();

        await expect(moving).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await readdir(outside)).toEqual([]);
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "source\n",
        );
      },
      {
        moveCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("restores a move when its destination parent is renamed during commit", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        const displacedRoot = join(dirname(vaultRoot), "displaced-move");
        await mkdir(join(vaultRoot, "target"));
        await mkdir(displacedRoot);
        await writeFile(join(vaultRoot, "source.md"), "source\n");
        const moving = coordinator.moveEntry({
          operationId: "move-parent-renamed-race",
          sourcePath: "source.md",
          destinationPath: "target/moved.md",
          ...audit,
        });
        await commitReached.promise;
        await rename(join(vaultRoot, "target"), join(displacedRoot, "target"));
        await mkdir(join(vaultRoot, "target"));
        releaseCommit.resolve();

        await expect(moving).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "source\n",
        );
        expect(await readdir(join(displacedRoot, "target"))).toEqual([]);
        expect(await readdir(join(vaultRoot, "target"))).toEqual([]);
        expect(ledger.getOperation("move-parent-renamed-race")?.state).toBe(
          "conflict",
        );
      },
      {
        moveAfterCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("does not replace a directory created while a duplicate is committing", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "source"));
        await writeFile(join(vaultRoot, "source", "note.md"), "copied\n");

        const duplicate = coordinator.duplicateEntry({
          operationId: "duplicate-directory-race",
          sourcePath: "source",
          destinationPath: "source copy",
          ...audit,
        });
        await commitReached.promise;
        await mkdir(join(vaultRoot, "source copy"));
        const externalDirectory = await stat(join(vaultRoot, "source copy"));
        releaseCommit.resolve();

        await expect(duplicate).rejects.toMatchObject({
          code: "destination_exists",
        });
        const preservedDirectory = await stat(join(vaultRoot, "source copy"));
        expect({
          dev: preservedDirectory.dev,
          ino: preservedDirectory.ino,
        }).toEqual({ dev: externalDirectory.dev, ino: externalDirectory.ino });
        expect(await readdir(join(vaultRoot, "source copy"))).toEqual([]);
        expect(ledger.getOperation("duplicate-directory-race")?.state).toBe(
          "conflict",
        );
      },
      {
        duplicateCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("preserves external files added after a duplicate claims its destination", async () => {
    const destinationOwned = Promise.withResolvers<void>();
    const releaseCopy = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await mkdir(join(vaultRoot, "source"));
        await writeFile(join(vaultRoot, "source", "note.md"), "copied\n");

        const duplicate = coordinator.duplicateEntry({
          operationId: "duplicate-directory-external-write",
          sourcePath: "source",
          destinationPath: "source copy",
          ...audit,
        });
        await destinationOwned.promise;
        await writeFile(
          join(vaultRoot, "source copy", "external.md"),
          "external\n",
        );
        releaseCopy.resolve();

        await expect(duplicate).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(
          await Bun.file(join(vaultRoot, "source copy", "external.md")).text(),
        ).toBe("external\n");
        expect(
          ledger.getOperation("duplicate-directory-external-write")?.state,
        ).toBe("conflict");
      },
      {
        duplicateDestinationOwnedBarrier: async () => {
          destinationOwned.resolve();
          await releaseCopy.promise;
        },
      },
    );
  });

  test("does not follow a duplicate destination replaced by an external symlink", async () => {
    const destinationOwned = Promise.withResolvers<void>();
    const releaseCopy = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, vaultRoot }) => {
        const outside = join(dirname(vaultRoot), "outside");
        await mkdir(join(vaultRoot, "source"));
        await mkdir(outside);
        await writeFile(join(vaultRoot, "source", "note.md"), "copied\n");

        const duplicate = coordinator.duplicateEntry({
          operationId: "duplicate-directory-symlink-race",
          sourcePath: "source",
          destinationPath: "source copy",
          ...audit,
        });
        await destinationOwned.promise;
        await rm(join(vaultRoot, "source copy"), { recursive: true });
        await symlink(outside, join(vaultRoot, "source copy"), "dir");
        releaseCopy.resolve();

        await expect(duplicate).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await readdir(outside)).toEqual([]);
        expect(
          (await lstat(join(vaultRoot, "source copy"))).isSymbolicLink(),
        ).toBe(true);
      },
      {
        duplicateDestinationOwnedBarrier: async () => {
          destinationOwned.resolve();
          await releaseCopy.promise;
        },
      },
    );
  });

  test.each([false, true])(
    "accepts a portable directory Trash snapshot and rejects added children, batch=%s",
    async (batch) => {
      await withCoordinator(async ({ coordinator, vaultRoot }) => {
        await mkdir(join(vaultRoot, "snapshot-folder/empty"), {
          recursive: true,
        });
        await writeFile(join(vaultRoot, "snapshot-folder/Z.html"), "z");
        await writeFile(join(vaultRoot, "snapshot-folder/é.html"), "accent");
        await writeFile(join(vaultRoot, "other.html"), "other");
        const baseRevision = `tree-v1:${revision(
          JSON.stringify([
            ["Z.html", "file", revision("z")],
            ["empty", "directory"],
            ["é.html", "file", revision("accent")],
          ]),
        )}`;
        const input = {
          ...audit,
          operationId: "portable-trash",
          path: "snapshot-folder",
          baseRevision,
        };
        const run = () =>
          batch
            ? coordinator.trashEntries({
                ...audit,
                operationId: input.operationId,
                items: [
                  { path: "other.html", baseRevision: revision("other") },
                  { path: input.path, baseRevision },
                ],
              })
            : coordinator.trashEntry(input);
        await writeFile(
          join(vaultRoot, "snapshot-folder/added.html"),
          "external",
        );
        await expect(run()).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await Bun.file(join(vaultRoot, "other.html")).text()).toBe(
          "other",
        );
        await rm(join(vaultRoot, "snapshot-folder/added.html"));
        const result = await run();
        expect(
          batch ? result.trashedEntries?.[1]?.revision : result.revision,
        ).toMatch(/^[a-f0-9]{64}$/);
        await coordinator.undoOperation({
          ...audit,
          operationId: "undo-portable-trash",
          targetOperationId: input.operationId,
        });
        expect(
          await Bun.file(join(vaultRoot, "snapshot-folder/é.html")).text(),
        ).toBe("accent");
        expect(
          (await stat(join(vaultRoot, "snapshot-folder/empty"))).isDirectory(),
        ).toBe(true);
      });
    },
  );

  test("trashes files and directories with no-replace moves", async () => {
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
            trashPhase: "move_pending",
            sourceIdentity: {
              dev: expect.any(Number),
              ino: expect.any(Number),
            },
          });
        }
      },
    );
  });

  test("trashes multiple entries as one replayable operation", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "first.md"), "first\n");
      await writeFile(join(vaultRoot, "second.md"), "second\n");
      const request = {
        operationId: "batch-trash-files",
        items: [
          { path: "first.md", baseRevision: revision("first\n") },
          { path: "second.md", baseRevision: revision("second\n") },
        ],
        ...audit,
      };

      const result = await coordinator.trashEntries(request);
      const replay = await coordinator.trashEntries(request);

      expect(result).toMatchObject({
        operationId: "batch-trash-files",
        kind: "batch_trash",
        path: "first.md",
        replayed: false,
        trashedEntries: [
          {
            originalPath: "first.md",
            revision: revision("first\n"),
            trashId: expect.any(String),
          },
          {
            originalPath: "second.md",
            revision: revision("second\n"),
            trashId: expect.any(String),
          },
        ],
      });
      expect(replay).toEqual({ ...result, replayed: true });
      expect(await Bun.file(join(vaultRoot, "first.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "second.md")).exists()).toBe(false);
      expect(ledger.getOperation("batch-trash-files")?.state).toBe("completed");
      expect(
        ledger
          .listOperations()
          .filter((operation) =>
            operation.operationId.startsWith("batch-trash-files:trash:"),
          )
          .map(({ state }) => state),
      ).toEqual(["completed", "completed"]);
    });
  });

  test("restores every entry when undoing one completed batch Trash operation", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "first.md"), "first\n");
      await writeFile(join(vaultRoot, "second.md"), "second\n");
      await coordinator.trashEntries({
        operationId: "batch-trash-to-undo",
        items: [
          { path: "first.md", baseRevision: revision("first\n") },
          { path: "second.md", baseRevision: revision("second\n") },
        ],
        ...audit,
      });

      const result = await coordinator.undoOperation({
        operationId: "undo-batch-trash",
        targetOperationId: "batch-trash-to-undo",
        ...audit,
      });

      expect(result).toMatchObject({
        operationId: "undo-batch-trash",
        kind: "undo",
        path: "first.md",
        undoneOperationId: "batch-trash-to-undo",
      });
      expect(await Bun.file(join(vaultRoot, "first.md")).text()).toBe(
        "first\n",
      );
      expect(await Bun.file(join(vaultRoot, "second.md")).text()).toBe(
        "second\n",
      );
      expect((await coordinator.listTrash()).items).toEqual([]);
      expect(ledger.getOperation("undo-batch-trash")?.state).toBe("completed");
    });
  });

  test("rejects batch Trash Undo before restoring any entry when one destination is occupied", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "first.md"), "first\n");
      await writeFile(join(vaultRoot, "second.md"), "second\n");
      await coordinator.trashEntries({
        operationId: "batch-trash-preflight",
        items: [{ path: "first.md" }, { path: "second.md" }],
        ...audit,
      });
      await writeFile(join(vaultRoot, "first.md"), "external\n");

      await expect(
        coordinator.undoOperation({
          operationId: "undo-batch-trash-preflight",
          targetOperationId: "batch-trash-preflight",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });

      expect(await Bun.file(join(vaultRoot, "first.md")).text()).toBe(
        "external\n",
      );
      expect(await Bun.file(join(vaultRoot, "second.md")).exists()).toBe(false);
      expect((await coordinator.listTrash()).items).toHaveLength(2);
      expect(ledger.getOperation("undo-batch-trash-preflight")).toBeUndefined();
    });
  });

  test("rejects batch Trash Undo before restoring any entry when one Trash revision changed", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, stateRoot, vaultRoot }) => {
        await writeFile(join(vaultRoot, "first.md"), "first\n");
        await writeFile(join(vaultRoot, "second.md"), "second\n");
        await coordinator.trashEntries({
          operationId: "batch-trash-revision-preflight",
          items: [{ path: "first.md" }, { path: "second.md" }],
          ...audit,
        });
        const second = (await coordinator.listTrash()).items.find(
          (item) => item.originalPath === "second.md",
        );
        if (!second) throw new Error("test_setup_failed");
        await writeFile(join(stateRoot, "trash", second.trashId), "changed\n");

        await expect(
          coordinator.undoOperation({
            operationId: "undo-batch-trash-revision-preflight",
            targetOperationId: "batch-trash-revision-preflight",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });

        expect(await Bun.file(join(vaultRoot, "first.md")).exists()).toBe(
          false,
        );
        expect(await Bun.file(join(vaultRoot, "second.md")).exists()).toBe(
          false,
        );
        expect((await coordinator.listTrash()).items).toHaveLength(2);
        expect(
          ledger.getOperation("undo-batch-trash-revision-preflight"),
        ).toBeUndefined();
      },
    );
  });

  test("rejects batch Trash Undo before restoring a child not owned by its target batch", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "standalone.md"), "standalone\n");
      await writeFile(join(vaultRoot, "foreign.md"), "foreign\n");
      const standalone = await coordinator.trashEntry({
        operationId: "standalone-trash-child",
        path: "standalone.md",
        ...audit,
      });
      await coordinator.trashEntries({
        operationId: "foreign-batch-trash",
        items: [{ path: "foreign.md" }],
        ...audit,
      });
      const foreignChildOperationId = "foreign-batch-trash:trash:0";
      const foreignChild = ledger.getOperation(foreignChildOperationId);
      if (!foreignChild?.result) throw new Error("test_setup_failed");
      const fakeBatchOperationId = "batch-trash-with-unowned-child";
      const fakeResult = {
        operationId: fakeBatchOperationId,
        kind: "batch_trash",
        path: "foreign.md",
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: fakeBatchOperationId,
        kind: "batch_trash",
        actor: audit.actor,
        client: audit.client,
        observedAt: new Date().toISOString(),
        payload: {
          result: fakeResult,
          batchTrash: {
            version: 1,
            phase: "trash_complete",
            items: [
              {
                path: "foreign.md",
                baseRevision: foreignChild.result.revision,
              },
              { path: "standalone.md", baseRevision: standalone.revision },
            ],
            childOperationIds: [
              foreignChildOperationId,
              "standalone-trash-child",
            ],
            restoreOperationIds: ["unused-foreign", "unused-standalone"],
          },
        },
      });
      ledger.complete(fakeBatchOperationId, fakeResult);

      await expect(
        coordinator.undoOperation({
          operationId: "undo-batch-trash-with-unowned-child",
          targetOperationId: fakeBatchOperationId,
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_not_undoable" });

      expect(await Bun.file(join(vaultRoot, "standalone.md")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "foreign.md")).exists()).toBe(
        false,
      );
      expect((await coordinator.listTrash()).items).toHaveLength(2);
      expect(
        ledger.getOperation("undo-batch-trash-with-unowned-child"),
      ).toBeUndefined();
    });
  });

  test("reports a partial batch Trash Undo when a preflighted Trash entry changes", async () => {
    let changedTrashPath = "";
    await withCoordinator(
      async ({ coordinator, ledger, stateRoot, vaultRoot }) => {
        await writeFile(join(vaultRoot, "first.md"), "first\n");
        await writeFile(join(vaultRoot, "second.md"), "second\n");
        await coordinator.trashEntries({
          operationId: "batch-trash-undo-race",
          items: [{ path: "first.md" }, { path: "second.md" }],
          ...audit,
        });
        const first = (await coordinator.listTrash()).items.find(
          (item) => item.originalPath === "first.md",
        );
        if (!first) throw new Error("test_setup_failed");
        changedTrashPath = join(stateRoot, "trash", first.trashId);

        await expect(
          coordinator.undoOperation({
            operationId: "undo-batch-trash-race",
            targetOperationId: "batch-trash-undo-race",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "batch_undo_partial" });

        expect(await Bun.file(join(vaultRoot, "first.md")).exists()).toBe(
          false,
        );
        expect(await Bun.file(join(vaultRoot, "second.md")).text()).toBe(
          "second\n",
        );
        expect(await Bun.file(changedTrashPath).text()).toBe("changed\n");
        expect(ledger.getOperation("undo-batch-trash-race")?.state).toBe(
          "conflict",
        );
      },
      {
        batchUndoChildCompletedBarrier: async (index) => {
          if (index === 1) await writeFile(changedTrashPath, "changed\n");
        },
      },
    );
  });

  test("restores completed children when a later batch Trash child conflicts", async () => {
    let currentVaultRoot = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        currentVaultRoot = vaultRoot;
        await writeFile(join(vaultRoot, "first.md"), "first\n");
        await writeFile(join(vaultRoot, "second.md"), "second\n");

        await expect(
          coordinator.trashEntries({
            operationId: "batch-trash-conflict",
            items: [{ path: "first.md" }, { path: "second.md" }],
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "revision_conflict" });

        expect(await Bun.file(join(vaultRoot, "first.md")).text()).toBe(
          "first\n",
        );
        expect(await Bun.file(join(vaultRoot, "second.md")).text()).toBe(
          "external\n",
        );
        expect((await coordinator.listTrash()).items).toEqual([]);
        expect(ledger.getOperation("batch-trash-conflict")?.state).toBe(
          "rolled_back",
        );
      },
      {
        batchTrashChildCompletedBarrier: async (index) => {
          if (index === 0) {
            await writeFile(join(currentVaultRoot, "second.md"), "external\n");
          }
        },
      },
    );
  });

  test("restores a child moved before its completion record failed", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "first.md"), "first\n");
      await writeFile(join(vaultRoot, "second.md"), "second\n");
      const originalComplete = ledger.complete.bind(ledger);
      let failed = false;
      const complete = spyOn(ledger, "complete").mockImplementation(
        (...args: Parameters<Ledger["complete"]>) => {
          if (args[0] === "batch-trash-complete-failure:trash:1" && !failed) {
            failed = true;
            throw new Error("injected_complete_failure");
          }
          originalComplete(...args);
        },
      );
      try {
        await expect(
          coordinator.trashEntries({
            operationId: "batch-trash-complete-failure",
            items: [{ path: "first.md" }, { path: "second.md" }],
            ...audit,
          }),
        ).rejects.toThrow("injected_complete_failure");
      } finally {
        complete.mockRestore();
      }

      expect(await Bun.file(join(vaultRoot, "first.md")).text()).toBe(
        "first\n",
      );
      expect(await Bun.file(join(vaultRoot, "second.md")).text()).toBe(
        "second\n",
      );
      expect((await coordinator.listTrash()).items).toEqual([]);
      expect(ledger.getOperation("batch-trash-complete-failure")?.state).toBe(
        "rolled_back",
      );
      expect(
        ledger.getOperation("batch-trash-complete-failure:trash:1")?.state,
      ).toBe("completed");
      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
    });
  });

  test("lists Trash entries and restores them to the original or an alternate path without overwrite", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      await writeFile(join(vaultRoot, "note.md"), "trashed note\n");
      const trashed = await coordinator.trashEntry({
        operationId: "trash-for-restore",
        path: "note.md",
        baseRevision: revision("trashed note\n"),
        ...audit,
      });
      const trashId = trashed.trashId ?? "";

      expect(await coordinator.listTrash()).toEqual({
        items: [
          {
            trashId,
            originalPath: "note.md",
            trashedAt: now.toISOString(),
            type: "file",
            size: 13,
            revision: revision("trashed note\n"),
          },
        ],
      });

      await writeFile(join(vaultRoot, "note.md"), "new occupant\n");
      await expect(
        coordinator.restoreTrash({
          operationId: "restore-conflicting-note",
          trashId,
          baseRevision: revision("trashed note\n"),
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "destination_exists" });
      expect(await Bun.file(join(vaultRoot, "note.md")).text()).toBe(
        "new occupant\n",
      );

      const restored = await coordinator.restoreTrash({
        operationId: "restore-note-alternate",
        trashId,
        baseRevision: revision("trashed note\n"),
        destinationPath: "recovered-note.md",
        ...audit,
      });

      expect(restored).toMatchObject({
        kind: "restore",
        path: "recovered-note.md",
        destinationPath: "recovered-note.md",
        originalPath: "note.md",
        trashId,
        revision: revision("trashed note\n"),
        replayed: false,
      });
      expect(await Bun.file(join(vaultRoot, "recovered-note.md")).text()).toBe(
        "trashed note\n",
      );
      expect(await coordinator.listTrash()).toEqual({ items: [] });
      expect(ledger.getOperation("restore-note-alternate")).toMatchObject({
        kind: "restore",
        state: "completed",
        destinationPath: "recovered-note.md",
        trashPath: `trash/${trashId}`,
      });
      await expect(
        coordinator.restoreTrash({
          operationId: "restore-note-alternate",
          trashId,
          baseRevision: revision("trashed note\n"),
          destinationPath: "recovered-note.md",
          ...audit,
        }),
      ).resolves.toMatchObject({ replayed: true });
      await expect(
        coordinator.restoreTrash({
          operationId: "restore-note-alternate",
          trashId,
          baseRevision: "different-listed-revision",
          destinationPath: "recovered-note.md",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_id_conflict" });
      await expect(
        coordinator.restoreTrash({
          operationId: "restore-note-alternate",
          trashId,
          baseRevision: revision("trashed note\n"),
          destinationPath: "different.md",
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "operation_id_conflict" });
    });
  });

  test("purges a selected Trash entry without automatically removing the others", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, stateRoot, vaultRoot }) => {
        await writeFile(join(vaultRoot, "purge.md"), "purge me\n");
        await writeFile(join(vaultRoot, "keep.md"), "keep me\n");
        const purged = await coordinator.trashEntry({
          operationId: "trash-for-purge",
          path: "purge.md",
          ...audit,
        });
        const kept = await coordinator.trashEntry({
          operationId: "trash-to-keep",
          path: "keep.md",
          ...audit,
        });
        await writeFile(
          join(stateRoot, "trash", ".slate-tmp-restore-interrupted"),
          "internal staging bytes\n",
        );

        const result = await coordinator.purgeTrash({
          operationId: "purge-one-entry",
          trashId: purged.trashId ?? "",
          baseRevision: revision("purge me\n"),
          ...audit,
        });

        expect(result).toMatchObject({
          kind: "purge",
          path: "purge.md",
          originalPath: "purge.md",
          trashId: purged.trashId,
          replayed: false,
        });
        expect(
          await Bun.file(
            join(stateRoot, "trash", purged.trashId ?? "missing"),
          ).exists(),
        ).toBe(false);
        await expect(
          coordinator.purgeTrash({
            operationId: "purge-one-entry",
            trashId: purged.trashId ?? "",
            baseRevision: revision("purge me\n"),
            ...audit,
          }),
        ).resolves.toMatchObject({ replayed: true });
        await expect(
          coordinator.purgeTrash({
            operationId: "purge-one-entry",
            trashId: purged.trashId ?? "",
            baseRevision: "different-listed-revision",
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        await expect(
          coordinator.purgeTrash({
            operationId: "purge-one-entry",
            trashId: kept.trashId ?? "",
            baseRevision: revision("keep me\n"),
            ...audit,
          }),
        ).rejects.toMatchObject({ code: "operation_id_conflict" });
        expect(
          await Bun.file(
            join(stateRoot, "trash", kept.trashId ?? "missing"),
          ).text(),
        ).toBe("keep me\n");
        expect((await coordinator.listTrash()).items).toHaveLength(1);
        expect((await coordinator.listTrash()).items[0]?.trashId).toBe(
          kept.trashId ?? "",
        );
        expect(ledger.getOperation("purge-one-entry")).toMatchObject({
          state: "completed",
          payload: { purgePhase: "source_removed" },
        });
      },
    );
  });

  test("restores a Trash directory across filesystems without retaining a tombstone", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, stateRoot, vaultRoot }) => {
        await mkdir(join(vaultRoot, "folder"));
        await writeFile(join(vaultRoot, "folder", "note.md"), "restored\n");
        const trashed = await coordinator.trashEntry({
          operationId: "trash-before-cross-device-restore",
          path: "folder",
          ...audit,
        });
        const baseRevision = (await coordinator.listTrash()).items.find(
          ({ trashId }) => trashId === trashed.trashId,
        )?.revision;
        if (!baseRevision) throw new Error("Trash revision is missing");

        const restored = await coordinator.restoreTrash({
          operationId: "restore-cross-device",
          trashId: trashed.trashId ?? "",
          baseRevision,
          ...audit,
        });

        expect(restored).toMatchObject({
          kind: "restore",
          path: "folder",
          originalPath: "folder",
          trashId: trashed.trashId,
        });
        expect(
          await Bun.file(join(vaultRoot, "folder", "note.md")).text(),
        ).toBe("restored\n");
        expect(
          (await readdir(join(stateRoot, "trash"))).some((entry) =>
            entry.startsWith(".slate-tmp-restore-"),
          ),
        ).toBe(false);
        expect(ledger.getOperation("restore-cross-device")).toMatchObject({
          state: "completed",
          payload: { restorePhase: "source_removed" },
        });
      },
      { forceRestoreCopyFallback: true },
    );
  });

  test("rejects restore and permanent deletion when a listed Trash revision changed", async () => {
    await withCoordinator(async ({ coordinator, stateRoot, vaultRoot }) => {
      await writeFile(join(vaultRoot, "restore.md"), "listed restore\n");
      await writeFile(join(vaultRoot, "purge.md"), "listed purge\n");
      const restoreEntry = await coordinator.trashEntry({
        operationId: "trash-before-stale-restore",
        path: "restore.md",
        ...audit,
      });
      const purgeEntry = await coordinator.trashEntry({
        operationId: "trash-before-stale-purge",
        path: "purge.md",
        ...audit,
      });
      const listed = await coordinator.listTrash();
      const restoreRevision = listed.items.find(
        ({ trashId }) => trashId === restoreEntry.trashId,
      )?.revision;
      const purgeRevision = listed.items.find(
        ({ trashId }) => trashId === purgeEntry.trashId,
      )?.revision;
      if (!restoreRevision || !purgeRevision) {
        throw new Error("listed Trash revision is missing");
      }
      await writeFile(
        join(stateRoot, "trash", restoreEntry.trashId ?? "missing"),
        "external restore replacement\n",
      );
      await writeFile(
        join(stateRoot, "trash", purgeEntry.trashId ?? "missing"),
        "external purge replacement\n",
      );

      await expect(
        coordinator.restoreTrash({
          operationId: "reject-stale-restore",
          trashId: restoreEntry.trashId ?? "",
          destinationPath: "restored.md",
          baseRevision: restoreRevision,
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(
        coordinator.purgeTrash({
          operationId: "reject-stale-purge",
          trashId: purgeEntry.trashId ?? "",
          baseRevision: purgeRevision,
          ...audit,
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
      expect(await Bun.file(join(vaultRoot, "restored.md")).exists()).toBe(
        false,
      );
      expect(
        await Bun.file(
          join(stateRoot, "trash", restoreEntry.trashId ?? "missing"),
        ).text(),
      ).toBe("external restore replacement\n");
      expect(
        await Bun.file(
          join(stateRoot, "trash", purgeEntry.trashId ?? "missing"),
        ).text(),
      ).toBe("external purge replacement\n");
    });
  });

  test("lists a Trash directory containing a symlink without hiding other entries and purges it without following the link", async () => {
    await withCoordinator(async ({ coordinator, stateRoot, vaultRoot }) => {
      const outside = join(dirname(vaultRoot), "outside-trash-target.md");
      await writeFile(outside, "outside must survive\n");
      await mkdir(join(vaultRoot, "linked-folder"));
      await writeFile(join(vaultRoot, "linked-folder", "note.md"), "inside\n");
      await writeFile(join(vaultRoot, "ordinary.md"), "ordinary\n");
      const linked = await coordinator.trashEntry({
        operationId: "trash-linked-directory",
        path: "linked-folder",
        ...audit,
      });
      await symlink(
        outside,
        join(stateRoot, "trash", linked.trashId ?? "missing", "outside.md"),
      );
      const ordinary = await coordinator.trashEntry({
        operationId: "trash-ordinary-alongside-linked",
        path: "ordinary.md",
        ...audit,
      });

      const listed = await coordinator.listTrash();
      expect(listed.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            trashId: linked.trashId,
            type: "directory",
            revision: expect.any(String),
          }),
          expect.objectContaining({
            trashId: ordinary.trashId,
            type: "file",
          }),
        ]),
      );
      const linkedRevision = listed.items.find(
        ({ trashId }) => trashId === linked.trashId,
      )?.revision;
      if (!linkedRevision) throw new Error("linked Trash revision is missing");

      await coordinator.purgeTrash({
        operationId: "purge-linked-directory",
        trashId: linked.trashId ?? "",
        baseRevision: linkedRevision,
        ...audit,
      });

      expect(await Bun.file(outside).text()).toBe("outside must survive\n");
      expect(
        await Bun.file(
          join(stateRoot, "trash", linked.trashId ?? "missing"),
        ).exists(),
      ).toBe(false);
      expect((await coordinator.listTrash()).items).toHaveLength(1);
    });
  });

  test.each([false, true])(
    "trashes and restores linked directories without following targets, copy=%s",
    async (copy) => {
      await withCoordinator(
        async ({ coordinator, vaultRoot, stateRoot }) => {
          const outside = join(dirname(vaultRoot), "outside-live-target.md");
          await writeFile(outside, "outside\n");
          await mkdir(join(vaultRoot, "linked-folder"));
          await writeFile(
            join(vaultRoot, "linked-folder", "note.md"),
            "inside\n",
          );
          await symlink(
            outside,
            join(vaultRoot, "linked-folder", "outside.md"),
          );

          const trashed = await coordinator.trashEntry({
            operationId: "linked-directory-trash",
            path: "linked-folder",
            ...audit,
          });
          expect(
            await readlink(
              join(stateRoot, "trash", trashed.trashId ?? "", "outside.md"),
            ),
          ).toBe(outside);
          expect((await coordinator.listTrash()).items[0]).toMatchObject({
            type: "directory",
            revision: trashed.revision,
          });
          await coordinator.undoOperation({
            operationId: "undo-linked-directory-trash",
            targetOperationId: trashed.operationId,
            ...audit,
          });
          expect(
            await Bun.file(join(vaultRoot, "linked-folder", "note.md")).text(),
          ).toBe("inside\n");
          expect(
            await readlink(join(vaultRoot, "linked-folder", "outside.md")),
          ).toBe(outside);
          expect(await Bun.file(outside).text()).toBe("outside\n");
        },
        { forceTrashCopyFallback: copy, forceRestoreCopyFallback: copy },
      );
    },
  );

  test("does not attach consumed Trash metadata to an external replacement using the same id", async () => {
    await withCoordinator(async ({ coordinator, stateRoot, vaultRoot }) => {
      await writeFile(join(vaultRoot, "consumed.md"), "original\n");
      const trashed = await coordinator.trashEntry({
        operationId: "trash-before-external-replacement",
        path: "consumed.md",
        ...audit,
      });
      const listed = await coordinator.listTrash();
      const baseRevision = listed.items[0]?.revision;
      if (!baseRevision) throw new Error("Trash revision is missing");
      await coordinator.restoreTrash({
        operationId: "consume-trash-before-external-replacement",
        trashId: trashed.trashId ?? "",
        baseRevision,
        ...audit,
      });
      await writeFile(
        join(stateRoot, "trash", trashed.trashId ?? "missing"),
        "external replacement\n",
      );

      expect(await coordinator.listTrash()).toEqual({
        items: [
          {
            trashId: trashed.trashId ?? "",
            originalPath: undefined,
            trashedAt: undefined,
            type: "file",
            size: 21,
            revision: revision("external replacement\n"),
          },
        ],
      });
    });
  });

  test("does not trash a source path replaced by an external writer", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        await writeFile(join(vaultRoot, "source.md"), "original\n");
        const trashing = coordinator.trashEntry({
          operationId: "trash-source-replaced",
          path: "source.md",
          baseRevision: revision("original\n"),
          ...audit,
        });
        await commitReached.promise;
        await rename(
          join(vaultRoot, "source.md"),
          join(vaultRoot, "original-preserved.md"),
        );
        await writeFile(join(vaultRoot, "source.md"), "external\n");
        releaseCommit.resolve();

        await expect(trashing).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "external\n",
        );
        expect(
          await Bun.file(join(vaultRoot, "original-preserved.md")).text(),
        ).toBe("original\n");
        expect(await readdir(join(stateRoot, "trash"))).toEqual([]);
        expect(ledger.getOperation("trash-source-replaced")?.state).toBe(
          "conflict",
        );
      },
      {
        trashCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("restores a same-inode file updated while Trash is committing", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        await writeFile(join(vaultRoot, "source.md"), "original\n");
        const trashing = coordinator.trashEntry({
          operationId: "trash-source-content-race",
          path: "source.md",
          baseRevision: revision("original\n"),
          ...audit,
        });
        await commitReached.promise;
        await writeFile(join(vaultRoot, "source.md"), "external update\n");
        releaseCommit.resolve();

        await expect(trashing).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "external update\n",
        );
        expect(await readdir(join(stateRoot, "trash"))).toEqual([]);
        expect(ledger.getOperation("trash-source-content-race")?.state).toBe(
          "conflict",
        );
      },
      {
        trashCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("rolls back a directory Trash when an external writer adds a symlink during commit", async () => {
    const commitReached = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        const outside = join(dirname(vaultRoot), "outside-trash-race.md");
        await writeFile(outside, "outside survives\n");
        await mkdir(join(vaultRoot, "folder"));
        await writeFile(join(vaultRoot, "folder", "note.md"), "inside\n");
        const trashing = coordinator.trashEntry({
          operationId: "trash-directory-symlink-race",
          path: "folder",
          ...audit,
        });
        await commitReached.promise;
        await symlink(outside, join(vaultRoot, "folder", "outside.md"));
        releaseCommit.resolve();

        await expect(trashing).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(
          await Bun.file(join(vaultRoot, "folder", "note.md")).text(),
        ).toBe("inside\n");
        expect(await Bun.file(outside).text()).toBe("outside survives\n");
        expect(await readdir(join(stateRoot, "trash"))).toEqual([]);
        expect(ledger.getOperation("trash-directory-symlink-race")?.state).toBe(
          "conflict",
        );
      },
      {
        trashCommitBarrier: async () => {
          commitReached.resolve();
          await releaseCommit.promise;
        },
      },
    );
  });

  test("trashes across filesystems without retaining a source tombstone", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        await mkdir(join(vaultRoot, "folder"));
        await writeFile(join(vaultRoot, "folder", "note.md"), "folder\n");

        const trashed = await coordinator.trashEntry({
          operationId: "trash-cross-device",
          path: "folder",
          ...audit,
        });

        expect(await Bun.file(join(vaultRoot, "folder")).exists()).toBe(false);
        const tombstone = (await readdir(vaultRoot)).find((entry) =>
          entry.startsWith(".slate-tmp-trash-"),
        );
        expect(tombstone).toBeUndefined();
        expect(
          await Bun.file(
            join(stateRoot, "trash", trashed.trashId ?? "", "note.md"),
          ).text(),
        ).toBe("folder\n");
        expect(ledger.getOperation("trash-cross-device")).toMatchObject({
          state: "completed",
          payload: {
            trashPhase: "source_removed",
          },
        });
      },
      { forceTrashCopyFallback: true },
    );
  });

  test("restores a same-inode source updated after a cross-filesystem Trash copy", async () => {
    const copyReady = Promise.withResolvers<void>();
    const releaseCopy = Promise.withResolvers<void>();
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        await writeFile(join(vaultRoot, "source.md"), "original\n");
        const trashing = coordinator.trashEntry({
          operationId: "trash-cross-device-source-updated",
          path: "source.md",
          baseRevision: revision("original\n"),
          ...audit,
        });
        await Promise.race([
          copyReady.promise,
          Bun.sleep(500).then(() => {
            throw new Error("Trash copy-ready barrier was not reached");
          }),
        ]);
        await writeFile(join(vaultRoot, "source.md"), "external update\n");
        releaseCopy.resolve();

        await expect(trashing).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
          "external update\n",
        );
        expect(
          (await readdir(vaultRoot)).some((entry) =>
            entry.startsWith(".slate-tmp-trash-"),
          ),
        ).toBe(false);
        const operation = ledger.getOperation(
          "trash-cross-device-source-updated",
        );
        expect(operation?.state).toBe("conflict");
        expect(
          await Bun.file(
            join(stateRoot, operation?.trashPath ?? "missing"),
          ).text(),
        ).toBe("original\n");
      },
      {
        forceTrashCopyFallback: true,
        trashCopyReadyBarrier: async () => {
          copyReady.resolve();
          await releaseCopy.promise;
        },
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

  test("exposes one-time move preview confirmation through the OpenAPI routes", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      await writeFile(join(vaultRoot, "target.md"), "target\n");
      await writeFile(join(vaultRoot, "index.md"), "[Target](target.md)\n");
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );

      const previewResponse = await app.request(
        "/api/v1/operations/move-preview",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sourcePath: "target.md",
            destinationPath: "renamed.md",
            ...audit,
          }),
        },
      );
      expect(previewResponse.status).toBe(200);
      const preview = (await previewResponse.json()) as {
        confirmationId: string;
        totalOccurrences: number;
      };
      expect(preview.totalOccurrences).toBe(1);

      const moveResponse = await app.request("/api/v1/operations/move", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: "http-confirmed-move",
          sourcePath: "target.md",
          destinationPath: "renamed.md",
          confirmationId: preview.confirmationId,
          ...audit,
        }),
      });

      expect(moveResponse.status).toBe(200);
      expect(await moveResponse.json()).toMatchObject({
        path: "renamed.md",
        updatedLinkFiles: 1,
        updatedLinkOccurrences: 1,
      });

      const undoResponse = await app.request("/api/v1/operations/undo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: "http-undo-move",
          targetOperationId: "http-confirmed-move",
          ...audit,
        }),
      });
      expect(undoResponse.status).toBe(200);
      expect(await undoResponse.json()).toMatchObject({
        kind: "undo",
        path: "target.md",
        undoneOperationId: "http-confirmed-move",
      });
    });
  });

  test("lists, restores, and manually purges Trash through the OpenAPI routes", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      await writeFile(join(vaultRoot, "note.md"), "Trash API\n");
      const trashed = await coordinator.trashEntry({
        operationId: "trash-before-http-restore",
        path: "note.md",
        ...audit,
      });
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );

      const listResponse = await app.request("/api/v1/trash");
      expect(listResponse.status).toBe(200);
      expect(await listResponse.json()).toMatchObject({
        items: [
          {
            trashId: trashed.trashId,
            originalPath: "note.md",
            type: "file",
          },
        ],
      });

      const restoreResponse = await app.request(
        "/api/v1/operations/restore-trash",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Origin: "http://localhost:5173",
          },
          body: JSON.stringify({
            operationId: "http-restore-trash",
            trashId: trashed.trashId,
            baseRevision: revision("Trash API\n"),
            ...audit,
          }),
        },
      );
      expect(restoreResponse.status).toBe(200);
      expect(await restoreResponse.json()).toMatchObject({
        kind: "restore",
        path: "note.md",
      });

      const trashedAgain = await coordinator.trashEntry({
        operationId: "trash-before-http-purge",
        path: "note.md",
        ...audit,
      });
      const purgeResponse = await app.request(
        "/api/v1/operations/purge-trash",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Origin: "http://localhost:5173",
          },
          body: JSON.stringify({
            operationId: "http-purge-trash",
            trashId: trashedAgain.trashId,
            baseRevision: revision("Trash API\n"),
            ...audit,
          }),
        },
      );
      expect(purgeResponse.status).toBe(200);
      expect(await purgeResponse.json()).toMatchObject({
        kind: "purge",
        path: "note.md",
      });
      expect(await coordinator.listTrash()).toEqual({ items: [] });
    });
  });

  test("trashes multiple entries through one OpenAPI request", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      await writeFile(join(vaultRoot, "first.md"), "first\n");
      await writeFile(join(vaultRoot, "second.md"), "second\n");
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );

      const response = await app.request("/api/v1/operations/trash-batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: "http-batch-trash",
          items: [{ path: "first.md" }, { path: "second.md" }],
          ...audit,
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        operationId: "http-batch-trash",
        kind: "batch_trash",
        trashedEntries: [
          { originalPath: "first.md" },
          { originalPath: "second.md" },
        ],
      });
      expect(await Bun.file(join(vaultRoot, "first.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "second.md")).exists()).toBe(false);
    });
  });

  test("exposes aggregate batch move preview and commit routes", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      await mkdir(join(vaultRoot, "archive"));
      await writeFile(join(vaultRoot, "a.md"), "a\n");
      await writeFile(join(vaultRoot, "b.md"), "b\n");
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const moves = [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ];

      const previewResponse = await app.request(
        "/api/v1/operations/move-batch-preview",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ moves, ...audit }),
        },
      );
      expect(previewResponse.status).toBe(200);
      const preview = (await previewResponse.json()) as {
        confirmationId: string;
      };

      const moveResponse = await app.request("/api/v1/operations/move-batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: "http-batch-move",
          moves,
          confirmationId: preview.confirmationId,
          ...audit,
        }),
      });
      expect(moveResponse.status).toBe(200);
      expect(await moveResponse.json()).toMatchObject({
        operationId: "http-batch-move",
        kind: "batch_move",
        movedEntries: moves,
      });
    });
  });

  test.each([false, true])(
    "moves linked folders without following targets and restores one Undo, batch=%s",
    async (batch) => {
      await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
        await mkdir(join(vaultRoot, "folder"));
        const outside = join(dirname(vaultRoot), "outside.md");
        await writeFile(outside, "outside survives\n");
        const target = Buffer.from([0x80]);
        await symlink(target, join(vaultRoot, "folder", "raw-link"));
        await symlink(outside, join(vaultRoot, "folder", "link.md"));
        await writeFile(join(vaultRoot, "folder", "note.txt"), "note\n");
        const reference = "[note](folder/note.txt)\n";
        await writeFile(join(vaultRoot, "reference.md"), reference);
        const app = createApp(
          {
            host: "127.0.0.1",
            port: 8787,
            vaultRoot,
            stateRoot,
            allowedOrigin: "http://localhost:5173",
            version: "0.1.0",
          },
          { coordinator },
        );
        const move = { sourcePath: "folder", destinationPath: "renamed" };
        const response = await app.request(
          batch
            ? "/api/v1/operations/move-batch-preview"
            : "/api/v1/operations/move-preview",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...audit,
              ...(batch ? { moves: [move] } : move),
            }),
          },
        );
        expect(response.status).toBe(200);
        const preview = await response.json();
        const result = batch
          ? await coordinator.moveEntries({
              ...audit,
              operationId: "linked-folder-move",
              moves: [move],
              confirmationId: preview.confirmationId,
            })
          : await coordinator.moveEntry({
              ...audit,
              operationId: "linked-folder-move",
              ...move,
              confirmationId: preview.confirmationId,
            });
        expect(
          await readlink(join(vaultRoot, "renamed/raw-link"), {
            encoding: "buffer",
          }),
        ).toEqual(target);
        expect(await readlink(join(vaultRoot, "renamed/link.md"))).toBe(
          outside,
        );
        expect(
          await Bun.file(join(vaultRoot, "reference.md")).text(),
        ).toContain("renamed/note.txt");
        await coordinator.undoOperation({
          ...audit,
          operationId: "undo-linked-folder",
          targetOperationId: result.operationId,
        });
        expect(
          await readlink(join(vaultRoot, "folder/raw-link"), {
            encoding: "buffer",
          }),
        ).toEqual(target);
        expect(await Bun.file(join(vaultRoot, "reference.md")).text()).toBe(
          reference,
        );
        expect(await Bun.file(outside).text()).toBe("outside survives\n");
      });
    },
  );

  test("accepts an octet-stream upload through the versioned operation API", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
      await mkdir(join(vaultRoot, "_assets"));
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot,
          stateRoot,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { coordinator },
      );
      const bytes = new Uint8Array([0, 255, 1, 2]);
      await writeFile(join(vaultRoot, "_assets", "existing.bin"), bytes);
      const query = new URLSearchParams({
        operationId: "http-upload",
        actor: audit.actor,
        client: audit.client,
        path: "_assets/blob.bin",
        deduplicate: "false",
      });

      const response = await app.request(
        `/api/v1/operations/upload?${query.toString()}`,
        {
          method: "POST",
          headers: {
            "content-type": "Application/Octet-Stream; charset=binary",
            Origin: "http://localhost:5173",
          },
          body: bytes,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        operationId: "http-upload",
        kind: "upload",
        path: "_assets/blob.bin",
        revision: revision(bytes),
      });
      expect(
        new Uint8Array(await readFile(join(vaultRoot, "_assets/blob.bin"))),
      ).toEqual(bytes);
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

describe("folders that hold names the file list hides", () => {
  const visible = [
    ["note.txt", "file", revision("note")],
    ["sub", "directory"],
    ["sub/inner.txt", "file", revision("inner")],
  ];
  const listed = (entries: unknown[]) =>
    `tree-v1:${revision(JSON.stringify(entries))}`;
  const excluded = [
    ".DS_Store",
    "Thumbs.db",
    "draft.swp",
    "sub/backup~",
    "old~/kept.txt",
  ];

  async function createFolder(root: string): Promise<void> {
    await mkdir(join(root, "sub"), { recursive: true });
    await mkdir(join(root, "old~"));
    await writeFile(join(root, "note.txt"), "note");
    await writeFile(join(root, "sub/inner.txt"), "inner");
    for (const name of excluded) await writeFile(join(root, name), name);
  }

  async function expectWholeFolder(root: string): Promise<void> {
    expect(await Bun.file(join(root, "note.txt")).text()).toBe("note");
    expect(await Bun.file(join(root, "sub/inner.txt")).text()).toBe("inner");
    for (const name of excluded)
      expect(await Bun.file(join(root, name)).text()).toBe(name);
  }

  const trash = (
    coordinator: ChangeCoordinator,
    batch: boolean,
    baseRevision: string,
    operationId = "trash-folder",
  ) =>
    batch
      ? coordinator.trashEntries({
          ...audit,
          operationId,
          items: [{ path: "folder", baseRevision }],
        })
      : coordinator.trashEntry({
          ...audit,
          operationId,
          path: "folder",
          baseRevision,
        });

  async function move(
    coordinator: ChangeCoordinator,
    batch: boolean,
    baseRevision: string,
  ): Promise<ChangeResult> {
    const item = {
      sourcePath: "folder",
      destinationPath: "moved",
      baseRevision,
    };
    if (batch) {
      const request = { ...audit, moves: [item] };
      const { confirmationId } = await coordinator.previewMoveEntries(request);
      return coordinator.moveEntries({
        ...request,
        operationId: "move-folder",
        confirmationId,
      });
    }
    const request = { ...audit, ...item };
    const { confirmationId } = await coordinator.previewMove(request);
    return coordinator.moveEntry({
      ...request,
      operationId: "move-folder",
      confirmationId,
    });
  }

  test.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "takes them to Trash and back, batch=%s, copy fallback=%s",
    async (batch, copyFallback) => {
      await withCoordinator(
        async ({ coordinator, vaultRoot, stateRoot }) => {
          const folder = join(vaultRoot, "folder");
          await createFolder(folder);
          const result = await trash(coordinator, batch, listed(visible));
          const trashId =
            result.trashId ?? result.trashedEntries?.[0]?.trashId ?? "";
          await expect(lstat(folder)).rejects.toMatchObject({ code: "ENOENT" });
          await expectWholeFolder(join(stateRoot, "trash", trashId));
          await coordinator.undoOperation({
            ...audit,
            operationId: "undo-trash",
            targetOperationId: "trash-folder",
          });
          await expectWholeFolder(folder);

          const again = await trash(
            coordinator,
            batch,
            listed(visible),
            "trash-again",
          );
          const entry = again.trashedEntries?.[0] ?? again;
          await coordinator.restoreTrash({
            ...audit,
            operationId: "restore-folder",
            trashId: entry.trashId ?? "",
            baseRevision: entry.revision ?? "",
            destinationPath: "restored",
          });
          await expectWholeFolder(join(vaultRoot, "restored"));
        },
        {
          forceTrashCopyFallback: copyFallback,
          forceRestoreCopyFallback: copyFallback,
        },
      );
    },
  );

  test.each([false, true])(
    "takes them along on a move and back on undo, batch=%s",
    async (batch) => {
      await withCoordinator(async ({ coordinator, vaultRoot }) => {
        await createFolder(join(vaultRoot, "folder"));
        await writeFile(
          join(vaultRoot, "reference.md"),
          "[note](folder/note.txt)\n",
        );
        await move(coordinator, batch, listed(visible));
        await expectWholeFolder(join(vaultRoot, "moved"));
        expect(
          await Bun.file(join(vaultRoot, "reference.md")).text(),
        ).toContain("[note](moved/note.txt)");
        await coordinator.undoOperation({
          ...audit,
          operationId: "undo-move",
          targetOperationId: "move-folder",
        });
        await expectWholeFolder(join(vaultRoot, "folder"));
        expect(
          await Bun.file(join(vaultRoot, "reference.md")).text(),
        ).toContain("[note](folder/note.txt)");
      });
    },
  );

  test.each([
    [false, listed([])],
    [false, revision("[]")],
    [true, listed([])],
    [true, revision("[]")],
  ])(
    "moves and trashes a folder that looks empty, batch=%s, revision=%s",
    async (batch, baseRevision) => {
      await withCoordinator(async ({ coordinator, vaultRoot, stateRoot }) => {
        await mkdir(join(vaultRoot, "folder"));
        await writeFile(join(vaultRoot, "folder/.DS_Store"), "view");
        await move(coordinator, batch, baseRevision);
        expect(await Bun.file(join(vaultRoot, "moved/.DS_Store")).text()).toBe(
          "view",
        );
        await rename(join(vaultRoot, "moved"), join(vaultRoot, "folder"));
        const result = await trash(coordinator, batch, baseRevision);
        const trashId =
          result.trashId ?? result.trashedEntries?.[0]?.trashId ?? "";
        expect(
          await Bun.file(join(stateRoot, "trash", trashId, ".DS_Store")).text(),
        ).toBe("view");
      });
    },
  );

  test.each([
    ["an added file", "sub/added.txt"],
    ["a changed file", "note.txt"],
    ["a name with a backslash", "sub/back\\slash.txt"],
  ])("still refuses %s", async (_, path) => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await createFolder(join(vaultRoot, "folder"));
      await writeFile(join(vaultRoot, "folder", path), "outside");
      for (const batch of [false, true]) {
        await expect(
          trash(coordinator, batch, listed(visible), `trash-${batch}`),
        ).rejects.toMatchObject({ code: "revision_conflict" });
        await expect(
          move(coordinator, batch, listed(visible)),
        ).rejects.toMatchObject({ code: "revision_conflict" });
      }
    });
  });

  test("refuses an empty revision once the folder shows a file", async () => {
    await withCoordinator(async ({ coordinator, vaultRoot }) => {
      await createFolder(join(vaultRoot, "folder"));
      for (const baseRevision of [listed([]), revision("[]")])
        await expect(
          trash(coordinator, false, baseRevision, `trash-${baseRevision}`),
        ).rejects.toMatchObject({ code: "revision_conflict" });
    });
  });

  test.each([".DS_Store", "note.txt"])(
    "leaves the folder in place when %s changes before the rename",
    async (name) => {
      let changed = "";
      await withCoordinator(
        async ({ coordinator, vaultRoot }) => {
          const folder = join(vaultRoot, "folder");
          await createFolder(folder);
          changed = join(folder, name);
          await expect(
            trash(coordinator, false, listed(visible)),
          ).rejects.toMatchObject({ code: "revision_conflict" });
          expect(await Bun.file(changed).text()).toBe("raced");
        },
        { trashCommitBarrier: () => writeFile(changed, "raced") },
      );
    },
  );

  test.each([
    ["trash", false],
    ["trash", true],
    ["move", false],
    ["move", true],
  ] as const)(
    "finishes an interrupted %s after a restart, batch=%s",
    async (kind, batch) => {
      await withCoordinator(
        async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
          await createFolder(join(vaultRoot, "folder"));
          const complete = ledger.complete.bind(ledger);
          let interrupted = true;
          ledger.complete = (...args) => {
            if (!interrupted) complete(...args);
          };
          const result =
            kind === "trash"
              ? await trash(coordinator, batch, listed(visible))
              : await move(coordinator, batch, listed(visible));
          interrupted = false;
          const report = await recoverPendingChanges(coordinator);
          expect(report.conflicts).toEqual([]);
          expect(ledger.getOperation(result.operationId)?.state).toBe(
            "completed",
          );
          await expectWholeFolder(
            kind === "move"
              ? join(vaultRoot, "moved")
              : join(
                  stateRoot,
                  "trash",
                  result.trashId ?? result.trashedEntries?.[0]?.trashId ?? "",
                ),
          );
        },
      );
    },
  );
});

// Bun ends the process when it collects a folder handle that was left open.
test.skipIf(process.platform !== "linux")(
  "closes the source folder when the destination folder is missing",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-missing-folder-"));
    try {
      await writeFile(join(root, "note.txt"), "note");
      await expect(
        renameNoReplaceAndSync(
          join(root, "note.txt"),
          join(root, "missing/note.txt"),
        ),
      ).rejects.toBeInstanceOf(AtomicPathChangedError);
      expect(await openDescriptorCount(root)).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "closes a folder whose status cannot be read",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-unreadable-folder-"));
    const probe = await open(root);
    const status = spyOn(Object.getPrototypeOf(probe), "stat");
    await probe.close();
    try {
      await writeFile(join(root, "note.txt"), "note");
      status.mockRejectedValue(
        Object.assign(new Error("i/o error"), { code: "EIO" }),
      );
      await expect(
        renameNoReplaceAndSync(
          join(root, "note.txt"),
          join(root, "renamed.txt"),
        ),
      ).rejects.toThrow("i/o error");
      expect(await openDescriptorCount(root)).toBe(0);
    } finally {
      status.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

describe("failed Vault operations", () => {
  const input = { ...audit, operationId: "denied" };
  const paths = {
    ...input,
    sourcePath: "other.txt",
    destinationPath: "locked/other.txt",
  };
  const refused = {
    save: (c: ChangeCoordinator) =>
      c.saveText({
        ...input,
        path: "locked/note.txt",
        baseRevision: revision("original"),
        content: "changed",
      }),
    create: (c: ChangeCoordinator) =>
      c.createDirectory({ ...input, path: "locked/new" }),
    move: (c: ChangeCoordinator) => c.moveEntry(paths),
    duplicate: (c: ChangeCoordinator) => c.duplicateEntry(paths),
  };
  for (const [kind, run] of Object.entries(refused))
    test.skipIf(process.getuid?.() === 0)(
      `other files stay accessible after a refused ${kind}`,
      async () => {
        await withCoordinator(
          async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
            const locked = join(vaultRoot, "locked");
            await mkdir(locked);
            await writeFile(join(locked, "note.txt"), "original");
            await writeFile(join(vaultRoot, "other.txt"), "other");
            await chmod(locked, 0o500);
            try {
              await expect(run(coordinator)).rejects.toThrow();
              const app = createApp(
                {
                  vaultRoot,
                  stateRoot,
                  port: 8787,
                  host: "127.0.0.1",
                  allowedOrigin: "http://localhost",
                  version: "test",
                },
                { coordinator, ledger },
              );
              const response = await app.request(
                "/api/v1/files?path=other.txt",
              );
              expect(response.status).toBe(200);
              expect(await response.json()).toMatchObject({ content: "other" });
              expect(ledger.getOperation(input.operationId)?.state).toBe(
                "rolled_back",
              );
              expect(await readdir(locked)).toEqual(["note.txt"]);
              expect(await readFile(join(locked, "note.txt"), "utf8")).toBe(
                "original",
              );
              await recoverPendingChanges(coordinator);
            } finally {
              await chmod(locked, 0o700);
            }
          },
        );
      },
    );

  test("an overlong directory name cannot block reads or startup", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const path = "a".repeat(256);
      await expect(
        coordinator.createDirectory({ ...input, path }),
      ).rejects.toThrow();
      expect(ledger.listPending()).toEqual([]);
      ledger.recordPending({
        ...audit,
        operationId: "legacy",
        kind: "create_directory",
        destinationPath: path,
        observedAt: now.toISOString(),
      });
      await recoverPendingChanges(coordinator);
      expect(await coordinator.readVault(() => readdir(vaultRoot))).toEqual([]);
    });
  });

  test("an upload rejected for lack of space leaves the Vault readable", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        await expect(
          coordinator.uploadFile({
            ...input,
            path: "image.bin",
            content: new Uint8Array([42]),
          }),
        ).rejects.toMatchObject({ code: "ENOSPC" });
        expect(ledger.getOperation(input.operationId)?.state).toBe(
          "rolled_back",
        );
        expect(await coordinator.readVault(() => readdir(vaultRoot))).toEqual(
          [],
        );
      },
      {
        writeFileTempSyncedBarrier: async () => {
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        },
      },
    );
  });

  test("a new folder deleted before verification is a conflict", async () => {
    let folder = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        folder = join(vaultRoot, "new");
        await expect(
          coordinator.createDirectory({ ...input, path: "new" }),
        ).rejects.toMatchObject({ code: "revision_conflict" });
        expect(ledger.getOperation(input.operationId)?.state).toBe("conflict");
      },
      { createDirectoryCommitBarrier: () => rm(folder, { recursive: true }) },
    );
  });

  test.each(["save", "move"])(
    "an outside deletion just before %s leaves other notes readable",
    async (action) => {
      let source = "";
      const removeSource = () => rm(source);
      await withCoordinator(
        async ({ coordinator, ledger, vaultRoot }) => {
          source = join(vaultRoot, "source.txt");
          const other = join(vaultRoot, "other.txt");
          await writeFile(source, "original");
          await writeFile(other, "untouched");
          const operation =
            action === "save"
              ? coordinator.saveText({
                  ...input,
                  path: "source.txt",
                  baseRevision: revision("original"),
                  content: "edited",
                })
              : coordinator.moveEntry({
                  ...input,
                  sourcePath: "source.txt",
                  destinationPath: "moved.txt",
                });
          await expect(operation).rejects.toMatchObject({
            code: "revision_conflict",
          });
          expect(ledger.getOperation(input.operationId)?.state).toBe(
            "conflict",
          );
          expect(
            await coordinator.readVault(() => readFile(other, "utf8")),
          ).toBe("untouched");
        },
        {
          writeFileTempSyncedBarrier: removeSource,
          moveSourceCommitBarrier: removeSource,
        },
      );
    },
  );

  test.each([
    ["save", "empty"],
    ["create", "empty"],
    ["save", "replace"],
    ["create", "replace"],
  ])(
    "keeps the Vault readable after a concurrent %s and folder change (%s)",
    async (action, change) => {
      let folder = "";
      await withCoordinator(
        async ({ coordinator, ledger, vaultRoot }) => {
          folder = join(vaultRoot, "notes");
          await mkdir(folder);
          const file = { ...input, path: "notes/a.html", content: "new" };
          if (action === "save") await writeFile(join(folder, "a.html"), "old");
          const operation =
            action === "save"
              ? coordinator.saveText({ ...file, baseRevision: revision("old") })
              : coordinator.createFile(file);
          await expect(operation).rejects.toMatchObject({
            code: "revision_conflict",
          });
          expect(ledger.getOperation(input.operationId)?.state).toBe(
            "conflict",
          );
          expect(
            await coordinator.readVault(() => readdir(vaultRoot)),
          ).toContain("notes");
        },
        {
          writeFileTempSyncedBarrier: async () => {
            if (change === "replace") {
              await rename(folder, folder + "-moved");
              await writeFile(folder, "external");
              return;
            }
            for (const item of await readdir(folder))
              await rm(join(folder, item));
          },
        },
      );
    },
  );

  test.each(["mkdir", "duplicate"])(
    "losing a directory before %s leaves the Vault readable",
    async (action) => {
      await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
        const folder = join(vaultRoot, "notes");
        await mkdir(folder);
        const record = ledger.recordPending.bind(ledger);
        ledger.recordPending = (pending) => {
          const result = record(pending);
          renameSync(folder, join(vaultRoot, "moved"));
          return result;
        };
        const operation =
          action === "mkdir"
            ? coordinator.createDirectory({ ...input, path: "notes/new" })
            : coordinator.duplicateEntry({
                ...input,
                sourcePath: "notes",
                destinationPath: "copy",
              });
        await expect(operation).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(ledger.getOperation(input.operationId)?.state).toBe("conflict");
        expect(await coordinator.readVault(() => readdir(vaultRoot))).toEqual([
          "moved",
        ]);
      });
    },
  );

  test("losing only the temporary file before publication leaves the Vault usable", async () => {
    let root = "";
    let interrupt = true;
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        root = vaultRoot;
        const file = {
          ...input,
          path: "note.html",
          baseRevision: revision("old"),
          content: "new",
        };
        await writeFile(join(root, file.path), "old");
        await writeFile(join(root, "other.txt"), "unrelated");
        await expect(coordinator.saveText(file)).rejects.toMatchObject({
          code: "revision_conflict",
        });
        expect(
          await coordinator.readVault(() =>
            readFile(join(root, "other.txt"), "utf8"),
          ),
        ).toBe("unrelated");
        expect(await readFile(join(root, file.path), "utf8")).toBe("old");
        expect(ledger.getOperation(input.operationId)?.state).toBe("conflict");
        await coordinator.saveText({ ...file, operationId: "retry" });
        expect(await readFile(join(root, file.path), "utf8")).toBe("new");
      },
      {
        writeFileTempSyncedBarrier: async () => {
          if (!interrupt) return;
          interrupt = false;
          const name = (await readdir(root)).find((item) =>
            item.startsWith(".slate-tmp-"),
          );
          if (!name) throw new Error("missing temporary file");
          await rm(join(root, name));
        },
      },
    );
  });

  test("recovers a published file when its temporary name disappears during cleanup", async () => {
    let root = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot }) => {
        root = vaultRoot;
        const file = { ...input, path: "note.html", content: "published" };
        await expect(coordinator.createFile(file)).rejects.toThrow();
        expect(ledger.getOperation(input.operationId)?.state).toBe("pending");
        await recoverPendingChanges(coordinator);
        expect((await coordinator.createFile(file)).replayed).toBe(true);
        expect(await readFile(join(root, file.path), "utf8")).toBe(
          file.content,
        );
      },
      {
        writeFileTempSyncedBarrier: async () => {
          const [name] = await readdir(root);
          if (!name) throw new Error("missing temporary file");
          const temp = join(root, name);
          await rename(temp, join(root, "note.html"));
          await rm(temp);
        },
      },
    );
  });

  test("reports an outside deletion before recording a move as a conflict", async () => {
    await withCoordinator(async ({ coordinator, ledger, vaultRoot }) => {
      const publish = coordinator.completePublishedEntry.bind(coordinator);
      coordinator.completePublishedEntry = async (...args) => {
        await rm(join(vaultRoot, "moved.txt"));
        return publish(...args);
      };
      await writeFile(join(vaultRoot, "note.txt"), "original");
      await expect(
        coordinator.moveEntry({
          ...audit,
          operationId: "deleted",
          sourcePath: "note.txt",
          destinationPath: "moved.txt",
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
      expect(ledger.getOperation("deleted")?.state).toBe("conflict");
      expect(await coordinator.readVault(() => readdir(vaultRoot))).toEqual([]);
    });
  });

  test("rechecks a disconnected Vault before recovering the pending operation", async () => {
    let root = "";
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        root = vaultRoot;
        await expect(
          coordinator.createDirectory({
            ...audit,
            operationId: "folder",
            path: "folder",
          }),
        ).rejects.toThrow();
        const restarted = new ChangeCoordinator({
          vaultRoot,
          stateRoot,
          ledger,
        });
        await expect(recoverPendingChanges(restarted)).rejects.toThrow(
          "vault_unavailable",
        );
        expect(ledger.getOperation("folder")?.state).toBe("pending");
        await rename(`${root}-offline`, root);
        expect((await recoverPendingChanges(restarted)).finalized).toEqual([
          "folder",
        ]);
        expect(await readdir(vaultRoot)).toEqual(["folder"]);
      },
      { createDirectoryCommitBarrier: () => rename(root, `${root}-offline`) },
    );
  });

  test("a disconnected batch trash copy never becomes a completed child", async () => {
    await withCoordinator(
      async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
        await writeFile(join(vaultRoot, "first.txt"), "first");
        await writeFile(join(vaultRoot, "second.txt"), "second");
        const child = "batch:trash:1";
        const update = ledger.updatePendingPayload.bind(ledger);
        const spy = spyOn(ledger, "updatePendingPayload").mockImplementation(
          (id, payload) => {
            update(id, payload);
            if (id === child && payload.trashPhase === "copy_in_progress") {
              renameSync(vaultRoot, `${vaultRoot}-offline`);
              throw Object.assign(new Error("disconnected"), { code: "EIO" });
            }
          },
        );
        try {
          await expect(
            coordinator.trashEntries({
              ...audit,
              operationId: "batch",
              items: [{ path: "first.txt" }, { path: "second.txt" }],
            }),
          ).rejects.toThrow();
        } finally {
          spy.mockRestore();
        }
        expect(ledger.getOperation(child)?.state).toBe("pending");
        expect(ledger.getOperation("batch")?.state).toBe("pending");
        await rename(`${vaultRoot}-offline`, vaultRoot);
        const restarted = new ChangeCoordinator({
          vaultRoot,
          stateRoot,
          ledger,
        });
        await recoverPendingChanges(restarted);
        expect(ledger.getOperation(child)?.state).toBe("conflict");
        expect(ledger.listPending()).toEqual([]);
        expect(await readFile(join(vaultRoot, "first.txt"), "utf8")).toBe(
          "first",
        );
        expect(await readFile(join(vaultRoot, "second.txt"), "utf8")).toBe(
          "second",
        );
        expect(
          (await restarted.listTrash()).items.some(
            (item) => item.originalPath === "second.txt",
          ),
        ).toBe(false);
      },
      { forceTrashCopyFallback: true },
    );
  });

  for (const kind of ["trash", "restore", "purge"])
    test.skipIf(process.getuid?.() === 0)(
      `resumes ${kind} without publishing a partially removed folder`,
      async () => {
        await withCoordinator(
          async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
            const folder = join(vaultRoot, "folder");
            await mkdir(join(folder, "locked"), { recursive: true });
            await writeFile(join(folder, "sibling.txt"), "sibling");
            await writeFile(join(folder, "locked/note.txt"), "keep");
            const item =
              kind === "trash"
                ? undefined
                : await coordinator.trashEntry({
                    ...audit,
                    operationId: "first",
                    path: "folder",
                  });
            const source = item
              ? join(stateRoot, "trash", item.trashId ?? "")
              : folder;
            const update = ledger.updatePendingPayload.bind(ledger);
            let locked = "";
            ledger.updatePendingPayload = (id, payload) => {
              update(id, payload);
              if (payload[`${kind}Phase`] !== "purge_in_progress") return;
              const staged =
                kind === "trash"
                  ? join(vaultRoot, String(payload.tombstonePath))
                  : join(stateRoot, ledger.getOperation(id)?.tempPath ?? "");
              unlinkSync(join(staged, "sibling.txt"));
              locked = join(staged, "locked");
              chmodSync(locked, 0o500);
            };
            const request = {
              ...input,
              trashId: item?.trashId ?? "",
              baseRevision: item?.revision ?? "",
            };
            try {
              const operation =
                kind === "trash"
                  ? coordinator.trashEntry({ ...input, path: "folder" })
                  : kind === "restore"
                    ? coordinator.restoreTrash(request)
                    : coordinator.purgeTrash(request);
              await expect(operation).rejects.toThrow();
              expect(ledger.getOperation(input.operationId)?.state).toBe(
                "pending",
              );
              await expect(lstat(source)).rejects.toMatchObject({
                code: "ENOENT",
              });
              await expect(
                recoverPendingChanges(coordinator),
              ).rejects.toThrow();
              expect(ledger.getOperation(input.operationId)?.state).toBe(
                "pending",
              );
            } finally {
              if (locked)
                await chmod(locked, 0o700).catch(() =>
                  chmod(join(source, "locked"), 0o700),
                );
            }
            const restarted = new ChangeCoordinator({
              vaultRoot,
              stateRoot,
              ledger,
            });
            expect((await recoverPendingChanges(restarted)).finalized).toEqual([
              input.operationId,
            ]);
            const trash = (await restarted.listTrash()).items;
            if (kind === "trash") expect(trash[0]?.originalPath).toBe("folder");
            else expect(trash).toEqual([]);
            if (kind !== "purge") {
              const copy =
                kind === "trash"
                  ? join(stateRoot, "trash", trash[0]?.trashId ?? "")
                  : folder;
              expect(await readFile(join(copy, "sibling.txt"), "utf8")).toBe(
                "sibling",
              );
              expect(
                await readFile(join(copy, "locked/note.txt"), "utf8"),
              ).toBe("keep");
            }
          },
          { forceTrashCopyFallback: true, forceRestoreCopyFallback: true },
        );
      },
    );

  for (const restart of [false, true])
    test.skipIf(process.getuid?.() === 0)(
      `preserves both copies after trash cleanup is refused (restart=${restart})`,
      async () => {
        let locked = "";
        await withCoordinator(
          async ({ coordinator, ledger, vaultRoot, stateRoot }) => {
            locked = join(vaultRoot, "folder/locked");
            await mkdir(locked, { recursive: true });
            await writeFile(join(locked, "note.txt"), "keep");
            if (restart) {
              const update = ledger.updatePendingPayload.bind(ledger);
              ledger.updatePendingPayload = (id, payload) => {
                update(id, payload);
                if (payload.trashPhase === "purge_in_progress")
                  throw new Error("stopped");
              };
            }
            try {
              await expect(
                coordinator.trashEntry({
                  ...audit,
                  operationId: "denied",
                  path: "folder",
                }),
              ).rejects.toThrow();
              if (restart) {
                expect(ledger.getOperation("denied")?.state).toBe("pending");
                const restarted = new ChangeCoordinator({
                  vaultRoot,
                  stateRoot,
                  ledger,
                });
                expect(
                  (await recoverPendingChanges(restarted)).conflicts,
                ).toEqual(["denied"]);
              }
              expect(ledger.getOperation("denied")?.state).toBe("conflict");
              expect(await readFile(join(locked, "note.txt"), "utf8")).toBe(
                "keep",
              );
              const trashPath = ledger.getOperation("denied")?.trashPath ?? "";
              expect(
                await readFile(
                  join(stateRoot, trashPath, "locked/note.txt"),
                  "utf8",
                ),
              ).toBe("keep");
              await recoverPendingChanges(coordinator);
              expect(
                await coordinator.readVault(() => readdir(vaultRoot)),
              ).toEqual(["folder"]);
            } finally {
              for (const path of await readdir(vaultRoot))
                await chmod(join(vaultRoot, path, "locked"), 0o700);
            }
          },
          {
            forceTrashCopyFallback: true,
            trashCopyReadyBarrier: () => chmod(locked, 0o500),
          },
        );
      },
    );
});
