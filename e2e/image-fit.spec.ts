import { expect, test } from "@playwright/test";

test("fits every rotated image inside the viewport and preserves actual size, zoom and pan", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 450 });
  const path = "fit-rotation.svg";
  const uploaded = await request.post("/api/v1/operations/upload", {
    params: {
      path,
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "image-fit",
    },
    headers: { "Content-Type": "application/octet-stream" },
    data: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="orange"/></svg>',
  });
  expect(uploaded.status()).toBe(200);
  await page.goto("/");
  await page
    .getByRole("button", { name: "クイックオープン", exact: true })
    .click();
  const picker = page.getByRole("dialog", { name: "クイックオープン" });
  await picker.getByRole("combobox").fill(path);
  await picker.getByRole("option").first().click();
  const stage = page.getByRole("figure", { name: "画像表示領域" });
  const image = page.getByRole("img", { name: path, exact: true });
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => element.naturalWidth),
    )
    .toBe(640);
  const fitsStage = async () => {
    await expect
      .poll(() =>
        stage.evaluate((element) => {
          const area = element.getBoundingClientRect();
          const image = element.querySelector("img")?.getBoundingClientRect();
          if (!image) return false;
          return (
            image.width > 0 &&
            image.height > 0 &&
            image.left >= area.left &&
            image.top >= area.top &&
            image.right <= area.right + 1 &&
            image.bottom <= area.bottom + 1
          );
        }),
      )
      .toBe(true);
  };
  await fitsStage();
  for (let turn = 0; turn < 3; turn += 1) {
    await page.getByRole("button", { name: "右回転", exact: true }).click();
    await fitsStage();
  }
  await page.getByRole("button", { name: "左回転", exact: true }).click();
  await fitsStage();
  await page.setViewportSize({ width: 900, height: 450 });
  await fitsStage();
  await page.getByRole("button", { name: "右回転", exact: true }).click();
  await page.getByRole("button", { name: "実寸", exact: true }).click();
  await expect
    .poll(() =>
      image.evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBe(640);
  await page.getByRole("button", { name: "拡大", exact: true }).click();
  await expect
    .poll(() =>
      image.evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBe(800);
  await stage.evaluate((element) => {
    element.scrollTop = 0;
  });
  const box = await stage.boundingBox();
  if (!box) throw new Error("image stage has no layout box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 60);
  await page.mouse.up();
  await expect
    .poll(() => stage.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "縮小", exact: true }).click();
  await expect
    .poll(() =>
      image.evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBe(640);
  await page
    .getByRole("button", { name: "画面に合わせる", exact: true })
    .click();
  await fitsStage();
  await page.getByRole("button", { name: "全画面", exact: true }).click();
  await expect
    .poll(() =>
      stage.evaluate((element) => document.fullscreenElement === element),
    )
    .toBe(true);
  await fitsStage();
  await page.evaluate(() => document.exitFullscreen());
  await fitsStage();
});
