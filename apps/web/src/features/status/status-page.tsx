import type { ScanStatusResponse } from "../../api/generated";
import { ja } from "../../ui/ja";

export function StatusPage({
  scan,
  unavailable = false,
}: {
  scan: ScanStatusResponse | null;
  unavailable?: boolean;
}) {
  const repairRequests =
    scan?.issues.filter(
      (issue) =>
        issue.code === "invalid_frontmatter" ||
        issue.code === "missing_timestamp",
    ) ?? [];
  return (
    <section aria-labelledby="status-heading" className="status-page">
      <h2 id="status-heading">{ja.status.title}</h2>
      {scan ? (
        <>
          <p>{ja.status.scan(scan.progress.completed, scan.progress.total)}</p>
          <p>{ja.status.issues(scan.issues.length)}</p>
        </>
      ) : (
        <p>{unavailable ? ja.status.unavailable : ja.status.checking}</p>
      )}
      {repairRequests.length > 0 && (
        <section aria-labelledby="status-repair-heading">
          <h3 id="status-repair-heading">{ja.status.repair}</h3>
          <ul>
            {repairRequests.map((issue) => (
              <li key={`${issue.path}:${issue.code}`}>
                {issue.path} —{" "}
                {issue.code === "invalid_frontmatter"
                  ? ja.status.invalidYaml
                  : ja.status.missingTimestamp}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
