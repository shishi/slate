import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  PROPERTY_TYPES,
  type PropertyType,
  type PropertyTypes,
} from "../../../../../shared/property-types";
import { NetworkError, PendingMutationError } from "../../api/client";
import type { TimestampRepairPreviewResponse } from "../../api/generated";
import type { BrowserApi } from "../../app";
import { ja } from "../../ui/ja";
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

export function ManagedTimestamps({ source }: { source: string }) {
  const model = parseFrontmatterProperties(source);
  return (
    <dl className="managed-timestamps" aria-label={ja.properties.timestamps}>
      {(["created_at", "updated_at"] as const).map((key) => {
        const property =
          model.status === "valid"
            ? model.properties.find((candidate) => candidate.key === key)
            : undefined;
        return (
          <div key={key} title={`${key} · ${ja.properties.managed}`}>
            <dt>{ja.properties.timestampLabels[key]}</dt>
            <dd>
              {property?.kind === "datetime" || property?.kind === "date" ? (
                <time dateTime={property.value}>
                  {property.value
                    .replace(/[Tt]/, " ")
                    .replace(/(Z|[+-]\d{2}:\d{2})$/, " $1")}
                </time>
              ) : model.status === "invalid" ? (
                ja.properties.timestampInvalidYaml
              ) : property ? (
                ja.properties.timestampInvalid
              ) : (
                ja.properties.timestampMissing
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function PropertiesContainer({ children }: { children: ReactNode }) {
  return (
    <section
      aria-label={ja.properties.title}
      className="markdown-properties markdown-properties-pane"
    >
      <h2>{ja.properties.title}</h2>
      {children}
    </section>
  );
}

const kindLabels: Record<EditableScalarKind, string> = {
  text: ja.properties.types.text,
  number: ja.properties.types.number,
  boolean: ja.properties.types.boolean,
  date: ja.properties.types.date,
  datetime: ja.properties.types.datetime,
  link: ja.properties.types.link,
};

function patchErrorMessage(
  result: Exclude<FrontmatterPatchResult, { ok: true }>,
): string {
  switch (result.reason) {
    case "invalid_source":
      return ja.properties.invalidYaml(result.line, result.column);
    case "managed_property":
      return ja.properties.managedError;
    case "duplicate_key":
      return ja.properties.duplicateError;
    case "unsupported_value":
      return ja.properties.unsupportedError;
    case "stale_property":
    case "stale_list_item":
      return ja.properties.staleError;
    case "missing_property":
    case "missing_list_item":
      return ja.properties.missingError;
    case "serialization_failed":
      return ja.properties.serializationError;
    case "invalid_key":
      return ja.properties.invalidName;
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
        <option value="">{ja.properties.selectKind}</option>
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
          <li key={item.index}>
            <ScalarInput
              label={ja.properties.item(index + 1)}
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
                {ja.properties.deleteItem(index + 1)}
              </button>
            ) : null}
          </li>
        ))}
      </ol>
      {!property.managed ? (
        <div className="property-list-addition">
          <KindSelect
            label={ja.properties.addItemKind}
            onChange={selectKind}
            value={newKind}
          />
          {newValue ? (
            <ScalarInput
              label={ja.properties.addItemValue}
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
            {ja.properties.addItem}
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
      aria-label={ja.properties.property(property.key)}
      className="markdown-property"
    >
      {editable ? (
        <div className="property-name-actions">
          <label>
            {ja.properties.name}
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
            {ja.properties.rename}
          </button>
          <button
            onClick={() => apply(deleteFrontmatterProperty(source, property))}
            type="button"
          >
            {ja.properties.remove}
          </button>
        </div>
      ) : (
        <h3>{property.key}</h3>
      )}
      {property.managed ? (
        <p className="property-note">{ja.properties.managed}</p>
      ) : null}
      {!property.managed && onTypeChange ? (
        <div>
          <label>
            {ja.properties.sharedType}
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
              <option value="">{ja.properties.inferType}</option>
              {PROPERTY_TYPES.map((kind) => (
                <option key={kind} value={kind}>
                  {ja.properties.types[kind]}
                </option>
              ))}
            </select>
          </label>
          {mismatch ? (
            <p role="status">
              {ja.properties.mismatch(
                property.kind === "unsupported"
                  ? ja.properties.unsupportedYaml
                  : ja.properties.types[property.kind],
                ja.properties.types[declared],
              )}
            </p>
          ) : null}
          {declared && onConvert ? (
            <button
              type="button"
              disabled={typeBusy || conversionBlocked}
              onClick={() => onConvert(property.key, declared)}
            >
              {ja.properties.previewConversion}
            </button>
          ) : null}
        </div>
      ) : null}
      {property.kind === "unsupported" ? (
        <div aria-label={ja.properties.readOnlyYaml} role="note">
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
          label={ja.properties.value}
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
  repairBlockedReason = null,
  onPreviewTimestampRepair,
  onRepairTimestamps,
  api,
  onConvertProperty,
}: {
  source: string;
  onChange: (source: string) => void;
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
            setTypeMessage(ja.properties.loadTypesFailed);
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
      setTypeMessage(ja.properties.savedType);
    } catch (error) {
      setTypeMessage(
        error instanceof NetworkError
          ? ja.properties.saveTypeUnconfirmed
          : ja.properties.saveTypeFailed,
      );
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
        ja.properties.repairPreviewFailed(
          error instanceof Error ? error.message : String(error),
        ),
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
      setRepairMessage(warning ?? ja.properties.repaired);
    } catch (error) {
      setRepairPreview(null);
      setRepairMessage(
        error instanceof PendingMutationError
          ? ja.app.operationUnconfirmed
          : ja.properties.repairFailed(
              error instanceof Error ? error.message : String(error),
            ),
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
  const invalidNumber = () => setMutationError(ja.properties.finiteNumber);
  const selectNewKind = (kind: KindSelection) => {
    setNewKind(kind);
    setNewValue(kind ? valueForKind(kind) : null);
  };

  if (model.status === "invalid") {
    return (
      <PropertiesContainer>
        <p role="alert">
          {ja.properties.invalidYaml(model.line, model.column)}
        </p>
      </PropertiesContainer>
    );
  }

  const missingManaged = ["created_at", "updated_at"].filter(
    (key) =>
      model.status === "absent" ||
      !model.properties.some((property) => property.key === key),
  );
  const editableProperties = model.properties.filter(
    (property) => !property.managed,
  );

  return (
    <PropertiesContainer>
      {missingManaged.length > 0 ? (
        <div>
          <p className="property-note">
            {ja.properties.missingManaged(missingManaged)}
          </p>
          {onPreviewTimestampRepair ? (
            <button
              type="button"
              disabled={Boolean(repairBlockedReason) || repairBusy}
              onClick={() => void previewRepair()}
            >
              {ja.properties.previewRepair}
            </button>
          ) : null}
          {repairBlockedReason && onPreviewTimestampRepair ? (
            <p className="property-note">{repairBlockedReason}</p>
          ) : null}
        </div>
      ) : null}
      {repairPreview ? (
        <section
          aria-label={ja.properties.repairTitle}
          className="timestamp-repair-preview"
        >
          <h3>{ja.properties.estimates}</h3>
          <p>{ja.properties.estimateHelp}</p>
          <dl>
            {repairPreview.estimates.map((estimate) => (
              <div key={estimate.field}>
                <dt>{ja.properties.estimate(estimate.field)}</dt>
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
                      filesystem_birthtime: ja.properties.birthtime,
                      earliest_retained_observation: ja.properties.observation,
                      filesystem_mtime: ja.properties.mtime,
                    }[estimate.source]
                  }
                </dd>
              </div>
            ))}
          </dl>
          <details open>
            <summary>{ja.properties.repairedDocument}</summary>
            <pre>{repairPreview.content}</pre>
          </details>
          <button
            type="button"
            disabled={Boolean(repairBlockedReason) || repairBusy}
            onClick={() => void confirmRepair()}
          >
            {ja.properties.confirmRepair}
          </button>
          <button
            type="button"
            disabled={repairBusy}
            onClick={() => {
              setRepairPreview(null);
              setRepairMessage(null);
            }}
          >
            {ja.properties.cancelRepair}
          </button>
        </section>
      ) : null}
      {repairMessage ? <p role="status">{repairMessage}</p> : null}
      {typeMessage ? <p role="status">{typeMessage}</p> : null}
      {editableProperties.length === 0 ? (
        <p>{ja.properties.empty}</p>
      ) : (
        <div className="markdown-property-list">
          {editableProperties.map((property) => (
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
      <section aria-label={ja.properties.add} className="property-addition">
        <label>
          {ja.properties.newName}
          <input
            onChange={(event) => setNewKey(event.currentTarget.value)}
            value={newKey}
          />
        </label>
        <KindSelect
          label={ja.properties.newKind}
          onChange={selectNewKind}
          value={newKind}
        />
        {newValue ? (
          <ScalarInput
            label={ja.properties.newValue}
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
          {ja.properties.add}
        </button>
      </section>
    </PropertiesContainer>
  );
}
