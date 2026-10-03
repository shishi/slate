export const PROPERTY_TYPES = [
  "text",
  "number",
  "boolean",
  "date",
  "datetime",
  "link",
  "list",
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];
export type PropertyTypes = Record<string, PropertyType>;
export const PROPERTY_TYPE_LABELS: Record<PropertyType, string> = {
  text: "テキスト",
  number: "数値",
  boolean: "真偽値",
  date: "日付",
  datetime: "日時",
  link: "内部リンク",
  list: "リスト",
};
