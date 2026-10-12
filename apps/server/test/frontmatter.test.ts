import { describe, expect, test } from "bun:test";
import {
  applyManagedTimestamps,
  migrateManagedTimestampsToJst,
} from "../../../shared/frontmatter";

const now = new Date("2026-08-28T01:02:03.000Z");

test.each([
  ["2021-07-26 16:42:04Z", "2021-07-27T01:42:04.000+09:00"],
  ["2025-06-15 04:00:05", "2025-06-15T04:00:05.000+09:00"],
  ["2025-08-02", "2025-08-02T00:00:00.000+09:00"],
])(
  "migrates legacy creation %s while preserving the document",
  (created, expected) => {
    const source = `\ufeff---\r\n# note\r\ntitle: sample\r\ncreated: ${created}\r\nupdated: 2026-04-28T16:34\r\n---\r\nBody\r\n`;
    const migrated = migrateManagedTimestampsToJst(source, "crlf");
    expect(migrated).toContain(`created_at: ${expected}\r\n`);
    expect(migrated).toContain("updated_at: 2026-04-28T16:34:00.000+09:00\r\n");
    expect(migrated).not.toMatch(/^(created|updated):/m);
    expect(migrated).toStartWith("\ufeff---\r\n# note\r\ntitle: sample\r\n");
    expect(migrated).toEndWith("---\r\nBody\r\n");
    expect(migrateManagedTimestampsToJst(migrated, "crlf")).toBe(migrated);
  },
);

test("uses the original creation and latest update when legacy and managed values coexist", () => {
  const migrated = migrateManagedTimestampsToJst(
    "---\ncreated: 2021-11-02 09:39:25Z\nupdated: 2026-10-03T17:11\ncreated_at: 2026-10-12T05:38:58.842Z\nupdated_at: 2026-10-12T05:39:09.209Z\n---\nBody\n",
    "lf",
  );
  expect(migrated).toContain("created_at: 2021-11-02T18:39:25.000+09:00");
  expect(migrated).toContain("updated_at: 2026-10-12T14:39:09.209+09:00");
});

test("converts managed UTC values without changing their instants", () => {
  const migrated = migrateManagedTimestampsToJst(
    "---\ncreated_at: 2026-10-10T16:34:34.678Z\nupdated_at: 2026-10-10T16:56:08.768Z\n---\nBody\n",
    "lf",
  );
  expect(migrated).toContain("created_at: 2026-10-11T01:34:34.678+09:00");
  expect(migrated).toContain("updated_at: 2026-10-11T01:56:08.768+09:00");
});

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
