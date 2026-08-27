// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { ImageViewer } from "./image-viewer";

describe("ImageViewer", () => {
  test("offers accessible controls and applies zoom, fit, actual-size, and rotation transforms", () => {
    const contentUrl = "/api/v1/content?path=media%2Fpixel.png";
    render(<ImageViewer contentUrl={contentUrl} path="media/pixel.png" />);

    expect(
      screen.getByRole("region", { name: "画像ビューアー" }),
    ).toBeVisible();
    const image = screen.getByRole("img", { name: "media/pixel.png" });
    expect(image).toHaveStyle({ transform: "rotate(0deg) scale(1)" });

    fireEvent.click(screen.getByRole("button", { name: "拡大" }));
    expect(image).toHaveStyle({ transform: "rotate(0deg) scale(1.25)" });
    fireEvent.click(screen.getByRole("button", { name: "縮小" }));
    expect(image).toHaveStyle({ transform: "rotate(0deg) scale(1)" });

    fireEvent.click(screen.getByRole("button", { name: "左回転" }));
    expect(image).toHaveStyle({ transform: "rotate(-90deg) scale(1)" });
    fireEvent.click(screen.getByRole("button", { name: "右回転" }));
    expect(image).toHaveStyle({ transform: "rotate(0deg) scale(1)" });

    fireEvent.click(screen.getByRole("button", { name: "実寸" }));
    expect(image).toHaveAttribute("data-sizing", "actual");
    expect(image).toHaveStyle({ maxWidth: "none" });
    fireEvent.click(screen.getByRole("button", { name: "画面に合わせる" }));
    expect(image).toHaveAttribute("data-sizing", "fit");
    expect(image).toHaveStyle({ maxWidth: "100%" });

    expect(screen.getByRole("link", { name: "ダウンロード" })).toHaveAttribute(
      "href",
      contentUrl,
    );
  });
});
