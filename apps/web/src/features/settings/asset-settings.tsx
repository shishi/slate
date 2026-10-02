import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BrowserApi } from "../../app";

export function AssetSettings({
  api,
  onClose,
}: {
  api: BrowserApi;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [assetDirectory, setAssetDirectory] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (!api.getSettings) throw new Error("settings_unavailable");
        const settings = await api.getSettings();
        if (active) {
          setAssetDirectory(settings.assetDirectory);
          setLoaded(true);
        }
      } catch {
        if (active)
          setError(
            "設定を読み込めませんでした。接続を確認して開き直してください。",
          );
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [api]);

  useEffect(() => {
    if (loaded) dialogRef.current?.querySelector("input")?.focus();
  }, [loaded]);

  const save = async () => {
    if (!loaded || !api.updateSettings || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const settings = await api.updateSettings({ assetDirectory });
      setAssetDirectory(settings.assetDirectory);
      setNotice("設定を保存しました。");
    } catch {
      setError("設定を保存できませんでした。接続と添付先を確認してください。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog
      aria-labelledby="asset-settings-title"
      className="operation-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      ref={dialogRef}
    >
      <h2 id="asset-settings-title">設定</h2>
      <p>
        添付先はサーバー共通で、すべての端末に適用されます。画面レイアウトは端末ごとに保存されます。
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label>
          添付先ディレクトリー
          <input
            aria-describedby="asset-settings-description"
            autoComplete="off"
            disabled={!loaded || saving}
            onChange={(event) => {
              setAssetDirectory(event.currentTarget.value);
              setNotice(null);
            }}
            required
            type="text"
            value={assetDirectory}
          />
        </label>
        <p id="asset-settings-description">
          Vault 相対のパスを指定します（例:
          media/images）。既存の添付ファイルは移動しません。
        </p>
        {loading ? <p role="status">設定を読み込んでいます。</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        {notice ? <p role="status">{notice}</p> : null}
        <div className="dialog-actions">
          <button onClick={onClose} type="button">
            閉じる
          </button>
          <button
            disabled={!loaded || !api.updateSettings || saving}
            type="submit"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
