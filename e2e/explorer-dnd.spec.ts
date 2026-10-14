import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const batchPaths = [
  "batch-folder",
  "batch-two.txt",
  "web/batch-folder",
  "web/batch-two.txt",
].map((path) => resolve(process.cwd(), "data/e2e-vault", path));

test("uploads OS files dropped on folders, file rows, and Explorer blank space with durable bytes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const bytes = [0, 255, 12, 128];
  const suffix = crypto.randomUUID();
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path: "web/drop-target.md",
      content: "# Drop target",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "drop",
    },
  });
  await page.goto("/");
  const paths: string[] = [];
  for (const [target, parent, name] of [
    [
      page
        .getByRole("treeitem", { name: "web", exact: true })
        .locator(":scope > .tree-entry-label"),
      "web",
      `folder-drop-${suffix}.bin`,
    ],
    [
      page.getByRole("treeitem", { name: "drop-target.md", exact: true }),
      "web",
      `file-drop-${suffix}.bin`,
    ],
    [page.locator(".file-tree"), "", `root-drop-${suffix}.bin`],
  ] as const) {
    const transfer = await page.evaluateHandle(
      ({ bytes, name }) => {
        const transfer = new DataTransfer();
        transfer.items.add(
          new File([new Uint8Array(bytes)], name, {
            type: "application/octet-stream",
          }),
        );
        return transfer;
      },
      { bytes, name },
    );
    const started = performance.now();
    await target.dispatchEvent("dragover", { dataTransfer: transfer });
    await target.dispatchEvent("drop", { dataTransfer: transfer });
    await transfer.dispose();
    await expect(
      page.getByRole("treeitem", { name, exact: true }),
    ).toBeVisible();
    const path = parent ? `${parent}/${name}` : name;
    paths.push(path);
    const response = await page.request.get("/api/v1/content", {
      params: { path },
    });
    expect(response.ok()).toBe(true);
    expect([...(await response.body())]).toEqual(bytes);
    console.info(
      `OS drop ${path}: persisted bytes after ${(performance.now() - started).toFixed(1)} ms`,
    );
  }
  await page.reload();
  for (const path of paths) {
    await expect(
      page.getByRole("treeitem", { name: path.split("/").at(-1), exact: true }),
    ).toBeVisible();
    const response = await page.request.get("/api/v1/content", {
      params: { path },
    });
    expect([...(await response.body())]).toEqual(bytes);
  }
});

test.beforeEach(async () => {
  await mkdir(batchPaths[0] as string, { recursive: true });
  await Promise.all([
    writeFile(
      resolve(batchPaths[0] as string, "raw.bin"),
      Buffer.from([0, 255, 12, 128]),
    ),
    writeFile(batchPaths[1] as string, "batch two"),
  ]);
});

test.afterEach(async () => {
  await Promise.all(
    batchPaths.map((path) => rm(path, { force: true, recursive: true })),
  );
});

test("moves a file by dropping it on an Explorer directory", async ({
  page,
}) => {
  const original = await readFile(
    resolve(process.cwd(), "data/e2e-vault/note.md"),
  );
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");

  const source = page.getByRole("treeitem", { name: "note.md" });
  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  const preview = Promise.withResolvers<void>();
  await page.route("**/api/v1/operations/move-preview", async (route) => {
    await preview.promise;
    await route.continue();
  });
  try {
    await source.dragTo(directory.locator(":scope > .tree-entry-label"));
    await expect(
      page.getByText("移動しています…", { exact: true }),
    ).toBeVisible({ timeout: 200 });
  } finally {
    preview.resolve();
  }

  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "note.md" }),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: "名前変更・移動" }),
  ).toHaveCount(0);
  expect(
    await readFile(resolve(process.cwd(), "data/e2e-vault/web/note.md")),
  ).toEqual(original);
  await page.reload();
  await expect(
    directory.getByRole("treeitem", { name: "note.md" }),
  ).toBeVisible();
});

test("moves through file-row parents and Explorer blank space with durable contents", async ({
  page,
}) => {
  const root = resolve(process.cwd(), "data/e2e-vault");
  const name = `hierarchy-drop-${crypto.randomUUID()}.txt`;
  const original = Buffer.from("hierarchy drop contents\n");
  await writeFile(resolve(root, name), original);
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");
  await expect(page.getByRole("treeitem", { name, exact: true })).toBeVisible();
  const lastEntry = await page.getByRole("treeitem").last().boundingBox();
  if (lastEntry && lastEntry.y + lastEntry.height >= 1352) {
    await page.setViewportSize({
      width: 1440,
      height: Math.ceil(lastEntry.y + lastEntry.height + 96),
    });
  }
  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  const explorer = page.locator(".file-tree");
  let previousPath = name;
  try {
    for (const [target, parent, label] of [
      [
        page.getByRole("treeitem", { name: "index.html", exact: true }),
        "web",
        "nested file row",
      ],
      [
        page.getByRole("treeitem", { name: "properties.md", exact: true }),
        "",
        "root file row",
      ],
      [
        page.getByRole("treeitem", { name: "index.html", exact: true }),
        "web",
        "nested file row again",
      ],
      [explorer, "", "Explorer blank space"],
    ] as const) {
      const highlight = parent ? directory : explorer;
      await target.evaluate(
        (element, selector) => {
          delete (element as HTMLElement).dataset.feedbackMs;
          element.addEventListener(
            "dragover",
            () => {
              const started = performance.now();
              const observePaint = () => {
                if (
                  document
                    .querySelector(selector)
                    ?.getAttribute("data-drop-target") !== "true"
                ) {
                  requestAnimationFrame(observePaint);
                  return;
                }
                requestAnimationFrame(() => {
                  (element as HTMLElement).dataset.feedbackMs = String(
                    performance.now() - started,
                  );
                });
              };
              requestAnimationFrame(observePaint);
            },
            { once: true },
          );
        },
        parent ? '[role="treeitem"][aria-label="web"]' : ".file-tree",
      );
      const source = page.getByRole("treeitem", { name, exact: true });
      const sourceBox = await source.boundingBox();
      const targetBox = await target.boundingBox();
      expect(sourceBox).not.toBeNull();
      expect(targetBox).not.toBeNull();
      if (!sourceBox || !targetBox) throw new Error("missing drag bounds");
      await page.mouse.move(
        sourceBox.x + sourceBox.width / 2,
        sourceBox.y + sourceBox.height / 2,
      );
      await page.mouse.down();
      const x = targetBox.x + targetBox.width / 2;
      const y =
        targetBox.y +
        (target === explorer ? targetBox.height - 10 : targetBox.height / 2);
      await page.mouse.move(x, y, { steps: 5 });
      await page.mouse.move(x, y);
      await expect(highlight).toHaveAttribute("data-drop-target", "true", {
        timeout: 1000,
      });
      await expect(target).toHaveAttribute("data-feedback-ms", /\d/, {
        timeout: 1000,
      });
      const feedbackMs = Number(await target.getAttribute("data-feedback-ms"));
      const started = performance.now();
      await page.mouse.up();
      const destination = parent
        ? directory.getByRole("treeitem", { name, exact: true })
        : page
            .getByRole("tree")
            .locator(`:scope > [role=treeitem][aria-label="${name}"]`);
      await expect(destination).toBeVisible({ timeout: 2000 });
      const path = parent ? `${parent}/${name}` : name;
      expect(await readFile(resolve(root, path))).toEqual(original);
      await expect(stat(resolve(root, previousPath))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const completedMs = performance.now() - started;
      console.info(
        `Hierarchy drop ${label}: painted feedback ${feedbackMs.toFixed(1)} ms, persisted and visible ${completedMs.toFixed(1)} ms`,
      );
      expect(feedbackMs).toBeLessThanOrEqual(100);
      expect(completedMs).toBeLessThanOrEqual(2000);
      previousPath = path;
      await page.reload();
      await expect(destination).toBeVisible();
      expect(await readFile(resolve(root, path))).toEqual(original);
    }
  } finally {
    await page.mouse.up();
    await Promise.all(
      [name, `web/${name}`].map((path) =>
        rm(resolve(root, path), { force: true }),
      ),
    );
  }
});

test("moves a folder and file together with immediate feedback and durable contents", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");

  const first = page.getByRole("treeitem", {
    name: "batch-folder",
    exact: true,
  });
  const second = page.getByRole("treeitem", {
    name: "batch-two.txt",
    exact: true,
  });
  await first
    .locator(":scope > .tree-entry-label")
    .click({ modifiers: ["Control"] });
  await second.click({ modifiers: ["Control"] });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(second).toHaveAttribute("aria-selected", "true");

  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  await second.dragTo(directory.locator(":scope > .tree-entry-label"));

  const dialog = page.getByRole("dialog", { name: "2項目を移動" });
  await expect(
    dialog.getByRole("textbox", { name: "移動先フォルダー" }),
  ).toHaveValue("web");
  const preview = Promise.withResolvers<void>();
  await page.route("**/api/v1/operations/move-batch-preview", async (route) => {
    await preview.promise;
    await route.continue();
  });
  const submit = dialog.getByRole("button", { name: "2項目を移動" });
  await submit.evaluate((button) => {
    button.addEventListener(
      "click",
      () => {
        const started = performance.now();
        const observer = new MutationObserver(() => {
          if (button.textContent?.trim() !== "処理中…") return;
          observer.disconnect();
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              button.dataset.feedbackMs = String(performance.now() - started);
            }),
          );
        });
        observer.observe(button, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      },
      { once: true },
    );
  });
  try {
    await submit.click();
    const processing = dialog.getByRole("button", { name: "処理中…" });
    await expect(processing).toBeVisible({ timeout: 200 });
    await expect(processing).toHaveAttribute("data-feedback-ms", /\d/, {
      timeout: 200,
    });
    const feedbackMs = Number(
      await processing.getAttribute("data-feedback-ms"),
    );
    expect(
      feedbackMs,
      "move click feedback must appear within 200 ms",
    ).toBeLessThanOrEqual(200);
    console.info(`Move click feedback: ${feedbackMs.toFixed(1)} ms`);
    await expect(processing).toBeDisabled();
    await expect(dialog.getByRole("textbox")).toBeDisabled();
  } finally {
    preview.resolve();
  }

  await expect(
    directory.getByRole("treeitem", { name: "batch-folder", exact: true }),
  ).toBeVisible();
  expect(await readFile(resolve(batchPaths[2] as string, "raw.bin"))).toEqual(
    Buffer.from([0, 255, 12, 128]),
  );
  expect(await readFile(batchPaths[3] as string, "utf8")).toBe("batch two");
  await expect(stat(batchPaths[0] as string)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(stat(batchPaths[1] as string)).rejects.toMatchObject({
    code: "ENOENT",
  });
  const reloaded = await page.context().newPage();
  try {
    await reloaded.goto("/");
    const persistedDirectory = reloaded.getByRole("treeitem", {
      name: "web",
      exact: true,
    });
    await expect(
      persistedDirectory.getByRole("treeitem", {
        name: "batch-folder",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      persistedDirectory.getByRole("treeitem", {
        name: "batch-two.txt",
        exact: true,
      }),
    ).toBeVisible();
  } finally {
    await reloaded.close();
  }

  await page.locator(".operation-notice summary").press("Escape");
  await page.locator(".operation-notice summary").click();
  await page.getByRole("button", { name: "移動を元に戻す" }).click();

  await expect(
    page.getByRole("treeitem", { name: "batch-folder", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "batch-folder", exact: true }),
  ).toHaveCount(0);
  expect(await readFile(resolve(batchPaths[0] as string, "raw.bin"))).toEqual(
    Buffer.from([0, 255, 12, 128]),
  );
  expect(await readFile(batchPaths[1] as string, "utf8")).toBe("batch two");
  await expect(
    directory.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toHaveCount(0);
});

for (const { collision, chain, trash, draft, partial } of [
  {
    collision: false,
    chain: false,
    trash: false,
    draft: false,
    partial: false,
  },
  { collision: true, chain: false, trash: false, draft: false, partial: false },
  { collision: false, chain: true, trash: false, draft: false, partial: false },
  { collision: false, chain: true, trash: true, draft: false, partial: false },
  { collision: false, chain: false, trash: false, draft: true, partial: false },
  { collision: false, chain: false, trash: false, draft: false, partial: true },
]) {
  test(`renames a cached folder offline and ${partial ? "recovers a partial move after a lost copy response and reload" : collision ? "cancels after a destination collision" : trash ? "synchronizes chained renames followed by Trash with Undo" : draft ? "saves a durable draft before moving with Undo" : chain ? "synchronizes chained renames with Undo after reload" : "synchronizes reference changes with Undo after reload"}`, async ({
    page,
    context,
    request,
  }) => {
    const root = resolve(process.cwd(), "data/e2e-vault");
    const source = `offline-move-${collision}-${chain}`;
    const intermediate = `${source}-renamed`;
    const destination = chain ? `${source}-final` : intermediate;
    const referencePath = `${source}-reference.md`;
    const recoveryRoot = `recovered-${source}`;
    const raw = Buffer.concat([
      Buffer.from([255, 254]),
      Buffer.from("<p>original\r\n</p>\r\n", "utf16le"),
    ]);
    const draftContent = "<p>durable draft\r\n</p>\r\n";
    const expectedRaw = draft
      ? Buffer.concat([
          Buffer.from([255, 254]),
          Buffer.from(draftContent, "utf16le"),
        ])
      : raw;
    const binary = Buffer.from([0, 255, 12]);
    const target = Buffer.from([128, 47, 120]);
    try {
      await mkdir(resolve(root, `${source}/empty`), { recursive: true });
      await writeFile(resolve(root, `${source}/raw.html`), raw);
      await writeFile(resolve(root, `${source}/data.bin`), binary);
      await symlink(target, resolve(root, `${source}/link`));
      await writeFile(
        resolve(root, referencePath),
        `[raw](${source}/raw.html)\n`,
      );
      await page.goto("/");
      await page.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
      );
      await expect(
        page.getByRole("treeitem", { name: source, exact: true }),
      ).toBeVisible();
      await expect
        .poll(
          () =>
            page.evaluate(async (source) => {
              const database = await new Promise<IDBDatabase>(
                (resolve, reject) => {
                  const opening = indexedDB.open("slate");
                  opening.onsuccess = () => resolve(opening.result);
                  opening.onerror = () => reject(opening.error);
                },
              );
              try {
                return await new Promise<boolean>((resolve, reject) => {
                  const reading = database
                    .transaction("replica")
                    .objectStore("replica")
                    .getAll();
                  reading.onsuccess = () =>
                    resolve(
                      [
                        `${source}/raw.html`,
                        `${source}/data.bin`,
                        `${source}-reference.md`,
                      ].every((path) =>
                        reading.result.some(
                          (entry) =>
                            entry.path === path &&
                            entry.synced &&
                            !entry.onlineOnly &&
                            entry.kind !== "metadata",
                        ),
                      ) &&
                        reading.result
                          .filter(
                            (entry) =>
                              entry.entryType === "file" &&
                              /\.(md|markdown)$/i.test(entry.path),
                          )
                          .every(
                            (entry) =>
                              entry.synced &&
                              !entry.onlineOnly &&
                              entry.kind === "text",
                          ),
                    );
                  reading.onerror = () => reject(reading.error);
                });
              } finally {
                database.close();
              }
            }, source),
          { timeout: 30000 },
        )
        .toBe(true);
      const originalReference = await readFile(resolve(root, referencePath));
      await context.setOffline(true);
      for (const [path, bytes] of [
        [`${source}/raw.html`, raw],
        [`${source}/data.bin`, binary],
      ] as const) {
        expect(
          await page.evaluate(
            async (path) => [
              ...new Uint8Array(
                await (
                  await fetch(
                    `/api/v1/content?path=${encodeURIComponent(path)}`,
                  )
                ).arrayBuffer(),
              ),
            ],
            path,
          ),
        ).toEqual([...bytes]);
      }
      if (draft)
        await page.evaluate(
          async ({ path, baseRevision, content }) => {
            const database = await new Promise<IDBDatabase>((resolve) => {
              const opening = indexedDB.open("slate");
              opening.onsuccess = () => resolve(opening.result);
            });
            try {
              await new Promise<void>((resolve, reject) => {
                const transaction = database.transaction("drafts", "readwrite");
                transaction.objectStore("drafts").put({
                  path,
                  baseRevision,
                  content,
                  revision: 1,
                  updatedAt: Date.now(),
                });
                transaction.oncomplete = () => resolve();
                transaction.onerror = () => reject(transaction.error);
              });
            } finally {
              database.close();
            }
          },
          {
            path: `${source}/raw.html`,
            baseRevision: createHash("sha256").update(raw).digest("hex"),
            content: draftContent,
          },
        );
      await page
        .getByRole("treeitem", { name: source, exact: true })
        .locator(":scope > .tree-entry-label")
        .click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "名前変更・移動", exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: "名前変更・移動" });
      await dialog.getByRole("textbox").fill(intermediate);
      await dialog.getByRole("button", { name: "移動", exact: true }).click();
      await dialog
        .getByRole("button", { name: "リンクを更新して移動", exact: true })
        .click();
      await expect(
        page.getByRole("treeitem", { name: intermediate, exact: true }),
      ).toBeVisible();
      if (chain) {
        await page
          .getByRole("treeitem", { name: intermediate, exact: true })
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "名前変更・移動", exact: true })
          .click();
        await dialog.getByRole("textbox").fill(destination);
        await dialog.getByRole("button", { name: "移動", exact: true }).click();
        await dialog
          .getByRole("button", { name: "リンクを更新して移動", exact: true })
          .click();
      }
      await expect(
        page.getByRole("treeitem", { name: destination, exact: true }),
      ).toBeVisible();
      if (trash) {
        const folder = page.getByRole("treeitem", {
          name: destination,
          exact: true,
        });
        await folder
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "フォルダーを作成", exact: true })
          .click();
        await page
          .getByRole("textbox", { name: "新しいフォルダーのパス" })
          .fill(`${destination}/created`);
        await page.getByRole("button", { name: "作成", exact: true }).click();
        await expect(
          page.getByRole("dialog", { name: "フォルダーを作成", exact: true }),
        ).toBeHidden();
        await folder
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "ファイルを作成", exact: true })
          .click();
        await page
          .getByRole("textbox", { name: "新しいファイルのパス" })
          .fill(`${destination}/created/new.html`);
        await page.getByRole("button", { name: "作成", exact: true }).click();
        await expect(
          page.getByRole("dialog", { name: "ファイルを作成", exact: true }),
        ).toBeHidden();
        await folder
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", {
            name: "ファイルをアップロード",
            exact: true,
          })
          .click();
        await page
          .getByLabel("ファイル一覧へファイルをアップロード")
          .setInputFiles([
            {
              name: "extra.bin",
              mimeType: "application/octet-stream",
              buffer: binary,
            },
          ]);
        await expect(
          folder.getByRole("treeitem", { name: "extra.bin", exact: true }),
        ).toBeVisible();
        await folder
          .getByRole("treeitem", { name: "raw.html", exact: true })
          .click({ button: "right" });
        await page.getByRole("menuitem", { name: "複製", exact: true }).click();
        await page
          .getByRole("textbox", { name: "複製先のパス" })
          .fill(`${destination}/raw-copy.html`);
        await page
          .getByRole("dialog", { name: "複製", exact: true })
          .getByRole("button", { name: "複製", exact: true })
          .click();
        await expect(
          page.getByText("複製を端末に保持しました。再接続後に同期します。", {
            exact: true,
          }),
        ).toBeVisible();
        await page
          .getByRole("treeitem", { name: destination, exact: true })
          .locator(":scope > .tree-entry-label")
          .click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "ごみ箱へ移動", exact: true })
          .click();
        await page
          .getByRole("button", { name: "ごみ箱へ移動する", exact: true })
          .click();
        await expect(
          page.getByText(/取り消し対象: ごみ箱への移動/),
        ).toBeVisible();
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toHaveCount(0);
      }
      await page.reload();
      if (trash)
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toHaveCount(0);
      else {
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toBeVisible();
        await page.locator(".operation-notice summary").press("Escape");
        await page.locator(".operation-notice summary").click();
        await expect(
          page.getByRole("button", { name: "移動を元に戻す", exact: true }),
        ).toBeVisible();
      }
      if (collision) {
        await mkdir(resolve(root, destination));
        await writeFile(
          resolve(root, `${destination}/server-only.txt`),
          "server survives\n",
        );
      }
      if (partial) {
        await page.route("**/api/v1/operations/move", async (route) => {
          await rename(resolve(root, source), resolve(root, destination));
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ code: "revision_conflict" }),
          });
        });
        let loseCopyResponse = true;
        await page.route(
          /\/api\/v1\/operations\/upload(?:\?|$)/,
          async (route) => {
            if (
              loseCopyResponse &&
              new URL(route.request().url()).searchParams
                .get("path")
                ?.startsWith(`${recoveryRoot}/`)
            ) {
              loseCopyResponse = false;
              await route.fetch();
              await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ code: "vault_unavailable" }),
              });
            } else await route.continue();
          },
        );
      }
      await context.setOffline(false);
      if (partial) {
        const recovery = page.getByRole("region", {
          name: "移動の競合から復旧",
        });
        await expect(recovery).toBeVisible();
        const destinationInput = recovery.getByRole("textbox", {
          name: "復旧先のフォルダー名（Vault直下）",
        });
        await destinationInput.fill(recoveryRoot);
        await recovery
          .getByRole("button", {
            name: "復旧コピーを保存して競合を解消",
            exact: true,
          })
          .click();
        await expect(
          page.getByText(
            "復旧コピーを完了できませんでした。端末の内容と移動の保留は保持しています。接続と復旧先を確認して、同じ操作を再実行してください。",
            { exact: true },
          ),
        ).toBeVisible();
        await page.reload();
        await expect(recovery).toBeVisible();
        await expect(destinationInput).toHaveValue(recoveryRoot);
        await expect(destinationInput).toBeDisabled();
        await recovery
          .getByRole("button", {
            name: "復旧コピーを保存して競合を解消",
            exact: true,
          })
          .click();
        await expect(
          page.getByText(
            `端末の内容を${recoveryRoot}へ保存し、移動の保留を解消しました。`,
            { exact: true },
          ),
        ).toBeVisible();
        await expect(recovery).toHaveCount(0);
        for (const copy of [`before/1/${source}`, `local/${destination}`]) {
          expect(
            await readFile(resolve(root, recoveryRoot, copy, "raw.html")),
          ).toEqual(raw);
          expect(
            await readFile(resolve(root, recoveryRoot, copy, "data.bin")),
          ).toEqual(binary);
          expect(
            await readlink(resolve(root, recoveryRoot, copy, "link"), {
              encoding: "buffer",
            }),
          ).toEqual(target);
          expect(
            (
              await stat(resolve(root, recoveryRoot, copy, "empty"))
            ).isDirectory(),
          ).toBe(true);
        }
        expect(
          await readFile(
            resolve(root, recoveryRoot, "before/1", referencePath),
          ),
        ).toEqual(originalReference);
        expect(
          await readFile(
            resolve(root, recoveryRoot, "local", referencePath),
            "utf8",
          ),
        ).toBe(
          originalReference
            .toString("utf8")
            .replace(
              `[raw](${source}/raw.html)`,
              `[raw](${destination}/raw.html)`,
            ),
        );
        expect(await readFile(resolve(root, referencePath))).toEqual(
          originalReference,
        );
        expect(await readFile(resolve(root, destination, "raw.html"))).toEqual(
          raw,
        );
        await expect(
          page.getByRole("button", { name: "移動を元に戻す", exact: true }),
        ).toHaveCount(0);
        return;
      } else if (collision) {
        await expect(
          page.getByText(
            "移動元・参照元・移動先が変わったため、移動を同期できません。端末の内容は保持しています。",
            { exact: true },
          ),
        ).toBeVisible();
      } else if (trash) {
        await expect(
          page.getByText("ごみ箱へ移動しました。", { exact: true }),
        ).toBeVisible();
        expect(
          (
            await request.get(
              `/api/v1/files?path=${encodeURIComponent(`${destination}/raw.html`)}`,
            )
          ).status(),
        ).toBe(404);
      } else {
        await expect
          .poll(async () =>
            (
              await request.get(
                `/api/v1/files?path=${encodeURIComponent(`${destination}/raw.html`)}`,
              )
            ).status(),
          )
          .toBe(200);
        await expect
          .poll(async () =>
            page.evaluate(async () => {
              const database = await new Promise<IDBDatabase>((resolve) => {
                const opening = indexedDB.open("slate");
                opening.onsuccess = () => resolve(opening.result);
              });
              try {
                return await new Promise<number>((resolve) => {
                  const reading = database
                    .transaction("moveIntents")
                    .objectStore("moveIntents")
                    .count();
                  reading.onsuccess = () => resolve(reading.result);
                });
              } finally {
                database.close();
              }
            }),
          )
          .toBe(0);
        expect(
          await readFile(resolve(root, `${destination}/raw.html`)),
        ).toEqual(expectedRaw);
        expect(
          await readFile(resolve(root, `${destination}/data.bin`)),
        ).toEqual(binary);
        expect(
          await readlink(resolve(root, `${destination}/link`), {
            encoding: "buffer",
          }),
        ).toEqual(target);
        expect(await readFile(resolve(root, referencePath), "utf8")).toContain(
          `[raw](${destination}/raw.html)`,
        );
      }
      await page.locator(".operation-notice summary").press("Escape");
      await page.locator(".operation-notice summary").click();
      await page
        .getByRole("button", {
          name: trash ? "ファイル操作を元に戻す" : "移動を元に戻す",
          exact: true,
        })
        .click();
      const restored = trash ? destination : chain ? intermediate : source;
      await expect(
        page.getByRole("treeitem", { name: restored, exact: true }),
      ).toBeVisible();
      expect(await readFile(resolve(root, `${restored}/raw.html`))).toEqual(
        expectedRaw,
      );
      expect(await readFile(resolve(root, `${restored}/data.bin`))).toEqual(
        binary,
      );
      expect(
        await readlink(resolve(root, `${restored}/link`), {
          encoding: "buffer",
        }),
      ).toEqual(target);
      if (trash) {
        expect(await readFile(resolve(root, `${restored}/extra.bin`))).toEqual(
          binary,
        );
        expect(
          await readFile(resolve(root, `${restored}/raw-copy.html`)),
        ).toEqual(raw);
        expect(
          (
            await request.get(
              `/api/v1/files?path=${encodeURIComponent(`${restored}/created/new.html`)}`,
            )
          ).status(),
        ).toBe(200);
      }
      expect(await readFile(resolve(root, referencePath), "utf8")).toContain(
        `[raw](${restored}/raw.html)`,
      );
      if (collision)
        expect(
          await readFile(
            resolve(root, `${destination}/server-only.txt`),
            "utf8",
          ),
        ).toBe("server survives\n");
    } finally {
      await context.setOffline(true);
      expect((await request.get("/api/v1/tree")).ok()).toBe(true);
      for (const path of [
        source,
        intermediate,
        destination,
        referencePath,
        recoveryRoot,
      ])
        await rm(resolve(root, path), { recursive: true, force: true });
    }
  });
}

test("moves an offline-created folder after its pending uploads and preserves raw bytes", async ({
  page,
  context,
  request,
}) => {
  const root = resolve(process.cwd(), "data/e2e-vault");
  const source = "pending-offline-move";
  const destination = `${source}-renamed`;
  const raw = Buffer.concat([
    Buffer.from([255, 254]),
    Buffer.from("<p>pending\r\ntext</p>\r\n", "utf16le"),
  ]);
  const binary = Buffer.from([0, 255, 128]);
  try {
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await expect(
      page.getByRole("region", { name: "ファイル一覧" }),
    ).toBeVisible();
    // Offline link repair also needs the cached contents of every Markdown file.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const database = await new Promise<IDBDatabase>((resolve) => {
              const opening = indexedDB.open("slate");
              opening.onsuccess = () => resolve(opening.result);
            });
            try {
              const settingsReady = await new Promise<boolean>((resolve) => {
                const reading = database
                  .transaction("settings")
                  .objectStore("settings")
                  .get("autoUpdateLinks");
                reading.onsuccess = () => resolve(!!reading.result);
              });
              if (!settingsReady) return false;
              const entries = await new Promise<
                Array<{
                  path: string;
                  entryType: string;
                  kind: string;
                  synced: boolean;
                  onlineOnly: boolean;
                }>
              >((resolve, reject) => {
                const reading = database
                  .transaction("replica")
                  .objectStore("replica")
                  .getAll();
                reading.onsuccess = () => resolve(reading.result);
                reading.onerror = () => reject(reading.error);
              });
              const markdown = entries.filter(
                (entry) =>
                  entry.entryType === "file" &&
                  /\.(md|markdown)$/i.test(entry.path),
              );
              if (
                !markdown.length ||
                !markdown.every(
                  (entry) =>
                    entry.synced && !entry.onlineOnly && entry.kind === "text",
                )
              )
                return false;
              const root = await navigator.storage.getDirectory();
              for (const entry of markdown) {
                const parts = entry.path.split("/");
                let directory = root;
                for (const part of parts.slice(0, -1))
                  directory = await directory.getDirectoryHandle(part);
                const handle = await directory.getFileHandle(
                  parts.at(-1) as string,
                );
                await (await handle.getFile()).arrayBuffer();
              }
              return true;
            } finally {
              database.close();
            }
          }),
        { timeout: 30000 },
      )
      .toBe(true);
    await context.setOffline(true);
    const explorer = page.getByRole("region", { name: "ファイル一覧" });
    await explorer.focus();
    await explorer.press("Shift+F10");
    await page
      .getByRole("menuitem", { name: "フォルダーを作成", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "新しいフォルダーのパス" })
      .fill(source);
    await page.getByRole("button", { name: "作成", exact: true }).click();
    const folder = page.getByRole("treeitem", { name: source, exact: true });
    await folder
      .locator(":scope > .tree-entry-label")
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "ファイルをアップロード", exact: true })
      .click();
    await page
      .getByLabel("ファイル一覧へファイルをアップロード")
      .setInputFiles([
        { name: "note.html", mimeType: "text/html", buffer: raw },
        {
          name: "data.bin",
          mimeType: "application/octet-stream",
          buffer: binary,
        },
      ]);
    await expect(
      folder.getByRole("treeitem", { name: "note.html", exact: true }),
    ).toBeVisible();
    await folder
      .locator(":scope > .tree-entry-label")
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "名前変更・移動", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "名前変更・移動" });
    await dialog.getByRole("textbox").fill(destination);
    await dialog.getByRole("button", { name: "移動", exact: true }).click();
    await expect(
      page.getByRole("treeitem", { name: destination, exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("treeitem", { name: destination, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("treeitem", { name: source, exact: true }),
    ).toHaveCount(0);
    await context.setOffline(false);
    await expect
      .poll(async () =>
        (
          await request.get(`/api/v1/files?path=${destination}/note.html`)
        ).status(),
      )
      .toBe(200);
    expect(await readFile(resolve(root, `${destination}/note.html`))).toEqual(
      raw,
    );
    expect(await readFile(resolve(root, `${destination}/data.bin`))).toEqual(
      binary,
    );
    await page.locator(".operation-notice summary").press("Escape");
    await page.locator(".operation-notice summary").click();
    await page
      .getByRole("button", { name: "移動を元に戻す", exact: true })
      .click();
    await expect(
      page.getByRole("treeitem", { name: source, exact: true }),
    ).toBeVisible();
    expect(await readFile(resolve(root, `${source}/note.html`))).toEqual(raw);
    expect(await readFile(resolve(root, `${source}/data.bin`))).toEqual(binary);
  } finally {
    await context.setOffline(true);
    expect((await request.get("/api/v1/tree")).ok()).toBe(true);
    for (const path of [source, destination])
      await rm(resolve(root, path), { recursive: true, force: true });
  }
});
