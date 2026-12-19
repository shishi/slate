import { createHash } from "node:crypto";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { html, raw } from "hono/html";
import { z } from "zod";
import {
  LANGUAGE_KEY,
  type Language,
  pickRequestLanguage,
} from "../../../../shared/language";
import type { Ledger } from "../storage/ledger";

const sourceNames = {
  web: { ja: "Web・HTTP API", en: "Web or HTTP API" },
  mcp: { ja: "MCP", en: "MCP" },
  other: { ja: "その他・不明", en: "Other or unknown" },
};
const kindNames = {
  read: { ja: "閲覧・一覧取得", en: "Read or list" },
  search: { ja: "検索", en: "Search" },
  create: { ja: "作成", en: "Create" },
  save: { ja: "保存", en: "Save" },
  upload: { ja: "アップロード", en: "Upload" },
  move: { ja: "移動・改名", en: "Move or rename" },
  duplicate: { ja: "複製", en: "Duplicate" },
  trash: { ja: "ごみ箱へ移動", en: "Move to trash" },
  restore: { ja: "復元", en: "Restore" },
  delete: { ja: "完全削除", en: "Delete permanently" },
  undo: { ja: "取り消し", en: "Undo" },
  repair: { ja: "修復", en: "Repair" },
  preview: { ja: "変更前の確認", en: "Preview" },
  conflict: { ja: "競合の整理", en: "Conflict cleanup" },
  other: { ja: "その他", en: "Other" },
};
const operationNames = {
  web: {
    save: ["save", { ja: "保存", en: "Save" }],
    "save-batch": ["save", { ja: "一括保存", en: "Save several files" }],
    "create-file": ["create", { ja: "ファイル作成", en: "Create file" }],
    "create-directory": [
      "create",
      { ja: "フォルダー作成", en: "Create folder" },
    ],
    upload: ["upload", { ja: "アップロード", en: "Upload" }],
    "upload-batch": [
      "upload",
      { ja: "一括アップロード", en: "Upload several files" },
    ],
    "upload-batch-file": [
      "upload",
      { ja: "一括アップロード", en: "Upload several files" },
    ],
    move: ["move", { ja: "移動・改名", en: "Move or rename" }],
    "move-batch": [
      "move",
      { ja: "一括移動・改名", en: "Move or rename several items" },
    ],
    duplicate: ["duplicate", { ja: "複製", en: "Duplicate" }],
    "duplicate-batch": [
      "duplicate",
      { ja: "一括複製", en: "Duplicate several items" },
    ],
    trash: ["trash", { ja: "ごみ箱へ移動", en: "Move to trash" }],
    "trash-batch": [
      "trash",
      { ja: "ごみ箱へ一括移動", en: "Move several items to trash" },
    ],
    "restore-trash": [
      "restore",
      { ja: "ごみ箱から復元", en: "Restore from trash" },
    ],
    "restore-revision": [
      "restore",
      { ja: "以前の版へ復元", en: "Restore an earlier revision" },
    ],
    "purge-trash": [
      "delete",
      { ja: "ごみ箱から完全削除", en: "Delete permanently from trash" },
    ],
    undo: ["undo", { ja: "操作の取り消し", en: "Undo an operation" }],
    "link-repair": ["repair", { ja: "リンクの修復", en: "Repair links" }],
    "timestamp-repair": [
      "repair",
      { ja: "日時情報の修復", en: "Repair timestamps" },
    ],
  },
  mcp: {
    list_files: ["read", { ja: "ファイル一覧の取得", en: "List files" }],
    read_file: ["read", { ja: "ファイルの読み取り", en: "Read file" }],
    read_display_text: [
      "read",
      { ja: "表示テキストの読み取り", en: "Read displayed text" },
    ],
    get_html_dependencies: [
      "read",
      { ja: "HTML依存ファイルの取得", en: "Get HTML dependencies" },
    ],
    get_frontmatter: [
      "read",
      { ja: "文書属性の取得", en: "Get document properties" },
    ],
    get_links: ["read", { ja: "リンク情報の取得", en: "Get link information" }],
    list_revisions: [
      "read",
      { ja: "保存履歴一覧の取得", en: "List saved revisions" },
    ],
    read_revision: [
      "read",
      { ja: "以前の版の読み取り", en: "Read an earlier revision" },
    ],
    list_trash: ["read", { ja: "ごみ箱一覧の取得", en: "List trash" }],
    list_conflicts: ["read", { ja: "競合一覧の取得", en: "List conflicts" }],
    list_orphan_assets: [
      "read",
      { ja: "未参照アセット一覧の取得", en: "List unreferenced assets" },
    ],
    "resources/read": [
      "read",
      { ja: "リソースの読み取り", en: "Read resource" },
    ],
    search: ["search", { ja: "全文検索", en: "Full-text search" }],
    find_link_repairs: [
      "search",
      { ja: "リンク修復候補の検索", en: "Find link repair candidates" },
    ],
    create_file: ["create", { ja: "ファイル作成", en: "Create file" }],
    create_directory: ["create", { ja: "フォルダー作成", en: "Create folder" }],
    save_text: ["save", { ja: "保存", en: "Save" }],
    confirm_save_batch: [
      "save",
      { ja: "一括保存の実行", en: "Save several files" },
    ],
    create_upload_url: [
      "upload",
      { ja: "アップロードURLの発行", en: "Issue an upload URL" },
    ],
    upload_file: ["upload", { ja: "アップロード", en: "Upload" }],
    confirm_move: ["move", { ja: "移動・改名の実行", en: "Move or rename" }],
    confirm_duplicate: ["duplicate", { ja: "複製の実行", en: "Duplicate" }],
    confirm_trash: [
      "trash",
      { ja: "ごみ箱への移動を実行", en: "Move to trash" },
    ],
    confirm_restore_trash: [
      "restore",
      { ja: "ごみ箱からの復元を実行", en: "Restore from trash" },
    ],
    confirm_restore_revision: [
      "restore",
      { ja: "以前の版への復元を実行", en: "Restore an earlier revision" },
    ],
    confirm_link_repair: [
      "repair",
      { ja: "リンク修復の実行", en: "Repair links" },
    ],
    confirm_discard_conflicts: [
      "conflict",
      { ja: "競合記録の破棄", en: "Discard conflict records" },
    ],
    preview_save_batch: [
      "preview",
      { ja: "一括保存の事前確認", en: "Preview saving several files" },
    ],
    preview_duplicate: [
      "preview",
      { ja: "複製の事前確認", en: "Preview duplicating" },
    ],
    preview_move: [
      "preview",
      { ja: "移動・改名の事前確認", en: "Preview moving or renaming" },
    ],
    preview_trash: [
      "preview",
      { ja: "ごみ箱移動の事前確認", en: "Preview moving to trash" },
    ],
    preview_restore_trash: [
      "preview",
      { ja: "ごみ箱からの復元の事前確認", en: "Preview restoring from trash" },
    ],
    preview_restore_revision: [
      "preview",
      {
        ja: "以前の版への復元の事前確認",
        en: "Preview restoring an earlier revision",
      },
    ],
    preview_link_repair: [
      "preview",
      { ja: "リンク修復の事前確認", en: "Preview repairing links" },
    ],
    preview_discard_conflicts: [
      "preview",
      {
        ja: "競合記録破棄の事前確認",
        en: "Preview discarding conflict records",
      },
    ],
  },
} as const satisfies Record<
  "web" | "mcp",
  Record<string, readonly [keyof typeof kindNames, Record<Language, string>]>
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

const pageText = {
  ja: {
    unavailable: "操作記録を取得できません。",
    invalidPage: "記録のページ指定が不正です。",
    title: "アクティビティ",
    counts: (matching: number, shown: number) =>
      `対象 ${matching}件・このページ ${shown}件`,
    back: "Slateへ戻る",
    source: "実行元",
    kind: "操作種別",
    all: "すべて",
    filter: "絞り込む",
    clear: "解除",
    pages: "記録のページ",
    latest: "最新の記録を表示",
    older: "古い記録",
    scope:
      "実行元は操作の経路、クライアントは利用したアプリなどの名前です。「変更前の確認」は実行前のプレビューです。本文は記録しません。",
    noRecords: "記録はまだありません。",
    noMatches: "条件に一致する記録はありません。",
    emptyPage: "このページの記録はありません。",
    records: "操作記録",
    uncategorized: "未分類の操作",
    succeeded: "成功",
    failed: "失敗",
    client: "クライアント：",
    details: "記録の詳細",
    code: "操作コード",
    operationId: "操作ID",
    revision: "生成リビジョン",
  },
  en: {
    unavailable: "The operation records could not be retrieved.",
    invalidPage: "The requested page of records is invalid.",
    title: "Activity",
    counts: (matching: number, shown: number) =>
      `${matching} matching, ${shown} on this page`,
    back: "Back to Slate",
    source: "Source",
    kind: "Operation type",
    all: "All",
    filter: "Filter",
    clear: "Clear",
    pages: "Pages of records",
    latest: "Show latest records",
    older: "Older records",
    scope:
      "The source is how the operation reached Slate. The client is the name of the app that was used. “Preview” is a check before the change runs. File content is not recorded.",
    noRecords: "There are no records yet.",
    noMatches: "No records match the filters.",
    emptyPage: "There are no records on this page.",
    records: "Operation records",
    uncategorized: "Uncategorized operation",
    succeeded: "Succeeded",
    failed: "Failed",
    client: "Client: ",
    details: "Record details",
    code: "Operation code",
    operationId: "Operation ID",
    revision: "Created revision",
  },
} as const;

/**
 * A page opened directly has no way to receive the language chosen in Slate,
 * which lives only in this origin's localStorage. The script sends the visitor
 * to the same URL with the stored language, or drops a stale lang parameter
 * when the setting follows the browser. Without it the page uses the browser's
 * language, as before.
 */
const languageScript = `try{var u=new URL(location.href),s=localStorage.getItem(${JSON.stringify(LANGUAGE_KEY)});if(s==="ja"||s==="en"){if(s!==document.documentElement.lang){u.searchParams.set("lang",s);location.replace(u.href)}}else if(u.searchParams.has("lang")){u.searchParams.delete("lang");location.replace(u.href)}}catch(e){}`;
const languageScriptHash = createHash("sha256")
  .update(languageScript)
  .digest("base64");
const pageSecurityPolicy =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'";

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
    const embedded = context.req.query("embedded") === "1";
    context.header(
      "Content-Security-Policy",
      embedded
        ? pageSecurityPolicy
        : `${pageSecurityPolicy}; script-src 'sha256-${languageScriptHash}'`,
    );
    // The app passes its own language. A direct visit uses the browser's;
    // the page script then applies the setting stored in Slate.
    const requested = context.req.query("lang");
    const language =
      requested === "ja" || requested === "en"
        ? requested
        : pickRequestLanguage(context.req.header("Accept-Language"));
    const text = pageText[language];
    context.header("Vary", "Accept-Language", { append: true });
    if (!ledger) return context.text(text.unavailable, 503);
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
    if (!query.success) return context.text(text.invalidPage, 400);
    // Retention is capped at 10,000 records. Filter before applying the page cursor.
    const retained = ledger.listMcpAudit(10000);
    const filtered = retained
      .map((entry) => ({
        ...entry,
        ...(operations.get(entry.tool) ?? {
          source: "other" as const,
          kind: "other" as const,
          label: {
            ja: pageText.ja.uncategorized,
            en: pageText.en.uncategorized,
          },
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
    const params = new URLSearchParams();
    if (embedded) params.set("embedded", "1");
    if (requested === language) params.set("lang", language);
    const clearUrl = `/activity${params.size ? `?${params}` : ""}`;
    if (query.data.source) params.set("source", query.data.source);
    if (query.data.kind) params.set("kind", query.data.kind);
    const latestUrl = `/activity${params.size ? `?${params}` : ""}`;
    params.set("beforeId", String(entries.at(-1)?.id));
    const olderUrl = `/activity?${params}`;
    return context.html(html`<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${embedded ? "" : html`<script>${raw(languageScript)}</script>`}
<title>${text.title} — Slate</title>
<style>
:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}body{max-width:70rem;margin:0 auto;padding:1rem}header,nav{display:flex;gap:1rem;align-items:center;flex-wrap:wrap}h1{font-size:1.4rem;margin:0}a{color:light-dark(#174ea6,#a8c7fa)}ol{list-style:none;padding:0}li{border:1px solid light-dark(#ccc,#555);border-radius:.5rem;padding:.75rem;margin:.75rem 0;overflow-wrap:anywhere}h2{font-size:1rem;margin:0 0 .25rem}.summary{display:flex;gap:.75rem;flex-wrap:wrap}time,.client,details{font-size:.875rem}details{margin-top:.5rem}dt{font-weight:600}dd{margin:0 0 .5rem}nav a{padding:.5rem 0}.scope{font-size:.875rem}
.embedded{color-scheme:dark;color:#e1e0e6;background:#28282d;padding:.25rem}
.filters{display:flex;gap:.75rem;align-items:end;flex-wrap:wrap;margin:.75rem 0}.filters label{display:grid;grid-template-columns:minmax(0,1fr);gap:.25rem;flex:1 1 10rem;min-width:0}.filters select,.filters button{font:inherit;padding:.4rem;max-width:100%}.filters button{cursor:pointer}.source{font-weight:600}.client{color:light-dark(#555,#b8b8c2)}
</style></head><body class="${embedded ? "embedded" : ""}">
<header>${embedded ? "" : html`<h1>${text.title}</h1>`}<span>${text.counts(filtered.length, entries.length)}</span>${embedded ? "" : html`<a href="/">${text.back}</a>`}</header>
<form class="filters" action="/activity" method="get">
${embedded ? html`<input type="hidden" name="embedded" value="1">` : ""}
${requested === language ? html`<input type="hidden" name="lang" value="${language}">` : ""}
<label>${text.source}<select name="source"><option value="">${text.all}</option>${Object.entries(sourceNames).map(([value, label]) => html`<option value="${value}"${value === query.data.source ? html` selected` : ""}>${label[language]}</option>`)}</select></label>
<label>${text.kind}<select name="kind"><option value="">${text.all}</option>${Object.entries(kindNames).map(([value, label]) => html`<option value="${value}"${value === query.data.kind ? html` selected` : ""}>${label[language]}</option>`)}</select></label>
<button type="submit">${text.filter}</button><a href="${clearUrl}">${text.clear}</a></form>
<nav aria-label="${text.pages}"><a href="${latestUrl}">${text.latest}</a>${records.length > 100 ? html`<a href="${olderUrl}">${text.older}</a>` : ""}</nav>
<p class="scope">${text.scope}</p>
${entries.length === 0 ? html`<p>${retained.length === 0 ? text.noRecords : filtered.length === 0 ? text.noMatches : text.emptyPage}</p>` : html`<ol aria-label="${text.records}">${entries.map((entry) => html`<li data-record-id="${entry.id}"><h2>${entry.target}</h2><div class="summary"><span class="source">${sourceNames[entry.source][language]}</span><span>${entry.label[language]}</span><span>${entry.success ? text.succeeded : text.failed}</span><time datetime="${entry.occurredAt}">${new Date(entry.occurredAt).toLocaleString(language === "ja" ? "ja-JP" : "en-US", { timeZone: "Asia/Tokyo" })} JST</time></div><div class="client">${text.client}${entry.client}</div><details><summary>${text.details}</summary><dl><dt>${text.code}</dt><dd>${entry.tool}</dd><dt>${text.operationId}</dt><dd>${entry.operationId ?? "—"}</dd><dt>${text.revision}</dt><dd>${entry.revision ?? "—"}</dd></dl></details></li>`)}</ol>`}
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
