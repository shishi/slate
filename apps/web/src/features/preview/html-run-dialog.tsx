import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BrowserApi } from "../../app";
import { buildHtmlRunBundle } from "./html-run-bundle";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const [code, ...path] = message.split(":");
  const messages: Record<string, string> = {
    run_unconfigured: "実行サービスが設定されていません。",
    run_browser_unsupported:
      "このブラウザーはRunの通信隔離に対応していません。Chrome 152以降など、対応するブラウザーで開いてください。",
    run_secure_context_required:
      "RunにはHTTPSまたはlocalhostへの接続が必要です。",
    run_dependency_unavailable:
      "同期済みの依存ファイルを取得できません。オンラインで同期してから再実行してください。",
    run_dependency_limit: "依存ファイルが上限の256件を超えています。",
    run_size_limit: "実行データが上限の50 MiBを超えています。",
    run_depth_limit: "依存の再帰が上限の8段を超えています。",
    run_css_cycle: "CSSの循環した読み込みには対応していません。",
    run_dynamic_import:
      "実行時に計算するmoduleの読み込み先を固定できません。文字列で指定してください。",
    run_host_unavailable:
      "実行サービスの準備が完了しませんでした。接続を確認して再実行してください。",
  };
  return (
    (messages[code] ?? "HTML Runを準備できませんでした。") +
    (path.length ? ` 対象: ${path.join(":")}` : "")
  );
}

export function HtmlRunDialog({
  path,
  source,
  getOrigin,
  read,
  onClose,
}: {
  path: string;
  source: string;
  getOrigin: NonNullable<BrowserApi["getRunOrigin"]>;
  read: NonNullable<BrowserApi["readRunDependency"]>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [bundle, setBundle] = useState<{
    html: string;
    dependencies: string[];
    origin: string;
  }>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);
  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    let active = true;
    void (async () => {
      const origin = await getOrigin();
      if (!origin || origin === location.origin)
        throw new Error("run_unconfigured");
      const snapshot = await buildHtmlRunBundle(path, source, read);
      if (active) setBundle({ ...snapshot, origin });
    })().catch((error) => {
      if (active) setError(errorMessage(error));
    });
    return () => {
      active = false;
    };
  }, [getOrigin, path, read, source]);
  useEffect(() => {
    if (!bundle) return;
    const timeout = window.setTimeout(
      () => setError(errorMessage(new Error("run_host_unavailable"))),
      15_000,
    );
    const listener = (event: MessageEvent) => {
      if (
        event.source !== frame.current?.contentWindow ||
        event.origin !== bundle.origin
      )
        return;
      if (event.data?.type === "slate-run-error") {
        window.clearTimeout(timeout);
        setError(errorMessage(new Error(String(event.data.message))));
      } else if (event.data?.type === "slate-run-ready") {
        window.clearTimeout(timeout);
        frame.current?.contentWindow?.postMessage(
          { type: "slate-run-start", html: bundle.html },
          bundle.origin,
        );
        setRunning(true);
      }
    };
    window.addEventListener("message", listener);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("message", listener);
    };
  }, [bundle]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="html-run-title"
      className="html-run-dialog"
      onCancel={onClose}
    >
      <header>
        <h2 id="html-run-title">HTML Run</h2>
        <button type="button" onClick={onClose}>
          閉じる
        </button>
      </header>
      <p>
        {path} —
        この実行の依存ファイルを固定します。再実行は閉じてからRunを押してください。
      </p>
      <p>iOS・iPadOSの実機動作は未確認です。</p>
      {error ? (
        <p role="alert">{error}</p>
      ) : !running ? (
        <p role="status">実行を準備しています。</p>
      ) : (
        <p role="status">
          実行中 · 依存ファイル {bundle?.dependencies.length} / 最大256件
        </p>
      )}
      {bundle && !error ? (
        <iframe
          ref={frame}
          title="HTML Run ホスト"
          src={`${bundle.origin}/`}
          referrerPolicy="no-referrer"
        />
      ) : null}
    </dialog>
  );
}
