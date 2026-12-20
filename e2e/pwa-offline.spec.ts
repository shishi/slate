import { readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { reportTiming } from "../shared/test-timing";

import { copyFilesToLegacyVault } from "./legacy-local-vault";

test("recovers a genuinely blocked database upgrade after bounded retries without losing drafts or pending edits", async ({
  page,
  context,
}) => {
  const path = "blocked-startup.txt";
  const content =
    "unsynchronized first line\n日本語の本文\nlast line survives\n";
  const draftPath = "blocked-draft.txt";
  const draftContent =
    "draft before enqueue\n別の下書き全文\nlast draft line\n";
  const file = resolve("data/e2e-vault", path);
  const draftFile = resolve("data/e2e-vault", draftPath);
  await writeFile(draftFile, "original draft baseline\n");
  await writeFile(file, "original before offline edit\n");
  let holder: Awaited<ReturnType<typeof context.newPage>> | undefined;
  try {
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await page
      .getByRole("treeitem", { name: draftPath, exact: true })
      .press("Enter");
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveText("original draft baseline");
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).toHaveText("original before offline edit");
    await context.setOffline(true);
    await editor.fill(content);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    holder = await context.newPage();
    await holder.route("**/activity?database-holder", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Database connection holder</title>",
      }),
    );
    await holder.goto("/activity?database-holder");
    await page.goto("about:blank");
    await copyFilesToLegacyVault(holder);
    const before = await holder.evaluate(
      async ({ path, draftPath, draftContent }) => {
        const opening = indexedDB.open("slate");
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          opening.onsuccess = () => resolve(opening.result);
          opening.onerror = () => reject(opening.error);
        });
        const stores = await Promise.all(
          Array.from(database.objectStoreNames)
            .filter(
              (name) =>
                !["byteSnapshots", "fileContents", "localFiles"].includes(name),
            )
            .map(async (name) => {
              const tx = database.transaction(name);
              const store = tx.objectStore(name);
              const records = await new Promise<unknown[]>(
                (resolve, reject) => {
                  const reading = store.getAll();
                  reading.onsuccess = () => resolve(reading.result);
                  reading.onerror = () => reject(reading.error);
                },
              );
              return { name, keyPath: store.keyPath, records };
            }),
        );
        const replica = stores.find((store) => store.name === "replica")
          ?.records as { path: string; revision: string }[];
        const draftStore = stores.find((store) => store.name === "drafts");
        if (!draftStore) throw new Error("missing legacy draft store");
        const baseRevision = replica.find(
          (record) => record.path === draftPath,
        )?.revision;
        if (!baseRevision) throw new Error("missing draft baseline replica");
        // A legacy fixture carries an unsent draft separately from the edit already queued through the UI.
        draftStore.records.push({
          path: draftPath,
          content: draftContent,
          baseRevision,
          revision: 1,
          updatedAt: Date.now(),
        });
        database.close();
        await new Promise<void>((resolve, reject) => {
          const deleting = indexedDB.deleteDatabase("slate");
          deleting.onsuccess = () => resolve();
          deleting.onerror = () => reject(deleting.error);
        });
        const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
          const creating = indexedDB.open("slate", 4);
          creating.onupgradeneeded = () => {
            for (const store of stores) {
              const target = creating.result.createObjectStore(store.name, {
                keyPath: store.keyPath ?? undefined,
              });
              for (const record of store.records) target.put(record);
            }
          };
          creating.onsuccess = () => resolve(creating.result);
          creating.onerror = () => reject(creating.error);
        });
        // A legacy tab keeps its real connection open when the new application requests an upgrade.
        legacy.onversionchange = () => {};
        Object.assign(window, { heldDatabase: legacy });
        const values = (name: string) =>
          stores.find((store) => store.name === name)?.records as {
            path?: string;
            content?: string;
          }[];
        return {
          draft: values("drafts").find((record) => record.path === draftPath)
            ?.content,
          pending: values("pendingOperations")
            .filter((record) => record.path === path)
            .map((record) => record.content),
        };
      },
      { path, draftPath, draftContent },
    );
    expect(before.draft).toBe(draftContent);
    expect(before.pending).toContain(content);
    const started = performance.now();
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const error = page.getByText(
      "別の Slate タブを閉じてから再試行してください。",
      { exact: true },
    );
    await expect(error).toBeVisible();
    reportTiming("migration blocked", performance.now() - started, 2000);
    const retry = page.getByRole("button", { name: "再試行", exact: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retryStarted = performance.now();
      await retry.click();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(error).toBeVisible();
      await expect(retry).toBeEnabled();
      reportTiming(
        "migration retry blocked",
        performance.now() - retryStarted,
        2000,
      );
      await expect(
        page.getByText("ファイル一覧を読み込み中", { exact: true }),
      ).toHaveCount(0);
    }
    await holder.close();
    holder = undefined;
    const retryStarted = performance.now();
    await retry.click();
    await expect(
      page.getByRole("treeitem", { name: path, exact: true }),
    ).toBeVisible();
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await expect
      .poll(async () =>
        (await editor.locator(".cm-line").allTextContents()).join("\n"),
      )
      .toBe(content);
    reportTiming("migration retry", performance.now() - retryStarted, 2000);
    await expect(error).toHaveCount(0);
    await page
      .getByRole("treeitem", { name: draftPath, exact: true })
      .press("Enter");
    await expect
      .poll(async () =>
        (await editor.locator(".cm-line").allTextContents()).join("\n"),
      )
      .toBe(draftContent);
    const after = await page.evaluate(
      async (paths) => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const opening = indexedDB.open("slate");
          opening.onsuccess = () => resolve(opening.result);
          opening.onerror = () => reject(opening.error);
        });
        try {
          const read = (store: string) =>
            new Promise<{ path?: string; content?: string }[]>(
              (resolve, reject) => {
                const reading = database
                  .transaction(store)
                  .objectStore(store)
                  .getAll();
                reading.onsuccess = () => resolve(reading.result);
                reading.onerror = () => reject(reading.error);
              },
            );
          return [
            ...(await read("drafts")),
            ...(await read("pendingOperations")),
          ]
            .filter((record) => record.path && paths.includes(record.path))
            .map((record) => ({ path: record.path, content: record.content }));
        } finally {
          database.close();
        }
      },
      [path, draftPath],
    );
    expect(after).toEqual(
      expect.arrayContaining([
        { path, content },
        { path: draftPath, content: draftContent },
      ]),
    );
    await context.setOffline(false);
    await expect.poll(() => readFile(file, "utf8")).toBe(content);
    await expect.poll(() => readFile(draftFile, "utf8")).toBe(draftContent);
  } finally {
    await holder?.close();
    await context.setOffline(false);
    await rm(file, { force: true });
    await rm(draftFile, { force: true });
  }
});

for (const delayed of [false, true]) {
  test(`uses cached files while online API responses ${delayed ? "arrive after at least three seconds" : "never arrive"}, retaining edits through reload and reconnect`, async ({
    page,
    context,
  }) => {
    const firstPath = `weak-connection-${delayed}-first.md`;
    const secondPath = `weak-connection-${delayed}-second.md`;
    const first = resolve("data/e2e-vault", firstPath);
    const second = resolve("data/e2e-vault", secondPath);
    const release = Promise.withResolvers<void>();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    const firstEntry = page.getByRole("treeitem", {
      name: firstPath,
      exact: true,
    });
    const secondEntry = page.getByRole("treeitem", {
      name: secondPath,
      exact: true,
    });
    await writeFile(first, "# First cached note\n");
    await writeFile(second, "# Second cached note\n");
    try {
      await page.goto("/");
      await firstEntry.press("Enter");
      await expect(editor).toContainText("First cached note");
      await secondEntry.press("Enter");
      await expect(editor).toContainText("Second cached note");
      await page.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
      );
      await expect(
        page.getByRole("button", { name: "Vault 全体を同期", exact: true }),
      ).toBeEnabled();
      await page.route("**/api/v1/**", async (route) => {
        if (delayed) {
          await Promise.all([
            release.promise,
            new Promise((resolve) => setTimeout(resolve, 3000)),
          ]);
          await route.continue().catch(() => {});
        } else {
          await release.promise;
          await route.abort().catch(() => {});
        }
      });
      expect(await page.evaluate(() => navigator.onLine)).toBe(true);
      let started = Date.now();
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(firstEntry).toBeVisible();
      reportTiming("load cached tree", Date.now() - started, 2000);
      started = Date.now();
      await firstEntry.press("Enter");
      await expect(editor).toContainText("First cached note");
      reportTiming("open cached file", Date.now() - started, 2000);
      await editor.fill("# Edited while the connection is unresponsive\n");
      started = Date.now();
      await secondEntry.press("Enter");
      await expect(editor).toContainText("Second cached note");
      reportTiming("switch cached file", Date.now() - started, 2000);
      await firstEntry.press("Enter");
      await expect(editor).toContainText("Edited while the connection");
      started = Date.now();
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(editor).toContainText("Edited while the connection");
      reportTiming("reload cached edit", Date.now() - started, 2000);
      release.resolve();
      await page.unroute("**/api/v1/**");
      await context.setOffline(true);
      await context.setOffline(false);
      await expect
        .poll(() => readFile(first, "utf8"), { timeout: 15_000 })
        .toContain("Edited while the connection is unresponsive");
      await expect(page.locator(".save-state-current")).toHaveText("同期済み");
    } finally {
      release.resolve();
      await context.setOffline(false);
      await rm(first, { force: true });
      await rm(second, { force: true });
    }
  });
}

test("edits during startup downloads and manually refreshes offline files", async ({
  page,
  context,
}) => {
  const fast = resolve("data/e2e-vault/background-fast.md");
  const slow = resolve("data/e2e-vault/background-slow.md");
  const unavailable = resolve("data/e2e-vault/unavailable.md");
  const smbPending = resolve("data/e2e-vault/.__smb0006");
  const release = Promise.withResolvers<void>();
  let waiting = false;
  let readFailure = true;
  let smbRequests = 0;
  await writeFile(fast, "# Fast\n");
  await writeFile(slow, "# Before\n");
  await writeFile(unavailable, "Recovered file\n");
  await writeFile(smbPending, "pending deletion");
  await page.route("**/api/v1/files?path=.__smb0006", async (route) => {
    smbRequests += 1;
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ code: "vault_unavailable" }),
    });
  });
  await page.route("**/api/v1/files?path=unavailable.md", async (route) => {
    if (readFailure)
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "vault_unavailable" }),
      });
    else await route.continue();
  });
  await page.route("**/api/v1/files?path=background-slow.md", async (route) => {
    waiting = true;
    await release.promise;
    await route.continue();
  });
  try {
    await page.goto("/");
    await expect.poll(() => waiting).toBe(true);
    const popup = page.getByRole("dialog", { name: "Vault 全体の同期" });
    await expect(popup).toHaveCount(0);
    const workspaceBefore = await page
      .locator(".workspace-layout")
      .boundingBox();
    await page
      .getByRole("button", { name: "Vault 全体を同期中", exact: true })
      .click();
    await expect(popup).toBeVisible();
    expect((await page.locator(".workspace-layout").boundingBox())?.y).toBe(
      workspaceBefore?.y,
    );
    await popup.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(popup).toHaveCount(0);
    await page
      .getByRole("treeitem", { name: "background-fast.md", exact: true })
      .press("Enter");
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await editor.fill("# Edited during download\n");
    await expect
      .poll(() => readFile(fast, "utf8"))
      .toContain("Edited during download");
    release.resolve();
    const sync = page.getByRole("button", {
      name: "Vault 全体を同期",
      exact: true,
    });
    await expect(sync).toBeEnabled();
    await expect(
      page.getByRole("status", { name: "Vault 全体の同期" }),
    ).toHaveCount(0);
    await sync.click();
    await expect(sync).toBeVisible();
    await expect(
      page.getByRole("status", { name: "Vault 全体の同期" }),
    ).toContainText("一部のファイルを取得できませんでした");
    await page.getByText("取得できなかったファイル", { exact: true }).click();
    await expect(
      page.locator(".vault-sync-status").getByRole("listitem"),
    ).toHaveText(["unavailable.md"]);
    expect(smbRequests).toBe(0);
    await expect(
      page.getByRole("treeitem", { name: ".__smb0006", exact: true }),
    ).toHaveCount(0);
    await popup.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(popup).toHaveCount(0);
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await context.setOffline(true);
    await page
      .getByRole("treeitem", { name: "background-slow.md", exact: true })
      .press("Enter");
    await expect(editor).toContainText("Before");
    await context.setOffline(false);
    await page
      .getByRole("treeitem", { name: "background-fast.md", exact: true })
      .press("Enter");
    readFailure = false;
    await writeFile(slow, "# After manual sync\n");
    await sync.click();
    await expect(sync).toBeEnabled();
    await expect(
      page.getByText("取得できなかったファイル", { exact: true }),
    ).toHaveCount(0);
    await expect(popup).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await context.setOffline(true);
    await page
      .getByRole("treeitem", { name: "background-slow.md", exact: true })
      .press("Enter");
    await expect(editor).toContainText("After manual sync");
    await page
      .getByRole("treeitem", { name: "unavailable.md", exact: true })
      .press("Enter");
    await expect(editor).toContainText("Recovered file");
    await page
      .getByRole("treeitem", { name: "background-fast.md", exact: true })
      .press("Enter");
    await expect(editor).toContainText("Edited during download");
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole("button", { name: "ファイル一覧を開く", exact: true })
      .click();
    await expect(sync).toBeInViewport();
    const syncBounds = await sync.boundingBox();
    const trashBounds = await page
      .getByRole("button", { name: "ごみ箱を開く", exact: true })
      .boundingBox();
    if (!syncBounds || !trashBounds)
      throw new Error("missing sync or trash button bounds");
    expect(syncBounds.x + syncBounds.width).toBeLessThanOrEqual(trashBounds.x);
    expect(Math.abs(syncBounds.y - trashBounds.y)).toBeLessThan(2);
  } finally {
    release.resolve();
    await context.setOffline(false);
    await rm(fast, { force: true });
    await rm(slow, { force: true });
    await rm(unavailable, { force: true });
    await rm(smbPending, { force: true });
  }
});

test("preserves an offline edit and a binary replacement through reload and adoption", async ({
  page,
  context,
}) => {
  const path = "binary-replacement.html";
  const file = resolve(process.cwd(), "data/e2e-vault", path);
  const localContent = "<p>offline edit</p>\r\n";
  const localBytes = Buffer.concat([
    Buffer.from([255, 254]),
    Buffer.from(localContent, "utf16le"),
  ]);
  const serverBytes = Buffer.from([128, 0, 255]);
  try {
    await writeFile(
      file,
      Buffer.concat([
        Buffer.from([255, 254]),
        Buffer.from("<p>original</p>\r\n", "utf16le"),
      ]),
    );
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "編集", exact: true }).click();
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
    await context.setOffline(true);
    await page
      .getByRole("textbox", { name: "本文エディター" })
      .fill(localContent);
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const database = await new Promise<IDBDatabase>((resolve) => {
              const opening = indexedDB.open("slate");
              opening.onsuccess = () => resolve(opening.result);
            });
            try {
              return await new Promise<boolean>((resolve) => {
                const reading = database
                  .transaction("pendingOperations")
                  .objectStore("pendingOperations")
                  .getAll();
                reading.onsuccess = () =>
                  resolve(
                    reading.result.some(
                      (operation) =>
                        operation.path === "binary-replacement.html",
                    ),
                  );
              });
            } finally {
              database.close();
            }
          }),
        { timeout: 30000 },
      )
      .toBe(true);
    await writeFile(file, serverBytes);
    await context.setOffline(false);
    await expect(
      page.getByText(
        "サーバーのファイルが編集できない形式へ変更されました。端末の編集とサーバー版を保持しています。両版をダウンロードでき、サーバー版を採用すると閲覧へ切り替わります。",
        { exact: true },
      ),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
    for (const [label, bytes] of [
      ["ローカル版をダウンロード", localBytes],
      ["サーバー版をダウンロード", serverBytes],
    ] as const) {
      const downloading = page.waitForEvent("download");
      await page.getByRole("button", { name: label, exact: true }).click();
      const download = await downloading;
      expect(await readFile((await download.path()) as string)).toEqual(bytes);
    }
    await page
      .getByRole("button", { name: "サーバー版を使用", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveCount(0);
    expect(await readFile(file)).toEqual(serverBytes);
  } finally {
    await context.setOffline(false);
    await rm(file, { force: true });
  }
});

for (const changed of [false, true]) {
  test(`queues directories and files Trash offline and ${changed ? "preserves both versions when the second directory changes" : "cancels and undoes synchronization"}`, async ({
    page,
    context,
    request,
  }) => {
    const path = `offline-empty-trash-${changed}`;
    const paths = [path, `${path}-second`, `${path}-loose.html`];
    const image = `${paths[1]}/trash-original.png`;
    const localBytes = await (
      await request.get("/api/v1/content?path=image.png")
    ).body();
    const serverBytes = Buffer.from([7, 8, 128]);
    for (const target of [paths[0], paths[1], `${paths[1]}/empty`])
      expect(
        (
          await request.post("/api/v1/operations/create-directory", {
            data: {
              operationId: crypto.randomUUID(),
              actor: "e2e",
              client: "playwright",
              path: target,
            },
          })
        ).ok(),
      ).toBe(true);
    for (const target of [`${path}/é.html`, paths[2]])
      expect(
        (
          await request.post("/api/v1/operations/create-file", {
            data: {
              operationId: crypto.randomUUID(),
              actor: "e2e",
              client: "playwright",
              path: target,
              content: "<p>retained nested content</p>",
            },
          })
        ).ok(),
      ).toBe(true);
    expect(
      (
        await request.post(
          `/api/v1/operations/upload?operationId=${crypto.randomUUID()}&actor=e2e&client=playwright&path=${image}&exactPath=true`,
          {
            headers: { "Content-Type": "application/octet-stream" },
            data: localBytes,
          },
        )
      ).ok(),
    ).toBe(true);
    const outside = resolve(
      process.cwd(),
      `data/e2e-outside-trash-${changed}.md`,
    );
    const link = resolve(
      process.cwd(),
      "data/e2e-vault",
      `${paths[1]}/outside.md`,
    );
    await writeFile(outside, "outside survives\n");
    await symlink(outside, link);
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    const entry = page.getByRole("treeitem", { name: path, exact: true });
    await expect(entry).toBeVisible();
    const remove = async () => {
      for (const target of paths)
        await page
          .getByRole("treeitem", { name: target, exact: true })
          .locator(":scope > .tree-entry-label")
          .click({ modifiers: ["Control"] });
      await entry
        .locator(":scope > .tree-entry-label")
        .click({ button: "right" });
      await page
        .getByRole("menuitem", {
          name: "選択項目をごみ箱へ移動",
          exact: true,
        })
        .click();
      await page
        .getByRole("button", {
          name: "3項目をごみ箱へ移動する",
          exact: true,
        })
        .click();
      for (const target of paths)
        await expect(
          page.getByRole("treeitem", { name: target, exact: true }),
        ).toHaveCount(0);
      await page.reload();
      for (const target of paths)
        await expect(
          page.getByRole("treeitem", { name: target, exact: true }),
        ).toHaveCount(0);
    };
    await context.setOffline(true);
    try {
      await remove();
      if (!changed) {
        await page.locator(".operation-notice summary").press("Escape");
        await page.locator(".operation-notice summary").click();
        await page
          .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
          .click();
        for (const target of paths)
          await expect(
            page.getByRole("treeitem", { name: target, exact: true }),
          ).toBeVisible();
        await remove();
      } else {
        expect(
          (
            await request.post("/api/v1/operations/create-file", {
              data: {
                operationId: crypto.randomUUID(),
                actor: "e2e",
                client: "playwright",
                path: `${paths[1]}/new.html`,
                content: "<p>new child must survive</p>",
              },
            })
          ).ok(),
        ).toBe(true);
        await writeFile(
          resolve(process.cwd(), "data/e2e-vault", image),
          serverBytes,
        );
      }
      await context.setOffline(false);
      expect(await readFile(outside, "utf8")).toBe("outside survives\n");
      if (changed) {
        await page
          .getByRole("button", { name: "Vault 全体を同期", exact: true })
          .click();
        await expect(page.getByText("競合", { exact: true })).toBeVisible();
        await page
          .getByRole("dialog", { name: "Vault 全体の同期" })
          .getByRole("button", { name: "閉じる", exact: true })
          .click();
        expect(
          (await request.get(`/api/v1/files?path=${paths[1]}/new.html`)).ok(),
        ).toBe(true);
        const tree = await (await request.get("/api/v1/tree")).json();
        for (const target of paths)
          expect(tree.entries).toContainEqual(
            expect.objectContaining({ path: target }),
          );
        await page.reload();
        await expect(
          page
            .getByRole("treeitem", { name: paths[1], exact: true })
            .getByRole("treeitem", { name: /^empty(?:（|$)/ }),
        ).toBeVisible();
        await page
          .getByRole("treeitem", { name: paths[1], exact: true })
          .getByRole("treeitem", { name: /^trash-original\.png(?:（|$)/ })
          .press("Enter");
        await expect(
          page.getByText(
            "ごみ箱への移動を停止しました。元のローカル版と取得できたサーバー版を保持しています。内容を確認してから改めてごみ箱へ移動できます。",
            { exact: true },
          ),
        ).toBeVisible();
        for (const [label, bytes] of [
          ["ローカル版をダウンロード", localBytes],
          ["サーバー版をダウンロード", serverBytes],
        ] as const) {
          const downloading = page.waitForEvent("download");
          await page.getByRole("button", { name: label, exact: true }).click();
          const download = await downloading;
          expect(await readFile((await download.path()) as string)).toEqual(
            bytes,
          );
        }
        expect(
          await (await request.get(`/api/v1/content?path=${image}`)).body(),
        ).toEqual(serverBytes);
        expect(await readlink(link)).toBe(outside);
        return;
      } else {
        await expect(
          page.getByText("3項目をごみ箱へ移動しました。", { exact: true }),
        ).toBeVisible();
        const tree = await (await request.get("/api/v1/tree")).json();
        for (const target of paths)
          expect(tree.entries).not.toContainEqual(
            expect.objectContaining({ path: target }),
          );
      }
      await page.locator(".operation-notice summary").press("Escape");
      await page.locator(".operation-notice summary").click();
      await page
        .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
        .click();
      for (const target of paths)
        await expect(
          page.getByRole("treeitem", { name: target, exact: true }),
        ).toBeVisible();
      await expect(
        page
          .getByRole("treeitem", { name: paths[1], exact: true })
          .getByRole("treeitem", { name: /^empty(?:（|$)/ }),
      ).toBeVisible();
      expect(
        await (await request.get(`/api/v1/content?path=${image}`)).body(),
      ).toEqual(localBytes);
      expect(await readlink(link)).toBe(outside);
      expect(await readFile(outside, "utf8")).toBe("outside survives\n");
    } finally {
      await context.setOffline(false);
      await rm(outside, { force: true });
    }
  });
}

for (const changed of [false, true]) {
  test(`queues Trash offline and ${changed ? "preserves both binary versions on external update" : "cancels before sending and undoes a synchronized batch"}`, async ({
    page,
    context,
    request,
  }) => {
    const image = `offline-trash-${changed}.png`;
    const note = `offline-trash-${changed}.html`;
    const localBytes = await (
      await request.get("/api/v1/content?path=image.png")
    ).body();
    const serverBytes = Buffer.from([7, 8, 128]);
    expect(
      (
        await request.post(
          `/api/v1/operations/upload?operationId=${crypto.randomUUID()}&actor=e2e&client=playwright&path=${image}&exactPath=true`,
          {
            headers: { "Content-Type": "application/octet-stream" },
            data: localBytes,
          },
        )
      ).ok(),
    ).toBe(true);
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "playwright",
            path: note,
            content: "<p>offline trash</p>",
          },
        })
      ).ok(),
    ).toBe(true);
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    const paths = changed ? [image] : [image, note];
    const remove = async () => {
      for (const path of paths)
        await page
          .getByRole("treeitem", { name: path, exact: true })
          .click({ modifiers: paths.length > 1 ? ["Control"] : [] });
      await page
        .getByRole("treeitem", { name: image, exact: true })
        .click({ button: "right" });
      await page
        .getByRole("menuitem", {
          name: changed ? "ごみ箱へ移動" : "選択項目をごみ箱へ移動",
          exact: true,
        })
        .click();
      await page
        .getByRole("button", {
          name: changed ? "ごみ箱へ移動する" : "2項目をごみ箱へ移動する",
          exact: true,
        })
        .click();
      for (const path of paths)
        await expect(
          page.getByRole("treeitem", { name: path, exact: true }),
        ).toHaveCount(0);
    };
    await context.setOffline(true);
    try {
      await remove();
      await page.reload();
      for (const path of paths)
        await expect(
          page.getByRole("treeitem", { name: path, exact: true }),
        ).toHaveCount(0);
      if (!changed) {
        await page.locator(".operation-notice summary").press("Escape");
        await page.locator(".operation-notice summary").click();
        await page
          .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
          .click();
        for (const path of paths)
          await expect(
            page.getByRole("treeitem", { name: path, exact: true }),
          ).toBeVisible();
        expect(
          await (await request.get(`/api/v1/content?path=${image}`)).body(),
        ).toEqual(localBytes);
        await remove();
        await page.reload();
      } else
        await writeFile(
          resolve(process.cwd(), "data/e2e-vault", image),
          serverBytes,
        );
      await context.setOffline(false);
      if (changed) {
        await expect(
          page.getByRole("treeitem", { name: image, exact: true }),
        ).toBeVisible();
        await page
          .getByRole("treeitem", { name: image, exact: true })
          .press("Enter");
        await expect(
          page.getByText(
            "ごみ箱への移動を停止しました。元のローカル版と取得できたサーバー版を保持しています。内容を確認してから改めてごみ箱へ移動できます。",
            { exact: true },
          ),
        ).toBeVisible();
        for (const [label, bytes] of [
          ["ローカル版をダウンロード", localBytes],
          ["サーバー版をダウンロード", serverBytes],
        ] as const) {
          const downloading = page.waitForEvent("download");
          await page.getByRole("button", { name: label, exact: true }).click();
          const download = await downloading;
          expect(await readFile((await download.path()) as string)).toEqual(
            bytes,
          );
        }
        expect(
          await (await request.get(`/api/v1/content?path=${image}`)).body(),
        ).toEqual(serverBytes);
        await page
          .getByRole("button", { name: "サーバー版を使用", exact: true })
          .click();
        await expect(
          page.getByRole("heading", { name: "保存競合の解消", exact: true }),
        ).toHaveCount(0);
      } else {
        for (const path of paths)
          await expect
            .poll(async () =>
              (await request.get(`/api/v1/files?path=${path}`)).status(),
            )
            .toBe(404);
        await page.locator(".operation-notice summary").press("Escape");
        await page.locator(".operation-notice summary").click();
        await expect(
          page.getByText("2項目をごみ箱へ移動しました。", { exact: true }),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
          .click();
        for (const path of paths)
          await expect(
            page.getByRole("treeitem", { name: path, exact: true }),
          ).toBeVisible();
        expect(
          await (await request.get(`/api/v1/content?path=${image}`)).body(),
        ).toEqual(localBytes);
      }
    } finally {
      await context.setOffline(false);
    }
  });
}

for (const collision of [false, true]) {
  test(`creates and edits a file offline, reloads, then ${collision ? "preserves a name collision" : "synchronizes the new file"}`, async ({
    context,
    page,
    request,
  }) => {
    const folder = collision
      ? "offline-created-collision"
      : "offline-created-new";
    const path = `${folder}/new.html`;
    const localContent = "<p>created and edited without a network</p>";
    await page.goto("/");
    await expect(
      page.getByRole("treeitem", { name: "note.md", exact: true }),
    ).toBeVisible();
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await context.setOffline(true);
    try {
      const explorer = page.getByRole("region", {
        name: "ファイル一覧",
        exact: true,
      });
      await explorer.focus();
      await explorer.press("Shift+F10");
      await page
        .getByRole("menuitem", { name: "フォルダーを作成", exact: true })
        .click();
      await page
        .getByRole("textbox", { name: "新しいフォルダーのパス" })
        .fill(folder);
      await page.getByRole("button", { name: "作成", exact: true }).click();
      await expect(
        page.getByRole("dialog", { name: "フォルダーを作成", exact: true }),
      ).toBeHidden();
      await explorer.focus();
      await explorer.press("Shift+F10");
      await page
        .getByRole("menuitem", { name: "ファイルを作成", exact: true })
        .click();
      await page
        .getByRole("textbox", { name: "新しいファイルのパス" })
        .fill(path);
      await page.getByRole("button", { name: "作成", exact: true }).click();
      await expect(
        page.getByRole("dialog", { name: "ファイルを作成", exact: true }),
      ).toBeHidden();
      await page
        .getByRole("treeitem", { name: folder, exact: true })
        .press("ArrowRight");
      await page
        .getByRole("treeitem", { name: folder, exact: true })
        .getByRole("treeitem", { name: /^new\.html(?:$|（)/ })
        .press("Enter");
      await page.getByRole("button", { name: "編集", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "本文エディター" });
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await editor.fill("<p>first offline edit</p>");
      await expect(page.locator(".save-state-current")).toHaveText(
        "この端末に保存済み・未同期",
      );
      await editor.fill(localContent);
      await expect(page.locator(".save-state-current")).toHaveText(
        "この端末に保存済み・未同期",
      );
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const database = await new Promise<IDBDatabase>(
              (resolve, reject) => {
                const opening = indexedDB.open("slate");
                opening.onsuccess = () => resolve(opening.result);
                opening.onerror = () => reject(opening.error);
              },
            );
            const pending = await new Promise<
              Array<{ path: string; content: string }>
            >((resolve, reject) => {
              const reading = database
                .transaction("pendingOperations")
                .objectStore("pendingOperations")
                .getAll();
              reading.onsuccess = () => resolve(reading.result);
              reading.onerror = () => reject(reading.error);
            });
            database.close();
            return pending.some(
              (operation) =>
                operation.content ===
                "<p>created and edited without a network</p>",
            );
          }),
        )
        .toBe(true);
      await page.reload();
      await expect(
        page
          .getByRole("treeitem", { name: folder, exact: true })
          .getByRole("treeitem", { name: /^new\.html(?:$|（)/ }),
      ).toBeVisible();
      await expect(editor).toContainText(localContent);
      if (collision) {
        const directory = await request.post(
          "/api/v1/operations/create-directory",
          {
            data: {
              operationId: crypto.randomUUID(),
              actor: "e2e",
              client: "playwright",
              path: folder,
            },
          },
        );
        expect(directory.ok()).toBe(true);
        const created = await request.post("/api/v1/operations/create-file", {
          data: {
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "playwright",
            path,
            content: "<p>server original</p>",
          },
        });
        expect(created.ok()).toBe(true);
      }
      await context.setOffline(false);
      if (collision) {
        await expect(
          page.getByText(
            "同じ名前のサーバーファイルがあるため、新規作成を停止しました。ローカル版をダウンロードし、別の名前でアップロードできます。",
            { exact: true },
          ),
        ).toBeVisible();
        await expect(
          page.getByRole("region", { name: "ローカル版" }),
        ).toContainText(localContent);
        await expect(
          page.getByRole("region", { name: "サーバー版" }),
        ).toContainText("server original");
        const download = page.waitForEvent("download");
        await page
          .getByRole("button", { name: "編集内容をダウンロード", exact: true })
          .click();
        expect((await download).suggestedFilename()).toBe("new.html");
        expect(
          (await (await request.get(`/api/v1/files?path=${path}`)).json())
            .content,
        ).toBe("<p>server original</p>");
      } else {
        await expect
          .poll(async () => {
            const response = await request.get(`/api/v1/files?path=${path}`);
            return response.ok() ? (await response.json()).content : null;
          })
          .toBe(localContent);
        await expect(page.locator(".save-state-current")).toHaveText(
          "同期済み",
        );
      }
    } finally {
      await context.setOffline(false);
    }
  });
}

test("erases device Vault data offline and only replicates after explicit resume", async ({
  context,
  page,
}) => {
  const path = "device-erase.html";
  const serverContent = "<p>server copy survives</p>";
  const created = await page.request.post("/api/v1/operations/create-file", {
    data: {
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "playwright",
      path,
      content: serverContent,
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const other = await context.newPage();
  let paused: Awaited<ReturnType<typeof context.newPage>> | undefined;
  try {
    await other.goto("/");
    await expect(
      other.getByRole("treeitem", { name: path, exact: true }),
    ).toBeVisible();
    await expect(
      other.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await context.setOffline(true);
    await editor.fill("<p>unsynced private content</p>");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await page.getByLabel("添付ファイルを選択").setInputFiles({
      name: "erase-private.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([0, 255, 1]),
    });
    await expect(editor).toContainText("erase-private.bin");
    expect(
      await page.evaluate(async () => {
        const response = await fetch(
          "/api/v1/content?path=_assets/erase-private.bin",
        );
        return {
          status: response.status,
          bytes: [...new Uint8Array(await response.arrayBuffer())],
        };
      }),
    ).toEqual({ status: 200, bytes: [0, 255, 1] });
    await page.evaluate(async () => {
      const shares = await caches.open("slate-shared-attachments");
      await shares.put(
        "/__slate-shares/erase-test/0",
        new Response("private shared file", {
          headers: { "X-Slate-File-Name": "private.txt" },
        }),
      );
      localStorage.setItem("unrelated-preference", "keep");
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("slate-local-vault", 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("files", { keyPath: "path" });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const transaction = database.transaction("files", "readwrite");
      transaction.objectStore("files").put({
        path: "old-private.md",
        content: new TextEncoder().encode("stale fallback copy"),
      });
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
      database.close();
    });
    await page.getByRole("button", { name: "設定", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "設定", exact: true });
    await settings
      .getByRole("button", {
        name: "この端末の Vault データを消去",
        exact: true,
      })
      .click();
    const confirmation = page.getByRole("dialog", {
      name: "端末内データの消去",
      exact: true,
    });
    await expect(confirmation).toContainText("未同期");
    await expect(confirmation).toContainText("遠隔消去");
    await confirmation
      .getByRole("button", { name: "キャンセル", exact: true })
      .click();
    await expect(confirmation).toBeHidden();
    await settings.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(editor).toContainText("unsynced private content");
    await page.getByRole("button", { name: "設定", exact: true }).click();
    await settings
      .getByRole("button", {
        name: "この端末の Vault データを消去",
        exact: true,
      })
      .click();
    await confirmation
      .getByRole("button", { name: "消去する", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText("ほかの Slate タブ");
    expect(
      await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const names: string[] = [];
        for await (const name of root.keys()) names.push(name);
        return names.length;
      }),
    ).toBeGreaterThan(0);
    expect(
      await page.evaluate(async () =>
        (await indexedDB.databases()).some((db) => db.name === "slate"),
      ),
    ).toBe(true);
    await other.goto("about:blank");
    await page
      .getByRole("button", { name: "消去を再試行", exact: true })
      .click();
    const completed = page.getByRole("heading", {
      name: "この端末の Vault データを消去しました",
      exact: true,
    });
    await expect(completed).toBeVisible();
    await page.reload();
    await expect(completed).toBeVisible();
    expect(
      await page.evaluate(
        async () =>
          (await fetch("/api/v1/content?path=_assets/erase-private.bin"))
            .status,
      ),
    ).toBe(503);
    const readStorage = () =>
      page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const names: string[] = [];
        for await (const name of root.keys()) names.push(name);
        return {
          sharedFiles: await caches.has("slate-shared-attachments"),
          opfs: names,
          vaultDatabases: (await indexedDB.databases()).filter(
            (db) => db.name === "slate" || db.name === "slate-local-vault",
          ),
          workspace: localStorage.getItem("slate.workspace.v1"),
          sessionWorkspace: sessionStorage.getItem("slate.workspace.v1"),
          unrelated: localStorage.getItem("unrelated-preference"),
          serviceWorker: navigator.serviceWorker.controller !== null,
        };
      });
    expect(await readStorage()).toEqual({
      sharedFiles: false,
      opfs: [],
      vaultDatabases: [],
      workspace: null,
      sessionWorkspace: null,
      unrelated: "keep",
      serviceWorker: true,
    });
    paused = await context.newPage();
    await paused.goto("/");
    await expect(
      paused.getByRole("heading", {
        name: "この端末の Vault データを消去しました",
        exact: true,
      }),
    ).toBeVisible();
    await context.setOffline(false);
    const server = await page.request.get(`/api/v1/files?path=${path}`);
    expect((await server.json()).content).toBe(serverContent);
    await page.reload();
    await expect(completed).toBeVisible();
    expect((await readStorage()).vaultDatabases).toEqual([]);
    await page.getByRole("button", { name: "同期を再開", exact: true }).click();
    await expect(
      page.getByRole("treeitem", { name: path, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("tab", { name: path, exact: true }),
    ).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(() =>
          JSON.parse(sessionStorage.getItem("slate.workspace.v1") ?? "null"),
        ),
      )
      .toEqual({
        tabs: [],
        activePath: null,
        recentPaths: [],
      });
    const newPath = "after-erasure.md";
    const explorer = page.getByRole("region", { name: "ファイル一覧" });
    await explorer.focus();
    await explorer.press("Shift+F10");
    await page
      .getByRole("menu", { name: "ファイル一覧 の操作" })
      .getByRole("menuitem", { name: "ファイルを作成" })
      .click();
    await page
      .getByRole("textbox", { name: "新しいファイルのパス" })
      .fill(newPath);
    await page.getByRole("button", { name: "作成", exact: true }).click();
    await expect(
      page.getByRole("dialog", { name: "ファイルを作成" }),
    ).toBeHidden();
    await page
      .getByRole("textbox", { name: "本文エディター" })
      .fill("fresh workspace after erasure");
    await expect
      .poll(
        async () =>
          (
            await (
              await page.request.get(`/api/v1/files?path=${newPath}`)
            ).json()
          ).content,
      )
      .toContain("fresh workspace after erasure");
    await other.goto("/");
    await expect(
      other.getByRole("treeitem", { name: path, exact: true }),
    ).toBeVisible();
    await test.info().attach("returned-window-workspace", {
      contentType: "application/json",
      body: JSON.stringify(
        await other.evaluate(() => ({
          sessionWorkspace: JSON.parse(
            sessionStorage.getItem("slate.workspace.v1") ?? "null",
          ),
          sharedWorkspace: JSON.parse(
            localStorage.getItem("slate.workspace.v1") ?? "null",
          ),
          erasure: localStorage.getItem("slate.local-data-erasure"),
          selectedTabs: Array.from(
            document.querySelectorAll('[role="tab"][aria-selected="true"]'),
          ).map((tab) => tab.textContent),
        })),
      ),
    });
    await expect(
      other.getByRole("tab", { name: path, exact: true }),
    ).toHaveCount(0);
    await expect(
      other.getByRole("tab", { name: newPath, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      other.getByRole("textbox", { name: "本文エディター" }),
    ).toContainText("fresh workspace after erasure");
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "編集", exact: true }).click();
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toContainText("server copy survives");
    await paused
      .getByRole("button", { name: "同期を再開", exact: true })
      .click();
    await expect(
      paused.getByRole("treeitem", { name: path, exact: true }),
    ).toBeVisible();
  } finally {
    await context.setOffline(false);
    if (!other.isClosed()) await other.close();
    if (paused && !paused.isClosed()) await paused.close();
  }
});

test("reloads offline, queues an edit, and synchronizes after reconnect", async ({
  context,
  page,
}) => {
  if (process.env.SLATE_HISTORY_MOBILE === "1") {
    await page.setViewportSize({ width: 390, height: 844 });
  }
  await page.goto("/");
  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();

  const explorerRoot = page.getByRole("region", { name: "ファイル一覧" });
  await explorerRoot.focus();
  await explorerRoot.press("Shift+F10");
  await page
    .getByRole("menu", { name: "ファイル一覧 の操作" })
    .getByRole("menuitem", { name: "ファイルを作成" })
    .click();
  await page
    .getByRole("textbox", { name: "新しいファイルのパス" })
    .fill("offline.md");
  await page.getByRole("button", { name: "作成", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "ファイルを作成" }),
  ).toBeHidden();
  await expect(
    page.getByRole("treeitem", { name: "offline.md", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("treeitem", { name: "offline.md", exact: true })
    .press("Enter");
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toBeVisible();

  await expect
    .poll(
      () => page.evaluate(() => navigator.serviceWorker?.controller !== null),
      { timeout: 10_000 },
    )
    .toBe(true);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Slate" })).toBeVisible();
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("slate");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction("replica", "readwrite");
    const store = transaction.objectStore("replica");
    for (const [path, cacheExclusion] of [
      ["storage/old.png", "lru"],
      ["storage/large.dat", "quota"],
      ["storage/legacy.png", undefined],
      ...Array.from({ length: 12 }, (_, index) => [
        `storage/long-directory-${"a".repeat(60)}/online-${index}.png`,
        undefined,
      ]),
    ]) {
      store.put({
        path,
        kind: "binary",
        revision: "fixture-1",
        size: 42,
        synced: true,
        lastAccessed: 1,
        onlineOnly: true,
        entryType: "file",
        ...(cacheExclusion ? { cacheExclusion } : {}),
      });
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
  });
  await page.getByRole("button", { name: "設定", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "設定", exact: true });
  await expect(
    settings.getByRole("heading", { name: "この端末のストレージ" }),
  ).toBeVisible();
  await expect(
    settings.getByText("storage/old.png", { exact: true }),
  ).toBeVisible();
  await expect(
    settings.getByText("容量不足で古く使っていない複製を除外", { exact: true }),
  ).toBeVisible();
  await expect(
    settings.getByText("初期複製時の容量不足", { exact: true }),
  ).toBeVisible();
  await expect(
    settings.getByText("理由の記録なし", { exact: true }).first(),
  ).toBeVisible();
  await expect(settings).toContainText(/使用量: [\d,]+ バイト/);
  await expect(settings).toContainText(/容量: [\d,]+ バイト/);
  const sharedSettings = await (
    await page.request.get("/api/v1/settings")
  ).json();
  await expect(
    settings.getByRole("textbox", { name: "添付先フォルダー" }),
  ).toHaveValue(sharedSettings.assetDirectory);
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("slate");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction("replica", "readwrite");
    transaction.objectStore("replica").delete("storage/old.png");
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
  });
  const refresh = settings.getByRole("button", { name: "表示を更新" });
  await refresh.scrollIntoViewIfNeeded();
  await refresh.click();
  await expect(
    settings.getByText("storage/old.png", { exact: true }),
  ).toHaveCount(0);
  await expect(
    settings.getByText("storage/large.dat", { exact: true }),
  ).toHaveCount(1);
  expect(
    await settings.evaluate(
      (dialog) => dialog.scrollHeight > dialog.clientHeight,
    ),
  ).toBe(true);
  expect(
    await settings.evaluate(
      (dialog) => dialog.scrollWidth <= dialog.clientWidth,
    ),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  const close = settings.getByRole("button", { name: "閉じる", exact: true });
  await close.scrollIntoViewIfNeeded();
  await close.click();
  await expect(settings).toBeHidden();
  await expect(
    page.getByRole("treeitem", { name: "offline.md", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("treeitem", { name: "offline.md", exact: true })
    .press("Enter");
  await page
    .getByRole("textbox", { name: "本文エディター" })
    .fill("offline literal edit\n全文と末尾も保持\n");
  await expect(page.locator(".save-state-current")).toHaveText(
    "この端末に保存済み・未同期",
  );

  await context.setOffline(false);
  await expect(page.locator(".save-state-current")).toHaveText("同期済み", {
    timeout: 15_000,
  });
  await expect
    .poll(() => readFile(resolve("data/e2e-vault/offline.md"), "utf8"))
    .toMatch(
      /^---\ncreated_at: [^\n]+\nupdated_at: [^\n]+\n---\noffline literal edit\n全文と末尾も保持\n$/,
    );
  const saved = await readFile(resolve("data/e2e-vault/offline.md"), "utf8");
  await page.reload();
  await expect
    .poll(async () =>
      (
        await page
          .getByRole("textbox", { name: "本文エディター" })
          .locator(".cm-line")
          .allTextContents()
      ).join("\n"),
    )
    .toBe(saved);
});
