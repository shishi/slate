export type Language = "ja" | "en";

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
