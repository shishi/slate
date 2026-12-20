import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { touchAndHold } from "./touch-long-press";

for (const width of [1280, 390]) {
  test(`scrolls to root files and indicates synchronization at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    const release = Promise.withResolvers<void>();
    const entries = [
      { path: "folder", type: "directory", hidden: false },
      ...Array.from({ length: 40 }, (_, index) => ({
        path: `folder/file-${index}.md`,
        type: "file",
        hidden: false,
        size: 4,
      })),
      { path: "root-note.md", type: "file", hidden: false, size: 4 },
    ];
    await page.route("**/api/v1/tree", (route) =>
      route.fulfill({ json: { entries } }),
    );
    await page.route("**/api/v1/files?*", async (route) => {
      if (
        new URL(route.request().url()).searchParams.get("path") ===
        "folder/file-0.md"
      )
        await release.promise;
      await route.fulfill({
        json: {
          kind: "text",
          content: "root content",
          revision: "r1",
          size: 12,
          encoding: "utf-8",
          bom: false,
          newline: "lf",
        },
      });
    });
    try {
      await page.goto("/");
      if (width === 390)
        await page
          .getByRole("button", { name: "ファイル一覧を開く", exact: true })
          .click();
      const root = page.getByRole("treeitem", {
        name: "root-note.md",
        exact: true,
      });
      await expect(root).toBeAttached();
      const tree = page.locator(".file-tree");
      await tree.hover({ position: { x: 40, y: 100 } });
      await page.mouse.wheel(0, 10000);
      await expect(root).toBeInViewport();
      await root.click();
      await expect(
        page.getByRole("textbox", { name: "本文エディター" }),
      ).toContainText("root content");
      if (width === 390)
        await page
          .getByRole("button", { name: "ファイル一覧を開く", exact: true })
          .click();
      const sync = page.getByRole("button", {
        name: "Vault 全体を同期中",
        exact: true,
      });
      await expect(sync).toBeInViewport();
      await expect(sync).toHaveAttribute("aria-busy", "true");
      await expect(sync.locator("svg")).toHaveCSS(
        "animation-name",
        "sync-spin",
      );
      release.resolve();
      const idle = page.getByRole("button", {
        name: "Vault 全体を同期",
        exact: true,
      });
      await expect(idle).toHaveAttribute("aria-busy", "false");
      await expect(idle.locator("svg")).toHaveCSS("animation-name", "none");
    } finally {
      release.resolve();
    }
  });
}

test("persists Explorer visibility, sorting, and expansion preferences", async ({
  page,
}) => {
  const folder = resolve("data/e2e-vault/preferences-order");
  await mkdir(folder);
  try {
    for (const [name, year] of [
      ["a.txt", 2025],
      ["b.css", 2023],
      ["c.json", 2024],
    ] as const) {
      const path = resolve(folder, name);
      await writeFile(path, "sort fixture");
      const time = new Date(`${year}-01-01T00:00:00Z`);
      await utimes(path, time, time);
    }
    await page.goto("/");

    const hidden = page.getByRole("button", {
      name: "隠しファイルを表示",
    });
    const sort = page.getByRole("combobox", { name: "並べ替え" });
    const web = page.getByRole("treeitem", { name: "web", exact: true });
    await expect(
      page.getByRole("treeitem", { name: ".obsidian" }),
    ).toBeVisible();
    await expect(hidden).toHaveAttribute("aria-pressed", "true");
    await expect(web).toHaveAttribute("aria-expanded", "true");
    const ordered = page
      .getByRole("treeitem", { name: "preferences-order", exact: true })
      .getByRole("group")
      .locator(":scope > [role=treeitem] > .tree-entry-label");
    await expect(ordered).toHaveText(["a.txt", "b.css", "c.json"]);
    await sort.selectOption("updated");
    await expect(ordered).toHaveText(["a.txt", "c.json", "b.css"]);
    await page.reload();
    await expect(sort).toHaveValue("updated");
    await expect(ordered).toHaveText(["a.txt", "c.json", "b.css"]);
    await sort.selectOption("name");
    await expect(ordered).toHaveText(["a.txt", "b.css", "c.json"]);

    await hidden.click();
    await sort.selectOption("type");
    await expect(ordered).toHaveText(["b.css", "c.json", "a.txt"]);
    await web.locator(":scope > .tree-entry-label").click();
    await expect(web).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(() =>
        page.evaluate(() =>
          localStorage.getItem("slate.explorer.preferences.v1"),
        ),
      )
      .toContain('"collapsedPaths":["web"]');
    await page.reload();

    await expect(hidden).toHaveAttribute("aria-pressed", "false");
    await expect(sort).toHaveValue("type");
    await expect(ordered).toHaveText(["b.css", "c.json", "a.txt"]);
    await expect(page.getByRole("treeitem", { name: ".obsidian" })).toHaveCount(
      0,
    );
    await expect(page.getByRole("treeitem", { name: "web" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  } finally {
    await rm(folder, { recursive: true });
  }
});

test("drops a file another client moved to Trash once the page reloads", async ({
  page,
}) => {
  const path = `elsewhere-${Date.now()}.md`;
  const created = await page.request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "Trashed elsewhere",
      actor: "e2e",
      client: "playwright",
      operationId: crypto.randomUUID(),
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  const entry = page.getByRole("treeitem", { name: path, exact: true });
  await expect(entry).toBeVisible();
  const trashed = await page.request.post("/api/v1/operations/trash", {
    data: {
      path,
      actor: "e2e",
      client: "other-device",
      operationId: crypto.randomUUID(),
    },
  });
  expect(trashed.ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole("tree", { name: "ファイル一覧" })).toBeVisible();
  await expect(entry).toHaveCount(0, { timeout: 2000 });
});

async function setOnlineOnly(page: Page, path: string, onlineOnly: boolean) {
  // Waits for the refresh that stores the content, which would otherwise
  // rewrite the row after it is marked.
  await expect
    .poll(() =>
      page.evaluate(
        (replicaPath) =>
          new Promise((resolve) => {
            const opening = indexedDB.open("slate");
            opening.onsuccess = () => {
              const read = opening.result
                .transaction("replica")
                .objectStore("replica")
                .get(replicaPath);
              read.onsuccess = () => resolve(Boolean(read.result?.listedAs));
              read.onerror = () => resolve(false);
            };
            opening.onerror = () => resolve(false);
          }),
        path,
      ),
    )
    .toBe(true);
  await page.evaluate(
    ({ replicaPath, onlineOnly }) =>
      new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open("slate");
        opening.onsuccess = () => {
          const transaction = opening.result.transaction(
            "replica",
            "readwrite",
          );
          const store = transaction.objectStore("replica");
          const read = store.get(replicaPath);
          read.onsuccess = () => store.put({ ...read.result, onlineOnly });
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
        };
        opening.onerror = () => reject(opening.error);
      }),
    { replicaPath: path, onlineOnly },
  );
}

for (const route of ["device copy", "server", "slow server"] as const) {
  test(`moves to Trash a listed file another client already removed, via ${route}`, async ({
    page,
  }) => {
    const path = `stale-${Date.now()}.md`;
    const created = await page.request.post("/api/v1/operations/create-file", {
      data: {
        path,
        content: "Removed elsewhere",
        actor: "e2e",
        client: "playwright",
        operationId: crypto.randomUUID(),
      },
    });
    expect(created.ok()).toBe(true);
    await page.goto("/");
    const entry = page.getByRole("treeitem", { name: path, exact: true });
    await expect(entry).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Vault 全体を同期", exact: true }),
    ).toHaveAttribute("aria-busy", "false");
    if (route === "device copy")
      // Trash runs on the device copy only once the content is stored.
      await expect
        .poll(() =>
          page.evaluate(
            (replicaPath) =>
              new Promise((resolve) => {
                const opening = indexedDB.open("slate");
                opening.onsuccess = () => {
                  const read = opening.result
                    .transaction("replica")
                    .objectStore("replica")
                    .get(replicaPath);
                  read.onsuccess = () =>
                    resolve(
                      read.result?.synced === true &&
                        read.result.onlineOnly === false,
                    );
                  read.onerror = () => resolve(false);
                };
                opening.onerror = () => resolve(false);
              }),
            path,
          ),
        )
        .toBe(true);
    let trashRequests = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/v1/operations/trash"))
        trashRequests += 1;
    });
    const trashed = await page.request.post("/api/v1/operations/trash", {
      data: {
        path,
        actor: "e2e",
        client: "other-device",
        operationId: crypto.randomUUID(),
      },
    });
    expect(trashed.ok()).toBe(true);
    // The device keeps listing the file while it cannot refresh the list.
    await page.route("**/api/v1/tree", (request) => request.abort("failed"));
    await page.reload();
    await expect(entry).toBeVisible();
    // Without a device copy, Trash asks the server directly.
    await setOnlineOnly(page, path, route !== "device copy");
    if (route === "slow server")
      await page.route("**/api/v1/operations/trash", async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await request.continue();
      });

    await entry.click({ button: "right" });
    await page
      .getByRole("menu", { name: `${path} の操作` })
      .getByRole("menuitem", { name: "ごみ箱へ移動" })
      .click();
    await page.getByRole("button", { name: "ごみ箱へ移動する" }).click();
    await expect(entry).toHaveCount(0, {
      timeout: route === "slow server" ? 5000 : 2000,
    });
    await expect(
      page.getByText("対象はサーバーに既にないため、一覧から外しました。"),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // A delayed reply may be asked again with the same operation ID.
    if (route !== "slow server") expect(trashRequests).toBe(1);
    await page.unroute("**/api/v1/tree");
    await page.reload();
    await expect(
      page.getByRole("tree", { name: "ファイル一覧" }),
    ).toBeVisible();
    await expect(entry).toHaveCount(0);
  });
}

test("closes the Trash dialog once a lost reply is confirmed", async ({
  page,
}) => {
  const path = `lost-${Date.now()}.md`;
  const created = await page.request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "Lost reply",
      actor: "e2e",
      client: "playwright",
      operationId: crypto.randomUUID(),
    },
  });
  expect(created.ok()).toBe(true);
  let trashCalls = 0;
  const retry = Promise.withResolvers<void>();
  await page.route("**/api/v1/operations/trash", async (route) => {
    trashCalls += 1;
    if (trashCalls > 1) {
      // A fast retry would replace the message before the test can see it.
      await retry.promise;
      return route.continue();
    }
    // The server applies the first request but its reply never arrives.
    await route.fetch();
    await route.abort("connectionreset");
  });
  await page.goto("/");
  const entry = page.getByRole("treeitem", { name: path, exact: true });
  await expect(entry).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Vault 全体を同期", exact: true }),
  ).toHaveAttribute("aria-busy", "false");
  // Without a device copy, Trash has to ask the server directly.
  await setOnlineOnly(page, path, true);

  await entry.click({ button: "right" });
  await page
    .getByRole("menu", { name: `${path} の操作` })
    .getByRole("menuitem", { name: "ごみ箱へ移動" })
    .click();
  await page.getByRole("button", { name: "ごみ箱へ移動する" }).click();
  const dialog = page.getByRole("dialog", { name: "ごみ箱への移動を確認" });
  await expect(dialog).toContainText("操作の結果を確認できていません。");
  retry.resolve();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(
    page.getByText("結果を確認できていなかった操作が完了しました。"),
  ).toBeVisible();
  await expect(entry).toHaveCount(0);
  expect(trashCalls).toBe(2);
});

async function leaveAndReturn(page: Page) {
  for (const state of ["hidden", "visible"])
    await page.evaluate((state) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
}

test("shows changes made elsewhere when the page comes back into view", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("tree", { name: "ファイル一覧" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Vault 全体を同期", exact: true }),
  ).toHaveAttribute("aria-busy", "false");
  const path = `elsewhere-new-${Date.now()}.md`;
  const created = await page.request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "Created elsewhere",
      actor: "e2e",
      client: "other-device",
      operationId: crypto.randomUUID(),
    },
  });
  expect(created.ok()).toBe(true);
  const entry = page.getByRole("treeitem", { name: path, exact: true });
  await expect(entry).toHaveCount(0);

  await leaveAndReturn(page);
  await expect(entry).toBeVisible({ timeout: 2000 });

  const trashed = await page.request.post("/api/v1/operations/trash", {
    data: {
      path,
      actor: "e2e",
      client: "other-device",
      operationId: crypto.randomUUID(),
    },
  });
  expect(trashed.ok()).toBe(true);
  await leaveAndReturn(page);
  await expect(entry).toHaveCount(0, { timeout: 2000 });
});

test("reads only changed files when the page reloads", async ({ page }) => {
  const listed = await (await page.request.get("/api/v1/tree")).json();
  const files = listed.entries.filter(
    (entry: { type: string }) => entry.type === "file",
  ).length;
  expect(files).toBeGreaterThan(5);
  const cachedFiles = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const opening = indexedDB.open("slate");
          opening.onsuccess = () => {
            const read = opening.result
              .transaction("replica")
              .objectStore("replica")
              .getAll();
            read.onsuccess = () =>
              resolve(
                read.result.filter(
                  (row) =>
                    row.entryType === "file" &&
                    row.synced &&
                    row.kind !== "metadata",
                ).length,
              );
            read.onerror = () => resolve(0);
          };
          opening.onerror = () => resolve(0);
        }),
    );
  await page.goto("/");
  await expect.poll(cachedFiles, { timeout: 15_000 }).toBe(files);
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/files" && request.method() === "GET")
      reads.push(url.searchParams.get("path") ?? "");
  });

  await page.reload();
  await expect(page.getByRole("tree", { name: "ファイル一覧" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Vault 全体を同期", exact: true }),
  ).toHaveAttribute("aria-busy", "false");
  await page.waitForTimeout(2000);
  expect(reads).toEqual([]);

  // The explicit command still rereads every file.
  await page
    .getByRole("button", { name: "Vault 全体を同期", exact: true })
    .click();
  await expect.poll(() => new Set(reads).size, { timeout: 15_000 }).toBe(files);
});

test("copies Explorer references and downloads a file", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const openActions = async (name: string) => {
    await page
      .getByRole("treeitem", { name, exact: true })
      .click({ button: "right" });
    return page.getByRole("menu", { name: `${name} の操作` });
  };

  await (await openActions("preview.md"))
    .getByRole("menuitem", { name: "パスをコピー" })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("preview.md");

  await (await openActions("preview.md"))
    .getByRole("menuitem", { name: "内部リンクをコピー" })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("[preview](/preview.md)");

  const download = page.waitForEvent("download");
  await (await openActions("image.png"))
    .getByRole("menuitem", { name: "ダウンロード" })
    .click();
  const downloaded = await download;
  expect(downloaded.suggestedFilename()).toBe("image.png");
  expect(await readFile((await downloaded.path()) ?? "")).toEqual(
    await readFile(resolve("data/e2e-vault/image.png")),
  );
});

test.describe("touch Explorer", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  for (const atBottom of [false, true]) {
    test(`keeps entry actions open after a native long press is released, bottom=${atBottom}`, async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName !== "chromium",
        "Native touch start/end requires the Chromium input protocol",
      );
      const itemName = atBottom ? `zz-${Date.now()}.md` : "image.png";
      if (atBottom) {
        const response = await page.request.post(
          "/api/v1/operations/create-file",
          {
            data: {
              path: itemName,
              content: "Long press fixture",
              actor: "e2e",
              client: "playwright",
              operationId: crypto.randomUUID(),
            },
          },
        );
        expect(response.ok()).toBe(true);
      }
      await page.goto("/");
      await openExplorerDrawer(page);
      const file = page.getByRole("treeitem", {
        name: itemName,
        exact: true,
      });
      const label = file.locator(":scope > .tree-entry-label");
      await label.scrollIntoViewIfNeeded();
      const bounds = await label.boundingBox();
      if (!bounds) throw new Error("Explorer entry is not visible");
      if (atBottom) expect(bounds.y + bounds.height).toBeGreaterThan(724);
      const menu = page.getByRole("menu", { name: `${itemName} の操作` });
      await touchAndHold(
        page,
        { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
        () => expect(menu).toBeVisible(),
      );
      await expect(menu).toBeVisible();
      await menu
        .getByRole("menuitem", { name: "名前変更・移動", exact: true })
        .tap({ timeout: 2000 });
      await expect(
        page.getByRole("dialog", { name: "名前変更・移動", exact: true }),
      ).toBeVisible();
    });
  }

  test("opens Vault actions from a long press on empty Explorer space", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Native touch start/end requires the Chromium input protocol",
    );
    await page.goto("/");
    await openExplorerDrawer(page);
    const explorer = page.locator("section.file-tree");
    await explorer.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const tree = await explorer.getByRole("tree").boundingBox();
    if (!tree) throw new Error("Explorer is not visible");
    const blank = { x: tree.x + tree.width / 2, y: tree.y + tree.height - 20 };
    expect(
      await page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.getAttribute("role"),
        blank,
      ),
    ).toBe("tree");
    const menu = page.getByRole("menu", { name: "ファイル一覧 の操作" });
    await touchAndHold(page, blank, () => expect(menu).toBeVisible());
    await expect(menu).toBeVisible();
    const chooser = page.waitForEvent("filechooser");
    await menu
      .getByRole("menuitem", { name: "ファイルをアップロード", exact: true })
      .tap({ timeout: 2000 });
    expect((await chooser).isMultiple()).toBe(true);
  });
});

test.describe("touch workspace tabs on mobile tablets", () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 } });

  test("opens tab actions from a long press on an inactive tab", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Native touch start/end requires the Chromium input protocol",
    );
    await page.goto("/");
    for (const name of ["note.md", "attachment.md"]) {
      await page.getByRole("treeitem", { name, exact: true }).tap();
      await expect(
        page.getByRole("tab", { name, exact: true }),
      ).toHaveAttribute("aria-selected", "true");
    }
    const tab = page.getByRole("tab", { name: "note.md", exact: true });
    const bounds = await tab.boundingBox();
    if (!bounds) throw new Error("Tab is not visible");
    const menu = page.getByRole("menu", { name: "note.md のタブ操作" });
    await touchAndHold(
      page,
      { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
      () => expect(menu).toBeVisible(),
    );
    await expect(menu).toBeVisible();
    await expect(tab).toHaveAttribute("aria-selected", "false");
    await menu.getByRole("menuitem", { name: "閉じる", exact: true }).tap();
    await expect(tab).toHaveCount(0);
  });
});

async function openExplorerDrawer(page: Page): Promise<void> {
  const explorer = page.getByRole("button", {
    name: "ファイル一覧を開く",
    exact: true,
  });
  await expect(explorer).toBeVisible();
  if (
    !(await page.locator(".explorer-panel").getAttribute("class"))?.includes(
      "drawer-open",
    )
  )
    await explorer.tap();
  // The drawer slides in; measure positions only after it has settled.
  await expect
    .poll(() =>
      page
        .locator(".explorer-panel")
        .evaluate(
          (panel) => new DOMMatrix(getComputedStyle(panel).transform).m41,
        ),
    )
    .toBe(0);
}
