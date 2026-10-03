import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BrowserApi } from "../../app";
import type { StorageOverview } from "../../sync/sync-engine";
import type {
  LayoutState,
  PersistedDocumentViewMode,
} from "../workspace/layout-state";

export function AssetSettings({
  api,
  onClose,
  readStorageOverview,
  eraseLocalData,
  layout,
  onLayoutChange,
}: {
  api: BrowserApi;
  onClose: () => void;
  readStorageOverview?: () => Promise<StorageOverview>;
  eraseLocalData?: () => Promise<void>;
  layout: LayoutState;
  onLayoutChange: (layout: LayoutState) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [assetDirectory, setAssetDirectory] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [storageOverview, setStorageOverview] =
    useState<StorageOverview | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [storageRead, setStorageRead] = useState(0);
  const [confirmErasure, setConfirmErasure] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: storageRead requests a fresh snapshot on explicit refresh.
  useEffect(() => {
    if (!readStorageOverview) return;
    let active = true;
    setStorageLoading(true);
    setStorageError(null);
    void readStorageOverview()
      .then((overview) => {
        if (active) setStorageOverview(overview);
      })
      .catch(() => {
        if (active)
          setStorageError(
            "端末のストレージ情報を読み込めませんでした。表示を更新して再試行してください。",
          );
      })
      .finally(() => {
        if (active) setStorageLoading(false);
      });
    return () => {
      active = false;
    };
  }, [readStorageOverview, storageRead]);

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
    if (loaded)
      dialogRef.current
        ?.querySelector<HTMLInputElement>('input[name="assetDirectory"]')
        ?.focus();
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
      className="operation-dialog asset-settings-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (confirmErasure) setConfirmErasure(false);
        else onClose();
      }}
      ref={dialogRef}
    >
      <h2 id="asset-settings-title">
        {confirmErasure ? "端末内データの消去" : "設定"}
      </h2>
      {confirmErasure ? (
        <>
          <p>
            このブラウザーのこのサイトにある Vault
            の複製、下書き、保留操作、競合、復旧記録と Vault
            に関する端末設定と未添付の共有ファイルを消去します。未同期の内容は失われ、Undo
            できません。
          </p>
          <p>
            サーバーの
            Vault・履歴・Trash・設定、別のブラウザー・プロファイル・端末のデータは消去しません。オフライン端末の複製は遠隔消去できません。
          </p>
          <p>
            消去のために新たなサーバー変更は送信しません。すでに送信済みの処理は取り消せません。オフライン起動用のアプリは残ります。
          </p>
          <button type="button" onClick={() => setConfirmErasure(false)}>
            キャンセル
          </button>
          <button type="button" onClick={() => void eraseLocalData?.()}>
            消去する
          </button>
        </>
      ) : (
        <>
          <p>
            添付先はサーバー共通で、すべての端末に適用されます。表示とエディターの設定はこのブラウザーに保存され、オフラインでもすぐ反映されます。
          </p>
          <section
            className="device-settings"
            aria-labelledby="device-settings-title"
          >
            <h3 id="device-settings-title">この端末の表示とエディター</h3>
            {(
              [
                ["editorLineWrapping", "長い行を折り返す"],
                ["editorLineNumbers", "行番号を表示"],
                ["searchRegex", "検索に正規表現を使う"],
                ["searchCurrentFileOnly", "検索を現在のファイルに絞る"],
                ["scrollSyncEnabled", "ソースとプレビューのスクロールを連動"],
                ["explorerCollapsed", "Explorerを折りたたむ"],
                ["tocCollapsed", "右ペインを折りたたむ"],
              ] as const
            ).map(([key, label]) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={layout[key]}
                  onChange={(event) =>
                    onLayoutChange({
                      ...layout,
                      [key]: event.currentTarget.checked,
                    })
                  }
                />
                {label}
              </label>
            ))}
            {(
              [
                ["markdownViewMode", "Markdownの表示モード"],
                ["htmlViewMode", "HTMLの表示モード"],
              ] as const
            ).map(([key, label]) => (
              <label key={key}>
                {label}
                <select
                  value={layout[key]}
                  onChange={(event) =>
                    onLayoutChange({
                      ...layout,
                      [key]: event.currentTarget
                        .value as PersistedDocumentViewMode,
                    })
                  }
                >
                  <option value="source">ソース</option>
                  <option value="safe">Safe Preview</option>
                  <option value="split">ソースとSafe Preview</option>
                </select>
              </label>
            ))}
          </section>
          <section aria-labelledby="local-storage-title">
            <h3 id="local-storage-title">この端末のストレージ</h3>
            <p>
              使用量と容量は、このサイト全体のブラウザ保存領域の概算です。サーバーの
              Vault 使用量ではありません。
            </p>
            <p>
              永続化が許可されても、ブラウザのデータ消去でオフライン用データが失われることがあります。
            </p>
            {storageOverview ? (
              <>
                <p>
                  使用量:{" "}
                  {storageOverview.estimate?.usage === undefined ? (
                    "取得不可"
                  ) : (
                    <span>
                      {storageOverview.estimate.usage.toLocaleString("ja-JP")}{" "}
                      バイト
                    </span>
                  )}
                </p>
                <p>
                  容量:{" "}
                  {storageOverview.estimate?.quota === undefined ? (
                    "取得不可"
                  ) : (
                    <span>
                      {storageOverview.estimate.quota.toLocaleString("ja-JP")}{" "}
                      バイト
                    </span>
                  )}
                </p>
                <p>
                  永続化:{" "}
                  {storageOverview.persistentStorage === null
                    ? "確認不可"
                    : storageOverview.persistentStorage
                      ? "許可済み"
                      : "未許可"}
                </p>
                <h4>オンライン限定ファイル</h4>
                {storageOverview.onlineOnlyFiles.length === 0 ? (
                  <p>オンライン限定ファイルはありません。</p>
                ) : (
                  <ul className="storage-overview-files">
                    {storageOverview.onlineOnlyFiles.map((file) => (
                      <li key={file.path}>
                        <span>{file.path}</span> —{" "}
                        {file.size.toLocaleString("ja-JP")} バイト —{" "}
                        <span>
                          {file.cacheExclusion === "lru"
                            ? "容量不足で古く使っていない複製を除外"
                            : file.cacheExclusion === "quota"
                              ? "初期複製時の容量不足"
                              : "理由の記録なし"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}
            {storageLoading ? (
              <p role="status">端末のストレージ情報を読み込んでいます。</p>
            ) : null}
            {storageError ? <p role="alert">{storageError}</p> : null}
            {!readStorageOverview ? (
              <p>端末のストレージ情報は取得できません。</p>
            ) : null}
            <button
              disabled={!readStorageOverview || storageLoading}
              onClick={() => setStorageRead((current) => current + 1)}
              type="button"
            >
              表示を更新
            </button>
            <button
              type="button"
              disabled={!eraseLocalData}
              onClick={() => setConfirmErasure(true)}
            >
              この端末の Vault データを消去
            </button>
            {!eraseLocalData ? (
              <p>
                このブラウザーでは複数タブ間の安全な消去を保証できないため、アプリ内からの消去は利用できません。
              </p>
            ) : null}
          </section>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <h3>サーバー共通の添付先</h3>
            <label>
              添付先ディレクトリー
              <input
                aria-describedby="asset-settings-description"
                autoComplete="off"
                name="assetDirectory"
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
        </>
      )}
    </dialog>
  );
}
