const SOURCE_OFFSET_SELECTOR = "[data-slate-source-offset]";

function sourcePositionedElements(container: HTMLElement): {
  element: HTMLElement;
  offset: number;
}[] {
  const positioned: { element: HTMLElement; offset: number }[] = [];
  for (const element of container.querySelectorAll<HTMLElement>(
    SOURCE_OFFSET_SELECTOR,
  )) {
    const rawOffset = element.dataset.slateSourceOffset;
    if (rawOffset === undefined || rawOffset.trim() === "") continue;
    const offset = Number(rawOffset);
    if (!Number.isSafeInteger(offset) || offset < 0) continue;
    positioned.push({ element, offset });
  }
  return positioned;
}

export function sourceOffsetAtPreviewTop(
  container: HTMLElement,
): number | null {
  const positioned = sourcePositionedElements(container);
  if (positioned.length === 0) return null;
  const viewportTop = container.getBoundingClientRect().top;
  let anchor = positioned[0];
  for (const candidate of positioned) {
    if (candidate.element.getBoundingClientRect().top > viewportTop + 1) break;
    anchor = candidate;
  }
  return anchor.offset;
}

export function previewOffsetForSource(
  container: HTMLElement,
  sourceOffset: number,
): number | null {
  const positioned = sourcePositionedElements(container);
  if (positioned.length === 0) return null;
  let target = positioned[0];
  for (const candidate of positioned) {
    if (candidate.offset > sourceOffset) break;
    target = candidate;
  }
  return Math.max(
    0,
    container.scrollTop +
      target.element.getBoundingClientRect().top -
      container.getBoundingClientRect().top,
  );
}
