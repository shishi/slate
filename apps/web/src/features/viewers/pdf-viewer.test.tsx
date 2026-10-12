// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../../test/setup";
import type { WorkspaceCommand } from "../workspace/command-switcher";
import { PdfViewer } from "./pdf-viewer";

const getDocument = vi.hoisted(() =>
  vi.fn(() => ({
    promise: new Promise(() => {}),
    destroy: vi.fn().mockResolvedValue(undefined),
  })),
);
vi.mock("pdfjs-dist", () => ({
  getDocument,
  GlobalWorkerOptions: {},
  TextLayer: class {
    textDivs = [];
    textContentItemsStr = [];
    render = vi.fn().mockResolvedValue(undefined);
    cancel = vi.fn();
  },
}));
afterEach(() => vi.unstubAllGlobals());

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
    const run = (id: string) => act(() => command(id)?.run());
    expect(commands().map(({ id }) => id)).toEqual([
      "viewer:pdf-previous-page",
      "viewer:pdf-next-page",
      "viewer:pdf-search",
      "viewer:pdf-previous-match",
      "viewer:pdf-next-match",
      "viewer:pdf-fullscreen",
    ]);
    expect(commands().every(({ disabled }) => disabled)).toBe(true);
    await waitFor(() => expect(resolvePdf).toBeDefined());
    await act(async () =>
      resolvePdf({
        numPages: 2,
        getPage: vi.fn(async () => ({
          getViewport: () => ({
            width: 100,
            height: 100,
            scale: 1,
            userUnit: 1,
          }),
          getTextContent: async () => ({ items: [{ str: "needle" }] }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        })),
      }),
    );
    expect(command("previous-page")?.disabled).toBe(true);
    const viewer = screen.getByRole("region", { name: "PDFビューアー" });
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(viewer, "requestFullscreen", {
      value: requestFullscreen,
    });
    expect(command("fullscreen")?.disabled).toBe(false);
    await run("fullscreen");
    expect(requestFullscreen).toHaveBeenCalledOnce();
    requestFullscreen.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(screen.getByRole("button", { name: "全画面" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "全画面表示を切り替えられませんでした。",
      ),
    );
    expect(command("next-page")?.disabled).toBe(false);
    run("next-page");
    expect(screen.getByRole("spinbutton", { name: "ページ" })).toHaveValue(2);
    expect(command("next-page")?.disabled).toBe(true);
    run("previous-page");
    expect(screen.getByRole("spinbutton", { name: "ページ" })).toHaveValue(1);
    run("search");
    const input = screen.getByRole("textbox", { name: "PDF内検索" });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(command("next-match")?.disabled).toBe(false));
    run("next-match");
    expect(screen.getByRole("spinbutton", { name: "ページ" })).toHaveValue(2);
    expect(screen.getByRole("status")).toHaveTextContent("2 / 2件");
    run("previous-match");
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
