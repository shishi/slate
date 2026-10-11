import { expect, test } from "@playwright/test";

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
  await editor.focus();
  await editor.press("Escape");
  await editor.press("Tab");
  await expect(editor).not.toBeFocused();
});
