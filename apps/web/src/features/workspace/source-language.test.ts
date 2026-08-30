import { describe, expect, test } from "vitest";
import { sourceLanguageForPath } from "./source-language";

describe("sourceLanguageForPath", () => {
  test.each([
    ["note.md", "markdown"],
    ["page.HTM", "html"],
    ["data.json", "json"],
    ["theme.css", "css"],
    ["script.js", "javascript"],
    ["module.mjs", "javascript"],
    ["common.cjs", "javascript"],
    ["component.jsx", "javascript-jsx"],
    ["types.ts", "typescript"],
    ["module.mts", "typescript"],
    ["common.cts", "typescript"],
    ["component.tsx", "typescript-jsx"],
    ["README", "plain"],
  ] as const)("maps %s to %s", (path, expected) => {
    expect(sourceLanguageForPath(path)).toBe(expected);
  });

  test("uses only the basename extension", () => {
    expect(sourceLanguageForPath("folder.with.dots/file.JSON")).toBe("json");
    expect(sourceLanguageForPath("folder.js/file")).toBe("plain");
  });
});
