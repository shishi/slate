import { execFileSync } from "node:child_process";
import { _android, errors, expect, test } from "@playwright/test";

test("@android-native edits in Chrome and retains an offline edit through reload and reconnect", async () => {
  const devices = await _android.devices();
  const device = process.env.SLATE_ANDROID_SERIAL
    ? devices.find((item) => item.serial() === process.env.SLATE_ANDROID_SERIAL)
    : devices.length === 1
      ? devices[0]
      : undefined;
  if (!device) {
    await Promise.all(devices.map((item) => item.close()));
    throw new Error(
      "Connect one Android test device or select SLATE_ANDROID_SERIAL",
    );
  }
  const serial = device.serial();
  for (const other of devices) if (other !== device) await other.close();
  execFileSync("adb", ["-s", serial, "reverse", "tcp:8787", "tcp:8787"]);
  const debugApp = (await device.shell("settings get global debug_app"))
    .toString()
    .trim();
  const waitForDebugger = (
    await device.shell("settings get global wait_for_debugger")
  )
    .toString()
    .trim();
  try {
    await device.shell("am set-debug-app --persistent com.android.chrome");
    const context = await device.launchBrowser({
      baseURL: "http://127.0.0.1:8787",
      hasTouch: true,
    });
    try {
      const page = await context.newPage();
      await page.goto("/");
      try {
        await device.tap({ text: "No thanks" }, { timeout: 5000 });
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
      }
      expect(await page.evaluate(() => navigator.userAgent)).toMatch(
        /Android.*Chrome/,
      );
      const explorer = page.getByRole("button", {
        name: "ファイル一覧を開く",
        exact: true,
      });
      if (await explorer.isVisible()) await explorer.click();
      await page
        .getByRole("treeitem", { name: "note.md", exact: true })
        .click();
      const editor = page.getByRole("textbox", { name: "本文エディター" });
      if (!(await editor.isVisible()))
        await page.getByRole("button", { name: "編集", exact: true }).click();
      await editor.fill("# Android Chrome\n\nonline edit");
      await expect
        .poll(
          async () =>
            (
              await (
                await context.request.get("/api/v1/files?path=note.md")
              ).json()
            ).content,
        )
        .toContain("online edit");
      await expect
        .poll(() =>
          page.evaluate(() => Boolean(navigator.serviceWorker?.controller)),
        )
        .toBe(true);
      await context.setOffline(true);
      await editor.fill("# Android Chrome\n\noffline edit survives reload");
      await expect(
        page.getByText("ローカル保留", { exact: true }),
      ).toBeVisible();
      await page.reload();
      await expect(
        page
          .locator(".app-header")
          .getByRole("button", { name: "新しいノートを作成", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("textbox", { name: "本文エディター" }),
      ).toContainText("offline edit survives reload");
      await context.setOffline(false);
      await expect
        .poll(
          async () =>
            (
              await (
                await context.request.get("/api/v1/files?path=note.md")
              ).json()
            ).content,
        )
        .toContain("offline edit survives reload");
      await expect(page.getByText("同期済み", { exact: true })).toBeVisible();
    } finally {
      await context.close();
    }
  } finally {
    execFileSync("adb", [
      "-s",
      serial,
      "shell",
      "settings",
      debugApp === "null" ? "delete" : "put",
      "global",
      "debug_app",
      ...(debugApp === "null" ? [] : [debugApp]),
    ]);
    execFileSync("adb", [
      "-s",
      serial,
      "shell",
      "settings",
      waitForDebugger === "null" ? "delete" : "put",
      "global",
      "wait_for_debugger",
      ...(waitForDebugger === "null" ? [] : [waitForDebugger]),
    ]);
    execFileSync("adb", ["-s", serial, "reverse", "--remove", "tcp:8787"]);
    await device.close();
  }
});
