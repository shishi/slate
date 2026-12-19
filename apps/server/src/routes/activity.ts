import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { html } from "hono/html";
import { z } from "zod";
import type { Ledger } from "../storage/ledger";

const sourceNames = { web: "Web・HTTP API", mcp: "MCP", other: "その他・不明" };
const kindNames = {
  read: "閲覧・一覧取得",
  search: "検索",
  create: "作成",
  save: "保存",
  upload: "アップロード",
  move: "移動・改名",
  duplicate: "複製",
  trash: "ごみ箱へ移動",
  restore: "復元",
  delete: "完全削除",
  undo: "取り消し",
  repair: "修復",
  preview: "変更前の確認",
  conflict: "競合の整理",
  other: "その他",
};
const operationNames = {
  web: {
    save: ["save", "保存"],
    "save-batch": ["save", "一括保存"],
    "create-file": ["create", "ファイル作成"],
    "create-directory": ["create", "フォルダー作成"],
    upload: ["upload", "アップロード"],
    "upload-batch": ["upload", "一括アップロード"],
    "upload-batch-file": ["upload", "一括アップロード"],
    move: ["move", "移動・改名"],
    "move-batch": ["move", "一括移動・改名"],
    duplicate: ["duplicate", "複製"],
    "duplicate-batch": ["duplicate", "一括複製"],
    trash: ["trash", "ごみ箱へ移動"],
    "trash-batch": ["trash", "ごみ箱へ一括移動"],
    "restore-trash": ["restore", "ごみ箱から復元"],
    "restore-revision": ["restore", "以前の版へ復元"],
    "purge-trash": ["delete", "ごみ箱から完全削除"],
    undo: ["undo", "操作の取り消し"],
    "link-repair": ["repair", "リンクの修復"],
    "timestamp-repair": ["repair", "日時情報の修復"],
  },
  mcp: {
    list_files: ["read", "ファイル一覧の取得"],
    read_file: ["read", "ファイルの読み取り"],
    read_display_text: ["read", "表示テキストの読み取り"],
    get_html_dependencies: ["read", "HTML依存ファイルの取得"],
    get_frontmatter: ["read", "文書属性の取得"],
    get_links: ["read", "リンク情報の取得"],
    list_revisions: ["read", "保存履歴一覧の取得"],
    read_revision: ["read", "以前の版の読み取り"],
    list_trash: ["read", "ごみ箱一覧の取得"],
    list_conflicts: ["read", "競合一覧の取得"],
    list_orphan_assets: ["read", "未参照アセット一覧の取得"],
    "resources/read": ["read", "リソースの読み取り"],
    search: ["search", "全文検索"],
    find_link_repairs: ["search", "リンク修復候補の検索"],
    create_file: ["create", "ファイル作成"],
    create_directory: ["create", "フォルダー作成"],
    save_text: ["save", "保存"],
    confirm_save_batch: ["save", "一括保存の実行"],
    create_upload_url: ["upload", "アップロードURLの発行"],
    upload_file: ["upload", "アップロード"],
    confirm_move: ["move", "移動・改名の実行"],
    confirm_duplicate: ["duplicate", "複製の実行"],
    confirm_trash: ["trash", "ごみ箱への移動を実行"],
    confirm_restore_trash: ["restore", "ごみ箱からの復元を実行"],
    confirm_restore_revision: ["restore", "以前の版への復元を実行"],
    confirm_link_repair: ["repair", "リンク修復の実行"],
    confirm_discard_conflicts: ["conflict", "競合記録の破棄"],
    preview_save_batch: ["preview", "一括保存の事前確認"],
    preview_duplicate: ["preview", "複製の事前確認"],
    preview_move: ["preview", "移動・改名の事前確認"],
    preview_trash: ["preview", "ごみ箱移動の事前確認"],
    preview_restore_trash: ["preview", "ごみ箱からの復元の事前確認"],
    preview_restore_revision: ["preview", "以前の版への復元の事前確認"],
    preview_link_repair: ["preview", "リンク修復の事前確認"],
    preview_discard_conflicts: ["preview", "競合記録破棄の事前確認"],
  },
} as const satisfies Record<
  "web" | "mcp",
  Record<string, readonly [keyof typeof kindNames, string]>
>;
const operations = new Map(
  Object.entries(operationNames).flatMap(([source, names]) =>
    Object.entries(names).map(
      ([tool, [kind, label]]) =>
        [
          tool,
          { source: source as keyof typeof sourceNames, kind, label },
        ] as const,
    ),
  ),
);

const activityRoute = createRoute({
  method: "get",
  path: "/api/v1/activity",
  request: {
    query: z.object({
      beforeId: z.coerce.number().int().positive().optional(),
    }),
  },
  responses: {
    200: {
      description:
        "Browser mutation and MCP audit metadata, newest first, 100 records per page",
      content: {
        "application/json": {
          schema: z
            .object({
              entries: z.array(
                z.object({
                  id: z.number().int(),
                  occurredAt: z.string().datetime(),
                  client: z.string(),
                  operationId: z.string().nullable().optional(),
                  tool: z.string(),
                  target: z.string(),
                  success: z.boolean(),
                  revision: z.string().nullable().optional(),
                }),
              ),
              nextCursor: z.number().int().optional(),
            })
            .openapi("McpActivityResponse"),
        },
      },
    },
    400: {
      description: "Invalid cursor",
      content: {
        "application/json": { schema: z.object({ code: z.string() }) },
      },
    },
    503: {
      description: "Audit storage unavailable",
      content: {
        "application/json": { schema: z.object({ code: z.string() }) },
      },
    },
  },
});

export function registerActivityRoutes(
  app: OpenAPIHono,
  ledger?: Ledger,
): void {
  app.get("/activity", (context) => {
    context.header("Cache-Control", "no-store");
    context.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
    );
    if (!ledger) return context.text("操作記録を取得できません。", 503);
    const query = z
      .object({
        beforeId: z.coerce.number().int().positive().optional(),
        embedded: z.literal("1").optional(),
        source: z.enum(["", "web", "mcp", "other"]).default(""),
        kind: z
          .string()
          .default("")
          .refine((value) => value === "" || Object.hasOwn(kindNames, value)),
      })
      .safeParse(context.req.query());
    if (!query.success)
      return context.text("記録のページ指定が不正です。", 400);
    // Retention is capped at 10,000 records. Filter before applying the page cursor.
    const retained = ledger.listMcpAudit(10000);
    const filtered = retained
      .map((entry) => ({
        ...entry,
        ...(operations.get(entry.tool) ?? {
          source: "other" as const,
          kind: "other" as const,
          label: "未分類の操作",
        }),
      }))
      .filter(
        (entry) =>
          (!query.data.source || entry.source === query.data.source) &&
          (!query.data.kind || entry.kind === query.data.kind),
      );
    const records = filtered
      .filter(
        (entry) =>
          query.data.beforeId === undefined || entry.id < query.data.beforeId,
      )
      .slice(0, 101);
    const entries = records.slice(0, 100);
    const embedded = query.data.embedded === "1";
    const params = new URLSearchParams();
    if (embedded) params.set("embedded", "1");
    if (query.data.source) params.set("source", query.data.source);
    if (query.data.kind) params.set("kind", query.data.kind);
    const latestUrl = `/activity${params.size ? `?${params}` : ""}`;
    params.set("beforeId", String(entries.at(-1)?.id));
    const olderUrl = `/activity?${params}`;
    const clearUrl = embedded ? "/activity?embedded=1" : "/activity";
    return context.html(html`<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>アクティビティ — Slate</title>
<style>
:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}body{max-width:70rem;margin:0 auto;padding:1rem}header,nav{display:flex;gap:1rem;align-items:center;flex-wrap:wrap}h1{font-size:1.4rem;margin:0}a{color:light-dark(#174ea6,#a8c7fa)}ol{list-style:none;padding:0}li{border:1px solid light-dark(#ccc,#555);border-radius:.5rem;padding:.75rem;margin:.75rem 0;overflow-wrap:anywhere}h2{font-size:1rem;margin:0 0 .25rem}.summary{display:flex;gap:.75rem;flex-wrap:wrap}time,.client,details{font-size:.875rem}details{margin-top:.5rem}dt{font-weight:600}dd{margin:0 0 .5rem}nav a{padding:.5rem 0}.scope{font-size:.875rem}
.embedded{color-scheme:dark;color:#e1e0e6;background:#28282d;padding:.25rem}
.filters{display:flex;gap:.75rem;align-items:end;flex-wrap:wrap;margin:.75rem 0}.filters label{display:grid;gap:.25rem;flex:1 1 10rem;min-width:0}.filters select,.filters button{font:inherit;padding:.4rem;max-width:100%}.filters button{cursor:pointer}.source{font-weight:600}.client{color:light-dark(#555,#b8b8c2)}
</style></head><body class="${embedded ? "embedded" : ""}">
<header>${embedded ? "" : html`<h1>アクティビティ</h1>`}<span>対象 ${filtered.length}件・このページ ${entries.length}件</span>${embedded ? "" : html`<a href="/">Slateへ戻る</a>`}</header>
<form class="filters" action="/activity" method="get">
${embedded ? html`<input type="hidden" name="embedded" value="1">` : ""}
<label>実行元<select name="source"><option value="">すべて</option>${Object.entries(sourceNames).map(([value, label]) => html`<option value="${value}"${value === query.data.source ? html` selected` : ""}>${label}</option>`)}</select></label>
<label>操作種別<select name="kind"><option value="">すべて</option>${Object.entries(kindNames).map(([value, label]) => html`<option value="${value}"${value === query.data.kind ? html` selected` : ""}>${label}</option>`)}</select></label>
<button type="submit">絞り込む</button><a href="${clearUrl}">解除</a></form>
<nav aria-label="記録のページ"><a href="${latestUrl}">最新の記録を表示</a>${records.length > 100 ? html`<a href="${olderUrl}">古い記録</a>` : ""}</nav>
<p class="scope">実行元は操作の経路、クライアントは利用したアプリなどの名前です。「変更前の確認」は実行前のプレビューです。本文は記録しません。</p>
${entries.length === 0 ? html`<p>${retained.length === 0 ? "記録はまだありません。" : filtered.length === 0 ? "条件に一致する記録はありません。" : "このページの記録はありません。"}</p>` : html`<ol aria-label="操作記録">${entries.map((entry) => html`<li data-record-id="${entry.id}"><h2>${entry.target}</h2><div class="summary"><span class="source">${sourceNames[entry.source]}</span><span>${entry.label}</span><span>${entry.success ? "成功" : "失敗"}</span><time datetime="${entry.occurredAt}">${new Date(entry.occurredAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })} JST</time></div><div class="client">クライアント：${entry.client}</div><details><summary>記録の詳細</summary><dl><dt>操作コード</dt><dd>${entry.tool}</dd><dt>操作ID</dt><dd>${entry.operationId ?? "—"}</dd><dt>生成リビジョン</dt><dd>${entry.revision ?? "—"}</dd></dl></details></li>`)}</ol>`}
</body></html>`);
  });
  app.openapi(activityRoute, (context) => {
    context.header("Cache-Control", "no-store");
    if (!ledger) return context.json({ code: "activity_unavailable" }, 503);
    const records = ledger.listMcpAudit(
      101,
      context.req.valid("query").beforeId,
    );
    const entries = records.slice(0, 100);
    return context.json(
      {
        entries,
        ...(records.length > 100 ? { nextCursor: entries.at(-1)?.id } : {}),
      },
      200,
    );
  });
}
