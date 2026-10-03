import { readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const fixturePaths = [
  "copy-me.txt",
  "cut-me.txt",
  "web/copy-me.txt",
  "web/cut-me.txt",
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
