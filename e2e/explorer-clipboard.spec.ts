import { readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const fixturePaths = [
  "copy-me.txt",
  "cut-me.txt",
  "web/copy-me.txt",
  "web/cut-me.txt",
  "offline-image-copy.png",
  "image copy.png",
  "offline-image-copy copy.png",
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
      await page.getByLabel("Explorerへファイルをアップロード").setInputFiles(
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
        await page
          .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
          .click({ timeout: 2000 });
        await expect(
          page.getByText("ファイル操作を元に戻しました。", { exact: true }),
        ).toBeVisible();
        for (const name of names)
          expect(
            (await request.get(`/api/v1/files?path=${name}`)).status(),
          ).toBe(404);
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
  await page.waitForFunction(async () => {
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
            read.result?.synced === true && read.result?.onlineOnly === false,
          );
        read.onerror = () => reject(read.error);
      });
    } finally {
      database.close();
    }
  });
  await context.setOffline(true);
  try {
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
    const explorer = page.getByRole("region", { name: "Explorer" });
    await explorer.focus();
    await explorer.press("Shift+F10");
    await page
      .getByRole("menu", { name: "Explorer の操作" })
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
    await expect(
      page.getByText("2件のファイルを複製しました。", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/元に戻せる操作: 一括コピー/)).toBeVisible();
    await page
      .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
      .click();
    await expect(
      page.getByText("ファイル操作を元に戻しました。", { exact: true }),
    ).toBeVisible();
    for (const path of copiedPaths)
      expect(
        (
          await request.get(`/api/v1/files?path=${encodeURIComponent(path)}`)
        ).status(),
      ).toBe(404);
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

test("uploads, copies, cuts, and pastes Explorer files", async ({ page }) => {
  await page.goto("/");

  const explorer = page.getByRole("region", { name: "Explorer" });
  await explorer.focus();
  await explorer.press("Shift+F10");
  const rootMenu = page.getByRole("menu", { name: "Explorer の操作" });
  const chooserPromise = page.waitForEvent("filechooser");
  await rootMenu
    .getByRole("menuitem", { name: "ファイルをアップロード" })
    .click();
  const chooser = await chooserPromise;
  await chooser.setFiles([
    {
      name: "copy-me.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("copy source"),
    },
    {
      name: "cut-me.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("cut source"),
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
});
