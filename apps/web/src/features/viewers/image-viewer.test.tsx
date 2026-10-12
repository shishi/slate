// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import type { WorkspaceCommand } from "../workspace/command-switcher";
import { ImageViewer } from "./image-viewer";

describe("ImageViewer", () => {
  test("zooms in either direction from the fitted size of a large image", () => {
    let resize = () => {};
    let size = { width: 800, height: 600 };
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe() {
          resize = () =>
            this.callback(
              [
                {
                  contentRect: size,
                } as ResizeObserverEntry,
              ],
              this as unknown as ResizeObserver,
            );
          resize();
        }
        disconnect() {}
      },
    );
    try {
      render(<ImageViewer path="large.png" contentUrl="/large.png" />);
      const image = screen.getByRole("img");
      Object.defineProperties(image, {
        naturalWidth: { value: 4000 },
        naturalHeight: { value: 3000 },
      });
      fireEvent.load(image);
      const width = () =>
        Number.parseFloat(screen.getByRole("img").style.width);
      expect(width()).toBe(800);
      fireEvent.click(screen.getByRole("button", { name: "縮小" }));
      expect(width()).toBeGreaterThan(0);
      expect(width()).toBeLessThan(800);
      const reducedWidth = width();
      act(() => {
        size = { width: 1600, height: 1200 };
        resize();
      });
      fireEvent.click(screen.getByRole("button", { name: "縮小" }));
      expect(width()).toBeGreaterThan(0);
      expect(width()).toBeLessThanOrEqual(reducedWidth);
      act(() => {
        size = { width: 800, height: 600 };
        resize();
      });
      fireEvent.click(screen.getByRole("button", { name: "画面に合わせる" }));
      fireEvent.click(screen.getByRole("button", { name: "拡大" }));
      expect(width()).toBe(1800);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("registers seven image commands, runs the current viewer controls and clears them on unmount", () => {
    const onCommandsChange = vi.fn<(commands: WorkspaceCommand[]) => void>();
    const { rerender, unmount } = render(
      <ImageViewer
        path="first.png"
        contentUrl="/first.png"
        onCommandsChange={onCommandsChange}
      />,
    );
    const commands = () => onCommandsChange.mock.lastCall?.[0] ?? [];
    expect(commands().map(({ id }) => id)).toEqual([
      "viewer:image-zoom-in",
      "viewer:image-zoom-out",
      "viewer:image-actual",
      "viewer:image-fit",
      "viewer:image-rotate-left",
      "viewer:image-rotate-right",
      "viewer:image-fullscreen",
    ]);
    const run = (id: string) =>
      act(() =>
        commands()
          .find((command) => command.id === `viewer:image-${id}`)
          ?.run(),
      );
    const initialImage = screen.getByRole("img");
    Object.defineProperties(initialImage, {
      naturalHeight: { value: 360 },
      naturalWidth: { value: 640 },
    });
    fireEvent.load(initialImage);
    run("zoom-in");
    expect(screen.getByRole("img")).toHaveStyle({ width: "800px" });
    run("zoom-out");
    expect(screen.getByRole("img")).toHaveStyle({ width: "640px" });
    run("rotate-left");
    expect(screen.getByRole("img")).toHaveStyle({
      transform: "translateY(640px) rotate(270deg)",
    });
    run("rotate-right");
    expect(screen.getByRole("img")).toHaveStyle({
      transform: "translate(0px, 0px) rotate(0deg)",
    });
    run("actual");
    expect(screen.getByRole("img")).toHaveAttribute("data-sizing", "actual");
    run("fit");
    expect(screen.getByRole("img")).toHaveAttribute("data-sizing", "fit");
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(screen.getByRole("figure"), "requestFullscreen", {
      value: requestFullscreen,
    });
    run("fullscreen");
    expect(requestFullscreen).toHaveBeenCalledOnce();
    expect(onCommandsChange).toHaveBeenCalledOnce();
    rerender(
      <ImageViewer
        path="second.png"
        contentUrl="/second.png"
        onCommandsChange={onCommandsChange}
      />,
    );
    expect(commands().every(({ detail }) => detail === "second.png")).toBe(
      true,
    );
    unmount();
    expect(commands()).toEqual([]);
  });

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

test("reports browser image failures while preserving the original download", () => {
  render(
    <ImageViewer
      contentUrl="/api/v1/content?path=photo.heic"
      path="photo.heic"
    />,
  );
  fireEvent.error(screen.getByRole("img"));
  expect(screen.getByRole("alert")).toHaveTextContent("画像を表示できません");
  expect(screen.getByRole("link", { name: "ダウンロード" })).toHaveAttribute(
    "href",
    "/api/v1/content?path=photo.heic",
  );
});
