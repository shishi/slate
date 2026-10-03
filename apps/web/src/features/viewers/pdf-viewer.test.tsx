// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { PdfViewer } from "./pdf-viewer";

describe("PdfViewer", () => {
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
