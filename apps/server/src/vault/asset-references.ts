import { dirname, relative, resolve, sep } from "node:path";
import {
  extractVaultReferenceCandidates,
  type ReferenceSource,
} from "../../../../shared/asset-references";
import {
  standardTarget,
  wikiTarget,
} from "../../../../shared/document-references";

export * from "../../../../shared/asset-references";

function cleanReference(reference: string): string | undefined {
  const raw = reference.trim().replace(/^<|>$/g, "");
  if (
    !raw ||
    raw.startsWith("#") ||
    raw.startsWith("/") ||
    /^[a-z][a-z\d+.-]*:/i.test(raw)
  ) {
    return undefined;
  }
  const withoutFragment = raw.split(/[?#]/, 1)[0] ?? "";
  try {
    return decodeURIComponent(withoutFragment);
  } catch {
    return withoutFragment;
  }
}

export function resolveVaultReferences(
  input: ReferenceSource,
  existingPaths: ReadonlySet<string>,
): string[] {
  const resolved = new Set<string>();
  for (const reference of extractVaultReferenceCandidates(input)) {
    if (
      reference.rawTarget.startsWith("/") &&
      !reference.rawTarget.startsWith("//")
    ) {
      const target =
        reference.kind === "wiki"
          ? wikiTarget(
              input.path,
              reference.rawTarget,
              existingPaths,
              new Map(),
            )
          : standardTarget(input.path, reference.rawTarget, existingPaths);
      if (target) resolved.add(target);
      continue;
    }
    const clean = cleanReference(reference.rawTarget);
    if (!clean) continue;
    const combined = resolve("/", dirname(input.path), clean);
    const exact = relative("/", combined).split(sep).join("/");
    if (exact === ".." || exact.startsWith("../")) continue;
    if (existingPaths.has(exact)) {
      resolved.add(exact);
      continue;
    }
    if (clean.startsWith("./") || clean.startsWith("../")) continue;
    const suffix = clean.replace(/^\/+/, "");
    for (const path of existingPaths) {
      if (path === suffix || path.endsWith(`/${suffix}`)) resolved.add(path);
    }
  }
  return [...resolved];
}
