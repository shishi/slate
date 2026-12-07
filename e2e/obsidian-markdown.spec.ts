import { expect, test } from "@playwright/test";
import { pdfFixture } from "./pdf-fixture";

test("embeds a note section, PDF and media in Markdown and keeps them offline", async ({
  page,
  request,
  context,
  baseURL,
}) => {
  const uploaded = await request.post("/api/v1/operations/upload", {
    params: {
      path: "embedded.pdf",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "markdown-embeds",
    },
    headers: { "Content-Type": "application/octet-stream" },
    data: pdfFixture(["Embedded PDF content"]),
  });
  expect(uploaded.ok()).toBe(true);
  const created = await request.post("/api/v1/operations/create-file", {
    headers: { Origin: new URL(baseURL ?? "/", page.url()).origin },
    data: {
      path: "embedded.md",
      content:
        "![[wiki-target#Destination heading|Note excerpt]]\n\n![[embedded.pdf]]\n\n![[recording.mp3]]\n\n![[clip.mp4]]",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "markdown-embeds",
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "embedded.md", exact: true })
    .press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  const preview = page.locator(".document-preview-pane");
  await expect(
    preview.getByRole("heading", { name: "Destination heading", exact: true }),
  ).toBeVisible();
  await expect(preview.locator(".textLayer")).toContainText(
    "Embedded PDF content",
  );
  await expect(preview.locator("audio")).toHaveAttribute("controls", "");
  await expect(preview.locator("video")).toHaveAttribute("controls", "");
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        return Boolean(
          registration.active && navigator.serviceWorker.controller,
        );
      }),
    )
    .toBe(true);
  await context.setOffline(true);
  try {
    await page.reload();
    await expect(
      preview.getByRole("heading", {
        name: "Destination heading",
        exact: true,
      }),
    ).toBeVisible();
    await expect(preview.locator(".textLayer")).toContainText(
      "Embedded PDF content",
    );
    await expect(preview.locator("audio")).toHaveAttribute(
      "src",
      "/api/v1/content?path=recording.mp3",
    );
  } finally {
    await context.setOffline(false);
  }
});

test("renders Obsidian Markdown and follows a wiki heading link", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "obsidian.md" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();

  const preview = page.getByRole("region", {
    name: "Markdown プレビュー",
  });
  await expect(preview.locator("mark")).toHaveText("Highlighted text");
  await expect(preview.locator(".obsidian-tag")).toHaveText("#project/slate");
  await expect(preview.locator(".obsidian-callout-warning")).toContainText(
    "Callout body",
  );
  await expect(preview.getByText("hidden comment")).toHaveCount(0);
  await expect(page.getByAltText("Embedded image")).toHaveAttribute(
    "src",
    /path=image\.png$/,
  );
  await expect(preview.getByText("Footnote body")).toBeVisible();

  await page.getByRole("link", { name: "Open destination" }).click();

  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    "wiki-target.md",
  );
  await expect(
    page.getByRole("button", { name: "プレビュー", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("heading", { name: "Destination heading" }),
  ).toBeInViewport();
});

test("toggles a task checkbox in the preview and persists the Markdown marker", async ({
  page,
  request,
  baseURL,
}) => {
  const created = await request.post("/api/v1/operations/create-file", {
    headers: { Origin: new URL(baseURL ?? "/", page.url()).origin },
    data: {
      path: "tasks.md",
      content: "# Tasks\n\n- [ ] Write the draft\n- [x] Book the room\n",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "markdown-tasks",
    },
  });
  expect(created.ok()).toBe(true);
  const savedSource = async () =>
    (
      await request.get("/api/v1/content", { params: { path: "tasks.md" } })
    ).text();
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "tasks.md", exact: true })
    .press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  const preview = page.getByRole("region", { name: "Markdown プレビュー" });
  const draft = preview.getByRole("checkbox", { name: "Write the draft" });
  const room = preview.getByRole("checkbox", { name: "Book the room" });
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");

  await draft.click();
  await expect(draft).toBeChecked();
  await expect
    .poll(savedSource)
    .toContain("# Tasks\n\n- [x] Write the draft\n- [x] Book the room\n");

  await page.reload();
  await expect(draft).toBeChecked();
  await expect(room).toBeEnabled();
  await room.press("Space");
  await expect(room).not.toBeChecked();
  await expect(room).toBeFocused();
  await expect
    .poll(savedSource)
    .toContain("# Tasks\n\n- [x] Write the draft\n- [ ] Book the room\n");
});

test("resizes an embedded image by dragging and persists the Markdown width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "obsidian.md" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();

  const image = page.getByRole("img", { name: "Embedded image" });
  const handle = page.getByRole("separator", { name: "画像幅を変更" });
  await expect(image).toBeVisible();
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");
  await handle.scrollIntoViewIfNeeded();
  const imageBounds = await image.boundingBox();
  const handleBounds = await handle.boundingBox();
  if (!imageBounds || !handleBounds) {
    throw new Error("Image resize bounds are unavailable");
  }
  const expectedWidth = Math.round(imageBounds.width + 80);
  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2,
    handleBounds.y + handleBounds.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2 + 80,
    handleBounds.y + handleBounds.height / 2,
  );
  await page.mouse.up();

  await expect(image).toHaveAttribute(
    "style",
    new RegExp(`width: ${expectedWidth}px`),
  );
  const previewWidth = await page
    .getByRole("region", { name: "Markdown プレビュー" })
    .evaluate((element) => element.clientWidth);
  const resizedBounds = await image.boundingBox();
  expect(resizedBounds?.width).toBeLessThanOrEqual(previewWidth);
  await page.getByRole("button", { name: "編集" }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toContainText(
    `![Embedded image|${expectedWidth}](image.png)`,
  );
  await editor.press("Control+z");
  await expect(editor).toContainText("![[image.png|Embedded image]]");
  await editor.press("Control+Shift+z");
  await expect(editor).toContainText(
    `![Embedded image|${expectedWidth}](image.png)`,
  );
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");

  await page.reload();
  await expect(editor).toContainText(
    `![Embedded image|${expectedWidth}](image.png)`,
  );
});
