// @vitest-environment jsdom

import { describe, expect, test } from "vitest";

describe("browser layout test shims", () => {
  test("provides the Range geometry methods used by CodeMirror", () => {
    expect(typeof Range.prototype.getClientRects).toBe("function");
    expect(typeof Range.prototype.getBoundingClientRect).toBe("function");
  });
});
