import { expect, type Page, test } from "@playwright/test";

for (const pinned of [false, true]) {
  for (const action of [
    { name: "閉じる", remaining: ["a", "b", "d", "e"] },
    { name: "他のタブを閉じる", remaining: ["c"] },
    { name: "右側のタブを閉じる", remaining: ["a", "b", "c"] },
    { name: "左側のタブを閉じる", remaining: ["c", "d", "e"] },
    { name: "すべてのタブを閉じる", remaining: [] },
  ]) {
    test(`mobile touch tab results: ${action.name}, pinned=${pinned}`, async ({
      page,
      hasTouch,
    }) => {
      test.skip(!hasTouch, "Requires touch input");
      const compact = (page.viewportSize()?.width ?? 0) <= 800;
      const names = ["a", "b", "c", "d", "e"];
      const prefix = `tabs-${crypto.randomUUID().slice(0, 8)}`;
      const path = (name: string) => `${prefix}-${name}.md`;
      for (const name of names) {
        const response = await page.request.post(
          "/api/v1/operations/create-file",
          {
            data: {
              operationId: crypto.randomUUID(),
              actor: "e2e",
              client: "playwright",
              path: path(name),
              content: `Initial ${name}`,
            },
          },
        );
        expect(response.ok()).toBe(true);
      }
      await page.goto("/");
      if (compact)
        await expect(
          page.getByRole("button", {
            name: "ファイル一覧を開く",
            exact: true,
          }),
        ).toBeVisible();
      const open = async (name: string) => {
        const explorer = page.getByRole("button", {
          name: "ファイル一覧を開く",
          exact: true,
        });
        if (
          (await explorer.isVisible()) &&
          !(
            await page.locator(".explorer-panel").getAttribute("class")
          )?.includes("drawer-open")
        )
          await explorer.tap();
        await page
          .getByRole("treeitem", { name: path(name), exact: true })
          .tap();
        await expect(page.locator(".editor-toolbar strong")).toHaveText(
          path(name),
        );
        await expect(
          page.getByRole("textbox", { name: "本文エディター" }),
        ).toContainText(`Initial ${name}`);
      };
      for (const name of names) await open(name);
      const menu = page.getByRole("button", {
        name: "タブの操作",
        exact: true,
      });
      if (pinned) {
        await open("b");
        await menu.tap();
        await page.getByRole("menuitem", { name: "固定", exact: true }).tap();
      }
      await open("c");
      const editor = page.getByRole("textbox", { name: "本文エディター" });
      await editor.tap();
      await editor.fill("Touch edit survives closing");
      await menu.tap();
      await expect(page.getByRole("menu")).toContainText(path("c"));
      const start = performance.now();
      await page
        .getByRole("menuitem", { name: action.name, exact: true })
        .tap();
      const remaining = names.filter(
        (name) => action.remaining.includes(name) || (pinned && name === "b"),
      );
      const selector = page.getByRole("combobox", {
        name: "開いているファイル",
        exact: true,
      });
      const expected = remaining.map(
        (name) => `${path(name)}${pinned && name === "b" ? " — 📌" : ""}`,
      );
      const tabs = page.getByRole("tablist", { name: "開いているファイル" });
      if (remaining.length && compact) {
        await expect(selector).toBeVisible({ timeout: 2000 });
        await expect(
          selector.locator('optgroup[label="開いているファイル"] option'),
        ).toHaveText(expected, { timeout: 2000 });
        const closed = names.filter((name) => !remaining.includes(name));
        await expect(
          selector.locator('optgroup[label="最近閉じたファイル"] option'),
        ).toHaveText(
          ["c", "e", "d", "b", "a"]
            .filter((name) => closed.includes(name))
            .map(path),
        );
      } else if (remaining.length) {
        await expect(tabs).toBeVisible();
        await expect(tabs.getByRole("tab")).toHaveText(remaining.map(path), {
          timeout: 2000,
        });
      } else if (compact) {
        await expect(selector).toBeVisible({ timeout: 2000 });
        await expect(selector).toHaveValue("");
        await expect(
          selector.locator('optgroup[label="開いているファイル"]'),
        ).toHaveCount(0);
        await expect(menu).toBeDisabled();
        await expect(editor).toHaveCount(0);
      } else {
        await expect(page.locator(".workspace-tabs")).toHaveCount(0, {
          timeout: 2000,
        });
        await expect(editor).toHaveCount(0);
      }
      expect(performance.now() - start).toBeLessThan(2000);
      await page.reload();
      await expect(
        page.getByRole("treeitem", { name: path("a"), exact: true }),
      ).toBeAttached();
      if (remaining.length && compact) {
        await expect(
          selector.locator('optgroup[label="開いているファイル"] option'),
        ).toHaveText(expected);
      } else if (remaining.length) {
        await expect(tabs.getByRole("tab")).toHaveText(remaining.map(path));
      } else if (compact) {
        await expect(selector).toBeVisible();
        await expect(selector).toHaveValue("");
        await expect(menu).toBeDisabled();
      } else {
        await expect(page.locator(".workspace-tabs")).toHaveCount(0);
      }
      await expect
        .poll(
          async () =>
            (
              await (
                await page.request.get(
                  `/api/v1/files?path=${encodeURIComponent(path("c"))}`,
                )
              ).json()
            ).content,
        )
        .toContain("Touch edit survives closing");
      if (compact) {
        const closed = names.find((name) => !remaining.includes(name));
        if (!closed) throw new Error("Fixture must include a closed tab");
        await selector.selectOption(path(closed));
        await expect(selector).toHaveValue(path(closed));
        await expect(page.locator(".editor-toolbar strong")).toHaveText(
          path(closed),
        );
        const reopened = [...remaining, closed].map(
          (name) => `${path(name)}${pinned && name === "b" ? " — 📌" : ""}`,
        );
        await expect(
          selector.locator('optgroup[label="開いているファイル"] option'),
        ).toHaveText(reopened);
        await expect(
          selector.locator(
            `optgroup[label="最近閉じたファイル"] option[value="${path(closed)}"]`,
          ),
        ).toHaveCount(0);
        await page.reload();
        await expect(
          selector.locator('optgroup[label="開いているファイル"] option'),
        ).toHaveText(reopened);
      }
      const explorer = page.getByRole("button", {
        name: "ファイル一覧を開く",
        exact: true,
      });
      if (
        (await explorer.isVisible()) &&
        !(
          await page.locator(".explorer-panel").getAttribute("class")
        )?.includes("drawer-open")
      )
        await explorer.tap();
      await page.getByRole("treeitem", { name: path("c"), exact: true }).tap();
      await expect(editor).toContainText("Touch edit survives closing");
    });
  }
}

test("closes tab groups and toggles locks through the desktop tab menu", async ({
  page,
}) => {
  const paths = [
    "tabs-a.md",
    "tabs-b.md",
    "tabs-c.md",
    "tabs-d.md",
    "tabs-e.md",
  ];
  for (const path of paths) {
    const created = await page.request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path,
        content: "initial",
      },
    });
    expect(created.ok()).toBe(true);
  }
  await page.goto("/");
  for (const path of paths) {
    await page.getByRole("treeitem", { name: path, exact: true }).click();
    await expect(
      page.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  }
  const tabs = page
    .getByRole("tablist", { name: "開いているファイル" })
    .getByRole("tab");
  const pinned = page.getByRole("tab", { name: "tabs-b.md", exact: true });
  await pinned.focus();
  await pinned.press("Shift+F10");
  await page.getByRole("menuitem", { name: "固定", exact: true }).click();
  await expect(
    page.getByRole("img", { name: "固定中", exact: true }),
  ).toHaveText("");
  await page.getByRole("img", { name: "固定中", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "tabs-b.md を閉じる" }),
  ).toBeDisabled();
  await page
    .getByRole("tab", { name: "tabs-c.md", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "右側のタブを閉じる" }).click();
  await expect(tabs).toHaveText(paths.slice(0, 3));
  for (const path of paths.slice(3)) {
    await page.getByRole("treeitem", { name: path, exact: true }).click();
    await expect(
      page.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  }
  await page
    .getByRole("tab", { name: "tabs-c.md", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "左側のタブを閉じる" }).click();
  await expect(tabs).toHaveText(paths.slice(1));
  await page
    .getByRole("tab", { name: "tabs-d.md", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "他のタブを閉じる" }).click();
  await expect(tabs).toHaveText(["tabs-b.md", "tabs-d.md"]);
  await page
    .getByRole("textbox", { name: "本文エディター" })
    .fill("draft survives closing");
  await page
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  const palette = page.getByRole("dialog", {
    name: "コマンドパレット",
    exact: true,
  });
  await palette.getByRole("combobox").fill("すべてのタブを閉じる");
  await palette.getByRole("option", { name: /すべてのタブを閉じる/ }).click();
  await expect(tabs).toHaveText(["tabs-b.md"]);
  await expect
    .poll(
      async () =>
        (await (await page.request.get("/api/v1/files?path=tabs-d.md")).json())
          .content,
    )
    .toContain("draft survives closing");
  await page.reload();
  await expect(tabs).toHaveText(["tabs-b.md"]);
  await expect(
    page.getByRole("button", { name: "tabs-b.md を閉じる" }),
  ).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = page.getByRole("button", { name: "タブの操作", exact: true });
  await trigger.click();
  await page.getByRole("menuitem", { name: "固定を解除", exact: true }).click();
  await trigger.click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.getByRole("menuitem", { name: "すべてのタブを閉じる" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("slate.workspace.v1") ?? "{}").tabs,
      ),
    )
    .toEqual([]);
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toHaveCount(0);
});

test("coordinates editing ownership and handoff between same-origin tabs", async ({
  page,
  context,
}) => {
  const path = "tab-ownership.html";
  const otherPath = "tab-independent.html";
  for (const name of [path, otherPath]) {
    const response = await page.request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path: name,
        content: "<p>initial</p>",
      },
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toHaveAttribute("contenteditable", "true");
  let follower = await context.newPage();
  const independent = await context.newPage();
  try {
    await follower.goto("/");
    await follower
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await follower.getByRole("button", { name: "編集", exact: true }).click();
    const followerEditor = follower.getByRole("textbox", {
      name: "本文エディター",
    });
    await expect(followerEditor).toHaveAttribute("contenteditable", "false");
    await editor.fill("<p>owner typing</p>");
    await expect(followerEditor).toContainText("owner typing");
    await independent.goto("/");
    await independent
      .getByRole("treeitem", { name: otherPath, exact: true })
      .press("Enter");
    await independent
      .getByRole("button", { name: "編集", exact: true })
      .click();
    await expect(
      independent.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveAttribute("contenteditable", "true");
    await independent.close();

    await editor.fill("<p>dirty handoff</p>");
    await follower.getByRole("button", { name: "このタブで編集" }).click();
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await expect(followerEditor).toHaveAttribute("contenteditable", "true");
    await expect(followerEditor).toContainText("dirty handoff");
    const read = async () =>
      (await page.request.get(`/api/v1/files?path=${path}`)).json();
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>dirty handoff</p>");
    await followerEditor.fill("<p>new owner</p>");
    await expect(editor).toContainText("new owner");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>new owner</p>");
    await follower.close();
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(editor).toContainText("new owner");
    await editor.fill("<p>owner closed and resumed</p>");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>owner closed and resumed</p>");
    follower = await context.newPage();
    await follower.goto("/");
    await follower
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await follower.getByRole("button", { name: "編集", exact: true }).click();
    const offlineFollowerEditor = follower.getByRole("textbox", {
      name: "本文エディター",
    });
    await expect(offlineFollowerEditor).toHaveAttribute(
      "contenteditable",
      "false",
    );
    for (const tab of [page, follower]) {
      await expect
        .poll(() =>
          tab.evaluate(() => navigator.serviceWorker.controller !== null),
        )
        .toBe(true);
    }
    await context.setOffline(true);
    await editor.fill("<p>offline handoff survives</p>");
    await expect(offlineFollowerEditor).toContainText(
      "offline handoff survives",
    );
    await follower.getByRole("button", { name: "このタブで編集" }).click();
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await expect(offlineFollowerEditor).toHaveAttribute(
      "contenteditable",
      "true",
    );
    await expect(offlineFollowerEditor).toContainText(
      "offline handoff survives",
    );
    await context.setOffline(false);
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>offline handoff survives</p>");
    await offlineFollowerEditor.fill("<p>editing after reconnect</p>");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>editing after reconnect</p>");
    await expect(editor).toContainText("editing after reconnect");
    await context.setOffline(true);
    await offlineFollowerEditor.fill("<p>offline owner closed</p>");
    await page.getByRole("button", { name: "このタブで編集" }).click();
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(editor).toContainText("offline owner closed");
    await follower.close();
    await context.setOffline(false);
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>offline owner closed</p>");
    await editor.fill("<p>continued after closed owner</p>");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>continued after closed owner</p>");
  } finally {
    await context.setOffline(false);
    if (!follower.isClosed()) await follower.close();
    if (!independent.isClosed()) await independent.close();
  }
});

async function dragSeparator(
  page: Page,
  name: string,
  deltaX: number,
): Promise<void> {
  const separator = page.getByRole("separator", { name });
  const bounds = await separator.boundingBox();
  if (!bounds) throw new Error(`${name} is not visible`);
  const startX = bounds.x + bounds.width / 2;
  const y = bounds.y + Math.min(80, bounds.height / 2);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, y, { steps: 4 });
  await page.mouse.up();
}

test("persists tabs, pane widths, view mode, and recent file navigation", async ({
  page,
  context,
  browser,
}) => {
  await page.setViewportSize({ width: 1440, height: 400 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "note.md", exact: true }).click();
  await page.getByRole("treeitem", { name: "preview.md", exact: true }).click();
  await page.getByRole("tab", { name: "note.md" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "固定", exact: true }).click();
  await expect(
    page.getByRole("img", { name: "固定中", exact: true }),
  ).toBeVisible();
  await page
    .locator(".workspace-tabs")
    .screenshot({ path: "/tmp/slate-pinned-tabs.png" });
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["preview.md", "note.md"]);
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["note.md", "preview.md"]);
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["preview.md", "note.md"]);

  await page.getByRole("button", { name: "分割表示" }).click();
  await page.locator(".file-tree").hover();
  await page.mouse.wheel(0, 3000);
  await expect(
    page.getByRole("separator", { name: "ファイル一覧幅を変更" }),
  ).toBeInViewport({ ratio: 1 });
  await expect(
    page.getByRole("button", { name: "ごみ箱を開く", exact: true }),
  ).toBeInViewport();
  await dragSeparator(page, "ファイル一覧幅を変更", 48);
  await dragSeparator(page, "編集・プレビュー幅を変更", 72);
  await page.getByRole("button", { name: "右ペインを折りたたむ" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("slate.workspace-layout.v1") ?? "null",
          ).explorerWidth,
      ),
    )
    .toBeGreaterThan(280);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("slate.workspace-layout.v1") ?? "null",
          ).splitPercent,
      ),
    )
    .toBeGreaterThan(50);
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "null"),
  );
  expect(saved.explorerWidth).toBeGreaterThan(280);
  expect(saved.splitPercent).toBeGreaterThan(50);
  expect(saved).toMatchObject({
    markdownViewMode: "split",
    tocCollapsed: true,
  });

  const shared = await (await page.request.get("/api/v1/settings")).json();
  const settingsWrites: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().endsWith("/api/v1/settings")
    )
      settingsWrites.push(request.url());
  });
  await page.getByRole("button", { name: "設定", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "設定" });
  await expect(settings.getByLabel("添付先フォルダー")).toBeEnabled();
  await context.setOffline(true);
  await settings.getByRole("checkbox", { name: "長い行を折り返す" }).check();
  await settings.getByRole("checkbox", { name: "行番号を表示" }).uncheck();
  await settings.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
  await expect(page.locator(".cm-lineNumbers")).toHaveCount(0);
  await context.setOffline(false);
  expect(settingsWrites).toEqual([]);
  expect(await (await page.request.get("/api/v1/settings")).json()).toEqual(
    shared,
  );

  const separate = await browser.newContext({
    baseURL: new URL(page.url()).origin,
  });
  try {
    const other = await separate.newPage();
    await other.goto("/");
    await other.getByRole("button", { name: "設定", exact: true }).click();
    const otherSettings = other.getByRole("dialog", { name: "設定" });
    await expect(
      otherSettings.getByRole("checkbox", { name: "長い行を折り返す" }),
    ).not.toBeChecked();
    await expect(
      otherSettings.getByRole("checkbox", { name: "行番号を表示" }),
    ).toBeChecked();
    await expect(otherSettings.getByLabel("添付先フォルダー")).toHaveValue(
      shared.assetDirectory,
    );
  } finally {
    await separate.close();
  }

  await page.reload();
  await expect(page.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
  await expect(page.locator(".cm-lineNumbers")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "preview.md" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("button", { name: "分割表示" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    page.getByRole("button", { name: "右ペインを展開" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "note.md を閉じる" }),
  ).toBeDisabled();
  await page.getByRole("tab", { name: "note.md" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "固定を解除", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "note.md を閉じる" }),
  ).toBeEnabled();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "note.md を閉じる" }),
  ).toBeEnabled();

  await page.setViewportSize({ width: 390, height: 844 });
  const recent = page.getByRole("combobox", { name: "開いているファイル" });
  await expect(recent).toBeVisible();
  await expect(recent.locator("option")).toHaveText(["preview.md", "note.md"]);
  await expect(page.locator(".editor-toolbar strong")).toHaveText("preview.md");
  await recent.selectOption({ label: "note.md" });
  await expect(page.locator(".editor-toolbar strong")).toHaveText(/note\.md$/);
  await expect(recent.locator("option:checked")).toHaveText("note.md");
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  await modeGroup.getByRole("button", { name: "編集", exact: true }).click();
  await expect(
    modeGroup.getByRole("button", { name: "編集", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
