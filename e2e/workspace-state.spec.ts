import { expect, type Page, test } from "@playwright/test";

test("device theme persists offline and follows OS changes without replacing the editor", async ({
  page,
  browser,
  baseURL,
}) => {
  const path = "device-theme.html";
  expect(
    (
      await page.request.post("/api/v1/operations/create-file", {
        data: {
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "playwright",
          path,
          content:
            '<p>theme</p>\n<script>// note\nconst answer = true ? 42 : "slate";\n</script>',
        },
      })
    ).ok(),
  ).toBe(true);
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "ソースエディター" });
  const tag = editor
    .locator(".cm-line span")
    .filter({ hasText: /^p$/ })
    .first();
  const readable = async () => {
    const ratios = await editor.evaluate((element) => {
      const luminance = (color: string) => {
        const channels = color
          .match(/[\d.]+/g)
          ?.slice(0, 3)
          .map(Number);
        if (channels?.length !== 3)
          throw new Error(`unsupported_css_color:${color}`);
        const [r, g, b] = channels.map((channel) => {
          const value = channel / 255;
          return value <= 0.04045
            ? value / 12.92
            : ((value + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const background = element.closest(".cm-editor");
      if (!background) throw new Error("editor_background_missing");
      const base = luminance(getComputedStyle(background).backgroundColor);
      return [...element.querySelectorAll("span[class]")].map((token) => {
        const value = luminance(getComputedStyle(token).color);
        return (Math.max(base, value) + 0.05) / (Math.min(base, value) + 0.05);
      });
    });
    expect(ratios.length).toBeGreaterThan(0);
    for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
  };
  await readable();
  await editor.press("ControlOrMeta+End");
  await page.keyboard.insertText(" local");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await page
    .getByRole("combobox", { name: "テーマ", exact: true })
    .selectOption("light");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  await expect(tag).toHaveCSS("color", "rgb(134, 88, 0)");
  await readable();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(editor).toContainText(" local");
  await editor.press("ControlOrMeta+z");
  await expect(editor).not.toContainText(" local");
  const otherContext = await browser.newContext({ baseURL });
  try {
    const other = await otherContext.newPage();
    await other.goto("/");
    await expect(other.locator("html")).toHaveCSS("color-scheme", "dark");
  } finally {
    await otherContext.close();
  }
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
  await page.context().setOffline(true);
  await page.reload();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "テーマ", exact: true }),
  ).toHaveValue("light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page
    .getByRole("combobox", { name: "テーマ", exact: true })
    .selectOption("system");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(tag).toHaveCSS("color", "rgb(249, 226, 175)");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  await expect(tag).toHaveCSS("color", "rgb(134, 88, 0)");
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
  const editor = page.getByRole("textbox", { name: "ソースエディター" });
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
      name: "ソースエディター",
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
      independent.getByRole("textbox", { name: "ソースエディター" }),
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
      name: "ソースエディター",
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

test("persists tabs, pane widths, view mode, and mobile recency", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "note.md", exact: true }).click();
  await page.getByRole("treeitem", { name: "preview.md", exact: true }).click();
  await page.getByRole("button", { name: "note.md を固定" }).click();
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

  await page.getByRole("button", { name: "分割" }).click();
  await dragSeparator(page, "Explorer幅を変更", 48);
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

  await page.reload();
  await expect(page.getByRole("tab", { name: "preview.md" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("button", { name: "分割" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    page.getByRole("button", { name: "右ペインを展開" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "note.md の固定を解除" }),
  ).toHaveAttribute("aria-pressed", "true");

  await page.setViewportSize({ width: 390, height: 844 });
  const recent = page.getByRole("combobox", { name: "最近開いたファイル" });
  await expect(recent).toBeVisible();
  await expect(recent.locator("option")).toHaveText(["preview.md", "note.md"]);
  await recent.selectOption({ label: "note.md" });
  await expect(page.locator(".editor-toolbar strong")).toHaveText(/note\.md$/);
  await expect(recent.locator("option:checked")).toHaveText("note.md");
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  await modeGroup.getByRole("button", { name: "編集", exact: true }).click();
  await expect(
    modeGroup.getByRole("button", { name: "編集", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
