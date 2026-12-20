// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { StatusPage } from "./status-page";

describe("StatusPage", () => {
  test("explains every reported issue and offers the corresponding action", () => {
    const onOpenIssue = vi.fn();
    const onRefresh = vi.fn();
    const cases = [
      [
        "invalid_frontmatter",
        "broken.md",
        "文書先頭の属性が不正です",
        "YAML の構文を修正してください",
        "編集画面を開く",
      ],
      [
        "missing_timestamp",
        "missing.md",
        "作成日時・更新日時が不足しています",
        "管理日時の修復プレビュー",
        "属性を開く",
      ],
      [
        "broken_wikilink",
        "wiki.md",
        "Wiki リンクのリンク先が見つかりません",
        "本文のリンク先を修正するか",
        "リンク関係を開く",
      ],
      [
        "broken_markdown_link",
        "links.md",
        "Markdown リンクのリンク先が見つかりません",
        "本文のリンク先を修正するか",
        "リンク関係を開く",
      ],
      [
        "reference_history_unavailable",
        "",
        "添付ファイルの参照履歴を読み書きできません",
        "状態保存先の空き容量と読み書き権限",
        null,
      ],
      [
        "reference_source_too_complex",
        "complex.md",
        "リンクが多いため解析を完了できません",
        "文書を分割してから再確認",
        "編集画面を開く",
      ],
      [
        "reference_source_unreadable",
        "large.html",
        "添付の参照元をテキストとして読めません",
        "未参照ファイルの判定は保留",
        "ファイルを開く",
      ],
      [
        "symlink_unsupported",
        "shortcut",
        "シンボリックリンクを解析できません",
        "実体を Vault 内へコピー",
        null,
      ],
      [
        "unsupported_encoding",
        "legacy.txt",
        "文字コードに対応していません",
        "UTF-8 で保存してから再確認",
        "ファイルを開く",
      ],
      [
        "unsupported_path",
        "bad\\name.md",
        "ファイル名に使用できない文字があります",
        "Slate からはこのパスを開けません",
        null,
      ],
      [
        "vault_unavailable",
        "private",
        "ファイルまたはフォルダーを読み取れません",
        "対象の存在、読み取り権限、Vault の接続状態",
        null,
      ],
      [
        "new_server_issue",
        "future.md",
        "未対応の診断項目です",
        "診断コードを添えて管理者に確認",
        null,
      ],
    ] as const;
    const issues = cases.map(([code, path]) => ({ code, path }));
    render(
      <StatusPage
        scan={{
          status: "complete",
          progress: { completed: 12, total: 12 },
          issues,
          limitations: [],
          orphanAssets: [],
          orphanAnalysisComplete: true,
        }}
        onOpenIssue={onOpenIssue}
        onRefresh={onRefresh}
      />,
    );
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(issues.length);
    for (const [index, [code, path, title, help, action]] of cases.entries()) {
      const row = rows[index];
      if (!row) throw new Error("Missing diagnostic row");
      expect(row).toHaveTextContent(path || "Vault 全体");
      expect(
        within(row).getByText(title, { selector: "strong" }),
      ).toBeVisible();
      expect(row.querySelector("p")).toHaveTextContent(help);
      if (action) {
        fireEvent.click(within(row).getByRole("button", { name: action }));
        expect(onOpenIssue).toHaveBeenLastCalledWith({ code, path });
      } else {
        expect(within(row).queryByRole("button")).toBeNull();
      }
      if (code === "new_server_issue") {
        expect(within(row).getByText(code, { selector: "code" })).toBeVisible();
      }
    }
    expect(onOpenIssue).toHaveBeenCalledTimes(7);
    fireEvent.click(screen.getByRole("button", { name: "再確認" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  test("keeps a refresh failure visible alongside the previous results", () => {
    render(
      <StatusPage
        scan={{
          status: "complete",
          progress: { completed: 1, total: 1 },
          issues: [],
          limitations: [],
          orphanAssets: [],
          orphanAnalysisComplete: true,
        }}
        errorDetails="再確認してください。"
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "再確認してください。前回取得した結果を表示しています。",
    );
  });

  test("does not claim capabilities are available without measuring their state", () => {
    render(<StatusPage scan={null} />);
    expect(
      screen.queryByText("問題は見つかりませんでした。"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("スキャン状態を確認中")).toBeVisible();
  });
});
