import { expect, test } from "@playwright/test";

test("pastes page titles and OGP cards with real clipboard shortcuts and retains them after reload", async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const path = `link-paste-${crypto.randomUUID()}.md`;
  const created = await request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "link-paste",
    },
  });
  expect(created.ok()).toBe(true);
  await page.route("**/api/v1/link-metadata", (route) =>
    route.fulfill({
      json: {
        title: "ページのタイトル",
        cardTitle: "カードのタイトル",
        description: "Open Graph の説明文です。",
        image: "https://example.com/cover.svg",
        siteName: "Example",
      },
    }),
  );
  await page.route("https://example.com/cover.svg", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#4466aa"/><text x="40" y="100" fill="white" font-size="30">Link preview</text></svg>',
    }),
  );
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await page.evaluate(() =>
    navigator.clipboard.writeText("https://example.com/article?q=a%20b"),
  );
  await editor.press("Control+End");
  await editor.press("Enter");
  await editor.press("Enter");
  await editor.press("Control+Shift+v");
  await expect(editor).toContainText(
    "[ページのタイトル](https://example.com/article?q=a%20b)",
  );
  await editor.press("Control+End");
  await editor.press("Enter");
  await editor.press("Enter");
  await editor.press("Control+Alt+v");
  await expect(editor).toContainText('class="slate-link-card"');
  await editor.press("Control+s");
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get("/api/v1/files", { params: { path } })
          ).json()
        ).content,
    )
    .toContain('class="slate-link-card"');
  await page.reload();
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  const card = page.locator("a.slate-link-card");
  await expect(card).toContainText("カードのタイトル");
  await expect(card).toContainText("Open Graph の説明文です。");
  await expect(card).toHaveAttribute(
    "href",
    "https://example.com/article?q=a%20b",
  );
  await expect
    .poll(() =>
      card
        .locator("img")
        .evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBe(320);
  await page.screenshot({ path: "/tmp/slate-link-card.png" });
});
