import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  PROPERTY_TYPE_LABELS,
  type PropertyType,
} from "../../../../../shared/property-types";
import type { BatchSaveTextRequest } from "../../api/generated";
import type { BrowserApi } from "../../app";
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
          failures.push(`${file.path}: YAMLが不正なため変換しません`);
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
          failures.push(`${file.path}: 変換できない値を保持します`);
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
        if (active)
          setError(
            "変換候補を読み込めませんでした。接続を確認して開き直してください。",
          );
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
    } catch {
      setError(
        "変換を完了できませんでした。値の変更、未同期の編集、接続を確認し、プレビューからやり直してください。",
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
      <h2 id="property-conversion-title">{propertyKey} の型変換</h2>
      <p>
        Vault全体で {PROPERTY_TYPE_LABELS[kind]}{" "}
        に変換できる値の差分を確認します。変換できない値は保持します。共通型の設定と値の変換は別の操作です。
      </p>
      {busy ? <p role="status">候補を確認しています。</p> : null}
      {applying ? <p role="status">値を変換しています。</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {blockedReason ? <p role="status">{blockedReason}</p> : null}
      {!busy && files.length === 0 && !error && !notice ? (
        <p>変換する値はありません。</p>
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
                aria-label={`${file.path} を変換`}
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
              差分を表示
            </button>
          </li>
        ))}
      </ul>
      {file ? (
        <section aria-label={`${file.path} の変換差分`}>
          <h3>{file.path}</h3>
          <TextComparison
            before={file.before}
            current={file.after}
            label="属性変換前と変換後の比較"
            caption="変換前 / 変換後"
          />
        </section>
      ) : null}
      <button
        type="button"
        disabled={busy || applying || !!blockedReason || selected.size === 0}
        onClick={() => void convert()}
      >
        選択した値を変換
      </button>
      <button type="button" disabled={applying} onClick={onClose}>
        閉じる
      </button>
    </dialog>
  );
}
