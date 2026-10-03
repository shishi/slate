export const MAX_SEARCH_RESULTS = 100;
export const MAX_SEARCH_QUERY_BYTES = 4_096;

export type SearchDocument = {
  path: string;
  content?: string;
  updatedAt?: string;
  local?: "draft" | "pending" | "conflict";
};

export type SearchResult = {
  path: string;
  score: number;
  snippet: string;
  highlightStart: number;
  highlightEnd: number;
  updatedAt?: string;
  local?: SearchDocument["local"];
};

export type SearchResponse = {
  results: SearchResult[];
  scope: "vault" | "local";
  unavailablePaths: string[];
};

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const normalized = (value: string) => value.normalize("NFKC").toLowerCase();

function field(value: string, weight: number) {
  return { value, text: normalized(value), weight };
}

function originalRange(value: string, start: number, end: number) {
  let offset = 0;
  let originalStart = 0;
  for (const { segment, index } of segmenter.segment(value)) {
    const length = normalized(segment).length;
    if (start >= offset && start < offset + length) originalStart = index;
    offset += length;
    if (offset >= end)
      return { start: originalStart, end: index + segment.length };
  }
  return { start: originalStart, end: value.length };
}

function* bigrams(value: string): Generator<string> {
  let previous: string | undefined;
  for (const { segment } of segmenter.segment(value)) {
    if (previous !== undefined) yield JSON.stringify([previous, segment]);
    previous = segment;
  }
}

export function compareSearchResults(
  left: SearchResult,
  right: SearchResult,
): number {
  const leftDate = Date.parse(left.updatedAt ?? "") || 0;
  const rightDate = Date.parse(right.updatedAt ?? "") || 0;
  return (
    right.score - left.score ||
    rightDate - leftDate ||
    (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  );
}

export function searchVault(
  documents: readonly SearchDocument[],
  query: string,
): SearchResult[] {
  if (new TextEncoder().encode(query).length > MAX_SEARCH_QUERY_BYTES)
    throw new Error("search_query_too_long");
  const terms = [...query.matchAll(/"([^"]+)"|(\S+)/gu)].map((match) =>
    normalized(match[1] ?? match[2]),
  );
  if (terms.length === 0) return [];
  const indexed = documents.map((document) => ({
    document,
    fields: [
      field(document.path.split("/").at(-1) ?? document.path, 300),
      field(document.path, 200),
      field(document.content ?? "", 100),
    ],
  }));
  const postings = new Map<string, Set<number>>();
  const queryGrams = terms.flatMap((term) => [...bigrams(term)]);
  if (queryGrams.length > 0)
    indexed.forEach(({ fields }, index) => {
      for (const { text } of fields)
        for (const gram of bigrams(text)) {
          let paths = postings.get(gram);
          if (!paths) {
            paths = new Set();
            postings.set(gram, paths);
          }
          paths.add(index);
        }
    });
  let candidates = new Set(indexed.map((_document, index) => index));
  for (const gram of queryGrams) {
    const matches = postings.get(gram);
    candidates = new Set(
      [...candidates].filter((index) => matches?.has(index)),
    );
  }
  const results: SearchResult[] = [];
  for (const index of candidates) {
    const { document, fields } = indexed[index];
    let score = 0;
    let excerpt:
      | { value: string; start: number; end: number; weight: number }
      | undefined;
    for (const term of terms) {
      // Bigrams narrow candidates; literal verification rejects reordered or separated grams.
      const match = fields
        .map((candidate) => ({ candidate, at: candidate.text.indexOf(term) }))
        .find(({ at }) => at >= 0);
      if (!match) {
        score = 0;
        break;
      }
      score += match.candidate.weight;
      if (!excerpt || match.candidate.weight > excerpt.weight) {
        excerpt = {
          value: match.candidate.value,
          ...originalRange(
            match.candidate.value,
            match.at,
            match.at + term.length,
          ),
          weight: match.candidate.weight,
        };
      }
    }
    if (!score || !excerpt) continue;
    const start = Math.max(0, excerpt.start - 40);
    const end = Math.min(
      excerpt.value.length,
      Math.max(excerpt.end, excerpt.start + 120),
    );
    results.push({
      path: document.path,
      score,
      snippet: excerpt.value.slice(start, end),
      highlightStart: excerpt.start - start,
      highlightEnd: excerpt.end - start,
      ...(document.updatedAt ? { updatedAt: document.updatedAt } : {}),
      ...(document.local ? { local: document.local } : {}),
    });
  }
  return results.sort(compareSearchResults).slice(0, MAX_SEARCH_RESULTS);
}
