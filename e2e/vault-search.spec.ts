import { expect, test } from "@playwright/test";

test("full-text search agrees with the server and prioritizes offline edits", async ({
  page,
  request,
}) => {
  for (const [path, content] of [
    ["search-alpha.html", "<p>日本語 赤い 花</p>"],
    ["search-beta.html", "<p>日本語 赤い花</p>"],
  ]) {
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "playwright",
            path,
            content,
          },
        })
      ).ok(),
    ).toBe(true);
  }
  const query = '日本語 "赤い 花"';
  const response = await request.get("/api/v1/search", { params: { query } });
  expect(response.ok()).toBe(true);
  const server = await response.json();
  expect(server.results.map((result: { path: string }) => result.path)).toEqual(
    ["search-alpha.html"],
  );
  await page.goto("/");
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  const search = page.getByRole("dialog", { name: "全文検索", exact: true });
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill(query);
  await expect(
    search.getByRole("button", { name: /search-alpha.html/ }),
  ).toHaveCount(1);
  await expect(
    search.getByRole("button", { name: /search-beta.html/ }),
  ).toHaveCount(0);
  await expect(search.locator("mark")).toContainText("日本語");
  await search.getByRole("button", { name: /search-alpha.html/ }).click();
  await page.getByRole("button", { name: "編集", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
  await page.context().setOffline(true);
  const editor = page.getByRole("textbox", { name: "ソースエディター" });
  await editor.fill("<p>未同期だけの検索 👩‍💻</p>");
  await expect(page.getByText("ローカル保留", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill("未同期 👩‍💻");
  await expect(
    search.getByRole("button", { name: /search-alpha.html/ }),
  ).toHaveCount(1);
  await expect(
    search.getByText("この端末に保持したファイルを検索しています。", {
      exact: true,
    }),
  ).toBeVisible();
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill('"赤い 花"');
  await expect(
    search.getByRole("button", { name: /search-alpha.html/ }),
  ).toHaveCount(0);
  await expect(
    search.getByText("一致するファイルがありません", { exact: true }),
  ).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/operations/save", async (route) => {
    await held;
    await route.continue();
  });
  try {
    await page.context().setOffline(false);
    await search
      .getByRole("textbox", { name: "検索語", exact: true })
      .fill("未同期 👩‍💻");
    await expect(
      search.getByRole("button", { name: /search-alpha.html/ }),
    ).toHaveCount(1);
    await expect(
      search.getByText("未同期の内容", { exact: true }),
    ).toBeVisible();
    await search
      .getByRole("textbox", { name: "検索語", exact: true })
      .fill('"赤い 花"');
    await expect(
      search.getByText("一致するファイルがありません", { exact: true }),
    ).toBeVisible();
    expect(
      (
        await (
          await request.get("/api/v1/search", { params: { query } })
        ).json()
      ).results.map((result: { path: string }) => result.path),
    ).toEqual(["search-alpha.html"]);
  } finally {
    release();
  }
});
