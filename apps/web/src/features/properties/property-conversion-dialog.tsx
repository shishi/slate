import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PropertyType } from "../../../../../shared/property-types";
import { ApiError, PendingMutationError } from "../../api/client";
import type { BatchSaveTextRequest } from "../../api/generated";
import type { BrowserApi } from "../../app";
import { messages } from "../../ui/messages";
import { TextComparison } from "../history/revision-history-pane";
import {
  convertFrontmatterProperty,
  parseFrontmatterProperties,
} from "./frontmatter-properties";

type FileConversion = {
  path: string;
  revision: string;
  before: string;
  after: string;
};

export function PropertyConversionDialog({
  propertyKey,
  kind,
  readDocuments,
  apply,
  blockedReason,
  onClose,
}: {
  propertyKey: string;
  kind: PropertyType;
  readDocuments: NonNullable<BrowserApi["readReplacementDocuments"]>;
  apply: (items: BatchSaveTextRequest["items"]) => Promise<string | undefined>;
  blockedReason: string | null;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [files, setFiles] = useState<FileConversion[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(true);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useLayoutEffect(() => {
    dialog.current?.showModal();
    return () => {
      dialog.current?.close();
    };
  }, []);
  useEffect(() => {
    let active = true;
    void (async () => {
      const result: FileConversion[] = [];
      const failures: string[] = [];
      for await (const file of readDocuments()) {
        if (!active) return;
        if (!/\.(md|markdown)$/i.test(file.path)) continue;
        const model = parseFrontmatterProperties(file.content);
        if (model.status === "invalid") {
          failures.push(messages.conversion.invalidYaml(file.path));
          continue;
        }
        const property = model.properties.find(
          (item) => item.key === propertyKey,
        );
        if (!property) continue;
        const converted = convertFrontmatterProperty(
          file.content,
          property,
          kind,
        );
        if (!converted.ok) {
          failures.push(messages.conversion.unsupported(file.path));
          continue;
        }
        if (converted.source !== file.content)
          result.push({
            path: file.path,
            revision: file.revision,
            before: file.content,
            after: converted.source,
          });
      }
      if (active) {
        setFiles(result);
        setSkipped(failures);
        setSelected(new Set(result.map((file) => file.path)));
        setPath(result[0]?.path ?? "");
      }
    })()
      .catch(() => {
        if (active) setError(messages.conversion.loadFailed);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [propertyKey, kind, readDocuments]);
  const convert = async () => {
    if (busy || applying || blockedReason || selected.size === 0) return;
    setApplying(true);
    try {
      const message = await apply(
        files
          .filter((file) => selected.has(file.path))
          .map((file) => ({
            path: file.path,
            baseRevision: file.revision,
            content: file.after,
          })),
      );
      if (message) {
        setNotice(message);
        setFiles([]);
        setSelected(new Set());
      } else onClose();
    } catch (error) {
      setError(
        error instanceof PendingMutationError
          ? messages.app.operationUnconfirmed
          : error instanceof ApiError && error.code.endsWith("_partial")
            ? messages.app.operationPartiallyCompleted
            : messages.conversion.failed,
      );
      setFiles([]);
      setSelected(new Set());
    } finally {
      setApplying(false);
    }
  };
  const file = files.find((file) => file.path === path);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="property-conversion-title"
      className="vault-search-dialog"
      onCancel={(event) => {
        if (applying) event.preventDefault();
        else onClose();
      }}
    >
      <h2 id="property-conversion-title">
        {messages.conversion.title(propertyKey)}
      </h2>
      <p>{messages.conversion.help(messages.properties.types[kind])}</p>
      {busy ? <p role="status">{messages.conversion.checking}</p> : null}
      {applying ? <p role="status">{messages.conversion.applying}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {blockedReason ? <p role="status">{blockedReason}</p> : null}
      {!busy && files.length === 0 && !error && !notice ? (
        <p>{messages.conversion.empty}</p>
      ) : null}
      <ul>
        {skipped.map((message) => (
          <li key={message}>{message}</li>
        ))}
      </ul>
      <ul>
        {files.map((file) => (
          <li key={file.path}>
            <label>
              <input
                type="checkbox"
                aria-label={messages.conversion.selectFile(file.path)}
                checked={selected.has(file.path)}
                disabled={applying}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setSelected((current) => {
                    const next = new Set(current);
                    if (checked) next.add(file.path);
                    else next.delete(file.path);
                    return next;
                  });
                }}
              />
              {file.path}
            </label>
            <button type="button" onClick={() => setPath(file.path)}>
              {messages.conversion.showDiff}
            </button>
          </li>
        ))}
      </ul>
      {file ? (
        <section aria-label={messages.conversion.fileDiff(file.path)}>
          <h3>{file.path}</h3>
          <TextComparison
            before={file.before}
            current={file.after}
            label={messages.conversion.comparison}
            caption={messages.conversion.comparisonCaption}
          />
        </section>
      ) : null}
      <button
        type="button"
        disabled={busy || applying || !!blockedReason || selected.size === 0}
        onClick={() => void convert()}
      >
        {messages.conversion.apply}
      </button>
      <button type="button" disabled={applying} onClick={onClose}>
        {messages.common.close}
      </button>
    </dialog>
  );
}
