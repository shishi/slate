// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { htmlOutline } from "./document-outline";
import { HtmlSafePreview } from "./html-safe-preview";

describe("HtmlSafePreview", () => {
  test("preserves safe html and body attributes used by document styles", async () => {
    render(
      <HtmlSafePreview
        path="index.html"
        source={
          '<html lang="ja" class="site" onclick="alert(1)"><head><style>body.dark h1 {color: red}</style></head><body class="dark" id="page" dir="rtl" onload="alert(1)" background="https://example.com/track"><h1>Title</h1></body></html>'
        }
      />,
    );
    const frame = screen.getByTitle("HTML プレビュー");
    await waitFor(() =>
      expect(frame.getAttribute("srcdoc")).toContain("body.dark h1"),
    );
    const parsed = new DOMParser().parseFromString(
      frame.getAttribute("srcdoc") ?? "",
      "text/html",
    );
    expect(
      parsed.querySelector('html.site[lang="ja"] body.dark#page[dir="rtl"] h1'),
    ).not.toBeNull();
    expect(
      parsed.querySelector("[onclick], [onload], [background]"),
    ).toBeNull();
  });

  test("loads relative CSS and intercepts HTML navigation inside the viewer", async () => {
    const readText = vi.fn(async (path: string) => {
      if (path === "site/styles/main.css")
        return '.safe-card { color: rgb(12, 34, 56); background: url(../images/pixel.png) } .safe-card::after { content: "</style><img src=https://example.com/escape>" }';
      throw new Error("missing_dependency");
    });
    const onOpenVaultFile = vi.fn();
    render(
      <HtmlSafePreview
        path="site/index.html"
        source={
          '<link rel="stylesheet" href="styles/main.css"><h1 class="safe-card">Site</h1><a href="next.html#destination" target="_top">Next</a><script>parent.executed = true</script>'
        }
        readText={readText}
        onOpenVaultFile={onOpenVaultFile}
      />,
    );
    const frame = screen.getByTitle("HTML プレビュー") as HTMLIFrameElement;
    await waitFor(() =>
      expect(frame.getAttribute("srcdoc")).toContain("rgb(12,34,56)"),
    );
    expect(readText).toHaveBeenCalledWith("site/styles/main.css");
    const parsed = new DOMParser().parseFromString(
      frame.getAttribute("srcdoc") ?? "",
      "text/html",
    );
    expect(parsed.head.textContent).toContain(
      "/api/v1/content?path=site%2Fimages%2Fpixel.png",
    );
    expect(parsed.querySelector("script, [target]")).toBeNull();
    expect(parsed.querySelector("img")).toBeNull();
    expect(frame).toHaveAttribute("sandbox", "allow-same-origin");
    const child = frame.contentDocument;
    if (!child) throw new Error("frame missing");
    child.body.innerHTML = parsed.body.innerHTML;
    fireEvent.load(frame);
    const link = child.querySelector("a");
    if (!link) throw new Error("link missing");
    expect(fireEvent.click(link)).toBe(false);
    expect(onOpenVaultFile).toHaveBeenCalledWith(
      "site/next.html",
      "destination",
    );
  });

  test("keeps the parsable rules of a style element that browsers partly reject", async () => {
    render(
      <HtmlSafePreview
        path="site/index.html"
        source={
          '<style>.ok { color: rgb(1, 2, 3) } .x:has(...) { gap: 1rem } .card { color: red; .inner { background: url(img/p.png) } bad bad url(https://example.com/b.png); }</style><div class="card ok"><span class="inner">x</span></div>'
        }
      />,
    );
    const frame = screen.getByTitle("HTML プレビュー");
    await waitFor(() =>
      expect(frame.getAttribute("srcdoc")).toContain("rgb(1,2,3)"),
    );
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain(
      ".inner{background:url(/api/v1/content?path=site%2Fimg%2Fp.png)}",
    );
    expect(srcDoc).not.toContain(":has(...)");
    expect(srcDoc).not.toContain("example.com");
    expect(screen.queryByText(/CSSを読み込めませんでした/)).toBeNull();
  });

  test("shows images and fonts embedded as data URLs without allowing other data URLs", async () => {
    render(
      <HtmlSafePreview
        path="site/index.html"
        source={[
          "<style>.hero { color: rgb(4, 5, 6); background: url(data:image/png;base64,QkFDSw==) } @font-face { font-family: icon; src: url(data:font/woff;base64,Rk9OVA==) } .bad { background: url(data:text/html;base64,PHA+) }</style>",
          '<img id="plain" src="data:image/png;base64,UExBSU4=">',
          '<img id="svg" src=\'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"></svg>\'>',
          '<img id="set" srcset="data:image/webp;base64,U0VU 1240w, ../img/wide.png 2x, https://example.com/x.png 3x" sizes="100vw">',
          '<picture><source id="source" srcset="data:image/avif;base64,U09VUkNF"><img></picture>',
          // A lazy-loading placeholder in srcset must not cover the real image in src, embedded or not.
          '<img id="lazy" src="img/real.png" srcset="data:image/gif;base64,R0lG 1x">',
          '<img id="lazy-embedded" src="data:image/png;base64,UkVBTA==" srcset="data:image/gif;base64,R0lG 1x">',
          '<picture><source id="lazy-source" srcset="data:image/gif;base64,R0lG"><img id="fallback" src="img/p.png"></picture>',
          // A picture source applies to every img after it.
          '<picture><source id="shared-source" srcset="data:image/gif;base64,R0lG"><img><img src="img/second.png"></picture>',
          '<img id="html" src="data:text/html,<script>parent.x=1</script>">',
          '<a id="link" href="data:image/png;base64,TElOSw==">open</a>',
        ].join("")}
      />,
    );
    const frame = screen.getByTitle("HTML プレビュー");
    await waitFor(() =>
      expect(frame.getAttribute("srcdoc")).toContain("rgb(4,5,6)"),
    );
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
    const attribute = (selector: string, name: string) =>
      parsed.querySelector(selector)?.getAttribute(name) ?? null;
    expect(attribute("#plain", "src")).toBe("data:image/png;base64,UExBSU4=");
    expect(attribute("#svg", "src")).toBe(
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    // A Vault candidate may not exist, and a high-density screen would pick it over a working src.
    expect(attribute("#set", "srcset")).toBe(
      "data:image/webp;base64,U0VU 1240w",
    );
    expect(attribute("#source", "srcset")).toBe(
      "data:image/avif;base64,U09VUkNF",
    );
    expect(attribute("#lazy", "srcset")).toBeNull();
    expect(attribute("#lazy", "src")).toBe(
      "/api/v1/content?path=site%2Fimg%2Freal.png",
    );
    expect(attribute("#lazy-embedded", "srcset")).toBeNull();
    expect(attribute("#lazy-source", "srcset")).toBeNull();
    expect(attribute("#shared-source", "srcset")).toBeNull();
    expect(attribute("#fallback", "src")).toBe(
      "/api/v1/content?path=site%2Fimg%2Fp.png",
    );
    expect(attribute("#html", "src")).toBeNull();
    expect(attribute("#link", "href")).toBeNull();
    expect(parsed.head.textContent).toContain(
      "url(data:image/png;base64,QkFDSw==)",
    );
    expect(parsed.head.textContent).toContain(
      "url(data:font/woff;base64,Rk9OVA==)",
    );
    expect(parsed.head.textContent).not.toContain("data:text/html");
    expect(srcDoc).not.toContain("example.com");
    expect(
      parsed
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute("content"),
    ).toContain("img-src 'self' data:; font-src 'self' data:");
  });

  test("splits srcset candidates where browsers do so no URL hides in a descriptor", () => {
    render(
      <HtmlSafePreview
        path="index.html"
        source={[
          '<img id="nested" srcset="data:image/png;base64,QQ== ((x) , /api/v1/status?probe=1 1x, data:image/png;base64,Qg== 2x">',
          '<img id="invalid" srcset="data:image/png;base64,QQ== 1x /api/v1/status, data:image/png;base64,Qg== 2x">',
          '<img id="nbsp" srcset="data:image/png;base64,QQ==&nbsp;1x, data:image/png;base64,Qg== 2x">',
        ].join("")}
      />,
    );
    const srcDoc =
      screen.getByTitle("HTML プレビュー").getAttribute("srcdoc") ?? "";
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
    expect(parsed.querySelector("#nested")?.getAttribute("srcset")).toBe(
      "data:image/png;base64,Qg== 2x",
    );
    expect(parsed.querySelector("#invalid")?.getAttribute("srcset")).toBe(
      "data:image/png;base64,Qg== 2x",
    );
    // Only ASCII whitespace separates srcset parts, so a no-break space stays inside the URL.
    expect(parsed.querySelector("#nbsp")?.getAttribute("srcset")).toBe(
      "data:image/png;base64,QQ== 1x, data:image/png;base64,Qg== 2x",
    );
    expect(srcDoc).not.toContain("/api/v1/status");
  });

  test("derives outline IDs from the post-sanitizer document", () => {
    const source = [
      "<h1>body</h1>",
      "<h2>title</h2>",
      "<h3>action</h3>",
      "<h4>attributes</h4>",
      "<h5>constructor</h5>",
      "<h6>location</h6>",
      '<h1 id="body">Authored body</h1>',
      '<h2 id="kept-id">Kept</h2>',
      '<slate-removed id="section"></slate-removed>',
      "<h3>Section</h3>",
      '<div id="topic"></div>',
      '<div id="topic-2"></div>',
      "<h4>Topic</h4>",
      '<div id="duplicate"></div>',
      '<p id="duplicate"></p>',
      "<h5>Duplicate</h5>",
      "<h6>Topic</h6>",
    ].join("\n");
    const expected = [
      { id: "body-2", level: 1, label: "body" },
      { id: "title-2", level: 2, label: "title" },
      { id: "action-2", level: 3, label: "action" },
      { id: "attributes-2", level: 4, label: "attributes" },
      { id: "constructor-2", level: 5, label: "constructor" },
      { id: "location-2", level: 6, label: "location" },
      { id: "authored-body", level: 1, label: "Authored body" },
      { id: "kept-id", level: 2, label: "Kept" },
      { id: "section", level: 3, label: "Section" },
      { id: "topic-3", level: 4, label: "Topic" },
      { id: "duplicate-2", level: 5, label: "Duplicate" },
      { id: "topic-4", level: 6, label: "Topic" },
    ];

    render(<HtmlSafePreview path="notes/page.html" source={source} />);

    expect(htmlOutline(source)).toEqual(expected);
    const srcDoc =
      screen.getByTitle("HTML プレビュー").getAttribute("srcdoc") ?? "";
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
    expect(parsed.querySelector("slate-removed")).toBeNull();
    expect(
      [...parsed.querySelectorAll("h1,h2,h3,h4,h5,h6")].map((heading) => ({
        id: heading.id,
        label: heading.textContent ?? "",
        level: Number(heading.tagName.slice(1)),
      })),
    ).toEqual(expected);
  });

  test("renders heading IDs that exactly match the safe outline", () => {
    const source = [
      '<div id="intro"></div>',
      "<h1>Intro</h1>",
      '<h2 id="kept-id">Original label</h2>',
      '<p id="a-2"></p>',
      "<h3>A</h3>",
      "<h4>A</h4>",
      '<h5 id="bad id">!!!</h5>',
      "<script><h6>Forbidden heading</h6></script>",
      "<h6>Last</h6>",
    ].join("\n");
    const expected = [
      { id: "intro-2", level: 1, label: "Intro" },
      { id: "kept-id", level: 2, label: "Original label" },
      { id: "a", level: 3, label: "A" },
      { id: "a-3", level: 4, label: "A" },
      { id: "section", level: 5, label: "!!!" },
      { id: "last", level: 6, label: "Last" },
    ];

    render(<HtmlSafePreview path="notes/page.html" source={source} />);

    expect(htmlOutline(source)).toEqual(expected);
    const srcDoc =
      screen.getByTitle("HTML プレビュー").getAttribute("srcdoc") ?? "";
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
    expect(
      [...parsed.querySelectorAll("h1,h2,h3,h4,h5,h6")].map((heading) => ({
        id: heading.id,
        label: heading.textContent ?? "",
        level: Number(heading.tagName.slice(1)),
      })),
    ).toEqual(expected);
    expect(parsed.querySelector("script")).toBeNull();
  });

  test("sandboxes sanitized HTML and rewrites bounded Vault-relative dependencies", () => {
    const source = [
      '<h1 class="safe-card">安全なHTML</h1>',
      "<script>parent.__slateExecuted = true</script>",
      '<p onclick="parent.__slateClicked = true">安全な本文</p>',
      '<form action="/submit"><input name="secret"></form>',
      '<iframe src="child.html" allow="scripts"></iframe>',
      '<img alt="相対画像" src="./images/pixel.png" onerror="parent.__slateImageError = true">',
      '<a href="pages/next.html">相対リンク</a>',
      '<a href="../outside.html">フォルダー外</a>',
      '<a href="https://example.com/">外部リンク</a>',
      '<img alt="ネットワーク画像" src="//example.com/pixel.png">',
      '<a href="javascript:alert(1)">危険なリンク</a>',
      '<img alt="data画像" src="data:image/png;base64,AAAA">',
      '<template><img alt="template外部画像" src="https://example.com/template.png"></template>',
    ].join("\n");
    const original = `${source}`;

    render(<HtmlSafePreview path="notes/page/index.html" source={source} />);

    const frame = screen.getByTitle("HTML プレビュー");
    expect(frame).toHaveAttribute("sandbox", "allow-same-origin");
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
    expect(parsed.querySelector("a:nth-of-type(2)")?.getAttribute("href")).toBe(
      "/api/v1/content?path=notes%2Foutside.html",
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
      parsed.querySelector('img[alt="data画像"]')?.getAttribute("src"),
    ).toBe("data:image/png;base64,AAAA");
    expect(srcDoc).not.toContain("allow-scripts");
    expect(source).toBe(original);
  });

  test("restores and reports iframe scrolling without allowing scripts", () => {
    const onScroll = vi.fn();
    render(
      <HtmlSafePreview
        initialScrollTop={42}
        onScroll={onScroll}
        path="notes/page.html"
        source="<p>body</p>"
      />,
    );
    const frame = screen.getByTitle("HTML プレビュー") as HTMLIFrameElement;
    const frameWindow = frame.contentWindow;
    if (!frameWindow) throw new Error("iframe window was not created");
    const scrollTo = vi.fn();
    Object.defineProperty(frameWindow, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    Object.defineProperty(frameWindow, "scrollY", {
      configurable: true,
      value: 67,
    });

    fireEvent.load(frame);
    frameWindow.dispatchEvent(new Event("scroll"));

    expect(frame).toHaveAttribute("sandbox", "allow-same-origin");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-scripts");
    expect(scrollTo).toHaveBeenCalledWith(0, 42);
    expect(onScroll).toHaveBeenCalledWith(67);
  });

  test("rejects encoded traversal and backslash paths", () => {
    const source = [
      '<a href="%2e%2e/escape.html">encoded traversal</a>',
      '<img alt="backslash" src="images\\pixel.png">',
    ].join("\n");

    render(<HtmlSafePreview path="notes/index.html" source={source} />);

    const srcDoc =
      screen.getByTitle("HTML プレビュー").getAttribute("srcdoc") ?? "";
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
    expect(parsed.querySelector("a")?.hasAttribute("href")).toBe(false);
    expect(parsed.querySelector("img")?.hasAttribute("src")).toBe(false);
  });
});
