import { expect, test } from "bun:test";
import { reportTiming } from "./test-timing";
import { mergeText } from "./text-merge";

test("composes independent character, line, and adjacent replacements", () => {
  expect(
    mergeText(
      "red apple and blue sky",
      "green apple and blue sky",
      "red apple and gray sky",
    ),
  ).toBe("green apple and gray sky");
  expect(
    mergeText(
      "first\nmiddle\nlast\n",
      "FIRST\nmiddle\nlast\n",
      "first\nmiddle\nLAST\n",
    ),
  ).toBe("FIRST\nmiddle\nLAST\n");
  expect(mergeText("abcd", "aBcd", "abCd")).toBe("aBCd");
});

test("rejects overlapping replacements and deletions without conflict markers", () => {
  expect(mergeText("abcdef", "aXXef", "abYYf")).toBeNull();
  expect(mergeText("abcdef", "abef", "abcXef")).toBeNull();
});

test("coalesces identical changes and rejects ambiguous insertion order", () => {
  expect(
    mergeText(
      "red apple and blue sky",
      "green apple and blue sky!",
      "green apple and gray sky",
    ),
  ).toBe("green apple and gray sky!");
  expect(mergeText("abc", "aXbc", "aYbc")).toBeNull();
  expect(mergeText("abc", "aXbc", "aBc")).toBeNull();
  expect(mergeText("abc", "abXc", "aBc")).toBeNull();
  expect(mergeText("base", "same", "same")).toBe("same");
  expect(mergeText("base", "base", "remote")).toBe("remote");
  expect(mergeText("base", "local", "base")).toBe("local");
});

test("preserves Unicode and newline boundaries and bounds divergent comparisons", () => {
  expect(
    mergeText(
      "\ufeff😀 red\r\n青 blue\r\n",
      "\ufeff😺 red\r\n青 blue\r\n",
      "\ufeff😀 red\r\n緑 blue\r\n",
    ),
  ).toBe("\ufeff😺 red\r\n緑 blue\r\n");
  const started = performance.now();
  expect(
    mergeText("a".repeat(100_000), "b".repeat(100_000), "c".repeat(100_000)),
  ).toBeNull();
  reportTiming("merge divergent text", performance.now() - started, 2_000);
});
