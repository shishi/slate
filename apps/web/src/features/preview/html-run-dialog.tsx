import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BrowserApi } from "../../app";
import { language } from "../../ui/language";
import { messages } from "../../ui/messages";
import { buildHtmlRunBundle } from "./html-run-bundle";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const [code, ...path] = message.split(":");
  const details: Record<string, string> = {
    run_unconfigured: messages.run.unconfigured,
    run_browser_unsupported: messages.run.browserUnsupported,
    run_secure_context_required: messages.run.secureContextRequired,
    run_dependency_unavailable: messages.run.dependencyUnavailable,
    run_dependency_limit: messages.run.dependencyLimit,
    run_size_limit: messages.run.sizeLimit,
    run_depth_limit: messages.run.depthLimit,
    run_css_cycle: messages.run.cssCycle,
    run_dynamic_import: messages.run.dynamicImport,
    run_host_unavailable: messages.run.hostUnavailable,
  };
  return (
    (details[code] ?? messages.run.preparationFailed) +
    (path.length ? messages.run.errorTarget(path.join(":")) : "")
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
          {
            type: "slate-run-start",
            html: bundle.html,
            lang: language,
            title: messages.run.frameTitle,
          },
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
        <h2 id="html-run-title">{messages.run.title}</h2>
        <button type="button" onClick={onClose}>
          {messages.common.close}
        </button>
      </header>
      <p>
        {path} — {messages.run.snapshot}
      </p>
      <p>{messages.run.iosUnverified}</p>
      {error ? (
        <p role="alert">{error}</p>
      ) : !running ? (
        <p role="status">{messages.run.preparing}</p>
      ) : (
        <p role="status">{messages.run.running(bundle?.dependencies.length)}</p>
      )}
      {bundle && !error ? (
        <iframe
          ref={frame}
          title={messages.run.hostTitle}
          src={`${bundle.origin}/`}
          referrerPolicy="no-referrer"
        />
      ) : null}
    </dialog>
  );
}
