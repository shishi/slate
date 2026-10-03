import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  MAX_SEARCH_RESULTS,
  type RegexReplacementCandidate,
  regexReplacementCandidates,
  type SearchOptions,
  type SearchResponse,
} from "../../../../../shared/vault-search";
import {
  type HistoryDocument,
  TextComparison,
} from "../history/revision-history-pane";

export function VaultSearch({
  search,
  flushDrafts,
  onOpen,
  onClose,
  currentPath,
  currentDocument,
  replacementBlockedReason,
  onReplace,
}: {
  search: (query: string, options?: SearchOptions) => Promise<SearchResponse>;
  flushDrafts?: () => Promise<void>;
  onOpen: (path: string) => void;
  onClose: () => void;
  currentPath?: string;
  currentDocument?: HistoryDocument;
  replacementBlockedReason?: string | null;
  onReplace?: (
    content: string,
    expected: HistoryDocument,
  ) => Promise<string | undefined>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [currentOnly, setCurrentOnly] = useState(false);
  const [replacement, setReplacement] = useState("");
  const [preview, setPreview] = useState<{
    expected: HistoryDocument & { content: string };
    candidates: RegexReplacementCandidate[];
  } | null>(null);
  const [selected, setSelected] = useState(new Set<number>());
  const [candidatePage, setCandidatePage] = useState(0);
  const [replacing, setReplacing] = useState(false);
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef({ currentDocument, replacementBlockedReason });
  latest.current = { currentDocument, replacementBlockedReason };
  const previewContent = useMemo(() => {
    if (!preview) return "";
    const parts: string[] = [];
    let cursor = 0;
    for (const [index, candidate] of preview.candidates.entries()) {
      if (!selected.has(index)) continue;
      parts.push(
        preview.expected.content.slice(cursor, candidate.start),
        candidate.after,
      );
      cursor = candidate.end;
    }
    parts.push(preview.expected.content.slice(cursor));
    return parts.join("");
  }, [preview, selected]);
  const previewReplacements = () => {
    if (!currentDocument || currentDocument.content === undefined || replacing)
      return;
    setError(null);
    try {
      const candidates = regexReplacementCandidates(
        currentDocument.content,
        query,
        replacement,
      );
      setPreview({
        expected: { ...currentDocument, content: currentDocument.content },
        candidates,
      });
      setSelected(new Set(candidates.map((_candidate, index) => index)));
      setCandidatePage(0);
    } catch (error) {
      setPreview(null);
      setError(
        error instanceof Error && error.message === "replacement_match_limit"
          ? "置換候補が100,000件を超えています。検索範囲か正規表現を絞ってください。"
          : "置換をプレビューできませんでした。正規表現を確認してください。",
      );
    }
  };
  const applyReplacements = async () => {
    if (!preview || !onReplace || replacing || selected.size === 0) return;
    const live = latest.current;
    if (
      live.replacementBlockedReason ||
      live.currentDocument?.path !== preview.expected.path ||
      live.currentDocument.revision !== preview.expected.revision ||
      live.currentDocument.content !== preview.expected.content
    ) {
      setError(
        live.replacementBlockedReason ??
          "対象の内容が変わりました。もう一度プレビューしてください。",
      );
      return;
    }
    setReplacing(true);
    setError(null);
    try {
      const warning = await onReplace(previewContent, preview.expected);
      if (warning) {
        setError(warning);
        setPreview(null);
      } else onClose();
    } catch {
      setError(
        "置換できませんでした。接続状態を確認し、対象が変わった場合はファイルを開き直してください。",
      );
    } finally {
      setReplacing(false);
    }
  };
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
      onCancel={(event) => {
        if (replacing) event.preventDefault();
        else onClose();
      }}
    >
      <h2 id="vault-search-title">全文検索</h2>
      <label>
        検索語
        <input
          ref={inputRef}
          value={query}
          disabled={replacing}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setPreview(null);
          }}
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={regex}
          disabled={replacing}
          onChange={(event) => setRegex(event.currentTarget.checked)}
        />
        正規表現（RE2）
      </label>
      <label>
        <input
          type="checkbox"
          checked={currentOnly}
          disabled={!currentPath || replacing}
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
      {regex &&
      currentOnly &&
      currentDocument?.content !== undefined &&
      onReplace ? (
        <section aria-label="現在ファイルの置換">
          <label>
            置換後
            <input
              value={replacement}
              disabled={replacing}
              onChange={(event) => {
                setReplacement(event.currentTarget.value);
                setPreview(null);
              }}
            />
          </label>
          <p>
            $1などのキャプチャ、$&、$&lt;name&gt;、$$を使えます。候補は最大100,000件。適用はオンラインで、未同期編集と競合を解消してから行います。
          </p>
          <button
            type="button"
            disabled={!query || replacing}
            onClick={previewReplacements}
          >
            置換をプレビュー
          </button>
          {replacementBlockedReason ? (
            <p role="status">{replacementBlockedReason}</p>
          ) : null}
          {preview ? (
            <>
              <p>
                {preview.candidates.length}件の候補、{selected.size}件を選択
              </p>
              <button
                type="button"
                disabled={replacing}
                onClick={() =>
                  setSelected(
                    new Set(
                      preview.candidates.map((_candidate, index) => index),
                    ),
                  )
                }
              >
                すべて選択
              </button>
              <button
                type="button"
                disabled={replacing}
                onClick={() => setSelected(new Set())}
              >
                選択を解除
              </button>
              <ol start={candidatePage * MAX_SEARCH_RESULTS + 1}>
                {preview.candidates
                  .slice(
                    candidatePage * MAX_SEARCH_RESULTS,
                    (candidatePage + 1) * MAX_SEARCH_RESULTS,
                  )
                  .map((candidate, offset) => {
                    const index = candidatePage * MAX_SEARCH_RESULTS + offset;
                    return (
                      <li key={index}>
                        <label>
                          <input
                            type="checkbox"
                            aria-label={`置換候補${index + 1}`}
                            checked={selected.has(index)}
                            disabled={replacing}
                            onChange={(event) => {
                              const checked = event.currentTarget.checked;
                              setSelected((current) => {
                                const next = new Set(current);
                                if (checked) next.add(index);
                                else next.delete(index);
                                return next;
                              });
                            }}
                          />
                          <code>
                            {candidate.before.slice(0, 120) || "空文字"} →{" "}
                            {candidate.after.slice(0, 120) || "削除"}
                          </code>
                        </label>
                      </li>
                    );
                  })}
              </ol>
              {preview.candidates.length > MAX_SEARCH_RESULTS ? (
                <>
                  <button
                    type="button"
                    disabled={replacing || candidatePage === 0}
                    onClick={() => setCandidatePage((current) => current - 1)}
                  >
                    前の候補
                  </button>
                  <button
                    type="button"
                    disabled={
                      replacing ||
                      (candidatePage + 1) * MAX_SEARCH_RESULTS >=
                        preview.candidates.length
                    }
                    onClick={() => setCandidatePage((current) => current + 1)}
                  >
                    次の候補
                  </button>
                </>
              ) : null}
              <TextComparison
                before={preview.expected.content}
                current={previewContent}
                label="置換前と置換後の比較"
                caption="置換前 / 選択した候補の置換後"
              />
              <button
                type="button"
                disabled={
                  replacing || !!replacementBlockedReason || selected.size === 0
                }
                onClick={() => void applyReplacements()}
              >
                選択した候補を置換
              </button>
            </>
          ) : null}
        </section>
      ) : null}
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
            <button
              type="button"
              disabled={replacing}
              onClick={() => onOpen(match.path)}
            >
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
      <button type="button" disabled={replacing} onClick={onClose}>
        閉じる
      </button>
    </dialog>
  );
}
