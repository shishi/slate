export type Language = "ja" | "en";

/**
 * Kept apart from the layout state. Every open tab writes the whole layout
 * state, so a tab that still uses the old language would undo the change.
 * The server's /activity page reads the same key.
 */
export const LANGUAGE_KEY = "slate.language.v1";

/** The first language tag Slate has a translation for, or English. */
export function pickLanguage(tags: readonly string[]): Language {
  for (const tag of tags) {
    const primary = tag.trim().toLowerCase().split("-")[0];
    if (primary === "ja" || primary === "en") return primary;
  }
  return "en";
}

/** Reads an Accept-Language header in the order the browser prefers. */
export function pickRequestLanguage(header: string | undefined): Language {
  return pickLanguage(
    (header ?? "")
      .split(",")
      .map((part) => {
        const [tag = "", ...parameters] = part.split(";");
        const quality = parameters
          .map((parameter) => /^\s*q=([\d.]+)\s*$/i.exec(parameter)?.[1])
          .find((value) => value !== undefined);
        return { tag, quality: quality === undefined ? 1 : Number(quality) };
      })
      .filter(({ quality }) => quality > 0)
      .sort((left, right) => right.quality - left.quality)
      .map(({ tag }) => tag),
  );
}

/**
 * The language of a command-line program, from the first non-empty of LC_ALL,
 * LC_MESSAGES and LANG (such as ja_JP.UTF-8). Anything else, including C and
 * POSIX, is English.
 */
export function pickEnvironmentLanguage(
  env: Readonly<Record<string, string | undefined>>,
): Language {
  const locale = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find(
    (value) => value !== undefined && value !== "",
  );
  return pickLanguage([
    (locale ?? "").split(/[.@]/)[0]?.replace("_", "-") ?? "",
  ]);
}
