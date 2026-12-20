import { expect, test } from "bun:test";
import {
  pickEnvironmentLanguage,
  pickLanguage,
  pickRequestLanguage,
} from "./language";

test.each([
  [["ja"], "ja"],
  [["ja-JP", "en-US"], "ja"],
  [["en-GB", "ja"], "en"],
  [["fr-FR", "ja"], "ja"],
  [["fr-FR", "de"], "en"],
  // A language whose code only starts with the same letters.
  [["jam", "enm"], "en"],
  [[], "en"],
] as const)("picks the first translated language of %j", (tags, expected) => {
  expect(pickLanguage(tags)).toBe(expected);
});

test.each([
  ["ja,en-US;q=0.9,en;q=0.8", "ja"],
  ["en-US,en;q=0.9,ja;q=0.8", "en"],
  ["en;q=0.5, ja-JP;q=0.9", "ja"],
  ["ja;q=0, fr", "en"],
  ["*", "en"],
  ["", "en"],
  [undefined, "en"],
] as const)("reads Accept-Language %j by preference", (header, expected) => {
  expect(pickRequestLanguage(header)).toBe(expected);
});

test.each([
  [{ LANG: "ja_JP.UTF-8" }, "ja"],
  [{ LANG: "ja_JP.eucJP@euro" }, "ja"],
  [{ LANG: "ja" }, "ja"],
  [{ LANG: "en_US.UTF-8" }, "en"],
  [{ LANG: "C" }, "en"],
  [{ LANG: "POSIX" }, "en"],
  [{ LANG: "C.UTF-8" }, "en"],
  [{}, "en"],
  [{ LANG: "" }, "en"],
  // LC_ALL wins over LC_MESSAGES, which wins over LANG.
  [{ LC_ALL: "en_US.UTF-8", LC_MESSAGES: "ja_JP", LANG: "ja_JP" }, "en"],
  [{ LC_ALL: "ja_JP.UTF-8", LANG: "en_US" }, "ja"],
  [{ LC_MESSAGES: "ja_JP.UTF-8", LANG: "en_US" }, "ja"],
  [{ LC_ALL: "", LC_MESSAGES: "", LANG: "ja_JP.UTF-8" }, "ja"],
  [{ LC_ALL: "C", LANG: "ja_JP.UTF-8" }, "en"],
  [{ LANG: "fr_FR.UTF-8" }, "en"],
  [{ LANG: "jam_XX" }, "en"],
] as const)("picks the language of the locale %j", (env, expected) => {
  expect(pickEnvironmentLanguage(env)).toBe(expected);
});
