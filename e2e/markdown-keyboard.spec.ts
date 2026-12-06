import { devices, expect, test } from "@playwright/test";

test("edits Markdown with indentation, list continuation, undo and keyboard focus escape", async ({
  page,
  request,
}) => {
  const path = `keyboard-editing-${crypto.randomUUID()}.md`;
  const created = await request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "note",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "markdown-keyboard",
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await editor.press("Control+End");
  await editor.press("Tab");
  await expect(editor).toBeFocused();
  await editor.press("Enter");
  await page.keyboard.insertText("next");
  const bodyLines = editor
    .locator(".cm-line")
    .filter({ hasText: /^\s*(note|next)$/ });
  await expect(bodyLines).toHaveText([/^ {2}note$/, /^ {2}next$/]);
  await editor.press("Shift+Home");
  await editor.press("Shift+ArrowUp");
  await editor.press("Shift+Tab");
  await expect(bodyLines).toHaveText([/^note$/, /^next$/]);
  await editor.press("Control+z");
  await expect(bodyLines).toHaveText([/^ {2}note$/, /^ {2}next$/]);
  await editor.press("Control+y");
  await expect(bodyLines).toHaveText([/^note$/, /^next$/]);

  await editor.press("Control+a");
  await page.keyboard.insertText("- [x] done");
  await editor.press("Enter");
  await page.keyboard.insertText("todo");
  await editor.press("Enter");
  await editor.press("Enter");
  await expect
    .poll(async () => {
      const response = await request.get("/api/v1/files", { params: { path } });
      return (await response.json()).content;
    })
    .toContain("- [x] done\n- [ ] todo\n");
  await page.reload();
  await expect(editor).toContainText("- [ ] todo");
  await expect(editor).toBeEditable();
  await editor.focus();
  await editor.press("Escape");
  await editor.press("Tab");
  await expect(editor).not.toBeFocused();
});

test.describe("Android EditContext keyboard", () => {
  const { userAgent, viewport, deviceScaleFactor, isMobile, hasTouch } =
    devices["Pixel 7"];
  test.use({ userAgent, viewport, deviceScaleFactor, isMobile, hasTouch });

  test("preserves two Enter presses delivered before the next animation frame", async ({
    page,
    request,
  }) => {
    const path = `rapid-enter-${crypto.randomUUID()}.md`;
    const created = await request.post("/api/v1/operations/create-file", {
      data: {
        path,
        content: "rapid",
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "markdown-keyboard",
      },
    });
    expect(created.ok()).toBe(true);
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "編集", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).toBeEditable();
    expect(
      await editor.evaluate(
        (element) =>
          !!(element as HTMLElement & { editContext?: unknown }).editContext,
      ),
    ).toBe(true);
    await editor.press("Control+End");
    await page.clock.install();
    // The page clock keeps running until pauseAt reaches it, and pauseAt cannot
    // go back, so aim beyond anything this 30 s test can reach.
    await page.clock.pauseAt(Date.now() + 30_000);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.clock.runFor(100);
    await expect(editor.locator(".cm-line").last()).toHaveText("");
    const lines = await editor.locator(".cm-line").allTextContents();
    expect(lines.slice(-3)).toEqual(["rapid", "", ""]);
    await page.clock.resume();
    await expect
      .poll(async () => {
        const response = await request.get("/api/v1/files", {
          params: { path },
        });
        return (await response.json()).content;
      })
      .toMatch(/rapid\n\n$/);
  });

  test("keeps list continuation, table rows, completion and Undo on Enter", async ({
    page,
    request,
  }) => {
    const path = `android-enter-keymaps-${crypto.randomUUID()}.md`;
    const created = await request.post("/api/v1/operations/create-file", {
      data: {
        path,
        content: "- item",
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "markdown-keyboard",
      },
    });
    expect(created.ok()).toBe(true);
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "編集", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await editor.press("Control+End");
    await editor.press("Enter");
    expect(
      (await editor.locator(".cm-line").allTextContents()).slice(-2),
    ).toEqual(["- item", "- "]);
    await editor.press("Control+z");
    await expect(editor.locator(".cm-line").last()).toHaveText("- item");
    await editor.press("Control+y");
    await expect(editor.locator(".cm-line").last()).toHaveText("- ");

    await editor.press("Control+a");
    await page.keyboard.insertText("| a | b |\n| --- | --- |\n| one | two |");
    await editor.press("Control+End");
    const table = await editor.locator(".cm-line").allTextContents();
    await editor.press("Enter");
    await expect(editor.locator(".cm-line")).toHaveCount(table.length + 1);
    await expect(editor.locator(".cm-line").last()).toHaveText(
      /^\|\s*\|\s*\|$/,
    );
    await editor.press("Control+z");
    const withoutUpdatedAt = (lines: string[]) =>
      lines.map((line) => line.replace(/^updated_at: .+$/, "updated_at:"));
    expect(
      withoutUpdatedAt(await editor.locator(".cm-line").allTextContents()),
    ).toEqual(withoutUpdatedAt(table));

    await editor.press("Control+a");
    await page.keyboard.insertText("#completion\n\n");
    await editor.pressSequentially("#comp");
    await expect(
      page.getByRole("option", { name: "completion", exact: true }),
    ).toBeVisible();
    await page.clock.install();
    await page.clock.runFor(100);
    await editor.press("ArrowDown");
    await expect(
      page.getByRole("option", { name: "completion", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await editor.press("Enter");
    await expect(editor.locator(".cm-line").last()).toHaveText("#completion");
    await expect(page.getByRole("listbox")).not.toBeVisible();

    await editor.press("Escape");
    await editor.press("Tab");
    await expect(editor).not.toBeFocused();
    await editor.focus();
    await editor.press("Escape");
    await editor.press("Enter");
    await editor.press("Tab");
    await expect(editor).toBeFocused();
    expect(await editor.locator(".cm-line").last().textContent()).toBe("  ");
    await editor.press("Control+m");
    await editor.press("Enter");
    await editor.press("Tab");
    await expect(editor).not.toBeFocused();
  });
});
