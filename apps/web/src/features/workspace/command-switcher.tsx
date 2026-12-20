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

function normalized(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ja-JP");
}

function fuzzyScore(value: string, query: string): number | null {
  let previous = -1;
  let score = 0;
  for (const character of query) {
    const index = value.indexOf(character, previous + 1);
    if (index === -1) return null;
    score += index - previous - 1;
    if (previous >= 0 && index === previous + 1) score -= 2;
    previous = index;
  }
  return score + Math.max(0, value.length - query.length) / 1_000;
}

export function rankSwitcherItems(
  items: readonly SwitcherItem[],
  query: string,
): SwitcherItem[] {
  const terms = normalized(query).trim().split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return items.slice(0, MAX_SWITCHER_RESULTS);
  return items
    .map((item, index) => {
      const label = normalized(item.label);
      const searchText = normalized(item.searchText ?? "");
      const detail = normalized(item.detail ?? "");
      const searchable = `${label} ${detail} ${searchText}`;
      // Prefer a command phrase over words scattered across another command.
      let score =
        terms.length > 1 && searchText.startsWith(terms.join(" ")) ? -250 : 0;
      for (const term of terms) {
        if (label.startsWith(term)) {
          score -= 1_000;
          continue;
        }
        const labelIndex = label.indexOf(term);
        if (labelIndex >= 0) {
          score -= 500 - labelIndex;
          continue;
        }
        const searchTextIndex = searchText.indexOf(term);
        if (searchTextIndex >= 0) {
          score -= 250 - Math.min(searchTextIndex, 149);
          continue;
        }
        // The detail can name the open document, which says nothing about the command.
        const detailIndex = detail.indexOf(term);
        if (detailIndex >= 0) {
          score -= 100 - Math.min(detailIndex, 99);
          continue;
        }
        const fuzzy = fuzzyScore(searchable, term);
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
