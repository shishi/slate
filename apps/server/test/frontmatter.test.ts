import { describe, expect, test } from "bun:test";
import { applyManagedTimestamps } from "../../../shared/frontmatter";

const now = new Date("2026-08-28T01:02:03.000Z");

describe("managed Markdown timestamps", () => {
  test("adds created_at and updated_at when frontmatter is absent", () => {
    const result = applyManagedTimestamps("# Note\n", now, "lf");

    expect(result.content).toContain("created_at: 2026-08-28T01:02:03.000Z");
    expect(result.content).toContain("updated_at: 2026-08-28T01:02:03.000Z");
  });

  test("preserves existing timezone-less created_at", () => {
    const result = applyManagedTimestamps(
      "---\ncreated_at: 2026-08-27T10:20:30\ntitle: Day\n---\nBody\n",
      now,
      "lf",
    );

    expect(result.content).toContain("created_at: 2026-08-27T10:20:30");
    expect(result.content).toContain("updated_at: 2026-08-28T01:02:03.000Z");
  });

  test("leaves invalid YAML untouched with a stable warning", () => {
    const invalidSource = "---\ntitle: [unterminated\n---\nBody\n";
    const result = applyManagedTimestamps(invalidSource, now, "lf");

    expect(result.content).toBe(invalidSource);
    expect(result.warning).toBe("invalid_frontmatter");
  });

  test("leaves an unclosed opening delimiter untouched", () => {
    const source = "---\ntitle: unfinished\nBody\n";
    expect(applyManagedTimestamps(source, now, "lf")).toEqual({
      content: source,
      warning: "invalid_frontmatter",
    });
  });

  test("preserves BOM, comments, unknown properties, ordering, and CRLF", () => {
    const source =
      "\ufeff---\r\n# keep this comment\r\ncustom: yes\r\ncreated_at: 2020-01-01T00:00:00Z\r\n---\r\nBody\r\n";
    const result = applyManagedTimestamps(source, now, "crlf");

    expect(
      result.content.startsWith(
        "\ufeff---\r\n# keep this comment\r\ncustom: yes\r\ncreated_at: 2020-01-01T00:00:00Z",
      ),
    ).toBe(true);
    expect(result.content).toContain(
      "updated_at: 2026-08-28T01:02:03.000Z\r\n",
    );
    expect(result.content).toContain("---\r\nBody\r\n");
  });
});
