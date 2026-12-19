import type { ReactNode } from "react";
import type { ScanIssue, ScanStatusResponse } from "../../api/generated";
import { messages } from "../../ui/messages";

export function StatusPage({
  scan,
  offline = false,
  errorDetails,
  refreshing = false,
  onRefresh,
  onOpenIssue,
}: {
  scan: ScanStatusResponse | null;
  offline?: boolean;
  errorDetails?: ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
  onOpenIssue?: (issue: ScanIssue) => void;
}) {
  return (
    <section aria-labelledby="status-heading" className="status-page">
      <h2 id="status-heading">{messages.status.title}</h2>
      {onRefresh ? (
        <button
          type="button"
          disabled={offline || refreshing || scan?.status === "running"}
          onClick={onRefresh}
        >
          {!offline && (refreshing || scan?.status === "running")
            ? messages.status.refreshing
            : messages.status.refresh}
        </button>
      ) : null}
      {offline ? (
        <p>
          {scan
            ? messages.common.sentences([
                messages.status.offline,
                messages.status.previousResults,
              ])
            : messages.status.offline}
        </p>
      ) : errorDetails ? (
        <div role="alert">
          {errorDetails}
          {scan ? <p>{messages.status.previousResults}</p> : null}
        </div>
      ) : null}
      {scan ? (
        <>
          <p>
            {messages.status.scan(scan.progress.completed, scan.progress.total)}
          </p>
          {!offline && scan.status === "running" ? (
            <p>{messages.status.running}</p>
          ) : scan.status === "idle" ? (
            <p>{messages.status.idle}</p>
          ) : null}
          <p>
            {scan.issues.length === 0 && scan.status === "complete"
              ? messages.status.noIssues
              : messages.status.issues(scan.issues.length)}
          </p>
          <ul className="diagnostic-issues">
            {scan.issues.map((issue) => {
              const knownIssue = Object.hasOwn(
                messages.status.issueDetails,
                issue.code,
              );
              const details = knownIssue
                ? messages.status.issueDetails[
                    issue.code as keyof typeof messages.status.issueDetails
                  ]
                : messages.status.unknownIssue;
              const action =
                issue.code === "missing_timestamp"
                  ? messages.status.openProperties
                  : issue.code === "broken_wikilink" ||
                      issue.code === "broken_markdown_link"
                    ? messages.status.openLinks
                    : issue.code === "invalid_frontmatter" ||
                        issue.code === "reference_source_too_complex"
                      ? messages.status.openSource
                      : issue.code === "unsupported_encoding" ||
                          issue.code === "reference_source_unreadable"
                        ? messages.status.openFile
                        : null;
              return (
                <li key={`${issue.path}:${issue.code}`}>
                  <strong>{details.title}</strong>
                  <span className="diagnostic-path">
                    {issue.path || messages.status.vault}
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
      ) : !errorDetails && !offline ? (
        <p>{messages.status.checking}</p>
      ) : null}
    </section>
  );
}
