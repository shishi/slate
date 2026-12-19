import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserContext,
  expect,
  type Page,
  type TestInfo,
  test,
} from "@playwright/test";

import { copyFilesToLegacyVault } from "./legacy-local-vault";

const vaultPath = (path: string) => join(process.cwd(), "data/e2e-vault", path);
const digest = (value: Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const MiB = 1024 * 1024;
const kept = (count: number) =>
  `${count}件のファイルを端末に保持しました。再接続後にアップロードします。`;

/** Distinct bytes per run, so no cache or earlier snapshot can stand in for them. */
function payload(size: number, seed: string): Buffer {
  return Buffer.alloc(size, `${seed}:${Date.now()}:0123456789abcdef`);
}

async function persistentContext(
  playwright: Parameters<Parameters<typeof test>[2]>[0]["playwright"],
  browserName: "chromium" | "firefox" | "webkit",
  baseURL: string | undefined,
  testInfo: TestInfo,
  directory: string,
  offline = false,
): Promise<BrowserContext> {
  return playwright[browserName].launchPersistentContext(
    join(directory, "profile"),
    {
      ...testInfo.project.use.launchOptions,
      channel: testInfo.project.use.channel,
      headless: testInfo.project.use.headless,
      baseURL,
      acceptDownloads: true,
      offline,
    },
  );
}

async function openReady(context: BrowserContext): Promise<Page> {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await expect(
    page.getByRole("treeitem", { name: "note.md", exact: true }),
  ).toBeVisible();
  return page;
}

/** Uploads through the Explorer menu and times reaction and the usable result in the page. */
async function uploadThroughExplorer(
  page: Page,
  files: string[],
  names: string[],
): Promise<{ reactionMs: number; usableMs: number }> {
  await page.evaluate(
    ({ message, names }) => {
      const observation = { start: 0, reaction: 0, usable: 0 };
      Reflect.set(window, "uploadObservation", observation);
      document.addEventListener(
        "input",
        (event) => {
          if (
            !(event.target instanceof HTMLInputElement) ||
            event.target.type !== "file"
          )
            return;
          observation.start = event.timeStamp;
          const frame = () => {
            const now = performance.now();
            const text = document.body.innerText;
            const usable =
              text.includes(message) &&
              names.every((name) =>
                document.querySelector(
                  `[role="treeitem"][aria-label="${name}"]`,
                ),
              );
            // The progress text, or the result when it comes first, is the reaction.
            if (
              !observation.reaction &&
              (usable || text.includes("アップロードしています…"))
            )
              observation.reaction = now;
            if (usable) observation.usable = now;
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        },
        { capture: true, once: true },
      );
    },
    { message: kept(files.length), names },
  );
  const explorer = page.getByRole("region", { name: "ファイル一覧" });
  await explorer.focus();
  await explorer.press("Shift+F10");
  const choosing = page.waitForEvent("filechooser");
  await page
    .getByRole("menu", { name: "ファイル一覧 の操作" })
    .getByRole("menuitem", { name: "ファイルをアップロード" })
    .click();
  await (await choosing).setFiles(files);
  await page.waitForFunction(
    () =>
      (Reflect.get(window, "uploadObservation") as { usable: number }).usable >
      0,
    undefined,
    { timeout: 30_000 },
  );
  const timing = (await page.evaluate(() =>
    Reflect.get(window, "uploadObservation"),
  )) as { start: number; reaction: number; usable: number };
  // An unseen reaction stays 0, which would read as a negative time.
  expect(timing.start).toBeGreaterThan(0);
  expect(timing.reaction).toBeGreaterThanOrEqual(timing.start);
  return {
    reactionMs: timing.reaction - timing.start,
    usableMs: timing.usable - timing.start,
  };
}

/** Types into the open text, saves explicitly and times until the device save is shown. */
async function saveExplicitly(page: Page, text: string): Promise<number> {
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await editor.press("ControlOrMeta+End");
  await editor.pressSequentially(text);
  // The edit is not saved yet, so the measured change is the explicit save's.
  await expect(page.locator(".save-state-current")).not.toHaveText(
    "この端末に保存済み・未同期",
  );
  await page.evaluate(() => {
    const observation = { start: 0, saved: 0 };
    Reflect.set(window, "saveObservation", observation);
    const start = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "s") return;
      window.removeEventListener("keydown", start, true);
      observation.start = event.timeStamp;
      const frame = () => {
        if (
          document.querySelector(".save-state-current")?.textContent ===
          "この端末に保存済み・未同期"
        )
          observation.saved = performance.now();
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    };
    window.addEventListener("keydown", start, true);
  });
  await editor.press("ControlOrMeta+s");
  await page.waitForFunction(
    () =>
      (Reflect.get(window, "saveObservation") as { saved: number }).saved > 0,
  );
  const timing = (await page.evaluate(() =>
    Reflect.get(window, "saveObservation"),
  )) as { start: number; saved: number };
  return timing.saved - timing.start;
}

async function medianSaveMs(page: Page, text: string): Promise<number> {
  const times: number[] = [];
  for (let index = 0; index < 3; index += 1)
    times.push(await saveExplicitly(page, index === 0 ? text : ` ${index}`));
  return times.sort((left, right) => left - right)[1] as number;
}

/** Number of stored byte snapshots, read in the page that owns them. */
function snapshotCount(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open("slate");
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      return await new Promise<number>((resolve, reject) => {
        const counting = database
          .transaction("byteSnapshots")
          .objectStore("byteSnapshots")
          .count();
        counting.onsuccess = () => resolve(counting.result);
        counting.onerror = () => reject(counting.error);
      });
    } finally {
      database.close();
    }
  });
}

async function serverDigest(path: string): Promise<string | undefined> {
  return readFile(vaultPath(path)).then(digest, () => undefined);
}

const median = (values: number[]) =>
  [...values].sort((left, right) => left - right)[
    Math.floor(values.length / 2)
  ] ?? Number.NaN;

test("keeps an explicit text save fast while three large uploads wait offline", async ({
  playwright,
  browserName,
  baseURL,
}, testInfo) => {
  test.setTimeout(180_000);
  const directory = await mkdtemp(join(tmpdir(), "slate-queued-uploads-"));
  const names = ["queued-1.bin", "queued-2.bin", "queued-3.bin"];
  const files = names.map((name) => ({
    name,
    path: join(directory, name),
    bytes: payload(129 * MiB, name),
  }));
  for (const file of files) await writeFile(file.path, file.bytes);
  const context = await persistentContext(
    playwright,
    browserName,
    baseURL,
    testInfo,
    directory,
  );
  const observations: Record<string, unknown> = {};
  try {
    const page = await openReady(context);
    await page
      .getByRole("treeitem", { name: "note.md", exact: true })
      .press("Enter");
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toBeVisible();
    await context.setOffline(true);
    const idle: number[] = [];
    for (let trial = 0; trial < 5; trial++)
      idle.push(await saveExplicitly(page, ` idle ${trial}`));
    const uploads = [];
    for (const file of files)
      uploads.push(await uploadThroughExplorer(page, [file.path], [file.name]));
    const queued: number[] = [];
    for (let trial = 0; trial < 5; trial++)
      queued.push(await saveExplicitly(page, ` queued ${trial}`));
    Object.assign(observations, { idle, uploads, queued });
    // Every queued upload is still readable from the device before reconnecting.
    expect(await snapshotCount(page)).toBe(files.length);
    await context.setOffline(false);
    for (const file of files)
      await expect
        .poll(() => serverDigest(file.name), {
          timeout: 60_000,
          intervals: [100, 250, 500],
        })
        .toBe(digest(file.bytes));
    await expect.poll(() => snapshotCount(page), { timeout: 15_000 }).toBe(0);
    for (const upload of uploads) {
      expect
        .soft(upload.reactionMs, "upload reaction")
        .toBeLessThanOrEqual(100);
      expect.soft(upload.usableMs, "upload usable").toBeLessThanOrEqual(2000);
    }
    for (const ms of queued)
      expect
        .soft(ms, "save with three uploads queued")
        .toBeLessThanOrEqual(1000);
    expect
      .soft(median(queued) - median(idle), "slowdown from queued uploads")
      .toBeLessThanOrEqual(100);
  } finally {
    console.log("queued-upload-timing", JSON.stringify(observations));
    await testInfo.attach("queued-upload-observations", {
      body: JSON.stringify(observations, null, 2),
      contentType: "application/json",
    });
    await context.close();
    await rm(directory, { recursive: true, force: true });
    for (const name of names) await rm(vaultPath(name), { force: true });
  }
});

test("sends an offline text upload before the edit made to it before reconnecting", async ({
  playwright,
  browserName,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const directory = await mkdtemp(join(tmpdir(), "slate-edited-upload-"));
  const name = "edited-upload.md";
  const observations: Record<string, unknown> = {};
  const original = Buffer.from(
    // Small enough that the save time reflects the pending upload, not the text size.
    `# uploaded\n${"line of uploaded text\n".repeat(Math.ceil((16 * 1024) / 22))}`,
  );
  await writeFile(join(directory, name), original);
  const context = await persistentContext(
    playwright,
    browserName,
    baseURL,
    testInfo,
    directory,
  );
  try {
    const page = await openReady(context);
    await context.setOffline(true);
    await uploadThroughExplorer(page, [join(directory, name)], [name]);
    await page.getByRole("treeitem", { name, exact: true }).press("Enter");
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).toBeVisible();
    // Each side is the median of three saves: the first one right after the
    // page loads can wait behind its startup work, which says nothing about
    // the pending upload.
    const pendingSaveMs = await medianSaveMs(page, "edited after upload");
    await page.reload();
    await page.getByRole("treeitem", { name, exact: true }).press("Enter");
    await expect(editor).toContainText("edited after upload");
    await context.setOffline(false);
    await expect
      .poll(() => readFile(vaultPath(name), "utf8").catch(() => ""), {
        timeout: 30_000,
      })
      .toContain("edited after upload");
    const history = await (
      await page.request.get(`/api/v1/revisions?path=${name}`)
    ).json();
    // Newest first: the edit, then the uploaded bytes as their own revision.
    const revisions = (history.revisions as { revision: string }[]).map(
      (entry) => entry.revision,
    );
    expect(revisions[0]).not.toBe(digest(original));
    expect(revisions.indexOf(digest(original))).toBeGreaterThan(0);
    await expect(page.getByText("競合", { exact: false })).toHaveCount(0);
    await expect.poll(() => snapshotCount(page), { timeout: 15_000 }).toBe(0);
    // The same file once synchronized, to separate the size of the text from the pending upload.
    await context.setOffline(true);
    const syncedSaveMs = await medianSaveMs(page, " and again");
    observations.saveMs = {
      pendingUpload: pendingSaveMs,
      synced: syncedSaveMs,
    };
    expect
      .soft(pendingSaveMs - syncedSaveMs, "extra save time of a pending upload")
      .toBeLessThanOrEqual(100);
  } finally {
    await testInfo.attach("edited-upload-observations", {
      body: JSON.stringify(observations, null, 2),
      contentType: "application/json",
    });
    await context.close();
    await rm(directory, { recursive: true, force: true });
    await rm(vaultPath(name), { force: true });
  }
});

/**
 * Rewrites the stored upload the way an earlier version kept it: bytes inline,
 * no byteSnapshots store, database version 6. The page keeps that tab's session
 * and connection open, like an earlier version that is still running.
 */
async function holdEarlierVersion(holder: Page): Promise<void> {
  await copyFilesToLegacyVault(holder);
  await holder.evaluate(async () => {
    const request = <T>(reading: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        reading.onsuccess = () => resolve(reading.result);
        reading.onerror = () => reject(reading.error);
      });
    const current = await request(indexedDB.open("slate"));
    const names = Array.from(current.objectStoreNames);
    const transaction = current.transaction(names, "readonly");
    const contents = transaction.objectStore(
      current.version === 8 ? "byteSnapshots" : "fileContents",
    );
    const ids = await request(
      transaction.objectStore("byteSnapshots").getAllKeys(),
    );
    const snapshotRows = await Promise.all(
      ids.map(async (id) => {
        const row = await request<
          { id: string; bytes: Uint8Array | Blob } | undefined
        >(contents.get(id));
        if (!row) throw new Error(`Missing fixture content ${id}`);
        return row;
      }),
    );
    const stores = await Promise.all(
      names
        .filter(
          (name) =>
            !["byteSnapshots", "localFiles", "fileContents"].includes(name),
        )
        .map(async (name) => ({
          name,
          keyPath: transaction.objectStore(name).keyPath,
          records: await request<unknown[]>(
            transaction.objectStore(name).getAll(),
          ),
        })),
    );
    current.close();
    const snapshots = new Map(
      await Promise.all(
        snapshotRows.map(
          async ({ id, bytes }) =>
            [
              id,
              bytes instanceof Blob
                ? new Uint8Array(await bytes.arrayBuffer())
                : bytes,
            ] as const,
        ),
      ),
    );
    const inline = (value: unknown): unknown => {
      if (ArrayBuffer.isView(value) || !value || typeof value !== "object")
        return value;
      if (Array.isArray(value)) return value.map(inline);
      const record = value as Record<string, unknown>;
      if (typeof record.byteSnapshotId === "string") {
        const bytes = snapshots.get(record.byteSnapshotId);
        if (!bytes)
          throw new Error(`Missing fixture content ${record.byteSnapshotId}`);
        return bytes;
      }
      return Object.fromEntries(
        Object.entries(record).map(([key, entry]) => [key, inline(entry)]),
      );
    };
    await request(indexedDB.deleteDatabase("slate"));
    const opening = indexedDB.open("slate", 6);
    opening.onupgradeneeded = () => {
      for (const store of stores) {
        const target = opening.result.createObjectStore(store.name, {
          keyPath: store.keyPath ?? undefined,
        });
        if (store.name === "pendingOperations")
          target.createIndex("trashActor", "trash.actor", { unique: false });
        for (const record of store.records) target.put(inline(record));
      }
    };
    const legacy = await request(opening);
    Reflect.set(window, "heldDatabase", legacy);
    await new Promise<void>((resolve) => {
      navigator.locks.request(
        "slate-local-data-session",
        { mode: "shared" },
        () => {
          resolve();
          return new Promise(() => {});
        },
      );
    });
  });
}

test("moves an earlier version's pending upload after its tab closes and retries", async ({
  playwright,
  browserName,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const directory = await mkdtemp(join(tmpdir(), "slate-migrated-upload-"));
  const name = "migrated-upload.bin";
  const bytes = payload(16 * MiB, name);
  await writeFile(join(directory, name), bytes);
  const context = await persistentContext(
    playwright,
    browserName,
    baseURL,
    testInfo,
    directory,
  );
  const observations: Record<string, unknown> = {};
  try {
    let page = await openReady(context);
    await context.setOffline(true);
    await uploadThroughExplorer(page, [join(directory, name)], [name]);
    const holder = await context.newPage();
    await holder.route("**/activity?earlier-version", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Earlier Slate version</title>",
      }),
    );
    await page.close();
    await holder.goto("/activity?earlier-version");
    await holdEarlierVersion(holder);
    page = await context.newPage();
    const started = performance.now();
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const blocked = page.getByText(
      "別の Slate タブを閉じてから再試行してください。",
      { exact: true },
    );
    await expect(blocked).toBeVisible();
    observations.blockedMs = performance.now() - started;
    const retried = performance.now();
    await page.getByRole("button", { name: "再試行", exact: true }).click();
    // The browser ends a closed tab's session a moment after the tab is gone
    // (up to 112 ms measured), so a press right after closing it still finds
    // the session held; 300 ms leaves margin.
    await page.waitForTimeout(300);
    await holder.close();
    await expect(
      page.getByRole("treeitem", { name, exact: true }),
    ).toBeVisible();
    observations.migrationToUsableMs = performance.now() - retried;
    await page
      .getByRole("treeitem", { name, exact: true })
      .click({ button: "right" });
    const downloading = page.waitForEvent("download");
    await page
      .getByRole("menu", { name: `${name} の操作` })
      .getByRole("menuitem", { name: "ダウンロード", exact: true })
      .click();
    const downloaded = await (await downloading).path();
    expect(downloaded && digest(await readFile(downloaded))).toBe(
      digest(bytes),
    );
    await context.setOffline(false);
    await expect
      .poll(() => serverDigest(name), { timeout: 30_000 })
      .toBe(digest(bytes));
    await expect.poll(() => snapshotCount(page), { timeout: 15_000 }).toBe(0);
  } finally {
    await testInfo.attach("migration-observations", {
      body: JSON.stringify(observations, null, 2),
      contentType: "application/json",
    });
    await context.close();
    await rm(directory, { recursive: true, force: true });
    await rm(vaultPath(name), { force: true });
  }
});

test("recovers an upload stored only as a claim when the browser stopped", async ({
  playwright,
  browserName,
  baseURL,
}, testInfo) => {
  test.setTimeout(90_000);
  const directory = await mkdtemp(join(tmpdir(), "slate-claimed-upload-"));
  const name = "claimed-upload.bin";
  const bytes = payload(4 * MiB, name);
  let context = await persistentContext(
    playwright,
    browserName,
    baseURL,
    testInfo,
    directory,
  );
  try {
    const page = await openReady(context);
    await page.evaluate(
      async ({ name, bytes, byteSnapshotId }) => {
        const request = <T>(reading: IDBRequest<T>) =>
          new Promise<T>((resolve, reject) => {
            reading.onsuccess = () => resolve(reading.result);
            reading.onerror = () => reject(reading.error);
          });
        const database = await request(indexedDB.open("slate"));
        const operationId = crypto.randomUUID();
        const content = Uint8Array.from(bytes);
        const transaction = database.transaction(
          database.version === 8
            ? ["settings", "byteSnapshots"]
            : ["settings", "byteSnapshots", "fileContents"],
          "readwrite",
        );
        // The state right after the claim and its bytes were written together.
        if (database.version === 8)
          transaction
            .objectStore("byteSnapshots")
            .add({ id: byteSnapshotId, bytes: content });
        else {
          transaction
            .objectStore("fileContents")
            .add({ id: byteSnapshotId, bytes: content });
          transaction.objectStore("byteSnapshots").add({ id: byteSnapshotId });
        }
        transaction.objectStore("settings").put({
          key: `mutationClaim:pending:${encodeURIComponent(operationId)}`,
          value: {
            claimId: operationId,
            kind: "pending",
            requestedPath: name,
            effectivePath: name,
            baseRevision: `local-upload:${operationId}`,
            payload: {
              operationId,
              path: name,
              baseRevision: `local-upload:${operationId}`,
              content: "",
              createdAt: Date.now(),
              upload: {
                actor: "user",
                client: "slate-web",
                content: { byteSnapshotId, byteLength: content.byteLength },
                mediaType: "application/octet-stream",
                offlineRequest: {
                  operationId,
                  actor: "user",
                  client: "slate-web",
                  path: name,
                },
              },
            },
          },
        });
        await new Promise<void>((resolve, reject) => {
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
        });
        database.close();
      },
      { name, bytes: [...bytes], byteSnapshotId: digest(bytes) },
    );
    await context.close();
    context = await persistentContext(
      playwright,
      browserName,
      baseURL,
      testInfo,
      directory,
      true,
    );
    const restarted = context.pages()[0] ?? (await context.newPage());
    await restarted.goto("/", { waitUntil: "domcontentloaded" });
    await expect(
      restarted.getByRole("treeitem", { name, exact: true }),
    ).toBeVisible();
    await context.setOffline(false);
    await expect
      .poll(() => serverDigest(name), { timeout: 30_000 })
      .toBe(digest(bytes));
    await expect
      .poll(() => snapshotCount(restarted), { timeout: 15_000 })
      .toBe(0);
  } finally {
    await context.close();
    await rm(directory, { recursive: true, force: true });
    await rm(vaultPath(name), { force: true });
  }
});

test("asks for free space when moving earlier data runs out of room, and keeps it", async ({
  playwright,
  browserName,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const directory = await mkdtemp(join(tmpdir(), "slate-quota-migration-"));
  const names = ["quota-first.bin", "quota-second.bin"];
  const files = names.map((name) => join(directory, name));
  const bytes = names.map((name) => payload(8 * MiB, name));
  for (const [i, file] of files.entries()) await writeFile(file, bytes[i]);
  const context = await persistentContext(
    playwright,
    browserName,
    baseURL,
    testInfo,
    directory,
  );
  try {
    let page = await openReady(context);
    await context.setOffline(true);
    await uploadThroughExplorer(page, files, names);
    const holder = await context.newPage();
    await holder.route("**/activity?earlier-data", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Earlier Slate data</title>",
      }),
    );
    await page.close();
    await holder.goto("/activity?earlier-data");
    await holdEarlierVersion(holder);
    await holder.close();
    page = await context.newPage();
    // Writing the moved bytes fails the way a full disk does until space is freed.
    await page.addInitScript(() => {
      let snapshotsWritten = 0;
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore["add"]>
      ) {
        if (
          this.name ===
          (this.transaction.db.version === 8 ? "byteSnapshots" : "fileContents")
        ) {
          if (snapshotsWritten > 0 && !Reflect.get(window, "spaceFreed"))
            throw new DOMException("no space left", "QuotaExceededError");
          snapshotsWritten++;
        }
        return add.apply(this, args);
      };
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByText("空き容量を増やしてから再試行してください。", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(page.getByRole("tree")).toBeHidden();
    expect(await snapshotCount(page)).toBe(1);
    await page.evaluate(() => Reflect.set(window, "spaceFreed", true));
    await page.getByRole("button", { name: "再試行", exact: true }).click();
    for (const name of names)
      await expect(
        page.getByRole("treeitem", { name, exact: true }),
      ).toBeVisible();
    await context.setOffline(false);
    for (const [i, name] of names.entries())
      await expect
        .poll(() => serverDigest(name), { timeout: 30_000 })
        .toBe(digest(bytes[i]));
    await expect.poll(() => snapshotCount(page), { timeout: 15_000 }).toBe(0);
  } finally {
    await context.close();
    await rm(directory, { recursive: true, force: true });
    for (const name of names) await rm(vaultPath(name), { force: true });
  }
});
