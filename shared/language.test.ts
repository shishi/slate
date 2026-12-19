import { expect, test } from "bun:test";
import { pickLanguage, pickRequestLanguage } from "./language";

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
