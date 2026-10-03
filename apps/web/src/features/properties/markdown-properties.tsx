import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  PROPERTY_TYPE_LABELS,
  PROPERTY_TYPES,
  type PropertyType,
  type PropertyTypes,
} from "../../../../../shared/property-types";
import type { TimestampRepairPreviewResponse } from "../../api/generated";
import type { BrowserApi } from "../../app";
import {
  addFrontmatterListItem,
  addFrontmatterProperty,
  deleteFrontmatterListItem,
  deleteFrontmatterProperty,
  type EditableScalarValue,
  type FrontmatterPatchResult,
  type FrontmatterProperty,
  parseFrontmatterProperties,
  propertyMatchesType,
  renameFrontmatterProperty,
  setFrontmatterListItem,
  setFrontmatterProperty,
} from "./frontmatter-properties";

type EditableScalarKind = EditableScalarValue["kind"];
type KindSelection = "" | EditableScalarKind;

function PropertiesContainer({
  children,
  pane,
}: {
  children: ReactNode;
  pane: boolean;
}) {
  return pane ? (
    <section
      aria-label="属性"
      className="markdown-properties markdown-properties-pane"
    >
      <h2>属性</h2>
      {children}
    </section>
  ) : (
    <details className="markdown-properties" open>
      <summary>属性</summary>
      {children}
    </details>
  );
}

const kindLabels: Record<EditableScalarKind, string> = {
  text: "テキスト",
  number: "数値",
  boolean: "真偽値",
  date: "日付",
  datetime: "日時",
  link: "内部リンク",
};

function patchErrorMessage(
  result: Exclude<FrontmatterPatchResult, { ok: true }>,
): string {
  switch (result.reason) {
    case "invalid_source":
      return `${result.line}行${result.column}列のYAMLが不正です。ソースを修正してください。`;
    case "managed_property":
      return "created_at と updated_at は自動管理されるため変更できません。";
    case "duplicate_key":
      return "同じ名前の属性がすでにあります。";
    case "unsupported_value":
      return "入力値の種類を維持できないため変更しませんでした。";
    case "stale_property":
    case "stale_list_item":
      return "属性が更新されています。現在の値を確認してやり直してください。";
    case "missing_property":
    case "missing_list_item":
      return "対象の属性が見つかりません。";
    case "serialization_failed":
      return "YAMLを安全に書き戻せませんでした。ソースは変更していません。";
    case "invalid_key":
      return "空でなく、改行を含まない属性名を入力してください。";
  }
}

function valueForKind(kind: EditableScalarKind): EditableScalarValue {
  if (kind === "number") return { kind, value: 0 };
  if (kind === "boolean") return { kind, value: false };
  return { kind, value: "" };
}

function ScalarInput({
  label,
  value,
  readOnly = false,
  onChange,
  onInvalidNumber,
}: {
  label: string;
  value: EditableScalarValue;
  readOnly?: boolean;
  onChange?: (value: EditableScalarValue) => void;
  onInvalidNumber?: () => void;
}) {
  if (value.kind === "boolean") {
    return (
      <label>
        {label}
        <input
          checked={value.value}
          disabled={readOnly}
          onChange={(event) =>
            onChange?.({ kind: "boolean", value: event.currentTarget.checked })
          }
          type="checkbox"
        />
      </label>
    );
  }
  if (value.kind === "number") {
    return (
      <label>
        {label}
        <input
          onChange={(event) => {
            const literal = event.currentTarget.value;
            const number = Number(literal);
            if (literal.trim() === "" || !Number.isFinite(number)) {
              onInvalidNumber?.();
              return;
            }
            onChange?.({ kind: "number", value: number });
          }}
          readOnly={readOnly}
          type="number"
          value={value.value}
        />
      </label>
    );
  }
  return (
    <label>
      {label}
      <input
        onChange={(event) =>
          onChange?.({ kind: value.kind, value: event.currentTarget.value })
        }
        readOnly={readOnly}
        type={
          value.kind === "date" && !value.value.startsWith("0000-")
            ? "date"
            : "text"
        }
        value={value.value}
      />
    </label>
  );
}

function KindSelect({
  label,
  value,
  onChange,
}: {
  label: string;
  value: KindSelection;
  onChange: (kind: KindSelection) => void;
}) {
  return (
    <label>
      {label}
      <select
        onChange={(event) =>
          onChange(event.currentTarget.value as KindSelection)
        }
        value={value}
      >
        <option value="">種類を選択</option>
        {Object.entries(kindLabels).map(([kind, name]) => (
          <option key={kind} value={kind}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

function ListPropertyEditor({
  property,
  source,
  apply,
  invalidNumber,
}: {
  property: Extract<FrontmatterProperty, { kind: "list" }>;
  source: string;
  apply: (result: FrontmatterPatchResult) => boolean;
  invalidNumber: () => void;
}) {
  const [newKind, setNewKind] = useState<KindSelection>("");
  const [newValue, setNewValue] = useState<EditableScalarValue | null>(null);

  const selectKind = (kind: KindSelection) => {
    setNewKind(kind);
    setNewValue(kind ? valueForKind(kind) : null);
  };

  return (
    <div className="property-list-editor">
      <ol>
        {property.items.map((item, index) => (
          <li key={item.identity}>
            <ScalarInput
              label={`項目 ${index + 1}`}
              onChange={(value) =>
                apply(
                  setFrontmatterListItem(
                    source,
                    property,
                    { index: item.index, identity: item.identity },
                    value,
                  ),
                )
              }
              onInvalidNumber={invalidNumber}
              readOnly={property.managed}
              value={item}
            />
            {!property.managed ? (
              <button
                onClick={() =>
                  apply(
                    deleteFrontmatterListItem(source, property, {
                      index: item.index,
                      identity: item.identity,
                    }),
                  )
                }
                type="button"
              >
                項目 {index + 1}を削除
              </button>
            ) : null}
          </li>
        ))}
      </ol>
      {!property.managed ? (
        <div className="property-list-addition">
          <KindSelect
            label="追加する項目の種類"
            onChange={selectKind}
            value={newKind}
          />
          {newValue ? (
            <ScalarInput
              label="追加する項目の値"
              onChange={setNewValue}
              onInvalidNumber={invalidNumber}
              value={newValue}
            />
          ) : null}
          <button
            disabled={!newValue}
            onClick={() => {
              if (!newValue) return;
              if (apply(addFrontmatterListItem(source, property, newValue))) {
                setNewKind("");
                setNewValue(null);
              }
            }}
            type="button"
          >
            項目を追加
          </button>
        </div>
      ) : null}
    </div>
  );
}

function PropertyEditor({
  property,
  source,
  apply,
  invalidNumber,
  types,
  onTypeChange,
  onConvert,
  typeBusy,
  conversionBlocked,
}: {
  property: FrontmatterProperty;
  source: string;
  apply: (result: FrontmatterPatchResult) => boolean;
  invalidNumber: () => void;
  types: PropertyTypes;
  onTypeChange?: (key: string, kind: PropertyType | null) => void;
  onConvert?: (key: string, kind: PropertyType) => void;
  typeBusy: boolean;
  conversionBlocked: boolean;
}) {
  const [nextKey, setNextKey] = useState(property.key);
  useEffect(() => setNextKey(property.key), [property.key]);
  const editable = !property.managed && property.kind !== "unsupported";
  const declared = Object.hasOwn(types, property.key)
    ? types[property.key]
    : undefined;
  const mismatch =
    declared !== undefined && !propertyMatchesType(property, declared);

  return (
    <section
      aria-label={`プロパティー ${property.key}`}
      className="markdown-property"
    >
      {editable ? (
        <div className="property-name-actions">
          <label>
            属性名
            <input
              onChange={(event) => setNextKey(event.currentTarget.value)}
              value={nextKey}
            />
          </label>
          <button
            disabled={nextKey === property.key}
            onClick={() =>
              apply(renameFrontmatterProperty(source, property, nextKey))
            }
            type="button"
          >
            属性名を変更
          </button>
          <button
            onClick={() => apply(deleteFrontmatterProperty(source, property))}
            type="button"
          >
            属性を削除
          </button>
        </div>
      ) : (
        <h3>{property.key}</h3>
      )}
      {property.managed ? (
        <p className="property-note">自動管理・読み取り専用</p>
      ) : null}
      {!property.managed && onTypeChange ? (
        <div>
          <label>
            Vault共通型
            <select
              value={declared ?? ""}
              disabled={typeBusy || !navigator.onLine}
              onChange={(event) =>
                onTypeChange(
                  property.key,
                  event.currentTarget.value
                    ? (event.currentTarget.value as PropertyType)
                    : null,
                )
              }
            >
              <option value="">ファイルの値から判断</option>
              {PROPERTY_TYPES.map((kind) => (
                <option key={kind} value={kind}>
                  {PROPERTY_TYPE_LABELS[kind]}
                </option>
              ))}
            </select>
          </label>
          {mismatch ? (
            <p role="status">
              型が不一致です。値は{" "}
              {property.kind === "unsupported"
                ? "未対応のYAML"
                : PROPERTY_TYPE_LABELS[property.kind]}
              、共通型は {PROPERTY_TYPE_LABELS[declared]}{" "}
              です。値を保持し、変換まで読み取り専用にします。
            </p>
          ) : null}
          {declared && onConvert ? (
            <button
              type="button"
              disabled={typeBusy || conversionBlocked}
              onClick={() => onConvert(property.key, declared)}
            >
              値の変換をプレビュー
            </button>
          ) : null}
        </div>
      ) : null}
      {property.kind === "unsupported" ? (
        <div aria-label="読み取り専用のYAML" role="note">
          <pre>{property.raw}</pre>
        </div>
      ) : property.kind === "list" ? (
        <fieldset
          disabled={mismatch}
          style={{ border: 0, margin: 0, padding: 0 }}
        >
          <ListPropertyEditor
            apply={apply}
            invalidNumber={invalidNumber}
            property={property}
            source={source}
          />
        </fieldset>
      ) : (
        <ScalarInput
          label="値"
          onChange={(value) =>
            apply(setFrontmatterProperty(source, property, value, types))
          }
          onInvalidNumber={invalidNumber}
          readOnly={property.managed || mismatch}
          value={
            declared === "text" && typeof property.value === "string"
              ? { kind: "text", value: property.value }
              : property
          }
        />
      )}
    </section>
  );
}

export function MarkdownProperties({
  source,
  onChange,
  pane = false,
  repairBlockedReason = null,
  onPreviewTimestampRepair,
  onRepairTimestamps,
  api,
  onConvertProperty,
}: {
  source: string;
  onChange: (source: string) => void;
  pane?: boolean;
  api?: Pick<BrowserApi, "getPropertyTypes" | "setPropertyType">;
  onConvertProperty?: (key: string, kind: PropertyType) => void;
  repairBlockedReason?: string | null;
  onPreviewTimestampRepair?: () => Promise<
    TimestampRepairPreviewResponse | undefined
  >;
  onRepairTimestamps?: (
    preview: TimestampRepairPreviewResponse,
  ) => Promise<string | undefined>;
}) {
  const model = parseFrontmatterProperties(source);
  const [types, setTypes] = useState<PropertyTypes>({});
  const [typesReady, setTypesReady] = useState(false);
  const [typeBusy, setTypeBusy] = useState(false);
  const [typeMessage, setTypeMessage] = useState<string | null>(null);
  const typesGeneration = useRef(0);
  const getTypes = api?.getPropertyTypes;
  useEffect(() => {
    if (!getTypes) return;
    let active = true;
    const load = () => {
      const generation = ++typesGeneration.current;
      void getTypes().then(
        (result) => {
          if (active && generation === typesGeneration.current) {
            setTypes(result);
            setTypesReady(true);
            setTypeMessage(null);
          }
        },
        () => {
          if (active && generation === typesGeneration.current)
            setTypeMessage(
              "Vault共通型を取得できませんでした。型の設定は接続後に行えます。",
            );
        },
      );
    };
    load();
    window.addEventListener("focus", load);
    window.addEventListener("online", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
      window.removeEventListener("online", load);
    };
  }, [getTypes]);
  const changeType = async (key: string, kind: PropertyType | null) => {
    if (!api?.setPropertyType || typeBusy) return;
    const generation = ++typesGeneration.current;
    setTypeBusy(true);
    try {
      const result = await api.setPropertyType(key, kind);
      if (generation === typesGeneration.current) setTypes(result);
      setTypeMessage("共通型を保存しました。文書の値は自動変換しません。");
    } catch {
      setTypeMessage("共通型を保存できませんでした。接続を確認してください。");
    } finally {
      setTypeBusy(false);
    }
  };
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState("");
  const [newKind, setNewKind] = useState<KindSelection>("");
  const [newValue, setNewValue] = useState<EditableScalarValue | null>(null);
  const [repairPreview, setRepairPreview] =
    useState<TimestampRepairPreviewResponse | null>(null);
  const [repairBusy, setRepairBusy] = useState(false);
  const [repairMessage, setRepairMessage] = useState<string | null>(null);
  const sourceRef = useRef(source);
  useEffect(() => {
    sourceRef.current = source;
    setRepairPreview(null);
    setRepairMessage(null);
  }, [source]);

  const previewRepair = async () => {
    if (!onPreviewTimestampRepair || repairBlockedReason || repairBusy) return;
    const expectedSource = source;
    setRepairBusy(true);
    setRepairMessage(null);
    try {
      const preview = await onPreviewTimestampRepair();
      if (sourceRef.current === expectedSource && preview)
        setRepairPreview(preview);
    } catch (error) {
      setRepairMessage(
        `修復プレビューを取得できませんでした: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setRepairBusy(false);
    }
  };
  const confirmRepair = async () => {
    if (
      !onRepairTimestamps ||
      !repairPreview ||
      repairBlockedReason ||
      repairBusy
    )
      return;
    setRepairBusy(true);
    setRepairMessage(null);
    try {
      const warning = await onRepairTimestamps(repairPreview);
      setRepairPreview(null);
      setRepairMessage(
        warning ?? "管理日時を修復しました。履歴から元に戻せます。",
      );
    } catch (error) {
      setRepairPreview(null);
      setRepairMessage(
        `管理日時を修復できませんでした。プレビューからやり直してください: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setRepairBusy(false);
    }
  };

  const apply = (result: FrontmatterPatchResult): boolean => {
    if (!result.ok) {
      setMutationError(patchErrorMessage(result));
      return false;
    }
    setMutationError(null);
    if (result.source !== source) onChange(result.source);
    return true;
  };
  const invalidNumber = () =>
    setMutationError("有限の数値を入力してください。");
  const selectNewKind = (kind: KindSelection) => {
    setNewKind(kind);
    setNewValue(kind ? valueForKind(kind) : null);
  };

  if (model.status === "invalid") {
    return (
      <PropertiesContainer pane={pane}>
        <p role="alert">
          {model.line}行{model.column}
          列のYAMLが不正です。ソースを修正してください。
        </p>
      </PropertiesContainer>
    );
  }

  const missingManaged = ["created_at", "updated_at"].filter(
    (key) =>
      model.status === "absent" ||
      !model.properties.some((property) => property.key === key),
  );

  return (
    <PropertiesContainer pane={pane}>
      {missingManaged.length > 0 ? (
        <div>
          <p className="property-note">
            {missingManaged.join(" と ")} は次の保存成功時に作成されます。
          </p>
          {onPreviewTimestampRepair ? (
            <button
              type="button"
              disabled={Boolean(repairBlockedReason) || repairBusy}
              onClick={() => void previewRepair()}
            >
              管理日時の修復プレビュー
            </button>
          ) : null}
          {repairBlockedReason && onPreviewTimestampRepair ? (
            <p className="property-note">{repairBlockedReason}</p>
          ) : null}
        </div>
      ) : null}
      {repairPreview ? (
        <section
          aria-label="管理日時の修復"
          className="timestamp-repair-preview"
        >
          <h3>管理日時の推定値</h3>
          <p>
            実際の作成日時を保証する値ではありません。推定元と修復後の内容を確認してください。
          </p>
          <dl>
            {repairPreview.estimates.map((estimate) => (
              <div key={estimate.field}>
                <dt>{estimate.field}（推定値）</dt>
                <dd>
                  <time dateTime={estimate.value}>
                    {new Date(estimate.value).toLocaleString("ja-JP", {
                      timeZone: "Asia/Tokyo",
                      hour12: false,
                    })}{" "}
                    JST
                  </time>
                </dd>
                <dd>
                  {
                    {
                      filesystem_birthtime: "ファイル作成日時",
                      earliest_retained_observation: "保持された最古の観測日時",
                      filesystem_mtime: "ファイル更新日時",
                    }[estimate.source]
                  }
                </dd>
              </div>
            ))}
          </dl>
          <details open>
            <summary>修復後のドキュメント</summary>
            <pre>{repairPreview.content}</pre>
          </details>
          <button
            type="button"
            disabled={Boolean(repairBlockedReason) || repairBusy}
            onClick={() => void confirmRepair()}
          >
            確認した推定値で修復
          </button>
          <button
            type="button"
            disabled={repairBusy}
            onClick={() => {
              setRepairPreview(null);
              setRepairMessage(null);
            }}
          >
            修復をキャンセル
          </button>
        </section>
      ) : null}
      {repairMessage ? <p role="status">{repairMessage}</p> : null}
      {typeMessage ? <p role="status">{typeMessage}</p> : null}
      {model.status === "absent" || model.properties.length === 0 ? (
        <p>編集できる属性はまだありません。</p>
      ) : (
        <div className="markdown-property-list">
          {model.properties.map((property) => (
            <PropertyEditor
              types={types}
              typeBusy={typeBusy}
              onTypeChange={
                typesReady && api?.setPropertyType
                  ? (key, kind) => void changeType(key, kind)
                  : undefined
              }
              onConvert={onConvertProperty}
              conversionBlocked={Boolean(repairBlockedReason)}
              apply={apply}
              invalidNumber={invalidNumber}
              key={property.key}
              property={property}
              source={source}
            />
          ))}
        </div>
      )}
      {mutationError ? <p role="alert">{mutationError}</p> : null}
      <section aria-label="属性を追加" className="property-addition">
        <label>
          新しい属性名
          <input
            onChange={(event) => setNewKey(event.currentTarget.value)}
            value={newKey}
          />
        </label>
        <KindSelect
          label="新しい属性の種類"
          onChange={selectNewKind}
          value={newKind}
        />
        {newValue ? (
          <ScalarInput
            label="新しい属性の値"
            onChange={setNewValue}
            onInvalidNumber={invalidNumber}
            value={newValue}
          />
        ) : null}
        <button
          disabled={!newKey.trim() || !newValue}
          onClick={() => {
            if (!newValue) return;
            if (apply(addFrontmatterProperty(source, newKey, newValue))) {
              setNewKey("");
              setNewKind("");
              setNewValue(null);
            }
          }}
          type="button"
        >
          属性を追加
        </button>
      </section>
    </PropertiesContainer>
  );
}
