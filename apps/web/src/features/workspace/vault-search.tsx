import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  MAX_REPLACEMENT_MATCHES,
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
  regex,
  onRegexChange,
  currentFileOnly,
  onCurrentFileOnlyChange,
  currentPath,
  currentDocument,
  replacementBlockedReason,
  onReplace,
  readDocuments,
  onReplaceFiles,
}: {
  readDocuments?: () => AsyncIterable<HistoryDocument & { content: string }>;
  onReplaceFiles?: (
    items: Array<{ path: string; baseRevision: string; content: string }>,
  ) => Promise<string | undefined>;
  search: (query: string, options?: SearchOptions) => Promise<SearchResponse>;
  flushDrafts?: () => Promise<void>;
  onOpen: (path: string) => void;
  onClose: () => void;
  regex: boolean;
  onRegexChange: (value: boolean) => void;
  currentFileOnly: boolean;
  onCurrentFileOnlyChange: (value: boolean) => void;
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
  const currentOnly = Boolean(currentPath) && currentFileOnly;
  const [replacement, setReplacement] = useState("");
  const [preview, setPreview] = useState<{
    currentOnly: boolean;
    files: Array<{
      expected: HistoryDocument & { content: string };
      candidates: RegexReplacementCandidate[];
    }>;
  } | null>(null);
  const [previewFile, setPreviewFile] = useState(0);
  const [selected, setSelected] = useState(new Set<number>());
  const [candidatePage, setCandidatePage] = useState(0);
  const [replacing, setReplacing] = useState(false);
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef({ currentDocument, replacementBlockedReason });
  latest.current = { currentDocument, replacementBlockedReason };
  const candidates = useMemo(
    () =>
      preview?.files.flatMap((file, fileIndex) =>
        file.candidates.map((candidate) => ({ ...candidate, fileIndex })),
      ) ?? [],
    [preview],
  );
  const previewContents = useMemo(() => {
    let index = 0;
    return (
      preview?.files.map((file) => {
        const parts: string[] = [];
        let cursor = 0;
        for (const candidate of file.candidates) {
          if (!selected.has(index++)) continue;
          parts.push(
            file.expected.content.slice(cursor, candidate.start),
            candidate.after,
          );
          cursor = candidate.end;
        }
        parts.push(file.expected.content.slice(cursor));
        return parts.join("");
      }) ?? []
    );
  }, [preview, selected]);
  const previewReplacements = async () => {
    if (replacing) return;
    setReplacing(true);
    setError(null);
    try {
      regexReplacementCandidates("", query, replacement);
      const files: NonNullable<typeof preview>["files"] = [];
      let count = 0;
      const addDocument = (expected: HistoryDocument & { content: string }) => {
        const candidates = regexReplacementCandidates(
          expected.content,
          query,
          replacement,
        );
        count += candidates.length;
        if (count > MAX_REPLACEMENT_MATCHES)
          throw new Error("replacement_match_limit");
        if (candidates.length) files.push({ expected, candidates });
      };
      if (currentOnly) {
        if (!currentDocument || currentDocument.content === undefined) return;
        addDocument({ ...currentDocument, content: currentDocument.content });
      } else {
        if (!readDocuments || replacementBlockedReason)
          throw new Error("replacement_unavailable");
        for await (const document of readDocuments()) addDocument(document);
      }
      setPreview({ currentOnly, files });
      setSelected(
        new Set(Array.from({ length: count }, (_value, index) => index)),
      );
      setCandidatePage(0);
      setPreviewFile(0);
    } catch (error) {
      setPreview(null);
      setError(
        error instanceof Error && error.message === "replacement_match_limit"
          ? "置換候補が100,000件を超えています。検索範囲か正規表現を絞ってください。"
          : "置換をプレビューできませんでした。正規表現と接続状態を確認してください。",
      );
    } finally {
      setReplacing(false);
    }
  };
  const applyReplacements = async () => {
    if (!preview || replacing || selected.size === 0) return;
    const first = preview.files[0];
    if (!first) return;
    const live = latest.current;
    if (
      live.replacementBlockedReason ||
      (preview.currentOnly &&
        (live.currentDocument?.path !== first.expected.path ||
          live.currentDocument.revision !== first.expected.revision ||
          live.currentDocument.content !== first.expected.content))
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
      let warning: string | undefined;
      if (preview.currentOnly) {
        if (!onReplace) throw new Error("replacement_unavailable");
        warning = await onReplace(
          previewContents[0] ?? first.expected.content,
          first.expected,
        );
      } else {
        if (!onReplaceFiles) throw new Error("replacement_unavailable");
        const selectedFiles = new Set(
          [...selected].map((index) => candidates[index]?.fileIndex),
        );
        warning = await onReplaceFiles(
          preview.files.flatMap((file, index) =>
            selectedFiles.has(index)
              ? [
                  {
                    path: file.expected.path,
                    baseRevision: file.expected.revision,
                    content: previewContents[index] ?? file.expected.content,
                  },
                ]
              : [],
          ),
        );
      }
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
          onChange={(event) => {
            onRegexChange(event.currentTarget.checked);
            setPreview(null);
          }}
        />
        正規表現（RE2）
      </label>
      <label>
        <input
          type="checkbox"
          checked={currentOnly}
          disabled={!currentPath || replacing}
          onChange={(event) => {
            onCurrentFileOnlyChange(event.currentTarget.checked);
            setPreview(null);
          }}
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
      (currentOnly
        ? currentDocument?.content !== undefined && onReplace
        : readDocuments && onReplaceFiles) ? (
        <section
          aria-label={currentOnly ? "現在ファイルの置換" : "Vault全体の置換"}
        >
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
            onClick={() => void previewReplacements()}
          >
            置換をプレビュー
          </button>
          {replacementBlockedReason ? (
            <p role="status">{replacementBlockedReason}</p>
          ) : null}
          {preview ? (
            <>
              <p>
                {candidates.length}件の候補、{selected.size}件を選択
              </p>
              <button
                type="button"
                disabled={replacing}
                onClick={() =>
                  setSelected(
                    new Set(candidates.map((_candidate, index) => index)),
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
                {candidates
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
                          {!preview.currentOnly ? (
                            <span>
                              {
                                preview.files[candidate.fileIndex]?.expected
                                  .path
                              }
                              :{" "}
                            </span>
                          ) : null}
                          <code>
                            {candidate.before.slice(0, 120) || "空文字"} →{" "}
                            {candidate.after.slice(0, 120) || "削除"}
                          </code>
                        </label>
                      </li>
                    );
                  })}
              </ol>
              {candidates.length > MAX_SEARCH_RESULTS ? (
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
                        candidates.length
                    }
                    onClick={() => setCandidatePage((current) => current + 1)}
                  >
                    次の候補
                  </button>
                </>
              ) : null}
              {preview.files.length > 1 ? (
                <label>
                  差分を表示するファイル
                  <select
                    value={previewFile}
                    onChange={(event) =>
                      setPreviewFile(Number(event.currentTarget.value))
                    }
                  >
                    {preview.files.map((file, index) => (
                      <option key={file.expected.path} value={index}>
                        {file.expected.path}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {preview.files[previewFile] ? (
                <TextComparison
                  before={preview.files[previewFile]?.expected.content ?? ""}
                  current={previewContents[previewFile] ?? ""}
                  label="置換前と置換後の比較"
                  caption="置換前 / 選択した候補の置換後"
                />
              ) : null}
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
