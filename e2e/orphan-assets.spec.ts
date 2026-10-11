import { expect, test } from "@playwright/test";

test("reviews a full-size orphan image before moving it to Trash", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const orphanTab = page.getByRole("tab", { name: /^未参照ファイル \d+$/ });
  await expect(orphanTab).toBeVisible({ timeout: 10_000 });
  await orphanTab.click();
  const pane = page.getByRole("region", { name: "未参照ファイル" });
  const orphan = pane.getByRole("listitem").filter({
    has: page.getByRole("button", {
      name: "_assets/orphan.png を開く",
      exact: true,
    }),
  });
  await expect(orphan.getByText(/現在の参照なし/)).toBeVisible();
  await pane.getByRole("button", { name: "_assets/orphan.png を開く" }).click();

  const image = page.getByRole("img", { name: "_assets/orphan.png" });
  await expect(image).toBeVisible();
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => ({
        height: element.naturalHeight,
        width: element.naturalWidth,
      })),
    )
    .toEqual({ height: 360, width: 640 });

  await pane
    .getByRole("button", { name: "_assets/orphan.png をごみ箱へ移動" })
    .click();
  await expect(
    page.getByRole("dialog").getByText("_assets/orphan.png", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "ごみ箱へ移動する" }).click();

  await expect(orphan).toHaveCount(0);
  await expect(page.getByRole("treeitem", { name: "orphan.png" })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "ごみ箱を開く", exact: true }).click();
  const trash = page.getByRole("region", { name: "ごみ箱", exact: true });
  await trash
    .getByRole("option")
    .filter({ hasText: "_assets/orphan.png" })
    .click();
  const preview = page.getByRole("dialog", { name: "ごみ箱の内容" });
  const trashedImage = preview.getByRole("img", { name: "_assets/orphan.png" });
  await expect(trashedImage).toBeVisible();
  await expect
    .poll(() =>
      trashedImage.evaluate(
        (element: HTMLImageElement) => element.naturalWidth,
      ),
    )
    .toBe(640);
  await preview.screenshot({ path: "/tmp/slate-trash-image.png" });
});
