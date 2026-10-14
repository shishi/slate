import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NetworkError } from "../../api/client";
import type { ServerSettings } from "../../api/generated";
import type { BrowserApi } from "../../app";
import type { StorageOverview } from "../../sync/sync-engine";
import { ja } from "../../ui/ja";
import type {
  LayoutState,
  PersistedDocumentViewMode,
} from "../workspace/layout-state";

export function AssetSettings({
  initialSection,
  api,
  onClose,
  readStorageOverview,
  eraseLocalData,
  layout,
  onLayoutChange,
  onSettingsChange,
}: {
  initialSection?: "persistence" | "erase";
  api: BrowserApi;
  onClose: () => void;
  readStorageOverview?: () => Promise<StorageOverview>;
  eraseLocalData?: () => Promise<void>;
  layout: LayoutState;
  onLayoutChange: (layout: LayoutState) => void;
  onSettingsChange?: (settings: ServerSettings) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const assetFoldersRef = useRef<HTMLDialogElement>(null);
  const [showAssetFolders, setShowAssetFolders] = useState(false);
  const [assetDirectory, setAssetDirectory] = useState("");
  const [savedSettings, setSavedSettings] = useState<ServerSettings | null>(
    null,
  );
  const assetDirectories = savedSettings
    ? (savedSettings.assetDirectories ?? [savedSettings.assetDirectory])
    : [];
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
  const [confirmErasure, setConfirmErasure] = useState(
    initialSection === "erase",
  );
  const [requestingPersistence, setRequestingPersistence] = useState(false);
  const [persistenceNotice, setPersistenceNotice] = useState<string | null>(
    null,
  );
  const secureContext = globalThis.isSecureContext === true;
  const canRequestPersistence =
    secureContext && typeof navigator.storage?.persist === "function";
  const [localFonts, setLocalFonts] = useState<string[]>([]);
  const [loadingFonts, setLoadingFonts] = useState(false);
  const [fontNotice, setFontNotice] = useState<string | null>(null);
  const [manualFonts, setManualFonts] = useState<string[]>([]);
  const fontWindow = window as Window & {
    queryLocalFonts?: () => Promise<Array<{ family: string }>>;
  };
  const canListFonts =
    secureContext && typeof fontWindow.queryLocalFonts === "function";
  const proportionalFonts = [
    "Noto Sans JP",
    "BIZ UDPGothic",
    "BIZ UDPMincho",
    "Noto Serif JP",
  ];
  const monospaceFonts = ["NOTONOTO", "UDEV Gothic NF"];
  const loadLocalFonts = async () => {
    if (!canListFonts || loadingFonts) return;
    setLoadingFonts(true);
    setFontNotice(null);
    try {
      const fonts = await fontWindow.queryLocalFonts?.();
      const families = [...new Set(fonts?.map((font) => font.family))].sort(
        (a, b) => a.localeCompare(b),
      );
      setLocalFonts(families);
      setFontNotice(ja.settings.localFontsLoaded(families.length));
    } catch {
      setFontNotice(ja.settings.localFontsFailed);
    } finally {
      setLoadingFonts(false);
    }
  };

  const requestPersistence = async () => {
    setRequestingPersistence(true);
    setPersistenceNotice(null);
    try {
      const granted = await navigator.storage.persist();
      setStorageOverview((current) =>
        current ? { ...current, persistentStorage: granted } : current,
      );
      setPersistenceNotice(
        granted
          ? ja.settings.persistenceSuccess
          : ja.settings.persistenceRejected,
      );
      setStorageRead((current) => current + 1);
    } catch {
      setPersistenceNotice(ja.settings.persistenceFailed);
    } finally {
      setRequestingPersistence(false);
    }
  };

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
    if (initialSection === "persistence") {
      const section = dialog.querySelector<HTMLElement>(".storage-protection");
      section?.scrollIntoView?.({ block: "nearest" });
      section?.focus();
    }
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, [initialSection]);

  useLayoutEffect(() => {
    if (!showAssetFolders) return;
    const dialog = assetFoldersRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, [showAssetFolders]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (!api.getSettings) throw new Error("settings_unavailable");
        const settings = await api.getSettings();
        if (active) {
          setSavedSettings(settings);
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
      setSavedSettings(settings);
      setAssetDirectory(settings.assetDirectory);
      setAutoUpdateLinks(settings.autoUpdateLinks ?? true);
      setTextWarningMiB(settings.textWarningMiB ?? 10);
      setTextMaxMiB(settings.textMaxMiB ?? 50);
      onSettingsChange?.(settings);
      setNotice(ja.settings.saved);
    } catch (error) {
      setError(
        error instanceof NetworkError
          ? ja.settings.saveUnconfirmed
          : ja.settings.saveFailed,
      );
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
      <header className="settings-heading">
        <h2 id="asset-settings-title">
          {confirmErasure ? ja.settings.eraseTitle : ja.settings.title}
        </h2>
        <button
          type="button"
          className="icon-button"
          aria-label={ja.common.close}
          title={ja.common.close}
          onClick={onClose}
        >
          <span aria-hidden="true">×</span>
        </button>
      </header>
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
          <section
            className="device-settings"
            aria-labelledby="device-settings-title"
          >
            <h3 id="device-settings-title">{ja.settings.deviceTitle}</h3>
            <p className="settings-help">{ja.settings.deviceScope}</p>
            <h4>{ja.settings.fontsTitle}</h4>
            {(
              [
                ["uiFontFamily", ja.settings.uiFont, ja.settings.uiFontName],
                [
                  "textFontFamily",
                  ja.settings.textFont,
                  ja.settings.textFontName,
                ],
                [
                  "codeFontFamily",
                  ja.settings.codeFont,
                  ja.settings.codeFontName,
                ],
              ] as const
            ).map(([key, label, nameLabel]) => {
              const bundled =
                key === "codeFontFamily" ? monospaceFonts : proportionalFonts;
              const value = layout[key] ?? "";
              const manual = manualFonts.includes(key);
              const available = [...bundled, ...localFonts];
              return (
                <div className="font-setting" key={key}>
                  <label>
                    {label}
                    <select
                      value={manual ? "custom" : value}
                      onChange={(event) => {
                        const selected = event.currentTarget.value;
                        setManualFonts((current) =>
                          selected === "custom"
                            ? [...current, key]
                            : current.filter((field) => field !== key),
                        );
                        if (selected !== "custom")
                          onLayoutChange({ ...layout, [key]: selected });
                      }}
                    >
                      <option value="">
                        {ja.settings.defaultFont(bundled[0] ?? "")}
                      </option>
                      <optgroup label={ja.settings.bundledFonts}>
                        {bundled
                          .toSorted((a, b) => a.localeCompare(b))
                          .map((family) => (
                            <option value={family} key={family}>
                              {family}
                            </option>
                          ))}
                      </optgroup>
                      {localFonts.length > 0 ? (
                        <optgroup label={ja.settings.localFonts}>
                          {localFonts
                            .filter((family) => !bundled.includes(family))
                            .map((family) => (
                              <option value={family} key={family}>
                                {family}
                              </option>
                            ))}
                        </optgroup>
                      ) : null}
                      {value && !available.includes(value) ? (
                        <option value={value}>{value}</option>
                      ) : null}
                      <option value="custom">{ja.settings.customFont}</option>
                    </select>
                  </label>
                  {manual ? (
                    <label>
                      {nameLabel}
                      <input
                        type="text"
                        value={value}
                        onChange={(event) =>
                          onLayoutChange({
                            ...layout,
                            [key]: event.currentTarget.value,
                          })
                        }
                      />
                    </label>
                  ) : null}
                  <p className="font-preview" data-font={key}>
                    日本語の表示 Aa Bb 0123 0O1l
                  </p>
                </div>
              );
            })}
            <p className="settings-help">{ja.settings.fontHelp}</p>
            <div className="font-actions">
              <button
                type="button"
                disabled={!canListFonts || loadingFonts}
                onClick={() => void loadLocalFonts()}
              >
                {loadingFonts
                  ? ja.settings.loadingLocalFonts
                  : ja.settings.loadLocalFonts}
              </button>
              <button
                type="button"
                onClick={() => {
                  setManualFonts([]);
                  onLayoutChange({
                    ...layout,
                    uiFontFamily: "",
                    textFontFamily: "",
                    codeFontFamily: "",
                  });
                }}
              >
                {ja.settings.resetFonts}
              </button>
            </div>
            <p className="settings-help">
              {canListFonts
                ? ja.settings.localFontsHelp
                : ja.settings.localFontsUnavailable}
            </p>
            {fontNotice ? <p role="status">{fontNotice}</p> : null}
            {(
              [
                ["editorLineWrapping", ja.settings.lineWrapping],
                ["editorLineNumbers", ja.settings.lineNumbers],
                ["scrollSyncEnabled", ja.settings.scrollSync],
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
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <h3>{ja.settings.sharedTitle}</h3>
            <p className="settings-help">{ja.settings.sharedScope}</p>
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
            <p className="settings-help" id="asset-settings-description">
              {ja.settings.assetDescription}
            </p>
            {savedSettings ? (
              <>
                <button
                  type="button"
                  className="asset-folders-button"
                  aria-haspopup="dialog"
                  onClick={() => setShowAssetFolders(true)}
                >
                  {ja.settings.assetFoldersButton(assetDirectories.length)}
                </button>
                {showAssetFolders ? (
                  <dialog
                    ref={assetFoldersRef}
                    aria-labelledby="asset-folders-title"
                    className="operation-dialog asset-folders-dialog"
                    onCancel={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      assetFoldersRef.current?.close?.();
                      setShowAssetFolders(false);
                    }}
                  >
                    <header className="asset-folders-heading">
                      <h2 id="asset-folders-title">
                        {ja.settings.assetFoldersTitle}
                      </h2>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={ja.common.close}
                        onClick={() => {
                          assetFoldersRef.current?.close?.();
                          setShowAssetFolders(false);
                        }}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </header>
                    <p className="settings-help">
                      {ja.settings.assetFoldersDescription}
                    </p>
                    <ul
                      aria-labelledby="asset-folders-title"
                      className="asset-folders"
                      // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable list must be reachable for keyboard scrolling.
                      tabIndex={0}
                    >
                      {assetDirectories.map((directory) => (
                        <li key={directory}>
                          <code>{directory}</code>
                          {directory === savedSettings.assetDirectory
                            ? ` — ${ja.settings.currentAssetDirectory}`
                            : null}
                        </li>
                      ))}
                    </ul>
                  </dialog>
                ) : null}
              </>
            ) : null}
            <label>
              <input
                type="checkbox"
                aria-describedby="link-update-description"
                checked={autoUpdateLinks}
                disabled={!loaded || saving}
                onChange={(event) => {
                  setAutoUpdateLinks(event.currentTarget.checked);
                  setNotice(null);
                }}
              />
              {ja.settings.autoUpdateLinks}
            </label>
            <p className="settings-help" id="link-update-description">
              {ja.settings.linkUpdateDescription}
            </p>
            <details className="settings-details">
              <summary>{ja.settings.excludedEntriesTitle}</summary>
              <p className="settings-help">{ja.settings.excludedEntries}</p>
            </details>
            <h4>{ja.settings.textLimitsTitle}</h4>
            <div className="settings-fields">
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
            </div>
            {loading ? <p role="status">{ja.settings.loading}</p> : null}
            {error ? <p role="alert">{error}</p> : null}
            {notice ? <p role="status">{notice}</p> : null}
            <div className="dialog-actions">
              <button
                disabled={!loaded || !api.updateSettings || saving}
                type="submit"
              >
                {saving ? ja.common.saving : ja.common.save}
              </button>
            </div>
          </form>
          <section aria-labelledby="local-storage-title">
            <h3 id="local-storage-title">{ja.settings.storageTitle}</h3>
            <p>{ja.settings.storageScope}</p>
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
            <div className="storage-protection" tabIndex={-1}>
              <h4>{ja.settings.persistenceTitle}</h4>
              <p className="settings-help">
                {ja.settings.persistenceDescription}
              </p>
              {!secureContext ? (
                <p className="settings-help">
                  {ja.settings.persistenceNeedsHttps}
                </p>
              ) : !canRequestPersistence ? (
                <p className="settings-help">
                  {ja.settings.persistenceUnsupported}
                </p>
              ) : storageOverview?.persistentStorage !== true ? (
                <>
                  <p className="settings-help">{ja.settings.persistenceHelp}</p>
                  <button
                    type="button"
                    disabled={requestingPersistence || storageLoading}
                    onClick={() => void requestPersistence()}
                  >
                    {requestingPersistence
                      ? ja.settings.persistenceRequesting
                      : ja.settings.persistenceRequest}
                  </button>
                </>
              ) : null}
              {persistenceNotice ? (
                <p role="status">{persistenceNotice}</p>
              ) : null}
              <p className="settings-help">{ja.settings.persistenceWarning}</p>
            </div>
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
        </>
      )}
    </dialog>
  );
}
