import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { removeOutageMarker } from "./outage-marker";

type TouchCloseResponse = {
  trusted: boolean;
  domResponseMs: number;
  secondFrameCallbackMs: number;
};

export const touchTabCloseCases = [false, true].flatMap((pinned) =>
  [
    { name: "閉じる", remaining: ["a", "b", "d", "e"] },
    { name: "他のタブを閉じる", remaining: ["c"] },
    { name: "右側のタブを閉じる", remaining: ["a", "b", "c"] },
    { name: "左側のタブを閉じる", remaining: ["c", "d", "e"] },
    { name: "すべてのタブを閉じる", remaining: [] },
  ].map((action) => ({ ...action, pinned })),
);

export async function exerciseTouchTabClose(
  page: Page,
  scenario: (typeof touchTabCloseCases)[number],
  appendText: (text: string) => Promise<void>,
  tap: (locator: Locator) => Promise<number> = async (locator) => {
    const started = performance.now();
    await locator.tap();
    return started;
  },
  useServerOutage = false,
): Promise<void> {
  const context = page.context();
  const outageMarker = process.env.SLATE_E2E_OUTAGE_MARKER ?? "";
  if (useServerOutage && !outageMarker)
    throw new Error("SLATE_E2E_OUTAGE_MARKER is required");
  const names = ["a", "b", "c", "d", "e"];
  const prefix = `tabs-${crypto.randomUUID().slice(0, 8)}`;
  const path = (name: string) => `${prefix}-${name}.md`;
  const originals = new Map<string, string>();
  const editTimes = new Map<string, { start: number; end: number }>();
  const initial = (name: string) => originals.get(name) ?? `Initial ${name}`;
  const suffix = (name: string) => ` offline-${name}`;
  const edited = (name: string) => initial(name) + suffix(name);
  // Editing records the device time in updated_at, checked after the sync.
  const withoutUpdatedAt = (text: string) =>
    text.replace(/^updated_at: .+$/m, "updated_at:");
  const readMain = async (name: string) => {
    const response = await page.request.get(
      `/api/v1/files?path=${encodeURIComponent(path(name))}`,
    );
    expect(response.ok()).toBe(true);
    return (await response.json()).content;
  };
  const readVault = (name: string) =>
    readFile(resolve("data/e2e-vault", path(name)), "utf8");
  for (const name of names) {
    const response = await page.request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path: path(name),
        content: initial(name),
      },
    });
    expect(response.ok()).toBe(true);
    const content = await readMain(name);
    expect(content).toMatch(
      new RegExp(
        `^---\ncreated_at: [^\n]+\nupdated_at: [^\n]+\n---\nInitial ${name}$`,
      ),
    );
    originals.set(name, content);
  }
  await page.goto("/");
  await expect(page.locator(".app-header")).toBeVisible();
  const compact = await page
    .getByRole("button", {
      name: "ファイル一覧を開く",
      exact: true,
    })
    .isVisible();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  const open = async (name: string, content: string) => {
    const explorer = page.getByRole("button", {
      name: "ファイル一覧を開く",
      exact: true,
    });
    if (
      compact &&
      !(await page.locator(".explorer-panel").getAttribute("class"))?.includes(
        "drawer-open",
      )
    )
      await tap(explorer);
    const entry = page.getByRole("treeitem", { name: path(name), exact: true });
    await entry.evaluate((element) => {
      Reflect.deleteProperty(window, "slateFileTapDelay");
      element.addEventListener(
        "click",
        (event) => {
          Reflect.set(
            window,
            "slateFileTapDelay",
            performance.now() - event.timeStamp,
          );
        },
        { capture: true, once: true },
      );
    });
    await tap(entry);
    await page.waitForFunction(
      () => typeof Reflect.get(window, "slateFileTapDelay") === "number",
    );
    expect(
      await page.evaluate(() => Reflect.get(window, "slateFileTapDelay")),
      "file tap event delivery",
    ).toBeLessThanOrEqual(100);
    await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
      path(name),
    );
    if (!(await editor.isVisible()))
      await tap(page.getByRole("button", { name: "編集", exact: true }));
    await expect(editor).toHaveAttribute("contenteditable", "true", {
      timeout: 2000,
    });
    await expect
      .poll(async () => withoutUpdatedAt(await editor.innerText()))
      .toBe(withoutUpdatedAt(content));
  };
  for (const name of names) await open(name, initial(name));
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker?.controller)),
    )
    .toBe(true);
  const menu = page.getByRole("button", { name: "タブの操作", exact: true });
  if (scenario.pinned) {
    await open("b", initial("b"));
    await tap(menu);
    await tap(page.getByRole("menuitem", { name: "固定", exact: true }));
  }
  let recoveryObserved = false;
  let recoveryBodiesVerified = false;
  try {
    if (useServerOutage) await writeFile(outageMarker, "network\n", "utf8");
    else await context.setOffline(true);
    expect(await page.evaluate(() => navigator.onLine)).toBe(useServerOutage);
    expect(
      await page.evaluate(async () => {
        try {
          await fetch(`/healthz?offline-probe=${Date.now()}`, {
            cache: "no-store",
          });
          return true;
        } catch {
          return false;
        }
      }),
    ).toBe(false);
    for (const name of names) {
      await open(name, initial(name));
      await tap(editor.locator(".cm-line").last());
      await expect(editor).toBeFocused();
      const start = await page.evaluate(() => Date.now());
      await appendText(suffix(name));
      await expect
        .poll(async () => withoutUpdatedAt(await editor.innerText()))
        .toBe(withoutUpdatedAt(edited(name)));
      await expect(page.locator(".save-state-current")).toHaveText(
        "この端末に保存済み・未同期",
      );
      editTimes.set(name, {
        start,
        end: await page.evaluate(() => Date.now()),
      });
      if (!useServerOutage) expect(await readMain(name)).toBe(initial(name));
      expect(await readVault(name)).toBe(initial(name));
    }
    await open("c", edited("c"));
    await menu.evaluate((element) => {
      Reflect.deleteProperty(window, "slateMenuTapDelay");
      element.addEventListener(
        "click",
        (event) => {
          Reflect.set(
            window,
            "slateMenuTapDelay",
            performance.now() - event.timeStamp,
          );
        },
        { capture: true, once: true },
      );
    });
    await tap(menu);
    await page.waitForFunction(
      () => typeof Reflect.get(window, "slateMenuTapDelay") === "number",
    );
    expect(
      await page.evaluate(() => Reflect.get(window, "slateMenuTapDelay")),
      "tab menu tap event delivery",
    ).toBeLessThanOrEqual(100);
    await expect(page.getByRole("menu")).toContainText(path("c"));
    let closeResponse: TouchCloseResponse | undefined;
    await page.exposeFunction(
      "recordTouchCloseResponse",
      (response: TouchCloseResponse) => {
        closeResponse = response;
      },
    );
    const closeAction = page.getByRole("menuitem", {
      name: scenario.name,
      exact: true,
    });
    await closeAction.evaluate((element) => {
      const originalMenu = element.closest('[role="menu"]');
      if (!originalMenu)
        throw new Error("Close action must belong to the visible tab menu");
      let click: Event | undefined;
      const observer = new MutationObserver(() => {
        if (!click || originalMenu.isConnected) return;
        observer.disconnect();
        const recorder = window as typeof window & {
          recordTouchCloseResponse: (
            response: TouchCloseResponse,
          ) => Promise<void>;
        };
        const { isTrusted, timeStamp } = click;
        const domResponseMs = performance.now() - timeStamp;
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            void recorder.recordTouchCloseResponse({
              trusted: isTrusted,
              domResponseMs,
              secondFrameCallbackMs: performance.now() - timeStamp,
            });
          }),
        );
      });
      element.addEventListener(
        "click",
        (event) => {
          click = event;
        },
        { capture: true, once: true },
      );
      observer.observe(document.body, { childList: true, subtree: true });
    });
    const started = await tap(closeAction);
    const remaining = names.filter(
      (name) =>
        scenario.remaining.includes(name) || (scenario.pinned && name === "b"),
    );
    const closed = names.filter((name) => !remaining.includes(name));
    const selector = page.getByRole("combobox", {
      name: "開いているファイル",
      exact: true,
    });
    const tabs = page.getByRole("tablist", { name: "開いているファイル" });
    const expectTabs = async () => {
      if (compact) {
        await expect(selector).toBeVisible({ timeout: 2000 });
        await expect(
          selector.locator('optgroup[label="開いているファイル"] option'),
        ).toHaveText(
          remaining.map(
            (name) =>
              `${path(name)}${scenario.pinned && name === "b" ? " — 📌" : ""}`,
          ),
          { timeout: 2000 },
        );
        await expect(
          selector.locator(
            `optgroup[label="最近閉じたファイル"] option[value^="${prefix}-"]`,
          ),
        ).toHaveText(
          ["c", "e", "d", "b", "a"]
            .filter((name) => closed.includes(name))
            .map(path),
          { timeout: 2000 },
        );
        if (!remaining.length) {
          await expect(selector).toHaveValue("");
          await expect(menu).toBeDisabled();
        }
      } else if (remaining.length) {
        await expect(tabs.getByRole("tab")).toHaveText(remaining.map(path), {
          timeout: 2000,
        });
        if (scenario.pinned)
          await expect(
            page.getByRole("button", {
              name: `${path("b")} を閉じる`,
              exact: true,
            }),
          ).toBeDisabled();
      } else {
        await expect(page.locator(".workspace-tabs")).toHaveCount(0, {
          timeout: 2000,
        });
      }
      if (!remaining.length) await expect(editor).toHaveCount(0);
    };
    await expectTabs();
    expect(performance.now() - started).toBeLessThan(2000);
    await expect.poll(() => closeResponse).toBeDefined();
    if (!closeResponse)
      throw new Error("No menu removal was observed after the close click");
    await test.info().attach("tab-close-response", {
      body: JSON.stringify({
        action: scenario.name,
        pinned: scenario.pinned,
        ...closeResponse,
      }),
      contentType: "application/json",
    });
    expect(closeResponse.trusted).toBe(true);
    expect(closeResponse.domResponseMs).toBeGreaterThanOrEqual(0);
    expect(closeResponse.domResponseMs).toBeLessThanOrEqual(100);
    if (closeResponse.secondFrameCallbackMs > 100) {
      test.info().annotations.push({
        type: "visual-response-review-required",
        description: `画面反応 100ms の画像確認が必要（DOM ${closeResponse.domResponseMs}ms、2 回目の rAF ${closeResponse.secondFrameCallbackMs}ms）。`,
      });
    }
    const reloadStarted = performance.now();
    await page.reload({ waitUntil: "domcontentloaded" });
    await expectTabs();
    expect(performance.now() - reloadStarted).toBeLessThan(2000);
    for (const name of names) {
      await open(name, edited(name));
      if (!useServerOutage) expect(await readMain(name)).toBe(initial(name));
      expect(await readVault(name)).toBe(initial(name));
    }
    await page.evaluate(() => {
      const recovery = {
        startedAt: Date.now(),
        uiReadyAt: null as number | null,
        pendingCheckedAt: null as number | null,
        pendingCount: null as number | null,
        error: null as string | null,
        observer: null as MutationObserver | null,
      };
      Reflect.set(window, "slateTouchRecovery", recovery);
      const observe = () => {
        if (recovery.uiReadyAt !== null) return;
        const status = document.querySelector(".save-state-current");
        if (status?.textContent?.trim() !== "同期済み") return;
        const indicator = status.closest(".save-state");
        if (!indicator) return;
        const style = getComputedStyle(indicator);
        const rect = indicator.getBoundingClientRect();
        if (
          style.visibility === "hidden" ||
          style.display === "none" ||
          rect.width === 0 ||
          rect.height === 0
        )
          return;
        recovery.uiReadyAt = Date.now();
        recovery.observer?.disconnect();
        const opening = indexedDB.open("slate");
        opening.onerror = () => {
          recovery.error = String(opening.error);
        };
        opening.onsuccess = () => {
          const database = opening.result;
          const transaction = database.transaction("pendingOperations");
          const reading = transaction.objectStore("pendingOperations").count();
          reading.onsuccess = () => {
            recovery.pendingCount = reading.result;
            recovery.pendingCheckedAt = Date.now();
          };
          transaction.onerror = () => {
            recovery.error = String(transaction.error);
          };
          transaction.oncomplete = () => database.close();
          transaction.onabort = () => {
            recovery.error = String(transaction.error);
            database.close();
          };
        };
      };
      recovery.observer = new MutationObserver(observe);
      recovery.observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
      observe();
    });
    recoveryObserved = true;
    if (useServerOutage) await removeOutageMarker(outageMarker);
    else await context.setOffline(false);
    await page.waitForFunction(
      () => {
        const recovery = Reflect.get(window, "slateTouchRecovery");
        return Boolean(
          recovery &&
            (recovery.pendingCheckedAt !== null || recovery.error !== null),
        );
      },
      undefined,
      { timeout: 15_000 },
    );
    const recovery = await page.evaluate(() => {
      const { observer: _observer, ...timing } = Reflect.get(
        window,
        "slateTouchRecovery",
      );
      return timing;
    });
    expect(recovery.error).toBeNull();
    expect(recovery.pendingCount).toBe(0);
    await expect(page.locator(".save-state-current")).toHaveText("同期済み");
    await Promise.all(
      names.map(async (name) => {
        const content = await readMain(name);
        const updatedAt = /^updated_at: (.+)$/m.exec(content)?.[1];
        expect(updatedAt).toBeDefined();
        const time = editTimes.get(name);
        if (!time || !updatedAt) throw new Error("Missing edit timestamp");
        expect(Date.parse(updatedAt)).toBeGreaterThanOrEqual(time.start);
        expect(Date.parse(updatedAt)).toBeLessThanOrEqual(time.end);
        const expected = edited(name).replace(
          /^updated_at: .+$/m,
          `updated_at: ${updatedAt}`,
        );
        expect(content).toBe(expected);
        expect(await readVault(name)).toBe(expected);
      }),
    );
    recoveryBodiesVerified = true;
    if (scenario.pinned) {
      await open("b", await readMain("b"));
      await tap(menu);
      await tap(
        page.getByRole("menuitem", { name: "固定を解除", exact: true }),
      );
    }
    await tap(menu);
    await tap(
      page.getByRole("menuitem", { name: "すべてのタブを閉じる", exact: true }),
    );
    await expect(
      compact
        ? selector.locator('optgroup[label="開いているファイル"] option')
        : tabs.getByRole("tab"),
    ).toHaveCount(0);
    await expect(editor).toHaveCount(0);
  } finally {
    try {
      if (recoveryObserved) {
        const recovery = await page
          .evaluate(() => {
            const { observer, ...timing } = Reflect.get(
              window,
              "slateTouchRecovery",
            );
            observer?.disconnect();
            Reflect.deleteProperty(window, "slateTouchRecovery");
            return timing;
          })
          .catch((error) => ({ observationError: String(error) }));
        await test.info().attach("tab-recovery-response", {
          body: JSON.stringify({
            action: scenario.name,
            pinned: scenario.pinned,
            useServerOutage,
            allBodiesVerified: recoveryBodiesVerified,
            ...recovery,
          }),
          contentType: "application/json",
        });
      }
    } finally {
      if (useServerOutage) await removeOutageMarker(outageMarker);
      else await context.setOffline(false);
    }
  }
}
