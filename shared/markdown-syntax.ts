import { hasControlCharacter } from "./vault-path";

export type WikiReference = {
  target: string;
  heading: string | null;
  alias: string | null;
};

export function parseWikiReference(source: string): WikiReference | null {
  if (!source || hasControlCharacter(source) || source.includes("\\")) {
    return null;
  }
  const separator = source.indexOf("|");
  const rawTarget = (
    separator >= 0 ? source.slice(0, separator) : source
  ).trim();
  const alias = separator >= 0 ? source.slice(separator + 1).trim() : null;
  if (separator >= 0 && !alias) return null;

  const headingSeparator = rawTarget.indexOf("#");
  const target = (
    headingSeparator >= 0 ? rawTarget.slice(0, headingSeparator) : rawTarget
  ).trim();
  const heading =
    headingSeparator >= 0 ? rawTarget.slice(headingSeparator + 1).trim() : null;
  if ((!target && !heading) || (headingSeparator >= 0 && !heading)) return null;
  return { alias, heading, target };
}

export function isEscapedAt(source: string, index: number): boolean {
  let backslashes = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && source[cursor] === "\\";
    cursor -= 1
  ) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}
