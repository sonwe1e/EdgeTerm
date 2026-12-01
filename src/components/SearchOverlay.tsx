import { useStableCallback } from "../useStableCallback";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { type MessageKey, t as translateMsg } from "../i18n";
import { IS_MAC } from "../platform";
import { chordLabel, chordMatches, keyLabel, matchAppShortcut, type KeyChord } from "../shortcuts";
import { useActiveTab, useStore } from "../store";
import {
  DEFAULT_FIND_OPTIONS,
  queryError,
  SEARCH_HIGHLIGHT_LIMIT,
  setFindCloser,
  type FindOptions,
  type SearchResults,
} from "../terminalSearch";
import { getController, subscribeControllers } from "../terminalRegistry";
import { searchColdHistory, type ColdSearchOutcome } from "../terminalColdSearch";
import { isFileSession } from "../types";
import { COLD_SEARCH_LIMIT } from "../terminalColdSearch";
import { useT } from "../useT";
import { Icon, type IconName } from "./icons";

interface Props {
  onClose: () => void;
}

export interface SearchOverlayHandle {
  /** Jump to the next match, or focus the input when there is no query yet. */
  findNext: () => void;
  /**
   * Focus the input and select the query so typing replaces it. A new
   * single-line terminal selection is searched instead, as when the box opens.
   */
  focus: () => void;
}

// Find / Find Next while typing in the box: ⌘F / ⌘G on macOS,
// Ctrl+Shift+F / Ctrl+Shift+G elsewhere. The window-level shortcut handler
// ignores key events from inputs, so the shortcuts are mirrored here.
const isFindKey = (event: KeyboardEvent) => matchAppShortcut(event)?.kind === "find";
const isFindNextKey = (event: KeyboardEvent) => matchAppShortcut(event)?.kind === "findNext";

/**
 * The toggles' keys, VS Code's: Alt+letter, and ⌥⌘letter on macOS, where
 * Option alone types a character into the box. They act only while the box
 * has focus — in the terminal Alt+C, Alt+W and Alt+L are readline's.
 */
const toggleChord = (code: string): KeyChord => ({
  ctrl: false,
  alt: true,
  shift: false,
  meta: IS_MAC,
  code,
});

type Toggle = keyof FindOptions | "inSelection";

const TOGGLES: {
  id: Toggle;
  label: MessageKey;
  icon: IconName;
  chord: KeyChord;
}[] = [
  {
    id: "caseSensitive",
    label: "search.matchCase",
    icon: "case-sensitive",
    chord: toggleChord("KeyC"),
  },
  {
    id: "wholeWord",
    label: "search.wholeWord",
    icon: "whole-word",
    chord: toggleChord("KeyW"),
  },
  {
    id: "regex",
    label: "search.regex",
    icon: "regex",
    chord: toggleChord("KeyR"),
  },
  {
    id: "inSelection",
    label: "search.inSelection",
    icon: "list-selection",
    chord: toggleChord("KeyL"),
  },
];

const ENTER_LABEL = keyLabel("Enter");
const SHIFT_ENTER_LABEL = chordLabel({
  ctrl: false,
  alt: false,
  shift: true,
  meta: false,
  code: "Enter",
});

// Match Case, Whole Word and Regular Expression outlast the box, as in VS
// Code. Find in Selection does not: its range is a selection of the moment.
let lastOptions: FindOptions = { ...DEFAULT_FIND_OPTIONS };

/**
 * The terminal's current selection, which opening the box (or pressing ⌘F
 * again) searches for. Multi-line selections cannot match, so they yield "".
 */
const selectedText = (sessionId: string | null) => {
  if (!sessionId) return "";
  const text = getController(sessionId)?.term.getSelection() ?? "";
  return text.includes("\n") ? "" : text;
};

/** "3/12", "1000+" past the highlight limit, or "No results". */
const formatResults = ({ resultIndex, resultCount }: SearchResults) => {
  if (resultCount === 0) return translateMsg("search.noResults");
  const total =
    resultCount >= SEARCH_HIGHLIGHT_LIMIT ? `${SEARCH_HIGHLIGHT_LIMIT}+` : String(resultCount);
  return resultIndex >= 0 ? `${resultIndex + 1}/${total}` : total;
};

/**
 * The find box above the terminal. It is mounted only while open, so every
 * opening starts from the terminal selection (or empty) rather than from
 * the previous query.
 */
/**
 * The cold search stops at a fixed number of hits, so a full count is a lower
 * bound. Saying "200" when there may be thousands stops the reader scrolling
 * for hits that do exist.
 */
export const historyCountLabel = (count: number): number | string =>
  count >= COLD_SEARCH_LIMIT ? `${COLD_SEARCH_LIMIT}+` : count;

export const SearchOverlay = forwardRef<SearchOverlayHandle, Props>(function SearchOverlay(
  { onClose },
  ref,
) {
  const tab = useActiveTab();
  const activeId = useStore((s) => s.activeId);
  const activeController = useSyncExternalStore(subscribeControllers, () =>
    activeId ? getController(activeId) : undefined,
  );
  const t = useT();
  const [query, setQuery] = useState(() => selectedText(activeId));
  const [options, setOptions] = useState(lastOptions);
  const [inSelection, setInSelection] = useState(false);
  // The toggles as of the last key, which a second key in the same event
  // loop turn must see before React has rendered the first one.
  const optionsRef = useRef(options);
  const inSelectionRef = useRef(false);
  // Why Find in Selection did not turn on, until the next change.
  const [notice, setNotice] = useState<MessageKey | null>(null);
  const [results, setResults] = useState<SearchResults | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The session whose buffer currently carries match highlights (or a
  // Find in Selection range), so they can be dropped when the search
  // moves elsewhere or ends.
  const searchedRef = useRef<string | null>(null);
  // The terminal whose results are on screen. Results belong to the terminal
  // that produced them, so the count is blanked only when that terminal
  // changes: a lazy controller registering for the same tab keeps the count
  // the running search has already produced.
  const resultsOwner = useRef(activeController);
  // A query with no controller to search yet (lazy creation): the effect
  // below runs it once one registers for the same session. The direction is
  // part of the request: a Shift+Enter typed before the terminal existed
  // still means the previous match, not the next one.
  const pendingSearch = useRef<{
    session: string;
    term: string;
    options: FindOptions;
    forward: boolean;
  } | null>(null);
  const syntaxError = queryError(query, options);
  const error =
    syntaxError ??
    (results?.error === "timeout"
      ? t("search.timeout")
      : results?.error === "unavailable"
        ? t("search.unavailable")
        : null);

  // Select the previous query on focus so a new search (typed or pasted)
  // replaces it instead of being appended to it. A query taken from the
  // terminal selection is already being searched, so the caret just sits
  // after it.
  const focusInput = useStableCallback((selectQuery = true) => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    if (selectQuery) input.select();
    else input.setSelectionRange(input.value.length, input.value.length);
  });

  const clearSearch = useStableCallback(() => {
    if (searchedRef.current) getController(searchedRef.current)?.clearSearch();
    searchedRef.current = null;
    setResults(null);
    setNotice(null);
    inSelectionRef.current = false;
    setInSelection(false);
  });

  // An empty query clears the highlights but keeps a Find in Selection
  // range, which is drawn before anything is typed.
  const runSearch = useStableCallback(
    (
      forward: boolean,
      incremental: boolean = false,
      term: string = query,
      opts: FindOptions = optionsRef.current,
    ) => {
      if (!activeId) return;
      if (searchedRef.current !== activeId) clearSearch();
      searchedRef.current = activeId;
      const controller = getController(activeId);
      if (controller) {
        // This query has reached a terminal; the registered-controller
        // effect has nothing left to run for it.
        pendingSearch.current = null;
        controller.search(term, forward, incremental, opts);
      } else {
        // Lazy creation has not registered the terminal yet. Remember the
        // latest query so the controller's arrival searches it instead of
        // leaving the text with no highlight or count until the next key.
        pendingSearch.current = { session: activeId, term, options: opts, forward };
      }
    },
  );

  const toggleOption = useStableCallback((key: keyof FindOptions) => {
    const current = optionsRef.current;
    const next = { ...current, [key]: !current[key] };
    optionsRef.current = next;
    lastOptions = next;
    setOptions(next);
    setNotice(null);
    // Incremental, so the current match stays when it still matches.
    runSearch(true, true, query, next);
  });

  const toggleInSelection = useStableCallback(() => {
    const controller = activeId ? getController(activeId) : undefined;
    if (!activeId || !controller) return;
    if (searchedRef.current !== activeId) clearSearch();
    searchedRef.current = activeId;
    const was = inSelectionRef.current;
    const on = controller.setSearchScope(!was);
    inSelectionRef.current = on;
    setInSelection(on);
    setNotice(on || was ? null : "search.noSelection");
    runSearch(true, true);
  });

  const toggle = useStableCallback((id: Toggle) => {
    if (id === "inSelection") toggleInSelection();
    else toggleOption(id);
  });

  // Closing from the box hands the keyboard back to the terminal, as VS
  // Code does; Esc pressed in the terminal leaves the focus where it is.
  const close = useStableCallback(() => {
    const focused = boxRef.current?.contains(document.activeElement);
    onClose();
    if (focused && activeId) getController(activeId)?.focus();
  });

  // Esc pressed in the terminal runs this too, through the engine's
  // module-level closer (that key filter is not React).
  useEffect(() => {
    setFindCloser(close);
    return () => setFindCloser(null);
  }, [close]);

  // Highlights and the counter belong to one session; switching tabs ends
  // that search rather than showing stale numbers.
  useEffect(() => {
    if (searchedRef.current && searchedRef.current !== activeId) clearSearch();
  }, [activeId, clearSearch]);

  // Subscribe before the initial search, and again when lazy creation
  // registers a controller without changing the active tab. That arrival is
  // also when a query typed before it existed can finally run.
  useEffect(() => {
    // Results describe the terminal they came from; only a different one
    // makes them stale. StrictMode repeats this effect, and clearing on the
    // repeat would drop the count the first pass just produced.
    if (resultsOwner.current !== activeController) {
      resultsOwner.current = activeController;
      setResults(null);
    }
    const listener = activeController?.onSearchResults(setResults);
    const pending = pendingSearch.current;
    if (activeController && activeId && pending?.session === activeId) {
      pendingSearch.current = null;
      runSearch(pending.forward, true, pending.term, pending.options);
    }
    return () => listener?.dispose();
  }, [activeController, activeId, runSearch]);

  // Cold-history matches are counted apart from the buffer (roadmap A2-7):
  // the seamless store answers asynchronously, so the number arrives a beat
  // after the buffer's own and is shown next to it instead of holding the
  // box back. Regex and whole-word queries skip it — the store searches
  // literal needles (see terminalColdSearch).
  const [historyCount, setHistoryCount] = useState(0);
  // A truncated scan means the count is a lower bound: more matches exist
  // that the budget or the hit limit left unchecked.
  const [historyTruncated, setHistoryTruncated] = useState(false);
  // Why the store was left unasked, when it was. The box opens
  // case-insensitive, so the default query never reaches the history file:
  // saying so keeps "no results" from reading as "the history has none".
  const [historySkipped, setHistorySkipped] = useState<ColdSearchOutcome["skipped"]>(null);
  const historyRequest = useRef(0);
  useEffect(() => {
    const request = ++historyRequest.current;
    const session = activeId;
    setHistoryCount(0);
    setHistoryTruncated(false);
    setHistorySkipped(null);
    if (!session || !query) return;
    const timer = window.setTimeout(() => {
      void searchColdHistory(session, query, options).then((outcome) => {
        if (historyRequest.current !== request) return;
        setHistoryCount(outcome.count);
        setHistoryTruncated(outcome.truncated);
        setHistorySkipped(outcome.skipped);
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [activeId, query, options]);

  // Search the seeded selection right away; the search starts at the
  // selection, so it stays the current match. Closing the box drops the
  // highlights.
  const [seededQuery] = useState(query);
  useEffect(() => {
    if (seededQuery) runSearch(true, true, seededQuery);
    return clearSearch;
  }, [seededQuery, runSearch, clearSearch]);

  // The tab the box opened in. Its seeded query is left unselected there.
  // (Kept as state, not a mutable ref, so StrictMode's repeated effects agree.)
  const [openedIn] = useState({ tab: tab?.info.id, seeded: query !== "" });
  const tabId = tab?.info.id;
  const canSearch = !!tab && !isFileSession(tab.info.kind);
  // Only the opening claims the keyboard. A tab switch used to re-run this
  // effect, which put focus back in the query and took it from the terminal
  // the reader had just switched to (typing then went to the find box).
  const focusClaimed = useRef(false);
  useEffect(() => {
    if (!canSearch || focusClaimed.current) return;
    focusClaimed.current = true;
    focusInput(!(openedIn.seeded && tabId === openedIn.tab));
  }, [canSearch, tabId, openedIn, focusInput]);

  // A find box belongs to the terminal it was opened over. It closes when that
  // terminal goes away - a tab switch, a file-only tab, an empty workspace -
  // instead of staying mounted over a buffer it never searched (which then
  // produced a box the next terminal tab had never asked for). `close` hands
  // the keyboard to the tab now on screen when the box had it.
  useEffect(() => {
    if (canSearch && tabId === openedIn.tab) return;
    close();
  }, [canSearch, tabId, openedIn, close]);

  // Adopt a fresh terminal selection as the query and search it. The input
  // is updated synchronously so the focus that follows sees the new text.
  const adoptSelection = useStableCallback(() => {
    const term = selectedText(activeId);
    if (!term || term === query) return false;
    flushSync(() => setQuery(term));
    runSearch(true, true, term);
    return true;
  });

  useImperativeHandle(
    ref,
    () => ({
      findNext: () => {
        if (query) runSearch(true);
        else focusInput();
      },
      focus: () => {
        const adopted = adoptSelection();
        focusInput(!adopted);
      },
    }),
    [query, runSearch, focusInput, adoptSelection],
  );

  if (!tab || isFileSession(tab.info.kind)) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Enter and Esc belong to the IME while it composes.
    if (event.nativeEvent.isComposing) return;
    const pressed = TOGGLES.find(({ chord }) => chordMatches(chord, event));
    if (pressed) {
      event.preventDefault();
      toggle(pressed.id);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.target !== inputRef.current) {
      // The buttons keep their own Enter and Space.
    } else if (event.key === "Enter") {
      runSearch(!event.shiftKey);
    } else if (isFindKey(event)) {
      // ⌘F inside the box re-selects the query, like ⌘F elsewhere.
      event.preventDefault();
      event.currentTarget.querySelector("input")?.select();
    } else if (isFindNextKey(event)) {
      event.preventDefault();
      runSearch(true);
    }
  };

  const toggleButton = ({ id, label, icon, chord }: (typeof TOGGLES)[number]) => {
    const on = id === "inSelection" ? inSelection : options[id];
    return (
      <button
        key={id}
        className={`search-toggle${on ? " is-on" : ""}`}
        // Clicking keeps the focus where it was, so typing goes on into
        // the query (or the terminal).
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => toggle(id)}
        title={`${t(label)} (${chordLabel(chord)})`}
        aria-label={t(label)}
        aria-pressed={on}
      >
        <Icon name={icon} />
      </button>
    );
  };

  // The cold search stops at a fixed number of hits, so a full count is a
  // lower bound, not a total. Saying "200" when there may be thousands stops
  // the reader scrolling for hits that do exist.
  const historySuffix =
    historyCount > 0
      ? ` · ${t("search.historyCount", { count: historyCountLabel(historyCount) })}${historyTruncated ? "+" : ""}${results?.resultCount === 0 ? ` · ${t("search.historyHint")}` : ""}`
      : historySkipped === "case" && results?.resultCount === 0
        ? ` · ${t("search.historyNeedsCase")}`
        : "";

  const status = notice
    ? t(notice)
    : syntaxError
      ? t("search.invalidRegex")
      : error
        ? error
        : results?.busy
          ? t("search.searching")
          : query && results
            ? formatResults(results) + historySuffix
            : "";

  return (
    <div ref={boxRef} className="terminal-search" role="search" onKeyDown={onKeyDown}>
      <div className={`search-field${error ? " is-invalid" : ""}`}>
        <input
          ref={inputRef}
          value={query}
          placeholder={t("search.placeholder")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          title={error ?? undefined}
          aria-invalid={error ? true : undefined}
          onChange={(event) => {
            const term = event.target.value;
            setQuery(term);
            setNotice(null);
            // Search as the query is typed so the counter always matches it.
            runSearch(true, true, term);
          }}
        />
        {TOGGLES.slice(0, 3).map(toggleButton)}
      </div>
      <span
        className={`search-count${
          notice || error || (query && !results?.busy && results?.resultCount === 0)
            ? " is-empty"
            : ""
        }`}
        aria-live="polite"
        title={error ?? undefined}
      >
        {status}
      </span>
      <button
        className="panel-action"
        onClick={() => runSearch(false)}
        title={`${t("search.previous")} (${SHIFT_ENTER_LABEL})`}
        aria-label={t("search.previous")}
      >
        <Icon name="arrow-up" />
      </button>
      <button
        className="panel-action"
        onClick={() => runSearch(true)}
        title={`${t("search.next")} (${ENTER_LABEL})`}
        aria-label={t("search.next")}
      >
        <Icon name="arrow-down" />
      </button>
      {toggleButton(TOGGLES[3])}
      <button
        className="panel-action"
        onClick={close}
        title={`${t("search.close")} (Esc)`}
        aria-label={t("search.close")}
      >
        <Icon name="close" />
      </button>
    </div>
  );
});
