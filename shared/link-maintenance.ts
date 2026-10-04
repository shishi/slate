import type { ReferenceSource } from "./asset-references";
import {
  type MarkdownReferenceOccurrence,
  markdownReferenceOccurrences,
  standardTarget,
  type WebReferenceOccurrence,
  webReferenceOccurrences,
  wikiBasenameIndex,
  wikiTarget,
} from "./document-references";
import { hasMarkdownExtension, stripMarkdownExtension } from "./markdown-path";

export class UnsafeWikiTargetError extends Error {
  constructor() {
    super("unsafe_wiki_target");
    this.name = "UnsafeWikiTargetError";
  }
}

export type LinkRewrite = {
  kind: "markdown" | "wiki" | "html" | "css";
  oldTarget: string;
  newTarget: string;
  occurrences: number;
};

export type LinkRewriteFile = {
  path: string;
  movedPath: string;
  source: string;
  rewrittenSource: string;
  rewrites: LinkRewrite[];
};

export type DocumentLinkMovePlan = {
  sourcePath: string;
  destinationPath: string;
  files: LinkRewriteFile[];
  totalOccurrences: number;
};

export type LinkMove = {
  sourcePath: string;
  destinationPath: string;
};

export type DocumentLinkMovesPlan = {
  moves: LinkMove[];
  files: LinkRewriteFile[];
  totalOccurrences: number;
};

type PlanDocumentLinkMoveInput = {
  sourcePath: string;
  destinationPath: string;
  existingPaths: ReadonlySet<string>;
  sources: readonly ReferenceSource[];
};

type PlanDocumentLinkMovesInput = {
  moves: readonly LinkMove[];
  existingPaths: ReadonlySet<string>;
  sources: readonly ReferenceSource[];
  webReferences?: boolean;
};

function pathAtOrBelow(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function movedPath(path: string, moves: readonly LinkMove[]) {
  const move = moves.find(({ sourcePath }) => pathAtOrBelow(path, sourcePath));
  return move
    ? `${move.destinationPath}${path.slice(move.sourcePath.length)}`
    : path;
}

function targetSuffix(target: string): { path: string; suffix: string } {
  const query = target.indexOf("?");
  const fragment = target.indexOf("#");
  const boundary =
    query < 0 ? fragment : fragment < 0 ? query : Math.min(query, fragment);
  return boundary < 0
    ? { path: target, suffix: "" }
    : { path: target.slice(0, boundary), suffix: target.slice(boundary) };
}

function encodeMarkdownPath(path: string): string {
  return path
    .split("/")
    .map((segment) =>
      segment === "." || segment === ".."
        ? segment
        : encodeURIComponent(segment).replace(
            /[!'()*]/g,
            (character) =>
              `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
          ),
    )
    .join("/");
}

function relativeLinkPath(sourcePath: string, targetPath: string): string {
  const source = sourcePath.split("/").slice(0, -1);
  const target = targetPath.split("/");
  let common = 0;
  while (common < source.length && source[common] === target[common])
    common += 1;
  return (
    [...source.slice(common).map(() => ".."), ...target.slice(common)].join(
      "/",
    ) ||
    target.at(-1) ||
    ""
  );
}

function markdownTarget(
  oldTarget: string,
  newSourcePath: string,
  newTargetPath: string,
): string {
  const { path: oldPath, suffix } = targetSuffix(oldTarget);
  let relative = relativeLinkPath(newSourcePath, newTargetPath);
  relative = encodeMarkdownPath(relative);
  if (
    oldPath.startsWith("./") &&
    !relative.startsWith("./") &&
    !relative.startsWith("../")
  ) {
    relative = `./${relative}`;
  }
  return `${relative}${suffix}`;
}

function withoutOptionalMarkdownExtension(
  path: string,
  oldTarget: string,
  oldTargetPath: string,
) {
  return hasMarkdownExtension(oldTargetPath) &&
    !hasMarkdownExtension(oldTarget) &&
    hasMarkdownExtension(path)
    ? stripMarkdownExtension(path)
    : path;
}

function wikiReplacement(
  target: string,
  style: MarkdownReferenceOccurrence["replacementStyle"],
): string {
  const lastSegment = target.split("/").at(-1);
  if (
    !target ||
    target.trim() !== target ||
    !lastSegment ||
    lastSegment === "." ||
    lastSegment === ".." ||
    /[#|\]^]/.test(target) ||
    target.includes("\\")
  ) {
    throw new UnsafeWikiTargetError();
  }
  if (style === "yaml_single_quoted") return target.replaceAll("'", "''");
  if (style === "yaml_double_quoted") {
    return target.replaceAll('"', '\\"');
  }
  return target;
}

function rewrittenWikiTarget(
  oldTarget: string,
  oldTargetPath: string,
  newSourcePath: string,
  newTargetPath: string,
  newBasenames: ReadonlyMap<string, string | null>,
): string {
  if (oldTarget.startsWith("/")) {
    return `/${withoutOptionalMarkdownExtension(newTargetPath, oldTarget, oldTargetPath)}`;
  }
  if (oldTarget.startsWith("./") || oldTarget.startsWith("../")) {
    let relative = relativeLinkPath(newSourcePath, newTargetPath);
    relative = withoutOptionalMarkdownExtension(
      relative,
      oldTarget,
      oldTargetPath,
    );
    if (
      oldTarget.startsWith("./") &&
      !relative.startsWith("./") &&
      !relative.startsWith("../")
    ) {
      relative = `./${relative}`;
    }
    return relative;
  }
  if (oldTarget.includes("/")) {
    return withoutOptionalMarkdownExtension(
      newTargetPath,
      oldTarget,
      oldTargetPath,
    );
  }
  const basename = newTargetPath.split("/").at(-1) ?? "";
  if (newBasenames.get(basename) === newTargetPath) {
    return withoutOptionalMarkdownExtension(basename, oldTarget, oldTargetPath);
  }
  return withoutOptionalMarkdownExtension(
    newTargetPath,
    oldTarget,
    oldTargetPath,
  );
}

export function planDocumentLinkMoves(
  input: PlanDocumentLinkMovesInput,
): DocumentLinkMovesPlan {
  const existingAfter = new Set(
    [...input.existingPaths].map((path) => movedPath(path, input.moves)),
  );
  const basenamesBefore = wikiBasenameIndex(input.existingPaths);
  const basenamesAfter = wikiBasenameIndex(existingAfter);
  const files: LinkRewriteFile[] = [];
  let totalOccurrences = 0;

  for (const source of input.sources) {
    if (source.kind !== "markdown" && !input.webReferences) continue;
    const newSourcePath = movedPath(source.path, input.moves);
    const replacements: Array<{
      start: number;
      end: number;
      value: string;
      rewrite: LinkRewrite;
      attribute?: WebReferenceOccurrence["attribute"];
    }> = [];
    const occurrences = [
      ...(source.kind === "markdown"
        ? markdownReferenceOccurrences(source.source)
        : []),
      ...(input.webReferences ? webReferenceOccurrences(source) : []),
    ];
    for (const occurrence of occurrences) {
      const oldTargetPath =
        occurrence.kind === "wiki"
          ? wikiTarget(
              source.path,
              occurrence.rawTarget,
              input.existingPaths,
              basenamesBefore,
            )
          : standardTarget(
              source.path,
              occurrence.rawTarget,
              input.existingPaths,
            );
      if (!oldTargetPath) continue;
      const newTargetPath = movedPath(oldTargetPath, input.moves);
      const unchangedTargetPath =
        occurrence.kind === "wiki"
          ? wikiTarget(
              newSourcePath,
              occurrence.rawTarget,
              existingAfter,
              basenamesAfter,
            )
          : standardTarget(newSourcePath, occurrence.rawTarget, existingAfter);
      if (unchangedTargetPath === newTargetPath) continue;
      const newTarget =
        occurrence.kind === "wiki"
          ? rewrittenWikiTarget(
              occurrence.rawTarget,
              oldTargetPath,
              newSourcePath,
              newTargetPath,
              basenamesAfter,
            )
          : markdownTarget(occurrence.rawTarget, newSourcePath, newTargetPath);
      replacements.push({
        start: occurrence.start,
        end: occurrence.end,
        value:
          occurrence.kind === "wiki"
            ? wikiReplacement(newTarget, occurrence.replacementStyle)
            : occurrence.replacementStyle === "css_quoted"
              ? JSON.stringify(newTarget)
              : newTarget,
        ...("attribute" in occurrence
          ? { attribute: occurrence.attribute }
          : {}),
        rewrite: {
          kind: occurrence.kind,
          oldTarget: occurrence.rawTarget,
          newTarget,
          occurrences: occurrence.occurrences,
        },
      });
      totalOccurrences += occurrence.occurrences;
    }
    if (replacements.length === 0) continue;
    let rewrittenSource = source.source;
    const writes = new Map<
      string,
      { start: number; end: number; value: string }
    >();
    const attributes = new Map<string, typeof replacements>();
    for (const replacement of replacements) {
      const key = `${replacement.start}:${replacement.end}`;
      if (replacement.attribute) {
        const group = attributes.get(key) ?? [];
        group.push(replacement);
        attributes.set(key, group);
      } else writes.set(key, replacement);
    }
    for (const [key, group] of attributes) {
      const first = group[0];
      if (!first?.attribute) continue;
      let value = first.attribute.source;
      for (const replacement of group.sort(
        (left, right) =>
          (right.attribute?.start ?? 0) - (left.attribute?.start ?? 0),
      )) {
        if (!replacement.attribute) continue;
        value =
          value.slice(0, replacement.attribute.start) +
          replacement.value +
          value.slice(replacement.attribute.end);
      }
      writes.set(key, {
        start: first.start,
        end: first.end,
        value: `"${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}"`,
      });
    }
    for (const replacement of [...writes.values()].sort(
      (left, right) => right.start - left.start,
    )) {
      rewrittenSource = `${rewrittenSource.slice(0, replacement.start)}${replacement.value}${rewrittenSource.slice(replacement.end)}`;
    }
    const rewrites = new Map<string, LinkRewrite>();
    for (const replacement of replacements) {
      const rewrite = replacement.rewrite;
      const key = `${rewrite.kind}\0${rewrite.oldTarget}\0${rewrite.newTarget}`;
      const previous = rewrites.get(key);
      if (previous) previous.occurrences += rewrite.occurrences;
      else rewrites.set(key, { ...rewrite });
    }
    files.push({
      path: source.path,
      movedPath: newSourcePath,
      source: source.source,
      rewrittenSource,
      rewrites: [...rewrites.values()],
    });
  }

  return {
    moves: input.moves.map((move) => ({ ...move })),
    files,
    totalOccurrences,
  };
}

export function planDocumentLinkMove(
  input: PlanDocumentLinkMoveInput,
): DocumentLinkMovePlan {
  const plan = planDocumentLinkMoves({
    moves: [
      {
        sourcePath: input.sourcePath,
        destinationPath: input.destinationPath,
      },
    ],
    existingPaths: input.existingPaths,
    sources: input.sources,
  });
  return {
    sourcePath: input.sourcePath,
    destinationPath: input.destinationPath,
    files: plan.files,
    totalOccurrences: plan.totalOccurrences,
  };
}
