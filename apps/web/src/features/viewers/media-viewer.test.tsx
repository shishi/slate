// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { FileInfoViewer, MediaViewer } from "./media-viewer";

describe("MediaViewer", () => {
  test.each([
    ["audio", "音声ビューアー", "audio"],
    ["video", "動画ビューアー", "video"],
  ] as const)(
    "renders %s with native controls and download",
    (kind, label, tag) => {
      const contentUrl = `/api/v1/content?path=media%2Fsample.${kind}`;
      const { container } = render(
        <MediaViewer
          contentUrl={contentUrl}
          kind={kind}
          path={`media/sample.${kind}`}
        />,
      );

      expect(screen.getByRole("region", { name: label })).toBeVisible();
      const media = container.querySelector(tag);
      expect(media).toHaveAttribute("controls");
      expect(media).toHaveAttribute("preload", "metadata");
      expect(media).toHaveAttribute("src", contentUrl);
      expect(
        screen.getByRole("link", { name: "ダウンロード" }),
      ).toHaveAttribute("href", contentUrl);
    },
  );
});

describe("FileInfoViewer", () => {
  test("shows binary metadata and offers a download", () => {
    const contentUrl = "/api/v1/content?path=archive.bin";
    render(
      <FileInfoViewer
        contentUrl={contentUrl}
        mediaType="application/octet-stream"
        path="archive.bin"
        size={2048}
        updatedAt="2026-08-31T00:00:00.000Z"
      />,
    );

    expect(screen.getByRole("region", { name: "ファイル情報" })).toBeVisible();
    expect(screen.getByText("archive.bin")).toBeVisible();
    expect(screen.getByText("application/octet-stream")).toBeVisible();
    expect(screen.getByText("2,048 バイト (2 KiB)")).toBeVisible();
    expect(screen.getByText("2026/08/31 09:00:00")).toBeVisible();
    expect(screen.getByRole("link", { name: "ダウンロード" })).toHaveAttribute(
      "href",
      contentUrl,
    );
  });
});
