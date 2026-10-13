// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { TextLayer } from "pdfjs-dist";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "../../test/setup";
import type { WorkspaceCommand } from "../workspace/command-switcher";
import { PdfViewer } from "./pdf-viewer";

const getDocument = vi.hoisted(() =>
  vi.fn(() => ({
    promise: new Promise(() => {}),
    destroy: vi.fn().mockResolvedValue(undefined),
  })),
);
vi.mock("pdfjs-dist", async (importOriginal) => {
  const library = await importOriginal<typeof import("pdfjs-dist")>();
  return { ...library, getDocument };
});
beforeEach(() =>
  vi.spyOn(TextLayer.prototype, "render").mockResolvedValue(undefined),
);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PdfViewer", () => {
  test("registers PDF navigation and search commands with the toolbar availability and current document", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const onCommandsChange = vi.fn<(commands: WorkspaceCommand[]) => void>();
    let resolvePdf!: (pdf: unknown) => void;
    getDocument.mockReturnValueOnce({
      promise: new Promise((resolve) => {
        resolvePdf = resolve;
      }),
      destroy: vi.fn().mockResolvedValue(undefined),
    });
    const { rerender, unmount } = render(
      <PdfViewer
        path="first.pdf"
        contentUrl="/first.pdf"
        onCommandsChange={onCommandsChange}
      />,
    );
    const commands = () => onCommandsChange.mock.lastCall?.[0] ?? [];
    const command = (id: string) =>
      commands().find((entry) => entry.id === `viewer:pdf-${id}`);
    const run = async (id: string) =>
      act(async () => {
        await command(id)?.run();
      });
    expect(commands().map(({ id }) => id)).toEqual([
      "viewer:pdf-previous-page",
      "viewer:pdf-next-page",
      "viewer:pdf-search",
      "viewer:pdf-previous-match",
      "viewer:pdf-next-match",
      "viewer:pdf-fullscreen",
    ]);
    expect(commands().every(({ disabled }) => disabled)).toBe(true);
    await waitFor(() =>
      expect(getDocument).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/first.pdf" }),
      ),
    );
    await act(async () =>
      resolvePdf({
        numPages: 2,
        getPage: vi.fn(async () => ({
          getViewport: () => ({
            width: 100,
            height: 100,
            scale: 1,
            userUnit: 1,
            rotation: 0,
            rawDims: { pageWidth: 100, pageHeight: 100, pageX: 0, pageY: 0 },
          }),
          getTextContent: async () => ({ items: [{ str: "needle" }] }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        })),
      }),
    );
    expect(command("previous-page")?.disabled).toBe(true);
    const viewer = screen.getByRole("region", { name: "PDFビューアー" });
    const pages = viewer.querySelector<HTMLElement>(".pdf-pages");
    if (!pages) throw new Error("PDF pages are missing");
    fireEvent.pointerDown(pages);
    expect(pages).toHaveFocus();
    const pageInput = screen.getByRole("spinbutton", { name: "ページ" });
    fireEvent.keyDown(pages, { key: "ArrowRight" });
    expect(pageInput).toHaveValue(2);
    fireEvent.keyDown(pages, { key: "Home" });
    expect(pageInput).toHaveValue(1);
    fireEvent.keyDown(pages, { key: "PageDown" });
    expect(pageInput).toHaveValue(2);
    fireEvent.keyDown(pages, { key: "PageUp" });
    expect(pageInput).toHaveValue(1);
    fireEvent.keyDown(pages, { key: "End" });
    expect(pageInput).toHaveValue(2);
    fireEvent.keyDown(pages, { key: "ArrowLeft" });
    expect(pageInput).toHaveValue(1);
    fireEvent.keyDown(pages, { key: " " });
    expect(pageInput).toHaveValue(2);
    fireEvent.keyDown(pages, { key: " ", shiftKey: true });
    expect(pageInput).toHaveValue(1);
    fireEvent.keyDown(pageInput, { key: "ArrowRight" });
    expect(pageInput).toHaveValue(1);
    const scaleInput = screen.getByRole("combobox", { name: "拡大率" });
    fireEvent.keyDown(pages, { key: "+" });
    expect(scaleInput).toHaveValue("1.25");
    fireEvent.keyDown(pages, { key: "-" });
    expect(scaleInput).toHaveValue("1");
    fireEvent.keyDown(pages, { key: "+", ctrlKey: true });
    fireEvent.keyDown(pages, { key: "0", ctrlKey: true });
    expect(scaleInput).toHaveValue("1");
    fireEvent.keyDown(scaleInput, { key: "+" });
    expect(scaleInput).toHaveValue("1");
    const searchInput = screen.getByRole("textbox", { name: "PDF内検索" });
    fireEvent.keyDown(pages, { key: "f", ctrlKey: true });
    expect(searchInput).toHaveFocus();
    fireEvent.change(searchInput, { target: { value: "needle" } });
    await waitFor(() => expect(command("next-match")?.disabled).toBe(false));
    const nextMatchButton = screen.getByRole("button", { name: "次の一致" });
    nextMatchButton.focus();
    fireEvent.click(nextMatchButton);
    expect(pageInput).toHaveValue(2);
    expect(nextMatchButton).toHaveFocus();
    fireEvent.click(nextMatchButton);
    expect(pageInput).toHaveValue(1);
    expect(nextMatchButton).toHaveFocus();
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: "Enter", keyCode: 229 });
    expect(pageInput).toHaveValue(1);
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(pageInput).toHaveValue(2);
    expect(searchInput).toHaveFocus();
    fireEvent.keyDown(searchInput, { key: "Enter", shiftKey: true });
    expect(pageInput).toHaveValue(1);
    fireEvent.keyDown(searchInput, { key: "ArrowRight" });
    expect(pageInput).toHaveValue(1);
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput).toHaveValue("");
    expect(pages).toHaveFocus();
    fireEvent.keyDown(pages, { key: "f", metaKey: true });
    expect(searchInput).toHaveFocus();
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(viewer, "requestFullscreen", {
      value: requestFullscreen,
    });
    expect(command("fullscreen")?.disabled).toBe(false);
    await run("fullscreen");
    expect(requestFullscreen).toHaveBeenCalledOnce();
    expect(pages).toHaveFocus();
    const fullscreenButton = screen.getByRole("button", { name: "全画面" });
    fullscreenButton.focus();
    await act(async () => fireEvent.click(fullscreenButton));
    expect(fullscreenButton).toHaveFocus();
    requestFullscreen.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(fullscreenButton);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "全画面表示を切り替えられませんでした。",
      ),
    );
    expect(command("next-page")?.disabled).toBe(false);
    await run("next-page");
    expect(screen.getByRole("spinbutton", { name: "ページ" })).toHaveValue(2);
    expect(pages).toHaveFocus();
    expect(command("next-page")?.disabled).toBe(true);
    await run("previous-page");
    expect(screen.getByRole("spinbutton", { name: "ページ" })).toHaveValue(1);
    await run("search");
    const input = screen.getByRole("textbox", { name: "PDF内検索" });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(command("next-match")?.disabled).toBe(false));
    await run("next-match");
    expect(screen.getByRole("spinbutton", { name: "ページ" })).toHaveValue(2);
    expect(screen.getByRole("status")).toHaveTextContent("2 / 2件");
    await run("previous-match");
    expect(screen.getByRole("spinbutton", { name: "ページ" })).toHaveValue(1);
    expect(screen.getByRole("status")).toHaveTextContent("1 / 2件");
    rerender(
      <PdfViewer
        path="second.pdf"
        contentUrl="/second.pdf"
        onCommandsChange={onCommandsChange}
      />,
    );
    expect(
      commands().every(
        ({ detail, disabled }) => detail === "second.pdf" && disabled,
      ),
    ).toBe(true);
    unmount();
    expect(commands()).toEqual([]);
  });

  test("keeps the original PDF download available while loading", () => {
    const contentUrl = "/api/v1/content?path=documents%2Fguide.pdf";
    render(<PdfViewer contentUrl={contentUrl} path="documents/guide.pdf" />);

    expect(screen.getByRole("region", { name: "PDFビューアー" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "PDFを読み込んでいます。",
    );
    expect(screen.getByRole("link", { name: "ダウンロード" })).toHaveAttribute(
      "href",
      contentUrl,
    );
  });
});
