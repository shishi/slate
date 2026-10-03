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
