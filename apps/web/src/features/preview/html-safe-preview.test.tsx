// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { HtmlSafePreview } from "./html-safe-preview";

describe("HtmlSafePreview", () => {
  test("sandboxes sanitized HTML and rewrites only relative dependencies inside the document directory", () => {
    const source = [
      '<h1 class="safe-card">安全なHTML</h1>',
      "<script>parent.__slateExecuted = true</script>",
      '<p onclick="parent.__slateClicked = true">安全な本文</p>',
      '<form action="/submit"><input name="secret"></form>',
      '<iframe src="child.html" allow="scripts"></iframe>',
      '<img alt="相対画像" src="./images/pixel.png" onerror="parent.__slateImageError = true">',
      '<a href="pages/next.html">相対リンク</a>',
      '<a href="../outside.html">ディレクトリ外</a>',
      '<a href="https://example.com/">外部リンク</a>',
      '<img alt="ネットワーク画像" src="//example.com/pixel.png">',
      '<a href="javascript:alert(1)">危険なリンク</a>',
      '<img alt="data画像" src="data:image/png;base64,AAAA">',
      '<template><img alt="template外部画像" src="https://example.com/template.png"></template>',
    ].join("\n");
    const original = `${source}`;

    render(<HtmlSafePreview path="notes/page/index.html" source={source} />);

    const frame = screen.getByTitle("HTML Safeプレビュー");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame).not.toHaveAttribute("allow");
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");

    expect(parsed.querySelector("h1.safe-card")?.textContent).toBe(
      "安全なHTML",
    );
    expect(parsed.body.textContent).toContain("安全な本文");
    expect(parsed.querySelector("script, form, iframe")).toBeNull();
    expect(parsed.querySelector("template")).toBeNull();
    expect(parsed.querySelector("[onclick], [onerror]")).toBeNull();
    expect(
      parsed.querySelector('img[alt="相対画像"]')?.getAttribute("src"),
    ).toBe("/api/v1/content?path=notes%2Fpage%2Fimages%2Fpixel.png");
    expect(parsed.querySelector("a")?.getAttribute("href")).toBe(
      "/api/v1/content?path=notes%2Fpage%2Fpages%2Fnext.html",
    );
    expect(parsed.querySelector("a:nth-of-type(2)")?.hasAttribute("href")).toBe(
      false,
    );
    expect(parsed.querySelector("a:nth-of-type(3)")?.hasAttribute("href")).toBe(
      false,
    );
    expect(parsed.querySelector("a:nth-of-type(4)")?.hasAttribute("href")).toBe(
      false,
    );
    expect(
      parsed.querySelector('img[alt="ネットワーク画像"]')?.hasAttribute("src"),
    ).toBe(false);
    expect(
      parsed.querySelector('img[alt="data画像"]')?.hasAttribute("src"),
    ).toBe(false);
    expect(srcDoc).not.toContain("allow-scripts");
    expect(source).toBe(original);
  });

  test("rejects encoded traversal and backslash paths", () => {
    const source = [
      '<a href="%2e%2e/escape.html">encoded traversal</a>',
      '<img alt="backslash" src="images\\pixel.png">',
    ].join("\n");

    render(<HtmlSafePreview path="notes/index.html" source={source} />);

    const srcDoc =
      screen.getByTitle("HTML Safeプレビュー").getAttribute("srcdoc") ?? "";
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
    expect(parsed.querySelector("a")?.hasAttribute("href")).toBe(false);
    expect(parsed.querySelector("img")?.hasAttribute("src")).toBe(false);
  });
});
