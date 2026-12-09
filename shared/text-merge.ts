import { diff } from "@codemirror/merge";

/** Merge exact base ranges; ambiguous changes leave both versions to the caller. */
export function mergeText(
  base: string,
  local: string,
  server: string,
): string | null {
  if (local === server || server === base) return local;
  if (local === base) return server;

  const changes = [local, server]
    .flatMap((text) =>
      diff(base, text, { scanLimit: 500 }).map((change) => ({
        from: change.fromA,
        to: change.toA,
        text: text.slice(change.fromB, change.toB),
      })),
    )
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const result: string[] = [];
  let previous: (typeof changes)[number] | undefined;
  let end = 0;
  for (const change of changes) {
    if (previous) {
      if (
        change.from === previous.from &&
        change.to === previous.to &&
        change.text === previous.text
      )
        continue;
      if (
        change.from < previous.to ||
        (change.from === previous.to &&
          (change.from === change.to || previous.from === previous.to))
      )
        return null;
    }
    result.push(base.slice(end, change.from), change.text);
    end = change.to;
    previous = change;
  }
  result.push(base.slice(end));
  return result.join("");
}

export function editAfterSave(
  submitted: string,
  current: string,
  canonical: string,
  merged: boolean,
): string | null {
  if (current === submitted) return canonical;
  return merged ? mergeText(submitted, current, canonical) : current;
}
