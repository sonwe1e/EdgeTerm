import type { RefObject } from "react";
import { useT } from "../useT";
import { Icon } from "./icons";

interface Props {
  inputRef: RefObject<HTMLInputElement | null>;
  listRef?: RefObject<HTMLDivElement | null>;
  pane?: string;
  filter: string;
  shown: number;
  total: number;
  setFilter: (value: string) => void;
  clearSelection: () => void;
}

/** The sidebar and both file panes share one filter and keyboard contract. */
export function FileFilter({
  inputRef,
  listRef,
  pane,
  filter,
  shown,
  total,
  setFilter,
  clearSelection,
}: Props) {
  const t = useT();
  const label = t("filer.filterPlaceholder");
  const clearLabel = t("panel.clearFilter");
  const update = (value: string) => {
    if (value === filter) return;
    // A later move or delete must never act on a now-hidden selection.
    clearSelection();
    setFilter(value);
  };
  return (
    <div className="filer-filter-row">
      <Icon name="search" className="filer-filter-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        className="filer-filter"
        type="search"
        value={filter}
        placeholder={label}
        aria-label={pane ? label + " — " + pane : label}
        aria-keyshortcuts="/"
        onChange={(event) => update(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown" || event.key === "Enter") {
            event.preventDefault();
            if (shown > 0) listRef?.current?.focus();
          } else if (event.key === "Escape" && filter) {
            event.preventDefault();
            event.stopPropagation();
            update("");
          }
        }}
      />
      {filter.trim() && (
        <span className="filer-filter-count" role="status">
          {t("filer.filterCount", { shown, total })}
        </span>
      )}
      {filter && (
        <button
          type="button"
          className="panel-action filter-clear"
          title={clearLabel}
          aria-label={pane ? clearLabel + " — " + pane : clearLabel}
          onClick={() => {
            update("");
            inputRef.current?.focus();
          }}
        >
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}
