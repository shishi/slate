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

  test.each([
    [
      "block",
      "# keep\ntitle: Hello \nquoted: 'Keep \"quotes\"' # note\nupdated_at: old # timestamp\n",
      `# keep\ntitle: Hello \nquoted: 'Keep "quotes"' # note\nupdated_at: ${now.toISOString()} # timestamp\n`,
    ],
    [
      "flow",
      "{title: Hello , quoted: 'Keep \"quotes\"', updated_at: old} # note\n",
      `{title: Hello , quoted: 'Keep "quotes"', updated_at: ${now.toISOString()}} # note\n`,
    ],
  ])(
    "changes only managed values in a %s mapping",
    (_kind, yaml, expectedYaml) => {
      const source = `\ufeff--- \n${yaml}--- \nBody\n`;
      expect(applyManagedTimestamps(source, now, "lf", false)).toEqual({
        content: `\ufeff--- \n${expectedYaml}--- \nBody\n`,
      });
    },
  );

  test("preserves creation time when replacing the entire source without formatting other fields", () => {
    const previous = "---\ncreated_at: '2020-01-01T00:00:00Z'\n---\nold";
    const source = "---\ntitle: Hello \n---\nBody";
    expect(
      applyManagedTimestamps(source, now, "lf", false, {
        createdAtSource: previous,
      }).content,
    ).toBe(
      `---\ntitle: Hello \ncreated_at: '2020-01-01T00:00:00Z'\nupdated_at: ${now.toISOString()}\n---\nBody`,
    );
  });

  test("uses the server creation estimate even when the request contains another creation time", () => {
    const fallbackCreatedAt = "2020-01-01T00:00:00Z";
    const source = "---\ncreated_at: 2099-01-01\ntitle: Hello \n---\nBody";
    expect(
      applyManagedTimestamps(
        source,
        "2026-08-28T10:02:03.000+09:00",
        "lf",
        true,
        { createdAtSource: "old", fallbackCreatedAt },
      ).content,
    ).toBe(
      `---\ncreated_at: ${fallbackCreatedAt}\ntitle: Hello \nupdated_at: 2026-08-28T10:02:03.000+09:00\n---\nBody`,
    );
  });

  test.each([
    "created_at: null\n",
    "created_at: # keep\n",
    'created_at: &date "2020-01-01"\nalias: *date\n',
  ])("preserves an existing creation representation %s", (creation) => {
    const source = `---\n${creation}title: Hello \n---\nBody`;
    expect(
      applyManagedTimestamps(source, now, "lf", true, {
        createdAtSource: source,
      }).content,
    ).toBe(
      `---\n${creation}title: Hello \nupdated_at: ${now.toISOString()}\n---\nBody`,
    );
  });

  test("keeps a non-scalar creation value valid when the source is replaced", () => {
    const previous = "---\ncreated_at:\n  old: value\n---\nold";
    expect(
      applyManagedTimestamps(
        "---\ntitle: Hello \n---\nBody",
        now,
        "lf",
        false,
        { createdAtSource: previous },
      ).content,
    ).toBe(
      `---\ntitle: Hello \ncreated_at: { old: value }\nupdated_at: ${now.toISOString()}\n---\nBody`,
    );
  });

  test("stamps an implicit empty value in a flow mapping while adding creation time", () => {
    expect(
      applyManagedTimestamps("---\n{updated_at:} # keep\n---\nBody", now, "lf")
        .content,
    ).toBe(
      `---\n{updated_at: ${now.toISOString()}, created_at: ${now.toISOString()}} # keep\n---\nBody`,
    );
  });

  test.each([
    ["{updated_at}", `{updated_at: ${now.toISOString()}}`],
    [
      "{updated_at, title: hi}",
      `{updated_at: ${now.toISOString()}, title: hi}`,
    ],
  ])("stamps an implicit flow key %s", (yaml, expected) => {
    const source = `---\n${yaml}\n---\nBody`;
    expect(
      applyManagedTimestamps(source, now, "lf", false, {
        createdAtSource: source,
      }).content,
    ).toBe(`---\n${expected}\n---\nBody`);
  });

  test.each([false, true])(
    "keeps an implicit null creation value while stamping an implicit update (replace source: %s)",
    (replaceSource) => {
      const previous = "---\n{created_at, updated_at}\n---\nOld";
      const source = replaceSource ? "Body" : previous;
      expect(
        applyManagedTimestamps(source, now, "lf", false, {
          createdAtSource: previous,
        }).content,
      ).toBe(
        replaceSource
          ? `---\ncreated_at: null\nupdated_at: ${now.toISOString()}\n---\nBody`
          : `---\n{created_at, updated_at: ${now.toISOString()}}\n---\nOld`,
      );
    },
  );

  test("leaves a body edit untouched when the previous creation alias cannot be resolved", () => {
    const previous = "---\ncreated_at: *missing\n---\nOld";
    const source = "---\ncreated_at: *missing\n---\nNew";
    expect(
      applyManagedTimestamps(source, now, "lf", false, {
        createdAtSource: previous,
      }),
    ).toEqual({
      content: source,
      warning: "invalid_frontmatter",
    });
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
