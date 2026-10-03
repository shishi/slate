import { expect, test } from "@playwright/test";

test("reloads offline, queues an edit, and synchronizes after reconnect", async ({
  context,
  page,
}) => {
  if (process.env.SLATE_HISTORY_MOBILE === "1") {
    await page.setViewportSize({ width: 390, height: 844 });
  }
  await page.goto("/");
  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();

  const explorerRoot = page.getByRole("region", { name: "Explorer" });
  await explorerRoot.focus();
  await explorerRoot.press("Shift+F10");
  await page
    .getByRole("menu", { name: "Explorer の操作" })
    .getByRole("menuitem", { name: "ファイルを作成" })
    .click();
  await page
    .getByRole("textbox", { name: "新しいファイルのパス" })
    .fill("offline.md");
  await page.getByRole("button", { name: "作成" }).click();
  await expect(
    page.getByRole("dialog", { name: "ファイルを作成" }),
  ).toBeHidden();
  await expect(
    page.getByRole("treeitem", { name: "offline.md" }),
  ).toBeVisible();
  await page.getByRole("treeitem", { name: "offline.md" }).press("Enter");
  await expect(
    page.getByRole("textbox", { name: "ソースエディター" }),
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
  await expect(settings).toContainText("設定を読み込めませんでした");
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
    page.getByRole("treeitem", { name: "offline.md" }),
  ).toBeVisible();
  await page.getByRole("treeitem", { name: "offline.md" }).press("Enter");
  await page
    .getByRole("textbox", { name: "ソースエディター" })
    .fill("offline literal edit");
  await expect(page.getByText("ローカル保留", { exact: true })).toBeVisible();

  await context.setOffline(false);
  await expect(page.getByText("同期済み", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
});
