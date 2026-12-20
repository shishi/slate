import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  PROPERTY_TYPES,
  type PropertyType,
  type PropertyTypes,
} from "../../../../../shared/property-types";
import { NetworkError, PendingMutationError } from "../../api/client";
import type { TimestampRepairPreviewResponse } from "../../api/generated";
import type { BrowserApi } from "../../app";
import { locale } from "../../ui/language";
import { messages } from "../../ui/messages";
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
    <dl
      className="managed-timestamps"
      aria-label={messages.properties.timestamps}
    >
      {(["created_at", "updated_at"] as const).map((key) => {
        const property =
          model.status === "valid"
            ? model.properties.find((candidate) => candidate.key === key)
            : undefined;
        return (
          <div key={key} title={`${key} · ${messages.properties.managed}`}>
            <dt>{messages.properties.timestampLabels[key]}</dt>
            <dd>
              {property?.kind === "datetime" || property?.kind === "date" ? (
                <time dateTime={property.value}>
                  {property.value
                    .replace(/[Tt]/, " ")
                    .replace(/(Z|[+-]\d{2}:\d{2})$/, " $1")}
                </time>
              ) : model.status === "invalid" ? (
                messages.properties.timestampInvalidYaml
              ) : property ? (
                messages.properties.timestampInvalid
              ) : (
                messages.properties.timestampMissing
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
      aria-label={messages.properties.title}
      className="markdown-properties markdown-properties-pane"
    >
      <h2>{messages.properties.title}</h2>
      {children}
    </section>
  );
}

const kindLabels: Record<EditableScalarKind, string> = {
  text: messages.properties.types.text,
  number: messages.properties.types.number,
  boolean: messages.properties.types.boolean,
  date: messages.properties.types.date,
  datetime: messages.properties.types.datetime,
  link: messages.properties.types.link,
};

function patchErrorMessage(
  result: Exclude<FrontmatterPatchResult, { ok: true }>,
): string {
  switch (result.reason) {
    case "invalid_source":
      return messages.properties.invalidYaml(result.line, result.column);
    case "managed_property":
      return messages.properties.managedError;
    case "duplicate_key":
      return messages.properties.duplicateError;
    case "unsupported_value":
      return messages.properties.unsupportedError;
    case "stale_property":
    case "stale_list_item":
      return messages.properties.staleError;
    case "missing_property":
    case "missing_list_item":
      return messages.properties.missingError;
    case "serialization_failed":
      return messages.properties.serializationError;
    case "invalid_key":
      return messages.properties.invalidName;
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
        <option value="">{messages.properties.selectKind}</option>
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
              label={messages.properties.item(index + 1)}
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
                {messages.properties.deleteItem(index + 1)}
              </button>
            ) : null}
          </li>
        ))}
      </ol>
      {!property.managed ? (
        <div className="property-list-addition">
          <KindSelect
            label={messages.properties.addItemKind}
            onChange={selectKind}
            value={newKind}
          />
          {newValue ? (
            <ScalarInput
              label={messages.properties.addItemValue}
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
            {messages.properties.addItem}
          </button>
        </div>
      ) : null}
    </div>
  );
}

type Feedback = { key: string | null; text: string };

function FeedbackMessage({
  feedback,
  role,
}: {
  feedback: Feedback;
  role: "alert" | "status";
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a repeated result must come back into view.
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [feedback]);
  return (
    <p ref={ref} role={role}>
      {feedback.text}
    </p>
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
  feedback,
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
  feedback: ReactNode;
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
      aria-label={messages.properties.property(property.key)}
      className="markdown-property"
    >
      {editable ? (
        <div className="property-name-actions">
          <label>
            {messages.properties.name}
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
            {messages.properties.rename}
          </button>
          <button
            onClick={() => apply(deleteFrontmatterProperty(source, property))}
            type="button"
          >
            {messages.properties.remove}
          </button>
        </div>
      ) : (
        <h3>{property.key}</h3>
      )}
      {property.managed ? (
        <p className="property-note">{messages.properties.managed}</p>
      ) : null}
      {!property.managed && onTypeChange ? (
        <div>
          <label>
            {messages.properties.sharedType}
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
              <option value="">{messages.properties.inferType}</option>
              {PROPERTY_TYPES.map((kind) => (
                <option key={kind} value={kind}>
                  {messages.properties.types[kind]}
                </option>
              ))}
            </select>
          </label>
          {mismatch ? (
            <p role="status">
              {messages.properties.mismatch(
                property.kind === "unsupported"
                  ? messages.properties.unsupportedYaml
                  : messages.properties.types[property.kind],
                messages.properties.types[declared],
              )}
            </p>
          ) : null}
          {declared && onConvert ? (
            <button
              type="button"
              disabled={typeBusy || conversionBlocked}
              onClick={() => onConvert(property.key, declared)}
            >
              {messages.properties.previewConversion}
            </button>
          ) : null}
        </div>
      ) : null}
      {property.kind === "unsupported" ? (
        <div aria-label={messages.properties.readOnlyYaml} role="note">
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
          label={messages.properties.value}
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
      {feedback}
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
  const [typeMessage, setTypeMessage] = useState<Feedback | null>(null);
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
            setTypeMessage({
              key: null,
              text: messages.properties.loadTypesFailed,
            });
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
      setTypeMessage({ key, text: messages.properties.savedType });
    } catch (error) {
      setTypeMessage({
        key,
        text:
          error instanceof NetworkError
            ? messages.properties.saveTypeUnconfirmed
            : messages.properties.saveTypeFailed,
      });
    } finally {
      setTypeBusy(false);
    }
  };
  const [mutationError, setMutationError] = useState<Feedback | null>(null);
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
    setMutationError(null);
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
        messages.properties.repairPreviewFailed(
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
      setRepairMessage(warning ?? messages.properties.repaired);
    } catch (error) {
      setRepairPreview(null);
      setRepairMessage(
        error instanceof PendingMutationError
          ? messages.app.operationUnconfirmed
          : messages.properties.repairFailed(
              error instanceof Error ? error.message : String(error),
            ),
      );
    } finally {
      setRepairBusy(false);
    }
  };

  const apply = (
    key: string | null,
    result: FrontmatterPatchResult,
  ): boolean => {
    if (!result.ok) {
      setMutationError({ key, text: patchErrorMessage(result) });
      return false;
    }
    setMutationError(null);
    if (result.source !== source) onChange(result.source);
    return true;
  };
  const invalidNumber = (key: string | null) =>
    setMutationError({ key, text: messages.properties.finiteNumber });
  const selectNewKind = (kind: KindSelection) => {
    setNewKind(kind);
    setNewValue(kind ? valueForKind(kind) : null);
  };

  if (model.status === "invalid") {
    return (
      <PropertiesContainer>
        <p role="alert">
          {messages.properties.invalidYaml(model.line, model.column)}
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
            {messages.properties.missingManaged(missingManaged)}
          </p>
          {onPreviewTimestampRepair ? (
            <button
              type="button"
              disabled={Boolean(repairBlockedReason) || repairBusy}
              onClick={() => void previewRepair()}
            >
              {messages.properties.previewRepair}
            </button>
          ) : null}
          {repairBlockedReason && onPreviewTimestampRepair ? (
            <p className="property-note">{repairBlockedReason}</p>
          ) : null}
        </div>
      ) : null}
      {repairPreview ? (
        <section
          aria-label={messages.properties.repairTitle}
          className="timestamp-repair-preview"
        >
          <h3>{messages.properties.estimates}</h3>
          <p>{messages.properties.estimateHelp}</p>
          <dl>
            {repairPreview.estimates.map((estimate) => (
              <div key={estimate.field}>
                <dt>{messages.properties.estimate(estimate.field)}</dt>
                <dd>
                  <time dateTime={estimate.value}>
                    {new Date(estimate.value).toLocaleString(locale, {
                      timeZone: "Asia/Tokyo",
                      hour12: false,
                    })}{" "}
                    JST
                  </time>
                </dd>
                <dd>
                  {
                    {
                      filesystem_birthtime: messages.properties.birthtime,
                      earliest_retained_observation:
                        messages.properties.observation,
                      filesystem_mtime: messages.properties.mtime,
                    }[estimate.source]
                  }
                </dd>
              </div>
            ))}
          </dl>
          <details open>
            <summary>{messages.properties.repairedDocument}</summary>
            <pre>{repairPreview.content}</pre>
          </details>
          <button
            type="button"
            disabled={Boolean(repairBlockedReason) || repairBusy}
            onClick={() => void confirmRepair()}
          >
            {messages.properties.confirmRepair}
          </button>
          <button
            type="button"
            disabled={repairBusy}
            onClick={() => {
              setRepairPreview(null);
              setRepairMessage(null);
            }}
          >
            {messages.properties.cancelRepair}
          </button>
        </section>
      ) : null}
      {repairMessage ? <p role="status">{repairMessage}</p> : null}
      {typeMessage &&
      !editableProperties.some(({ key }) => key === typeMessage.key) ? (
        <p role="status">{typeMessage.text}</p>
      ) : null}
      {editableProperties.length === 0 ? (
        <p>{messages.properties.empty}</p>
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
              apply={(result) => apply(property.key, result)}
              invalidNumber={() => invalidNumber(property.key)}
              feedback={
                <>
                  {typeMessage?.key === property.key ? (
                    <FeedbackMessage feedback={typeMessage} role="status" />
                  ) : null}
                  {mutationError?.key === property.key ? (
                    <FeedbackMessage feedback={mutationError} role="alert" />
                  ) : null}
                </>
              }
              key={property.key}
              property={property}
              source={source}
            />
          ))}
        </div>
      )}
      <section
        aria-label={messages.properties.add}
        className="property-addition"
      >
        <label>
          {messages.properties.newName}
          <input
            onChange={(event) => setNewKey(event.currentTarget.value)}
            value={newKey}
          />
        </label>
        <KindSelect
          label={messages.properties.newKind}
          onChange={selectNewKind}
          value={newKind}
        />
        {newValue ? (
          <ScalarInput
            label={messages.properties.newValue}
            onChange={setNewValue}
            onInvalidNumber={() => invalidNumber(null)}
            value={newValue}
          />
        ) : null}
        <button
          disabled={!newKey.trim() || !newValue}
          onClick={() => {
            if (!newValue) return;
            if (apply(null, addFrontmatterProperty(source, newKey, newValue))) {
              setNewKey("");
              setNewKind("");
              setNewValue(null);
            }
          }}
          type="button"
        >
          {messages.properties.add}
        </button>
      </section>
      {mutationError?.key === null ? (
        <FeedbackMessage feedback={mutationError} role="alert" />
      ) : null}
    </PropertiesContainer>
  );
}
