import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { defineConfig, devices, webkit } from "@playwright/test";
import { createOutageMarkerPath } from "./e2e/outage-marker";

const root = process.cwd();
const vaultRoot = resolve(root, "data/e2e-vault");
const stateRoot = resolve(root, "data/e2e-state");
const webRoot = resolve(root, "apps/web/dist");
const outageMarker =
  process.env.SLATE_E2E_OUTAGE_MARKER ?? createOutageMarkerPath();
process.env.SLATE_E2E_OUTAGE_MARKER = outageMarker;
const chromiumExecutable =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  (() => {
    try {
      return execFileSync("which", ["google-chrome"], {
        encoding: "utf8",
      }).trim();
    } catch {
      return undefined;
    }
  })();
const webkitLibraryPath = process.env.SLATE_WEBKIT_LIBRARY_PATH;
const webkitBundle = join(dirname(webkit.executablePath()), "minibrowser-wpe");
const webkitLaunchOptions = webkitLibraryPath
  ? {
      executablePath: join(webkitBundle, "bin", "MiniBrowser"),
      env: {
        ...process.env,
        GIO_EXTRA_MODULES: process.env.SLATE_WEBKIT_GIO_MODULES,
        LD_LIBRARY_PATH: [
          join(webkitBundle, "lib"),
          join(webkitBundle, "sys", "lib"),
          webkitLibraryPath,
        ].join(":"),
        WEBKIT_EXEC_PATH: join(webkitBundle, "bin"),
        WEBKIT_FORCE_COMPLEX_TEXT: "1",
        WEBKIT_INJECTED_BUNDLE_PATH: join(webkitBundle, "lib"),
        WEBKIT_INSPECTOR_RESOURCES_PATH: join(webkitBundle, "share"),
      },
    }
  : undefined;

export default defineConfig({
  testDir: "./e2e",
  testIgnore: ["outage-marker.test.ts", "global-setup.test.ts"],
  outputDir: resolve("/tmp", "slate-playwright-test-results"),
  fullyParallel: false,
  retries: 0,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:8787",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      grepInvert: /@webkit-only/,
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: chromiumExecutable
          ? { executablePath: chromiumExecutable }
          : undefined,
      },
    },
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
