import { markdownLanguage } from "@codemirror/lang-markdown";
import { ja } from "../../ui/ja";
import type { MarkdownEdit, MarkdownSelection } from "./markdown-editing";

export type MarkdownTableCommand =
  | "insert-table"
  | "format-table"
  | "table-cell-next"
  | "table-cell-previous"
  | "table-row-before"
  | "table-row-after"
  | "table-row-delete"
  | "table-row-up"
  | "table-row-down"
  | "table-column-before"
  | "table-column-after"
  | "table-column-delete"
  | "table-column-left"
  | "table-column-right"
  | "table-align-left"
  | "table-align-center"
  | "table-align-right";

type Alignment = "none" | "left" | "center" | "right";

type SourceLine = {
  from: number;
  to: number;
  text: string;
};

type ParsedCell = {
  value: string;
  from: number;
  to: number;
};

type ParsedRow = {
  cells: ParsedCell[];
};

type TableModel = {
  header: string[];
  alignments: Alignment[];
  rows: string[][];
  headerPrefix: string;
  separatorPrefix: string;
  rowPrefixes: string[];
};

type LocatedTable = {
  from: number;
  to: number;
  model: TableModel;
  activeRow: number;
  activeColumn: number;
  cells: MarkdownSelection[][];
};

function sourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let from = 0;
  while (from <= source.length) {
    const newline = source.indexOf("\n", from);
    const to = newline === -1 ? source.length : newline;
    lines.push({ from, to, text: source.slice(from, to) });
    if (newline === -1) break;
    from = newline + 1;
  }
  return lines;
}

function isEscaped(value: string, offset: number): boolean {
  let backslashes = 0;
  for (
    let index = offset - 1;
    index >= 0 && value[index] === "\\";
    index -= 1
  ) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function parseRow(line: string): ParsedRow | null {
  const ranges: Array<{ from: number; to: number }> = [];
  let cellFrom = 0;
  let separators = 0;

  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === "|" && !isEscaped(line, index)) {
      ranges.push({ from: cellFrom, to: index });
      cellFrom = index + 1;
      separators += 1;
    }
  }
  ranges.push({ from: cellFrom, to: line.length });
  if (separators === 0) return null;

  const cells = ranges.map(({ from, to }) => {
    const raw = line.slice(from, to);
    const leading = raw.match(/^\s*/)?.[0].length ?? 0;
    const trailing = raw.match(/\s*$/)?.[0].length ?? 0;
    const valueFrom = from + leading;
    const valueTo = Math.max(valueFrom, to - trailing);
    return {
      value: line.slice(valueFrom, valueTo),
      from: valueFrom,
      to: valueTo,
    };
  });

  if (cells[0]?.value === "") cells.shift();
  if (cells.at(-1)?.value === "") cells.pop();
  return cells.length > 0 ? { cells } : null;
}

function parseAlignment(value: string): Alignment | null {
  const marker = value.trim();
  if (!/^:?-+:?$/.test(marker)) return null;
  if (marker.startsWith(":") && marker.endsWith(":")) return "center";
  if (marker.startsWith(":")) return "left";
  if (marker.endsWith(":")) return "right";
  return "none";
}

function normalizeCells(cells: readonly string[], count: number): string[] {
  return Array.from({ length: count }, (_, index) => cells[index] ?? "");
}

function activeColumn(row: ParsedRow, offset: number): number {
  const found = row.cells.findIndex((cell) => offset <= cell.to);
  return found === -1 ? row.cells.length - 1 : found;
}

function lineStart(source: string, offset: number): number {
  return source.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
}

function isInFrontmatter(source: string, offset: number): boolean {
  const lines = sourceLines(source);
  if (lines[0]?.text.replace(/^\uFEFF/, "").trim() !== "---") return false;
  for (let index = 1; index < lines.length; index += 1) {
    if (["---", "..."].includes(lines[index].text.trim())) {
      return offset <= lines[index].to;
    }
  }
  return true;
}

function locateTable(source: string, cursor: number): LocatedTable | null {
  const tree = markdownLanguage.parser.parse(source);
  const clampedCursor = Math.max(0, Math.min(source.length, cursor));
  const resolveTableAt = (position: number) => {
    for (const side of [-1, 1] as const) {
      let node = tree.resolveInner(position, side);
      while (node.name !== "Table" && node.parent) node = node.parent;
      if (node.name === "Table") return node;
    }
    return null;
  };
  const cursorLineStart = lineStart(source, clampedCursor);
  const nextNewline = source.indexOf("\n", cursorLineStart);
  const cursorLineEnd = nextNewline === -1 ? source.length : nextNewline;
  const firstPipe = source.indexOf("|", cursorLineStart);
  const tableNode =
    resolveTableAt(clampedCursor) ??
    (firstPipe >= 0 && firstPipe <= cursorLineEnd
      ? resolveTableAt(firstPipe)
      : null);
  if (!tableNode || isInFrontmatter(source, tableNode.from)) {
    return null;
  }

  const children = [];
  for (let child = tableNode.firstChild; child; child = child.nextSibling) {
    children.push(child);
  }
  const headerNode = children.find((child) => child.name === "TableHeader");
  const separatorNode = children.find(
    (child) => child.name === "TableDelimiter",
  );
  const rowNodes = children.filter((child) => child.name === "TableRow");
  if (!headerNode || !separatorNode) return null;

  const header = parseRow(source.slice(headerNode.from, headerNode.to));
  const separator = parseRow(
    source.slice(separatorNode.from, separatorNode.to),
  );
  if (!header || !separator || header.cells.length !== separator.cells.length) {
    return null;
  }
  const parsedRows = rowNodes.map((node) => ({
    node,
    row: parseRow(source.slice(node.from, node.to)),
  }));
  if (
    parsedRows.some(({ row }) => !row || row.cells.length > header.cells.length)
  ) {
    return null;
  }
  const parsedAlignments = separator.cells.map((cell) =>
    parseAlignment(cell.value),
  );
  if (parsedAlignments.some((alignment) => alignment === null)) return null;

  const activeBodyIndex = parsedRows.findIndex(
    ({ node }) => lineStart(source, node.from) === cursorLineStart,
  );
  const onSeparator = lineStart(source, separatorNode.from) === cursorLineStart;
  if (
    activeBodyIndex < 0 &&
    !onSeparator &&
    lineStart(source, headerNode.from) !== cursorLineStart
  ) {
    return null;
  }
  const activeNode =
    activeBodyIndex >= 0
      ? parsedRows[activeBodyIndex].node
      : onSeparator
        ? separatorNode
        : headerNode;
  const rowForCursor =
    activeBodyIndex >= 0
      ? (parsedRows[activeBodyIndex].row as ParsedRow)
      : onSeparator
        ? separator
        : header;
  const columnCount = header.cells.length;
  const contentPrefix = (offset: number) =>
    source.slice(lineStart(source, offset), offset);
  const lastNode = rowNodes.at(-1) ?? separatorNode;

  return {
    from: lineStart(source, headerNode.from),
    to: lastNode.to,
    cells: [
      header.cells.map((cell) => ({
        from: headerNode.from + cell.from,
        to: headerNode.from + cell.to,
      })),
      ...parsedRows.map(({ node, row }) =>
        (row as ParsedRow).cells.map((cell) => ({
          from: node.from + cell.from,
          to: node.from + cell.to,
        })),
      ),
    ],
    model: {
      header: normalizeCells(
        header.cells.map((cell) => cell.value),
        columnCount,
      ),
      alignments: normalizeCells(
        parsedAlignments.map((alignment) => alignment ?? "none"),
        columnCount,
      ) as Alignment[],
      rows: parsedRows.map(({ row }) =>
        normalizeCells(
          (row as ParsedRow).cells.map((cell) => cell.value),
          columnCount,
        ),
      ),
      headerPrefix: contentPrefix(headerNode.from),
      separatorPrefix: contentPrefix(separatorNode.from),
      rowPrefixes: rowNodes.map((node) => contentPrefix(node.from)),
    },
    activeRow: activeBodyIndex >= 0 ? activeBodyIndex + 1 : 0,
    activeColumn: Math.min(
      columnCount - 1,
      activeColumn(rowForCursor, Math.max(0, cursor - activeNode.from)),
    ),
  };
}

function alignmentMarker(alignment: Alignment, width: number): string {
  if (alignment === "left") return `:${"-".repeat(width - 1)}`;
  if (alignment === "center") return `:${"-".repeat(width - 2)}:`;
  if (alignment === "right") return `${"-".repeat(width - 1)}:`;
  return "-".repeat(width);
}

function isFullWidthCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
      (codePoint >= 0x3040 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  );
}

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

function displayWidth(value: string): number {
  const graphemes = Array.from(
    graphemeSegmenter.segment(value),
    ({ segment }) => segment,
  );
  return graphemes.reduce((width, grapheme) => {
    if (/^\p{Mark}+$/u.test(grapheme)) return width;
    if (grapheme === "\t") return width + 4;
    if (
      /\p{Extended_Pictographic}/u.test(grapheme) ||
      grapheme.includes("\u20e3") ||
      [...grapheme].some((character) => {
        const point = character.codePointAt(0) ?? 0;
        return point >= 0x1f1e6 && point <= 0x1f1ff;
      })
    ) {
      return width + 2;
    }
    const codePoint = grapheme.codePointAt(0) ?? 0;
    if (
      (codePoint >= 0 && codePoint < 0x20) ||
      (codePoint >= 0x7f && codePoint < 0xa0)
    ) {
      return width;
    }
    return width + (isFullWidthCodePoint(codePoint) ? 2 : 1);
  }, 0);
}

function renderTable(
  model: TableModel,
  activeRow: number,
  activeColumn: number,
): { text: string; selection: { anchor: number; head: number } } {
  const widthCache = new Map<string, number>();
  const widthOf = (value: string) => {
    const cached = widthCache.get(value);
    if (cached !== undefined) return cached;
    const width = displayWidth(value);
    widthCache.set(value, width);
    return width;
  };
  const widths = model.header.map((heading, column) => {
    let width = Math.max(3, widthOf(heading));
    for (const row of model.rows) {
      width = Math.max(width, widthOf(row[column] ?? ""));
    }
    return width;
  });
  let selection = { anchor: 0, head: 0 };
  const renderCells = (
    cells: readonly string[],
    row: number,
    prefix: string,
  ): string => {
    let line = `${prefix}|`;
    for (let column = 0; column < widths.length; column += 1) {
      const value = cells[column] ?? "";
      line += " ";
      const from = line.length;
      line += value;
      const to = line.length;
      line += `${" ".repeat(widths[column] - widthOf(value))} |`;
      if (row === activeRow && column === activeColumn) {
        selection = { anchor: from, head: to };
      }
    }
    return line;
  };
  const headerLine = renderCells(model.header, 0, model.headerPrefix);
  const separatorLine = `${model.separatorPrefix}| ${model.alignments
    .map((alignment, column) => alignmentMarker(alignment, widths[column]))
    .join(" | ")} |`;
  const lines = [headerLine, separatorLine];
  let renderedLength = headerLine.length + 1 + separatorLine.length;
  for (let index = 0; index < model.rows.length; index += 1) {
    const precedingLength = renderedLength + 1;
    const rendered = renderCells(
      model.rows[index],
      index + 1,
      model.rowPrefixes[index] ?? model.separatorPrefix,
    );
    if (activeRow === index + 1) {
      selection = {
        anchor: selection.anchor + precedingLength,
        head: selection.head + precedingLength,
      };
    }
    lines.push(rendered);
    renderedLength = precedingLength + rendered.length;
  }
  return { text: lines.join("\n"), selection };
}

export function autoFormatMarkdownTable(source: string, cursor: number) {
  const table = locateTable(source, cursor);
  if (!table) return null;
  const previousCell = table.cells[table.activeRow]?.[table.activeColumn - 1];
  if (previousCell && cursor <= source.indexOf("|", previousCell.to)) {
    table.activeColumn -= 1;
  }
  const cell = table.cells[table.activeRow]?.[table.activeColumn];
  const inCellRow =
    cell &&
    lineStart(source, cell.from) === lineStart(source, cursor) &&
    !source.slice(cell.to, cursor).includes("|");
  const offset = inCellRow ? Math.max(0, cursor - cell.from) : 0;
  if (
    inCellRow &&
    cursor > cell.to &&
    /^ +$/.test(source.slice(cell.to, cursor))
  ) {
    // Keep a space just typed after a word so the next word stays separated.
    const row =
      table.activeRow === 0
        ? table.model.header
        : table.model.rows[table.activeRow - 1];
    row[table.activeColumn] += source.slice(cell.to, cursor);
  }
  const rendered = renderTable(
    table.model,
    table.activeRow,
    table.activeColumn,
  );
  if (rendered.text === source.slice(table.from, table.to)) return null;
  return {
    from: table.from,
    to: table.to,
    insert: rendered.text,
    cursor: inCellRow
      ? table.from +
        rendered.selection.anchor +
        Math.min(offset, rendered.selection.head - rendered.selection.anchor)
      : undefined,
  };
}

function insertedTable(
  source: string,
  selection: MarkdownSelection,
  dimensions?: { rows: number; columns: number },
): MarkdownEdit {
  const selected = source.slice(selection.from, selection.to);
  const escapeTablePipes = (value: string) => {
    let escaped = "";
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === "|" && !isEscaped(value, index)) escaped += "\\";
      escaped += value[index];
    }
    return escaped;
  };
  const columns = dimensions?.columns ?? 2;
  const selectedRows = selected
    ? selected
        .split("\n")
        .map((line) => [escapeTablePipes(line), ...Array(columns - 1).fill("")])
    : null;
  const rows = Array.from(
    { length: Math.max(dimensions?.rows ?? 1, selectedRows?.length ?? 0) },
    (_, index) =>
      selectedRows?.[index] ??
      Array(columns).fill(selectedRows ? "" : ja.editor.content),
  );
  const model: TableModel = {
    header: Array.from(
      { length: columns },
      (_, index) => `${ja.editor.column} ${index + 1}`,
    ),
    alignments: Array(columns).fill("none"),
    rows,
    headerPrefix: "",
    separatorPrefix: "",
    rowPrefixes: rows.map(() => ""),
  };
  const rendered = renderTable(model, selectedRows ? 1 : 0, 0);
  const before =
    selection.from > 0 && source[selection.from - 1] !== "\n" ? "\n" : "";
  const after =
    selection.to < source.length && source[selection.to] !== "\n" ? "\n" : "";
  return {
    changes: [
      {
        from: selection.from,
        to: selection.to,
        insert: `${before}${rendered.text}${after}`,
      },
    ],
    selection: {
      anchor: selection.from + before.length + rendered.selection.anchor,
      head: selection.from + before.length + rendered.selection.head,
    },
  };
}

function move<T>(values: T[], from: number, to: number): void {
  const [value] = values.splice(from, 1);
  values.splice(to, 0, value);
}

export function applyMarkdownTableEdit(
  source: string,
  selection: MarkdownSelection,
  command: MarkdownTableCommand,
  dimensions?: { rows: number; columns: number },
): MarkdownEdit | null {
  if (command === "insert-table")
    return insertedTable(source, selection, dimensions);
  const table = locateTable(source, selection.from);
  if (!table) return null;

  const model: TableModel = {
    header: [...table.model.header],
    alignments: [...table.model.alignments],
    rows: table.model.rows.map((row) => [...row]),
    headerPrefix: table.model.headerPrefix,
    separatorPrefix: table.model.separatorPrefix,
    rowPrefixes: [...table.model.rowPrefixes],
  };
  let activeRow = table.activeRow;
  let activeColumn = table.activeColumn;
  const bodyIndex = activeRow - 1;

  if (command === "table-cell-next" || command === "table-cell-previous") {
    const columnCount = model.header.length;
    const index =
      activeRow * columnCount +
      activeColumn +
      (command === "table-cell-next" ? 1 : -1);
    if (index < 0) return null;
    activeRow = Math.floor(index / columnCount);
    activeColumn = index % columnCount;
    const cell = table.cells[activeRow]?.[activeColumn];
    if (cell) {
      return { changes: [], selection: { anchor: cell.from, head: cell.to } };
    }
    if (activeRow > model.rows.length) {
      model.rows.push(model.header.map(() => ""));
      model.rowPrefixes.push(model.rowPrefixes.at(-1) ?? model.separatorPrefix);
    }
  } else if (command === "table-row-before" || command === "table-row-after") {
    const insertionIndex =
      activeRow === 0 ? 0 : bodyIndex + (command === "table-row-after" ? 1 : 0);
    model.rows.splice(
      insertionIndex,
      0,
      model.header.map(() => ""),
    );
    const rowPrefix =
      activeRow === 0
        ? model.separatorPrefix
        : (model.rowPrefixes[bodyIndex] ?? model.separatorPrefix);
    model.rowPrefixes.splice(insertionIndex, 0, rowPrefix);
    activeRow = insertionIndex + 1;
  } else if (command === "table-row-delete") {
    if (activeRow === 0) return null;
    const deletedPrefix = model.rowPrefixes[bodyIndex] ?? model.separatorPrefix;
    model.rows.splice(bodyIndex, 1);
    model.rowPrefixes.splice(bodyIndex, 1);
    if (model.rows.length === 0) {
      model.rows.push(model.header.map(() => ""));
      model.rowPrefixes.push(deletedPrefix);
    }
    activeRow = Math.min(bodyIndex + 1, model.rows.length);
  } else if (command === "table-row-up") {
    if (activeRow <= 1) return null;
    move(model.rows, bodyIndex, bodyIndex - 1);
    move(model.rowPrefixes, bodyIndex, bodyIndex - 1);
    activeRow -= 1;
  } else if (command === "table-row-down") {
    if (activeRow === 0 || activeRow >= model.rows.length) return null;
    move(model.rows, bodyIndex, bodyIndex + 1);
    move(model.rowPrefixes, bodyIndex, bodyIndex + 1);
    activeRow += 1;
  } else if (
    command === "table-column-before" ||
    command === "table-column-after"
  ) {
    const insertionIndex =
      activeColumn + (command === "table-column-after" ? 1 : 0);
    model.header.splice(insertionIndex, 0, ja.editor.column);
    model.alignments.splice(insertionIndex, 0, "none");
    for (const row of model.rows) row.splice(insertionIndex, 0, "");
    activeColumn = insertionIndex;
  } else if (command === "table-column-delete") {
    if (model.header.length <= 1) return null;
    model.header.splice(activeColumn, 1);
    model.alignments.splice(activeColumn, 1);
    for (const row of model.rows) row.splice(activeColumn, 1);
    activeColumn = Math.min(activeColumn, model.header.length - 1);
  } else if (command === "table-column-left") {
    if (activeColumn === 0) return null;
    move(model.header, activeColumn, activeColumn - 1);
    move(model.alignments, activeColumn, activeColumn - 1);
    for (const row of model.rows) move(row, activeColumn, activeColumn - 1);
    activeColumn -= 1;
  } else if (command === "table-column-right") {
    if (activeColumn >= model.header.length - 1) return null;
    move(model.header, activeColumn, activeColumn + 1);
    move(model.alignments, activeColumn, activeColumn + 1);
    for (const row of model.rows) move(row, activeColumn, activeColumn + 1);
    activeColumn += 1;
  } else if (command.startsWith("table-align-")) {
    model.alignments[activeColumn] = command.slice(
      "table-align-".length,
    ) as Alignment;
  }

  const rendered = renderTable(model, activeRow, activeColumn);
  return {
    changes: [{ from: table.from, to: table.to, insert: rendered.text }],
    selection: {
      anchor: table.from + rendered.selection.anchor,
      head: table.from + rendered.selection.head,
    },
  };
}
