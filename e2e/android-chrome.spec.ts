import { execFileSync } from "node:child_process";
import {
  type AndroidDevice,
  type BrowserContext,
  test as base,
  expect,
  type Locator,
} from "@playwright/test";
import { exerciseTouchTabClose, touchTabCloseCases } from "./touch-tab-close";

const adbPort = Number(process.env.ANDROID_ADB_SERVER_PORT ?? "5037");
const adb = (...args: string[]) =>
  execFileSync("adb", ["-P", String(adbPort), ...args], { encoding: "utf8" });

const test = base.extend<
  object,
  { androidDevice: AndroidDevice; androidContext: BrowserContext }
>({
  androidDevice: [
    async ({ playwright }, use) => {
      const serial =
        process.env.SLATE_ANDROID_SERIAL ?? adb("get-serialno").trim();
      const installed = adb(
        "-s",
        serial,
        "shell",
        "pm",
        "list",
        "packages",
        "com.microsoft.playwright.androiddriver",
      )
        .trim()
        .split(/\r?\n/);
      const omitDriverInstall = [
        "com.microsoft.playwright.androiddriver",
        "com.microsoft.playwright.androiddriver.test",
      ].every((name) => installed.includes(`package:${name}`));
      const devices = await playwright._android.devices({
        port: adbPort,
        omitDriverInstall,
      });
      const device = devices.find((item) => item.serial() === serial);
      if (!device) {
        await Promise.all(devices.map((item) => item.close()));
        throw new Error(
          "Connect one Android test device or select SLATE_ANDROID_SERIAL",
        );
      }
      try {
        await Promise.all(
          devices.filter((item) => item !== device).map((item) => item.close()),
        );
        await use(device);
      } finally {
        await device.close();
      }
    },
    { scope: "worker", timeout: 90_000 },
  ],
  androidContext: [
    async ({ androidDevice }, use, workerInfo) => {
      const baseURL = workerInfo.project.use.baseURL;
      if (!baseURL) throw new Error("Android tests require use.baseURL");
      const origin = new URL(baseURL);
      const port = origin.port || (origin.protocol === "https:" ? "443" : "80");
      const serial = androidDevice.serial();
      const debugApp = (
        await androidDevice.shell("settings get global debug_app")
      )
        .toString()
        .trim();
      const waitForDebugger = (
        await androidDevice.shell("settings get global wait_for_debugger")
      )
        .toString()
        .trim();
      adb("-s", serial, "reverse", `tcp:${port}`, `tcp:${port}`);
      try {
        await androidDevice.shell(
          "am set-debug-app --persistent com.android.chrome",
        );
        const context = await androidDevice.launchBrowser({
          baseURL,
          hasTouch: true,
          locale: workerInfo.project.use.locale,
        });
        try {
          await use(context);
        } finally {
          await context.close();
        }
      } finally {
        const restore = [
          ["debug_app", debugApp],
          ["wait_for_debugger", waitForDebugger],
        ].map(([key, value]) => [
          "-s",
          serial,
          "shell",
          "settings",
          value === "null" ? "delete" : "put",
          "global",
          key,
          ...(value === "null" ? [] : [value]),
        ]);
        restore.push(["-s", serial, "reverse", "--remove", `tcp:${port}`]);
        await Promise.all(
          restore.map(async (args) => {
            adb(...args);
          }),
        );
      }
    },
    { scope: "worker", timeout: 90_000 },
  ],
  context: async ({ androidContext }, use) => {
    await use(androidContext);
  },
  page: async ({ context }, use) => {
    const page = await context.newPage();
    try {
      await page.goto("/");
      expect(await page.evaluate(() => navigator.userAgent)).toMatch(
        /Android.*Chrome/,
      );
      await use(page);
    } finally {
      await page.close();
    }
  },
});

test.describe.configure({ timeout: 180_000 });

for (const scenario of touchTabCloseCases) {
  test(`@android-native touch tab results with Android OS input: ${scenario.name}, pinned=${scenario.pinned}`, async ({
    page,
    androidDevice,
  }) => {
    let nativeBounds:
      | { x: number; y: number; width: number; height: number }
      | undefined;
    let nativeGeometryKey: string | undefined;
    const tap = async (locator: Locator): Promise<number> => {
      await locator.scrollIntoViewIfNeeded();
      let viewport = await page.evaluate(() => {
        if (!visualViewport) throw new Error("Missing visual viewport");
        return {
          width: visualViewport.width,
          height: visualViewport.height,
          offsetLeft: visualViewport.offsetLeft,
          offsetTop: visualViewport.offsetTop,
        };
      });
      if (!nativeBounds || nativeGeometryKey !== JSON.stringify(viewport)) {
        const selector = {
          clazz: "android.webkit.WebView",
          pkg: "com.android.chrome",
        };
        await androidDevice.wait(selector, { timeout: 12_000 });
        nativeBounds = (await androidDevice.info(selector)).bounds;
        viewport = await page.evaluate(() => {
          if (!visualViewport) throw new Error("Missing visual viewport");
          return {
            width: visualViewport.width,
            height: visualViewport.height,
            offsetLeft: visualViewport.offsetLeft,
            offsetTop: visualViewport.offsetTop,
          };
        });
        nativeGeometryKey = JSON.stringify(viewport);
      }
      const { x: left, y: top, width, height } = nativeBounds;
      const right = left + width;
      const bottom = top + height;
      const box = await locator.boundingBox();
      if (!box || right <= left || bottom <= top || viewport.width <= 0)
        throw new Error("Target or Chrome viewport has invalid bounds");
      const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const scale = (right - left) / viewport.width;
      const point = {
        x: Math.round(left + (center.x - viewport.offsetLeft) * scale),
        y: Math.round(top + (center.y - viewport.offsetTop) * scale),
      };
      if (
        center.x < viewport.offsetLeft ||
        center.x >= viewport.offsetLeft + viewport.width ||
        center.y < viewport.offsetTop ||
        center.y >= viewport.offsetTop + viewport.height ||
        point.x < left ||
        point.x >= right ||
        point.y < top ||
        point.y >= bottom
      )
        throw new Error("Target center is outside the visible Chrome WebView");
      if (
        !(await locator.evaluate((element, center) => {
          const hit = document.elementFromPoint(center.x, center.y);
          return hit !== null && (hit === element || element.contains(hit));
        }, center))
      )
        throw new Error("Target center is covered by another element");
      const tapId = crypto.randomUUID();
      await locator.evaluate((element, tapId) => {
        Reflect.set(window, tapId, null);
        document.addEventListener(
          "pointerdown",
          (event) => {
            Reflect.set(window, tapId, {
              trusted: event.isTrusted,
              targetMatches:
                event.target instanceof Node &&
                (event.target === element || element.contains(event.target)),
            });
          },
          { capture: true, once: true },
        );
      }, tapId);
      const started = performance.now();
      try {
        await androidDevice.input.tap(point);
        await expect
          .poll(
            () => page.evaluate((tapId) => Reflect.get(window, tapId), tapId),
            {
              timeout: 1000,
              message:
                "OS tap must deliver a trusted pointerdown to the target",
            },
          )
          .toEqual({ trusted: true, targetMatches: true });
        return started;
      } finally {
        await page.evaluate(
          (tapId) => Reflect.deleteProperty(window, tapId),
          tapId,
        );
      }
    };
    await exerciseTouchTabClose(
      page,
      scenario,
      async (text) => {
        await androidDevice.shell("input keyevent KEYCODE_MOVE_END");
        // Playwright's input.type dispatches character keys concurrently.
        for (const character of text) await androidDevice.input.type(character);
        if (
          (await androidDevice.shell("dumpsys input_method")).includes(
            "mInputShown=true",
          )
        )
          await androidDevice.input.press("Back");
      },
      tap,
    );
  });
}
