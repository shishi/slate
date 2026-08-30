// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { ImageViewer } from "./image-viewer";

describe("ImageViewer", () => {
  test("offers accessible controls and applies zoom, fit, actual-size, and rotation transforms", () => {
    const contentUrl = "/api/v1/content?path=media%2Fpixel.png";
    render(<ImageViewer contentUrl={contentUrl} path="media/pixel.png" />);

    expect(
      screen.getByRole("region", { name: "画像ビューアー" }),
    ).toBeVisible();
    let image = screen.getByRole("img", { name: "media/pixel.png" });
    expect(image).toHaveStyle({ transform: "rotate(0deg) scale(1)" });
    Object.defineProperties(image, {
      naturalHeight: { configurable: true, value: 360 },
      naturalWidth: { configurable: true, value: 640 },
    });
    fireEvent.load(image);

    fireEvent.click(screen.getByRole("button", { name: "拡大" }));
    image = screen.getByRole("img", { name: "media/pixel.png" });
    expect(image).toHaveStyle({
      transform: "translate(0px, 0px) rotate(0deg)",
      width: "800px",
    });
    fireEvent.click(screen.getByRole("button", { name: "縮小" }));
    expect(image).toHaveStyle({ width: "640px" });

    fireEvent.click(screen.getByRole("button", { name: "左回転" }));
    expect(image).toHaveStyle({
      transform: "translateY(640px) rotate(270deg)",
    });
    fireEvent.click(screen.getByRole("button", { name: "右回転" }));
    expect(image).toHaveStyle({
      transform: "translate(0px, 0px) rotate(0deg)",
    });

    fireEvent.click(screen.getByRole("button", { name: "実寸" }));
    expect(image).toHaveAttribute("data-sizing", "actual");
    expect(image).toHaveStyle({ maxWidth: "none" });
    fireEvent.click(screen.getByRole("button", { name: "画面に合わせる" }));
    image = screen.getByRole("img", { name: "media/pixel.png" });
    expect(image).toHaveAttribute("data-sizing", "fit");
    expect(image).toHaveStyle({ maxWidth: "100%" });

    expect(screen.getByRole("link", { name: "ダウンロード" })).toHaveAttribute(
      "href",
      contentUrl,
    );
  });

  test("pans a zoomed image by pointer and enters fullscreen", () => {
    render(
      <ImageViewer
        contentUrl="/api/v1/content?path=large.svg"
        path="large.svg"
      />,
    );
    const stage = screen.getByRole("figure", { name: "画像表示領域" });
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(stage, "requestFullscreen", {
      configurable: true,
      value: requestFullscreen,
    });
    Object.defineProperty(stage, "setPointerCapture", {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(stage, "releasePointerCapture", {
      configurable: true,
      value: vi.fn(),
    });
    stage.scrollLeft = 40;
    stage.scrollTop = 30;

    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 100,
      clientY: 80,
      pointerId: 7,
    });
    fireEvent.pointerMove(stage, {
      clientX: 70,
      clientY: 50,
      pointerId: 7,
    });
    fireEvent.pointerUp(stage, { pointerId: 7 });

    expect(stage.scrollLeft).toBe(70);
    expect(stage.scrollTop).toBe(60);
    expect(stage).toHaveAttribute("data-panning", "false");

    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 70,
      clientY: 50,
      pointerId: 8,
    });
    expect(stage).toHaveAttribute("data-panning", "true");
    fireEvent.pointerCancel(stage, { pointerId: 8 });
    expect(stage).toHaveAttribute("data-panning", "false");

    fireEvent.click(screen.getByRole("button", { name: "全画面" }));
    expect(requestFullscreen).toHaveBeenCalledOnce();
  });

  test("reports a rejected fullscreen request", async () => {
    render(
      <ImageViewer
        contentUrl="/api/v1/content?path=image.png"
        path="image.png"
      />,
    );
    const stage = screen.getByRole("figure", { name: "画像表示領域" });
    Object.defineProperty(stage, "requestFullscreen", {
      configurable: true,
      value: vi.fn().mockRejectedValue(new Error("denied")),
    });

    fireEvent.click(screen.getByRole("button", { name: "全画面" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "全画面表示を開始できませんでした。",
      ),
    );
  });
});
