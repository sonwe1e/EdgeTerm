import type { IBufferCell, IDecoration, IDisposable, IMarker, Terminal } from "@xterm/xterm";

import {
  compileQuery,
  DEFAULT_FIND_OPTIONS,
  iterateMatches,
  SEARCH_HIGHLIGHT_LIMIT,
  type FindOptions,
  type SearchResults,
} from "./terminalSearch";
import { TerminalRegexWorker } from "./terminalRegexWorker";
import type { RegexMatch, RegexPosition, RegexRequest } from "./terminalRegex";

/** Find highlight colors; decorations take #RRGGBB only. */
export interface FindColors {
  match: string;
  activeMatch: string;
  /** Under the Find in Selection range. */
  scope: string;
}

/** A buffer position: an absolute row (scrollback included) and a column. */
interface Position {
  row: number;
  col: number;
}

/** From the first cell up to just past the last; may run across wrapped rows. */
interface Span {
  start: Position;
  end: Position;
  /** Regex offsets can distinguish multiple matches in one xterm cell. */
  regex?: RegexMatch;
}

/**
 * A span kept across scrolling. Its rows ride on markers, which xterm moves
 * as the scrollback is trimmed and disposes once their row is gone.
 */
interface TrackedSpan {
  buffer: "normal" | "alternate";
  start: IMarker;
  startCol: number;
  end: IMarker;
  endCol: number;
}

/** A buffer row and the wrapped rows continuing it, as one string. */
interface LogicalLine {
  row: number;
  text: string;
  /** Where each of its rows starts in `text`. */
  starts: number[];
}

const compare = (a: Position, b: Position) => a.row - b.row || a.col - b.col;

const sameSpan = (a: Span, b: Span) =>
  compare(a.start, b.start) === 0 && compare(a.end, b.end) === 0;

const sameOptionalSpan = (a: Span | null, b: Span | null) =>
  a === null || b === null ? a === b : sameSpan(a, b);

const disposeAll = (items: IDisposable[]) => {
  for (const item of items) item.dispose();
};

/** Output has to pause this long before the highlights are recomputed. */
const REFRESH_DELAY_MS = 200;

/**
 * Find in the terminal buffer: Match Case, Whole Word, Regular Expression and
 * Find in Selection (issue #95).
 *
 * It replaces xterm's search addon, which has no notion of a range to search
 * within, and whose whole-word test gave up on a row once its first hit sat
 * inside a longer word, and whose regexes matched `^` wherever the previous
 * hit ended. Its conventions are kept: the current match is the terminal
 * selection (so Copy takes it, and the next search starts from wherever the
 * user clicked), only the first SEARCH_HIGHLIGHT_LIMIT matches are
 * highlighted and counted, and the highlights are recomputed once output
 * pauses.
 *
 * Highlights are top-layer decorations, drawn over the selection, and never
 * overlap: the current match wears only its own. The Find in Selection range
 * is shaded on the bottom layer, under the selection, and only on the rows
 * in view — a decoration per row of a Select All range would be one per
 * scrollback line.
 */
export class TerminalFind {
  private options: FindOptions = { ...DEFAULT_FIND_OPTIONS };
  private pattern: RegExp | null = null;
  /** In reading order, from the top of the buffer or the range. */
  private matches: Span[] = [];
  /** Decorations of each entry of `matches`; the current one's are `activeDecorations`. */
  private highlights: IDecoration[][] = [];
  private activeIndex = -1;
  private active: TrackedSpan | null = null;
  private activeDecorations: IDecoration[] = [];
  /** Find in Selection's range. */
  private scope: TrackedSpan | null = null;
  private scopeDecorations: { decoration: IDecoration; x: number; width: number }[] = [];
  /**
   * The user's selection a search last replaced with a match. Find in
   * Selection turned on after typing a query takes this rather than the
   * match now selected.
   */
  private replaced: TrackedSpan | null = null;
  /** The selection changed since the engine last set it. */
  private selectionMoved = true;
  private settingSelection = false;
  /** The buffer changed since `matches` was computed. */
  private stale = true;
  /** Logical lines by first row; reading the whole scrollback on every keystroke is the expensive part. */
  private lines = new Map<number, LogicalLine>();
  private refreshTimer: number | null = null;
  private viewportSyncQueued = false;
  private cell: IBufferCell | undefined;
  // Hits arrive in text order. Resume at the last cell's start so offsets
  // inside one combined character still resolve to that same cell.
  private cellCursor = { row: -1, offset: 0, col: 0 };
  private lastHit: { row: number; start: Position; endOffset: number } | undefined;
  private readonly listeners = new Set<(results: SearchResults) => void>();
  private readonly subscriptions: IDisposable[];
  private readonly regexWorker = new TerminalRegexWorker();
  private revision = 0;
  private regexError: SearchResults["error"];

  constructor(
    private readonly term: Terminal,
    private colors: FindColors,
  ) {
    this.subscriptions = [
      term.onWriteParsed(() => this.bufferChanged()),
      term.onResize(() => {
        this.bufferChanged();
        this.queueViewportSync();
      }),
      term.buffer.onBufferChange(() => {
        this.bufferChanged();
        this.queueViewportSync();
      }),
      term.onScroll(() => this.queueViewportSync()),
      term.onSelectionChange(() => {
        if (!this.settingSelection) this.selectionMoved = true;
      }),
    ];
  }

  onResults(listener: (results: SearchResults) => void): IDisposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Search for `query` and make the next (or previous) match current.
   * `incremental` keeps the current match while the query is being typed,
   * when it still matches, instead of moving past it.
   */
  find(query: string, options: FindOptions, forward: boolean, incremental: boolean) {
    this.cancelRegex();
    this.regexError = undefined;
    let pattern: RegExp | null = null;
    try {
      if (query) pattern = compileQuery(query, options);
    } catch {
      // A regular expression still being typed; nothing matches it yet.
    }
    const changed =
      this.stale ||
      pattern?.source !== this.pattern?.source ||
      pattern?.flags !== this.pattern?.flags ||
      options.regex !== this.options.regex ||
      options.wholeWord !== this.options.wholeWord;
    this.pattern = pattern;
    this.options = { ...options };
    this.cancelRefresh();

    const selection = this.selection();
    if (this.selectionMoved) {
      this.untrack(this.replaced);
      this.replaced = selection ? this.track(selection) : null;
    }

    if (changed) {
      if (pattern && options.regex) return this.findRegex(selection, forward, incremental, false);
      this.collect();
    }
    const target = this.target(selection, forward, incremental);
    if (target === undefined) return this.findRegex(selection, forward, incremental, false);

    if (changed) {
      this.setActive(target);
      this.redraw();
    } else {
      this.moveActive(target);
    }
    if (pattern) this.select(target);
    this.fire();
  }

  /**
   * Turn Find in Selection on or off; whether it is on afterwards. Its range
   * is the selection, or, when the selection is a match a search moved it
   * to, the selection the user had made before.
   */
  setScope(on: boolean): boolean {
    this.cancelRegex();
    this.untrack(this.scope);
    this.scope = null;
    if (on) {
      const range = this.selectionMoved ? this.selection() : this.spanOf(this.replaced);
      if (range && compare(range.start, range.end) < 0) {
        this.scope = this.track(range);
      }
    }
    this.stale = true;
    this.syncScope();
    return this.scope !== null;
  }

  setColors(colors: FindColors) {
    this.colors = colors;
    // `matches` holds rows as they were when it was computed; output since
    // may have trimmed the scrollback under it.
    if (this.pattern) this.refresh();
    this.dropScopeDecorations();
    this.syncScope();
  }

  /** Forget the buffer as read; for changes that come without a write. */
  bufferChanged() {
    this.cancelRegex();
    this.stale = true;
    this.lines.clear();
    this.cellCursor.row = -1;
    if (!this.pattern || this.regexError) return;
    this.cancelRefresh();
    this.refreshTimer = window.setTimeout(() => this.refresh(), REFRESH_DELAY_MS);
  }

  /** Drop the highlights and the range. The selection, the last match, stays. */
  clear() {
    this.cancelRegex();
    this.regexError = undefined;
    this.cancelRefresh();
    this.pattern = null;
    this.matches = [];
    this.setActive(null);
    this.redraw();
    this.untrack(this.scope);
    this.scope = null;
    this.untrack(this.replaced);
    this.replaced = null;
    this.dropScopeDecorations();
    this.lines.clear();
    this.cellCursor.row = -1;
    this.stale = true;
  }

  dispose() {
    this.clear();
    disposeAll(this.subscriptions);
    this.listeners.clear();
  }

  // --- matching -------------------------------------------------------------

  /** The first row of the logical line holding `row`. */
  private lineStart(row: number): number {
    const buffer = this.term.buffer.active;
    while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
    return row;
  }

  private readLine(row: number): LogicalLine {
    const cached = this.lines.get(row);
    if (cached) return cached;
    const buffer = this.term.buffer.active;
    let text = "";
    const starts: number[] = [];
    for (let y = row; ; y++) {
      const line = buffer.getLine(y);
      if (!line) break;
      const next = buffer.getLine(y + 1);
      const continues = next?.isWrapped ?? false;
      let part = line.translateToString(!continues);
      // A wide character that did not fit at the end of a row moved to the
      // next, leaving an empty cell that is not a space in the text.
      if (continues && next?.getCell(0)?.getWidth() === 2) {
        const last = line.getCell(line.length - 1);
        if (last?.getCode() === 0 && last.getWidth() === 1) {
          part = part.slice(0, -1);
        }
      }
      starts.push(text.length);
      text += part;
      if (!continues) break;
    }
    const read = { row, text, starts };
    this.lines.set(row, read);
    return read;
  }

  /** The cell holding `text[offset]`: its buffer row, column and width. */
  private cellAt(line: LogicalLine, offset: number) {
    let index = 0;
    let high = line.starts.length;
    while (index + 1 < high) {
      const mid = (index + high) >>> 1;
      if (line.starts[mid] <= offset) index = mid;
      else high = mid;
    }
    const row = line.row + index;
    const bufferLine = this.term.buffer.active.getLine(row);
    this.cell ??= this.term.buffer.active.getNullCell();
    const cursor = this.cellCursor;
    const resume = cursor.row === row && offset >= cursor.offset;
    let rest = offset - (resume ? cursor.offset : line.starts[index]);
    if (bufferLine) {
      for (let col = resume ? cursor.col : 0; col < bufferLine.length; col++) {
        const cell = bufferLine.getCell(col, this.cell);
        if (!cell) break;
        const width = cell.getWidth();
        // The second half of a wide character.
        if (width === 0) continue;
        // An empty cell reads as one space, as in translateToString.
        const length = cell.getChars().length || 1;
        if (rest < length) {
          cursor.row = row;
          cursor.offset = offset - rest;
          cursor.col = col;
          return { row, col, width };
        }
        rest -= length;
      }
    }
    return { row, col: this.term.cols, width: 0 };
  }

  private toSpan(line: LogicalLine, start: number, end: number): Span {
    const first = this.cellAt(line, start);
    const last = end === start + 1 ? first : this.cellAt(line, end - 1);
    return {
      start: { row: first.row, col: first.col },
      end: { row: last.row, col: last.col + last.width },
    };
  }

  /** Where matches may lie: the range, or the whole buffer; null when the range is gone. */
  private bounds(): Span | null {
    if (this.scope) return this.spanOf(this.scope, true);
    return {
      start: { row: 0, col: 0 },
      end: { row: this.term.buffer.active.length - 1, col: this.term.cols },
    };
  }

  private within(span: Span, bounds: Span) {
    return compare(span.start, bounds.start) >= 0 && compare(span.end, bounds.end) <= 0;
  }

  /** The matches of one logical line that lie within `bounds`. */
  private *matchesIn(line: LogicalLine, bounds: Span, from?: Position): Generator<Span> {
    if (!this.pattern) return;
    // Resume only at a known match boundary. Starting at an arbitrary selection
    // would change non-overlapping matches, e.g. searching for "aa" in "aaaa".
    const last = this.lastHit;
    const resume =
      from && last?.row === line.row && compare(last.start, from) < 0 ? last.endOffset : 0;
    // A one-unit literal cannot overlap itself. For longer queries we still
    // scan preceding text, but skip cell mapping for all the earlier rows.
    const firstRow = Math.max(bounds.start.row, from?.row ?? 0);
    const minStart = line.starts[firstRow - line.row] ?? 0;
    const offset = this.pattern.source.length === 1 ? Math.max(resume, minStart) : resume;
    for (const [start, end] of iterateMatches(
      line.text,
      this.pattern,
      this.options.wholeWord,
      offset,
    )) {
      if (start < minStart) continue;
      const span = this.toSpan(line, start, end);
      if (!this.within(span, bounds)) continue;
      this.lastHit = { row: line.row, start: span.start, endOffset: end };
      yield span;
    }
  }

  /** The matches from the top, as many as get highlighted. */
  private collect() {
    this.stale = false;
    this.lastHit = undefined;
    this.matches = [];
    const bounds = this.bounds();
    if (!this.pattern || !bounds) return;
    for (let row = this.lineStart(bounds.start.row); row <= bounds.end.row; ) {
      const line = this.readLine(row);
      for (const span of this.matchesIn(line, bounds)) {
        this.matches.push(span);
        if (this.matches.length === SEARCH_HIGHLIGHT_LIMIT) return;
      }
      row += line.starts.length;
    }
  }

  /** Navigate the sorted prefix. Only the worker may search beyond it for regexes. */
  private target(
    selection: Span | null,
    forward: boolean,
    incremental: boolean,
  ): Span | null | undefined {
    const hits = this.matches;
    if (!hits.length) return null;
    const from = forward && !incremental ? selection?.end : selection?.start;
    const offset = from && this.options.regex ? this.offsetOf(from) : null;
    const order = (hit: Span) => {
      if (offset && hit.regex) return hit.regex.row - offset.row || hit.regex.start - offset.offset;
      return from ? compare(hit.start, from) : 1;
    };

    // First match starting at or after the selection boundary.
    const index = hits.findIndex((hit) => order(hit) >= 0);
    if (index >= 0) {
      if (forward || (from && incremental && order(hits[index]) === 0)) return hits[index];
      if (index > 0) return hits[index - 1];
    }
    if (hits.length < SEARCH_HIGHLIGHT_LIMIT) return forward ? hits[0] : hits[hits.length - 1];
    if (this.options.regex) return undefined;
    return this.scanBeyondHighlights(index < 0 ? from : undefined, forward, incremental);
  }

  private scanBeyondHighlights(
    limit: Position | undefined,
    forward: boolean,
    incremental: boolean,
  ) {
    // Forward past the prefix, backward from beyond it, or backward wrap.
    // Read one logical line at a time so a dense buffer stays bounded.
    const bounds = this.bounds();
    if (!bounds) return null;
    let row = this.lineStart(Math.min(limit?.row ?? bounds.end.row, bounds.end.row));
    while (row <= bounds.end.row) {
      const line = this.readLine(row);
      let previous: Span | null = null;
      for (const span of this.matchesIn(line, bounds, forward ? limit : undefined)) {
        const delta = limit ? compare(span.start, limit) : -1;
        if (forward) {
          if (delta >= 0) return span;
        } else {
          if (delta === 0 && incremental) return span;
          if (delta >= 0) break;
          previous = span;
        }
      }
      if (forward) row += line.starts.length;
      else {
        if (previous) return previous;
        if (row <= bounds.start.row) break;
        row = this.lineStart(row - 1);
      }
    }
    return this.matches[0];
  }

  private cancelRegex() {
    this.revision++;
    this.regexWorker.cancel();
  }

  /** Preserve full-line anchors while restricting matches to selection cell boundaries. */
  private offsetOf(position: Position): RegexPosition {
    const row = this.lineStart(position.row);
    const line = this.readLine(row);
    const text =
      this.term.buffer.active.getLine(position.row)?.translateToString(false, 0, position.col) ??
      "";
    const index = position.row - row;
    // readLine omits the spare cell before a wide character wraps. A
    // selection ending there must not include that next row's character.
    return {
      row,
      offset: Math.min(
        (line.starts[index] ?? line.text.length) + text.length,
        line.starts[index + 1] ?? line.text.length,
      ),
    };
  }

  private async findRegex(
    selection: Span | null,
    forward: boolean,
    incremental: boolean,
    refresh: boolean,
  ) {
    this.cancelRegex();
    this.stale = true;
    const revision = this.revision;
    const bounds = this.bounds();
    if (!this.pattern || !bounds) {
      this.matches = [];
      this.setActive(null);
      this.redraw();
      this.fire();
      return;
    }
    this.fire({ busy: true });
    const lines: RegexRequest["lines"] = [];
    const start = this.offsetOf(bounds.start);
    const end = this.offsetOf(bounds.end);
    const selected = selection
      ? { start: this.offsetOf(selection.start), end: this.offsetOf(selection.end) }
      : null;
    let sliceStart = performance.now();
    for (let row = start.row; row <= bounds.end.row; ) {
      const line = this.readLine(row);
      lines.push({
        row,
        text: line.text,
        min: row === start.row ? start.offset : 0,
        max: row === end.row ? end.offset : line.text.length,
      });
      row += line.starts.length;
      if (performance.now() - sliceStart >= 4) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (revision !== this.revision) return;
        sliceStart = performance.now();
      }
    }
    const response = await this.regexWorker.search({
      source: this.pattern.source,
      flags: this.pattern.flags,
      wholeWord: this.options.wholeWord,
      lines,
      selection: selected,
      forward,
      incremental,
      refresh,
    });
    if (revision !== this.revision || !response) return;
    if ("error" in response) {
      this.regexError = response.error;
      this.matches = [];
      this.setActive(null);
      this.redraw();
      this.fire({ error: response.error });
      return;
    }
    // The revision check guarantees the line cache is still this snapshot.
    const span = (match: RegexMatch) => ({
      ...this.toSpan(this.readLine(match.row), match.start, match.end),
      regex: match,
    });
    this.matches = response.matches.map(span);
    const target = response.target ? span(response.target) : null;
    this.stale = false;
    this.setActive(target);
    this.redraw();
    // User selection made while a worker was running owns the caret.
    if (!refresh && sameOptionalSpan(selection, this.selection())) this.select(target);
    this.fire();
  }

  /** Recompute after output, keeping the current match while it still matches. */
  private refresh() {
    this.cancelRefresh();
    if (this.pattern && this.options.regex) {
      if (!this.regexError) void this.findRegex(this.spanOf(this.active), true, true, true);
      return;
    }
    this.collect();
    const current = this.spanOf(this.active);
    const still = current && this.target(current, true, true);
    this.setActive(still && sameSpan(still, current) ? current : null);
    this.redraw();
    this.fire();
  }

  private cancelRefresh() {
    if (this.refreshTimer === null) return;
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }

  private fire(state: Pick<SearchResults, "busy" | "error"> = {}) {
    const results = {
      resultIndex: this.activeIndex,
      resultCount: this.matches.length,
      ...state,
    };
    for (const listener of this.listeners) listener(results);
  }

  // --- selection --------------------------------------------------------------

  private selection(): Span | null {
    const range = this.term.getSelectionPosition();
    if (!range) return null;
    return {
      start: { row: range.start.y, col: range.start.x },
      end: { row: range.end.y, col: range.end.x },
    };
  }

  /** Select the match and scroll it into view; no match clears the selection. */
  private select(span: Span | null) {
    this.settingSelection = true;
    try {
      if (!span) {
        this.term.clearSelection();
      } else {
        const size =
          (span.end.row - span.start.row) * this.term.cols + span.end.col - span.start.col;
        this.term.select(span.start.col, span.start.row, size);
      }
    } finally {
      this.settingSelection = false;
    }
    this.selectionMoved = false;
    if (!span) return;
    const buffer = this.term.buffer.active;
    const { row } = span.start;
    if (row < buffer.viewportY || row >= buffer.viewportY + this.term.rows) {
      this.term.scrollLines(row - buffer.viewportY - Math.floor(this.term.rows / 2));
    }
  }

  // --- tracking ---------------------------------------------------------------

  private track(span: Span): TrackedSpan {
    const buffer = this.term.buffer.active;
    const cursor = buffer.baseY + buffer.cursorY;
    return {
      buffer: buffer.type,
      start: this.term.registerMarker(span.start.row - cursor),
      startCol: span.start.col,
      end: this.term.registerMarker(span.end.row - cursor),
      endCol: span.end.col,
    };
  }

  private untrack(span: TrackedSpan | null) {
    span?.start.dispose();
    span?.end.dispose();
  }

  /**
   * Where a tracked span is now; null once it has scrolled away or belongs to
   * the other screen. A `partial` span (the range) keeps what is left of it
   * when its top has been trimmed.
   */
  private spanOf(span: TrackedSpan | null, partial = false): Span | null {
    if (
      !span ||
      span.buffer !== this.term.buffer.active.type ||
      span.end.isDisposed ||
      (span.start.isDisposed && !partial)
    ) {
      return null;
    }
    return {
      start: span.start.isDisposed
        ? { row: 0, col: 0 }
        : { row: span.start.line, col: span.startCol },
      end: { row: span.end.line, col: span.endCol },
    };
  }

  // --- decorations ------------------------------------------------------------

  /** Paint only visible rows, including when a single match spans the scrollback. */
  private decorate(span: Span, color: string, layer: "top" | "bottom") {
    const buffer = this.term.buffer.active;
    const cursor = buffer.baseY + buffer.cursorY;
    const decorations: IDecoration[] = [];
    const first = Math.max(span.start.row, buffer.viewportY);
    const last = Math.min(span.end.row, buffer.viewportY + this.term.rows - 1);
    for (let row = first; row <= last; row++) {
      const x = row === span.start.row ? span.start.col : 0;
      const end = row === span.end.row ? span.end.col : this.term.cols;
      if (end <= x) continue;
      const marker = this.term.registerMarker(row - cursor);
      const decoration = this.term.registerDecoration({
        marker,
        x,
        width: end - x,
        backgroundColor: color,
        layer,
      });
      if (decoration) {
        decoration.onDispose(() => marker.dispose());
        decorations.push(decoration);
      } else {
        marker.dispose();
      }
    }
    return decorations;
  }

  /** Make `span` current, in `matches` or not; redraw() paints it. */
  private setActive(span: Span | null) {
    this.untrack(this.active);
    this.active = span ? this.track(span) : null;
    this.activeIndex = span ? this.matches.findIndex((match) => sameSpan(match, span)) : -1;
  }

  private redraw() {
    for (const decorations of this.highlights) disposeAll(decorations);
    disposeAll(this.activeDecorations);
    this.highlights = this.matches.map((match, index) =>
      index === this.activeIndex ? [] : this.decorate(match, this.colors.match, "top"),
    );
    const active = this.spanOf(this.active);
    this.activeDecorations = active ? this.decorate(active, this.colors.activeMatch, "top") : [];
  }

  /** Step to another match of the same search: only two matches repaint. */
  private moveActive(span: Span | null) {
    disposeAll(this.activeDecorations);
    if (this.activeIndex >= 0) {
      this.highlights[this.activeIndex] = this.decorate(
        this.matches[this.activeIndex],
        this.colors.match,
        "top",
      );
    }
    this.setActive(span);
    if (this.activeIndex >= 0) {
      disposeAll(this.highlights[this.activeIndex]);
      this.highlights[this.activeIndex] = [];
    }
    this.activeDecorations = span ? this.decorate(span, this.colors.activeMatch, "top") : [];
  }

  private queueViewportSync() {
    if ((!this.scope && !this.matches.length) || this.viewportSyncQueued) return;
    this.viewportSyncQueued = true;
    // onScroll fires once per line of a flood; one pass per parse slice
    // is enough, and a microtask still lands before the paint.
    queueMicrotask(() => {
      this.viewportSyncQueued = false;
      if (!this.stale) this.redraw();
      this.syncScope();
    });
  }

  /** Shade the range on the rows in view, reusing the decorations still right. */
  private syncScope() {
    const wanted = new Map<number, { x: number; width: number }>();
    const bounds = this.scope ? this.spanOf(this.scope, true) : null;
    if (bounds) {
      const top = this.term.buffer.active.viewportY;
      const last = Math.min(bounds.end.row, top + this.term.rows - 1);
      for (let row = Math.max(top, bounds.start.row); row <= last; row++) {
        const x = row === bounds.start.row ? bounds.start.col : 0;
        const end = row === bounds.end.row ? bounds.end.col : this.term.cols;
        if (end > x) wanted.set(row, { x, width: end - x });
      }
    }
    this.scopeDecorations = this.scopeDecorations.filter((entry) => {
      const { decoration } = entry;
      const row = decoration.marker.line;
      const want = wanted.get(row);
      if (!decoration.isDisposed && want && want.x === entry.x && want.width === entry.width) {
        wanted.delete(row);
        return true;
      }
      decoration.dispose();
      return false;
    });
    for (const [row, { x, width }] of wanted) {
      const [decoration] = this.decorate(
        { start: { row, col: x }, end: { row, col: x + width } },
        this.colors.scope,
        "bottom",
      );
      if (decoration) this.scopeDecorations.push({ decoration, x, width });
    }
  }

  private dropScopeDecorations() {
    for (const { decoration } of this.scopeDecorations) decoration.dispose();
    this.scopeDecorations = [];
  }
}
