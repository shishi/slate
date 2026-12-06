import { expect, type Locator, type Page } from "@playwright/test";

// Slate shows this when the server finished an operation but refreshing the
// device copy outlasted the 500 ms it waits; the refresh continues afterwards.
export const refreshPending =
  "操作はサーバーで完了しています。最新の表示を取得中です。ほかの作業を続けられます。";

/** Waits until a confirmed operation's dialog closes, closing it when it stayed open only to report a pending refresh. */
export async function closeAfterServerCompletion(
  dialog: Locator,
): Promise<void> {
  const pending = dialog.getByText(refreshPending, { exact: true });
  await expect
    .poll(async () =>
      (await dialog.count()) === 0
        ? "closed"
        : (await pending.count()) > 0
          ? "refresh-pending"
          : "unsettled",
    )
    .toMatch(/^(closed|refresh-pending)$/);
  if (await dialog.count())
    await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/** Expects a Trash restore to show its entry, opening the file list when a pending refresh kept Trash open. */
export async function expectRestoredEntry(
  page: Page,
  entry: Locator,
): Promise<void> {
  await expect(
    entry.or(page.getByText(refreshPending, { exact: true })).first(),
  ).toBeVisible();
  if (!(await entry.isVisible()))
    await page
      .getByRole("button", { name: "ファイルを表示", exact: true })
      .click();
  await expect(entry).toBeVisible();
}

/** Matches the notice of a completed operation, or the notice of its pending refresh. */
export function completionNotice(page: Page, text: string): Locator {
  return page
    .getByText(text, { exact: true })
    .or(page.getByText(refreshPending, { exact: true }))
    .first();
}
