import { expect, test } from "@playwright/test";

test("renders KaTeX and an isolated Mermaid diagram without external requests", async ({
  context,
  page,
}) => {
  await page.goto("/");
  const externalRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== new URL(page.url()).origin)
      externalRequests.push(url.href);
  });

  await page.getByRole("treeitem", { name: "math-mermaid.md" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  await expect(page.locator(".katex")).toHaveCount(2);
  await expect(
    page.getByRole("img", { name: "Mermaidダイアグラム" }),
  ).toBeVisible();
  await expect(page.locator(".mermaid-svg-host svg")).toBeVisible();
  expect(externalRequests).toEqual([]);

  await expect
    .poll(
      () => page.evaluate(() => navigator.serviceWorker?.controller !== null),
      { timeout: 10_000 },
    )
    .toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator(".katex")).toHaveCount(2);
  await expect(page.locator(".mermaid-svg-host svg")).toBeVisible();
  await context.setOffline(false);
});

test("rejects Mermaid image nodes before they can issue a request", async ({
  page,
}) => {
  await page.goto("/");
  const appOrigin = new URL(page.url()).origin;
  const externalRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== appOrigin) {
      externalRequests.push(url.href);
    }
  });

  await page
    .getByRole("treeitem", { name: "unsafe-mermaid.md" })
    .press("Enter");
  await page.getByRole("button", { name: "プレビュー", exact: true }).click();

  await expect(page.getByRole("alert")).toContainText("外部リソース");
  expect(externalRequests).toEqual([]);
});
