import {
  readFile,
  readlink,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { completionNotice } from "./operation-refresh";

const fixturePaths = [
  "copy-me.txt",
  "cut-me.txt",
  "web/copy-me.txt",
  "web/cut-me.txt",
  "offline-image-copy.png",
  "image copy.png",
  "offline-image-copy copy.png",
  "offline-text-source.md",
  "offline-text-folder/offline-text-copy.md",
].map((path) => resolve(process.cwd(), "data/e2e-vault", path));

test.afterEach(async () => {
  await Promise.all(
    fixturePaths.map(async (path) => {
      try {
        await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }),
  );
  await rm(resolve(process.cwd(), "data/e2e-vault/offline-text-folder"), {
    recursive: true,
    force: true,
  });
});

for (const collision of [false, true]) {
  test(`uploads an Explorer batch offline and ${collision ? "retains all bytes on name collision" : "synchronizes one undoable parent"}`, async ({
    page,
    context,
    request,
  }) => {
    const names = [
      `offline-explorer-${collision}-first.bin`,
      `offline-explorer-${collision}-second.bin`,
    ];
    const bytes = [Buffer.from([0, 255, 1]), Buffer.from([128, 254, 2])];
    const serverBytes = Buffer.from([9, 8, 7]);
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await context.setOffline(true);
    try {
      await page
        .getByLabel("ファイル一覧へファイルをアップロード")
        .setInputFiles(
          names.map((name, index) => ({
            name,
            mimeType: "application/octet-stream",
            buffer: bytes[index] as Buffer,
          })),
        );
      await expect(
        page.getByText(
          "2件のファイルを端末に保持しました。再接続後にアップロードします。",
          { exact: true },
        ),
      ).toBeVisible();
      const parentId = await page.evaluate(async () => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const open = indexedDB.open("slate");
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        try {
          return await new Promise<string>((resolve, reject) => {
            const read = database
              .transaction("pendingOperations")
              .objectStore("pendingOperations")
              .getAll();
            read.onsuccess = () =>
              resolve(
                read.result.find((operation) => operation.upload?.files)
                  ?.operationId,
              );
            read.onerror = () => reject(read.error);
          });
        } finally {
          database.close();
        }
      });
      expect(parentId).toBeTruthy();
      await page.reload();
      for (const [index, name] of names.entries()) {
        await expect(
          page.getByRole("treeitem", { name, exact: true }),
        ).toBeVisible();
        expect(
          await page.evaluate(async (path) => {
            const response = await fetch(
              `/api/v1/content?path=${encodeURIComponent(path)}`,
            );
            return [...new Uint8Array(await response.arrayBuffer())];
          }, name),
        ).toEqual([...(bytes[index] as Buffer)]);
      }
      if (collision)
        expect(
          (
            await request.post(
              `/api/v1/operations/upload?operationId=${crypto.randomUUID()}&actor=e2e&client=playwright&path=${names[1]}&exactPath=true`,
              {
                headers: { "Content-Type": "application/octet-stream" },
                data: serverBytes,
              },
            )
          ).ok(),
        ).toBe(true);
      if (collision) {
        let interrupted = false;
        await context.route("**/api/v1/content?*", async (route) => {
          if (
            !interrupted &&
            new URL(route.request().url()).searchParams.get("path") === names[1]
          ) {
            interrupted = true;
            await route.abort();
          } else await route.continue();
        });
      }
      await context.setOffline(false);
      if (collision) {
        await page
          .getByRole("treeitem", { name: names[1], exact: true })
          .press("Enter");
        for (const [label, expected] of [
          ["ローカル版をダウンロード", bytes[1]],
          ["サーバー版をダウンロード", serverBytes],
        ] as const) {
          const downloading = page.waitForEvent("download");
          await page.getByRole("button", { name: label, exact: true }).click();
          const download = await downloading;
          expect(await readFile((await download.path()) as string)).toEqual(
            expected,
          );
        }
        expect(
          (await request.get(`/api/v1/files?path=${names[0]}`)).status(),
        ).toBe(404);
        expect(
          await (await request.get(`/api/v1/content?path=${names[1]}`)).body(),
        ).toEqual(serverBytes);
      } else {
        for (const [index, name] of names.entries())
          await expect
            .poll(async () => {
              const response = await request.get(
                `/api/v1/content?path=${encodeURIComponent(name)}`,
              );
              return response.ok() ? [...(await response.body())] : null;
            })
            .toEqual([...(bytes[index] as Buffer)]);
        await page.locator(".operation-notice summary").press("Escape");
        await page.locator(".operation-notice summary").click();
        await page
          .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
          .click({ timeout: 2000 });
        await expect(
          completionNotice(page, "ファイル操作を元に戻しました。"),
        ).toBeVisible();
        for (const name of names)
          await expect
            .poll(async () =>
              (await request.get(`/api/v1/files?path=${name}`)).status(),
            )
            .toBe(404);
      }
    } finally {
      await context.setOffline(false);
    }
  });
}

test("duplicates cached binary files offline and synchronizes an undoable clipboard copy after reload", async ({
  page,
  context,
  request,
}) => {
  const copiedPaths = ["image copy.png", "offline-image-copy copy.png"];
  const original = await (
    await request.get("/api/v1/content?path=image.png")
  ).body();
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const opening = indexedDB.open("slate");
            opening.onsuccess = () => resolve(opening.result);
            opening.onerror = () => reject(opening.error);
          });
          try {
            return await new Promise<boolean>((resolve, reject) => {
              const read = database
                .transaction("replica")
                .objectStore("replica")
                .get("image.png");
              read.onsuccess = () =>
                resolve(
                  read.result?.synced === true &&
                    read.result?.onlineOnly === false &&
                    read.result?.kind === "binary",
                );
              read.onerror = () => reject(read.error);
            });
          } finally {
            database.close();
          }
        }),
      { timeout: 30000 },
    )
    .toBe(true);
  await context.setOffline(true);
  try {
    expect(
      await page.evaluate(async () => [
        ...new Uint8Array(
          await (await fetch("/api/v1/content?path=image.png")).arrayBuffer(),
        ),
      ]),
    ).toEqual([...original]);
    const source = page.getByRole("treeitem", {
      name: "image.png",
      exact: true,
    });
    await source.click({ button: "right" });
    await page
      .getByRole("menu", { name: "image.png の操作" })
      .getByRole("menuitem", { name: "複製", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "複製", exact: true });
    await dialog.getByRole("textbox").fill("offline-image-copy.png");
    await dialog.getByRole("button", { name: "複製", exact: true }).click();
    await expect(
      page.getByText("複製を端末に保持しました。再接続後に同期します。", {
        exact: true,
      }),
    ).toBeVisible();
    const firstCopy = page.getByRole("treeitem", {
      name: "offline-image-copy.png",
      exact: true,
    });
    await expect(firstCopy).toBeVisible();
    await source.click();
    await firstCopy.click({ modifiers: ["Control"] });
    await firstCopy.click({ button: "right" });
    await page
      .getByRole("menu", { name: "2項目 の操作" })
      .getByRole("menuitem", { name: "選択項目をコピー", exact: true })
      .click();
    const explorer = page.getByRole("region", { name: "ファイル一覧" });
    await explorer.focus();
    await explorer.press("Shift+F10");
    await page
      .getByRole("menu", { name: "ファイル一覧 の操作" })
      .getByRole("menuitem", { name: "貼り付け", exact: true })
      .click();
    for (const path of copiedPaths)
      await expect(
        page.getByRole("treeitem", { name: path, exact: true }),
      ).toBeVisible();
    await page.reload();
    for (const path of ["offline-image-copy.png", ...copiedPaths]) {
      await expect(
        page.getByRole("treeitem", { name: path, exact: true }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          async (path) => [
            ...new Uint8Array(
              await (
                await fetch(`/api/v1/content?path=${encodeURIComponent(path)}`)
              ).arrayBuffer(),
            ),
          ],
          path,
        ),
      ).toEqual([...original]);
    }
    await context.setOffline(false);
    for (const path of ["offline-image-copy.png", ...copiedPaths])
      await expect
        .poll(async () => {
          const response = await request.get(
            `/api/v1/content?path=${encodeURIComponent(path)}`,
          );
          return response.ok() ? [...(await response.body())] : null;
        })
        .toEqual([...original]);
    await page.locator(".operation-notice summary").press("Escape");
    await page.locator(".operation-notice summary").click();
    await expect(
      page.getByText("2項目を複製しました。", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/取り消し対象: 一括コピー/)).toBeVisible();
    await page
      .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
      .click();
    await expect(
      completionNotice(page, "ファイル操作を元に戻しました。"),
    ).toBeVisible();
    for (const path of copiedPaths)
      await expect
        .poll(async () =>
          (
            await request.get(`/api/v1/files?path=${encodeURIComponent(path)}`)
          ).status(),
        )
        .toBe(404);
    expect(
      await (await request.get("/api/v1/content?path=image.png")).body(),
    ).toEqual(original);
    expect(
      await (
        await request.get("/api/v1/content?path=offline-image-copy.png")
      ).body(),
    ).toEqual(original);
  } finally {
    await context.setOffline(false);
  }
});

test("duplicates UTF-16 text offline and restores an unsynced directory through Trash Undo", async ({
  page,
  context,
  request,
}) => {
  const original =
    "---\r\ncreated_at: old\r\nupdated_at: old\r\n---\r\n# 元の本文\r\n";
  const bytes = Buffer.concat([
    Buffer.from([0xfe, 0xff]),
    Buffer.from(original, "utf16le").swap16(),
  ]);
  expect(
    (
      await request.post(
        `/api/v1/operations/upload?operationId=${crypto.randomUUID()}&actor=e2e&client=playwright&path=offline-text-source.md&exactPath=true`,
        {
          headers: { "Content-Type": "application/octet-stream" },
          data: bytes,
        },
      )
    ).ok(),
  ).toBe(true);
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const source = page.getByRole("treeitem", {
    name: "offline-text-source.md",
    exact: true,
  });
  await source.press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toContainText("元の本文");
  await context.setOffline(true);
  try {
    const explorer = page.getByRole("region", { name: "ファイル一覧" });
    await explorer.focus();
    await explorer.press("Shift+F10");
    await page
      .getByRole("menuitem", { name: "フォルダーを作成", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "新しいフォルダーのパス" })
      .fill("offline-text-folder");
    await page.getByRole("button", { name: "作成", exact: true }).click();
    const folder = page.getByRole("treeitem", {
      name: "offline-text-folder",
      exact: true,
    });
    await folder.press("ArrowRight");
    await source.click({ button: "right" });
    await page.getByRole("menuitem", { name: "複製", exact: true }).click();
    await page
      .getByRole("textbox", { name: "複製先のパス" })
      .fill("offline-text-folder/offline-text-copy.md");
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
      .getByRole("treeitem", { name: "offline-text-copy.md", exact: true })
      .press("Enter");
    await expect(editor).toContainText("元の本文");
    await expect(editor).not.toContainText("created_at: old");
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await editor.fill("# 複製した本文\n再接続前の編集\n");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await page.reload();
    await expect(editor).toContainText("再接続前の編集");
    await page
      .getByRole("treeitem", { name: "offline-text-folder", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "ごみ箱へ移動", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ごみ箱へ移動する", exact: true })
      .click();
    await expect(page.getByText(/取り消し対象: ごみ箱への移動/)).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("treeitem", { name: "offline-text-copy.md", exact: true }),
    ).toHaveCount(0);
    await context.setOffline(false);
    await page.locator(".operation-notice summary").press("Escape");
    await page.locator(".operation-notice summary").click();
    await expect(
      page.getByText("ごみ箱へ移動しました。", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
      .click();
    await expect(
      completionNotice(page, "ファイル操作を元に戻しました。"),
    ).toBeVisible();
    await expect
      .poll(async () => {
        const response = await request.get(
          "/api/v1/files?path=offline-text-folder/offline-text-copy.md",
        );
        return response.ok() ? (await response.json()).content : null;
      })
      .toContain("再接続前の編集");
    const copied = await (
      await request.get(
        "/api/v1/files?path=offline-text-folder/offline-text-copy.md",
      )
    ).json();
    expect(copied).toMatchObject({
      encoding: "utf-16be",
      bom: true,
      newline: "crlf",
    });
    expect(copied.content).toContain("created_at:");
    expect(copied.content).not.toContain("created_at: old");
    const raw = await (
      await request.get(
        "/api/v1/content?path=offline-text-folder/offline-text-copy.md",
      )
    ).body();
    expect([...raw.subarray(0, 2)]).toEqual([0xfe, 0xff]);
    expect(new TextDecoder("utf-16be").decode(raw)).toContain(
      "再接続前の編集\r\n",
    );
    expect(
      await (
        await request.get("/api/v1/content?path=offline-text-source.md")
      ).body(),
    ).toEqual(bytes);
  } finally {
    await context.setOffline(false);
  }
});

test("uploads, copies, cuts, and pastes Explorer files", async ({ page }) => {
  const copyContent = "copy source\n日本語と末尾を保持\n";
  const cutContent = "cut source\n異なる本文と末尾\n";
  const file = (path: string) => resolve(process.cwd(), "data/e2e-vault", path);
  const assertBody = async (path: string, content: string) => {
    await expect
      .poll(() =>
        readFile(file(path), "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        }),
      )
      .toBe(content);
  };
  await page.goto("/");

  const explorer = page.getByRole("region", { name: "ファイル一覧" });
  await explorer.focus();
  await explorer.press("Shift+F10");
  const rootMenu = page.getByRole("menu", { name: "ファイル一覧 の操作" });
  const chooserPromise = page.waitForEvent("filechooser");
  await rootMenu
    .getByRole("menuitem", { name: "ファイルをアップロード" })
    .click();
  const chooser = await chooserPromise;
  await chooser.setFiles([
    {
      name: "copy-me.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(copyContent),
    },
    {
      name: "cut-me.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(cutContent),
    },
  ]);

  await expect(
    page.getByText("Vaultルートへ2件のファイルをアップロードしました。"),
  ).toBeVisible();
  const copySource = page.getByRole("treeitem", {
    name: "copy-me.txt",
    exact: true,
  });
  const cutSource = page.getByRole("treeitem", {
    name: "cut-me.txt",
    exact: true,
  });
  await expect(copySource).toBeVisible();
  await expect(cutSource).toBeVisible();
  await assertBody("copy-me.txt", copyContent);
  await assertBody("cut-me.txt", cutContent);

  await copySource.click({ button: "right" });
  await page
    .getByRole("menu", { name: "copy-me.txt の操作" })
    .getByRole("menuitem", { name: "コピー", exact: true })
    .click();
  const web = page.getByRole("treeitem", { name: "web", exact: true });
  await web.locator(":scope > .tree-entry-label").click({ button: "right" });
  await page
    .getByRole("menu", { name: "web の操作" })
    .getByRole("menuitem", { name: "貼り付け" })
    .click();
  await expect(
    web.getByRole("treeitem", { name: /copy-me\.txt/ }),
  ).toBeVisible();

  await assertBody("copy-me.txt", copyContent);
  await assertBody("web/copy-me.txt", copyContent);
  await cutSource.click({ button: "right" });
  await page
    .getByRole("menu", { name: "cut-me.txt の操作" })
    .getByRole("menuitem", { name: "切り取り" })
    .click();
  await expect(cutSource).toHaveAttribute("data-clipboard", "cut");
  await web.locator(":scope > .tree-entry-label").click({ button: "right" });
  await page
    .getByRole("menu", { name: "web の操作" })
    .getByRole("menuitem", { name: "貼り付け" })
    .click();
  await expect(
    web.getByRole("treeitem", { name: "cut-me.txt", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('[role="tree"] > [role="treeitem"][aria-label="cut-me.txt"]'),
  ).toHaveCount(0);
  await assertBody("web/cut-me.txt", cutContent);
  await expect
    .poll(() =>
      readFile(file("cut-me.txt")).then(
        () => "exists",
        (error) => error.code,
      ),
    )
    .toBe("ENOENT");
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  for (const [name, content] of [
    ["copy-me.txt", copyContent],
    ["cut-me.txt", cutContent],
  ]) {
    await web
      .getByRole("treeitem", {
        name: new RegExp(`^${name.replaceAll(".", "\\.")}(?:（|$)`),
      })
      .press("Enter");
    await expect
      .poll(async () =>
        (await editor.locator(".cm-line").allTextContents()).join("\n"),
      )
      .toBe(content);
  }
  await page.locator(".operation-notice summary").press("Escape");
  await page.locator(".operation-notice summary").click();
  await page
    .getByRole("button", { name: "移動を元に戻す", exact: true })
    .click();
  await assertBody("cut-me.txt", cutContent);
  await assertBody("copy-me.txt", copyContent);
  await assertBody("web/copy-me.txt", copyContent);
  await expect
    .poll(() =>
      readFile(file("web/cut-me.txt")).then(
        () => "exists",
        (error) => error.code,
      ),
    )
    .toBe("ENOENT");
  await page.reload();
  for (const [entry, content] of [
    [web.getByRole("treeitem", { name: /^copy-me\.txt(?:（|$)/ }), copyContent],
    [
      page.locator(
        '[role="tree"] > [role="treeitem"][aria-label="cut-me.txt"]',
      ),
      cutContent,
    ],
  ] as const) {
    await entry.press("Enter");
    await expect
      .poll(async () =>
        (await editor.locator(".cm-line").allTextContents()).join("\n"),
      )
      .toBe(content);
  }
});

for (const collision of [false, true]) {
  test(`copies directories and links offline and ${collision ? "cancels a rejected snapshot" : "synchronizes one undoable parent"}`, async ({
    page,
    context,
    request,
  }) => {
    const source = `offline-folder-${collision}`;
    const sourceLink = `${source}-link`;
    const destination = `${source} copy`;
    const destinationLink = `${sourceLink} copy`;
    const outside = resolve(
      process.cwd(),
      `data/e2e-outside-copy-${collision}.md`,
    );
    const rootTarget = Buffer.from([0x80]);
    const root = resolve(process.cwd(), "data/e2e-vault");
    const raw = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("<p>snapshot\r\ncontent</p>\r\n", "utf16le"),
    ]);
    const binary = Buffer.from([0, 255, 12]);
    const makeDirectory = async (path: string) =>
      expect(
        (
          await request.post("/api/v1/operations/create-directory", {
            data: {
              operationId: crypto.randomUUID(),
              actor: "e2e",
              client: "playwright",
              path,
            },
          })
        ).ok(),
      ).toBe(true);
    try {
      await makeDirectory(source);
      await makeDirectory(`${source}/empty`);
      await writeFile(outside, "outside survives\n");
      await symlink(rootTarget, resolve(root, sourceLink));
      if (!collision) {
        await writeFile(resolve(root, `${source}/raw.html`), raw);
        await writeFile(resolve(root, `${source}/data.bin`), binary);
        await symlink(outside, resolve(root, `${source}/inside-link`));
      }
      await page.goto("/");
      await page.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
      );
      const sourceEntry = page.getByRole("treeitem", {
        name: source,
        exact: true,
      });
      await expect(sourceEntry).toBeVisible();
      await expect(
        page.getByRole("treeitem", { name: sourceLink, exact: true }),
      ).toBeVisible();
      if (!collision)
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
                  const ready = await Promise.all(
                    [`${source}/raw.html`, `${source}/data.bin`].map(
                      (path) =>
                        new Promise<boolean>((resolve, reject) => {
                          const reading = database
                            .transaction("replica")
                            .objectStore("replica")
                            .get(path);
                          reading.onsuccess = () =>
                            resolve(
                              reading.result?.synced === true &&
                                reading.result?.onlineOnly === false &&
                                reading.result?.kind !== "metadata",
                            );
                          reading.onerror = () => reject(reading.error);
                        }),
                    ),
                  );
                  return ready.every(Boolean);
                } finally {
                  database.close();
                }
              }, source),
            { timeout: 30000 },
          )
          .toBe(true);
      await context.setOffline(true);
      if (!collision)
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
      await sourceEntry.locator(":scope > .tree-entry-label").click();
      await page
        .getByRole("treeitem", { name: sourceLink, exact: true })
        .locator(":scope > .tree-entry-label")
        .click({ modifiers: ["Control"] });
      await sourceEntry
        .locator(":scope > .tree-entry-label")
        .click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "選択項目をコピー", exact: true })
        .click();
      const paste = async () => {
        const explorer = page.getByRole("region", { name: "ファイル一覧" });
        await explorer.focus();
        await explorer.press("Shift+F10");
        await page
          .getByRole("menu", { name: "ファイル一覧 の操作" })
          .getByRole("menuitem", { name: "貼り付け", exact: true })
          .click();
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("treeitem", { name: destinationLink, exact: true }),
        ).toBeVisible();
        await page.locator(".operation-notice summary").press("Escape");
        await page.locator(".operation-notice summary").click();
        await expect(
          page.getByRole("button", {
            name: "ファイル操作を元に戻す",
            exact: true,
          }),
        ).toBeVisible();
      };
      await paste();
      await page.locator(".operation-notice summary").press("Escape");
      await page.locator(".operation-notice summary").click();
      await page
        .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
        .click();
      await expect(
        page.getByRole("treeitem", { name: destination, exact: true }),
      ).toHaveCount(0);
      await paste();
      await page.reload();
      await expect(
        page
          .getByRole("treeitem", { name: destination, exact: true })
          .getByRole("treeitem", { name: /^empty(?:（|$)/ }),
      ).toBeVisible();
      if (collision) {
        await makeDirectory(destination);
        await writeFile(
          resolve(root, `${destination}/server-only.txt`),
          "server survives\n",
        );
      }
      await context.setOffline(false);
      if (collision) {
        await expect(
          page.getByText(
            "複製先に同名の項目があるため、複製を保留しています。保存したローカル版を保持しています。複製後に編集していなければ保留を取り消せます。",
            { exact: true },
          ),
        ).toBeVisible();
      } else {
        await expect(
          page.getByText("2項目を複製しました。", { exact: true }),
        ).toBeVisible();
        expect(
          await readFile(resolve(root, `${destination}/raw.html`)),
        ).toEqual(raw);
        expect(
          await readFile(resolve(root, `${destination}/data.bin`)),
        ).toEqual(binary);
        expect(
          await readlink(resolve(root, `${destination}/inside-link`)),
        ).toBe(outside);
        expect(
          await readlink(resolve(root, destinationLink), {
            encoding: "buffer",
          }),
        ).toEqual(rootTarget);
      }
      await page.locator(".operation-notice summary").press("Escape");
      await page.locator(".operation-notice summary").click();
      await page
        .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
        .click();
      if (collision) {
        expect(
          await readFile(
            resolve(root, `${destination}/server-only.txt`),
            "utf8",
          ),
        ).toBe("server survives\n");
        await expect(
          page.getByRole("treeitem", { name: destinationLink, exact: true }),
        ).toHaveCount(0);
      } else {
        await expect(
          page.getByRole("treeitem", { name: destination, exact: true }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("treeitem", { name: destinationLink, exact: true }),
        ).toHaveCount(0);
        expect(await readFile(resolve(root, `${source}/raw.html`))).toEqual(
          raw,
        );
      }
      expect(await readFile(outside, "utf8")).toBe("outside survives\n");
      expect(
        await readlink(resolve(root, sourceLink), { encoding: "buffer" }),
      ).toEqual(rootTarget);
    } finally {
      await context.setOffline(false);
      for (const path of [source, sourceLink, destination, destinationLink])
        await rm(resolve(root, path), { recursive: true, force: true });
      await rm(outside, { force: true });
    }
  });
}
