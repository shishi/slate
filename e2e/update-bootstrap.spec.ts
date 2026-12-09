import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  findWorkerUpdate,
  replaceServedFile,
  replaceServedRoot,
} from "./served-file";

const webRoot = resolve(process.env.SLATE_UPDATE_WEB_ROOT ?? "apps/web/dist");

async function waitForUpdate(page: Page): Promise<void> {
  await findWorkerUpdate(page);
  await expect(page.getByRole("status", { name: "アプリ更新" })).toBeVisible({
    timeout: 120_000,
  });
}

async function openText(page: Page, path: string): Promise<void> {
  await page
    .getByRole("treeitem", { name: path, exact: true })
    .press("Enter", { timeout: 2000 });
  if (/\.html$/.test(path))
    await page.getByRole("button", { name: "編集", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toBeEditable();
}

async function rejectDraftRegistrations(page: Page): Promise<void> {
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    Object.assign(window, { rejectUpdateDrafts: true });
    IDBObjectStore.prototype.put = function (...args) {
      const value = args[0] as { key?: string };
      if (
        (window as unknown as { rejectUpdateDrafts: boolean })
          .rejectUpdateDrafts &&
        this.name === "settings" &&
        value.key?.startsWith("mutationClaim:")
      ) {
        throw new DOMException(
          "acceptance draft write failed",
          "QuotaExceededError",
        );
      }
      return original.apply(this, args);
    };
  });
}

async function browserTimings(page: Page, content: string): Promise<void> {
  await page.addInitScript((content) => {
    document.addEventListener(
      "click",
      (event) => {
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          target.closest("button")?.textContent === "更新を適用"
        ) {
          sessionStorage.setItem("update-start", String(Date.now()));
          requestAnimationFrame(() => {
            if (!target.closest("button")?.disabled) return;
            sessionStorage.setItem("update-reaction", String(Date.now()));
          });
        }
      },
      true,
    );
    const observer = new MutationObserver(() => {
      if (
        sessionStorage.getItem("update-start") &&
        !sessionStorage.getItem("update-usable") &&
        document
          .querySelector('[aria-label="本文エディター"]')
          ?.textContent?.includes(content) &&
        !document.querySelector('[aria-label="アプリ更新"]')
      ) {
        requestAnimationFrame(() => {
          sessionStorage.setItem("update-usable", String(Date.now()));
          observer.disconnect();
        });
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  }, content);
}

async function expectUpdateFailure(page: Page, text: string): Promise<void> {
  await page.evaluate((text) => {
    const times = { start: 0, reaction: 0, result: 0 };
    Object.assign(window, { updateFailureTimes: times });
    document.addEventListener(
      "click",
      () => {
        times.start = performance.now();
        requestAnimationFrame(() => {
          times.reaction = performance.now() - times.start;
        });
      },
      { once: true, capture: true },
    );
    const observer = new MutationObserver(() => {
      if (
        [...document.querySelectorAll('[role="alert"]')].some((alert) =>
          alert.textContent?.includes(text),
        )
      ) {
        requestAnimationFrame(() => {
          times.result = performance.now() - times.start;
        });
        observer.disconnect();
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  }, text);
  await page.getByRole("button", { name: "更新を適用", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: text })).toBeVisible();
  await page.waitForFunction(
    () =>
      (window as unknown as { updateFailureTimes: { result: number } })
        .updateFailureTimes.result > 0,
  );
  const times = await page.evaluate(
    () =>
      (
        window as unknown as {
          updateFailureTimes: { reaction: number; result: number };
        }
      ).updateFailureTimes,
  );
  console.log("update-failure-timing", JSON.stringify({ text, ...times }));
  expect(times.reaction).toBeLessThanOrEqual(100);
  expect(times.result).toBeLessThanOrEqual(2000);
}

test("freezes late link and attachment completions while retaining pending upload bytes and reinsertion", async ({
  page,
  context,
  request,
}) => {
  const path = "update-late-producers.md";
  const completedName = "update-late-completed.bin";
  const pendingName = "update-late-pending.bin";
  const completedPath = `_assets/${completedName}`;
  const pendingPath = `_assets/${pendingName}`;
  const completedBytes = Buffer.from([0, 255, 3, 128]);
  const pendingBytes = Buffer.from([255, 0, 17, 128, 9]);
  expect(
    (
      await request.post("/api/v1/operations/create-file", {
        data: {
          path,
          content: "# Keep the existing document\n",
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "update",
        },
      })
    ).ok(),
  ).toBe(true);
  let releaseCompleted!: () => void;
  let releasePending!: () => void;
  let releaseMetadata!: () => void;
  let metadataStarted!: () => void;
  let completedStarted!: () => void;
  const heldCompleted = new Promise<void>((resolve) => {
    releaseCompleted = resolve;
  });
  const heldPending = new Promise<void>((resolve) => {
    releasePending = resolve;
  });
  const heldMetadata = new Promise<void>((resolve) => {
    releaseMetadata = resolve;
  });
  const metadataRequest = new Promise<void>((resolve) => {
    metadataStarted = resolve;
  });
  const completedRequest = new Promise<void>((resolve) => {
    completedStarted = resolve;
  });
  await context.route("**/api/v1/operations/upload?*", async (route) => {
    const uploadingPath = new URL(route.request().url()).searchParams.get(
      "path",
    );
    if (uploadingPath === completedPath) {
      completedStarted();
      await heldCompleted;
    } else if (uploadingPath === pendingPath) {
      await heldPending;
    }
    await route.continue().catch(() => undefined);
  });
  await page.route("**/api/v1/link-metadata", async (route) => {
    metadataStarted();
    await heldMetadata;
    await route
      .fulfill({
        json: {
          title: "Late title must not replace the link",
          cardTitle: "Late card",
          description: "metadata completed during update",
          image: "https://example.com/late.png",
          siteName: "Example",
        },
      })
      .catch(() => undefined);
  });
  const workerPath = resolve(webRoot, "sw.js");
  const original = await readFile(workerPath, "utf8");
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/");
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    await openText(page, path);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await replaceServedFile(
      workerPath,
      `self.addEventListener("message", event => { if (event.data?.type === "SKIP_WAITING") { event.stopImmediatePropagation(); setTimeout(() => self.skipWaiting(), 1000); } }, true);\n${original}\n// late producer update ${crypto.randomUUID()}\n`,
    );
    await waitForUpdate(page);
    await page.evaluate((name) => {
      const original = Blob.prototype.arrayBuffer;
      Object.assign(window, {
        updateFileBytesReleased: false,
        updateFileBytesStarted: false,
      });
      Blob.prototype.arrayBuffer = async function () {
        if (
          this instanceof File &&
          this.name === name &&
          !(window as unknown as { updateFileBytesReleased: boolean })
            .updateFileBytesReleased
        ) {
          Object.assign(window, { updateFileBytesStarted: true });
          await new Promise<void>((resolve) =>
            Object.assign(window, { releaseUpdateFileBytes: resolve }),
          );
        }
        return original.call(this);
      };
    }, completedName);
    await page.getByLabel("添付ファイルを選択").setInputFiles({
      name: completedName,
      mimeType: "application/octet-stream",
      buffer: completedBytes,
    });
    await page.waitForFunction(
      () =>
        (window as unknown as { updateFileBytesStarted: boolean })
          .updateFileBytesStarted,
    );
    const beforeFailure = await page.evaluate(() => performance.timeOrigin);
    await expectUpdateFailure(page, "添付ファイルの準備中です");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(
      beforeFailure,
    );
    await expect(editor).toBeEditable();
    await page.evaluate(() => {
      Object.assign(window, { updateFileBytesReleased: true });
      (
        window as unknown as { releaseUpdateFileBytes: () => void }
      ).releaseUpdateFileBytes();
    });
    await completedRequest;
    await expect(
      page.getByText("添付ファイルを端末に保持しています。", { exact: false }),
    ).toBeVisible();
    await page.getByLabel("添付ファイルを選択").setInputFiles({
      name: pendingName,
      mimeType: "application/octet-stream",
      buffer: pendingBytes,
    });
    await expect
      .poll(() =>
        page.evaluate(async (path) => {
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const opening = indexedDB.open("slate");
            opening.onsuccess = () => resolve(opening.result);
            opening.onerror = () => reject(opening.error);
          });
          const request = <T>(reading: IDBRequest<T>) =>
            new Promise<T>((resolve, reject) => {
              reading.onsuccess = () => resolve(reading.result);
              reading.onerror = () => reject(reading.error);
            });
          try {
            const transaction = database.transaction(
              ["pendingOperations", "byteSnapshots"],
              "readonly",
            );
            const entries = await request<
              Array<{
                path: string;
                upload?: { content: { byteSnapshotId: string } };
              }>
            >(transaction.objectStore("pendingOperations").getAll());
            const reference = entries.find((entry) => entry.path === path)
              ?.upload?.content;
            // The pending upload refers to bytes stored once in byteSnapshots.
            const snapshot = reference
              ? await request<{ bytes: Uint8Array } | undefined>(
                  transaction
                    .objectStore("byteSnapshots")
                    .get(reference.byteSnapshotId),
                )
              : undefined;
            return snapshot ? [...snapshot.bytes] : null;
          } finally {
            database.close();
          }
        }, pendingPath),
      )
      .toEqual([...pendingBytes]);
    await editor.press("Control+End");
    await editor.press("Enter");
    await page.evaluate(() =>
      navigator.clipboard.writeText("https://example.com/update-late"),
    );
    await editor.press("Control+Shift+v");
    await metadataRequest;
    await expect(editor).toContainText("https://example.com/update-late");
    const before = (await editor.locator(".cm-line").allTextContents()).join(
      "\n",
    );
    const metadataResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/link-metadata",
    );
    const uploadResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/operations/upload" &&
        new URL(response.url()).searchParams.get("path") === completedPath,
    );
    const loaded = page.waitForEvent("load");
    const started = Date.now();
    await page.getByRole("button", { name: "更新を適用", exact: true }).click();
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await page.keyboard.press("Alt+Shift+n");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Alt+Shift+p");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    releaseMetadata();
    releaseCompleted();
    await metadataResponse;
    await uploadResponse;
    await expect(
      page.getByText(
        "送信が完了しました。同期の詳細から、現在の文書の末尾へ添付できます。",
        { exact: true },
      ),
    ).toBeVisible();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await expect(editor.locator(".cm-line")).toHaveText(before.split("\n"));
    await context.setOffline(true);
    await loaded;
    await expect(editor).toBeEditable();
    await expect(editor.locator(".cm-line")).toHaveText(before.split("\n"));
    const elapsed = Date.now() - started;
    console.log(
      "late-producer-update-ms",
      JSON.stringify({ elapsed, injectedWorkerDelay: 1000 }),
    );
    expect(elapsed).toBeLessThanOrEqual(3000);
    const retained = await page.evaluate(async (path) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const opening = indexedDB.open("slate");
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
      });
      try {
        const entries = await new Promise<
          Array<{
            path: string;
            upload?: {
              content: { byteSnapshotId: string };
              request?: unknown;
            };
          }>
        >((resolve, reject) => {
          const reading = database
            .transaction("pendingOperations")
            .objectStore("pendingOperations")
            .getAll();
          reading.onsuccess = () => resolve(reading.result);
          reading.onerror = () => reject(reading.error);
        });
        const record = entries.find((entry) => entry.path === path);
        // The pending upload refers to bytes stored once in byteSnapshots.
        const reference = record?.upload?.content;
        const snapshot = reference
          ? await new Promise<{ bytes: Uint8Array } | undefined>(
              (resolve, reject) => {
                const reading = database
                  .transaction("byteSnapshots")
                  .objectStore("byteSnapshots")
                  .get(reference.byteSnapshotId);
                reading.onsuccess = () => resolve(reading.result);
                reading.onerror = () => reject(reading.error);
              },
            )
          : undefined;
        const replica = await new Promise<unknown>((resolve, reject) => {
          const reading = database
            .transaction("replica")
            .objectStore("replica")
            .get(path);
          reading.onsuccess = () => resolve(reading.result ?? null);
          reading.onerror = () => reject(reading.error);
        });
        return {
          bytes: snapshot ? [...snapshot.bytes] : null,
          canonicalPending: Boolean(record?.upload?.request),
          replica,
        };
      } finally {
        database.close();
      }
    }, pendingPath);
    console.log("pending-upload-after-update", JSON.stringify(retained));
    expect(retained.bytes).toEqual([...pendingBytes]);
    expect(retained.canonicalPending).toBe(true);
    await page
      .getByRole("button", { name: "Vault 全体を同期", exact: true })
      .click();
    const details = page.getByRole("dialog", { name: "Vault 全体の同期" });
    await expect(details).toContainText(pendingPath);
    const completed = details
      .locator("li")
      .filter({ hasText: completedPath })
      .filter({
        has: page.getByRole("button", {
          name: "現在の文書の末尾に添付",
          exact: true,
        }),
      });
    await completed
      .getByRole("button", { name: "現在の文書の末尾に添付", exact: true })
      .click();
    await expect(editor).toContainText(completedPath);
    releasePending();
    await context.setOffline(false);
    await expect
      .poll(() =>
        readFile(resolve("data/e2e-vault", pendingPath)).catch(() => null),
      )
      .toEqual(pendingBytes);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", completedPath)))
      .toEqual(completedBytes);
    const synchronizedPending = details
      .locator("li")
      .filter({ hasText: pendingPath })
      .filter({
        has: page.getByRole("button", {
          name: "現在の文書の末尾に添付",
          exact: true,
        }),
      });
    await synchronizedPending
      .getByRole("button", { name: "現在の文書の末尾に添付", exact: true })
      .click();
    await expect(editor).toContainText(pendingPath);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toContain(completedPath);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toContain(pendingPath);
    await page.reload();
    await expect(editor).toContainText("# Keep the existing document");
    await expect(editor).toContainText(completedPath);
    await expect(editor).toContainText(pendingPath);
    await expect(editor).not.toContainText(
      "Late title must not replace the link",
    );
  } finally {
    releaseCompleted();
    releasePending();
    releaseMetadata();
    await context.setOffline(false);
    await replaceServedFile(workerPath, original);
  }
});

test("applies an update already activated by another tab while local edits cannot synchronize", async ({
  page,
  context,
}) => {
  const path = "update-activated-in-peer.txt";
  const content = "peer-tab pending edit\n別タブで更新してもこの全文を保持\n";
  await writeFile(resolve("data/e2e-vault", path), "baseline\n");
  const workerPath = resolve(webRoot, "sw.js");
  const original = await readFile(workerPath, "utf8");
  const editing = await context.newPage();
  await browserTimings(editing, "別タブで更新してもこの全文を保持");
  try {
    await page.goto("/");
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    await editing.goto("/");
    await openText(editing, path);
    const editor = editing.getByRole("textbox", { name: "本文エディター" });
    await context.setOffline(true);
    await editor.fill(content);
    await expect(editing.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await context.route("**/api/v1/**", (route) => route.abort());
    await context.setOffline(false);
    await replaceServedFile(
      workerPath,
      `${original}\n// peer tab update ${crypto.randomUUID()}\n`,
    );
    await waitForUpdate(page);
    const banner = editing.getByRole("status", { name: "アプリ更新" });
    await expect(banner).toBeVisible();
    await editing.evaluate(() => {
      Object.assign(window, { peerControllerChanges: 0 });
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        const state = window as unknown as { peerControllerChanges: number };
        state.peerControllerChanges += 1;
      });
    });
    const before = await editing.evaluate(() => performance.timeOrigin);
    const primaryLoaded = page.waitForEvent("load");
    await page.getByRole("button", { name: "更新を適用", exact: true }).click();
    await primaryLoaded;
    await editing.waitForFunction(
      () =>
        (window as unknown as { peerControllerChanges: number })
          .peerControllerChanges > 0,
    );
    expect(await editing.evaluate(() => performance.timeOrigin)).toBe(before);
    expect(
      await editing.evaluate(
        async () => (await navigator.serviceWorker.ready).waiting === null,
      ),
    ).toBe(true);
    await page.close();
    const apply = banner.getByRole("button", {
      name: "更新を適用",
      exact: true,
    });
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(banner).toHaveCount(0, { timeout: 2000 });
    expect(await editing.evaluate(() => performance.timeOrigin)).not.toBe(
      before,
    );
    await expect(editor.locator(".cm-line")).toHaveText(content.split("\n"));
    await expect
      .poll(() =>
        editing.evaluate(() => sessionStorage.getItem("update-usable")),
      )
      .not.toBeNull();
    const timing = await editing.evaluate(() => ({
      reaction:
        Number(sessionStorage.getItem("update-reaction")) -
        Number(sessionStorage.getItem("update-start")),
      usable:
        Number(sessionStorage.getItem("update-usable")) -
        Number(sessionStorage.getItem("update-start")),
    }));
    console.log("peer-tab-update-timing", JSON.stringify(timing));
    expect(timing.reaction).toBeGreaterThanOrEqual(0);
    expect(timing.reaction).toBeLessThanOrEqual(100);
    expect(timing.usable).toBeLessThanOrEqual(2000);
    await context.unroute("**/api/v1/**");
    await context.setOffline(true);
    await context.setOffline(false);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toBe(content);
  } finally {
    await context.setOffline(false);
    await replaceServedFile(workerPath, original);
  }
});

test("keeps unsynchronized operations and both conflict versions through a real update", async ({
  page,
  context,
}) => {
  const path = "update-conflict.txt";
  const local = "local conflict line\n日本語も最後まで保持\n";
  const server = "remote conflict line\nサーバー側も保持\n";
  const created = "update-created.html";
  const latest = "latest pending draft\n末尾の入力も保存\n";
  await writeFile(resolve("data/e2e-vault", path), "base conflict line\n");
  const workerPath = resolve(webRoot, "sw.js");
  const original = await readFile(workerPath, "utf8");
  await browserTimings(page, "末尾の入力も保存");
  try {
    await page.goto("/");
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    await openText(page, path);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await context.setOffline(true);
    await editor.fill(local);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await writeFile(resolve("data/e2e-vault", path), server);
    await context.setOffline(false);
    const conflict = page.getByRole("region", { name: `同期競合: ${path}` });
    await expect(conflict).toBeVisible();
    await replaceServedFile(
      workerPath,
      `${original}\n// update conflict ${crypto.randomUUID()}\n`,
    );
    await waitForUpdate(page);
    await context.setOffline(true);
    const explorer = page.getByRole("region", {
      name: "ファイル一覧",
      exact: true,
    });
    await explorer.focus();
    await explorer.press("Shift+F10");
    await page
      .getByRole("menuitem", { name: "ファイルを作成", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "新しいファイルのパス" })
      .fill(created);
    const createStarted = await page.evaluate(() => performance.now());
    await page.getByRole("button", { name: "作成", exact: true }).click();
    await openText(page, created);
    const createElapsed = await page.evaluate(
      (started) => performance.now() - started,
      createStarted,
    );
    console.log("offline-create-ms", createElapsed);
    expect(createElapsed).toBeLessThanOrEqual(2000);
    await editor.fill(latest);
    const loaded = page.waitForEvent("load");
    await page.getByRole("button", { name: "更新を適用", exact: true }).click();
    await loaded;
    await expect(editor.locator(".cm-line")).toHaveText(latest.split("\n"));
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem("update-usable")))
      .not.toBeNull();
    const times = await page.evaluate(() => ({
      reaction:
        Number(sessionStorage.getItem("update-reaction")) -
        Number(sessionStorage.getItem("update-start")),
      usable:
        Number(sessionStorage.getItem("update-usable")) -
        Number(sessionStorage.getItem("update-start")),
    }));
    console.log("conflict-update-timing", JSON.stringify(times));
    expect(times.reaction).toBeGreaterThanOrEqual(0);
    expect(times.reaction).toBeLessThanOrEqual(100);
    expect(times.usable).toBeLessThanOrEqual(2000);
    await openText(page, path);
    await expect(conflict).toContainText("local conflict line");
    await expect(conflict).toContainText("remote conflict line");
    expect(await readFile(resolve("data/e2e-vault", path), "utf8")).toBe(
      server,
    );
    await context.setOffline(false);
    await conflict
      .getByRole("button", { name: "ローカル版を保持", exact: true })
      .click();
    await expect
      .poll(() =>
        readFile(resolve("data/e2e-vault", created), "utf8").catch(() => null),
      )
      .toBe(latest);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toBe(local);
  } finally {
    await context.setOffline(false);
    await replaceServedFile(workerPath, original);
  }
});

test("retains the visible edit after durable draft failure and retries the real update", async ({
  page,
  context,
}) => {
  const path = "update-draft-failure.txt";
  const content =
    "latest text with failed local storage\n失敗しても全文を保持\n";
  await writeFile(resolve("data/e2e-vault", path), "original\n");
  const workerPath = resolve(webRoot, "sw.js");
  const original = await readFile(workerPath, "utf8");
  try {
    await page.goto("/");
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    await openText(page, path);
    await replaceServedFile(
      workerPath,
      `${original}\n// update failed draft ${crypto.randomUUID()}\n`,
    );
    await waitForUpdate(page);
    await context.setOffline(true);
    await rejectDraftRegistrations(page);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await editor.fill(content);
    const before = await page.evaluate(() => performance.timeOrigin);
    const apply = page.getByRole("button", { name: "更新を適用", exact: true });
    await expectUpdateFailure(page, "端末への保存を確認できないため");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(before);
    await expect(editor).toBeEditable();
    await expect(editor.locator(".cm-line")).toHaveText(content.split("\n"));
    await expect(apply).toBeEnabled();
    await page.evaluate(() =>
      Object.assign(window, { rejectUpdateDrafts: false }),
    );
    const loaded = page.waitForEvent("load");
    const retryStarted = Date.now();
    await apply.click();
    await loaded;
    await expect(editor.locator(".cm-line")).toHaveText(content.split("\n"));
    const retryElapsed = Date.now() - retryStarted;
    console.log("draft-retry-upper-bound-ms", retryElapsed);
    expect(retryElapsed).toBeLessThanOrEqual(2000);
    await context.setOffline(false);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toBe(content);
  } finally {
    await context.setOffline(false);
    await replaceServedFile(workerPath, original);
  }
});

test("retains edits after update delivery fails and permits a retry", async ({
  page,
  context,
}) => {
  const path = "update-worker-failure.txt";
  const content = "local text before update channel failure\n全行を残す\n";
  await writeFile(resolve("data/e2e-vault", path), "original\n");
  const workerPath = resolve(webRoot, "sw.js");
  const original = await readFile(workerPath, "utf8");
  try {
    await page.goto("/");
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    await openText(page, path);
    await replaceServedFile(
      workerPath,
      `${original}\n// update channel failure ${crypto.randomUUID()}\n`,
    );
    await waitForUpdate(page);
    await context.setOffline(true);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await editor.fill(content);
    await page.evaluate(() => {
      const original = ServiceWorker.prototype.postMessage;
      Object.assign(window, { originalUpdatePostMessage: original });
      ServiceWorker.prototype.postMessage = function (...args) {
        if (args[0]?.type === "SKIP_WAITING")
          throw new Error("acceptance update channel failed");
        return original.apply(this, args);
      };
    });
    const before = await page.evaluate(() => performance.timeOrigin);
    const apply = page.getByRole("button", { name: "更新を適用", exact: true });
    await expectUpdateFailure(page, "更新の適用を確認できませんでした");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(before);
    await expect(editor).toBeEditable();
    await expect(editor.locator(".cm-line")).toHaveText(content.split("\n"));
    await expect(apply).toBeEnabled();
    await page.evaluate(() => {
      ServiceWorker.prototype.postMessage = (
        window as unknown as {
          originalUpdatePostMessage: typeof ServiceWorker.prototype.postMessage;
        }
      ).originalUpdatePostMessage;
    });
    const loaded = page.waitForEvent("load");
    const retryStarted = Date.now();
    await apply.click();
    await loaded;
    await expect(editor.locator(".cm-line")).toHaveText(content.split("\n"));
    const retryElapsed = Date.now() - retryStarted;
    console.log("worker-retry-upper-bound-ms", retryElapsed);
    expect(retryElapsed).toBeLessThanOrEqual(2000);
    await context.setOffline(false);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toBe(content);
  } finally {
    await context.setOffline(false);
    await replaceServedFile(workerPath, original);
  }
});

test("reaches the deployed fix when an older update is already waiting before deployment", async ({
  page,
  context,
}) => {
  const oldRoot = process.env.SLATE_UPDATE_OLD_WEB_ROOT;
  const candidateRoot = process.env.SLATE_UPDATE_NEW_WEB_ROOT;
  test.skip(
    !oldRoot || !candidateRoot,
    "requires isolated old and candidate web artifacts",
  );
  const path = "update-bootstrap-intermediate.txt";
  const content =
    "pending through the intermediate worker\n中間版を挟んでも全文を保持\nlast pending line\n";
  const oldModule = (
    await readFile(resolve(oldRoot as string, "index.html"), "utf8")
  ).match(/<script[^>]+src="([^"]+)"/)?.[1];
  const candidateModule = (
    await readFile(resolve(candidateRoot as string, "index.html"), "utf8")
  ).match(/<script[^>]+src="([^"]+)"/)?.[1];
  expect(oldModule).toBeTruthy();
  expect(candidateModule).toBeTruthy();
  expect(candidateModule).not.toBe(oldModule);
  await writeFile(resolve("data/e2e-vault", path), "baseline\n");
  const observed: unknown[] = [];
  const observe = async (target: Page, stage: string) => {
    const snapshot = await target.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return {
        modules: [...document.scripts]
          .map((script) => new URL(script.src, location.href).pathname)
          .filter((path) => path.startsWith("/assets/index-")),
        controller: navigator.serviceWorker.controller
          ? {
              state: navigator.serviceWorker.controller.state,
              scriptURL: navigator.serviceWorker.controller.scriptURL,
            }
          : null,
        active: registration.active
          ? {
              state: registration.active.state,
              scriptURL: registration.active.scriptURL,
            }
          : null,
        waiting: registration.waiting
          ? {
              state: registration.waiting.state,
              scriptURL: registration.waiting.scriptURL,
            }
          : null,
        installing: registration.installing?.state ?? null,
        updateText:
          document.querySelector('[aria-label="アプリ更新"]')?.textContent ??
          null,
      };
    });
    observed.push({ stage, ...snapshot });
    console.log(
      "intermediate-worker-bootstrap",
      JSON.stringify({ stage, ...snapshot }),
    );
    return snapshot;
  };
  try {
    await replaceServedRoot(oldRoot as string, webRoot);
    await page.goto("/");
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    await openText(page, path);
    await context.setOffline(true);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await editor.fill(content);
    await expect(page.getByText("ローカル保留", { exact: true })).toBeVisible();
    await context.route("**/api/v1/**", (route) => route.abort());
    await context.setOffline(false);
    const oldWorker = await readFile(
      resolve(oldRoot as string, "sw.js"),
      "utf8",
    );
    await replaceServedFile(
      resolve(webRoot, "sw.js"),
      `${oldWorker}\n// intermediate old update ${crypto.randomUUID()}\n`,
    );
    await waitForUpdate(page);
    await expect(
      page.getByRole("button", { name: "更新を適用", exact: true }),
    ).toBeDisabled();
    const initial = await observe(
      page,
      "old active A with old update B waiting",
    );
    expect(initial.modules).toContain(oldModule);
    expect(initial.waiting?.state).toBe("installed");
    await replaceServedRoot(candidateRoot as string, webRoot);
    const blank = await context.newPage();
    await blank.bringToFront();
    await page.bringToFront();
    await observe(
      page,
      "candidate C deployed while old page still has waiting B",
    );
    await blank.close();
    await page.close();
    expect(context.pages()).toHaveLength(0);
    let reopened = await context.newPage();
    await reopened.goto("/");
    await openText(reopened, path);
    await expect(
      reopened
        .getByRole("textbox", { name: "本文エディター" })
        .locator(".cm-line"),
    ).toHaveText(content.split("\n"));
    const first = await observe(reopened, "first close and reopen");
    let reopenCount = 1;
    if (!first.modules.includes(candidateModule as string)) {
      expect(first.modules).toContain(oldModule);
      await expect
        .poll(
          () =>
            reopened.evaluate(async () =>
              Boolean((await navigator.serviceWorker.ready).waiting),
            ),
          { timeout: 120_000 },
        )
        .toBe(true);
      await expect(
        reopened.getByRole("button", { name: "更新を適用", exact: true }),
      ).toBeDisabled();
      await observe(reopened, "intermediate old page with candidate C waiting");
      await reopened.close();
      expect(context.pages()).toHaveLength(0);
      reopened = await context.newPage();
      await reopened.goto("/");
      await openText(reopened, path);
      reopenCount += 1;
    }
    await expect(
      reopened
        .getByRole("textbox", { name: "本文エディター" })
        .locator(".cm-line"),
    ).toHaveText(content.split("\n"));
    const final = await observe(reopened, "fixed candidate reached");
    expect(final.modules).toContain(candidateModule);
    expect(final.controller?.state).toBe("activated");
    console.log("intermediate-worker-reopen-count", reopenCount);
    await context.unroute("**/api/v1/**");
    await context.setOffline(true);
    await context.setOffline(false);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toBe(content);
    await test.info().attach("intermediate-worker-observations", {
      body: JSON.stringify({ reopenCount, observed }, null, 2),
      contentType: "application/json",
    });
  } finally {
    await context.setOffline(false);
    await replaceServedRoot(candidateRoot as string, webRoot);
  }
});

for (const failedDraft of [false, true]) {
  test(`reaches a deployed fix from an already loaded old app${failedDraft ? " after copying an unsaved draft" : " with pending changes"}`, async ({
    page,
    context,
  }) => {
    const oldRoot = process.env.SLATE_UPDATE_OLD_WEB_ROOT;
    const candidateRoot = process.env.SLATE_UPDATE_NEW_WEB_ROOT;
    test.skip(
      !oldRoot || !candidateRoot,
      "requires isolated old and candidate web artifacts",
    );
    const path = `update-bootstrap-${failedDraft}.txt`;
    const content =
      "old application's last local edit\n日本語の全文\nlast line survives\n";
    await writeFile(resolve("data/e2e-vault", path), "baseline\n");
    try {
      await replaceServedRoot(oldRoot as string, webRoot);
      await page.goto("/");
      await page.waitForFunction(() =>
        Boolean(navigator.serviceWorker.controller),
      );
      await openText(page, path);
      const companion = await context.newPage();
      await companion.goto("/");
      await page.bringToFront();
      await context.setOffline(true);
      if (failedDraft) await rejectDraftRegistrations(page);
      const editor = page.getByRole("textbox", { name: "本文エディター" });
      await editor.fill(content);
      if (!failedDraft)
        await expect(
          page.getByText("ローカル保留", { exact: true }),
        ).toBeVisible();
      await replaceServedRoot(candidateRoot as string, webRoot);
      await context.route("**/api/v1/**", (route) => route.abort());
      await context.setOffline(false);
      await waitForUpdate(page);
      const banner = page.getByRole("status", { name: "アプリ更新" });
      await expect(banner).toContainText(
        "保留中の編集を同期してから適用できます。",
      );
      await expect(
        banner.getByRole("button", { name: "更新を適用" }),
      ).toBeDisabled();
      if (failedDraft) {
        await context.grantPermissions(["clipboard-read", "clipboard-write"]);
        await editor.focus();
        await editor.press("ControlOrMeta+a");
        await editor.press("ControlOrMeta+c");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
          content,
        );
      }
      const closedAt = Date.now();
      await page.close();
      expect(context.pages()).toHaveLength(1);
      expect(
        await companion.evaluate(async () =>
          Boolean((await navigator.serviceWorker.ready).waiting),
        ),
      ).toBe(true);
      await companion.close();
      expect(context.pages()).toHaveLength(0);
      const reopened = await context.newPage();
      await reopened.goto("/");
      await openText(reopened, path);
      const restored = reopened.getByRole("textbox", {
        name: "本文エディター",
      });
      if (failedDraft) {
        await restored.focus();
        await restored.press("ControlOrMeta+a");
        await restored.press("ControlOrMeta+v");
      }
      await expect(restored.locator(".cm-line")).toHaveText(
        content.split("\n"),
      );
      console.log(
        "old-app-bootstrap",
        JSON.stringify({
          failedDraft,
          closedToUsableMs: Date.now() - closedAt,
        }),
      );
      await replaceServedFile(
        resolve(webRoot, "sw.js"),
        `${await readFile(resolve(candidateRoot as string, "sw.js"), "utf8")}\n// prove fixed UI ${crypto.randomUUID()}\n`,
      );
      await waitForUpdate(reopened);
      await expect(
        reopened.getByRole("button", { name: "更新を適用", exact: true }),
      ).toBeEnabled();
      const loaded = reopened.waitForEvent("load");
      await reopened
        .getByRole("button", { name: "更新を適用", exact: true })
        .click();
      await loaded;
      await expect(restored.locator(".cm-line")).toHaveText(
        content.split("\n"),
      );
      await context.unroute("**/api/v1/**");
      await context.setOffline(true);
      await context.setOffline(false);
      await expect
        .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
        .toBe(content);
    } finally {
      await context.setOffline(false);
      await replaceServedRoot(candidateRoot as string, webRoot);
    }
  });
}
