import type { ScanIssue, ScanStatusResponse } from "../../api/generated";
import { ja } from "../../ui/ja";

export function StatusPage({
  scan,
  unavailable = false,
  refreshing = false,
  onRefresh,
  onOpenIssue,
}: {
  scan: ScanStatusResponse | null;
  unavailable?: boolean;
  refreshing?: boolean;
  onRefresh?: () => void;
  onOpenIssue?: (issue: ScanIssue) => void;
}) {
  return (
    <section aria-labelledby="status-heading" className="status-page">
      <h2 id="status-heading">{ja.status.title}</h2>
      {onRefresh ? (
        <button
          type="button"
          disabled={refreshing || scan?.status === "running"}
          onClick={onRefresh}
        >
          {refreshing || scan?.status === "running"
            ? ja.status.refreshing
            : ja.status.refresh}
        </button>
      ) : null}
      {unavailable ? (
        <p role="alert">
          {ja.status.unavailable} {scan ? ja.status.previousResults : null}
        </p>
      ) : null}
      {scan ? (
        <>
          <p>{ja.status.scan(scan.progress.completed, scan.progress.total)}</p>
          {scan.status === "running" ? (
            <p>{ja.status.running}</p>
          ) : scan.status === "idle" ? (
            <p>{ja.status.idle}</p>
          ) : null}
          <p>
            {scan.issues.length === 0 && scan.status === "complete"
              ? ja.status.noIssues
              : ja.status.issues(scan.issues.length)}
          </p>
          <ul className="diagnostic-issues">
            {scan.issues.map((issue) => {
              const knownIssue = Object.hasOwn(
                ja.status.issueDetails,
                issue.code,
              );
              const details = knownIssue
                ? ja.status.issueDetails[
                    issue.code as keyof typeof ja.status.issueDetails
                  ]
                : ja.status.unknownIssue;
              const action =
                issue.code === "missing_timestamp"
                  ? ja.status.openProperties
                  : issue.code === "broken_wikilink" ||
                      issue.code === "broken_markdown_link"
                    ? ja.status.openLinks
                    : issue.code === "invalid_frontmatter" ||
                        issue.code === "reference_source_too_complex"
                      ? ja.status.openSource
                      : issue.code === "unsupported_encoding" ||
                          issue.code === "reference_source_unreadable"
                        ? ja.status.openFile
                        : null;
              return (
                <li key={`${issue.path}:${issue.code}`}>
                  <strong>{details.title}</strong>
                  <span className="diagnostic-path">
                    {issue.path || ja.status.vault}
                  </span>
                  <p>{details.help}</p>
                  {!knownIssue ? <code>{issue.code}</code> : null}
                  {action && issue.path && onOpenIssue ? (
                    <button type="button" onClick={() => onOpenIssue(issue)}>
                      {action}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      ) : !unavailable ? (
        <p>{ja.status.checking}</p>
      ) : null}
    </section>
  );
}
