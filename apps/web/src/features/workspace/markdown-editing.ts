import { messages } from "../../ui/messages";
export type MarkdownEditCommand =
  | "bold"
  | "italic"
  | "strikethrough"
  | "highlight"
  | "inline-code"
  | "inline-math"
  | `heading-${1 | 2 | 3 | 4 | 5 | 6}`
  | "blockquote"
  | "bullet-list"
  | "ordered-list"
  | "task-list"
  | "callout"
  | "footnote"
  | "code-block"
  | "math-block"
  | "mermaid";

export type MarkdownSelection = {
  from: number;
  to: number;
};

export type MarkdownChange = {
  from: number;
  to: number;
  insert: string;
};

export type MarkdownEdit = {
  changes: readonly MarkdownChange[];
  selection: {
    anchor: number;
    head: number;
  };
};

type MarkdownLineCommand = Extract<
  MarkdownEditCommand,
  | `heading-${1 | 2 | 3 | 4 | 5 | 6}`
  | "blockquote"
  | "bullet-list"
  | "ordered-list"
  | "task-list"
>;

function isMarkdownLineCommand(
  command: MarkdownEditCommand,
): command is MarkdownLineCommand {
  return (
    command.startsWith("heading-") ||
    command === "blockquote" ||
    command === "bullet-list" ||
    command === "ordered-list" ||
    command === "task-list"
  );
}

function normalizeSelection(
  source: string,
  selection: MarkdownSelection,
): MarkdownSelection {
  const from = Math.max(0, Math.min(source.length, selection.from));
  const to = Math.max(0, Math.min(source.length, selection.to));
  return from <= to ? { from, to } : { from: to, to: from };
}

function inlineEdit(
  source: string,
  selection: MarkdownSelection,
  open: string,
  close: string,
  placeholder: string,
): MarkdownEdit {
  const { from, to } = selection;
  if (
    from >= open.length &&
    source.slice(from - open.length, from) === open &&
    source.slice(to, to + close.length) === close
  ) {
    return {
      changes: [
        { from: from - open.length, to: from, insert: "" },
        { from: to, to: to + close.length, insert: "" },
      ],
      selection: {
        anchor: from - open.length,
        head: to - open.length,
      },
    };
  }

  const selected = source.slice(from, to);
  if (
    selected.startsWith(open) &&
    selected.endsWith(close) &&
    selected.length >= open.length + close.length
  ) {
    const body = selected.slice(open.length, selected.length - close.length);
    return {
      changes: [{ from, to, insert: body }],
      selection: { anchor: from, head: from + body.length },
    };
  }

  const body = selected || placeholder;
  return {
    changes: [{ from, to, insert: `${open}${body}${close}` }],
    selection: {
      anchor: from + open.length,
      head: from + open.length + body.length,
    },
  };
}

function codeSpanEdit(
  source: string,
  selection: MarkdownSelection,
): MarkdownEdit {
  const selected = source.slice(selection.from, selection.to);
  const longestRun = Math.max(
    0,
    ...Array.from(selected.matchAll(/`+/g), (match) => match[0].length),
  );
  const delimiter = "`".repeat(longestRun + 1);
  const needsPadding = selected.startsWith("`") || selected.endsWith("`");
  const padding = needsPadding ? " " : "";
  return inlineEdit(
    source,
    selection,
    `${delimiter}${padding}`,
    `${padding}${delimiter}`,
    messages.editor.code,
  );
}

const blockMarker =
  /^([ \t]*)(?:(?:#{1,6}|>)\s+|(?:[-+*]|\d+\.)\s+(?:\[[ xX]\]\s+)?)/;

function selectedLineRange(
  source: string,
  selection: MarkdownSelection,
): MarkdownSelection {
  const from = source.lastIndexOf("\n", Math.max(0, selection.from - 1)) + 1;
  const selectedEnd =
    selection.to > selection.from ? selection.to - 1 : selection.to;
  const nextLineBreak = source.indexOf("\n", selectedEnd);
  return {
    from,
    to: nextLineBreak === -1 ? source.length : nextLineBreak,
  };
}

function withoutBlockMarker(line: string): string {
  return line.replace(blockMarker, "$1");
}

function splitIndent(line: string): { indent: string; content: string } {
  const indent = line.match(/^[ \t]*/)?.[0] ?? "";
  return { indent, content: line.slice(indent.length) };
}

function lineEdit(
  source: string,
  selection: MarkdownSelection,
  command: MarkdownLineCommand,
): MarkdownEdit {
  const range = selectedLineRange(source, selection);
  const lines = source.slice(range.from, range.to).split("\n");
  const headingLevel = command.startsWith("heading-")
    ? Number(command.slice("heading-".length))
    : null;
  const alreadyApplied = lines.every((line, index) => {
    if (headingLevel !== null) {
      return (
        index > 0 || new RegExp(`^[ \\t]*#{${headingLevel}}\\s+`).test(line)
      );
    }
    if (command === "blockquote") return /^[ \t]*>\s+/.test(line);
    if (command === "bullet-list") {
      return /^[ \t]*[-+*]\s+(?!\[[ xX]\]\s+)/.test(line);
    }
    if (command === "ordered-list") {
      return new RegExp(`^[ \\t]*${index + 1}\\.\\s+`).test(line);
    }
    return /^[ \t]*[-+*]\s+\[[ xX]\]\s+/.test(line);
  });
  const replacement = lines
    .map((line, index) => {
      const plainLine = withoutBlockMarker(line);
      const { indent, content } = splitIndent(plainLine);
      if (headingLevel !== null && index > 0) return plainLine;
      if (alreadyApplied) return plainLine;
      if (headingLevel !== null)
        return `${indent}${"#".repeat(headingLevel)} ${content}`;
      if (command === "blockquote") return `${indent}> ${content}`;
      if (command === "bullet-list") return `${indent}- ${content}`;
      if (command === "ordered-list")
        return `${indent}${index + 1}. ${content}`;
      return `${indent}- [ ] ${content}`;
    })
    .join("\n");

  return {
    changes: [{ ...range, insert: replacement }],
    selection: { anchor: range.from, head: range.from + replacement.length },
  };
}

function blockEdit(
  source: string,
  selection: MarkdownSelection,
  prefix: string,
  suffix: string,
  body: string,
): MarkdownEdit {
  const before =
    selection.from > 0 && source[selection.from - 1] !== "\n" ? "\n" : "";
  const after =
    selection.to < source.length && source[selection.to] !== "\n" ? "\n" : "";
  const insertion = `${before}${prefix}${body}${suffix}${after}`;
  const bodyStart = selection.from + before.length + prefix.length;
  return {
    changes: [{ ...selection, insert: insertion }],
    selection: { anchor: bodyStart, head: bodyStart + body.length },
  };
}

function footnoteEdit(
  source: string,
  selection: MarkdownSelection,
): MarkdownEdit {
  let greatestId = 0;
  for (const match of source.matchAll(/\[\^(\d+)\]/g)) {
    greatestId = Math.max(greatestId, Number(match[1]));
  }
  const id = greatestId + 1;
  const selected = source.slice(selection.from, selection.to);
  const reference = `${selected}[^${id}]`;
  const separator = source.endsWith("\n\n")
    ? ""
    : source.endsWith("\n")
      ? "\n"
      : "\n\n";
  const definitionPrefix = `[^${id}]: `;
  const definition = `${definitionPrefix}${messages.editor.footnote}`;

  if (selection.to === source.length) {
    const insertion = `${reference}${separator}${definition}`;
    const bodyStart =
      selection.from +
      reference.length +
      separator.length +
      definitionPrefix.length;
    return {
      changes: [{ ...selection, insert: insertion }],
      selection: {
        anchor: bodyStart,
        head: bodyStart + messages.editor.footnote.length,
      },
    };
  }

  const referenceDelta = reference.length - (selection.to - selection.from);
  const bodyStart =
    source.length + referenceDelta + separator.length + definitionPrefix.length;
  return {
    changes: [
      { ...selection, insert: reference },
      {
        from: source.length,
        to: source.length,
        insert: `${separator}${definition}`,
      },
    ],
    selection: {
      anchor: bodyStart,
      head: bodyStart + messages.editor.footnote.length,
    },
  };
}

export function applyMarkdownEdit(
  source: string,
  rawSelection: MarkdownSelection,
  command: MarkdownEditCommand,
): MarkdownEdit {
  const selection = normalizeSelection(source, rawSelection);
  if (command === "bold") {
    return inlineEdit(source, selection, "**", "**", messages.editor.bold);
  }
  if (command === "italic") {
    return inlineEdit(source, selection, "*", "*", messages.editor.italic);
  }
  if (command === "strikethrough") {
    return inlineEdit(
      source,
      selection,
      "~~",
      "~~",
      messages.editor.strikethrough,
    );
  }
  if (command === "highlight") {
    return inlineEdit(source, selection, "==", "==", messages.editor.highlight);
  }
  if (command === "inline-code") {
    return codeSpanEdit(source, selection);
  }
  if (command === "inline-math") {
    return inlineEdit(source, selection, "$", "$", messages.editor.math);
  }
  if (isMarkdownLineCommand(command)) {
    return lineEdit(source, selection, command);
  }
  if (command === "callout") {
    const selected = source.slice(selection.from, selection.to);
    const body = selected
      ? selected
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")
      : messages.editor.calloutBody;
    const edit = blockEdit(
      source,
      selection,
      messages.editor.calloutHeading,
      "",
      body,
    );
    if (!selected) {
      edit.selection.anchor += 2;
      edit.selection.head =
        edit.selection.anchor + messages.editor.content.length;
    }
    return edit;
  }
  if (command === "footnote") return footnoteEdit(source, selection);
  const selected = source.slice(selection.from, selection.to);
  if (command === "code-block") {
    return blockEdit(
      source,
      selection,
      "```\n",
      "\n```",
      selected || messages.editor.code,
    );
  }
  if (command === "math-block") {
    return blockEdit(
      source,
      selection,
      "$$\n",
      "\n$$",
      selected || messages.editor.math,
    );
  }
  return blockEdit(
    source,
    selection,
    "```mermaid\n",
    "\n```",
    selected || "flowchart TD\n  A --> B",
  );
}
