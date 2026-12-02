import type { Page } from "@playwright/test";

// Chromium's touch input protocol produces the pointer and touch events of a
// held finger without a contextmenu event, which is how iOS Safari behaves.
export async function touchAndHold(
  page: Page,
  point: { x: number; y: number },
  whileHeld: () => Promise<void>,
): Promise<void> {
  const input = await page.context().newCDPSession(page);
  let touching = false;
  try {
    await input.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [point],
    });
    touching = true;
    await whileHeld();
    await input.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    touching = false;
  } finally {
    if (touching)
      await input.send("Input.dispatchTouchEvent", {
        type: "touchCancel",
        touchPoints: [],
      });
    await input.detach();
  }
}
