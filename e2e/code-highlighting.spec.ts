import { expect, test } from "@playwright/test";

test("highlights code consistently after editing and loads unused languages offline", async ({
  page,
  context,
  request,
}) => {
  const path = `code-colors-${crypto.randomUUID()}.md`;
  const content = '```ruby\nclass Hello\n  TEXT = "日本語 🐱"\nend\n```';
  const created = await request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content,
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "code-highlighting",
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "分割表示", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  const preview = page.locator(".safe-preview pre code");
  const editorKeyword = editor
    .locator(".slate-code-token")
    .filter({ hasText: /^class$/ });
  const previewKeyword = preview
    .locator(".slate-code-token")
    .filter({ hasText: /^class$/ });
  await expect(editorKeyword).toBeVisible();
  await expect(previewKeyword).toBeVisible();
  expect(
    await editorKeyword.evaluate((node) => getComputedStyle(node).color),
  ).toBe(await previewKeyword.evaluate((node) => getComputedStyle(node).color));
  await expect(preview).toHaveText('class Hello\n  TEXT = "日本語 🐱"\nend\n');
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
  await context.setOffline(true);
  // Nushell has not been rendered online in this browser context.
  await editor.fill('```nu\nlet greeting = "日本語 🐱"\nprint $greeting\n```');
  await expect(
    editor.locator(".slate-code-token").filter({ hasText: /^let$/ }),
  ).toBeVisible();
  await expect(
    preview.locator(".slate-code-token").filter({ hasText: /^let$/ }),
  ).toBeVisible();
  await expect(page.locator(".save-state-current")).toHaveText(
    "この端末に保存済み・未同期",
  );
  await page.reload();
  await expect(
    preview.locator(".slate-code-token").filter({ hasText: /^let$/ }),
  ).toBeVisible();
  await expect(preview).toContainText('let greeting = "日本語 🐱"');
  await expect(
    editor.locator(".slate-code-token").filter({ hasText: /^let$/ }),
  ).toBeVisible();
  await page.screenshot({
    path: "/tmp/slate-code-highlighting.png",
    fullPage: true,
  });
  await context.setOffline(false);
});
