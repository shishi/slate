import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SearchResponse } from "../../../../../shared/vault-search";

export function VaultSearch({
  search,
  flushDrafts,
  onOpen,
  onClose,
}: {
  search: (query: string) => Promise<SearchResponse>;
  flushDrafts?: () => Promise<void>;
  onOpen: (path: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    inputRef.current?.focus();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);
  useEffect(() => {
    let active = true;
    setResult(null);
    setError(null);
    setLoading(Boolean(query.trim()));
    if (!query.trim()) return;
    const timeout = window.setTimeout(() => {
      void (async () => {
        try {
          await flushDrafts?.();
          const response = await search(query);
          if (active) setResult(response);
        } catch {
          if (active)
            setError(
              "検索できませんでした。検索語と接続状態を確認してください。",
            );
        } finally {
          if (active) setLoading(false);
        }
      })();
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [query, search, flushDrafts]);
  return (
    <dialog
      aria-labelledby="vault-search-title"
      className="vault-search-dialog"
      ref={dialogRef}
      onCancel={onClose}
    >
      <h2 id="vault-search-title">全文検索</h2>
      <label>
        検索語
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </label>
      <p>
        ファイル名・title・パス・タグ・属性・見出し・本文を検索します。空白区切りは
        AND、引用符で囲むとフレーズを検索します。最大100件を表示します。
      </p>
      <p>
        絞り込み:
        path:notes、ext:md、tag:work、property:status=done。空白を含む値は引用符で囲めます。
      </p>
      {loading ? <p role="status">検索中です。</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {result?.scope === "local" ? (
        <p role="status">この端末に保持したファイルを検索しています。</p>
      ) : null}
      {result && result.unavailablePaths.length > 0 ? (
        <p>本文を検索できないファイル: {result.unavailablePaths.length}件</p>
      ) : null}
      {result?.results.length === 0 ? (
        <p>一致するファイルがありません</p>
      ) : null}
      <ol>
        {result?.results.map((match) => (
          <li key={match.path}>
            <button type="button" onClick={() => onOpen(match.path)}>
              <strong>{match.path}</strong>
              {match.local ? (
                <span>
                  {match.local === "conflict"
                    ? "競合中のローカル版"
                    : "未同期の内容"}
                </span>
              ) : null}
              <p>
                {match.snippet.slice(0, match.highlightStart)}
                <mark>
                  {match.snippet.slice(
                    match.highlightStart,
                    match.highlightEnd,
                  )}
                </mark>
                {match.snippet.slice(match.highlightEnd)}
              </p>
            </button>
          </li>
        ))}
      </ol>
      <button type="button" onClick={onClose}>
        閉じる
      </button>
    </dialog>
  );
}
