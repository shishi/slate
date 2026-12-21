import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

for (const restoreAsCopy of [false, true]) {
  test(`server deletion retains offline edits and restores them after a lost response (${restoreAsCopy ? "new path" : "original path"})`, async ({
    page,
    request,
  }) => {
    const path = restoreAsCopy
      ? "deleted-edit-copy.html"
      : "deleted-edit-recovery.html";
    const restoredPath = restoreAsCopy ? "restored-edit-copy.txt" : path;
    const initial = "<p>original</p>";
    const local = "<p>offline editing survives deletion</p>";
    const latest = "<p>latest local editing survives deletion</p>";
    const created = await request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path,
        content: initial,
      },
    });
    expect(created.ok()).toBe(true);
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "編集", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await page.context().setOffline(true);
    await editor.fill(local);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    const trashed = await request.post("/api/v1/operations/trash", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path,
      },
    });
    expect(trashed.ok()).toBe(true);
    await page.context().setOffline(false);
    await expect(
      page.getByText("サーバーでは削除されています", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "サーバー版を使用", exact: true }),
    ).toHaveCount(0);
    await editor.fill(latest);
    await expect(
      page
        .getByRole("region", { name: "ローカル版", exact: true })
        .locator("pre"),
    ).toHaveText(latest);
    const downloaded = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "編集内容をダウンロード", exact: true })
      .click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe(path);
    const file = await download.path();
    expect(file).not.toBeNull();
    expect(await readFile(file as string, "utf8")).toBe(latest);
    await page.context().setOffline(true);
    await page.reload();
    await expect(
      page.getByText("サーバーでは削除されています", { exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: "ローカル版", exact: true })
        .locator("pre"),
    ).toHaveText(latest);
    expect((await request.get(`/api/v1/files?path=${path}`)).status()).toBe(
      404,
    );
    // The newest edit is sent again once the page is online and the server
    // refuses it again. Hold that answer until the destination has been typed.
    let releaseResentSave!: () => void;
    const resentSaveReleased = new Promise<void>((resolve) => {
      releaseResentSave = resolve;
    });
    await page.route("**/api/v1/operations/save", async (route) => {
      try {
        const response = await route.fetch();
        await resentSaveReleased;
        await route.fulfill({ response });
      } catch {
        // The page that sent the request was reloaded.
        await route.abort().catch(() => undefined);
      }
    });
    const storedConflicts = () =>
      page.evaluate(
        (conflictPath) =>
          new Promise<number>((resolve, reject) => {
            const opening = indexedDB.open("slate");
            opening.onerror = () => reject(opening.error);
            opening.onsuccess = () => {
              const database = opening.result;
              const reading = database
                .transaction("conflicts")
                .objectStore("conflicts")
                .getAll();
              reading.onerror = () => reject(reading.error);
              reading.onsuccess = () => {
                database.close();
                resolve(
                  reading.result.filter(
                    (conflict) => conflict.path === conflictPath,
                  ).length,
                );
              };
            };
          }),
        path,
      );
    await page.context().setOffline(false);
    await page.reload();
    const resentSave = page.waitForResponse("**/api/v1/operations/save");
    await expect(
      page.getByText("サーバーでは削除されています", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("treeitem", { name: path, exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: `${path} を閉じる`, exact: true })
      .click();
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await expect(
      page
        .getByRole("region", { name: "ローカル版", exact: true })
        .locator("pre"),
    ).toHaveText(latest);
    const occupiedPath = restoreAsCopy
      ? "occupied-copy.html"
      : "occupied-recovery.html";
    const occupied = await request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path: occupiedPath,
        content: initial,
      },
    });
    expect(occupied.ok()).toBe(true);
    const destination = page.getByRole("textbox", {
      name: "復元先のパス",
      exact: true,
    });
    await destination.fill(occupiedPath);
    const conflictsBeforeAnswer = await storedConflicts();
    releaseResentSave();
    expect((await resentSave).status()).toBe(404);
    // The refused save is stored as another conflict of the same file. The
    // typed destination must survive it.
    await expect.poll(storedConflicts).toBeGreaterThan(conflictsBeforeAnswer);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(destination).toHaveValue(occupiedPath);
    await page
      .getByRole("button", { name: "編集内容を復元", exact: true })
      .click();
    await expect(
      page.getByText(
        "復元先にファイルがあります。別のパスを指定してください。",
        {
          exact: true,
        },
      ),
    ).toBeVisible();
    expect(
      (await (await request.get(`/api/v1/files?path=${occupiedPath}`)).json())
        .content,
    ).toBe(initial);
    await destination.fill(restoredPath);
    let releaseResponse!: () => void;
    let uploadCompleted!: () => void;
    const responseReleased = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const uploaded = new Promise<void>((resolve) => {
      uploadCompleted = resolve;
    });
    await page.route(
      "**/api/v1/operations/upload?**",
      async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        uploadCompleted();
        await responseReleased;
        await route.abort("failed");
      },
      { times: 1 },
    );
    await page
      .getByRole("button", { name: "編集内容を復元", exact: true })
      .click();
    await uploaded;
    try {
      await expect(
        page.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveAttribute("contenteditable", "false");
    } finally {
      releaseResponse();
    }
    await expect(
      page.getByText(
        "復元の結果を確認できていません。元の内容は端末に保持しています。同じ復元先で再試行して結果を確認できます。",
        { exact: true },
      ),
    ).toBeVisible();
    expect(
      (await (await request.get(`/api/v1/files?path=${restoredPath}`)).json())
        .content,
    ).toBe(latest);
    await page.reload();
    await expect(
      page.getByText("サーバーでは削除されています", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("textbox", { name: "復元先のパス", exact: true })
      .fill(restoredPath);
    await page
      .getByRole("button", { name: "編集内容を復元", exact: true })
      .click();
    await expect(
      page.getByText("サーバーでは削除されています", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveText(latest);
    const afterRestore = "<p>editing after restoration</p>";
    await page
      .getByRole("textbox", { name: "本文エディター" })
      .fill(afterRestore);
    await expect
      .poll(
        async () =>
          (
            await (
              await request.get(`/api/v1/files?path=${restoredPath}`)
            ).json()
          ).content,
      )
      .toBe(afterRestore);
    await page.reload();
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveText(afterRestore);
    await expect(
      page.getByText("サーバーでは削除されています", { exact: true }),
    ).toHaveCount(0);
    if (restoreAsCopy) {
      expect((await request.get(`/api/v1/files?path=${path}`)).status()).toBe(
        404,
      );
      await expect(
        page.getByRole("treeitem", { name: path, exact: true }),
      ).toHaveCount(0);
    }
  });
}

test("deleted edits can be discarded offline after confirmation without changing a recreated server file", async ({
  page,
  request,
}) => {
  const path = "discard-deleted-edit.html";
  const original = "<p>original</p>";
  const local = "<p>local edit</p>";
  const latest = "<p>latest local edit</p>";
  const server = "<p>recreated server file</p>";
  const otherPath = "kept-discard.html";
  const create = (content: string, targetPath = path) =>
    request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path: targetPath,
        content,
      },
    });
  expect((await create(original)).ok()).toBe(true);
  expect((await create(original, otherPath)).ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: otherPath, exact: true })
    .press("Enter");
  await expect(
    page.getByRole("tab", { name: otherPath, exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    path,
  );
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toHaveText(original);
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.context().setOffline(true);
  await editor.fill(local);
  await expect(page.locator(".save-state-current")).toHaveText(
    "この端末に保存済み・未同期",
  );
  expect(
    (
      await request.post("/api/v1/operations/trash", {
        data: {
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "playwright",
          path,
        },
      })
    ).ok(),
  ).toBe(true);
  await page.context().setOffline(false);
  await expect(
    page.getByText("サーバーでは削除されています", { exact: true }),
  ).toBeVisible();
  await page.context().setOffline(true);
  const saving = await page.evaluateHandle(
    ({ path, latest }) => {
      const held = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const put = IDBObjectStore.prototype.put;
      // The claim is written before the offline save takes the file mutation lock.
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        const claim = args[0]?.value;
        if (
          this.name === "settings" &&
          claim?.kind === "pending" &&
          claim.requestedPath === path &&
          claim.payload.content === latest
        ) {
          IDBObjectStore.prototype.put = put;
          void navigator.locks.request("slate-browser-mutation", async () => {
            held.resolve();
            await resume.promise;
          });
        }
        return request;
      };
      return { held: held.promise, release: () => resume.resolve() };
    },
    { path, latest },
  );
  await editor.fill(latest);
  await expect(
    page
      .getByRole("region", { name: "ローカル版", exact: true })
      .locator("pre"),
  ).toHaveText(latest);
  await saving.evaluate((save) => save.held);
  try {
    expect((await create(server)).ok()).toBe(true);
    page.once("dialog", (dialog) => dialog.dismiss());
    const discard = page.getByRole("button", {
      name: "編集内容を破棄",
      exact: true,
    });
    await discard.click();
    await expect(editor).toHaveText(latest);
    await expect(
      page.getByText("サーバーでは削除されています", { exact: true }),
    ).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await discard.click();
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await page
      .getByRole("treeitem", { name: otherPath, exact: true })
      .press("Enter");
  } finally {
    await saving.evaluate((save) => save.release());
  }
  await expect(page.getByRole("tab", { name: path, exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toHaveText(original);
  await expect(
    page.getByRole("tab", { name: otherPath, exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(
    page.getByText("サーバーでは削除されています", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("treeitem", { name: path, exact: true }),
  ).toHaveCount(0);
  expect(
    (await (await request.get(`/api/v1/files?path=${path}`)).json()).content,
  ).toBe(server);
  await page.context().setOffline(false);
  await page.reload();
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toHaveText(server);
  await expect(
    page.getByText("サーバーでは削除されています", { exact: true }),
  ).toHaveCount(0);
});

test("independent device edits merge through newer typing and local Undo while overlaps keep both versions", async ({
  page,
  browser,
  baseURL,
}) => {
  const mobile = process.env.SLATE_HISTORY_MOBILE === "1";
  if (mobile) await page.setViewportSize({ width: 390, height: 844 });
  const secondContext = await browser.newContext({
    baseURL,
    viewport: mobile
      ? { width: 390, height: 844 }
      : { width: 1280, height: 720 },
  });
  const second = await secondContext.newPage();
  try {
    const path = "text-merge-journey.html";
    const initial =
      "<header>head</header>\n<main>middle</main>\n<footer>tail</footer>";
    const remote =
      "<header>remote head</header>\n<main>middle</main>\n<footer>remote tail</footer>";
    const local = initial.replace("middle", "middle local");
    const combined = remote.replace("middle", "newer middle local");
    const read = async () =>
      (await page.request.get(`/api/v1/files?path=${path}`)).json();
    expect(
      (
        await page.request.post("/api/v1/operations/create-file", {
          data: {
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "playwright",
            path,
            content: initial,
          },
        })
      ).ok(),
    ).toBe(true);
    for (const device of [page, second]) {
      await device.goto("/");
      await device
        .getByRole("treeitem", { name: path, exact: true })
        .press("Enter");
      await device.getByRole("button", { name: "編集", exact: true }).click();
    }
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    const secondEditor = second.getByRole("textbox", {
      name: "本文エディター",
    });
    await secondEditor.fill(remote);
    await expect.poll(async () => (await read()).content).toBe(remote);
    // Type in the unchanged middle so Undo must remain mapped between both remote changes.
    const placeAtMiddle = async (side: "before" | "after") => {
      await editor.focus();
      await editor.evaluate((element, side) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const start = node.textContent?.indexOf("middle") ?? -1;
          if (start < 0) continue;
          const selection = window.getSelection();
          if (!selection) throw new Error("editor selection missing");
          selection.collapse(
            node,
            side === "after" ? start + "middle".length : start,
          );
          return;
        }
        throw new Error("middle editor text missing");
      }, side);
    };
    await placeAtMiddle("after");
    let release = () => {};
    let notify = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const committed = new Promise<void>((resolve) => {
      notify = resolve;
    });
    let mergedRevision = "";
    const mergedContent = remote.replace("middle", "middle local");
    let first = true;
    await page.route("**/api/v1/operations/save", async (route) => {
      const response = await route.fetch();
      if (first) {
        first = false;
        const result = await response.json();
        expect(result).toMatchObject({ merged: true, content: mergedContent });
        mergedRevision = result.revision;
        notify();
        await held;
      }
      await route.fulfill({ response });
    });
    await page.keyboard.insertText(" local");
    await expect(editor.locator(".cm-line")).toHaveText(local.split("\n"));
    await committed;
    try {
      await placeAtMiddle("before");
      await page.keyboard.insertText("newer ");
      await expect(editor.locator(".cm-line")).toHaveText(
        local.replace("middle", "newer middle").split("\n"),
      );
    } finally {
      release();
    }
    await expect(editor.locator(".cm-line")).toHaveText(combined.split("\n"));
    await expect.poll(async () => (await read()).content).toBe(combined);
    const file = await read();
    const readReplica = () =>
      page.evaluate(async (entryPath) => {
        const opening = indexedDB.open("slate");
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          opening.onsuccess = () => resolve(opening.result);
          opening.onerror = () => reject(opening.error);
        });
        const request = database
          .transaction("replica")
          .objectStore("replica")
          .get(entryPath);
        const record = await new Promise<{ revision: string }>(
          (resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          },
        );
        database.close();
        return record;
      }, path);
    await expect
      .poll(async () => (await readReplica()).revision)
      .toBe(file.revision);
    await expect(page.locator(".save-state-current")).toHaveText("同期済み");
    await editor.press("ControlOrMeta+z");
    await expect(editor.locator(".cm-line")).toHaveText(
      mergedContent.split("\n"),
    );
    await editor.press("ControlOrMeta+z");
    await expect(editor.locator(".cm-line")).toHaveText(remote.split("\n"));
    await expect.poll(async () => (await read()).content).toBe(remote);
    const history = await (
      await page.request.get(`/api/v1/revisions?path=${path}`)
    ).json();
    expect(history.revisions).toContainEqual(
      expect.objectContaining({
        kind: "save",
        revision: mergedRevision,
        available: true,
      }),
    );
    const retained = await page.request.get(
      `/api/v1/revisions/read?path=${path}&revision=${mergedRevision}`,
    );
    expect(retained.ok()).toBe(true);
    expect((await retained.json()).content).toBe(mergedContent);
    await page.unroute("**/api/v1/operations/save");
    // A queued local save is not a confirmed server baseline. Confirm it before Undo.
    await page.context().setOffline(true);
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText(" offlineY");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await page.context().setOffline(false);
    await expect
      .poll(
        async () =>
          (
            await (
              await second.request.get(`/api/v1/files?path=${path}`)
            ).json()
          ).content,
      )
      .toBe(`${remote} offlineY`);
    await editor.press("ControlOrMeta+z");
    await expect(editor.locator(".cm-line")).toHaveText(remote.split("\n"));
    await expect.poll(async () => (await read()).content).toBe(remote);
    await expect(
      page.getByRole("region", { name: `同期競合: ${path}` }),
    ).toHaveCount(0);
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await page.context().setOffline(true);
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText(" reloadY");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await page.reload();
    await expect(editor.locator(".cm-line")).toHaveText(
      `${remote} reloadY`.split("\n"),
    );
    await page.context().setOffline(false);
    await expect
      .poll(async () => (await read()).content)
      .toBe(`${remote} reloadY`);
    await editor.fill(remote);
    await expect.poll(async () => (await read()).content).toBe(remote);
    await expect(editor.locator(".cm-line")).toHaveText(remote.split("\n"));
    await expect(
      page.getByRole("region", { name: `同期競合: ${path}` }),
    ).toHaveCount(0);
    await second.reload();
    await expect(secondEditor.locator(".cm-line")).toHaveText(
      remote.split("\n"),
    );
    const remoteOverlap = remote.replace("middle", "remote overlap");
    await secondEditor.fill(remoteOverlap);
    await expect.poll(async () => (await read()).content).toBe(remoteOverlap);
    const localOverlap = remote.replace("middle", "local overlap");
    await editor.fill(localOverlap);
    await expect(
      page.getByRole("region", { name: `同期競合: ${path}` }),
    ).toBeVisible();
    await expect(editor.locator(".cm-line")).toHaveText(
      localOverlap.split("\n"),
    );
    const panel = page.getByRole("region", { name: `同期競合: ${path}` });
    await expect(panel).toContainText("local overlap");
    await expect(panel).toContainText("remote overlap");
    expect((await read()).content).toBe(remoteOverlap);
  } finally {
    await secondContext.close();
  }
});
