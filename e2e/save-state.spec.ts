import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { devices, expect, type Page, test } from "@playwright/test";

const statusName = "現在の文書の保存状態";

async function openDocument(page: Page, path: string, touch = false) {
  await writeFile(resolve("data/e2e-vault", path), "<p>original</p>");
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "設定", exact: true }),
  ).toBeVisible();
  const explorer = page.getByRole("button", { name: "ファイル一覧を開く" });
  if (await explorer.isVisible()) {
    if (touch) await explorer.tap();
    else await explorer.click();
  }
  const entry = page.getByRole("treeitem", { name: path, exact: true });
  if (touch) await entry.tap();
  else await entry.press("Enter");
  const edit = page.getByRole("button", { name: "編集", exact: true });
  await expect(edit).toBeVisible();
  if ((await edit.getAttribute("aria-pressed")) !== "true") {
    if (touch) await edit.tap();
    else await edit.click();
  }
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toBeEditable();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
}

async function observeInput(page: Page, durationMs = 2_500) {
  await page.evaluate((durationMs) => {
    const save = document.querySelector(".save-state");
    const editor = document.querySelector('[aria-label="本文エディター"]');
    const preview = document.querySelector(
      ".view-mode-switch button:nth-child(2)",
    );
    if (!save || !editor || !preview)
      throw new Error("Missing editor controls");
    const initial = [preview, editor].map((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y };
    });
    const result = {
      start: 0,
      inputMs: -1,
      frameMs: -1,
      syncedMs: -1,
      firstNoticeMs: -1,
      notices: [] as string[],
      moved: false,
    };
    Reflect.set(window, "saveAcceptance", result);
    const observer = new MutationObserver(() => {
      const notice = save.querySelector("summary output")?.textContent;
      if (notice) {
        result.notices.push(notice);
        if (result.firstNoticeMs < 0)
          result.firstNoticeMs = performance.now() - result.start;
      }
      if (
        result.start &&
        result.syncedMs < 0 &&
        save.querySelector(".save-state-current")?.textContent === "同期済み"
      ) {
        result.syncedMs = performance.now() - result.start;
      }
    });
    observer.observe(save, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    editor.addEventListener(
      "beforeinput",
      () => {
        result.start = performance.now();
      },
      { once: true },
    );
    editor.addEventListener(
      "input",
      () => {
        if (!result.start) result.start = performance.now();
        queueMicrotask(() => {
          result.inputMs = performance.now() - result.start;
        });
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            result.frameMs = performance.now() - result.start;
          }),
        );
        const checkLayout = () => {
          [preview, editor].forEach((element, index) => {
            const rect = element.getBoundingClientRect();
            if (
              Math.abs(rect.x - initial[index].x) > 0.5 ||
              Math.abs(rect.y - initial[index].y) > 0.5
            )
              result.moved = true;
          });
          if (performance.now() - result.start < durationMs)
            requestAnimationFrame(checkLayout);
          else observer.disconnect();
        };
        requestAnimationFrame(checkLayout);
      },
      { once: true },
    );
  }, durationMs);
}

async function inputMetrics(page: Page) {
  return page.evaluate(
    () =>
      Reflect.get(window, "saveAcceptance") as {
        start: number;
        inputMs: number;
        frameMs: number;
        syncedMs: number;
        firstNoticeMs: number;
        notices: string[];
        moved: boolean;
      },
  );
}

async function toggleDetails(page: Page, touch = false) {
  const summary = page.locator(".save-state > summary");
  await summary.evaluate((element) => {
    const details = element.closest("details");
    if (!details) throw new Error("Missing details");
    const result = { domMs: -1, frameMs: -1 };
    Reflect.set(window, "saveToggle", result);
    const start = () => {
      const started = performance.now();
      const observer = new MutationObserver(() => {
        result.domMs = performance.now() - started;
        observer.disconnect();
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            result.frameMs = performance.now() - started;
          }),
        );
      });
      observer.observe(details, {
        attributes: true,
        attributeFilter: ["open"],
      });
    };
    element.addEventListener("click", start, { once: true });
  });
  if (touch) await summary.tap();
  else {
    await summary.focus();
    await summary.press("Enter");
  }
  await expect(page.locator(".save-state")).toHaveAttribute("open", "");
  await page.waitForFunction(
    () => Reflect.get(window, "saveToggle")?.frameMs >= 0,
  );
  const metrics = await page.evaluate(
    () =>
      Reflect.get(window, "saveToggle") as { domMs: number; frameMs: number },
  );
  console.log("save-details-timing", JSON.stringify({ touch, ...metrics }));
  expect(metrics.domMs).toBeLessThanOrEqual(100);
  expect(metrics.frameMs).toBeLessThanOrEqual(100);
  await expect(page.locator(".save-state-current")).toBeVisible();
}

async function closeDetails(
  page: Page,
  method: "escape" | "outside-click" | "outside-tap",
) {
  await page.evaluate((method) => {
    const details = document.querySelector(".save-state");
    if (!details) throw new Error("Missing save details");
    const result = { domMs: -1, frameMs: -1 };
    Reflect.set(window, "saveClose", result);
    document.addEventListener(
      method === "escape" ? "keydown" : "pointerdown",
      () => {
        const started = performance.now();
        const observer = new MutationObserver(() => {
          if (details.hasAttribute("open")) return;
          result.domMs = performance.now() - started;
          observer.disconnect();
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              result.frameMs = performance.now() - started;
            }),
          );
        });
        observer.observe(details, {
          attributes: true,
          attributeFilter: ["open"],
        });
      },
      { capture: true, once: true },
    );
  }, method);
  if (method === "escape") {
    await page.locator(".save-state > summary").press("Escape");
  } else {
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    if (method === "outside-tap") await editor.tap();
    else await editor.click();
  }
  await expect(page.locator(".save-state")).not.toHaveAttribute("open");
  await page.waitForFunction(
    () => Reflect.get(window, "saveClose")?.frameMs >= 0,
  );
  const metrics = await page.evaluate(
    () =>
      Reflect.get(window, "saveClose") as { domMs: number; frameMs: number },
  );
  console.log(
    "save-details-close-timing",
    JSON.stringify({ method, ...metrics }),
  );
  expect(metrics.domMs).toBeGreaterThanOrEqual(0);
  expect(metrics.domMs).toBeLessThanOrEqual(100);
  expect(metrics.frameMs).toBeGreaterThanOrEqual(0);
  expect(metrics.frameMs).toBeLessThanOrEqual(100);
}

test("keeps normal autosaves quiet and exposes their details through keyboard and commands", async ({
  page,
}) => {
  const path = "quiet-save-desktop.html";
  await openDocument(page, path);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  for (let trial = 0; trial < 3; trial++) {
    const content = `<p>quiet online edit ${trial}</p>`;
    await observeInput(page);
    await editor.fill(content);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"), {
        timeout: 2_500,
      })
      .toBe(content);
    await expect(page.locator(".save-state-current")).toHaveText("同期済み");
    const metrics = await inputMetrics(page);
    console.log("quiet-save-input", JSON.stringify({ trial, ...metrics }));
    expect(metrics.notices).toEqual([]);
    expect(metrics.moved).toBe(false);
    expect(metrics.inputMs).toBeGreaterThanOrEqual(0);
    expect(metrics.inputMs).toBeLessThanOrEqual(100);
    expect(metrics.frameMs).toBeGreaterThanOrEqual(0);
    expect(metrics.frameMs).toBeLessThanOrEqual(100);
    expect(metrics.syncedMs).toBeGreaterThanOrEqual(0);
    expect(metrics.syncedMs).toBeLessThanOrEqual(2_500);
    await toggleDetails(page);
    await expect(page.locator(".save-state-current")).toHaveText("同期済み");
    await closeDetails(page, "escape");
  }
  await page
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "コマンドパレット" })
    .fill(statusName);
  await page.getByRole("option", { name: statusName }).click();
  await expect(page.locator(".save-state-current")).toBeVisible();
  await closeDetails(page, "outside-click");
  await page.reload();
  await expect(editor).toHaveText("<p>quiet online edit 2</p>");
  await expect(page.locator(".save-state summary output")).toHaveText("");
});

test("retains offline edits and clears their notice after reconnect without moving the editor", async ({
  page,
  context,
}) => {
  const path = "quiet-save-offline.html";
  await openDocument(page, path);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  for (let trial = 0; trial < 3; trial++) {
    await context.setOffline(true);
    await observeInput(page);
    const content = `<p>offline preserved ${trial}</p>`;
    await editor.fill(content);
    await expect(page.locator(".save-state summary output")).toHaveText(
      "未同期",
    );
    await toggleDetails(page);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    expect((await inputMetrics(page)).moved).toBe(false);
    await expect(page.locator(".save-state > summary")).toHaveAccessibleName(
      "現在の文書の保存状態: 未同期",
    );
    await page.evaluate(() => {
      const errors: string[] = [];
      Reflect.set(window, "offlineRetryErrors", errors);
      const observer = new MutationObserver(() => {
        for (const alert of document.querySelectorAll('[role="alert"]')) {
          if (alert.textContent?.includes("保存エラー"))
            errors.push(alert.textContent);
        }
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      Reflect.set(window, "stopOfflineRetryObservation", () =>
        observer.disconnect(),
      );
    });
    await page
      .locator(".save-state-details")
      .getByRole("button", { name: "保存・同期を再試行" })
      .click();
    await page.waitForTimeout(1_000);
    const retryErrors = await page.evaluate(() => {
      Reflect.get(window, "stopOfflineRetryObservation")();
      return Reflect.get(window, "offlineRetryErrors") as string[];
    });
    expect(retryErrors).toEqual([]);
    await expect(
      page.getByRole("alert").filter({ hasText: "保存エラー" }),
    ).toHaveCount(0);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await editor.click();
    await page.reload();
    await expect(editor).toHaveText(content);
    await expect(page.locator(".save-state summary output")).toHaveText(
      "未同期",
    );
    await page.evaluate(() => {
      const started = performance.now();
      const observer = new MutationObserver(() => {
        if (
          document.querySelector(".save-state-current")?.textContent !==
          "同期済み"
        )
          return;
        Reflect.set(window, "saveReconnectedMs", performance.now() - started);
        observer.disconnect();
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    });
    await context.setOffline(false);
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"), {
        timeout: 5_000,
      })
      .toBe(content);
    await expect(page.locator(".save-state summary output")).toHaveText("");
    await page.waitForFunction(
      () => typeof Reflect.get(window, "saveReconnectedMs") === "number",
    );
    const reconnectMs = await page.evaluate(
      () => Reflect.get(window, "saveReconnectedMs") as number,
    );
    console.log(
      "save-reconnect-timing",
      JSON.stringify({ trial, reconnectMs }),
    );
    expect(reconnectMs).toBeGreaterThanOrEqual(0);
    expect(reconnectMs).toBeLessThanOrEqual(5_000);
  }
  await page.reload();
  await expect(editor).toHaveText("<p>offline preserved 2</p>");
});

test("warns about a stalled online save and clears the warning after the real save completes", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const path = "quiet-save-stalled.html";
  await openDocument(page, path);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  for (let trial = 0; trial < 3; trial++) {
    const held = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    await page.route("**/api/v1/operations/save*", async (route) => {
      requested.resolve();
      await held.promise;
      await route.continue();
    });
    try {
      await observeInput(page, 10_000);
      const content = `<p>online save was stalled ${trial}</p>`;
      await editor.fill(content);
      await requested.promise;
      await page.waitForTimeout(1_000);
      await expect(page.locator(".save-state summary output")).toHaveText("");
      await expect(page.locator(".save-state summary output")).toHaveText(
        "未同期",
        { timeout: 6_000 },
      );
      const stalled = await inputMetrics(page);
      console.log(
        "stalled-save-warning",
        JSON.stringify({ trial, ...stalled }),
      );
      expect(stalled.firstNoticeMs).toBeGreaterThanOrEqual(4_900);
      expect(stalled.firstNoticeMs).toBeLessThanOrEqual(6_000);
      expect(stalled.moved).toBe(false);
      expect(await page.evaluate(() => navigator.onLine)).toBe(true);
      held.resolve();
      await expect
        .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"), {
          timeout: 2_500,
        })
        .toBe(content);
      await expect(page.locator(".save-state summary output")).toHaveText("");
      expect((await inputMetrics(page)).moved).toBe(false);
    } finally {
      held.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
  }
});

test("keeps a queued save failure visible until retry confirms the server content", async ({
  page,
}) => {
  const path = "quiet-save-late-failure.html";
  const otherPath = "quiet-save-independent.html";
  const otherContent =
    "<p>independent document edit stays on its own document</p>";
  const firstContent = "<p>first edit waiting for the server</p>";
  const content = "<p>latest edit retained after its predecessor fails</p>";
  await openDocument(page, otherPath);
  await openDocument(page, path);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  const requested = Promise.withResolvers<string>();
  const failFirst = Promise.withResolvers<void>();
  const recover = Promise.withResolvers<void>();
  let first = true;
  await page.route("**/api/v1/operations/save*", async (route) => {
    if (first) {
      first = false;
      const request = route.request().postDataJSON() as { operationId: string };
      requested.resolve(request.operationId);
      await failFirst.promise;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "acceptance_delayed_save_failure" }),
      });
    } else {
      await recover.promise;
      await route.continue();
    }
  });
  try {
    await editor.fill(firstContent);
    const operationId = await requested.promise;
    const readFirstQueued = () =>
      page.evaluate(async (operationId) => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open("slate");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          return await new Promise<boolean>((resolve, reject) => {
            const request = database
              .transaction("pendingOperations")
              .objectStore("pendingOperations")
              .get(operationId);
            request.onsuccess = () =>
              resolve(
                Boolean(
                  request.result &&
                    request.result.confirmationRequired !== true,
                ),
              );
            request.onerror = () => reject(request.error);
          });
        } finally {
          database.close();
        }
      }, operationId);
    await expect.poll(readFirstQueued).toBe(true);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await editor.fill(content);
    await expect(page.locator(".save-state-current")).not.toHaveText(
      "この端末に保存済み・未同期",
    );
    const readSuccessor = (targetPath = path, targetContent = content) =>
      page.evaluate(
        async ({ operationId, path, content }) => {
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open("slate");
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          try {
            return await new Promise<
              | { operationId: string; baseRevision: string; content: string }
              | false
            >((resolve, reject) => {
              const request = database
                .transaction("pendingOperations")
                .objectStore("pendingOperations")
                .getAll();
              request.onsuccess = () => {
                const candidate = (
                  request.result as Array<{
                    operationId: string;
                    path: string;
                    content: string;
                    baseRevision: string;
                    confirmationRequired?: boolean;
                  }>
                ).find(
                  (operation) =>
                    operation.operationId !== operationId &&
                    operation.path === path &&
                    operation.content === content &&
                    operation.confirmationRequired !== true,
                );
                resolve(
                  candidate
                    ? {
                        operationId: candidate.operationId,
                        baseRevision: candidate.baseRevision,
                        content: candidate.content,
                      }
                    : false,
                );
              };
              request.onerror = () => reject(request.error);
            });
          } finally {
            database.close();
          }
        },
        { operationId, path: targetPath, content: targetContent },
      );
    await expect.poll(readSuccessor).toMatchObject({
      baseRevision: `local-create:${operationId}:${encodeURIComponent(path)}`,
      content,
    });
    const successor = await readSuccessor();
    if (!successor) throw new Error("Missing queued successor");
    expect(successor.operationId).not.toBe(operationId);
    expect(successor.baseRevision).toBe(
      `local-create:${operationId}:${encodeURIComponent(path)}`,
    );
    expect(successor.content).toBe(content);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    console.log(
      "queued-save-chain",
      JSON.stringify({
        predecessor: operationId,
        successor: successor.operationId,
        baseRevision: successor.baseRevision,
      }),
    );
    failFirst.resolve();
    await expect(page.locator(".save-state summary output")).toHaveText(
      "保存エラー",
    );
    await expect(page.locator(".save-state > summary")).toHaveAccessibleName(
      "現在の文書の保存状態: 保存エラー",
    );
    await page.evaluate((otherPath) => {
      const errors: string[] = [];
      Reflect.set(window, "otherDocumentSaveErrors", errors);
      const observer = new MutationObserver(() => {
        const currentPath = document.querySelector(
          ".editor-toolbar > .document-path",
        )?.textContent;
        const warning = document.querySelector(
          ".save-state summary output",
        )?.textContent;
        if (currentPath === otherPath && warning?.includes("保存エラー"))
          errors.push(warning);
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      Reflect.set(window, "stopDocumentSaveObservation", () =>
        observer.disconnect(),
      );
    }, otherPath);
    await page
      .getByRole("treeitem", { name: otherPath, exact: true })
      .press("Enter");
    await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
      otherPath,
    );
    await expect(editor).toHaveText("<p>original</p>");
    await expect(page.locator(".save-state summary output")).not.toHaveText(
      "保存エラー",
    );
    await editor.fill(otherContent);
    await expect
      .poll(() => readSuccessor(otherPath, otherContent))
      .toMatchObject({ content: otherContent });
    const otherQueued = await readSuccessor(otherPath, otherContent);
    if (!otherQueued) throw new Error("Missing independent queued edit");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await expect(page.locator(".save-state summary output")).not.toHaveText(
      "保存エラー",
    );
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
      path,
    );
    await expect(editor).toHaveText(content);
    await expect(page.locator(".save-state summary output")).toHaveText(
      "保存エラー",
    );
    await page
      .getByRole("treeitem", { name: otherPath, exact: true })
      .press("Enter");
    await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
      otherPath,
    );
    await expect(editor).toHaveText(otherContent);
    await expect(page.locator(".save-state summary output")).not.toHaveText(
      "保存エラー",
    );
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
      path,
    );
    await expect(editor).toHaveText(content);
    await expect(page.locator(".save-state summary output")).toHaveText(
      "保存エラー",
    );
    const otherErrors = await page.evaluate(() => {
      Reflect.get(window, "stopDocumentSaveObservation")();
      return Reflect.get(window, "otherDocumentSaveErrors") as string[];
    });
    console.log(
      "save-document-isolation",
      JSON.stringify({
        otherPath,
        otherOperationId: otherQueued.operationId,
        otherErrors,
      }),
    );
    expect(otherErrors).toEqual([]);
    await toggleDetails(page);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await expect(page.locator(".save-state-details")).toContainText(
      "端末の下書きは保持していますが、サーバーへの保存に失敗しました。",
    );
    await expect(editor).toHaveText(content);
    expect(await readFile(resolve("data/e2e-vault", path), "utf8")).toBe(
      "<p>original</p>",
    );
    await page.evaluate(() => {
      const result = {
        started: 0,
        completedMs: -1,
        clearedBeforeSynced: false,
      };
      Reflect.set(window, "lateSaveRecovery", result);
      const details = document.querySelector(".save-state");
      if (!details) throw new Error("Missing save details");
      details.querySelector("button")?.addEventListener(
        "click",
        () => {
          result.started = performance.now();
        },
        { once: true },
      );
      const observer = new MutationObserver(() => {
        const synced =
          details.querySelector(".save-state-current")?.textContent ===
          "同期済み";
        if (!details.querySelector("summary output")?.textContent) {
          if (!synced) result.clearedBeforeSynced = true;
          else if (result.started) {
            result.completedMs = performance.now() - result.started;
            observer.disconnect();
          }
        }
      });
      observer.observe(details, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    await page
      .locator(".save-state-details")
      .getByRole("button", { name: "保存・同期を再試行" })
      .click();
    await expect(page.locator(".save-state summary output")).toHaveText(
      "保存エラー",
    );
    recover.resolve();
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"), {
        timeout: 2_500,
      })
      .toBe(content);
    await expect(page.locator(".save-state summary output")).toHaveText("");
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", otherPath), "utf8"), {
        timeout: 2_500,
      })
      .toBe(otherContent);
    const metrics = await page.evaluate(
      () =>
        Reflect.get(window, "lateSaveRecovery") as {
          completedMs: number;
          clearedBeforeSynced: boolean;
        },
    );
    console.log("queued-save-failure-recovery", JSON.stringify(metrics));
    expect(metrics.clearedBeforeSynced).toBe(false);
    expect(metrics.completedMs).toBeGreaterThanOrEqual(0);
    expect(metrics.completedMs).toBeLessThanOrEqual(2_500);
    await page.reload();
    await expect(editor).toHaveText(content);
  } finally {
    failFirst.resolve();
    recover.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("preserves conflict notice and its resolution entry", async ({
  page,
  context,
}) => {
  const path = "quiet-save-conflict.html";
  await openDocument(page, path);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await context.setOffline(true);
  await editor.fill("<p>local conflict</p>");
  await expect(page.locator(".save-state-current")).toHaveText(
    "この端末に保存済み・未同期",
  );
  await writeFile(resolve("data/e2e-vault", path), "<p>remote conflict</p>");
  await context.setOffline(false);
  await expect(page.locator(".save-state summary output")).toHaveText("競合");
  await toggleDetails(page);
  await page
    .locator(".save-state-details")
    .getByRole("button", { name: "現在のファイルの競合解決を表示" })
    .click();
  const conflict = page.getByRole("region", { name: `同期競合: ${path}` });
  await expect(conflict).toBeVisible();
  await expect(conflict).toContainText("local conflict");
  await expect(conflict).toContainText("remote conflict");
  expect(await readFile(resolve("data/e2e-vault", path), "utf8")).toBe(
    "<p>remote conflict</p>",
  );
});

test("keeps continuous editing quiet while server saves continue making progress", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const path = "quiet-save-continuous.html";
  await openDocument(page, path);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  for (let trial = 0; trial < 3; trial++) {
    await page.evaluate(() => {
      const notices: string[] = [];
      Reflect.set(window, "continuousSaveNotices", notices);
      const observer = new MutationObserver(() => {
        const notice = document.querySelector(
          ".save-state summary output",
        )?.textContent;
        if (notice) notices.push(notice);
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      Reflect.set(window, "stopSaveObservation", () => observer.disconnect());
    });
    const versions = new Set<string>();
    let content = "";
    for (let edit = 0; edit < 28; edit++) {
      content = `<p>continuous ${trial} edit ${edit}</p>`;
      await editor.fill(content);
      versions.add(await readFile(resolve("data/e2e-vault", path), "utf8"));
      await page.waitForTimeout(240);
    }
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"), {
        timeout: 2_500,
      })
      .toBe(content);
    const notices = await page.evaluate(() => {
      Reflect.get(window, "stopSaveObservation")();
      return Reflect.get(window, "continuousSaveNotices") as string[];
    });
    console.log(
      "continuous-save",
      JSON.stringify({ trial, savedVersions: versions.size, notices }),
    );
    expect(versions.size).toBeGreaterThanOrEqual(3);
    expect(notices).toEqual([]);
  }
});

for (const errorName of ["QuotaExceededError", "UnknownError"]) {
  test(`keeps ${errorName} actionable and retries the retained edit`, async ({
    page,
    context,
  }) => {
    const path = `quiet-save-${errorName}.html`;
    await openDocument(page, path);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await context.setOffline(true);
    await page.evaluate((errorName) => {
      const original = IDBObjectStore.prototype.put;
      Reflect.set(window, "restoreDraftPut", original);
      IDBObjectStore.prototype.put = function (
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (
          this.name === "settings" &&
          value &&
          typeof value === "object" &&
          "key" in value &&
          typeof value.key === "string" &&
          value.key.startsWith("mutationClaim:")
        )
          throw new DOMException("Acceptance storage failure", errorName);
        return original.call(this, value, key);
      };
    }, errorName);
    const content = `<p>retained after ${errorName}</p>`;
    await editor.fill(content);
    await expect(page.locator(".save-state summary output")).toHaveText(
      errorName === "QuotaExceededError" ? "容量エラー" : "下書き保存エラー",
    );
    await toggleDetails(page);
    await expect(page.locator(".save-state-details")).toContainText(
      "本文をコピーして控え",
    );
    await expect(editor).toHaveText(content);
    expect(await readFile(resolve("data/e2e-vault", path), "utf8")).toBe(
      "<p>original</p>",
    );
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = Reflect.get(window, "restoreDraftPut");
    });
    await context.setOffline(false);
    await page
      .locator(".save-state-details")
      .getByRole("button", { name: "保存・同期を再試行" })
      .click();
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toBe(content);
    await expect(page.locator(".save-state summary output")).toHaveText("");
    await page.reload();
    await expect(editor).toHaveText(content);
  });
}

test("keeps the current document save details usable with mobile taps", async ({
  browser,
}) => {
  const context = await browser.newContext({
    ...devices["Pixel 7"],
    baseURL: test.info().project.use.baseURL,
  });
  const page = await context.newPage();
  try {
    await openDocument(page, "quiet-save-mobile.html", true);
    for (let trial = 0; trial < 3; trial++) {
      await toggleDetails(page, true);
      const box = await page.locator(".save-state-details").boundingBox();
      const width = await page.evaluate(() => window.innerWidth);
      expect(box).not.toBeNull();
      expect(box?.x).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
      if (trial === 2)
        await page.screenshot({
          path: "/tmp/slate-save-mobile-details.png",
          fullPage: true,
        });
      await closeDetails(page, "outside-tap");
    }
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await context.setOffline(true);
    await observeInput(page);
    await editor.tap();
    await editor.press("End");
    await page.keyboard.insertText(" mobile offline preserved");
    const mobileContent = "<p>original</p> mobile offline preserved";
    await expect(editor).toHaveText(mobileContent);
    await expect(page.locator(".save-state summary output")).toHaveText(
      "未同期",
    );
    expect((await inputMetrics(page)).moved).toBe(false);
    await toggleDetails(page, true);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await page.screenshot({
      path: "/tmp/slate-save-mobile-offline.png",
      fullPage: true,
    });
    await closeDetails(page, "outside-tap");
    await context.setOffline(false);
    await expect
      .poll(
        () =>
          readFile(resolve("data/e2e-vault/quiet-save-mobile.html"), "utf8"),
        { timeout: 5_000 },
      )
      .toBe(mobileContent);
    await page.reload();
    await expect(editor).toHaveText(mobileContent);
    await page.screenshot({
      path: "/tmp/slate-save-mobile.png",
      fullPage: true,
    });
  } finally {
    await context.close();
  }
});
