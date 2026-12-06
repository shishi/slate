// @vitest-environment node

import { describe, expect, test, vi } from "vitest";
import { buildHtmlRunBundle, RUN_MAX_BYTES } from "./html-run-bundle";

const encode = (value: string) => new TextEncoder().encode(value);

describe("HTML実行 snapshot", () => {
  test("freezes relative CSS, classic scripts, module imports and images without fetching external URLs", async () => {
    const sources: Record<string, Uint8Array> = {
      "site/main.css": encode(
        '@import "nested.css"; .card { background: url(pixel.png) }',
      ),
      "site/nested.css": encode(".card { color: red }"),
      "site/classic.js": encode("window.classic = true"),
      "site/module.js": encode(
        'import { value } from "./value.js"; window.result = value;',
      ),
      "site/value.js": encode('export const value = "frozen";'),
      "site/pixel.png": new Uint8Array([137, 80, 78, 71]),
      "site/photo.heic": new Uint8Array([1, 2]),
      "site/clip.mkv": new Uint8Array([3, 4]),
    };
    const read = vi.fn(async (path: string) => {
      if (!sources[path]) throw new Error(`missing:${path}`);
      return sources[path];
    });
    const bundle = await buildHtmlRunBundle(
      "site/index.html",
      '<link rel="stylesheet" href="main.css"><script src="classic.js"></script><script type="module" src="module.js"></script><img src="pixel.png"><img src="photo.heic"><video src="clip.mkv"></video><img src="https://example.com/blocked.png">',
      read,
    );
    expect(bundle.dependencies.sort()).toEqual(Object.keys(sources).sort());
    expect(bundle.html).toContain("data:text/css;base64,");
    expect(bundle.html).toContain("data:text/javascript;base64,");
    expect(bundle.html).toContain("data:image/png;base64,");
    expect(bundle.html).toContain("data:image/heic;base64,");
    expect(bundle.html).toContain("data:video/x-matroska;base64,");
    expect(bundle.html).toContain('type="importmap"');
    expect(bundle.html).toContain("slate-vault:site/value.js");
    expect(bundle.html).not.toContain('src="pixel.png"');
    expect(read.mock.calls.flat()).not.toContain(
      "https://example.com/blocked.png",
    );
    sources["site/value.js"] = encode('export const value = "changed";');
    expect(bundle.html).toContain(btoa('export const value = "frozen";'));
  });

  test("refuses missing dependencies, more than 256 resources and more than eight dependency levels", async () => {
    await expect(
      buildHtmlRunBundle(
        "index.html",
        '<script src="missing.js"></script>',
        async () => {
          throw new Error("offline_file_unavailable");
        },
      ),
    ).rejects.toThrow("missing.js");
    await expect(
      buildHtmlRunBundle(
        "index.html",
        Array.from({ length: 257 }, (_, i) => `<img src="${i}.png">`).join(""),
        async () => new Uint8Array([1]),
      ),
    ).rejects.toThrow("run_dependency_limit");
    await expect(
      buildHtmlRunBundle(
        "index.html",
        '<link rel="stylesheet" href="1.css">',
        async (path) =>
          encode(`@import "${Number(path.split(".")[0]) + 1}.css";`),
      ),
    ).rejects.toThrow("run_depth_limit");
  });

  test("keeps the parsable rules of a style element that browsers partly reject", async () => {
    const bundle = await buildHtmlRunBundle(
      "site/index.html",
      "<style>.card { color: red; .inner { background: url(pixel.png) } } .x:has(...) { gap: 1rem }</style>",
      async () => new Uint8Array([137, 80, 78, 71]),
    );
    expect(bundle.html).toContain(
      ".inner{background:url(data:image/png;base64,",
    );
    expect(bundle.html).not.toContain(":has(...)");
  });

  test("drops only an at-rule whose prelude browsers reject", async () => {
    const bundle = await buildHtmlRunBundle(
      "index.html",
      "<style>@supports selector(:has(...)) { .x { color: red } } .ok { color: blue }</style>",
      async () => new Uint8Array(),
    );
    expect(bundle.html).toContain(".ok{color:blue}");
    expect(bundle.html).not.toContain("@supports");
  });

  test("keeps embedded srcset images without reading Vault candidates", async () => {
    const read = vi.fn(async () => new Uint8Array([137, 80, 78, 71]));
    const bundle = await buildHtmlRunBundle(
      "site/index.html",
      [
        '<img srcset="data:image/webp;base64,U0VU 1240w, missing@2x.png 2x" sizes="100vw">',
        '<img id="local" src="a.png" srcset="a.png 1x, b@2x.png 2x">',
        '<picture><source srcset="data:image/avif;base64,U09VUkNF"><img></picture>',
        // A lazy-loading placeholder in srcset must not cover the real image in src, embedded or not.
        '<img id="lazy" src="a.png" srcset="data:image/gif;base64,R0lG 1x">',
        '<img id="lazy-embedded" src="data:image/png;base64,UkVBTA==" srcset="data:image/gif;base64,R0lG 1x">',
        '<picture><source id="lazy-source" srcset="data:image/gif;base64,R0lG"><img src="a.png"></picture>',
        // A picture source applies to every img after it, even when an earlier img was already rewritten.
        '<picture><img src="a.png"><source id="shared-source" srcset="data:image/gif;base64,R0lG"><img><img src="a.png"></picture>',
      ].join(""),
      read,
    );
    expect(bundle.html).toContain('srcset="data:image/webp;base64,U0VU 1240w"');
    expect(bundle.html).toContain('srcset="data:image/avif;base64,U09VUkNF"');
    expect(bundle.html).toContain(
      '<img id="local" src="data:image/png;base64,iVBORw==">',
    );
    expect(bundle.html).toContain(
      '<img id="lazy" src="data:image/png;base64,iVBORw==">',
    );
    expect(bundle.html).toContain(
      '<img id="lazy-embedded" src="data:image/png;base64,UkVBTA==">',
    );
    expect(bundle.html).toContain('<source id="lazy-source">');
    expect(bundle.html).toContain('<source id="shared-source">');
    // Vault candidates would count toward the dependency and size limits that the page ran within.
    expect(read.mock.calls.flat()).toEqual(["site/a.png"]);
    expect(bundle.dependencies).toEqual(["site/a.png"]);
  });

  test("refuses snapshots larger than 50 MiB before execution", async () => {
    await expect(
      buildHtmlRunBundle(
        "index.html",
        '<img src="large.png">',
        async () => new Uint8Array(RUN_MAX_BYTES + 1),
      ),
    ).rejects.toThrow("run_size_limit");
  });
});
