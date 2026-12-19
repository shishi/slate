import { readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { expectRestoredEntry } from "./operation-refresh";
import { removeOutageMarker } from "./outage-marker";

const stateRoot = resolve(process.cwd(), "data/e2e-state");
const outageMarker = process.env.SLATE_E2E_OUTAGE_MARKER;
if (!outageMarker) throw new Error("SLATE_E2E_OUTAGE_MARKER is required");

async function hasRetainedText(
  page,
  path: string,
  content: string,
): Promise<boolean> {
  return page.evaluate(
    async ({ path, content }) => {
      const opening = indexedDB.open("slate");
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
      });
      const transaction = database.transaction(
        ["drafts", "pendingOperations"],
        "readonly",
      );
      const read = <T>(request: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      const [draft, operations] = await Promise.all([
        read(transaction.objectStore("drafts").get(path)),
        read(transaction.objectStore("pendingOperations").getAll()),
      ]);
      database.close();
      return [
        draft,
        ...operations.filter((operation) => operation.path === path),
      ].some(
        (snapshot) =>
          typeof snapshot?.content === "string" &&
          snapshot.content.endsWith(content),
      );
    },
    { path, content },
  );
}

async function openExplorer(page, activate = (locator) => locator.click()) {
  const button = page.getByRole("button", {
    name: "ファイル一覧を開く",
    exact: true,
  });
  if (
    (await button.isVisible()) &&
    !(await page.locator(".explorer-panel").getAttribute("class"))?.includes(
      "drawer-open",
    )
  )
    await activate(button);
}

async function createMarkdown(page, path) {
  await openExplorer(page);
  const explorer = page.getByRole("region", { name: "ファイル一覧" });
  await explorer.focus();
  await explorer.press("Shift+F10");
  await page
    .getByRole("menu", { name: "ファイル一覧 の操作" })
    .getByRole("menuitem", { name: "ファイルを作成" })
    .click();
  await page.getByRole("textbox", { name: "新しいファイルのパス" }).fill(path);
  const create = page.getByRole("button", { name: "作成", exact: true });
  await create.evaluate((button: HTMLButtonElement) => {
    Reflect.set(globalThis, "__slateCreationReaction", null);
    button.addEventListener(
      "click",
      () => {
        const startedAt = performance.now();
        const observer = new MutationObserver(() => {
          if (button.disabled) {
            Reflect.set(
              globalThis,
              "__slateCreationReaction",
              performance.now() - startedAt,
            );
            observer.disconnect();
          }
        });
        observer.observe(button, {
          attributes: true,
          attributeFilter: ["disabled"],
        });
      },
      { capture: true, once: true },
    );
  });
  const submittedAt = performance.now();
  await create.click();
  await expect(
    page.getByRole("dialog", { name: "ファイルを作成" }),
  ).toBeHidden();
  await expect(page.getByRole("treeitem", { name: path })).toBeVisible();
  const firstDomMs = await page.evaluate(
    () => Reflect.get(globalThis, "__slateCreationReaction") as number | null,
  );
  return { submittedAt, firstDomMs };
}

async function openFile(page, path) {
  await openExplorer(page);
  await page.getByRole("treeitem", { name: path }).press("Enter");
  const sourceEditor = page.getByRole("textbox", { name: "本文エディター" });
  if (!(await sourceEditor.isVisible())) {
    await page.getByRole("button", { name: "編集", exact: true }).click();
  }
  await expect(sourceEditor).toBeVisible();
}

async function expectEntryMenuKeyboard(page) {
  await openExplorer(page);
  const entry = page.getByRole("treeitem", { name: "note.md" });
  await entry.focus();
  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu", { name: "note.md の操作" });
  await expect(
    menu.getByRole("menuitem", { name: "名前変更・移動" }),
  ).toBeFocused();
  await expect(
    menu.getByRole("menuitem", { name: "ファイルを作成" }),
  ).toHaveCount(0);
  await page.keyboard.press("End");
  await expect(
    menu.getByRole("menuitem", { name: "ごみ箱へ移動" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(entry).toBeFocused();
}

async function readRemote(page, path) {
  const response = await page.request.get(
    `/api/v1/files?path=${encodeURIComponent(path)}`,
  );
  expect(response.ok()).toBe(true);
  const file = await response.json();
  expect(file.content).toBeDefined();
  return { content: file.content ?? "", revision: file.revision };
}

async function waitForRemoteContent(page, path, marker) {
  await expect
    .poll(
      async () => {
        const response = await page.request.get(
          `/api/v1/files?path=${encodeURIComponent(path)}`,
        );
        return response.ok() ? (await response.json()).content : undefined;
      },
      {
        timeout: 15_000,
      },
    )
    .toContain(marker);
}

async function expectOfflineShellReady(page) {
  await expect
    .poll(
      () => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)),
      {
        timeout: 10_000,
      },
    )
    .toBe(true);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const cacheNames = await caches.keys();
        const requests = await Promise.all(
          cacheNames.map(async (cacheName) =>
            (await (await caches.open(cacheName)).keys()).map(
              (request) => request.url,
            ),
          ),
        );
        return requests
          .flat()
          .some((url) => new URL(url).pathname === "/index.html");
      }),
    )
    .toBe(true);
}

test("retains device timestamps through offline editing and reload", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Uses Chromium timezone emulation");

  const session = await context.newCDPSession(page);
  await session.send("Emulation.setTimezoneOverride", {
    timezoneId: "Asia/Tokyo",
  });
  await page.clock.setFixedTime(new Date("2026-09-01T03:04:05.000Z"));
  await page.goto("/");
  const timestamps = page.getByLabel("管理日時", { exact: true });
  const onlineCreation = await createMarkdown(page, "device-time.md");
  await expect(timestamps.locator("time").nth(1)).toHaveAttribute(
    "datetime",
    "2026-09-01T12:04:05.000+09:00",
  );
  const onlineCreationMs = performance.now() - onlineCreation.submittedAt;
  expect(onlineCreationMs).toBeLessThanOrEqual(2_000);
  expect(onlineCreation.firstDomMs).not.toBeNull();
  expect(onlineCreation.firstDomMs).toBeLessThanOrEqual(100);
  await openFile(page, "device-time.md");
  const created = await readRemote(page, "device-time.md");
  expect(created.content).toContain(
    "created_at: 2026-09-01T12:04:05.000+09:00",
  );
  expect(created.content).toContain(
    "updated_at: 2026-09-01T12:04:05.000+09:00",
  );
  await expectOfflineShellReady(page);
  await expect(
    page.getByRole("button", { name: "Vault 全体を同期", exact: true }),
  ).toBeEnabled();

  await session.send("Emulation.setTimezoneOverride", {
    timezoneId: "America/Los_Angeles",
  });
  await page.clock.setFixedTime(new Date("2026-09-02T03:04:05.000Z"));
  await context.setOffline(true);
  const offlineFlag = await page.evaluate(() => navigator.onLine);
  expect(offlineFlag).toBe(false);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await editor.fill(`${created.content}\nWritten offline in Los Angeles\n`);
  await expect(timestamps.locator("time").nth(0)).toHaveAttribute(
    "datetime",
    "2026-09-01T12:04:05.000+09:00",
    { timeout: 1_000 },
  );
  await expect(timestamps.locator("time").nth(1)).toHaveAttribute(
    "datetime",
    "2026-09-01T20:04:05.000-07:00",
    { timeout: 1_000 },
  );
  await expect(editor).toContainText(
    "updated_at: 2026-09-01T20:04:05.000-07:00",
  );
  await expect(page.locator(".save-state-current")).toHaveText(
    "この端末に保存済み・未同期",
  );
  const offlineCreation = await createMarkdown(page, "device-time-offline.md");
  await expect(editor).toContainText(
    "created_at: 2026-09-01T20:04:05.000-07:00",
    { timeout: 2_000 },
  );
  await expect(timestamps.locator("time")).toHaveCount(2);
  await expect(timestamps.locator("time").nth(0)).toHaveAttribute(
    "datetime",
    "2026-09-01T20:04:05.000-07:00",
  );
  await expect(timestamps.locator("time").nth(1)).toHaveAttribute(
    "datetime",
    "2026-09-01T20:04:05.000-07:00",
  );
  const offlineCreationMs = performance.now() - offlineCreation.submittedAt;
  expect(offlineCreationMs).toBeLessThanOrEqual(2_000);
  expect(offlineCreation.firstDomMs).not.toBeNull();
  expect(offlineCreation.firstDomMs).toBeLessThanOrEqual(100);
  await test.info().attach("offline-created-timestamps", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  const reloadStart = performance.now();
  await page.reload();
  await expect(timestamps.locator("time").nth(0)).toHaveAttribute(
    "datetime",
    "2026-09-01T20:04:05.000-07:00",
  );
  const offlineReloadMs = performance.now() - reloadStart;
  expect(offlineReloadMs).toBeLessThanOrEqual(2_000);
  const switchStart = performance.now();
  await openFile(page, "device-time.md");
  await expect(editor).toContainText("Written offline in Los Angeles");
  await expect(timestamps.locator("time").nth(1)).toHaveAttribute(
    "datetime",
    "2026-09-01T20:04:05.000-07:00",
  );
  const switchMs = performance.now() - switchStart;
  expect(switchMs).toBeLessThanOrEqual(2_000);

  await session.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await page.clock.setFixedTime(new Date("2026-09-03T03:04:05.000Z"));
  const reconnectStart = performance.now();
  await context.setOffline(false);
  const reconnectedFlag = await page.evaluate(() => navigator.onLine);
  expect(reconnectedFlag).toBe(true);
  await waitForRemoteContent(
    page,
    "device-time.md",
    "Written offline in Los Angeles",
  );
  const saved = await readRemote(page, "device-time.md");
  expect(saved.content).toContain("created_at: 2026-09-01T12:04:05.000+09:00");
  expect(saved.content).toContain("updated_at: 2026-09-01T20:04:05.000-07:00");
  await waitForRemoteContent(page, "device-time-offline.md", "created_at:");
  const offlineCreated = await readRemote(page, "device-time-offline.md");
  expect(offlineCreated.content).toContain(
    "created_at: 2026-09-01T20:04:05.000-07:00",
  );
  expect(offlineCreated.content).toContain(
    "updated_at: 2026-09-01T20:04:05.000-07:00",
  );
  await expect(timestamps.locator("time").nth(1)).toHaveAttribute(
    "datetime",
    "2026-09-01T20:04:05.000-07:00",
  );
  const reconnectMs = performance.now() - reconnectStart;
  expect(reconnectMs).toBeLessThanOrEqual(15_000);
  const onlineReloadStart = performance.now();
  await page.reload();
  await expect
    .poll(async () =>
      (await editor.locator(".cm-line").allTextContents()).join("\n"),
    )
    .toBe(saved.content);
  await expect(timestamps.locator("time").nth(0)).toHaveAttribute(
    "datetime",
    "2026-09-01T12:04:05.000+09:00",
  );
  await expect(timestamps.locator("time").nth(1)).toHaveAttribute(
    "datetime",
    "2026-09-01T20:04:05.000-07:00",
  );
  const onlineReloadMs = performance.now() - onlineReloadStart;
  expect(onlineReloadMs).toBeLessThanOrEqual(2_000);
  await openFile(page, "device-time-offline.md");
  await expect
    .poll(async () =>
      (await editor.locator(".cm-line").allTextContents()).join("\n"),
    )
    .toBe(offlineCreated.content);
  await test.info().attach("timestamp-input-response", {
    body: JSON.stringify({
      offlineFlag,
      reconnectedFlag,
      onlineCreationMs,
      offlineCreationMs,
      onlineFirstDomMs: onlineCreation.firstDomMs,
      offlineFirstDomMs: offlineCreation.firstDomMs,
      offlineReloadMs,
      onlineReloadMs,
      switchMs,
      reconnectMs,
    }),
    contentType: "application/json",
  });
});

for (const pendingEdit of [false, true]) {
  test(`resumes server synchronization in the first usable Vault journey with pendingEdit=${pendingEdit}`, async ({
    page,
    context,
  }, testInfo) => {
    const activate = async (locator) =>
      testInfo.project.use.hasTouch ? locator.tap() : locator.click();
    await context.addInitScript(() => {
      window.serverRecoveryOnlineEvents = 0;
      window.addEventListener("online", () => {
        window.serverRecoveryOnlineEvents += 1;
      });
    });
    const suffix = crypto.randomUUID();
    const path = `server-recovery-${suffix}.md`;
    const remotePath = `server-arrival-${suffix}.md`;
    await page.goto("/");
    await activate(
      page
        .locator(".app-header")
        .getByRole("button", { name: "新しいノートを作成", exact: true }),
    );
    await page
      .getByRole("textbox", { name: "新しいファイルのパス" })
      .fill(path);
    await activate(page.getByRole("button", { name: "作成", exact: true }));
    await waitForRemoteContent(page, path, "created_at:");
    await expectOfflineShellReady(page);
    await page.close();
    await writeFile(outageMarker, "offline\n", "utf8");
    try {
      const offlinePage = await context.newPage();
      const unavailable = offlinePage.waitForResponse(
        (response) =>
          response.url().includes("/api/v1/tree") && response.status() === 503,
      );
      await offlinePage.goto("/");
      await unavailable;
      expect(await offlinePage.evaluate(() => navigator.onLine)).toBe(true);
      await openExplorer(offlinePage, activate);
      await activate(
        offlinePage.getByRole("treeitem", { name: path, exact: true }),
      );
      const editor = offlinePage.getByRole("textbox", {
        name: "本文エディター",
      });
      if (!(await editor.isVisible()))
        await activate(
          offlinePage.getByRole("button", { name: "編集", exact: true }),
        );
      if (pendingEdit) {
        // fill() selects only in the DOM, which a redraw right after opening undoes.
        await editor.press(
          testInfo.project.name.includes("safari") ? "Meta+a" : "Control+a",
        );
        await offlinePage.keyboard.type(
          "Retained during server outage\n日本語\n",
        );
        await expect
          .poll(() =>
            hasRetainedText(
              offlinePage,
              path,
              "Retained during server outage\n日本語\n",
            ),
          )
          .toBe(true);
      }
      await openExplorer(offlinePage, activate);
      await expect(
        offlinePage.getByRole("treeitem", { name: remotePath, exact: true }),
      ).toHaveCount(0);
      await writeFile(
        resolve(process.cwd(), "data/e2e-vault", remotePath),
        "# Arrived while disconnected\n",
        "utf8",
      );
      const started = performance.now();
      await removeOutageMarker(outageMarker);
      await expect(
        offlinePage.getByRole("treeitem", { name: remotePath, exact: true }),
      ).toBeVisible({ timeout: 2_000 });
      if (pendingEdit) {
        await expect
          .poll(async () => (await readRemote(offlinePage, path)).content, {
            timeout: Math.max(1, 2_000 - (performance.now() - started)),
          })
          .toContain("Retained during server outage\n日本語\n");
      }
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThanOrEqual(2_000);
      expect(
        await offlinePage.evaluate(() => window.serverRecoveryOnlineEvents),
      ).toBe(0);
      await activate(
        offlinePage.getByRole("treeitem", { name: remotePath, exact: true }),
      );
      await expect(editor).toContainText("Arrived while disconnected");
      await offlinePage.reload();
      await openExplorer(offlinePage, activate);
      await expect(
        offlinePage.getByRole("treeitem", { name: remotePath, exact: true }),
      ).toBeVisible();
      await testInfo.attach("server-recovery", {
        body: JSON.stringify({
          pendingEdit,
          elapsedMs: elapsed,
          onlineEvents: 0,
        }),
        contentType: "application/json",
      });
    } finally {
      await removeOutageMarker(outageMarker);
    }
  });
}

test("completes the first usable Vault journey", async ({
  browserName,
  context,
  page,
}) => {
  const previousTrash = (
    await (await page.request.get("/api/v1/trash")).json()
  ).items
    .map((item: { trashId: string }) => item.trashId)
    .sort();
  await page.goto("/");
  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();
  await expectEntryMenuKeyboard(page);

  await createMarkdown(page, "journey.md");
  await openFile(page, "journey.md");

  const created = await readRemote(page, "journey.md");
  const createdAt = created.content.match(
    /^created_at: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2})$/m,
  )?.[1];
  const initialUpdatedAt = created.content.match(
    /^updated_at: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2})$/m,
  )?.[1];
  expect(createdAt).toBeDefined();
  expect(initialUpdatedAt).toBeDefined();

  const editor = page.getByRole("textbox", { name: "本文エディター" });
  const webkit = browserName === "webkit";
  const selectAllKey = webkit ? "Meta+a" : "Control+a";
  await editor.press(selectAllKey);
  await page.keyboard.insertText("# Journey\n\nonline edit");
  await waitForRemoteContent(page, "journey.md", "online edit");
  const edited = await readRemote(page, "journey.md");
  expect(edited.content).toContain(`created_at: ${createdAt}`);
  expect(edited.content).toMatch(
    /^updated_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/m,
  );
  expect(edited.content).not.toContain(`updated_at: ${initialUpdatedAt}`);

  await page.reload();
  await openFile(page, "journey.md");
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toContainText("online edit");

  await openExplorer(page);
  await page
    .getByRole("treeitem", { name: "journey.md" })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "journey.md の操作" })
    .getByRole("menuitem", { name: "名前変更・移動" })
    .click();
  await page.getByRole("textbox", { name: "移動先のパス" }).fill("renamed.md");
  await page.getByRole("button", { name: "移動" }).click();
  await expect(
    page.getByRole("treeitem", { name: "renamed.md" }),
  ).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "journey.md" })).toHaveCount(
    0,
  );

  await openExplorer(page);
  await page
    .getByRole("treeitem", { name: "renamed.md" })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "renamed.md の操作" })
    .getByRole("menuitem", { name: "複製" })
    .click();
  await page.getByRole("textbox", { name: "複製先のパス" }).fill("copy.md");
  await page.getByRole("button", { name: "複製" }).click();
  await expect(page.getByRole("treeitem", { name: "copy.md" })).toBeVisible();
  const duplicated = await readRemote(page, "copy.md");
  expect(duplicated.content).toContain("# Journey");
  expect(duplicated.content).toMatch(/^created_at: .*[+-]\d{2}:\d{2}$/m);
  expect(duplicated.content).toMatch(/^updated_at: .*[+-]\d{2}:\d{2}$/m);

  await openExplorer(page);
  await page
    .getByRole("treeitem", { name: "copy.md" })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "copy.md の操作" })
    .getByRole("menuitem", { name: "ごみ箱へ移動" })
    .click();
  await page.getByRole("button", { name: "ごみ箱へ移動する" }).click();
  await expect(page.getByRole("treeitem", { name: "copy.md" })).toHaveCount(0);
  await expect
    .poll(async () => readdir(resolve(stateRoot, "trash")))
    .toContainEqual(expect.stringMatching(/-copy\.md$/));

  await page.getByRole("button", { name: "ごみ箱を開く" }).click();
  await expect(page.getByRole("heading", { name: "ごみ箱" })).toBeVisible();
  await expect(
    page.getByText("copy.md", { exact: true }).first(),
  ).toBeVisible();
  await page.getByRole("option", { name: /^copy\.md copy\.md(?: |$)/ }).click();
  await page
    .getByRole("dialog", { name: "ごみ箱の内容" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await page.getByRole("button", { name: "元の場所へ復元" }).click();
  await expectRestoredEntry(
    page,
    page.getByRole("treeitem", { name: "copy.md" }),
  );
  await expect(
    page.getByRole("heading", { name: "ファイル一覧" }),
  ).toBeVisible();

  await openExplorer(page);
  await page
    .getByRole("treeitem", { name: "copy.md" })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "copy.md の操作" })
    .getByRole("menuitem", { name: "ごみ箱へ移動" })
    .click();
  await page.getByRole("button", { name: "ごみ箱へ移動する" }).click();
  await page.getByRole("button", { name: "ごみ箱を開く" }).click();
  await page.getByRole("option", { name: /^copy\.md copy\.md(?: |$)/ }).click();
  await page
    .getByRole("dialog", { name: "ごみ箱の内容" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await page.getByRole("button", { name: "完全に削除" }).click();
  await page.getByRole("button", { name: "完全削除を実行" }).click();
  await expect(
    page.getByRole("option", { name: /^copy\.md copy\.md(?: |$)/ }),
  ).toHaveCount(0);
  await expect
    .poll(async () => (await readdir(resolve(stateRoot, "trash"))).sort())
    .toEqual(previousTrash);
  await page.getByRole("button", { name: "ファイルを表示" }).click();
  await openFile(page, "renamed.md");

  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Markdown プレビュー" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Journey" })).toBeVisible();

  await openExplorer(page);
  await page.getByRole("treeitem", { name: "index.html" }).press("Enter");
  const htmlFrame = page.getByTitle("HTML プレビュー");
  await expect(htmlFrame).toHaveAttribute("sandbox", "allow-same-origin");
  const htmlSource = await htmlFrame.getAttribute("srcdoc");
  expect(htmlSource).toContain("HTML Safe fixture");
  expect(htmlSource).not.toContain("<script");

  await expectOfflineShellReady(page);
  if (webkit) await writeFile(outageMarker, "offline\n", "utf8");
  try {
    if (webkit) {
      await page.goto("about:blank");
      await page.goto("/");
    } else {
      await context.setOffline(true);
      await page.reload();
    }
    await expect(
      page
        .locator(".app-header")
        .getByRole("button", { name: "新しいノートを作成", exact: true }),
    ).toBeVisible();
    await openFile(page, "renamed.md");
    await editor.press(selectAllKey);
    await page.keyboard.insertText("# Journey\n\noffline queued edit");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await page.reload();
    await openFile(page, "renamed.md");
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toContainText("offline queued edit");
  } finally {
    await context.setOffline(false);
    if (webkit) await removeOutageMarker(outageMarker);
  }
  if (webkit) await page.reload();
  await waitForRemoteContent(page, "renamed.md", "offline queued edit");
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");

  const staleBase = await readRemote(page, "renamed.md");
  const external = await page.request.post("/api/v1/operations/save", {
    data: {
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "playwright",
      path: "renamed.md",
      baseRevision: staleBase.revision,
      content: "# Journey\n\nserver external value",
    },
  });
  expect(external.ok()).toBe(true);

  await editor.press(selectAllKey);
  await page.keyboard.insertText("# Journey\n\nlocal stale value");
  const conflict = page.getByRole("region", { name: "同期競合: renamed.md" });
  await expect(conflict).toBeVisible({ timeout: 15_000 });
  await expect(
    conflict.getByText("local stale value", { exact: false }),
  ).toBeVisible();
  await expect(
    conflict.getByText("server external value", { exact: false }),
  ).toBeVisible();
});

test("@webkit-only loads, persists a recovery draft, and keeps the offline shell", async ({
  context,
  page,
}) => {
  await page.goto("/");
  await expect(
    page
      .locator(".app-header")
      .getByRole("button", { name: "新しいノートを作成", exact: true }),
  ).toBeVisible();
  await expectEntryMenuKeyboard(page);
  await createMarkdown(page, "webkit-draft.md");
  await openFile(page, "webkit-draft.md");

  await expectOfflineShellReady(page);
  await page.close();
  await writeFile(outageMarker, "offline\n", "utf8");
  try {
    const offlinePage = await context.newPage();
    await offlinePage.goto("/");
    await expect(
      offlinePage
        .locator(".app-header")
        .getByRole("button", { name: "新しいノートを作成", exact: true }),
    ).toBeVisible();
    await expect(
      offlinePage.evaluate(async () => {
        const response = await fetch("/api/v1/tree?offline-check", {
          cache: "no-store",
        });
        return response.status;
      }),
    ).resolves.toBe(503);
    await openFile(offlinePage, "webkit-draft.md");
    await offlinePage
      .getByRole("textbox", { name: "本文エディター" })
      .fill("webkit recovery draft");
    await expect
      .poll(() =>
        hasRetainedText(
          offlinePage,
          "webkit-draft.md",
          "webkit recovery draft",
        ),
      )
      .toBe(true);
  } finally {
    await removeOutageMarker(outageMarker);
  }
});
