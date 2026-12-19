// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/setup";
import { en } from "../../ui/en";
import { StatusPage } from "../status/status-page";
import { SharedAttachments } from "./shared-attachments";

vi.mock("../../ui/messages", () => ({ messages: en }));

afterEach(() => vi.unstubAllGlobals());

test("separates English sentences that are shown together", async () => {
  vi.stubGlobal("navigator", { ...navigator, onLine: false });
  vi.stubGlobal("caches", {
    has: async () => true,
    open: async () => ({
      keys: async () => [{ url: "https://slate.test/shared/image.png" }],
      match: async () => ({
        headers: new Headers({ "X-Slate-File-Name": "image.png" }),
      }),
    }),
  });
  render(
    <>
      <SharedAttachments canAttach={false} onAttach={vi.fn()} />
      <StatusPage
        offline
        scan={{
          status: "complete",
          progress: { completed: 1, total: 1 },
          issues: [],
          limitations: [],
          orphanAssets: [],
          orphanAnalysisComplete: true,
        }}
      />
    </>,
  );
  const shared = await screen.findByRole("region", {
    name: en.workspace.sharesTitle,
  });
  for (const paragraph of [
    shared.querySelector("p"),
    screen.getByText((text) => text.includes(en.status.previousResults)),
  ])
    expect(paragraph?.textContent).toMatch(/\. \S/);
});
