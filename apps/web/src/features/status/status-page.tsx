import type { ScanStatusResponse } from "../../api/generated";
import { ja } from "../../ui/ja";

type Capability = {
  label: string;
  description: string;
};

function CapabilitySection({
  id,
  title,
  capabilities,
  emptyMessage,
}: {
  id: string;
  title: string;
  capabilities: readonly Capability[];
  emptyMessage?: string;
}) {
  const headingId = `status-${id}`;
  return (
    <section aria-labelledby={headingId} className="status-category">
      <h3 id={headingId}>{title}</h3>
      {capabilities.length > 0 ? (
        <ul>
          {capabilities.map(({ label, description }) => (
            <li key={label}>
              <span lang="en">{label}</span>
              <span> — {description}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p>{emptyMessage}</p>
      )}
    </section>
  );
}

export function StatusPage({ scan }: { scan: ScanStatusResponse | null }) {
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
        <p>{ja.status.checking}</p>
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
      <CapabilitySection
        capabilities={ja.status.available}
        id="available"
        title={ja.status.availableTitle}
      />
      <CapabilitySection
        capabilities={ja.status.availableWithLimitations}
        id="available-with-limitations"
        title={ja.status.limitedTitle}
      />
      <CapabilitySection
        capabilities={ja.status.planned}
        id="planned"
        title={ja.status.plannedTitle}
      />
      <CapabilitySection
        capabilities={ja.status.unsupported}
        id="unsupported"
        title={ja.status.unsupportedTitle}
      />
      <CapabilitySection
        capabilities={[]}
        emptyMessage={ja.status.empty}
        id="temporarily-unavailable"
        title={ja.status.temporaryTitle}
      />
    </section>
  );
}
