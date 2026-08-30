// @vitest-environment jsdom

import { describe, expect, test } from "vitest";
import {
  previewOffsetForSource,
  sourceOffsetAtPreviewTop,
} from "./markdown-scroll-sync";

function positionedBlock(offset: number, top: number): HTMLElement {
  const block = document.createElement("p");
  block.dataset.slateSourceOffset = String(offset);
  block.getBoundingClientRect = () =>
    ({
      top,
      bottom: top + 20,
      left: 0,
      right: 100,
      width: 100,
      height: 20,
    }) as DOMRect;
  return block;
}

describe("Markdown scroll synchronization", () => {
  test("maps preview viewport positions and source offsets by source order", () => {
    const preview = document.createElement("div");
    preview.scrollTop = 120;
    preview.getBoundingClientRect = () =>
      ({
        top: 50,
        bottom: 450,
        left: 0,
        right: 300,
        width: 300,
        height: 400,
      }) as DOMRect;
    preview.append(
      positionedBlock(0, -70),
      positionedBlock(30, 42),
      positionedBlock(80, 90),
    );

    expect(sourceOffsetAtPreviewTop(preview)).toBe(30);
    expect(previewOffsetForSource(preview, 75)).toBe(112);
    expect(previewOffsetForSource(preview, 999)).toBe(160);
  });

  test("ignores malformed and missing source position markers", () => {
    const preview = document.createElement("div");
    preview.innerHTML =
      '<p data-slate-source-offset="bad">bad</p><p>missing</p>';

    expect(sourceOffsetAtPreviewTop(preview)).toBeNull();
    expect(previewOffsetForSource(preview, 10)).toBeNull();
  });
});
