import {
  type Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  type Pair,
  parseDocument,
  type Scalar,
  YAMLMap,
  type YAMLSeq,
} from "yaml";
import type {
  PropertyType,
  PropertyTypes,
} from "../../../../../shared/property-types";

export type PropertyKind =
  | "text"
  | "number"
  | "boolean"
  | "date"
  | "datetime"
  | "link"
  | "list"
  | "unsupported";

export type EditableScalarValue =
  | { kind: "text" | "date" | "datetime" | "link"; value: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean };

export type FrontmatterListItem = EditableScalarValue & {
  index: number;
  identity: string;
  raw: string;
};

type FrontmatterPropertyBase = {
  key: string;
  identity: string;
  managed: boolean;
  readOnly: boolean;
  raw: string;
};

export type FrontmatterProperty = FrontmatterPropertyBase &
  (
    | EditableScalarValue
    | { kind: "list"; items: FrontmatterListItem[] }
    | { kind: "unsupported" }
  );

export type FrontmatterModel =
  | { status: "absent"; properties: [] }
  | { status: "invalid"; line: number; column: number }
  | { status: "valid"; properties: FrontmatterProperty[] };

export type PropertyReference = {
  key: string;
  identity: string;
};

export type ListItemReference = {
  index: number;
  identity: string;
};

export type FrontmatterPatchResult =
  | { ok: true; source: string }
  | {
      ok: false;
      reason: "invalid_source";
      line: number;
      column: number;
    }
  | {
      ok: false;
      reason:
        | "managed_property"
        | "duplicate_key"
        | "unsupported_value"
        | "stale_property"
        | "missing_property"
        | "stale_list_item"
        | "missing_list_item"
        | "serialization_failed"
        | "invalid_key";
    };

type FrontmatterSplit =
  | {
      status: "absent";
      bom: string;
      body: string;
      newline: "\n" | "\r\n";
    }
  | { status: "unclosed" }
  | {
      status: "present";
      bom: string;
      opening: string;
      yaml: string;
      closing: string;
      body: string;
      newline: "\n" | "\r\n";
    };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function isManagedKey(key: string): boolean {
  return key === "created_at" || key === "updated_at";
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return day <= (daysInMonth[month - 1] ?? 0);
}

function isInternalLink(value: string): boolean {
  if (!value.startsWith("[[") || !value.endsWith("]]")) return false;
  const inner = value.slice(2, -2);
  if (inner.length === 0 || /[[\]\r\n]/.test(inner)) return false;
  const parts = inner.split("|");
  return parts.length <= 2 && parts.every((part) => part.length > 0);
}

function classifyString(value: string): EditableScalarValue {
  const date = ISO_DATE.exec(value);
  if (
    date &&
    isCalendarDate(Number(date[1]), Number(date[2]), Number(date[3]))
  ) {
    return { kind: "date", value };
  }

  const datetime = ISO_DATETIME.exec(value);
  if (
    datetime &&
    isCalendarDate(
      Number(datetime[1]),
      Number(datetime[2]),
      Number(datetime[3]),
    ) &&
    Number(datetime[4]) <= 23 &&
    Number(datetime[5]) <= 59 &&
    Number(datetime[6]) <= 59 &&
    (datetime[7] === undefined || Number(datetime[7]) <= 23) &&
    (datetime[8] === undefined || Number(datetime[8]) <= 59)
  ) {
    return { kind: "datetime", value };
  }

  if (isInternalLink(value)) return { kind: "link", value };
  return { kind: "text", value };
}

function classifyScalar(node: Scalar): EditableScalarValue | undefined {
  if (node.anchor || node.tag) return undefined;
  if (typeof node.value === "string") return classifyString(node.value);
  if (typeof node.value === "number" && Number.isFinite(node.value)) {
    return { kind: "number", value: node.value };
  }
  if (typeof node.value === "boolean") {
    return { kind: "boolean", value: node.value };
  }
  return undefined;
}

function rawNode(yaml: string, node: Node): string {
  const range = node.range;
  return range ? yaml.slice(range[0], range[1]) : "";
}

function rawPairValue(yaml: string, pair: Pair): string {
  const keyRange = isScalar(pair.key) ? pair.key.range : undefined;
  const value = pair.value;
  if (
    !keyRange ||
    (!isAlias(value) && !isScalar(value) && !isMap(value) && !isSeq(value))
  ) {
    return "";
  }
  const valueRange = value.range;
  if (!valueRange) return "";
  const separator = yaml.slice(keyRange[1], valueRange[1]);
  const colon = separator.indexOf(":");
  if (colon === -1) return rawNode(yaml, value);
  return separator.slice(colon + 1).trimStart();
}

function propertyIdentity(yaml: string, pair: Pair): string {
  const key = isScalar(pair.key) ? rawNode(yaml, pair.key) : "";
  return JSON.stringify([key, rawPairValue(yaml, pair)]);
}

function modelProperty(
  yaml: string,
  pair: Pair,
  key: string,
): FrontmatterProperty {
  const managed = isManagedKey(key);
  const raw = rawPairValue(yaml, pair);
  const base: FrontmatterPropertyBase = {
    key,
    identity: propertyIdentity(yaml, pair),
    managed,
    readOnly: managed,
    raw,
  };
  const value = pair.value;
  if (isScalar(value)) {
    const scalar = classifyScalar(value);
    if (scalar) return { ...base, ...scalar };
  } else if (isSeq(value) && !value.anchor && !value.tag) {
    const items: FrontmatterListItem[] = [];
    for (const [index, item] of value.items.entries()) {
      if (!isScalar(item))
        return { ...base, kind: "unsupported", readOnly: true };
      const scalar = classifyScalar(item);
      if (!scalar) return { ...base, kind: "unsupported", readOnly: true };
      const itemRaw = rawNode(yaml, item);
      items.push({
        ...scalar,
        index,
        identity: JSON.stringify([index, itemRaw]),
        raw: itemRaw,
      });
    }
    return { ...base, kind: "list", items };
  }
  return { ...base, kind: "unsupported", readOnly: true };
}

function splitFrontmatter(source: string): FrontmatterSplit {
  const bom = source.startsWith("\ufeff") ? "\ufeff" : "";
  const withoutBom = source.slice(bom.length);
  const opening = withoutBom.match(/^---[ \t]*(?:\r?\n|$)/);
  if (!opening) {
    const firstNewline = withoutBom.match(/\r\n|\n/);
    return {
      status: "absent",
      bom,
      body: withoutBom,
      newline: firstNewline?.[0] === "\r\n" ? "\r\n" : "\n",
    };
  }

  const remaining = withoutBom.slice(opening[0].length);
  const closing = remaining.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closing || closing.index === undefined) return { status: "unclosed" };
  const closingEnd = closing.index + closing[0].length;
  return {
    status: "present",
    bom,
    opening: opening[0],
    yaml: remaining.slice(0, closing.index),
    closing: closing[0],
    body: remaining.slice(closingEnd),
    newline: opening[0].includes("\r\n") ? "\r\n" : "\n",
  };
}

export function parseFrontmatterProperties(source: string): FrontmatterModel {
  const parts = splitFrontmatter(source);
  if (parts.status === "absent") return { status: "absent", properties: [] };
  if (parts.status === "unclosed") {
    return { status: "invalid", line: 1, column: 1 };
  }

  const lineCounter = new LineCounter();
  const document = parseDocument(parts.yaml, {
    keepSourceTokens: true,
    lineCounter,
    uniqueKeys: true,
  });
  const firstError = document.errors[0];
  if (firstError) {
    const position =
      firstError.linePos?.[0] ?? lineCounter.linePos(firstError.pos[0]);
    return {
      status: "invalid",
      line: position.line + 1,
      column: position.col,
    };
  }
  if (document.contents === null) {
    return { status: "valid", properties: [] };
  }
  if (!isMap(document.contents)) {
    const position = lineCounter.linePos(document.contents.range[0]);
    return {
      status: "invalid",
      line: position.line + 1,
      column: position.col,
    };
  }

  const properties: FrontmatterProperty[] = [];
  for (const pair of document.contents.items) {
    const key = pair.key;
    if (
      !isScalar(key) ||
      typeof key.value !== "string" ||
      key.anchor !== undefined ||
      key.tag !== undefined
    ) {
      const offset =
        (isAlias(key) || isScalar(key) || isMap(key) || isSeq(key)) && key.range
          ? key.range[0]
          : document.contents.range[0];
      const position = lineCounter.linePos(offset);
      return {
        status: "invalid",
        line: position.line + 1,
        column: position.col,
      };
    }
    properties.push(modelProperty(parts.yaml, pair, key.value));
  }
  return { status: "valid", properties };
}

type PatchContext = {
  split: Extract<FrontmatterSplit, { status: "absent" | "present" }>;
  document: Document;
  map: YAMLMap;
};

type ExistingPatchContext = PatchContext & {
  split: Extract<FrontmatterSplit, { status: "present" }>;
  pair: Pair;
  property: FrontmatterProperty;
};

function invalidSource(
  model: Extract<FrontmatterModel, { status: "invalid" }>,
) {
  return {
    ok: false as const,
    reason: "invalid_source" as const,
    line: model.line,
    column: model.column,
  };
}

function isValidKey(key: string): boolean {
  return key.trim().length > 0 && !/[\r\n]/.test(key);
}

function isValidScalarInput(value: EditableScalarValue): boolean {
  if (value.kind === "number") {
    return typeof value.value === "number" && Number.isFinite(value.value);
  }
  if (value.kind === "boolean") return typeof value.value === "boolean";
  return (
    typeof value.value === "string" &&
    classifyString(value.value).kind === value.kind
  );
}

function parsePatchDocument(yaml: string): Document {
  return parseDocument(yaml, {
    keepSourceTokens: true,
    uniqueKeys: true,
  });
}

function createMap(document: Document): YAMLMap {
  const map = new YAMLMap(document.schema);
  document.contents = map;
  return map;
}

function addContext(
  source: string,
): PatchContext | Exclude<FrontmatterPatchResult, { ok: true }> {
  const model = parseFrontmatterProperties(source);
  if (model.status === "invalid") return invalidSource(model);
  const split = splitFrontmatter(source);
  if (split.status === "unclosed") {
    return { ok: false, reason: "invalid_source", line: 1, column: 1 };
  }
  if (split.status === "absent") {
    const document = parsePatchDocument("");
    return { split, document, map: createMap(document) };
  }

  const document = parsePatchDocument(split.yaml);
  const map = isMap(document.contents)
    ? document.contents
    : createMap(document);
  return { split, document, map };
}

function existingContext(
  source: string,
  reference: PropertyReference,
): ExistingPatchContext | Exclude<FrontmatterPatchResult, { ok: true }> {
  const model = parseFrontmatterProperties(source);
  if (model.status === "invalid") return invalidSource(model);
  if (model.status === "absent") {
    return { ok: false, reason: "missing_property" };
  }
  const split = splitFrontmatter(source);
  if (split.status !== "present") {
    return { ok: false, reason: "missing_property" };
  }
  const document = parsePatchDocument(split.yaml);
  if (!isMap(document.contents)) {
    return { ok: false, reason: "missing_property" };
  }
  const pair = document.contents.items.find(
    (candidate) =>
      isScalar(candidate.key) && candidate.key.value === reference.key,
  );
  const property = model.properties.find(
    (candidate) => candidate.key === reference.key,
  );
  if (!pair || !property) return { ok: false, reason: "missing_property" };
  if (
    property.identity !== reference.identity ||
    propertyIdentity(split.yaml, pair) !== reference.identity
  ) {
    return { ok: false, reason: "stale_property" };
  }
  return { split, document, map: document.contents, pair, property };
}

function normalizeNewlines(text: string, newline: "\n" | "\r\n"): string {
  const lf = text.replace(/\r\n/g, "\n");
  return newline === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

function renderPatch(context: PatchContext): FrontmatterPatchResult {
  let yaml: string;
  try {
    yaml = normalizeNewlines(
      context.document.toString({ verifyAliasOrder: false }),
      context.split.newline,
    );
  } catch {
    return { ok: false, reason: "serialization_failed" };
  }
  if (context.split.status === "present") {
    return {
      ok: true,
      source: `${context.split.bom}${context.split.opening}${yaml}${context.split.closing}${context.split.body}`,
    };
  }
  const line = context.split.newline;
  return {
    ok: true,
    source: `${context.split.bom}---${line}${yaml}---${line}${context.split.body}`,
  };
}

export function addFrontmatterProperty(
  source: string,
  key: string,
  value: EditableScalarValue,
): FrontmatterPatchResult {
  if (isManagedKey(key)) return { ok: false, reason: "managed_property" };
  if (!isValidKey(key)) return { ok: false, reason: "invalid_key" };
  if (!isValidScalarInput(value)) {
    return { ok: false, reason: "unsupported_value" };
  }
  const context = addContext(source);
  if ("ok" in context) return context;
  if (
    context.map.items.some(
      (pair) => isScalar(pair.key) && pair.key.value === key,
    )
  ) {
    return { ok: false, reason: "duplicate_key" };
  }
  context.map.add({ key, value: context.document.createNode(value.value) });
  return renderPatch(context);
}

export function setFrontmatterProperty(
  source: string,
  reference: PropertyReference,
  value: EditableScalarValue,
  types?: PropertyTypes,
): FrontmatterPatchResult {
  const context = existingContext(source, reference);
  if ("ok" in context) return context;
  if (context.property.managed)
    return { ok: false, reason: "managed_property" };
  if (
    context.property.kind !== "unsupported" &&
    Object.hasOwn(types ?? {}, reference.key) &&
    types?.[reference.key] === "text" &&
    value.kind === "text" &&
    isScalar(context.pair.value) &&
    typeof context.pair.value.value === "string"
  ) {
    context.pair.value.value = value.value;
    return renderPatch(context);
  }
  if (
    context.property.kind === "unsupported" ||
    context.property.kind === "list" ||
    !isScalar(context.pair.value) ||
    context.property.kind !== value.kind ||
    !isValidScalarInput(value)
  ) {
    return { ok: false, reason: "unsupported_value" };
  }
  context.pair.value.value = value.value;
  return renderPatch(context);
}

export function propertyMatchesType(
  property: FrontmatterProperty,
  type: PropertyType,
): boolean {
  return (
    property.kind === type ||
    (type === "text" &&
      "value" in property &&
      typeof property.value === "string")
  );
}

export function convertFrontmatterProperty(
  source: string,
  reference: PropertyReference,
  type: PropertyType,
): FrontmatterPatchResult {
  const context = existingContext(source, reference);
  if ("ok" in context) return context;
  if (context.property.managed)
    return { ok: false, reason: "managed_property" };
  if (context.property.kind === "unsupported")
    return { ok: false, reason: "unsupported_value" };
  if (propertyMatchesType(context.property, type)) return { ok: true, source };
  const values =
    context.property.kind === "list"
      ? context.property.items.map((item) => item.value)
      : [context.property.value];
  let value: string | number | boolean | (string | number | boolean)[];
  if (type === "list") value = values;
  else {
    if (values.length !== 1) return { ok: false, reason: "unsupported_value" };
    const scalar = values[0];
    if (type === "text") value = String(scalar);
    else if (type === "number") {
      if (
        typeof scalar === "boolean" ||
        !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(
          String(scalar).trim(),
        ) ||
        !Number.isFinite(Number(scalar))
      )
        return { ok: false, reason: "unsupported_value" };
      value = Number(scalar);
    } else if (type === "boolean") {
      if (
        scalar !== true &&
        scalar !== false &&
        scalar !== "true" &&
        scalar !== "false"
      )
        return { ok: false, reason: "unsupported_value" };
      value = scalar === true || scalar === "true";
    } else {
      if (typeof scalar !== "string" || classifyString(scalar).kind !== type)
        return { ok: false, reason: "unsupported_value" };
      value = scalar;
    }
  }
  const previous = context.pair.value as Node;
  const node = context.document.createNode(value);
  node.comment = previous.comment;
  node.commentBefore = previous.commentBefore;
  node.spaceBefore = previous.spaceBefore;
  context.pair.value = node;
  return renderPatch(context);
}

export function renameFrontmatterProperty(
  source: string,
  reference: PropertyReference,
  nextKey: string,
): FrontmatterPatchResult {
  const context = existingContext(source, reference);
  if ("ok" in context) return context;
  if (context.property.managed)
    return { ok: false, reason: "managed_property" };
  if (context.property.kind === "unsupported") {
    return { ok: false, reason: "unsupported_value" };
  }
  if (isManagedKey(nextKey)) return { ok: false, reason: "managed_property" };
  if (!isValidKey(nextKey)) return { ok: false, reason: "invalid_key" };
  if (
    nextKey !== reference.key &&
    context.map.items.some(
      (pair) => isScalar(pair.key) && pair.key.value === nextKey,
    )
  ) {
    return { ok: false, reason: "duplicate_key" };
  }
  if (!isScalar(context.pair.key)) {
    return { ok: false, reason: "missing_property" };
  }
  context.pair.key.value = nextKey;
  return renderPatch(context);
}

export function deleteFrontmatterProperty(
  source: string,
  reference: PropertyReference,
): FrontmatterPatchResult {
  const context = existingContext(source, reference);
  if ("ok" in context) return context;
  if (context.property.managed)
    return { ok: false, reason: "managed_property" };
  if (context.property.kind === "unsupported") {
    return { ok: false, reason: "unsupported_value" };
  }
  const index = context.map.items.indexOf(context.pair);
  if (index === -1) return { ok: false, reason: "missing_property" };
  context.map.items.splice(index, 1);
  return renderPatch(context);
}

type ListPatchContext = ExistingPatchContext & {
  property: Extract<FrontmatterProperty, { kind: "list" }>;
  sequence: YAMLSeq<Node | null>;
};

function existingListContext(
  source: string,
  reference: PropertyReference,
): ListPatchContext | Exclude<FrontmatterPatchResult, { ok: true }> {
  const context = existingContext(source, reference);
  if ("ok" in context) return context;
  if (context.property.managed)
    return { ok: false, reason: "managed_property" };
  if (context.property.kind !== "list" || !isSeq(context.pair.value)) {
    return { ok: false, reason: "unsupported_value" };
  }
  return {
    ...context,
    property: context.property,
    sequence: context.pair.value as YAMLSeq<Node | null>,
  };
}

export function addFrontmatterListItem(
  source: string,
  reference: PropertyReference,
  value: EditableScalarValue,
): FrontmatterPatchResult {
  const context = existingListContext(source, reference);
  if ("ok" in context) return context;
  if (!isValidScalarInput(value)) {
    return { ok: false, reason: "unsupported_value" };
  }
  context.sequence.add(context.document.createNode(value.value));
  return renderPatch(context);
}

function currentListItem(
  context: ListPatchContext,
  reference: ListItemReference,
):
  | { model: FrontmatterListItem; node: Node }
  | Exclude<FrontmatterPatchResult, { ok: true }> {
  const model = context.property.items[reference.index];
  const node = context.sequence.items[reference.index];
  if (!model || !node) return { ok: false, reason: "missing_list_item" };
  if (model.identity !== reference.identity) {
    return { ok: false, reason: "stale_list_item" };
  }
  return { model, node };
}

export function setFrontmatterListItem(
  source: string,
  propertyReference: PropertyReference,
  itemReference: ListItemReference,
  value: EditableScalarValue,
): FrontmatterPatchResult {
  const context = existingListContext(source, propertyReference);
  if ("ok" in context) return context;
  const item = currentListItem(context, itemReference);
  if ("ok" in item) return item;
  if (
    item.model.kind !== value.kind ||
    !isValidScalarInput(value) ||
    !isScalar(item.node)
  ) {
    return { ok: false, reason: "unsupported_value" };
  }
  item.node.value = value.value;
  return renderPatch(context);
}

export function deleteFrontmatterListItem(
  source: string,
  propertyReference: PropertyReference,
  itemReference: ListItemReference,
): FrontmatterPatchResult {
  const context = existingListContext(source, propertyReference);
  if ("ok" in context) return context;
  const item = currentListItem(context, itemReference);
  if ("ok" in item) return item;
  context.sequence.items.splice(itemReference.index, 1);
  return renderPatch(context);
}
