import { describe, expect, test } from "vitest";
import { toggleMarkdownTask } from "./markdown-task";

describe("toggleMarkdownTask", () => {
  test.each([
    ["- [ ] a", 0, "- [x] a"],
    ["- [x] a", 0, "- [ ] a"],
    ["- [X] a", 0, "- [ ] a"],
    ["* [ ] a", 0, "* [x] a"],
    ["+ [x] a", 0, "+ [ ] a"],
    ["- [\t] a", 0, "- [x] a"],
    ["-   [ ] a", 0, "-   [x] a"],
    ["1. [ ] a", 0, "1. [x] a"],
    ["12) [x] a", 0, "12) [ ] a"],
    ["- [ ] a\n  - [ ] b", 10, "- [ ] a\n  - [x] b"],
    ["> - [ ] a", 2, "> - [x] a"],
    ["- [x] a\r\n- [ ] b\r\n", 9, "- [x] a\r\n- [x] b\r\n"],
  ])(
    "flips the task marker of the list item at the offset",
    (source, offset, expected) => {
      expect(toggleMarkdownTask(source, offset)).toBe(expected);
    },
  );

  test.each([
    ["- a", 0],
    ["- [ ] a", 2],
    ["- [y] a", 0],
    ['<li class="task-list-item"><input type="checkbox"> a</li>', 0],
    ["- [ ] a", -1],
    ["- [ ] a", 7],
  ])(
    "refuses a list item that does not start with a task marker",
    (source, offset) => {
      expect(toggleMarkdownTask(source, offset)).toBeNull();
    },
  );
});
