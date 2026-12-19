import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { expectRestoredEntry } from "./operation-refresh";
import { pdfFixture } from "./pdf-fixture";

test("uploads a large Explorer file offline and preserves every byte through browser restart, download and reconnect", async ({
  playwright,
  browserName,
  baseURL,
}, testInfo) => {
  test.setTimeout(90_000);
  const path = "large-offline.bin";
  const directory = await mkdtemp(join(tmpdir(), "slate-large-upload-"));
  const bytes = Buffer.alloc(
    129 * 1024 * 1024,
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz~!",
  );
  const digest = (value: Uint8Array) =>
    createHash("sha256").update(value).digest("hex");
  const expected = { size: bytes.length, sha256: digest(bytes) };
  await writeFile(join(directory, path), bytes);
  const options = {
    ...testInfo.project.use.launchOptions,
    channel: testInfo.project.use.channel,
    headless: testInfo.project.use.headless,
    baseURL,
    acceptDownloads: true,
  };
  let context = await playwright[browserName].launchPersistentContext(
    join(directory, "profile"),
    options,
  );
  const measurements: Record<string, unknown> = {
    browser: context.browser()?.version(),
    project: testInfo.project.name,
    headless: testInfo.project.use.headless ?? true,
    thresholds: { reactionMs: 100, localOperationUsableMs: 2000 },
  };
  try {
    let page = context.pages()[0] ?? (await context.newPage());
    const scripts: { path: string; sha256: string }[] = [];
    const scriptReads: Promise<void>[] = [];
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith("/assets/") && url.pathname.endsWith(".js")) {
        scriptReads.push(
          (async () => {
            const actual = await response.body();
            const built = await readFile(
              join(process.cwd(), "apps/web/dist", url.pathname),
            );
            expect(digest(actual)).toBe(digest(built));
            scripts.push({ path: url.pathname, sha256: digest(actual) });
          })(),
        );
      }
    });
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await expect(
      page.getByRole("treeitem", { name: "note.md", exact: true }),
    ).toBeVisible();
    const initialScripts = await page.evaluate(() =>
      Array.from(document.scripts)
        .map((script) => script.src)
        .filter(Boolean)
        .map((url) => new URL(url).pathname),
    );
    expect(initialScripts.length).toBeGreaterThan(0);
    await context.setOffline(true);
    await page.evaluate(() => {
      const observation = {
        start: 0,
        reaction: 0,
        usable: 0,
        visibility: document.visibilityState,
      };
      Object.assign(window, { uploadObservation: observation });
      document.addEventListener(
        "input",
        (event) => {
          if (
            !(event.target instanceof HTMLInputElement) ||
            event.target.type !== "file"
          )
            return;
          observation.start = event.timeStamp;
          observation.visibility = document.visibilityState;
          const frame = () => {
            const text = document.body.innerText;
            if (
              !observation.reaction &&
              text.includes("アップロードしています…")
            )
              observation.reaction = performance.now();
            if (
              text.includes(
                "1件のファイルを端末に保持しました。再接続後にアップロードします。",
              ) &&
              document.querySelector(
                '[role="treeitem"][aria-label="large-offline.bin"]',
              )
            )
              observation.usable = performance.now();
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        },
        { capture: true, once: true },
      );
    });
    const explorer = page.getByRole("region", { name: "ファイル一覧" });
    await explorer.focus();
    await explorer.press("Shift+F10");
    const choosing = page.waitForEvent("filechooser");
    await page
      .getByRole("menu", { name: "ファイル一覧 の操作" })
      .getByRole("menuitem", { name: "ファイルをアップロード" })
      .click();
    await (await choosing).setFiles(join(directory, path));
    await expect(
      page.getByText(
        "1件のファイルを端末に保持しました。再接続後にアップロードします。",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("treeitem", { name: path, exact: true }),
    ).toBeVisible();
    await page.waitForFunction(
      () =>
        (window as unknown as { uploadObservation: { usable: number } })
          .uploadObservation.usable > 0,
    );
    const timing = await page.evaluate(
      () =>
        (
          window as unknown as {
            uploadObservation: {
              start: number;
              reaction: number;
              usable: number;
              visibility: string;
            };
          }
        ).uploadObservation,
    );
    measurements.upload = {
      reactionMs: timing.reaction - timing.start,
      usableMs: timing.usable - timing.start,
      visibility: timing.visibility,
    };
    expect(timing.start).toBeGreaterThan(0);
    expect(timing.reaction).toBeGreaterThan(timing.start);
    expect(timing.usable).toBeGreaterThan(timing.start);
    const fileOpenStarted = performance.now();
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await page.waitForFunction((size) => {
      const editor = document.querySelector(".cm-content") as HTMLElement & {
        cmTile?: { root: { view: { state: { doc: { length: number } } } } };
      };
      return (
        editor?.getAttribute("contenteditable") === "false" &&
        editor.cmTile?.root.view.state.doc.length === size
      );
    }, bytes.length);
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
    const fileOpenMs = performance.now() - fileOpenStarted;
    measurements.fileOpenMs = fileOpenMs;
    const pending = await page.evaluate(async (path) => {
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
        const store = database.version === 8 ? "byteSnapshots" : "fileContents";
        const transaction = database.transaction(
          [...new Set(["pendingOperations", "byteSnapshots", store])],
          "readonly",
        );
        const records = await request<
          {
            upload?: {
              files?: {
                path: string;
                content: { byteSnapshotId: string; byteLength: number };
              }[];
            };
          }[]
        >(transaction.objectStore("pendingOperations").getAll());
        const reference = records
          .flatMap((record) => record.upload?.files ?? [])
          .find((file) => file.path === path)?.content;
        if (!reference) return null;
        if (database.version !== 8) {
          const owner = await request(
            transaction
              .objectStore("byteSnapshots")
              .get(reference.byteSnapshotId),
          );
          if (
            !owner ||
            Object.keys(owner).length !== 1 ||
            owner.id !== reference.byteSnapshotId
          )
            return null;
        }
        const snapshot = await request<
          { bytes: Uint8Array<ArrayBuffer> | Blob } | undefined
        >(transaction.objectStore(store).get(reference.byteSnapshotId));
        if (!snapshot) return null;
        const bytes =
          snapshot.bytes instanceof Blob
            ? await snapshot.bytes.arrayBuffer()
            : snapshot.bytes;
        return {
          size: bytes.byteLength,
          sha256: Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
          )
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join(""),
        };
      } finally {
        database.close();
      }
    }, path);
    measurements.pending = pending;
    expect(pending).toEqual(expected);
    await Promise.all(scriptReads);
    expect(scripts.length).toBeGreaterThan(0);
    measurements.scripts = scripts;
    await context.close();
    context = await playwright[browserName].launchPersistentContext(
      join(directory, "profile"),
      { ...options, offline: true },
    );
    page = context.pages()[0] ?? (await context.newPage());
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const coldReady = await page.waitForFunction((size) => {
      const editor = document.querySelector(".cm-content") as HTMLElement & {
        cmTile?: { root: { view: { state: { doc: { length: number } } } } };
      };
      if (
        document.visibilityState !== "visible" ||
        document.querySelector(".document-path")?.textContent !==
          "large-offline.bin" ||
        editor?.getAttribute("contenteditable") !== "false" ||
        editor.cmTile?.root.view.state.doc.length !== size
      )
        return 0;
      const bounds = editor.getBoundingClientRect();
      const visible =
        getComputedStyle(editor).visibility === "visible" &&
        bounds.width > 0 &&
        bounds.height > 0 &&
        bounds.bottom > 0 &&
        bounds.right > 0 &&
        bounds.top < innerHeight &&
        bounds.left < innerWidth;
      // Browser time excludes assertion replies and their tracing snapshots.
      return visible ? performance.now() : 0;
    }, bytes.length);
    const restartMs = await coldReady.jsonValue();
    measurements.restartMs = restartMs;
    const model = await page.evaluate(async () => {
      const editor = document.querySelector(".cm-content") as HTMLElement & {
        cmTile: { root: { view: { state: { doc: { toString(): string } } } } };
      };
      const content = new TextEncoder().encode(
        editor.cmTile.root.view.state.doc.toString(),
      );
      return {
        size: content.length,
        sha256: Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", content)),
        )
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join(""),
      };
    });
    measurements.model = model;
    expect(model).toEqual(expected);
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .click({ button: "right" });
    const downloadLink = page
      .getByRole("menu", { name: `${path} の操作` })
      .getByRole("menuitem", { name: "ダウンロード", exact: true });
    const downloading = page.waitForEvent("download");
    const downloadStarted = performance.now();
    await downloadLink.click();
    const download = await downloading;
    const downloadPath = await download.path();
    const downloadMs = performance.now() - downloadStarted;
    if (!downloadPath) throw new Error("download did not produce a file");
    const downloaded = await readFile(downloadPath);
    measurements.download = {
      size: downloaded.length,
      sha256: digest(downloaded),
    };
    expect(measurements.download).toEqual(expected);
    measurements.downloadMs = downloadMs;
    const range = await page.evaluate(async (path) => {
      const response = await fetch(`/api/v1/content?path=${path}`, {
        headers: { Range: "bytes=0-15" },
      });
      return {
        status: response.status,
        range: response.headers.get("Content-Range"),
        bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
      };
    }, path);
    measurements.range = range;
    expect(range).toEqual({
      status: 206,
      range: `bytes 0-15/${bytes.length}`,
      bytes: [...bytes.subarray(0, 16)],
    });
    const reconnectRuntime = await page.evaluate(() => {
      const observation = {
        start: 0,
        reaction: 0,
        usable: 0,
        visibility: document.visibilityState,
      };
      Object.assign(window, { reconnectObservation: observation });
      window.addEventListener(
        "online",
        (event) => {
          observation.start = event.timeStamp;
          observation.visibility = document.visibilityState;
          const frame = () => {
            const busy =
              document
                .querySelector("button.sync-button")
                ?.getAttribute("aria-busy") === "true";
            if (busy && !observation.reaction)
              observation.reaction = performance.now();
            if (observation.reaction && !busy)
              observation.usable = performance.now();
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        },
        { once: true },
      );
      return {
        scripts: Array.from(document.scripts)
          .map((script) => script.src)
          .filter(Boolean),
        visibility: document.visibilityState,
      };
    });
    measurements.reconnectRuntime = reconnectRuntime;
    expect(
      reconnectRuntime.scripts.map((url) => new URL(url).pathname),
    ).toEqual(initialScripts);
    const reconnectStarted = performance.now();
    await context.setOffline(false);
    await expect
      .poll(
        () =>
          stat(join(process.cwd(), "data/e2e-vault", path)).then(
            (file) => file.size,
            () => 0,
          ),
        { timeout: 15_000, intervals: [25, 50, 100] },
      )
      .toBe(expected.size);
    await page.waitForFunction(
      () =>
        (window as unknown as { reconnectObservation: { usable: number } })
          .reconnectObservation.usable > 0,
    );
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const opening = indexedDB.open("slate");
            opening.onsuccess = () => resolve(opening.result);
            opening.onerror = () => reject(opening.error);
          });
          try {
            return await new Promise<number>((resolve, reject) => {
              const reading = database
                .transaction("pendingOperations")
                .objectStore("pendingOperations")
                .count();
              reading.onsuccess = () => resolve(reading.result);
              reading.onerror = () => reject(reading.error);
            });
          } finally {
            database.close();
          }
        }),
      )
      .toBe(0);
    measurements.reconnectMs = performance.now() - reconnectStarted;
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const opening = indexedDB.open("slate");
            opening.onsuccess = () => resolve(opening.result);
            opening.onerror = () => reject(opening.error);
          });
          try {
            return await new Promise<number>((resolve, reject) => {
              const reading = database
                .transaction("byteSnapshots")
                .objectStore("byteSnapshots")
                .count();
              reading.onsuccess = () => resolve(reading.result);
              reading.onerror = () => reject(reading.error);
            });
          } finally {
            database.close();
          }
        }),
      )
      .toBe(0);
    const saved = await readFile(join(process.cwd(), "data/e2e-vault", path));
    measurements.saved = { size: saved.length, sha256: digest(saved) };
    expect(measurements.saved).toEqual(expected);
    const reconnect = await page.evaluate(
      () =>
        (
          window as unknown as {
            reconnectObservation: {
              start: number;
              reaction: number;
              usable: number;
              visibility: string;
            };
          }
        ).reconnectObservation,
    );
    measurements.reconnect = {
      reactionMs: reconnect.reaction - reconnect.start,
      usableMs: reconnect.usable - reconnect.start,
      visibility: reconnect.visibility,
    };
    const runtime = await page.evaluate(() => ({
      scripts: Array.from(document.scripts)
        .map((script) => script.src)
        .filter(Boolean),
      visibility: document.visibilityState,
    }));
    measurements.runtime = runtime;
    expect(runtime.scripts.map((url) => new URL(url).pathname)).toEqual(
      initialScripts,
    );
    expect.soft(reconnect.visibility).toBe("visible");
    expect
      .soft(
        reconnect.reaction - reconnect.start,
        "reconnect first visible reaction",
      )
      .toBeLessThanOrEqual(100);
    expect.soft(timing.visibility).toBe("visible");
    expect
      .soft(timing.reaction - timing.start, "upload first visible reaction")
      .toBeLessThanOrEqual(100);
    expect
      .soft(timing.usable - timing.start, "upload durable usable result")
      .toBeLessThanOrEqual(2000);
    expect
      .soft(restartMs, "offline browser restart usable result")
      .toBeLessThanOrEqual(2000);
    expect
      .soft(fileOpenMs, "complete readonly editor on file open")
      .toBeLessThanOrEqual(2000);
    expect.soft(downloadMs, "complete UI download").toBeLessThanOrEqual(2000);
  } finally {
    await testInfo.attach("large-file-observations", {
      body: JSON.stringify({ expected, ...measurements }, null, 2),
      contentType: "application/json",
    });
    await context.close();
    await rm(directory, { recursive: true, force: true });
    await rm(join(process.cwd(), "data/e2e-vault", path), { force: true });
  }
});

test("shows a symlink as entry information and restores it offline without opening the target", async ({
  page,
  context,
  request,
}) => {
  await symlink("note.md", join(process.cwd(), "data/e2e-vault/alias.md"));
  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/content" &&
      url.searchParams.get("path") === "alias.md"
    )
      requests.push(request.url());
  });
  await page.goto("/");
  const entry = page.getByRole("treeitem", { name: "alias.md", exact: true });
  await expect(entry.locator('[data-file-kind="symlink"]')).toBeVisible();
  await entry.press("Enter");
  const viewer = page.getByRole("region", {
    name: "ファイル情報",
    exact: true,
  });
  await expect(
    viewer.getByText("シンボリックリンク", { exact: true }),
  ).toBeVisible();
  await expect(viewer.getByText("note.md", { exact: true })).toBeVisible();
  await expect(
    viewer.getByRole("link", { name: "ダウンロード", exact: true }),
  ).toHaveCount(0);
  await entry.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "名前変更・移動", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "移動先のパス" })
    .fill("renamed-alias.md");
  await page.getByRole("button", { name: "移動", exact: true }).click();
  await expect(
    page.getByRole("treeitem", { name: "renamed-alias.md", exact: true }),
  ).toBeVisible();
  expect(
    await readlink(join(process.cwd(), "data/e2e-vault/renamed-alias.md")),
  ).toBe("note.md");
  await page.locator(".operation-notice summary").press("Escape");
  await page.locator(".operation-notice summary").click();
  await page
    .getByRole("button", { name: "移動を元に戻す", exact: true })
    .click();
  await expect(entry).toBeVisible();
  await entry.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "ごみ箱へ移動", exact: true })
    .click();
  await page
    .getByRole("button", { name: "ごみ箱へ移動する", exact: true })
    .click();
  await expect(entry).toHaveCount(0);
  await page.getByRole("button", { name: "ごみ箱を開く", exact: true }).click();
  // Each Trash item also shows its deletion time.
  await page
    .getByRole("option")
    .filter({ has: page.getByText("alias.md", { exact: true }).first() })
    .click();
  await page
    .getByRole("dialog", { name: "ごみ箱の内容" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await page
    .getByRole("button", { name: "元の場所へ復元", exact: true })
    .click();
  await expectRestoredEntry(page, entry);
  expect(await readlink(join(process.cwd(), "data/e2e-vault/alias.md"))).toBe(
    "note.md",
  );
  await entry.press("Enter");
  await expect(viewer.getByText("note.md", { exact: true })).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  await page.reload();
  await expect(viewer.getByText("note.md", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("tab", { name: "alias.md", exact: true }),
  ).toBeVisible();
  try {
    for (const cancel of [true, false]) {
      await entry.click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "ごみ箱へ移動", exact: true })
        .click();
      await page
        .getByRole("button", { name: "ごみ箱へ移動する", exact: true })
        .click();
      await expect(entry).toHaveCount(0);
      await page.reload();
      await expect(entry).toHaveCount(0);
      if (!cancel) {
        await context.setOffline(false);
        await expect
          .poll(async () =>
            (await request.get("/api/v1/files?path=alias.md")).status(),
          )
          .toBe(404);
        await expect(
          page.getByText("ごみ箱へ移動しました。", { exact: true }),
        ).toBeAttached();
        await page.locator(".operation-notice summary").press("Escape");
        await page.locator(".operation-notice summary").click();
        await expect(
          page.getByText("ごみ箱へ移動しました。", { exact: true }),
        ).toBeVisible();
      }
      await page.locator(".operation-notice summary").press("Escape");
      await page.locator(".operation-notice summary").click();
      await page
        .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
        .click();
      await expect(
        page.getByRole("button", {
          name: "ファイル操作を元に戻す",
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(entry).toBeVisible();
      await expect(async () => {
        expect(
          await readlink(join(process.cwd(), "data/e2e-vault/alias.md")),
        ).toBe("note.md");
      }).toPass({ timeout: 5_000 });
      await entry.press("Enter");
      await expect(viewer.getByText("note.md", { exact: true })).toBeVisible();
    }
  } finally {
    await context.setOffline(false);
  }
  expect(requests).toHaveLength(0);
});

test("renders selectable PDF text with page navigation, thumbnails, zoom and document search", async ({
  page,
  request,
}) => {
  const browserProblems: string[] = [];
  page.on("pageerror", (error) => browserProblems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "warning" || message.type() === "error")
      browserProblems.push(message.text());
  });
  await page.addInitScript(() =>
    Object.defineProperty(crypto, "randomUUID", {
      configurable: true,
      value: undefined,
    }),
  );
  expect(
    (
      await request.post("/api/v1/operations/upload", {
        params: {
          path: "two-pages.pdf",
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "pdf-viewer",
        },
        headers: { "Content-Type": "application/octet-stream" },
        data: pdfFixture([
          "First page Slate",
          "Second page needle needle",
          "Third page Slate",
        ]),
      })
    ).ok(),
  ).toBe(true);
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "two-pages.pdf", exact: true })
    .press("Enter");
  const viewer = page.getByRole("region", {
    name: "PDFビューアー",
    exact: true,
  });
  const text = viewer.locator(".textLayer");
  await expect(text).toContainText("First page Slate");
  const pages = viewer.locator(".pdf-pages");
  const pageInput = viewer.getByRole("spinbutton", {
    name: "ページ",
    exact: true,
  });
  const scaleInput = viewer.getByRole("combobox", {
    name: "拡大率",
    exact: true,
  });
  const searchInput = viewer.getByRole("textbox", {
    name: "PDF内検索",
    exact: true,
  });
  const pdfEntry = page.getByRole("treeitem", {
    name: "two-pages.pdf",
    exact: true,
  });
  await expect(pdfEntry).toBeFocused();
  await pdfEntry.press("ArrowRight");
  await expect(pageInput).toHaveValue("1");
  const nextPageButton = viewer.getByRole("button", {
    name: "次のページ",
    exact: true,
  });
  await pageInput.click();
  await page.keyboard.press("Tab");
  await expect(nextPageButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(pageInput).toHaveValue("2");
  await expect(nextPageButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(pageInput).toHaveValue("3");
  const previousPageButton = viewer.getByRole("button", {
    name: "前のページ",
    exact: true,
  });
  await pageInput.click();
  await page.keyboard.press("Shift+Tab");
  await expect(previousPageButton).toBeFocused();
  await page.keyboard.press("Space");
  await expect(pageInput).toHaveValue("2");
  await expect(previousPageButton).toBeFocused();
  await page.keyboard.press("Space");
  await expect(pageInput).toHaveValue("1");
  await viewer
    .getByRole("button", { name: "3ページのサムネイル", exact: true })
    .click();
  await page.keyboard.press("Tab");
  await expect(pages).toBeFocused();
  await page.keyboard.press("Home");
  await expect(pageInput).toHaveValue("1");
  await pages.click({ position: { x: 20, y: 20 } });
  await expect(pages).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect
    .poll(() => pages.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await page.keyboard.press("ArrowRight");
  await expect(pageInput).toHaveValue("2");
  await expect(text).toContainText("Second page needle needle");
  await page.keyboard.press("Home");
  await expect(pageInput).toHaveValue("1");
  await expect
    .poll(() => pages.evaluate((element) => element.scrollTop))
    .toBe(0);
  await page.keyboard.press("PageDown");
  await expect(pageInput).toHaveValue("2");
  await page.keyboard.press("PageUp");
  await expect(pageInput).toHaveValue("1");
  await page.keyboard.press("Space");
  await expect(pageInput).toHaveValue("2");
  await page.keyboard.press("Shift+Space");
  await expect(pageInput).toHaveValue("1");
  await page.keyboard.press("End");
  await expect(pageInput).toHaveValue("3");
  await page.keyboard.press("ArrowLeft");
  await expect(pageInput).toHaveValue("2");
  await page.keyboard.press("Home");
  await expect(pageInput).toHaveValue("1");
  await page.keyboard.press("+");
  await expect(scaleInput).toHaveValue("1.25");
  await expect
    .poll(() =>
      viewer
        .locator(".pdf-page canvas")
        .evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBe(765);
  await page.keyboard.press("-");
  await expect(scaleInput).toHaveValue("1");
  await page.keyboard.press("Control++");
  await expect(scaleInput).toHaveValue("1.25");
  await page.keyboard.press("Control+0");
  await expect(scaleInput).toHaveValue("1");
  await page.keyboard.press("Control+f");
  await expect(searchInput).toBeFocused();
  await searchInput.fill("needle");
  await expect(viewer.getByRole("status")).toHaveText("1 / 2件");
  await searchInput.press("Enter");
  await expect(viewer.getByRole("status")).toHaveText("2 / 2件");
  await searchInput.press("Shift+Enter");
  await expect(viewer.getByRole("status")).toHaveText("1 / 2件");
  await searchInput.press("Escape");
  await expect(searchInput).toHaveValue("");
  await expect(pages).toBeFocused();
  await page.keyboard.press("Home");
  await expect(text).toContainText("First page Slate");
  await viewer.getByRole("button", { name: "全画面", exact: true }).click();
  await expect
    .poll(() =>
      viewer.evaluate((element) => document.fullscreenElement === element),
    )
    .toBe(true);
  const fullscreenBounds = await viewer.boundingBox();
  expect(fullscreenBounds?.width).toBe(await page.evaluate(() => innerWidth));
  expect(fullscreenBounds?.height).toBe(await page.evaluate(() => innerHeight));
  await expect(
    viewer.getByRole("spinbutton", { name: "ページ", exact: true }),
  ).toHaveValue("1");
  await viewer.getByRole("button", { name: "次のページ", exact: true }).click();
  await expect(text).toContainText("Second page needle needle");
  await viewer.getByRole("button", { name: "前のページ", exact: true }).click();
  await expect(text).toContainText("First page Slate");
  await viewer
    .getByRole("spinbutton", { name: "ページ", exact: true })
    .fill("2");
  await expect(text).toContainText("Second page needle needle");
  await viewer
    .getByRole("button", { name: "1ページのサムネイル", exact: true })
    .click();
  await expect(text).toContainText("First page Slate");
  const canvas = viewer.locator(".pdf-page canvas");
  const initialWidth = await canvas.evaluate(
    (element) => element.getBoundingClientRect().width,
  );
  await viewer
    .getByRole("combobox", { name: "拡大率", exact: true })
    .selectOption("1.5");
  await expect
    .poll(() =>
      canvas.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBe(initialWidth * 1.5);
  await viewer
    .getByRole("textbox", { name: "PDF内検索", exact: true })
    .fill("needle");
  await expect(
    viewer.getByRole("status").filter({ hasText: "1 / 2件" }),
  ).toBeVisible();
  await expect(text).toContainText("Second page needle needle");
  await expect(viewer.locator(".pdf-find-highlight")).toHaveCount(2);
  await viewer.getByRole("button", { name: "次の一致", exact: true }).click();
  await expect(
    viewer.getByRole("status").filter({ hasText: "2 / 2件" }),
  ).toBeVisible();
  await viewer.getByRole("button", { name: "前の一致", exact: true }).click();
  await expect(
    viewer.getByRole("status").filter({ hasText: "1 / 2件" }),
  ).toBeVisible();
  await viewer
    .getByRole("textbox", { name: "PDF内検索", exact: true })
    .fill("NEEDLE");
  await expect(
    viewer.getByRole("status").filter({ hasText: "0 / 0件" }),
  ).toBeVisible();
  await viewer
    .getByRole("textbox", { name: "PDF内検索", exact: true })
    .fill("needle");
  await expect(
    viewer.getByRole("status").filter({ hasText: "1 / 2件" }),
  ).toBeVisible();
  await text.getByText("needle", { exact: true }).first().dblclick();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    "needle",
  );
  expect(
    await canvas.evaluate((element) => {
      const context = (element as HTMLCanvasElement).getContext("2d");
      if (!context) return false;
      return context
        .getImageData(
          0,
          0,
          (element as HTMLCanvasElement).width,
          (element as HTMLCanvasElement).height,
        )
        .data.some((value, index) => index % 4 !== 3 && value < 200);
    }),
  ).toBe(true);
  const downloading = page.waitForEvent("download");
  await viewer.getByRole("link", { name: "ダウンロード", exact: true }).click();
  const downloaded = await downloading;
  expect(downloaded.suggestedFilename()).toBe("two-pages.pdf");
  expect(await readFile((await downloaded.path()) ?? "")).toEqual(
    pdfFixture([
      "First page Slate",
      "Second page needle needle",
      "Third page Slate",
    ]),
  );
  await viewer
    .getByRole("button", { name: "全画面を解除", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement === null))
    .toBe(true);
  await expect(text).toContainText("Second page needle needle");
  await expect(
    viewer.getByRole("combobox", { name: "拡大率", exact: true }),
  ).toHaveValue("1.5");
  await page
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  const palette = page.getByRole("dialog", {
    name: "コマンドパレット",
    exact: true,
  });
  await palette.getByRole("combobox").fill("全画面");
  await palette.getByRole("option").first().click();
  await expect
    .poll(() =>
      viewer.evaluate((element) => document.fullscreenElement === element),
    )
    .toBe(true);
  await page.evaluate(() => document.exitFullscreen());
  await expect(
    viewer.getByRole("button", { name: "全画面", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  await palette.getByRole("combobox").fill("前のページ");
  await palette.getByRole("option").first().click();
  await expect(pageInput).toHaveValue("1");
  await expect(pages).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(pageInput).toHaveValue("2");
  expect(browserProblems).toEqual([]);
});

test("browses relative HTML and CSS without running scripts or leaving Slate", async ({
  page,
  request,
}) => {
  const files = [
    [
      "web/site-main.css",
      '@import "site-base.css"; .site-card { color: rgb(12, 34, 56); background-image: url(assets/pixel.png) } .blocked { background: url(https://example.com/unsafe.png) }',
    ],
    ["web/site-base.css", ".site-card { font-size: 31px }"],
    [
      "web/site-start.html",
      '<link rel="stylesheet" href="site-main.css"><h1 class="site-card">Site start</h1><p class="blocked">Blocked external image</p><a href="site-next.html#destination" target="_top">Site next</a><script>parent.__siteScript = true</script>',
    ],
    [
      "web/site-next.html",
      '<style>h1 { color: rgb(56, 34, 12) }</style><h1 id="destination">Site destination</h1><a href="site-start.html">Site return</a><script>parent.__siteScript = true</script>',
    ],
  ];
  for (const [path, content] of files) {
    const response = await request.post("/api/v1/operations/upload", {
      params: {
        path,
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "html-site",
      },
      headers: { "Content-Type": "application/octet-stream" },
      data: Buffer.from(content),
    });
    expect(response.ok()).toBe(true);
  }
  const external: string[] = [];
  await page.route("https://example.com/**", (route) => {
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "site-start.html" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  const frame = page.frameLocator('iframe[title="HTML プレビュー"]');
  await expect(frame.getByRole("heading", { name: "Site start" })).toHaveCSS(
    "color",
    "rgb(12, 34, 56)",
  );
  await expect(frame.getByRole("heading", { name: "Site start" })).toHaveCSS(
    "font-size",
    "31px",
  );
  await expect(frame.getByRole("heading", { name: "Site start" })).toHaveCSS(
    "background-image",
    /path=web%2Fassets%2Fpixel.png/,
  );
  await frame.getByRole("link", { name: "Site next" }).click();
  await expect(
    frame.getByRole("heading", { name: "Site destination" }),
  ).toHaveCSS("color", "rgb(56, 34, 12)");
  await expect(
    page.getByRole("region", { name: "ファイル一覧", exact: true }),
  ).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/");
  expect(await page.evaluate(() => "__siteScript" in window)).toBe(false);
  expect(external).toEqual([]);
  await frame.getByRole("link", { name: "Site return" }).click();
  await expect(frame.getByRole("heading", { name: "Site start" })).toHaveCSS(
    "color",
    "rgb(12, 34, 56)",
  );
});

test("opens root actions from the visible blank Explorer area", async ({
  page,
}) => {
  let viewportHeight = 1200;
  await page.setViewportSize({ width: 1280, height: viewportHeight });
  await page.goto("/");

  const panel = page.locator(".explorer-panel");
  const lastEntry = page.getByRole("treeitem").last();
  let panelBounds = await panel.boundingBox();
  let lastEntryBounds = await lastEntry.boundingBox();
  if (!panelBounds || !lastEntryBounds) {
    throw new Error("Explorer bounds are unavailable");
  }
  if (lastEntryBounds.y + lastEntryBounds.height >= viewportHeight - 48) {
    viewportHeight = Math.ceil(lastEntryBounds.y + lastEntryBounds.height + 96);
    await page.setViewportSize({ width: 1280, height: viewportHeight });
    panelBounds = await panel.boundingBox();
    lastEntryBounds = await lastEntry.boundingBox();
    if (!panelBounds || !lastEntryBounds) {
      throw new Error("Explorer bounds are unavailable after resize");
    }
  }
  const blankX = panelBounds.x + panelBounds.width / 2;
  const blankY =
    Math.min(panelBounds.y + panelBounds.height, viewportHeight) - 24;
  expect(blankY).toBeGreaterThan(lastEntryBounds.y + lastEntryBounds.height);
  const hitTest = await page.evaluate(
    ({ x, y }) => {
      const root = document.querySelector(".file-tree");
      const hit = document.elementFromPoint(x, y);
      return {
        hitClass: hit?.className ?? null,
        hitTag: hit?.tagName ?? null,
        rootBounds: root?.getBoundingClientRect().toJSON() ?? null,
        withinRoot: Boolean(root && hit && root.contains(hit)),
      };
    },
    { x: blankX, y: blankY },
  );
  expect(hitTest.withinRoot).toBe(true);

  await page.mouse.click(blankX, blankY, { button: "right" });

  const rootMenu = page.getByRole("menu", { name: "ファイル一覧 の操作" });
  await expect(rootMenu).toBeVisible();
  await expect(rootMenu.getByRole("menuitem")).toHaveCount(3);
});

test("closes the Explorer drawer after choosing a file on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  await page.getByRole("button", { name: "ファイル一覧を開く" }).click();
  const explorer = page.locator(".explorer-panel");
  await expect(explorer).toHaveClass(/drawer-open/);

  await page.getByRole("treeitem", { name: "preview.md" }).click();

  await expect(explorer).not.toHaveClass(/drawer-open/);
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    "preview.md",
  );
  await expect(page.locator(".document-source-pane")).toBeVisible();
});

test("switches editing, preview, and split layouts at every width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 801, height: 720 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");

  const workspace = page.locator(".document-workspace");
  const sourcePane = workspace.locator(".document-source-pane");
  const previewPane = workspace.locator(".document-preview-pane");
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  const editor = page.getByRole("textbox", { name: "本文エディター" });

  await expect(editor).toBeVisible();
  await expect(workspace).toHaveAttribute("data-view-mode", "source");
  await expect(modeGroup).toBeVisible();
  await expect(sourcePane).toBeVisible();
  await expect(previewPane).toBeHidden();

  await modeGroup.getByRole("button", { name: "分割表示" }).click();
  await expect(sourcePane).toBeVisible();
  await expect(previewPane).toBeVisible();
  expect(
    await workspace.evaluate((element) => {
      const source = element.querySelector<HTMLElement>(
        ".document-source-pane",
      );
      const preview = element.querySelector<HTMLElement>(
        ".document-preview-pane",
      );
      if (!source || !preview) {
        throw new Error("document workspace panes are missing");
      }

      const sourceStyle = getComputedStyle(source);
      const previewStyle = getComputedStyle(preview);
      return {
        display: getComputedStyle(element).display,
        previewMinInlineSize: previewStyle.minInlineSize,
        previewOverflow: previewStyle.overflow,
        sourceMinInlineSize: sourceStyle.minInlineSize,
        sourceOverflow: sourceStyle.overflow,
      };
    }),
  ).toEqual({
    display: "grid",
    previewMinInlineSize: "0px",
    previewOverflow: "auto",
    sourceMinInlineSize: "0px",
    sourceOverflow: "hidden",
  });

  const originalEditor = await editor.elementHandle();
  if (!originalEditor) {
    throw new Error("source editor is missing");
  }

  await modeGroup
    .getByRole("button", { name: "プレビュー", exact: true })
    .click();
  await expect(sourcePane).toBeHidden();
  await expect(previewPane).toBeVisible();
  const editorAfterSafe = await sourcePane
    .locator('[aria-label="本文エディター"]')
    .elementHandle();
  expect(editorAfterSafe).not.toBeNull();
  expect(
    await originalEditor.evaluate(
      (element, currentEditor) => element === currentEditor,
      editorAfterSafe,
    ),
  ).toBe(true);

  await page.setViewportSize({ width: 800, height: 720 });
  await expect(modeGroup).toBeVisible();
  await expect(sourcePane).toBeHidden();
  await expect(previewPane).toBeVisible();

  await modeGroup.getByRole("button", { name: "編集" }).click();
  await expect(sourcePane).toBeVisible();
  await expect(previewPane).toBeHidden();
  const editorAfterSource = await editor.elementHandle();
  expect(editorAfterSource).not.toBeNull();
  expect(
    await originalEditor.evaluate(
      (element, currentEditor) => element === currentEditor,
      editorAfterSource,
    ),
  ).toBe(true);
});

test("uses Safe previews and semantic standalone media viewers", async ({
  context,
  page,
}) => {
  await page.goto("/");

  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  const markdownPreview = page.getByRole("region", {
    name: "Markdown プレビュー",
  });
  await expect(markdownPreview).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Markdown Safe fixture" }),
  ).toBeVisible();
  await expect(markdownPreview.locator("script")).toHaveCount(0);
  expect(await page.evaluate(() => "__slateMarkdownExecuted" in window)).toBe(
    false,
  );

  await page.getByRole("treeitem", { name: "index.html" }).press("Enter");
  const htmlFrame = page.getByTitle("HTML プレビュー");
  await expect(htmlFrame).toHaveAttribute("sandbox", "allow-same-origin");
  const srcDoc = (await htmlFrame.getAttribute("srcdoc")) ?? "";
  expect(srcDoc).toContain("HTML Safe fixture");
  expect(srcDoc).not.toContain("<script");
  expect(srcDoc).toContain("/api/v1/content?path=web%2Fassets%2Fpixel.png");
  expect(srcDoc).toContain("/api/v1/content?path=web%2Fnext.html");
  expect(await page.evaluate(() => "__slateHtmlExecuted" in window)).toBe(
    false,
  );

  await page
    .getByRole("treeitem", { name: "image.png", exact: true })
    .press("Enter");
  await expect(
    page.getByRole("region", { name: "画像ビューアー" }),
  ).toBeVisible();
  const standaloneImage = page.getByRole("img", { name: "image.png" });
  await expect(standaloneImage).toHaveAttribute(
    "src",
    "/api/v1/content?path=image.png",
  );
  await expect
    .poll(() =>
      standaloneImage.evaluate((image: HTMLImageElement) => ({
        height: image.naturalHeight,
        width: image.naturalWidth,
      })),
    )
    .toEqual({ height: 360, width: 640 });
  for (let count = 0; count < 4; count += 1) {
    await page.getByRole("button", { name: "拡大" }).click();
  }
  const imageStage = page.getByRole("figure", { name: "画像表示領域" });
  await expect
    .poll(() =>
      imageStage.evaluate((stage) => stage.scrollWidth - stage.clientWidth),
    )
    .toBeGreaterThan(0);
  await imageStage.evaluate((stage) => {
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
  });
  const startGeometry = await imageStage.evaluate((stage) => {
    const image = stage.querySelector("img");
    if (!image) throw new Error("image is missing from stage");
    const stageBounds = stage.getBoundingClientRect();
    const imageBounds = image.getBoundingClientRect();
    return {
      imageLeft: imageBounds.left,
      imageTop: imageBounds.top,
      stageLeft: stageBounds.left,
      stageTop: stageBounds.top,
    };
  });
  expect(startGeometry.imageLeft).toBeGreaterThanOrEqual(
    startGeometry.stageLeft - 1,
  );
  expect(startGeometry.imageTop).toBeGreaterThanOrEqual(
    startGeometry.stageTop - 1,
  );
  const stageBox = await imageStage.boundingBox();
  expect(stageBox).not.toBeNull();
  if (!stageBox) throw new Error("image stage has no layout box");
  const initialScrollLeft = await imageStage.evaluate(
    (stage) => stage.scrollLeft,
  );
  await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + 80);
  await page.mouse.down();
  await page.mouse.move(stageBox.x + stageBox.width / 2 - 100, stageBox.y + 80);
  await page.mouse.up();
  await expect
    .poll(() => imageStage.evaluate((stage) => stage.scrollLeft))
    .toBeGreaterThan(initialScrollLeft);

  await page.getByRole("treeitem", { name: "scripted.svg" }).press("Enter");
  const svg = page.getByRole("img", { name: "scripted.svg" });
  await expect(svg).toHaveAttribute("src", "/api/v1/content?path=scripted.svg");
  await expect
    .poll(() =>
      svg.evaluate((image: HTMLImageElement) => ({
        height: image.naturalHeight,
        width: image.naturalWidth,
      })),
    )
    .toEqual({ height: 24, width: 32 });
  expect(
    await page.evaluate(
      () => document.documentElement.dataset.slateSvgScript ?? null,
    ),
  ).toBeNull();
  const rawSvgPage = await context.newPage();
  await rawSvgPage.goto("/api/v1/content?path=scripted.svg");
  expect(
    await rawSvgPage.evaluate(
      () => document.documentElement.dataset.slateSvgScript ?? null,
    ),
  ).toBeNull();
  await rawSvgPage.close();

  await page.getByRole("treeitem", { name: "recording.mp3" }).press("Enter");
  await expect(
    page.getByRole("region", { name: "音声ビューアー" }),
  ).toBeVisible();
  await expect(page.locator("audio[controls]")).toHaveAttribute(
    "src",
    "/api/v1/content?path=recording.mp3",
  );

  await page.getByRole("treeitem", { name: "clip.mp4" }).press("Enter");
  await expect(
    page.getByRole("region", { name: "動画ビューアー" }),
  ).toBeVisible();
  await expect(page.locator("video[controls]")).toHaveAttribute(
    "src",
    "/api/v1/content?path=clip.mp4",
  );

  await page.getByRole("treeitem", { name: "archive.bin" }).press("Enter");
  const fileInfo = page.getByRole("region", { name: "ファイル情報" });
  await expect(fileInfo).toContainText("application/octet-stream");
  await expect(fileInfo).toContainText("4 バイト");
  await expect(
    fileInfo.getByRole("link", { name: "ダウンロード" }),
  ).toHaveAttribute("href", "/api/v1/content?path=archive.bin");

  await page.getByRole("treeitem", { name: "guide.pdf" }).press("Enter");
  await expect(
    page.getByRole("region", { name: "PDFビューアー" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "PDFビューアー" })
      .getByRole("link", { name: "ダウンロード" }),
  ).toHaveAttribute("href", "/api/v1/content?path=guide.pdf");
  await expect(page.locator(".pdf-page .textLayer")).toContainText(
    "Slate PDF fixture",
  );
});
