import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { en } from "./en";

async function load(stored: string | null, browser: string[]) {
  vi.resetModules();
  vi.spyOn(navigator, "languages", "get").mockReturnValue(browser);
  if (stored !== null) localStorage.setItem("slate.language.v1", stored);
  const { language, locale, loadLanguageSetting } = await import("./language");
  const { messages } = await import("./messages");
  return {
    language,
    locale,
    setting: loadLanguageSetting(),
    title: messages.settings.title,
  };
}

describe("display language", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  test.each([
    { stored: null, browser: ["ja-JP"], language: "ja", locale: "ja-JP" },
    { stored: null, browser: ["en-GB"], language: "en", locale: "en-GB" },
    { stored: null, browser: ["fr"], language: "en", locale: "en-US" },
    { stored: "en", browser: ["ja-JP"], language: "en", locale: "en-US" },
    { stored: "ja", browser: ["en-US"], language: "ja", locale: "ja-JP" },
    { stored: "xx", browser: ["ja"], language: "ja", locale: "ja" },
  ])(
    "uses $language for the setting $stored and the browser $browser",
    async ({ stored, browser, language, locale }) => {
      expect(await load(stored, browser)).toEqual({
        language,
        locale,
        setting: stored === "ja" || stored === "en" ? stored : "browser",
        title: language === "ja" ? "設定" : "Settings",
      });
    },
  );

  test("follows the browser when the stored setting cannot be read", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect((await load(null, ["ja"])).language).toBe("ja");
  });

  test("leaves no Japanese in the English text except the language label", () => {
    const left: string[] = [];
    const visit = (value: unknown, path: string) => {
      if (typeof value === "object" && value !== null)
        for (const key of Object.keys(value))
          visit((value as Record<string, unknown>)[key], `${path}.${key}`);
      else {
        const text =
          typeof value === "function"
            ? String(value(["a", "b"], "c", "d"))
            : String(value);
        if (/[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/.test(text))
          left.push(path);
      }
    };
    visit(en, "");
    expect(left).toEqual([".settings.languageTitle"]);
  });
});
