// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { PdfViewer } from "./pdf-viewer";

describe("PdfViewer", () => {
  test("embeds the PDF with a titled object and safe fallback/download links", () => {
    const contentUrl = "/api/v1/content?path=documents%2Fguide.pdf";
    const { container } = render(
      <PdfViewer contentUrl={contentUrl} path="documents/guide.pdf" />,
    );

    expect(screen.getByRole("region", { name: "PDFビューアー" })).toBeVisible();
    const object = container.querySelector("object");
    expect(object).toHaveAttribute("title", "documents/guide.pdf PDF");
    expect(object).toHaveAttribute("type", "application/pdf");
    expect(object).toHaveAttribute("data", contentUrl);
    expect(
      screen.getByRole("link", { name: "PDFをダウンロード" }),
    ).toHaveAttribute("href", contentUrl);
    expect(screen.getByRole("link", { name: "ダウンロード" })).toHaveAttribute(
      "href",
      contentUrl,
    );
  });
});
