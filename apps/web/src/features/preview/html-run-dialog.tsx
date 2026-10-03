import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BrowserApi } from "../../app";
import { ja } from "../../ui/ja";
import { buildHtmlRunBundle } from "./html-run-bundle";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const [code, ...path] = message.split(":");
  const messages: Record<string, string> = {
    run_unconfigured: ja.run.unconfigured,
    run_browser_unsupported: ja.run.browserUnsupported,
    run_secure_context_required: ja.run.secureContextRequired,
    run_dependency_unavailable: ja.run.dependencyUnavailable,
    run_dependency_limit: ja.run.dependencyLimit,
    run_size_limit: ja.run.sizeLimit,
    run_depth_limit: ja.run.depthLimit,
    run_css_cycle: ja.run.cssCycle,
    run_dynamic_import: ja.run.dynamicImport,
    run_host_unavailable: ja.run.hostUnavailable,
  };
  return (
    (messages[code] ?? ja.run.preparationFailed) +
    (path.length ? ja.run.errorTarget(path.join(":")) : "")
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
        <h2 id="html-run-title">{ja.run.title}</h2>
        <button type="button" onClick={onClose}>
          {ja.common.close}
        </button>
      </header>
      <p>
        {path} — {ja.run.snapshot}
      </p>
      <p>{ja.run.iosUnverified}</p>
      {error ? (
        <p role="alert">{error}</p>
      ) : !running ? (
        <p role="status">{ja.run.preparing}</p>
      ) : (
        <p role="status">{ja.run.running(bundle?.dependencies.length)}</p>
      )}
      {bundle && !error ? (
        <iframe
          ref={frame}
          title={ja.run.hostTitle}
          src={`${bundle.origin}/`}
          referrerPolicy="no-referrer"
        />
      ) : null}
    </dialog>
  );
}
