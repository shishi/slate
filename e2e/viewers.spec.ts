import { readFile, readlink, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { pdfFixture } from "./pdf-fixture";

test("uploads and serves a cached attachment offline above the runtime default body limit", async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(60_000);
  const path = "large-offline.bin";
  const bytes = Buffer.alloc(129 * 1024 * 1024, 37);
  const uploaded = await request.post("/api/v1/operations/upload", {
    params: {
      path,
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "large-offline-attachment",
    },
    headers: { "Content-Type": "application/octet-stream" },
    data: bytes,
  });
  expect(uploaded.status()).toBe(200);
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await expect
    .poll(
      () =>
        page.evaluate(async (path) => {
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open("slate");
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
          });
          try {
            return await new Promise<boolean>((resolve, reject) => {
              const read = database
                .transaction("replica")
                .objectStore("replica")
                .get(path);
              read.onsuccess = () => resolve(read.result?.onlineOnly === false);
              read.onerror = () => reject(read.error);
            });
          } finally {
            database.close();
          }
        }, path),
      { timeout: 30_000 },
    )
    .toBe(true);
  await context.setOffline(true);
  try {
    expect(
      await page.evaluate(async (path) => {
        const response = await fetch(`/api/v1/content?path=${path}`, {
          headers: { Range: "bytes=0-15" },
        });
        return {
          status: response.status,
          range: response.headers.get("Content-Range"),
          bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
        };
      }, path),
    ).toEqual({
      status: 206,
      range: `bytes 0-15/${bytes.byteLength}`,
      bytes: Array<number>(16).fill(37),
    });
  } finally {
    await context.setOffline(false);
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
  await page
    .getByRole("option", { name: "alias.md alias.md", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "ごみ箱の内容" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await page
    .getByRole("button", { name: "元の場所へ復元", exact: true })
    .click();
  await expect(entry).toBeVisible();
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
  await expect(page.locator(".editor-toolbar strong")).toHaveText("preview.md");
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
