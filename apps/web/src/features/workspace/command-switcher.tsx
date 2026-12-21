import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { hasUpperCase, literalPattern } from "../../../../../shared/smart-case";
import { messages } from "../../ui/messages";

export const MAX_SWITCHER_RESULTS = 100;

export type SwitcherItem = {
  id: string;
  label: string;
  detail?: string;
  searchText?: string;
  disabled?: boolean;
};

export type WorkspaceCommand = SwitcherItem & { run: () => void };

function fuzzyScore(value: string, characters: RegExp[]): number | null {
  let offset = 0;
  let score = 0;
  let length = 0;
  for (const character of characters) {
    const match = character.exec(value.slice(offset));
    if (!match) return null;
    score += match.index;
    if (offset > 0 && match.index === 0) score -= 2;
    offset += match.index + match[0].length;
    length += match[0].length;
  }
  return score + (value.length - length) / 1_000;
}

export function rankSwitcherItems(
  items: readonly SwitcherItem[],
  query: string,
): SwitcherItem[] {
  const words = query.normalize("NFKC").trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return items.slice(0, MAX_SWITCHER_RESULTS);
  const matchCase = hasUpperCase(query);
  const literal = (value: string) => literalPattern(value, { matchCase });
  const phrase = words.length > 1 ? literal(words.join(" ")) : null;
  const terms = words.map((word) => ({
    pattern: literal(word),
    characters: Array.from(word, literal),
  }));
  return items
    .map((item, index) => {
      const label = item.label.normalize("NFKC");
      const searchText = (item.searchText ?? "").normalize("NFKC");
      const detail = (item.detail ?? "").normalize("NFKC");
      const searchable = `${label} ${detail} ${searchText}`;
      // Prefer a command phrase over words scattered across another command.
      let score = phrase && searchText.search(phrase) === 0 ? -250 : 0;
      for (const { pattern, characters } of terms) {
        const labelIndex = label.search(pattern);
        if (labelIndex >= 0) {
          score -= labelIndex === 0 ? 1_000 : 500 - labelIndex;
          continue;
        }
        const searchTextIndex = searchText.search(pattern);
        if (searchTextIndex >= 0) {
          score -= 250 - Math.min(searchTextIndex, 149);
          continue;
        }
        // The detail can name the open document, which says nothing about the command.
        const detailIndex = detail.search(pattern);
        if (detailIndex >= 0) {
          score -= 100 - Math.min(detailIndex, 99);
          continue;
        }
        const fuzzy = fuzzyScore(searchable, characters);
        if (fuzzy === null) return null;
        score += fuzzy;
      }
      return { index, item, score };
    })
    .filter(
      (
        candidate,
      ): candidate is { index: number; item: SwitcherItem; score: number } =>
        candidate !== null,
    )
    .sort((left, right) => left.score - right.score || left.index - right.index)
    .slice(0, MAX_SWITCHER_RESULTS)
    .map(({ item }) => item);
}

export function CommandSwitcher({
  children,
  emptyMessage = messages.workspace.noMatches,
  items,
  label,
  onClose,
  onSelect,
  placeholder,
}: {
  children?: ReactNode;
  emptyMessage?: string;
  items: readonly SwitcherItem[];
  label: string;
  onClose: () => void;
  onSelect: (item: SwitcherItem) => void;
  placeholder: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const results = useMemo(
    () => rankSwitcherItems(items, query),
    [items, query],
  );
  const activeItem = results[activeIndex];
  const activeItemId = activeItem?.id;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    inputRef.current?.focus();
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, []);

  useEffect(() => {
    if (activeIndex >= results.length) setActiveIndex(0);
  }, [activeIndex, results.length]);

  useEffect(() => {
    if (!activeItemId) return;
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, activeItemId]);

  const select = (item: SwitcherItem | undefined) => {
    if (!item || item.disabled) return;
    onSelect(item);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown" && results.length > 0) {
      event.preventDefault();
      setActiveIndex((activeIndex + 1) % results.length);
      return;
    }
    if (event.key === "ArrowUp" && results.length > 0) {
      event.preventDefault();
      setActiveIndex((activeIndex - 1 + results.length) % results.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      select(activeItem);
    }
  };

  return (
    <dialog
      aria-labelledby={titleId}
      className="command-switcher"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      ref={dialogRef}
    >
      <div className="command-switcher-heading">
        <h2 id={titleId}>{label}</h2>
        <button
          aria-label={messages.common.closeLabel(label)}
          onClick={onClose}
          type="button"
        >
          ×
        </button>
      </div>
      <input
        aria-activedescendant={
          activeItem ? `${listId}-option-${activeIndex}` : undefined
        }
        aria-controls={results.length > 0 ? listId : undefined}
        aria-expanded={results.length > 0}
        aria-label={label}
        autoComplete="off"
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setActiveIndex(0);
        }}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        ref={inputRef}
        role="combobox"
        value={query}
      />
      {children}
      {results.length === 0 ? (
        <p role="status">{emptyMessage}</p>
      ) : (
        <div className="command-switcher-results" id={listId} role="listbox">
          {results.map((item, index) => (
            <button
              aria-disabled={item.disabled || undefined}
              aria-selected={index === activeIndex}
              className="command-switcher-option"
              disabled={item.disabled}
              id={`${listId}-option-${index}`}
              key={item.id}
              onClick={() => select(item)}
              onMouseEnter={() => setActiveIndex(index)}
              ref={(element) => {
                optionRefs.current[index] = element;
              }}
              role="option"
              tabIndex={-1}
              type="button"
            >
              <span>{item.label}</span>
              {item.detail ? <small>{item.detail}</small> : null}
            </button>
          ))}
        </div>
      )}
    </dialog>
  );
}
