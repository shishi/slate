import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NetworkError } from "../../api/client";
import type { ServerSettings } from "../../api/generated";
import type { BrowserApi } from "../../app";
import type { StorageOverview } from "../../sync/sync-engine";
import type { ReloadFailure, SyncServices } from "../../sync/sync-provider";
import {
  type LanguageSetting,
  language,
  loadLanguageSetting,
  locale,
  resolveLanguage,
  saveLanguageSetting,
} from "../../ui/language";
import { messages } from "../../ui/messages";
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
  reloadPage,
  reloading = false,
}: {
  initialSection?: "language" | "persistence" | "erase";
  api: BrowserApi;
  onClose: () => void;
  readStorageOverview?: () => Promise<StorageOverview>;
  eraseLocalData?: () => Promise<void>;
  layout: LayoutState;
  onLayoutChange: (layout: LayoutState) => void;
  onSettingsChange?: (settings: ServerSettings) => void;
  reloadPage?: SyncServices["reloadPage"];
  /** Also true when the dialog was reopened while the page prepares to reload. */
  reloading?: boolean;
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
  const [languageSetting, setLanguageSetting] = useState(loadLanguageSetting);
  const [changingLanguage, setChangingLanguage] = useState(false);
  const reloadPending = changingLanguage || reloading;
  const [languageError, setLanguageError] = useState<string | null>(null);
  const hasUnsavedSettings =
    savedSettings !== null &&
    (assetDirectory !== savedSettings.assetDirectory ||
      autoUpdateLinks !== (savedSettings.autoUpdateLinks ?? true) ||
      textWarningMiB !== (savedSettings.textWarningMiB ?? 10) ||
      textMaxMiB !== (savedSettings.textMaxMiB ?? 50));
  const changeLanguage = async (next: LanguageSetting) => {
    const previous = languageSetting;
    setLanguageSetting(next);
    setLanguageError(null);
    let failure: ReloadFailure | "unsaved" | null = null;
    if (reloadPage && resolveLanguage(next) !== language) {
      setChangingLanguage(true);
      failure = hasUnsavedSettings
        ? "unsaved"
        : await reloadPage(() => saveLanguageSetting(next));
    } else {
      try {
        saveLanguageSetting(next);
      } catch {
        failure = "setting";
      }
    }
    if (!failure) return;
    setChangingLanguage(false);
    setLanguageSetting(previous);
    setLanguageError(
      {
        busy: messages.settings.languageBusy,
        offline: messages.settings.languageOffline,
        drafts: messages.settings.languageFailed,
        setting: messages.settings.languageStorageFailed,
        unsaved: messages.settings.languageUnsaved,
      }[failure],
    );
  };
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
      setFontNotice(messages.settings.localFontsLoaded(families.length));
    } catch {
      setFontNotice(messages.settings.localFontsFailed);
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
          ? messages.settings.persistenceSuccess
          : messages.settings.persistenceRejected,
      );
      setStorageRead((current) => current + 1);
    } catch {
      setPersistenceNotice(messages.settings.persistenceFailed);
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
        if (active) setStorageError(messages.settings.storageFailed);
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
    if (initialSection === "language")
      dialog.querySelector<HTMLElement>("[name=language]")?.focus();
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
        if (active) setError(messages.settings.loadFailed);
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
      setNotice(messages.settings.saved);
    } catch (error) {
      setError(
        error instanceof NetworkError
          ? messages.settings.saveUnconfirmed
          : messages.settings.saveFailed,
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
          {confirmErasure
            ? messages.settings.eraseTitle
            : messages.settings.title}
        </h2>
        <button
          type="button"
          className="icon-button"
          aria-label={messages.common.close}
          title={messages.common.close}
          onClick={onClose}
        >
          <span aria-hidden="true">×</span>
        </button>
      </header>
      {confirmErasure ? (
        <>
          <p>{messages.settings.eraseLocal}</p>
          <p>{messages.settings.eraseServer}</p>
          <p>{messages.settings.eraseRequests}</p>
          <button type="button" onClick={() => setConfirmErasure(false)}>
            {messages.common.cancel}
          </button>
          <button type="button" onClick={() => void eraseLocalData?.()}>
            {messages.settings.erase}
          </button>
        </>
      ) : (
        <>
          <section
            className="device-settings"
            aria-labelledby="device-settings-title"
          >
            <h3 id="device-settings-title">{messages.settings.deviceTitle}</h3>
            <p className="settings-help">{messages.settings.deviceScope}</p>
            <label>
              {messages.settings.languageTitle}
              <select
                aria-describedby="language-settings-description"
                name="language"
                disabled={reloadPending}
                value={languageSetting}
                onChange={(event) =>
                  void changeLanguage(
                    event.currentTarget.value as LanguageSetting,
                  )
                }
              >
                <option value="browser">
                  {messages.settings.languageBrowser}
                </option>
                <option value="ja" lang="ja">
                  日本語
                </option>
                <option value="en" lang="en">
                  English
                </option>
              </select>
            </label>
            <p className="settings-help" id="language-settings-description">
              {messages.settings.languageHelp}
            </p>
            {languageError ? <p role="alert">{languageError}</p> : null}
            <h4>{messages.settings.fontsTitle}</h4>
            {(
              [
                [
                  "uiFontFamily",
                  messages.settings.uiFont,
                  messages.settings.uiFontName,
                ],
                [
                  "textFontFamily",
                  messages.settings.textFont,
                  messages.settings.textFontName,
                ],
                [
                  "codeFontFamily",
                  messages.settings.codeFont,
                  messages.settings.codeFontName,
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
                        {messages.settings.defaultFont(bundled[0] ?? "")}
                      </option>
                      <optgroup label={messages.settings.bundledFonts}>
                        {bundled
                          .toSorted((a, b) => a.localeCompare(b))
                          .map((family) => (
                            <option value={family} key={family}>
                              {family}
                            </option>
                          ))}
                      </optgroup>
                      {localFonts.length > 0 ? (
                        <optgroup label={messages.settings.localFonts}>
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
                      <option value="custom">
                        {messages.settings.customFont}
                      </option>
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
            <p className="settings-help">{messages.settings.fontHelp}</p>
            <div className="font-actions">
              <button
                type="button"
                disabled={!canListFonts || loadingFonts}
                onClick={() => void loadLocalFonts()}
              >
                {loadingFonts
                  ? messages.settings.loadingLocalFonts
                  : messages.settings.loadLocalFonts}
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
                {messages.settings.resetFonts}
              </button>
            </div>
            <p className="settings-help">
              {canListFonts
                ? messages.settings.localFontsHelp
                : messages.settings.localFontsUnavailable}
            </p>
            {fontNotice ? <p role="status">{fontNotice}</p> : null}
            {(
              [
                ["editorLineWrapping", messages.settings.lineWrapping],
                ["editorLineNumbers", messages.settings.lineNumbers],
                ["scrollSyncEnabled", messages.settings.scrollSync],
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
                ["markdownViewMode", messages.settings.markdownMode],
                ["htmlViewMode", messages.settings.htmlMode],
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
                  <option value="source">{messages.common.source}</option>
                  <option value="safe">{messages.common.safePreview}</option>
                  <option value="split">{messages.common.splitPreview}</option>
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
            <h3>{messages.settings.sharedTitle}</h3>
            <p className="settings-help">{messages.settings.sharedScope}</p>
            <label>
              {messages.settings.assetDirectory}
              <input
                aria-describedby="asset-settings-description"
                autoComplete="off"
                name="assetDirectory"
                disabled={!loaded || saving || reloadPending}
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
              {messages.settings.assetDescription}
            </p>
            {savedSettings ? (
              <>
                <button
                  type="button"
                  className="asset-folders-button"
                  aria-haspopup="dialog"
                  onClick={() => setShowAssetFolders(true)}
                >
                  {messages.settings.assetFoldersButton(
                    assetDirectories.length,
                  )}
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
                        {messages.settings.assetFoldersTitle}
                      </h2>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={messages.common.close}
                        onClick={() => {
                          assetFoldersRef.current?.close?.();
                          setShowAssetFolders(false);
                        }}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </header>
                    <p className="settings-help">
                      {messages.settings.assetFoldersDescription}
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
                            ? ` — ${messages.settings.currentAssetDirectory}`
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
                disabled={!loaded || saving || reloadPending}
                onChange={(event) => {
                  setAutoUpdateLinks(event.currentTarget.checked);
                  setNotice(null);
                }}
              />
              {messages.settings.autoUpdateLinks}
            </label>
            <p className="settings-help" id="link-update-description">
              {messages.settings.linkUpdateDescription}
            </p>
            <details className="settings-details">
              <summary>{messages.settings.excludedEntriesTitle}</summary>
              <p className="settings-help">
                {messages.settings.excludedEntries}
              </p>
            </details>
            <h4>{messages.settings.textLimitsTitle}</h4>
            <div className="settings-fields">
              <label>
                {messages.settings.textWarningMiB}
                <input
                  type="number"
                  min="0"
                  step="any"
                  required
                  disabled={!loaded || saving || reloadPending}
                  value={textWarningMiB}
                  onChange={(event) => {
                    setTextWarningMiB(event.currentTarget.valueAsNumber);
                    setNotice(null);
                  }}
                />
              </label>
              <label>
                {messages.settings.textMaxMiB}
                <input
                  type="number"
                  min={textWarningMiB}
                  step="any"
                  required
                  disabled={!loaded || saving || reloadPending}
                  value={textMaxMiB}
                  onChange={(event) => {
                    setTextMaxMiB(event.currentTarget.valueAsNumber);
                    setNotice(null);
                  }}
                />
              </label>
            </div>
            {loading ? <p role="status">{messages.settings.loading}</p> : null}
            {error ? <p role="alert">{error}</p> : null}
            {notice ? <p role="status">{notice}</p> : null}
            <div className="dialog-actions">
              <button
                disabled={
                  !loaded || !api.updateSettings || saving || reloadPending
                }
                type="submit"
              >
                {saving ? messages.common.saving : messages.common.save}
              </button>
            </div>
          </form>
          <section aria-labelledby="local-storage-title">
            <h3 id="local-storage-title">{messages.settings.storageTitle}</h3>
            <p>{messages.settings.storageScope}</p>
            {storageOverview ? (
              <>
                <p>
                  {messages.settings.usage}{" "}
                  {storageOverview.estimate?.usage === undefined ? (
                    messages.common.unavailable
                  ) : (
                    <span>
                      {storageOverview.estimate.usage.toLocaleString(locale)}{" "}
                      {messages.common.bytes}
                    </span>
                  )}
                </p>
                <p>
                  {messages.settings.capacity}{" "}
                  {storageOverview.estimate?.quota === undefined ? (
                    messages.common.unavailable
                  ) : (
                    <span>
                      {storageOverview.estimate.quota.toLocaleString(locale)}{" "}
                      {messages.common.bytes}
                    </span>
                  )}
                </p>
                <p>
                  {messages.settings.persistence}{" "}
                  {storageOverview.persistentStorage === null
                    ? messages.settings.persistenceUnknown
                    : storageOverview.persistentStorage
                      ? messages.settings.persistenceGranted
                      : messages.settings.persistenceDenied}
                </p>
                <h4>{messages.settings.onlineOnly}</h4>
                {storageOverview.onlineOnlyFiles.length === 0 ? (
                  <p>{messages.settings.noOnlineOnly}</p>
                ) : (
                  <ul className="storage-overview-files">
                    {storageOverview.onlineOnlyFiles.map((file) => (
                      <li key={file.path}>
                        <span>{file.path}</span> —{" "}
                        {file.size.toLocaleString(locale)}{" "}
                        {messages.common.bytes} —{" "}
                        <span>
                          {file.cacheExclusion === "lru"
                            ? messages.settings.excludedOld
                            : file.cacheExclusion === "quota"
                              ? messages.settings.excludedInitial
                              : messages.settings.exclusionUnknown}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}
            <div className="storage-protection" tabIndex={-1}>
              <h4>{messages.settings.persistenceTitle}</h4>
              <p className="settings-help">
                {messages.settings.persistenceDescription}
              </p>
              {!secureContext ? (
                <p className="settings-help">
                  {messages.settings.persistenceNeedsHttps}
                </p>
              ) : !canRequestPersistence ? (
                <p className="settings-help">
                  {messages.settings.persistenceUnsupported}
                </p>
              ) : storageOverview?.persistentStorage !== true ? (
                <>
                  <p className="settings-help">
                    {messages.settings.persistenceHelp}
                  </p>
                  <button
                    type="button"
                    disabled={requestingPersistence || storageLoading}
                    onClick={() => void requestPersistence()}
                  >
                    {requestingPersistence
                      ? messages.settings.persistenceRequesting
                      : messages.settings.persistenceRequest}
                  </button>
                </>
              ) : null}
              {persistenceNotice ? (
                <p role="status">{persistenceNotice}</p>
              ) : null}
              <p className="settings-help">
                {messages.settings.persistenceWarning}
              </p>
            </div>
            {storageLoading ? (
              <p role="status">{messages.settings.storageLoading}</p>
            ) : null}
            {storageError ? <p role="alert">{storageError}</p> : null}
            {!readStorageOverview ? (
              <p>{messages.settings.storageUnavailable}</p>
            ) : null}
            <button
              disabled={!readStorageOverview || storageLoading}
              onClick={() => setStorageRead((current) => current + 1)}
              type="button"
            >
              {messages.settings.refresh}
            </button>
            <button
              type="button"
              disabled={!eraseLocalData || reloadPending}
              onClick={() => setConfirmErasure(true)}
            >
              {messages.settings.eraseVault}
            </button>
            {!eraseLocalData ? (
              <p>{messages.settings.eraseUnavailable}</p>
            ) : null}
          </section>
        </>
      )}
    </dialog>
  );
}
