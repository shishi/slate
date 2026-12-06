import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  MAX_REPLACEMENT_MATCHES,
  MAX_SEARCH_RESULTS,
  type RegexReplacementCandidate,
  regexReplacementCandidates,
  type SearchOptions,
  type SearchResponse,
} from "../../../../../shared/vault-search";
import { ApiError, PendingMutationError } from "../../api/client";
import { Icon } from "../../ui/icon";
import { ja } from "../../ui/ja";
import {
  type HistoryDocument,
  TextComparison,
} from "../history/revision-history-pane";

// Coalesces fast typing while staying below the ~100 ms people notice.
const SEARCH_INPUT_DELAY_MS = 80;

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
  readDocuments?: (
    path?: string,
  ) => AsyncIterable<HistoryDocument & { content: string }>;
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
  const [path, setPath] = useState("");
  const currentOnly = Boolean(currentPath) && currentFileOnly;
  const searchPath = currentOnly ? currentPath : path || undefined;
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
        for await (const document of readDocuments(searchPath))
          addDocument(document);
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
          ? ja.search.candidateLimit
          : ja.search.previewFailed,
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
      setError(live.replacementBlockedReason ?? ja.search.stalePreview);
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
    } catch (error) {
      setError(
        error instanceof PendingMutationError
          ? ja.app.operationUnconfirmed
          : error instanceof ApiError && error.code.endsWith("_partial")
            ? ja.app.operationPartiallyCompleted
            : ja.search.replacementFailed,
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
            ...(searchPath !== undefined ? { path: searchPath } : {}),
          });
          if (active) setResult(response);
        } catch (error) {
          if (active)
            setError(
              error instanceof Error &&
                (error.message === "search_pattern_invalid" ||
                  ("code" in error && error.code === "search_pattern_invalid"))
                ? ja.search.invalidPattern
                : ja.search.failed,
            );
        } finally {
          if (active) setLoading(false);
        }
      })();
    }, SEARCH_INPUT_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [query, search, flushDrafts, regex, searchPath]);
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
      <header className="dialog-heading">
        <h2 id="vault-search-title">{ja.search.title}</h2>
        <button
          className="icon-button"
          aria-label={ja.common.close}
          title={ja.common.close}
          type="button"
          disabled={replacing}
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <label>
        {ja.search.query}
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
        {ja.search.path}
        <input
          value={path}
          placeholder={ja.search.pathPlaceholder}
          disabled={currentOnly || replacing}
          onChange={(event) => {
            setPath(event.currentTarget.value);
            setPreview(null);
          }}
        />
      </label>
      <div className="search-options">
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
          {ja.search.regex}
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
          {ja.search.currentFileOnly}
        </label>
      </div>
      <details className="search-help">
        <summary>{ja.search.help}</summary>
        {regex ? (
          <p>{ja.search.regexHelp}</p>
        ) : (
          <>
            <p>{ja.search.textHelp}</p>
            <p>{ja.search.filtersHelp}</p>
          </>
        )}
      </details>
      {regex &&
      (currentOnly
        ? currentDocument?.content !== undefined && onReplace
        : readDocuments && onReplaceFiles) ? (
        <section
          aria-label={
            currentOnly
              ? ja.search.currentReplacement
              : ja.search.vaultReplacement
          }
        >
          <label>
            {ja.search.replacement}
            <input
              value={replacement}
              disabled={replacing}
              onChange={(event) => {
                setReplacement(event.currentTarget.value);
                setPreview(null);
              }}
            />
          </label>
          <p>{ja.search.replacementHelp}</p>
          <button
            type="button"
            disabled={!query || replacing}
            onClick={() => void previewReplacements()}
          >
            {ja.search.preview}
          </button>
          {replacing ? <p role="status">{ja.app.operationProcessing}</p> : null}
          {replacementBlockedReason ? (
            <p role="status">{replacementBlockedReason}</p>
          ) : null}
          {preview ? (
            <>
              <p>
                {ja.search.candidateSummary(candidates.length, selected.size)}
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
                {ja.search.selectAll}
              </button>
              <button
                type="button"
                disabled={replacing}
                onClick={() => setSelected(new Set())}
              >
                {ja.search.clearSelection}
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
                            aria-label={ja.search.candidate(index + 1)}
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
                            {candidate.before.slice(0, 120) ||
                              ja.search.emptyText}{" "}
                            →{" "}
                            {candidate.after.slice(0, 120) ||
                              ja.search.deletion}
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
                    {ja.search.previousCandidates}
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
                    {ja.search.nextCandidates}
                  </button>
                </>
              ) : null}
              {preview.files.length > 1 ? (
                <label>
                  {ja.search.comparisonFile}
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
                  label={ja.search.comparison}
                  caption={ja.search.comparisonCaption}
                />
              ) : null}
              <button
                type="button"
                disabled={
                  replacing || !!replacementBlockedReason || selected.size === 0
                }
                onClick={() => void applyReplacements()}
              >
                {ja.search.apply}
              </button>
            </>
          ) : null}
        </section>
      ) : null}
      {loading ? <p role="status">{ja.search.loading}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {result?.scope === "local" ? (
        <p role="status">{ja.search.localScope}</p>
      ) : null}
      {result && result.unavailablePaths.length > 0 ? (
        <p>{ja.search.unavailableFiles(result.unavailablePaths.length)}</p>
      ) : null}
      {result?.results.length === 0 ? <p>{ja.search.noMatches}</p> : null}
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
                    ? ja.search.localConflict
                    : ja.search.unsyncedContent}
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
    </dialog>
  );
}
