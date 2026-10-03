import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  SearchOptions,
  SearchResponse,
} from "../../../../../shared/vault-search";

export function VaultSearch({
  search,
  flushDrafts,
  onOpen,
  onClose,
  currentPath,
}: {
  search: (query: string, options?: SearchOptions) => Promise<SearchResponse>;
  flushDrafts?: () => Promise<void>;
  onOpen: (path: string) => void;
  onClose: () => void;
  currentPath?: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [currentOnly, setCurrentOnly] = useState(false);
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
          const response = await search(query, {
            mode: regex ? "regex" : "text",
            ...(currentOnly && currentPath ? { path: currentPath } : {}),
          });
          if (active) setResult(response);
        } catch (error) {
          if (active)
            setError(
              error instanceof Error &&
                (error.message === "search_pattern_invalid" ||
                  ("code" in error && error.code === "search_pattern_invalid"))
                ? "RE2で使える正規表現を入力してください。先読み・後読み・後方参照は使えません。"
                : "検索できませんでした。検索語と接続状態を確認してください。",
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
  }, [query, search, flushDrafts, regex, currentOnly, currentPath]);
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
      <label>
        <input
          type="checkbox"
          checked={regex}
          onChange={(event) => setRegex(event.currentTarget.checked)}
        />
        正規表現（RE2）
      </label>
      <label>
        <input
          type="checkbox"
          checked={currentOnly}
          disabled={!currentPath}
          onChange={(event) => setCurrentOnly(event.currentTarget.checked)}
        />
        現在のファイルだけ
      </label>
      {regex ? (
        <p>
          ソース本文をRE2互換の正規表現で検索します。最大4KiB、最大100件のファイルを表示します。大文字と小文字を区別し、(?i)や(?m)も使えます。
        </p>
      ) : (
        <>
          <p>
            ファイル名・title・パス・タグ・属性・見出し・本文を検索します。空白区切りは
            AND、引用符で囲むとフレーズを検索します。最大100件を表示します。
          </p>
          <p>
            絞り込み:
            path:notes、ext:md、tag:work、property:status=done。空白を含む値は引用符で囲めます。
          </p>
        </>
      )}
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
