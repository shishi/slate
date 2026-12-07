export function toggleMarkdownTask(
  source: string,
  listItemOffset: number,
): string | null {
  if (!Number.isSafeInteger(listItemOffset) || listItemOffset < 0) return null;
  const taskMarker = /(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ \txX])\]/uy;
  taskMarker.lastIndex = listItemOffset;
  const state = taskMarker.exec(source)?.[1];
  if (state === undefined) return null;
  const stateOffset = taskMarker.lastIndex - 2;
  const nextState = state === "x" || state === "X" ? " " : "x";
  return `${source.slice(0, stateOffset)}${nextState}${source.slice(stateOffset + 1)}`;
}
