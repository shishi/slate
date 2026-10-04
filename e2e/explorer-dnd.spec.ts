import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const batchPaths = [
  "batch-one.txt",
  "batch-two.txt",
  "web/batch-one.txt",
  "web/batch-two.txt",
].map((path) => resolve(process.cwd(), "data/e2e-vault", path));

test.beforeEach(async () => {
  await Promise.all([
    writeFile(batchPaths[0] as string, "batch one"),
    writeFile(batchPaths[1] as string, "batch two"),
  ]);
});

test.afterEach(async () => {
  await Promise.all(
    batchPaths.map((path) => rm(path, { force: true, recursive: true })),
  );
});

test("moves a file by dropping it on an Explorer directory", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");

  const source = page.getByRole("treeitem", { name: "note.md" });
  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  await source.dragTo(directory.locator(":scope > .tree-entry-label"));

  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "note.md" }),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: "名前変更・移動" }),
  ).toHaveCount(0);
});

test("moves a multi-selection together by dragging one selected entry", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");

  const first = page.getByRole("treeitem", {
    name: "batch-one.txt",
    exact: true,
  });
  const second = page.getByRole("treeitem", {
    name: "batch-two.txt",
    exact: true,
  });
  await first.click({ modifiers: ["Control"] });
  await second.click({ modifiers: ["Control"] });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(second).toHaveAttribute("aria-selected", "true");

  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  await second.dragTo(directory.locator(":scope > .tree-entry-label"));

  const dialog = page.getByRole("dialog", { name: "2項目を移動" });
  await expect(
    dialog.getByRole("textbox", { name: "移動先ディレクトリ" }),
  ).toHaveValue("web");
  await dialog.getByRole("button", { name: "2項目を移動" }).click();

  await expect(
    directory.getByRole("treeitem", { name: "batch-one.txt", exact: true }),
  ).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "移動を元に戻す" }).click();

  await expect(
    page.getByRole("treeitem", { name: "batch-one.txt", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "batch-one.txt", exact: true }),
  ).toHaveCount(0);
  await expect(
    directory.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toHaveCount(0);
});

for (const { collision, chain, trash, draft } of [
  { collision: false, chain: false, trash: false, draft: false },
  { collision: true, chain: false, trash: false, draft: false },
  { collision: false, chain: true, trash: false, draft: false },
  { collision: false, chain: true, trash: true, draft: false },
  { collision: false, chain: false, trash: false, draft: true },
]) {
  test(`renames a cached folder offline and ${collision ? "cancels after a destination collision" : trash ? "synchronizes chained renames followed by Trash with Undo" : draft ? "saves a durable draft before moving with Undo" : chain ? "synchronizes chained renames with Undo after reload" : "synchronizes reference changes with Undo after reload"}`, async ({
    page,
    context,
    request,
  }) => {
    const root = resolve(process.cwd(), "data/e2e-vault");
    const source = `offline-move-${collision}-${chain}`;
    const intermediate = `${source}-renamed`;
    const destination = chain ? `${source}-final` : intermediate;
    const referencePath = `${source}-reference.md`;
    const raw = Buffer.concat([
      Buffer.from([255, 254]),
      Buffer.from("<p>original\r\n</p>\r\n", "utf16le"),
    ]);
    const draftContent = "<p>durable draft\r\n</p>\r\n";
    const expectedRaw = draft
      ? Buffer.concat([
          Buffer.from([255, 254]),
          Buffer.from(draftContent, "utf16le"),
        ])
      : raw;
    const binary = Buffer.from([0, 255, 12]);
    const target = Buffer.from([128, 47, 120]);
    try {
      await mkdir(resolve(root, `${source}/empty`), { recursive: true });
      await writeFile(resolve(root, `${source}/raw.html`), raw);
      await writeFile(resolve(root, `${source}/data.bin`), binary);
      await symlink(target, resolve(root, `${source}/link`));
      await writeFile(
        resolve(root, referencePath),
        `[raw](${source}/raw.html)\n`,
      );
      await page.goto("/");
      await page.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
      );
      await expect(
        page.getByRole("treeitem", { name: source, exact: true }),
      ).toBeVisible();
      await page.waitForFunction(async (source) => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const opening = indexedDB.open("slate");
          opening.onsuccess = () => resolve(opening.result);
          opening.onerror = () => reject(opening.error);
        });
        try {
          return await new Promise<boolean>((resolve, reject) => {
            const reading = database
              .transaction("replica")
              .objectStore("replica")
              .getAll();
            reading.onsuccess = () =>
              resolve(
                [
                  `${source}/raw.html`,
                  `${source}/data.bin`,
                  `${source}-reference.md`,
                ].every((path) =>
                  reading.result.some(
                    (entry) =>
                      entry.path === path && entry.synced && !entry.onlineOnly,
                  ),
                ),
              );
            reading.onerror = () => reject(reading.error);
          });
        } finally {
          database.close();
        }
      }, source);
      await context.setOffline(true);
      if (draft)
        await page.evaluate(
          async ({ path, baseRevision, content }) => {
            const database = await new Promise<IDBDatabase>((resolve) => {
              const opening = indexedDB.open("slate");
              opening.onsuccess = () => resolve(opening.result);
            });
            try {
              await new Promise<void>((resolve, reject) => {
                const transaction = database.transaction("drafts", "readwrite");
                transaction.objectStore("drafts").put({
                  path,
                  baseRevision,
                  content,
                  revision: 1,
                  updatedAt: Date.now(),
                });
                transaction.oncomplete = () => resolve();
                transaction.onerror = () => reject(transaction.error);
              });
            } finally {
              database.close();
            }
          },
          {
            path: `${source}/raw.html`,
            baseRevision: createHash("sha256").update(raw).digest("hex"),
            content: draftContent,
          },
        );
      await page
        .getByRole("treeitem", { name: source, exact: true })
        .locator(":scope > .tree-entry-label")
        .click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "名前変更・移動", exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: "名前変更・移動" });
      await dialog.getByRole("textbox").fill(intermediate);
      await dialog.getByRole("button", { name: "移動", exact: true }).click();
      await dialog
        .getByRole("button", { name: "リンクを更新して移動", exact: true })
        .click();
      await expect(
        page.getByRole("treeitem", { name: intermediate, exact: true }),
      ).toBeVisible();
      if (chain) {
        await page
          .getByRole("treeitem", { name: intermediate, exact: true })
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "名前変更・移動", exact: true })
          .click();
        await dialog.getByRole("textbox").fill(destination);
        await dialog.getByRole("button", { name: "移動", exact: true }).click();
        await dialog
          .getByRole("button", { name: "リンクを更新して移動", exact: true })
          .click();
      }
      await expect(
        page.getByRole("treeitem", { name: destination, exact: true }),
      ).toBeVisible();
      if (trash) {
        const folder = page.getByRole("treeitem", {
          name: destination,
          exact: true,
        });
        await folder
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "ディレクトリを作成", exact: true })
          .click();
        await page
          .getByRole("textbox", { name: "新しいディレクトリのパス" })
          .fill(`${destination}/created`);
        await page.getByRole("button", { name: "作成", exact: true }).click();
        await expect(
          page.getByRole("dialog", { name: "ディレクトリを作成", exact: true }),
        ).toBeHidden();
        await folder
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "ファイルを作成", exact: true })
          .click();
        await page
          .getByRole("textbox", { name: "新しいファイルのパス" })
          .fill(`${destination}/created/new.html`);
        await page.getByRole("button", { name: "作成", exact: true }).click();
        await expect(
          page.getByRole("dialog", { name: "ファイルを作成", exact: true }),
        ).toBeHidden();
        await folder
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", {
            name: "ファイルをアップロード",
            exact: true,
          })
          .click();
        await page
          .getByLabel("Explorerへファイルをアップロード")
          .setInputFiles([
            {
              name: "extra.bin",
              mimeType: "application/octet-stream",
              buffer: binary,
            },
          ]);
        await expect(
          folder.getByRole("treeitem", { name: "extra.bin", exact: true }),
        ).toBeVisible();
        await folder
          .getByRole("treeitem", { name: "raw.html", exact: true })
          .click({ button: "right" });
        await page.getByRole("menuitem", { name: "複製", exact: true }).click();
        await page
          .getByRole("textbox", { name: "複製先のパス" })
          .fill(`${destination}/raw-copy.html`);
        await page
          .getByRole("dialog", { name: "複製", exact: true })
          .getByRole("button", { name: "複製", exact: true })
          .click();
        await expect(
          page.getByText("複製を端末に保持しました。再接続後に同期します。", {
            exact: true,
          }),
        ).toBeVisible();
        await page
          .getByRole("treeitem", { name: destination, exact: true })
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "Trashへ移動", exact: true })
          .click();
        await page
          .getByRole("button", { name: "Trashへ移動する", exact: true })
          .click();
        await expect(
          page.getByText(/元に戻せる操作: Trashへの移動/),
        ).toBeVisible();
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toHaveCount(0);
      }
      await page.reload();
      if (trash)
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toHaveCount(0);
      else {
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "移動を元に戻す", exact: true }),
        ).toBeVisible();
      }
      if (collision) {
        await mkdir(resolve(root, destination));
        await writeFile(
          resolve(root, `${destination}/server-only.txt`),
          "server survives\n",
        );
      }
      await context.setOffline(false);
      if (collision) {
        await expect(
          page.getByText(
            "移動元・参照元・移動先が変わったため、移動を同期できません。端末の内容は保持しています。",
            { exact: true },
          ),
        ).toBeVisible();
      } else if (trash) {
        await expect(
          page.getByText("Trashへ移動しました。", { exact: true }),
        ).toBeVisible();
        expect(
          (
            await request.get(
              `/api/v1/files?path=${encodeURIComponent(`${destination}/raw.html`)}`,
            )
          ).status(),
        ).toBe(404);
      } else {
        await expect
          .poll(async () =>
            (
              await request.get(
                `/api/v1/files?path=${encodeURIComponent(`${destination}/raw.html`)}`,
              )
            ).status(),
          )
          .toBe(200);
        expect(
          await readFile(resolve(root, `${destination}/raw.html`)),
        ).toEqual(expectedRaw);
        expect(
          await readFile(resolve(root, `${destination}/data.bin`)),
        ).toEqual(binary);
        expect(
          await readlink(resolve(root, `${destination}/link`), {
            encoding: "buffer",
          }),
        ).toEqual(target);
        expect(await readFile(resolve(root, referencePath), "utf8")).toContain(
          `[raw](${destination}/raw.html)`,
        );
        await expect
          .poll(async () =>
            page.evaluate(async () => {
              const database = await new Promise<IDBDatabase>((resolve) => {
                const opening = indexedDB.open("slate");
                opening.onsuccess = () => resolve(opening.result);
              });
              try {
                return await new Promise<number>((resolve) => {
                  const reading = database
                    .transaction("moveIntents")
                    .objectStore("moveIntents")
                    .count();
                  reading.onsuccess = () => resolve(reading.result);
                });
              } finally {
                database.close();
              }
            }),
          )
          .toBe(0);
      }
      await page
        .getByRole("button", {
          name: trash ? "ファイル操作を元に戻す" : "移動を元に戻す",
          exact: true,
        })
        .click();
      const restored = trash ? destination : chain ? intermediate : source;
      await expect(
        page.getByRole("treeitem", { name: restored, exact: true }),
      ).toBeVisible();
      expect(await readFile(resolve(root, `${restored}/raw.html`))).toEqual(
        expectedRaw,
      );
      expect(await readFile(resolve(root, `${restored}/data.bin`))).toEqual(
        binary,
      );
      expect(
        await readlink(resolve(root, `${restored}/link`), {
          encoding: "buffer",
        }),
      ).toEqual(target);
      if (trash) {
        expect(await readFile(resolve(root, `${restored}/extra.bin`))).toEqual(
          binary,
        );
        expect(
          await readFile(resolve(root, `${restored}/raw-copy.html`)),
        ).toEqual(raw);
        expect(
          (
            await request.get(
              `/api/v1/files?path=${encodeURIComponent(`${restored}/created/new.html`)}`,
            )
          ).status(),
        ).toBe(200);
      }
      expect(await readFile(resolve(root, referencePath), "utf8")).toContain(
        `[raw](${restored}/raw.html)`,
      );
      if (collision)
        expect(
          await readFile(
            resolve(root, `${destination}/server-only.txt`),
            "utf8",
          ),
        ).toBe("server survives\n");
    } finally {
      await context.setOffline(false);
      for (const path of [source, intermediate, destination, referencePath])
        await rm(resolve(root, path), { recursive: true, force: true });
    }
  });
}

test("moves an offline-created folder after its pending uploads and preserves raw bytes", async ({
  page,
  context,
  request,
}) => {
  const root = resolve(process.cwd(), "data/e2e-vault");
  const source = "pending-offline-move";
  const destination = `${source}-renamed`;
  const raw = Buffer.concat([
    Buffer.from([255, 254]),
    Buffer.from("<p>pending\r\ntext</p>\r\n", "utf16le"),
  ]);
  const binary = Buffer.from([0, 255, 128]);
  try {
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await expect(page.getByRole("region", { name: "Explorer" })).toBeVisible();
    // Settings are cached after initial replication, so wait for that publication.
    await page.waitForFunction(async () => {
      const database = await new Promise<IDBDatabase>((resolve) => {
        const opening = indexedDB.open("slate");
        opening.onsuccess = () => resolve(opening.result);
      });
      try {
        return await new Promise<boolean>((resolve) => {
          const reading = database
            .transaction("settings")
            .objectStore("settings")
            .get("autoUpdateLinks");
          reading.onsuccess = () => resolve(!!reading.result);
        });
      } finally {
        database.close();
      }
    });
    await context.setOffline(true);
    const explorer = page.getByRole("region", { name: "Explorer" });
    await explorer.focus();
    await explorer.press("Shift+F10");
    await page
      .getByRole("menuitem", { name: "ディレクトリを作成", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "新しいディレクトリのパス" })
      .fill(source);
    await page.getByRole("button", { name: "作成", exact: true }).click();
    const folder = page.getByRole("treeitem", { name: source, exact: true });
    await folder
      .locator(":scope > .tree-entry-label")
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "ファイルをアップロード", exact: true })
      .click();
    await page.getByLabel("Explorerへファイルをアップロード").setInputFiles([
      { name: "note.html", mimeType: "text/html", buffer: raw },
      {
        name: "data.bin",
        mimeType: "application/octet-stream",
        buffer: binary,
      },
    ]);
    await expect(
      folder.getByRole("treeitem", { name: "note.html", exact: true }),
    ).toBeVisible();
    await folder
      .locator(":scope > .tree-entry-label")
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "名前変更・移動", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "名前変更・移動" });
    await dialog.getByRole("textbox").fill(destination);
    await dialog.getByRole("button", { name: "移動", exact: true }).click();
    await expect(
      page.getByRole("treeitem", { name: destination, exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("treeitem", { name: destination, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("treeitem", { name: source, exact: true }),
    ).toHaveCount(0);
    await context.setOffline(false);
    await expect
      .poll(async () =>
        (
          await request.get(`/api/v1/files?path=${destination}/note.html`)
        ).status(),
      )
      .toBe(200);
    expect(await readFile(resolve(root, `${destination}/note.html`))).toEqual(
      raw,
    );
    expect(await readFile(resolve(root, `${destination}/data.bin`))).toEqual(
      binary,
    );
    await page
      .getByRole("button", { name: "移動を元に戻す", exact: true })
      .click();
    await expect(
      page.getByRole("treeitem", { name: source, exact: true }),
    ).toBeVisible();
    expect(await readFile(resolve(root, `${source}/note.html`))).toEqual(raw);
    expect(await readFile(resolve(root, `${source}/data.bin`))).toEqual(binary);
  } finally {
    await context.setOffline(false);
    for (const path of [source, destination])
      await rm(resolve(root, path), { recursive: true, force: true });
  }
});
