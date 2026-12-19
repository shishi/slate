import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { createOutageMarkerPath } from "./e2e/outage-marker";

const root = process.cwd();
const vaultRoot = resolve(root, "data/e2e-vault");
const stateRoot = resolve(root, "data/e2e-state");
const webRoot = resolve(root, "apps/web/dist");
const outageMarker =
  process.env.SLATE_E2E_OUTAGE_MARKER ?? createOutageMarkerPath();
process.env.SLATE_E2E_OUTAGE_MARKER = outageMarker;
const chromiumExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const edgeExecutable = process.env.PLAYWRIGHT_EDGE_EXECUTABLE_PATH;
const webkitExecutable = process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH;
const webkitLaunchOptions = webkitExecutable
  ? { executablePath: webkitExecutable }
  : undefined;

export default defineConfig({
  testDir: "./e2e",
  testIgnore: [
    "outage-marker.test.ts",
    "global-setup.test.ts",
    "backend-proxy.test.ts",
  ],
  outputDir: resolve("/tmp", "slate-playwright-test-results"),
  fullyParallel: false,
  retries: 0,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:8787",
    // Most tests look for the Japanese text.
    locale: "ja-JP",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      grepInvert: /@webkit-only|@android-native/,
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: chromiumExecutable
          ? { executablePath: chromiumExecutable }
          : undefined,
      },
    },
    {
      name: "edge",
      grepInvert: /@webkit-only|@android-native/,
      use: {
        ...devices["Desktop Edge"],
        channel: edgeExecutable ? undefined : "msedge",
        launchOptions: edgeExecutable
          ? { executablePath: edgeExecutable }
          : undefined,
      },
    },
    {
      name: "android-chrome",
      testMatch: "android-chrome.spec.ts",
    },
    {
      name: "android-chrome-emulated",
      testMatch: [
        "first-usable.spec.ts",
        "ui-controls.spec.ts",
        "snapshot-worker-update.spec.ts",
        "explorer-preferences.spec.ts",
        "viewers.spec.ts",
        "workspace-toc.spec.ts",
        "workspace-state.spec.ts",
      ],
      grep: /first usable Vault journey|touch Explorer|mobile|800px boundary/,
      use: {
        ...devices["Pixel 7"],
        launchOptions: chromiumExecutable
          ? { executablePath: chromiumExecutable }
          : undefined,
      },
    },
    ...(
      [
        ["iphone-safari-emulated", "iPhone 13"],
        ["ipad-safari-emulated", "iPad Pro 11"],
      ] as const
    ).map(([name, device]) => ({
      name,
      testMatch: [
        "first-usable.spec.ts",
        "ui-controls.spec.ts",
        "snapshot-worker-update.spec.ts",
        "explorer-preferences.spec.ts",
        "viewers.spec.ts",
        "workspace-toc.spec.ts",
        "workspace-state.spec.ts",
      ],
      grep: /first usable Vault journey|@webkit-only|touch Explorer|mobile|800px boundary/,
      use: { ...devices[device], launchOptions: webkitLaunchOptions },
    })),
    {
      name: "webkit",
      grep: /@webkit-only/,
      testMatch: "first-usable.spec.ts",
      use: {
        ...devices["Desktop Safari"],
        launchOptions: webkitLaunchOptions,
      },
    },
  ],
  webServer: [
    {
      command: `bun e2e/global-setup.ts && bun run build && SLATE_VAULT_ROOT=${vaultRoot} SLATE_STATE_ROOT=${stateRoot} SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 SLATE_RUN_ORIGIN=http://127.0.0.1:8789 SLATE_WEB_ROOT=${webRoot} SLATE_E2E_OUTAGE_MARKER=${outageMarker} bun e2e/server-harness.ts`,
      cwd: root,
      url: "http://127.0.0.1:8787/healthz",
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command:
        "SLATE_MAIN_ORIGIN=http://127.0.0.1:8787 PORT=8789 bun apps/server/src/html-run-server.ts",
      cwd: root,
      url: "http://127.0.0.1:8789/",
      reuseExistingServer: false,
    },
  ],
});
