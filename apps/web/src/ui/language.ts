import { type Language, pickLanguage } from "../../../../shared/language";

export type LanguageSetting = "browser" | Language;

/**
 * Kept apart from the layout state. Every open tab writes the whole layout
 * state, so a tab that still uses the old language would undo the change.
 */
export const LANGUAGE_KEY = "slate.language.v1";

export function loadLanguageSetting(): LanguageSetting {
  try {
    const value = globalThis.localStorage.getItem(LANGUAGE_KEY);
    return value === "ja" || value === "en" ? value : "browser";
  } catch {
    return "browser";
  }
}

export function saveLanguageSetting(setting: LanguageSetting): void {
  if (setting === "browser") globalThis.localStorage.removeItem(LANGUAGE_KEY);
  else globalThis.localStorage.setItem(LANGUAGE_KEY, setting);
}

function browserLanguages(): readonly string[] {
  return globalThis.navigator?.languages ?? [];
}

export function resolveLanguage(setting: LanguageSetting): Language {
  return setting === "browser" ? pickLanguage(browserLanguages()) : setting;
}

/** Fixed until the page reloads, so that no screen mixes two languages. */
export const language = resolveLanguage(loadLanguageSetting());

/** Formats dates and numbers. Keeps the region of the browser's language. */
export const locale =
  browserLanguages().find(
    (tag) => tag.toLowerCase().split("-")[0] === language,
  ) ?? (language === "ja" ? "ja-JP" : "en-US");
