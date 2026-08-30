import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

test("uploads arbitrary attachments, previews an image, and opens an attached PDF", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("treeitem", { name: "attachment.md" }).press("Enter");
  const fixtureRoot = resolve(process.cwd(), "data/e2e-vault");

  await page.getByLabel("添付ファイルを選択").setInputFiles([
    {
      name: "uploaded image.png",
      mimeType: "image/png",
      buffer: await readFile(resolve(fixtureRoot, "image.png")),
    },
    {
      name: "uploaded manual.pdf",
      mimeType: "application/pdf",
      buffer: await readFile(resolve(fixtureRoot, "guide.pdf")),
    },
    {
      name: "draft.swp",
      mimeType: "application/octet-stream",
      buffer: Buffer.from("temporary editor bytes"),
    },
  ]);

  await expect(page.getByText("3件のファイルを添付しました。")).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "_assets" })).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "uploaded image.png" }),
  ).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "draft.swp_" }),
  ).toBeVisible();
  const editor = page.getByRole("textbox", { name: "ソースエディター" });
  await expect(editor).toContainText(
    "![uploaded image.png](_assets/uploaded%20image.png)",
  );
  await expect(editor).toContainText(
    "[uploaded manual.pdf](_assets/uploaded%20manual.pdf)",
  );
  await expect(editor).toContainText("[draft.swp](_assets/draft.swp_)");

  await editor.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array([0, 255, 42])], "dropped.bin", {
        type: "application/octet-stream",
      }),
    );
    element.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, dataTransfer: transfer }),
    );
    element.dispatchEvent(
      new DragEvent("drop", { bubbles: true, dataTransfer: transfer }),
    );
  });
  await expect(
    page.getByRole("treeitem", { name: "dropped.bin" }),
  ).toBeVisible();
  await expect(editor).toContainText("[dropped.bin](_assets/dropped.bin)");

  await editor.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["pasted"], "pasted.txt", { type: "text/plain" }),
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        clipboardData: transfer,
      }),
    );
  });
  await expect(
    page.getByRole("treeitem", { name: "pasted.txt" }),
  ).toBeVisible();
  await expect(editor).toContainText("[pasted.txt](_assets/pasted.txt)");

  await page.getByRole("button", { name: "プレビュー" }).click();
  const image = page.getByRole("img", { name: "uploaded image.png" });
  await expect(image).toHaveAttribute(
    "src",
    "/api/v1/content?path=_assets%2Fuploaded%20image.png",
  );
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => ({
        height: element.naturalHeight,
        width: element.naturalWidth,
      })),
    )
    .toEqual({ height: 360, width: 640 });

  await page.getByRole("link", { name: "uploaded manual.pdf" }).click();
  await expect(
    page.getByRole("region", { name: "PDFビューアー" }),
  ).toBeVisible();
  await expect(
    page.locator('object[title="_assets/uploaded manual.pdf PDF"]'),
  ).toHaveAttribute(
    "data",
    "/api/v1/content?path=_assets%2Fuploaded%20manual.pdf",
  );
});
