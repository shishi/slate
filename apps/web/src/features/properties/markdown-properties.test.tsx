// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { NetworkError, PendingMutationError } from "../../api/client";
import { parseFrontmatterProperties } from "./frontmatter-properties";
import { ManagedTimestamps, MarkdownProperties } from "./markdown-properties";

function StatefulProperties({ initialSource }: { initialSource: string }) {
  const [source, setSource] = useState(initialSource);
  return (
    <>
      <MarkdownProperties onChange={setSource} source={source} />
      <output aria-label="現在のMarkdownソース">{source}</output>
    </>
  );
}

function propertyRegion(key: string): HTMLElement {
  return screen.getByRole("region", { name: `属性 ${key}` });
}

describe("MarkdownProperties", () => {
  test("keeps an unconfirmed timestamp repair distinct from a failed preview", async () => {
    const user = userEvent.setup();
    render(
      <MarkdownProperties
        source="# Note\n"
        onChange={vi.fn()}
        onPreviewTimestampRepair={async () => ({
          path: "note.md",
          baseRevision: "before",
          confirmationId: "token",
          expiresAt: "2099-01-01T00:00:00Z",
          content: "# repaired\n",
          estimates: [],
        })}
        onRepairTimestamps={async () => {
          throw new PendingMutationError("retained-repair");
        }}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "管理日時の修復プレビュー" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "確認した推定値で修復" }),
    );
    expect(
      await screen.findByText(/操作の結果を確認できていません/),
    ).toBeVisible();
    expect(
      screen.queryByText(/プレビューからやり直してください/),
    ).not.toBeInTheDocument();
  });
  test("reports an unconfirmed shared type when the save response is lost", async () => {
    const setPropertyType = vi
      .fn()
      .mockRejectedValue(new NetworkError(new TypeError("offline")));
    render(
      <MarkdownProperties
        source={"---\ntitle: Hello\n---\n"}
        onChange={vi.fn()}
        api={{ getPropertyTypes: async () => ({}), setPropertyType }}
      />,
    );
    const select = await screen.findByRole("combobox", { name: "Vault共通型" });
    fireEvent.change(select, { target: { value: "text" } });
    expect(
      await screen.findByText(
        "共通型の保存結果を確認できませんでした。接続が戻ったら現在の型を確認し、必要なら設定し直してください。",
      ),
    ).toBeVisible();
    expect(select).toBeEnabled();
    expect(setPropertyType).toHaveBeenCalledWith("title", "text");
  });

  test("reports an unconfirmed shared type after its property is renamed", async () => {
    let fail: (cause: Error) => void = () => {};
    const setPropertyType = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = reject;
        }),
    );
    function Harness() {
      const [source, setSource] = useState("---\ntitle: Old\n---\n");
      return (
        <MarkdownProperties
          api={{ getPropertyTypes: async () => ({}), setPropertyType }}
          onChange={setSource}
          source={source}
        />
      );
    }
    render(<Harness />);
    const title = propertyRegion("title");
    fireEvent.change(
      await screen.findByRole("combobox", { name: "Vault共通型" }),
      { target: { value: "text" } },
    );
    expect(setPropertyType).toHaveBeenCalled();
    fireEvent.change(within(title).getByLabelText("属性名"), {
      target: { value: "subject" },
    });
    fireEvent.click(
      within(title).getByRole("button", { name: "属性名を変更" }),
    );
    expect(propertyRegion("subject")).toBeVisible();
    fail(new NetworkError(new TypeError("offline")));
    expect(
      await screen.findByText(/共通型の保存結果を確認できませんでした。/),
    ).toBeVisible();
  });

  test("keeps focus while typing successive characters into a list item", async () => {
    render(<StatefulProperties initialSource={"---\ntags: [one]\n---\n"} />);
    const input = screen.getByRole("textbox", { name: "項目 1" });
    await userEvent.type(input, "abc");
    expect(screen.getByRole("textbox", { name: "項目 1" })).toHaveValue(
      "oneabc",
    );
    expect(input).toHaveFocus();
  });

  test("renders managed timestamps separately from editable properties while keeping stored offsets", () => {
    const source = `---
created_at: "2026-08-28T00:00:00Z"
updated_at: "2026-08-29T01:02:03+09:00"
title: Hello
count: 2.5
enabled: true
due: 2026-09-01
meeting: "2026-09-01T10:30:00+09:00"
related: "[[Folder/Note|Alias]]"
tags: [one, 3, false]
nested:
  child: value
---
Body
`;

    render(
      <>
        <ManagedTimestamps source={source} />
        <MarkdownProperties onChange={vi.fn()} source={source} />
      </>,
    );

    expect(
      within(propertyRegion("title")).getByRole("textbox", { name: "値" }),
    ).toHaveValue("Hello");
    expect(
      within(propertyRegion("count")).getByRole("spinbutton", {
        name: "値",
      }),
    ).toHaveValue(2.5);
    expect(
      within(propertyRegion("enabled")).getByRole("checkbox", {
        name: "値",
      }),
    ).toBeChecked();
    expect(within(propertyRegion("due")).getByLabelText("値")).toHaveAttribute(
      "type",
      "date",
    );
    expect(
      within(propertyRegion("meeting")).getByRole("textbox", {
        name: "値",
      }),
    ).toHaveValue("2026-09-01T10:30:00+09:00");
    expect(
      within(propertyRegion("related")).getByRole("textbox", {
        name: "値",
      }),
    ).toHaveValue("[[Folder/Note|Alias]]");

    const tags = propertyRegion("tags");
    expect(within(tags).getByRole("textbox", { name: "項目 1" })).toHaveValue(
      "one",
    );
    expect(
      within(tags).getByRole("spinbutton", { name: "項目 2" }),
    ).toHaveValue(3);
    expect(
      within(tags).getByRole("checkbox", { name: "項目 3" }),
    ).not.toBeChecked();

    const timestamps = screen.getByLabelText("管理日時");
    expect(timestamps).toHaveTextContent("作成日時2026-08-28 00:00:00 Z");
    expect(timestamps).toHaveTextContent("更新日時2026-08-29 01:02:03 +09:00");
    expect(timestamps.querySelector("time")).toHaveAttribute(
      "datetime",
      "2026-08-28T00:00:00Z",
    );
    expect(timestamps.querySelector("input, button, select")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "属性 created_at" }),
    ).toBeNull();
    expect(
      screen.queryByRole("region", { name: "属性 updated_at" }),
    ).toBeNull();
    const unsupported = propertyRegion("nested");
    expect(
      within(unsupported).getByLabelText("読み取り専用のYAML"),
    ).toHaveTextContent("child: value");
    expect(within(unsupported).queryByRole("button")).toBeNull();
  });

  test("shows missing and invalid timestamps without inventing dates", () => {
    const view = render(<ManagedTimestamps source="# Body\n" />);
    expect(screen.getAllByText("未設定")).toHaveLength(2);
    view.rerender(
      <ManagedTimestamps
        source={"---\ncreated_at: invalid\nupdated_at: [one]\n---\n"}
      />,
    );
    expect(screen.getAllByText("日時が不正です")).toHaveLength(2);
    view.rerender(<ManagedTimestamps source={"---\nbroken: [one\n---\n"} />);
    expect(screen.getAllByText("YAMLが不正です")).toHaveLength(2);
    expect(screen.getByLabelText("管理日時").querySelector("time")).toBeNull();
  });

  test("adds the first explicitly typed property without fabricating managed timestamps", () => {
    render(<StatefulProperties initialSource={"# Body\n"} />);

    expect(
      screen.getByText(
        "created_at と updated_at が未設定です。更新日時は編集時に記録し、不足している作成日時はオンライン保存時に推定します。",
      ),
    ).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "新しい属性名" }), {
      target: { value: "title" },
    });
    fireEvent.change(
      screen.getByRole("combobox", { name: "新しい属性の種類" }),
      {
        target: { value: "text" },
      },
    );
    fireEvent.change(screen.getByRole("textbox", { name: "新しい属性の値" }), {
      target: { value: "Hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "属性を追加" }));

    const output = screen.getByLabelText("現在のMarkdownソース");
    expect(output).toHaveTextContent("title: Hello");
    expect(output).not.toHaveTextContent("created_at");
    expect(output).not.toHaveTextContent("updated_at");
  });

  test("falls back to text for a valid year-zero date that native date inputs cannot represent", () => {
    render(
      <MarkdownProperties
        onChange={vi.fn()}
        source={"---\nancient: 0000-02-29\nnormal: 2026-09-01\n---\n"}
      />,
    );

    const ancient = within(propertyRegion("ancient")).getByRole("textbox", {
      name: "値",
    });
    expect(ancient).toHaveAttribute("type", "text");
    expect(ancient).toHaveValue("0000-02-29");
    const normal = within(propertyRegion("normal")).getByLabelText("値");
    expect(normal).toHaveAttribute("type", "date");
    expect(normal).toHaveValue("2026-09-01");
  });

  test("edits scalars and list items without silently converting their inferred kinds", () => {
    const source = `---
title: Hello
count: 2
enabled: true
due: 2026-09-01
meeting: "2026-09-01T10:30:00+09:00"
related: "[[Folder/Note]]"
tags: [one, 3]
---
Body
`;
    render(<StatefulProperties initialSource={source} />);

    fireEvent.change(
      within(propertyRegion("title")).getByRole("textbox", { name: "値" }),
      { target: { value: "World" } },
    );
    expect(screen.getByLabelText("現在のMarkdownソース")).toHaveTextContent(
      "title: World",
    );

    const count = within(propertyRegion("count")).getByRole("spinbutton", {
      name: "値",
    });
    fireEvent.change(count, { target: { value: "" } });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "有限の数値を入力してください。",
    );
    expect(screen.getByLabelText("現在のMarkdownソース")).toHaveTextContent(
      "count: 2",
    );
    fireEvent.change(count, { target: { value: "4.5" } });

    fireEvent.click(
      within(propertyRegion("enabled")).getByRole("checkbox", {
        name: "値",
      }),
    );
    fireEvent.change(within(propertyRegion("due")).getByLabelText("値"), {
      target: { value: "2026-09-02" },
    });
    const meeting = within(propertyRegion("meeting")).getByRole("textbox", {
      name: "値",
    });
    fireEvent.change(meeting, {
      target: { value: "2026-09-02T11:45:00" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "入力値の種類を維持できないため変更しませんでした。",
    );
    expect(meeting).toHaveValue("2026-09-01T10:30:00+09:00");
    fireEvent.change(meeting, {
      target: { value: "2026-09-02T11:45:00+09:00" },
    });
    const related = within(propertyRegion("related")).getByRole("textbox", {
      name: "値",
    });
    fireEvent.change(related, { target: { value: "[[|Broken]]" } });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "入力値の種類を維持できないため変更しませんでした。",
    );
    expect(related).toHaveValue("[[Folder/Note]]");
    fireEvent.change(related, { target: { value: "[[Folder/Other]]" } });
    fireEvent.change(
      within(propertyRegion("tags")).getByRole("textbox", {
        name: "項目 1",
      }),
      { target: { value: "two" } },
    );

    const tags = propertyRegion("tags");
    fireEvent.change(
      within(tags).getByRole("combobox", { name: "追加する項目の種類" }),
      { target: { value: "number" } },
    );
    fireEvent.change(
      within(tags).getByRole("spinbutton", { name: "追加する項目の値" }),
      { target: { value: "7" } },
    );
    fireEvent.click(within(tags).getByRole("button", { name: "項目を追加" }));
    fireEvent.click(
      within(propertyRegion("tags")).getByRole("button", {
        name: "項目 2を削除",
      }),
    );

    const model = parseFrontmatterProperties(
      screen.getByLabelText("現在のMarkdownソース").textContent ?? "",
    );
    expect(model).toMatchObject({
      status: "valid",
      properties: [
        { key: "title", kind: "text", value: "World" },
        { key: "count", kind: "number", value: 4.5 },
        { key: "enabled", kind: "boolean", value: false },
        { key: "due", kind: "date", value: "2026-09-02" },
        {
          key: "meeting",
          kind: "datetime",
          value: "2026-09-02T11:45:00+09:00",
        },
        { key: "related", kind: "link", value: "[[Folder/Other]]" },
        {
          key: "tags",
          kind: "list",
          items: [
            { kind: "text", value: "two" },
            { kind: "number", value: 7 },
          ],
        },
      ],
    });
  });

  test("renames and deletes only after explicit actions and surfaces typed refusals", () => {
    render(
      <StatefulProperties
        initialSource={"---\ntitle: Hello\nother: keep\n---\n"}
      />,
    );

    const title = propertyRegion("title");
    fireEvent.change(within(title).getByRole("textbox", { name: "属性名" }), {
      target: { value: "other" },
    });
    fireEvent.click(
      within(title).getByRole("button", { name: "属性名を変更" }),
    );
    expect(within(title).getByRole("alert")).toHaveTextContent(
      "同じ名前の属性がすでにあります。",
    );

    fireEvent.change(within(title).getByRole("textbox", { name: "属性名" }), {
      target: { value: "heading" },
    });
    fireEvent.click(
      within(title).getByRole("button", { name: "属性名を変更" }),
    );
    const heading = propertyRegion("heading");
    expect(heading).toBeVisible();
    fireEvent.click(
      within(heading).getByRole("button", { name: "属性を削除" }),
    );
    expect(screen.queryByRole("region", { name: "属性 heading" })).toBeNull();
  });

  test("reacts to current unsaved source and blocks every mutation for invalid YAML", () => {
    const onChange = vi.fn();
    const view = render(
      <MarkdownProperties
        onChange={onChange}
        source={"---\ntitle: First\n---\n"}
      />,
    );

    view.rerender(
      <MarkdownProperties
        onChange={onChange}
        source={"---\ntitle: Second\n---\n"}
      />,
    );
    expect(
      within(propertyRegion("title")).getByRole("textbox", { name: "値" }),
    ).toHaveValue("Second");

    view.rerender(
      <MarkdownProperties
        onChange={onChange}
        source={"---\nbroken: [one\n---\n"}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "3行1列のYAMLが不正です。本文を修正してください。",
    );
    expect(screen.queryByRole("button", { name: /追加|変更|削除/ })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
