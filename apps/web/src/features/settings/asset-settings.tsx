import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BrowserApi } from "../../app";
import type { StorageOverview } from "../../sync/sync-engine";
import { ja } from "../../ui/ja";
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
  onTextSizeChange,
}: {
  api: BrowserApi;
  onClose: () => void;
  readStorageOverview?: () => Promise<StorageOverview>;
  eraseLocalData?: () => Promise<void>;
  layout: LayoutState;
  onLayoutChange: (layout: LayoutState) => void;
  onTextSizeChange?: (limits: {
    textWarningMiB: number;
    textMaxMiB: number;
  }) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [assetDirectory, setAssetDirectory] = useState("");
  const [autoUpdateLinks, setAutoUpdateLinks] = useState(true);
  const [textWarningMiB, setTextWarningMiB] = useState(10);
  const [textMaxMiB, setTextMaxMiB] = useState(50);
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
        if (active) setStorageError(ja.settings.storageFailed);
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
          setAutoUpdateLinks(settings.autoUpdateLinks ?? true);
          setTextWarningMiB(settings.textWarningMiB ?? 10);
          setTextMaxMiB(settings.textMaxMiB ?? 50);
          setLoaded(true);
        }
      } catch {
        if (active) setError(ja.settings.loadFailed);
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
      const settings = await api.updateSettings({
        assetDirectory,
        autoUpdateLinks,
        textWarningMiB,
        textMaxMiB,
      });
      setAssetDirectory(settings.assetDirectory);
      setAutoUpdateLinks(settings.autoUpdateLinks ?? true);
      setTextWarningMiB(settings.textWarningMiB ?? 10);
      setTextMaxMiB(settings.textMaxMiB ?? 50);
      onTextSizeChange?.({
        textWarningMiB: settings.textWarningMiB ?? 10,
        textMaxMiB: settings.textMaxMiB ?? 50,
      });
      setNotice(ja.settings.saved);
    } catch {
      setError(ja.settings.saveFailed);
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
        {confirmErasure ? ja.settings.eraseTitle : ja.settings.title}
      </h2>
      {confirmErasure ? (
        <>
          <p>{ja.settings.eraseLocal}</p>
          <p>{ja.settings.eraseServer}</p>
          <p>{ja.settings.eraseRequests}</p>
          <button type="button" onClick={() => setConfirmErasure(false)}>
            {ja.common.cancel}
          </button>
          <button type="button" onClick={() => void eraseLocalData?.()}>
            {ja.settings.erase}
          </button>
        </>
      ) : (
        <>
          <p>{ja.settings.scope}</p>
          <section
            className="device-settings"
            aria-labelledby="device-settings-title"
          >
            <h3 id="device-settings-title">{ja.settings.deviceTitle}</h3>
            {(
              [
                ["editorLineWrapping", ja.settings.lineWrapping],
                ["editorLineNumbers", ja.settings.lineNumbers],
                ["searchRegex", ja.settings.searchRegex],
                ["searchCurrentFileOnly", ja.settings.searchCurrentFileOnly],
                ["scrollSyncEnabled", ja.settings.scrollSync],
                ["explorerCollapsed", ja.settings.collapseExplorer],
                ["tocCollapsed", ja.settings.collapseRightPane],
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
                ["markdownViewMode", ja.settings.markdownMode],
                ["htmlViewMode", ja.settings.htmlMode],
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
                  <option value="source">{ja.common.source}</option>
                  <option value="safe">{ja.common.safePreview}</option>
                  <option value="split">{ja.common.splitPreview}</option>
                </select>
              </label>
            ))}
          </section>
          <section aria-labelledby="local-storage-title">
            <h3 id="local-storage-title">{ja.settings.storageTitle}</h3>
            <p>{ja.settings.storageScope}</p>
            <p>{ja.settings.persistenceWarning}</p>
            {storageOverview ? (
              <>
                <p>
                  {ja.settings.usage}{" "}
                  {storageOverview.estimate?.usage === undefined ? (
                    ja.common.unavailable
                  ) : (
                    <span>
                      {storageOverview.estimate.usage.toLocaleString("ja-JP")}{" "}
                      {ja.common.bytes}
                    </span>
                  )}
                </p>
                <p>
                  {ja.settings.capacity}{" "}
                  {storageOverview.estimate?.quota === undefined ? (
                    ja.common.unavailable
                  ) : (
                    <span>
                      {storageOverview.estimate.quota.toLocaleString("ja-JP")}{" "}
                      {ja.common.bytes}
                    </span>
                  )}
                </p>
                <p>
                  {ja.settings.persistence}{" "}
                  {storageOverview.persistentStorage === null
                    ? ja.settings.persistenceUnknown
                    : storageOverview.persistentStorage
                      ? ja.settings.persistenceGranted
                      : ja.settings.persistenceDenied}
                </p>
                <h4>{ja.settings.onlineOnly}</h4>
                {storageOverview.onlineOnlyFiles.length === 0 ? (
                  <p>{ja.settings.noOnlineOnly}</p>
                ) : (
                  <ul className="storage-overview-files">
                    {storageOverview.onlineOnlyFiles.map((file) => (
                      <li key={file.path}>
                        <span>{file.path}</span> —{" "}
                        {file.size.toLocaleString("ja-JP")} {ja.common.bytes} —{" "}
                        <span>
                          {file.cacheExclusion === "lru"
                            ? ja.settings.excludedOld
                            : file.cacheExclusion === "quota"
                              ? ja.settings.excludedInitial
                              : ja.settings.exclusionUnknown}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}
            {storageLoading ? (
              <p role="status">{ja.settings.storageLoading}</p>
            ) : null}
            {storageError ? <p role="alert">{storageError}</p> : null}
            {!readStorageOverview ? (
              <p>{ja.settings.storageUnavailable}</p>
            ) : null}
            <button
              disabled={!readStorageOverview || storageLoading}
              onClick={() => setStorageRead((current) => current + 1)}
              type="button"
            >
              {ja.settings.refresh}
            </button>
            <button
              type="button"
              disabled={!eraseLocalData}
              onClick={() => setConfirmErasure(true)}
            >
              {ja.settings.eraseVault}
            </button>
            {!eraseLocalData ? <p>{ja.settings.eraseUnavailable}</p> : null}
          </section>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <h3>{ja.settings.sharedTitle}</h3>
            <label>
              {ja.settings.assetDirectory}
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
              {ja.settings.assetDescription}
            </p>
            <label>
              <input
                type="checkbox"
                checked={autoUpdateLinks}
                disabled={!loaded || saving}
                onChange={(event) => {
                  setAutoUpdateLinks(event.currentTarget.checked);
                  setNotice(null);
                }}
              />
              {ja.settings.autoUpdateLinks}
            </label>
            <p>{ja.settings.linkUpdateDescription}</p>
            <h3>{ja.settings.excludedEntriesTitle}</h3>
            <p>{ja.settings.excludedEntries}</p>
            <label>
              {ja.settings.textWarningMiB}
              <input
                type="number"
                min="0"
                step="any"
                required
                disabled={!loaded || saving}
                value={textWarningMiB}
                onChange={(event) => {
                  setTextWarningMiB(event.currentTarget.valueAsNumber);
                  setNotice(null);
                }}
              />
            </label>
            <label>
              {ja.settings.textMaxMiB}
              <input
                type="number"
                min={textWarningMiB}
                step="any"
                required
                disabled={!loaded || saving}
                value={textMaxMiB}
                onChange={(event) => {
                  setTextMaxMiB(event.currentTarget.valueAsNumber);
                  setNotice(null);
                }}
              />
            </label>
            {loading ? <p role="status">{ja.settings.loading}</p> : null}
            {error ? <p role="alert">{error}</p> : null}
            {notice ? <p role="status">{notice}</p> : null}
            <div className="dialog-actions">
              <button onClick={onClose} type="button">
                {ja.common.close}
              </button>
              <button
                disabled={!loaded || !api.updateSettings || saving}
                type="submit"
              >
                {saving ? ja.common.saving : ja.common.save}
              </button>
            </div>
          </form>
        </>
      )}
    </dialog>
  );
}
