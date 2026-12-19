import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { removeOutageMarker } from "./outage-marker";
import { replaceServedRoot } from "./served-file";

function storedVersion(page: Page) {
  return page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const opening = indexedDB.open("slate");
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const database = opening.result;
          database.close();
          resolve(database.version);
        };
      }),
  );
}

async function storedOwners(page: Page, path: string, id: string) {
  return page.evaluate(
    async ({ path, id }) => {
      const request = <T>(read: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        });
      const db = await request(indexedDB.open("slate"));
      try {
        const current = db.version === 9;
        const tx = db.transaction([
          "pendingOperations",
          "byteSnapshots",
          ...(current ? ["fileContents", "localFiles"] : []),
        ]);
        const [pending, owner, local, physical] = await Promise.all([
          request(tx.objectStore("pendingOperations").getAll()),
          request(tx.objectStore("byteSnapshots").get(id)),
          current ? request(tx.objectStore("localFiles").get(path)) : undefined,
          current ? request(tx.objectStore("fileContents").get(id)) : undefined,
        ]);
        const content = current ? physical?.bytes : owner?.bytes;
        return {
          version: db.version,
          queuedFile:
            pending
              .flatMap((record) => record.upload?.files ?? [])
              .find((file) => file.path === path)?.content ?? null,
          queuedEdits: pending
            .filter((record) => typeof record.content === "string")
            .map(({ path, content }) => ({ path, content })),
          snapshotKeys: owner ? Object.keys(owner).sort() : null,
          local: local ?? null,
          inIndexedDb: typeof navigator.storage?.getDirectory !== "function",
          bytes: content
            ? [
                ...(content instanceof Blob
                  ? new Uint8Array(await content.arrayBuffer())
                  : content),
              ]
            : null,
        };
      } finally {
        db.close();
      }
    },
    { path, id },
  );
}

async function expectOfflineRange(page: Page, path: string, bytes: Buffer) {
  const range = await page.evaluate(async (path) => {
    const result = await fetch(
      `/api/v1/content?path=${encodeURIComponent(path)}`,
      { headers: { Range: "bytes=1-2" } },
    );
    return [
      result.status,
      result.headers.get("Content-Range"),
      result.headers.get("Content-Length"),
      [...new Uint8Array(await result.arrayBuffer())],
    ];
  }, path);
  expect(range).toEqual([
    206,
    `bytes 1-2/${bytes.length}`,
    "2",
    [...bytes.subarray(1, 3)],
  ]);
}

async function legacyLocalBytes(page: Page, path: string) {
  return page.evaluate(async (path) => {
    if (typeof navigator.storage?.getDirectory === "function") {
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle(path)).getFile();
      return [...new Uint8Array(await file.arrayBuffer())];
    }
    const request = <T>(read: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
    const db = await request(indexedDB.open("slate-local-vault"));
    try {
      const file = await request(
        db.transaction("files").objectStore("files").get(path),
      );
      return file ? [...file.content] : null;
    } finally {
      db.close();
    }
  }, path);
}

async function uploadOffline(page: Page, path: string, bytes: Buffer) {
  await mkdir(test.info().outputDir, { recursive: true });
  const source = test.info().outputPath(path);
  await writeFile(source, bytes);
  await page
    .getByLabel("ファイル一覧へファイルをアップロード")
    .setInputFiles(source);
  await expect(
    page.getByText(
      "1件のファイルを端末に保持しました。再接続後にアップロードします。",
      { exact: true },
    ),
  ).toBeAttached();
}

test("opens the mobile Vault offline after updating an older content worker without losing the previous tab's edit", async ({
  page,
  context,
  request,
}) => {
  const oldRoot = process.env.SLATE_SNAPSHOT_UPDATE_V8_WEB_ROOT;
  const newRoot = process.env.SLATE_UPDATE_NEW_WEB_ROOT;
  if (!oldRoot || !newRoot) {
    test.skip(true, "requires v8 and v9 web artifacts");
    return;
  }
  const outage = process.env.SLATE_E2E_OUTAGE_MARKER;
  if (!outage) throw new Error("SLATE_E2E_OUTAGE_MARKER is required");
  test.setTimeout(120_000);
  const root = resolve(process.env.SLATE_UPDATE_WEB_ROOT ?? "apps/web/dist");
  const name = `snapshot-update-${crypto.randomUUID()}.txt`;
  const initial = "before";
  const addition = "未送信の本文を新版でも読めます。";
  const edited = initial + addition;
  const uploads = [8, 9].map((version) => {
    const bytes = Buffer.concat([Buffer.from([255, version]), randomBytes(30)]);
    return {
      path: `snapshot-v${version}-${crypto.randomUUID()}.bin`,
      bytes,
      id: createHash("sha256").update(bytes).digest("hex"),
    };
  });
  await writeFile(resolve("data/e2e-vault", name), initial);
  const touch = !!test.info().project.use.hasTouch;
  const activate = (item: ReturnType<Page["getByRole"]>) =>
    touch ? item.tap() : item.click();
  const openNote = async (tab: Page) => {
    await expect(tab.locator(".app-header")).toBeVisible();
    const drawer = tab.getByRole("button", {
      name: "ファイル一覧を開く",
      exact: true,
    });
    if (await drawer.isVisible()) await activate(drawer);
    await activate(tab.getByRole("treeitem", { name, exact: true }));
    return tab.getByRole("textbox", { name: "本文エディター" });
  };
  try {
    await replaceServedRoot(oldRoot, root);
    await page.goto("/");
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    const editor = await openNote(page);
    await context.setOffline(true);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(editor).toHaveJSProperty("textContent", initial);
    await activate(editor);
    await expect(editor).toBeFocused();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.insertText(addition);
    await expect(editor).toHaveJSProperty("textContent", edited);
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await writeFile(outage, "network-api\n");
    await page.evaluate(() => {
      // v8 publishes a local filename only when the device reports offline.
      // Keep WebKit's file reader online while the proxy drops every API request.
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
    });
    await context.setOffline(false);
    const earlier = uploads[0];
    await uploadOffline(page, earlier.path, earlier.bytes);
    await expect(
      page.getByRole("treeitem", { name: earlier.path, exact: true }),
    ).toBeAttached();
    expect(await legacyLocalBytes(page, earlier.path)).toEqual([
      ...earlier.bytes,
    ]);
    await expectOfflineRange(page, earlier.path, earlier.bytes);
    await page.evaluate(() => Reflect.deleteProperty(navigator, "onLine"));
    const v8 = await storedOwners(page, earlier.path, earlier.id);
    expect(v8).toMatchObject({
      version: 8,
      queuedFile: {
        byteSnapshotId: earlier.id,
        byteLength: earlier.bytes.length,
      },
      snapshotKeys: ["bytes", "id"],
      bytes: [...earlier.bytes],
    });
    expect(v8.queuedEdits.filter((edit) => edit.path === name)).toEqual([
      { path: name, content: edited },
    ]);
    expect(await readFile(resolve("data/e2e-vault", name), "utf8")).toBe(
      initial,
    );
    await expect(
      readFile(resolve("data/e2e-vault", earlier.path)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await replaceServedRoot(newRoot, root);
    const next = await context.newPage();
    const shell = await readFile(resolve(newRoot, "index.html"), "utf8");
    await next.route("**/activity?new-reader", (route) =>
      route.fulfill({ contentType: "text/html", body: shell }),
    );
    await next.goto("/activity?new-reader");
    const retry = next.getByRole("button", { name: "再試行", exact: true });
    await expect(next.getByRole("alert")).toContainText(
      "端末のファイルを読み取るにはアプリの更新が必要",
    );
    expect(await storedVersion(next)).toBe(8);
    await expect
      .poll(
        () =>
          next.evaluate(
            async () =>
              !!(await navigator.serviceWorker.getRegistration())?.waiting,
          ),
        { timeout: 120_000 },
      )
      .toBe(true);
    await next.evaluate(() => history.replaceState(null, "", "/"));
    await writeFile(outage, "network\n");
    const reloaded = next.waitForEvent("load");
    await activate(retry);
    await reloaded;
    await expect(next.getByRole("alert")).toContainText(
      "別の Slate タブを閉じて",
    );
    expect(await storedVersion(next)).toBe(8);
    await page.close();
    await activate(retry);
    await expect(await openNote(next)).toHaveJSProperty("textContent", edited);
    expect(await storedVersion(next)).toBe(9);
    await next.reload();
    await expect(
      next.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveJSProperty("textContent", edited);
    expect(await readFile(resolve("data/e2e-vault", name), "utf8")).toBe(
      initial,
    );
    const migrated = await storedOwners(next, earlier.path, earlier.id);
    expect(migrated.queuedEdits.filter((edit) => edit.path === name)).toEqual([
      { path: name, content: edited },
    ]);
    await uploadOffline(next, uploads[1].path, uploads[1].bytes);
    for (const { path, bytes, id } of uploads) {
      const owners = await storedOwners(next, path, id);
      expect(owners).toMatchObject({
        version: 9,
        queuedFile: { byteSnapshotId: id, byteLength: bytes.length },
        snapshotKeys: ["id"],
        bytes: [...bytes],
      });
      if (owners.inIndexedDb)
        expect(owners.local).toEqual({ path, contentId: id });
      await expectOfflineRange(next, path, bytes);
    }
    expect(await readFile(resolve("data/e2e-vault", name), "utf8")).toBe(
      initial,
    );
    for (const { path } of uploads) {
      await expect(
        readFile(resolve("data/e2e-vault", path)),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    await removeOutageMarker(outage);
    await expect
      .poll(
        async () =>
          (
            await (
              await request.get("/api/v1/files", { params: { path: name } })
            ).json()
          ).content,
      )
      .toBe(edited);
    for (const { path, bytes, id } of uploads) {
      await expect
        .poll(() =>
          readFile(resolve("data/e2e-vault", path)).then(
            (file) => file.toString("hex"),
            () => undefined,
          ),
        )
        .toBe(bytes.toString("hex"));
      await expect
        .poll(async () => (await storedOwners(next, path, id)).snapshotKeys)
        .toBeNull();
      const remaining = await storedOwners(next, path, id);
      if (remaining.inIndexedDb)
        expect(remaining.local).toEqual({ path, contentId: id });
      expect(remaining.bytes).toEqual(remaining.local ? [...bytes] : null);
    }
  } finally {
    await removeOutageMarker(outage);
    await replaceServedRoot(newRoot, root);
  }
});
