export function hasUpperCase(query: string): boolean {
  return /[\p{Uppercase}\p{Titlecase_Letter}]/u.test(query);
}

export function literalPattern(
  value: string,
  { matchCase = hasUpperCase(value), global = false } = {},
): RegExp {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, (global ? "g" : "") + (matchCase ? "u" : "iu"));
}
